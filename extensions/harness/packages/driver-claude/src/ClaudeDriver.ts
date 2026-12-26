import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
    isRecord,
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

import {
    formatClaudeControlRequest,
    formatClaudeControlResponse,
    formatClaudeUserMessage,
    parseClaudeStreamLine,
    parseSlashCommands,
    type ClaudeAssistantToolUse,
    type ClaudeUserImageBlock,
} from "./StreamJson.js";

export const CLAUDE_MODES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

export const CLAUDE_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

export const CLAUDE_DEFAULT_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = [
    {
        name: "compact",
        description: "Compact conversation history to free context",
        source: "provider",
    },
    {
        name: "clear",
        description: "Clear current conversation context",
        source: "provider",
    },
    {
        name: "review",
        description: "Review changes in the current workspace",
        source: "provider",
    },
    {
        name: "plan",
        description: "Create a step-by-step plan before making edits",
        source: "provider",
    },
];

export const CLAUDE_DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = [
    {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        contextWindow: 200_000,
        reasoningLevels: CLAUDE_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
        contextWindow: 200_000,
        reasoningLevels: CLAUDE_REASONING_LEVELS,
        defaultEffort: "high",
        supportsVision: true,
    },
    {
        id: "claude-haiku-4-5",
        label: "Claude Haiku 4.5",
        contextWindow: 200_000,
        reasoningLevels: CLAUDE_REASONING_LEVELS,
        defaultEffort: "low",
        supportsVision: true,
    },
];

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

export interface ClaudeDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    tempDir?: string;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
    hasManagedMcpConfig?: () => Promise<boolean>;
}

interface ActiveClaudeTurn {
    child: ManagedChildProcess;
    aborted: boolean;
    exited: boolean;
    stdinClosed: boolean;
    pendingSteers: number;
    killTimer?: ReturnType<typeof setTimeout>;
    escalationTimer?: ReturnType<typeof setTimeout>;
    abort: () => void;
}

interface McpConfigHandle {
    dirPath: string;
    filePath: string;
}

interface ClaudeInitializeAccount {
    readonly email?: string;
    readonly subscriptionType?: string;
    readonly tokenSource?: string;
    readonly apiKeySource?: string;
    readonly apiProvider?: string;
}

interface ClaudeInitializeProbeData {
    readonly version?: string;
    readonly models: readonly ModelDescriptor[];
    readonly commands: readonly SlashCommandDescriptor[];
    readonly account?: ClaudeInitializeAccount;
}

type ClaudeControlProbeResult =
    | {
          readonly ok: true;
          readonly init: ClaudeInitializeProbeData;
          readonly usageResponse?:
              | { readonly ok: true; readonly payload: Record<string, unknown> }
              | { readonly ok: false; readonly error: string };
      }
    | {
          readonly ok: false;
          readonly installed: boolean;
          readonly error: string;
      };

const VALID_CLAUDE_EFFORTS: ReadonlySet<ReasoningEffort> = new Set([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

function normalizeClaudeEffort(value: unknown): ReasoningEffort | undefined {
    if (typeof value !== "string") return undefined;
    const lower = value.trim().toLowerCase() as ReasoningEffort;
    return VALID_CLAUDE_EFFORTS.has(lower) ? lower : undefined;
}

export async function hasClaudeManagedMcpConfig(
    platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
    const managedMcpPath =
        platform === "darwin"
            ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
            : platform === "win32"
              ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
              : "/etc/claude-code/managed-mcp.json";
    try {
        await access(managedMcpPath);
        return true;
    } catch {
        return false;
    }
}

export const CLAUDE_STRICT_HELPER_TOOLS: readonly string[] = [
    "AskUserQuestion",
    "TodoWrite",
    "Skill",
    "ToolSearch",
];

export const CLAUDE_STRICT_WEB_TOOLS: readonly string[] = ["WebSearch", "WebFetch"];

const CLAUDE_STRICT_DISALLOWED_BUILTINS: ReadonlySet<string> = new Set([
    "Bash",
    "Edit",
    "Write",
    "Read",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "Agent",
    "Task",
]);

const CLAUDE_STRICT_ALWAYS_HELPERS: ReadonlySet<string> = new Set([
    "Skill",
    "ToolSearch",
    "TodoWrite",
]);

const CLAUDE_STRICT_WEB_HELPER_SET: ReadonlySet<string> = new Set(CLAUDE_STRICT_WEB_TOOLS);

const CLAUDE_STRICT_BUILTIN_DENY_MESSAGE =
    "Local filesystem/shell built-in tools are disabled in Full DevShell mode. Use mcp__devshell-harness__ds_* tools instead.";

const CLAUDE_ASK_USER_CANCELLED_MESSAGE = "User cancelled interactive question.";

export function buildClaudeStrictToolsWhitelist(strictKeepWebSearch?: boolean): string {
    return [
        ...CLAUDE_STRICT_HELPER_TOOLS,
        ...(strictKeepWebSearch !== false ? CLAUDE_STRICT_WEB_TOOLS : []),
    ].join(",");
}

function resolveEffectiveApprovalProfile(
    instance: DriverInstanceConfig,
    context: DriverTurnContext,
): ApprovalProfile {
    return (
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised"
    );
}

function isDevShellHarnessMcpTool(toolName: string, mcpBridge?: DriverMcpInjection): boolean {
    if (toolName.startsWith("mcp__devshell-harness__")) {
        return true;
    }
    if (mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`)) {
        return true;
    }
    return false;
}

function isAllowedStrictHelperTool(
    toolName: string,
    executionMode: ExecutionMode,
    strictKeepWebSearch?: boolean,
): boolean {
    if (CLAUDE_STRICT_ALWAYS_HELPERS.has(toolName)) {
        return true;
    }
    if (CLAUDE_STRICT_WEB_HELPER_SET.has(toolName)) {
        return executionMode !== "devshell-strict" || strictKeepWebSearch !== false;
    }
    return false;
}

interface ParsedAskUserQuestion {
    readonly question: string;
    readonly header?: string;
    readonly options?: readonly UserQuestionOption[];
    readonly optionIdToLabel: ReadonlyMap<string, string>;
    readonly multiSelect?: boolean;
}

function parseAskUserOptions(rawOptions: unknown): {
    options?: readonly UserQuestionOption[];
    optionIdToLabel: Map<string, string>;
} {
    const optionIdToLabel = new Map<string, string>();
    if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
        return { optionIdToLabel };
    }
    const options: UserQuestionOption[] = [];
    for (let i = 0; i < rawOptions.length; i += 1) {
        const item = rawOptions[i];
        if (!isRecord(item)) continue;
        const label = asString(item.label)?.trim();
        if (!label) continue;
        const rawId = asString(item.id)?.trim();
        let id = rawId && !optionIdToLabel.has(rawId) ? rawId : label;
        if (optionIdToLabel.has(id)) {
            id = `${label}#${i + 1}`;
        }
        const description = asString(item.description)?.trim() || undefined;
        optionIdToLabel.set(id, label);
        options.push({
            id,
            label,
            ...(description ? { description } : {}),
        });
    }
    return {
        ...(options.length > 0 ? { options } : {}),
        optionIdToLabel,
    };
}

function parseAskUserQuestions(input: JsonValue, fallbackPrompt: string): ParsedAskUserQuestion[] {
    const inputObj = isRecord(input) ? input : {};
    const questions: ParsedAskUserQuestion[] = [];

    if (Array.isArray(inputObj.questions)) {
        for (const rawQ of inputObj.questions) {
            if (!isRecord(rawQ)) continue;
            const question = asString(rawQ.question)?.trim();
            if (!question) continue;
            const header = asString(rawQ.header)?.trim() || undefined;
            const multiSelect = asBoolean(rawQ.multiSelect) ?? asBoolean(rawQ.multi_select);
            const { options, optionIdToLabel } = parseAskUserOptions(rawQ.options);
            questions.push({
                question,
                ...(header ? { header } : {}),
                ...(options ? { options } : {}),
                optionIdToLabel,
                ...(multiSelect !== undefined ? { multiSelect } : {}),
            });
        }
    }

    if (questions.length === 0) {
        const singleQuestion = asString(inputObj.question)?.trim() || fallbackPrompt;
        const header = asString(inputObj.header)?.trim() || undefined;
        const multiSelect = asBoolean(inputObj.multiSelect) ?? asBoolean(inputObj.multi_select);
        const { options, optionIdToLabel } = parseAskUserOptions(inputObj.options);
        questions.push({
            question: singleQuestion,
            ...(header ? { header } : {}),
            ...(options ? { options } : {}),
            optionIdToLabel,
            ...(multiSelect !== undefined ? { multiSelect } : {}),
        });
    }

    return questions;
}

function formatUserInputAnswer(
    response: DriverUserInputResponse,
    optionIdToLabel: ReadonlyMap<string, string>,
): string {
    const selectedLabels: string[] = [];
    if (response.selectedOptionIds) {
        for (const id of response.selectedOptionIds) {
            const resolved = (optionIdToLabel.get(id) ?? id).trim();
            if (resolved && !selectedLabels.includes(resolved)) {
                selectedLabels.push(resolved);
            }
        }
    }
    const freeText = response.answer?.trim() ?? "";
    if (selectedLabels.length > 0) {
        const joined = selectedLabels.join(", ");
        if (!freeText || freeText === joined || selectedLabels.includes(freeText)) {
            return joined;
        }
        return `${joined}; ${freeText}`;
    }
    return freeText;
}

function normalizeFingerprintHeaders(
    headers?: Record<string, string>,
): ReadonlyArray<readonly [string, string]> | null {
    if (!headers) return null;
    const entries: Array<readonly [string, string]> = [];
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === "authorization") continue;
        entries.push([key, value]);
    }
    entries.sort(([a], [b]) => a.localeCompare(b));
    return entries.length > 0 ? entries : null;
}

class WarmClaudeProcessHandle implements WarmProcessHandle {
    readonly child: ManagedChildProcess;
    sessionId?: string;
    activeModel?: string;

