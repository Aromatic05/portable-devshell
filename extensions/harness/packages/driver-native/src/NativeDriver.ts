import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    compileContext,
    deserializeReplayMetadata,
    serializeReplayMetadata,
    serializeTranscript,
    summarizeForCompaction,
    type AssistantStepReplayMetadata,
} from "./ContextCompiler.js";
import {
    AnthropicMessagesChannel,
    MockModelChannel,
    OpenAiResponsesChannel,
    type CompiledMessage,
    type CompiledReasoningBlock,
    type FetchLike,
    type ModelChannel,
    type ModelStreamChunk,
} from "./ModelChannel.js";
import * as E from "./ModelErrors.js";
import { validateAndCoerceToolArgs } from "./SchemaValidator.js";
import { buildNativeSystemPrompt } from "./SystemPrompt.js";

export const NATIVE_DRIVER_CAPABILITIES: C.DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: true,
    rollbackConversation: true,
    approvalInterception: true,
    mcpInjection: false,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};
export const NATIVE_MODES: readonly C.ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];
export const NATIVE_REASONING_LEVELS: readonly C.ReasoningEffort[] = Core.REASONING_EFFORT_ORDER;
export const NATIVE_BUILTIN_MODEL_DESCRIPTORS: readonly C.ModelDescriptor[] = (
    [
        ["native-mock", "Native Mock", 128_000, ["low", "medium", "high"], "medium"],
        ["gpt-5.4", "GPT-5.4", 400_000, ["low", "medium", "high", "xhigh"], "high"],
        [
            "claude-sonnet-4-6",
            "Claude Sonnet 4.6",
            200_000,
            ["none", "low", "medium", "high"],
            "medium",
        ],
    ] as const
).map(([id, label, contextWindow, reasoningLevels, defaultEffort]) => ({
    id,
    label,
    contextWindow,
    reasoningLevels,
    defaultEffort,
    supportsVision: true,
}));
export const NATIVE_SLASH_COMMANDS: readonly C.SlashCommandDescriptor[] = [
    {
        name: "tool",
        description: "Invoke a registered tool directly in native mock mode",
        source: "provider",
        argumentHint: "<toolName> [jsonArgs]",
    },
];
export const ASK_USER_TOOL_NAME = "ask_user";

const strProp = (description?: string) => ({
    type: "string",
    ...Core.compactObj({ description }),
});
const ASK_USER_TOOL_DESCRIPTOR: Core.DriverToolDescriptor = {
    name: ASK_USER_TOOL_NAME,
    description: "Ask the user a clarifying question (optionally with structured choices).",
    inputSchema: {
        type: "object",
        properties: {
            prompt: strProp(),
            header: strProp(),
            options: {
                type: "array",
                items: {
                    type: "object",
                    properties: { id: strProp(), label: strProp(), description: strProp() },
                    required: ["id", "label"],
                },
            },
            multiSelect: { type: "boolean" },
            allowFreeText: { type: "boolean" },
        },
        required: ["prompt"],
    },
    source: "builtin",
};

const PARALLEL_SAFE_LIST =
    "tool_search ds_file_read ds_file_glob ds_file_grep ds_task_inspect ds_environ_info ds_instance_list agent_inspect".split(
        " ",
    );
const READ_ONLY_TOOL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
    memory: new Set(["search", "get"]),
    board: new Set(["read"]),
    trigger_manage: new Set(["list"]),
    channel: new Set(["list"]),
};
export const PARALLEL_SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(PARALLEL_SAFE_LIST);
export const PLAN_MODE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    ...PARALLEL_SAFE_LIST,
    "agent_poll",
    ASK_USER_TOOL_NAME,
]);
export const WORKSPACE_AUTO_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
    ...PLAN_MODE_READ_ONLY_TOOLS,
    "ds_file_edit",
]);

const REFRESH_TRIGGERS = new Set(["agent_spawn", "agent_manage"]);
const DOOM_EXEMPT = new Set(["agent_poll", "ds_task_input"]);
const SKIPPED_DUE_TO_STEER = "Skipped because the user sent a new steering message.";

const COMPACTION_PROMPT = `You are a context summarization assistant. Do NOT answer the user's request or call tools.
Summarize the conversation transcript into a concise, high-signal checkpoint so a coding agent can resume seamlessly without losing critical facts.
CRITICAL: Preserve verbatim ALL requirements and constraints from EVERY user turn (including Turn 1 constraints — never drop early constraints!), exact function/symbol/export names, exact error codes/constants/literals, forbidden patterns/prohibitions, and exact file paths.
Always preserve:
1. ## User Goal & Constraints (verbatim requirements, preferences, hard rules, forbidden patterns, exact error codes, and exact function/symbol/export names from ALL user turns)
2. ## Active Plan & Progress (what is completed vs remaining)
3. ## Files Read & Modified (exact paths and key symbols/exports)
4. ## Key Decisions & Facts (architecture, test commands, findings, exact literals/constants)
5. ## Unresolved Errors & Next Steps (exact error messages, error codes, or blockers)`;

export interface CompactConversationOptions {
    history: readonly C.StepItem[];
    model?: string;
    threadId?: string;
    previousSummary?: string;
    customInstructions?: string;
    maxSummaryChars?: number;
    signal?: AbortSignal;
}
export interface CompactConversationResult {
    summary: string;
    compactedItemCount: number;
    usedLlm: boolean;
    tokenUsage?: C.TokenUsage;
}
export interface NativeDriverOptions {
    channelFactory?: (instance: C.DriverInstanceConfig) => ModelChannel;
    env?: Readonly<Record<string, string | undefined>>;
    fetchImpl?: FetchLike;
    refreshTimeoutMs?: number;
    maxSteps?: number;
    maxCharBudget?: number;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    idleTimeoutMs?: number;
    systemPrompt?: string;
    enableProgrammaticToolCalling?: boolean;
    requireApprovalForTools?: readonly string[] | ((tool: Core.DriverToolDescriptor) => boolean);
}
export type NativeTurnContext = Core.DriverTurnContext;

type PendingCall = Omit<Extract<ModelStreamChunk, { type: "tool_call" }>, "type">;
type ToolOutcome = {
    call: PendingCall;
    source: C.ToolCallStepItem["source"];
    output?: string;
    errorText?: string;
    status: C.ToolCallStepItem["status"];
    durationMs: number;
    aborted?: boolean;
};
type TurnState = {
    opts: NativeDriverOptions;
    ctx: Core.DriverTurnContext;
    channel: ModelChannel;
    isAnthropic: boolean;
    steerQueue: string[];
    signal: AbortSignal;
    model: string;
    profile: C.ApprovalProfile;
    effort?: C.ReasoningEffort;
    history: C.StepItem[];
    nextSeq: number;
    tools: readonly Core.DriverToolDescriptor[];
    toolMap: Map<string, Core.DriverToolDescriptor>;
    meta: Map<string, AssistantStepReplayMetadata>;
    usage: {
        has: boolean;
        inTok: number;
        totalInTok: number;
        cached?: number;
        cacheCreate?: number;
        cacheExp?: string;
        outTok: number;
    };
    doom: {
        callSig: string;
        calls: number;
        errSig: string;
        errs: number;
        recentSigs: string[];
        guardTriggers: number;
    };
};

const proxiedName = (name: string, input?: C.JsonValue) =>
    name === "tool_call" && Core.isRecord(input) ? Core.asOptionalString(input.name) : undefined;
