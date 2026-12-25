import type {
    ApprovalProfile,
    JsonObject,
    JsonValue,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor } from "@portable-devshell/harness-driver-core";

import {
    classifyHttpError,
    classifyStreamError,
    computeRetryDelayMs,
    DEFAULT_MAX_RETRIES,
    DEFAULT_MAX_RETRY_DELAY_MS,
    DEFAULT_RETRY_BASE_DELAY_MS,
    isAbortError,
    isContextOverflowError,
    isRetryableModelError,
    ModelProviderError,
    StreamInterruptedError,
} from "./ModelErrors.js";

export interface CompiledThinkingBlock {
    readonly type: "thinking";
    readonly thinking: string;
    readonly signature?: string;
    /** Opaque provider reasoning item (e.g. OpenAI Responses reasoning object with encrypted_content). */
    readonly providerData?: JsonObject;
}

export interface CompiledRedactedThinkingBlock {
    readonly type: "redacted_thinking";
    readonly data: string;
}

export type CompiledReasoningBlock = CompiledThinkingBlock | CompiledRedactedThinkingBlock;

export interface CompiledToolCall {
    id: string;
    /** Optional provider-specific item ID (e.g. OpenAI Responses `fc_*`). */
    itemId?: string;
    name: string;
    arguments: JsonValue;
}

export interface CompiledTextPart {
    readonly type: "text";
    readonly text: string;
}

export interface CompiledImagePart {
    readonly type: "image";
    readonly mimeType: string;
    readonly dataUrl: string;
    readonly base64Data: string;
    readonly name?: string;
}

export type CompiledContentPart = CompiledTextPart | CompiledImagePart;

export interface CompiledMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    contentParts?: readonly CompiledContentPart[];
    thinkingBlocks?: readonly CompiledReasoningBlock[];
    reasoningContent?: string;
    toolCallId?: string;
    isError?: boolean;
    toolCalls?: CompiledToolCall[];
}

export type ModelStreamChunk =
    | {
          type: "thinking_delta";
          delta: string;
      }
    | {
          type: "thinking_block";
          block: CompiledReasoningBlock;
      }
    | {
          type: "text_delta";
          delta: string;
      }
    | {
          type: "tool_call";
          id: string;
          itemId?: string;
          name: string;
          arguments: JsonValue;
          parseError?: string;
          rawArguments?: string;
      }
    | {
          type: "usage";
          inputTokens: number;
          outputTokens: number;
          cachedTokens?: number;
          cacheCreationTokens?: number;
      }
    | {
          type: "incomplete";
          reason: string;
      }
    | {
          type: "done";
      };

export interface ModelStreamRequest {
    model: string;
    messages: readonly CompiledMessage[];
    tools: readonly DriverToolDescriptor[];
    reasoningEffort?: ReasoningEffort;
    approvalProfile?: ApprovalProfile;
    threadId?: string;
    maxTokens?: number;
    signal: AbortSignal;
}

export interface ModelChannel {
    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk>;
}

export type FetchLike = typeof fetch;

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;
const ANTHROPIC_MAX_TOKENS_CEILING = 64_000;

interface SseEvent {
    event?: string;
    data: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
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
        const result: JsonObject = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                result[key] = toJsonValue(entry);
            }
        }
        return result;
    }
    return String(value);
}

function toJsonObject(value: Record<string, unknown>): JsonObject {
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
            result[key] = toJsonValue(entry);
        }
    }
    return result;
}

interface ParsedToolArgumentsSuccess {
    readonly ok: true;
    readonly value: JsonValue;
}

interface ParsedToolArgumentsFailure {
    readonly ok: false;
    readonly error: string;
    readonly raw: string;
}

type ParsedToolArguments = ParsedToolArgumentsSuccess | ParsedToolArgumentsFailure;

function parseToolArguments(raw: string): ParsedToolArguments {
    const trimmed = raw.trim();
    if (!trimmed) {
        return { ok: true, value: {} };
    }
    try {
        return { ok: true, value: toJsonValue(JSON.parse(trimmed)) };
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            error: `Invalid JSON arguments: ${reason}`,
            raw: trimmed,
        };
    }
}

function readNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function createAbortError(signal?: AbortSignal): Error {
    if (signal?.reason instanceof Error) {
        return signal.reason;
    }
    const err = new Error("Model stream aborted");
    err.name = "AbortError";
    return err;
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (signal.aborted) {
        throw createAbortError(signal);
    }
    await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(createAbortError(signal));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function parseSseBlock(block: string): SseEvent | undefined {
    const lines = block.split("\n");
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const rawLine of lines) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line || line.startsWith(":")) continue;
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
        if (value.startsWith(" ")) {
            value = value.slice(1);
        }
        if (field === "event") {
            eventName = value;
        } else if (field === "data") {
            dataLines.push(value);
        }
    }

    if (dataLines.length === 0) return undefined;
    return {
        event: eventName,
        data: dataLines.join("\n"),
    };
}

async function readChunkWithIdleTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal?: AbortSignal,
    idleTimeoutMs?: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (signal?.aborted) {
        throw createAbortError(signal);
    }
    if (idleTimeoutMs === undefined || idleTimeoutMs <= 0) {
        return await reader.read();
    }

    return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        let settled = false;

        const cleanup = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        };

        const onAbort = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            void reader.cancel().catch(() => {});
            reject(createAbortError(signal));
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            void reader.cancel().catch(() => {});
            reject(
                new StreamInterruptedError(
                    `Model SSE stream timed out after ${idleTimeoutMs}ms waiting for next chunk`,
                ),
            );
        }, idleTimeoutMs);
        timer.unref?.();

        signal?.addEventListener("abort", onAbort, { once: true });

        reader.read().then(
            (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            },
            (error: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (signal?.aborted) {
                    reject(createAbortError(signal));
                } else {
                    reject(error);
                }
            },
        );
    });
}

