import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    DriverCapabilities,
    DriverInstanceConfig,
    TokenUsage,
    ToolCallSource,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    defaultProcessSpawner,
    isRecord,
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

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_DRIVER_CAPABILITIES: DriverCapabilities = {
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
    modelSelection: false,
};

export interface AcpDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    abortGraceMs?: number;
}

interface ActiveAcpTurn {
    abort: () => void;
}

interface AcpPermissionOption {
    optionId: string;
    name?: string;
    kind?: string;
}

interface AcpHttpHeader {
    name: string;
    value: string;
}

interface AcpHttpMcpServer {
    type: "http";
    name: string;
    url: string;
    headers: readonly AcpHttpHeader[];
}

function extractContentText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (isRecord(content)) {
        if (asString(content.type) === "text") {
            return asString(content.text) ?? "";
        }
        if (isRecord(content.content)) {
            return extractContentText(content.content);
        }
        return asString(content.text) ?? "";
    }
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const item of content) {
            const text = extractContentText(item);
            if (text) {
                parts.push(text);
            }
        }
        return parts.join("\n");
    }
    return "";
}

function formatRawOutput(rawOutput: unknown, content: unknown): string | undefined {
    const contentText = extractContentText(content);
    if (contentText) return contentText;
    if (rawOutput === undefined || rawOutput === null) return undefined;
    if (typeof rawOutput === "string") return rawOutput;
    return JSON.stringify(toJsonValue(rawOutput));
}

function buildAcpMcpServers(mcpBridge?: DriverMcpInjection): AcpHttpMcpServer[] {
    if (!mcpBridge) return [];

    const headers: AcpHttpHeader[] = [];
    if (mcpBridge.headers) {
        for (const [name, value] of Object.entries(mcpBridge.headers)) {
            if (name.toLowerCase() !== "authorization") {
                headers.push({ name, value });
            }
        }
    }
    headers.push({
        name: "Authorization",
        value: `Bearer ${mcpBridge.bearerToken}`,
    });

    return [
        {
            type: "http",
            name: mcpBridge.serverName,
            url: mcpBridge.endpointUrl,
            headers,
        },
    ];
}

function parsePermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
    if (!Array.isArray(rawOptions)) return [];
    const options: AcpPermissionOption[] = [];
    for (const item of rawOptions) {
        if (!isRecord(item)) continue;
        const optionId = asString(item.optionId);
        if (!optionId) continue;
        options.push({
            optionId,
            name: asString(item.name),
            kind: asString(item.kind),
        });
    }
    return options;
}

function isRejectPermissionOption(option: AcpPermissionOption): boolean {
    return option.kind !== undefined && option.kind.startsWith("reject_");
}

