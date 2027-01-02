import {
    compactObject,
    isAbortError,
    type AttachmentRef,
    type JsonValue,
    type ReasoningEffort,
    type TokenUsage,
    type TurnTiming,
} from "@portable-devshell/harness-contracts";
import {
    normalizeDriverError,
    type DriverEventSink,
    type DriverToolDescriptor,
    type DriverToolExecutor,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { buildUserMessage, NativeContext } from "./NativeContext.js";
import { clipToolOutputForContext, fitMessagesToBudget } from "./RequestBudget.js";
import { validateToolArgs } from "./StrictSchema.js";
import type { ModelChannel, NativeReasoningBlock, NativeToolCall } from "./Types.js";

const DEFAULT_MAX_STEPS = 64;
const MAX_TOOL_CONTEXT_BYTES = 128 * 1024;

function truncateToolContextOutput(raw: string, maxBytes = MAX_TOOL_CONTEXT_BYTES): string {
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength <= maxBytes) return raw;
    const sliceHead = (bytes: number): string => {
        let end = Math.min(bytes, buf.byteLength);
        while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
        return buf.subarray(0, end).toString("utf8");
    };
    const sliceTail = (bytes: number): string => {
        let start = Math.max(0, buf.byteLength - bytes);
        while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start += 1;
        return buf.subarray(start).toString("utf8");
    };
    const headBytes = Math.floor(maxBytes * 0.6);
    const tailBytes = Math.max(0, maxBytes - headBytes - 128);
    const omittedBytes = Math.max(0, buf.byteLength - headBytes - tailBytes);
    return `${sliceHead(headBytes)}\n... [truncated ${omittedBytes} bytes for context budget] ...\n${sliceTail(tailBytes)}`;
}

export interface PendingSteer {
    readonly prompt: string;
}

export interface AgentLoopParams {
    readonly context: NativeContext;
    readonly channel: ModelChannel;
    readonly getModel: () => string;
    readonly getReasoningEffort: () => ReasoningEffort | undefined;
    readonly threadId: string;
    readonly externalSessionId: string;
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly extraSystemInstructions?: string;
    readonly turnContext?: string;
    readonly contextWindow?: number;
    readonly toolExecutor?: DriverToolExecutor;
    readonly sink: DriverEventSink;
    readonly signal: AbortSignal;
    readonly drainSteers: () => readonly PendingSteer[];
    readonly maxSteps?: number;
}

interface CollectedToolCall {
    readonly id: string;
    readonly itemId?: string;
    readonly name: string;
    readonly arguments: JsonValue;
    readonly parseError?: string;
    readonly rawArguments?: string;
}