export async function* parseSseStream(
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    idleTimeoutMs?: number,
): AsyncGenerator<SseEvent> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let cursor = 0;
    let pendingCr = false;

    const appendNormalizedChunk = (decoded: string, flush: boolean): number => {
        let text = pendingCr ? `\r${decoded}` : decoded;
        pendingCr = false;
        if (!flush && text.endsWith("\r")) {
            pendingCr = true;
            text = text.slice(0, -1);
        }
        const normalized = text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
        const prevLen = buffer.length;
        if (normalized.length > 0) {
            buffer += normalized;
        }
        return prevLen;
    };

    const onAbort = (): void => {
        void reader.cancel().catch(() => {});
    };
    if (signal) {
        if (signal.aborted) {
            onAbort();
            throw createAbortError(signal);
        }
        signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
        while (true) {
            if (signal?.aborted) {
                throw createAbortError(signal);
            }
            const { value, done } = await readChunkWithIdleTimeout(reader, signal, idleTimeoutMs);
            if (done) break;
            const prevLen = appendNormalizedChunk(decoder.decode(value, { stream: true }), false);

            let searchFrom = Math.max(cursor, prevLen - 1);
            let boundary = buffer.indexOf("\n\n", searchFrom);
            while (boundary !== -1) {
                const rawBlock = buffer.slice(cursor, boundary);
                cursor = boundary + 2;
                const parsed = parseSseBlock(rawBlock);
                if (parsed) {
                    yield parsed;
                }
                searchFrom = cursor;
                boundary = buffer.indexOf("\n\n", searchFrom);
            }

            if (cursor > 0) {
                buffer = buffer.slice(cursor);
                cursor = 0;
            }
        }

        const prevLen = appendNormalizedChunk(decoder.decode(), true);
        let searchFrom = Math.max(cursor, prevLen - 1);
        let boundary = buffer.indexOf("\n\n", searchFrom);
        while (boundary !== -1) {
            const rawBlock = buffer.slice(cursor, boundary);
            cursor = boundary + 2;
            const parsed = parseSseBlock(rawBlock);
            if (parsed) {
                yield parsed;
            }
            searchFrom = cursor;
            boundary = buffer.indexOf("\n\n", searchFrom);
        }
        const remaining = cursor > 0 ? buffer.slice(cursor) : buffer;
        if (remaining.trim().length > 0) {
            const parsed = parseSseBlock(remaining);
            if (parsed) {
                yield parsed;
            }
        }
    } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
    }
}

interface RetryStreamOptions {
    maxRetries: number;
    retryBaseDelayMs: number;
    maxRetryDelayMs: number;
    signal: AbortSignal;
}

function isOutputEmittingChunk(chunk: ModelStreamChunk): boolean {
    return (
        chunk.type === "text_delta" ||
        chunk.type === "thinking_delta" ||
        chunk.type === "thinking_block" ||
        chunk.type === "tool_call"
    );
}

async function* streamWithRetry(
    options: RetryStreamOptions,
    attemptStream: () => AsyncIterable<ModelStreamChunk>,
): AsyncIterable<ModelStreamChunk> {
    const maxRetries = Math.max(0, options.maxRetries);
    for (let attempt = 0; ; attempt += 1) {
        if (options.signal.aborted) {
            throw createAbortError(options.signal);
        }
        let emittedOutput = false;
        try {
            for await (const chunk of attemptStream()) {
                if (isOutputEmittingChunk(chunk)) {
                    emittedOutput = true;
                }
                yield chunk;
            }
            return;
        } catch (error: unknown) {
            if (options.signal.aborted || isAbortError(error)) {
                throw createAbortError(options.signal);
            }
            if (isContextOverflowError(error)) {
                throw error;
            }
            if (emittedOutput) {
                if (error instanceof StreamInterruptedError) {
                    throw error;
                }
                if (isRetryableModelError(error)) {
                    throw new StreamInterruptedError(
                        error instanceof Error ? error.message : String(error),
                        {
                            cause: error,
                            ...(error instanceof ModelProviderError
                                ? {
                                      status: error.status,
                                      headers: error.headers,
                                      code: error.code,
                                  }
                                : {}),
                        },
                    );
                }
                throw error;
            }
            if (!isRetryableModelError(error)) {
                throw error;
            }
            if (attempt >= maxRetries) {
                if (maxRetries > 0) {
                    if (error instanceof StreamInterruptedError) {
                        throw new StreamInterruptedError(error.message, {
                            status: error.status,
                            headers: error.headers,
                            code: error.code,
                            cause: error.cause ?? error,
                            retriesExhausted: true,
                        });
                    }
                    if (error instanceof ModelProviderError) {
                        throw new ModelProviderError(error.message, {
                            status: error.status,
                            headers: error.headers,
                            retryable: error.retryable,
                            code: error.code,
                            cause: error.cause ?? error,
                            retriesExhausted: true,
                        });
                    }
                    throw new ModelProviderError(
                        error instanceof Error ? error.message : String(error),
                        {
                            retryable: true,
                            cause: error,
                            retriesExhausted: true,
                        },
                    );
                }
                throw error;
            }
            const delayMs = computeRetryDelayMs(error, attempt, {
                baseDelayMs: options.retryBaseDelayMs,
                maxRetryDelayMs: options.maxRetryDelayMs,
            });
            await sleepWithAbort(delayMs, options.signal);
        }
    }
}

function normalizeBaseUrl(baseUrl: string): string {
    return baseUrl.replace(/\/+$/u, "");
}

function buildResponsesEndpoint(baseUrl: string): string {
    const clean = normalizeBaseUrl(baseUrl);
    if (clean.endsWith("/responses")) return clean;
    return `${clean}/responses`;
}

function buildChatCompletionsEndpoint(baseUrl: string): string {
    const clean = normalizeBaseUrl(baseUrl);
    if (clean.endsWith("/chat/completions")) return clean;
    if (clean.endsWith("/responses")) {
        return `${clean.slice(0, -"/responses".length)}/chat/completions`;
    }
    return `${clean}/chat/completions`;
}

function buildAnthropicEndpoint(baseUrl: string): string {
    const clean = normalizeBaseUrl(baseUrl);
    if (clean.endsWith("/messages")) return clean;
    if (clean.endsWith("/v1")) return `${clean}/messages`;
    return `${clean}/v1/messages`;
}

function mapOpenAiReasoningEffort(effort: ReasoningEffort): string | undefined {
    switch (effort) {
        case "none":
            return undefined;
        case "low":
            return "low";
        case "medium":
            return "medium";
        case "high":
            return "high";
        case "xhigh":
        case "max":
            return "xhigh";
    }
}

function extractResponsesReasoningSummary(item: Record<string, unknown>): string {
    if (Array.isArray(item.summary)) {
        const parts = item.summary
            .map((entry) => (isRecord(entry) ? readString(entry.text) : undefined))
            .filter((text): text is string => Boolean(text));
        if (parts.length > 0) {
            return parts.join("\n\n");
        }
    }
    if (Array.isArray(item.content)) {
        const parts = item.content
            .map((entry) => (isRecord(entry) ? readString(entry.text) : undefined))
            .filter((text): text is string => Boolean(text));
        if (parts.length > 0) {
            return parts.join("\n\n");
        }
    }
    return "";
}

export interface OpenAiResponsesChannelOptions {
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    mode?: "responses" | "chat";
    fallbackToChatOnNotFound?: boolean;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    maxRetryDelayMs?: number;
    idleTimeoutMs?: number;
}

