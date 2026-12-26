import type {
    ApprovalDecision,
    ApprovalProfile,
    DriverAuthStatus,
    DriverCapabilities,
    DriverInstanceConfig,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    StepItem,
    ThreadPlanStep,
    ThreadRecord,
    TokenUsage,
    ToolCallStepItem,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    isApprovalAllowed,
    isRecord,
    type DriverHealthStatus,
    type DriverToolDescriptor,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import {
    compileContext,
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
} from "./ModelChannel.js";
import {
    computeRetryDelayMs,
    DEFAULT_MAX_RETRIES,
    DEFAULT_RETRY_BASE_DELAY_MS,
    isAbortError,
    isContextOverflowError,
    isRetryableModelError,
    ModelProviderError,
} from "./ModelErrors.js";
import { buildNativeSystemPrompt } from "./SystemPrompt.js";

export const NATIVE_DRIVER_CAPABILITIES: DriverCapabilities = {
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

export const NATIVE_MODES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

export const NATIVE_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

export const NATIVE_BUILTIN_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = [
    {
        id: "native-mock",
        label: "Native Mock",
        contextWindow: 128_000,
        reasoningLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "gpt-5.4",
        label: "GPT-5.4",
        contextWindow: 400_000,
        reasoningLevels: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
        supportsVision: true,
    },
    {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        contextWindow: 200_000,
        reasoningLevels: ["none", "low", "medium", "high"],
        defaultEffort: "medium",
        supportsVision: true,
    },
];

export const NATIVE_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = [
    {
        name: "tool",
        description: "Invoke a registered tool directly in native mock mode",
        source: "provider",
        argumentHint: "<toolName> [jsonArgs]",
    },
];

export const ASK_USER_TOOL_NAME = "ask_user";

const ASK_USER_TOOL_DESCRIPTOR: DriverToolDescriptor = {
    name: ASK_USER_TOOL_NAME,
    description:
        "Ask the user a clarifying question (optionally with structured choices) and wait for their answer.",
    inputSchema: {
        type: "object",
        properties: {
            prompt: {
                type: "string",
                description: "The question to ask the user.",
            },
            header: {
                type: "string",
                description: "Optional short header or topic for the question.",
            },
            options: {
                type: "array",
                description: "Optional selectable options to present to the user.",
                items: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        label: { type: "string" },
                        description: { type: "string" },
                    },
                    required: ["id", "label"],
                },
            },
            multiSelect: {
                type: "boolean",
                description: "Allow selecting multiple options.",
            },
            allowFreeText: {
                type: "boolean",
                description: "Allow entering a custom free-text response.",
            },
        },
        required: ["prompt"],
    },
    source: "builtin",
};

export const PLAN_MODE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    "tool_search",
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_instance_list",
    "ds_environ_info",
    "memory_search",
    "memory_get",
    "recall_threads",
    "board_read",
    "agent_poll",
    ASK_USER_TOOL_NAME,
]);

export const WORKSPACE_AUTO_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
    ...PLAN_MODE_READ_ONLY_TOOLS,
    "ds_file_edit",
]);

export const PARALLEL_SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    "tool_search",
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_environ_info",
    "ds_instance_list",
    "memory_search",
    "memory_get",
    "board_read",
    "recall_threads",
]);

const DYNAMIC_TOOL_REFRESH_TRIGGERS: ReadonlySet<string> = new Set(["agent_spawn", "agent_manage"]);

const DOOM_LOOP_IDENTICAL_CALL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
    "agent_poll",
    "ds_task_input",
]);

const DEFAULT_MAX_STEPS = 64;
const DOOM_LOOP_REPEAT_THRESHOLD = 3;
const MODELS_REFRESH_TIMEOUT_MS = 8_000;
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const SKIPPED_DUE_TO_STEER_ERROR = "Skipped because the user sent a new steering message.";

function createStepAbortError(signal?: AbortSignal): Error {
    if (signal?.reason instanceof Error) {
        return signal.reason;
    }
    const err = new Error("Native turn aborted");
    err.name = "AbortError";
    return err;
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (signal.aborted) {
        throw createStepAbortError(signal);
    }
    await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(createStepAbortError(signal));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function getProxiedToolName(toolName: string, input?: JsonValue): string | undefined {
    if (toolName !== "tool_call" || !isRecord(input)) {
        return undefined;
    }
    const innerName = asString(input.name)?.trim();
    return innerName && innerName.length > 0 ? innerName : undefined;
}

function formatDisplayToolName(toolName: string, input?: JsonValue): string {
    const proxied = getProxiedToolName(toolName, input);
    return proxied ? `tool_call -> ${proxied}` : toolName;
}

const PLAN_UPDATE_TOOL_NAMES: ReadonlySet<string> = new Set([
    "plan_update",
    "update_plan",
    "todo_write",
    "todowrite",
    "update_steps",
]);

function normalizePlanStepStatus(raw: unknown): ThreadPlanStep["status"] {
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

function normalizePlanToolBaseName(toolName: string): string {
    const trimmed = toolName.trim();
    const mcpMatch = /^mcp__.+?__(.+)$/u.exec(trimmed);
    const stripped = mcpMatch?.[1]
        ? mcpMatch[1]
        : trimmed.includes(".")
          ? trimmed.slice(trimmed.lastIndexOf(".") + 1)
          : trimmed;
    return stripped.toLowerCase();
}

function parsePlanStepsFromToolInput(
    toolName: string,
    input: JsonValue,
): readonly ThreadPlanStep[] | undefined {
    let effectiveName = toolName;
    let effectiveInput = input;
    if (toolName === "tool_call" && isRecord(input)) {
        const proxied = asString(input.name)?.trim();
        if (!proxied) return undefined;
        effectiveName = proxied;
        effectiveInput = (input.arguments ?? input.input ?? {}) as JsonValue;
    }

    if (!PLAN_UPDATE_TOOL_NAMES.has(normalizePlanToolBaseName(effectiveName))) {
        return undefined;
    }
    if (!isRecord(effectiveInput)) {
        return undefined;
    }

    const rawList =
        effectiveInput.steps ??
        effectiveInput.plan ??
        effectiveInput.todos ??
        effectiveInput.entries ??
        effectiveInput.items;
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
            asString(entry.title)?.trim() ||
            asString(entry.step)?.trim() ||
            asString(entry.content)?.trim() ||
            asString(entry.subject)?.trim() ||
            asString(entry.text)?.trim() ||
            asString(entry.task)?.trim() ||
            asString(entry.description)?.trim();
        if (!title) continue;

        const rawId =
            asString(entry.id)?.trim() ??
            (typeof entry.id === "number" && Number.isFinite(entry.id)
                ? String(entry.id)
                : undefined);
        const status = normalizePlanStepStatus(entry.status ?? entry.state ?? entry.completed);
        const explicitDetail =
            asString(entry.detail)?.trim() ||
            asString(entry.notes)?.trim() ||
            (asString(entry.description)?.trim() && asString(entry.description)?.trim() !== title
                ? asString(entry.description)?.trim()
                : undefined) ||
            (status === "in_progress" &&
            asString(entry.activeForm)?.trim() &&
            asString(entry.activeForm)?.trim() !== title
                ? asString(entry.activeForm)?.trim()
                : undefined);

        steps.push({
            id: rawId || `step-${i + 1}`,
            title,
            status,
            ...(explicitDetail ? { detail: explicitDetail } : {}),
        });
    }

    return steps;
}

function parseAskUserOptions(raw: unknown): readonly UserQuestionOption[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const options: UserQuestionOption[] = [];
    for (const entry of raw) {
        if (!isRecord(entry)) continue;
        const id = asString(entry.id)?.trim();
        const label = asString(entry.label)?.trim();
        if (!id || !label) continue;
        const description = asString(entry.description)?.trim();
        options.push({
            id,
            label,
            ...(description ? { description } : {}),
        });
    }
    return options.length > 0 ? options : undefined;
}

function isPlanModeReadOnlyTool(toolName: string): boolean {
    return PLAN_MODE_READ_ONLY_TOOLS.has(toolName);
}

function isToolVisibleInPlanMode(toolName: string): boolean {
    return isPlanModeReadOnlyTool(toolName) || toolName === "tool_call";
}

function isPlanModeAllowedCall(toolName: string, input?: JsonValue): boolean {
    if (toolName === "tool_call") {
        const innerName = getProxiedToolName(toolName, input);
        return (
            innerName !== undefined &&
            innerName !== "tool_call" &&
            PLAN_MODE_READ_ONLY_TOOLS.has(innerName)
        );
    }
    return PLAN_MODE_READ_ONLY_TOOLS.has(toolName);
}

function isWorkspaceAutoAllowedCall(toolName: string, input?: JsonValue): boolean {
    if (toolName === "tool_call") {
        const innerName = getProxiedToolName(toolName, input);
        return (
            innerName !== undefined &&
            innerName !== "tool_call" &&
            WORKSPACE_AUTO_ALLOWED_TOOLS.has(innerName)
        );
    }
    return WORKSPACE_AUTO_ALLOWED_TOOLS.has(toolName);
}

function isParallelSafeToolCall(toolName: string, input?: JsonValue): boolean {
    if (toolName === "tool_call") {
        const innerName = getProxiedToolName(toolName, input);
        return (
            innerName !== undefined &&
            innerName !== "tool_call" &&
            PARALLEL_SAFE_READ_ONLY_TOOLS.has(innerName)
        );
    }
    return PARALLEL_SAFE_READ_ONLY_TOOLS.has(toolName);
}

function isLocalBaseUrl(rawUrl: string): boolean {
    try {
        const parsed = new URL(rawUrl.trim());
        const host = parsed.hostname.toLowerCase();
        return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    } catch {
        return false;
    }
}

export function findKnownContextWindow(modelId: string): number | undefined {
    const builtin = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === modelId);
    if (builtin?.contextWindow !== undefined) {
        return builtin.contextWindow;
    }
    const lower = modelId.trim().toLowerCase();
    const normalized = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
    if (normalized.startsWith("claude-")) return 200_000;
    if (normalized.startsWith("gpt-5")) return 400_000;
    if (normalized.startsWith("gpt-6")) return 400_000;
    if (normalized.startsWith("gpt-4.1")) return 1_000_000;
    if (
        normalized.startsWith("gpt-4o") ||
        normalized.startsWith("o3") ||
        normalized.startsWith("o4")
    ) {
        return 128_000;
    }
    if (normalized.startsWith("gemini-")) return 1_000_000;
    if (normalized.startsWith("deepseek-")) return 128_000;
    if (normalized.startsWith("qwen")) return 128_000;
    if (normalized.startsWith("k3") || normalized.startsWith("kimi")) return 262_144;
    return undefined;
}