const unwrapToolCall = (
    name: string,
    input?: C.JsonValue,
): { readonly name: string; readonly input?: C.JsonValue } | undefined => {
    if (name !== "tool_call") return { name, input };
    if (!Core.isRecord(input)) return undefined;
    const inner = Core.asOptionalString(input.name);
    if (!inner || inner === "tool_call") return undefined;
    return { name: inner, input: input.arguments as C.JsonValue | undefined };
};
const inToolSet = (allowed: ReadonlySet<string>, name: string, input?: C.JsonValue): boolean => {
    const resolved = unwrapToolCall(name, input);
    if (!resolved) return false;
    const roActions = READ_ONLY_TOOL_ACTIONS[resolved.name];
    if (roActions) {
        const action = Core.isRecord(resolved.input)
            ? Core.asOptionalString(resolved.input.action)
            : undefined;
        return action !== undefined && roActions.has(action);
    }
    return allowed.has(resolved.name);
};
const emitWarn = (ctx: Core.DriverTurnContext, text: string) =>
    ctx.emit({ type: "notice", level: "warning", text });
const snapUsage = (u: TurnState["usage"]): C.TokenUsage | undefined =>
    u.has
        ? {
              inputTokens: u.inTok,
              outputTokens: u.outTok,
              totalTokens: u.totalInTok + u.outTok,
              ...Core.compactObj({
                  cachedTokens: u.cached,
                  cacheCreationTokens: u.cacheCreate,
                  promptCacheExpiresAt: u.cacheExp,
              }),
          }
        : undefined;
const addStep = (t: TurnState, item: Record<string, unknown>) =>
    t.history.push({
        threadId: t.ctx.thread.id,
        turnId: t.ctx.turnId,
        seq: t.nextSeq++,
        createdAt: new Date().toISOString(),
        ...item,
    } as C.StepItem);

function isLocalBaseUrl(rawUrl: string): boolean {
    try {
        return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
            new URL(rawUrl.trim()).hostname.toLowerCase(),
        );
    } catch {
        return false;
    }
}

export function findKnownContextWindow(modelId: string): number | undefined {
    const b = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === modelId);
    if (b?.contextWindow !== undefined) return b.contextWindow;
    const n = modelId.trim().toLowerCase().split("/").pop() ?? "";
    if (n.startsWith("claude-")) return 200_000;
    if (n.startsWith("gpt-5") || n.startsWith("gpt-6")) return 400_000;
    if (n.startsWith("gpt-4.1") || n.startsWith("gemini-")) return 1_000_000;
    if (n.startsWith("k3") || n.startsWith("kimi")) return 262_144;
    return /^(?:gpt-4o|o3|o4|deepseek-|qwen)/u.test(n) ? 128_000 : undefined;
}

function buildNativeModelDescriptors(inst: C.DriverInstanceConfig): readonly C.ModelDescriptor[] {
    const seen = new Set<string>();
    const out: C.ModelDescriptor[] = [];
    const add = (raw: string) => {
        const id = raw.trim();
        if (!id || seen.has(id)) return;
        seen.add(id);
        out.push(
            NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id) ?? {
                id,
                label: id,
                ...Core.compactObj({ contextWindow: findKnownContextWindow(id) }),
            },
        );
    };
    [...(inst.models ?? []), ...(inst.model ? [inst.model] : [])].forEach(add);
    if (!out.length || inst.apiProtocol === "mock")
        NATIVE_BUILTIN_MODEL_DESCRIPTORS.forEach((b) => add(b.id));
    return out;
}

function parseModelsResponse(raw: unknown): C.ModelDescriptor[] {
    if (!Core.isRecord(raw) || !Array.isArray(raw.data)) return [];
    const hasImg = (a: unknown) =>
        Array.isArray(a)
            ? a.some((x) => typeof x === "string" && x.toLowerCase() === "image")
            : undefined;
    const seen = new Set<string>();
    const out: C.ModelDescriptor[] = [];
    for (const e of raw.data) {
        const id = Core.isRecord(e) ? Core.asOptionalString(e.id) : undefined;
        if (!Core.isRecord(e) || !id || seen.has(id)) continue;
        seen.add(id);
        const b = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id);
        const ctx = Core.pickNumber(
            e,
            "context_window",
            "contextWindow",
            "context_length",
            "max_input_tokens",
        );
        const r = Core.asBoolean(e.reasoning);
        const vision =
            Core.asBoolean(e.supports_vision) ??
            Core.asBoolean(e.supportsVision) ??
            hasImg(e.input) ??
            (Core.isRecord(e.architecture) ? hasImg(e.architecture.input_modalities) : undefined) ??
            b?.supportsVision;
        out.push({
            id,
            label: Core.pickString(e, "display_name", "name", "label") ?? b?.label ?? id,
            ...Core.compactObj({
                description: Core.asOptionalString(e.description) ?? b?.description,
                contextWindow:
                    ctx && ctx > 0
                        ? Math.floor(ctx)
                        : (b?.contextWindow ?? findKnownContextWindow(id)),
                reasoningLevels:
                    r === false
                        ? (["none"] as const)
                        : r === true
                          ? NATIVE_REASONING_LEVELS
                          : b?.reasoningLevels,
                defaultEffort: b?.defaultEffort,
                supportsVision: vision,
            }),
        });
    }
    return out;
}

function resolveApiKey(
    inst: C.DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    const get = (k: string) => inst.extraEnv?.[k] || env[k] || undefined;
    if (inst.envKeys?.length) return inst.envKeys.map(get).find(Boolean);
    const p = inst.apiProtocol ?? "openai-responses";
    return p === "anthropic-messages"
        ? get("ANTHROPIC_API_KEY")
        : p === "openai-responses" || p === "openai-chat"
          ? get("OPENAI_API_KEY")
          : undefined;
}

const defaultModelForInstance = (i: C.DriverInstanceConfig) =>
    i.model ??
    i.models?.[0] ??
    (i.apiProtocol === "mock"
        ? "native-mock"
        : i.apiProtocol === "anthropic-messages"
          ? "claude-sonnet-4-6"
          : "gpt-5.4");

function stableJson(v: C.JsonValue): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
    return `{${Object.keys(v)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
        .join(",")}}`;
}

const PATCH_FILE_OP_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete|Rewrite)\s+File|Move\s+to):\s*(.+)$/gmu;

function extractPatchPaths(raw: unknown, out: Set<string>): void {
    if (typeof raw === "string") {
        for (const m of raw.matchAll(PATCH_FILE_OP_RE)) {
            if (m[1]?.trim()) out.add(m[1].trim());
        }
        return;
    }
    if (Array.isArray(raw)) {
        for (const entry of raw) extractPatchPaths(entry, out);
        return;
    }
    if (Core.isRecord(raw)) {
        for (const key of ["path", "filePath", "file_path", "moveTo", "move_to"] as const) {
            const p = Core.asOptionalString(raw[key]);
            if (p) out.add(p);
        }
    }
}

