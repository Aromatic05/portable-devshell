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
    JsonObject,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    ThreadPlanStep,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    buildDevShellContextBlock,
    defaultProcessSpawner,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    JsonRpcError,
    StdioJsonRpcClient,
    stripAmbientCredentials,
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
    type WarmProcessHandle,
} from "@portable-devshell/harness-driver-core";

export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";

export const CODEX_MODES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

export const CODEX_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

export const CODEX_DEFAULT_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = [
    {
        name: "compact",
        description: "Compact conversation history to free context",
        source: "provider",
    },
    {
        name: "review",
        description: "Review changes in the current workspace",
        source: "provider",
    },
    {
        name: "plan",
        description: "Switch to planning mode before editing files",
        source: "provider",
    },
    {
        name: "init",
        description: "Initialize repository instructions (AGENTS.md)",
        source: "provider",
    },
];

export const CODEX_DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = [
    {
        id: "gpt-5.4",
        label: "GPT-5.4",
        contextWindow: 400_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        contextWindow: 400_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "o3",
        label: "o3",
        contextWindow: 200_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
];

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

export const CODEX_STRICT_DISABLED_FEATURES: readonly string[] = [
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "browser_use",
    "computer_use",
    "image_generation",
    "sleep_tool",
];

export const CODEX_MCP_TOOL_PREFIX = "mcp__devshell_harness__";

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

interface WarmProcessExitEvent {
    readonly error?: Error;
    readonly code?: number | null;
    readonly signal?: NodeJS.Signals | null;
    readonly detail?: string;
}

class WarmCodexProcessHandle implements WarmProcessHandle {
    readonly child: ManagedChildProcess;
    readonly rpc: StdioJsonRpcClient;
    private readonly abortGraceMs: number;
    private readonly stderrDecoder = new StringDecoder("utf8");
    stderrBuffer = "";
    codexThreadId?: string;
    resolvedThreadModel?: string;
    lastTotalUsage?: TokenUsage;
    exited = false;
    private closed = false;
    onProcessExit?: (event: WarmProcessExitEvent) => void;

    constructor(child: ManagedChildProcess, rpc: StdioJsonRpcClient, abortGraceMs: number) {
        this.child = child;
        this.rpc = rpc;
        this.abortGraceMs = abortGraceMs;

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer +=
                    typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
            }
        });

        child.once("error", (error) => {
            this.exited = true;
            this.rpc.close(error);
            this.onProcessExit?.({ error });
        });

        child.once("close", (code, signal) => {
            this.exited = true;
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer += this.stderrDecoder.end();
            }
            const detail =
                this.stderrBuffer.trim() ||
                (signal
                    ? `Codex app-server terminated by signal ${signal}`
                    : `Codex app-server exited with code ${code ?? -1}`);
            this.rpc.close(new Error(detail));
            this.onProcessExit?.({ code, signal, detail });
        });
    }

    resetTurnStderr(): void {
        this.stderrBuffer = "";
    }

    isAlive(): boolean {
        return (
            !this.closed &&
            !this.exited &&
            !this.child.killed &&
            this.child.exitCode === null &&
            this.child.signalCode === null
        );
    }

    detachTurnHandlers(): void {
        this.onProcessExit = undefined;
        this.rpc.setNotificationHandler(() => {});
        this.rpc.setRequestHandler(async (method) => {
            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.detachTurnHandlers();
        this.rpc.close();
        if (!this.exited) {
            terminateChildProcess(this.child, this.abortGraceMs);
        }
    }
}

interface ActiveCodexTurn {
    abort: () => Promise<void>;
    steer?: (message: string) => Promise<boolean>;
}

interface CodexTurnPolicy {
    readonly sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
    readonly sandboxPolicy:
        | { readonly type: "readOnly" }
        | { readonly type: "workspaceWrite" }
        | { readonly type: "dangerFullAccess" };
    readonly approvalPolicy: "untrusted" | "on-request" | "never";
    readonly interactionMode: "plan" | "default";
}

interface ParsedCodexTokenUsagePayload {
    readonly total?: TokenUsage;
    readonly last?: TokenUsage;
    readonly modelContextWindow?: number;
}

const CODEX_CLIENT_INFO = {
    name: "portable-devshell-harness",
    version: "0.1.0",
} as const;

const CODEX_INITIALIZE_PARAMS = {
    clientInfo: CODEX_CLIENT_INFO,
    capabilities: {
        experimentalApi: true,
    },
} as const;

const MAX_MODEL_LIST_PAGES = 20;

function formatTomlKeySegment(segment: string): string {
    return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : JSON.stringify(segment);
}

export function mapApprovalDecisionToCodex(
    decision: ApprovalDecision,
): "accept" | "acceptForSession" | "decline" {
    if (!isApprovalAllowed(decision)) {
        return "decline";
    }
    return isSessionScopeApproval(decision) ? "acceptForSession" : "accept";
}

function parseSingleTokenBreakdown(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const inputTokens =
        asNumber(raw.inputTokens) ??
        asNumber(raw.input_tokens) ??
        asNumber(raw.promptTokens) ??
        asNumber(raw.prompt_tokens);
    const outputTokens =
        asNumber(raw.outputTokens) ??
        asNumber(raw.output_tokens) ??
        asNumber(raw.completionTokens) ??
        asNumber(raw.completion_tokens);

    if (inputTokens === undefined && outputTokens === undefined) return undefined;

    const cachedTokens =
        asNumber(raw.cachedInputTokens) ??
        asNumber(raw.cached_input_tokens) ??
        asNumber(raw.cachedTokens) ??
        asNumber(raw.cached_tokens);

    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

export function parseCodexTokenUsagePayload(
    raw: unknown,
): ParsedCodexTokenUsagePayload | undefined {
    if (!isRecord(raw)) return undefined;
    const container = isRecord(raw.tokenUsage)
        ? raw.tokenUsage
        : isRecord(raw.token_usage)
          ? raw.token_usage
          : raw;

    const modelContextWindow =
        asNumber(container.modelContextWindow) ??
        asNumber(container.model_context_window) ??
        asNumber(raw.modelContextWindow) ??
        asNumber(raw.model_context_window);

    const total = isRecord(container.total)
        ? parseSingleTokenBreakdown(container.total)
        : isRecord(container.usage)
          ? parseSingleTokenBreakdown(container.usage)
          : parseSingleTokenBreakdown(container);

    const last = isRecord(container.last) ? parseSingleTokenBreakdown(container.last) : undefined;

    if (
        total === undefined &&
        last === undefined &&
        (modelContextWindow === undefined || modelContextWindow <= 0)
    ) {
        return undefined;
    }

    return {
        ...(total ? { total } : {}),
        ...(last ? { last } : {}),
        ...(modelContextWindow !== undefined && modelContextWindow > 0
            ? { modelContextWindow: Math.floor(modelContextWindow) }
            : {}),
    };
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
    const parsed = parseCodexTokenUsagePayload(raw);
    return parsed?.last ?? parsed?.total;
}

function tokenCountersRegressed(previous: TokenUsage, current: TokenUsage): boolean {
    return (
        current.inputTokens < previous.inputTokens ||
        current.outputTokens < previous.outputTokens ||
        (previous.cachedTokens !== undefined &&
            current.cachedTokens !== undefined &&
            current.cachedTokens < previous.cachedTokens)
    );
}

function computeTokenUsageDelta(
    previous: TokenUsage | undefined,
    current: TokenUsage,
    last: TokenUsage | undefined,
): TokenUsage {
    if (previous === undefined || tokenCountersRegressed(previous, current)) {
        return last ?? current;
    }
    const inputTokens = Math.max(0, current.inputTokens - previous.inputTokens);
    const outputTokens = Math.max(0, current.outputTokens - previous.outputTokens);
    const cachedTokens =
        current.cachedTokens !== undefined
            ? Math.max(0, current.cachedTokens - (previous.cachedTokens ?? 0))
            : undefined;
    return {
        inputTokens,
        outputTokens,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function addTokenUsage(base: TokenUsage | undefined, delta: TokenUsage): TokenUsage {
    if (!base) {
        return { ...delta };
    }
    const cachedTokens =
        base.cachedTokens !== undefined || delta.cachedTokens !== undefined
            ? (base.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
            : undefined;
    return {
        inputTokens: base.inputTokens + delta.inputTokens,
        outputTokens: base.outputTokens + delta.outputTokens,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

const CODEX_DIRECT_COLLAB_ITEM_TYPES = new Set([
    "spawn_agent",
    "spawnAgent",
    "wait",
    "send_input",
    "sendInput",
    "resume_agent",
    "resumeAgent",
    "close_agent",
    "closeAgent",
]);

const CODEX_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "update_plan",
    "plan_update",
    "todo_write",
    "todowrite",
    "update_steps",
]);

function normalizeCodexPlanStepStatus(raw: unknown): ThreadPlanStep["status"] {
    if (raw === true) return "done";
    if (typeof raw !== "string") return "pending";
    const normalized = raw
        .trim()
        .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
        .toLowerCase()
        .replace(/[\s-]+/gu, "_");
    switch (normalized) {
        case "done":
        case "completed":
        case "complete":
        case "finished":
            return "done";
        case "in_progress":
        case "inprogress":
        case "active":
        case "running":
        case "working":
        case "current":
        case "started":
            return "in_progress";
        case "blocked":
        case "failed":
        case "error":
        case "cancelled":
        case "canceled":
        case "skipped":
            return "blocked";
        case "pending":
        case "todo":
        case "open":
        case "queued":
        case "not_started":
        default:
            return "pending";
    }
}

function isCodexPlanToolName(toolName: string): boolean {
    const trimmed = toolName.trim();
    const mcpMatch = /^mcp__.+?__(.+)$/u.exec(trimmed);
    const base = mcpMatch?.[1]
        ? mcpMatch[1]
        : trimmed.includes(".")
          ? trimmed.slice(trimmed.lastIndexOf(".") + 1)
          : trimmed;
    return CODEX_PLAN_TOOL_NAMES.has(base.toLowerCase());
}

export function parseCodexPlanSteps(raw: unknown): readonly ThreadPlanStep[] | undefined {
    let rawList: unknown;
    let explanation: string | undefined;

    if (Array.isArray(raw)) {
        rawList = raw;
    } else if (isRecord(raw)) {
        const container = isRecord(raw.msg) ? raw.msg : raw;
        explanation = asString(container.explanation)?.trim() || undefined;
        rawList =
            container.plan ??
            container.steps ??
            container.items ??
            container.todos ??
            container.entries;
    }

    if (!Array.isArray(rawList)) {
        return undefined;
    }

    const steps: ThreadPlanStep[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        if (typeof entry === "string") {
            const title = entry.trim();
            if (title) {
                steps.push({
                    id: `step-${i + 1}`,
                    title,
                    status: "pending",
                });
            }
            continue;
        }
        if (!isRecord(entry)) continue;
        const title =
            asString(entry.step)?.trim() ||
            asString(entry.title)?.trim() ||
            asString(entry.content)?.trim() ||
            asString(entry.text)?.trim() ||
            asString(entry.subject)?.trim() ||
            asString(entry.description)?.trim();
        if (!title) continue;

        const rawId =
            asString(entry.id)?.trim() ??
            (typeof entry.id === "number" && Number.isFinite(entry.id)
                ? String(entry.id)
                : undefined);
        const status = normalizeCodexPlanStepStatus(entry.status ?? entry.state ?? entry.completed);
        const detail =
            asString(entry.detail)?.trim() ||
            asString(entry.notes)?.trim() ||
            (asString(entry.description)?.trim() && asString(entry.description)?.trim() !== title
                ? asString(entry.description)?.trim()
                : undefined) ||
            (i === 0 && explanation && rawList.length === 1 ? explanation : undefined);

        steps.push({
            id: rawId || `step-${i + 1}`,
            title,
            status,
            ...(detail ? { detail } : {}),
        });
    }

    return steps;
}

function extractCodexToolProgressChunk(payload: Record<string, unknown>): string | undefined {
    const direct =
        asString(payload.delta) ??
        asString(payload.chunk) ??
        asString(payload.output) ??
        asString(payload.text) ??
        asString(payload.message);
    if (direct && direct.length > 0) {
        return direct;
    }
    if (
        Array.isArray(payload.chunk) &&
        payload.chunk.length > 0 &&
        payload.chunk.every((b) => typeof b === "number")
    ) {
        const decoded = Buffer.from(payload.chunk).toString("utf8");
        return decoded.length > 0 ? decoded : undefined;
    }
    return undefined;
}

function truncateSnippet(value: string, maxLen = 140): string {
    const normalized = value.replace(/\s+/gu, " ").trim();
    if (normalized.length <= maxLen) return normalized;
    return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function normalizeCollabToolName(rawTool: string): string {
    const trimmed = rawTool.trim();
    if (!trimmed) return "collab";
    return trimmed
        .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
        .replace(/[\s-]+/gu, "_")
        .toLowerCase();
}

function extractCollabAgentToolInfo(
    callId: string,
    rawTool: string,
    item: Record<string, unknown>,
): {
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
} {
    const normalizedTool = normalizeCollabToolName(rawTool);
    const role = (
        asString(item.role) ??
        asString(item.agentRole) ??
        asString(item.agent_role) ??
        asString(item.nickname)
    )?.trim();
    const prompt = (asString(item.prompt) ?? asString(item.message) ?? asString(item.task))?.trim();
    const promptSnippet = prompt ? truncateSnippet(prompt, 140) : undefined;
    const model = asString(item.model)?.trim() || undefined;
    const reasoningEffort = (
        asString(item.reasoningEffort) ?? asString(item.reasoning_effort)
    )?.trim();
    const senderThreadId = (
        asString(item.senderThreadId) ?? asString(item.sender_thread_id)
    )?.trim();
    const rawReceivers = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : Array.isArray(item.receiver_thread_ids)
          ? item.receiver_thread_ids
          : undefined;
    const receiverThreadIds = rawReceivers
        ?.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim());

    const summaryParts: string[] = [];
    if (role) summaryParts.push(`[${role}]`);
    if (promptSnippet) {
        summaryParts.push(promptSnippet);
    } else if (receiverThreadIds && receiverThreadIds.length > 0) {
        summaryParts.push(`agents: ${receiverThreadIds.join(", ")}`);
    }
    const summary = summaryParts.length > 0 ? summaryParts.join(" ") : normalizedTool;

    const toolName = role ? `subagent.${normalizedTool} (${role})` : `subagent.${normalizedTool}`;

    return {
        callId,
        toolName,
        source: "builtin",
        input: toJsonValue({
            tool: normalizedTool,
            ...(role ? { role } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
            ...(promptSnippet ? { promptSnippet } : {}),
            summary,
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(senderThreadId ? { senderThreadId } : {}),
            ...(receiverThreadIds && receiverThreadIds.length > 0 ? { receiverThreadIds } : {}),
        }),
    };
}

function formatCollabAgentsStatesOutput(rawStates: unknown): string | undefined {
    if (!isRecord(rawStates)) return undefined;
    const lines: string[] = [];
    for (const [agentId, rawState] of Object.entries(rawStates)) {
        if (!isRecord(rawState)) continue;
        const status = asString(rawState.status)?.trim() ?? "unknown";
        const message = asString(rawState.message)?.trim();
        lines.push(message ? `${agentId} (${status}): ${message}` : `${agentId} (${status})`);
    }
    return lines.length > 0 ? lines.join("\n") : undefined;
}

function extractToolInfoFromItem(
    item: Record<string, unknown>,
    mcpBridge?: DriverMcpInjection,
): {
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
} | null {
    const itemType = asString(item.type);
    const callId = asString(item.id) ?? asString(item.callId);
    if (!itemType || !callId) return null;

    if (itemType === "commandExecution" || itemType === "command_execution") {
        const command = item.command ?? item.parsedCmd;
        return {
            callId,
            toolName: "commandExecution",
            source: "builtin",
            input: toJsonValue({
                ...(command !== undefined ? { command } : {}),
                ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
            }),
        };
    }

    if (itemType === "fileChange" || itemType === "file_change") {
        return {
            callId,
            toolName: "fileChange",
            source: "builtin",
            input: toJsonValue(item.changes ?? item.files ?? {}),
        };
    }

    if (itemType === "mcpToolCall" || itemType === "mcp_tool_call") {
        const server = asString(item.server) ?? asString(item.serverName);
        const tool = asString(item.tool) ?? asString(item.name) ?? "mcp_tool";
        const source: ToolCallSource =
            mcpBridge && server === mcpBridge.serverName ? "bridge" : "mcp";
        return {
            callId,
            toolName: server ? `${server}.${tool}` : tool,
            source,
            input: item.arguments !== undefined ? toJsonValue(item.arguments) : {},
        };
    }

    if (itemType === "collabAgentToolCall" || itemType === "collab_agent_tool_call") {
        const rawTool = asString(item.tool) ?? asString(item.name) ?? "collab";
        return extractCollabAgentToolInfo(callId, rawTool, item);
    }

    if (CODEX_DIRECT_COLLAB_ITEM_TYPES.has(itemType)) {
        return extractCollabAgentToolInfo(callId, itemType, item);
    }

    if (itemType === "toolCall" || itemType === "tool_call") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
        if (CODEX_DIRECT_COLLAB_ITEM_TYPES.has(name)) {
            const merged = isRecord(item.input) ? { ...item, ...item.input } : item;
            return extractCollabAgentToolInfo(callId, name, merged);
        }
        return {
            callId,
            toolName: name,
            source: "builtin",
            input: item.input !== undefined ? toJsonValue(item.input) : {},
        };
    }

    return null;
}

function extractItemOutput(item: Record<string, unknown>): {
    output?: string;
    error?: string;
    durationMs?: number;
} {
    const status = asString(item.status);
    const durationMs = asNumber(item.durationMs) ?? asNumber(item.duration_ms);
    const errorValue = item.error;
    let errorText: string | undefined;

    const collabStatesOutput = formatCollabAgentsStatesOutput(
        item.agentsStates ?? item.agents_states,
    );

    if (typeof errorValue === "string") {
        errorText = errorValue;
    } else if (isRecord(errorValue)) {
        errorText = asString(errorValue.message) ?? JSON.stringify(toJsonValue(errorValue));
    } else if (status === "failed" || status === "declined" || status === "cancelled") {
        errorText =
            asString(item.stderr) ??
            asString(item.aggregatedOutput) ??
            collabStatesOutput ??
            `Tool ${status}`;
    }

    const rawOutput =
        asString(item.aggregatedOutput) ??
        asString(item.output) ??
        asString(item.stdout) ??
        collabStatesOutput ??
        (item.result !== undefined
            ? typeof item.result === "string"
                ? item.result
                : JSON.stringify(toJsonValue(item.result))
            : undefined);

    return {
        ...(rawOutput !== undefined && !errorText ? { output: rawOutput } : {}),
        ...(errorText !== undefined ? { error: errorText } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
    };
}

function isExecFallbackMode(args?: readonly string[]): boolean {
    if (!args || args.length === 0) return false;
    return args[0] === "exec";
}

function resolveRequestedSandbox(args?: readonly string[]): string | undefined {
    if (!args) return undefined;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--sandbox" || arg === "-s") {
            const next = args[i + 1];
            if (next) return next;
        } else if (arg.startsWith("--sandbox=")) {
            const val = arg.slice("--sandbox=".length);
            if (val) return val;
        } else if (arg.startsWith("-s=")) {
            const val = arg.slice("-s=".length);
            if (val) return val;
        } else if (arg === "-c" || arg === "--config") {
            const next = args[i + 1];
            if (next) {
                const match = /^sandbox_mode\s*=\s*"?([^"\s]+)"?$/u.exec(next.trim());
                if (match?.[1]) return match[1];
            }
        }
    }
    return undefined;
}

function hasConfigOverride(args: readonly string[] | undefined, key: string): boolean {
    if (!args) return false;
    const pattern = new RegExp(`^${key}\\s*=`, "u");
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "-c" || arg === "--config") {
            const next = args[i + 1];
            if (next && pattern.test(next.trim())) {
                return true;
            }
        } else if (arg.startsWith("-c=")) {
            if (pattern.test(arg.slice("-c=".length).trim())) {
                return true;
            }
        } else if (arg.startsWith("--config=")) {
            if (pattern.test(arg.slice("--config=".length).trim())) {
                return true;
            }
        }
    }
    return false;
}