export async function runAgentLoop(params: AgentLoopParams): Promise<TurnOutcome> {
    const { context, channel, sink, signal, toolExecutor, drainSteers } = params;
    const maxSteps = Math.max(1, params.maxSteps ?? DEFAULT_MAX_STEPS);

    const turnStart = performance.now();
    let startupMs: number | undefined;
    let ttftMs: number | undefined;
    let generationMsRaw = 0;
    let toolMsRaw = 0;

    let latestInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let latestCachedTokens: number | undefined;
    let hasUsage = false;

    const buildTiming = (): TurnTiming => ({
        ...(startupMs !== undefined ? { startupMs: Math.max(0, Math.round(startupMs)) } : {}),
        ...(ttftMs !== undefined ? { ttftMs: Math.max(0, Math.round(ttftMs)) } : {}),
        generationMs: Math.max(0, Math.round(generationMsRaw)),
        toolMs: Math.max(0, Math.round(toolMsRaw)),
        totalMs: Math.max(0, Math.round(performance.now() - turnStart)),
    });

    const buildUsage = (): TokenUsage | undefined => {
        if (!hasUsage) return undefined;
        return {
            inputTokens: latestInputTokens,
            outputTokens: cumulativeOutputTokens,
            ...(latestCachedTokens !== undefined ? { cachedTokens: latestCachedTokens } : {}),
            totalTokens: latestInputTokens + cumulativeOutputTokens,
        };
    };

    const makeOutcome = (
        status: TurnOutcome["status"],
        extra?: { error?: string; usageLimitResetAt?: string },
    ): TurnOutcome => ({
        status,
        externalSessionId: params.externalSessionId,
        ...compactObject({
            usage: buildUsage(),
            error: extra?.error,
            usageLimitResetAt: extra?.usageLimitResetAt,
        }),
        timing: buildTiming(),
    });

    const recordToolFailure = (
        call: CollectedToolCall,
        input: JsonValue,
        status: "failed" | "cancelled",
        message: string,
        alreadyEmittedCall = false,
    ): void => {
        if (!alreadyEmittedCall) {
            sink.onToolCall({ callId: call.id, toolName: call.name, input, status });
        }
        sink.onToolResult({ callId: call.id, toolName: call.name, output: message, isError: true });
        context.appendToolResult({
            toolCallId: call.id,
            toolName: call.name,
            content: truncateToolContextOutput(message),
            isError: true,
        });
    };

    try {
        if (signal.aborted) return makeOutcome("aborted");

        sink.onStartupPhase?.("preparing_context");
        const activeTurnStartIndex = context.messageCount;
        const baseSys = context.getSystemInstructions()?.trim();
        const ephemeralTurnCtx =
            [params.extraSystemInstructions?.trim(), params.turnContext?.trim()]
                .filter((s): s is string => Boolean(s) && s !== baseSys)
                .join("\n\n") || undefined;
        const userMsg = await buildUserMessage(params.prompt, params.attachments, signal);
        if (signal.aborted) return makeOutcome("aborted");
        context.appendUser(userMsg);

        let segmentIndex = 0;
        let lastReportedEvicted = 0;
        let lastReportedClipped = 0;

        for (let step = 0; step < maxSteps; step++) {
            if (signal.aborted) return makeOutcome("aborted");

            const model = params.getModel();
            if (!model)
                return makeOutcome("failed", { error: "No model configured for native driver" });

            const tools: readonly DriverToolDescriptor[] = toolExecutor
                ? toolExecutor.listTools()
                : [];
            const toolMap = new Map(tools.map((t) => [t.name, t]));

            const systemMessage = baseSys
                ? ({ role: "system", content: baseSys } as const)
                : undefined;
            const budgeted = fitMessagesToBudget({
                systemMessage,
                messages: context.getMessages(),
                tools,
                contextWindow: params.contextWindow,
                activeTurnStartIndex,
                turnContext: ephemeralTurnCtx,
            });
            if (
                budgeted.evictedCount > lastReportedEvicted ||
                budgeted.clippedToolCount > lastReportedClipped
            ) {
                lastReportedEvicted = budgeted.evictedCount;
                lastReportedClipped = budgeted.clippedToolCount;
                sink.onStatusNote?.(
                    `Request budget trimmed ${budgeted.evictedCount} older message(s) and clipped ${budgeted.clippedToolCount} tool output(s) to fit context window.`,
                    "info",
                );
            }
            if (budgeted.overBudget) {
                sink.onStatusNote?.(
                    `Active turn still exceeds estimated context budget (${budgeted.estimatedTokens}/${budgeted.budgetTokens} tokens).`,
                    "warning",
                );
            }
            const messages = budgeted.messages;
            const stepRequestStart = performance.now();
            if (startupMs === undefined) {
                startupMs = stepRequestStart - turnStart;
                sink.onStartupPhase?.("connecting_model");
            }

            // Local step accumulators: NEVER committed to NativeContext until step completes cleanly (R14!)
            let assistantText = "";
            let reasoningText = "";
            let streamedText = false;
            let streamedReasoning = false;
            const thinkingBlocks: NativeReasoningBlock[] = [];
            const collectedToolCalls: CollectedToolCall[] = [];
            let stepFirstEmitAt: number | undefined;
            let sawDone = false;

            const stream = channel.stream({
                model,
                messages,
                tools,
                ...compactObject({
                    reasoningEffort: params.getReasoningEffort(),
                    threadId: params.threadId,
                }),
                signal,
            });

            for await (const chunk of stream) {
                if (signal.aborted) return makeOutcome("aborted");

                if (
                    stepFirstEmitAt === undefined &&
                    (chunk.type === "text_delta" ||
                        chunk.type === "thinking_delta" ||
                        chunk.type === "tool_call")
                ) {
                    stepFirstEmitAt = performance.now();
                    if (ttftMs === undefined) ttftMs = stepFirstEmitAt - stepRequestStart;
                }

                switch (chunk.type) {
                    case "text_delta":
                        assistantText += chunk.delta;
                        streamedText = true;
                        sink.onTextDelta(chunk.delta, segmentIndex);
                        break;
                    case "thinking_delta":
                        reasoningText += chunk.delta;
                        if (sink.onReasoningDelta) {
                            streamedReasoning = true;
                            sink.onReasoningDelta(chunk.delta);
                        }
                        break;
                    case "thinking_block":
                        thinkingBlocks.push(chunk.block);
                        break;
                    case "tool_call":
                        collectedToolCalls.push({
                            id: chunk.id,
                            ...(chunk.itemId ? { itemId: chunk.itemId } : {}),
                            name: chunk.name,
                            arguments: chunk.arguments,
                            ...(chunk.parseError ? { parseError: chunk.parseError } : {}),
                            ...(chunk.rawArguments !== undefined
                                ? { rawArguments: chunk.rawArguments }
                                : {}),
                        });
                        break;
                    case "usage":
                        hasUsage = true;
                        latestInputTokens = chunk.inputTokens;
                        cumulativeOutputTokens += chunk.outputTokens;
                        if (chunk.cachedTokens !== undefined) {
                            latestCachedTokens = chunk.cachedTokens;
                        }
                        sink.onUsage?.({
                            inputTokens: chunk.inputTokens,
                            outputTokens: chunk.outputTokens,
                            ...(chunk.cachedTokens !== undefined
                                ? { cachedTokens: chunk.cachedTokens }
                                : {}),
                            totalTokens: chunk.inputTokens + chunk.outputTokens,
                            ...(params.contextWindow
                                ? { contextWindow: params.contextWindow }
                                : {}),
                        });
                        break;
                    case "incomplete":
                        sink.onStatusNote?.(
                            `Model response incomplete (${chunk.reason})`,
                            "warning",
                        );
                        break;
                    case "done":
                        sawDone = true;
                        break;
                }
            }

            if (stepFirstEmitAt !== undefined) {
                generationMsRaw += Math.max(0, performance.now() - stepFirstEmitAt);
            }

            if (signal.aborted || !sawDone) {
                return signal.aborted
                    ? makeOutcome("aborted")
                    : makeOutcome("failed", { error: "Model stream terminated before completion" });
            }

            if (reasoningText && !streamedReasoning) sink.onReasoning?.(reasoningText);
            if (assistantText && !streamedText) {
                sink.onAssistantMessage?.(assistantText, segmentIndex);
            }

            if (collectedToolCalls.length === 0) {
                if (assistantText || reasoningText || thinkingBlocks.length > 0) {
                    context.appendAssistant({
                        content: assistantText,
                        thinkingBlocks,
                        ...(reasoningText ? { reasoningContent: reasoningText } : {}),
                    });
                }

                if (step < maxSteps - 1) {
                    const pendingSteers = drainSteers();
                    if (pendingSteers.length > 0) {
                        segmentIndex += 1;
                        sink.onSteerApplied?.(segmentIndex);
                        context.appendUser({
                            role: "user",
                            content: pendingSteers.map((s) => s.prompt).join("\n\n"),
                        });
                        continue;
                    }
                }
                return makeOutcome("completed");
            }

            // Validate tool calls with StrictSchema + Ajv BEFORE invoking any tool executor
            const preparedCalls = collectedToolCalls.map((call) => {
                if (call.parseError) {
                    return {
                        call,
                        validatedArgs: call.arguments,
                        validationError: call.parseError,
                    };
                }
                const descriptor = toolMap.get(call.name);
                if (!descriptor) {
                    return {
                        call,
                        validatedArgs: call.arguments,
                        validationError: `Unknown tool "${call.name}"`,
                    };
                }
                const checked = validateToolArgs(descriptor.inputSchema, call.arguments);
                return checked.ok
                    ? { call, validatedArgs: checked.value }
                    : {
                          call,
                          validatedArgs: call.arguments,
                          validationError: `Invalid tool arguments for "${call.name}": ${checked.errors.join("; ")}`,
                      };
            });

            const protocolToolCalls: NativeToolCall[] = preparedCalls.map((p) => ({
                id: p.call.id,
                ...(p.call.itemId ? { itemId: p.call.itemId } : {}),
                name: p.call.name,
                arguments: p.validatedArgs,
            }));
            context.appendAssistant({
                content: assistantText,
                thinkingBlocks,
                ...(reasoningText ? { reasoningContent: reasoningText } : {}),
                toolCalls: protocolToolCalls,
            });

            const toolBatchStart = performance.now();
            let abortedDuringTools = false;

            for (const { call, validatedArgs, validationError } of preparedCalls) {
                if (signal.aborted) {
                    abortedDuringTools = true;
                    recordToolFailure(
                        call,
                        validatedArgs,
                        "cancelled",
                        "Tool call cancelled due to turn abort.",
                    );
                    continue;
                }
                if (validationError || !toolExecutor) {
                    recordToolFailure(
                        call,
                        validatedArgs,
                        "failed",
                        validationError ?? `Tool executor unavailable for "${call.name}"`,
                    );
                    continue;
                }

                sink.onToolCall({
                    callId: call.id,
                    toolName: call.name,
                    input: validatedArgs,
                    status: "running",
                });

                try {
                    const result = await toolExecutor.callTool(call.name, validatedArgs, signal);
                    sink.onToolResult({
                        callId: call.id,
                        toolName: call.name,
                        output: result.output,
                        ...(result.structured !== undefined
                            ? { structured: result.structured }
                            : {}),
                        ...(result.isError ? { isError: true } : {}),
                    });
                    context.appendToolResult({
                        toolCallId: call.id,
                        toolName: call.name,
                        content: clipToolOutputForContext(result.output, params.contextWindow),
                        ...(result.isError ? { isError: true } : {}),
                    });
                } catch (toolErr: unknown) {
                    const aborted = isAbortError(toolErr, signal);
                    if (aborted) abortedDuringTools = true;
                    recordToolFailure(
                        call,
                        validatedArgs,
                        aborted ? "cancelled" : "failed",
                        aborted
                            ? "Tool call cancelled due to turn abort."
                            : toolErr instanceof Error
                              ? toolErr.message
                              : String(toolErr),
                        true,
                    );
                }
            }

            toolMsRaw += Math.max(0, performance.now() - toolBatchStart);
            if (abortedDuringTools || signal.aborted) return makeOutcome("aborted");

            // Never append a dangling steer on the final maxSteps iteration
            if (step < maxSteps - 1) {
                const midTurnSteers = drainSteers();
                if (midTurnSteers.length > 0) {
                    segmentIndex += 1;
                    sink.onSteerApplied?.(segmentIndex);
                    context.appendUser({
                        role: "user",
                        content: midTurnSteers.map((s) => s.prompt).join("\n\n"),
                    });
                }
            }
        }

        return makeOutcome("failed", {
            error: `Native agent loop reached maximum step limit (${maxSteps})`,
        });
    } catch (err: unknown) {
        if (isAbortError(err, signal)) return makeOutcome("aborted");
        const normalized = normalizeDriverError(err);
        return makeOutcome("failed", {
            error: normalized.message,
            usageLimitResetAt: normalized.usageLimitResetAt,
        });
    }
}