function formatFileOpsAppendix(history: readonly C.StepItem[]): string {
    const read = new Set<string>();
    const mod = new Set<string>();
    for (const it of history) {
        if (it.kind === "tool_call" && it.status === "completed" && Core.isRecord(it.input)) {
            const path = Core.pickString(it.input, "path", "filePath", "file_path");
            if (it.toolName === "ds_file_read") {
                if (path) read.add(path);
                if (Array.isArray(it.input.files)) {
                    for (const f of it.input.files) {
                        const fp =
                            typeof f === "string"
                                ? f.trim()
                                : Core.isRecord(f)
                                  ? Core.pickString(f, "path", "filePath", "file_path")
                                  : undefined;
                        if (fp) read.add(fp);
                    }
                }
            } else if (it.toolName === "ds_file_edit") {
                if (path) mod.add(path);
                extractPatchPaths(it.input.patch, mod);
                extractPatchPaths(it.input.changes, mod);
            }
        } else if (it.kind === "diff_summary") it.files.forEach((f) => f.path && mod.add(f.path));
    }
    const blocks = [
        read.size && `<files_read>\n${[...read].sort().join("\n")}\n</files_read>`,
        mod.size && `<files_modified>\n${[...mod].sort().join("\n")}\n</files_modified>`,
    ].filter(Boolean);
    return blocks.length ? `\n\n${blocks.join("\n\n")}` : "";
}

async function runAskUser(
    argsInput: C.JsonValue,
    ctx: Core.DriverTurnContext,
    signal: AbortSignal,
) {
    if (!ctx.requestUserInput)
        return { errorText: "Interactive user input is not available in this session." };
    const args = Core.isRecord(argsInput) ? argsInput : {};
    const prompt = Core.pickString(args, "prompt", "question");
    if (!prompt) return { errorText: 'Tool "ask_user" requires a non-empty "prompt".' };
    const { options, idToLabel } = Core.normalizeElicitationOptions(args.options, {
        idFallbackToLabel: false,
    });
    try {
        const res = await ctx.requestUserInput({
            prompt,
            source: "driver",
            ...Core.compactObj({
                header: Core.asOptionalString(args.header),
                options: options.length ? options : undefined,
                multiSelect: Core.asBoolean(args.multiSelect),
                allowFreeText: Core.asBoolean(args.allowFreeText),
            }),
        });
        if (signal.aborted) return { aborted: true };
        if (res.cancelled)
            return { output: "User cancelled the question without providing an answer." };
        const sel = res.selectedOptionIds?.length
            ? `Selected options: ${res.selectedOptionIds.map((id) => (idToLabel.get(id) ? `${id} (${idToLabel.get(id)})` : id)).join(", ")}`
            : "";
        const ans = res.answer?.trim() ? (sel ? `Answer: ${res.answer}` : res.answer) : "";
        return {
            output: [sel, ans].filter(Boolean).join("\n") || "User submitted an empty response.",
        };
    } catch (err: unknown) {
        return signal.aborted || E.isAbortError(err)
            ? { aborted: true }
            : { errorText: Core.formatErrorMessage(err) };
    }
}

const MAX_DOOM_GUARD_TRIGGERS = 3;

function updateDoomLoop(
    s: TurnState["doom"],
    o: ToolOutcome,
): { readonly message: string; readonly fatal: boolean } | undefined {
    const eff = proxiedName(o.call.name, o.call.arguments) ?? o.call.name;
    let triggerMsg: string | undefined;

    if (DOOM_EXEMPT.has(eff)) {
        [s.callSig, s.calls] = ["", 0];
        s.recentSigs.length = 0;
    } else {
        const sig = `${o.call.name}:${stableJson(o.call.arguments)}`;
        [s.calls, s.callSig] = [sig === s.callSig ? s.calls + 1 : 1, sig];
        s.recentSigs.push(sig);
        if (s.recentSigs.length > 4) s.recentSigs.shift();
    }
    if (o.errorText && o.status === "failed") {
        const sig = `${o.call.name}:${o.errorText.slice(0, 200)}`;
        [s.errs, s.errSig] = [sig === s.errSig ? s.errs + 1 : 1, sig];
    } else [s.errSig, s.errs] = ["", 0];

    if (s.calls >= 3) {
        const n = s.calls;
        s.calls = 0;
        s.recentSigs.length = 0;
        triggerMsg = `You repeated the exact same tool call "${o.call.name}" ${n} times in a row. Stop repeating it; analyze why it is not progressing, try a different approach, or explain the blocker to the user.`;
    } else if (
        s.recentSigs.length === 4 &&
        s.recentSigs[0] === s.recentSigs[2] &&
        s.recentSigs[1] === s.recentSigs[3] &&
        s.recentSigs[0] !== s.recentSigs[1]
    ) {
        const toolA = s.recentSigs[0]!.slice(0, s.recentSigs[0]!.indexOf(":"));
        const toolB = s.recentSigs[1]!.slice(0, s.recentSigs[1]!.indexOf(":"));
        s.calls = 0;
        s.recentSigs.length = 0;
        triggerMsg = `You are oscillating between the same two tool calls in a loop (${toolA} <-> ${toolB}). Stop repeating this cycle; analyze why it is not progressing, try a different approach, or explain the blocker to the user.`;
    } else if (s.errs >= 3) {
        const n = s.errs;
        s.errs = 0;
        triggerMsg = `Tool "${o.call.name}" failed with the same error ${n} consecutive times. Stop retrying the identical action; inspect the root cause, adjust your inputs/strategy, or report the blocker.`;
    }

    if (!triggerMsg) return undefined;
    s.guardTriggers += 1;
    if (s.guardTriggers >= MAX_DOOM_GUARD_TRIGGERS) {
        return {
            message: `Stopped turn after ${s.guardTriggers} repeated tool-loop guard triggers: ${triggerMsg}`,
            fatal: true,
        };
    }
    return {
        message:
            s.guardTriggers === MAX_DOOM_GUARD_TRIGGERS - 1
                ? `FINAL WARNING: ${triggerMsg}`
                : triggerMsg,
        fatal: false,
    };
}

function truncateLargestToolResults(history: C.StepItem[], startIdx: number): number {
    const candidates: Array<{ idx: number; len: number; field: "output" | "error" }> = [];
    for (let i = startIdx; i < history.length; i += 1) {
        const item = history[i];
        if (item.kind !== "tool_call") continue;
        const outLen = item.output?.length ?? 0;
        const errLen = item.error?.length ?? 0;
        if (outLen > 512) candidates.push({ idx: i, len: outLen, field: "output" });
        else if (errLen > 512) candidates.push({ idx: i, len: errLen, field: "error" });
    }
    if (candidates.length === 0) return 0;
    candidates.sort((a, b) => b.len - a.len);
    let truncatedCount = 0;
    for (let c = 0; c < candidates.length; c += 1) {
        const { idx, len, field } = candidates[c]!;
        if (c > 0 && len <= 4_000) break;
        const item = history[idx];
        if (item.kind !== "tool_call") continue;
        const raw = item[field] ?? "";
        const target = Math.max(512, Math.min(2_048, Math.floor(raw.length * 0.25)));
        if (raw.length <= target + 80) continue;
        const head = Math.floor(target * 0.65);
        const tail = target - head;
        const omitted = raw.length - head - tail;
        const next = `${raw.slice(0, head)}\n\n... [truncated ${omitted} chars due to context overflow] ...\n\n${raw.slice(raw.length - tail)}`;
        history[idx] = { ...item, [field]: next };
        truncatedCount += 1;
    }
    return truncatedCount;
}

