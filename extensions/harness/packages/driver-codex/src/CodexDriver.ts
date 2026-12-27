import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    ExecutionMode,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    ThreadRecord,
    TokenUsage,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asOptionalString,
    asString,
    asStringArray,
    BaseWarmCliHandle,
    buildChildEnv,
    buildDriverDevShellContext,
    collectReasoningLevels,
    compactObj,
    createStderrRing,
    defaultProcessSpawner,
    formatAttachmentRef,
    formatChildExit,
    formatErrorMessage,
    formatSelectedUserInput,
    inferModelContextWindow,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    JsonRpcError,
    normalizeElicitationOptions,
    parsePlanStepsFromPayload,
    parsePlanStepsFromToolInput,
    pickNumber,
    pickString,
    REASONING_EFFORT_ORDER,
    StdioJsonRpcClient,
    terminateChildProcess,
    toJsonValue,
    WarmProcessPool,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

export { parsePlanStepsFromPayload as parseCodexPlanSteps };

export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";
export const CODEX_MCP_TOOL_PREFIX = "mcp__devshell_harness__";
export const CODEX_MODES = ["plan", "supervised", "workspace-auto", "full-auto"] as const;
export const CODEX_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CODEX_STRICT_DISABLED_FEATURES: readonly string[] = [
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "browser_use",
    "computer_use",
    "image_generation",
    "sleep_tool",
];

export const CODEX_DEFAULT_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = (
    [
        ["compact", "Compact conversation history to free context"],
        ["review", "Review changes in the current workspace"],
        ["plan", "Switch to planning mode before editing files"],
        ["init", "Initialize repository instructions (AGENTS.md)"],
    ] as const
).map(([name, description]) => ({ name, description, source: "provider" }));

export const CODEX_DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = (
    [
        ["gpt-5.4", "GPT-5.4", 400_000],
        ["gpt-5.3-codex", "GPT-5.3 Codex", 400_000],
        ["o3", "o3", 200_000],
    ] as const
).map(([id, label, contextWindow]) => ({
    id,
    label,
    contextWindow,
    reasoningLevels: CODEX_REASONING_LEVELS,
    defaultEffort: "medium",
    supportsVision: true,
}));

export const CODEX_DRIVER_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

export interface CodexDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    refreshTimeoutMs?: number;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
    workspaceCwd?: string;
}

type CodexTurnPolicy = {
    readonly sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
    readonly sandboxPolicy: { readonly type: "readOnly" | "workspaceWrite" | "dangerFullAccess" };
    readonly approvalPolicy: "untrusted" | "on-request" | "never";
    readonly interactionMode: "plan" | "default";
};

const CODEX_INIT_PARAMS = {
    clientInfo: { name: "portable-devshell-harness", version: "0.1.0" },
    capabilities: { experimentalApi: true },
} as const;

const CODEX_PROFILE_POLICIES = Object.fromEntries(
    (
        [
            ["plan", "read-only", "readOnly", "untrusted", "plan"],
            ["supervised", "read-only", "readOnly", "untrusted", "default"],
            ["workspace-auto", "workspace-write", "workspaceWrite", "on-request", "default"],
            ["full-auto", "danger-full-access", "dangerFullAccess", "never", "default"],
        ] as const
    ).map(([p, sandboxMode, type, approvalPolicy, interactionMode]) => [
        p,
        { sandboxMode, sandboxPolicy: { type }, approvalPolicy, interactionMode },
    ]),
) as Readonly<Record<ApprovalProfile, CodexTurnPolicy>>;

const DIRECT_COLLAB_RE = /^(?:spawn_?agent|wait|send_?input|resume_?agent|close_?agent)$/iu;
const TOOL_PROGRESS_RE =
    /^(?:item\/(?:(?:command_?execution|file_?change|tool_?call)\/outputDelta|mcp_?tool_?call\/progress)|codex\/event\/exec_command_output_delta)$/iu;
const PLAN_NOTIFY_RE = /^(?:turn\/plan\/updated?|codex\/event\/plan_updated?)$/u;
const VALID_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(REASONING_EFFORT_ORDER);

const asRec = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
const tomlKey = (s: string) => (/^[A-Za-z0-9_-]+$/u.test(s) ? s : JSON.stringify(s));
const isTodoList = (i: Record<string, unknown>) => i.type === "todo_list" || i.type === "todoList";
const formatExit = formatChildExit;
const PROMPT_CACHE_TTL_MS = 5 * 60_000;
const computeCodexCacheExpiry = (u: TokenUsage, refreshOnRead?: boolean): string | undefined => {
    const cached = u.cachedTokens ?? 0;
    if (u.inputTokens <= 0 && cached <= 0) return undefined;
    const wroteNew = u.inputTokens > cached;
    if (!wroteNew && !(refreshOnRead === true && cached > 0)) return undefined;
    return new Date(Date.now() + PROMPT_CACHE_TTL_MS).toISOString();
};
const emitUsage = (emit: DriverTurnContext["emit"], u: TokenUsage, promptCacheExpiresAt?: string) =>
    emit({
        type: "token_usage",
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        ...compactObj({ cachedTokens: u.cachedTokens, promptCacheExpiresAt }),
    });
const RATE_LIMIT_ERR_RE =
    /\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|too many requests|quota|limit reached/iu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/u;
const STEER_UNCONFIRMED_WARN = "Steer message may not have been delivered before turn ended.";

const buildTurnResult = (
    status: DriverTurnResult["status"],
    f: {
        error?: string;
        assistantText?: string;
        externalSessionId?: string;
        tokenUsage?: TokenUsage;
        rateLimitResetAt?: string;
    },
): DriverTurnResult => ({
    status,
    ...compactObj({ ...f, assistantText: f.assistantText || undefined }),
});
const extractNestedId = (raw: unknown, nestedKey: string, flatKey: string) => {
    const rec = asRec(raw);
    return rec
        ? (asString(asRec(rec[nestedKey])?.id) ?? asString(rec[flatKey]) ?? asString(rec.id))
        : undefined;
};

function formatChatGptPlanLabel(plan = ""): string {
    const direct: Record<string, string> = {
        free: "Free",
        go: "Go",
        plus: "Plus",
        pro: "Pro 200",
        prolite: "Pro 100",
        promax: "Pro 500",
        self_serve_business_prolite: "Business Premium",
    };
    const tier =
        direct[plan] ??
        (/^(?:team|business|self_serve_business_usage_based)$/u.test(plan)
            ? "Business"
            : /^(?:ent26|enterprise)/u.test(plan)
              ? "Enterprise"
              : plan.startsWith("edu")
                ? "Edu"
                : "");
    return tier ? `ChatGPT ${tier} Subscription` : "ChatGPT Subscription";
}

const attachStderr = createStderrRing;

class WarmCodexProcessHandle extends BaseWarmCliHandle {
    codexThreadId?: string;
    resolvedThreadModel?: string;
    lastTotalUsage?: TokenUsage;
    spawnErrCode?: string;
    onProcessExit?: (ev: { readonly error?: Error; readonly detail?: string }) => void;

    constructor(
        child: ManagedChildProcess,
        readonly rpc: StdioJsonRpcClient,
        abortGraceMs: number,
        stderrLimit = 16_384,
    ) {
        super(child, abortGraceMs, stderrLimit);
        child.once("error", (error) => {
            this.exited = true;
            this.spawnErrCode = (error as NodeJS.ErrnoException).code;
            this.rpc.close(error);
            this.onProcessExit?.({ error });
        });
        child.once("close", (code, sig) => {
            this.exited = true;
            const detail = this.formatExit("Codex app-server", code, sig);
            this.rpc.close(new Error(detail));
            this.onProcessExit?.({ detail });
        });
    }

    resetTurnStderr = () => this.resetStderr();

