import Anthropic from "@anthropic-ai/sdk";
import { ApiError as GeminiApiError } from "@google/genai";
import * as Core from "@portable-devshell/harness-driver-core";
import OpenAI from "openai";

import type { FetchLike } from "./channel/Types.js";

export class ContextOverflowError extends Error {
    constructor(
        message: string,
        readonly status?: number,
    ) {
        super(message);
        this.name = "ContextOverflowError";
    }
}
export interface ModelProviderErrorOptions {
    status?: number;
    headers?: Headers;
    retryable?: boolean;
    code?: string;
    cause?: unknown;
    retriesExhausted?: boolean;
}
export class ModelProviderError extends Error {
    readonly status?: number;
    readonly headers?: Headers;
    readonly retryable: boolean;
    readonly code?: string;
    readonly retriesExhausted?: boolean;
    constructor(message: string, opts: ModelProviderErrorOptions = {}) {
        super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
        this.name = "ModelProviderError";
        this.status = opts.status;
        this.headers = opts.headers;
        this.retryable = opts.retryable ?? false;
        this.code = opts.code;
        this.retriesExhausted = opts.retriesExhausted;
    }
}
export class StreamInterruptedError extends ModelProviderError {
    constructor(message: string, opts: Omit<ModelProviderErrorOptions, "retryable"> = {}) {
        super(message, { ...opts, retryable: true });
        this.name = "StreamInterruptedError";
    }
}
export const isAbortError = (err: unknown): boolean =>
    err instanceof OpenAI.APIUserAbortError ||
    err instanceof Anthropic.APIUserAbortError ||
    (err instanceof Error && err.name === "AbortError");
export function createAbortError(signal?: AbortSignal, fallback = "Aborted"): Error {
    if (signal?.reason instanceof Error) return signal.reason;
    const err = new Error(fallback);
    err.name = "AbortError";
    return err;
}
export async function sleepWithAbort(ms: number, signal: AbortSignal, msg = "Aborted") {
    if (ms <= 0) return;
    if (signal.aborted) throw createAbortError(signal, msg);
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => (clearTimeout(timer), reject(createAbortError(signal, msg)));
        const timer = setTimeout(
            () => (signal.removeEventListener("abort", onAbort), resolve()),
            ms,
        );
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
const NON_OVERFLOW_RE = /^(?:Throttling error|Service unavailable):|rate limit|too many requests/iu;
const OVERFLOW_RE =
    /prompt (?:is )?too long|prompt exceeds max length|(?<![a-z0-9_])request_too_large(?![a-z0-9_])|decoded body exceeds \d+ bytes|input is too long for requested model|exceeds the context window|exceeds (?:the )?(?:model'?s )?maximum context length|context window exceeded|input token count.*exceeds the maximum|maximum prompt length is \d+|reduce the length of the messages|maximum context length is \d+ tokens|exceeds (?:the )?maximum allowed input length|longer than the model'?s context length|exceeds the available context size|greater than the context length|context window exceeds limit|exceeded model token limit|too large for model with \d+ maximum context length|prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?|model_context_window_exceeded|range of input length should be|context[_ ]length[_ ]exceeded|too many tokens|token limit exceeded/iu;
const NON_RETRYABLE_RE =
    /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|invalid_api_key|authentication_error|permission_error|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)/iu;
const RETRYABLE_RE =
    /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525|529)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|server.?error|internal.?error|"type"\s*:\s*"api_error"|upstream.?request.?failed|stream was interrupted|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|socket hang up|timed? out|timeout|terminated|ended without|stream ended before|provider finish_reason: error/iu;
const RETRYABLE_HTTP = new Set([408, 409, 429, 500, 502, 503, 504, 520, 524, 525, 529]);
export const isContextOverflowMessage = (msg: string, status?: number) =>
    !NON_OVERFLOW_RE.test(msg) && (status === 413 || OVERFLOW_RE.test(msg));
export const isContextOverflowError = (err: unknown): err is ContextOverflowError =>
    err instanceof ContextOverflowError ||
    (err instanceof Error &&
        isContextOverflowMessage(
            err.message,
            err instanceof ModelProviderError ? err.status : undefined,
        ));
