import type {
    ApprovalDecision,
    DriverCapabilities,
    DriverInstanceConfig,
    StepItem,
    ThreadRecord,
    TokenUsage,
    ToolCallStepItem,
} from "@portable-devshell/harness-contracts";
import type {
    DriverHealthStatus,
    DriverToolDescriptor,
    DriverTurnContext,
    DriverTurnResult,
    EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { compileContext, DEFAULT_MAX_CHAR_BUDGET } from "./ContextCompiler.js";
import {
    AnthropicMessagesChannel,
    MockModelChannel,
    OpenAiResponsesChannel,
    type ModelChannel,
} from "./ModelChannel.js";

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
};

export interface NativeDriverOptions {
    channelFactory?: (instance: DriverInstanceConfig) => ModelChannel;
    env?: Readonly<Record<string, string | undefined>>;
    maxSteps?: number;
    maxCharBudget?: number;
    systemPrompt?: string;
    requireApprovalForTools?: readonly string[] | ((tool: DriverToolDescriptor) => boolean);
}

interface ActiveRunState {
    steerQueue: string[];
    abortController: AbortController;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

function resolveApiKey(
    instance: DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    if (instance.envKeys && instance.envKeys.length > 0) {
        for (const key of instance.envKeys) {
            const value = env[key];
            if (value) return value;
        }
        return undefined;
    }
    const protocol = instance.apiProtocol ?? "openai-responses";
    if (protocol === "anthropic-messages") {
        return env.ANTHROPIC_API_KEY;
    }
    if (protocol === "openai-responses" || protocol === "openai-chat") {
        return env.OPENAI_API_KEY;
    }
    return undefined;
}

function defaultModelForInstance(instance: DriverInstanceConfig): string {
    if (instance.model) return instance.model;
    if (instance.models && instance.models.length > 0) return instance.models[0];
    switch (instance.apiProtocol) {
        case "mock":
            return "mock-native-1";
        case "anthropic-messages":
            return "claude-sonnet-4-5";
        case "openai-chat":
        case "openai-responses":
        default:
            return "gpt-4.1";
    }
}

export class NativeDriver implements EngineDriver {
    readonly kind = "native" as const;
    readonly capabilities: DriverCapabilities = NATIVE_DRIVER_CAPABILITIES;

    private readonly options: NativeDriverOptions;
    private readonly env: Readonly<Record<string, string | undefined>>;
    private readonly activeRuns = new Map<string, ActiveRunState>();

    constructor(options: NativeDriverOptions = {}) {
        this.options = options;
        this.env = options.env ?? process.env;
    }

