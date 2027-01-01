import { randomUUID } from "node:crypto";

import { type JsonObject, type ReasoningEffort } from "@portable-devshell/harness-contracts";
import { DriverError, asNumber, asString, isRecord } from "@portable-devshell/harness-driver-core";
import OpenAI from "openai";

import {
    buildStrictToolList,
    isStrictFallbackCandidateError,
    isStrictModeDisabled,
    makeStrictFallbackKey,
    markStrictModeDisabled,
} from "../StrictSchema.js";
import {
    makeToolCallChunk,
    makeUsageChunk,
    normalizeBaseUrl,
    posNum,
    type ChannelOptions,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
    type NativeContentPart,
} from "../Types.js";

function mapOpenAiEffort(
    effort?: ReasoningEffort,
): "low" | "medium" | "high" | "xhigh" | undefined {
    if (!effort) return undefined;
    return effort === "max" ? "xhigh" : effort;
}

function toDataUrl(part: Extract<NativeContentPart, { type: "image" }>): string {
    return `data:${part.mimeType};base64,${part.base64Data}`;
}

function mapParts<T>(
    parts: readonly NativeContentPart[],
    onImage: (dataUrl: string) => T,
    onText: (text: string) => T,
): T[] {
    return parts.map((p) => (p.type === "image" ? onImage(toDataUrl(p)) : onText(p.text)));
}

function extractReasoningSummary(item: Record<string, unknown>): string {
    for (const list of [item.summary, item.content]) {
        if (!Array.isArray(list)) continue;
        const texts = list
            .map((entry) => (isRecord(entry) ? asString(entry.text) : undefined))
            .filter((t): t is string => Boolean(t));
        if (texts.length > 0) return texts.join("\n\n");
    }
    return "";
}

function createOpenAiClient(options: ChannelOptions): { baseUrl: string; client: OpenAI } {
    const baseUrl = normalizeBaseUrl(options.baseUrl, "https://api.openai.com/v1");
    const client = new OpenAI({
        apiKey: options.apiKey || "no-key",
        baseURL: baseUrl,
        ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
        maxRetries: 2,
    });
    return { baseUrl, client };
}

async function* withStrictFallback(
    provider: "openai-responses" | "openai-chat",
    baseUrl: string,
    model: string,
    runAttempt: (
        useStrict: boolean,
        markEmitted: () => void,
    ) => AsyncIterable<ModelStreamChunk> & { usedStrictTools: boolean },
): AsyncIterable<ModelStreamChunk> {
    const fallbackKey = makeStrictFallbackKey(provider, baseUrl, model);
    let useStrict = !isStrictModeDisabled(fallbackKey);

    while (true) {
        let emitted = false;
        const attempt = runAttempt(useStrict, () => {
            emitted = true;
        });
        try {
            for await (const chunk of attempt) {
                yield chunk;
            }
            return;
        } catch (err: unknown) {
            const status = isRecord(err) && typeof err.status === "number" ? err.status : undefined;
            if (
                !emitted &&
                attempt.usedStrictTools &&
                useStrict &&
                isStrictFallbackCandidateError(
                    status,
                    err instanceof Error ? err.message : String(err),
                )
            ) {
                markStrictModeDisabled(fallbackKey);
                useStrict = false;
                continue;
            }
            throw err;
        }
    }
}

