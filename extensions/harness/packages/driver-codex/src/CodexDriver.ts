import type {
    ApprovalDecision,
    DriverCapabilities,
    DriverInstanceConfig,
    JsonObject,
    JsonValue,
    TokenUsage,
    ToolCallSource,
} from "@portable-devshell/harness-contracts";
import {
    stripAmbientCredentials,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { StdioJsonRpcClient } from "./JsonRpc.js";
import {
    defaultProcessSpawner,
    probeCliBinary,
    type ProcessSpawner,
    type SpawnedProcess,
} from "./Process.js";

export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";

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
    disableBuiltinTools: true,
    modelSelection: true,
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toJsonValue(value: unknown): JsonValue {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
    ) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => toJsonValue(item));
    }
    if (isRecord(value)) {
        const out: JsonObject = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                out[key] = toJsonValue(entry);
            }
        }
        return out;
    }
    return String(value);
}

function formatTomlKeySegment(segment: string): string {
    return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : JSON.stringify(segment);
}

function mapApprovalDecisionToCodex(
    decision: ApprovalDecision,
): "accept" | "acceptForSession" | "decline" {
    switch (decision) {
        case "approve":
            return "accept";
        case "approve_session":
            return "acceptForSession";
        case "deny":
            return "decline";
    }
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

function buildConfigArgs(context: DriverTurnContext): string[] {
    const configArgs: string[] = [];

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

    if (context.thread.executionMode === "devshell-strict") {
        configArgs.push("-c", 'sandbox_mode="read-only"');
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
        const env = stripAmbientCredentials(this.baseEnv, instance.envKeys);
        return probeCliBinary(this.spawner, command, env, {
            timeoutMs: this.probeTimeoutMs,
            signal,
            models: instance.models,
        });
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        const command = instance.command ?? "codex";
        const env = stripAmbientCredentials(this.baseEnv, instance.envKeys);
        if (context.mcpBridge) {
            env[CODEX_MCP_TOKEN_ENV_VAR] = context.mcpBridge.bearerToken;
        }

        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(context);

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
        const args: string[] = ["app-server", ...configArgs, ...(instance.args ?? [])];
        context.emit({ type: "startup_phase", phase: "spawning_codex" });

        let child: SpawnedProcess;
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
            this.terminateProcess(child);
            return {
                status: "failed",
                error: "Codex app-server stdio streams are unavailable",
            };
        }

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
        let stderrBuffer = "";
        let externalSessionId = context.thread.externalSessionId;
        let activeCodexTurnId: string | undefined;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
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
                stderrBuffer += chunk.toString();
            }
        });

        child.once("error", (error) => {
            exited = true;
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
                    });
                } catch {
                    decision = "deny";
                }

                return {
                    decision: mapApprovalDecisionToCodex(decision),
                };
            }

            return {};
        });

        const performAbort = async (): Promise<void> => {
            if (aborted) return;
            aborted = true;

            if (!exited && externalSessionId) {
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
            }

            if (!exited && !turnSettled) {
                killTimer = setTimeout(() => {
                    if (!exited) {
                        this.terminateProcess(child);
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
            const threadResponse = context.thread.externalSessionId
                ? await rpc.request("thread/resume", {
                      threadId: context.thread.externalSessionId,
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                  })
                : await rpc.request("thread/start", {
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                      ...(context.thread.executionMode === "devshell-strict"
                          ? { sandbox: "read-only" }
                          : {}),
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
                await performAbort();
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
            }
            await rpc.drainServerRequests();
            rpc.close();
            if (!exited) {
                this.terminateProcess(child);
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
            "exec",
            "--json",
            ...configArgs,
            ...(model ? ["-m", model] : []),
            ...extraArgs,
            context.inputText,
        ];

        context.emit({ type: "startup_phase", phase: "spawning_codex_exec" });

        return new Promise<DriverTurnResult>((resolve) => {
            let child: SpawnedProcess;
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
                        this.terminateProcess(child);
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

            const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                exited = true;
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }

                if (stdoutBuffer.trim()) {
                    handleExecLine(stdoutBuffer);
                    stdoutBuffer = "";
                }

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
                stdoutBuffer += chunk.toString();
                let idx = stdoutBuffer.indexOf("\n");
                while (idx !== -1) {
                    const line = stdoutBuffer.slice(0, idx);
                    stdoutBuffer = stdoutBuffer.slice(idx + 1);
                    handleExecLine(line);
                    idx = stdoutBuffer.indexOf("\n");
                }
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += chunk.toString();
                }
            });

            child.once("error", (error) => {
                turnError = error.message;
                finalize(null, null);
            });

            child.once("close", (code, signal) => {
                finalize(code, signal);
            });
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

    private terminateProcess(child: SpawnedProcess): void {
        try {
            if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                child.stdin.end();
            }
        } catch {
            // Ignore closed stdin errors.
        }
        try {
            child.kill("SIGTERM");
        } catch {
            // Ignore kill errors when process already exited.
        }
    }
}
