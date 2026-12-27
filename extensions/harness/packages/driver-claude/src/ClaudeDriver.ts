import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverAuthStatus,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    ExecutionMode,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    ThreadPlanStep,
    ThreadRecord,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asOptionalString,
    BaseWarmCliHandle,
    buildChildEnv as buildBaseChildEnv,
    buildDriverDevShellContext,
    buildMcpHeaders,
    collectReasoningLevels,
    compactObj,
    defaultProcessSpawner,
    formatErrorMessage,
    formatSelectedUserInput,
    isPlanUpdateToolName,
    isRecord,
    loadAttachmentBlocks,
    normalizeElicitationOptions,
    normalizePlanStatus,
    normalizePlanToolBaseName,
    parsePlanStepsFromPayload,
    pickNumber,
    pickString,
    terminateChildProcess,
    toJsonValue,
    WarmProcessPool,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type DriverUserInputResponse,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    buildQuotaWindow,
    formatClaudeControlRequest,
    formatClaudeControlResponse,
    formatClaudeUserMessage,
    parseClaudeStreamLine,
    parseSlashCommands,
    type ClaudeAssistantToolUse,
    type ClaudeControlRequestEvent,
    type ClaudeUserImageBlock,
} from "./StreamJson.js";

export const CLAUDE_MODES = ["plan", "supervised", "workspace-auto", "full-auto"] as const;
export const CLAUDE_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_STRICT_HELPER_TOOLS = ["AskUserQuestion", "TodoWrite", "Skill", "ToolSearch"];
export const CLAUDE_STRICT_WEB_TOOLS = ["WebSearch", "WebFetch"];

export const CLAUDE_DEFAULT_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = (
    [
        ["compact", "Compact conversation history to free context"],
        ["clear", "Clear current conversation context"],
        ["review", "Review changes in the current workspace"],
        ["plan", "Create a step-by-step plan before making edits"],
    ] as const
).map(([name, description]) => ({ name, description, source: "provider" }));

export const CLAUDE_DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = (
    [
        ["claude-sonnet-4-6", "Claude Sonnet 4.6", "medium"],
        ["claude-opus-4-6", "Claude Opus 4.6", "high"],
        ["claude-haiku-4-5", "Claude Haiku 4.5", "low"],
    ] as const
).map(([id, label, defaultEffort]) => ({
    id,
    label,
    contextWindow: 200_000,
    reasoningLevels: CLAUDE_REASONING_LEVELS,
    defaultEffort,
    supportsVision: true,
}));

export const CLAUDE_DRIVER_CAPABILITIES: DriverCapabilities = {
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

const BASE_STREAM_ARGS =
    "--print --verbose --input-format stream-json --output-format stream-json".split(" ");
const PROBE_ARGS = [
    ...BASE_STREAM_ARGS,
    "--settings",
    '{"disableAllHooks":true}',
    "--mcp-config",
    '{"mcpServers":{}}',
];
const STRICT_DISALLOWED = new Set(
    "Bash Edit Write Read MultiEdit NotebookEdit Glob Grep Agent Task".split(" "),
);
const STRICT_ALWAYS_HELPERS = new Set(["Skill", "ToolSearch", "TodoWrite"]);
const VALID_EFFORTS = new Set<ReasoningEffort>(CLAUDE_REASONING_LEVELS);
const STRICT_DENY_MSG =
    "Local filesystem/shell built-in tools are disabled in Full DevShell mode. Use mcp__devshell-harness__ds_* tools instead.";
const ASK_CANCELLED_MSG = "User cancelled interactive question.";
const ACCT_KEYS = ["email", "subscriptionType", "tokenSource", "apiKeySource", "apiProvider"];
const SUB_TIERS: Record<string, string> = Object.fromEntries(
    "max:Max max5x:Max maxplan:Max max5:Max max20x:Ultra max20:Ultra enterprise:Enterprise team:Team pro:Pro free:Free"
        .split(" ")
        .map((p) => p.split(":")),
);

export interface ClaudeDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    tempDir?: string;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
    hasManagedMcpConfig?: () => Promise<boolean>;
}

type InitAccount = Partial<Record<string, string>>;
interface InitProbeData {
    readonly version?: string;
    readonly models: readonly ModelDescriptor[];
    readonly commands: readonly SlashCommandDescriptor[];
    readonly account?: InitAccount;
}
type UsageResp =
    | { readonly ok: true; readonly payload: Record<string, unknown> }
    | { readonly ok: false; readonly error: string };
type ControlProbeResult =
    | { readonly ok: true; readonly init: InitProbeData; readonly usageResponse?: UsageResp }
    | { readonly ok: false; readonly installed: boolean; readonly error: string };

