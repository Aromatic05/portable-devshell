import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "./ModelErrors.js";

export interface CompiledThinkingBlock {
    readonly type: "thinking";
    readonly thinking: string;
    readonly signature?: string;
    readonly providerData?: C.JsonObject;
}
export interface CompiledRedactedThinkingBlock {
    readonly type: "redacted_thinking";
    readonly data: string;
}
export type CompiledReasoningBlock = CompiledThinkingBlock | CompiledRedactedThinkingBlock;
export interface CompiledToolCall {
    id: string;
    itemId?: string;
    name: string;
    arguments: C.JsonValue;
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
    | { type: "thinking_delta"; delta: string }
    | { type: "thinking_block"; block: CompiledReasoningBlock }
    | { type: "text_delta"; delta: string }
    | {
          type: "tool_call";
          id: string;
          itemId?: string;
          name: string;
          arguments: C.JsonValue;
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
    | { type: "incomplete"; reason: string }
    | { type: "done" };
export interface ModelStreamRequest {
    model: string;
    messages: readonly CompiledMessage[];
    tools: readonly Core.DriverToolDescriptor[];
    reasoningEffort?: C.ReasoningEffort;
    approvalProfile?: C.ApprovalProfile;
    threadId?: string;
    maxTokens?: number;
    promptCacheTtl?: "5m" | "1h";
    signal: AbortSignal;
}
export interface ModelChannel {
    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk>;
}
export type FetchLike = typeof fetch;

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;
const ABORT_MSG = "Model stream aborted";
const EPHEMERAL = { type: "ephemeral" } as const;
const DONE: ModelStreamChunk = { type: "done" };

interface SseEvent {
    event?: string;
    data: string;
}
interface HttpChannelConfig {
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    maxRetryDelayMs?: number;
    idleTimeoutMs?: number;
}
type SseParser = (
    s: ReadableStream<Uint8Array>,
    sig: AbortSignal,
    idleMs?: number,
) => AsyncIterable<ModelStreamChunk>;

const { asNumber, asString, compactObj, formatErrorMessage, isRecord, pickString, toJsonValue } =
    Core;
const asObj = (v: unknown) => (isRecord(v) ? v : undefined);
const posNum = (n?: number) => (n && n > 0 ? n : undefined);
const txtChunk = (delta: string): ModelStreamChunk => ({ type: "text_delta", delta });
const thkChunk = (delta: string): ModelStreamChunk => ({ type: "thinking_delta", delta });
const blkChunk = (block: CompiledReasoningBlock): ModelStreamChunk => ({
    type: "thinking_block",
    block,
});
const incChunk = (reason: string): ModelStreamChunk => ({ type: "incomplete", reason });
const makeHeaders = (cfg: HttpChannelConfig, extra: Record<string, string>) => ({
    "content-type": "application/json",
    ...extra,
    ...cfg.headers,
});
const usageChunk = (
    inputTokens: number,
    outputTokens: number,
    cachedTokens?: number,
    cacheCreationTokens?: number,
): ModelStreamChunk => ({
    type: "usage",
    inputTokens,
    outputTokens,
    ...compactObj({ cachedTokens, cacheCreationTokens }),
});
const mapParts = (
    parts: readonly CompiledContentPart[],
    onImg: (p: CompiledImagePart) => C.JsonObject,
    onTxt: (t: string) => C.JsonObject,
): C.JsonObject[] => parts.map((p) => (p.type === "image" ? onImg(p) : onTxt(p.text)));

function streamErrMsg(p: Record<string, unknown>, fallback: string, withType = false): string {
    const err = asObj(p.error) ?? asObj(asObj(p.response)?.error);
    const msg = asString(err?.message) ?? asString(p.message) ?? fallback;
    const t = withType ? asString(err?.type) : undefined;
    return t ? `${t}: ${msg}` : msg;
}

function makeToolCallChunk(
    id: string,
    name: string,
    rawArgs: string,
    opts?: { itemId?: string; parseError?: string; fallbackInput?: C.JsonValue },
): Extract<ModelStreamChunk, { type: "tool_call" }> {
    const base = {
        type: "tool_call" as const,
        id,
        ...(opts?.itemId?.startsWith("fc_") ? { itemId: opts.itemId } : {}),
        name,
    };
    if (opts?.parseError)
        return { ...base, arguments: {}, parseError: opts.parseError, rawArguments: rawArgs };
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ...base, arguments: opts?.fallbackInput ?? {} };
    try {
        return { ...base, arguments: toJsonValue(JSON.parse(trimmed)) };
    } catch (err: unknown) {
        return {
            ...base,
            arguments: {},
            parseError: `Invalid JSON arguments: ${formatErrorMessage(err)}`,
            rawArguments: trimmed,
        };
    }
}

function parseSseBlock(block: string): SseEvent | undefined {
    let event: string | undefined;
    const data: string[] = [];
    for (const raw of block.split("\n")) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (!line || line.startsWith(":")) continue;
        const c = line.indexOf(":");
        const field = c === -1 ? line : line.slice(0, c);
        const val = c === -1 ? "" : line[c + 1] === " " ? line.slice(c + 2) : line.slice(c + 1);
        if (field === "event") event = val;
        else if (field === "data") data.push(val);
    }
    return data.length ? { event, data: data.join("\n") } : undefined;
}