export class OpenAiResponsesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly headers: Record<string, string>;
    private readonly mode: "responses" | "chat";
    private readonly fallbackToChatOnNotFound: boolean;
    private readonly fetchImpl: FetchLike;
    private readonly maxRetries: number;
    private readonly retryBaseDelayMs: number;
    private readonly maxRetryDelayMs: number;
    private readonly idleTimeoutMs: number;

    constructor(options: OpenAiResponsesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
        this.apiKey = options.apiKey;
        this.headers = { ...options.headers };
        this.mode = options.mode ?? "responses";
        this.fallbackToChatOnNotFound = options.fallbackToChatOnNotFound ?? true;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
        this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        if (this.mode === "chat") {
            yield* this.streamChatCompletions(request);
            return;
        }

        let fallbackToChat = false;
        yield* streamWithRetry(
            {
                maxRetries: this.maxRetries,
                retryBaseDelayMs: this.retryBaseDelayMs,
                maxRetryDelayMs: this.maxRetryDelayMs,
                signal: request.signal,
            },
            () =>
                this.streamResponsesAttempt(request, () => {
                    fallbackToChat = true;
                }),
        );

        if (fallbackToChat) {
            yield* this.streamChatCompletions(request);
        }
    }

    private async *streamResponsesAttempt(
        request: ModelStreamRequest,
        onFallbackToChat: () => void,
    ): AsyncIterable<ModelStreamChunk> {
        const headers = this.buildHeaders();
        const body = this.buildResponsesPayload(request);
        const response = await this.fetchImpl(buildResponsesEndpoint(this.baseUrl), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: request.signal,
        });

        if (
            this.fallbackToChatOnNotFound &&
            (response.status === 404 || response.status === 405 || response.status === 501)
        ) {
            void response.body?.cancel().catch(() => {});
            onFallbackToChat();
            return;
        }

        if (!response.ok) {
            const errorText = await response.text().catch(() => response.statusText);
            throw classifyHttpError(
                "OpenAI Responses API",
                response.status,
                errorText,
                response.headers,
            );
        }

        if (!response.body) {
            throw new StreamInterruptedError(
                "OpenAI Responses API returned an empty response body",
            );
        }

        const pendingCalls = new Map<
            string,
            { itemId: string; callId: string; name: string; argsBuffer: string }
        >();
        const emittedCalls = new Set<string>();
        const emittedEncryptedReasoningIds = new Set<string>();
        const reasoningSummaryById = new Map<string, string>();
        let sawTerminalEvent = false;
        let doneEmitted = false;

        const emitFunctionCall = (
            callId: string,
            itemId: string,
            name: string,
            rawArgs: string,
        ): ModelStreamChunk | undefined => {
            if (!callId || !name || emittedCalls.has(callId)) return undefined;
            emittedCalls.add(callId);
            const parsedArgs = parseToolArguments(rawArgs);
            if (parsedArgs.ok) {
                return {
                    type: "tool_call",
                    id: callId,
                    ...(itemId.startsWith("fc_") ? { itemId } : {}),
                    name,
                    arguments: parsedArgs.value,
                };
            }
            return {
                type: "tool_call",
                id: callId,
                ...(itemId.startsWith("fc_") ? { itemId } : {}),
                name,
                arguments: {},
                parseError: parsedArgs.error,
                rawArguments: parsedArgs.raw,
            };
        };

        for await (const sse of parseSseStream(response.body, request.signal, this.idleTimeoutMs)) {
            if (sse.data === "[DONE]") {
                break;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(sse.data);
            } catch {
                continue;
            }
            if (!isRecord(parsed)) continue;

            const eventType = readString(parsed.type) ?? sse.event ?? "";

            if (eventType === "response.output_text.delta") {
                const delta = readString(parsed.delta);
                if (delta) {
                    yield { type: "text_delta", delta };
                }
            } else if (
                eventType === "response.reasoning_summary_text.delta" ||
                eventType === "response.reasoning_text.delta"
            ) {
                const delta = readString(parsed.delta);
                if (delta) {
                    yield { type: "thinking_delta", delta };
                }
            } else if (eventType === "response.output_item.added") {
                const item = isRecord(parsed.item) ? parsed.item : undefined;
                if (item && readString(item.type) === "function_call") {
                    const itemId = readString(item.id) ?? readString(item.call_id) ?? "";
                    const callId = readString(item.call_id) ?? itemId;
                    const name = readString(item.name) ?? "";
                    if (itemId) {
                        pendingCalls.set(itemId, { itemId, callId, name, argsBuffer: "" });
                    }
                }
            } else if (eventType === "response.function_call_arguments.delta") {
                const itemId = readString(parsed.item_id) ?? "";
                const delta = readString(parsed.delta) ?? "";
                const pending = pendingCalls.get(itemId);
                if (pending && delta) {
                    pending.argsBuffer += delta;
                }
            } else if (eventType === "response.function_call_arguments.done") {
                const itemId = readString(parsed.item_id) ?? "";
                const pending = pendingCalls.get(itemId);
                const callId = readString(parsed.call_id) ?? pending?.callId ?? itemId;
                const name = readString(parsed.name) ?? pending?.name ?? "";
                const rawArgs = readString(parsed.arguments) ?? pending?.argsBuffer ?? "{}";
                const callChunk = emitFunctionCall(
                    callId,
                    pending?.itemId ?? itemId,
                    name,
                    rawArgs,
                );
                if (callChunk) {
                    yield callChunk;
                }
            } else if (eventType === "response.output_item.done") {
                const item = isRecord(parsed.item) ? parsed.item : undefined;
                if (item && readString(item.type) === "function_call") {
                    const itemId = readString(item.id) ?? "";
                    const pending = pendingCalls.get(itemId);
                    const callId = readString(item.call_id) ?? pending?.callId ?? itemId;
                    const name = readString(item.name) ?? pending?.name ?? "";
                    const rawArgs = readString(item.arguments) ?? pending?.argsBuffer ?? "{}";
                    const callChunk = emitFunctionCall(
                        callId,
                        pending?.itemId ?? itemId,
                        name,
                        rawArgs,
                    );
                    if (callChunk) {
                        yield callChunk;
                    }
                } else if (item && readString(item.type) === "reasoning") {
                    const reasoningId = readString(item.id);
                    const summaryText = extractResponsesReasoningSummary(item);
                    if (reasoningId) {
                        reasoningSummaryById.set(reasoningId, summaryText);
                    }
                    const hasEncrypted = Boolean(readString(item.encrypted_content));
                    if (hasEncrypted) {
                        if (reasoningId) {
                            emittedEncryptedReasoningIds.add(reasoningId);
                        }
                        yield {
                            type: "thinking_block",
                            block: {
                                type: "thinking",
                                thinking: summaryText,
                                providerData: toJsonObject(item),
                            },
                        };
                    }
                }
            } else if (eventType === "response.completed" || eventType === "response.incomplete") {
                sawTerminalEvent = true;
                const resp = isRecord(parsed.response) ? parsed.response : undefined;

                // Backfill reasoning items that carry encrypted_content only in terminal response.output
                if (resp && Array.isArray(resp.output)) {
                    for (const rawItem of resp.output) {
                        if (!isRecord(rawItem) || readString(rawItem.type) !== "reasoning") {
                            continue;
                        }
                        const reasoningId = readString(rawItem.id);
                        if (reasoningId && emittedEncryptedReasoningIds.has(reasoningId)) {
                            continue;
                        }
                        if (readString(rawItem.encrypted_content)) {
                            if (reasoningId) {
                                emittedEncryptedReasoningIds.add(reasoningId);
                            }
                            yield {
                                type: "thinking_block",
                                block: {
                                    type: "thinking",
                                    thinking:
                                        extractResponsesReasoningSummary(rawItem) ||
                                        (reasoningId
                                            ? (reasoningSummaryById.get(reasoningId) ?? "")
                                            : ""),
                                    providerData: toJsonObject(rawItem),
                                },
                            };
                        }
                    }
                }

                const usage = resp && isRecord(resp.usage) ? resp.usage : undefined;
                if (usage) {
                    const inputTokens = readNumber(usage.input_tokens) ?? 0;
                    const outputTokens = readNumber(usage.output_tokens) ?? 0;
                    const details = isRecord(usage.input_tokens_details)
                        ? usage.input_tokens_details
                        : undefined;
                    const cachedTokens = details ? readNumber(details.cached_tokens) : undefined;
                    yield {
                        type: "usage",
                        inputTokens,
                        outputTokens,
                        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                    };
                }

                if (eventType === "response.incomplete") {
                    const details =
                        resp && isRecord(resp.incomplete_details)
                            ? resp.incomplete_details
                            : isRecord(parsed.incomplete_details)
                              ? parsed.incomplete_details
                              : undefined;
                    const reason =
                        (details ? readString(details.reason) : undefined) ?? "incomplete";
                    // Emit any incomplete pending tool calls with truncation parse errors
                    for (const pending of pendingCalls.values()) {
                        if (pending.name && !emittedCalls.has(pending.callId)) {
                            emittedCalls.add(pending.callId);
                            yield {
                                type: "tool_call",
                                id: pending.callId,
                                ...(pending.itemId.startsWith("fc_")
                                    ? { itemId: pending.itemId }
                                    : {}),
                                name: pending.name,
                                arguments: {},
                                parseError: `Tool call truncated because response was incomplete (${reason})`,
                                rawArguments: pending.argsBuffer,
                            };
                        }
                    }
                    yield { type: "incomplete", reason };
                }

                if (!doneEmitted) {
                    doneEmitted = true;
                    yield { type: "done" };
                }
            } else if (eventType === "response.failed" || eventType === "error") {
                const errObj = isRecord(parsed.error)
                    ? parsed.error
                    : isRecord(parsed.response) && isRecord(parsed.response.error)
                      ? parsed.response.error
                      : undefined;
                const message =
                    (errObj ? readString(errObj.message) : undefined) ??
                    readString(parsed.message) ??
                    "OpenAI Responses stream error";
                throw classifyStreamError(message);
            }
        }

        if (!sawTerminalEvent) {
            throw new StreamInterruptedError(
                "OpenAI Responses stream ended before response.completed",
            );
        }
    }

    private async *streamChatCompletions(
        request: ModelStreamRequest,
    ): AsyncIterable<ModelStreamChunk> {
        yield* streamWithRetry(
            {
                maxRetries: this.maxRetries,
                retryBaseDelayMs: this.retryBaseDelayMs,
                maxRetryDelayMs: this.maxRetryDelayMs,
                signal: request.signal,
            },
            () => this.streamChatCompletionsAttempt(request),
        );
    }

    private async *streamChatCompletionsAttempt(
        request: ModelStreamRequest,
    ): AsyncIterable<ModelStreamChunk> {
        const headers = this.buildHeaders();
        const body = this.buildChatCompletionsPayload(request);
        const response = await this.fetchImpl(buildChatCompletionsEndpoint(this.baseUrl), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: request.signal,
        });

        if (!response.ok) {
            const errorText = await response.text().catch(() => response.statusText);
            throw classifyHttpError(
                "OpenAI Chat Completions API",
                response.status,
                errorText,
                response.headers,
            );
        }

        if (!response.body) {
            throw new StreamInterruptedError(
                "OpenAI Chat Completions API returned an empty response body",
            );
        }

        const pendingToolCalls = new Map<
            number,
            { id: string; name: string; argsBuffer: string }
        >();
        const toolIndexById = new Map<string, number>();
        const emittedToolIndices = new Set<number>();
        let nextFallbackIndex = 0;
        let lastActiveToolIndex = -1;
        let sawTerminalEvent = false;
        let doneEmitted = false;
        let truncatedByLength = false;

        const flushPendingToolCalls = (): ModelStreamChunk[] => {
            const chunks: ModelStreamChunk[] = [];
            const indices = [...pendingToolCalls.keys()].sort((a, b) => a - b);
            for (const index of indices) {
                if (emittedToolIndices.has(index)) continue;
                const entry = pendingToolCalls.get(index);
                if (!entry || !entry.name) continue;
                emittedToolIndices.add(index);
                if (truncatedByLength) {
                    chunks.push({
                        type: "tool_call",
                        id: entry.id || `call_${index}`,
                        name: entry.name,
                        arguments: {},
                        parseError:
                            "Tool call truncated due to max output tokens (finish_reason=length)",
                        rawArguments: entry.argsBuffer,
                    });
                    continue;
                }
                const parsedArgs = parseToolArguments(entry.argsBuffer);
                if (parsedArgs.ok) {
                    chunks.push({
                        type: "tool_call",
                        id: entry.id || `call_${index}`,
                        name: entry.name,
                        arguments: parsedArgs.value,
                    });
                } else {
                    chunks.push({
                        type: "tool_call",
                        id: entry.id || `call_${index}`,
                        name: entry.name,
                        arguments: {},
                        parseError: parsedArgs.error,
                        rawArguments: parsedArgs.raw,
                    });
                }
            }
            return chunks;
        };

        for await (const sse of parseSseStream(response.body, request.signal, this.idleTimeoutMs)) {
            if (sse.data === "[DONE]") {
                sawTerminalEvent = true;
                for (const chunk of flushPendingToolCalls()) {
                    yield chunk;
                }
                if (!doneEmitted) {
                    doneEmitted = true;
                    yield { type: "done" };
                }
                break;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(sse.data);
            } catch {
                continue;
            }
            if (!isRecord(parsed)) continue;

            if (isRecord(parsed.error)) {
                throw classifyStreamError(
                    readString(parsed.error.message) ?? "OpenAI Chat Completions stream error",
                );
            }

            if (Array.isArray(parsed.choices) && parsed.choices.length > 0) {
                const choice = parsed.choices[0];
                if (isRecord(choice)) {
                    const delta = isRecord(choice.delta) ? choice.delta : undefined;
                    if (delta) {
                        const reasoning =
                            readString(delta.reasoning_content) ?? readString(delta.reasoning);
                        if (reasoning) {
                            yield { type: "thinking_delta", delta: reasoning };
                        }
                        const content = readString(delta.content);
                        if (content) {
                            yield { type: "text_delta", delta: content };
                        }
                        if (Array.isArray(delta.tool_calls)) {
                            for (const rawTc of delta.tool_calls) {
                                if (!isRecord(rawTc)) continue;
                                const explicitIndex = readNumber(rawTc.index);
                                const id = readString(rawTc.id);
                                let index: number;
                                if (explicitIndex !== undefined) {
                                    index = explicitIndex;
                                    if (index >= nextFallbackIndex) {
                                        nextFallbackIndex = index + 1;
                                    }
                                } else if (id) {
                                    const existingIdx = toolIndexById.get(id);
                                    if (existingIdx !== undefined) {
                                        index = existingIdx;
                                    } else {
                                        index = nextFallbackIndex++;
                                    }
                                } else if (lastActiveToolIndex >= 0) {
                                    index = lastActiveToolIndex;
                                } else {
                                    index = nextFallbackIndex++;
                                }

                                lastActiveToolIndex = index;
                                const current = pendingToolCalls.get(index) ?? {
                                    id: "",
                                    name: "",
                                    argsBuffer: "",
                                };
                                if (id) {
                                    current.id = id;
                                    toolIndexById.set(id, index);
                                }
                                const fn = isRecord(rawTc.function) ? rawTc.function : undefined;
                                if (fn) {
                                    const name = readString(fn.name);
                                    if (name) {
                                        if (!current.name) {
                                            current.name = name;
                                        } else if (name !== current.name) {
                                            current.name += name;
                                        }
                                    }
                                    const args = readString(fn.arguments);
                                    if (args) current.argsBuffer += args;
                                }
                                pendingToolCalls.set(index, current);
                            }
                        }
                    }

                    const finishReason = readString(choice.finish_reason);
                    if (finishReason) {
                        if (finishReason === "error") {
                            throw new ModelProviderError("Provider finish_reason: error", {
                                retryable: true,
                            });
                        }
                        sawTerminalEvent = true;
                        if (finishReason === "length") {
                            truncatedByLength = true;
                            for (const chunk of flushPendingToolCalls()) {
                                yield chunk;
                            }
                            yield { type: "incomplete", reason: "max_output_tokens" };
                        } else if (finishReason === "content_filter") {
                            yield { type: "incomplete", reason: "content_filter" };
                        } else if (finishReason === "tool_calls" || finishReason === "stop") {
                            for (const chunk of flushPendingToolCalls()) {
                                yield chunk;
                            }
                        }
                    }
                }
            }

            if (isRecord(parsed.usage)) {
                const inputTokens = readNumber(parsed.usage.prompt_tokens) ?? 0;
                const outputTokens = readNumber(parsed.usage.completion_tokens) ?? 0;
                const details = isRecord(parsed.usage.prompt_tokens_details)
                    ? parsed.usage.prompt_tokens_details
                    : undefined;
                const cachedTokens = details ? readNumber(details.cached_tokens) : undefined;
                yield {
                    type: "usage",
                    inputTokens,
                    outputTokens,
                    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                };
            }
        }

        if (!sawTerminalEvent) {
            throw new StreamInterruptedError(
                "OpenAI Chat Completions stream ended before finish_reason or [DONE]",
            );
        }

        if (!doneEmitted) {
            yield { type: "done" };
        }
    }

    private buildHeaders(): Record<string, string> {
        const headers: Record<string, string> = {
            "content-type": "application/json",
            ...this.headers,
        };
        if (this.apiKey && !headers.authorization && !headers.Authorization) {
            headers.authorization = `Bearer ${this.apiKey}`;
        }
        return headers;
    }

    private buildResponsesPayload(request: ModelStreamRequest): JsonObject {
        const systemParts: string[] = [];
        const inputItems: JsonValue[] = [];

        for (const message of request.messages) {
            if (message.role === "system") {
                if (message.content) systemParts.push(message.content);
                continue;
            }
            if (message.role === "user") {
                if (message.contentParts && message.contentParts.length > 0) {
                    inputItems.push({
                        type: "message",
                        role: "user",
                        content: message.contentParts.map((part): JsonObject =>
                            part.type === "image"
                                ? { type: "input_image", image_url: part.dataUrl }
                                : { type: "input_text", text: part.text },
                        ),
                    });
                } else {
                    inputItems.push({
                        type: "message",
                        role: "user",
                        content: message.content,
                    });
                }
                continue;
            }
            if (message.role === "assistant") {
                if (message.thinkingBlocks) {
                    for (const block of message.thinkingBlocks) {
                        if (
                            block.type === "thinking" &&
                            block.providerData &&
                            block.providerData.type === "reasoning"
                        ) {
                            inputItems.push(block.providerData);
                        }
                    }
                }
                if (message.content) {
                    inputItems.push({
                        type: "message",
                        role: "assistant",
                        content: message.content,
                    });
                }
                if (message.toolCalls) {
                    for (const call of message.toolCalls) {
                        inputItems.push({
                            type: "function_call",
                            ...(call.itemId && call.itemId.startsWith("fc_")
                                ? { id: call.itemId }
                                : {}),
                            call_id: call.id,
                            name: call.name,
                            status: "completed",
                            arguments: JSON.stringify(call.arguments),
                        });
                    }
                }
                continue;
            }
            if (message.role === "tool") {
                inputItems.push({
                    type: "function_call_output",
                    call_id: message.toolCallId ?? "unknown",
                    output: message.content,
                });
            }
        }

        const payload: JsonObject = {
            model: request.model,
            store: false,
            stream: true,
            include: ["reasoning.encrypted_content"],
        };

        if (request.threadId) {
            payload.prompt_cache_key = request.threadId;
        }

        if (request.reasoningEffort !== undefined) {
            const effort = mapOpenAiReasoningEffort(request.reasoningEffort);
            if (effort) {
                payload.reasoning = { effort };
            }
        }

        if (request.maxTokens !== undefined && request.maxTokens > 0) {
            payload.max_output_tokens = request.maxTokens;
        }

        if (systemParts.length > 0) {
            payload.instructions = systemParts.join("\n\n");
        }

        if (request.tools.length > 0) {
            payload.tools = request.tools.map((tool) => ({
                type: "function",
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
            }));
        }

        payload.input = inputItems;

        return payload;
    }

    private buildChatCompletionsPayload(request: ModelStreamRequest): JsonObject {
        const messages: JsonValue[] = request.messages.map((message): JsonObject => {
            if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
                return {
                    role: "assistant",
                    content: message.content || null,
                    ...(message.reasoningContent !== undefined
                        ? { reasoning_content: message.reasoningContent }
                        : {}),
                    tool_calls: message.toolCalls.map((call) => ({
                        id: call.id,
                        type: "function",
                        function: {
                            name: call.name,
                            arguments: JSON.stringify(call.arguments),
                        },
                    })),
                };
            }
            if (message.role === "assistant") {
                return {
                    role: "assistant",
                    content: message.content,
                    ...(message.reasoningContent !== undefined
                        ? { reasoning_content: message.reasoningContent }
                        : {}),
                };
            }
            if (message.role === "tool") {
                return {
                    role: "tool",
                    tool_call_id: message.toolCallId ?? "unknown",
                    content: message.content,
                };
            }
            if (
                message.role === "user" &&
                message.contentParts &&
                message.contentParts.length > 0
            ) {
                return {
                    role: "user",
                    content: message.contentParts.map((part): JsonObject =>
                        part.type === "image"
                            ? { type: "image_url", image_url: { url: part.dataUrl } }
                            : { type: "text", text: part.text },
                    ),
                };
            }
            return {
                role: message.role,
                content: message.content,
            };
        });

        const payload: JsonObject = {
            model: request.model,
            stream: true,
            stream_options: { include_usage: true },
        };

        if (request.reasoningEffort !== undefined) {
            const effort = mapOpenAiReasoningEffort(request.reasoningEffort);
            if (effort) {
                payload.reasoning_effort = effort;
            }
        }

        if (request.maxTokens !== undefined && request.maxTokens > 0) {
            payload.max_tokens = request.maxTokens;
        }

        if (request.tools.length > 0) {
            payload.tools = request.tools.map((tool) => ({
                type: "function",
                function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.inputSchema,
                },
            }));
        }

        payload.messages = messages;

        return payload;
    }
}

