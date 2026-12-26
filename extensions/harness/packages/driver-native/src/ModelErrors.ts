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

export const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError";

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
    /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|rate increased too quickly|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525|529)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|provider.?(?:is.?)?temporarily.?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|"type"\s*:\s*"api_error"|unable to forward upstream|upstream.?request.?failed|upstream_stream_read_error|stream was interrupted|upstream.?sse.?stream.?failed|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|ended without|stream ended before|stream disconnected before completion|ended the response before it was complete|provider finish_reason: error|you can retry your request|try your request again|please retry your request/iu;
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

export function classifyHttpError(label: string, status: number, text: string, headers?: Headers) {
    const msg = `${label} request failed (${status}): ${text}`;
    if (isContextOverflowMessage(text, status)) return new ContextOverflowError(msg, status);
    const hdr = headers?.get("x-should-retry")?.trim().toLowerCase();
    const retryable =
        hdr === "false" || NON_RETRYABLE_RE.test(text)
            ? false
            : hdr === "true" || RETRYABLE_HTTP.has(status) || status >= 500;
    return new ModelProviderError(msg, { status, headers, retryable });
}

export function classifyStreamError(message: string): Error {
    return isContextOverflowMessage(message)
        ? new ContextOverflowError(message)
        : new ModelProviderError(message, {
              retryable: !NON_RETRYABLE_RE.test(message) && RETRYABLE_RE.test(message),
          });
}

export function isRetryableModelError(err: unknown): boolean {
    if (isAbortError(err) || isContextOverflowError(err)) return false;
    if (err instanceof ModelProviderError) return err.retryable;
    if (!(err instanceof Error)) return false;
    const msg = err.cause instanceof Error ? `${err.message} ${err.cause.message}` : err.message;
    return !NON_RETRYABLE_RE.test(msg) && RETRYABLE_RE.test(msg);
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
    if (serverMs !== undefined) {
        if (max > 0 && serverMs > max) {
            const err = error as ModelProviderError;
            throw new ModelProviderError(
                `Server requested ${Math.ceil(serverMs / 1000)}s retry delay (max: ${Math.ceil(max / 1000)}s). ${err.message}`,
                { status: err.status, headers: err.headers, retryable: false, cause: err },
            );
        }
        return Math.max(0, Math.round(serverMs));
    }
    const exp = Math.min(base * 2 ** Math.max(0, retryIndex), 8_000);
    const jitter = 1 - Math.min(1, Math.max(0, (opts.randomFn ?? Math.random)())) * 0.25;
    return max > 0 ? Math.min(Math.round(exp * jitter), max) : Math.round(exp * jitter);
}
