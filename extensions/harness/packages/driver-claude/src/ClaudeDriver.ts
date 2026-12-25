import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asString,
    defaultProcessSpawner,
    isRecord,
    probeCliBinary,
    stripAmbientCredentials,
    terminateChildProcess,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    formatClaudeControlResponse,
    formatClaudeUserMessage,
    parseClaudeStreamLine,
    type ClaudeUserImageBlock,
} from "./StreamJson.js";

export const CLAUDE_STRICT_DISALLOWED_TOOLS =
    "Bash,Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,NotebookRead,LS,WebFetch,WebSearch,Task,Agent";

export const CLAUDE_MODES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

export const CLAUDE_REASONING_LEVELS: readonly ReasoningEffort[] = ["low", "medium", "high", "max"];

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
}

interface ActiveClaudeTurn {
    child: ManagedChildProcess;
    aborted: boolean;
    exited: boolean;
    killTimer?: ReturnType<typeof setTimeout>;
    abort: () => void;
}

interface McpConfigHandle {
    dirPath: string;
    filePath: string;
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

function buildMcpConfigPayload(mcpBridge: DriverMcpInjection): Record<string, unknown> {
    const headers: Record<string, string> = {};
    if (mcpBridge.headers) {
        for (const [key, value] of Object.entries(mcpBridge.headers)) {
            if (key.toLowerCase() !== "authorization") {
                headers[key] = value;
            }
        }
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
    await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
    return { dirPath, filePath };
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

function mapApprovalProfileToClaudePermissionMode(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): string {
    switch (profile) {
        case "plan":
            return "plan";
        case "supervised":
            return "default";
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
        case "max":
            return effort;
        case "xhigh":
            return "high";
        case "none":
        case undefined:
            return undefined;
    }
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

interface ParsedClaudeSettings {
    readonly baseUrl?: string;
    readonly replaceBuiltInOptions: boolean;
    readonly pickerModels: readonly ModelDescriptor[];
    readonly envFallbackModels: readonly ModelDescriptor[];
}

function resolveClaudeConfigDir(
    instance: DriverInstanceConfig,
    baseEnv: Readonly<Record<string, string | undefined>>,
): string {
    return (
        instance.extraEnv?.CLAUDE_CONFIG_DIR ??
        baseEnv.CLAUDE_CONFIG_DIR ??
        join(homedir(), ".claude")
    );
}

async function readClaudeSettings(
    instance: DriverInstanceConfig,
    baseEnv: Readonly<Record<string, string | undefined>>,
): Promise<ParsedClaudeSettings | undefined> {
    const configDir = resolveClaudeConfigDir(instance, baseEnv);
    const settingsPath = join(configDir, "settings.json");

    let rawText: string;
    try {
        rawText = await readFile(settingsPath, "utf8");
    } catch {
        return undefined;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        return undefined;
    }
    if (!isRecord(parsed)) return undefined;

    const envObj = isRecord(parsed.env) ? parsed.env : undefined;
    const baseUrl = envObj ? asString(envObj.ANTHROPIC_BASE_URL)?.trim() || undefined : undefined;

    const pickerObj = isRecord(parsed.modelPicker) ? parsed.modelPicker : undefined;
    const replaceBuiltInOptions = pickerObj
        ? (asBoolean(pickerObj.replaceBuiltInOptions) ?? false)
        : false;

    const pickerModels: ModelDescriptor[] = [];
    const seenPicker = new Set<string>();
    if (pickerObj && Array.isArray(pickerObj.options)) {
        for (const entry of pickerObj.options) {
            if (!isRecord(entry)) continue;
            const modelId = asString(entry.model)?.trim();
            if (!modelId || seenPicker.has(modelId)) continue;
            seenPicker.add(modelId);
            const label = asString(entry.label)?.trim() || undefined;
            const description = asString(entry.description)?.trim() || undefined;
            pickerModels.push({
                id: modelId,
                ...(label ? { label } : {}),
                ...(description ? { description } : {}),
                contextWindow: inferClaudeContextWindow(modelId, description, label),
                reasoningLevels: CLAUDE_REASONING_LEVELS,
                supportsVision: true,
            });
        }
    }

    const envFallbackModels: ModelDescriptor[] = [];
    const seenEnv = new Set<string>();
    if (envObj) {
        const tiers = ["SONNET", "OPUS", "HAIKU", "FABLE"] as const;
        for (const tier of tiers) {
            const modelId = asString(envObj[`ANTHROPIC_DEFAULT_${tier}_MODEL`])?.trim();
            if (!modelId || seenEnv.has(modelId)) continue;
            seenEnv.add(modelId);
            const label = asString(envObj[`ANTHROPIC_DEFAULT_${tier}_MODEL_NAME`])?.trim();
            envFallbackModels.push({
                id: modelId,
                ...(label ? { label } : {}),
                contextWindow: inferClaudeContextWindow(modelId, undefined, label),
                reasoningLevels: CLAUDE_REASONING_LEVELS,
                supportsVision: true,
            });
        }
    }

    return {
        baseUrl,
        replaceBuiltInOptions,
        pickerModels,
        envFallbackModels,
    };
}

function buildClaudeModelDescriptors(
    configuredModels?: readonly string[],
    settings?: ParsedClaudeSettings,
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

    const hasPickerOptions = settings !== undefined && settings.pickerModels.length > 0;
    if (settings?.replaceBuiltInOptions && hasPickerOptions) {
        appendUnique(settings.pickerModels);
    } else if (hasPickerOptions) {
        appendUnique(settings.pickerModels);
        appendUnique(CLAUDE_DEFAULT_MODEL_DESCRIPTORS);
    } else if (settings && settings.envFallbackModels.length > 0) {
        appendUnique(settings.envFallbackModels);
        if (!settings.replaceBuiltInOptions) {
            appendUnique(CLAUDE_DEFAULT_MODEL_DESCRIPTORS);
        }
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

export class ClaudeCodeDriver implements EngineDriver {
    readonly kind = "claude" as const;
    readonly capabilities: DriverCapabilities = CLAUDE_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly tempDir: string;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveClaudeTurn>();

    constructor(options: ClaudeDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.tempDir = options.tempDir ?? tmpdir();
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        const command = instance.command ?? "claude";
        const env = buildChildEnv(this.baseEnv, instance);
        const [health, settings] = await Promise.all([
            probeCliBinary(this.spawner, command, env, {
                timeoutMs: this.probeTimeoutMs,
                signal,
                models: instance.models,
            }),
            readClaudeSettings(instance, this.baseEnv),
        ]);

        const modelDescriptors = buildClaudeModelDescriptors(instance.models, settings);
        const baseUrl =
            instance.extraEnv?.ANTHROPIC_BASE_URL?.trim() || settings?.baseUrl || undefined;
        const customHost = isCustomAnthropicBaseUrl(baseUrl);
        const auth: DriverAuthStatus | undefined = health.available
            ? {
                  status: "authenticated",
                  label: customHost ? "Custom API endpoint" : "Claude CLI",
                  ...(baseUrl ? { endpoint: baseUrl } : {}),
              }
            : undefined;

        const models =
            settings?.replaceBuiltInOptions && settings.pickerModels.length > 0
                ? modelDescriptors.map((descriptor) => descriptor.id)
                : health.models;

        return {
            ...health,
            installed: health.available,
            status: health.available ? "ready" : "error",
            ...(models ? { models } : {}),
            modelDescriptors,
            modes: [...CLAUDE_MODES],
            reasoningLevels: [...CLAUDE_REASONING_LEVELS],
            commands: [...CLAUDE_DEFAULT_SLASH_COMMANDS],
            ...(auth ? { auth } : {}),
        };
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        _signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        const settings = await readClaudeSettings(instance, this.baseEnv);
        const baseUrl =
            instance.extraEnv?.ANTHROPIC_BASE_URL?.trim() || settings?.baseUrl || undefined;

        if (isCustomAnthropicBaseUrl(baseUrl)) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "Custom API endpoint does not report Claude subscription quota.",
            };
        }

        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            unsupported: true,
            message: "Claude CLI reports quota limits passively during active turns.",
        };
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
        let mcpHandle: McpConfigHandle | undefined;

        try {
            context.emit({ type: "startup_phase", phase: "preparing_claude" });

            if (context.mcpBridge) {
                mcpHandle = await createTempMcpConfig(this.tempDir, context.mcpBridge);
            }

            const userPayload = await prepareClaudeUserPayload(
                context.inputText,
                context.attachments,
            );

            if (context.signal.aborted) {
                return { status: "aborted" };
            }

            const args = this.buildArgs(instance, context, mcpHandle?.filePath);
            context.emit({ type: "startup_phase", phase: "spawning_claude" });

            const child = this.spawner(command, args, {
                cwd: cwd || undefined,
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });

            return await this.executeChildTurn(child, context, userPayload);
        } catch (error) {
            if (context.signal.aborted) {
                return { status: "aborted" };
            }
            return {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
            };
        } finally {
            if (mcpHandle) {
                await rm(mcpHandle.dirPath, { recursive: true, force: true }).catch(() => {
                    // Best-effort cleanup of temp MCP config directory.
                });
            }
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        if (!active || active.aborted || active.exited) {
            return false;
        }
        const stdin = active.child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) {
            return false;
        }
        try {
            stdin.write(formatClaudeUserMessage(message));
            return true;
        } catch {
            return false;
        }
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (!active) return;
        active.abort();
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) {
            active.abort();
        }
    }

    private buildArgs(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        mcpConfigPath?: string,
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

        const executionMode: ExecutionMode =
            context.thread.executionMode === "devshell-strict" ||
            context.capabilityBoundary?.executionMode === "devshell-strict"
                ? "devshell-strict"
                : context.thread.executionMode;

        if (!hasCliFlag(instance.args, "--permission-prompt-tool")) {
            args.push("--permission-prompt-tool", "stdio");
        }

        if (!hasCliFlag(instance.args, "--permission-mode")) {
            const approvalProfile: ApprovalProfile =
                context.approvalProfile ??
                context.thread.approvalProfile ??
                instance.defaultApprovalProfile ??
                "supervised";
            args.push(
                "--permission-mode",
                mapApprovalProfileToClaudePermissionMode(approvalProfile, executionMode),
            );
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
            args.push("--disallowedTools", CLAUDE_STRICT_DISALLOWED_TOOLS);
            if (!hasCliFlag(instance.args, "--strict-mcp-config")) {
                args.push("--strict-mcp-config");
            }
        }

        if (instance.args && instance.args.length > 0) {
            args.push(...instance.args);
        }

        return args;
    }

    private executeChildTurn(
        child: ManagedChildProcess,
        context: DriverTurnContext,
        userPayload: { text: string; images: readonly ClaudeUserImageBlock[] },
    ): Promise<DriverTurnResult> {
        return new Promise<DriverTurnResult>((resolve) => {
            let stdoutBuffer = "";
            let stderrBuffer = "";
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let externalSessionId = context.thread.externalSessionId;
            let assistantText = "";
            let tokenUsage: TokenUsage | undefined;
            let resultError: string | undefined;
            let spawnError: Error | undefined;
            let receivedResult = false;
            let assistantSeq = 0;
            let thinkingSeq = 0;
            let currentAssistantItemId: string | undefined;
            let currentThinkingItemId: string | undefined;
            let streamedTextInCurrentMessage = false;
            let streamedThinkingInCurrentMessage = false;

            const emittedToolCalls = new Set<string>();
            const toolStartTimes = new Map<string, number>();
            const observedRateLimitWindows = new Map<string, UsageQuotaWindow>();
            const pendingControlRequests = new Set<Promise<void>>();
            const approvalController = new AbortController();

            const activeTurn: ActiveClaudeTurn = {
                child,
                aborted: false,
                exited: false,
                abort: () => {
                    if (activeTurn.aborted) return;
                    activeTurn.aborted = true;
                    if (!approvalController.signal.aborted) {
                        approvalController.abort(context.signal.reason);
                    }
                    if (activeTurn.exited) return;
                    try {
                        child.kill("SIGINT");
                    } catch {
                        // Ignore if already exited.
                    }
                    activeTurn.killTimer = setTimeout(() => {
                        if (!activeTurn.exited) {
                            terminateChildProcess(child, this.abortGraceMs);
                        }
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

            const endStdinSafely = (): void => {
                const stdin = child.stdin;
                if (stdin && !stdin.destroyed && stdin.writable) {
                    try {
                        stdin.end();
                    } catch {
                        // Ignore closed pipe errors.
                    }
                }
            };

            const scheduleStdinCloseAfterControls = (): void => {
                if (pendingControlRequests.size === 0 || activeTurn.aborted || activeTurn.exited) {
                    endStdinSafely();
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
                    endStdinSafely();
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
                const parsed = parseClaudeStreamLine(line);
                if (!parsed) return;

                switch (parsed.kind) {
                    case "init": {
                        if (parsed.sessionId && parsed.sessionId !== externalSessionId) {
                            externalSessionId = parsed.sessionId;
                            context.emit({
                                type: "external_session",
                                externalSessionId: parsed.sessionId,
                            });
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
                            streamedTextInCurrentMessage = true;
                            assistantText += parsed.delta;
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
                    case "assistant": {
                        for (const block of parsed.blocks) {
                            if (block.kind === "tool_use") {
                                if (!emittedToolCalls.has(block.id)) {
                                    emittedToolCalls.add(block.id);
                                    toolStartTimes.set(block.id, Date.now());
                                    context.emit({
                                        type: "tool_start",
                                        callId: block.id,
                                        toolName: block.name,
                                        source: resolveToolSource(block.name, context.mcpBridge),
                                        input: block.input,
                                    });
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
                                    assistantText += block.text;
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
                    case "user": {
                        for (const toolResult of parsed.toolResults) {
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
                    case "result": {
                        receivedResult = true;
                        if (parsed.sessionId && parsed.sessionId !== externalSessionId) {
                            externalSessionId = parsed.sessionId;
                            context.emit({
                                type: "external_session",
                                externalSessionId: parsed.sessionId,
                            });
                        }
                        if (parsed.contextWindow !== undefined) {
                            context.emit({
                                type: "driver_metadata_discovered",
                                contextWindow: parsed.contextWindow,
                            });
                        }
                        if (parsed.usage) {
                            tokenUsage = parsed.usage;
                            context.emit({
                                type: "token_usage",
                                inputTokens: parsed.usage.inputTokens,
                                outputTokens: parsed.usage.outputTokens,
                                ...(parsed.usage.cachedTokens !== undefined
                                    ? { cachedTokens: parsed.usage.cachedTokens }
                                    : {}),
                            });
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
                        scheduleStdinCloseAfterControls();
                        break;
                    }
                    case "control_request": {
                        if (
                            activeTurn.aborted ||
                            activeTurn.exited ||
                            approvalController.signal.aborted
                        ) {
                            break;
                        }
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
                                approvalController.signal.aborted
                            ) {
                                return;
                            }
                            const stdin = child.stdin;
                            if (stdin && !stdin.destroyed && stdin.writable) {
                                try {
                                    stdin.write(
                                        formatClaudeControlResponse(
                                            parsed.requestId,
                                            decision,
                                            parsed.input,
                                            parsed.permissionSuggestions,
                                        ),
                                    );
                                } catch {
                                    // Ignore write errors if child exited.
                                }
                            }
                        })();
                        pendingControlRequests.add(controlPromise);
                        void controlPromise.finally(() => {
                            pendingControlRequests.delete(controlPromise);
                        });
                        break;
                    }
                }
            };

            const drainBuffer = (flushRemainder: boolean): void => {
                if (flushRemainder) {
                    stdoutBuffer += stdoutDecoder.end();
                }
                let newlineIndex = stdoutBuffer.indexOf("\n");
                while (newlineIndex !== -1) {
                    const line = stdoutBuffer.slice(0, newlineIndex);
                    stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
                    handleLine(line);
                    newlineIndex = stdoutBuffer.indexOf("\n");
                }
                if (flushRemainder && stdoutBuffer.trim()) {
                    const remainder = stdoutBuffer;
                    stdoutBuffer = "";
                    handleLine(remainder);
                }
            };

            child.stdout?.on("data", (chunk: Buffer | string) => {
                stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
                drainBuffer(false);
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
                }
            });

            child.stdin?.on("error", () => {
                // Ignore EPIPE when child exits before stdin closes.
            });

            let settled = false;
            const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                activeTurn.exited = true;
                if (activeTurn.killTimer) {
                    clearTimeout(activeTurn.killTimer);
                    activeTurn.killTimer = undefined;
                }
                if (!approvalController.signal.aborted) {
                    approvalController.abort();
                }
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }

                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += stderrDecoder.end();
                }
                drainBuffer(true);

                if (activeTurn.aborted || context.signal.aborted) {
                    resolve({
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (spawnError) {
                    resolve({
                        status: "failed",
                        error: spawnError.message,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (resultError) {
                    resolve({
                        status: "failed",
                        error: resultError,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (code !== 0 && !receivedResult) {
                    const detail =
                        stderrBuffer.trim() ||
                        (signal
                            ? `Claude process terminated by signal ${signal}`
                            : `Claude process exited with code ${code ?? -1}`);
                    resolve({
                        status: "failed",
                        error: detail,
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

            child.once("error", (error) => {
                spawnError = error;
                finalize(null, null);
            });

            child.once("close", (code, signal) => {
                finalize(code, signal);
            });

            // Re-check abort right after attaching listeners so a pre-spawn race never leaks.
            if (context.signal.aborted) {
                activeTurn.abort();
                terminateChildProcess(child, this.abortGraceMs);
                finalize(null, null);
                return;
            }

            if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                try {
                    child.stdin.write(
                        formatClaudeUserMessage(userPayload.text, userPayload.images),
                    );
                } catch (error) {
                    spawnError = error instanceof Error ? error : new Error(String(error));
                    terminateChildProcess(child, this.abortGraceMs);
                    finalize(null, null);
                }
            } else {
                spawnError = new Error("Claude child process stdin is not writable");
                terminateChildProcess(child, this.abortGraceMs);
                finalize(null, null);
            }
        });
    }
}