function buildResponsesBody(
    req: ModelStreamRequest,
    useStrictTools: boolean,
): {
    readonly body: OpenAI.Responses.ResponseCreateParamsStreaming;
    readonly usedStrictTools: boolean;
} {
    const sys: string[] = [];
    const input: OpenAI.Responses.ResponseInputItem[] = [];

    for (const msg of req.messages) {
        if (msg.role === "system") {
            if (msg.content) sys.push(msg.content);
        } else if (msg.role === "user") {
            input.push({
                type: "message",
                role: "user",
                content: msg.contentParts?.length
                    ? mapParts<OpenAI.Responses.ResponseInputContent>(
                          msg.contentParts,
                          (url) => ({
                              type: "input_image",
                              image_url: url,
                              detail: "auto",
                          }),
                          (text) => ({ type: "input_text", text }),
                      )
                    : msg.content,
            });
        } else if (msg.role === "assistant") {
            for (const block of msg.thinkingBlocks ?? []) {
                if (block.type === "thinking" && block.providerData?.type === "reasoning") {
                    const pd = block.providerData;
                    const reasoningItem: OpenAI.Responses.ResponseReasoningItem = Object.assign(
                        {
                            id: typeof pd.id === "string" ? pd.id : "",
                            type: "reasoning" as const,
                            summary: [] as OpenAI.Responses.ResponseReasoningItem.Summary[],
                        },
                        pd,
                    );
                    input.push(reasoningItem);
                }
            }
            if (msg.content) {
                input.push({ type: "message", role: "assistant", content: msg.content });
            }
            for (const call of msg.toolCalls ?? []) {
                input.push({
                    type: "function_call",
                    ...(call.itemId?.startsWith("fc_") ? { id: call.itemId } : {}),
                    call_id: call.id,
                    name: call.name,
                    status: "completed",
                    arguments: JSON.stringify(call.arguments),
                });
            }
        } else {
            input.push({
                type: "function_call_output",
                call_id: msg.toolCallId ?? "unknown",
                output: msg.content,
            });
        }
    }

    const effort = mapOpenAiEffort(req.reasoningEffort);
    const { tools, usedStrictTools } = buildStrictToolList<OpenAI.Responses.FunctionTool>(
        req.tools,
        useStrictTools,
        (tool, parameters, strict): OpenAI.Responses.FunctionTool => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            strict,
            parameters,
        }),
    );

    const body: OpenAI.Responses.ResponseCreateParamsStreaming = {
        model: req.model,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        ...(req.threadId ? { prompt_cache_key: req.threadId } : {}),
        ...(effort ? { reasoning: { effort } } : {}),
        ...(posNum(req.maxTokens) !== undefined
            ? { max_output_tokens: posNum(req.maxTokens) }
            : {}),
        ...(sys.length > 0 ? { instructions: sys.join("\n\n") } : {}),
        ...(tools.length > 0 ? { tools: [...tools] } : {}),
        input,
    };

    return {
        body,
        usedStrictTools,
    };
}

interface ExtendedChatAssistantMessage
    extends OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam {
    reasoning_content?: string;
}

function buildChatBody(
    req: ModelStreamRequest,
    useStrictTools: boolean,
): {
    readonly body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
    readonly usedStrictTools: boolean;
} {
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = req.messages.map(
        (msg): OpenAI.Chat.Completions.ChatCompletionMessageParam => {
            if (msg.role === "assistant") {
                const toolCalls:
                    OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] | undefined =
                    msg.toolCalls?.map((call) => ({
                        id: call.id,
                        type: "function",
                        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                    }));
                const assistantMsg: ExtendedChatAssistantMessage = {
                    role: "assistant",
                    content: msg.content || (toolCalls?.length ? null : ""),
                    ...(msg.reasoningContent ? { reasoning_content: msg.reasoningContent } : {}),
                    ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
                };
                return assistantMsg;
            }
            if (msg.role === "tool") {
                return {
                    role: "tool",
                    tool_call_id: msg.toolCallId ?? "unknown",
                    content: msg.content,
                };
            }
            if (msg.role === "system") {
                return { role: "system", content: msg.content };
            }
            if (msg.contentParts?.length) {
                return {
                    role: "user",
                    content: mapParts<OpenAI.Chat.Completions.ChatCompletionContentPart>(
                        msg.contentParts,
                        (url) => ({ type: "image_url", image_url: { url } }),
                        (text) => ({ type: "text", text }),
                    ),
                };
            }
            return { role: "user", content: msg.content };
        },
    );

    const effort = mapOpenAiEffort(req.reasoningEffort);
    const { tools, usedStrictTools } =
        buildStrictToolList<OpenAI.Chat.Completions.ChatCompletionTool>(
            req.tools,
            useStrictTools,
            (tool, parameters, strict): OpenAI.Chat.Completions.ChatCompletionTool => ({
                type: "function",
                function: {
                    name: tool.name,
                    description: tool.description,
                    ...(strict ? { strict: true } : {}),
                    parameters,
                },
            }),
        );

    const body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
        model: req.model,
        stream: true,
        stream_options: { include_usage: true },
        messages,
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(posNum(req.maxTokens) !== undefined ? { max_tokens: posNum(req.maxTokens) } : {}),
        ...(tools.length > 0 ? { tools: [...tools] } : {}),
    };

    return {
        body,
        usedStrictTools,
    };
}