function hasDisabledFeatureFlag(args: readonly string[] | undefined, feature: string): boolean {
    if (!args) return false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--disable" && args[i + 1] === feature) {
            return true;
        }
        if (arg === `--disable=${feature}`) {
            return true;
        }
    }
    return false;
}

function resolveEffectiveExecutionMode(context: DriverTurnContext): ExecutionMode {
    if (
        context.thread.executionMode === "devshell-strict" ||
        context.capabilityBoundary?.executionMode === "devshell-strict"
    ) {
        return "devshell-strict";
    }
    if (
        context.thread.executionMode === "devshell-disabled" ||
        context.capabilityBoundary?.executionMode === "devshell-disabled"
    ) {
        return "devshell-disabled";
    }
    return context.thread.executionMode;
}

function resolveEffectiveMcpBridge(
    context: DriverTurnContext,
    effectiveExecutionMode: ExecutionMode,
): DriverMcpInjection | undefined {
    if (effectiveExecutionMode === "devshell-disabled") {
        return undefined;
    }
    return context.mcpBridge;
}

export function mapApprovalProfileToCodexPolicy(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): CodexTurnPolicy {
    if (executionMode === "devshell-strict") {
        // Codex >= 0.180 requires approval for ALL MCP tool calls under sandbox_mode="read-only".
        // Pairing read-only with approvalPolicy="never" causes Codex to hard-reject every
        // devshell-harness MCP call before it can reach ScopedMcpBridge.
        return {
            sandboxMode: "read-only",
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy:
                profile === "plan" || profile === "supervised" ? "untrusted" : "on-request",
            interactionMode: profile === "plan" ? "plan" : "default",
        };
    }

    switch (profile) {
        case "plan":
            return {
                sandboxMode: "read-only",
                sandboxPolicy: { type: "readOnly" },
                approvalPolicy: "untrusted",
                interactionMode: "plan",
            };
        case "supervised":
            return {
                sandboxMode: "read-only",
                sandboxPolicy: { type: "readOnly" },
                approvalPolicy: "untrusted",
                interactionMode: "default",
            };
        case "workspace-auto":
            return {
                sandboxMode: "workspace-write",
                sandboxPolicy: { type: "workspaceWrite" },
                approvalPolicy: "on-request",
                interactionMode: "default",
            };
        case "full-auto":
            return {
                sandboxMode: "danger-full-access",
                sandboxPolicy: { type: "dangerFullAccess" },
                approvalPolicy: "never",
                interactionMode: "default",
            };
    }
}

function isBridgeMcpServerName(
    serverName: string | undefined,
    effectiveMcpBridge?: DriverMcpInjection,
): boolean {
    if (!serverName) return false;
    const normalized = serverName.trim().toLowerCase();
    if (!normalized) return false;
    if (normalized === "devshell-harness" || normalized === "devshell_harness") {
        return true;
    }
    if (effectiveMcpBridge?.serverName) {
        const bridgeName = effectiveMcpBridge.serverName.trim().toLowerCase();
        if (normalized === bridgeName || normalized === bridgeName.replace(/-/gu, "_")) {
            return true;
        }
    }
    return false;
}

function isBridgeMcpToolName(
    toolName: string | undefined,
    effectiveMcpBridge?: DriverMcpInjection,
): boolean {
    if (!toolName) return false;
    const trimmed = toolName.trim();
    if (!trimmed) return false;
    if (
        trimmed.startsWith("mcp__devshell_harness__") ||
        trimmed.startsWith("mcp__devshell-harness__") ||
        trimmed.startsWith("devshell-harness.") ||
        trimmed.startsWith("devshell_harness.")
    ) {
        return true;
    }
    if (effectiveMcpBridge?.serverName) {
        const raw = effectiveMcpBridge.serverName.trim();
        const underscored = raw.replace(/-/gu, "_");
        if (
            trimmed.startsWith(`mcp__${raw}__`) ||
            trimmed.startsWith(`mcp__${underscored}__`) ||
            trimmed.startsWith(`${raw}.`) ||
            trimmed.startsWith(`${underscored}.`)
        ) {
            return true;
        }
    }
    return false;
}