    detachTurnHandlers(): void {
        this.onProcessExit = undefined;
        this.rpc.setNotificationHandler(() => {});
        this.rpc.setRequestHandler(async (m) => {
            throw new JsonRpcError(-32601, `Method not found: ${m}`);
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.detachTurnHandlers();
        this.rpc.close();
        this.terminateIfRunning();
    }
}

export const mapApprovalDecisionToCodex = (
    d: ApprovalDecision,
): "accept" | "acceptForSession" | "decline" =>
    !isApprovalAllowed(d) ? "decline" : isSessionScopeApproval(d) ? "acceptForSession" : "accept";

function parseSingleTokenBreakdown(raw: unknown): TokenUsage | undefined {
    const p = (...k: string[]) => pickNumber(raw, ...k);
    const input = p("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
    const output = p("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
    if (input === undefined && output === undefined) return undefined;
    const cached = p("cachedInputTokens", "cached_input_tokens", "cachedTokens", "cached_tokens");
    return {
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
        ...compactObj({ cachedTokens: cached }),
    };
}

export function parseCodexTokenUsagePayload(raw: unknown):
    | {
          readonly total?: TokenUsage;
          readonly last?: TokenUsage;
          readonly modelContextWindow?: number;
      }
    | undefined {
    const rec = asRec(raw);
    if (!rec) return undefined;
    const box = asRec(rec.tokenUsage) ?? asRec(rec.token_usage) ?? rec;
    const win =
        pickNumber(box, "modelContextWindow", "model_context_window") ??
        pickNumber(rec, "modelContextWindow", "model_context_window");
    const modelContextWindow = win && win > 0 ? Math.floor(win) : undefined;
    const total = parseSingleTokenBreakdown(asRec(box.total) ?? asRec(box.usage) ?? box);
    const last = parseSingleTokenBreakdown(asRec(box.last));
    return total || last || modelContextWindow !== undefined
        ? compactObj({ total, last, modelContextWindow })
        : undefined;
}

function computeTokenUsageDelta(
    prev: TokenUsage | undefined,
    curr: TokenUsage,
    last: TokenUsage | undefined,
): TokenUsage {
    const regressed =
        !prev ||
        curr.inputTokens < prev.inputTokens ||
        curr.outputTokens < prev.outputTokens ||
        (prev.cachedTokens !== undefined &&
            curr.cachedTokens !== undefined &&
            curr.cachedTokens < prev.cachedTokens);
    if (regressed) return last ?? curr;
    const cached =
        curr.cachedTokens !== undefined
            ? Math.max(0, curr.cachedTokens - (prev.cachedTokens ?? 0))
            : undefined;
    return {
        inputTokens: Math.max(0, curr.inputTokens - prev.inputTokens),
        outputTokens: Math.max(0, curr.outputTokens - prev.outputTokens),
        ...compactObj({ cachedTokens: cached }),
    };
}

function extractCollabToolInfo(callId: string, rawTool: string, item: Record<string, unknown>) {
    const tool =
        rawTool
            .trim()
            .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
            .replace(/[\s-]+/gu, "_")
            .toLowerCase() || "collab";
    const role = pickString(item, "role", "agentRole", "agent_role", "nickname");
    const prompt = pickString(item, "prompt", "message", "task");
    const norm = prompt?.replace(/\s+/gu, " ").trim();
    const promptSnippet = norm && norm.length > 140 ? `${norm.slice(0, 139).trimEnd()}…` : norm;
    const rawIds = asStringArray(item.receiverThreadIds) ?? asStringArray(item.receiver_thread_ids);
    const receiverThreadIds = rawIds?.map((e) => e.trim()).filter(Boolean);
    const detail =
        promptSnippet ??
        (receiverThreadIds?.length ? `agents: ${receiverThreadIds.join(", ")}` : undefined);
    const summary = [role ? `[${role}]` : undefined, detail].filter(Boolean).join(" ") || tool;
    const input = toJsonValue(
        compactObj({
            tool,
            role,
            prompt,
            promptSnippet,
            summary,
            model: asOptionalString(item.model),
            reasoningEffort: pickString(item, "reasoningEffort", "reasoning_effort"),
            senderThreadId: pickString(item, "senderThreadId", "sender_thread_id"),
            receiverThreadIds: receiverThreadIds?.length ? receiverThreadIds : undefined,
        }),
    );
    return {
        callId,
        toolName: role ? `subagent.${tool} (${role})` : `subagent.${tool}`,
        source: "builtin" as const,
        input,
    };
}

function extractToolInfoFromItem(item: Record<string, unknown>, mcpBridge?: DriverMcpInjection) {
    const itemType = asString(item.type);
    const callId = asString(item.id) ?? asString(item.callId);
    if (!itemType || !callId) return null;
    const kind = itemType.replace(/_/gu, "").toLowerCase();
    const mk = (
        toolName: string,
        input: unknown,
        source: "builtin" | "bridge" | "mcp" = "builtin",
    ) => ({
        callId,
        toolName,
        source,
        input: input !== undefined ? toJsonValue(input) : {},
    });
    if (kind === "commandexecution") {
        const input = compactObj({ command: item.command ?? item.parsedCmd, cwd: item.cwd });
        return mk("commandExecution", input);
    }
    if (kind === "filechange") return mk("fileChange", item.changes ?? item.files ?? {});
    if (kind === "mcptoolcall") {
        const srv = asString(item.server) ?? asString(item.serverName);
        const tool = asString(item.tool) ?? asString(item.name) ?? "mcp_tool";
        const src = mcpBridge && srv === mcpBridge.serverName ? "bridge" : "mcp";
        return mk(srv ? `${srv}.${tool}` : tool, item.arguments, src);
    }
    const collabName =
        kind === "collabagenttoolcall"
            ? (asString(item.tool) ?? asString(item.name) ?? "collab")
            : DIRECT_COLLAB_RE.test(itemType)
              ? itemType
              : undefined;
    if (collabName) return extractCollabToolInfo(callId, collabName, item);
    if (kind === "toolcall") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
        if (DIRECT_COLLAB_RE.test(name)) {
            const merged = isRecord(item.input) ? { ...item, ...item.input } : item;
            return extractCollabToolInfo(callId, name, merged);
        }
        return mk(name, item.input);
    }
    return null;
}

function extractItemOutput(item: Record<string, unknown>) {
    const status = asString(item.status);
    const states = asRec(item.agentsStates) ?? asRec(item.agents_states);
    const collabLines = states
        ? Object.entries(states).flatMap(([id, s]) => {
              const r = asRec(s);
              if (!r) return [];
              const msg = asOptionalString(r.message);
              return [`${id} (${asOptionalString(r.status) ?? "unknown"})${msg ? `: ${msg}` : ""}`];
          })
        : [];
    const collabOut = collabLines.join("\n") || undefined;
    const err = item.error;
    let error: string | undefined;
    if (typeof err === "string") error = err;
    else if (isRecord(err)) error = asString(err.message) ?? JSON.stringify(toJsonValue(err));
    else if (status === "failed" || status === "declined" || status === "cancelled") {
        error =
            asString(item.stderr) ??
            asString(item.aggregatedOutput) ??
            collabOut ??
            `Tool ${status}`;
    }
    const res = item.result;
    const resStr =
        res === undefined
            ? undefined
            : typeof res === "string"
              ? res
              : JSON.stringify(toJsonValue(res));
    const out =
        asString(item.aggregatedOutput) ??
        asString(item.output) ??
        asString(item.stdout) ??
        collabOut ??
        resStr;
    return compactObj({
        output: error === undefined ? out : undefined,
        error,
        durationMs: pickNumber(item, "durationMs", "duration_ms"),
    });
}

function collectFlagValues(args: readonly string[] | undefined, ...flags: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < (args?.length ?? 0); i += 1) {
        const arg = args![i];
        for (const f of flags) {
            if (arg === f && args![i + 1]) out.push(args![i + 1]);
            else if (arg.startsWith(`${f}=`)) out.push(arg.slice(f.length + 1));
        }
    }
    return out;
}

export function mapApprovalProfileToCodexPolicy(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): CodexTurnPolicy {
    if (executionMode === "devshell-strict") {
        // Codex >= 0.180 requires approval for ALL MCP tool calls under read-only sandbox;
        // approvalPolicy="never" hard-rejects devshell-harness MCP calls before ScopedMcpBridge.
        return {
            sandboxMode: "read-only",
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy:
                profile === "plan" || profile === "supervised" ? "untrusted" : "on-request",
            interactionMode: profile === "plan" ? "plan" : "default",
        };
    }
    return CODEX_PROFILE_POLICIES[profile];
}

function resolveTurnRuntime(instance: DriverInstanceConfig, context: DriverTurnContext) {
    const modes = [context.thread.executionMode, context.capabilityBoundary?.executionMode];
    const mode: ExecutionMode = modes.includes("devshell-strict")
        ? "devshell-strict"
        : modes.includes("devshell-disabled")
          ? "devshell-disabled"
          : context.thread.executionMode;
    const profile: ApprovalProfile =
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised";
    const policy = mapApprovalProfileToCodexPolicy(profile, mode);
    const cfgVals = collectFlagValues(instance.args, "-c", "--config");
    const sbCfg = cfgVals
        .map((v) => /^sandbox_mode\s*=\s*"?([^"\s]+)"?$/u.exec(v.trim())?.[1])
        .find(Boolean);
    const reqSandbox = collectFlagValues(instance.args, "-s", "--sandbox").find(Boolean) ?? sbCfg;
    const rawEffort =
        context.reasoningEffort ??
        context.thread.reasoningEffort ??
        instance.defaultReasoningEffort;
    return {
        mode,
        mcp: mode === "devshell-disabled" ? undefined : context.mcpBridge,
        profile,
        policy,
        cfgVals,
        reqSandbox,
        sandbox: mode === "devshell-strict" ? "read-only" : (reqSandbox ?? policy.sandboxMode),
        effort: rawEffort && rawEffort !== "none" ? rawEffort : undefined,
        model: context.thread.model ?? instance.model,
    };
}

type CodexTurnRuntime = ReturnType<typeof resolveTurnRuntime>;

function isBridgeMcpPayload(payload: Record<string, unknown>, rt: CodexTurnRuntime): boolean {
    if (rt.mode === "devshell-disabled") return false;
    const names = ["devshell-harness", "devshell_harness"];
    const bName = rt.mcp?.serverName.trim();
    if (bName) names.push(bName, bName.replace(/-/gu, "_"));
    const lower = new Set(names.map((n) => n.toLowerCase()));
    for (const s of [payload, asRec(payload._meta), asRec(payload.item)]) {
        if (!s) continue;
        const srv = pickString(s, "server", "serverName", "server_name", "mcpServer", "mcp_server");
        if (srv && lower.has(srv.toLowerCase())) return true;
        const tool = pickString(s, "toolName", "tool_name", "tool", "name");
        if (tool && names.some((n) => tool.startsWith(`mcp__${n}__`) || tool.startsWith(`${n}.`)))
            return true;
    }
    return false;
}

function parseSchemaFieldOptions(prop: Record<string, unknown>) {
    const out: Array<{ id: string; label: string; description?: string }> = [];
    const seen = new Set<string>();
    const push = (id: string, label: string, desc?: string) => {
        const [tid, tlabel] = [id.trim(), label.trim()];
        if (!tid || !tlabel || seen.has(tid)) return;
        seen.add(tid);
        out.push({
            id: tid,
            label: tlabel,
            ...compactObj({ description: desc?.trim() || undefined }),
        });
    };
    const pushConst = (list: unknown) => {
        for (const e of Array.isArray(list) ? list : []) {
            const r = asRec(e);
            const v = r ? asString(r.const) : undefined;
            if (v) push(v, asString(r!.title) ?? v, asString(r!.description));
        }
    };
    pushConst(prop.oneOf);
    if (!out.length && Array.isArray(prop.enum)) {
        const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
        prop.enum.forEach((v, i) => typeof v === "string" && push(v, asString(names[i]) ?? v));
    }
    const items = asRec(prop.items);
    if (!out.length && items) {
        if (Array.isArray(items.anyOf)) pushConst(items.anyOf);
        else for (const v of asStringArray(items.enum) ?? []) push(v, v);
    }
    return out;
}

function coerceFormVal(
    type: string | undefined,
    res: { answer?: string; selectedOptionIds?: readonly string[] },
): JsonValue | undefined {
    const sel = res.selectedOptionIds?.filter((id) => id.trim()) ?? [];
    const txt = res.answer?.trim();
    if (type === "array") return sel.length ? [...sel] : txt ? [txt] : [];
    const val = sel[0] ?? txt;
    if (val === undefined) return undefined;
    if (type === "boolean")
        return /^(?:true|yes|1)$/iu.test(val)
            ? true
            : /^(?:false|no|0)$/iu.test(val)
              ? false
              : Boolean(val);
    if (type === "number" || type === "integer") {
        const n = Number(val);
        if (Number.isFinite(n)) return type === "integer" ? Math.trunc(n) : n;
    }
    return val;
}

async function handleElicitationForm(
    payload: Record<string, unknown>,
    formProps: Record<string, unknown>,
    includeMeta: boolean,
    ask: DriverTurnContext["requestUserInput"],
    isInactive: () => boolean,
): Promise<Record<string, unknown>> {
    const reply = (action: string, content: Record<string, JsonValue> | null) =>
        includeMeta ? { action, content, _meta: null } : content ? { action, content } : { action };
    if (!ask || isInactive()) return reply("cancel", null);
    const baseMsg = asOptionalString(payload.message);
    const content: Record<string, JsonValue> = {};
    for (const [key, rawProp] of Object.entries(formProps)) {
        const prop = asRec(rawProp);
        if (!prop) continue;
        const title = asOptionalString(prop.title);
        const options = parseSchemaFieldOptions(prop);
        const multiSelect = asString(prop.type) === "array" ? true : undefined;
        const req = {
            prompt: asOptionalString(prop.description) ?? title ?? baseMsg ?? `Provide ${key}`,
            source: "driver" as const,
            allowFreeText: !options.length,
            ...compactObj({
                header: title ?? baseMsg,
                options: options.length ? options : undefined,
                multiSelect,
            }),
        };
        const res = await ask(req).catch(() => ({ cancelled: true as const }));
        if (res.cancelled) return reply("cancel", null);
        const coerced = coerceFormVal(asString(prop.type), res);
        if (coerced !== undefined) content[key] = coerced;
    }
    return reply("accept", content);
}

async function handleRequestUserInput(
    payload: Record<string, unknown>,
    ask: DriverTurnContext["requestUserInput"],
    isInactive: () => boolean,
): Promise<{ answers: Record<string, { answers: string[] }> }> {
    const answers: Record<string, { answers: string[] }> = {};
    if (isInactive() || !ask) return { answers };
    const questions = Array.isArray(payload.questions) ? payload.questions : [];
    for (let idx = 0; idx < questions.length; idx += 1) {
        const q = asRec(questions[idx]);
        if (!q) continue;
        const header = asOptionalString(q.header);
        const { options, idToLabel } = normalizeElicitationOptions(q.options);
        const allowFreeText =
            asBoolean(q.isOther) ?? asBoolean(q.is_other) ?? (!options.length ? true : undefined);
        const multiSelect = asBoolean(q.multiSelect) ?? asBoolean(q.multi_select);
        const req = {
            prompt: asOptionalString(q.question) ?? header ?? "Please provide input",
            source: "driver" as const,
            ...compactObj({
                header,
                options: options.length ? options : undefined,
                multiSelect,
                allowFreeText,
            }),
        };
        const res = await ask(req).catch(() => ({ cancelled: true as const }));
        if (res.cancelled) return { answers };
        const { selectedLabels, freeText } = formatSelectedUserInput(res, idToLabel);
        const resolved = new Set([...selectedLabels, freeText].filter(Boolean));
        answers[asOptionalString(q.id) ?? `question_${idx + 1}`] = { answers: [...resolved] };
    }
    return { answers };
}

function parseCodexRouting(config: unknown) {
    const rec = asRec(config);
    const providerId = asOptionalString(rec?.model_provider) ?? "openai";
    const entry =
        providerId !== "openai" ? asRec(asRec(rec?.model_providers)?.[providerId]) : undefined;
    const baseUrl = !rec
        ? undefined
        : providerId === "openai"
          ? (asOptionalString(rec.openai_base_url) ?? null)
          : entry
            ? (asOptionalString(entry.base_url) ?? null)
            : undefined;
    let url: URL | undefined;
    try {
        if (baseUrl) url = new URL(baseUrl);
    } catch {
        // Non-URL baseUrl; treat as non-native.
    }
    const isNativeOpenai =
        baseUrl === null
            ? providerId === "openai"
            : url?.protocol === "https:" &&
              (url.hostname === "api.openai.com" || url.hostname === "chatgpt.com");
    const customEndpoint =
        !isNativeOpenai && url && /^https?:$/u.test(url.protocol) ? url.origin : undefined;
    return {
        providerId,
        providerName: asOptionalString(entry?.name),
        configuredModel: asOptionalString(rec?.model),
        isNativeOpenai,
        customEndpoint,
    };
}

function parseCodexSkillsList(response: unknown, cwd?: string): readonly SlashCommandDescriptor[] {
    if (!isRecord(response) || !Array.isArray(response.data)) return [];
    const entries = response.data.filter(isRecord);
    const matched = cwd ? entries.find((e) => asString(e.cwd) === cwd) : undefined;
    const rawSkills = matched
        ? Array.isArray(matched.skills)
            ? matched.skills
            : []
        : entries.flatMap((e) => (Array.isArray(e.skills) ? e.skills : []));
    const out: SlashCommandDescriptor[] = [];
    const seen = new Set<string>();
    for (const s of rawSkills) {
        if (!isRecord(s) || asBoolean(s.enabled) === false) continue;
        const name = asOptionalString(s.name);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const description =
            asOptionalString(s.shortDescription) ??
            asOptionalString(asRec(s.interface)?.shortDescription) ??
            asOptionalString(s.description) ??
            `Codex skill $${name}`;
        const rawScope = asOptionalString(s.scope);
        const scope =
            rawScope === "user"
                ? "personal"
                : rawScope && /^(?:repo|project|personal|system|plugin)$/u.test(rawScope)
                  ? (rawScope as SlashCommandDescriptor["scope"])
                  : undefined;
        out.push({
            name,
            description,
            source: "skill",
            ...compactObj({ scope, skillPath: asOptionalString(s.path) }),
        });
    }
    return out;
}

function parseSingleRateWindow(
    raw: unknown,
    fallbackId: string,
    fallbackKind: UsageQuotaWindow["kind"],
    fallbackLabel: string,
): UsageQuotaWindow | undefined {
    const rec = asRec(raw);
    if (!rec) return undefined;
    const rawUsed = pickNumber(rec, "usedPercent", "used_percent");
    const rawRem = pickNumber(rec, "remainingPercent", "remaining_percent");
    if (rawUsed === undefined && rawRem === undefined) return undefined;

    const clamp = (v: number) => Math.min(100, Math.max(0, Math.round(v * 10) / 10));
    const usedPercent = clamp(rawUsed ?? 100 - (rawRem ?? 0));
    const remainingPercent = clamp(rawRem ?? 100 - usedPercent);
    const mins = pickNumber(rec, "windowDurationMins", "window_duration_mins");
    const rawReset = rec.resetsAt ?? rec.resets_at;
    const n =
        typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0 ? rawReset : 0;
    const dt = n ? new Date(n < 1_000_000_000_000 ? n * 1000 : n) : undefined;
    const resetsAt =
        asOptionalString(rawReset) ??
        (dt && !Number.isNaN(dt.getTime()) ? dt.toISOString() : undefined);

    const explicit = asOptionalString(rec.label);
    let kind = fallbackKind;
    let label = explicit ?? fallbackLabel;
    if (mins !== undefined && mins <= 1_440) {
        kind = "session";
        label =
            explicit ?? (mins === 300 ? "5-Hour Session" : `${Math.round(mins / 60)}-Hour Session`);
    } else if (mins !== undefined && mins <= 10_080) {
        kind = "weekly";
        label = explicit ?? "7-Day Weekly";
    } else if (mins !== undefined && mins <= 44_640) {
        kind = "monthly";
        label = explicit ?? "Monthly";
    }
    const id = asOptionalString(rec.id) ?? fallbackId;
    return {
        id,
        kind,
        label,
        usedPercent,
        remainingPercent,
        ...compactObj({ resetsAt, windowDurationMins: mins }),
    };
}

export function parseCodexRateLimits(
    raw: unknown,
    source: DriverUsageLimits["source"],
): DriverUsageLimits | undefined {
    const rec = asRec(raw);
    if (!rec) return undefined;
    // Prefer `rateLimitsByLimitId.codex` so model-specific buckets never clobber main allowance.
    const byId = asRec(rec.rateLimitsByLimitId) ?? asRec(rec.rate_limits_by_limit_id);
    const codexBucket = asRec(byId?.codex);
    const box = codexBucket ?? asRec(rec.rateLimits) ?? asRec(rec.rate_limits) ?? rec;
    const limitId =
        pickString(box, "limitId", "limit_id") ??
        (codexBucket ? undefined : pickString(rec, "limitId", "limit_id"));
    if (limitId && limitId !== "codex") return undefined;

    const windows: UsageQuotaWindow[] = [];
    const add = (e: unknown, id: string, k: UsageQuotaWindow["kind"], l: string) => {
        const w = parseSingleRateWindow(e, id, k, l);
        if (w) windows.push(w);
    };
    add(box.primary, "primary", "session", "5-Hour Session");
    add(box.secondary, "secondary", "weekly", "7-Day Weekly");
    add(
        box.individualLimit ?? box.individual_limit,
        "individual",
        "monthly",
        "Monthly Credit Limit",
    );
    const extra = Array.isArray(box.windows)
        ? box.windows
        : Array.isArray(box.limits)
          ? box.limits
          : [];
    extra.forEach((e, i) => add(e, `window_${i}`, "other", `Limit ${i + 1}`));
    if (!windows.length) return undefined;

    const email =
        pickString(box, "email") ?? pickString(rec, "email") ?? pickString(box, "accountEmail");
    return {
        checkedAt: new Date().toISOString(),
        windows,
        source,
        ...compactObj({ accountEmail: email }),
    };
}

function formatPromptWithAttachments(
    text: string,
    attachments?: readonly AttachmentRecord[],
): string {
    if (!attachments?.length) return text;
    const line = `[Attachments: ${attachments.map(formatAttachmentRef).join("; ")}]`;
    return text ? `${text}\n\n${line}` : line;
}

function buildCodexModelDescriptors(
    discovered: readonly ModelDescriptor[],
    configured?: readonly string[],
    defaultModel?: string,
): readonly ModelDescriptor[] {
    const out: ModelDescriptor[] = [];
    const seen = new Set<string>();
    const hasDef = discovered.some((m) => m.isDefault === true);
    for (const m of discovered.length ? discovered : CODEX_DEFAULT_MODEL_DESCRIPTORS) {
        if (!m.id || seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(!hasDef && m.id === defaultModel ? { ...m, isDefault: true } : m);
    }
    for (const rawId of configured ?? []) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const contextWindow = inferModelContextWindow(id);
        out.push({
            id,
            contextWindow,
            reasoningLevels: CODEX_REASONING_LEVELS,
            supportsVision: true,
        });
    }
    return out;
}

export function parseCodexRpcModelList(raw: unknown): ModelDescriptor[] {
    if (!isRecord(raw)) return [];
    const items = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : [];
    const out: ModelDescriptor[] = [];
    const seen = new Set<string>();
    const toEffort = (v: unknown) => {
        const l = asOptionalString(v)?.toLowerCase() as ReasoningEffort | undefined;
        return l && VALID_EFFORTS.has(l) ? l : undefined;
    };

    for (const entry of items) {
        if (typeof entry === "string") {
            const id = entry.trim();
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push({ id, reasoningLevels: CODEX_REASONING_LEVELS, supportsVision: true });
            }
            continue;
        }
        if (!isRecord(entry) || asBoolean(entry.hidden) === true) continue;
        const id = pickString(entry, "model", "slug", "id");
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const win = pickNumber(entry, "contextWindow", "context_window");
        const levels: ReasoningEffort[] = [];
        const rawEff =
            entry.supportedReasoningEfforts ??
            entry.supported_reasoning_levels ??
            entry.reasoningLevels;
        for (const e of Array.isArray(rawEff) ? rawEff : []) {
            const eff = toEffort(
                typeof e === "string" ? e : (asRec(e)?.reasoningEffort ?? asRec(e)?.effort),
            );
            if (eff && !levels.includes(eff)) levels.push(eff);
        }
        const mods = entry.inputModalities ?? entry.input_modalities;
        const defEff =
            entry.defaultReasoningEffort ??
            entry.default_reasoning_level ??
            entry.defaultReasoningLevel;
        const supportsVision = Array.isArray(mods)
            ? mods.some((m) => typeof m === "string" && m.toLowerCase() === "image")
            : undefined;
        const label = pickString(entry, "displayName", "display_name", "label", "name");
        const contextWindow = win && win > 0 ? Math.floor(win) : undefined;
        out.push({
            id,
            ...compactObj({
                label,
                description: asOptionalString(entry.description),
                isDefault: asBoolean(entry.isDefault) === true ? true : undefined,
                contextWindow,
                reasoningLevels: levels.length ? levels : undefined,
                defaultEffort: toEffort(defEff),
                supportsVision,
            }),
        });
    }
    return out;
}