async function readChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal?: AbortSignal,
    idleMs?: number,
) {
    if (signal?.aborted) throw E.createAbortError(signal, ABORT_MSG);
    if (!idleMs || idleMs <= 0) return await reader.read();
    return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        let settled = false;
        const end = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            fn();
        };
        const fail = (err: unknown) =>
            end(() => {
                void reader.cancel().catch(() => {});
                reject(err);
            });
        const onAbort = () => fail(E.createAbortError(signal, ABORT_MSG));
        const timer = setTimeout(
            () =>
                fail(
                    new E.StreamInterruptedError(
                        `Model SSE stream timed out after ${idleMs}ms waiting for next chunk`,
                    ),
                ),
            idleMs,
        );
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        reader.read().then(
            (r) => end(() => resolve(r)),
            (e: unknown) =>
                end(() => reject(signal?.aborted ? E.createAbortError(signal, ABORT_MSG) : e)),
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
    let buf = "";
    let pendingCr = false;
    const extract = (decoded: string, flush: boolean): SseEvent[] => {
        let text = pendingCr ? `\r${decoded}` : decoded;
        pendingCr = !flush && text.endsWith("\r");
        if (pendingCr) text = text.slice(0, -1);
        const prev = buf.length;
        buf += text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
        const out: SseEvent[] = [];
        let cur = 0;
        for (
            let i = buf.indexOf("\n\n", Math.max(0, prev - 1));
            i !== -1;
            i = buf.indexOf("\n\n", cur)
        ) {
            const ev = parseSseBlock(buf.slice(cur, i));
            if (ev) out.push(ev);
            cur = i + 2;
        }
        if (cur > 0) buf = buf.slice(cur);
        return out;
    };
    const onAbort = () => void reader.cancel().catch(() => {});
    if (signal?.aborted) {
        onAbort();
        throw E.createAbortError(signal, ABORT_MSG);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        while (true) {
            if (signal?.aborted) throw E.createAbortError(signal, ABORT_MSG);
            const { value, done } = await readChunk(reader, signal, idleTimeoutMs);
            if (done) break;
            yield* extract(decoder.decode(value, { stream: true }), false);
        }
        yield* extract(decoder.decode(), true);
        const tail = buf.trim() ? parseSseBlock(buf) : undefined;
        if (tail) yield tail;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        reader.releaseLock();
    }
}

async function* iterSseJson(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
) {
    for await (const sse of parseSseStream(body, signal, idleMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS)) {
        if (sse.data === "[DONE]") {
            yield { done: true as const };
            continue;
        }
        try {
            const p: unknown = JSON.parse(sse.data);
            if (isRecord(p))
                yield { done: false as const, ev: asString(p.type) ?? sse.event ?? "", p };
        } catch {
            // Skip non-JSON SSE keepalive frames.
        }
    }
}

async function* runHttpSse(
    cfg: HttpChannelConfig,
    req: {
        url: string;
        headers: Record<string, string>;
        body: C.JsonObject;
        label: string;
        signal: AbortSignal;
        parse: SseParser;
        onNotFound?: () => void;
    },
): AsyncIterable<ModelStreamChunk> {
    const maxRetries = Math.max(0, cfg.maxRetries ?? E.DEFAULT_MAX_RETRIES);
    for (let attempt = 0; ; attempt += 1) {
        if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
        let emitted = false;
        try {
            const res = await (cfg.fetchImpl ?? fetch)(req.url, {
                method: "POST",
                headers: req.headers,
                body: JSON.stringify(req.body),
                signal: req.signal,
            });
            if (req.onNotFound && [404, 405, 501].includes(res.status)) {
                void res.body?.cancel().catch(() => {});
                return req.onNotFound();
            }
            if (!res.ok)
                throw E.classifyHttpError(
                    req.label,
                    res.status,
                    await res.text().catch(() => res.statusText),
                    res.headers,
                );
            if (!res.body)
                throw new E.StreamInterruptedError(`${req.label} returned an empty response body`);
            for await (const chunk of req.parse(res.body, req.signal, cfg.idleTimeoutMs)) {
                if (!["usage", "incomplete", "done"].includes(chunk.type)) emitted = true;
                yield chunk;
            }
            return;
        } catch (err: unknown) {
            if (req.signal.aborted || E.isAbortError(err))
                throw E.createAbortError(req.signal, ABORT_MSG);
            if (E.isContextOverflowError(err)) throw err;
            const meta =
                err instanceof E.ModelProviderError
                    ? { status: err.status, headers: err.headers, code: err.code }
                    : {};
            if (emitted) {
                if (err instanceof E.StreamInterruptedError || !E.isRetryableModelError(err))
                    throw err;
                throw new E.StreamInterruptedError(formatErrorMessage(err), {
                    cause: err,
                    ...meta,
                });
            }
            if (!E.isRetryableModelError(err)) throw err;
            if (attempt >= maxRetries) {
                if (maxRetries <= 0) throw err;
                const ex = {
                    ...meta,
                    cause: err instanceof Error ? (err.cause ?? err) : err,
                    retriesExhausted: true,
                };
                throw err instanceof E.StreamInterruptedError
                    ? new E.StreamInterruptedError(err.message, ex)
                    : new E.ModelProviderError(formatErrorMessage(err), {
                          ...ex,
                          retryable: err instanceof E.ModelProviderError ? err.retryable : true,
                      });
            }
            const delay = E.computeRetryDelayMs(err, attempt, {
                baseDelayMs: cfg.retryBaseDelayMs ?? E.DEFAULT_RETRY_BASE_DELAY_MS,
                maxRetryDelayMs: cfg.maxRetryDelayMs ?? E.DEFAULT_MAX_RETRY_DELAY_MS,
            });
            await E.sleepWithAbort(delay, req.signal, ABORT_MSG);
        }
    }
}