function needsApproval(
    t: TurnState,
    name: string,
    desc: Core.DriverToolDescriptor | undefined,
    input?: C.JsonValue,
): boolean {
    if (t.profile === "full-auto") return false;
    const rule = t.opts.requireApprovalForTools;
    if (desc && rule) {
        const p = proxiedName(name, input);
        if (
            typeof rule === "function"
                ? rule(desc)
                : rule.includes(desc.name) || (p !== undefined && rule.includes(p))
        )
            return true;
    }
    if (t.profile === "plan" || (t.ctx.toolExecutor && (desc?.source ?? "bridge") === "bridge"))
        return false;
    return !inToolSet(
        t.profile === "workspace-auto" ? WORKSPACE_AUTO_ALLOWED_TOOLS : PLAN_MODE_READ_ONLY_TOOLS,
        name,
        input,
    );
}

function upsertCurrentUserMessage(t: TurnState): void {
    const { turnId, inputText, attachments } = t.ctx;
    let idx = -1;
    for (let i = t.history.length - 1; i >= 0; i -= 1)
        if (t.history[i].kind === "user_message" && t.history[i].turnId === turnId) {
            idx = i;
            break;
        }
    const hasAtt = Boolean(attachments?.length);
    if (idx === -1) {
        if (inputText || hasAtt)
            addStep(t, {
                kind: "user_message",
                id: `${turnId}:user:0`,
                text: inputText,
                ...Core.compactObj({ attachments: hasAtt ? attachments : undefined }),
            });
        return;
    }
    const cur = t.history[idx];
    if (cur.kind !== "user_message") return;
    const patch = Core.compactObj({
        text: inputText && cur.text !== inputText ? inputText : undefined,
        attachments: hasAtt && !cur.attachments?.length ? attachments : undefined,
    });
    if (Object.keys(patch).length) t.history[idx] = { ...cur, ...patch };
}

async function streamStep(
    t: TurnState,
    messages: readonly CompiledMessage[],
    step: number,
    canOverflow: boolean,
) {
    const { emit, turnId, thread } = t.ctx;
    const maxRetries = Math.max(0, t.opts.maxRetries ?? E.DEFAULT_MAX_RETRIES);
    let thinkRetry = 0;
    let asstRetry = 0;
    for (let attempt = 0; ; attempt += 1) {
        const out = {
            aborted: false,
            overflowError: false,
            thinkId:
                thinkRetry === 0
                    ? `${turnId}:thinking:${step}`
                    : `${turnId}:thinking:${step}:r${thinkRetry}`,
            asstId:
                asstRetry === 0
                    ? `${turnId}:assistant:${step}`
                    : `${turnId}:assistant:${step}:r${asstRetry}`,
            asstText: "",
            thinkText: "",
            thinkBlocks: [] as CompiledReasoningBlock[],
            incomplete: undefined as string | undefined,
            calls: [] as PendingCall[],
        };
        try {
            const req = {
                model: t.model,
                messages,
                tools: t.tools,
                ...Core.compactObj({ reasoningEffort: t.effort }),
                approvalProfile: t.profile,
                threadId: thread.id,
                signal: t.signal,
            };
            for await (const c of t.channel.stream(req)) {
                if (t.signal.aborted) return { ...out, aborted: true };
                if (c.type === "thinking_delta") {
                    out.thinkText += c.delta;
                    emit({ type: "thinking_delta", itemId: out.thinkId, delta: c.delta });
                } else if (c.type === "thinking_block") out.thinkBlocks.push(c.block);
                else if (c.type === "text_delta") {
                    out.asstText += c.delta;
                    emit({ type: "assistant_delta", itemId: out.asstId, delta: c.delta });
                } else if (c.type === "tool_call") {
                    const { type: _t, ...call } = c;
                    out.calls.push(call);
                } else if (c.type === "usage") {
                    const promptCacheExpiresAt =
                        t.isAnthropic &&
                        ((c.cacheCreationTokens ?? 0) > 0 ||
                            (t.ctx.refreshPromptCacheTtlOnRead === true &&
                                (c.cachedTokens ?? 0) > 0))
                            ? new Date(Date.now() + 300_000).toISOString()
                            : undefined;
                    Object.assign(t.usage, {
                        has: true,
                        inTok: c.inputTokens,
                        totalInTok: t.usage.totalInTok + c.inputTokens,
                        cached: c.cachedTokens,
                        cacheCreate: c.cacheCreationTokens,
                        outTok: t.usage.outTok + c.outputTokens,
                        ...(promptCacheExpiresAt ? { cacheExp: promptCacheExpiresAt } : {}),
                    });
                    emit({
                        type: "token_usage",
                        inputTokens: c.inputTokens,
                        outputTokens: c.outputTokens,
                        ...Core.compactObj({
                            cachedTokens: c.cachedTokens,
                            cacheCreationTokens: c.cacheCreationTokens,
                            promptCacheExpiresAt,
                        }),
                    });
                } else if (c.type === "incomplete") out.incomplete = c.reason;
            }
            return out;
        } catch (err: unknown) {
            if (t.signal.aborted || E.isAbortError(err)) return { ...out, aborted: true };
            if (E.isContextOverflowError(err) && canOverflow)
                return { ...out, overflowError: true };
            const exhausted = err instanceof E.ModelProviderError && err.retriesExhausted === true;
            if (!exhausted && attempt < maxRetries && E.isRetryableModelError(err)) {
                if (out.thinkText.length > 0) thinkRetry += 1;
                if (out.asstText.length > 0) asstRetry += 1;
                if (out.thinkText.length > 0 || out.asstText.length > 0) {
                    emitWarn(t.ctx, "Stream interrupted mid-response; retrying step cleanly.");
                }
                const baseDelayMs = t.opts.retryBaseDelayMs ?? E.DEFAULT_RETRY_BASE_DELAY_MS;
                await E.sleepWithAbort(
                    E.computeRetryDelayMs(err, attempt, { baseDelayMs }),
                    t.signal,
                    "Native turn aborted",
                );
                continue;
            }
            throw err;
        }
    }
}