function buildNativeModelDescriptors(instance: DriverInstanceConfig): readonly ModelDescriptor[] {
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    const customModelIds: string[] = [];
    if (instance.models) {
        customModelIds.push(...instance.models);
    }
    if (instance.model) {
        customModelIds.push(instance.model);
    }

    for (const rawId of customModelIds) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const builtin = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id);
        const knownContextWindow = builtin?.contextWindow ?? findKnownContextWindow(id);
        descriptors.push(
            builtin ?? {
                id,
                label: id,
                ...(knownContextWindow !== undefined ? { contextWindow: knownContextWindow } : {}),
            },
        );
    }

    if (descriptors.length === 0 || instance.apiProtocol === "mock") {
        for (const builtin of NATIVE_BUILTIN_MODEL_DESCRIPTORS) {
            if (seen.has(builtin.id)) continue;
            seen.add(builtin.id);
            descriptors.push(builtin);
        }
    }

    return descriptors;
}

function buildModelsEndpoints(apiBaseUrl: string): string[] {
    const clean = apiBaseUrl.trim().replace(/\/+$/u, "");
    if (!clean) return [];
    if (clean.endsWith("/models")) {
        return [clean];
    }
    if (clean.endsWith("/v1")) {
        return [`${clean}/models`];
    }
    return [`${clean}/v1/models`, `${clean}/models`];
}