function buildEndpoint(baseUrl: string, kind: "responses" | "chat" | "anthropic"): string {
    const clean = baseUrl.replace(/\/+$/u, "");
    if (kind === "responses") return clean.endsWith("/responses") ? clean : `${clean}/responses`;
    if (kind === "chat")
        return clean.endsWith("/chat/completions")
            ? clean
            : `${clean.replace(/\/responses$/u, "")}/chat/completions`;
    return clean.endsWith("/messages")
        ? clean
        : clean.endsWith("/v1")
          ? `${clean}/messages`
          : `${clean}/v1/messages`;
}

const mapOpenAiEffort = (e?: C.ReasoningEffort) =>
    !e || e === "none" ? undefined : e === "max" ? "xhigh" : e;

function extractReasoningSummary(item: Record<string, unknown>): string {
    for (const list of [item.summary, item.content]) {
        if (!Array.isArray(list)) continue;
        const parts = list.map((e) => asString(asObj(e)?.text)).filter(Boolean);
        if (parts.length) return parts.join("\n\n");
    }
    return "";
}

interface BuildResponsesPayloadOptions {
    readonly stripEncryptedContent?: boolean;
    readonly promptCacheRetention?: "in_memory" | "24h" | false;
}

function buildResponsesPayload(
    req: ModelStreamRequest,
    opts: BuildResponsesPayloadOptions = {},
): C.JsonObject {
    const sys: string[] = [];
    const input: C.JsonValue[] = [];
    for (const m of req.messages) {
        if (m.role === "system") {
            if (m.content) sys.push(m.content);
        } else if (m.role === "user") {
            const content = m.contentParts?.length
                ? mapParts(
                      m.contentParts,
                      (p) => ({ type: "input_image", image_url: p.dataUrl }),
                      (text) => ({ type: "input_text", text }),
                  )
                : m.content;
            input.push({ type: "message", role: "user", content });
        } else if (m.role === "assistant") {
            for (const b of m.thinkingBlocks ?? [])
                if (
                    b.type === "thinking" &&
                    b.providerData?.type === "reasoning" &&
                    !(
                        opts.stripEncryptedContent &&
                        typeof b.providerData.encrypted_content === "string"
                    )
                )
                    input.push(b.providerData);
            if (m.content) input.push({ type: "message", role: "assistant", content: m.content });
            for (const c of m.toolCalls ?? [])
                input.push({
                    type: "function_call",
                    ...(c.itemId?.startsWith("fc_") ? { id: c.itemId } : {}),
                    call_id: c.id,
                    name: c.name,
                    status: "completed",
                    arguments: JSON.stringify(c.arguments),
                });
        } else
            input.push({
                type: "function_call_output",
                call_id: m.toolCallId ?? "unknown",
                output: m.content,
            });
    }
    const effort = mapOpenAiEffort(req.reasoningEffort);
    const tools = req.tools.length
        ? req.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
          }))
        : undefined;
    const retention =
        opts.promptCacheRetention === false
            ? undefined
            : req.threadId
              ? (opts.promptCacheRetention ?? "24h")
              : undefined;
    return {
        model: req.model,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        ...compactObj({
            prompt_cache_key: req.threadId || undefined,
            prompt_cache_retention: retention,
            reasoning: effort ? { effort } : undefined,
            max_output_tokens: posNum(req.maxTokens),
            instructions: sys.length ? sys.join("\n\n") : undefined,
            tools,
        }),
        input,
    };
}

