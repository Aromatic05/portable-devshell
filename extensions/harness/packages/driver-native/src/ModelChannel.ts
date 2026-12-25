import type {
    ApprovalProfile,
    JsonObject,
    JsonValue,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor } from "@portable-devshell/harness-driver-core";

export interface CompiledToolCall {
    id: string;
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
    toolCallId?: string;
    toolCalls?: CompiledToolCall[];
}

export type ModelStreamChunk =
    | {
          type: "thinking_delta";
          delta: string;
      }
    | {
          type: "text_delta";
          delta: string;
      }
    | {
          type: "tool_call";
          id: string;
          name: string;
          arguments: JsonValue;
      }
    | {
          type: "usage";
          inputTokens: number;
          outputTokens: number;
          cachedTokens?: number;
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
    signal: AbortSignal;
}

export interface ModelChannel {
    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk>;
}

export type FetchLike = typeof fetch;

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

function parseJsonValue(raw: string): JsonValue {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
        return toJsonValue(JSON.parse(trimmed));
    } catch {
        return { raw: trimmed };
    }
}

function tryParseStrictJsonValue(raw: string): { ok: true; value: JsonValue } | { ok: false } {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
        return { ok: true, value: toJsonValue(JSON.parse(trimmed)) };
    } catch {
        return { ok: false };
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
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError(signal));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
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

export async function* parseSseStream(
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let pendingCr = false;

    const appendChunk = (decoded: string, flush: boolean): void => {
        let text = pendingCr ? `\r${decoded}` : decoded;
        pendingCr = false;
        if (!flush && text.endsWith("\r")) {
            pendingCr = true;
            text = text.slice(0, -1);
        }
        buffer += text;
        buffer = buffer.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
    };

    const onAbort = () => {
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
            const { value, done } = await reader.read();
            if (done) break;
            appendChunk(decoder.decode(value, { stream: true }), false);

            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                const rawBlock = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const parsed = parseSseBlock(rawBlock);
                if (parsed) {
                    yield parsed;
                }
                boundary = buffer.indexOf("\n\n");
            }
        }

        appendChunk(decoder.decode(), true);
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
            const rawBlock = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const parsed = parseSseBlock(rawBlock);
            if (parsed) {
                yield parsed;
            }
            boundary = buffer.indexOf("\n\n");
        }
        if (buffer.trim().length > 0) {
            const parsed = parseSseBlock(buffer);
            if (parsed) {
                yield parsed;
            }
        }
    } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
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

export interface OpenAiResponsesChannelOptions {
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    mode?: "responses" | "chat";
    fallbackToChatOnNotFound?: boolean;
    fetchImpl?: FetchLike;
}