function parseDiscoveredModelDescriptor(raw: unknown): ModelDescriptor | undefined {
    if (!isRecord(raw)) return undefined;
    const id = asString(raw.id)?.trim();
    if (!id) return undefined;

    const builtin = NATIVE_BUILTIN_MODEL_DESCRIPTORS.find((d) => d.id === id);
    const label =
        (asString(raw.display_name) ?? asString(raw.name) ?? asString(raw.label))?.trim() ||
        builtin?.label ||
        id;
    const description = asString(raw.description)?.trim() || builtin?.description;

    const rawContextWindow =
        asNumber(raw.context_window) ??
        asNumber(raw.contextWindow) ??
        asNumber(raw.context_length) ??
        asNumber(raw.max_input_tokens);
    const contextWindow =
        rawContextWindow !== undefined && rawContextWindow > 0
            ? Math.floor(rawContextWindow)
            : (builtin?.contextWindow ?? findKnownContextWindow(id));

    let supportsVision = asBoolean(raw.supports_vision) ?? asBoolean(raw.supportsVision);
    if (supportsVision === undefined && Array.isArray(raw.input)) {
        supportsVision = raw.input.some(
            (item) => typeof item === "string" && item.toLowerCase() === "image",
        );
    }
    if (supportsVision === undefined && isRecord(raw.architecture)) {
        const modalities = raw.architecture.input_modalities;
        if (Array.isArray(modalities)) {
            supportsVision = modalities.some(
                (item) => typeof item === "string" && item.toLowerCase() === "image",
            );
        }
    }
    if (supportsVision === undefined) {
        supportsVision = builtin?.supportsVision;
    }

    const reasoning = asBoolean(raw.reasoning);
    const reasoningLevels =
        reasoning === false
            ? (["none"] as const)
            : reasoning === true
              ? NATIVE_REASONING_LEVELS
              : builtin?.reasoningLevels;

    return {
        id,
        label,
        ...(description ? { description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
        ...(builtin?.defaultEffort !== undefined ? { defaultEffort: builtin.defaultEffort } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
    };
}

function parseModelsResponse(raw: unknown): ModelDescriptor[] {
    if (!isRecord(raw) || !Array.isArray(raw.data)) return [];
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();
    for (const entry of raw.data) {
        const descriptor = parseDiscoveredModelDescriptor(entry);
        if (!descriptor || seen.has(descriptor.id)) continue;
        seen.add(descriptor.id);
        descriptors.push(descriptor);
    }
    return descriptors;
}

function resolveApiKey(
    instance: DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    const lookupKey = (key: string): string | undefined => {
        const fromExtra = instance.extraEnv?.[key];
        if (fromExtra && fromExtra.length > 0) return fromExtra;
        const fromEnv = env[key];
        return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
    };

    if (instance.envKeys && instance.envKeys.length > 0) {
        for (const key of instance.envKeys) {
            const value = lookupKey(key);
            if (value) return value;
        }
        return undefined;
    }
    const protocol = instance.apiProtocol ?? "openai-responses";
    if (protocol === "anthropic-messages") {
        return lookupKey("ANTHROPIC_API_KEY");
    }
    if (protocol === "openai-responses" || protocol === "openai-chat") {
        return lookupKey("OPENAI_API_KEY");
    }
    return undefined;
}

function defaultModelForInstance(instance: DriverInstanceConfig): string {
    if (instance.model) return instance.model;
    if (instance.models && instance.models.length > 0) return instance.models[0];
    switch (instance.apiProtocol) {
        case "mock":
            return "native-mock";
        case "anthropic-messages":
            return "claude-sonnet-4-6";
        case "openai-chat":
        case "openai-responses":
        default:
            return "gpt-5.4";
    }
}

function stableJsonForKey(value: JsonValue): string {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableJsonForKey(item)).join(",")}]`;
    }
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonForKey(value[k])}`).join(",")}}`;
}

function extractFileOpsFromHistory(history: readonly StepItem[]): {
    readFiles: string[];
    modifiedFiles: string[];
} {
    const readSet = new Set<string>();
    const modifiedSet = new Set<string>();

    for (const item of history) {
        if (item.kind === "tool_call" && item.status === "completed") {
            if (item.toolName === "ds_file_read" && isRecord(item.input)) {
                const path = asString(item.input.path)?.trim();
                if (path) readSet.add(path);
            } else if (item.toolName === "ds_file_edit" && isRecord(item.input)) {
                const path = asString(item.input.path)?.trim();
                if (path) modifiedSet.add(path);
                const patch = asString(item.input.patch);
                if (patch) {
                    for (const match of patch.matchAll(
                        /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gmu,
                    )) {
                        const filePath = match[1]?.trim();
                        if (filePath) modifiedSet.add(filePath);
                    }
                }
            }
        } else if (item.kind === "diff_summary") {
            for (const file of item.files) {
                if (file.path) modifiedSet.add(file.path);
            }
        }
    }

    return {
        readFiles: [...readSet].sort(),
        modifiedFiles: [...modifiedSet].sort(),
    };
}

function formatFileOpsAppendix(
    readFiles: readonly string[],
    modifiedFiles: readonly string[],
): string {
    const lines: string[] = [];
    if (readFiles.length > 0) {
        lines.push(`<files_read>\n${readFiles.join("\n")}\n</files_read>`);
    }
    if (modifiedFiles.length > 0) {
        lines.push(`<files_modified>\n${modifiedFiles.join("\n")}\n</files_modified>`);
    }
    return lines.length > 0 ? `\n\n${lines.join("\n\n")}` : "";
}

function serializeHistoryForCompaction(history: readonly StepItem[], maxChars = 48_000): string {
    const lines: string[] = [];
    let total = 0;

    for (const item of history) {
        let entry: string | undefined;
        switch (item.kind) {
            case "user_message":
                entry = `User: ${item.text.slice(0, 2_000)}`;
                break;
            case "assistant_message":
                if (item.text.trim()) {
                    entry = `Assistant: ${item.text.slice(0, 2_000)}`;
                }
                break;
            case "thinking":
                break;
            case "tool_call": {
                const inputPreview = JSON.stringify(item.input).slice(0, 300);
                const body = item.error
                    ? `ERROR: ${item.error.slice(0, 600)}`
                    : (item.output ?? "").slice(0, 600);
                entry = `Tool ${item.toolName}(${inputPreview}) [${item.status}]: ${body}`;
                break;
            }
            case "diff_summary":
                entry = `Diff: ${item.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(", ")}`;
                break;
            case "agent_event":
                entry = `AgentEvent(${item.eventKind} ${item.targetPath}): ${item.summary}`;
                break;
            case "approval":
                entry = `Approval(${item.toolName} ${item.status}): ${item.summary}`;
                break;
            case "system_notice":
                entry = `Notice(${item.level}): ${item.text}`;
                break;
        }
        if (!entry) continue;
        if (total + entry.length + 1 > maxChars) {
            lines.push("... [earlier entries truncated for summarization]");
            break;
        }
        lines.push(entry);
        total += entry.length + 1;
    }

    return lines.join("\n");
}

const COMPACTION_SYSTEM_PROMPT = [
    "You are a context summarization assistant. Do NOT answer the user's request or call tools.",
    "Summarize the conversation transcript into a concise, high-signal checkpoint so a coding agent can resume seamlessly without losing critical facts.",
    "CRITICAL: Preserve verbatim ALL requirements and constraints from EVERY user turn (including Turn 1 constraints — never drop early constraints!), exact function/symbol/export names, exact error codes/constants/literals, forbidden patterns/prohibitions, and exact file paths.",
    "Always preserve:",
    "1. ## User Goal & Constraints (verbatim requirements, preferences, hard rules, forbidden patterns, exact error codes, and exact function/symbol/export names from ALL user turns)",
    "2. ## Active Plan & Progress (what is completed vs remaining)",
    "3. ## Files Read & Modified (exact paths and key symbols/exports)",
    "4. ## Key Decisions & Facts (architecture, test commands, findings, exact literals/constants)",
    "5. ## Unresolved Errors & Next Steps (exact error messages, error codes, or blockers)",
].join("\n");

export interface CompactConversationOptions {
    history: readonly StepItem[];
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
    tokenUsage?: TokenUsage;
}

export interface NativeDriverOptions {
    channelFactory?: (instance: DriverInstanceConfig) => ModelChannel;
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
    requireApprovalForTools?: readonly string[] | ((tool: DriverToolDescriptor) => boolean);
}

export type NativeTurnContext = DriverTurnContext;

interface ActiveRunState {
    steerQueue: string[];
    abortController: AbortController;
}

interface PendingToolCall {
    readonly id: string;
    readonly itemId?: string;
    readonly name: string;
    readonly arguments: ToolCallStepItem["input"];
    readonly parseError?: string;
    readonly rawArguments?: string;
}

interface ExecutedToolOutcome {
    readonly call: PendingToolCall;
    readonly source: ToolCallStepItem["source"];
    readonly output?: string;
    readonly errorText?: string;
    readonly status: ToolCallStepItem["status"];
    readonly durationMs: number;
    readonly aborted?: boolean;
}

export class NativeDriver implements EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: DriverCapabilities = NATIVE_DRIVER_CAPABILITIES;

    private readonly options: NativeDriverOptions;
    private readonly env: Readonly<Record<string, string | undefined>>;
    private readonly fetchImpl: FetchLike;
    private readonly refreshTimeoutMs: number;
    private readonly activeRuns = new Map<string, ActiveRunState>();
    private readonly lastSeenHistory = new Map<string, readonly StepItem[]>();
    private readonly threadCompactions = new Map<
        string,
        { readonly summary: string; readonly compactedUpToSeq: number }
    >();

    constructor(options: NativeDriverOptions = {}) {
        this.options = options;
        this.env = options.env ?? process.env;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? MODELS_REFRESH_TIMEOUT_MS;
    }

    async probe(instance: DriverInstanceConfig): Promise<DriverHealthStatus> {
        const protocol = instance.apiProtocol ?? "openai-responses";
        const modelDescriptors = buildNativeModelDescriptors(instance);
        const models = modelDescriptors.map((descriptor) => descriptor.id);
        const commands = protocol === "mock" ? NATIVE_SLASH_COMMANDS : [];

        if (protocol === "mock" || this.options.channelFactory) {
            return {
                available: true,
                installed: true,
                status: "ready",
                detail:
                    protocol === "mock"
                        ? "Native mock model channel ready"
                        : "Native custom model channel ready",
                models,
                modelDescriptors,
                modes: NATIVE_MODES,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                commands,
            };
        }

        const apiKey = resolveApiKey(instance, this.env);
        if (!apiKey && !instance.apiBaseUrl) {
            const auth: DriverAuthStatus = {
                status: "unauthenticated",
                label: protocol,
            };
            return {
                available: false,
                installed: true,
                status: "error",
                detail: `Missing API credentials for native protocol "${protocol}"`,
                models,
                modelDescriptors,
                modes: NATIVE_MODES,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                commands,
                auth,
            };
        }

        if (!apiKey && instance.apiBaseUrl) {
            const localEndpoint = isLocalBaseUrl(instance.apiBaseUrl);
            const auth: DriverAuthStatus = {
                status: localEndpoint ? "unknown" : "unauthenticated",
                label: protocol,
                endpoint: instance.apiBaseUrl,
            };
            return {
                available: true,
                installed: true,
                status: localEndpoint ? "ready" : "warning",
                detail: localEndpoint
                    ? `Native ${protocol} local endpoint configured`
                    : `Native ${protocol} endpoint configured without API key`,
                models,
                modelDescriptors,
                modes: NATIVE_MODES,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                commands,
                auth,
            };
        }

        const auth: DriverAuthStatus = {
            status: "authenticated",
            label: protocol,
            ...(instance.apiBaseUrl ? { endpoint: instance.apiBaseUrl } : {}),
        };

        return {
            available: true,
            installed: true,
            status: "ready",
            detail: `Native ${protocol} channel configured`,
            models,
            modelDescriptors,
            modes: NATIVE_MODES,
            reasoningLevels: NATIVE_REASONING_LEVELS,
            commands,
            auth,
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        const protocol = instance.apiProtocol ?? "openai-responses";
        const fallback = buildNativeModelDescriptors(instance);

        if (protocol === "mock" || signal?.aborted) {
            return fallback;
        }

        const baseUrl =
            instance.apiBaseUrl?.trim() ||
            (protocol === "anthropic-messages"
                ? DEFAULT_ANTHROPIC_BASE_URL
                : DEFAULT_OPENAI_BASE_URL);
        const endpoints = buildModelsEndpoints(baseUrl);
        if (endpoints.length === 0) {
            return fallback;
        }

        const apiKey = resolveApiKey(instance, this.env);
        const headers: Record<string, string> = {
            accept: "application/json",
        };
        if (protocol === "anthropic-messages") {
            headers["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
            if (apiKey) {
                headers["x-api-key"] = apiKey;
            }
        } else if (apiKey) {
            headers.authorization = `Bearer ${apiKey}`;
        }

        for (const endpoint of endpoints) {
            if (signal?.aborted) {
                return fallback;
            }
            const timeoutController = new AbortController();
            const timer = setTimeout(() => {
                timeoutController.abort(new Error("Model refresh timed out"));
            }, this.refreshTimeoutMs);
            timer.unref?.();

            const onParentAbort = (): void => {
                timeoutController.abort(signal?.reason);
            };
            signal?.addEventListener("abort", onParentAbort, { once: true });

            try {
                const response = await this.fetchImpl(endpoint, {
                    method: "GET",
                    headers,
                    signal: timeoutController.signal,
                });
                if (!response.ok) {
                    void response.body?.cancel().catch(() => {});
                    continue;
                }
                const payload: unknown = await response.json();
                const descriptors = parseModelsResponse(payload);
                if (descriptors.length === 0) {
                    continue;
                }
                return descriptors;
            } catch {
                // Try next endpoint candidate or fall back cleanly.
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onParentAbort);
            }
        }

        return fallback;
    }

    compactConversation(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
        history?: readonly StepItem[],
    ): Promise<{ readonly compacted: boolean; readonly summary?: string }>;
    compactConversation(
        instance: DriverInstanceConfig,
        options: CompactConversationOptions,
    ): Promise<CompactConversationResult>;
    async compactConversation(
        instance: DriverInstanceConfig,
        optionsOrThread: CompactConversationOptions | ThreadRecord,
        signal?: AbortSignal,
        history?: readonly StepItem[],
    ): Promise<
        CompactConversationResult | { readonly compacted: boolean; readonly summary?: string }
    > {
        if ("history" in optionsOrThread) {
            return await this.runCompaction(instance, optionsOrThread);
        }

        const thread = optionsOrThread;
        const sourceHistory = history ?? this.lastSeenHistory.get(thread.id);
        if (!sourceHistory || sourceHistory.length === 0) {
            return { compacted: false };
        }
        const existing = this.threadCompactions.get(thread.id);
        const cutoffSeq = thread.compactedUpToSeq ?? existing?.compactedUpToSeq ?? 0;
        const uncompacted =
            cutoffSeq > 0 ? sourceHistory.filter((item) => item.seq > cutoffSeq) : sourceHistory;
        const previousSummary = thread.compactionSummary ?? existing?.summary;
        if (uncompacted.length === 0) {
            return {
                compacted: true,
                ...(previousSummary ? { summary: previousSummary } : {}),
            };
        }
        const compacted = await this.runCompaction(instance, {
            history: uncompacted,
            model: thread.model,
            threadId: thread.id,
            previousSummary,
            signal,
        });
        const maxSeq = uncompacted[uncompacted.length - 1].seq;
        this.threadCompactions.set(thread.id, {
            summary: compacted.summary,
            compactedUpToSeq: maxSeq,
        });
        return {
            compacted: true,
            summary: compacted.summary,
        };
    }

    private async runCompaction(
        instance: DriverInstanceConfig,
        options: CompactConversationOptions,
    ): Promise<CompactConversationResult> {
        const maxSummaryChars = options.maxSummaryChars ?? 8_000;
        const { readFiles, modifiedFiles } = extractFileOpsFromHistory(options.history);
        const fileOpsAppendix = formatFileOpsAppendix(readFiles, modifiedFiles);

        const buildDeterministicFallback = (): CompactConversationResult => {
            const base = summarizeForCompaction(options.history, maxSummaryChars);
            const merged = options.previousSummary?.trim()
                ? `${options.previousSummary.trim()}\n\n${base}`
                : base;
            const summary = `${merged}${fileOpsAppendix}`.trim();
            return {
                summary,
                compactedItemCount: options.history.length,
                usedLlm: false,
            };
        };

        if (options.history.length === 0) {
            return {
                summary: options.previousSummary?.trim() ?? "",
                compactedItemCount: 0,
                usedLlm: false,
            };
        }

        const protocol = instance.apiProtocol ?? "openai-responses";
        if (protocol === "mock" && !this.options.channelFactory) {
            return buildDeterministicFallback();
        }
        if (
            !this.options.channelFactory &&
            !resolveApiKey(instance, this.env) &&
            !instance.apiBaseUrl
        ) {
            return buildDeterministicFallback();
        }

        const model = options.model ?? defaultModelForInstance(instance);
        const transcript = serializeHistoryForCompaction(options.history);
        const userParts: string[] = [];
        if (options.previousSummary?.trim()) {
            userParts.push(`## Previous Checkpoint\n${options.previousSummary.trim()}`);
        }
        userParts.push(`## Conversation Transcript to Compact\n${transcript}`);
        if (options.customInstructions?.trim()) {
            userParts.push(`## Additional Focus\n${options.customInstructions.trim()}`);
        }
        userParts.push("Produce the updated structured checkpoint now.");

        const messages: CompiledMessage[] = [
            { role: "system", content: COMPACTION_SYSTEM_PROMPT },
            { role: "user", content: userParts.join("\n\n") },
        ];

        const signal = options.signal ?? new AbortController().signal;
        const channel = this.resolveChannel(instance);
        let summaryText = "";
        let usage: TokenUsage | undefined;

        try {
            for await (const chunk of channel.stream({
                model,
                messages,
                tools: [],
                reasoningEffort: "none",
                maxTokens: 2_048,
                ...(options.threadId ? { threadId: options.threadId } : {}),
                signal,
            })) {
                if (chunk.type === "text_delta") {
                    summaryText += chunk.delta;
                } else if (chunk.type === "usage") {
                    usage = {
                        inputTokens: chunk.inputTokens,
                        outputTokens: chunk.outputTokens,
                        ...(chunk.cachedTokens !== undefined
                            ? { cachedTokens: chunk.cachedTokens }
                            : {}),
                    };
                }
            }
        } catch (error: unknown) {
            if (signal.aborted || isAbortError(error)) {
                throw error;
            }
            return buildDeterministicFallback();
        }

        const cleaned = summaryText.trim();
        if (!cleaned) {
            return buildDeterministicFallback();
        }

        const withHeader = cleaned.startsWith("[Compacted History Summary")
            ? cleaned
            : `[Compacted History Summary: ${options.history.length} earlier items]\n${cleaned}`;
        const finalSummary =
            fileOpsAppendix &&
            !withHeader.includes("<files_modified>") &&
            !withHeader.includes("<files_read>")
                ? `${withHeader}${fileOpsAppendix}`
                : withHeader;

        return {
            summary: finalSummary.slice(0, Math.max(maxSummaryChars, 2_048)),
            compactedItemCount: options.history.length,
            usedLlm: true,
            ...(usage ? { tokenUsage: usage } : {}),
        };
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeRuns.get(threadId);
        if (!active) return false;
        const trimmed = message.trim();
        if (!trimmed) return false;
        active.steerQueue.push(trimmed);
        return true;
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeRuns.get(threadId);
        if (active) {
            active.abortController.abort();
        }
    }

    async rollbackConversation(
        _instance: DriverInstanceConfig,
        thread: ThreadRecord,
        _targetTurnId: string,
    ): Promise<boolean> {
        await this.abort(thread.id);
        this.threadCompactions.delete(thread.id);
        this.lastSeenHistory.delete(thread.id);
        return true;
    }

    async dispose(): Promise<void> {
        for (const active of this.activeRuns.values()) {
            active.abortController.abort();
        }
        this.activeRuns.clear();
        this.threadCompactions.clear();
        this.lastSeenHistory.clear();
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        const runController = new AbortController();
        const onParentAbort = (): void => {
            runController.abort(context.signal.reason);
        };
        if (context.signal.aborted) {
            runController.abort(context.signal.reason);
        } else {
            context.signal.addEventListener("abort", onParentAbort, { once: true });
        }

        const existingRun = this.activeRuns.get(context.thread.id);
        if (existingRun) {
            existingRun.abortController.abort();
        }

        const activeRun: ActiveRunState = {
            steerQueue: [],
            abortController: runController,
        };
        this.activeRuns.set(context.thread.id, activeRun);

        const maxSteps = this.options.maxSteps ?? DEFAULT_MAX_STEPS;
        const model = context.thread.model ?? defaultModelForInstance(instance);
        const contextWindow = context.thread.contextWindow ?? findKnownContextWindow(model);
        const approvalProfile: ApprovalProfile =
            context.approvalProfile ??
            context.thread.approvalProfile ??
            instance.defaultApprovalProfile ??
            "supervised";
        const reasoningEffort: ReasoningEffort | undefined =
            context.reasoningEffort ??
            context.thread.reasoningEffort ??
            instance.defaultReasoningEffort;

        let hasUsage = false;
        let latestInputTokens = 0;
        let latestCachedTokens: number | undefined;
        let cumulativeOutputTokens = 0;
        let finalAssistantText = "";
        let workingHistory: StepItem[] = [...context.history];

        const buildCurrentUsage = (): TokenUsage | undefined =>
            hasUsage
                ? {
                      inputTokens: latestInputTokens,
                      outputTokens: cumulativeOutputTokens,
                      ...(latestCachedTokens !== undefined
                          ? { cachedTokens: latestCachedTokens }
                          : {}),
                  }
                : undefined;

        try {
            if (runController.signal.aborted) {
                return { status: "aborted" };
            }

            context.emit({ type: "startup_phase", phase: "initializing" });

            const channel = this.resolveChannel(instance);
            const hasBridgeToolExecutor = context.toolExecutor !== undefined;
            const withNativeBuiltinTools = (
                tools: readonly DriverToolDescriptor[],
            ): readonly DriverToolDescriptor[] => {
                if (
                    context.requestUserInput !== undefined &&
                    !tools.some((tool) => tool.name === ASK_USER_TOOL_NAME)
                ) {
                    return [...tools, ASK_USER_TOOL_DESCRIPTOR];
                }
                return tools;
            };
            let allTools: readonly DriverToolDescriptor[] = withNativeBuiltinTools(
                context.toolExecutor ? await context.toolExecutor.listTools() : [],
            );
            let visibleTools: readonly DriverToolDescriptor[] =
                approvalProfile === "plan"
                    ? allTools.filter((tool) => isToolVisibleInPlanMode(tool.name))
                    : allTools;
            let toolMap = new Map<string, DriverToolDescriptor>(
                allTools.map((tool) => [tool.name, tool]),
            );

            const enableProgrammaticToolCalling =
                context.enableProgrammaticToolCalling ??
                this.options.enableProgrammaticToolCalling ??
                false;

            // Build immutable system prompt once per turn to keep KV cache prefix stable across steps.
            const resolvedSystemPrompt = await buildNativeSystemPrompt({
                baseSystemPrompt: this.options.systemPrompt,
                thread: context.thread,
                tools: visibleTools,
                attachedEnvironments: context.attachedEnvironments,
                availableRemoteInstances: context.availableRemoteInstances,
                primaryInstance: context.thread.target.instance,
                enableProgrammaticToolCalling,
            });

            // Never mutate context.history (INV-7): build a turn-local working list.
            workingHistory = [...context.history];
            let nextSeq =
                workingHistory.length > 0 ? workingHistory[workingHistory.length - 1].seq + 1 : 1;

            const storedThreadCompaction = this.threadCompactions.get(context.thread.id);
            const threadCompactedUpToSeq = context.thread.compactedUpToSeq ?? 0;
            const threadCompactionSummary = context.thread.compactionSummary?.trim() || undefined;
            const storedCompactedUpToSeq = storedThreadCompaction?.compactedUpToSeq ?? 0;

            let activeCompactionSummary: string | undefined;
            let effectiveCompactedUpToSeq = 0;
            if (storedThreadCompaction && storedCompactedUpToSeq > threadCompactedUpToSeq) {
                activeCompactionSummary = storedThreadCompaction.summary;
                effectiveCompactedUpToSeq = storedCompactedUpToSeq;
            } else if (threadCompactionSummary) {
                activeCompactionSummary = threadCompactionSummary;
                effectiveCompactedUpToSeq = threadCompactedUpToSeq;
            } else if (storedThreadCompaction) {
                activeCompactionSummary = storedThreadCompaction.summary;
                effectiveCompactedUpToSeq = storedCompactedUpToSeq;
            }

            if (activeCompactionSummary) {
                const syntheticPrefix = `compacted:${context.thread.id}:`;
                workingHistory = workingHistory.filter(
                    (item) =>
                        !(
                            item.kind === "system_notice" &&
                            (item.id.startsWith(syntheticPrefix) ||
                                item.id.startsWith("notice:compact:"))
                        ),
                );
            }

            // Deduplicate latest user_message by turnId/position (handles $skill expansion without duplicating!).
            let currentUserItemIndex = -1;
            for (let i = workingHistory.length - 1; i >= 0; i -= 1) {
                const item = workingHistory[i];
                if (item.kind === "user_message" && item.turnId === context.turnId) {
                    currentUserItemIndex = i;
                    break;
                }
            }

            const hasAttachments =
                context.attachments !== undefined && context.attachments.length > 0;
            if (currentUserItemIndex === -1 && (context.inputText.length > 0 || hasAttachments)) {
                workingHistory.push({
                    kind: "user_message",
                    id: `${context.turnId}:user:0`,
                    threadId: context.thread.id,
                    turnId: context.turnId,
                    seq: nextSeq++,
                    text: context.inputText,
                    ...(hasAttachments ? { attachments: context.attachments } : {}),
                    createdAt: new Date().toISOString(),
                });
            } else if (currentUserItemIndex !== -1) {
                const existing = workingHistory[currentUserItemIndex];
                if (existing.kind === "user_message") {
                    const needsTextUpdate =
                        context.inputText.length > 0 && existing.text !== context.inputText;
                    const needsAttachmentUpdate =
                        hasAttachments &&
                        (!existing.attachments || existing.attachments.length === 0);
                    if (needsTextUpdate || needsAttachmentUpdate) {
                        workingHistory[currentUserItemIndex] = {
                            ...existing,
                            ...(needsTextUpdate ? { text: context.inputText } : {}),
                            ...(needsAttachmentUpdate ? { attachments: context.attachments } : {}),
                        };
                    }
                }
            }

            const stepMetadataByItemId = new Map<string, AssistantStepReplayMetadata>();
            let compactedPrefixIndex = 0;
            if (effectiveCompactedUpToSeq > 0) {
                const firstUncompactedIdx = workingHistory.findIndex(
                    (item) => item.seq > effectiveCompactedUpToSeq,
                );
                compactedPrefixIndex =
                    firstUncompactedIdx === -1 ? workingHistory.length : firstUncompactedIdx;
            }
            let overflowRecoveryBudgetOverride = this.options.maxCharBudget;
            let overflowRecoveryCount = 0;
            const maxStepRetries = Math.max(0, this.options.maxRetries ?? DEFAULT_MAX_RETRIES);

            // Doom-loop guard state
            let lastToolCallSignature = "";
            let consecutiveIdenticalCalls = 0;
            let lastToolErrorSignature = "";
            let consecutiveIdenticalErrors = 0;

            const drainSteersIntoHistory = (step: number): boolean => {
                const drainedSteers = activeRun.steerQueue.splice(0);
                if (drainedSteers.length === 0) return false;
                for (let steerIdx = 0; steerIdx < drainedSteers.length; steerIdx += 1) {
                    const steerText = drainedSteers[steerIdx];
                    workingHistory.push({
                        kind: "user_message",
                        id: `${context.turnId}:steer:${step}:${steerIdx}`,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        // Match persisted Orchestrator user_message format verbatim to protect KV cache.
                        text: steerText,
                        createdAt: new Date().toISOString(),
                    });
                }
                return true;
            };

            for (let step = 0; step < maxSteps; step += 1) {
                if (runController.signal.aborted) {
                    return this.abortedResult(finalAssistantText, buildCurrentUsage());
                }

                drainSteersIntoHistory(step);

                const activeHistorySlice =
                    compactedPrefixIndex > 0
                        ? workingHistory.slice(compactedPrefixIndex)
                        : workingHistory;

                const compiled = compileContext(activeHistorySlice, {
                    systemPrompt: resolvedSystemPrompt,
                    projectInstructions: context.projectInstructions,
                    approvalProfile,
                    memorySnippets: context.memorySnippets,
                    compactionSummary: activeCompactionSummary,
                    contextWindow,
                    tools: visibleTools,
                    ...(overflowRecoveryBudgetOverride !== undefined
                        ? { maxCharBudget: overflowRecoveryBudgetOverride }
                        : {}),
                    stepMetadataByItemId,
                });

                context.emit({
                    type: "startup_phase",
                    phase: step === 0 ? "streaming" : `step_${step + 1}`,
                });

                const stepGroupKey = `${context.turnId}:step:${step}`;
                let thinkingItemId = `${context.turnId}:thinking:${step}`;
                let assistantItemId = `${context.turnId}:assistant:${step}`;
                let stepAssistantText = "";
                let stepThinkingText = "";
                const stepThinkingBlocks: CompiledReasoningBlock[] = [];
                let stepIncompleteReason: string | undefined;
                const pendingToolCalls: PendingToolCall[] = [];
                let retriedOverflow = false;

                for (let stepRetries = 0; ; stepRetries += 1) {
                    thinkingItemId =
                        stepRetries === 0
                            ? `${context.turnId}:thinking:${step}`
                            : `${context.turnId}:thinking:${step}:r${stepRetries}`;
                    assistantItemId =
                        stepRetries === 0
                            ? `${context.turnId}:assistant:${step}`
                            : `${context.turnId}:assistant:${step}:r${stepRetries}`;
                    stepAssistantText = "";
                    stepThinkingText = "";
                    stepThinkingBlocks.length = 0;
                    stepIncompleteReason = undefined;
                    pendingToolCalls.length = 0;

                    try {
                        for await (const chunk of channel.stream({
                            model,
                            messages: compiled.messages,
                            tools: visibleTools,
                            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                            approvalProfile,
                            threadId: context.thread.id,
                            signal: runController.signal,
                        })) {
                            if (runController.signal.aborted) {
                                return this.abortedResult(
                                    finalAssistantText || stepAssistantText,
                                    buildCurrentUsage(),
                                );
                            }

                            switch (chunk.type) {
                                case "thinking_delta":
                                    stepThinkingText += chunk.delta;
                                    context.emit({
                                        type: "thinking_delta",
                                        itemId: thinkingItemId,
                                        delta: chunk.delta,
                                    });
                                    break;
                                case "thinking_block":
                                    stepThinkingBlocks.push(chunk.block);
                                    break;
                                case "text_delta":
                                    stepAssistantText += chunk.delta;
                                    context.emit({
                                        type: "assistant_delta",
                                        itemId: assistantItemId,
                                        delta: chunk.delta,
                                    });
                                    break;
                                case "tool_call":
                                    pendingToolCalls.push({
                                        id: chunk.id,
                                        ...(chunk.itemId ? { itemId: chunk.itemId } : {}),
                                        name: chunk.name,
                                        arguments: chunk.arguments,
                                        ...(chunk.parseError
                                            ? { parseError: chunk.parseError }
                                            : {}),
                                        ...(chunk.rawArguments !== undefined
                                            ? { rawArguments: chunk.rawArguments }
                                            : {}),
                                    });
                                    break;
                                case "usage":
                                    hasUsage = true;
                                    latestInputTokens = chunk.inputTokens;
                                    latestCachedTokens = chunk.cachedTokens;
                                    cumulativeOutputTokens += chunk.outputTokens;
                                    context.emit({
                                        type: "token_usage",
                                        inputTokens: chunk.inputTokens,
                                        outputTokens: chunk.outputTokens,
                                        ...(chunk.cachedTokens !== undefined
                                            ? { cachedTokens: chunk.cachedTokens }
                                            : {}),
                                    });
                                    break;
                                case "incomplete":
                                    stepIncompleteReason = chunk.reason;
                                    break;
                                case "done":
                                    break;
                            }
                        }
                        break;
                    } catch (streamError: unknown) {
                        if (runController.signal.aborted || isAbortError(streamError)) {
                            return this.abortedResult(
                                finalAssistantText || stepAssistantText,
                                buildCurrentUsage(),
                            );
                        }

                        // Auto-recovery on context overflow: compact older history once and retry step!
                        if (isContextOverflowError(streamError) && overflowRecoveryCount < 1) {
                            overflowRecoveryCount += 1;
                            context.emit({
                                type: "notice",
                                level: "warning",
                                text: "Context window exceeded; compacting earlier conversation history and retrying step.",
                            });

                            const remainingItems = workingHistory.length - compactedPrefixIndex;
                            const splitOffset =
                                remainingItems > 2
                                    ? Math.max(1, Math.floor(remainingItems * 0.65))
                                    : Math.max(0, remainingItems - 1);
                            const nextPrefixIndex = compactedPrefixIndex + splitOffset;

                            if (splitOffset > 0) {
                                const itemsToCompact = workingHistory.slice(
                                    compactedPrefixIndex,
                                    nextPrefixIndex,
                                );
                                const compacted = await this.compactConversation(instance, {
                                    history: itemsToCompact,
                                    model,
                                    threadId: context.thread.id,
                                    previousSummary: activeCompactionSummary,
                                    signal: runController.signal,
                                });
                                activeCompactionSummary = compacted.summary;
                                compactedPrefixIndex = nextPrefixIndex;
                                const compactedUpToSeq =
                                    itemsToCompact[itemsToCompact.length - 1]?.seq;
                                if (compactedUpToSeq !== undefined) {
                                    effectiveCompactedUpToSeq = Math.max(
                                        effectiveCompactedUpToSeq,
                                        compactedUpToSeq,
                                    );
                                    this.threadCompactions.set(context.thread.id, {
                                        summary: activeCompactionSummary,
                                        compactedUpToSeq: effectiveCompactedUpToSeq,
                                    });
                                    context.emit({
                                        type: "compaction_applied",
                                        summary: activeCompactionSummary,
                                        compactedUpToSeq: effectiveCompactedUpToSeq,
                                    });
                                }
                            }

                            // Also tighten budget on retry so oversized tool results get pruned aggressively.
                            const currentBudget =
                                overflowRecoveryBudgetOverride ?? compiled.estimatedChars;
                            overflowRecoveryBudgetOverride = Math.max(
                                8_000,
                                Math.floor(currentBudget * 0.6),
                            );

                            retriedOverflow = true;
                            break;
                        }

                        // Step-level recovery for retryable stream errors (including mid-SSE TCP resets
                        // after partial text/thinking deltas) while zero tool calls have executed.
                        const channelAlreadyExhausted =
                            streamError instanceof ModelProviderError &&
                            streamError.retriesExhausted === true;
                        if (
                            !channelAlreadyExhausted &&
                            stepRetries < maxStepRetries &&
                            isRetryableModelError(streamError)
                        ) {
                            stepAssistantText = "";
                            stepThinkingText = "";
                            stepThinkingBlocks.length = 0;
                            stepIncompleteReason = undefined;
                            pendingToolCalls.length = 0;

                            const delayMs = computeRetryDelayMs(streamError, stepRetries, {
                                baseDelayMs:
                                    this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
                            });
                            await sleepWithAbort(delayMs, runController.signal);
                            continue;
                        }

                        throw streamError;
                    }
                }

                if (retriedOverflow) {
                    step -= 1;
                    continue;
                }

                if (stepIncompleteReason !== undefined) {
                    context.emit({
                        type: "notice",
                        level: "warning",
                        text: `Model response stopped early (${stepIncompleteReason}).`,
                    });
                }

                // Store thinking / reasoning metadata for faithful multi-step replay
                const hasThinkingReplay =
                    stepThinkingBlocks.length > 0 || stepThinkingText.length > 0;
                if (hasThinkingReplay) {
                    workingHistory.push({
                        kind: "thinking",
                        id: thinkingItemId,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        text: stepThinkingText,
                        createdAt: new Date().toISOString(),
                    });
                    stepMetadataByItemId.set(thinkingItemId, {
                        groupKey: stepGroupKey,
                        ...(stepThinkingBlocks.length > 0
                            ? { thinkingBlocks: stepThinkingBlocks }
                            : {}),
                        ...(stepThinkingText.length > 0
                            ? { reasoningContent: stepThinkingText }
                            : {}),
                    });
                }

                if (stepAssistantText.length > 0) {
                    finalAssistantText = stepAssistantText;
                    workingHistory.push({
                        kind: "assistant_message",
                        id: assistantItemId,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        text: stepAssistantText,
                        createdAt: new Date().toISOString(),
                    });
                    stepMetadataByItemId.set(assistantItemId, {
                        groupKey: stepGroupKey,
                    });
                }

                if (pendingToolCalls.length === 0) {
                    if (activeRun.steerQueue.length > 0) {
                        continue;
                    }
                    const usage = buildCurrentUsage();
                    return {
                        status: "completed",
                        assistantText: finalAssistantText,
                        ...(usage ? { tokenUsage: usage } : {}),
                    };
                }

                // If the response was truncated by max output tokens, fail all tool calls cleanly
                // rather than executing potentially cut-off arguments.
                const effectiveToolCalls: PendingToolCall[] =
                    stepIncompleteReason !== undefined
                        ? pendingToolCalls.map((call) =>
                              call.parseError
                                  ? call
                                  : {
                                        ...call,
                                        parseError: `Tool call aborted because model response was incomplete (${stepIncompleteReason}). Re-issue with concise arguments.`,
                                    },
                          )
                        : pendingToolCalls;

                // Execute tool calls in ordered batches: parallel for consecutive read-only calls,
                // sequential for mutating/shell/approval/error calls, checking steer between batches.
                const canRunInParallel = (call: PendingToolCall): boolean => {
                    if (call.parseError) return false;
                    if (!isParallelSafeToolCall(call.name, call.arguments)) return false;
                    if (
                        approvalProfile === "plan" &&
                        !isPlanModeAllowedCall(call.name, call.arguments)
                    ) {
                        return false;
                    }
                    const descriptor = toolMap.get(call.name);
                    if (
                        this.requiresApproval(
                            call.name,
                            descriptor,
                            approvalProfile,
                            hasBridgeToolExecutor,
                            call.arguments,
                        )
                    ) {
                        return false;
                    }
                    return true;
                };

                const executeSingleToolCall = async (
                    call: PendingToolCall,
                    alreadyEmittedStart: boolean,
                ): Promise<ExecutedToolOutcome> => {
                    const descriptor = toolMap.get(call.name);
                    const source = descriptor?.source ?? "bridge";
                    const displayToolName = formatDisplayToolName(call.name, call.arguments);
                    if (!alreadyEmittedStart) {
                        context.emit({
                            type: "tool_start",
                            callId: call.id,
                            toolName: displayToolName,
                            source,
                            input: call.arguments,
                        });
                    }

                    const startedAt = Date.now();
                    let output: string | undefined;
                    let errorText: string | undefined;

                    if (call.parseError) {
                        errorText = `Malformed arguments for tool "${call.name}": ${call.parseError}${
                            call.rawArguments ? ` (raw: ${call.rawArguments.slice(0, 200)})` : ""
                        }. Please fix the JSON arguments and retry.`;
                    } else if (
                        approvalProfile === "plan" &&
                        !isPlanModeAllowedCall(call.name, call.arguments)
                    ) {
                        const proxied = getProxiedToolName(call.name, call.arguments);
                        errorText = proxied
                            ? `Tool "${proxied}" (via "${call.name}") is blocked in plan mode (read-only)`
                            : `Tool "${call.name}" is blocked in plan mode (read-only)`;
                    }

                    if (
                        !errorText &&
                        this.requiresApproval(
                            call.name,
                            descriptor,
                            approvalProfile,
                            hasBridgeToolExecutor,
                            call.arguments,
                        )
                    ) {
                        let decision: ApprovalDecision;
                        try {
                            decision = await context.requestApproval({
                                source: source === "builtin" ? "driver" : "bridge",
                                toolName: call.name,
                                summary: `Execute tool "${call.name}"`,
                                input: call.arguments,
                                signal: runController.signal,
                            });
                        } catch (error: unknown) {
                            if (runController.signal.aborted || isAbortError(error)) {
                                return {
                                    call,
                                    source,
                                    errorText: "Aborted",
                                    status: "cancelled",
                                    durationMs: Date.now() - startedAt,
                                    aborted: true,
                                };
                            }
                            decision = "deny";
                        }
                        if (runController.signal.aborted) {
                            return {
                                call,
                                source,
                                errorText: "Aborted",
                                status: "cancelled",
                                durationMs: Date.now() - startedAt,
                                aborted: true,
                            };
                        }
                        if (!isApprovalAllowed(decision)) {
                            errorText = `Tool "${call.name}" execution denied`;
                        }
                    }

                    if (!errorText) {
                        if (call.name === ASK_USER_TOOL_NAME) {
                            if (!context.requestUserInput) {
                                errorText =
                                    "Interactive user input is not available in this session.";
                            } else {
                                const args = isRecord(call.arguments) ? call.arguments : {};
                                const promptText =
                                    asString(args.prompt)?.trim() ??
                                    asString(args.question)?.trim() ??
                                    "";
                                if (!promptText) {
                                    errorText = 'Tool "ask_user" requires a non-empty "prompt".';
                                } else {
                                    const header = asString(args.header)?.trim() || undefined;
                                    const options = parseAskUserOptions(args.options);
                                    const multiSelect = asBoolean(args.multiSelect);
                                    const allowFreeText = asBoolean(args.allowFreeText);
                                    try {
                                        const response = await context.requestUserInput({
                                            prompt: promptText,
                                            source: "driver",
                                            ...(header !== undefined ? { header } : {}),
                                            ...(options !== undefined ? { options } : {}),
                                            ...(multiSelect !== undefined ? { multiSelect } : {}),
                                            ...(allowFreeText !== undefined
                                                ? { allowFreeText }
                                                : {}),
                                        });
                                        if (runController.signal.aborted) {
                                            return {
                                                call,
                                                source,
                                                errorText: "Aborted",
                                                status: "cancelled",
                                                durationMs: Date.now() - startedAt,
                                                aborted: true,
                                            };
                                        }
                                        if (response.cancelled) {
                                            output =
                                                "User cancelled the question without providing an answer.";
                                        } else {
                                            const parts: string[] = [];
                                            if (
                                                response.selectedOptionIds &&
                                                response.selectedOptionIds.length > 0
                                            ) {
                                                const labelById = new Map(
                                                    (options ?? []).map((opt) => [
                                                        opt.id,
                                                        opt.label,
                                                    ]),
                                                );
                                                const formattedSelections =
                                                    response.selectedOptionIds.map((id) => {
                                                        const label = labelById.get(id);
                                                        return label ? `${id} (${label})` : id;
                                                    });
                                                parts.push(
                                                    `Selected options: ${formattedSelections.join(", ")}`,
                                                );
                                            }
                                            if (
                                                response.answer !== undefined &&
                                                response.answer.trim().length > 0
                                            ) {
                                                parts.push(
                                                    parts.length > 0
                                                        ? `Answer: ${response.answer}`
                                                        : response.answer,
                                                );
                                            }
                                            output =
                                                parts.length > 0
                                                    ? parts.join("\n")
                                                    : "User submitted an empty response.";
                                        }
                                    } catch (error: unknown) {
                                        if (runController.signal.aborted || isAbortError(error)) {
                                            return {
                                                call,
                                                source,
                                                errorText: "Aborted",
                                                status: "cancelled",
                                                durationMs: Date.now() - startedAt,
                                                aborted: true,
                                            };
                                        }
                                        errorText =
                                            error instanceof Error ? error.message : String(error);
                                    }
                                }
                            }
                        } else if (!context.toolExecutor) {
                            errorText = `No tool executor available for "${call.name}"`;
                        } else {
                            try {
                                const result = await context.toolExecutor.callTool(
                                    call.name,
                                    call.arguments,
                                    runController.signal,
                                    (chunk) => {
                                        if (!chunk || runController.signal.aborted) return;
                                        context.emit({
                                            type: "tool_progress",
                                            callId: call.id,
                                            chunk,
                                        });
                                    },
                                );
                                if (runController.signal.aborted) {
                                    return {
                                        call,
                                        source,
                                        errorText: "Aborted",
                                        status: "cancelled",
                                        durationMs: Date.now() - startedAt,
                                        aborted: true,
                                    };
                                }
                                if (result.isError) {
                                    errorText = result.output || `Tool "${call.name}" failed`;
                                } else {
                                    output = result.output;
                                }
                            } catch (error: unknown) {
                                if (runController.signal.aborted || isAbortError(error)) {
                                    return {
                                        call,
                                        source,
                                        errorText: "Aborted",
                                        status: "cancelled",
                                        durationMs: Date.now() - startedAt,
                                        aborted: true,
                                    };
                                }
                                errorText = error instanceof Error ? error.message : String(error);
                            }
                        }
                    }

                    return {
                        call,
                        source,
                        ...(output !== undefined ? { output } : {}),
                        ...(errorText !== undefined ? { errorText } : {}),
                        status: errorText !== undefined ? "failed" : "completed",
                        durationMs: Date.now() - startedAt,
                    };
                };

                const recordOutcome = (outcome: ExecutedToolOutcome): void => {
                    context.emit({
                        type: "tool_end",
                        callId: outcome.call.id,
                        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
                        ...(outcome.errorText !== undefined ? { error: outcome.errorText } : {}),
                        durationMs: outcome.durationMs,
                    });

                    if (outcome.status === "completed") {
                        const planSteps = parsePlanStepsFromToolInput(
                            outcome.call.name,
                            outcome.call.arguments,
                        );
                        if (planSteps !== undefined) {
                            context.emit({
                                type: "plan_updated",
                                steps: planSteps,
                            });
                        }
                    }

                    const itemId = `${context.turnId}:tool:${outcome.call.id}`;
                    workingHistory.push({
                        kind: "tool_call",
                        id: itemId,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        callId: outcome.call.id,
                        toolName: outcome.call.name,
                        source: outcome.source,
                        input: outcome.call.arguments,
                        status: outcome.status,
                        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
                        ...(outcome.errorText !== undefined ? { error: outcome.errorText } : {}),
                        durationMs: outcome.durationMs,
                        createdAt: new Date().toISOString(),
                    });
                    stepMetadataByItemId.set(itemId, {
                        groupKey: stepGroupKey,
                        ...(outcome.call.itemId ? { toolCallItemId: outcome.call.itemId } : {}),
                    });
                };

                const skipRemainingForSteer = (startIdx: number): void => {
                    for (
                        let skipIdx = startIdx;
                        skipIdx < effectiveToolCalls.length;
                        skipIdx += 1
                    ) {
                        const skipped = effectiveToolCalls[skipIdx];
                        const descriptor = toolMap.get(skipped.name);
                        const source = descriptor?.source ?? "bridge";
                        context.emit({
                            type: "tool_start",
                            callId: skipped.id,
                            toolName: formatDisplayToolName(skipped.name, skipped.arguments),
                            source,
                            input: skipped.arguments,
                        });
                        recordOutcome({
                            call: skipped,
                            source,
                            errorText: SKIPPED_DUE_TO_STEER_ERROR,
                            status: "cancelled",
                            durationMs: 0,
                        });
                    }
                };

                let shouldRefreshTools = false;
                let doomLoopTriggered: string | undefined;

                let callIdx = 0;
                while (callIdx < effectiveToolCalls.length) {
                    if (runController.signal.aborted) {
                        return this.abortedResult(finalAssistantText, buildCurrentUsage());
                    }

                    // Immediate mid-turn steer check before each batch/call!
                    if (activeRun.steerQueue.length > 0) {
                        skipRemainingForSteer(callIdx);
                        break;
                    }

                    const firstCall = effectiveToolCalls[callIdx];
                    let batchEnd = callIdx + 1;
                    if (canRunInParallel(firstCall)) {
                        while (
                            batchEnd < effectiveToolCalls.length &&
                            canRunInParallel(effectiveToolCalls[batchEnd])
                        ) {
                            batchEnd += 1;
                        }
                    }

                    const batch = effectiveToolCalls.slice(callIdx, batchEnd);
                    let outcomes: ExecutedToolOutcome[];

                    if (batch.length > 1) {
                        for (const call of batch) {
                            const descriptor = toolMap.get(call.name);
                            context.emit({
                                type: "tool_start",
                                callId: call.id,
                                toolName: formatDisplayToolName(call.name, call.arguments),
                                source: descriptor?.source ?? "bridge",
                                input: call.arguments,
                            });
                        }
                        outcomes = await Promise.all(
                            batch.map((call) => executeSingleToolCall(call, true)),
                        );
                    } else {
                        outcomes = [await executeSingleToolCall(batch[0], false)];
                    }

                    for (const outcome of outcomes) {
                        if (outcome.aborted) {
                            context.emit({
                                type: "tool_end",
                                callId: outcome.call.id,
                                error: "Aborted",
                                durationMs: outcome.durationMs,
                            });
                            return this.abortedResult(finalAssistantText, buildCurrentUsage());
                        }
                        recordOutcome(outcome);

                        if (
                            outcome.status === "completed" &&
                            DYNAMIC_TOOL_REFRESH_TRIGGERS.has(outcome.call.name)
                        ) {
                            shouldRefreshTools = true;
                        }

                        // Doom-loop guard checks
                        const effectiveToolName =
                            getProxiedToolName(outcome.call.name, outcome.call.arguments) ??
                            outcome.call.name;
                        if (DOOM_LOOP_IDENTICAL_CALL_EXEMPT_TOOLS.has(effectiveToolName)) {
                            lastToolCallSignature = "";
                            consecutiveIdenticalCalls = 0;
                        } else {
                            const callSig = `${outcome.call.name}:${stableJsonForKey(outcome.call.arguments)}`;
                            if (callSig === lastToolCallSignature) {
                                consecutiveIdenticalCalls += 1;
                            } else {
                                lastToolCallSignature = callSig;
                                consecutiveIdenticalCalls = 1;
                            }
                        }

                        if (outcome.errorText && outcome.status === "failed") {
                            const errSig = `${outcome.call.name}:${outcome.errorText.slice(0, 200)}`;
                            if (errSig === lastToolErrorSignature) {
                                consecutiveIdenticalErrors += 1;
                            } else {
                                lastToolErrorSignature = errSig;
                                consecutiveIdenticalErrors = 1;
                            }
                        } else {
                            lastToolErrorSignature = "";
                            consecutiveIdenticalErrors = 0;
                        }

                        if (consecutiveIdenticalCalls >= DOOM_LOOP_REPEAT_THRESHOLD) {
                            doomLoopTriggered = `You repeated the exact same tool call "${outcome.call.name}" ${consecutiveIdenticalCalls} times in a row. Stop repeating it; analyze why it is not progressing, try a different approach, or explain the blocker to the user.`;
                            consecutiveIdenticalCalls = 0;
                        } else if (consecutiveIdenticalErrors >= DOOM_LOOP_REPEAT_THRESHOLD) {
                            doomLoopTriggered = `Tool "${outcome.call.name}" failed with the same error ${consecutiveIdenticalErrors} consecutive times. Stop retrying the identical action; inspect the root cause, adjust your inputs/strategy, or report the blocker.`;
                            consecutiveIdenticalErrors = 0;
                        }
                    }

                    callIdx = batchEnd;
                }

                // Dynamic tool refresh after agent_spawn / agent_manage so progressive-disclosure tools
                // (agent_poll, agent_interact, agent_manage) become visible in the SAME turn in eager mode.
                // In deferred-proxy mode (`tool_call` present), keep `tools[]` immutable across steps
                // to preserve 100% KV cache prefix stability.
                const isDeferredProxyMode = toolMap.has("tool_call");
                if (shouldRefreshTools && !isDeferredProxyMode && context.toolExecutor) {
                    allTools = withNativeBuiltinTools(await context.toolExecutor.listTools());
                    visibleTools =
                        approvalProfile === "plan"
                            ? allTools.filter((tool) => isToolVisibleInPlanMode(tool.name))
                            : allTools;
                    toolMap = new Map<string, DriverToolDescriptor>(
                        allTools.map((tool) => [tool.name, tool]),
                    );
                }

                if (doomLoopTriggered) {
                    context.emit({
                        type: "notice",
                        level: "warning",
                        text: doomLoopTriggered,
                    });
                    workingHistory.push({
                        kind: "user_message",
                        id: `${context.turnId}:doomguard:${step}`,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        text: `[System Guard] ${doomLoopTriggered}`,
                        createdAt: new Date().toISOString(),
                    });
                }
            }

            const maxStepMessage = `Exceeded maximum native agent steps (${maxSteps})`;
            context.emit({
                type: "notice",
                level: "warning",
                text: maxStepMessage,
            });
            const usage = buildCurrentUsage();
            return {
                status: "failed",
                assistantText: finalAssistantText || undefined,
                error: maxStepMessage,
                ...(usage ? { tokenUsage: usage } : {}),
            };
        } catch (error: unknown) {
            if (runController.signal.aborted || isAbortError(error)) {
                return this.abortedResult(finalAssistantText, buildCurrentUsage());
            }
            const message = error instanceof Error ? error.message : String(error);
            const usage = buildCurrentUsage();
            return {
                status: "failed",
                assistantText: finalAssistantText || undefined,
                error: message,
                ...(usage ? { tokenUsage: usage } : {}),
            };
        } finally {
            context.signal.removeEventListener("abort", onParentAbort);
            if (this.activeRuns.get(context.thread.id) === activeRun) {
                this.activeRuns.delete(context.thread.id);
            }
            if (workingHistory.length > 0) {
                this.lastSeenHistory.delete(context.thread.id);
                this.lastSeenHistory.set(context.thread.id, [...workingHistory]);
                if (this.lastSeenHistory.size > 128) {
                    const oldest = this.lastSeenHistory.keys().next().value;
                    if (oldest !== undefined) {
                        this.lastSeenHistory.delete(oldest);
                        this.threadCompactions.delete(oldest);
                    }
                }
            }
        }
    }

    private matchesExplicitApprovalRule(
        tool: DriverToolDescriptor,
        proxiedToolName?: string,
    ): boolean {
        const rule = this.options.requireApprovalForTools;
        if (!rule) return false;
        if (typeof rule === "function") return rule(tool);
        if (rule.includes(tool.name)) return true;
        return proxiedToolName !== undefined && rule.includes(proxiedToolName);
    }

    private requiresApproval(
        toolName: string,
        descriptor: DriverToolDescriptor | undefined,
        approvalProfile: ApprovalProfile,
        hasBridgeToolExecutor: boolean,
        input?: JsonValue,
    ): boolean {
        if (approvalProfile === "full-auto") {
            return false;
        }

        if (
            descriptor &&
            this.matchesExplicitApprovalRule(descriptor, getProxiedToolName(toolName, input))
        ) {
            return true;
        }

        if (approvalProfile === "plan") {
            return false;
        }

        // Direct bridge toolExecutor (ScopedMcpBridge) already enforces CapabilityBoundary,
        // PermissionRules, and ApprovalProfile for `source: "bridge"` tools — avoid double prompting!
        const source = descriptor?.source ?? "bridge";
        if (hasBridgeToolExecutor && source === "bridge") {
            return false;
        }

        if (approvalProfile === "workspace-auto") {
            return !isWorkspaceAutoAllowedCall(toolName, input);
        }

        return !isPlanModeAllowedCall(toolName, input);
    }

    private abortedResult(assistantText: string, tokenUsage?: TokenUsage): DriverTurnResult {
        return {
            status: "aborted",
            ...(assistantText ? { assistantText } : {}),
            ...(tokenUsage ? { tokenUsage } : {}),
        };
    }

    private resolveChannel(instance: DriverInstanceConfig): ModelChannel {
        if (this.options.channelFactory) {
            return this.options.channelFactory(instance);
        }
        const protocol = instance.apiProtocol ?? "openai-responses";
        const apiKey = resolveApiKey(instance, this.env);
        const sharedRetryOptions = {
            fetchImpl: this.fetchImpl,
            ...(this.options.maxRetries !== undefined
                ? { maxRetries: this.options.maxRetries }
                : {}),
            ...(this.options.retryBaseDelayMs !== undefined
                ? { retryBaseDelayMs: this.options.retryBaseDelayMs }
                : {}),
            ...(this.options.idleTimeoutMs !== undefined
                ? { idleTimeoutMs: this.options.idleTimeoutMs }
                : {}),
        };

        switch (protocol) {
            case "mock":
                return new MockModelChannel();
            case "anthropic-messages":
                return new AnthropicMessagesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                    ...sharedRetryOptions,
                });
            case "openai-chat":
                return new OpenAiResponsesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                    mode: "chat",
                    ...sharedRetryOptions,
                });
            case "openai-responses":
            default:
                return new OpenAiResponsesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                    mode: "responses",
                    ...sharedRetryOptions,
                });
        }
    }
}