function buildChatPayload(req: ModelStreamRequest): C.JsonObject {
    const messages: C.JsonValue[] = req.messages.map((m): C.JsonObject => {
        if (m.role === "assistant") {
            const calls = m.toolCalls?.length
                ? m.toolCalls.map((c) => ({
                      id: c.id,
                      type: "function",
                      function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                  }))
                : undefined;
            return {
                role: "assistant",
                content: calls ? m.content || null : m.content,
                ...compactObj({ reasoning_content: m.reasoningContent, tool_calls: calls }),
            };
        }
        if (m.role === "tool")
            return { role: "tool", tool_call_id: m.toolCallId ?? "unknown", content: m.content };
        if (m.role === "user" && m.contentParts?.length)
            return {
                role: "user",
                content: mapParts(
                    m.contentParts,
                    (p) => ({ type: "image_url", image_url: { url: p.dataUrl } }),
                    (text) => ({ type: "text", text }),
                ),
            };
        return { role: m.role, content: m.content };
    });
    const tools = req.tools.length
        ? req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
          }))
        : undefined;
    return {
        model: req.model,
        stream: true,
        stream_options: { include_usage: true },
        ...compactObj({
            reasoning_effort: mapOpenAiEffort(req.reasoningEffort),
            max_tokens: posNum(req.maxTokens),
            tools,
        }),
        messages,
    };
}

async function* parseOpenAiResponsesSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const pending = new Map<
        string,
        { itemId: string; callId: string; name: string; args: string }
    >();
    const emittedCalls = new Set<string>();
    const emittedReasoning = new Set<string>();
    const summaries = new Map<string, string>();
    let sawTerminal = false;
    let doneEmitted = false;

    const emitCall = (obj: Record<string, unknown>, itemId: string) => {
        const p = pending.get(itemId);
        const callId = asString(obj.call_id) ?? p?.callId ?? itemId;
        const name = asString(obj.name) ?? p?.name ?? "";
        if (!callId || !name || emittedCalls.has(callId)) return undefined;
        emittedCalls.add(callId);
        return makeToolCallChunk(callId, name, asString(obj.arguments) ?? p?.args ?? "{}", {
            itemId: p?.itemId ?? itemId,
        });
    };
    const emitReasoning = (item: Record<string, unknown>) => {
        const id = asString(item.id);
        if ((id && emittedReasoning.has(id)) || !asString(item.encrypted_content)) return undefined;
        if (id) emittedReasoning.add(id);
        return blkChunk({
            type: "thinking",
            thinking: extractReasoningSummary(item) || (id ? (summaries.get(id) ?? "") : ""),
            providerData: toJsonValue(item) as C.JsonObject,
        });
    };

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) break;
        const { ev, p } = f;
        const delta = asString(p.delta);
        if (ev === "response.output_text.delta" && delta) yield txtChunk(delta);
        else if (
            delta &&
            (ev === "response.reasoning_summary_text.delta" ||
                ev === "response.reasoning_text.delta")
        )
            yield thkChunk(delta);
        else if (ev === "response.output_item.added") {
            const it = asObj(p.item);
            const itemId =
                it && asString(it.type) === "function_call"
                    ? (asString(it.id) ?? asString(it.call_id) ?? "")
                    : "";
            if (it && itemId)
                pending.set(itemId, {
                    itemId,
                    callId: asString(it.call_id) ?? itemId,
                    name: asString(it.name) ?? "",
                    args: "",
                });
        } else if (ev === "response.function_call_arguments.delta") {
            const e = pending.get(asString(p.item_id) ?? "");
            if (e && delta) e.args += delta;
        } else if (ev === "response.function_call_arguments.done") {
            const c = emitCall(p, asString(p.item_id) ?? "");
            if (c) yield c;
        } else if (ev === "response.output_item.done") {
            const it = asObj(p.item);
            const t = asString(it?.type);
            if (it && t === "function_call") {
                const c = emitCall(it, asString(it.id) ?? "");
                if (c) yield c;
            } else if (it && t === "reasoning") {
                const id = asString(it.id);
                if (id) summaries.set(id, extractReasoningSummary(it));
                const c = emitReasoning(it);
                if (c) yield c;
            }
        } else if (ev === "response.completed" || ev === "response.incomplete") {
            sawTerminal = true;
            const resp = asObj(p.response);
            for (const raw of Array.isArray(resp?.output) ? resp.output : []) {
                const it = asObj(raw);
                const c = it && asString(it.type) === "reasoning" ? emitReasoning(it) : undefined;
                if (c) yield c;
            }
            const u = asObj(resp?.usage);
            if (u)
                yield usageChunk(
                    asNumber(u.input_tokens) ?? 0,
                    asNumber(u.output_tokens) ?? 0,
                    asNumber(asObj(u.input_tokens_details)?.cached_tokens),
                );
            if (ev === "response.incomplete") {
                const reason =
                    asString(
                        (asObj(resp?.incomplete_details) ?? asObj(p.incomplete_details))?.reason,
                    ) ?? "incomplete";
                for (const e of pending.values()) {
                    if (!e.name || emittedCalls.has(e.callId)) continue;
                    emittedCalls.add(e.callId);
                    yield makeToolCallChunk(e.callId, e.name, e.args, {
                        itemId: e.itemId,
                        parseError: `Tool call truncated because response was incomplete (${reason})`,
                    });
                }
                yield incChunk(reason);
            }
            if (!doneEmitted) {
                doneEmitted = true;
                yield DONE;
            }
        } else if (ev === "response.failed" || ev === "error")
            throw E.classifyStreamError(streamErrMsg(p, "OpenAI Responses stream error"));
    }
    if (!sawTerminal)
        throw new E.StreamInterruptedError(
            "OpenAI Responses stream ended before response.completed",
        );
}

