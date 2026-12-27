import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import { ABORT_MSG, type HttpChannelConfig, type ModelStreamChunk } from "./Types.js";

export const DEFAULT_SSE_IDLE_TIMEOUT_MS = 90_000;

export interface SseEvent {
    event?: string;
    data: string;
}

export type SseParser = (
    s: ReadableStream<Uint8Array>,
    sig: AbortSignal,
    idleMs?: number,
) => AsyncIterable<ModelStreamChunk>;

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

export async function* iterSseJson(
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
            if (Core.isRecord(p))
                yield { done: false as const, ev: Core.asString(p.type) ?? sse.event ?? "", p };
        } catch {
            // Skip non-JSON SSE keepalive frames.
        }
    }
}

export async function* runHttpSse(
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
                throw new E.StreamInterruptedError(Core.formatErrorMessage(err), {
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
                    : new E.ModelProviderError(Core.formatErrorMessage(err), {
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