function isBridgeMcpApprovalPayload(
    payload: Record<string, unknown>,
    effectiveExecutionMode: ExecutionMode,
    effectiveMcpBridge?: DriverMcpInjection,
): boolean {
    if (effectiveExecutionMode === "devshell-disabled") return false;
    const meta = isRecord(payload._meta) ? payload._meta : undefined;
    const item = isRecord(payload.item) ? payload.item : undefined;

    const candidateServers = [
        asString(payload.server),
        asString(payload.serverName),
        asString(payload.server_name),
        asString(payload.mcpServer),
        asString(payload.mcp_server),
        meta ? asString(meta.server) : undefined,
        meta ? asString(meta.serverName) : undefined,
        meta ? asString(meta.server_name) : undefined,
        item ? asString(item.server) : undefined,
        item ? asString(item.serverName) : undefined,
    ];
    if (candidateServers.some((server) => isBridgeMcpServerName(server, effectiveMcpBridge))) {
        return true;
    }

    const candidateTools = [
        asString(payload.toolName),
        asString(payload.tool_name),
        asString(payload.tool),
        asString(payload.name),
        meta ? asString(meta.toolName) : undefined,
        meta ? asString(meta.tool_name) : undefined,
        meta ? asString(meta.tool) : undefined,
        item ? asString(item.toolName) : undefined,
        item ? asString(item.tool) : undefined,
        item ? asString(item.name) : undefined,
    ];
    return candidateTools.some((tool) => isBridgeMcpToolName(tool, effectiveMcpBridge));
}

function getElicitationFormProperties(
    payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
    const schema = isRecord(payload.requestedSchema)
        ? payload.requestedSchema
        : isRecord(payload.requested_schema)
          ? payload.requested_schema
          : undefined;
    if (!schema || !isRecord(schema.properties)) return undefined;
    return Object.keys(schema.properties).length > 0 ? schema.properties : undefined;
}

function parseSchemaFieldOptions(prop: Record<string, unknown>): UserQuestionOption[] {
    const options: UserQuestionOption[] = [];
    const seen = new Set<string>();

    const appendOption = (id: string, label: string, description?: string): void => {
        const trimmedId = id.trim();
        const trimmedLabel = label.trim();
        if (!trimmedId || !trimmedLabel || seen.has(trimmedId)) return;
        seen.add(trimmedId);
        options.push({
            id: trimmedId,
            label: trimmedLabel,
            ...(description?.trim() ? { description: description.trim() } : {}),
        });
    };

    if (Array.isArray(prop.oneOf)) {
        for (const entry of prop.oneOf) {
            if (!isRecord(entry)) continue;
            const value = asString(entry.const);
            if (!value) continue;
            appendOption(value, asString(entry.title) ?? value, asString(entry.description));
        }
    }

    if (options.length === 0 && Array.isArray(prop.enum)) {
        const enumNames = Array.isArray(prop.enumNames) ? prop.enumNames : [];
        for (let i = 0; i < prop.enum.length; i += 1) {
            const rawVal = prop.enum[i];
            if (typeof rawVal !== "string") continue;
            const rawLabel = typeof enumNames[i] === "string" ? enumNames[i] : rawVal;
            appendOption(rawVal, rawLabel);
        }
    }

    if (options.length === 0 && isRecord(prop.items)) {
        const itemSchema = prop.items;
        if (Array.isArray(itemSchema.anyOf)) {
            for (const entry of itemSchema.anyOf) {
                if (!isRecord(entry)) continue;
                const value = asString(entry.const);
                if (!value) continue;
                appendOption(value, asString(entry.title) ?? value, asString(entry.description));
            }
        } else if (Array.isArray(itemSchema.enum)) {
            for (const rawVal of itemSchema.enum) {
                if (typeof rawVal === "string") {
                    appendOption(rawVal, rawVal);
                }
            }
        }
    }

    return options;
}

function coerceElicitationFieldValue(
    prop: Record<string, unknown>,
    response: DriverUserInputResponse,
): JsonValue | undefined {
    const propType = asString(prop.type);
    const selected = response.selectedOptionIds?.filter((id) => id.trim().length > 0) ?? [];
    const freeText = response.answer?.trim();

    if (propType === "array") {
        if (selected.length > 0) return [...selected];
        if (freeText) return [freeText];
        return [];
    }

    const rawValue = selected[0] ?? freeText;
    if (rawValue === undefined) return undefined;

    if (propType === "boolean") {
        const lower = rawValue.toLowerCase();
        if (lower === "true" || lower === "yes" || lower === "1") return true;
        if (lower === "false" || lower === "no" || lower === "0") return false;
        return Boolean(rawValue);
    }

    if (propType === "number" || propType === "integer") {
        const parsed = Number(rawValue);
        if (Number.isFinite(parsed)) {
            return propType === "integer" ? Math.trunc(parsed) : parsed;
        }
    }

    return rawValue;
}

function buildChildEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    instance: DriverInstanceConfig,
): Record<string, string> {
    const env = stripAmbientCredentials(baseEnv, instance.envKeys);
    if (instance.extraEnv) {
        for (const [key, value] of Object.entries(instance.extraEnv)) {
            env[key] = value;
        }
    }
    return env;
}

const VALID_REASONING_EFFORTS: ReadonlySet<ReasoningEffort> = new Set([
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
    if (typeof value !== "string") return undefined;
    const lower = value.trim().toLowerCase() as ReasoningEffort;
    return VALID_REASONING_EFFORTS.has(lower) ? lower : undefined;
}

function codexPlanLabel(planType: string | undefined): string | undefined {
    switch (planType) {
        case "free":
            return "ChatGPT Free Subscription";
        case "go":
            return "ChatGPT Go Subscription";
        case "plus":
            return "ChatGPT Plus Subscription";
        case "pro":
            return "ChatGPT Pro 200 Subscription";
        case "prolite":
            return "ChatGPT Pro 100 Subscription";
        case "promax":
            return "ChatGPT Pro 500 Subscription";
        case "self_serve_business_prolite":
            return "ChatGPT Business Premium Subscription";
        case "team":
        case "self_serve_business_usage_based":
        case "business":
            return "ChatGPT Business Subscription";
        case "ent26":
        case "enterprise_cbp_automation":
        case "enterprise_cbp_usage_based":
        case "enterprise":
            return "ChatGPT Enterprise Subscription";
        case "edu":
        case "edu_plus":
        case "edu_pro":
            return "ChatGPT Edu Subscription";
        case "unknown":
            return "ChatGPT Subscription";
        default:
            return undefined;
    }
}

interface CodexRoutingInfo {
    readonly providerId: string;
    readonly providerName?: string;
    readonly baseUrl: string | null | undefined;
    readonly configuredModel?: string;
}

function extractCodexRoutingInfo(config: unknown): CodexRoutingInfo {
    if (!isRecord(config)) {
        return { providerId: "openai", baseUrl: undefined };
    }
    const providerId = asString(config.model_provider)?.trim() || "openai";
    const configuredModel = asString(config.model)?.trim() || undefined;
    if (providerId === "openai") {
        const openaiBase = asString(config.openai_base_url)?.trim() || null;
        return {
            providerId,
            baseUrl: openaiBase,
            ...(configuredModel ? { configuredModel } : {}),
        };
    }

    const providers = isRecord(config.model_providers) ? config.model_providers : undefined;
    const entry = providers && isRecord(providers[providerId]) ? providers[providerId] : undefined;
    if (!entry) {
        return {
            providerId,
            baseUrl: undefined,
            ...(configuredModel ? { configuredModel } : {}),
        };
    }

    const providerName = asString(entry.name)?.trim() || undefined;
    const baseUrl = asString(entry.base_url)?.trim() ?? null;
    return {
        providerId,
        ...(providerName ? { providerName } : {}),
        baseUrl,
        ...(configuredModel ? { configuredModel } : {}),
    };
}

function routesToNativeOpenai(config: unknown): boolean {
    const routing = extractCodexRoutingInfo(config);
    if (routing.baseUrl === undefined) return false;
    if (routing.baseUrl === null) return routing.providerId === "openai";
    try {
        const parsed = new URL(routing.baseUrl);
        return (
            parsed.protocol === "https:" &&
            (parsed.hostname === "api.openai.com" || parsed.hostname === "chatgpt.com")
        );
    } catch {
        return false;
    }
}

function extractCodexCustomEndpoint(config: unknown): string | undefined {
    const routing = extractCodexRoutingInfo(config);
    if (!routing.baseUrl || routesToNativeOpenai(config)) return undefined;
    try {
        const parsed = new URL(routing.baseUrl);
        return /^https?:$/u.test(parsed.protocol) ? parsed.origin : undefined;
    } catch {
        return undefined;
    }
}

function parseCodexSupportedModes(requirementsResponse: unknown): readonly ApprovalProfile[] {
    if (!isRecord(requirementsResponse)) return [...CODEX_MODES];
    const reqs = isRecord(requirementsResponse.requirements)
        ? requirementsResponse.requirements
        : undefined;
    if (!reqs || !Array.isArray(reqs.allowedSandboxModes)) return [...CODEX_MODES];

    const allowed = new Set(
        reqs.allowedSandboxModes.filter((entry): entry is string => typeof entry === "string"),
    );
    if (allowed.size === 0) return [...CODEX_MODES];

    const modeSandboxMap: Readonly<Record<ApprovalProfile, string>> = {
        plan: "read-only",
        supervised: "read-only",
        "workspace-auto": "workspace-write",
        "full-auto": "danger-full-access",
    };

    const filtered = CODEX_MODES.filter((mode) => allowed.has(modeSandboxMap[mode]));
    return filtered.length > 0 ? filtered : [...CODEX_MODES];
}

function mapSkillScope(rawScope: string | undefined): SlashCommandDescriptor["scope"] | undefined {
    switch (rawScope) {
        case "repo":
            return "repo";
        case "project":
            return "project";
        case "user":
        case "personal":
            return "personal";
        case "system":
            return "system";
        case "plugin":
            return "plugin";
        default:
            return undefined;
    }
}

function parseCodexSkillsList(response: unknown, cwd?: string): readonly SlashCommandDescriptor[] {
    if (!isRecord(response) || !Array.isArray(response.data)) return [];
    const entries = response.data.filter((entry): entry is Record<string, unknown> =>
        isRecord(entry),
    );
    const matching = cwd ? entries.find((entry) => asString(entry.cwd) === cwd) : undefined;
    const rawSkills = matching
        ? Array.isArray(matching.skills)
            ? matching.skills
            : []
        : entries.flatMap((entry) => (Array.isArray(entry.skills) ? entry.skills : []));

    const skills: SlashCommandDescriptor[] = [];
    const seen = new Set<string>();

    for (const rawSkill of rawSkills) {
        if (!isRecord(rawSkill)) continue;
        if (asBoolean(rawSkill.enabled) === false) continue;
        const name = asString(rawSkill.name)?.trim();
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());

        const iface = isRecord(rawSkill.interface) ? rawSkill.interface : undefined;
        const description =
            asString(rawSkill.shortDescription)?.trim() ||
            (iface ? asString(iface.shortDescription)?.trim() : undefined) ||
            asString(rawSkill.description)?.trim() ||
            `Codex skill $${name}`;
        const scope = mapSkillScope(asString(rawSkill.scope)?.trim());
        const skillPath = asString(rawSkill.path)?.trim() || undefined;

        skills.push({
            name,
            description,
            source: "skill",
            ...(scope ? { scope } : {}),
            ...(skillPath ? { skillPath } : {}),
        });
    }

    return skills;
}

