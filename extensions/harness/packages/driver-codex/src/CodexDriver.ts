import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    DriverCapabilities,
    DriverInstanceConfig,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    TokenUsage,
    ToolCallSource,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    defaultProcessSpawner,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    JsonRpcError,
    probeCliBinary,
    StdioJsonRpcClient,
    stripAmbientCredentials,
    terminateChildProcess,
    toJsonValue,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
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
    steer: false,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: false,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    vision: true,
};

export interface CodexDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    abortGraceMs?: number;
}

interface ActiveCodexTurn {
    abort: () => Promise<void>;
}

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

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const target = isRecord(raw.total)
        ? raw.total
        : isRecord(raw.tokenUsage)
          ? raw.tokenUsage
          : isRecord(raw.usage)
            ? raw.usage
            : raw;
    if (!isRecord(target)) return undefined;

    const inputTokens =
        asNumber(target.inputTokens) ??
        asNumber(target.input_tokens) ??
        asNumber(target.promptTokens) ??
        asNumber(target.prompt_tokens);
    const outputTokens =
        asNumber(target.outputTokens) ??
        asNumber(target.output_tokens) ??
        asNumber(target.completionTokens) ??
        asNumber(target.completion_tokens);

    if (inputTokens === undefined && outputTokens === undefined) return undefined;

    const cachedTokens =
        asNumber(target.cachedInputTokens) ??
        asNumber(target.cached_input_tokens) ??
        asNumber(target.cachedTokens) ??
        asNumber(target.cached_tokens);

    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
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

    if (itemType === "toolCall" || itemType === "tool_call") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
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

    if (typeof errorValue === "string") {
        errorText = errorValue;
    } else if (isRecord(errorValue)) {
        errorText = asString(errorValue.message) ?? JSON.stringify(toJsonValue(errorValue));
    } else if (status === "failed" || status === "declined" || status === "cancelled") {
        errorText = asString(item.stderr) ?? asString(item.aggregatedOutput) ?? `Tool ${status}`;
    }

    const rawOutput =
        asString(item.aggregatedOutput) ??
        asString(item.output) ??
        asString(item.stdout) ??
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