async function runTool(t: TurnState, call: PendingCall): Promise<ToolOutcome> {
    const desc = t.toolMap.get(call.name);
    const source = desc?.source ?? "bridge";
    const t0 = Date.now();
    const done = (
        status: C.ToolCallStepItem["status"],
        extra: { output?: string; errorText?: string; aborted?: boolean } = {},
    ): ToolOutcome => ({
        call,
        source,
        status,
        durationMs: Date.now() - t0,
        ...Core.compactObj(extra),
    });
    const aborted = () => done("cancelled", { errorText: "Aborted", aborted: true });

    if (call.parseError) {
        const raw = call.rawArguments ? ` (raw: ${call.rawArguments.slice(0, 200)})` : "";
        return done("failed", {
            errorText: `Malformed arguments for tool "${call.name}": ${call.parseError}${raw}. Please fix the JSON arguments and retry.`,
        });
    }
    if (t.profile === "plan" && !inToolSet(PLAN_MODE_READ_ONLY_TOOLS, call.name, call.arguments)) {
        const p = proxiedName(call.name, call.arguments);
        return done("failed", {
            errorText: p
                ? `Tool "${p}" (via "${call.name}") is blocked in plan mode (read-only)`
                : `Tool "${call.name}" is blocked in plan mode (read-only)`,
        });
    }
    if (desc?.inputSchema) {
        const validated = validateAndCoerceToolArgs(desc.inputSchema, call.arguments);
        if (!validated.ok) {
            return done("failed", {
                errorText: `Invalid arguments for tool "${call.name}": ${validated.errors.join("; ")}. Fix the arguments and retry.`,
            });
        }
        call.arguments = validated.value;
    }
    if (needsApproval(t, call.name, desc, call.arguments)) {
        let allowed = false;
        try {
            allowed = Core.isApprovalAllowed(
                await t.ctx.requestApproval({
                    source: source === "builtin" ? "driver" : "bridge",
                    toolName: call.name,
                    summary: `Execute tool "${call.name}"`,
                    input: call.arguments,
                    signal: t.signal,
                }),
            );
        } catch (err: unknown) {
            if (t.signal.aborted || E.isAbortError(err)) return aborted();
        }
        if (t.signal.aborted) return aborted();
        if (!allowed) return done("failed", { errorText: `Tool "${call.name}" execution denied` });
    }
    if (call.name === ASK_USER_TOOL_NAME) {
        const res = await runAskUser(call.arguments, t.ctx, t.signal);
        return res.aborted ? aborted() : done(res.errorText ? "failed" : "completed", res);
    }
    if (!t.ctx.toolExecutor)
        return done("failed", { errorText: `No tool executor available for "${call.name}"` });
    try {
        const res = await t.ctx.toolExecutor.callTool(
            call.name,
            call.arguments,
            t.signal,
            (chunk) => {
                if (chunk && !t.signal.aborted)
                    t.ctx.emit({ type: "tool_progress", callId: call.id, chunk });
            },
        );
        if (t.signal.aborted) return aborted();
        return res.isError
            ? done("failed", { errorText: res.output || `Tool "${call.name}" failed` })
            : done("completed", { output: res.output });
    } catch (err: unknown) {
        return t.signal.aborted || E.isAbortError(err)
            ? aborted()
            : done("failed", { errorText: Core.formatErrorMessage(err) });
    }
}

async function runStepTools(t: TurnState, calls: readonly PendingCall[], groupKey: string) {
    const { emit, turnId } = t.ctx;
    let shouldRefresh = false;
    let doomMsg: string | undefined;
    let doomFatal = false;

    const emitStart = (c: PendingCall): C.ToolCallStepItem["source"] => {
        const source = t.toolMap.get(c.name)?.source ?? "bridge";
        const p = proxiedName(c.name, c.arguments);
        emit({
            type: "tool_start",
            callId: c.id,
            toolName: p ? `tool_call -> ${p}` : c.name,
            source,
            input: c.arguments,
        });
        return source;
    };
    const record = (o: ToolOutcome) => {
        const payload = Core.compactObj({ output: o.output, error: o.errorText });
        emit({ type: "tool_end", callId: o.call.id, ...payload, durationMs: o.durationMs });
        const steps =
            o.status === "completed"
                ? Core.parsePlanStepsFromToolInput(o.call.name, o.call.arguments)
                : undefined;
        if (steps !== undefined) emit({ type: "plan_updated", steps });
        const id = `${turnId}:tool:${o.call.id}`;
        const meta: AssistantStepReplayMetadata = {
            groupKey,
            ...Core.compactObj({ toolCallItemId: o.call.itemId }),
        };
        const replayMeta = serializeReplayMetadata(meta);
        addStep(t, {
            kind: "tool_call",
            id,
            callId: o.call.id,
            toolName: o.call.name,
            source: o.source,
            input: o.call.arguments,
            status: o.status,
            ...payload,
            durationMs: o.durationMs,
            ...Core.compactObj({ replayMeta }),
        });
        t.meta.set(id, meta);
    };
    const canParallel = (c: PendingCall) =>
        !c.parseError &&
        inToolSet(PARALLEL_SAFE_READ_ONLY_TOOLS, c.name, c.arguments) &&
        (t.profile !== "plan" || inToolSet(PLAN_MODE_READ_ONLY_TOOLS, c.name, c.arguments)) &&
        !needsApproval(t, c.name, t.toolMap.get(c.name), c.arguments);

    for (let idx = 0; idx < calls.length;) {
        if (t.signal.aborted) return { aborted: true, shouldRefresh, doomMsg, doomFatal };
        if (t.steerQueue.length) {
            calls.slice(idx).forEach((call) =>
                record({
                    call,
                    source: emitStart(call),
                    errorText: SKIPPED_DUE_TO_STEER,
                    status: "cancelled",
                    durationMs: 0,
                }),
            );
            break;
        }
        let end = idx + 1;
        if (canParallel(calls[idx])) while (end < calls.length && canParallel(calls[end])) end += 1;
        const batch = calls.slice(idx, end);
        batch.forEach(emitStart);
        const outcomes =
            batch.length > 1
                ? await Promise.all(batch.map((c) => runTool(t, c)))
                : [await runTool(t, batch[0])];
        for (const o of outcomes) {
            if (o.aborted) {
                emit({
                    type: "tool_end",
                    callId: o.call.id,
                    error: "Aborted",
                    durationMs: o.durationMs,
                });
                return { aborted: true, shouldRefresh, doomMsg, doomFatal };
            }
            record(o);
            if (o.status === "completed" && REFRESH_TRIGGERS.has(o.call.name)) shouldRefresh = true;
            const doom = updateDoomLoop(t.doom, o);
            if (doom) {
                doomMsg = doom.message;
                if (doom.fatal) doomFatal = true;
            }
        }
        if (doomFatal) break;
        idx = end;
    }
    return { aborted: false, shouldRefresh, doomMsg, doomFatal };
}