export class OpenAiResponsesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly headers: Record<string, string>;
    private readonly mode: "responses" | "chat";
    private readonly fallbackToChatOnNotFound: boolean;
    private readonly fetchImpl: FetchLike;

    constructor(options: OpenAiResponsesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
        this.apiKey = options.apiKey;
        this.headers = { ...options.headers };
        this.mode = options.mode ?? "responses";
        this.fallbackToChatOnNotFound = options.fallbackToChatOnNotFound ?? true;
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        if (this.mode === "chat") {
            yield* this.streamChatCompletions(request);
            return;
        }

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
            yield* this.streamChatCompletions(request);
            return;
        }

        if (!response.ok) {
            const errorText = await response.text().catch(() => response.statusText);
            throw new Error(
                `OpenAI Responses API request failed (${response.status}): ${errorText}`,
            );
        }

        if (!response.body) {
            throw new Error("OpenAI Responses API returned an empty response body");
        }

        const pendingCalls = new Map<
            string,
            { callId: string; name: string; argsBuffer: string }
        >();
        const emittedCalls = new Set<string>();
        let doneEmitted = false;

        for await (const sse of parseSseStream(response.body, request.signal)) {
            if (sse.data === "[DONE]") {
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
                        pendingCalls.set(itemId, { callId, name, argsBuffer: "" });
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
                if (callId && name && !emittedCalls.has(callId)) {
                    emittedCalls.add(callId);
                    yield {
                        type: "tool_call",
                        id: callId,
                        name,
                        arguments: parseJsonValue(rawArgs),
                    };
                }
            } else if (eventType === "response.output_item.done") {
                const item = isRecord(parsed.item) ? parsed.item : undefined;
                if (item && readString(item.type) === "function_call") {
                    const itemId = readString(item.id) ?? "";
                    const pending = pendingCalls.get(itemId);
                    const callId = readString(item.call_id) ?? pending?.callId ?? itemId;
                    const name = readString(item.name) ?? pending?.name ?? "";
                    const rawArgs = readString(item.arguments) ?? pending?.argsBuffer ?? "{}";
                    if (callId && name && !emittedCalls.has(callId)) {
                        emittedCalls.add(callId);
                        yield {
                            type: "tool_call",
                            id: callId,
                            name,
                            arguments: parseJsonValue(rawArgs),
                        };
                    }
                }
            } else if (eventType === "response.completed") {
                const resp = isRecord(parsed.response) ? parsed.response : undefined;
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
                throw new Error(message);
            }
        }

        if (!doneEmitted) {
            yield { type: "done" };
        }
    }

    private async *streamChatCompletions(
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
            throw new Error(
                `OpenAI Chat Completions API request failed (${response.status}): ${errorText}`,
            );
        }

        if (!response.body) {
            throw new Error("OpenAI Chat Completions API returned an empty response body");
        }

        const pendingToolCalls = new Map<
            number,
            { id: string; name: string; argsBuffer: string }
        >();
        const emittedToolIndices = new Set<number>();
        let doneEmitted = false;
        let truncatedByLength = false;

        const flushPendingToolCalls = (): ModelStreamChunk[] => {
            if (truncatedByLength) return [];
            const chunks: ModelStreamChunk[] = [];
            const indices = [...pendingToolCalls.keys()].sort((a, b) => a - b);
            for (const index of indices) {
                if (emittedToolIndices.has(index)) continue;
                const entry = pendingToolCalls.get(index);
                if (!entry || !entry.name) continue;
                const parsedArgs = tryParseStrictJsonValue(entry.argsBuffer);
                if (!parsedArgs.ok) continue;
                emittedToolIndices.add(index);
                chunks.push({
                    type: "tool_call",
                    id: entry.id || `call_${index}`,
                    name: entry.name,
                    arguments: parsedArgs.value,
                });
            }
            return chunks;
        };

        for await (const sse of parseSseStream(response.body, request.signal)) {
            if (sse.data === "[DONE]") {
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
                throw new Error(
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
                                const index = readNumber(rawTc.index) ?? 0;
                                const current = pendingToolCalls.get(index) ?? {
                                    id: "",
                                    name: "",
                                    argsBuffer: "",
                                };
                                const id = readString(rawTc.id);
                                if (id) current.id = id;
                                const fn = isRecord(rawTc.function) ? rawTc.function : undefined;
                                if (fn) {
                                    const name = readString(fn.name);
                                    if (name) current.name += name;
                                    const args = readString(fn.arguments);
                                    if (args) current.argsBuffer += args;
                                }
                                pendingToolCalls.set(index, current);
                            }
                        }
                    }

                    const finishReason = readString(choice.finish_reason);
                    if (finishReason === "length") {
                        truncatedByLength = true;
                    } else if (finishReason === "tool_calls" || finishReason === "stop") {
                        for (const chunk of flushPendingToolCalls()) {
                            yield chunk;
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

        // Do not flush pending tool calls on abnormal EOF without finish_reason or [DONE].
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
                            call_id: call.id,
                            name: call.name,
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
            input: inputItems,
            stream: true,
        };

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

        if (request.reasoningEffort !== undefined && request.reasoningEffort !== "none") {
            payload.reasoning = {
                effort:
                    request.reasoningEffort === "xhigh" || request.reasoningEffort === "max"
                        ? "high"
                        : request.reasoningEffort,
            };
        }

        return payload;
    }

    private buildChatCompletionsPayload(request: ModelStreamRequest): JsonObject {
        const messages: JsonValue[] = request.messages.map((message): JsonObject => {
            if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
                return {
                    role: "assistant",
                    content: message.content || null,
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
            messages,
            stream: true,
            stream_options: { include_usage: true },
        };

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
}

export class AnthropicMessagesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly anthropicVersion: string;
    private readonly maxTokens: number;
    private readonly thinkingBudgetTokens?: number;
    private readonly headers: Record<string, string>;
    private readonly fetchImpl: FetchLike;

    constructor(options: AnthropicMessagesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
        this.apiKey = options.apiKey;
        this.anthropicVersion = options.anthropicVersion ?? "2023-06-01";
        this.maxTokens = options.maxTokens ?? 4096;
        this.thinkingBudgetTokens = options.thinkingBudgetTokens;
        this.headers = { ...options.headers };
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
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
            throw new Error(
                `Anthropic Messages API request failed (${response.status}): ${errorText}`,
            );
        }

        if (!response.body) {
            throw new Error("Anthropic Messages API returned an empty response body");
        }

        const toolBlocks = new Map<
            number,
            { id: string; name: string; partialJson: string; fallbackInput?: JsonValue }
        >();
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens: number | undefined;
        let usageEmitted = false;
        let doneEmitted = false;

        for await (const sse of parseSseStream(response.body, request.signal)) {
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
                    inputTokens = readNumber(usage.input_tokens) ?? inputTokens;
                    const cacheRead = readNumber(usage.cache_read_input_tokens);
                    if (cacheRead !== undefined) {
                        cachedTokens = cacheRead;
                    }
                }
            } else if (eventType === "content_block_start") {
                const index = readNumber(parsed.index) ?? 0;
                const block = isRecord(parsed.content_block) ? parsed.content_block : undefined;
                if (block && readString(block.type) === "tool_use") {
                    const id = readString(block.id) ?? `tool_${index}`;
                    const name = readString(block.name) ?? "";
                    const fallbackInput =
                        block.input !== undefined ? toJsonValue(block.input) : undefined;
                    toolBlocks.set(index, {
                        id,
                        name,
                        partialJson: "",
                        fallbackInput,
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
                        yield { type: "thinking_delta", delta: thinking };
                    }
                } else if (deltaType === "input_json_delta") {
                    const partial = readString(delta.partial_json) ?? "";
                    const block = toolBlocks.get(index);
                    if (block) {
                        block.partialJson += partial;
                    }
                }
            } else if (eventType === "content_block_stop") {
                const index = readNumber(parsed.index) ?? 0;
                const block = toolBlocks.get(index);
                if (block) {
                    toolBlocks.delete(index);
                    const args =
                        block.partialJson.trim().length > 0
                            ? parseJsonValue(block.partialJson)
                            : (block.fallbackInput ?? {});
                    yield {
                        type: "tool_call",
                        id: block.id,
                        name: block.name,
                        arguments: args,
                    };
                }
            } else if (eventType === "message_delta") {
                const usage = isRecord(parsed.usage) ? parsed.usage : undefined;
                if (usage) {
                    const nextInput = readNumber(usage.input_tokens);
                    if (nextInput !== undefined) inputTokens = nextInput;
                    const nextOutput = readNumber(usage.output_tokens);
                    if (nextOutput !== undefined) outputTokens = nextOutput;
                    const cacheRead = readNumber(usage.cache_read_input_tokens);
                    if (cacheRead !== undefined) cachedTokens = cacheRead;
                    usageEmitted = true;
                    yield {
                        type: "usage",
                        inputTokens,
                        outputTokens,
                        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                    };
                }
            } else if (eventType === "message_stop") {
                if (!usageEmitted && (inputTokens > 0 || outputTokens > 0)) {
                    usageEmitted = true;
                    yield {
                        type: "usage",
                        inputTokens,
                        outputTokens,
                        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                    };
                }
                if (!doneEmitted) {
                    doneEmitted = true;
                    yield { type: "done" };
                }
            } else if (eventType === "error") {
                const errObj = isRecord(parsed.error) ? parsed.error : undefined;
                const message =
                    (errObj ? readString(errObj.message) : undefined) ??
                    readString(parsed.message) ??
                    "Anthropic Messages stream error";
                throw new Error(message);
            }
        }

        if (!doneEmitted) {
            yield { type: "done" };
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
                    },
                ]);
            }
        }

        if (systemBlocks.length > 0) {
            systemBlocks[systemBlocks.length - 1].cache_control = { type: "ephemeral" };
        }

        let thinkingBudgetTokens: number | undefined;
        if (request.reasoningEffort === "none") {
            thinkingBudgetTokens = undefined;
        } else if (request.reasoningEffort !== undefined) {
            thinkingBudgetTokens = ANTHROPIC_THINKING_BUDGET_BY_EFFORT[request.reasoningEffort];
        } else if (this.thinkingBudgetTokens !== undefined && this.thinkingBudgetTokens > 0) {
            thinkingBudgetTokens = this.thinkingBudgetTokens;
        }

        const effectiveMaxTokens =
            thinkingBudgetTokens !== undefined && thinkingBudgetTokens > 0
                ? Math.max(this.maxTokens, thinkingBudgetTokens + 4096)
                : this.maxTokens;

        const payload: JsonObject = {
            model: request.model,
            max_tokens: effectiveMaxTokens,
            stream: true,
            messages: anthropicMessages.map((msg) => ({
                role: msg.role,
                content: msg.content,
            })),
        };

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

        if (thinkingBudgetTokens !== undefined && thinkingBudgetTokens > 0) {
            payload.thinking = {
                type: "enabled",
                budget_tokens: thinkingBudgetTokens,
            };
        }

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
                ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map((tc) => ({ ...tc })) } : {}),
            })),
            tools: [...request.tools],
            ...(request.reasoningEffort !== undefined
                ? { reasoningEffort: request.reasoningEffort }
                : {}),
            ...(request.approvalProfile !== undefined
                ? { approvalProfile: request.approvalProfile }
                : {}),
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

        // If the most recent message is a tool result, summarize the tool execution cleanly.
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

        // Support deterministic tool simulation via `/tool <name> <json?>` directive.
        const toolDirective = /^\/tool\s+([A-Za-z0-9._-]+)(?:\s+([\s\S]+))?$/u.exec(promptText);
        if (toolDirective) {
            const requestedTool = toolDirective[1];
            const rawArgs = toolDirective[2] ?? "{}";
            const matched = request.tools.find((tool) => tool.name === requestedTool);
            if (matched) {
                return [
                    {
                        type: "thinking_delta",
                        delta: `Invoking requested tool "${matched.name}" in mock mode${metaTag}.`,
                    },
                    {
                        type: "tool_call",
                        id: `mock_call_${this.recordedRequests.length}`,
                        name: matched.name,
                        arguments: parseJsonValue(rawArgs),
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