const ANTHROPIC_THINKING_BUDGET_BY_EFFORT: Readonly<
    Record<Exclude<ReasoningEffort, "none">, number>
> = {
    low: 2048,
    medium: 6144,
    high: 12288,
    xhigh: 20480,
    max: 32768,
};

export interface AnthropicMessagesChannelOptions {
    baseUrl?: string;
    apiKey?: string;
    anthropicVersion?: string;
    maxTokens?: number;
    thinkingBudgetTokens?: number;
    headers?: Record<string, string>;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    maxRetryDelayMs?: number;
    idleTimeoutMs?: number;
}

type AnthropicActiveBlock =
    | {
          kind: "tool_use";
          id: string;
          name: string;
          partialJson: string;
          fallbackInput?: JsonValue;
      }
    | {
          kind: "thinking";
          thinking: string;
          signature: string;
      }
    | {
          kind: "redacted_thinking";
          data: string;
      };

export class AnthropicMessagesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly anthropicVersion: string;
    private readonly maxTokens: number;
    private readonly thinkingBudgetTokens?: number;
    private readonly headers: Record<string, string>;
    private readonly fetchImpl: FetchLike;
    private readonly maxRetries: number;
    private readonly retryBaseDelayMs: number;
    private readonly maxRetryDelayMs: number;
    private readonly idleTimeoutMs: number;

    constructor(options: AnthropicMessagesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
        this.apiKey = options.apiKey;
        this.anthropicVersion = options.anthropicVersion ?? "2023-06-01";
        this.maxTokens = options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
        this.thinkingBudgetTokens = options.thinkingBudgetTokens;
        this.headers = { ...options.headers };
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
        this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
        this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        yield* streamWithRetry(
            {
                maxRetries: this.maxRetries,
                retryBaseDelayMs: this.retryBaseDelayMs,
                maxRetryDelayMs: this.maxRetryDelayMs,
                signal: request.signal,
            },
            () => this.streamAttempt(request),
        );
    }

    private async *streamAttempt(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const headers: Record<string, string> = {
            "content-type": "application/json",
            "anthropic-version": this.anthropicVersion,
            ...this.headers,
        };
        if (this.apiKey && !headers["x-api-key"]) {
            headers["x-api-key"] = this.apiKey;
        }

        const body = this.buildPayload(request);
        const response = await this.fetchImpl(buildAnthropicEndpoint(this.baseUrl), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: request.signal,
        });

        if (!response.ok) {
            const errorText = await response.text().catch(() => response.statusText);
            throw classifyHttpError(
                "Anthropic Messages API",
                response.status,
                errorText,
                response.headers,
            );
        }

        if (!response.body) {
            throw new StreamInterruptedError(
                "Anthropic Messages API returned an empty response body",
            );
        }

        const activeBlocks = new Map<number, AnthropicActiveBlock>();
        let rawInputTokens = 0;
        let outputTokens = 0;
        let cacheReadTokens: number | undefined;
        let cacheCreationTokens: number | undefined;
        let usageEmitted = false;
        let sawMessageStop = false;

        const buildUsageChunk = (): ModelStreamChunk => {
            const totalInputTokens =
                rawInputTokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
            return {
                type: "usage",
                inputTokens: totalInputTokens,
                outputTokens,
                ...(cacheReadTokens !== undefined ? { cachedTokens: cacheReadTokens } : {}),
                ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
            };
        };

        for await (const sse of parseSseStream(response.body, request.signal, this.idleTimeoutMs)) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(sse.data);
            } catch {
                continue;
            }
            if (!isRecord(parsed)) continue;

            const eventType = readString(parsed.type) ?? sse.event ?? "";

            if (eventType === "message_start") {
                const message = isRecord(parsed.message) ? parsed.message : undefined;
                const usage = message && isRecord(message.usage) ? message.usage : undefined;
                if (usage) {
                    const nextInput = readNumber(usage.input_tokens);
                    if (nextInput !== undefined) rawInputTokens = nextInput;
                    const nextOutput = readNumber(usage.output_tokens);
                    if (nextOutput !== undefined) outputTokens = nextOutput;
                    const cacheRead = readNumber(usage.cache_read_input_tokens);
                    if (cacheRead !== undefined) cacheReadTokens = cacheRead;
                    const cacheCreation = readNumber(usage.cache_creation_input_tokens);
                    if (cacheCreation !== undefined) cacheCreationTokens = cacheCreation;
                }
            } else if (eventType === "content_block_start") {
                const index = readNumber(parsed.index) ?? 0;
                const block = isRecord(parsed.content_block) ? parsed.content_block : undefined;
                const blockType = block ? readString(block.type) : undefined;
                if (block && blockType === "tool_use") {
                    const id = readString(block.id) ?? `tool_${index}`;
                    const name = readString(block.name) ?? "";
                    const fallbackInput =
                        block.input !== undefined ? toJsonValue(block.input) : undefined;
                    activeBlocks.set(index, {
                        kind: "tool_use",
                        id,
                        name,
                        partialJson: "",
                        fallbackInput,
                    });
                } else if (block && blockType === "thinking") {
                    const initialThinking = readString(block.thinking) ?? "";
                    const initialSignature = readString(block.signature) ?? "";
                    activeBlocks.set(index, {
                        kind: "thinking",
                        thinking: initialThinking,
                        signature: initialSignature,
                    });
                    if (initialThinking) {
                        yield { type: "thinking_delta", delta: initialThinking };
                    }
                } else if (block && blockType === "redacted_thinking") {
                    const data = readString(block.data) ?? "";
                    activeBlocks.set(index, {
                        kind: "redacted_thinking",
                        data,
                    });
                }
            } else if (eventType === "content_block_delta") {
                const index = readNumber(parsed.index) ?? 0;
                const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
                if (!delta) continue;
                const deltaType = readString(delta.type);
                if (deltaType === "text_delta") {
                    const text = readString(delta.text);
                    if (text) {
                        yield { type: "text_delta", delta: text };
                    }
                } else if (deltaType === "thinking_delta") {
                    const thinking = readString(delta.thinking);
                    if (thinking) {
                        const active = activeBlocks.get(index);
                        if (active?.kind === "thinking") {
                            active.thinking += thinking;
                        }
                        yield { type: "thinking_delta", delta: thinking };
                    }
                } else if (deltaType === "signature_delta") {
                    const signature = readString(delta.signature);
                    if (signature) {
                        const active = activeBlocks.get(index);
                        if (active?.kind === "thinking") {
                            active.signature += signature;
                        }
                    }
                } else if (deltaType === "input_json_delta") {
                    const partial = readString(delta.partial_json) ?? "";
                    const active = activeBlocks.get(index);
                    if (active?.kind === "tool_use") {
                        active.partialJson += partial;
                    }
                }
            } else if (eventType === "content_block_stop") {
                const index = readNumber(parsed.index) ?? 0;
                const active = activeBlocks.get(index);
                if (!active) continue;
                activeBlocks.delete(index);

                if (active.kind === "tool_use") {
                    if (active.partialJson.trim().length > 0) {
                        const parsedArgs = parseToolArguments(active.partialJson);
                        if (parsedArgs.ok) {
                            yield {
                                type: "tool_call",
                                id: active.id,
                                name: active.name,
                                arguments: parsedArgs.value,
                            };
                        } else {
                            yield {
                                type: "tool_call",
                                id: active.id,
                                name: active.name,
                                arguments: {},
                                parseError: parsedArgs.error,
                                rawArguments: parsedArgs.raw,
                            };
                        }
                    } else {
                        yield {
                            type: "tool_call",
                            id: active.id,
                            name: active.name,
                            arguments: active.fallbackInput ?? {},
                        };
                    }
                } else if (active.kind === "thinking") {
                    yield {
                        type: "thinking_block",
                        block: {
                            type: "thinking",
                            thinking: active.thinking,
                            ...(active.signature ? { signature: active.signature } : {}),
                        },
                    };
                } else if (active.kind === "redacted_thinking") {
                    yield {
                        type: "thinking_block",
                        block: {
                            type: "redacted_thinking",
                            data: active.data,
                        },
                    };
                }
            } else if (eventType === "message_delta") {
                const delta = isRecord(parsed.delta) ? parsed.delta : undefined;
                const stopReason = delta ? readString(delta.stop_reason) : undefined;
                if (stopReason === "max_tokens") {
                    yield { type: "incomplete", reason: "max_tokens" };
                }
                const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
                if (usage) {
                    const nextInput = readNumber(usage.input_tokens);
                    if (nextInput !== undefined) rawInputTokens = nextInput;
                    const nextOutput = readNumber(usage.output_tokens);
                    if (nextOutput !== undefined) outputTokens = nextOutput;
                    const cacheRead = readNumber(usage.cache_read_input_tokens);
                    if (cacheRead !== undefined) cacheReadTokens = cacheRead;
                    const cacheCreation = readNumber(usage.cache_creation_input_tokens);
                    if (cacheCreation !== undefined) cacheCreationTokens = cacheCreation;
                    usageEmitted = true;
                    yield buildUsageChunk();
                }
            } else if (eventType === "message_stop") {
                sawMessageStop = true;
                if (
                    !usageEmitted &&
                    (rawInputTokens > 0 ||
                        outputTokens > 0 ||
                        (cacheReadTokens ?? 0) > 0 ||
                        (cacheCreationTokens ?? 0) > 0)
                ) {
                    usageEmitted = true;
                    yield buildUsageChunk();
                }
                yield { type: "done" };
            } else if (eventType === "error") {
                const errObj = isRecord(parsed.error) ? parsed.error : undefined;
                const errType = errObj ? readString(errObj.type) : undefined;
                const message =
                    (errObj ? readString(errObj.message) : undefined) ??
                    readString(parsed.message) ??
                    "Anthropic Messages stream error";
                const fullMessage = errType ? `${errType}: ${message}` : message;
                throw classifyStreamError(fullMessage);
            }
        }

        if (!sawMessageStop) {
            throw new StreamInterruptedError("Anthropic Messages stream ended before message_stop");
        }
    }

    private buildPayload(request: ModelStreamRequest): JsonObject {
        const systemBlocks: JsonObject[] = [];
        const anthropicMessages: Array<{ role: "user" | "assistant"; content: JsonObject[] }> = [];

        const pushBlocks = (role: "user" | "assistant", blocks: JsonObject[]): void => {
            if (blocks.length === 0) return;
            const prev = anthropicMessages[anthropicMessages.length - 1];
            if (prev && prev.role === role) {
                prev.content.push(...blocks);
            } else {
                anthropicMessages.push({ role, content: [...blocks] });
            }
        };

        for (const message of request.messages) {
            if (message.role === "system") {
                if (message.content) {
                    systemBlocks.push({
                        type: "text",
                        text: message.content,
                    });
                }
                continue;
            }
            if (message.role === "user") {
                if (message.contentParts && message.contentParts.length > 0) {
                    pushBlocks(
                        "user",
                        message.contentParts.map((part): JsonObject =>
                            part.type === "image"
                                ? {
                                      type: "image",
                                      source: {
                                          type: "base64",
                                          media_type: part.mimeType,
                                          data: part.base64Data,
                                      },
                                  }
                                : { type: "text", text: part.text },
                        ),
                    );
                } else {
                    pushBlocks("user", [{ type: "text", text: message.content }]);
                }
                continue;
            }
            if (message.role === "assistant") {
                const blocks: JsonObject[] = [];
                if (message.thinkingBlocks) {
                    for (const block of message.thinkingBlocks) {
                        if (block.type === "redacted_thinking") {
                            blocks.push({
                                type: "redacted_thinking",
                                data: block.data,
                            });
                        } else if (block.signature && block.signature.trim().length > 0) {
                            blocks.push({
                                type: "thinking",
                                thinking: block.thinking,
                                signature: block.signature,
                            });
                        }
                    }
                }
                if (message.content) {
                    blocks.push({ type: "text", text: message.content });
                }
                if (message.toolCalls) {
                    for (const call of message.toolCalls) {
                        blocks.push({
                            type: "tool_use",
                            id: call.id,
                            name: call.name,
                            input: isRecord(call.arguments)
                                ? call.arguments
                                : { value: call.arguments },
                        });
                    }
                }
                pushBlocks("assistant", blocks);
                continue;
            }
            if (message.role === "tool") {
                pushBlocks("user", [
                    {
                        type: "tool_result",
                        tool_use_id: message.toolCallId ?? "unknown",
                        content: message.content,
                        ...(message.isError ? { is_error: true } : {}),
                    },
                ]);
            }
        }

        if (systemBlocks.length > 0) {
            systemBlocks[systemBlocks.length - 1].cache_control = { type: "ephemeral" };
        }

        // Add ephemeral cache breakpoint on the last user / tool_result block in messages
        // so multi-step tool loops achieve high KV cache reuse.
        for (let i = anthropicMessages.length - 1; i >= 0; i -= 1) {
            const msg = anthropicMessages[i];
            if (msg.role !== "user" || msg.content.length === 0) continue;
            const lastBlock = msg.content[msg.content.length - 1];
            const blockType = readString(lastBlock.type);
            if (blockType === "text" || blockType === "image" || blockType === "tool_result") {
                lastBlock.cache_control = { type: "ephemeral" };
            }
            break;
        }

        let thinkingBudgetTokens: number | undefined;
        if (request.reasoningEffort === "none") {
            thinkingBudgetTokens = undefined;
        } else if (request.reasoningEffort !== undefined) {
            thinkingBudgetTokens = ANTHROPIC_THINKING_BUDGET_BY_EFFORT[request.reasoningEffort];
        } else if (this.thinkingBudgetTokens !== undefined && this.thinkingBudgetTokens > 0) {
            thinkingBudgetTokens = this.thinkingBudgetTokens;
        }

        const baseMaxTokens =
            request.maxTokens !== undefined && request.maxTokens > 0
                ? request.maxTokens
                : this.maxTokens;
        let effectiveMaxTokens = baseMaxTokens;
        if (thinkingBudgetTokens !== undefined && thinkingBudgetTokens > 0) {
            effectiveMaxTokens = Math.min(
                ANTHROPIC_MAX_TOKENS_CEILING,
                Math.max(baseMaxTokens, thinkingBudgetTokens + 4096),
            );
            thinkingBudgetTokens = Math.min(
                thinkingBudgetTokens,
                Math.max(1024, effectiveMaxTokens - 1024),
            );
        }

        const payload: JsonObject = {
            model: request.model,
            max_tokens: effectiveMaxTokens,
            stream: true,
        };

        if (thinkingBudgetTokens !== undefined && thinkingBudgetTokens > 0) {
            payload.thinking = {
                type: "enabled",
                budget_tokens: thinkingBudgetTokens,
            };
        }

        if (systemBlocks.length > 0) {
            payload.system = systemBlocks;
        }

        if (request.tools.length > 0) {
            const tools: JsonObject[] = request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.inputSchema,
            }));
            tools[tools.length - 1].cache_control = { type: "ephemeral" };
            payload.tools = tools;
        }

        payload.messages = anthropicMessages.map((msg) => ({
            role: msg.role,
            content: msg.content,
        }));

        return payload;
    }
}