export class OpenAiResponsesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly client: OpenAI;

    constructor(options: ChannelOptions = {}) {
        const created = createOpenAiClient(options);
        this.baseUrl = created.baseUrl;
        this.client = created.client;
    }

    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        return withStrictFallback(
            "openai-responses",
            this.baseUrl,
            request.model,
            (useStrict, markEmitted) => {
                const { body, usedStrictTools } = buildResponsesBody(request, useStrict);
                const client = this.client;
                const iter = (async function* (): AsyncIterable<ModelStreamChunk> {
                    const stream = await client.responses.create(body, {
                        signal: request.signal,
                    });
                    const activeCalls = new Map<
                        string,
                        { callId: string; itemId?: string; name: string; args: string }
                    >();
                    const emittedCallIds = new Set<string>();
                    let sawTerminal = false;

                    for await (const rawEvent of stream) {
                        const ev: Record<string, unknown> = isRecord(rawEvent) ? rawEvent : {};
                        const type = asString(ev.type) ?? "";

                        if (type === "response.output_text.delta") {
                            const delta = asString(ev.delta);
                            if (delta) {
                                markEmitted();
                                yield { type: "text_delta", delta };
                            }
                        } else if (
                            type === "response.reasoning_summary_text.delta" ||
                            type === "response.reasoning_text.delta"
                        ) {
                            const delta = asString(ev.delta);
                            if (delta) {
                                markEmitted();
                                yield { type: "thinking_delta", delta };
                            }
                        } else if (type === "response.output_item.added") {
                            const item = isRecord(ev.item) ? ev.item : undefined;
                            if (item?.type === "function_call") {
                                const itemId = asString(item.id);
                                const callId = asString(item.call_id) ?? itemId ?? "";
                                if (callId) {
                                    activeCalls.set(itemId ?? callId, {
                                        callId,
                                        ...(itemId ? { itemId } : {}),
                                        name: asString(item.name) ?? "",
                                        args:
                                            typeof item.arguments === "string"
                                                ? item.arguments
                                                : "",
                                    });
                                }
                            }
                        } else if (type === "response.function_call_arguments.delta") {
                            const entry = activeCalls.get(asString(ev.item_id) ?? "");
                            if (entry && typeof ev.delta === "string") entry.args += ev.delta;
                        } else if (type === "response.output_item.done") {
                            const item = isRecord(ev.item) ? ev.item : undefined;
                            if (item?.type === "function_call") {
                                const itemId = asString(item.id);
                                const key = itemId ?? asString(item.call_id) ?? "";
                                const tracked = activeCalls.get(key);
                                activeCalls.delete(key);
                                const callId =
                                    asString(item.call_id) ??
                                    tracked?.callId ??
                                    itemId ??
                                    `call_${randomUUID().slice(0, 8)}`;
                                const name = asString(item.name) ?? tracked?.name ?? "";
                                const rawArgs =
                                    typeof item.arguments === "string"
                                        ? item.arguments
                                        : (tracked?.args ?? "");
                                if (!emittedCallIds.has(callId)) {
                                    emittedCallIds.add(callId);
                                    markEmitted();
                                    yield makeToolCallChunk(callId, name, rawArgs, {
                                        ...(itemId ? { itemId } : {}),
                                    });
                                }
                            } else if (item?.type === "reasoning") {
                                markEmitted();
                                yield {
                                    type: "thinking_block",
                                    block: {
                                        type: "thinking",
                                        thinking: extractReasoningSummary(item),
                                        providerData: item as JsonObject,
                                    },
                                };
                            }
                        } else if (
                            type === "response.completed" ||
                            type === "response.incomplete" ||
                            type === "response.done"
                        ) {
                            sawTerminal = true;
                            const resp = isRecord(ev.response) ? ev.response : undefined;
                            const usage = resp && isRecord(resp.usage) ? resp.usage : undefined;
                            if (usage) {
                                const details = isRecord(usage.input_tokens_details)
                                    ? usage.input_tokens_details
                                    : undefined;
                                yield makeUsageChunk(
                                    asNumber(usage.input_tokens) ?? 0,
                                    asNumber(usage.output_tokens) ?? 0,
                                    asNumber(details?.cached_tokens),
                                );
                            }
                            if (type === "response.incomplete") {
                                const inc =
                                    resp && isRecord(resp.incomplete_details)
                                        ? asString(resp.incomplete_details.reason)
                                        : undefined;
                                yield { type: "incomplete", reason: inc ?? "incomplete" };
                            }
                            yield { type: "done" };
                        } else if (type === "response.failed" || type === "error") {
                            const errObj = isRecord(ev.error)
                                ? ev.error
                                : isRecord(ev.response) && isRecord(ev.response.error)
                                  ? ev.response.error
                                  : undefined;
                            throw new DriverError(
                                "driver.failed",
                                asString(errObj?.message) ??
                                    "OpenAI Responses stream reported error",
                                false,
                            );
                        }
                    }

                    if (!sawTerminal) {
                        throw new DriverError(
                            "driver.stream_interrupted",
                            "OpenAI Responses stream ended before terminal event",
                            true,
                        );
                    }
                })();
                return Object.assign(iter, { usedStrictTools });
            },
        );
    }
}