function mapApprovalProfileToCodexPolicy(profile: ApprovalProfile): {
    sandboxMode: "read-only" | "workspace-write";
    approvalPolicy: "untrusted" | "on-request" | "never";
} {
    switch (profile) {
        case "plan":
            return { sandboxMode: "read-only", approvalPolicy: "untrusted" };
        case "supervised":
            return { sandboxMode: "workspace-write", approvalPolicy: "untrusted" };
        case "workspace-auto":
            return { sandboxMode: "workspace-write", approvalPolicy: "on-request" };
        case "full-auto":
            return { sandboxMode: "workspace-write", approvalPolicy: "never" };
    }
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

function buildCodexModelDescriptors(
    configuredModels?: readonly string[],
): readonly ModelDescriptor[] {
    const descriptors: ModelDescriptor[] = [...CODEX_DEFAULT_MODEL_DESCRIPTORS];
    const seen = new Set<string>(descriptors.map((descriptor) => descriptor.id));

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

function buildConfigArgs(instance: DriverInstanceConfig, context: DriverTurnContext): string[] {
    const configArgs: string[] = [];

    const approvalProfile: ApprovalProfile =
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised";
    const { sandboxMode, approvalPolicy } = mapApprovalProfileToCodexPolicy(approvalProfile);

    if (
        resolveRequestedSandbox(instance.args) === undefined &&
        !hasConfigOverride(instance.args, "sandbox_mode")
    ) {
        configArgs.push("-c", `sandbox_mode=${JSON.stringify(sandboxMode)}`);
    }

    if (!hasConfigOverride(instance.args, "approval_policy")) {
        configArgs.push("-c", `approval_policy=${JSON.stringify(approvalPolicy)}`);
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

    if (context.mcpBridge) {
        const serverKey = formatTomlKeySegment(context.mcpBridge.serverName);
        configArgs.push(
            "-c",
            `mcp_servers.${serverKey}.url=${JSON.stringify(context.mcpBridge.endpointUrl)}`,
            "-c",
            `mcp_servers.${serverKey}.bearer_token_env_var=${JSON.stringify(CODEX_MCP_TOKEN_ENV_VAR)}`,
        );

        if (context.mcpBridge.headers) {
            const extraEntries = Object.entries(context.mcpBridge.headers).filter(
                ([key]) => key.toLowerCase() !== "authorization",
            );
            for (const [headerName, headerValue] of extraEntries) {
                configArgs.push(
                    "-c",
                    `mcp_servers.${serverKey}.http_headers.${formatTomlKeySegment(headerName)}=${JSON.stringify(headerValue)}`,
                );
            }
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
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveCodexTurn>();

    constructor(options: CodexDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        const health = await probeCliBinary(this.spawner, command, env, {
            timeoutMs: this.probeTimeoutMs,
            signal,
            models: instance.models,
        });
        return {
            ...health,
            modelDescriptors: buildCodexModelDescriptors(instance.models),
            modes: [...CODEX_MODES],
            reasoningLevels: [...CODEX_REASONING_LEVELS],
        };
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        if (
            context.thread.executionMode === "devshell-strict" ||
            context.capabilityBoundary?.executionMode === "devshell-strict"
        ) {
            return {
                status: "failed",
                error: 'Driver "codex" does not support disabling built-in tools required for "devshell-strict" mode',
            };
        }

        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        if (context.mcpBridge) {
            env[CODEX_MCP_TOKEN_ENV_VAR] = context.mcpBridge.bearerToken;
        }

        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(instance, context);

        if (isExecFallbackMode(instance.args)) {
            return this.runExecTurn(command, instance, context, configArgs, env, cwd);
        }

        return this.runAppServerTurn(command, instance, context, configArgs, env, cwd);
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (!active) return;
        await active.abort();
    }

    async dispose(): Promise<void> {
        await Promise.all([...this.activeTurns.values()].map(async (active) => active.abort()));
    }

    private async runAppServerTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const args: string[] = [...configArgs, "app-server", ...(instance.args ?? [])];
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

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
        const approvalController = new AbortController();
        const stderrDecoder = new StringDecoder("utf8");
        let stderrBuffer = "";
        let externalSessionId = context.thread.externalSessionId;
        let activeCodexTurnId: string | undefined;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
        let interruptSentForTurnId: string | undefined;
        let interruptSentWithoutTurnId = false;
        let exited = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const streamedItems = new Set<string>();
        const startedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();

        let resolveTurn!: (result: DriverTurnResult) => void;
        let turnSettled = false;
        const turnDone = new Promise<DriverTurnResult>((resolve) => {
            resolveTurn = (result) => {
                if (turnSettled) return;
                turnSettled = true;
                resolve(result);
            };
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (stderrBuffer.length < 16_384) {
                stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
            }
        });

        child.once("error", (error) => {
            exited = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            rpc.close(error);
            resolveTurn({
                status: aborted ? "aborted" : "failed",
                error: aborted ? undefined : error.message,
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            });
        });

        child.once("close", (code, signal) => {
            exited = true;
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            if (stderrBuffer.length < 16_384) {
                stderrBuffer += stderrDecoder.end();
            }
            const detail =
                stderrBuffer.trim() ||
                (signal
                    ? `Codex app-server terminated by signal ${signal}`
                    : `Codex app-server exited with code ${code ?? -1}`);
            rpc.close(new Error(detail));
            resolveTurn({
                status: aborted ? "aborted" : "failed",
                error: aborted ? undefined : detail,
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            });
        });

        rpc.setNotificationHandler((method, params) => {
            const payload = isRecord(params) ? params : {};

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
                method === "item/fileChange/outputDelta"
            ) {
                const callId = asString(payload.itemId) ?? asString(payload.callId);
                const chunk = asString(payload.delta) ?? asString(payload.chunk);
                if (callId && chunk) {
                    context.emit({
                        type: "tool_progress",
                        callId,
                        chunk,
                    });
                }
                return;
            }

            if (method === "item/started") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const toolInfo = extractToolInfoFromItem(item, context.mcpBridge);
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
                return;
            }

            if (method === "item/completed") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const itemType = asString(item.type);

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

                const toolInfo = extractToolInfoFromItem(item, context.mcpBridge);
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

            if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
                const parsedUsage = parseTokenUsage(payload);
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
                return;
            }

            if (method === "turn/completed") {
                const turnObj = isRecord(payload.turn) ? payload.turn : payload;
                const parsedUsage = parseTokenUsage(turnObj) ?? parseTokenUsage(payload);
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

        rpc.setRequestHandler(async (method, params) => {
            const payload = isRecord(params) ? params : {};

            if (
                method === "item/commandExecution/requestApproval" ||
                method === "item/fileChange/requestApproval" ||
                method.endsWith("/requestApproval")
            ) {
                if (aborted || exited || approvalController.signal.aborted) {
                    return { decision: "decline" };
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

                return {
                    decision: mapApprovalDecisionToCodex(decision),
                };
            }

            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const sendTurnInterrupt = async (): Promise<void> => {
            if (exited || turnSettled || !externalSessionId) {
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

            await sendTurnInterrupt();

            if (firstAbort && !exited && !turnSettled && !killTimer) {
                killTimer = setTimeout(() => {
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }
        };

        const activeTurn: ActiveCodexTurn = {
            abort: performAbort,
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
            context.emit({ type: "startup_phase", phase: "initializing_codex" });
            await rpc.request("initialize", {
                clientInfo: {
                    name: "portable-devshell-harness",
                    version: "0.1.0",
                },
            });
            rpc.notify("initialized", {});

            const model = context.thread.model ?? instance.model;
            const requestedSandbox = resolveRequestedSandbox(instance.args);
            const threadResponse = context.thread.externalSessionId
                ? await rpc.request("thread/resume", {
                      threadId: context.thread.externalSessionId,
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                      ...(requestedSandbox ? { sandbox: requestedSandbox } : {}),
                  })
                : await rpc.request("thread/start", {
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                      ...(requestedSandbox ? { sandbox: requestedSandbox } : {}),
                      ...(context.projectInstructions
                          ? { baseInstructions: context.projectInstructions }
                          : {}),
                  });

            const resolvedThreadId = this.extractThreadId(threadResponse) ?? externalSessionId;
            if (resolvedThreadId) {
                externalSessionId = resolvedThreadId;
                context.emit({
                    type: "external_session",
                    externalSessionId: resolvedThreadId,
                });
            }

            if (aborted) {
                return {
                    status: "aborted",
                    externalSessionId,
                };
            }

            const turnResponse = await rpc.request("turn/start", {
                threadId: externalSessionId,
                input: [{ type: "text", text: context.inputText }],
                ...(cwd ? { cwd } : {}),
                ...(model ? { model } : {}),
            });
            activeCodexTurnId = this.extractTurnId(turnResponse);

            if (aborted && !turnSettled) {
                await sendTurnInterrupt();
            }

            return await turnDone;
        } catch (error) {
            if (aborted || context.signal.aborted) {
                return {
                    status: "aborted",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                };
            }
            return {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            };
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
            rpc.close();
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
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
            context.inputText,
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
                } else if (eventType === "item.completed" && isRecord(parsed.item)) {
                    const item = parsed.item;
                    const itemType = asString(item.type);
                    if (itemType === "agent_message" || itemType === "agentMessage") {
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