async function* parseOpenAiChatSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const idxById = new Map<string, number>();
    const emitted = new Set<number>();
    let nextIdx = 0;
    let lastIdx = -1;
    let sawTerminal = false;
    let doneEmitted = false;
    let truncated = false;

    const flush = (): ModelStreamChunk[] =>
        [...pending.keys()]
            .sort((a, b) => a - b)
            .flatMap((idx) => {
                const e = pending.get(idx);
                if (emitted.has(idx) || !e?.name) return [];
                emitted.add(idx);
                const parseError = truncated
                    ? "Tool call truncated due to max output tokens (finish_reason=length)"
                    : undefined;
                return [makeToolCallChunk(e.id || `call_${idx}`, e.name, e.args, { parseError })];
            });

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) {
            sawTerminal = true;
            yield* flush();
            if (!doneEmitted) {
                doneEmitted = true;
                yield DONE;
            }
            break;
        }
        const { p } = f;
        if (asObj(p.error))
            throw E.classifyStreamError(streamErrMsg(p, "OpenAI Chat Completions stream error"));
        const choice = Array.isArray(p.choices) ? asObj(p.choices[0]) : undefined;
        const d = asObj(choice?.delta);
        if (d) {
            const reasoning = pickString(d, "reasoning_content", "reasoning");
            if (reasoning) yield thkChunk(reasoning);
            const content = asString(d.content);
            if (content) yield txtChunk(content);
            for (const raw of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
                const tc = asObj(raw);
                if (!tc) continue;
                const explicit = asNumber(tc.index);
                const id = asString(tc.id);
                const idx =
                    explicit ??
                    (id ? (idxById.get(id) ?? nextIdx++) : lastIdx >= 0 ? lastIdx : nextIdx++);
                if (explicit !== undefined && idx >= nextIdx) nextIdx = idx + 1;
                lastIdx = idx;
                const cur = pending.get(idx) ?? { id: "", name: "", args: "" };
                if (id) {
                    cur.id = id;
                    idxById.set(id, idx);
                }
                const fn = asObj(tc.function);
                const name = asString(fn?.name);
                if (name && name !== cur.name) cur.name = cur.name ? cur.name + name : name;
                const args = asString(fn?.arguments);
                if (args) cur.args += args;
                pending.set(idx, cur);
            }
        }
        const finish = asString(choice?.finish_reason);
        if (finish) {
            if (finish === "error")
                throw new E.ModelProviderError("Provider finish_reason: error", {
                    retryable: true,
                });
            sawTerminal = true;
            if (finish === "length") {
                truncated = true;
                yield* flush();
                yield incChunk("max_output_tokens");
            } else if (finish === "content_filter") yield incChunk("content_filter");
            else if (finish === "tool_calls" || finish === "stop") yield* flush();
        }
        const u = asObj(p.usage);
        if (u)
            yield usageChunk(
                asNumber(u.prompt_tokens) ?? 0,
                asNumber(u.completion_tokens) ?? 0,
                asNumber(asObj(u.prompt_tokens_details)?.cached_tokens),
            );
    }
    if (!sawTerminal)
        throw new E.StreamInterruptedError(
            "OpenAI Chat Completions stream ended before finish_reason or [DONE]",
        );
    if (!doneEmitted) yield DONE;
}

export interface OpenAiResponsesChannelOptions extends HttpChannelConfig {
    mode?: "responses" | "chat";
    fallbackToChatOnNotFound?: boolean;
    promptCacheRetention?: "in_memory" | "24h" | false;
}