export class OpenAiChatChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly client: OpenAI;

    constructor(options: ChannelOptions = {}) {
        const created = createOpenAiClient(options);
        this.baseUrl = created.baseUrl;
        this.client = created.client;
    }

    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        return withStrictFallback(
            "openai-chat",
            this.baseUrl,
            request.model,
            (useStrict, markEmitted) => {
                const { body, usedStrictTools } = buildChatBody(request, useStrict);
                const client = this.client;
                const iter = (async function* (): AsyncIterable<ModelStreamChunk> {
                    const stream = await client.chat.completions.create(body, {
                        signal: request.signal,
                    });
                    const pendingCalls = new Map<
                        number,
                        { id: string; name: string; rawArgs: string }
                    >();
                    const callNonce = randomUUID().slice(0, 8);
                    let sawFinish = false;
                    let finishReason: string | undefined;

                    for await (const rawChunk of stream) {
                        const chunk: Record<string, unknown> = isRecord(rawChunk) ? rawChunk : {};
                        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
                        const choice = isRecord(choices[0]) ? choices[0] : undefined;
                        const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;

                        if (delta) {
                            const reasoning =
                                asString(delta.reasoning_content) ?? asString(delta.reasoning);
                            if (reasoning) {
                                markEmitted();
                                yield { type: "thinking_delta", delta: reasoning };
                            }
                            const content = asString(delta.content);
                            if (content) {
                                markEmitted();
                                yield { type: "text_delta", delta: content };
                            }
                            if (Array.isArray(delta.tool_calls)) {
                                for (const rawTc of delta.tool_calls) {
                                    if (!isRecord(rawTc)) continue;
                                    const idx = asNumber(rawTc.index) ?? 0;
                                    const existing = pendingCalls.get(idx) ?? {
                                        id: asString(rawTc.id) ?? `call_${callNonce}_${idx}`,
                                        name: "",
                                        rawArgs: "",
                                    };
                                    if (asString(rawTc.id)) existing.id = asString(rawTc.id)!;
                                    const fn = isRecord(rawTc.function)
                                        ? rawTc.function
                                        : undefined;
                                    if (fn) {
                                        if (asString(fn.name)) existing.name += asString(fn.name)!;
                                        if (typeof fn.arguments === "string") {
                                            existing.rawArgs += fn.arguments;
                                        }
                                    }
                                    pendingCalls.set(idx, existing);
                                }
                            }
                        }

                        if (choice && asString(choice.finish_reason)) {
                            sawFinish = true;
                            finishReason = asString(choice.finish_reason);
                        }

                        const usage = isRecord(chunk.usage) ? chunk.usage : undefined;
                        if (usage) {
                            const details = isRecord(usage.prompt_tokens_details)
                                ? usage.prompt_tokens_details
                                : undefined;
                            yield makeUsageChunk(
                                asNumber(usage.prompt_tokens) ?? 0,
                                asNumber(usage.completion_tokens) ?? 0,
                                asNumber(details?.cached_tokens),
                            );
                        }
                    }

                    // R14: stream drop before finish_reason must never commit truncated half-sentences
                    if (!sawFinish) {
                        throw new DriverError(
                            "driver.stream_interrupted",
                            "OpenAI Chat Completions stream ended before finish_reason",
                            true,
                        );
                    }

                    for (const idx of Array.from(pendingCalls.keys()).sort((a, b) => a - b)) {
                        const tc = pendingCalls.get(idx)!;
                        markEmitted();
                        yield makeToolCallChunk(tc.id, tc.name, tc.rawArgs);
                    }
                    if (finishReason === "length") {
                        yield { type: "incomplete", reason: "max_tokens" };
                    }
                    yield { type: "done" };
                })();
                return Object.assign(iter, { usedStrictTools });
            },
        );
    }
}