export class NativeDriver implements Core.EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: C.DriverCapabilities = NATIVE_DRIVER_CAPABILITIES;

    private readonly options: NativeDriverOptions;
    private readonly env: Readonly<Record<string, string | undefined>>;
    private readonly fetchImpl: FetchLike;
    private readonly refreshTimeoutMs: number;
    private readonly activeRuns = new Map<
        string,
        { steerQueue: string[]; abortController: AbortController }
    >();
    private readonly lastSeenHistory = new Map<string, readonly C.StepItem[]>();
    private readonly threadCompactions = new Map<
        string,
        { readonly summary: string; readonly compactedUpToSeq: number }
    >();
    private readonly threadReplayMeta = new Map<string, Map<string, AssistantStepReplayMetadata>>();

    constructor(options: NativeDriverOptions = {}) {
        this.options = options;
        this.env = options.env ?? process.env;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 8_000;
    }

    async probe(instance: C.DriverInstanceConfig): Promise<Core.DriverHealthStatus> {
        const proto = instance.apiProtocol ?? "openai-responses";
        const descs = buildNativeModelDescriptors(instance);
        const apiKey = resolveApiKey(instance, this.env);
        const ep = instance.apiBaseUrl;
        const local = Boolean(ep && isLocalBaseUrl(ep));
        const [available, status, detail, auth]: [
            boolean,
            Core.DriverHealthStatus["status"],
            string,
            Core.DriverHealthStatus["auth"],
        ] =
            proto === "mock" || this.options.channelFactory
                ? [
                      true,
                      "ready",
                      `Native ${proto === "mock" ? "mock" : "custom"} model channel ready`,
                      undefined,
                  ]
                : !apiKey && !ep
                  ? [
                        false,
                        "error",
                        `Missing API credentials for native protocol "${proto}"`,
                        { status: "unauthenticated", label: proto },
                    ]
                  : !apiKey && ep
                    ? [
                          true,
                          local ? "ready" : "warning",
                          `Native ${proto} ${local ? "local endpoint configured" : "endpoint configured without API key"}`,
                          {
                              status: local ? "unknown" : "unauthenticated",
                              label: proto,
                              endpoint: ep,
                          },
                      ]
                    : [
                          true,
                          "ready",
                          `Native ${proto} channel configured`,
                          {
                              status: "authenticated",
                              label: proto,
                              ...Core.compactObj({ endpoint: ep }),
                          },
                      ];
        return {
            installed: true,
            available,
            status,
            detail,
            models: descs.map((d) => d.id),
            modelDescriptors: descs,
            modes: NATIVE_MODES,
            reasoningLevels: NATIVE_REASONING_LEVELS,
            commands: proto === "mock" ? NATIVE_SLASH_COMMANDS : [],
            ...Core.compactObj({ auth }),
        };
    }

    async refreshModels(
        instance: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly C.ModelDescriptor[]> {
        const proto = instance.apiProtocol ?? "openai-responses";
        const fallback = buildNativeModelDescriptors(instance);
        if (proto === "mock" || signal?.aborted) return fallback;
        const clean = (
            instance.apiBaseUrl?.trim() ||
            (proto === "anthropic-messages"
                ? "https://api.anthropic.com"
                : "https://api.openai.com/v1")
        ).replace(/\/+$/u, "");
        const endpoints = !clean
            ? []
            : clean.endsWith("/models")
              ? [clean]
              : clean.endsWith("/v1")
                ? [`${clean}/models`]
                : [`${clean}/v1/models`, `${clean}/models`];
        const apiKey = resolveApiKey(instance, this.env);
        const headers: Record<string, string> = {
            accept: "application/json",
            ...(proto === "anthropic-messages"
                ? { "anthropic-version": "2023-06-01", ...(apiKey ? { "x-api-key": apiKey } : {}) }
                : apiKey
                  ? { authorization: `Bearer ${apiKey}` }
                  : {}),
        };
        for (const ep of endpoints) {
            if (signal?.aborted) return fallback;
            const timeout = AbortSignal.timeout(this.refreshTimeoutMs);
            const reqSig = signal ? AbortSignal.any([signal, timeout]) : timeout;
            try {
                const res = await this.fetchImpl(ep, { method: "GET", headers, signal: reqSig });
                if (!res.ok) {
                    void res.body?.cancel().catch(() => {});
                    continue;
                }
                const descs = parseModelsResponse(await res.json());
                if (descs.length) return descs;
            } catch {
                // Try next candidate.
            }
        }
        return fallback;
    }

    compactConversation(
        instance: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        signal?: AbortSignal,
        history?: readonly C.StepItem[],
    ): Promise<{ readonly compacted: boolean; readonly summary?: string }>;
    compactConversation(
        instance: C.DriverInstanceConfig,
        options: CompactConversationOptions,
    ): Promise<CompactConversationResult>;
    async compactConversation(
        instance: C.DriverInstanceConfig,
        optionsOrThread: CompactConversationOptions | C.ThreadRecord,
        signal?: AbortSignal,
        history?: readonly C.StepItem[],
    ): Promise<
        CompactConversationResult | { readonly compacted: boolean; readonly summary?: string }
    > {
        if ("history" in optionsOrThread)
            return await this.runCompaction(instance, optionsOrThread);
        const thread = optionsOrThread;
        const source = history ?? this.lastSeenHistory.get(thread.id);
        if (!source?.length) return { compacted: false };
        const existing = this.threadCompactions.get(thread.id);
        const cutoff = thread.compactedUpToSeq ?? existing?.compactedUpToSeq ?? 0;
        const uncompacted = cutoff > 0 ? source.filter((i) => i.seq > cutoff) : source;
        const previousSummary = thread.compactionSummary ?? existing?.summary;
        if (!uncompacted.length)
            return { compacted: true, ...Core.compactObj({ summary: previousSummary }) };
        const compacted = await this.runCompaction(instance, {
            history: uncompacted,
            model: thread.model,
            threadId: thread.id,
            previousSummary,
            signal,
        });
        this.threadCompactions.set(thread.id, {
            summary: compacted.summary,
            compactedUpToSeq: uncompacted[uncompacted.length - 1].seq,
        });
        return { compacted: true, summary: compacted.summary };
    }

    private async runCompaction(
        instance: C.DriverInstanceConfig,
        opts: CompactConversationOptions,
    ): Promise<CompactConversationResult> {
        const maxChars = opts.maxSummaryChars ?? 8_000;
        const fileOps = formatFileOpsAppendix(opts.history);
        const prev = opts.previousSummary?.trim();
        const fallback = (): CompactConversationResult => ({
            summary:
                `${prev ? `${prev}\n\n` : ""}${summarizeForCompaction(opts.history, maxChars)}${fileOps}`.trim(),
            compactedItemCount: opts.history.length,
            usedLlm: false,
        });
        if (!opts.history.length)
            return { summary: prev ?? "", compactedItemCount: 0, usedLlm: false };
        const proto = instance.apiProtocol ?? "openai-responses";
        if (
            !this.options.channelFactory &&
            (proto === "mock" || (!resolveApiKey(instance, this.env) && !instance.apiBaseUrl))
        )
            return fallback();

        const content = [
            prev && `## Previous Checkpoint\n${prev}`,
            `## Conversation Transcript to Compact\n${serializeTranscript(opts.history)}`,
            opts.customInstructions?.trim() &&
                `## Additional Focus\n${opts.customInstructions.trim()}`,
            "Produce the updated structured checkpoint now.",
        ]
            .filter(Boolean)
            .join("\n\n");
        const signal = opts.signal ?? new AbortController().signal;
        let text = "";
        let usage: C.TokenUsage | undefined;
        try {
            for await (const c of this.resolveChannel(instance).stream({
                model: opts.model ?? defaultModelForInstance(instance),
                messages: [
                    { role: "system", content: COMPACTION_PROMPT },
                    { role: "user", content },
                ],
                tools: [],
                reasoningEffort: "none",
                maxTokens: 2_048,
                ...Core.compactObj({ threadId: opts.threadId }),
                signal,
            })) {
                if (c.type === "text_delta") text += c.delta;
                else if (c.type === "usage")
                    usage = {
                        inputTokens: c.inputTokens,
                        outputTokens: c.outputTokens,
                        ...Core.compactObj({ cachedTokens: c.cachedTokens }),
                    };
            }
        } catch (err: unknown) {
            if (signal.aborted || E.isAbortError(err)) throw err;
            return fallback();
        }
        const cleaned = text.trim();
        if (!cleaned) return fallback();
        const hdr = cleaned.startsWith("[Compacted History Summary")
            ? cleaned
            : `[Compacted History Summary: ${opts.history.length} earlier items]\n${cleaned}`;
        const final =
            fileOps && !hdr.includes("<files_modified>") && !hdr.includes("<files_read>")
                ? `${hdr}${fileOps}`
                : hdr;
        return {
            summary: final.slice(0, Math.max(maxChars, 2_048)),
            compactedItemCount: opts.history.length,
            usedLlm: true,
            ...Core.compactObj({ tokenUsage: usage }),
        };
    }

    async generateText(
        instance: C.DriverInstanceConfig,
        prompt: string,
        systemPrompt?: string,
        signal?: AbortSignal,
    ) {
        const proto = instance.apiProtocol ?? "openai-responses";
        if (
            signal?.aborted ||
            proto === "mock" ||
            (!this.options.channelFactory &&
                !resolveApiKey(instance, this.env) &&
                !instance.apiBaseUrl)
        )
            return undefined;
        const sys = systemPrompt?.trim();
        const messages: CompiledMessage[] = [
            ...(sys ? [{ role: "system" as const, content: sys }] : []),
            { role: "user", content: prompt },
        ];
        try {
            let text = "";
            for await (const c of this.resolveChannel(instance).stream({
                model: defaultModelForInstance(instance),
                messages,
                tools: [],
                reasoningEffort: "none",
                maxTokens: 256,
                signal: signal ?? new AbortController().signal,
            }))
                if (c.type === "text_delta") text += c.delta;
            return text.trim() || undefined;
        } catch {
            return undefined;
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeRuns.get(threadId);
        const trimmed = message.trim();
        if (!active || !trimmed) return false;
        active.steerQueue.push(trimmed);
        return true;
    }

    async abort(threadId: string): Promise<void> {
        this.activeRuns.get(threadId)?.abortController.abort();
    }

    async rollbackConversation(
        _instance: C.DriverInstanceConfig,
        thread: C.ThreadRecord,
        _targetTurnId: string,
    ): Promise<boolean> {
        await this.abort(thread.id);
        this.threadCompactions.delete(thread.id);
        this.lastSeenHistory.delete(thread.id);
        this.threadReplayMeta.delete(thread.id);
        return true;
    }

    async dispose(): Promise<void> {
        this.activeRuns.forEach((a) => a.abortController.abort());
        this.activeRuns.clear();
        this.threadCompactions.clear();
        this.lastSeenHistory.clear();
        this.threadReplayMeta.clear();
    }

    async runTurn(
        instance: C.DriverInstanceConfig,
        ctx: Core.DriverTurnContext,
    ): Promise<Core.DriverTurnResult> {
        const runCtrl = new AbortController();
        const onAbort = () => runCtrl.abort(ctx.signal.reason);
        if (ctx.signal.aborted) runCtrl.abort(ctx.signal.reason);
        else ctx.signal.addEventListener("abort", onAbort, { once: true });

        this.activeRuns.get(ctx.thread.id)?.abortController.abort();
        const activeRun = { steerQueue: [] as string[], abortController: runCtrl };
        this.activeRuns.set(ctx.thread.id, activeRun);

        const maxSteps = this.options.maxSteps ?? 64;
        const model = ctx.thread.model ?? defaultModelForInstance(instance);
        const ctxWin = ctx.thread.contextWindow ?? findKnownContextWindow(model);
        const profile: C.ApprovalProfile =
            ctx.approvalProfile ??
            ctx.thread.approvalProfile ??
            instance.defaultApprovalProfile ??
            "supervised";
        const t: TurnState = {
            opts: this.options,
            ctx,
            channel: this.resolveChannel(instance),
            isAnthropic: instance.apiProtocol === "anthropic-messages",
            steerQueue: activeRun.steerQueue,
            signal: runCtrl.signal,
            model,
            profile,
            effort:
                ctx.reasoningEffort ??
                ctx.thread.reasoningEffort ??
                instance.defaultReasoningEffort,
            history: [...ctx.history],
            nextSeq: ctx.history.length ? ctx.history[ctx.history.length - 1].seq + 1 : 1,
            tools: [],
            toolMap: new Map(),
            meta: new Map(),
            usage: { has: false, inTok: 0, totalInTok: 0, outTok: 0 },
            doom: { callSig: "", calls: 0, errSig: "", errs: 0, recentSigs: [], guardTriggers: 0 },
        };
        const cachedMeta = this.threadReplayMeta.get(ctx.thread.id);
        if (cachedMeta) {
            for (const [k, v] of cachedMeta) t.meta.set(k, v);
        }
        for (const item of ctx.history) {
            if ((item.kind === "thinking" || item.kind === "tool_call") && item.replayMeta) {
                const hydrated = deserializeReplayMetadata(item.replayMeta);
                if (hydrated) t.meta.set(item.id, hydrated);
            } else if (item.kind === "tool_call" && cachedMeta && !t.meta.has(item.id)) {
                const byCallId = cachedMeta.get(`toolCall:${item.callId}`);
                if (byCallId) t.meta.set(item.id, byCallId);
            }
        }

        let finalText = "";
        const finish = (
            status: Core.DriverTurnResult["status"],
            extra?: { text?: string; error?: string },
        ) => ({
            status,
            ...Core.compactObj({
                assistantText:
                    status === "completed" ? finalText : (extra?.text ?? finalText) || undefined,
                error: extra?.error,
                tokenUsage: snapUsage(t.usage),
            }),
        });
        const loadTools = async () => {
            const raw = ctx.toolExecutor ? await ctx.toolExecutor.listTools() : [];
            const all =
                ctx.requestUserInput && !raw.some((x) => x.name === ASK_USER_TOOL_NAME)
                    ? [...raw, ASK_USER_TOOL_DESCRIPTOR]
                    : raw;
            t.tools =
                profile === "plan"
                    ? all.filter(
                          (x) =>
                              PLAN_MODE_READ_ONLY_TOOLS.has(x.name) ||
                              x.name in READ_ONLY_TOOL_ACTIONS ||
                              x.name === "tool_call",
                      )
                    : all;
            t.toolMap = new Map(all.map((x) => [x.name, x]));
        };

        try {
            if (t.signal.aborted) return { status: "aborted" };
            ctx.emit({ type: "startup_phase", phase: "initializing" });
            await loadTools();
            const driverPromptConfig = ctx.driverPromptConfig ?? instance.promptConfig;
            const systemPrompt = await buildNativeSystemPrompt({
                baseSystemPrompt: this.options.systemPrompt,
                thread: ctx.thread,
                tools: t.tools,
                attachedEnvironments: ctx.attachedEnvironments,
                availableRemoteInstances: ctx.availableRemoteInstances,
                primaryInstance: ctx.thread.target.instance,
                enableProgrammaticToolCalling:
                    ctx.enableProgrammaticToolCalling ??
                    this.options.enableProgrammaticToolCalling ??
                    false,
                driverPromptConfig,
            });
            const stored = this.threadCompactions.get(ctx.thread.id);
            const thSeq = ctx.thread.compactedUpToSeq ?? 0;
            const thSum = ctx.thread.compactionSummary?.trim() || undefined;
            const useStored = Boolean(stored && stored.compactedUpToSeq > thSeq);
            let activeSummary = useStored ? stored!.summary : (thSum ?? stored?.summary);
            let compactedUpToSeq = useStored
                ? stored!.compactedUpToSeq
                : thSum
                  ? thSeq
                  : (stored?.compactedUpToSeq ?? 0);
            if (activeSummary) {
                const pfx = `compacted:${ctx.thread.id}:`;
                t.history = t.history.filter(
                    (i) =>
                        i.kind !== "system_notice" ||
                        (!i.id.startsWith(pfx) && !i.id.startsWith("notice:compact:")),
                );
            }
            upsertCurrentUserMessage(t);
            let prefixIdx =
                compactedUpToSeq > 0 ? t.history.findIndex((i) => i.seq > compactedUpToSeq) : 0;
            if (prefixIdx === -1) prefixIdx = t.history.length;
            let budgetOverride = this.options.maxCharBudget;
            let overflowCount = 0;

            for (let step = 0; step < maxSteps; step += 1) {
                if (t.signal.aborted) return finish("aborted");
                t.steerQueue.splice(0).forEach((text, i) =>
                    addStep(t, {
                        kind: "user_message",
                        id: `${ctx.turnId}:steer:${step}:${i}`,
                        text,
                    }),
                );
                const compiled = compileContext(
                    prefixIdx > 0 ? t.history.slice(prefixIdx) : t.history,
                    {
                        systemPrompt,
                        globalPrompt: ctx.globalPrompt,
                        driverPromptAppendix: driverPromptConfig?.appendix,
                        promptSections: driverPromptConfig?.sections,
                        projectInstructions: ctx.projectInstructions,
                        approvalProfile: profile,
                        memorySnippets: ctx.memorySnippets,
                        compactionSummary: activeSummary,
                        contextWindow: ctxWin,
                        tools: t.tools,
                        ...Core.compactObj({ maxCharBudget: budgetOverride }),
                        stepMetadataByItemId: t.meta,
                    },
                );
                ctx.emit({
                    type: "startup_phase",
                    phase: step === 0 ? "streaming" : `step_${step + 1}`,
                });
                const out = await streamStep(t, compiled.messages, step, overflowCount < 2);
                if (out.aborted) return finish("aborted", { text: finalText || out.asstText });
                if (out.overflowError) {
                    overflowCount += 1;
                    const rem = t.history.length - prefixIdx;
                    const split =
                        rem > 2 ? Math.max(1, Math.floor(rem * 0.65)) : Math.max(0, rem - 1);
                    if (overflowCount >= 2 || split === 0) {
                        const truncated = truncateLargestToolResults(t.history, prefixIdx);
                        emitWarn(
                            ctx,
                            truncated > 0
                                ? `Context window exceeded; truncated ${truncated} oversized tool result(s) and retrying step.`
                                : "Context window exceeded; reducing context budget and retrying step.",
                        );
                    } else {
                        emitWarn(
                            ctx,
                            "Context window exceeded; compacting earlier conversation history and retrying step.",
                        );
                    }
                    if (split > 0) {
                        const slice = t.history.slice(prefixIdx, prefixIdx + split);
                        activeSummary = (
                            await this.compactConversation(instance, {
                                history: slice,
                                model,
                                threadId: ctx.thread.id,
                                previousSummary: activeSummary,
                                signal: t.signal,
                            })
                        ).summary;
                        prefixIdx += split;
                        const upTo = slice[slice.length - 1]?.seq;
                        if (upTo !== undefined) {
                            compactedUpToSeq = Math.max(compactedUpToSeq, upTo);
                            this.threadCompactions.set(ctx.thread.id, {
                                summary: activeSummary,
                                compactedUpToSeq,
                            });
                            ctx.emit({
                                type: "compaction_applied",
                                summary: activeSummary,
                                compactedUpToSeq,
                            });
                        }
                    }
                    budgetOverride = Math.max(
                        overflowCount >= 2 ? 4_000 : 8_000,
                        Math.floor(
                            (budgetOverride ?? compiled.estimatedChars) *
                                (overflowCount >= 2 ? 0.5 : 0.6),
                        ),
                    );
                    step -= 1;
                    continue;
                }
                if (out.incomplete !== undefined)
                    emitWarn(ctx, `Model response stopped early (${out.incomplete}).`);
                const groupKey = `${ctx.turnId}:step:${step}`;
                if (out.thinkBlocks.length || out.thinkText) {
                    const thinkMeta: AssistantStepReplayMetadata = {
                        groupKey,
                        ...Core.compactObj({
                            thinkingBlocks: out.thinkBlocks.length ? out.thinkBlocks : undefined,
                            reasoningContent: out.thinkText || undefined,
                        }),
                    };
                    addStep(t, {
                        kind: "thinking",
                        id: out.thinkId,
                        text: out.thinkText,
                        ...Core.compactObj({ replayMeta: serializeReplayMetadata(thinkMeta) }),
                    });
                    t.meta.set(out.thinkId, thinkMeta);
                }
                if (out.asstText) {
                    finalText = out.asstText;
                    addStep(t, { kind: "assistant_message", id: out.asstId, text: out.asstText });
                    t.meta.set(out.asstId, { groupKey });
                }
                if (!out.calls.length) {
                    if (t.steerQueue.length) continue;
                    return finish("completed");
                }
                const calls = out.incomplete
                    ? out.calls.map((c) =>
                          c.parseError
                              ? c
                              : {
                                    ...c,
                                    parseError: `Tool call aborted because model response was incomplete (${out.incomplete}). Re-issue with concise arguments.`,
                                },
                      )
                    : out.calls;
                const loop = await runStepTools(t, calls, groupKey);
                if (loop.aborted) return finish("aborted");
                if (loop.shouldRefresh && !t.toolMap.has("tool_call") && ctx.toolExecutor)
                    await loadTools();
                if (loop.doomMsg) {
                    emitWarn(ctx, loop.doomMsg);
                    if (loop.doomFatal) return finish("failed", { error: loop.doomMsg });
                    addStep(t, {
                        kind: "user_message",
                        id: `${ctx.turnId}:doomguard:${step}`,
                        text: `[System Guard] ${loop.doomMsg}`,
                    });
                }
            }
            const msg = `Exceeded maximum native agent steps (${maxSteps})`;
            emitWarn(ctx, msg);
            return finish("failed", { error: msg });
        } catch (err: unknown) {
            return t.signal.aborted || E.isAbortError(err)
                ? finish("aborted")
                : finish("failed", { error: Core.formatErrorMessage(err) });
        } finally {
            ctx.signal.removeEventListener("abort", onAbort);
            if (this.activeRuns.get(ctx.thread.id) === activeRun)
                this.activeRuns.delete(ctx.thread.id);
            if (t.history.length) {
                const evicted = Core.setBoundedMapEntry(
                    this.lastSeenHistory,
                    ctx.thread.id,
                    [...t.history],
                    128,
                );
                if (evicted !== undefined) {
                    this.threadCompactions.delete(evicted);
                    this.threadReplayMeta.delete(evicted);
                }
            }
            if (t.meta.size) {
                const persisted = new Map(t.meta);
                for (const item of t.history) {
                    if (item.kind === "tool_call") {
                        const m = t.meta.get(item.id);
                        if (m) persisted.set(`toolCall:${item.callId}`, m);
                    }
                }
                Core.setBoundedMapEntry(this.threadReplayMeta, ctx.thread.id, persisted, 128);
            }
        }
    }

    private resolveChannel(instance: C.DriverInstanceConfig): ModelChannel {
        if (this.options.channelFactory) return this.options.channelFactory(instance);
        const proto = instance.apiProtocol ?? "openai-responses";
        if (proto === "mock") return new MockModelChannel();
        const shared = {
            baseUrl: instance.apiBaseUrl,
            apiKey: resolveApiKey(instance, this.env),
            fetchImpl: this.fetchImpl,
            ...Core.compactObj({
                maxRetries: this.options.maxRetries,
                retryBaseDelayMs: this.options.retryBaseDelayMs,
                idleTimeoutMs: this.options.idleTimeoutMs,
            }),
        };
        return proto === "anthropic-messages"
            ? new AnthropicMessagesChannel(shared)
            : new OpenAiResponsesChannel({
                  ...shared,
                  mode: proto === "openai-chat" ? "chat" : "responses",
              });
    }
}