export class OpenAiResponsesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly cfg: OpenAiResponsesChannelOptions;
    private disableCacheRetention = false;
    constructor(options: OpenAiResponsesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
        this.cfg = options;
    }
    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const headers: Record<string, string> = makeHeaders(this.cfg, {});
        if (this.cfg.apiKey && !headers.authorization && !headers.Authorization)
            headers.authorization = `Bearer ${this.cfg.apiKey}`;
        const runChat = () =>
            runHttpSse(this.cfg, {
                url: buildEndpoint(this.baseUrl, "chat"),
                headers,
                body: buildChatPayload(req),
                label: "OpenAI Chat Completions API",
                signal: req.signal,
                parse: parseOpenAiChatSse,
            });
        if (this.cfg.mode === "chat") return yield* runChat();

        let fallback = false;
        let stripEncryptedContent = false;
        let disableRetention =
            this.disableCacheRetention || this.cfg.promptCacheRetention === false;

        for (let recovery = 0; recovery < 3; recovery += 1) {
            const body = buildResponsesPayload(req, {
                stripEncryptedContent,
                promptCacheRetention: disableRetention ? false : this.cfg.promptCacheRetention,
            });
            let yieldedAny = false;
            try {
                for await (const chunk of runHttpSse(this.cfg, {
                    url: buildEndpoint(this.baseUrl, "responses"),
                    headers,
                    body,
                    label: "OpenAI Responses API",
                    signal: req.signal,
                    parse: parseOpenAiResponsesSse,
                    onNotFound:
                        this.cfg.fallbackToChatOnNotFound !== false
                            ? () => (fallback = true)
                            : undefined,
                })) {
                    yieldedAny = true;
                    yield chunk;
                }
                break;
            } catch (err: unknown) {
                if (!yieldedAny && err instanceof E.ModelProviderError && err.status === 400) {
                    const hasEncrypted =
                        Array.isArray(body.input) &&
                        body.input.some(
                            (it) => isRecord(it) && typeof it.encrypted_content === "string",
                        );
                    if (
                        !stripEncryptedContent &&
                        hasEncrypted &&
                        /invalid_encrypted_content/iu.test(err.message)
                    ) {
                        stripEncryptedContent = true;
                        continue;
                    }
                    if (
                        !disableRetention &&
                        "prompt_cache_retention" in body &&
                        /prompt_cache_retention/iu.test(err.message)
                    ) {
                        disableRetention = true;
                        this.disableCacheRetention = true;
                        continue;
                    }
                }
                throw err;
            }
        }
        if (fallback) yield* runChat();
    }
}

const ANTHROPIC_BUDGET: Readonly<Record<Exclude<C.ReasoningEffort, "none">, number>> = {
    low: 2048,
    medium: 6144,
    high: 12288,
    xhigh: 20480,
    max: 32768,
};

function isAnthropicAdaptiveThinkingModel(model: string): boolean {
    const normalized = model.trim().toLowerCase().split("/").pop() ?? "";
    return /claude-(?:(?:opus|sonnet|haiku)-)?4[.-](?:[6-9]|\d{2,})\b/u.test(normalized);
}

const mapAnthropicAdaptiveEffort = (
    effort: Exclude<C.ReasoningEffort, "none">,
): "low" | "medium" | "high" | "max" => (effort === "xhigh" ? "max" : effort);

export interface AnthropicMessagesChannelOptions extends HttpChannelConfig {
    anthropicVersion?: string;
    maxTokens?: number;
    thinkingBudgetTokens?: number;
    promptCacheTtl?: "5m" | "1h";
}
type AnthropicBlock =
    | {
          kind: "tool_use";
          id: string;
          name: string;
          partialJson: string;
          fallbackInput?: C.JsonValue;
      }
    | { kind: "thinking"; thinking: string; signature: string }
    | { kind: "redacted_thinking"; data: string };