function selectPermissionOutcome(
    decision: ApprovalDecision,
    options: readonly AcpPermissionOption[],
): Record<string, unknown> {
    const findByKind = (kinds: readonly string[]): AcpPermissionOption | undefined => {
        for (const kind of kinds) {
            const matched = options.find((opt) => opt.kind === kind);
            if (matched) return matched;
        }
        return undefined;
    };

    if (decision === "approve") {
        const chosen =
            findByKind(["allow_once", "allow_always"]) ??
            options.find((opt) => !isRejectPermissionOption(opt));
        if (chosen) {
            return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
    }

    if (decision === "approve_session") {
        const chosen =
            findByKind(["allow_always", "allow_once"]) ??
            options.find((opt) => !isRejectPermissionOption(opt));
        if (chosen) {
            return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
    }

    const rejected = findByKind(["reject_once", "reject_always"]);
    if (rejected) {
        return { outcome: { outcome: "selected", optionId: rejected.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const usage = isRecord(raw.usage) ? raw.usage : raw;
    if (!isRecord(usage)) return undefined;
    const inputTokens = asNumber(usage.inputTokens) ?? asNumber(usage.input_tokens);
    const outputTokens = asNumber(usage.outputTokens) ?? asNumber(usage.output_tokens);
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    const cachedTokens = asNumber(usage.cachedTokens) ?? asNumber(usage.cached_tokens);
    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function resolveToolSource(toolName: string, mcpBridge?: DriverMcpInjection): ToolCallSource {
    if (mcpBridge && toolName.startsWith(`${mcpBridge.serverName}:`)) {
        return "bridge";
    }
    if (mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`)) {
        return "bridge";
    }
    if (toolName.startsWith("mcp__")) {
        return "mcp";
    }
    return "builtin";
}

export class AcpDriver implements EngineDriver {
    readonly kind = "acp" as const;
    readonly capabilities: DriverCapabilities = ACP_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveAcpTurn>();

    constructor(options: AcpDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        if (!instance.command) {
            return {
                available: false,
                detail: "ACP driver instance requires command",
            };
        }
        const env = stripAmbientCredentials(this.baseEnv, instance.envKeys);
        return probeCliBinary(this.spawner, instance.command, env, {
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

        if (!instance.command) {
            return {
                status: "failed",
                error: "ACP driver instance requires command",
            };
        }

        if (context.thread.executionMode === "devshell-strict") {
            return {
                status: "failed",
                error: 'Driver "acp" does not support disabling built-in tools required for "devshell-strict" mode',
            };
        }

        const env = stripAmbientCredentials(this.baseEnv, instance.envKeys);
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const args = [...(instance.args ?? [])];

        context.emit({ type: "startup_phase", phase: "spawning_acp" });

        let child: ManagedChildProcess;
        try {
            child = this.spawner(instance.command, args, {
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
                error: "ACP stdio streams are unavailable",
            };
        }

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
        const approvalController = new AbortController();
        const stderrDecoder = new StringDecoder("utf8");
        let stderrBuffer = "";
        let externalSessionId = context.thread.externalSessionId;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
        let exited = false;
        let suppressUpdates = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const startedTools = new Set<string>();
        const endedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();

        const assistantItemId = `${context.turnId}:assistant`;
        const thinkingItemId = `${context.turnId}:thinking`;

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
                    ? `ACP process terminated by signal ${signal}`
                    : `ACP process exited with code ${code ?? -1}`);
            rpc.close(new Error(detail));
        });

        rpc.setNotificationHandler((method, params) => {
            if (suppressUpdates) return;
            if (method !== "session/update" || !isRecord(params)) return;
            const update = isRecord(params.update) ? params.update : params;
            const kind = asString(update.sessionUpdate);
            if (!kind) return;

            if (kind === "agent_message_chunk") {
                const delta = extractContentText(update.content);
                if (delta) {
                    assistantText += delta;
                    context.emit({
                        type: "assistant_delta",
                        itemId: assistantItemId,
                        delta,
                    });
                }
                return;
            }

            if (kind === "agent_thought_chunk") {
                const delta = extractContentText(update.content);
                if (delta) {
                    context.emit({
                        type: "thinking_delta",
                        itemId: thinkingItemId,
                        delta,
                    });
                }
                return;
            }

            if (kind === "tool_call") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const toolName = asString(update.title) ?? asString(update.kind) ?? "tool_call";
                const input = update.rawInput !== undefined ? toJsonValue(update.rawInput) : {};

                if (!startedTools.has(callId)) {
                    startedTools.add(callId);
                    toolStartTimes.set(callId, Date.now());
                    context.emit({
                        type: "tool_start",
                        callId,
                        toolName,
                        source: resolveToolSource(toolName, context.mcpBridge),
                        input,
                    });
                }
                return;
            }

            if (kind === "tool_call_update") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const status = asString(update.status);

                if (status === "completed" || status === "failed" || status === "cancelled") {
                    if (endedTools.has(callId)) return;
                    if (!startedTools.has(callId)) {
                        startedTools.add(callId);
                        const toolName =
                            asString(update.title) ?? asString(update.kind) ?? "tool_call";
                        const input =
                            update.rawInput !== undefined ? toJsonValue(update.rawInput) : {};
                        context.emit({
                            type: "tool_start",
                            callId,
                            toolName,
                            source: resolveToolSource(toolName, context.mcpBridge),
                            input,
                        });
                    }
                    endedTools.add(callId);
                    const startedAt = toolStartTimes.get(callId);
                    toolStartTimes.delete(callId);
                    const durationMs =
                        startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;

                    if (status === "completed") {
                        const output = formatRawOutput(update.rawOutput, update.content);
                        context.emit({
                            type: "tool_end",
                            callId,
                            ...(output !== undefined ? { output } : {}),
                            ...(durationMs !== undefined ? { durationMs } : {}),
                        });
                    } else {
                        const errorText =
                            formatRawOutput(update.rawOutput, update.content) ?? `Tool ${status}`;
                        context.emit({
                            type: "tool_end",
                            callId,
                            error: errorText,
                            ...(durationMs !== undefined ? { durationMs } : {}),
                        });
                    }
                    return;
                }

                const chunk = formatRawOutput(undefined, update.content);
                if (chunk) {
                    context.emit({
                        type: "tool_progress",
                        callId,
                        chunk,
                    });
                }
            }
        });

        rpc.setRequestHandler(async (method, params) => {
            if (method === "session/request_permission") {
                if (aborted || exited || approvalController.signal.aborted) {
                    return { outcome: { outcome: "cancelled" } };
                }

                const payload = isRecord(params) ? params : {};
                const toolCall = isRecord(payload.toolCall) ? payload.toolCall : {};
                const toolName =
                    asString(toolCall.title) ?? asString(toolCall.kind) ?? "permission";
                const summary =
                    asString(toolCall.title) ?? `Approve ACP permission for "${toolName}"`;
                const input =
                    toolCall.rawInput !== undefined
                        ? toJsonValue(toolCall.rawInput)
                        : toJsonValue(toolCall);
                const options = parsePermissionOptions(payload.options);

                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName,
                        summary,
                        input,
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                }

                return selectPermissionOutcome(decision, options);
            }

            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const performAbort = (): void => {
            if (aborted) return;
            aborted = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort(context.signal.reason);
            }

            if (!exited && externalSessionId) {
                rpc.notify("session/cancel", { sessionId: externalSessionId });
            }

            if (!exited) {
                killTimer = setTimeout(() => {
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }
        };

        const activeTurn: ActiveAcpTurn = {
            abort: performAbort,
        };
        const threadId = context.thread.id;
        this.activeTurns.set(threadId, activeTurn);

        const onSignalAbort = (): void => {
            performAbort();
        };
        context.signal.addEventListener("abort", onSignalAbort, { once: true });
        if (context.signal.aborted) {
            performAbort();
        }

        try {
            context.emit({ type: "startup_phase", phase: "initializing_acp" });

            const initResponse = await rpc.request("initialize", {
                protocolVersion: ACP_PROTOCOL_VERSION,
                clientCapabilities: {},
                clientInfo: {
                    name: "portable-devshell-harness",
                    version: "0.1.0",
                },
            });

            const agentCapabilities =
                isRecord(initResponse) && isRecord(initResponse.agentCapabilities)
                    ? initResponse.agentCapabilities
                    : {};
            const supportsLoadSession = agentCapabilities.loadSession === true;
            const mcpCapabilities = isRecord(agentCapabilities.mcpCapabilities)
                ? agentCapabilities.mcpCapabilities
                : undefined;
            const supportsHttpMcp = mcpCapabilities?.http === true;

            let mcpServers: AcpHttpMcpServer[] = [];
            if (context.mcpBridge) {
                if (supportsHttpMcp) {
                    mcpServers = buildAcpMcpServers(context.mcpBridge);
                } else {
                    context.emit({
                        type: "notice",
                        level: "warning",
                        text: "ACP agent does not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http); omitting DevShell HTTP MCP bridge.",
                    });
                }
            }

            const sessionCwd = cwd || process.cwd();

            if (context.thread.externalSessionId && supportsLoadSession) {
                suppressUpdates = true;
                try {
                    const loadResponse = await rpc.request("session/load", {
                        sessionId: context.thread.externalSessionId,
                        cwd: sessionCwd,
                        mcpServers,
                    });
                    const loadedId =
                        isRecord(loadResponse) && asString(loadResponse.sessionId)
                            ? asString(loadResponse.sessionId)
                            : context.thread.externalSessionId;
                    externalSessionId = loadedId;
                } finally {
                    suppressUpdates = false;
                }
            } else {
                const newResponse = await rpc.request("session/new", {
                    cwd: sessionCwd,
                    mcpServers,
                });
                const createdId = isRecord(newResponse)
                    ? asString(newResponse.sessionId)
                    : undefined;
                if (!createdId) {
                    return {
                        status: "failed",
                        error: "ACP session/new response did not include sessionId",
                    };
                }
                externalSessionId = createdId;
            }

            if (externalSessionId) {
                context.emit({
                    type: "external_session",
                    externalSessionId,
                });
            }

            if (aborted) {
                return {
                    status: "aborted",
                    externalSessionId,
                };
            }

            const promptResponse = await rpc.request(
                "session/prompt",
                {
                    sessionId: externalSessionId,
                    prompt: [{ type: "text", text: context.inputText }],
                },
                0,
            );

            const parsedUsage = parseTokenUsage(promptResponse);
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

            const stopReason = isRecord(promptResponse)
                ? asString(promptResponse.stopReason)
                : undefined;

            if (aborted || stopReason === "cancelled") {
                return {
                    status: "aborted",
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
}