    private readonly abortGraceMs: number;
    private readonly mcpHandle?: McpConfigHandle;
    private readonly stdoutDecoder = new StringDecoder("utf8");
    private readonly stderrDecoder = new StringDecoder("utf8");
    private stdoutBuffer = "";
    private stderrBuffer = "";
    private exited = false;
    private closed = false;
    private exitCode: number | null = null;
    private exitSignal: NodeJS.Signals | null = null;
    private spawnError?: Error;
    private onLine?: (line: string) => void;
    private onExit?: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void;
    private mcpCleanupPromise?: Promise<void>;
    private closePromise?: Promise<void>;

    constructor(
        child: ManagedChildProcess,
        abortGraceMs: number,
        mcpHandle?: McpConfigHandle,
        initialSessionId?: string,
        initialModel?: string,
    ) {
        this.child = child;
        this.abortGraceMs = abortGraceMs;
        this.mcpHandle = mcpHandle;
        this.sessionId = initialSessionId;
        this.activeModel = initialModel;

        child.stdout?.on("data", (chunk: Buffer | string) => {
            this.stdoutBuffer +=
                typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk);
            this.drainStdout(false);
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer +=
                    typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
            }
        });

        child.stdin?.on("error", () => {
            // Ignore EPIPE when child exits before stdin closes.
        });

        child.once("error", (error) => {
            this.spawnError = error;
            this.exited = true;
            if (this.onExit) {
                this.onExit(null, null, error);
            } else {
                void this.cleanupMcpDir();
            }
        });

        child.once("close", (code, signal) => {
            this.exited = true;
            this.exitCode = code;
            this.exitSignal = signal;
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer += this.stderrDecoder.end();
            }
            this.drainStdout(true);
            if (this.onExit) {
                this.onExit(code, signal, this.spawnError);
            } else {
                void this.cleanupMcpDir();
            }
        });
    }

    get hasExited(): boolean {
        return this.exited;
    }

    get lastStderr(): string {
        return this.stderrBuffer;
    }

    attachTurn(
        onLine: (line: string) => void,
        onExit: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void,
    ): void {
        this.stderrBuffer = "";
        this.onLine = onLine;
        this.onExit = onExit;
        if (this.stdoutBuffer.length > 0) {
            this.drainStdout(false);
        }
        if (this.exited) {
            onExit(this.exitCode, this.exitSignal, this.spawnError);
        }
    }

    detachTurn(): void {
        this.onLine = undefined;
        this.onExit = undefined;
    }

    isAlive(): boolean {
        if (this.closed || this.exited) return false;
        if (this.child.exitCode !== null) return false;
        if (this.child.signalCode !== undefined && this.child.signalCode !== null) return false;
        if (this.child.killed) return false;
        const stdin = this.child.stdin;
        return Boolean(stdin && !stdin.destroyed && stdin.writable && !stdin.writableEnded);
    }

    async cleanupMcpDir(): Promise<void> {
        if (!this.mcpHandle) return;
        if (!this.mcpCleanupPromise) {
            const dirPath = this.mcpHandle.dirPath;
            this.mcpCleanupPromise = rm(dirPath, { recursive: true, force: true }).catch(() => {
                // Best-effort cleanup of temp MCP config directory.
            });
        }
        await this.mcpCleanupPromise;
    }

    async close(): Promise<void> {
        if (this.closePromise) {
            return this.closePromise;
        }
        this.closed = true;
        this.onLine = undefined;
        this.onExit = undefined;
        this.closePromise = (async () => {
            if (!this.exited) {
                terminateChildProcess(this.child, this.abortGraceMs);
            }
            await this.cleanupMcpDir();
        })();
        return this.closePromise;
    }

    private drainStdout(flushRemainder: boolean): void {
        if (flushRemainder) {
            this.stdoutBuffer += this.stdoutDecoder.end();
        }
        let newlineIndex = this.stdoutBuffer.indexOf("\n");
        while (newlineIndex !== -1) {
            const line = this.stdoutBuffer.slice(0, newlineIndex);
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
            this.onLine?.(line);
            newlineIndex = this.stdoutBuffer.indexOf("\n");
        }
        if (flushRemainder && this.stdoutBuffer.trim()) {
            const remainder = this.stdoutBuffer;
            this.stdoutBuffer = "";
            this.onLine?.(remainder);
        }
    }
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