function buildAnthropicPayload(
    req: ModelStreamRequest,
    defaultMax: number,
    defaultBudget?: number,
    defaultCacheTtl?: "5m" | "1h",
): C.JsonObject {
    const sys: C.JsonObject[] = [];
    const messages: Array<{ role: "user" | "assistant"; content: C.JsonObject[] }> = [];
    const push = (role: "user" | "assistant", blocks: C.JsonObject[]) => {
        if (!blocks.length) return;
        const prev = messages[messages.length - 1];
        if (prev?.role === role) prev.content.push(...blocks);
        else messages.push({ role, content: [...blocks] });
    };

    for (const m of req.messages) {
        if (m.role === "system") {
            if (m.content) sys.push({ type: "text", text: m.content });
        } else if (m.role === "user") {
            push(
                "user",
                m.contentParts?.length
                    ? mapParts(
                          m.contentParts,
                          (p) => ({
                              type: "image",
                              source: {
                                  type: "base64",
                                  media_type: p.mimeType,
                                  data: p.base64Data,
                              },
                          }),
                          (text) => ({ type: "text", text }),
                      )
                    : [{ type: "text", text: m.content }],
            );
        } else if (m.role === "assistant") {
            const blocks: C.JsonObject[] = [];
            for (const b of m.thinkingBlocks ?? []) {
                if (b.type === "redacted_thinking")
                    blocks.push({ type: "redacted_thinking", data: b.data });
                else if (b.signature?.trim())
                    blocks.push({ type: "thinking", thinking: b.thinking, signature: b.signature });
            }
            if (m.content) blocks.push({ type: "text", text: m.content });
            for (const c of m.toolCalls ?? [])
                blocks.push({
                    type: "tool_use",
                    id: c.id,
                    name: c.name,
                    input: isRecord(c.arguments) ? c.arguments : { value: c.arguments },
                });
            push("assistant", blocks);
        } else
            push("user", [
                {
                    type: "tool_result",
                    tool_use_id: m.toolCallId ?? "unknown",
                    content: m.content,
                    ...compactObj({ is_error: m.isError ? true : undefined }),
                },
            ]);
    }

    const ttl = req.promptCacheTtl ?? defaultCacheTtl;
    const cc: C.JsonObject = ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : EPHEMERAL;

    if (sys.length) {
        sys[0].cache_control = cc;
        if (sys.length > 1) sys[sys.length - 1].cache_control = cc;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role !== "user" || !messages[i].content.length) continue;
        const last = messages[i].content[messages[i].content.length - 1];
        if (["text", "image", "tool_result"].includes(asString(last.type) ?? ""))
            last.cache_control = cc;
        break;
    }

    const baseMax = posNum(req.maxTokens) ?? defaultMax;
    const useAdaptive = isAnthropicAdaptiveThinkingModel(req.model);
    let thinking: C.JsonObject | undefined;
    let outputConfig: C.JsonObject | undefined;
    let maxTokens = baseMax;

    if (req.reasoningEffort !== "none") {
        if (useAdaptive) {
            if (req.reasoningEffort) {
                thinking = { type: "adaptive" };
                outputConfig = { effort: mapAnthropicAdaptiveEffort(req.reasoningEffort) };
            } else if (posNum(defaultBudget)) {
                thinking = { type: "adaptive" };
            }
        } else {
            let budget = req.reasoningEffort
                ? ANTHROPIC_BUDGET[req.reasoningEffort]
                : posNum(defaultBudget);
            if (budget) {
                maxTokens = Math.min(64_000, Math.max(baseMax, budget + 4096));
                budget = Math.min(budget, Math.max(1024, maxTokens - 1024));
                thinking = { type: "enabled", budget_tokens: budget };
            }
        }
    }

    const tools: C.JsonObject[] | undefined = req.tools.length
        ? req.tools.map((t, i) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema,
              ...(i === req.tools.length - 1 ? { cache_control: cc } : {}),
          }))
        : undefined;

    return {
        model: req.model,
        max_tokens: maxTokens,
        stream: true,
        ...compactObj({
            thinking,
            output_config: outputConfig,
            system: sys.length ? sys : undefined,
            tools,
        }),
        messages,
    };
}

async function* parseAnthropicSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const blocks = new Map<number, AnthropicBlock>();
    let rawIn = 0;
    let outTok = 0;
    let cacheRead: number | undefined;
    let cacheCreate: number | undefined;
    let usageEmitted = false;
    let sawStop = false;

    const updUsage = (u: Record<string, unknown>) => {
        rawIn = asNumber(u.input_tokens) ?? rawIn;
        outTok = asNumber(u.output_tokens) ?? outTok;
        cacheRead = asNumber(u.cache_read_input_tokens) ?? cacheRead;
        cacheCreate = asNumber(u.cache_creation_input_tokens) ?? cacheCreate;
    };
    const emitUsage = () =>
        usageChunk(rawIn + (cacheRead ?? 0) + (cacheCreate ?? 0), outTok, cacheRead, cacheCreate);

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) continue;
        const { ev, p } = f;
        const idx = asNumber(p.index) ?? 0;
        if (ev === "message_start") {
            const u = asObj(asObj(p.message)?.usage);
            if (u) updUsage(u);
        } else if (ev === "content_block_start") {
            const blk = asObj(p.content_block);
            const t = asString(blk?.type);
            if (blk && t === "tool_use")
                blocks.set(idx, {
                    kind: "tool_use",
                    id: asString(blk.id) ?? `tool_${idx}`,
                    name: asString(blk.name) ?? "",
                    partialJson: "",
                    fallbackInput: blk.input !== undefined ? toJsonValue(blk.input) : undefined,
                });
            else if (blk && t === "thinking") {
                const thinking = asString(blk.thinking) ?? "";
                blocks.set(idx, {
                    kind: "thinking",
                    thinking,
                    signature: asString(blk.signature) ?? "",
                });
                if (thinking) yield thkChunk(thinking);
            } else if (blk && t === "redacted_thinking")
                blocks.set(idx, { kind: "redacted_thinking", data: asString(blk.data) ?? "" });
        } else if (ev === "content_block_delta") {
            const d = asObj(p.delta);
            const active = blocks.get(idx);
            const dt = asString(d?.type);
            if (dt === "text_delta" && asString(d?.text)) yield txtChunk(asString(d?.text)!);
            else if (dt === "thinking_delta" && asString(d?.thinking)) {
                const th = asString(d?.thinking)!;
                if (active?.kind === "thinking") active.thinking += th;
                yield thkChunk(th);
            } else if (dt === "signature_delta" && active?.kind === "thinking")
                active.signature += asString(d?.signature) ?? "";
            else if (dt === "input_json_delta" && active?.kind === "tool_use")
                active.partialJson += asString(d?.partial_json) ?? "";
        } else if (ev === "content_block_stop") {
            const active = blocks.get(idx);
            if (!active) continue;
            blocks.delete(idx);
            if (active.kind === "tool_use")
                yield makeToolCallChunk(active.id, active.name, active.partialJson, {
                    fallbackInput: active.fallbackInput ?? {},
                });
            else if (active.kind === "thinking")
                yield blkChunk({
                    type: "thinking",
                    thinking: active.thinking,
                    ...compactObj({ signature: active.signature || undefined }),
                });
            else yield blkChunk({ type: "redacted_thinking", data: active.data });
        } else if (ev === "message_delta") {
            if (asString(asObj(p.delta)?.stop_reason) === "max_tokens")
                yield incChunk("max_tokens");
            const u = asObj(p.usage);
            if (u) {
                updUsage(u);
                usageEmitted = true;
                yield emitUsage();
            }
        } else if (ev === "message_stop") {
            sawStop = true;
            if (!usageEmitted && rawIn + outTok + (cacheRead ?? 0) + (cacheCreate ?? 0) > 0) {
                usageEmitted = true;
                yield emitUsage();
            }
            yield DONE;
        } else if (ev === "error")
            throw E.classifyStreamError(streamErrMsg(p, "Anthropic Messages stream error", true));
    }
    if (!sawStop)
        throw new E.StreamInterruptedError("Anthropic Messages stream ended before message_stop");
}