function normalizeResetTimestamp(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    const num = asNumber(raw);
    if (num === undefined || num <= 0) return undefined;
    const ms = num < 1_000_000_000_000 ? num * 1000 : num;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseSingleCodexRateWindow(
    raw: unknown,
    fallbackId: string,
    fallbackKind: UsageQuotaWindow["kind"],
    fallbackLabel: string,
): UsageQuotaWindow | undefined {
    if (!isRecord(raw)) return undefined;
    const rawUsed = asNumber(raw.usedPercent) ?? asNumber(raw.used_percent);
    const rawRemaining = asNumber(raw.remainingPercent) ?? asNumber(raw.remaining_percent);
    if (rawUsed === undefined && rawRemaining === undefined) return undefined;

    const usedPercent =
        rawUsed !== undefined
            ? Math.min(100, Math.max(0, Math.round(rawUsed * 10) / 10))
            : Math.min(100, Math.max(0, Math.round((100 - rawRemaining!) * 10) / 10));
    const remainingPercent =
        rawRemaining !== undefined
            ? Math.min(100, Math.max(0, Math.round(rawRemaining * 10) / 10))
            : Math.max(0, Math.round((100 - usedPercent) * 10) / 10);

    const windowDurationMins =
        asNumber(raw.windowDurationMins) ?? asNumber(raw.window_duration_mins);
    const resetsAt = normalizeResetTimestamp(raw.resetsAt ?? raw.resets_at);

    let kind: UsageQuotaWindow["kind"] = fallbackKind;
    let label = asString(raw.label)?.trim() || fallbackLabel;
    if (windowDurationMins !== undefined) {
        if (windowDurationMins <= 1_440) {
            kind = "session";
            if (!asString(raw.label)) {
                label =
                    windowDurationMins === 300
                        ? "5-Hour Session"
                        : `${Math.round(windowDurationMins / 60)}-Hour Session`;
            }
        } else if (windowDurationMins <= 10_080) {
            kind = "weekly";
            if (!asString(raw.label)) {
                label = "7-Day Weekly";
            }
        } else if (windowDurationMins <= 44_640) {
            kind = "monthly";
            if (!asString(raw.label)) {
                label = "Monthly";
            }
        }
    }

    return {
        id: asString(raw.id)?.trim() || fallbackId,
        kind,
        label,
        usedPercent,
        remainingPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    };
}

export function parseCodexRateLimits(
    raw: unknown,
    source: DriverUsageLimits["source"],
): DriverUsageLimits | undefined {
    if (!isRecord(raw)) return undefined;

    // Prefer `rateLimitsByLimitId.codex` so model-specific buckets never clobber main allowance.
    const byLimitId = isRecord(raw.rateLimitsByLimitId)
        ? raw.rateLimitsByLimitId
        : isRecord(raw.rate_limits_by_limit_id)
          ? raw.rate_limits_by_limit_id
          : undefined;
    const codexBucket = byLimitId && isRecord(byLimitId.codex) ? byLimitId.codex : undefined;

    const container =
        codexBucket ??
        (isRecord(raw.rateLimits)
            ? raw.rateLimits
            : isRecord(raw.rate_limits)
              ? raw.rate_limits
              : raw);

    // Ignore non-`codex` model-specific limit snapshots so they don't overwrite main allowance.
    const limitId =
        asString(container.limitId)?.trim() ??
        asString(container.limit_id)?.trim() ??
        (codexBucket
            ? undefined
            : (asString(raw.limitId)?.trim() ?? asString(raw.limit_id)?.trim()));
    if (limitId && limitId !== "codex") {
        return undefined;
    }

    const windows: UsageQuotaWindow[] = [];
    const primary = parseSingleCodexRateWindow(
        container.primary,
        "primary",
        "session",
        "5-Hour Session",
    );
    if (primary) windows.push(primary);

    const secondary = parseSingleCodexRateWindow(
        container.secondary,
        "secondary",
        "weekly",
        "7-Day Weekly",
    );
    if (secondary) windows.push(secondary);

    const individual = isRecord(container.individualLimit)
        ? container.individualLimit
        : isRecord(container.individual_limit)
          ? container.individual_limit
          : undefined;
    if (individual) {
        const parsedIndividual = parseSingleCodexRateWindow(
            individual,
            "individual",
            "monthly",
            "Monthly Credit Limit",
        );
        if (parsedIndividual) windows.push(parsedIndividual);
    }

    const rawList = Array.isArray(container.windows)
        ? container.windows
        : Array.isArray(container.limits)
          ? container.limits
          : undefined;
    if (rawList) {
        for (let i = 0; i < rawList.length; i += 1) {
            const parsed = parseSingleCodexRateWindow(
                rawList[i],
                `window_${i}`,
                "other",
                `Limit ${i + 1}`,
            );
            if (parsed) windows.push(parsed);
        }
    }

    if (windows.length === 0) return undefined;

    const accountEmail =
        asString(container.email) ?? asString(raw.email) ?? asString(container.accountEmail);
    return {
        checkedAt: new Date().toISOString(),
        windows,
        source,
        ...(accountEmail ? { accountEmail } : {}),
    };
}

function formatAttachmentRef(attachment: AttachmentRecord): string {
    const details: string[] = [];
    if (attachment.mimeType) details.push(attachment.mimeType);
    if (attachment.path) {
        details.push(`path=${attachment.path}`);
    } else if (attachment.url) {
        details.push(`url=${attachment.url}`);
    }
    return details.length > 0 ? `${attachment.name} (${details.join(", ")})` : attachment.name;
}

function buildCodexTurnInput(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): JsonObject[] {
    if (!attachments || attachments.length === 0) {
        return [{ type: "text", text: inputText }];
    }

    const refs: string[] = [];
    const mediaInputs: JsonObject[] = [];

    for (const attachment of attachments) {
        refs.push(formatAttachmentRef(attachment));
        const isImage = attachment.mimeType.toLowerCase().startsWith("image/");
        if (!isImage) continue;

        if (attachment.path) {
            mediaInputs.push({ type: "localImage", path: attachment.path });
        } else if (attachment.previewDataUrl) {
            mediaInputs.push({ type: "image", url: attachment.previewDataUrl });
        } else if (attachment.url) {
            mediaInputs.push({ type: "image", url: attachment.url });
        }
    }

    const refLine = `[Attachments: ${refs.join("; ")}]`;
    const combinedText = inputText.length > 0 ? `${inputText}\n\n${refLine}` : refLine;
    return [{ type: "text", text: combinedText }, ...mediaInputs];
}

function buildCodexExecPrompt(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): string {
    if (!attachments || attachments.length === 0) {
        return inputText;
    }
    const refs = attachments.map((attachment) => formatAttachmentRef(attachment)).join("; ");
    const refLine = `[Attachments: ${refs}]`;
    return inputText.length > 0 ? `${inputText}\n\n${refLine}` : refLine;
}

function buildCodexModelDescriptors(
    discoveredModels: readonly ModelDescriptor[],
    configuredModels?: readonly string[],
    configuredDefaultModel?: string,
): readonly ModelDescriptor[] {
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();
    const hasExplicitDefault = discoveredModels.some((item) => item.isDefault === true);

    const append = (item: ModelDescriptor): void => {
        if (!item.id || seen.has(item.id)) return;
        seen.add(item.id);
        const shouldMarkDefault =
            !hasExplicitDefault &&
            configuredDefaultModel !== undefined &&
            item.id === configuredDefaultModel;
        descriptors.push(shouldMarkDefault ? { ...item, isDefault: true } : item);
    };

    if (discoveredModels.length > 0) {
        for (const item of discoveredModels) {
            append(item);
        }
    } else {
        for (const builtin of CODEX_DEFAULT_MODEL_DESCRIPTORS) {
            append(builtin);
        }
    }

    if (configuredModels) {
        for (const modelId of configuredModels) {
            const trimmed = modelId.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            descriptors.push({
                id: trimmed,
                contextWindow: 200_000,
                reasoningLevels: CODEX_REASONING_LEVELS,
                supportsVision: true,
            });
        }
    }

    return descriptors;
}

function collectReasoningLevels(
    descriptors: readonly ModelDescriptor[],
): readonly ReasoningEffort[] {
    const order: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
    const found = new Set<ReasoningEffort>();
    for (const descriptor of descriptors) {
        if (!descriptor.reasoningLevels) continue;
        for (const level of descriptor.reasoningLevels) {
            found.add(level);
        }
    }
    if (found.size === 0) {
        return [...CODEX_REASONING_LEVELS];
    }
    return order.filter((level) => found.has(level));
}

export function parseCodexRpcModelList(raw: unknown): ModelDescriptor[] {
    if (!isRecord(raw)) return [];
    const items = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : [];
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    for (const entry of items) {
        if (typeof entry === "string") {
            const id = entry.trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            descriptors.push({
                id,
                reasoningLevels: CODEX_REASONING_LEVELS,
                supportsVision: true,
            });
            continue;
        }
        if (!isRecord(entry)) continue;
        if (asBoolean(entry.hidden) === true) continue;

        const id = (asString(entry.model) ?? asString(entry.slug) ?? asString(entry.id))?.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const label =
            (
                asString(entry.displayName) ??
                asString(entry.display_name) ??
                asString(entry.label) ??
                asString(entry.name)
            )?.trim() || undefined;
        const description = asString(entry.description)?.trim() || undefined;
        const contextWindow = asNumber(entry.contextWindow) ?? asNumber(entry.context_window);
        const isDefault = asBoolean(entry.isDefault) === true;
        const defaultEffort = normalizeReasoningEffort(
            entry.defaultReasoningEffort ??
                entry.default_reasoning_level ??
                entry.defaultReasoningLevel,
        );

        const reasoningLevels: ReasoningEffort[] = [];
        const rawEfforts =
            entry.supportedReasoningEfforts ??
            entry.supported_reasoning_levels ??
            entry.reasoningLevels;
        if (Array.isArray(rawEfforts)) {
            for (const effEntry of rawEfforts) {
                const eff =
                    typeof effEntry === "string"
                        ? normalizeReasoningEffort(effEntry)
                        : isRecord(effEntry)
                          ? normalizeReasoningEffort(effEntry.reasoningEffort ?? effEntry.effort)
                          : undefined;
                if (eff && !reasoningLevels.includes(eff)) {
                    reasoningLevels.push(eff);
                }
            }
        }

        const rawModalities = entry.inputModalities ?? entry.input_modalities;
        const supportsVision = Array.isArray(rawModalities)
            ? rawModalities.some((m) => typeof m === "string" && m.toLowerCase() === "image")
            : undefined;

        descriptors.push({
            id,
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
            ...(isDefault ? { isDefault: true } : {}),
            ...(contextWindow !== undefined && contextWindow > 0
                ? { contextWindow: Math.floor(contextWindow) }
                : {}),
            ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
        });
    }

    return descriptors;
}

function parseCodexVersionFromInit(initResponse: unknown): string | undefined {
    if (!isRecord(initResponse)) return undefined;
    const userAgent = asString(initResponse.userAgent);
    if (!userAgent) return undefined;
    const match = /\/([^\s]+)/u.exec(userAgent);
    return match?.[1]?.trim() || undefined;
}

function isUnsupportedRpcError(error: unknown): boolean {
    if (error instanceof JsonRpcError && error.code === -32601) {
        return true;
    }
    const msg = error instanceof Error ? error.message : String(error);
    return /method not found|unknown variant|unsupported|not supported/iu.test(msg);
}

function buildConfigArgs(instance: DriverInstanceConfig, context: DriverTurnContext): string[] {
    const configArgs: string[] = [];
    const effectiveExecutionMode = resolveEffectiveExecutionMode(context);
    const effectiveMcpBridge = resolveEffectiveMcpBridge(context, effectiveExecutionMode);

    const approvalProfile: ApprovalProfile =
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised";
    const policy = mapApprovalProfileToCodexPolicy(approvalProfile, effectiveExecutionMode);

    if (effectiveExecutionMode === "devshell-strict") {
        for (const feature of CODEX_STRICT_DISABLED_FEATURES) {
            if (!hasDisabledFeatureFlag(instance.args, feature)) {
                configArgs.push("--disable", feature);
            }
        }
        if (
            context.strictKeepWebSearch === false &&
            !hasConfigOverride(instance.args, "web_search")
        ) {
            configArgs.push("-c", 'web_search="disabled"');
        }
    }

    if (
        resolveRequestedSandbox(instance.args) === undefined &&
        !hasConfigOverride(instance.args, "sandbox_mode")
    ) {
        configArgs.push("-c", `sandbox_mode=${JSON.stringify(policy.sandboxMode)}`);
    }

    if (!hasConfigOverride(instance.args, "approval_policy")) {
        configArgs.push("-c", `approval_policy=${JSON.stringify(policy.approvalPolicy)}`);
    }

    const reasoningEffort =
        context.reasoningEffort ??
        context.thread.reasoningEffort ??
        instance.defaultReasoningEffort;
    if (
        reasoningEffort &&
        reasoningEffort !== "none" &&
        !hasConfigOverride(instance.args, "model_reasoning_effort")
    ) {
        configArgs.push("-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
    }

    if (effectiveMcpBridge) {
        const serverKey = formatTomlKeySegment(effectiveMcpBridge.serverName);
        configArgs.push(
            "-c",
            `mcp_servers.${serverKey}.url=${JSON.stringify(effectiveMcpBridge.endpointUrl)}`,
            "-c",
            `mcp_servers.${serverKey}.bearer_token_env_var=${JSON.stringify(CODEX_MCP_TOKEN_ENV_VAR)}`,
        );

        const headerEntries: Array<[string, string]> = [];
        let hasExposureHeader = false;
        if (effectiveMcpBridge.headers) {
            for (const [headerName, headerValue] of Object.entries(effectiveMcpBridge.headers)) {
                const lower = headerName.toLowerCase();
                if (lower === "authorization") continue;
                if (lower === "x-harness-tool-exposure") {
                    hasExposureHeader = true;
                }
                headerEntries.push([headerName, headerValue]);
            }
        }
        if (!hasExposureHeader) {
            headerEntries.push([
                "x-harness-tool-exposure",
                effectiveMcpBridge.exposureMode ?? "deferred-proxy",
            ]);
        }

        for (const [headerName, headerValue] of headerEntries) {
            configArgs.push(
                "-c",
                `mcp_servers.${serverKey}.http_headers.${formatTomlKeySegment(headerName)}=${JSON.stringify(headerValue)}`,
            );
        }
    }

    return configArgs;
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
    private readonly activeTurns = new Map<string, ActiveCodexTurn>();
    private readonly warmPool: WarmProcessPool<WarmCodexProcessHandle>;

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
        if (signal?.aborted) {
            return {
                available: false,
                installed: true,
                status: "error",
                detail: "Probe aborted",
            };
        }

        const sessionResult = await this.withAppServerSession(
            instance,
            this.probeTimeoutMs,
            signal,
            async (rpc, initResponse) => {
                const version = parseCodexVersionFromInit(initResponse);
                const accountResponse = await rpc.request("account/read", {}, this.probeTimeoutMs);
                const accountObj =
                    isRecord(accountResponse) && isRecord(accountResponse.account)
                        ? accountResponse.account
                        : null;
                const requiresOpenaiAuth = isRecord(accountResponse)
                    ? (asBoolean(accountResponse.requiresOpenaiAuth) ?? false)
                    : false;

                if (accountObj === null && requiresOpenaiAuth) {
                    return {
                        unauthenticated: true as const,
                        version,
                    };
                }

                const cwd = this.workspaceCwd;
                const [modelsSettled, configSettled, requirementsSettled, skillsSettled] =
                    await Promise.allSettled([
                        this.fetchAllModels(rpc, this.probeTimeoutMs),
                        rpc.request("config/read", { includeLayers: false }, this.probeTimeoutMs),
                        rpc.request("configRequirements/read", {}, this.probeTimeoutMs),
                        rpc.request("skills/list", cwd ? { cwds: [cwd] } : {}, this.probeTimeoutMs),
                    ]);

                const discoveredModels =
                    modelsSettled.status === "fulfilled" ? modelsSettled.value : [];
                const configPayload =
                    configSettled.status === "fulfilled" &&
                    isRecord(configSettled.value) &&
                    isRecord(configSettled.value.config)
                        ? configSettled.value.config
                        : configSettled.status === "fulfilled"
                          ? configSettled.value
                          : undefined;
                const requirementsPayload =
                    requirementsSettled.status === "fulfilled"
                        ? requirementsSettled.value
                        : undefined;
                const skills =
                    skillsSettled.status === "fulfilled"
                        ? parseCodexSkillsList(skillsSettled.value, cwd)
                        : [];

                return {
                    unauthenticated: false as const,
                    version,
                    accountObj,
                    requiresOpenaiAuth,
                    discoveredModels,
                    configPayload,
                    requirementsPayload,
                    skills,
                };
            },
        );

        if (!sessionResult.ok) {
            return {
                available: false,
                installed: sessionResult.installed,
                status: "error",
                detail: sessionResult.error,
                modelDescriptors: buildCodexModelDescriptors([], instance.models),
                modes: [...CODEX_MODES],
                reasoningLevels: [...CODEX_REASONING_LEVELS],
                commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            };
        }

        const data = sessionResult.value;
        if (data.unauthenticated) {
            return {
                available: false,
                installed: true,
                status: "error",
                detail: "Codex is not signed in. Run `codex login` or configure an API key.",
                ...(data.version ? { version: data.version } : {}),
                models: [],
                modelDescriptors: [],
                modes: [...CODEX_MODES],
                reasoningLevels: [...CODEX_REASONING_LEVELS],
                commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
                auth: {
                    status: "unauthenticated",
                    label: "Codex",
                },
            };
        }

        const routing = extractCodexRoutingInfo(data.configPayload);
        const customEndpoint = extractCodexCustomEndpoint(data.configPayload);
        const modelDescriptors = buildCodexModelDescriptors(
            data.discoveredModels,
            instance.models,
            routing.configuredModel,
        );
        const reasoningLevels = collectReasoningLevels(modelDescriptors);
        const modes = parseCodexSupportedModes(data.requirementsPayload);

        let auth: DriverAuthStatus;
        if (data.accountObj) {
            const accountType = asString(data.accountObj.type);
            const email =
                accountType === "chatgpt"
                    ? asString(data.accountObj.email)?.trim() || undefined
                    : undefined;
            let label = "Codex";
            if (accountType === "apiKey") {
                label = "OpenAI API Key";
            } else if (accountType === "amazonBedrock") {
                label = "Amazon Bedrock";
            } else if (accountType === "gcp") {
                label = "Google Cloud Vertex AI";
            } else if (accountType === "chatgpt") {
                label =
                    codexPlanLabel(asString(data.accountObj.planType)) ?? "ChatGPT Subscription";
            }
            auth = {
                status: "authenticated",
                label,
                ...(email ? { email } : {}),
                ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            };
        } else {
            auth = {
                status: "authenticated",
                label:
                    routing.providerName ||
                    (routing.providerId !== "openai" ? routing.providerId : undefined) ||
                    (customEndpoint ? "Custom API endpoint" : "Codex"),
                ...(customEndpoint ? { endpoint: customEndpoint } : {}),
            };
        }

        const models = modelDescriptors.map((descriptor) => descriptor.id);

        return {
            available: true,
            installed: true,
            status: "ready",
            ...(data.version ? { version: data.version } : {}),
            models,
            modelDescriptors,
            modes,
            reasoningLevels,
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            ...(data.skills.length > 0 ? { skills: data.skills } : {}),
            auth,
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (signal?.aborted) {
            return buildCodexModelDescriptors([], instance.models);
        }

        const timeoutMs = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const sessionResult = await this.withAppServerSession(
            instance,
            timeoutMs,
            signal,
            async (rpc) => {
                const [models, configSettled] = await Promise.all([
                    this.fetchAllModels(rpc, timeoutMs),
                    rpc
                        .request("config/read", { includeLayers: false }, timeoutMs)
                        .then((res) => res)
                        .catch(() => undefined),
                ]);
                const configPayload =
                    isRecord(configSettled) && isRecord(configSettled.config)
                        ? configSettled.config
                        : configSettled;
                const configuredModel = extractCodexRoutingInfo(configPayload).configuredModel;
                return { models, configuredModel };
            },
        );

        if (!sessionResult.ok) {
            return buildCodexModelDescriptors([], instance.models);
        }

        return buildCodexModelDescriptors(
            sessionResult.value.models,
            instance.models,
            sessionResult.value.configuredModel,
        );
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        if (signal?.aborted) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                message: "Usage probe aborted",
            };
        }

        const timeoutMs = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);
        const sessionResult = await this.withAppServerSession(
            instance,
            timeoutMs,
            signal,
            async (rpc) => {
                const [accountResponse, configResponse] = await Promise.all([
                    rpc.request("account/read", {}, timeoutMs),
                    rpc
                        .request("config/read", { includeLayers: false }, timeoutMs)
                        .catch(() => undefined),
                ]);

                const accountObj =
                    isRecord(accountResponse) && isRecord(accountResponse.account)
                        ? accountResponse.account
                        : null;
                const requiresOpenaiAuth = isRecord(accountResponse)
                    ? (asBoolean(accountResponse.requiresOpenaiAuth) ?? false)
                    : false;

                if (accountObj === null && requiresOpenaiAuth) {
                    return {
                        checkedAt,
                        windows: [],
                        source: "active_probe" as const,
                        message: "Codex is not signed in.",
                    };
                }

                const configPayload =
                    isRecord(configResponse) && isRecord(configResponse.config)
                        ? configResponse.config
                        : configResponse;

                if (
                    accountObj?.type === "apiKey" ||
                    !requiresOpenaiAuth ||
                    (configPayload !== undefined && !routesToNativeOpenai(configPayload))
                ) {
                    return {
                        checkedAt,
                        windows: [],
                        source: "active_probe" as const,
                        unsupported: true,
                        message: "Custom Codex provider does not report OpenAI subscription quota.",
                    };
                }

                try {
                    const response = await rpc.request("account/rateLimits/read", {}, timeoutMs);
                    const parsed = parseCodexRateLimits(response, "active_probe");
                    if (parsed) {
                        const accountEmail =
                            parsed.accountEmail ??
                            (accountObj?.type === "chatgpt"
                                ? asString(accountObj.email)?.trim() || undefined
                                : undefined);
                        return {
                            ...parsed,
                            ...(accountEmail ? { accountEmail } : {}),
                        };
                    }
                    return {
                        checkedAt,
                        windows: [],
                        source: "active_probe" as const,
                        unsupported: true,
                        message: "Codex app-server did not return rate limit windows.",
                    };
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (isUnsupportedRpcError(error)) {
                        return {
                            checkedAt,
                            windows: [],
                            source: "active_probe" as const,
                            unsupported: true,
                            message,
                        };
                    }
                    // Propagate 429 / rate-limit / network / transient RPC errors without masking as unsupported.
                    return {
                        checkedAt,
                        windows: [],
                        source: "active_probe" as const,
                        message,
                    };
                }
            },
        );

        if (!sessionResult.ok) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                message: sessionResult.error,
            };
        }

        return sessionResult.value;
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        const effectiveExecutionMode = resolveEffectiveExecutionMode(context);
        const effectiveMcpBridge = resolveEffectiveMcpBridge(context, effectiveExecutionMode);

        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        if (effectiveMcpBridge) {
            env[CODEX_MCP_TOKEN_ENV_VAR] = effectiveMcpBridge.bearerToken;
        }

        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(instance, context);

        if (isExecFallbackMode(instance.args)) {
            await this.warmPool.evict(context.thread.id);
            return this.runExecTurn(command, instance, context, configArgs, env, cwd);
        }

        return this.runAppServerTurn(command, instance, context, configArgs, env, cwd);
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        if (!active?.steer) return false;
        return active.steer(message);
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (active) {
            await active.abort();
        }
        await this.warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        await Promise.allSettled([
            this.warmPool.disposeAll(),
            ...[...this.activeTurns.values()].map(async (active) => active.abort()),
        ]);
    }

    private async fetchAllModels(
        rpc: StdioJsonRpcClient,
        timeoutMs: number,
    ): Promise<ModelDescriptor[]> {
        const models: ModelDescriptor[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;

        for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
            const response = await rpc.request("model/list", cursor ? { cursor } : {}, timeoutMs);
            for (const descriptor of parseCodexRpcModelList(response)) {
                if (!seen.has(descriptor.id)) {
                    seen.add(descriptor.id);
                    models.push(descriptor);
                }
            }
            const nextCursor = isRecord(response)
                ? asString(response.nextCursor)?.trim()
                : undefined;
            if (!nextCursor) break;
            cursor = nextCursor;
        }

        return models;
    }

    private async withAppServerSession<T>(
        instance: DriverInstanceConfig,
        timeoutMs: number,
        signal: AbortSignal | undefined,
        run: (rpc: StdioJsonRpcClient, initResponse: unknown) => Promise<T>,
    ): Promise<
        | { readonly ok: true; readonly value: T }
        | { readonly ok: false; readonly installed: boolean; readonly error: string }
    > {
        if (signal?.aborted) {
            return { ok: false, installed: true, error: "Operation aborted" };
        }

        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);

        let child: ManagedChildProcess;
        try {
            child = this.spawner(command, ["app-server"], {
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (error) {
            const errCode = (error as NodeJS.ErrnoException).code;
            return {
                ok: false,
                installed: errCode !== "ENOENT",
                error: error instanceof Error ? error.message : String(error),
            };
        }

        if (!child.stdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return {
                ok: false,
                installed: true,
                error: "Codex app-server stdio streams are unavailable",
            };
        }

        const stderrDecoder = new StringDecoder("utf8");
        let stderrBuffer = "";
        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (stderrBuffer.length < 8_192) {
                stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
            }
        });

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, timeoutMs);
        let exited = false;
        let spawnErrCode: string | undefined;

        child.once("error", (error) => {
            exited = true;
            spawnErrCode = (error as NodeJS.ErrnoException).code;
            rpc.close(error);
        });
        child.once("close", (code, sig) => {
            exited = true;
            if (stderrBuffer.length < 8_192) {
                stderrBuffer += stderrDecoder.end();
            }
            const detail =
                stderrBuffer.trim() ||
                (sig
                    ? `Codex app-server terminated by signal ${sig}`
                    : `Codex app-server exited with code ${code ?? -1}`);
            rpc.close(new Error(detail));
        });

        const onAbort = (): void => {
            rpc.close(new Error("Operation aborted"));
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            const initResponse = await rpc.request(
                "initialize",
                CODEX_INITIALIZE_PARAMS,
                timeoutMs,
            );
            rpc.notify("initialized", {});
            const value = await run(rpc, initResponse);
            return { ok: true, value };
        } catch (error) {
            return {
                ok: false,
                installed: spawnErrCode !== "ENOENT",
                error: error instanceof Error ? error.message : String(error),
            };
        } finally {
            signal?.removeEventListener("abort", onAbort);
            rpc.close();
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        }
    }

    private async runAppServerTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const effectiveExecutionMode = resolveEffectiveExecutionMode(context);
        const effectiveMcpBridge = resolveEffectiveMcpBridge(context, effectiveExecutionMode);
        const args: string[] = [...configArgs, "app-server", ...(instance.args ?? [])];

        const model = context.thread.model ?? instance.model;
        const approvalProfile: ApprovalProfile =
            context.approvalProfile ??
            context.thread.approvalProfile ??
            instance.defaultApprovalProfile ??
            "supervised";
        const policy = mapApprovalProfileToCodexPolicy(approvalProfile, effectiveExecutionMode);
        const requestedSandbox = resolveRequestedSandbox(instance.args);
        const effectiveSandbox =
            effectiveExecutionMode === "devshell-strict"
                ? "read-only"
                : (requestedSandbox ?? policy.sandboxMode);
        const reasoningEffort =
            context.reasoningEffort ??
            context.thread.reasoningEffort ??
            instance.defaultReasoningEffort;
        const effectiveEffort =
            reasoningEffort && reasoningEffort !== "none" ? reasoningEffort : undefined;
        const developerInstructions = buildDevShellContextBlock({
            executionMode: effectiveExecutionMode,
            exposureMode: effectiveMcpBridge?.exposureMode,
            mcpToolPrefix: CODEX_MCP_TOOL_PREFIX,
            target: context.thread.target,
            attachedEnvironments: context.attachedEnvironments,
            availableRemoteInstances: context.availableRemoteInstances,
            enableProgrammaticToolCalling: context.enableProgrammaticToolCalling,
            strictKeepWebSearch: context.strictKeepWebSearch,
            driverKind: "codex",
            projectInstructions: context.projectInstructions,
            memorySnippets: context.memorySnippets,
        });

        const warmKey = context.thread.id;
        const warmFingerprint = JSON.stringify({
            instanceId: instance.id,
            command,
            args,
            cwd,
            executionMode: effectiveExecutionMode,
            approvalProfile,
            mcpUrl: effectiveMcpBridge?.endpointUrl ?? null,
            mcpToken: effectiveMcpBridge?.bearerToken ?? null,
            mcpServerName: effectiveMcpBridge?.serverName ?? null,
            mcpExposureMode: effectiveMcpBridge?.exposureMode ?? null,
            model: model ?? null,
            reasoningEffort: effectiveEffort ?? null,
            developerInstructions: developerInstructions ?? null,
        });

        let warmHandle: WarmCodexProcessHandle | undefined;
        let reusedWarm = false;
        const candidate = this.warmPool.take(warmKey, warmFingerprint);
        if (candidate) {
            const expectedThreadId = context.thread.externalSessionId ?? candidate.codexThreadId;
            if (
                candidate.isAlive() &&
                candidate.codexThreadId !== undefined &&
                candidate.codexThreadId === expectedThreadId
            ) {
                warmHandle = candidate;
                reusedWarm = true;
            } else {
                candidate.close();
            }
        }

        if (!warmHandle) {
            context.emit({ type: "startup_phase", phase: "spawning_codex" });
            let child: ManagedChildProcess;
            try {
                child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
            } catch (error) {
                return {
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                };
            }

            if (!child.stdin || !child.stdout) {
                terminateChildProcess(child, this.abortGraceMs);
                return {
                    status: "failed",
                    error: "Codex app-server stdio streams are unavailable",
                };
            }

            const rpcClient = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
            warmHandle = new WarmCodexProcessHandle(child, rpcClient, this.abortGraceMs);
        }

        const handle = warmHandle;
        const { child, rpc } = handle;
        handle.resetTurnStderr();

        const approvalController = new AbortController();
        let externalSessionId = reusedWarm
            ? handle.codexThreadId
            : context.thread.externalSessionId;
        let activeCodexTurnId: string | undefined;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let baselineTotalUsage: TokenUsage | undefined = reusedWarm
            ? handle.lastTotalUsage
            : undefined;
        let emittedContextWindow: number | undefined;
        let aborted = false;
        let interruptSentForTurnId: string | undefined;
        let interruptSentWithoutTurnId = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let finalResult: DriverTurnResult | undefined;

        const streamedItems = new Set<string>();
        const startedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();
        const emittedPlanSignatures = new Map<string, string>();

        const maybeEmitPlanFromTool = (
            callId: string,
            toolName: string,
            input: JsonValue,
        ): void => {
            if (!isCodexPlanToolName(toolName)) return;
            const steps = parseCodexPlanSteps(input);
            if (steps === undefined) return;
            const sig = JSON.stringify(steps);
            if (emittedPlanSignatures.get(callId) === sig) return;
            emittedPlanSignatures.set(callId, sig);
            context.emit({
                type: "plan_updated",
                steps,
            });
        };

        let resolveTurn!: (result: DriverTurnResult) => void;
        let turnSettled = false;
        const turnDone = new Promise<DriverTurnResult>((resolve) => {
            resolveTurn = (result) => {
                if (turnSettled) return;
                turnSettled = true;
                resolve(result);
            };
        });

        handle.onProcessExit = (exitEvent) => {
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            const errMessage = exitEvent.error?.message ?? exitEvent.detail ?? "Codex exited";
            resolveTurn({
                status: aborted ? "aborted" : "failed",
                error: aborted ? undefined : errMessage,
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            });
        };

        const recordTokenUsageUpdate = (payload: unknown): void => {
            const parsed = parseCodexTokenUsagePayload(payload);
            if (!parsed) return;

            if (
                parsed.modelContextWindow !== undefined &&
                parsed.modelContextWindow !== emittedContextWindow
            ) {
                emittedContextWindow = parsed.modelContextWindow;
                context.emit({
                    type: "driver_metadata_discovered",
                    contextWindow: parsed.modelContextWindow,
                });
            }

            let delta: TokenUsage | undefined;
            if (parsed.total) {
                delta = computeTokenUsageDelta(baselineTotalUsage, parsed.total, parsed.last);
                baselineTotalUsage = parsed.total;
            } else if (parsed.last) {
                delta = parsed.last;
            }

            if (delta) {
                tokenUsage = addTokenUsage(tokenUsage, delta);
            }

            // Orchestrator treats `token_usage` events as single-step context window fill.
            // Emit `parsed.last` (the latest model step's input/cached/output tokens) rather
            // than the cumulative multi-step sum so the context gauge reflects true fill.
            const latestStepUsage =
                parsed.last ??
                (delta && (delta.inputTokens > 0 || delta.outputTokens > 0) ? delta : undefined);
            if (latestStepUsage) {
                context.emit({
                    type: "token_usage",
                    inputTokens: latestStepUsage.inputTokens,
                    outputTokens: latestStepUsage.outputTokens,
                    ...(latestStepUsage.cachedTokens !== undefined
                        ? { cachedTokens: latestStepUsage.cachedTokens }
                        : {}),
                });
            }
        };

        rpc.setNotificationHandler((method, params) => {
            const payload = isRecord(params) ? params : {};

            if (method === "turn/started") {
                const startedTurnId = this.extractTurnId(payload);
                if (startedTurnId && !activeCodexTurnId) {
                    activeCodexTurnId = startedTurnId;
                }
                return;
            }

            if (method === "item/agentMessage/delta") {
                const delta = asString(payload.delta) ?? asString(payload.text);
                if (delta) {
                    const itemId =
                        asString(payload.itemId) ??
                        asString(payload.id) ??
                        `${context.turnId}:assistant`;
                    streamedItems.add(itemId);
                    assistantText += delta;
                    context.emit({
                        type: "assistant_delta",
                        itemId,
                        delta,
                    });
                }
                return;
            }

            if (
                method === "item/reasoning/summaryTextDelta" ||
                method === "item/reasoning/textDelta"
            ) {
                const delta = asString(payload.delta) ?? asString(payload.text);
                if (delta) {
                    const itemId =
                        asString(payload.itemId) ??
                        asString(payload.id) ??
                        `${context.turnId}:thinking`;
                    context.emit({
                        type: "thinking_delta",
                        itemId,
                        delta,
                    });
                }
                return;
            }

            if (
                method === "item/commandExecution/outputDelta" ||
                method === "item/command_execution/outputDelta" ||
                method === "item/fileChange/outputDelta" ||
                method === "item/file_change/outputDelta" ||
                method === "item/mcpToolCall/progress" ||
                method === "item/mcp_tool_call/progress" ||
                method === "item/toolCall/outputDelta" ||
                method === "item/tool_call/outputDelta" ||
                method === "codex/event/exec_command_output_delta"
            ) {
                const target =
                    method.startsWith("codex/event/") && isRecord(payload.msg)
                        ? payload.msg
                        : payload;
                const callId =
                    asString(target.itemId) ??
                    asString(target.item_id) ??
                    asString(target.callId) ??
                    asString(target.call_id) ??
                    asString(payload.itemId) ??
                    asString(payload.item_id) ??
                    asString(payload.callId) ??
                    asString(payload.call_id);
                const chunk = extractCodexToolProgressChunk(target);
                if (callId && chunk) {
                    context.emit({
                        type: "tool_progress",
                        callId,
                        chunk,
                    });
                }
                return;
            }

            if (
                method === "turn/plan/updated" ||
                method === "turn/plan/update" ||
                method === "codex/event/plan_update" ||
                method === "codex/event/plan_updated"
            ) {
                const steps = parseCodexPlanSteps(payload);
                if (steps !== undefined) {
                    context.emit({
                        type: "plan_updated",
                        steps,
                    });
                }
                return;
            }

            if (method === "item/started") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const itemType = asString(item.type);
                if (itemType === "todo_list" || itemType === "todoList") {
                    const steps = parseCodexPlanSteps(item);
                    if (steps !== undefined) {
                        context.emit({
                            type: "plan_updated",
                            steps,
                        });
                    }
                    return;
                }
                const toolInfo = extractToolInfoFromItem(item, effectiveMcpBridge);
                if (toolInfo && !startedTools.has(toolInfo.callId)) {
                    startedTools.add(toolInfo.callId);
                    toolStartTimes.set(toolInfo.callId, Date.now());
                    context.emit({
                        type: "tool_start",
                        callId: toolInfo.callId,
                        toolName: toolInfo.toolName,
                        source: toolInfo.source,
                        input: toolInfo.input,
                    });
                }
                if (toolInfo) {
                    maybeEmitPlanFromTool(toolInfo.callId, toolInfo.toolName, toolInfo.input);
                }
                return;
            }

            if (method === "item/completed") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const itemType = asString(item.type);

                if (itemType === "todo_list" || itemType === "todoList") {
                    const steps = parseCodexPlanSteps(item);
                    if (steps !== undefined) {
                        context.emit({
                            type: "plan_updated",
                            steps,
                        });
                    }
                    return;
                }

                if (itemType === "agentMessage" || itemType === "agent_message") {
                    const itemId = asString(item.id) ?? `${context.turnId}:assistant`;
                    const text = asString(item.text);
                    if (text && !streamedItems.has(itemId)) {
                        streamedItems.add(itemId);
                        assistantText += text;
                        context.emit({
                            type: "assistant_delta",
                            itemId,
                            delta: text,
                        });
                    }
                    return;
                }

                const toolInfo = extractToolInfoFromItem(item, effectiveMcpBridge);
                if (toolInfo) {
                    if (!startedTools.has(toolInfo.callId)) {
                        startedTools.add(toolInfo.callId);
                        context.emit({
                            type: "tool_start",
                            callId: toolInfo.callId,
                            toolName: toolInfo.toolName,
                            source: toolInfo.source,
                            input: toolInfo.input,
                        });
                    }
                    maybeEmitPlanFromTool(toolInfo.callId, toolInfo.toolName, toolInfo.input);
                    emittedPlanSignatures.delete(toolInfo.callId);
                    const startedAt = toolStartTimes.get(toolInfo.callId);
                    toolStartTimes.delete(toolInfo.callId);
                    const outcome = extractItemOutput(item);
                    const durationMs =
                        outcome.durationMs ??
                        (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);

                    context.emit({
                        type: "tool_end",
                        callId: toolInfo.callId,
                        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
                        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
                        ...(durationMs !== undefined ? { durationMs } : {}),
                    });
                }
                return;
            }

            if (method === "account/rateLimits/updated") {
                const limits = parseCodexRateLimits(payload, "passive_stream");
                if (limits) {
                    context.emit({
                        type: "rate_limit_update",
                        limits,
                    });
                }
                return;
            }

            if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
                recordTokenUsageUpdate(payload);
                return;
            }

            if (method === "turn/completed") {
                const turnObj = isRecord(payload.turn) ? payload.turn : payload;
                if (parseCodexTokenUsagePayload(turnObj)) {
                    recordTokenUsageUpdate(turnObj);
                } else if (parseCodexTokenUsagePayload(payload)) {
                    recordTokenUsageUpdate(payload);
                }

                const status = asString(turnObj.status) ?? "completed";
                if (status === "interrupted" || status === "cancelled" || aborted) {
                    resolveTurn({
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (status === "failed") {
                    const errObj = turnObj.error;
                    const errMessage = isRecord(errObj)
                        ? (asString(errObj.message) ?? "Codex turn failed")
                        : (asString(errObj) ?? "Codex turn failed");
                    resolveTurn({
                        status: "failed",
                        error: errMessage,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                resolveTurn({
                    status: "completed",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                });
            }
        });

        const handleElicitationFormRequest = async (
            payload: Record<string, unknown>,
            formProperties: Record<string, unknown>,
            includeMetaField: boolean,
        ): Promise<Record<string, unknown>> => {
            const cancelReply: Record<string, unknown> = includeMetaField
                ? { action: "cancel", content: null, _meta: null }
                : { action: "cancel" };
            if (
                !context.requestUserInput ||
                aborted ||
                handle.exited ||
                approvalController.signal.aborted
            ) {
                return cancelReply;
            }

            const baseMessage = asString(payload.message)?.trim();
            const content: Record<string, JsonValue> = {};

            for (const [fieldKey, rawProp] of Object.entries(formProperties)) {
                if (!isRecord(rawProp)) continue;
                const title = asString(rawProp.title)?.trim();
                const description = asString(rawProp.description)?.trim();
                const promptText = description ?? title ?? baseMessage ?? `Provide ${fieldKey}`;
                const options = parseSchemaFieldOptions(rawProp);
                const multiSelect = asString(rawProp.type) === "array";

                let response: DriverUserInputResponse;
                try {
                    response = await context.requestUserInput({
                        prompt: promptText,
                        ...(title ? { header: title } : baseMessage ? { header: baseMessage } : {}),
                        source: "driver",
                        ...(options.length > 0 ? { options } : {}),
                        ...(multiSelect ? { multiSelect: true } : {}),
                        allowFreeText: options.length === 0,
                    });
                } catch {
                    return cancelReply;
                }

                if (response.cancelled) {
                    return cancelReply;
                }

                const coerced = coerceElicitationFieldValue(rawProp, response);
                if (coerced !== undefined) {
                    content[fieldKey] = coerced;
                }
            }

            return includeMetaField
                ? { action: "accept", content, _meta: null }
                : { action: "accept", content };
        };

        rpc.setRequestHandler(async (method, params) => {
            const payload = isRecord(params) ? params : {};

            if (method === "item/tool/requestUserInput") {
                const answers: Record<string, { answers: string[] }> = {};
                if (
                    aborted ||
                    handle.exited ||
                    approvalController.signal.aborted ||
                    !context.requestUserInput
                ) {
                    return { answers };
                }

                const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];
                for (let idx = 0; idx < rawQuestions.length; idx += 1) {
                    const rawQ = rawQuestions[idx];
                    if (!isRecord(rawQ)) continue;
                    const questionId = asString(rawQ.id)?.trim() || `question_${idx + 1}`;
                    const header = asString(rawQ.header)?.trim() || undefined;
                    const questionText =
                        asString(rawQ.question)?.trim() ?? header ?? "Please provide input";
                    const rawOptions = Array.isArray(rawQ.options) ? rawQ.options : [];
                    const options: UserQuestionOption[] = [];
                    const optionIdToLabel = new Map<string, string>();

                    for (const rawOpt of rawOptions) {
                        if (!isRecord(rawOpt)) continue;
                        const label = asString(rawOpt.label)?.trim();
                        if (!label) continue;
                        const optId = asString(rawOpt.id)?.trim() || label;
                        const description = asString(rawOpt.description)?.trim() || undefined;
                        if (!optionIdToLabel.has(optId)) {
                            optionIdToLabel.set(optId, label);
                            options.push({
                                id: optId,
                                label,
                                ...(description ? { description } : {}),
                            });
                        }
                    }

                    const allowFreeText =
                        asBoolean(rawQ.isOther) ??
                        asBoolean(rawQ.is_other) ??
                        (options.length === 0 ? true : undefined);
                    const multiSelect = asBoolean(rawQ.multiSelect) ?? asBoolean(rawQ.multi_select);

                    let response: DriverUserInputResponse;
                    try {
                        response = await context.requestUserInput({
                            prompt: questionText,
                            ...(header ? { header } : {}),
                            source: "driver",
                            ...(options.length > 0 ? { options } : {}),
                            ...(multiSelect !== undefined ? { multiSelect } : {}),
                            ...(allowFreeText !== undefined ? { allowFreeText } : {}),
                        });
                    } catch {
                        return { answers };
                    }

                    if (response.cancelled) {
                        return { answers };
                    }

                    const resolvedAnswers: string[] = [];
                    if (response.selectedOptionIds) {
                        for (const selectedId of response.selectedOptionIds) {
                            const resolved = (optionIdToLabel.get(selectedId) ?? selectedId).trim();
                            if (resolved && !resolvedAnswers.includes(resolved)) {
                                resolvedAnswers.push(resolved);
                            }
                        }
                    }
                    const freeText = response.answer?.trim();
                    if (freeText && !resolvedAnswers.includes(freeText)) {
                        resolvedAnswers.push(freeText);
                    }
                    answers[questionId] = { answers: resolvedAnswers };
                }

                return { answers };
            }

            if (method === "elicitation/create") {
                if (
                    aborted ||
                    handle.exited ||
                    approvalController.signal.aborted ||
                    !context.requestUserInput
                ) {
                    return { action: "cancel" };
                }

                const formProps = getElicitationFormProperties(payload);
                if (formProps) {
                    return handleElicitationFormRequest(payload, formProps, false);
                }

                const promptText = asString(payload.message)?.trim() || "Provide input";
                let response: DriverUserInputResponse;
                try {
                    response = await context.requestUserInput({
                        prompt: promptText,
                        source: "driver",
                        allowFreeText: true,
                    });
                } catch {
                    return { action: "cancel" };
                }
                if (response.cancelled) {
                    return { action: "cancel" };
                }
                return {
                    action: "accept",
                    content: response.answer !== undefined ? { value: response.answer } : {},
                };
            }

            if (method === "mcpServer/elicitation/request" || method === "mcpServer/elicitation") {
                if (aborted || handle.exited || approvalController.signal.aborted) {
                    return { action: "cancel", content: null, _meta: null };
                }

                const formProps = getElicitationFormProperties(payload);
                const isBridgeMcp = isBridgeMcpApprovalPayload(
                    payload,
                    effectiveExecutionMode,
                    effectiveMcpBridge,
                );

                // ScopedMcpBridge enforces Harness's permission profile and ACL rules on every
                // devshell-harness MCP call, so auto-accept Codex's outer approval prompt to
                // avoid hard-rejection or double-prompting.
                if (isBridgeMcp && !formProps) {
                    return { action: "accept", content: {}, _meta: null };
                }

                if (formProps) {
                    return handleElicitationFormRequest(payload, formProps, true);
                }

                if (effectiveExecutionMode === "devshell-strict") {
                    return { action: "decline", content: null, _meta: null };
                }

                const serverName =
                    asString(payload.serverName) ?? asString(payload.server) ?? "mcp";
                const summary =
                    asString(payload.message)?.trim() || `Approve MCP request for ${serverName}`;
                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName: serverName,
                        summary,
                        input: toJsonValue(payload),
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                }
                return isApprovalAllowed(decision)
                    ? { action: "accept", content: {}, _meta: null }
                    : { action: "decline", content: null, _meta: null };
            }

            if (method === "applyPatchApproval" || method === "execCommandApproval") {
                if (
                    aborted ||
                    handle.exited ||
                    approvalController.signal.aborted ||
                    effectiveExecutionMode === "devshell-strict"
                ) {
                    return {
                        decision: {
                            denied: {
                                rejection:
                                    "Native file/command execution is disabled in devshell-strict mode",
                            },
                        },
                    };
                }

                const toolName =
                    method === "applyPatchApproval" ? "fileChange" : "commandExecution";
                const summary = asString(payload.reason) ?? `Approve Codex ${toolName}`;
                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName,
                        summary,
                        input: toJsonValue(payload),
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                }
                if (!isApprovalAllowed(decision)) {
                    return { decision: { denied: { rejection: "Denied by user" } } };
                }
                return {
                    decision: isSessionScopeApproval(decision)
                        ? "approved_for_session"
                        : "approved",
                };
            }

            if (
                method === "item/commandExecution/requestApproval" ||
                method === "item/fileChange/requestApproval" ||
                method === "item/tool/requestApproval" ||
                method === "item/permissions/requestApproval" ||
                method.endsWith("/requestApproval")
            ) {
                const isPermissionsRequest = method === "item/permissions/requestApproval";
                const declineReply = isPermissionsRequest
                    ? { permissions: {}, scope: "turn" }
                    : { decision: "decline" };

                if (aborted || handle.exited || approvalController.signal.aborted) {
                    return declineReply;
                }

                if (
                    !isPermissionsRequest &&
                    isBridgeMcpApprovalPayload(payload, effectiveExecutionMode, effectiveMcpBridge)
                ) {
                    // ScopedMcpBridge already enforces Harness approval profiles and ACLs.
                    return { decision: "accept" };
                }

                // In devshell-strict, block ALL non-bridge native mutating/executing approvals so
                // Codex cannot bypass DevShell isolation.
                if (effectiveExecutionMode === "devshell-strict") {
                    return declineReply;
                }

                const isCommand = method.includes("commandExecution");
                const isFile = method.includes("fileChange");
                const toolName = isCommand ? "commandExecution" : isFile ? "fileChange" : method;
                const summary =
                    asString(payload.reason) ??
                    (isCommand && asString(payload.command)
                        ? `Execute command: ${asString(payload.command)}`
                        : `Approve Codex ${toolName}`);

                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName,
                        summary,
                        input: toJsonValue(payload),
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                }

                if (isPermissionsRequest) {
                    return isApprovalAllowed(decision)
                        ? {
                              permissions: isRecord(payload.permissions) ? payload.permissions : {},
                              scope: isSessionScopeApproval(decision) ? "session" : "turn",
                          }
                        : { permissions: {}, scope: "turn" };
                }

                return {
                    decision: mapApprovalDecisionToCodex(decision),
                };
            }

            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const sendTurnInterrupt = async (): Promise<void> => {
            if (handle.exited || turnSettled || !externalSessionId) {
                return;
            }
            if (activeCodexTurnId) {
                if (interruptSentForTurnId === activeCodexTurnId) {
                    return;
                }
                interruptSentForTurnId = activeCodexTurnId;
            } else {
                if (interruptSentWithoutTurnId) {
                    return;
                }
                interruptSentWithoutTurnId = true;
            }

            const interruptParams: Record<string, unknown> = {
                threadId: externalSessionId,
                ...(activeCodexTurnId ? { turnId: activeCodexTurnId } : {}),
            };
            try {
                await rpc.request(
                    "turn/interrupt",
                    interruptParams,
                    Math.min(this.abortGraceMs, 3_000),
                );
            } catch {
                // Fall through to signal termination if interrupt RPC fails.
            }
        };

        const performAbort = async (): Promise<void> => {
            const firstAbort = !aborted;
            aborted = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort(context.signal.reason);
            }

            // Start hard-kill timer concurrently with turn/interrupt so abort never stalls sequentially.
            if (firstAbort && !handle.exited && !turnSettled && !killTimer) {
                killTimer = setTimeout(() => {
                    if (!handle.exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }

            await sendTurnInterrupt();
        };

        const performSteer = async (message: string): Promise<boolean> => {
            if (
                aborted ||
                handle.exited ||
                turnSettled ||
                !externalSessionId ||
                !activeCodexTurnId
            ) {
                return false;
            }
            try {
                await rpc.request(
                    "turn/steer",
                    {
                        threadId: externalSessionId,
                        expectedTurnId: activeCodexTurnId,
                        input: [{ type: "text", text: message }],
                    },
                    this.rpcTimeoutMs,
                );
                return true;
            } catch {
                return false;
            }
        };

        const activeTurn: ActiveCodexTurn = {
            abort: performAbort,
            steer: performSteer,
        };
        const threadId = context.thread.id;
        this.activeTurns.set(threadId, activeTurn);

        const onSignalAbort = (): void => {
            void performAbort();
        };
        context.signal.addEventListener("abort", onSignalAbort, { once: true });
        if (context.signal.aborted) {
            void performAbort();
        }

        try {
            if (!reusedWarm) {
                context.emit({ type: "startup_phase", phase: "initializing_codex" });
                await rpc.request("initialize", CODEX_INITIALIZE_PARAMS);
                rpc.notify("initialized", {});

                const threadResponse = context.thread.externalSessionId
                    ? await rpc.request("thread/resume", {
                          threadId: context.thread.externalSessionId,
                          ...(cwd ? { cwd } : {}),
                          ...(model ? { model } : {}),
                          sandbox: effectiveSandbox,
                          approvalPolicy: policy.approvalPolicy,
                          ...(developerInstructions ? { developerInstructions } : {}),
                      })
                    : await rpc.request("thread/start", {
                          ...(cwd ? { cwd } : {}),
                          ...(model ? { model } : {}),
                          sandbox: effectiveSandbox,
                          approvalPolicy: policy.approvalPolicy,
                          ...(developerInstructions ? { developerInstructions } : {}),
                      });

                const resolvedThreadId = this.extractThreadId(threadResponse) ?? externalSessionId;
                if (resolvedThreadId) {
                    externalSessionId = resolvedThreadId;
                    handle.codexThreadId = resolvedThreadId;
                    context.emit({
                        type: "external_session",
                        externalSessionId: resolvedThreadId,
                    });
                }

                handle.resolvedThreadModel = isRecord(threadResponse)
                    ? (asString(threadResponse.model) ??
                      (isRecord(threadResponse.thread)
                          ? asString(threadResponse.thread.model)
                          : undefined))
                    : undefined;
            } else if (externalSessionId) {
                context.emit({
                    type: "external_session",
                    externalSessionId,
                });
            }

            if (aborted) {
                finalResult = {
                    status: "aborted",
                    externalSessionId,
                };
                return finalResult;
            }

            const effectiveModel = model ?? handle.resolvedThreadModel;

            const turnStartParams: Record<string, unknown> = {
                threadId: externalSessionId,
                input: buildCodexTurnInput(context.inputText, context.attachments),
                summary: "auto",
                approvalPolicy: policy.approvalPolicy,
                sandboxPolicy: policy.sandboxPolicy,
                ...(effectiveModel
                    ? {
                          collaborationMode: {
                              mode: policy.interactionMode,
                              settings: {
                                  model: effectiveModel,
                                  ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {}),
                              },
                          },
                      }
                    : {}),
                ...(cwd ? { cwd } : {}),
                ...(effectiveModel ? { model: effectiveModel } : {}),
                ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            };

            const turnResponse = await rpc.request("turn/start", turnStartParams);
            activeCodexTurnId = this.extractTurnId(turnResponse) ?? activeCodexTurnId;

            if (aborted && !turnSettled) {
                await sendTurnInterrupt();
            }

            finalResult = await turnDone;
            return finalResult;
        } catch (error) {
            if (aborted || context.signal.aborted) {
                finalResult = {
                    status: "aborted",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                };
                return finalResult;
            }
            finalResult = {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            };
            return finalResult;
        } finally {
            context.signal.removeEventListener("abort", onSignalAbort);
            if (this.activeTurns.get(threadId) === activeTurn) {
                this.activeTurns.delete(threadId);
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }

            if (baselineTotalUsage) {
                handle.lastTotalUsage = baselineTotalUsage;
            }

            const canKeepWarm =
                finalResult?.status === "completed" &&
                !aborted &&
                !context.signal.aborted &&
                handle.isAlive() &&
                handle.codexThreadId !== undefined;

            if (canKeepWarm) {
                handle.detachTurnHandlers();
                this.warmPool.release(warmKey, warmFingerprint, handle);
            } else {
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
        const extraArgs = (instance.args ?? []).slice(1).filter((arg) => arg !== "--json");
        const model = context.thread.model ?? instance.model;
        const args: string[] = [
            ...configArgs,
            "exec",
            "--json",
            ...(model ? ["-m", model] : []),
            ...extraArgs,
            "--",
            buildCodexExecPrompt(context.inputText, context.attachments),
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
                resolve({
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            let stdoutBuffer = "";
            let stderrBuffer = "";
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let externalSessionId = context.thread.externalSessionId;
            let assistantText = "";
            let tokenUsage: TokenUsage | undefined;
            let turnError: string | undefined;
            let aborted = false;
            let exited = false;
            let settled = false;

            const activeTurn: ActiveCodexTurn = {
                abort: async () => {
                    if (aborted) return;
                    aborted = true;
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                },
            };

            const threadId = context.thread.id;
            this.activeTurns.set(threadId, activeTurn);

            const onSignalAbort = (): void => {
                void activeTurn.abort();
            };
            context.signal.addEventListener("abort", onSignalAbort, { once: true });

            const handleExecLine = (line: string): void => {
                const trimmed = line.trim();
                if (!trimmed) return;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(trimmed);
                } catch {
                    return;
                }
                if (!isRecord(parsed)) return;
                const eventType = asString(parsed.type);

                if (eventType === "thread.started") {
                    const tid = asString(parsed.thread_id);
                    if (tid) {
                        externalSessionId = tid;
                        context.emit({ type: "external_session", externalSessionId: tid });
                    }
                } else if (
                    (eventType === "item.started" || eventType === "item.updated") &&
                    isRecord(parsed.item)
                ) {
                    const item = parsed.item;
                    const itemType = asString(item.type);
                    if (itemType === "todo_list" || itemType === "todoList") {
                        const steps = parseCodexPlanSteps(item);
                        if (steps !== undefined) {
                            context.emit({
                                type: "plan_updated",
                                steps,
                            });
                        }
                    }
                } else if (eventType === "item.completed" && isRecord(parsed.item)) {
                    const item = parsed.item;
                    const itemType = asString(item.type);
                    if (itemType === "todo_list" || itemType === "todoList") {
                        const steps = parseCodexPlanSteps(item);
                        if (steps !== undefined) {
                            context.emit({
                                type: "plan_updated",
                                steps,
                            });
                        }
                    } else if (itemType === "agent_message" || itemType === "agentMessage") {
                        const text = asString(item.text);
                        if (text) {
                            assistantText += text;
                            context.emit({
                                type: "assistant_delta",
                                itemId: asString(item.id) ?? `${context.turnId}:assistant`,
                                delta: text,
                            });
                        }
                    } else if (itemType === "reasoning") {
                        const text = asString(item.text);
                        if (text) {
                            context.emit({
                                type: "thinking_delta",
                                itemId: asString(item.id) ?? `${context.turnId}:thinking`,
                                delta: text,
                            });
                        }
                    }
                } else if (eventType === "turn.completed") {
                    const parsedUsage = parseTokenUsage(parsed);
                    if (parsedUsage) {
                        tokenUsage = parsedUsage;
                        context.emit({
                            type: "token_usage",
                            inputTokens: parsedUsage.inputTokens,
                            outputTokens: parsedUsage.outputTokens,
                            ...(parsedUsage.cachedTokens !== undefined
                                ? { cachedTokens: parsedUsage.cachedTokens }
                                : {}),
                        });
                    }
                } else if (eventType === "turn.failed" || eventType === "error") {
                    const errObj = parsed.error;
                    turnError = isRecord(errObj)
                        ? (asString(errObj.message) ?? "Codex exec failed")
                        : (asString(parsed.message) ?? "Codex exec failed");
                }
            };

            const drainStdout = (flush: boolean): void => {
                if (flush) {
                    stdoutBuffer += stdoutDecoder.end();
                }
                let idx = stdoutBuffer.indexOf("\n");
                while (idx !== -1) {
                    const line = stdoutBuffer.slice(0, idx);
                    stdoutBuffer = stdoutBuffer.slice(idx + 1);
                    handleExecLine(line);
                    idx = stdoutBuffer.indexOf("\n");
                }
                if (flush && stdoutBuffer.trim()) {
                    handleExecLine(stdoutBuffer);
                    stdoutBuffer = "";
                }
            };

            const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                exited = true;
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }

                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += stderrDecoder.end();
                }
                drainStdout(true);

                if (aborted || context.signal.aborted) {
                    resolve({
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (turnError) {
                    resolve({
                        status: "failed",
                        error: turnError,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (code !== 0) {
                    resolve({
                        status: "failed",
                        error:
                            stderrBuffer.trim() ||
                            (signal
                                ? `Codex exec terminated by signal ${signal}`
                                : `Codex exec exited with code ${code ?? -1}`),
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                resolve({
                    status: "completed",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                });
            };

            child.stdout?.on("data", (chunk: Buffer | string) => {
                stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
                drainStdout(false);
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
                }
            });

            child.once("error", (error) => {
                turnError = error.message;
                finalize(null, null);
            });

            child.once("close", (code, signal) => {
                finalize(code, signal);
            });

            if (context.signal.aborted) {
                void activeTurn.abort();
            }
        });
    }

    private extractThreadId(response: unknown): string | undefined {
        if (!isRecord(response)) return undefined;
        if (isRecord(response.thread)) {
            return asString(response.thread.id);
        }
        return asString(response.threadId) ?? asString(response.id);
    }

    private extractTurnId(response: unknown): string | undefined {
        if (!isRecord(response)) return undefined;
        if (isRecord(response.turn)) {
            return asString(response.turn.id);
        }
        return asString(response.turnId) ?? asString(response.id);
    }
}