function resolveToolSource(toolName: string, mcpBridge?: DriverMcpInjection): ToolCallSource {
    if (mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`)) {
        return "bridge";
    }
    if (toolName.startsWith("mcp__")) {
        return "mcp";
    }
    return "builtin";
}

function normalizeClaudePlanStepStatus(raw: unknown): ThreadPlanStep["status"] {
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

function normalizeClaudePlanToolBaseName(toolName: string): string {
    const trimmed = toolName.trim();
    const mcpMatch = /^mcp__.+?__(.+)$/u.exec(trimmed);
    return (mcpMatch?.[1] ?? trimmed).toLowerCase();
}

function parseClaudeTodoList(rawInput: JsonValue): ThreadPlanStep[] | undefined {
    if (!isRecord(rawInput)) return undefined;
    const rawList =
        rawInput.todos ?? rawInput.steps ?? rawInput.plan ?? rawInput.entries ?? rawInput.items;
    if (!Array.isArray(rawList)) return undefined;

    const steps: ThreadPlanStep[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        if (typeof entry === "string") {
            const title = entry.trim();
            if (title) {
                steps.push({ id: String(i + 1), title, status: "pending" });
            }
            continue;
        }
        if (!isRecord(entry)) continue;
        const title =
            asString(entry.content)?.trim() ||
            asString(entry.title)?.trim() ||
            asString(entry.subject)?.trim() ||
            asString(entry.step)?.trim() ||
            asString(entry.text)?.trim() ||
            asString(entry.description)?.trim();
        if (!title) continue;

        const rawId =
            asString(entry.id)?.trim() ??
            (typeof entry.id === "number" && Number.isFinite(entry.id)
                ? String(entry.id)
                : undefined);
        const status = normalizeClaudePlanStepStatus(
            entry.status ?? entry.state ?? entry.completed,
        );
        const activeForm = asString(entry.activeForm)?.trim();
        const description = asString(entry.description)?.trim();
        const detail =
            asString(entry.detail)?.trim() ||
            asString(entry.notes)?.trim() ||
            (description && description !== title ? description : undefined) ||
            (status === "in_progress" && activeForm && activeForm !== title
                ? activeForm
                : undefined);

        steps.push({
            id: rawId || String(i + 1),
            title,
            status,
            ...(detail ? { detail } : {}),
        });
    }
    return steps;
}

function extractCreatedTaskIdFromResult(content: string): string | undefined {
    const trimmed = content.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{")) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isRecord(parsed)) {
                const direct =
                    asString(parsed.id)?.trim() ??
                    asString(parsed.taskId)?.trim() ??
                    asString(parsed.task_id)?.trim() ??
                    (typeof parsed.id === "number" ? String(parsed.id) : undefined);
                if (direct) return direct;
            }
        } catch {
            // Fall through to regex extraction.
        }
    }
    const match = /\bTask\s*#?([A-Za-z0-9_-]+)\b/iu.exec(trimmed);
    return match?.[1]?.trim() || undefined;
}

function truncateSnippet(value: string, maxLen = 140): string {
    const normalized = value.replace(/\s+/gu, " ").trim();
    if (normalized.length <= maxLen) return normalized;
    return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function formatClaudeToolStart(
    block: ClaudeAssistantToolUse,
    mcpBridge?: DriverMcpInjection,
): {
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
} {
    const source = resolveToolSource(block.name, mcpBridge);
    if (block.name !== "Agent" && block.name !== "Task") {
        return {
            toolName: block.name,
            source,
            input: block.input,
        };
    }

    const inputObj = isRecord(block.input) ? block.input : {};
    const subagentType = (
        asString(inputObj.subagent_type) ?? asString(inputObj.subagentType)
    )?.trim();
    const rawDescription = asString(inputObj.description)?.trim();
    const rawPrompt = asString(inputObj.prompt)?.trim();
    const description = rawDescription || (rawPrompt ? truncateSnippet(rawPrompt, 140) : undefined);

    const summaryParts: string[] = [];
    if (subagentType) summaryParts.push(`[${subagentType}]`);
    if (description) summaryParts.push(description);
    const summary = summaryParts.length > 0 ? summaryParts.join(" ") : block.name;

    const toolName = subagentType ? `${block.name} (${subagentType})` : block.name;
    const enrichedInput = toJsonValue({
        ...inputObj,
        ...(subagentType ? { subagent_type: subagentType } : {}),
        ...(description ? { description } : {}),
        summary,
    });

    return {
        toolName,
        source: "builtin",
        input: enrichedInput,
    };
}

function buildMcpConfigPayload(mcpBridge: DriverMcpInjection): Record<string, unknown> {
    const headers: Record<string, string> = {};
    let hasExposureHeader = false;
    if (mcpBridge.headers) {
        for (const [key, value] of Object.entries(mcpBridge.headers)) {
            const lower = key.toLowerCase();
            if (lower === "authorization") continue;
            if (lower === "x-harness-tool-exposure") {
                hasExposureHeader = true;
            }
            headers[key] = value;
        }
    }
    if (!hasExposureHeader) {
        headers["x-harness-tool-exposure"] = mcpBridge.exposureMode ?? "deferred";
    }
    headers.Authorization = `Bearer ${mcpBridge.bearerToken}`;

    return {
        mcpServers: {
            [mcpBridge.serverName]: {
                type: "http",
                url: mcpBridge.endpointUrl,
                headers,
            },
        },
    };
}

async function createTempMcpConfig(
    baseTempDir: string,
    mcpBridge: DriverMcpInjection,
): Promise<McpConfigHandle> {
    const dirPath = await mkdtemp(join(baseTempDir, "devshell-claude-mcp-"));
    const filePath = join(dirPath, "mcp-config.json");
    const content = JSON.stringify(buildMcpConfigPayload(mcpBridge), null, 2);
    try {
        await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
        return { dirPath, filePath };
    } catch (error) {
        await rm(dirPath, { recursive: true, force: true }).catch(() => {
            // Best-effort cleanup if writing the config file failed.
        });
        throw error;
    }
}

function hasCliFlag(args: readonly string[] | undefined, flag: string): boolean {
    if (!args) return false;
    return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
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

function buildProbeEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    instance: DriverInstanceConfig,
): Record<string, string> {
    const env = buildChildEnv(baseEnv, instance);
    delete env.FORCE_CODE_TERMINAL;
    env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
    return env;
}

function mapApprovalProfileToClaudePermissionMode(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): string | undefined {
    switch (profile) {
        case "plan":
            return "plan";
        case "supervised":
            return undefined;
        case "workspace-auto":
            return "acceptEdits";
        case "full-auto":
            return executionMode === "devshell-strict" ? "acceptEdits" : "bypassPermissions";
    }
}

function mapReasoningEffortToClaudeEffort(effort: ReasoningEffort | undefined): string | undefined {
    switch (effort) {
        case "low":
        case "medium":
        case "high":
        case "xhigh":
        case "max":
            return effort;
        case "none":
        case undefined:
            return undefined;
    }
}

function buildClaudeSystemContext(
    context: DriverTurnContext,
    effectiveExecutionMode: ExecutionMode,
    effectiveMcpBridge?: DriverMcpInjection,
): string | undefined {
    return buildDevShellContextBlock({
        mcpToolPrefix: "mcp__devshell-harness__",
        executionMode: effectiveExecutionMode,
        exposureMode: effectiveMcpBridge?.exposureMode,
        target: context.thread.target,
        attachedEnvironments: context.attachedEnvironments,
        availableRemoteInstances: context.availableRemoteInstances,
        enableProgrammaticToolCalling: context.enableProgrammaticToolCalling,
        strictKeepWebSearch: context.strictKeepWebSearch,
        driverKind: "claude",
        projectInstructions: context.projectInstructions,
        memorySnippets: context.memorySnippets,
    });
}

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DATA_URL_BASE64_REGEX = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

export function inferClaudeContextWindow(
    modelId: string,
    description?: string,
    label?: string,
): number {
    const combined = `${modelId} ${label ?? ""} ${description ?? ""}`;
    if (/\[\s*1m\s*\]|\b1m\b|1,000,000/iu.test(combined)) {
        return 1_000_000;
    }
    if (/\b(?:262k|256k)\b|262,?144/iu.test(combined)) {
        return 262_144;
    }
    return 200_000;
}

export function isCustomAnthropicBaseUrl(baseUrl: string | undefined): boolean {
    const trimmed = baseUrl?.trim();
    if (!trimmed) return false;
    try {
        const parsed = new URL(trimmed);
        const host = parsed.hostname.toLowerCase();
        return host !== "api.anthropic.com" && !host.endsWith(".anthropic.com");
    } catch {
        return true;
    }
}

function toTitleCaseWords(value: string): string {
    const parts: string[] = [];
    for (const part of value.split(/[\s_-]+/gu)) {
        if (part.length > 0) {
            parts.push(part.charAt(0).toUpperCase() + part.slice(1).toLowerCase());
        }
    }
    return parts.join(" ");
}

function formatClaudeSubscriptionLabel(subscriptionType: string): string {
    const normalized = subscriptionType.toLowerCase().replace(/[\s_-]+/gu, "");
    let tier: string;
    switch (normalized) {
        case "claudemaxsubscription":
        case "claudemax5xsubscription":
        case "max":
        case "maxplan":
        case "max5":
            tier = "Max";
            break;
        case "claudemax20xsubscription":
        case "max20":
            tier = "Ultra";
            break;
        case "claudeenterprisesubscription":
        case "enterprise":
            tier = "Enterprise";
            break;
        case "claudeteamsubscription":
        case "team":
            tier = "Team";
            break;
        case "claudeprosubscription":
        case "pro":
            tier = "Pro";
            break;
        case "claudefreesubscription":
        case "free":
            tier = "Free";
            break;
        default:
            tier = toTitleCaseWords(subscriptionType);
            break;
    }
    return `Claude ${tier} Subscription`;
}

function hasClaudeApiKey(apiKeySource: string | undefined): boolean {
    return Boolean(apiKeySource) && apiKeySource !== "none";
}

function isApiKeyTokenSource(tokenSource: string | undefined): boolean {
    const normalized = tokenSource?.toLowerCase().replace(/[\s_-]+/gu, "");
    return (
        normalized === "apikey" ||
        normalized === "anthropicapikey" ||
        normalized === "anthropicauthtoken"
    );
}

function resolveClaudeAuthStatus(
    account: ClaudeInitializeAccount | undefined,
    baseUrl: string | undefined,
): DriverAuthStatus {
    const customEndpoint = isCustomAnthropicBaseUrl(baseUrl);
    if (!account) {
        return customEndpoint
            ? {
                  status: "unknown",
                  label: "Custom API endpoint",
                  ...(baseUrl ? { endpoint: baseUrl } : {}),
              }
            : { status: "unknown" };
    }

    const thirdPartyProvider =
        account.apiProvider !== undefined && account.apiProvider !== "firstParty";

    const isUnauthenticated =
        !customEndpoint &&
        !thirdPartyProvider &&
        account.tokenSource === "none" &&
        !hasClaudeApiKey(account.apiKeySource) &&
        !account.email &&
        !account.subscriptionType;

    if (isUnauthenticated) {
        return {
            status: "unauthenticated",
            label: "Claude CLI",
        };
    }

    let label = "Claude CLI";
    if (account.apiProvider === "bedrock") {
        label = "Amazon Bedrock";
    } else if (thirdPartyProvider && account.apiProvider !== "gateway") {
        label = "Cloud provider";
    } else if (customEndpoint) {
        label = "Custom API endpoint";
    } else if (hasClaudeApiKey(account.apiKeySource) || isApiKeyTokenSource(account.tokenSource)) {
        label = "Claude API Key";
    } else if (account.subscriptionType) {
        label = formatClaudeSubscriptionLabel(account.subscriptionType);
    }

    return {
        status: "authenticated",
        label,
        ...(account.email ? { email: account.email } : {}),
        ...(baseUrl ? { endpoint: baseUrl } : {}),
    };
}

function parseClaudeInitializeModels(rawModels: unknown): ModelDescriptor[] {
    if (!Array.isArray(rawModels)) return [];

    let defaultResolvedModel: string | undefined;
    for (const entry of rawModels) {
        if (!isRecord(entry)) continue;
        if (asString(entry.value)?.trim() === "default") {
            defaultResolvedModel = asString(entry.resolvedModel)?.trim() || undefined;
            break;
        }
    }

    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    for (const entry of rawModels) {
        if (!isRecord(entry)) continue;
        const value = asString(entry.value)?.trim();
        if (!value || value === "default" || seen.has(value)) continue;
        seen.add(value);

        const label = asString(entry.displayName)?.trim() || undefined;
        const description = asString(entry.description)?.trim() || undefined;
        const resolvedModel = asString(entry.resolvedModel)?.trim();

        const reasoningLevels: ReasoningEffort[] = [];
        if (Array.isArray(entry.supportedEffortLevels)) {
            for (const level of entry.supportedEffortLevels) {
                const eff = normalizeClaudeEffort(level);
                if (eff && !reasoningLevels.includes(eff)) {
                    reasoningLevels.push(eff);
                }
            }
        }

        const explicitCw = asNumber(entry.contextWindow) ?? asNumber(entry.context_window);
        const contextWindow =
            explicitCw !== undefined && explicitCw > 0
                ? Math.floor(explicitCw)
                : inferClaudeContextWindow(value, description, label);

        const isDefault =
            defaultResolvedModel !== undefined &&
            (value === defaultResolvedModel || resolvedModel === defaultResolvedModel);

        descriptors.push({
            id: value,
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
            ...(isDefault ? { isDefault: true } : {}),
            contextWindow,
            reasoningLevels: reasoningLevels.length > 0 ? reasoningLevels : CLAUDE_REASONING_LEVELS,
            supportsVision: true,
        });
    }

    return descriptors;
}

function parseClaudeInitializeResponse(
    payload: Record<string, unknown>,
): ClaudeInitializeProbeData {
    const version = asString(payload.claude_code_version)?.trim() || undefined;
    const models = parseClaudeInitializeModels(payload.models);
    const commands = parseSlashCommands(payload.commands) ?? [];

    let account: ClaudeInitializeAccount | undefined;
    if (isRecord(payload.account)) {
        const email = asString(payload.account.email)?.trim() || undefined;
        const subscriptionType = asString(payload.account.subscriptionType)?.trim() || undefined;
        const tokenSource = asString(payload.account.tokenSource)?.trim() || undefined;
        const apiKeySource = asString(payload.account.apiKeySource)?.trim() || undefined;
        const apiProvider = asString(payload.account.apiProvider)?.trim() || undefined;
        account = {
            ...(email ? { email } : {}),
            ...(subscriptionType ? { subscriptionType } : {}),
            ...(tokenSource ? { tokenSource } : {}),
            ...(apiKeySource ? { apiKeySource } : {}),
            ...(apiProvider ? { apiProvider } : {}),
        };
    }

    return {
        ...(version ? { version } : {}),
        models,
        commands,
        ...(account ? { account } : {}),
    };
}

function buildClaudeModelDescriptors(
    discoveredModels: readonly ModelDescriptor[],
    configuredModels?: readonly string[],
): readonly ModelDescriptor[] {
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    const appendUnique = (items: readonly ModelDescriptor[]): void => {
        for (const item of items) {
            if (!item.id || seen.has(item.id)) continue;
            seen.add(item.id);
            descriptors.push(item);
        }
    };

    if (discoveredModels.length > 0) {
        appendUnique(discoveredModels);
    } else {
        appendUnique(CLAUDE_DEFAULT_MODEL_DESCRIPTORS);
    }

    if (configuredModels) {
        for (const modelId of configuredModels) {
            const trimmed = modelId.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            descriptors.push({
                id: trimmed,
                contextWindow: inferClaudeContextWindow(trimmed),
                reasoningLevels: CLAUDE_REASONING_LEVELS,
                supportsVision: true,
            });
        }
    }

    return descriptors;
}

function collectClaudeReasoningLevels(
    descriptors: readonly ModelDescriptor[],
): readonly ReasoningEffort[] {
    const order: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
    const found = new Set<ReasoningEffort>();
    for (const descriptor of descriptors) {
        if (!descriptor.reasoningLevels) continue;
        for (const level of descriptor.reasoningLevels) {
            found.add(level);
        }
    }
    if (found.size === 0) {
        return [...CLAUDE_REASONING_LEVELS];
    }
    return order.filter((level) => found.has(level));
}

function clampPercent(value: number): number {
    return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        const parsed = Date.parse(trimmed);
        return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString();
    }
    const num = asNumber(raw);
    if (num === undefined || num <= 0) return undefined;
    const ms = num < 1_000_000_000_000 ? num * 1000 : num;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isRateLimitErrorMessage(message: string): boolean {
    return /\b429\b|rate[\s_-]?limit|too many requests|overloaded/iu.test(message);
}

function parseClaudeGetUsagePayload(
    payload: Record<string, unknown>,
    checkedAt: string,
    accountEmail?: string,
): DriverUsageLimits {
    const available = asBoolean(payload.rate_limits_available);
    const rateLimits = isRecord(payload.rate_limits) ? payload.rate_limits : undefined;

    if (available === false || !rateLimits) {
        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            unsupported: true,
            message: "Subscription quota windows are not available for this Claude account.",
            ...(accountEmail ? { accountEmail } : {}),
        };
    }

    const windows: UsageQuotaWindow[] = [];
    const standardWindows: ReadonlyArray<{
        key: string;
        kind: UsageQuotaWindow["kind"];
        label: string;
        windowDurationMins: number;
    }> = [
        { key: "five_hour", kind: "session", label: "5-Hour Session", windowDurationMins: 300 },
        { key: "seven_day", kind: "weekly", label: "7-Day Weekly", windowDurationMins: 10_080 },
    ];

    for (const def of standardWindows) {
        const entry = rateLimits[def.key];
        if (!isRecord(entry)) continue;
        const utilization = asNumber(entry.utilization);
        if (utilization === undefined) continue;
        const usedPercent = clampPercent(utilization);
        const remainingPercent = clampPercent(100 - usedPercent);
        const resetsAt = normalizeIsoTimestamp(entry.resets_at ?? entry.resetsAt);
        windows.push({
            id: def.key,
            kind: def.kind,
            label: def.label,
            usedPercent,
            remainingPercent,
            windowDurationMins: def.windowDurationMins,
            ...(resetsAt ? { resetsAt } : {}),
        });
    }

    if (Array.isArray(rateLimits.model_scoped)) {
        for (let i = 0; i < rateLimits.model_scoped.length; i += 1) {
            const entry = rateLimits.model_scoped[i];
            if (!isRecord(entry)) continue;
            const displayName = asString(entry.display_name)?.trim();
            const utilization = asNumber(entry.utilization);
            if (!displayName || utilization === undefined) continue;
            const usedPercent = clampPercent(utilization);
            const remainingPercent = clampPercent(100 - usedPercent);
            const resetsAt = normalizeIsoTimestamp(entry.resets_at ?? entry.resetsAt);
            const slug = displayName
                .toLowerCase()
                .replace(/[^a-z0-9]+/gu, "_")
                .replace(/^_|_$/gu, "");
            windows.push({
                id: `model_scoped_${slug || i}`,
                kind: "weekly",
                label: displayName,
                usedPercent,
                remainingPercent,
                windowDurationMins: 10_080,
                ...(resetsAt ? { resetsAt } : {}),
            });
        }
    }

    const extra = isRecord(rateLimits.extra_usage) ? rateLimits.extra_usage : undefined;
    if (extra && asBoolean(extra.is_enabled) === true) {
        const usedCredits = asNumber(extra.used_credits);
        const monthlyLimit = asNumber(extra.monthly_limit);
        const rawExtraUtil = asNumber(extra.utilization);
        const extraPercent =
            usedCredits !== undefined && monthlyLimit !== undefined && monthlyLimit > 0
                ? clampPercent((usedCredits / monthlyLimit) * 100)
                : rawExtraUtil !== undefined
                  ? clampPercent(rawExtraUtil)
                  : undefined;
        if (extraPercent !== undefined) {
            windows.push({
                id: "monthly_spend",
                kind: "monthly",
                label: "Monthly Spend",
                usedPercent: extraPercent,
                remainingPercent: clampPercent(100 - extraPercent),
                windowDurationMins: 43_200,
            });
        }
    }

    return {
        checkedAt,
        windows,
        source: "active_probe",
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

async function prepareClaudeUserPayload(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): Promise<{ text: string; images: ClaudeUserImageBlock[] }> {
    if (!attachments || attachments.length === 0) {
        return { text: inputText, images: [] };
    }

    const images: ClaudeUserImageBlock[] = [];
    const refs: string[] = [];

    for (const attachment of attachments) {
        refs.push(formatAttachmentRef(attachment));
        const isImage = attachment.mimeType.toLowerCase().startsWith("image/");
        if (!isImage) continue;

        if (attachment.previewDataUrl) {
            const match = DATA_URL_BASE64_REGEX.exec(attachment.previewDataUrl.trim());
            if (match?.[1] && match[2]) {
                images.push({
                    mediaType: match[1],
                    data: match[2].replace(/\s+/gu, ""),
                });
                continue;
            }
        }

        if (attachment.path) {
            try {
                const fileStat = await stat(attachment.path);
                if (
                    fileStat.isFile() &&
                    fileStat.size > 0 &&
                    fileStat.size <= MAX_INLINE_IMAGE_BYTES
                ) {
                    const buf = await readFile(attachment.path);
                    images.push({
                        mediaType: attachment.mimeType,
                        data: buf.toString("base64"),
                    });
                }
            } catch {
                // Gracefully fall back to path reference in text.
            }
        }
    }

    const refLine = `[Attachments: ${refs.join("; ")}]`;
    const combinedText = inputText.length > 0 ? `${inputText}\n\n${refLine}` : refLine;
    return { text: combinedText, images };
}

function appendAssistantSegment(existing: string, segment: string, isNewMessage: boolean): string {
    if (!segment) return existing;
    if (!isNewMessage || existing.length === 0) {
        return existing + segment;
    }
    if (existing.endsWith("\n\n") || segment.startsWith("\n\n")) {
        return existing + segment;
    }
    if (existing.endsWith("\n") || segment.startsWith("\n")) {
        return `${existing}\n${segment}`;
    }
    return `${existing}\n\n${segment}`;
}

export class ClaudeCodeDriver implements EngineDriver {
    readonly kind = "claude" as const;
    readonly capabilities: DriverCapabilities = CLAUDE_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly tempDir: string;
    private readonly abortGraceMs: number;
    private readonly checkManagedMcpConfig: () => Promise<boolean>;
    private readonly activeTurns = new Map<string, ActiveClaudeTurn>();
    private readonly warmPool: WarmProcessPool<WarmClaudeProcessHandle>;

    constructor(options: ClaudeDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 15_000;
        this.tempDir = options.tempDir ?? tmpdir();
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.checkManagedMcpConfig =
            options.hasManagedMcpConfig ?? (() => hasClaudeManagedMcpConfig());
        this.warmPool = new WarmProcessPool<WarmClaudeProcessHandle>({
            ...(options.warmProcessIdleTtlMs !== undefined
                ? { idleTtlMs: options.warmProcessIdleTtlMs }
                : {}),
        });
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        const probeResult = await this.runControlProbe(instance, {
            includeUsage: false,
            signal,
        });

        if (!probeResult.ok) {
            return {
                available: false,
                installed: probeResult.installed,
                status: "error",
                detail: probeResult.error,
                modelDescriptors: buildClaudeModelDescriptors([], instance.models),
                modes: [...CLAUDE_MODES],
                reasoningLevels: [...CLAUDE_REASONING_LEVELS],
                commands: [...CLAUDE_DEFAULT_SLASH_COMMANDS],
            };
        }

        const env = buildChildEnv(this.baseEnv, instance);
        const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
        const auth = resolveClaudeAuthStatus(probeResult.init.account, baseUrl);

        const modelDescriptors = buildClaudeModelDescriptors(
            probeResult.init.models,
            instance.models,
        );
        const reasoningLevels = collectClaudeReasoningLevels(modelDescriptors);
        const commands =
            probeResult.init.commands.length > 0
                ? probeResult.init.commands
                : [...CLAUDE_DEFAULT_SLASH_COMMANDS];
        const models = modelDescriptors.map((descriptor) => descriptor.id);

        const isUnauthenticated = auth.status === "unauthenticated";
        const status: DriverHealthStatus["status"] = isUnauthenticated
            ? "error"
            : auth.status === "unknown"
              ? "warning"
              : "ready";

        return {
            available: !isUnauthenticated,
            installed: true,
            status,
            ...(isUnauthenticated
                ? {
                      detail: "Claude Code is not signed in. Run `claude auth login` or configure an API key.",
                  }
                : {}),
            ...(probeResult.init.version ? { version: probeResult.init.version } : {}),
            models,
            modelDescriptors,
            modes: [...CLAUDE_MODES],
            reasoningLevels,
            commands,
            auth,
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (signal?.aborted) {
            return buildClaudeModelDescriptors([], instance.models);
        }
        const probeResult = await this.runControlProbe(instance, {
            includeUsage: false,
            signal,
        });
        if (!probeResult.ok) {
            return buildClaudeModelDescriptors([], instance.models);
        }
        return buildClaudeModelDescriptors(probeResult.init.models, instance.models);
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

        const env = buildChildEnv(this.baseEnv, instance);
        const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
        if (isCustomAnthropicBaseUrl(baseUrl)) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "Custom API endpoint does not report Claude subscription quota.",
            };
        }

        const probeResult = await this.runControlProbe(instance, {
            includeUsage: true,
            signal,
        });

        if (!probeResult.ok) {
            if (isRateLimitErrorMessage(probeResult.error)) {
                return {
                    checkedAt,
                    windows: [],
                    source: "active_probe",
                    message: probeResult.error,
                };
            }
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                message: probeResult.error,
            };
        }

        const usageResponse = probeResult.usageResponse;
        if (!usageResponse) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "Claude CLI did not return a usage response.",
            };
        }

        if (!usageResponse.ok) {
            if (isRateLimitErrorMessage(usageResponse.error)) {
                return {
                    checkedAt,
                    windows: [],
                    source: "active_probe",
                    message: usageResponse.error,
                };
            }
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: usageResponse.error || "Claude CLI rejected get_usage request.",
            };
        }

        return parseClaudeGetUsagePayload(
            usageResponse.payload,
            checkedAt,
            probeResult.init.account?.email,
        );
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        const command = instance.command ?? "claude";
        const env = buildChildEnv(this.baseEnv, instance);
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const effectiveExecutionMode = resolveEffectiveExecutionMode(context);
        const effectiveMcpBridge = resolveEffectiveMcpBridge(context, effectiveExecutionMode);
        const approvalProfile = resolveEffectiveApprovalProfile(instance, context);
        const model = context.thread.model ?? instance.model;
        const reasoningEffort =
            context.reasoningEffort ??
            context.thread.reasoningEffort ??
            instance.defaultReasoningEffort;
        const appendSystemPrompt = buildClaudeSystemContext(
            context,
            effectiveExecutionMode,
            effectiveMcpBridge,
        );

        let mcpHandle: McpConfigHandle | undefined;
        let processHandle: WarmClaudeProcessHandle | undefined;

        try {
            context.emit({ type: "startup_phase", phase: "preparing_claude" });

            const [managedMcpConfig, userPayload] = await Promise.all([
                this.checkManagedMcpConfig(),
                prepareClaudeUserPayload(context.inputText, context.attachments),
            ]);

            if (context.signal.aborted) {
                return { status: "aborted" };
            }

            const fingerprint = JSON.stringify({
                instanceId: instance.id,
                command,
                cwd: cwd || "",
                effectiveExecutionMode,
                approvalProfile,
                model: model ?? null,
                reasoningEffort: reasoningEffort ?? null,
                mcpUrl: effectiveMcpBridge?.endpointUrl ?? null,
                mcpToken: effectiveMcpBridge?.bearerToken ?? null,
                mcpServerName: effectiveMcpBridge?.serverName ?? null,
                mcpExposureMode: effectiveMcpBridge?.exposureMode ?? null,
                mcpHeaders: normalizeFingerprintHeaders(effectiveMcpBridge?.headers),
                appendSystemPrompt: appendSystemPrompt ?? null,
                strictKeepWebSearch:
                    effectiveExecutionMode === "devshell-strict"
                        ? context.strictKeepWebSearch !== false
                        : null,
                managedMcpConfig:
                    effectiveExecutionMode === "devshell-strict" ? managedMcpConfig : null,
                instanceArgs: instance.args ?? null,
            });

            const warmCandidate = this.warmPool.take(context.thread.id, fingerprint);
            if (warmCandidate) {
                const expectedSessionId =
                    context.thread.externalSessionId ?? warmCandidate.sessionId;
                if (warmCandidate.isAlive() && warmCandidate.sessionId === expectedSessionId) {
                    processHandle = warmCandidate;
                } else {
                    await warmCandidate.close();
                }
            }

            if (!processHandle) {
                if (effectiveMcpBridge) {
                    mcpHandle = await createTempMcpConfig(this.tempDir, effectiveMcpBridge);
                }

                if (context.signal.aborted) {
                    if (mcpHandle) {
                        await rm(mcpHandle.dirPath, { recursive: true, force: true }).catch(() => {
                            // Best-effort cleanup of temp MCP config directory.
                        });
                        mcpHandle = undefined;
                    }
                    return { status: "aborted" };
                }

                const args = this.buildArgs(
                    instance,
                    context,
                    managedMcpConfig,
                    mcpHandle?.filePath,
                    appendSystemPrompt,
                );
                context.emit({ type: "startup_phase", phase: "spawning_claude" });

                const child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });

                processHandle = new WarmClaudeProcessHandle(
                    child,
                    this.abortGraceMs,
                    mcpHandle,
                    context.thread.externalSessionId,
                    model,
                );
                mcpHandle = undefined;
            }

            return await this.executeChildTurn(
                processHandle,
                instance,
                context,
                userPayload,
                fingerprint,
                effectiveExecutionMode,
                approvalProfile,
                effectiveMcpBridge,
            );
        } catch (error) {
            if (mcpHandle) {
                await rm(mcpHandle.dirPath, { recursive: true, force: true }).catch(() => {
                    // Best-effort cleanup of temp MCP config directory.
                });
            }
            if (processHandle) {
                await processHandle.close();
            }
            if (context.signal.aborted) {
                return { status: "aborted" };
            }
            return {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        if (!active || active.aborted || active.exited || active.stdinClosed) {
            return false;
        }
        const stdin = active.child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) {
            return false;
        }
        try {
            active.pendingSteers += 1;
            stdin.write(formatClaudeUserMessage(message));
            return true;
        } catch {
            active.pendingSteers = Math.max(0, active.pendingSteers - 1);
            return false;
        }
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (active) {
            active.abort();
        }
        await this.warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) {
            active.abort();
        }
        await this.warmPool.disposeAll();
    }

    private async runControlProbe(
        instance: DriverInstanceConfig,
        options: {
            readonly includeUsage: boolean;
            readonly signal?: AbortSignal;
        },
    ): Promise<ClaudeControlProbeResult> {
        if (options.signal?.aborted) {
            return { ok: false, installed: true, error: "Probe aborted" };
        }

        const command = instance.command ?? "claude";
        const managedMcpConfig = await this.checkManagedMcpConfig();
        const env = buildProbeEnv(this.baseEnv, instance);
        const args: string[] = [
            "--print",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--settings",
            '{"disableAllHooks":true}',
            "--mcp-config",
            '{"mcpServers":{}}',
        ];
        if (!managedMcpConfig) {
            args.push("--strict-mcp-config");
        }

        return new Promise<ClaudeControlProbeResult>((resolve) => {
            let settled = false;
            let child: ManagedChildProcess;
            let stdoutBuffer = "";
            let stderrBuffer = "";
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let initData: ClaudeInitializeProbeData | undefined;
            const initRequestId = "probe-init-1";
            const usageRequestId = "probe-usage-1";

            const cleanupAndResolve = (result: ClaudeControlProbeResult): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                if (child) {
                    terminateChildProcess(child, this.abortGraceMs);
                }
                resolve(result);
            };

            const onAbort = (): void => {
                cleanupAndResolve({ ok: false, installed: true, error: "Probe aborted" });
            };

            const timer = setTimeout(() => {
                cleanupAndResolve({
                    ok: false,
                    installed: true,
                    error: `Claude initialize probe timed out after ${this.probeTimeoutMs}ms`,
                });
            }, this.probeTimeoutMs);
            timer.unref?.();

            try {
                child = this.spawner(command, args, {
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
            } catch (error) {
                const errCode = (error as NodeJS.ErrnoException).code;
                cleanupAndResolve({
                    ok: false,
                    installed: errCode !== "ENOENT",
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            if (!child.stdin || !child.stdout) {
                cleanupAndResolve({
                    ok: false,
                    installed: true,
                    error: "Claude probe stdio streams are unavailable",
                });
                return;
            }

            options.signal?.addEventListener("abort", onAbort, { once: true });
            if (options.signal?.aborted) {
                onAbort();
                return;
            }

            const handleLine = (line: string): void => {
                if (settled) return;
                const parsed = parseClaudeStreamLine(line);
                if (!parsed || parsed.kind !== "control_response") return;

                if (parsed.requestId === initRequestId) {
                    if (parsed.subtype === "error") {
                        cleanupAndResolve({
                            ok: false,
                            installed: true,
                            error: parsed.error ?? "Claude initialize request failed",
                        });
                        return;
                    }

                    initData = parseClaudeInitializeResponse(parsed.response ?? {});
                    if (!options.includeUsage) {
                        cleanupAndResolve({ ok: true, init: initData });
                        return;
                    }

                    const stdin = child.stdin;
                    if (!stdin || stdin.destroyed || !stdin.writable) {
                        cleanupAndResolve({
                            ok: true,
                            init: initData,
                            usageResponse: {
                                ok: false,
                                error: "Claude stdin closed before get_usage",
                            },
                        });
                        return;
                    }
                    try {
                        stdin.write(
                            formatClaudeControlRequest(usageRequestId, {
                                subtype: "get_usage",
                                skipBehaviors: true,
                            }),
                        );
                    } catch (error) {
                        cleanupAndResolve({
                            ok: true,
                            init: initData,
                            usageResponse: {
                                ok: false,
                                error: error instanceof Error ? error.message : String(error),
                            },
                        });
                    }
                    return;
                }

                if (parsed.requestId === usageRequestId && initData) {
                    if (parsed.subtype === "error") {
                        cleanupAndResolve({
                            ok: true,
                            init: initData,
                            usageResponse: {
                                ok: false,
                                error: parsed.error ?? "get_usage failed",
                            },
                        });
                    } else {
                        cleanupAndResolve({
                            ok: true,
                            init: initData,
                            usageResponse: {
                                ok: true,
                                payload: parsed.response ?? {},
                            },
                        });
                    }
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
                    handleLine(line);
                    if (settled) return;
                    idx = stdoutBuffer.indexOf("\n");
                }
                if (flush && stdoutBuffer.trim() && !settled) {
                    const rem = stdoutBuffer;
                    stdoutBuffer = "";
                    handleLine(rem);
                }
            };

            child.stdout.on("data", (chunk: Buffer | string) => {
                stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
                drainStdout(false);
            });

            child.stdout.on("error", (error) => {
                cleanupAndResolve({
                    ok: false,
                    installed: true,
                    error: error.message,
                });
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 8_192) {
                    stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
                }
            });

            child.stdin.on("error", () => {
                // Handled via close/error events.
            });

            child.once("error", (error) => {
                const errCode = (error as NodeJS.ErrnoException).code;
                cleanupAndResolve({
                    ok: false,
                    installed: errCode !== "ENOENT",
                    error: error.message,
                });
            });

            child.once("close", (code, sig) => {
                if (stderrBuffer.length < 8_192) {
                    stderrBuffer += stderrDecoder.end();
                }
                drainStdout(true);
                if (settled) return;
                const detail =
                    stderrBuffer.trim() ||
                    (sig
                        ? `Claude probe terminated by signal ${sig}`
                        : `Claude probe exited with code ${code ?? -1}`);
                cleanupAndResolve({
                    ok: false,
                    installed: true,
                    error: detail,
                });
            });

            try {
                child.stdin.write(
                    formatClaudeControlRequest(initRequestId, { subtype: "initialize" }),
                );
            } catch (error) {
                cleanupAndResolve({
                    ok: false,
                    installed: true,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        });
    }

    private buildArgs(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        managedMcpConfig: boolean,
        mcpConfigPath?: string,
        appendSystemPrompt?: string,
    ): string[] {
        const args: string[] = [
            "--print",
            "--verbose",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
        ];

        const executionMode: ExecutionMode = resolveEffectiveExecutionMode(context);

        if (!hasCliFlag(instance.args, "--permission-prompt-tool")) {
            args.push("--permission-prompt-tool", "stdio");
        }

        if (!hasCliFlag(instance.args, "--permission-mode")) {
            const approvalProfile = resolveEffectiveApprovalProfile(instance, context);
            const permissionMode = mapApprovalProfileToClaudePermissionMode(
                approvalProfile,
                executionMode,
            );
            if (permissionMode) {
                args.push("--permission-mode", permissionMode);
                if (
                    permissionMode === "bypassPermissions" &&
                    !hasCliFlag(instance.args, "--allow-dangerously-skip-permissions")
                ) {
                    args.push("--allow-dangerously-skip-permissions");
                }
            }
        }

        if (!hasCliFlag(instance.args, "--effort")) {
            const reasoningEffort =
                context.reasoningEffort ??
                context.thread.reasoningEffort ??
                instance.defaultReasoningEffort;
            const mappedEffort = mapReasoningEffortToClaudeEffort(reasoningEffort);
            if (mappedEffort) {
                args.push("--effort", mappedEffort);
            }
        }

        if (!hasCliFlag(instance.args, "--append-system-prompt")) {
            const effectiveMcpBridge = resolveEffectiveMcpBridge(context, executionMode);
            const appendPrompt =
                appendSystemPrompt ??
                buildClaudeSystemContext(context, executionMode, effectiveMcpBridge);
            if (appendPrompt) {
                args.push("--append-system-prompt", appendPrompt);
            }
        }

        if (context.thread.externalSessionId) {
            args.push("--resume", context.thread.externalSessionId);
        }

        const model = context.thread.model ?? instance.model;
        if (model) {
            args.push("--model", model);
        }

        if (mcpConfigPath) {
            args.push("--mcp-config", mcpConfigPath);
        }

        if (executionMode === "devshell-strict") {
            if (!hasCliFlag(instance.args, "--tools")) {
                args.push("--tools", buildClaudeStrictToolsWhitelist(context.strictKeepWebSearch));
            }
            if (!managedMcpConfig && !hasCliFlag(instance.args, "--strict-mcp-config")) {
                args.push("--strict-mcp-config");
            }
        }

        if (instance.args && instance.args.length > 0) {
            args.push(...instance.args);
        }

        return args;
    }

    private executeChildTurn(
        handle: WarmClaudeProcessHandle,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        userPayload: { text: string; images: readonly ClaudeUserImageBlock[] },
        fingerprint: string,
        effectiveExecutionMode: ExecutionMode,
        approvalProfile: ApprovalProfile,
        effectiveMcpBridge?: DriverMcpInjection,
    ): Promise<DriverTurnResult> {
        return new Promise<DriverTurnResult>((resolve) => {
            const child = handle.child;
            let externalSessionId = context.thread.externalSessionId ?? handle.sessionId;
            let activeModel = context.thread.model ?? handle.activeModel ?? instance.model;
            let assistantText = "";
            let tokenUsage: TokenUsage | undefined;
            let currentStepUsage: TokenUsage | undefined;
            let resultError: string | undefined;
            let spawnError: Error | undefined;
            let receivedResult = false;
            let assistantSeq = 0;
            let thinkingSeq = 0;
            let currentAssistantItemId: string | undefined;
            let currentThinkingItemId: string | undefined;
            let streamedTextInCurrentMessage = false;
            let streamedThinkingInCurrentMessage = false;
            const interruptRequestId = `interrupt-${context.turnId}`;

            const emittedToolCalls = new Set<string>();
            const toolStartTimes = new Map<string, number>();
            const emittedToolProgressText = new Map<string, string>();
            let planSteps: ThreadPlanStep[] = [];
            let nextTaskSeq = 1;
            const pendingTaskCreateIds = new Map<string, string>();
            const observedRateLimitWindows = new Map<string, UsageQuotaWindow>();
            const pendingControlRequests = new Set<Promise<void>>();
            const approvalController = new AbortController();

            const syncNextTaskSeq = (id: string): void => {
                const numeric = Number.parseInt(id.replace(/^#/u, ""), 10);
                if (Number.isFinite(numeric) && numeric >= nextTaskSeq) {
                    nextTaskSeq = numeric + 1;
                }
            };

            const applyPlanToolUse = (block: ClaudeAssistantToolUse): void => {
                const baseName = normalizeClaudePlanToolBaseName(block.name);
                if (
                    baseName === "todowrite" ||
                    baseName === "todo_write" ||
                    baseName === "plan_update" ||
                    baseName === "update_plan" ||
                    baseName === "update_steps"
                ) {
                    const parsedSteps = parseClaudeTodoList(block.input);
                    if (parsedSteps === undefined) return;
                    planSteps = parsedSteps;
                    for (const step of planSteps) {
                        syncNextTaskSeq(step.id);
                    }
                    context.emit({
                        type: "plan_updated",
                        steps: [...planSteps],
                    });
                    return;
                }

                if (baseName === "taskcreate" || baseName === "task_create") {
                    if (!isRecord(block.input)) return;
                    const title =
                        asString(block.input.subject)?.trim() ||
                        asString(block.input.title)?.trim() ||
                        asString(block.input.content)?.trim() ||
                        asString(block.input.description)?.trim();
                    if (!title) return;
                    const rawId =
                        asString(block.input.id)?.trim() ??
                        asString(block.input.taskId)?.trim() ??
                        asString(block.input.task_id)?.trim() ??
                        (typeof block.input.id === "number" ? String(block.input.id) : undefined);
                    const stepId = rawId || String(nextTaskSeq++);
                    syncNextTaskSeq(stepId);
                    const status = normalizeClaudePlanStepStatus(block.input.status ?? "pending");
                    const description = asString(block.input.description)?.trim();
                    const activeForm = asString(block.input.activeForm)?.trim();
                    const detail =
                        asString(block.input.detail)?.trim() ||
                        (description && description !== title ? description : undefined) ||
                        (status === "in_progress" && activeForm && activeForm !== title
                            ? activeForm
                            : undefined);
                    const nextStep: ThreadPlanStep = {
                        id: stepId,
                        title,
                        status,
                        ...(detail ? { detail } : {}),
                    };
                    const existingIdx = planSteps.findIndex((s) => s.id === stepId);
                    if (existingIdx >= 0) {
                        planSteps[existingIdx] = nextStep;
                    } else {
                        planSteps.push(nextStep);
                    }
                    pendingTaskCreateIds.set(block.id, stepId);
                    context.emit({
                        type: "plan_updated",
                        steps: [...planSteps],
                    });
                    return;
                }

                if (baseName === "taskupdate" || baseName === "task_update") {
                    if (!isRecord(block.input)) return;
                    const rawTaskId =
                        asString(block.input.taskId)?.trim() ??
                        asString(block.input.task_id)?.trim() ??
                        asString(block.input.id)?.trim() ??
                        (typeof block.input.taskId === "number"
                            ? String(block.input.taskId)
                            : typeof block.input.id === "number"
                              ? String(block.input.id)
                              : undefined);
                    if (!rawTaskId) return;
                    const normalizedTaskId = rawTaskId.replace(/^#/u, "");
                    const rawStatus = asString(block.input.status)?.trim().toLowerCase();

                    const existingIdx = planSteps.findIndex(
                        (s) =>
                            s.id === rawTaskId ||
                            s.id === normalizedTaskId ||
                            s.id.replace(/^#/u, "") === normalizedTaskId,
                    );

                    if (
                        rawStatus === "deleted" ||
                        rawStatus === "delete" ||
                        rawStatus === "removed"
                    ) {
                        if (existingIdx >= 0) {
                            planSteps = planSteps.filter((_, idx) => idx !== existingIdx);
                            context.emit({
                                type: "plan_updated",
                                steps: [...planSteps],
                            });
                        }
                        return;
                    }

                    const updatedTitle =
                        asString(block.input.subject)?.trim() ||
                        asString(block.input.title)?.trim() ||
                        asString(block.input.content)?.trim();
                    const updatedStatus =
                        block.input.status !== undefined
                            ? normalizeClaudePlanStepStatus(block.input.status)
                            : undefined;
                    const updatedDesc = asString(block.input.description)?.trim();
                    const updatedActiveForm = asString(block.input.activeForm)?.trim();
                    const explicitDetail =
                        asString(block.input.detail)?.trim() ||
                        (updatedDesc && updatedDesc !== updatedTitle ? updatedDesc : undefined) ||
                        (updatedStatus === "in_progress" &&
                        updatedActiveForm &&
                        updatedActiveForm !== updatedTitle
                            ? updatedActiveForm
                            : undefined);

                    if (existingIdx >= 0) {
                        const prev = planSteps[existingIdx];
                        const nextTitle = updatedTitle || prev.title;
                        const nextStatus = updatedStatus ?? prev.status;
                        const nextDetail =
                            explicitDetail ??
                            (nextStatus === "in_progress" &&
                            updatedActiveForm &&
                            updatedActiveForm !== nextTitle
                                ? updatedActiveForm
                                : prev.detail);
                        planSteps[existingIdx] = {
                            id: prev.id,
                            title: nextTitle,
                            status: nextStatus,
                            ...(nextDetail ? { detail: nextDetail } : {}),
                        };
                    } else {
                        syncNextTaskSeq(normalizedTaskId);
                        const title = updatedTitle || `Task ${normalizedTaskId}`;
                        const status = updatedStatus ?? "pending";
                        planSteps.push({
                            id: normalizedTaskId,
                            title,
                            status,
                            ...(explicitDetail ? { detail: explicitDetail } : {}),
                        });
                    }

                    context.emit({
                        type: "plan_updated",
                        steps: [...planSteps],
                    });
                }
            };

            const writeStdinSafely = (payload: string): boolean => {
                const stdin = child.stdin;
                if (!stdin || stdin.destroyed || !stdin.writable || activeTurn.stdinClosed) {
                    return false;
                }
                try {
                    stdin.write(payload);
                    return true;
                } catch {
                    return false;
                }
            };

            const endStdinSafely = (): void => {
                activeTurn.stdinClosed = true;
                const stdin = child.stdin;
                if (stdin && !stdin.destroyed && stdin.writable) {
                    try {
                        stdin.end();
                    } catch {
                        // Ignore closed pipe errors.
                    }
                }
            };

            const escalateToSignals = (): void => {
                if (activeTurn.exited || handle.hasExited) return;
                try {
                    child.kill("SIGINT");
                } catch {
                    // Ignore if already exited.
                }
                activeTurn.escalationTimer = setTimeout(() => {
                    if (!activeTurn.exited && !handle.hasExited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                activeTurn.escalationTimer.unref?.();
            };

            const activeTurn: ActiveClaudeTurn = {
                child,
                aborted: false,
                exited: false,
                stdinClosed: false,
                pendingSteers: 0,
                abort: () => {
                    if (activeTurn.aborted) return;
                    activeTurn.aborted = true;
                    if (!approvalController.signal.aborted) {
                        approvalController.abort(context.signal.reason);
                    }
                    if (activeTurn.exited || handle.hasExited) return;

                    const interruptSent = writeStdinSafely(
                        formatClaudeControlRequest(interruptRequestId, {
                            subtype: "interrupt",
                        }),
                    );

                    if (!interruptSent) {
                        escalateToSignals();
                        return;
                    }

                    activeTurn.killTimer = setTimeout(() => {
                        escalateToSignals();
                    }, this.abortGraceMs);
                    activeTurn.killTimer.unref?.();
                },
            };

            const threadId = context.thread.id;
            this.activeTurns.set(threadId, activeTurn);

            const onSignalAbort = (): void => {
                activeTurn.abort();
            };
            context.signal.addEventListener("abort", onSignalAbort, { once: true });

            let settled = false;

            const cleanupTurnState = (): void => {
                if (activeTurn.killTimer) {
                    clearTimeout(activeTurn.killTimer);
                    activeTurn.killTimer = undefined;
                }
                if (activeTurn.escalationTimer) {
                    clearTimeout(activeTurn.escalationTimer);
                    activeTurn.escalationTimer = undefined;
                }
                if (!approvalController.signal.aborted) {
                    approvalController.abort();
                }
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }
                handle.detachTurn();
            };

            const buildTurnResult = (
                code: number | null,
                signal: NodeJS.Signals | null,
            ): DriverTurnResult => {
                if (activeTurn.aborted || context.signal.aborted) {
                    return {
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    };
                }

                if (spawnError) {
                    return {
                        status: "failed",
                        error: spawnError.message,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    };
                }

                if (resultError) {
                    return {
                        status: "failed",
                        error: resultError,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    };
                }

                if (code !== null && code !== 0 && !receivedResult) {
                    const detail =
                        handle.lastStderr.trim() ||
                        (signal
                            ? `Claude process terminated by signal ${signal}`
                            : `Claude process exited with code ${code ?? -1}`);
                    return {
                        status: "failed",
                        error: detail,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    };
                }

                if (code === null && signal && !receivedResult) {
                    const detail =
                        handle.lastStderr.trim() || `Claude process terminated by signal ${signal}`;
                    return {
                        status: "failed",
                        error: detail,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    };
                }

                return {
                    status: "completed",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                };
            };

            const finalizeAndClose = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                activeTurn.exited = true;
                activeTurn.stdinClosed = true;
                cleanupTurnState();
                const result = buildTurnResult(code, signal);
                void handle.close().finally(() => {
                    resolve(result);
                });
            };

            const completeAndMaybePool = (): void => {
                if (settled) return;
                if (!activeTurn.aborted && activeTurn.pendingSteers > 0) {
                    return;
                }
                if (
                    !activeTurn.aborted &&
                    !context.signal.aborted &&
                    !resultError &&
                    !spawnError &&
                    handle.isAlive()
                ) {
                    settled = true;
                    cleanupTurnState();
                    this.warmPool.release(threadId, fingerprint, handle);
                    resolve({
                        status: "completed",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }
                finalizeAndClose(null, null);
            };

            const scheduleTurnCompletion = (): void => {
                if (pendingControlRequests.size === 0 || activeTurn.aborted || handle.hasExited) {
                    queueMicrotask(() => {
                        completeAndMaybePool();
                    });
                    return;
                }
                const controlsSettled = Promise.allSettled([...pendingControlRequests]);
                const abortRace = new Promise<void>((resolveAbort) => {
                    if (approvalController.signal.aborted) {
                        resolveAbort();
                        return;
                    }
                    approvalController.signal.addEventListener("abort", () => resolveAbort(), {
                        once: true,
                    });
                });
                void Promise.race([controlsSettled, abortRace]).then(() => {
                    completeAndMaybePool();
                });
            };

            const emitTokenUsage = (usage: TokenUsage): void => {
                context.emit({
                    type: "token_usage",
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    ...(usage.cachedTokens !== undefined
                        ? { cachedTokens: usage.cachedTokens }
                        : {}),
                });
            };

            const getAssistantItemId = (): string => {
                if (!currentAssistantItemId) {
                    assistantSeq += 1;
                    currentAssistantItemId = `${context.turnId}:assistant:${assistantSeq}`;
                }
                return currentAssistantItemId;
            };

            const getThinkingItemId = (): string => {
                if (!currentThinkingItemId) {
                    thinkingSeq += 1;
                    currentThinkingItemId = `${context.turnId}:thinking:${thinkingSeq}`;
                }
                return currentThinkingItemId;
            };

            const handleLine = (line: string): void => {
                const parsed = parseClaudeStreamLine(line, activeModel);
                if (!parsed) return;

                switch (parsed.kind) {
                    case "init": {
                        if (parsed.model) {
                            activeModel = parsed.model;
                            handle.activeModel = parsed.model;
                        }
                        if (parsed.sessionId) {
                            handle.sessionId = parsed.sessionId;
                            if (parsed.sessionId !== externalSessionId) {
                                externalSessionId = parsed.sessionId;
                                context.emit({
                                    type: "external_session",
                                    externalSessionId: parsed.sessionId,
                                });
                            }
                        }
                        if (parsed.slashCommands && parsed.slashCommands.length > 0) {
                            context.emit({
                                type: "available_commands",
                                commands: parsed.slashCommands,
                            });
                        }
                        break;
                    }
                    case "stream_delta": {
                        if (parsed.deltaType === "text") {
                            const isNewMessage = !currentAssistantItemId;
                            streamedTextInCurrentMessage = true;
                            assistantText = appendAssistantSegment(
                                assistantText,
                                parsed.delta,
                                isNewMessage,
                            );
                            context.emit({
                                type: "assistant_delta",
                                itemId: getAssistantItemId(),
                                delta: parsed.delta,
                            });
                        } else {
                            streamedThinkingInCurrentMessage = true;
                            context.emit({
                                type: "thinking_delta",
                                itemId: getThinkingItemId(),
                                delta: parsed.delta,
                            });
                        }
                        break;
                    }
                    case "stream_usage": {
                        if (parsed.phase === "message_start") {
                            currentStepUsage = parsed.usage;
                        } else {
                            const mergedInputTokens = parsed.hasInputTokens
                                ? parsed.usage.inputTokens
                                : (currentStepUsage?.inputTokens ?? parsed.usage.inputTokens);
                            const mergedCachedTokens = parsed.hasInputTokens
                                ? (parsed.usage.cachedTokens ?? currentStepUsage?.cachedTokens)
                                : currentStepUsage?.cachedTokens;
                            currentStepUsage = {
                                inputTokens: mergedInputTokens,
                                outputTokens: parsed.usage.outputTokens,
                                ...(mergedCachedTokens !== undefined
                                    ? { cachedTokens: mergedCachedTokens }
                                    : {}),
                            };
                        }
                        tokenUsage = currentStepUsage;
                        emitTokenUsage(currentStepUsage);
                        break;
                    }
                    case "assistant": {
                        for (const block of parsed.blocks) {
                            if (block.kind === "tool_use") {
                                if (!emittedToolCalls.has(block.id)) {
                                    emittedToolCalls.add(block.id);
                                    toolStartTimes.set(block.id, Date.now());
                                    const toolStart = formatClaudeToolStart(
                                        block,
                                        effectiveMcpBridge,
                                    );
                                    context.emit({
                                        type: "tool_start",
                                        callId: block.id,
                                        toolName: toolStart.toolName,
                                        source: toolStart.source,
                                        input: toolStart.input,
                                    });
                                    applyPlanToolUse(block);
                                }
                            } else if (block.kind === "thinking") {
                                if (!streamedThinkingInCurrentMessage && block.thinking) {
                                    context.emit({
                                        type: "thinking_delta",
                                        itemId: getThinkingItemId(),
                                        delta: block.thinking,
                                    });
                                }
                            } else if (block.kind === "text") {
                                if (!streamedTextInCurrentMessage && block.text) {
                                    const isNewMessage = !currentAssistantItemId;
                                    assistantText = appendAssistantSegment(
                                        assistantText,
                                        block.text,
                                        isNewMessage,
                                    );
                                    context.emit({
                                        type: "assistant_delta",
                                        itemId: getAssistantItemId(),
                                        delta: block.text,
                                    });
                                }
                            }
                        }
                        streamedTextInCurrentMessage = false;
                        streamedThinkingInCurrentMessage = false;
                        currentAssistantItemId = undefined;
                        currentThinkingItemId = undefined;
                        break;
                    }
                    case "tool_progress": {
                        const prev = emittedToolProgressText.get(parsed.toolUseId) ?? "";
                        let delta: string | undefined;
                        if (parsed.isCumulative) {
                            if (!prev) {
                                delta = parsed.chunk;
                                emittedToolProgressText.set(parsed.toolUseId, parsed.chunk);
                            } else if (parsed.chunk === prev || prev.startsWith(parsed.chunk)) {
                                delta = undefined;
                            } else if (parsed.chunk.startsWith(prev)) {
                                delta = parsed.chunk.slice(prev.length);
                                emittedToolProgressText.set(parsed.toolUseId, parsed.chunk);
                            } else {
                                delta = parsed.chunk;
                                emittedToolProgressText.set(parsed.toolUseId, prev + parsed.chunk);
                            }
                        } else {
                            delta = parsed.chunk;
                            emittedToolProgressText.set(parsed.toolUseId, prev + parsed.chunk);
                        }
                        if (delta) {
                            context.emit({
                                type: "tool_progress",
                                callId: parsed.toolUseId,
                                chunk: delta,
                            });
                        }
                        break;
                    }
                    case "user": {
                        for (const toolResult of parsed.toolResults) {
                            emittedToolProgressText.delete(toolResult.toolUseId);
                            const createdStepId = pendingTaskCreateIds.get(toolResult.toolUseId);
                            if (createdStepId !== undefined) {
                                pendingTaskCreateIds.delete(toolResult.toolUseId);
                                if (!toolResult.isError) {
                                    const canonicalId = extractCreatedTaskIdFromResult(
                                        toolResult.content,
                                    );
                                    if (canonicalId && canonicalId !== createdStepId) {
                                        const idx = planSteps.findIndex(
                                            (s) => s.id === createdStepId,
                                        );
                                        if (idx >= 0) {
                                            planSteps[idx] = {
                                                ...planSteps[idx],
                                                id: canonicalId,
                                            };
                                            syncNextTaskSeq(canonicalId);
                                            context.emit({
                                                type: "plan_updated",
                                                steps: [...planSteps],
                                            });
                                        }
                                    }
                                }
                            }
                            const startedAt = toolStartTimes.get(toolResult.toolUseId);
                            const durationMs =
                                startedAt !== undefined
                                    ? Math.max(0, Date.now() - startedAt)
                                    : undefined;
                            toolStartTimes.delete(toolResult.toolUseId);

                            if (toolResult.isError) {
                                context.emit({
                                    type: "tool_end",
                                    callId: toolResult.toolUseId,
                                    error: toolResult.content || "Tool execution failed",
                                    durationMs,
                                });
                            } else {
                                context.emit({
                                    type: "tool_end",
                                    callId: toolResult.toolUseId,
                                    output: toolResult.content,
                                    durationMs,
                                });
                            }
                        }
                        break;
                    }
                    case "rate_limit_event": {
                        observedRateLimitWindows.set(parsed.window.id, parsed.window);
                        context.emit({
                            type: "rate_limit_update",
                            limits: {
                                checkedAt: new Date().toISOString(),
                                windows: [...observedRateLimitWindows.values()],
                                source: "passive_stream",
                                ...(parsed.status && parsed.status !== "allowed"
                                    ? { message: `Rate limit status: ${parsed.status}` }
                                    : {}),
                            },
                        });
                        break;
                    }
                    case "control_response": {
                        if (parsed.requestId === interruptRequestId && activeTurn.aborted) {
                            endStdinSafely();
                        }
                        break;
                    }
                    case "result": {
                        receivedResult = true;
                        if (parsed.sessionId) {
                            handle.sessionId = parsed.sessionId;
                            if (parsed.sessionId !== externalSessionId) {
                                externalSessionId = parsed.sessionId;
                                context.emit({
                                    type: "external_session",
                                    externalSessionId: parsed.sessionId,
                                });
                            }
                        }
                        if (parsed.contextWindow !== undefined) {
                            context.emit({
                                type: "driver_metadata_discovered",
                                contextWindow: parsed.contextWindow,
                            });
                        }
                        if (parsed.usage) {
                            tokenUsage = parsed.usage;
                            emitTokenUsage(parsed.usage);
                        }
                        if (parsed.isError) {
                            resultError = parsed.errorMessage ?? "Claude turn failed";
                        } else if (!assistantText && parsed.resultText) {
                            assistantText = parsed.resultText;
                            context.emit({
                                type: "assistant_delta",
                                itemId: getAssistantItemId(),
                                delta: parsed.resultText,
                            });
                        }

                        if (!activeTurn.aborted && activeTurn.pendingSteers > 0) {
                            activeTurn.pendingSteers -= 1;
                            streamedTextInCurrentMessage = false;
                            streamedThinkingInCurrentMessage = false;
                            currentAssistantItemId = undefined;
                            currentThinkingItemId = undefined;
                        } else if (activeTurn.aborted) {
                            endStdinSafely();
                            finalizeAndClose(null, null);
                        } else {
                            scheduleTurnCompletion();
                        }
                        break;
                    }
                    case "control_request": {
                        if (
                            activeTurn.aborted ||
                            activeTurn.exited ||
                            handle.hasExited ||
                            approvalController.signal.aborted
                        ) {
                            break;
                        }

                        // 1. In devshell-strict, immediately deny disallowed local FS/shell built-ins.
                        if (
                            effectiveExecutionMode === "devshell-strict" &&
                            CLAUDE_STRICT_DISALLOWED_BUILTINS.has(parsed.toolName)
                        ) {
                            writeStdinSafely(
                                formatClaudeControlResponse(
                                    parsed.requestId,
                                    "deny",
                                    parsed.input,
                                    undefined,
                                    CLAUDE_STRICT_BUILTIN_DENY_MESSAGE,
                                ),
                            );
                            break;
                        }

                        // 2. Route AskUserQuestion through interactive requestUserInput.
                        if (parsed.toolName === "AskUserQuestion") {
                            if (!context.requestUserInput) {
                                writeStdinSafely(
                                    formatClaudeControlResponse(
                                        parsed.requestId,
                                        "deny",
                                        parsed.input,
                                        undefined,
                                        CLAUDE_ASK_USER_CANCELLED_MESSAGE,
                                    ),
                                );
                                break;
                            }
                            const askUserInput = context.requestUserInput;
                            const askPromise = (async () => {
                                const questions = parseAskUserQuestions(
                                    parsed.input,
                                    parsed.summary,
                                );
                                const answers: Record<string, string> = {};
                                let cancelled = false;

                                for (const q of questions) {
                                    if (
                                        activeTurn.aborted ||
                                        activeTurn.exited ||
                                        handle.hasExited ||
                                        approvalController.signal.aborted
                                    ) {
                                        return;
                                    }
                                    try {
                                        const response = await askUserInput({
                                            prompt: q.question,
                                            ...(q.header ? { header: q.header } : {}),
                                            source: "driver",
                                            ...(q.options ? { options: q.options } : {}),
                                            ...(q.multiSelect !== undefined
                                                ? { multiSelect: q.multiSelect }
                                                : {}),
                                            allowFreeText: true,
                                        });
                                        if (response.cancelled) {
                                            cancelled = true;
                                            break;
                                        }
                                        answers[q.question] = formatUserInputAnswer(
                                            response,
                                            q.optionIdToLabel,
                                        );
                                    } catch {
                                        cancelled = true;
                                        break;
                                    }
                                }

                                if (
                                    activeTurn.aborted ||
                                    activeTurn.exited ||
                                    handle.hasExited ||
                                    approvalController.signal.aborted
                                ) {
                                    return;
                                }

                                if (cancelled) {
                                    writeStdinSafely(
                                        formatClaudeControlResponse(
                                            parsed.requestId,
                                            "deny",
                                            parsed.input,
                                            undefined,
                                            CLAUDE_ASK_USER_CANCELLED_MESSAGE,
                                        ),
                                    );
                                    return;
                                }

                                const baseInput = isRecord(parsed.input) ? parsed.input : {};
                                const updatedInput = toJsonValue({
                                    ...baseInput,
                                    answers,
                                });
                                writeStdinSafely(
                                    formatClaudeControlResponse(
                                        parsed.requestId,
                                        "approve",
                                        updatedInput,
                                    ),
                                );
                            })();
                            pendingControlRequests.add(askPromise);
                            void askPromise.finally(() => {
                                pendingControlRequests.delete(askPromise);
                            });
                            break;
                        }

                        // 3. Auto-allow DevShell Harness MCP calls at Claude's control_request layer
                        //    so ScopedMcpBridge performs the single authoritative Harness ACL & approval check.
                        if (isDevShellHarnessMcpTool(parsed.toolName, effectiveMcpBridge)) {
                            writeStdinSafely(
                                formatClaudeControlResponse(
                                    parsed.requestId,
                                    "approve",
                                    parsed.input,
                                ),
                            );
                            break;
                        }

                        // 4. In full-auto, auto-allow permitted strict helper tools without prompting.
                        if (
                            approvalProfile === "full-auto" &&
                            isAllowedStrictHelperTool(
                                parsed.toolName,
                                effectiveExecutionMode,
                                context.strictKeepWebSearch,
                            )
                        ) {
                            writeStdinSafely(
                                formatClaudeControlResponse(
                                    parsed.requestId,
                                    "approve",
                                    parsed.input,
                                ),
                            );
                            break;
                        }

                        // 5. All other tool permission requests delegate to Harness requestApproval.
                        const controlPromise = (async () => {
                            let decision: ApprovalDecision = "deny";
                            try {
                                decision = await context.requestApproval({
                                    source: "driver",
                                    toolName: parsed.toolName,
                                    summary: parsed.summary,
                                    input: parsed.input,
                                    signal: approvalController.signal,
                                });
                            } catch {
                                decision = "deny";
                            }
                            if (
                                activeTurn.aborted ||
                                activeTurn.exited ||
                                handle.hasExited ||
                                approvalController.signal.aborted
                            ) {
                                return;
                            }
                            writeStdinSafely(
                                formatClaudeControlResponse(
                                    parsed.requestId,
                                    decision,
                                    parsed.input,
                                    parsed.permissionSuggestions,
                                ),
                            );
                        })();
                        pendingControlRequests.add(controlPromise);
                        void controlPromise.finally(() => {
                            pendingControlRequests.delete(controlPromise);
                        });
                        break;
                    }
                }
            };

            handle.attachTurn(handleLine, (code, signal, error) => {
                if (error) {
                    spawnError = error;
                }
                finalizeAndClose(code, signal);
            });

            // Re-check abort right after attaching listeners so a pre-spawn race never leaks.
            if (context.signal.aborted) {
                activeTurn.abort();
                finalizeAndClose(null, null);
                return;
            }

            if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                try {
                    child.stdin.write(
                        formatClaudeUserMessage(userPayload.text, userPayload.images),
                    );
                } catch (error) {
                    spawnError = error instanceof Error ? error : new Error(String(error));
                    finalizeAndClose(null, null);
                }
            } else {
                spawnError = new Error("Claude child process stdin is not writable");
                finalizeAndClose(null, null);
            }
        });
    }
}