export function classifyStreamError(message: string): Error {
    return isContextOverflowMessage(message)
        ? new ContextOverflowError(message)
        : new ModelProviderError(message, {
              retryable: !NON_RETRYABLE_RE.test(message) && RETRYABLE_RE.test(message),
          });
}
export function classifySdkError(
    label: string,
    err: unknown,
    opts: {
        signal?: AbortSignal;
        streamStarted?: boolean;
        retriesExhausted?: boolean;
        headers?: Headers;
    } = {},
): Error {
    if (opts.signal?.aborted || isAbortError(err)) return createAbortError(opts.signal);
    if (err instanceof ContextOverflowError || err instanceof ModelProviderError) return err;
    let status: number | undefined;
    let headers: Headers | undefined = opts.headers;
    let code: string | undefined;
    let connectionError = false;
    if (err instanceof OpenAI.APIError || err instanceof Anthropic.APIError) {
        status = err.status;
        headers = err.headers ?? headers;
        if ("code" in err && typeof err.code === "string") code = err.code;
    } else if (
        err instanceof OpenAI.APIConnectionError ||
        err instanceof Anthropic.APIConnectionError
    ) {
        connectionError = true;
    } else if (err instanceof GeminiApiError) {
        status = err.status;
    }
    const rawMsg = Core.formatErrorMessage(err);
    const msg = status !== undefined ? `${label} request failed (${status}): ${rawMsg}` : rawMsg;
    if (isContextOverflowMessage(rawMsg, status)) return new ContextOverflowError(msg, status);
    const hdr = headers?.get("x-should-retry")?.trim().toLowerCase();
    const retryable =
        hdr === "false" || NON_RETRYABLE_RE.test(rawMsg)
            ? false
            : hdr === "true" ||
              connectionError ||
              (status !== undefined && (RETRYABLE_HTTP.has(status) || status >= 500)) ||
              RETRYABLE_RE.test(rawMsg);
    if (opts.streamStarted && retryable) {
        return new StreamInterruptedError(msg, { status, headers, code, cause: err });
    }
    return new ModelProviderError(msg, {
        status,
        headers,
        code,
        retryable,
        cause: err,
        retriesExhausted: opts.streamStarted ? false : opts.retriesExhausted,
    });
}
export function isRetryableModelError(err: unknown): boolean {
    if (isAbortError(err) || isContextOverflowError(err)) return false;
    if (err instanceof ModelProviderError) return err.retryable;
    if (err instanceof OpenAI.APIConnectionError || err instanceof Anthropic.APIConnectionError)
        return true;
    if (!(err instanceof Error)) return false;
    const msg = err.cause instanceof Error ? `${err.message} ${err.cause.message}` : err.message;
    return !NON_RETRYABLE_RE.test(msg) && RETRYABLE_RE.test(msg);
}
export function createChannelFetch(
    baseFetch: FetchLike = fetch,
    opts: {
        stripAuthIfDummy?: boolean;
        cancelStatusesOnPathSuffix?: { suffix: string; statuses: readonly number[] };
    } = {},
): FetchLike {
    return async (input, init) => {
        let nextInit = init;
        if (opts.stripAuthIfDummy && init?.headers) {
            const h = new Headers(init.headers);
            let changed = false;
            if (h.get("authorization") === "Bearer not-set") {
                h.delete("authorization");
                changed = true;
            }
            if (h.get("x-api-key") === "not-set") {
                h.delete("x-api-key");
                changed = true;
            }
            if (h.get("x-goog-api-key") === "not-set") {
                h.delete("x-goog-api-key");
                changed = true;
            }
            if (changed) nextInit = { ...init, headers: h };
        }
        const res = await baseFetch(input, nextInit);
        const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (
            opts.cancelStatusesOnPathSuffix &&
            opts.cancelStatusesOnPathSuffix.statuses.includes(res.status) &&
            urlStr.replace(/\?.*$/u, "").endsWith(opts.cancelStatusesOnPathSuffix.suffix)
        ) {
            void res.body?.cancel().catch(() => {});
            return new Response("", { status: res.status, statusText: res.statusText });
        }
        if (res.status === 429 && !res.headers.has("x-should-retry")) {
            const body = await res.text().catch(() => "");
            const headers = new Headers(res.headers);
            if (NON_RETRYABLE_RE.test(body)) headers.set("x-should-retry", "false");
            return new Response(body, { status: res.status, statusText: res.statusText, headers });
        }
        return res;
    };
}
export const DEFAULT_MAX_RETRIES = 4;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
export function parseRetryAfterMs(headers?: Headers): number | undefined {
    const ms = Number.parseFloat(headers?.get("retry-after-ms") ?? "");
    if (Number.isFinite(ms) && ms >= 0) return ms;
    const ra = headers?.get("retry-after");
    if (!ra) return undefined;
    const secs = Number.parseFloat(ra);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const dateMs = Date.parse(ra);
    return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}
export function computeRetryDelayMs(
    error: unknown,
    retryIndex: number,
    opts: { baseDelayMs?: number; maxRetryDelayMs?: number; randomFn?: () => number } = {},
): number {
    const base = opts.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const max = opts.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const serverMs =
        error instanceof ModelProviderError ? parseRetryAfterMs(error.headers) : undefined;
    if (serverMs !== undefined) return Math.max(0, Math.round(serverMs));
    const exp = Math.min(base * 2 ** Math.max(0, retryIndex), 8_000);
    const jitter = 1 - Math.min(1, Math.max(0, (opts.randomFn ?? Math.random)())) * 0.25;
    return max > 0 ? Math.min(Math.round(exp * jitter), max) : Math.round(exp * jitter);
}