export interface MockModelChannelOptions {
    turns?: readonly (readonly ModelStreamChunk[])[];
    chunkDelayMs?: number;
}

export class MockModelChannel implements ModelChannel {
    private readonly scriptedTurns?: readonly (readonly ModelStreamChunk[])[];
    private readonly chunkDelayMs: number;
    private turnIndex = 0;
    readonly recordedRequests: ModelStreamRequest[] = [];

    constructor(options: MockModelChannelOptions = {}) {
        this.scriptedTurns = options.turns;
        this.chunkDelayMs = options.chunkDelayMs ?? 0;
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        this.recordedRequests.push({
            model: request.model,
            messages: request.messages.map((msg) => ({
                ...msg,
                ...(msg.contentParts ? { contentParts: [...msg.contentParts] } : {}),
                ...(msg.thinkingBlocks ? { thinkingBlocks: [...msg.thinkingBlocks] } : {}),
                ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map((tc) => ({ ...tc })) } : {}),
            })),
            tools: [...request.tools],
            ...(request.reasoningEffort !== undefined
                ? { reasoningEffort: request.reasoningEffort }
                : {}),
            ...(request.approvalProfile !== undefined
                ? { approvalProfile: request.approvalProfile }
                : {}),
            ...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
            ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
            signal: request.signal,
        });

        const chunks = this.scriptedTurns
            ? (this.scriptedTurns[this.turnIndex++] ?? [{ type: "done" }])
            : this.generateInteractiveChunks(request);

        for (const chunk of chunks) {
            if (request.signal.aborted) {
                throw createAbortError(request.signal);
            }
            if (this.chunkDelayMs > 0) {
                await sleepWithAbort(this.chunkDelayMs, request.signal);
            }
            if (request.signal.aborted) {
                throw createAbortError(request.signal);
            }
            yield chunk;
        }
    }

    private generateInteractiveChunks(request: ModelStreamRequest): ModelStreamChunk[] {
        const lastMessage = request.messages[request.messages.length - 1];
        const lastUserMessage = [...request.messages]
            .reverse()
            .find((message) => message.role === "user");
        const promptText = lastUserMessage?.content.trim() ?? "";

        const metaParts: string[] = [];
        if (request.approvalProfile !== undefined) {
            metaParts.push(`mode=${request.approvalProfile}`);
        }
        if (request.reasoningEffort !== undefined) {
            metaParts.push(`effort=${request.reasoningEffort}`);
        }
        const metaTag = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";

        if (lastMessage?.role === "tool") {
            const toolOutput = lastMessage.content;
            const summary = `Tool result (${lastMessage.toolCallId ?? "call"}): ${toolOutput}`;
            return [
                {
                    type: "thinking_delta",
                    delta: `Reviewing tool output before responding${metaTag}.`,
                },
                { type: "text_delta", delta: summary },
                {
                    type: "usage",
                    inputTokens: Math.max(16, Math.ceil(promptText.length / 4)),
                    outputTokens: Math.max(8, Math.ceil(summary.length / 4)),
                },
                { type: "done" },
            ];
        }

        const toolDirective = /^\/tool\s+([A-Za-z0-9._-]+)(?:\s+([\s\S]+))?$/u.exec(promptText);
        if (toolDirective) {
            const requestedTool = toolDirective[1];
            const rawArgs = toolDirective[2] ?? "{}";
            const matched = request.tools.find((tool) => tool.name === requestedTool);
            if (matched) {
                const parsedArgs = parseToolArguments(rawArgs);
                return [
                    {
                        type: "thinking_delta",
                        delta: `Invoking requested tool "${matched.name}" in mock mode${metaTag}.`,
                    },
                    {
                        type: "tool_call",
                        id: `mock_call_${this.recordedRequests.length}`,
                        name: matched.name,
                        arguments: parsedArgs.ok ? parsedArgs.value : {},
                        ...(!parsedArgs.ok
                            ? { parseError: parsedArgs.error, rawArguments: parsedArgs.raw }
                            : {}),
                    },
                    {
                        type: "usage",
                        inputTokens: Math.max(12, Math.ceil(promptText.length / 4)),
                        outputTokens: 16,
                    },
                    { type: "done" },
                ];
            }
        }

        const toolNote =
            request.tools.length > 0 ? ` (${request.tools.length} tools available)` : "";
        const reply = promptText
            ? `[mock:${request.model}]${metaTag}${toolNote} ${promptText}`
            : `[mock:${request.model}]${metaTag}${toolNote} Ready.`;

        return [
            {
                type: "thinking_delta",
                delta: `Generating deterministic mock response${metaTag}.`,
            },
            { type: "text_delta", delta: reply },
            {
                type: "usage",
                inputTokens: Math.max(10, Math.ceil(promptText.length / 4)),
                outputTokens: Math.max(6, Math.ceil(reply.length / 4)),
            },
            { type: "done" },
        ];
    }
}
