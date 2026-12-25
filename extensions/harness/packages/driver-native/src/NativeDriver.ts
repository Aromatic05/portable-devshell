import type {
    ApprovalDecision,
    ApprovalProfile,
    DriverCapabilities,
    DriverInstanceConfig,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    StepItem,
    ThreadRecord,
    TokenUsage,
    ToolCallStepItem,
} from "@portable-devshell/harness-contracts";
import {
    isApprovalAllowed,
    type DriverHealthStatus,
    type DriverToolDescriptor,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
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

export const PLAN_MODE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_instance_list",
    "memory_search",
    "memory_get",
    "recall_threads",
    "board_read",
    "agent_poll",
]);

export const WORKSPACE_AUTO_GATED_TOOLS: ReadonlySet<string> = new Set([
    "ds_bash_run",
    "ds_code_eval",
    "ds_task_input",
    "ds_task_manage",
    "ds_environ_remote",
    "environ_remote",
]);

function isPlanModeReadOnlyTool(toolName: string): boolean {
    return PLAN_MODE_READ_ONLY_TOOLS.has(toolName);
}

function isWorkspaceAutoGatedTool(toolName: string): boolean {
    return WORKSPACE_AUTO_GATED_TOOLS.has(toolName);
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
        descriptors.push(
            builtin ?? {
                id,
                label: id,
                contextWindow: 350_000,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                defaultEffort: "high",
                supportsVision: true,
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
            return "native-mock";
        case "anthropic-messages":
            return "claude-sonnet-4-6";
        case "openai-chat":
        case "openai-responses":
        default:
            return "gpt-5.4";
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
        const modelDescriptors = buildNativeModelDescriptors(instance);
        const models = modelDescriptors.map((descriptor) => descriptor.id);

        if (protocol === "mock" || this.options.channelFactory) {
            return {
                available: true,
                detail:
                    protocol === "mock"
                        ? "Native mock model channel ready"
                        : "Native custom model channel ready",
                models,
                modelDescriptors,
                modes: NATIVE_MODES,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                commands: NATIVE_SLASH_COMMANDS,
            };
        }

        const apiKey = resolveApiKey(instance, this.env);
        if (!apiKey && !instance.apiBaseUrl) {
            return {
                available: false,
                detail: `Missing API credentials for native protocol "${protocol}"`,
                models,
                modelDescriptors,
                modes: NATIVE_MODES,
                reasoningLevels: NATIVE_REASONING_LEVELS,
                commands: NATIVE_SLASH_COMMANDS,
            };
        }

        return {
            available: true,
            detail: `Native ${protocol} channel configured`,
            models,
            modelDescriptors,
            modes: NATIVE_MODES,
            reasoningLevels: NATIVE_REASONING_LEVELS,
            commands: NATIVE_SLASH_COMMANDS,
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
        const approvalProfile: ApprovalProfile =
            context.approvalProfile ??
            context.thread.approvalProfile ??
            instance.defaultApprovalProfile ??
            "supervised";
        const reasoningEffort: ReasoningEffort | undefined =
            context.reasoningEffort ??
            context.thread.reasoningEffort ??
            instance.defaultReasoningEffort;
        const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        let hasUsage = false;
        let finalAssistantText = "";

        try {
            if (runController.signal.aborted) {
                return { status: "aborted" };
            }

            context.emit({ type: "startup_phase", phase: "initializing" });

            const channel = this.resolveChannel(instance);
            const allTools: readonly DriverToolDescriptor[] = context.toolExecutor
                ? await context.toolExecutor.listTools()
                : [];
            const visibleTools: readonly DriverToolDescriptor[] =
                approvalProfile === "plan"
                    ? allTools.filter((tool) => isPlanModeReadOnlyTool(tool.name))
                    : allTools;
            const toolMap = new Map<string, DriverToolDescriptor>(
                allTools.map((tool) => [tool.name, tool]),
            );

            // Never mutate context.history (INV-7): build a turn-local working list.
            const workingHistory: StepItem[] = [...context.history];
            let nextSeq =
                workingHistory.length > 0 ? workingHistory[workingHistory.length - 1].seq + 1 : 1;

            let currentUserItemIndex = -1;
            for (let i = workingHistory.length - 1; i >= 0; i -= 1) {
                const item = workingHistory[i];
                if (item.kind === "user_message" && item.turnId === context.turnId) {
                    if (item.text === context.inputText) {
                        currentUserItemIndex = i;
                    }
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
            } else if (currentUserItemIndex !== -1 && hasAttachments) {
                const existing = workingHistory[currentUserItemIndex];
                if (
                    existing.kind === "user_message" &&
                    (!existing.attachments || existing.attachments.length === 0)
                ) {
                    workingHistory[currentUserItemIndex] = {
                        ...existing,
                        attachments: context.attachments,
                    };
                }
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
                    approvalProfile,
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
                    tools: visibleTools,
                    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                    approvalProfile,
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

                    if (approvalProfile === "plan" && !isPlanModeReadOnlyTool(call.name)) {
                        errorText = `Tool "${call.name}" is blocked in plan mode (read-only)`;
                    }

                    if (
                        !errorText &&
                        this.requiresApproval(call.name, descriptor, approvalProfile)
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
                                return emitAbortedToolEnd();
                            }
                            decision = "deny";
                        }
                        if (runController.signal.aborted) {
                            return emitAbortedToolEnd();
                        }
                        if (!isApprovalAllowed(decision)) {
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

    private matchesExplicitApprovalRule(tool: DriverToolDescriptor): boolean {
        const rule = this.options.requireApprovalForTools;
        if (!rule) return false;
        if (typeof rule === "function") return rule(tool);
        return rule.includes(tool.name);
    }

    private requiresApproval(
        toolName: string,
        descriptor: DriverToolDescriptor | undefined,
        approvalProfile: ApprovalProfile,
    ): boolean {
        if (approvalProfile === "full-auto") {
            return false;
        }

        if (descriptor && this.matchesExplicitApprovalRule(descriptor)) {
            return true;
        }

        if (approvalProfile === "plan") {
            return false;
        }

        if (approvalProfile === "workspace-auto") {
            if (isPlanModeReadOnlyTool(toolName) || toolName === "ds_file_edit") {
                return false;
            }
            return isWorkspaceAutoGatedTool(toolName);
        }

        return !isPlanModeReadOnlyTool(toolName);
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