const rmDirQuiet = (dir?: string): Promise<void> =>
    dir ? rm(dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve();
const writableStdin = (c: ManagedChildProcess) =>
    c.stdin && !c.stdin.destroyed && c.stdin.writable && !c.stdin.writableEnded
        ? c.stdin
        : undefined;

export const hasClaudeManagedMcpConfig = (platform: NodeJS.Platform = process.platform) => {
    const p =
        platform === "darwin"
            ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
            : platform === "win32"
              ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
              : "/etc/claude-code/managed-mcp.json";
    return access(p).then(
        () => true,
        () => false,
    );
};

export const buildClaudeStrictToolsWhitelist = (keepWeb?: boolean): string =>
    [...CLAUDE_STRICT_HELPER_TOOLS, ...(keepWeb !== false ? CLAUDE_STRICT_WEB_TOOLS : [])].join(
        ",",
    );

export function inferClaudeContextWindow(modelId: string, desc?: string, label?: string): number {
    const text = `${modelId} ${label ?? ""} ${desc ?? ""}`;
    if (/\[\s*1m\s*\]|\b1m\b|1,000,000/iu.test(text)) return 1_000_000;
    return /\b(?:262k|256k)\b|262,?144/iu.test(text) ? 262_144 : 200_000;
}

export function isCustomAnthropicBaseUrl(baseUrl: string | undefined): boolean {
    const s = baseUrl?.trim();
    if (!s) return false;
    try {
        const host = new URL(s).hostname.toLowerCase();
        return host !== "api.anthropic.com" && !host.endsWith(".anthropic.com");
    } catch {
        return true;
    }
}

class WarmClaudeProcessHandle extends BaseWarmCliHandle {
    private readonly outDec = new StringDecoder("utf8");
    private outBuf = "";
    private exitInfo?: [number | null, NodeJS.Signals | null, Error?];
    private onLine?: (line: string) => void;
    private onExit?: (code: number | null, sig: NodeJS.Signals | null, err?: Error) => void;
    private mcpCleanup?: Promise<void>;
    private closePromise?: Promise<void>;

    constructor(
        child: ManagedChildProcess,
        abortGraceMs: number,
        private readonly mcpDir?: string,
        public sessionId?: string,
        public activeModel?: string,
    ) {
        super(child, abortGraceMs);
        const finishExit = (code: number | null, sig: NodeJS.Signals | null, err?: Error) => {
            this.exited = true;
            this.exitInfo = [code, sig, err ?? this.exitInfo?.[2]];
            if (this.onExit) this.onExit(code, sig, this.exitInfo[2]);
            else if (this.mcpDir) void (this.mcpCleanup ??= rmDirQuiet(this.mcpDir));
        };
        child.stdout?.on("data", (c: Buffer | string) => {
            this.outBuf += typeof c === "string" ? c : this.outDec.write(c);
            this.drainOut(false);
        });
        child.stdout?.on("error", (err) => finishExit(null, null, err));
        child.stdin?.on("error", () => {});
        child.once("error", (err) => finishExit(null, null, err));
        child.once("close", (code, sig) => {
            this.flushStderr();
            this.drainOut(true);
            finishExit(code, sig);
        });
    }

    get hasExited(): boolean {
        return this.exited;
    }

    get lastStderr(): string {
        return this.stderrBuffer;
    }

    private drainOut(flush: boolean): void {
        if (flush) this.outBuf += this.outDec.end();
        for (let i = this.outBuf.indexOf("\n"); i !== -1; i = this.outBuf.indexOf("\n")) {
            const line = this.outBuf.slice(0, i);
            this.outBuf = this.outBuf.slice(i + 1);
            this.onLine?.(line);
            if (this.closed) return;
        }
        if (flush && this.outBuf.trim() && !this.closed) {
            this.onLine?.(this.outBuf);
            this.outBuf = "";
        }
    }

    attachTurn(
        onLine: (l: string) => void,
        onExit: (c: number | null, s: NodeJS.Signals | null, e?: Error) => void,
    ): void {
        this.resetStderr();
        this.onLine = onLine;
        this.onExit = onExit;
        if (this.outBuf) this.drainOut(false);
        if (this.exited) onExit(...(this.exitInfo ?? [null, null, undefined]));
    }

    detachTurn(): void {
        this.onLine = this.onExit = undefined;
    }

    override isAlive(): boolean {
        return super.isAlive() && Boolean(writableStdin(this.child));
    }

    close(): Promise<void> {
        if (this.closePromise) return this.closePromise;
        this.closed = true;
        this.detachTurn();
        return (this.closePromise = (async () => {
            this.terminateIfRunning();
            await (this.mcpDir ? (this.mcpCleanup ??= rmDirQuiet(this.mcpDir)) : undefined);
        })());
    }
}

const readIdField = (obj: unknown, keys: readonly string[]): string | undefined => {
    if (!isRecord(obj)) return undefined;
    for (const k of keys) {
        const v =
            asOptionalString(obj[k]) ??
            (asNumber(obj[k]) !== undefined ? String(obj[k]) : undefined);
        if (v) return v;
    }
    return undefined;
};

class ClaudePlanTracker {
    private steps: ThreadPlanStep[] = [];
    private nextSeq = 1;
    private readonly pendingCreates = new Map<string, string>();

    private syncSeq(id: string): void {
        const n = Number.parseInt(id.replace(/^#/u, ""), 10);
        if (Number.isFinite(n) && n >= this.nextSeq) this.nextSeq = n + 1;
    }

    private pickDetail(
        inp: Record<string, unknown>,
        title?: string,
        status?: ThreadPlanStep["status"],
    ): string | undefined {
        const [desc, active] = [
            asOptionalString(inp.description),
            asOptionalString(inp.activeForm),
        ];
        return (
            asOptionalString(inp.detail) ??
            (desc && desc !== title ? desc : undefined) ??
            (status === "in_progress" && active && active !== title ? active : undefined)
        );
    }

    applyToolUse(block: ClaudeAssistantToolUse): ThreadPlanStep[] | undefined {
        const base = normalizePlanToolBaseName(block.name);
        if (isPlanUpdateToolName(base)) {
            const parsed = parsePlanStepsFromPayload(block.input, { defaultIdPrefix: "" });
            if (parsed === undefined) return undefined;
            this.steps = parsed;
            this.steps.forEach((s) => this.syncSeq(s.id));
            return [...this.steps];
        }
        if (!isRecord(block.input)) return undefined;
        const inp = block.input;

        if (base === "taskcreate" || base === "task_create") {
            const title = pickString(inp, "subject", "title", "content", "description");
            if (!title) return undefined;
            const id = readIdField(inp, ["id", "taskId", "task_id"]) || String(this.nextSeq++);
            this.syncSeq(id);
            const status = normalizePlanStatus(inp.status ?? "pending");
            const detail = this.pickDetail(inp, title, status);
            this.upsertStep(id, title, status, detail);
            this.pendingCreates.set(block.id, id);
            return [...this.steps];
        }
        if (base !== "taskupdate" && base !== "task_update") return undefined;
        const rawId = readIdField(inp, ["taskId", "task_id", "id"]);
        if (!rawId) return undefined;
        const normId = rawId.replace(/^#/u, "");
        const idx = this.steps.findIndex(
            (s) => s.id === rawId || s.id.replace(/^#/u, "") === normId,
        );
        if (/^(deleted|delete|removed)$/iu.test(asOptionalString(inp.status) ?? "")) {
            if (idx < 0) return undefined;
            this.steps.splice(idx, 1);
            return [...this.steps];
        }
        const prev = idx >= 0 ? this.steps[idx] : undefined;
        const title =
            pickString(inp, "subject", "title", "content") || prev?.title || `Task ${normId}`;
        const status =
            inp.status !== undefined
                ? normalizePlanStatus(inp.status)
                : (prev?.status ?? "pending");
        if (idx < 0) this.syncSeq(normId);
        this.upsertStep(
            prev?.id ?? normId,
            title,
            status,
            this.pickDetail(inp, title, status) ?? prev?.detail,
            idx,
        );
        return [...this.steps];
    }

    private upsertStep(
        id: string,
        title: string,
        status: ThreadPlanStep["status"],
        detail?: string,
        idx = this.steps.findIndex((s) => s.id === id),
    ): void {
        const step: ThreadPlanStep = { id, title, status, ...compactObj({ detail }) };
        if (idx >= 0) this.steps[idx] = step;
        else this.steps.push(step);
    }

    applyToolResult(
        toolUseId: string,
        content: string,
        isError: boolean,
    ): ThreadPlanStep[] | undefined {
        const createdId = this.pendingCreates.get(toolUseId);
        this.pendingCreates.delete(toolUseId);
        if (createdId === undefined || isError) return undefined;
        const trimmed = content.trim();
        let canonicalId: string | undefined;
        if (trimmed.startsWith("{")) {
            try {
                canonicalId = readIdField(JSON.parse(trimmed), ["id", "taskId", "task_id"]);
            } catch {
                /* regex fallback */
            }
        }
        canonicalId ??= /\bTask\s*#?([A-Za-z0-9_-]+)\b/iu.exec(trimmed)?.[1]?.trim() || undefined;
        const idx =
            canonicalId && canonicalId !== createdId
                ? this.steps.findIndex((s) => s.id === createdId)
                : -1;
        if (idx < 0 || !canonicalId) return undefined;
        this.steps[idx] = { ...this.steps[idx], id: canonicalId };
        this.syncSeq(canonicalId);
        return [...this.steps];
    }
}

function formatClaudeToolStart(
    block: ClaudeAssistantToolUse,
    mcpBridge?: DriverMcpInjection,
): { toolName: string; source: ToolCallSource; input: JsonValue } {
    if (block.name !== "Agent" && block.name !== "Task") {
        const isBridge = Boolean(
            mcpBridge && block.name.startsWith(`mcp__${mcpBridge.serverName}__`),
        );
        const source: ToolCallSource = isBridge
            ? "bridge"
            : block.name.startsWith("mcp__")
              ? "mcp"
              : "builtin";
        return { toolName: block.name, source, input: block.input };
    }
    const obj = isRecord(block.input) ? block.input : {};
    const sub = pickString(obj, "subagent_type", "subagentType");
    const prompt = asOptionalString(obj.prompt)?.replace(/\s+/gu, " ");
    const truncated =
        prompt && (prompt.length <= 140 ? prompt : `${prompt.slice(0, 139).trimEnd()}…`);
    const description = asOptionalString(obj.description) ?? truncated;
    const summary =
        [sub ? `[${sub}]` : "", description ?? ""].filter(Boolean).join(" ") || block.name;
    return {
        toolName: sub ? `${block.name} (${sub})` : block.name,
        source: "builtin",
        input: toJsonValue({ ...obj, ...compactObj({ subagent_type: sub, description }), summary }),
    };
}

async function createTempMcpConfig(
    baseTempDir: string,
    mcpBridge: DriverMcpInjection,
): Promise<{ dirPath: string; filePath: string }> {
    const headers = buildMcpHeaders(mcpBridge, { defaultExposure: "deferred" });
    const dirPath = await mkdtemp(join(baseTempDir, "devshell-claude-mcp-"));
    const filePath = join(dirPath, "mcp-config.json");
    try {
        const srv = { type: "http", url: mcpBridge.endpointUrl, headers };
        await writeFile(
            filePath,
            JSON.stringify({ mcpServers: { [mcpBridge.serverName]: srv } }, null, 2),
            { encoding: "utf8", mode: 0o600 },
        );
        return { dirPath, filePath };
    } catch (err) {
        await rmDirQuiet(dirPath);
        throw err;
    }
}

function buildChildEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    instance: DriverInstanceConfig,
    forProbe = false,
): Record<string, string> {
    const env = buildBaseChildEnv(baseEnv, instance.envKeys, instance.extraEnv);
    if (!forProbe) return env;
    delete env.FORCE_CODE_TERMINAL;
    return Object.assign(env, {
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    });
}

function resolveAuthStatus(account: InitAccount | undefined, baseUrl?: string): DriverAuthStatus {
    const custom = isCustomAnthropicBaseUrl(baseUrl);
    if (!account) {
        return custom
            ? {
                  status: "unknown",
                  label: "Custom API endpoint",
                  ...compactObj({ endpoint: baseUrl }),
              }
            : { status: "unknown" };
    }
    const thirdParty = account.apiProvider !== undefined && account.apiProvider !== "firstParty";
    const hasKey = Boolean(account.apiKeySource) && account.apiKeySource !== "none";
    const tok = account.tokenSource?.toLowerCase().replace(/[\s_-]+/gu, "") ?? "";
    const noIdentity = !custom && !thirdParty && account.tokenSource === "none" && !hasKey;
    if (noIdentity && !account.email && !account.subscriptionType) {
        return { status: "unauthenticated", label: "Claude CLI" };
    }
    let label = "Claude CLI";
    if (account.apiProvider === "bedrock") label = "Amazon Bedrock";
    else if (thirdParty && account.apiProvider !== "gateway") label = "Cloud provider";
    else if (custom) label = "Custom API endpoint";
    else if (hasKey || /^(apikey|anthropicapikey|anthropicauthtoken)$/u.test(tok)) {
        label = "Claude API Key";
    } else if (account.subscriptionType) {
        const sub = account.subscriptionType;
        const key = sub
            .toLowerCase()
            .replace(/[\s_-]+/gu, "")
            .replace(/^claude|subscription$/gu, "");
        const title = sub
            .split(/[\s_-]+/gu)
            .filter(Boolean)
            .map((p) => p[0].toUpperCase() + p.slice(1).toLowerCase())
            .join(" ");
        label = `Claude ${SUB_TIERS[key] ?? title} Subscription`;
    }
    return {
        status: "authenticated",
        label,
        ...compactObj({ email: account.email, endpoint: baseUrl }),
    };
}

function parseInitializeResponse(payload: Record<string, unknown>): InitProbeData {
    const rawModels = Array.isArray(payload.models) ? payload.models.filter(isRecord) : [];
    const defRes = asOptionalString(
        rawModels.find((e) => asOptionalString(e.value) === "default")?.resolvedModel,
    );
    const seen = new Set<string>();
    const models: ModelDescriptor[] = [];
    for (const e of rawModels) {
        const id = asOptionalString(e.value);
        if (!id || id === "default" || seen.has(id)) continue;
        seen.add(id);
        const [label, description] = [
            asOptionalString(e.displayName),
            asOptionalString(e.description),
        ];
        const levels = new Set<ReasoningEffort>();
        for (const l of Array.isArray(e.supportedEffortLevels) ? e.supportedEffortLevels : []) {
            const eff = asOptionalString(l)?.toLowerCase() as ReasoningEffort | undefined;
            if (eff && VALID_EFFORTS.has(eff)) levels.add(eff);
        }
        const cw = pickNumber(e, "contextWindow", "context_window");
        const isDefault =
            defRes && (id === defRes || asOptionalString(e.resolvedModel) === defRes)
                ? true
                : undefined;
        models.push({
            id,
            ...compactObj({ label, description, isDefault }),
            contextWindow:
                cw && cw > 0 ? Math.floor(cw) : inferClaudeContextWindow(id, description, label),
            reasoningLevels: levels.size ? [...levels] : CLAUDE_REASONING_LEVELS,
            supportsVision: true,
        });
    }
    const acct = isRecord(payload.account) ? payload.account : undefined;
    const account: InitAccount | undefined = acct
        ? Object.fromEntries(
              ACCT_KEYS.map((k) => [k, asOptionalString(acct[k])]).filter(([, v]) => v),
          )
        : undefined;
    return {
        models,
        commands: parseSlashCommands(payload.commands) ?? [],
        ...compactObj({ version: asOptionalString(payload.claude_code_version), account }),
    };
}

function buildModelDescriptors(
    discovered: readonly ModelDescriptor[],
    configured?: readonly string[],
): readonly ModelDescriptor[] {
    const seen = new Set<string>();
    const base = discovered.length ? discovered : CLAUDE_DEFAULT_MODEL_DESCRIPTORS;
    const extra: ModelDescriptor[] = (configured ?? []).flatMap((r) => {
        const id = r.trim();
        return id
            ? [
                  {
                      id,
                      contextWindow: inferClaudeContextWindow(id),
                      reasoningLevels: CLAUDE_REASONING_LEVELS,
                      supportsVision: true,
                  },
              ]
            : [];
    });
    return [...base, ...extra].filter((m) =>
        m.id && !seen.has(m.id) ? Boolean(seen.add(m.id)) : false,
    );
}

function parseGetUsagePayload(
    payload: Record<string, unknown>,
    checkedAt: string,
    accountEmail?: string,
): DriverUsageLimits {
    const rl = isRecord(payload.rate_limits) ? payload.rate_limits : undefined;
    const base = { checkedAt, source: "active_probe" as const, ...compactObj({ accountEmail }) };
    if (asBoolean(payload.rate_limits_available) === false || !rl) {
        return {
            ...base,
            windows: [],
            unsupported: true,
            message: "Subscription quota windows are not available for this Claude account.",
        };
    }
    const windows: UsageQuotaWindow[] = [];
    const add = (
        id: string,
        kind: UsageQuotaWindow["kind"],
        label: string,
        rawPct: unknown,
        mins: number,
        reset?: unknown,
    ) => {
        const pct = asNumber(rawPct);
        if (pct !== undefined) windows.push(buildQuotaWindow(id, kind, label, pct, mins, reset));
    };
    const std = [
        ["five_hour", "session", "5-Hour Session", 300],
        ["seven_day", "weekly", "7-Day Weekly", 10_080],
    ] as const;
    for (const [k, kind, label, mins] of std) {
        const e = rl[k];
        if (isRecord(e)) add(k, kind, label, e.utilization, mins, e.resets_at ?? e.resetsAt);
    }
    for (const [i, e] of (Array.isArray(rl.model_scoped) ? rl.model_scoped : []).entries()) {
        const name = isRecord(e) ? asOptionalString(e.display_name) : undefined;
        if (!isRecord(e) || !name) continue;
        const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "_")
            .replace(/^_|_$/gu, "");
        add(
            `model_scoped_${slug || i}`,
            "weekly",
            name,
            e.utilization,
            10_080,
            e.resets_at ?? e.resetsAt,
        );
    }
    const extra = isRecord(rl.extra_usage) ? rl.extra_usage : undefined;
    if (extra && asBoolean(extra.is_enabled) === true) {
        const [used, limit] = [asNumber(extra.used_credits), asNumber(extra.monthly_limit)];
        const pct =
            used !== undefined && limit && limit > 0 ? (used / limit) * 100 : extra.utilization;
        add("monthly_spend", "monthly", "Monthly Spend", pct, 43_200);
    }
    return { ...base, windows };
}

async function prepareUserPayload(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): Promise<{ text: string; images: ClaudeUserImageBlock[] }> {
    if (!attachments?.length) return { text: inputText, images: [] };
    const { images: loaded, refs } = await loadAttachmentBlocks(attachments);
    const images: ClaudeUserImageBlock[] = loaded.map((img) => ({
        mediaType: img.mimeType,
        data: img.base64Data,
    }));
    const refLine = `[Attachments: ${refs.join("; ")}]`;
    return { text: inputText ? `${inputText}\n\n${refLine}` : refLine, images };
}

function appendSegment(existing: string, segment: string, isNew: boolean): string {
    if (!segment || !isNew || !existing || existing.endsWith("\n\n") || segment.startsWith("\n\n"))
        return existing + segment;
    return existing.endsWith("\n") || segment.startsWith("\n")
        ? `${existing}\n${segment}`
        : `${existing}\n\n${segment}`;
}

async function runAskUserQuestions(
    parsed: ClaudeControlRequestEvent,
    askUserInput: NonNullable<DriverTurnContext["requestUserInput"]>,
    isInactive: () => boolean,
    reply: (decision: ApprovalDecision, input?: JsonValue, denyMsg?: string) => void,
): Promise<void> {
    const obj = isRecord(parsed.input) ? parsed.input : {};
    const rawArr: unknown[] = Array.isArray(obj.questions) ? obj.questions : [];
    const validArr = rawArr.filter(
        (q): q is Record<string, unknown> => isRecord(q) && Boolean(asOptionalString(q.question)),
    );
    const items = validArr.length ? validArr : [obj];
    const answers: Record<string, string> = {};

    for (const raw of items) {
        if (isInactive()) return;
        const prompt = asOptionalString(raw.question) ?? parsed.summary;
        const { options, idToLabel } = normalizeElicitationOptions(raw.options, {
            dedupeWithIndex: true,
        });
        const resp: DriverUserInputResponse = await askUserInput({
            prompt,
            source: "driver",
            allowFreeText: true,
            ...compactObj({
                header: asOptionalString(raw.header),
                options: options.length ? options : undefined,
                multiSelect: asBoolean(raw.multiSelect) ?? asBoolean(raw.multi_select),
            }),
        }).catch(() => ({ cancelled: true }));
        if (resp.cancelled) {
            if (!isInactive()) reply("deny", parsed.input, ASK_CANCELLED_MSG);
            return;
        }
        const { selectedLabels: labels, freeText: free } = formatSelectedUserInput(resp, idToLabel);
        const joined = labels.join(", ");
        answers[prompt] = !labels.length
            ? free
            : !free || free === joined || labels.includes(free)
              ? joined
              : `${joined}; ${free}`;
    }
    if (!isInactive()) reply("approve", toJsonValue({ ...obj, answers }));
}

interface TurnRunnerConfig {
    handle: WarmClaudeProcessHandle;
    context: DriverTurnContext;
    fingerprint: string;
    executionMode: ExecutionMode;
    approvalProfile: ApprovalProfile;
    mcpBridge?: DriverMcpInjection;
    hasApiKey: boolean;
    abortGraceMs: number;
    activeTurns: Map<string, ClaudeTurnRunner>;
    warmPool: WarmProcessPool<WarmClaudeProcessHandle>;
}

const RATE_LIMIT_ERR_RE =
    /\b429\b|rate[\s_-]?limit|too many requests|overloaded|usage[\s_-]?limit|limit reached/iu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/u;

class ClaudeTurnRunner {
    private externalSessionId?: string;
    private assistantText = "";
    private tokenUsage?: TokenUsage;
    private stepUsage?: TokenUsage;
    private rateLimitResetAt?: string;
    private lastRateLimitResetAt?: string;
    private resultError?: string;
    private spawnError?: Error;
    private receivedResult = false;
    private settled = false;
    private aborted = false;
    private stdinClosed = false;
    private pendingSteers = 0;
    private abortTimer?: ReturnType<typeof setTimeout>;
    private seq = { assistant: 0, thinking: 0 };
    private itemId: { assistant?: string; thinking?: string } = {};
    private streamed = { assistant: false, thinking: false };
    private readonly emittedTools = new Set<string>();
    private readonly toolStarts = new Map<string, number>();
    private readonly progressText = new Map<string, string>();
    private readonly planTracker = new ClaudePlanTracker();
    private readonly rateLimits = new Map<string, UsageQuotaWindow>();
    private readonly pendingControls = new Set<Promise<void>>();
    private readonly approvalCtrl = new AbortController();
    private readonly interruptId: string;
    private readonly onAbort = () => this.abort();
    private resolveTurn!: (result: DriverTurnResult) => void;

    constructor(private readonly cfg: TurnRunnerConfig) {
        this.externalSessionId = cfg.context.thread.externalSessionId ?? cfg.handle.sessionId;
        this.interruptId = `interrupt-${cfg.context.turnId}`;
    }

    run(userPayload: {
        text: string;
        images: readonly ClaudeUserImageBlock[];
    }): Promise<DriverTurnResult> {
        const { handle, context, activeTurns } = this.cfg;
        return new Promise<DriverTurnResult>((resolve) => {
            this.resolveTurn = resolve;
            activeTurns.set(context.thread.id, this);
            context.signal.addEventListener("abort", this.onAbort, { once: true });
            handle.attachTurn(
                (line) => this.handleLine(line),
                (code, sig, err) => {
                    if (err) this.spawnError = err;
                    this.finish(code, sig, false);
                },
            );
            if (context.signal.aborted) {
                this.abort();
                return this.finish(null, null, false);
            }
            try {
                const stdin = writableStdin(handle.child);
                if (!stdin) throw new Error("Claude child process stdin is not writable");
                stdin.write(formatClaudeUserMessage(userPayload.text, userPayload.images));
            } catch (err) {
                this.spawnError = err instanceof Error ? err : new Error(String(err));
                this.finish(null, null, false);
            }
        });
    }

    steer(message: string): boolean {
        if (this.aborted || this.settled) return false;
        this.pendingSteers += 1;
        if (this.writeStdin(formatClaudeUserMessage(message))) return true;
        this.pendingSteers = Math.max(0, this.pendingSteers - 1);
        return false;
    }

    abort(): void {
        if (this.aborted) return;
        this.aborted = true;
        if (!this.approvalCtrl.signal.aborted)
            this.approvalCtrl.abort(this.cfg.context.signal.reason);
        if (this.settled || this.cfg.handle.hasExited) return;
        const afterGrace = (fn: () => void) => {
            clearTimeout(this.abortTimer);
            this.abortTimer = setTimeout(fn, this.cfg.abortGraceMs);
            this.abortTimer.unref?.();
        };
        const escalate = () => {
            if (this.settled || this.cfg.handle.hasExited) return;
            try {
                this.cfg.handle.child.kill("SIGINT");
            } catch {
                /* exited */
            }
            afterGrace(() => {
                if (!this.settled && !this.cfg.handle.hasExited)
                    terminateChildProcess(this.cfg.handle.child, this.cfg.abortGraceMs);
            });
        };
        const req = formatClaudeControlRequest(this.interruptId, { subtype: "interrupt" });
        if (!this.writeStdin(req)) return escalate();
        afterGrace(escalate);
    }

    private isInactive = (): boolean =>
        this.aborted ||
        this.settled ||
        this.cfg.handle.hasExited ||
        this.approvalCtrl.signal.aborted;

    private writeStdin = (payload: string): boolean => {
        const stdin = !this.stdinClosed ? writableStdin(this.cfg.handle.child) : undefined;
        if (!stdin) return false;
        try {
            stdin.write(payload);
            return true;
        } catch {
            return false;
        }
    };

    private closeStdin(): void {
        this.stdinClosed = true;
        try {
            writableStdin(this.cfg.handle.child)?.end();
        } catch {
            /* closed */
        }
    }

    private finish(code: number | null, signal: NodeJS.Signals | null, tryPool: boolean): void {
        if (this.settled || (tryPool && !this.aborted && this.pendingSteers > 0)) return;
        const { handle, context, fingerprint, warmPool, activeTurns } = this.cfg;
        const canPool =
            tryPool &&
            !this.aborted &&
            !context.signal.aborted &&
            !this.resultError &&
            !this.spawnError &&
            handle.isAlive();

        this.settled = true;
        if (!canPool) this.stdinClosed = true;
        clearTimeout(this.abortTimer);
        this.abortTimer = undefined;
        if (!this.approvalCtrl.signal.aborted) this.approvalCtrl.abort();
        context.signal.removeEventListener("abort", this.onAbort);
        if (activeTurns.get(context.thread.id) === this) activeTurns.delete(context.thread.id);
        handle.detachTurn();

        const base = {
            assistantText: this.assistantText || undefined,
            externalSessionId: this.externalSessionId,
            tokenUsage: this.tokenUsage,
            ...compactObj({ rateLimitResetAt: this.rateLimitResetAt }),
        };
        if (canPool) {
            warmPool.release(context.thread.id, fingerprint, handle);
            return this.resolveTurn({ status: "completed", ...base });
        }
        let result: DriverTurnResult = { status: "completed", ...base };
        if (this.aborted || context.signal.aborted) result = { status: "aborted", ...base };
        else if (this.spawnError)
            result = { status: "failed", error: this.spawnError.message, ...base };
        else if (this.resultError) result = { status: "failed", error: this.resultError, ...base };
        else if (
            !this.receivedResult &&
            ((code !== null && code !== 0) || (code === null && signal))
        ) {
            const fallback = signal
                ? `Claude process terminated by signal ${signal}`
                : `Claude process exited with code ${code ?? -1}`;
            result = { status: "failed", error: handle.lastStderr.trim() || fallback, ...base };
        }
        void handle.close().finally(() => this.resolveTurn(result));
    }

    private syncSessionId(sessionId?: string): void {
        if (!sessionId) return;
        this.cfg.handle.sessionId = sessionId;
        if (sessionId !== this.externalSessionId) {
            this.externalSessionId = sessionId;
            this.cfg.context.emit({ type: "external_session", externalSessionId: sessionId });
        }
    }

    private emitDelta(kind: "assistant" | "thinking", delta: string): void {
        if (kind === "assistant")
            this.assistantText = appendSegment(this.assistantText, delta, !this.itemId.assistant);
        const itemId = (this.itemId[kind] ??=
            `${this.cfg.context.turnId}:${kind}:${++this.seq[kind]}`);
        this.cfg.context.emit({
            type: kind === "assistant" ? "assistant_delta" : "thinking_delta",
            itemId,
            delta,
        });
    }

    private handleControlRequest(parsed: ClaudeControlRequestEvent): void {
        if (this.isInactive()) return;
        const { executionMode, approvalProfile, mcpBridge, context } = this.cfg;
        const { requestId, toolName, input, summary, permissionSuggestions } = parsed;
        const reply = (
            decision: ApprovalDecision,
            updInput: JsonValue = input,
            denyMsg?: string,
            sugg?: readonly JsonValue[],
        ) => {
            this.writeStdin(
                formatClaudeControlResponse(requestId, decision, updInput, sugg, denyMsg),
            );
        };
        const track = (task: Promise<void>) => {
            this.pendingControls.add(task);
            void task.finally(() => this.pendingControls.delete(task));
        };

        if (executionMode === "devshell-strict" && STRICT_DISALLOWED.has(toolName))
            return reply("deny", input, STRICT_DENY_MSG);
        if (toolName === "AskUserQuestion") {
            if (!context.requestUserInput) return reply("deny", input, ASK_CANCELLED_MSG);
            return track(
                runAskUserQuestions(parsed, context.requestUserInput, this.isInactive, reply),
            );
        }
        const isMcp =
            toolName.startsWith("mcp__devshell-harness__") ||
            Boolean(mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`));
        const isHelper =
            STRICT_ALWAYS_HELPERS.has(toolName) ||
            (CLAUDE_STRICT_WEB_TOOLS.includes(toolName) &&
                (executionMode !== "devshell-strict" || context.strictKeepWebSearch !== false));
        if (isMcp || (approvalProfile === "full-auto" && isHelper)) return reply("approve");

        track(
            context
                .requestApproval({
                    source: "driver",
                    toolName,
                    summary,
                    input,
                    signal: this.approvalCtrl.signal,
                })
                .catch((): ApprovalDecision => "deny")
                .then((decision) => {
                    if (!this.isInactive())
                        reply(decision, input, undefined, permissionSuggestions);
                }),
        );
    }

    private handleLine(line: string): void {
        const { context, mcpBridge, handle } = this.cfg;
        const parsed = parseClaudeStreamLine(line, handle.activeModel);
        if (!parsed) return;
        const emit = context.emit;
        const emitUsage = (u: TokenUsage, emitStep = true) => {
            const ttl = this.cfg.hasApiKey ? 300_000 : 3_600_000;
            const exp =
                (u.cacheCreationTokens ?? 0) > 0 ||
                (context.refreshPromptCacheTtlOnRead === true && (u.cachedTokens ?? 0) > 0)
                    ? new Date(Date.now() + ttl).toISOString()
                    : undefined;
            this.tokenUsage = { ...u, ...compactObj({ promptCacheExpiresAt: exp }) };
            if (emitStep) emit({ type: "token_usage", ...this.tokenUsage });
        };
        const resetMsg = () => {
            this.streamed = { assistant: false, thinking: false };
            this.itemId = {};
        };

        switch (parsed.kind) {
            case "init":
                if (parsed.model) handle.activeModel = parsed.model;
                this.syncSessionId(parsed.sessionId);
                if (parsed.slashCommands?.length)
                    emit({ type: "available_commands", commands: parsed.slashCommands });
                break;
            case "stream_delta": {
                const kind = parsed.deltaType === "text" ? "assistant" : "thinking";
                this.streamed[kind] = true;
                this.emitDelta(kind, parsed.delta);
                break;
            }
            case "stream_usage": {
                const { usage: u, hasInputTokens: hi } = parsed;
                const prev = this.stepUsage;
                this.stepUsage =
                    parsed.phase === "message_start"
                        ? u
                        : {
                              inputTokens: hi
                                  ? u.inputTokens
                                  : (prev?.inputTokens ?? u.inputTokens),
                              outputTokens: u.outputTokens,
                              ...compactObj({
                                  cachedTokens:
                                      (hi ? u.cachedTokens : undefined) ?? prev?.cachedTokens,
                                  cacheCreationTokens:
                                      (hi ? u.cacheCreationTokens : undefined) ??
                                      prev?.cacheCreationTokens,
                              }),
                          };
                emitUsage(this.stepUsage);
                break;
            }
            case "assistant":
                for (const b of parsed.blocks) {
                    if (b.kind === "tool_use" && !this.emittedTools.has(b.id)) {
                        this.emittedTools.add(b.id);
                        this.toolStarts.set(b.id, Date.now());
                        emit({
                            type: "tool_start",
                            callId: b.id,
                            ...formatClaudeToolStart(b, mcpBridge),
                        });
                        const steps = this.planTracker.applyToolUse(b);
                        if (steps) emit({ type: "plan_updated", steps });
                    } else if (b.kind === "thinking" && !this.streamed.thinking && b.thinking)
                        this.emitDelta("thinking", b.thinking);
                    else if (b.kind === "text" && !this.streamed.assistant && b.text)
                        this.emitDelta("assistant", b.text);
                }
                resetMsg();
                break;
            case "tool_progress": {
                const { toolUseId, chunk, isCumulative } = parsed;
                const prev = this.progressText.get(toolUseId) ?? "";
                if (isCumulative && prev && (chunk === prev || prev.startsWith(chunk))) break;
                const isExt = Boolean(isCumulative && prev && chunk.startsWith(prev));
                this.progressText.set(toolUseId, isExt ? chunk : prev + chunk);
                emit({
                    type: "tool_progress",
                    callId: toolUseId,
                    chunk: isExt ? chunk.slice(prev.length) : chunk,
                });
                break;
            }
            case "user":
                for (const tr of parsed.toolResults) {
                    this.progressText.delete(tr.toolUseId);
                    const steps = this.planTracker.applyToolResult(
                        tr.toolUseId,
                        tr.content,
                        tr.isError,
                    );
                    if (steps) emit({ type: "plan_updated", steps });
                    const started = this.toolStarts.get(tr.toolUseId);
                    this.toolStarts.delete(tr.toolUseId);
                    emit({
                        type: "tool_end",
                        callId: tr.toolUseId,
                        durationMs:
                            started !== undefined ? Math.max(0, Date.now() - started) : undefined,
                        ...(tr.isError
                            ? { error: tr.content || "Tool execution failed" }
                            : { output: tr.content }),
                    });
                }
                break;
            case "rate_limit_event": {
                this.rateLimits.set(parsed.window.id, parsed.window);
                if (parsed.window.resetsAt) {
                    this.lastRateLimitResetAt = parsed.window.resetsAt;
                    if (parsed.status === "rejected" || parsed.window.usedPercent >= 100)
                        this.rateLimitResetAt = parsed.window.resetsAt;
                }
                const message =
                    parsed.status && parsed.status !== "allowed"
                        ? `Rate limit status: ${parsed.status}`
                        : undefined;
                emit({
                    type: "rate_limit_update",
                    limits: {
                        checkedAt: new Date().toISOString(),
                        windows: [...this.rateLimits.values()],
                        source: "passive_stream",
                        ...compactObj({ message }),
                    },
                });
                break;
            }
            case "control_response":
                if (parsed.requestId === this.interruptId && this.aborted) this.closeStdin();
                break;
            case "result":
                this.receivedResult = true;
                this.syncSessionId(parsed.sessionId);
                if (parsed.contextWindow !== undefined)
                    emit({
                        type: "driver_metadata_discovered",
                        contextWindow: parsed.contextWindow,
                    });
                if (parsed.usage) emitUsage(parsed.usage, !this.stepUsage);
                if (parsed.isError) {
                    this.resultError = parsed.errorMessage ?? "Claude turn failed";
                    if (RATE_LIMIT_ERR_RE.test(this.resultError))
                        this.rateLimitResetAt ??=
                            ISO_TS_RE.exec(this.resultError)?.[0] ?? this.lastRateLimitResetAt;
                } else if (!this.assistantText && parsed.resultText)
                    this.emitDelta("assistant", parsed.resultText);
                if (!this.aborted && this.pendingSteers > 0) {
                    this.pendingSteers -= 1;
                    resetMsg();
                } else if (this.aborted) {
                    this.closeStdin();
                    this.finish(null, null, false);
                } else if (!this.pendingControls.size || handle.hasExited) {
                    queueMicrotask(() => this.finish(null, null, true));
                } else {
                    const abortP = new Promise<void>((r) =>
                        this.approvalCtrl.signal.aborted
                            ? r()
                            : this.approvalCtrl.signal.addEventListener("abort", () => r(), {
                                  once: true,
                              }),
                    );
                    void Promise.race([Promise.allSettled([...this.pendingControls]), abortP]).then(
                        () => this.finish(null, null, true),
                    );
                }
                break;
            case "control_request":
                this.handleControlRequest(parsed);
                break;
            case "thread_title_updated":
                emit({ type: "thread_title_updated", title: parsed.title });
                break;
        }
    }
}

export class ClaudeCodeDriver implements EngineDriver {
    readonly kind = "claude" as const;
    readonly capabilities: DriverCapabilities = CLAUDE_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly tempDir: string;
    private readonly abortGraceMs: number;
    private readonly hasManagedMcp: () => Promise<boolean>;
    private readonly activeTurns = new Map<string, ClaudeTurnRunner>();
    private readonly warmPool: WarmProcessPool<WarmClaudeProcessHandle>;

    constructor(options: ClaudeDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 15_000;
        this.tempDir = options.tempDir ?? tmpdir();
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.hasManagedMcp = options.hasManagedMcpConfig ?? hasClaudeManagedMcpConfig;
        this.warmPool = new WarmProcessPool(
            compactObj({ idleTtlMs: options.warmProcessIdleTtlMs }),
        );
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        const res = await this.runControlProbe(instance, false, signal);
        const modelDescriptors = buildModelDescriptors(
            res.ok ? res.init.models : [],
            instance.models,
        );
        const base = {
            modelDescriptors,
            modes: [...CLAUDE_MODES],
            reasoningLevels: res.ok
                ? collectReasoningLevels(modelDescriptors, CLAUDE_REASONING_LEVELS)
                : [...CLAUDE_REASONING_LEVELS],
            commands:
                res.ok && res.init.commands.length
                    ? res.init.commands
                    : [...CLAUDE_DEFAULT_SLASH_COMMANDS],
        };
        if (!res.ok) {
            return {
                available: false,
                installed: res.installed,
                status: "error",
                detail: res.error,
                ...base,
            };
        }
        const baseUrl = asOptionalString(buildChildEnv(this.baseEnv, instance).ANTHROPIC_BASE_URL);
        const auth = resolveAuthStatus(res.init.account, baseUrl);
        const unauth = auth.status === "unauthenticated";
        const detail = unauth
            ? "Claude Code is not signed in. Run `claude auth login` or configure an API key."
            : undefined;
        return {
            available: !unauth,
            installed: true,
            status: unauth ? "error" : auth.status === "unknown" ? "warning" : "ready",
            ...compactObj({ detail, version: res.init.version }),
            models: modelDescriptors.map((d) => d.id),
            auth,
            ...base,
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (signal?.aborted) return buildModelDescriptors([], instance.models);
        const res = await this.runControlProbe(instance, false, signal);
        return buildModelDescriptors(res.ok ? res.init.models : [], instance.models);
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
        const baseUrl = asOptionalString(buildChildEnv(this.baseEnv, instance).ANTHROPIC_BASE_URL);
        if (isCustomAnthropicBaseUrl(baseUrl))
            return empty("Custom API endpoint does not report Claude subscription quota.", true);
        const res = await this.runControlProbe(instance, true, signal);
        if (!res.ok) return empty(res.error);
        if (!res.usageResponse) return empty("Claude CLI did not return a usage response.", true);
        if (!res.usageResponse.ok) {
            const err = res.usageResponse.error;
            const isRl = /\b429\b|rate[\s_-]?limit|too many requests|overloaded/iu.test(err);
            return empty(err || "Claude CLI rejected get_usage request.", isRl ? undefined : true);
        }
        return parseGetUsagePayload(res.usageResponse.payload, checkedAt, res.init.account?.email);
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) return { status: "aborted" };
        const { thread } = context;
        const command = instance.command ?? "claude";
        const env = buildChildEnv(this.baseEnv, instance);
        const cwd = thread.target.worktree?.path ?? thread.target.path;
        const modes = [thread.executionMode, context.capabilityBoundary?.executionMode];
        const executionMode: ExecutionMode = modes.includes("devshell-strict")
            ? "devshell-strict"
            : modes.includes("devshell-disabled")
              ? "devshell-disabled"
              : thread.executionMode;
        const mcpBridge = executionMode === "devshell-disabled" ? undefined : context.mcpBridge;
        const approvalProfile =
            context.approvalProfile ??
            thread.approvalProfile ??
            instance.defaultApprovalProfile ??
            "supervised";
        const model = thread.model ?? instance.model;
        const effort =
            context.reasoningEffort ?? thread.reasoningEffort ?? instance.defaultReasoningEffort;
        const appendSystemPrompt = buildDriverDevShellContext(context, {
            mcpToolPrefix: "mcp__devshell-harness__",
            executionMode,
            exposureMode: mcpBridge?.exposureMode,
            driverKind: "claude",
        });

        let mcpDir: string | undefined;
        let handle: WarmClaudeProcessHandle | undefined;
        try {
            context.emit({ type: "startup_phase", phase: "preparing_claude" });
            const [managedMcp, userPayload] = await Promise.all([
                this.hasManagedMcp(),
                prepareUserPayload(context.inputText, context.attachments),
            ]);
            if (context.signal.aborted) return { status: "aborted" };

            const mcpHeaders = Object.entries(mcpBridge?.headers ?? {})
                .filter(([k]) => k.toLowerCase() !== "authorization")
                .sort(([a], [b]) => a.localeCompare(b));
            const fingerprint = JSON.stringify([
                instance.id,
                command,
                cwd || "",
                executionMode,
                approvalProfile,
                model,
                effort,
                appendSystemPrompt,
                instance.args,
                mcpBridge && [
                    mcpBridge.endpointUrl,
                    mcpBridge.bearerToken,
                    mcpBridge.serverName,
                    mcpBridge.exposureMode,
                    mcpHeaders,
                ],
                executionMode === "devshell-strict"
                    ? [context.strictKeepWebSearch !== false, managedMcp]
                    : null,
            ]);

            const warm = this.warmPool.take(thread.id, fingerprint);
            if (warm) {
                if (
                    warm.isAlive() &&
                    (!warm.sessionId || warm.sessionId === thread.externalSessionId)
                )
                    handle = warm;
                else await warm.close();
            }

            if (!handle) {
                const mcp = mcpBridge
                    ? await createTempMcpConfig(this.tempDir, mcpBridge)
                    : undefined;
                mcpDir = mcp?.dirPath;
                if (context.signal.aborted) {
                    await rmDirQuiet(mcpDir);
                    return { status: "aborted" };
                }
                const args = [...BASE_STREAM_ARGS, "--include-partial-messages"];
                const add = (flag: string, ...vals: string[]) => {
                    if (!instance.args?.some((a) => a === flag || a.startsWith(`${flag}=`)))
                        args.push(flag, ...vals);
                };
                add("--permission-prompt-tool", "stdio");
                const pMode =
                    approvalProfile === "plan"
                        ? "plan"
                        : approvalProfile === "workspace-auto"
                          ? "acceptEdits"
                          : approvalProfile === "full-auto"
                            ? executionMode === "devshell-strict"
                                ? "acceptEdits"
                                : "bypassPermissions"
                            : undefined;
                if (pMode) {
                    add("--permission-mode", pMode);
                    if (pMode === "bypassPermissions") add("--allow-dangerously-skip-permissions");
                }
                if (effort && effort !== "none") add("--effort", effort);
                if (appendSystemPrompt) add("--append-system-prompt", appendSystemPrompt);
                if (thread.externalSessionId) args.push("--resume", thread.externalSessionId);
                if (model) args.push("--model", model);
                if (mcp?.filePath) args.push("--mcp-config", mcp.filePath);
                if (executionMode === "devshell-strict") {
                    add("--tools", buildClaudeStrictToolsWhitelist(context.strictKeepWebSearch));
                    if (!managedMcp) add("--strict-mcp-config");
                }
                if (instance.args?.length) args.push(...instance.args);

                context.emit({ type: "startup_phase", phase: "spawning_claude" });
                const child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
                handle = new WarmClaudeProcessHandle(
                    child,
                    this.abortGraceMs,
                    mcpDir,
                    thread.externalSessionId,
                    model,
                );
                mcpDir = undefined;
            }

            return await new ClaudeTurnRunner({
                handle,
                context,
                fingerprint,
                executionMode,
                approvalProfile,
                mcpBridge,
                hasApiKey: Boolean(env.ANTHROPIC_API_KEY),
                abortGraceMs: this.abortGraceMs,
                activeTurns: this.activeTurns,
                warmPool: this.warmPool,
            }).run(userPayload);
        } catch (err) {
            await rmDirQuiet(mcpDir);
            if (handle) await handle.close();
            return context.signal.aborted
                ? { status: "aborted" }
                : { status: "failed", error: formatErrorMessage(err) };
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        return this.activeTurns.get(threadId)?.steer(message) ?? false;
    }

    async generateText(
        instance: DriverInstanceConfig,
        prompt: string,
        systemPrompt?: string,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        if (signal?.aborted) throw new Error("Aborted");
        if (!prompt.trim()) return undefined;
        const model = instance.model?.trim() || undefined;
        const sys = systemPrompt?.trim() || undefined;
        const args = [
            "-p",
            "--output-format",
            "text",
            "--no-session-persistence",
            "--max-turns",
            "1",
            ...(model ? ["--model", model] : []),
            ...(sys ? ["--system-prompt", sys] : []),
        ];
        const child = this.spawner(instance.command ?? "claude", args, {
            env: buildChildEnv(this.baseEnv, instance, true),
            stdio: ["pipe", "pipe", "pipe"],
        });
        if (!child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            throw new Error("Claude stdout stream is unavailable");
        }
        return await new Promise<string | undefined>((resolve, reject) => {
            let settled = false;
            let stdout = "";
            let stderr = "";
            const outDec = new StringDecoder("utf8");
            const errDec = new StringDecoder("utf8");
            const done = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                fn();
            };
            const stop = (msg: string) => {
                terminateChildProcess(child, this.abortGraceMs);
                done(() => reject(new Error(msg)));
            };
            const onAbort = () => stop("Aborted");
            const timer = setTimeout(
                () => stop(`Claude generateText timed out after ${this.probeTimeoutMs}ms`),
                this.probeTimeoutMs,
            );
            timer.unref?.();
            signal?.addEventListener("abort", onAbort, { once: true });
            if (signal?.aborted) return onAbort();

            child.stdin?.on("error", () => {});
            child.stdout!.on("data", (chunk: Buffer | string) => {
                if (stdout.length < 65_536)
                    stdout += typeof chunk === "string" ? chunk : outDec.write(chunk);
            });
            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderr.length < 16_384)
                    stderr += typeof chunk === "string" ? chunk : errDec.write(chunk);
            });
            child.once("error", (err) => done(() => reject(err)));
            child.once("close", (code, sig) => {
                if (stdout.length < 65_536) stdout += outDec.end();
                if (stderr.length < 16_384) stderr += errDec.end();
                done(() => {
                    if (code !== 0) {
                        reject(
                            new Error(
                                stderr.trim() ||
                                    stdout.trim() ||
                                    (sig
                                        ? `Claude generateText terminated by signal ${sig}`
                                        : `Claude generateText exited with code ${code ?? -1}`),
                            ),
                        );
                        return;
                    }
                    resolve(stdout.trim() || undefined);
                });
            });
            try {
                const stdin = writableStdin(child);
                if (stdin) {
                    stdin.write(prompt);
                    stdin.end();
                }
            } catch (err) {
                stop(formatErrorMessage(err));
            }
        });
    }

    async compactConversation(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
    ) {
        const sid = thread.externalSessionId;
        if (!sid || signal?.aborted) return { compacted: false };
        await this.warmPool.evict(thread.id);
        const model = thread.model ?? instance.model;
        let text = "";
        let streamed = false;
        const args = [
            ...BASE_STREAM_ARGS,
            "--resume",
            sid,
            ...(model ? ["--model", model] : []),
            ...(instance.args ?? []),
        ];
        return this.runResumeCmd<{ readonly compacted: boolean; readonly summary?: string }>(
            instance,
            thread,
            { compacted: false },
            {
                args,
                stdin: formatClaudeUserMessage("/compact"),
                timeoutMs: this.probeTimeoutMs * 4,
                signal,
                model,
            },
            (p, done) => {
                if (p.kind === "stream_delta" && p.deltaType === "text") {
                    streamed = true;
                    text += p.delta;
                } else if (p.kind === "assistant" && !streamed)
                    text += p.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("");
                else if (p.kind === "result")
                    done(
                        p.isError
                            ? { compacted: false }
                            : {
                                  compacted: true,
                                  ...compactObj({
                                      summary: (text || p.resultText)?.trim() || undefined,
                                  }),
                              },
                    );
            },
        );
    }

    async forkSession(
        instance: DriverInstanceConfig,
        sourceThread: ThreadRecord,
        _targetThread: ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        if (!sid || fromTurnId) return { forked: false };
        const mcp = (await this.hasManagedMcp()) ? [] : ["--strict-mcp-config"];
        return this.runResumeCmd<{ readonly forked: boolean; readonly externalSessionId?: string }>(
            instance,
            sourceThread,
            { forked: false },
            {
                args: [...PROBE_ARGS, "--resume", sid, "--fork-session", ...mcp],
                stdin: formatClaudeControlRequest("fork-init-1", { subtype: "initialize" }),
                forProbe: true,
                timeoutMs: this.probeTimeoutMs,
            },
            (p, done, child) => {
                const accept = (next?: string) => {
                    if (!next || next === sid) return false;
                    done({ forked: true, externalSessionId: next });
                    return true;
                };
                if (p.kind === "init") accept(p.sessionId);
                else if (p.kind === "control_response" && p.requestId === "fork-init-1") {
                    if (p.subtype === "error") done({ forked: false });
                    else if (!accept(pickString(p.response, "session_id", "sessionId")))
                        writableStdin(child)?.end();
                } else if (p.kind === "result" && (p.isError || !accept(p.sessionId)))
                    done({ forked: false });
            },
        );
    }

    private runResumeCmd<T>(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        fallback: T,
        cfg: {
            args: readonly string[];
            stdin: string;
            forProbe?: boolean;
            timeoutMs: number;
            signal?: AbortSignal;
            model?: string;
        },
        onEvent: (
            p: NonNullable<ReturnType<typeof parseClaudeStreamLine>>,
            done: (r: T) => void,
            child: ManagedChildProcess,
        ) => void,
    ): Promise<T> {
        let child: ManagedChildProcess;
        try {
            child = this.spawner(instance.command ?? "claude", cfg.args, {
                cwd: (thread.target.worktree?.path ?? thread.target.path) || undefined,
                env: buildChildEnv(this.baseEnv, instance, cfg.forProbe),
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch {
            return Promise.resolve(fallback);
        }
        if (!child.stdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return Promise.resolve(fallback);
        }
        const handle = new WarmClaudeProcessHandle(child, this.abortGraceMs);
        return new Promise<T>((resolve) => {
            let settled = false;
            const done = (r: T) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                cfg.signal?.removeEventListener("abort", onAbort);
                void handle.close();
                resolve(r);
            };
            const onAbort = () => done(fallback);
            const timer = setTimeout(onAbort, cfg.timeoutMs);
            timer.unref?.();
            cfg.signal?.addEventListener("abort", onAbort, { once: true });
            if (cfg.signal?.aborted) return onAbort();
            handle.attachTurn((line) => {
                const p = parseClaudeStreamLine(line, cfg.model);
                if (p) onEvent(p, done, child);
            }, onAbort);
            try {
                writableStdin(child)?.write(cfg.stdin);
            } catch {
                onAbort();
            }
        });
    }

    async abort(threadId: string): Promise<void> {
        this.activeTurns.get(threadId)?.abort();
        await this.warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) active.abort();
        await this.warmPool.disposeAll();
    }

    private async runControlProbe(
        instance: DriverInstanceConfig,
        includeUsage: boolean,
        signal?: AbortSignal,
    ): Promise<ControlProbeResult> {
        const failRes = (error: string, installed = true): ControlProbeResult => ({
            ok: false,
            installed,
            error,
        });
        if (signal?.aborted) return failRes("Probe aborted");
        const args = (await this.hasManagedMcp())
            ? PROBE_ARGS
            : [...PROBE_ARGS, "--strict-mcp-config"];
        let child: ManagedChildProcess;
        try {
            child = this.spawner(instance.command ?? "claude", args, {
                env: buildChildEnv(this.baseEnv, instance, true),
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (err) {
            return failRes(
                formatErrorMessage(err),
                (err as NodeJS.ErrnoException).code !== "ENOENT",
            );
        }
        const probeStdin = child.stdin;
        if (!probeStdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return failRes("Claude probe stdio streams are unavailable");
        }
        const handle = new WarmClaudeProcessHandle(child, this.abortGraceMs);
        return new Promise<ControlProbeResult>((resolve) => {
            let settled = false;
            let initData: InitProbeData | undefined;
            const finish = (result: ControlProbeResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                void handle.close();
                resolve(result);
            };
            const fail = (error: string, installed = true) => finish(failRes(error, installed));
            const finishUsage = (usageResponse: UsageResp) =>
                finish({ ok: true, init: initData!, usageResponse });
            const onAbort = () => fail("Probe aborted");
            const timer = setTimeout(
                () => fail(`Claude initialize probe timed out after ${this.probeTimeoutMs}ms`),
                this.probeTimeoutMs,
            );
            timer.unref?.();
            signal?.addEventListener("abort", onAbort, { once: true });
            if (signal?.aborted) return onAbort();

            const send = (id: string, req: Record<string, unknown>) =>
                probeStdin.write(formatClaudeControlRequest(id, req));

            handle.attachTurn(
                (line) => {
                    const p = parseClaudeStreamLine(line);
                    if (p?.kind !== "control_response") return;
                    if (p.requestId === "probe-init-1") {
                        if (p.subtype === "error")
                            return fail(p.error ?? "Claude initialize request failed");
                        initData = parseInitializeResponse(p.response ?? {});
                        if (!includeUsage) return finish({ ok: true, init: initData });
                        if (!writableStdin(child))
                            return finishUsage({
                                ok: false,
                                error: "Claude stdin closed before get_usage",
                            });
                        try {
                            send("probe-usage-1", { subtype: "get_usage", skipBehaviors: true });
                        } catch (err) {
                            finishUsage({ ok: false, error: formatErrorMessage(err) });
                        }
                    } else if (p.requestId === "probe-usage-1" && initData) {
                        finishUsage(
                            p.subtype === "error"
                                ? { ok: false, error: p.error ?? "get_usage failed" }
                                : { ok: true, payload: p.response ?? {} },
                        );
                    }
                },
                (code, sig, err) => {
                    if (settled) return;
                    if (err)
                        return fail(err.message, (err as NodeJS.ErrnoException).code !== "ENOENT");
                    const fb = sig
                        ? `Claude probe terminated by signal ${sig}`
                        : `Claude probe exited with code ${code ?? -1}`;
                    fail(handle.lastStderr.trim() || fb);
                },
            );
            try {
                send("probe-init-1", { subtype: "initialize" });
            } catch (err) {
                fail(formatErrorMessage(err));
            }
        });
    }
}