function buildConfigArgs(
    instance: DriverInstanceConfig,
    rt: CodexTurnRuntime,
    keepWebSearch?: boolean,
): string[] {
    const out: string[] = [];
    const addCfg = (k: string, v: string) => {
        const re = new RegExp(`^${k}\\s*=`, "u");
        if (!rt.cfgVals.some((x) => re.test(x.trim()))) out.push("-c", `${k}=${JSON.stringify(v)}`);
    };
    if (rt.mode === "devshell-strict") {
        const disabled = new Set(collectFlagValues(instance.args, "--disable"));
        for (const f of CODEX_STRICT_DISABLED_FEATURES)
            if (!disabled.has(f)) out.push("--disable", f);
        if (keepWebSearch === false) addCfg("web_search", "disabled");
    }
    if (rt.reqSandbox === undefined) addCfg("sandbox_mode", rt.policy.sandboxMode);
    addCfg("approval_policy", rt.policy.approvalPolicy);
    if (rt.effort) addCfg("model_reasoning_effort", rt.effort);

    if (rt.mcp) {
        const prefix = `mcp_servers.${tomlKey(rt.mcp.serverName)}`;
        const pushMcp = (k: string, v: string) =>
            out.push("-c", `${prefix}.${k}=${JSON.stringify(v)}`);
        pushMcp("url", rt.mcp.endpointUrl);
        pushMcp("bearer_token_env_var", CODEX_MCP_TOKEN_ENV_VAR);
        const headers = Object.entries(rt.mcp.headers ?? {}).filter(
            ([n]) => n.toLowerCase() !== "authorization",
        );
        if (!headers.some(([n]) => n.toLowerCase() === "x-harness-tool-exposure")) {
            headers.push(["x-harness-tool-exposure", rt.mcp.exposureMode ?? "deferred-proxy"]);
        }
        for (const [k, v] of headers) pushMcp(`http_headers.${tomlKey(k)}`, v);
    }
    return out;
}