    async probe(instance: DriverInstanceConfig): Promise<DriverHealthStatus> {
        const protocol = instance.apiProtocol ?? "openai-responses";
        const models = instance.models ?? (instance.model ? [instance.model] : undefined);

        if (protocol === "mock" || this.options.channelFactory) {
            return {
                available: true,
                detail:
                    protocol === "mock"
                        ? "Native mock model channel ready"
                        : "Native custom model channel ready",
                models: models ?? [defaultModelForInstance(instance)],
            };
        }

        const apiKey = resolveApiKey(instance, this.env);
        if (!apiKey && !instance.apiBaseUrl) {
            return {
                available: false,
                detail: `Missing API credentials for native protocol "${protocol}"`,
                models,
            };
        }

        return {
            available: true,
            detail: `Native ${protocol} channel configured`,
            models: models ?? [defaultModelForInstance(instance)],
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
        _thread: ThreadRecord,
        _targetTurnId: string,
    ): Promise<boolean> {
        return true;
    }

    async dispose(): Promise<void> {
        for (const active of this.activeRuns.values()) {
            active.abortController.abort();
        }
        this.activeRuns.clear();
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        const runController = new AbortController();
        const onParentAbort = () => {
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

        const maxSteps = this.options.maxSteps ?? 24;
        const maxCharBudget = this.options.maxCharBudget ?? DEFAULT_MAX_CHAR_BUDGET;
        const model = context.thread.model ?? defaultModelForInstance(instance);
        const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        let hasUsage = false;
        let finalAssistantText = "";

        try {
            if (runController.signal.aborted) {
                return { status: "aborted" };
            }

            context.emit({ type: "startup_phase", phase: "initializing" });

            const channel = this.resolveChannel(instance);
            const tools: readonly DriverToolDescriptor[] = context.toolExecutor
                ? await context.toolExecutor.listTools()
                : [];
            const toolMap = new Map<string, DriverToolDescriptor>(
                tools.map((tool) => [tool.name, tool]),
            );

            // Never mutate context.history (INV-7): build a turn-local working list.
            const workingHistory: StepItem[] = [...context.history];
            let nextSeq =
                workingHistory.length > 0 ? workingHistory[workingHistory.length - 1].seq + 1 : 1;

            let alreadyHasCurrentInput = false;
            for (let i = workingHistory.length - 1; i >= 0; i -= 1) {
                const item = workingHistory[i];
                if (item.kind === "user_message" && item.turnId === context.turnId) {
                    alreadyHasCurrentInput = item.text === context.inputText;
                    break;
                }
            }

            if (!alreadyHasCurrentInput && context.inputText.length > 0) {
                workingHistory.push({
                    kind: "user_message",
                    id: `${context.turnId}:user:0`,
                    threadId: context.thread.id,
                    turnId: context.turnId,
                    seq: nextSeq++,
                    text: context.inputText,
                    createdAt: new Date().toISOString(),
                });
            }

            for (let step = 0; step < maxSteps; step += 1) {
                if (runController.signal.aborted) {
                    return this.abortedResult(
                        finalAssistantText,
                        hasUsage ? totalUsage : undefined,
                    );
                }

                // Drain any live steering messages into turn-local working history.
                const drainedSteers = activeRun.steerQueue.splice(0);
                for (let steerIdx = 0; steerIdx < drainedSteers.length; steerIdx += 1) {
                    const steerText = drainedSteers[steerIdx];
                    workingHistory.push({
                        kind: "user_message",
                        id: `${context.turnId}:steer:${step}:${steerIdx}`,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        text: `[User Steering Guidance]\n${steerText}`,
                        createdAt: new Date().toISOString(),
                    });
                }

                const compiled = compileContext(workingHistory, {
                    systemPrompt: this.options.systemPrompt,
                    projectInstructions: context.projectInstructions,
                    memorySnippets: context.memorySnippets,
                    maxCharBudget,
                });

                context.emit({
                    type: "startup_phase",
                    phase: step === 0 ? "streaming" : `step_${step + 1}`,
                });

                const thinkingItemId = `${context.turnId}:thinking:${step}`;
                const assistantItemId = `${context.turnId}:assistant:${step}`;
                let stepAssistantText = "";
                const pendingToolCalls: Array<{
                    id: string;
                    name: string;
                    arguments: ToolCallStepItem["input"];
                }> = [];

                for await (const chunk of channel.stream({
                    model,
                    messages: compiled.messages,
                    tools,
                    signal: runController.signal,
                })) {
                    if (runController.signal.aborted) {
                        return this.abortedResult(
                            finalAssistantText || stepAssistantText,
                            hasUsage ? totalUsage : undefined,
                        );
                    }

                    switch (chunk.type) {
                        case "thinking_delta":
                            context.emit({
                                type: "thinking_delta",
                                itemId: thinkingItemId,
                                delta: chunk.delta,
                            });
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
                                name: chunk.name,
                                arguments: chunk.arguments,
                            });
                            break;
                        case "usage":
                            hasUsage = true;
                            totalUsage.inputTokens += chunk.inputTokens;
                            totalUsage.outputTokens += chunk.outputTokens;
                            if (chunk.cachedTokens !== undefined) {
                                totalUsage.cachedTokens =
                                    (totalUsage.cachedTokens ?? 0) + chunk.cachedTokens;
                            }
                            context.emit({
                                type: "token_usage",
                                inputTokens: chunk.inputTokens,
                                outputTokens: chunk.outputTokens,
                                ...(chunk.cachedTokens !== undefined
                                    ? { cachedTokens: chunk.cachedTokens }
                                    : {}),
                            });
                            break;
                        case "done":
                            break;
                    }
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
                }

                if (pendingToolCalls.length === 0) {
                    if (activeRun.steerQueue.length > 0) {
                        continue;
                    }
                    return {
                        status: "completed",
                        assistantText: finalAssistantText,
                        ...(hasUsage ? { tokenUsage: totalUsage } : {}),
                    };
                }

                for (const call of pendingToolCalls) {
                    if (runController.signal.aborted) {
                        return this.abortedResult(
                            finalAssistantText,
                            hasUsage ? totalUsage : undefined,
                        );
                    }

                    const descriptor = toolMap.get(call.name);
                    const source = descriptor?.source ?? "bridge";
                    context.emit({
                        type: "tool_start",
                        callId: call.id,
                        toolName: call.name,
                        source,
                        input: call.arguments,
                    });

                    const startedAt = Date.now();
                    let output: string | undefined;
                    let errorText: string | undefined;

                    const emitAbortedToolEnd = (): DriverTurnResult => {
                        context.emit({
                            type: "tool_end",
                            callId: call.id,
                            error: "Aborted",
                            durationMs: Date.now() - startedAt,
                        });
                        return this.abortedResult(
                            finalAssistantText,
                            hasUsage ? totalUsage : undefined,
                        );
                    };

                    if (descriptor && this.requiresApproval(descriptor)) {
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
                                return emitAbortedToolEnd();
                            }
                            decision = "deny";
                        }
                        if (runController.signal.aborted) {
                            return emitAbortedToolEnd();
                        }
                        if (decision === "deny") {
                            errorText = `Tool "${call.name}" execution denied`;
                        }
                    }

                    if (!errorText) {
                        if (!context.toolExecutor) {
                            errorText = `No tool executor available for "${call.name}"`;
                        } else {
                            try {
                                const result = await context.toolExecutor.callTool(
                                    call.name,
                                    call.arguments,
                                    runController.signal,
                                );
                                if (runController.signal.aborted) {
                                    return emitAbortedToolEnd();
                                }
                                if (result.isError) {
                                    errorText = result.output || `Tool "${call.name}" failed`;
                                } else {
                                    output = result.output;
                                }
                            } catch (error: unknown) {
                                if (runController.signal.aborted || isAbortError(error)) {
                                    return emitAbortedToolEnd();
                                }
                                errorText = error instanceof Error ? error.message : String(error);
                            }
                        }
                    }

                    const durationMs = Date.now() - startedAt;
                    context.emit({
                        type: "tool_end",
                        callId: call.id,
                        ...(output !== undefined ? { output } : {}),
                        ...(errorText !== undefined ? { error: errorText } : {}),
                        durationMs,
                    });

                    workingHistory.push({
                        kind: "tool_call",
                        id: `${context.turnId}:tool:${call.id}`,
                        threadId: context.thread.id,
                        turnId: context.turnId,
                        seq: nextSeq++,
                        callId: call.id,
                        toolName: call.name,
                        source,
                        input: call.arguments,
                        status: errorText !== undefined ? "failed" : "completed",
                        ...(output !== undefined ? { output } : {}),
                        ...(errorText !== undefined ? { error: errorText } : {}),
                        durationMs,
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
            return {
                status: "failed",
                assistantText: finalAssistantText || undefined,
                error: maxStepMessage,
                ...(hasUsage ? { tokenUsage: totalUsage } : {}),
            };
        } catch (error: unknown) {
            if (runController.signal.aborted || isAbortError(error)) {
                return this.abortedResult(finalAssistantText, hasUsage ? totalUsage : undefined);
            }
            const message = error instanceof Error ? error.message : String(error);
            return {
                status: "failed",
                assistantText: finalAssistantText || undefined,
                error: message,
                ...(hasUsage ? { tokenUsage: totalUsage } : {}),
            };
        } finally {
            context.signal.removeEventListener("abort", onParentAbort);
            if (this.activeRuns.get(context.thread.id) === activeRun) {
                this.activeRuns.delete(context.thread.id);
            }
        }
    }

    private requiresApproval(tool: DriverToolDescriptor): boolean {
        const rule = this.options.requireApprovalForTools;
        if (!rule) return false;
        if (typeof rule === "function") return rule(tool);
        return rule.includes(tool.name);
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

        switch (protocol) {
            case "mock":
                return new MockModelChannel();
            case "anthropic-messages":
                return new AnthropicMessagesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                });
            case "openai-chat":
                return new OpenAiResponsesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                    mode: "chat",
                });
            case "openai-responses":
            default:
                return new OpenAiResponsesChannel({
                    baseUrl: instance.apiBaseUrl,
                    apiKey,
                    mode: "responses",
                });
        }
    }
}
