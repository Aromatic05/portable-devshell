import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
    DriverCapabilities,
    DriverInstanceConfig,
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

import {
    defaultProcessSpawner,
    probeCliBinary,
    type ProcessSpawner,
    type SpawnedProcess,
} from "./Process.js";
import {
    formatClaudeControlResponse,
    formatClaudeUserMessage,
    parseClaudeStreamLine,
} from "./StreamJson.js";

export const CLAUDE_STRICT_DISALLOWED_TOOLS = "Bash,Edit,Write,MultiEdit,NotebookEdit";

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
};

export interface ClaudeDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    tempDir?: string;
    abortGraceMs?: number;
}

interface ActiveClaudeTurn {
    child: SpawnedProcess;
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
    const headers: Record<string, string> = {
        ...(mcpBridge.headers ?? {}),
        Authorization: `Bearer ${mcpBridge.bearerToken}`,
    };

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

        const command = instance.command ?? "claude";
        const env = stripAmbientCredentials(this.baseEnv, instance.envKeys);
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        let mcpHandle: McpConfigHandle | undefined;

        try {
            context.emit({ type: "startup_phase", phase: "preparing_claude" });

            if (context.mcpBridge) {
                mcpHandle = await createTempMcpConfig(this.tempDir, context.mcpBridge);
            }

            const args = this.buildArgs(instance, context, mcpHandle?.filePath);
            context.emit({ type: "startup_phase", phase: "spawning_claude" });

            const child = this.spawner(command, args, {
                cwd: cwd || undefined,
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });

            return await this.executeChildTurn(child, context);
        } catch (error) {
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

        if (context.thread.executionMode === "devshell-strict") {
            args.push("--disallowedTools", CLAUDE_STRICT_DISALLOWED_TOOLS);
        }

        if (instance.args && instance.args.length > 0) {
            args.push(...instance.args);
        }

        return args;
    }

    private executeChildTurn(
        child: SpawnedProcess,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        return new Promise<DriverTurnResult>((resolve) => {
            let stdoutBuffer = "";
            let stderrBuffer = "";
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
            const pendingControlRequests = new Set<Promise<void>>();

            const activeTurn: ActiveClaudeTurn = {
                child,
                aborted: false,
                exited: false,
                abort: () => {
                    if (activeTurn.aborted) return;
                    activeTurn.aborted = true;
                    if (activeTurn.exited) return;
                    try {
                        child.kill("SIGINT");
                    } catch {
                        // Ignore if already exited.
                    }
                    activeTurn.killTimer = setTimeout(() => {
                        if (!activeTurn.exited) {
                            try {
                                child.kill("SIGTERM");
                            } catch {
                                // Ignore if already exited.
                            }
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
                if (pendingControlRequests.size === 0) {
                    endStdinSafely();
                    return;
                }
                void Promise.allSettled([...pendingControlRequests]).then(() => {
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
                    case "result": {
                        receivedResult = true;
                        if (parsed.sessionId && parsed.sessionId !== externalSessionId) {
                            externalSessionId = parsed.sessionId;
                            context.emit({
                                type: "external_session",
                                externalSessionId: parsed.sessionId,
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
                        const controlPromise = (async () => {
                            let decision: "approve" | "approve_session" | "deny" = "deny";
                            try {
                                decision = await context.requestApproval({
                                    source: "driver",
                                    toolName: parsed.toolName,
                                    summary: parsed.summary,
                                    input: parsed.input,
                                });
                            } catch {
                                decision = "deny";
                            }
                            const stdin = child.stdin;
                            if (!activeTurn.exited && stdin && !stdin.destroyed && stdin.writable) {
                                try {
                                    stdin.write(
                                        formatClaudeControlResponse(
                                            parsed.requestId,
                                            decision,
                                            parsed.input,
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
                stdoutBuffer += chunk.toString();
                drainBuffer(false);
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += chunk.toString();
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
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }

                drainBuffer(true);

                void Promise.allSettled([...pendingControlRequests]).then(() => {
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
                });
            };

            child.once("error", (error) => {
                spawnError = error;
                finalize(null, null);
            });

            child.once("close", (code, signal) => {
                finalize(code, signal);
            });

            if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
                try {
                    child.stdin.write(formatClaudeUserMessage(context.inputText));
                } catch (error) {
                    spawnError = error instanceof Error ? error : new Error(String(error));
                }
            } else {
                spawnError = new Error("Claude child process stdin is not writable");
            }
        });
    }
}