export class AnthropicMessagesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly cfg: AnthropicMessagesChannelOptions;
    constructor(options: AnthropicMessagesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
        this.cfg = options;
    }
    stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const headers: Record<string, string> = makeHeaders(this.cfg, {
            "anthropic-version": this.cfg.anthropicVersion ?? "2023-06-01",
        });
        if (this.cfg.apiKey && !headers["x-api-key"]) headers["x-api-key"] = this.cfg.apiKey;
        return runHttpSse(this.cfg, {
            url: buildEndpoint(this.baseUrl, "anthropic"),
            headers,
            body: buildAnthropicPayload(
                req,
                this.cfg.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
                this.cfg.thinkingBudgetTokens,
                this.cfg.promptCacheTtl,
            ),
            label: "Anthropic Messages API",
            signal: req.signal,
            parse: parseAnthropicSse,
        });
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

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        this.recordedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({
                ...m,
                ...compactObj({
                    contentParts: m.contentParts && [...m.contentParts],
                    thinkingBlocks: m.thinkingBlocks && [...m.thinkingBlocks],
                    toolCalls: m.toolCalls?.map((tc) => ({ ...tc })),
                }),
            })),
            tools: [...req.tools],
        });
        const chunks = this.scriptedTurns
            ? (this.scriptedTurns[this.turnIndex++] ?? [DONE])
            : this.generateInteractiveChunks(req);
        for (const chunk of chunks) {
            if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
            if (this.chunkDelayMs > 0)
                await E.sleepWithAbort(this.chunkDelayMs, req.signal, ABORT_MSG);
            if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
            yield chunk;
        }
    }

    private generateInteractiveChunks(req: ModelStreamRequest): ModelStreamChunk[] {
        const last = req.messages[req.messages.length - 1];
        const prompt =
            [...req.messages]
                .reverse()
                .find((m) => m.role === "user")
                ?.content.trim() ?? "";
        const meta = [
            req.approvalProfile && `mode=${req.approvalProfile}`,
            req.reasoningEffort && `effort=${req.reasoningEffort}`,
        ].filter(Boolean);
        const tag = meta.length ? ` [${meta.join(", ")}]` : "";
        const tok = (min: number, len: number) => Math.max(min, Math.ceil(len / 4));
        const turn = (th: string, main: ModelStreamChunk, i: number, o: number) => [
            thkChunk(th),
            main,
            usageChunk(i, o),
            DONE,
        ];
        if (last?.role === "tool") {
            const summary = `Tool result (${last.toolCallId ?? "call"}): ${last.content}`;
            return turn(
                `Reviewing tool output before responding${tag}.`,
                txtChunk(summary),
                tok(16, prompt.length),
                tok(8, summary.length),
            );
        }
        const dir = /^\/tool\s+([A-Za-z0-9._-]+)(?:\s+([\s\S]+))?$/u.exec(prompt);
        const matched = dir ? req.tools.find((t) => t.name === dir[1]) : undefined;
        if (dir && matched)
            return turn(
                `Invoking requested tool "${matched.name}" in mock mode${tag}.`,
                makeToolCallChunk(
                    `mock_call_${this.recordedRequests.length}`,
                    matched.name,
                    dir[2] ?? "{}",
                ),
                tok(12, prompt.length),
                16,
            );
        const reply = `[mock:${req.model}]${tag}${req.tools.length ? ` (${req.tools.length} tools available)` : ""} ${prompt || "Ready."}`;
        return turn(
            `Generating deterministic mock response${tag}.`,
            txtChunk(reply),
            tok(10, prompt.length),
            tok(6, reply.length),
        );
    }
}