type CodexNotifState = {
    readonly context: DriverTurnContext;
    readonly mcpBridge?: DriverMcpInjection;
    activeCodexTurnId?: string;
    assistantText: string;
    tokenUsage?: TokenUsage;
    baselineTotalUsage?: TokenUsage;
    emittedContextWindow?: number;
    rateLimitResetAt?: string;
    lastRateLimitResetAt?: string;
    aborted: boolean;
    readonly pendingSteers: string[];
    readonly streamedItems: Set<string>;
    readonly startedTools: Set<string>;
    readonly toolStartTimes: Map<string, number>;
    readonly emittedPlanSigs: Map<string, string>;
    readonly resolveTurn: (status: DriverTurnResult["status"], error?: string) => void;
};

function recordCodexTokenUsage(state: CodexNotifState, payload: unknown): void {
    const parsed = parseCodexTokenUsagePayload(payload);
    if (!parsed) return;
    if (parsed.modelContextWindow && parsed.modelContextWindow !== state.emittedContextWindow) {
        state.emittedContextWindow = parsed.modelContextWindow;
        state.context.emit({
            type: "driver_metadata_discovered",
            contextWindow: parsed.modelContextWindow,
        });
    }
    const delta = parsed.total
        ? computeTokenUsageDelta(state.baselineTotalUsage, parsed.total, parsed.last)
        : parsed.last;
    if (parsed.total) state.baselineTotalUsage = parsed.total;
    if (delta) {
        const b = state.tokenUsage;
        const cached =
            b?.cachedTokens !== undefined || delta.cachedTokens !== undefined
                ? (b?.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
                : undefined;
        state.tokenUsage = b
            ? {
                  inputTokens: b.inputTokens + delta.inputTokens,
                  outputTokens: b.outputTokens + delta.outputTokens,
                  ...compactObj({ cachedTokens: cached }),
              }
            : { ...delta };
    }
    // Emit latest model step fill (`parsed.last`) so the context gauge reflects true fill.
    const latest =
        parsed.last ??
        (delta && (delta.inputTokens > 0 || delta.outputTokens > 0) ? delta : undefined);
    if (latest) {
        const promptCacheExpiresAt = computeCodexCacheExpiry(
            latest,
            state.context.refreshPromptCacheTtlOnRead,
        );
        if (promptCacheExpiresAt && state.tokenUsage) {
            state.tokenUsage = { ...state.tokenUsage, promptCacheExpiresAt };
        }
        emitUsage(state.context.emit, latest, promptCacheExpiresAt);
    }
}

function handleCodexNotification(state: CodexNotifState, method: string, params: unknown): void {
    const payload = isRecord(params) ? params : {};
    const { context } = state;
    const emitPlan = (raw: unknown) => {
        const steps = parsePlanStepsFromPayload(raw);
        if (steps !== undefined) context.emit({ type: "plan_updated", steps });
    };
    const emitAssistant = (itemId: string, delta: string) => {
        state.streamedItems.add(itemId);
        state.assistantText += delta;
        context.emit({ type: "assistant_delta", itemId, delta });
    };

    if (method === "turn/started") {
        state.activeCodexTurnId ??= extractNestedId(payload, "turn", "turnId");
    } else if (
        /^item\/(?:agentMessage\/delta|reasoning\/(?:summaryTextDelta|textDelta))$/u.test(method)
    ) {
        const delta = asString(payload.delta) ?? asString(payload.text);
        if (!delta) return;
        const isMsg = method === "item/agentMessage/delta";
        const fallback = `${context.turnId}:${isMsg ? "assistant" : "thinking"}`;
        const itemId = asString(payload.itemId) ?? asString(payload.id) ?? fallback;
        if (isMsg) emitAssistant(itemId, delta);
        else context.emit({ type: "thinking_delta", itemId, delta });
    } else if (TOOL_PROGRESS_RE.test(method)) {
        const tgt =
            method.startsWith("codex/event/") && isRecord(payload.msg) ? payload.msg : payload;
        const idKeys = ["itemId", "item_id", "callId", "call_id"];
        const callId = pickString(tgt, ...idKeys) ?? pickString(payload, ...idKeys);
        const rawChunk = ["delta", "chunk", "output", "text", "message"]
            .map((k) => asString(tgt[k]))
            .find(Boolean);
        const bytes =
            !rawChunk && Array.isArray(tgt.chunk) && tgt.chunk.every((b) => typeof b === "number")
                ? tgt.chunk
                : undefined;
        const chunk =
            rawChunk ?? (bytes ? Buffer.from(bytes).toString("utf8") || undefined : undefined);
        if (callId && chunk) context.emit({ type: "tool_progress", callId, chunk });
    } else if (PLAN_NOTIFY_RE.test(method)) {
        emitPlan(payload);
    } else if (method === "item/started" || method === "item/completed") {
        const item = asRec(payload.item);
        if (!item) return;
        if (isTodoList(item)) return emitPlan(item);
        if (item.type === "userMessage" || item.type === "user_message") {
            const seenKey = asString(item.id) ? `user:${asString(item.id)}` : undefined;
            if ((seenKey && state.streamedItems.has(seenKey)) || !state.pendingSteers.length)
                return;
            if (seenKey) state.streamedItems.add(seenKey);
            const parts = Array.isArray(item.content)
                ? item.content.map((c) => asString(asRec(c)?.text) ?? "").join("")
                : "";
            const txt = (asString(item.text) ?? parts).trim();
            const idx = txt ? state.pendingSteers.indexOf(txt) : -1;
            if (idx >= 0 || !txt || txt !== context.inputText.trim())
                state.pendingSteers.splice(idx >= 0 ? idx : 0, 1);
            return;
        }
        const isDone = method === "item/completed";
        if (isDone && (item.type === "agentMessage" || item.type === "agent_message")) {
            const itemId = asString(item.id) ?? `${context.turnId}:assistant`;
            const text = asString(item.text);
            if (text && !state.streamedItems.has(itemId)) emitAssistant(itemId, text);
            return;
        }
        const toolInfo = extractToolInfoFromItem(item, state.mcpBridge);
        if (!toolInfo) return;
        const { callId } = toolInfo;
        if (!state.startedTools.has(callId)) {
            state.startedTools.add(callId);
            if (!isDone) state.toolStartTimes.set(callId, Date.now());
            context.emit({ type: "tool_start", ...toolInfo });
        }
        const planSteps = parsePlanStepsFromToolInput(toolInfo.toolName, toolInfo.input);
        if (planSteps !== undefined) {
            const sig = JSON.stringify(planSteps);
            if (state.emittedPlanSigs.get(callId) !== sig) {
                state.emittedPlanSigs.set(callId, sig);
                context.emit({ type: "plan_updated", steps: planSteps });
            }
        }
        if (isDone) {
            state.emittedPlanSigs.delete(callId);
            const startedAt = state.toolStartTimes.get(callId);
            state.toolStartTimes.delete(callId);
            const out = extractItemOutput(item);
            const durationMs =
                out.durationMs ??
                (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
            context.emit({ type: "tool_end", callId, ...compactObj({ ...out, durationMs }) });
        }
    } else if (method === "account/rateLimits/updated") {
        const limits = parseCodexRateLimits(payload, "passive_stream");
        if (!limits) return;
        context.emit({ type: "rate_limit_update", limits });
        state.lastRateLimitResetAt =
            limits.windows.find((w) => w.resetsAt)?.resetsAt ?? state.lastRateLimitResetAt;
        const hit = limits.windows.find(
            (w) => w.resetsAt && (w.usedPercent >= 100 || w.remainingPercent <= 0),
        );
        if (hit?.resetsAt) state.rateLimitResetAt = hit.resetsAt;
    } else if (method === "thread/name/updated" || method === "thread/title/updated") {
        const title =
            pickString(payload, "threadName", "thread_name", "name", "title") ??
            pickString(payload.thread, "threadName", "thread_name", "name", "title");
        if (title) context.emit({ type: "thread_title_updated", title });
    } else if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
        recordCodexTokenUsage(state, payload);
    } else if (method === "turn/completed") {
        const turnObj = asRec(payload.turn) ?? payload;
        recordCodexTokenUsage(state, parseCodexTokenUsagePayload(turnObj) ? turnObj : payload);
        const status = asString(turnObj.status) ?? "completed";
        if (status === "interrupted" || status === "cancelled" || state.aborted) {
            state.resolveTurn("aborted");
        } else if (status === "failed") {
            const errRec = asRec(turnObj.error);
            const msg =
                (errRec ? asString(errRec.message) : asString(turnObj.error)) ??
                "Codex turn failed";
            const raw = errRec?.resetsAt ?? errRec?.resets_at;
            if (
                raw !== undefined ||
                RATE_LIMIT_ERR_RE.test(msg) ||
                /usageLimit|rateLimit/iu.test(String(errRec?.codexErrorInfo ?? ""))
            ) {
                const n = typeof raw === "number" && raw > 0 ? raw : 0;
                state.rateLimitResetAt =
                    asOptionalString(raw) ??
                    (n ? new Date(n < 1e12 ? n * 1000 : n).toISOString() : undefined) ??
                    ISO_TS_RE.exec(msg)?.[0] ??
                    state.lastRateLimitResetAt;
            }
            state.resolveTurn("failed", msg);
        } else state.resolveTurn("completed");
    }
}

async function handleCodexRpcRequest(
    method: string,
    params: unknown,
    ctx: {
        context: DriverTurnContext;
        rt: CodexTurnRuntime;
        approvalSignal: AbortSignal;
        isInactive: () => boolean;
    },
): Promise<unknown> {
    const payload = isRecord(params) ? params : {};
    const { context, rt, approvalSignal: signal, isInactive } = ctx;
    const askApproval = (toolName: string, summary: string) => {
        const req = {
            source: "driver" as const,
            toolName,
            summary,
            input: toJsonValue(payload),
            signal,
        };
        return context.requestApproval(req).catch((): ApprovalDecision => "deny");
    };
    const mcpReply = (action: string, content: Record<string, JsonValue> | null = null) => ({
        action,
        content,
        _meta: null,
    });
    const schema = asRec(payload.requestedSchema) ?? asRec(payload.requested_schema);
    const rawProps = asRec(schema?.properties);
    const formProps = rawProps && Object.keys(rawProps).length > 0 ? rawProps : undefined;
    const runForm = (meta: boolean) =>
        handleElicitationForm(payload, formProps!, meta, context.requestUserInput, isInactive);

    if (method === "item/tool/requestUserInput") {
        return handleRequestUserInput(payload, context.requestUserInput, isInactive);
    }
    if (method === "elicitation/create") {
        if (isInactive() || !context.requestUserInput) return { action: "cancel" };
        if (formProps) return runForm(false);
        const prompt = asOptionalString(payload.message) ?? "Provide input";
        const res = await context
            .requestUserInput({ prompt, source: "driver", allowFreeText: true })
            .catch(() => ({ cancelled: true as const, answer: undefined }));
        if (res.cancelled) return { action: "cancel" };
        return { action: "accept", content: res.answer !== undefined ? { value: res.answer } : {} };
    }
    if (method === "mcpServer/elicitation/request" || method === "mcpServer/elicitation") {
        if (isInactive()) return mcpReply("cancel");
        // ScopedMcpBridge enforces Harness's permission profile and ACLs on devshell-harness MCP calls.
        if (!formProps && isBridgeMcpPayload(payload, rt)) return mcpReply("accept", {});
        if (formProps) return runForm(true);
        if (rt.mode === "devshell-strict") return mcpReply("decline");
        const srv = pickString(payload, "serverName", "server") ?? "mcp";
        const d = await askApproval(
            srv,
            asOptionalString(payload.message) ?? `Approve MCP request for ${srv}`,
        );
        return isApprovalAllowed(d) ? mcpReply("accept", {}) : mcpReply("decline");
    }
    if (method === "applyPatchApproval" || method === "execCommandApproval") {
        const deny = (rejection: string) => ({ decision: { denied: { rejection } } });
        if (isInactive() || rt.mode === "devshell-strict") {
            return deny("Native file/command execution is disabled in devshell-strict mode");
        }
        const tool = method === "applyPatchApproval" ? "fileChange" : "commandExecution";
        const d = await askApproval(tool, asString(payload.reason) ?? `Approve Codex ${tool}`);
        if (!isApprovalAllowed(d)) return deny("Denied by user");
        return { decision: isSessionScopeApproval(d) ? "approved_for_session" : "approved" };
    }
    if (method.endsWith("/requestApproval")) {
        const isPerms = method === "item/permissions/requestApproval";
        const decline = isPerms ? { permissions: {}, scope: "turn" } : { decision: "decline" };
        if (isInactive()) return decline;
        if (!isPerms && isBridgeMcpPayload(payload, rt)) return { decision: "accept" };
        if (rt.mode === "devshell-strict") return decline;
        const isCmd = method.includes("commandExecution");
        const tool = isCmd
            ? "commandExecution"
            : method.includes("fileChange")
              ? "fileChange"
              : method;
        const cmd = isCmd ? asString(payload.command) : undefined;
        const summary =
            asString(payload.reason) ?? (cmd ? `Execute command: ${cmd}` : `Approve Codex ${tool}`);
        const d = await askApproval(tool, summary);
        if (!isPerms) return { decision: mapApprovalDecisionToCodex(d) };
        const perms = isRecord(payload.permissions) ? payload.permissions : {};
        return isApprovalAllowed(d)
            ? { permissions: perms, scope: isSessionScopeApproval(d) ? "session" : "turn" }
            : decline;
    }
    throw new JsonRpcError(-32601, `Method not found: ${method}`);
}

function applyExecJsonLine(
    line: string,
    context: DriverTurnContext,
    st: {
        externalSessionId?: string;
        assistantText: string;
        tokenUsage?: TokenUsage;
        turnError?: string;
    },
): void {
    let parsed: unknown;
    try {
        parsed = line.trim() ? JSON.parse(line) : undefined;
    } catch {
        return;
    }
    if (!isRecord(parsed)) return;
    const type = asString(parsed.type);
    if (type === "thread.started") {
        const tid = asString(parsed.thread_id);
        if (tid)
            context.emit({
                type: "external_session",
                externalSessionId: (st.externalSessionId = tid),
            });
    } else if (/^item\.(?:started|updated|completed)$/u.test(type ?? "") && isRecord(parsed.item)) {
        const item = parsed.item;
        if (isTodoList(item)) {
            const steps = parsePlanStepsFromPayload(item);
            if (steps !== undefined) context.emit({ type: "plan_updated", steps });
        } else if (type === "item.completed") {
            const text = asString(item.text);
            const isMsg = item.type === "agent_message" || item.type === "agentMessage";
            if (text && (isMsg || item.type === "reasoning")) {
                if (isMsg) st.assistantText += text;
                const id =
                    asString(item.id) ?? `${context.turnId}:${isMsg ? "assistant" : "thinking"}`;
                context.emit({
                    type: isMsg ? "assistant_delta" : "thinking_delta",
                    itemId: id,
                    delta: text,
                });
            }
        }
    } else if (type === "turn.completed") {
        const u = parseCodexTokenUsagePayload(parsed);
        const usage = u?.last ?? u?.total;
        if (usage) {
            const promptCacheExpiresAt = computeCodexCacheExpiry(
                usage,
                context.refreshPromptCacheTtlOnRead,
            );
            st.tokenUsage = { ...usage, ...compactObj({ promptCacheExpiresAt }) };
            emitUsage(context.emit, usage, promptCacheExpiresAt);
        }
    } else if (type === "turn.failed" || type === "error") {
        const e = parsed.error;
        st.turnError = isRecord(e)
            ? (asString(e.message) ?? "Codex exec failed")
            : (asString(parsed.message) ?? "Codex exec failed");
    }
}

export class CodexDriver implements EngineDriver {
    readonly kind = "codex" as const;
    readonly capabilities: DriverCapabilities = CODEX_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly refreshTimeoutMs: number;
    private readonly abortGraceMs: number;
    private readonly workspaceCwd?: string;
    private readonly activeTurns = new Map<
        string,
        { abort: () => Promise<void>; steer?: (m: string) => Promise<boolean> }
    >();
    private readonly warmPool: WarmProcessPool<WarmCodexProcessHandle>;
    private readonly warmFp = new Map<string, string>();

    constructor(options: CodexDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 15_000;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 10_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.workspaceCwd = options.workspaceCwd;
        this.warmPool = new WarmProcessPool<WarmCodexProcessHandle>({
            idleTtlMs: options.warmProcessIdleTtlMs,
        });
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        if (signal?.aborted)
            return { available: false, installed: true, status: "error", detail: "Probe aborted" };
        const base = {
            modes: [...CODEX_MODES],
            reasoningLevels: [...CODEX_REASONING_LEVELS],
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
        };
        const ms = this.probeTimeoutMs;
        const session = await this.withAppServerSession(
            instance,
            ms,
            signal,
            async (rpc, initRes) => {
                const ua = asString(asRec(initRes)?.userAgent);
                const version = ua ? /\/([^\s]+)/u.exec(ua)?.[1]?.trim() || undefined : undefined;
                const { accountObj: acct, requiresOpenaiAuth: reqAuth } = await this.readAccount(
                    rpc,
                    ms,
                );
                if (acct === null && reqAuth) return { unauthenticated: true as const, version };
                const cwd = this.workspaceCwd;
                const [models, cfg, reqs, rawSkills] = await Promise.all([
                    this.fetchAllModels(rpc, ms).catch(() => []),
                    this.readConfig(rpc, ms),
                    rpc.request("configRequirements/read", {}, ms).catch(() => undefined),
                    rpc
                        .request("skills/list", cwd ? { cwds: [cwd] } : {}, ms)
                        .catch(() => undefined),
                ]);
                return {
                    unauthenticated: false as const,
                    version,
                    acct,
                    models,
                    cfg,
                    reqs,
                    skills: parseCodexSkillsList(rawSkills, cwd),
                };
            },
        );

        const fail = (detail: string, installed: boolean, extra: Partial<DriverHealthStatus>) => ({
            available: false,
            installed,
            status: "error" as const,
            detail,
            ...base,
            ...extra,
        });
        if (!session.ok) {
            return fail(session.error, session.installed, {
                modelDescriptors: buildCodexModelDescriptors([], instance.models),
            });
        }
        const d = session.value;
        if (d.unauthenticated) {
            return fail(
                "Codex is not signed in. Run `codex login` or configure an API key.",
                true,
                {
                    ...compactObj({ version: d.version }),
                    models: [],
                    modelDescriptors: [],
                    auth: { status: "unauthenticated", label: "Codex" },
                },
            );
        }

        const routing = parseCodexRouting(d.cfg);
        const descriptors = buildCodexModelDescriptors(
            d.models,
            instance.models,
            routing.configuredModel,
        );
        const acctLabels: Record<string, string> = {
            apiKey: "OpenAI API Key",
            amazonBedrock: "Amazon Bedrock",
            gcp: "Google Cloud Vertex AI",
        };
        const acctType = asString(d.acct?.type);
        const fallbackLabel =
            routing.providerName ||
            (routing.providerId !== "openai" ? routing.providerId : undefined) ||
            (routing.customEndpoint ? "Custom API endpoint" : "Codex");
        const label = d.acct
            ? acctType === "chatgpt"
                ? formatChatGptPlanLabel(asString(d.acct.planType))
                : (acctLabels[acctType ?? ""] ?? "Codex")
            : fallbackLabel;
        const allowed = new Set(
            asStringArray(asRec(asRec(d.reqs)?.requirements)?.allowedSandboxModes) ?? [],
        );
        const modes = allowed.size
            ? CODEX_MODES.filter((m) => allowed.has(CODEX_PROFILE_POLICIES[m].sandboxMode))
            : [];
        const email = acctType === "chatgpt" ? asOptionalString(d.acct?.email) : undefined;
        return {
            available: true,
            installed: true,
            status: "ready",
            ...compactObj({ version: d.version, skills: d.skills.length ? d.skills : undefined }),
            models: descriptors.map((m) => m.id),
            modelDescriptors: descriptors,
            modes: modes.length ? modes : [...CODEX_MODES],
            reasoningLevels: collectReasoningLevels(descriptors, CODEX_REASONING_LEVELS),
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            auth: {
                status: "authenticated",
                label,
                ...compactObj({ email, endpoint: routing.customEndpoint }),
            },
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (signal?.aborted) return buildCodexModelDescriptors([], instance.models);
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(instance, ms, signal, async (rpc) => {
            const [models, cfg] = await Promise.all([
                this.fetchAllModels(rpc, ms),
                this.readConfig(rpc, ms),
            ]);
            return { models, configuredModel: parseCodexRouting(cfg).configuredModel };
        });
        return res.ok
            ? buildCodexModelDescriptors(
                  res.value.models,
                  instance.models,
                  res.value.configuredModel,
              )
            : buildCodexModelDescriptors([], instance.models);
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        const empty = (message: string, unsupported?: boolean): DriverUsageLimits => ({
            checkedAt,
            windows: [],
            source: "active_probe",
            message,
            ...compactObj({ unsupported }),
        });
        if (signal?.aborted) return empty("Usage probe aborted");
        const ms = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const res = await this.withAppServerSession(instance, ms, signal, async (rpc) => {
            const [{ accountObj: acct, requiresOpenaiAuth: reqAuth }, cfg] = await Promise.all([
                this.readAccount(rpc, ms),
                this.readConfig(rpc, ms),
            ]);
            if (acct === null && reqAuth) return empty("Codex is not signed in.");
            if (
                acct?.type === "apiKey" ||
                !reqAuth ||
                (cfg !== undefined && !parseCodexRouting(cfg).isNativeOpenai)
            ) {
                return empty(
                    "Custom Codex provider does not report OpenAI subscription quota.",
                    true,
                );
            }
            try {
                const raw = await rpc.request("account/rateLimits/read", {}, ms);
                const parsed = parseCodexRateLimits(raw, "active_probe");
                if (!parsed)
                    return empty("Codex app-server did not return rate limit windows.", true);
                const email = acct?.type === "chatgpt" ? asOptionalString(acct.email) : undefined;
                return { ...parsed, ...compactObj({ accountEmail: parsed.accountEmail ?? email }) };
            } catch (error) {
                const msg = formatErrorMessage(error);
                const isUnsup =
                    (error instanceof JsonRpcError && error.code === -32601) ||
                    /method not found|unknown variant|unsupported|not supported/iu.test(msg);
                return empty(msg, isUnsup ? true : undefined);
            }
        });
        return res.ok ? res.value : empty(res.error);
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) return { status: "aborted" };
        const rt = resolveTurnRuntime(instance, context);
        const command = instance.command ?? "codex";
        const env = this.childEnv(instance);
        if (rt.mcp) env[CODEX_MCP_TOKEN_ENV_VAR] = rt.mcp.bearerToken;
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(instance, rt, context.strictKeepWebSearch);
        if (instance.args?.[0] === "exec") {
            await this.warmPool.evict(context.thread.id);
            return this.runExecTurn(command, instance, context, configArgs, env, cwd);
        }
        return this.runAppServerTurn(command, instance, context, rt, configArgs, env, cwd);
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        return (await this.activeTurns.get(threadId)?.steer?.(message)) ?? false;
    }

    async compactConversation(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
    ) {
        const sid = thread.externalSessionId;
        const res =
            sid && !signal?.aborted
                ? await this.withCodexRpc(instance, thread, "thread/compact/start", sid, signal)
                : undefined;
        return { compacted: res !== undefined };
    }

    async forkSession(
        instance: DriverInstanceConfig,
        sourceThread: ThreadRecord,
        _targetThread: ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        const res =
            sid && !fromTurnId
                ? await this.withCodexRpc(instance, sourceThread, "thread/fork", sid)
                : undefined;
        const externalSessionId = extractNestedId(res, "thread", "threadId");
        return externalSessionId && externalSessionId !== sid
            ? { forked: true, externalSessionId }
            : { forked: false };
    }

    async abort(threadId: string): Promise<void> {
        await this.activeTurns.get(threadId)?.abort();
        this.warmFp.delete(threadId);
        await this.warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        this.warmFp.clear();
        await Promise.allSettled([
            this.warmPool.disposeAll(),
            ...[...this.activeTurns.values()].map(async (a) => a.abort()),
        ]);
    }

    private async withCodexRpc(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        method: string,
        sid: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const call = (rpc: StdioJsonRpcClient) =>
            rpc.request(method, { threadId: sid }, this.rpcTimeoutMs).then((v) => v ?? true);
        const fp = this.warmFp.get(thread.id);
        const warm = fp ? this.warmPool.take(thread.id, fp) : undefined;
        if (warm?.isAlive() && warm.codexThreadId === sid) {
            try {
                return await call(warm.rpc);
            } catch {
                return undefined;
            } finally {
                if (warm.isAlive()) this.warmPool.release(thread.id, fp!, warm);
                else {
                    this.warmFp.delete(thread.id);
                    warm.close();
                }
            }
        }
        if (warm) {
            this.warmFp.delete(thread.id);
            warm.close();
        }
        const r = await this.withAppServerSession(instance, this.rpcTimeoutMs, signal, (rpc) =>
            call(rpc),
        );
        return r.ok ? r.value : undefined;
    }

    private childEnv(inst: DriverInstanceConfig): Record<string, string> {
        return buildChildEnv(this.baseEnv, inst.envKeys, inst.extraEnv);
    }

    private registerActiveTurn(
        threadId: string,
        signal: AbortSignal,
        turn: { abort: () => Promise<void>; steer?: (m: string) => Promise<boolean> },
    ): () => void {
        this.activeTurns.set(threadId, turn);
        const onAbort = () => void turn.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) void turn.abort();
        return () => {
            signal.removeEventListener("abort", onAbort);
            if (this.activeTurns.get(threadId) === turn) this.activeTurns.delete(threadId);
        };
    }

    private async readAccount(rpc: StdioJsonRpcClient, ms: number) {
        const res = asRec(await rpc.request("account/read", {}, ms));
        return {
            accountObj: asRec(res?.account) ?? null,
            requiresOpenaiAuth: asBoolean(res?.requiresOpenaiAuth) ?? false,
        };
    }

    private readConfig(rpc: StdioJsonRpcClient, ms: number): Promise<unknown> {
        return rpc.request("config/read", { includeLayers: false }, ms).then(
            (r) => (isRecord(r) && isRecord(r.config) ? r.config : r),
            () => undefined,
        );
    }

    private async fetchAllModels(rpc: StdioJsonRpcClient, ms: number): Promise<ModelDescriptor[]> {
        const models: ModelDescriptor[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 20; page += 1) {
            const res = await rpc.request("model/list", cursor ? { cursor } : {}, ms);
            for (const d of parseCodexRpcModelList(res))
                if (!seen.has(d.id)) {
                    seen.add(d.id);
                    models.push(d);
                }
            cursor = asOptionalString(asRec(res)?.nextCursor);
            if (!cursor) break;
        }
        return models;
    }

    private spawnAppServer(
        command: string,
        args: readonly string[],
        env: Record<string, string>,
        rpcMs: number,
        cwd?: string,
        stderrLimit = 16_384,
    ) {
        let child: ManagedChildProcess;
        try {
            child = this.spawner(command, args, {
                cwd: cwd || undefined,
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (error) {
            const installed = (error as NodeJS.ErrnoException).code !== "ENOENT";
            return { ok: false as const, installed, error: formatErrorMessage(error) };
        }
        if (!child.stdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return {
                ok: false as const,
                installed: true,
                error: "Codex app-server stdio streams are unavailable",
            };
        }
        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, rpcMs);
        return {
            ok: true as const,
            handle: new WarmCodexProcessHandle(child, rpc, this.abortGraceMs, stderrLimit),
        };
    }

    private async withAppServerSession<T>(
        instance: DriverInstanceConfig,
        ms: number,
        signal: AbortSignal | undefined,
        run: (rpc: StdioJsonRpcClient, initResponse: unknown) => Promise<T>,
    ): Promise<{ ok: true; value: T } | { ok: false; installed: boolean; error: string }> {
        if (signal?.aborted) return { ok: false, installed: true, error: "Operation aborted" };
        const cmd = instance.command ?? "codex";
        const spawned = this.spawnAppServer(
            cmd,
            ["app-server"],
            this.childEnv(instance),
            ms,
            undefined,
            8_192,
        );
        if (!spawned.ok) return spawned;
        const { handle } = spawned;
        const onAbort = () => {
            handle.rpc.close(new Error("Operation aborted"));
            handle.close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
            const initRes = await handle.rpc.request("initialize", CODEX_INIT_PARAMS, ms);
            handle.rpc.notify("initialized", {});
            return { ok: true, value: await run(handle.rpc, initRes) };
        } catch (error) {
            return {
                ok: false,
                installed: handle.spawnErrCode !== "ENOENT",
                error: formatErrorMessage(error),
            };
        } finally {
            signal?.removeEventListener("abort", onAbort);
            handle.close();
        }
    }

    private async runAppServerTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        rt: CodexTurnRuntime,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const args = [...configArgs, "app-server", ...(instance.args ?? [])];
        const devInstr = buildDriverDevShellContext(context, {
            executionMode: rt.mode,
            exposureMode: rt.mcp?.exposureMode,
            mcpToolPrefix: CODEX_MCP_TOOL_PREFIX,
            driverKind: "codex",
        });

        const warmKey = context.thread.id;
        const warmFp = JSON.stringify([instance.id, command, args, cwd, rt, devInstr]);
        const cand = this.warmPool.take(warmKey, warmFp);
        const reusedWarm = Boolean(
            cand?.isAlive() &&
            context.thread.externalSessionId !== undefined &&
            cand.codexThreadId === context.thread.externalSessionId,
        );
        if (cand && !reusedWarm) cand.close();
        let handle = reusedWarm ? cand : undefined;
        if (!handle) {
            context.emit({ type: "startup_phase", phase: "spawning_codex" });
            const spawned = this.spawnAppServer(command, args, env, this.rpcTimeoutMs, cwd);
            if (!spawned.ok) return { status: "failed", error: spawned.error };
            handle = spawned.handle;
        }

        const { child, rpc } = handle;
        handle.resetTurnStderr();
        const appCtrl = new AbortController();
        let extId = reusedWarm ? handle.codexThreadId : context.thread.externalSessionId;
        let lastInterrupted: string | null | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let finalResult: DriverTurnResult | undefined;
        let settled = false;
        let resolveTurn!: (r: DriverTurnResult) => void;
        const turnDone = new Promise<DriverTurnResult>((resolve) => {
            resolveTurn = (r) => {
                if (settled) return;
                settled = true;
                resolve(r);
            };
        });

        const finish = (status: DriverTurnResult["status"], error?: string) => {
            if (state.pendingSteers.splice(0).length)
                context.emit({ type: "notice", level: "warning", text: STEER_UNCONFIRMED_WARN });
            return buildTurnResult(status, {
                error,
                assistantText: state.assistantText,
                externalSessionId: extId,
                tokenUsage: state.tokenUsage,
                rateLimitResetAt: state.rateLimitResetAt,
            });
        };

        const state: CodexNotifState = {
            context,
            mcpBridge: rt.mcp,
            assistantText: "",
            baselineTotalUsage: reusedWarm ? handle.lastTotalUsage : undefined,
            aborted: false,
            pendingSteers: [],
            streamedItems: new Set(),
            startedTools: new Set(),
            toolStartTimes: new Map(),
            emittedPlanSigs: new Map(),
            resolveTurn: (status, error) => resolveTurn(finish(status, error)),
        };

        handle.onProcessExit = (ev) => {
            if (killTimer) clearTimeout(killTimer);
            killTimer = undefined;
            if (!appCtrl.signal.aborted) appCtrl.abort();
            const err = state.aborted
                ? undefined
                : (ev.error?.message ?? ev.detail ?? "Codex exited");
            state.resolveTurn(state.aborted ? "aborted" : "failed", err);
        };
        rpc.setNotificationHandler((m, p) => handleCodexNotification(state, m, p));
        rpc.setRequestHandler((m, p) =>
            handleCodexRpcRequest(m, p, {
                context,
                rt,
                approvalSignal: appCtrl.signal,
                isInactive: () => state.aborted || handle.exited || appCtrl.signal.aborted,
            }),
        );

        const sendInterrupt = async () => {
            const key = state.activeCodexTurnId ?? null;
            if (handle.exited || settled || !extId || lastInterrupted === key) return;
            lastInterrupted = key;
            const p = { threadId: extId, ...compactObj({ turnId: state.activeCodexTurnId }) };
            await rpc
                .request("turn/interrupt", p, Math.min(this.abortGraceMs, 3_000))
                .catch(() => undefined);
        };

        const performAbort = async () => {
            const first = !state.aborted;
            state.aborted = true;
            if (!appCtrl.signal.aborted) appCtrl.abort(context.signal.reason);
            // Start hard-kill timer concurrently with turn/interrupt so abort never stalls.
            if (first && !handle.exited && !settled && !killTimer) {
                killTimer = setTimeout(
                    () => !handle.exited && terminateChildProcess(child, this.abortGraceMs),
                    this.abortGraceMs,
                );
                killTimer.unref?.();
            }
            await sendInterrupt();
        };

        const unregister = this.registerActiveTurn(context.thread.id, context.signal, {
            abort: performAbort,
            steer: async (message) => {
                const tid = state.activeCodexTurnId;
                if (state.aborted || handle.exited || settled || !extId || !tid) return false;
                const text = message.trim();
                const p = {
                    threadId: extId,
                    expectedTurnId: tid,
                    input: [{ type: "text", text: message }],
                };
                state.pendingSteers.push(text);
                return rpc.request("turn/steer", p, this.rpcTimeoutMs).then(
                    () => true,
                    () => {
                        const i = state.pendingSteers.lastIndexOf(text);
                        if (i >= 0) state.pendingSteers.splice(i, 1);
                        return false;
                    },
                );
            },
        });

        try {
            if (!reusedWarm) {
                context.emit({ type: "startup_phase", phase: "initializing_codex" });
                await rpc.request("initialize", CODEX_INIT_PARAMS);
                rpc.notify("initialized", {});
                const prevId = context.thread.externalSessionId;
                const threadParams = compactObj({
                    threadId: prevId,
                    cwd: cwd || undefined,
                    model: rt.model,
                    sandbox: rt.sandbox,
                    approvalPolicy: rt.policy.approvalPolicy,
                    developerInstructions: devInstr,
                });
                const threadRes = await rpc.request(
                    prevId ? "thread/resume" : "thread/start",
                    threadParams,
                );
                const resolvedId = extractNestedId(threadRes, "thread", "threadId") ?? extId;
                if (resolvedId) {
                    extId = handle.codexThreadId = resolvedId;
                    context.emit({ type: "external_session", externalSessionId: resolvedId });
                }
                handle.resolvedThreadModel =
                    asString(asRec(threadRes)?.model) ??
                    asString(asRec(asRec(threadRes)?.thread)?.model);
            } else if (extId) {
                context.emit({ type: "external_session", externalSessionId: extId });
            }
            if (state.aborted)
                return (finalResult = buildTurnResult("aborted", { externalSessionId: extId }));

            const effModel = rt.model ?? handle.resolvedThreadModel;
            const settings = { model: effModel, ...compactObj({ reasoning_effort: rt.effort }) };
            const collabMode = effModel ? { mode: rt.policy.interactionMode, settings } : undefined;
            const media = (context.attachments ?? []).flatMap<Record<string, string>>((a) => {
                if (!a.mimeType.toLowerCase().startsWith("image/")) return [];
                const url = a.previewDataUrl ?? a.url;
                return a.path
                    ? [{ type: "localImage", path: a.path }]
                    : url
                      ? [{ type: "image", url }]
                      : [];
            });
            const text = formatPromptWithAttachments(context.inputText, context.attachments);
            const turnParams = {
                threadId: extId,
                input: [{ type: "text", text }, ...media],
                summary: "auto",
                approvalPolicy: rt.policy.approvalPolicy,
                sandboxPolicy: rt.policy.sandboxPolicy,
                ...compactObj({
                    collaborationMode: collabMode,
                    cwd: cwd || undefined,
                    model: effModel,
                    effort: rt.effort,
                }),
            };
            const turnRes = await rpc.request("turn/start", turnParams);
            state.activeCodexTurnId =
                extractNestedId(turnRes, "turn", "turnId") ?? state.activeCodexTurnId;
            if (state.aborted && !settled) await sendInterrupt();
            return (finalResult = await turnDone);
        } catch (error) {
            const isAbort = state.aborted || context.signal.aborted;
            return (finalResult = isAbort
                ? finish("aborted")
                : finish("failed", formatErrorMessage(error)));
        } finally {
            unregister();
            if (killTimer) clearTimeout(killTimer);
            if (!appCtrl.signal.aborted) appCtrl.abort();
            if (state.baselineTotalUsage) handle.lastTotalUsage = state.baselineTotalUsage;
            const keep =
                finalResult?.status === "completed" &&
                !state.aborted &&
                !context.signal.aborted &&
                handle.isAlive() &&
                handle.codexThreadId;
            if (keep) {
                handle.detachTurnHandlers();
                this.warmPool.release(warmKey, warmFp, handle);
                this.warmFp.set(warmKey, warmFp);
            } else {
                this.warmFp.delete(warmKey);
                handle.close();
            }
        }
    }

    private runExecTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const model = context.thread.model ?? instance.model;
        const prompt = formatPromptWithAttachments(context.inputText, context.attachments);
        const args = [
            ...configArgs,
            "exec",
            "--json",
            ...(model ? ["-m", model] : []),
            ...(instance.args ?? []).slice(1).filter((a) => a !== "--json"),
            "--",
            prompt,
        ];
        context.emit({ type: "startup_phase", phase: "spawning_codex_exec" });
        return new Promise<DriverTurnResult>((resolve) => {
            let child: ManagedChildProcess;
            try {
                child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (error) {
                return resolve({ status: "failed", error: formatErrorMessage(error) });
            }
            const stdoutDec = new StringDecoder("utf8");
            const stderr = attachStderr(child.stderr);
            const st = {
                externalSessionId: context.thread.externalSessionId,
                assistantText: "",
                tokenUsage: undefined as TokenUsage | undefined,
                turnError: undefined as string | undefined,
            };
            let stdoutBuf = "";
            let aborted = false;
            let exited = false;
            let settled = false;

            const unregister = this.registerActiveTurn(context.thread.id, context.signal, {
                abort: async () => {
                    if (aborted) return;
                    aborted = true;
                    if (!exited) terminateChildProcess(child, this.abortGraceMs);
                },
            });
            const drain = (chunk: string, flush = false) => {
                stdoutBuf += chunk;
                const parts = stdoutBuf.split("\n");
                stdoutBuf = flush ? "" : (parts.pop() ?? "");
                for (const line of parts) applyExecJsonLine(line, context, st);
            };
            const finalize = (code: number | null, sig: NodeJS.Signals | null) => {
                if (settled) return;
                settled = exited = true;
                unregister();
                const errText = stderr.flush();
                drain(stdoutDec.end(), true);
                const status =
                    aborted || context.signal.aborted
                        ? "aborted"
                        : st.turnError || code !== 0
                          ? "failed"
                          : "completed";
                const error =
                    status === "failed"
                        ? (st.turnError ?? formatExit("Codex exec", errText, code, sig))
                        : undefined;
                resolve(buildTurnResult(status, { ...st, error }));
            };
            child.stdout?.on("data", (c: Buffer | string) =>
                drain(typeof c === "string" ? c : stdoutDec.write(c)),
            );
            child.once("error", (e) => {
                st.turnError = e.message;
                finalize(null, null);
            });
            child.once("close", finalize);
        });
    }
}
