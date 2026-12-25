export class ContextOverflowError extends Error {
    readonly status?: number;

    constructor(message: string, status?: number) {
        super(message);
        this.name = "ContextOverflowError";
        this.status = status;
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

    constructor(message: string, options: ModelProviderErrorOptions = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = "ModelProviderError";
        this.status = options.status;
        this.headers = options.headers;
        this.retryable = options.retryable ?? false;
        this.code = options.code;
        this.retriesExhausted = options.retriesExhausted;
    }
}

export class StreamInterruptedError extends ModelProviderError {
    constructor(message: string, options: Omit<ModelProviderErrorOptions, "retryable"> = {}) {
        super(message, { ...options, retryable: true });
        this.name = "StreamInterruptedError";
    }
}

export function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

export function isContextOverflowError(error: unknown): error is ContextOverflowError {
    if (error instanceof ContextOverflowError) {
        return true;
    }
    if (error instanceof Error) {
        const status = error instanceof ModelProviderError ? error.status : undefined;
        return isContextOverflowMessage(error.message, status);
    }
    return false;
}

const NON_OVERFLOW_PATTERNS: readonly RegExp[] = [
    /^(?:Throttling error|Service unavailable):/iu,
    /rate limit/iu,
    /too many requests/iu,
];

const OVERFLOW_PATTERNS: readonly RegExp[] = [
    /prompt (?:is )?too long/iu,
    /prompt exceeds max length/iu,
    /(?<![a-z0-9_])request_too_large(?![a-z0-9_])/iu,
    /decoded body exceeds \d+ bytes/iu,
    /input is too long for requested model/iu,
    /exceeds the context window/iu,
    /exceeds (?:the )?(?:model'?s )?maximum context length/iu,
    /context window exceeded/iu,
    /input token count.*exceeds the maximum/iu,
    /maximum prompt length is \d+/iu,
    /reduce the length of the messages/iu,
    /maximum context length is \d+ tokens/iu,
    /exceeds (?:the )?maximum allowed input length/iu,
    /longer than the model'?s context length/iu,
    /exceeds the available context size/iu,
    /greater than the context length/iu,
    /context window exceeds limit/iu,
    /exceeded model token limit/iu,
    /too large for model with \d+ maximum context length/iu,
    /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/iu,
    /model_context_window_exceeded/iu,
    /range of input length should be/iu,
    /context[_ ]length[_ ]exceeded/iu,
    /too many tokens/iu,
    /token limit exceeded/iu,
];

export function isContextOverflowMessage(message: string, status?: number): boolean {
    if (NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))) {
        return false;
    }
    if (status === 413) {
        return true;
    }
    return OVERFLOW_PATTERNS.some((pattern) => pattern.test(message));
}

const NON_RETRYABLE_LIMIT_PATTERN = new RegExp(
    [
        "GoUsageLimitError",
        "FreeUsageLimitError",
        "Monthly usage limit reached",
        "available balance",
        "insufficient_quota",
        "out of budget",
        "quota exceeded",
        "billing",
        "invalid_api_key",
        "authentication_error",
        "permission_error",
        "subscription_sharing_usage_limit_exceeded",
        "subscription_sharing_workplace_individual_usage_limit_exceeded",
        '"code"\\s*:\\s*"?1308(?![0-9])',
        "reached (?:your monthly|today's) .*?(?:allowance|limit)",
    ].join("|"),
    "iu",
);

const RETRYABLE_MESSAGE_PATTERN = new RegExp(
    [
        "overloaded",
        "server_busy",
        "servers are currently busy",
        "currently experiencing high demand",
        "model is at capacity",
        "admission ceiling",
        "rate.?limit",
        "too many requests",
        "rate increased too quickly",
        "(?<![a-z0-9])(?:429|500|502|503|504|520|524|525|529)(?![a-z0-9])",
        "service.?(?:is.?)?(?:temporarily.?)?unavailable",
        "provider.?(?:is.?)?temporarily.?unavailable",
        "server.?error",
        "internal.?error",
        "provider.?returned.?(?:an.?)?error",
        '"type"\\s*:\\s*"api_error"',
        "unable to forward upstream",
        "upstream.?request.?failed",
        "upstream_stream_read_error",
        "stream was interrupted",
        "upstream.?sse.?stream.?failed",
        "network.?error",
        "connection.?error",
        "connection.?refused",
        "connection.?lost",
        "connection.?closed",
        "other side closed",
        "fetch failed",
        "getaddrinfo",
        "(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])",
        "connection reset by peer",
        "ENOTFOUND",
        "EAI_AGAIN",
        "upstream.?connect",
        "reset before headers",
        "socket hang up",
        "socket connection was closed",
        "timed? out",
        "timeout",
        "terminated",
        "ended without",
        "stream ended before",
        "stream disconnected before completion",
        "ended the response before it was complete",
        "provider finish_reason: error",
        "you can retry your request",
        "try your request again",
        "please retry your request",
    ].join("|"),
    "iu",
);

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
    408, 409, 429, 500, 502, 503, 504, 520, 524, 525, 529,
]);

export function classifyHttpError(
    providerLabel: string,
    status: number,
    errorText: string,
    headers?: Headers,
): Error {
    const message = `${providerLabel} request failed (${status}): ${errorText}`;

    if (isContextOverflowMessage(errorText, status)) {
        return new ContextOverflowError(message, status);
    }

    const shouldRetryHeader = headers?.get("x-should-retry")?.trim().toLowerCase();
    let retryable: boolean;

    if (shouldRetryHeader === "false") {
        retryable = false;
    } else if (NON_RETRYABLE_LIMIT_PATTERN.test(errorText)) {
        retryable = false;
    } else if (shouldRetryHeader === "true") {
        retryable = true;
    } else if (RETRYABLE_HTTP_STATUSES.has(status) || status >= 500) {
        retryable = true;
    } else {
        retryable = false;
    }

    return new ModelProviderError(message, {
        status,
        headers,
        retryable,
    });
}

export function classifyStreamError(message: string): Error {
    if (isContextOverflowMessage(message)) {
        return new ContextOverflowError(message);
    }
    const retryable =
        !NON_RETRYABLE_LIMIT_PATTERN.test(message) && RETRYABLE_MESSAGE_PATTERN.test(message);
    return new ModelProviderError(message, { retryable });
}

export function isRetryableModelError(error: unknown): boolean {
    if (isAbortError(error) || isContextOverflowError(error)) {
        return false;
    }
    if (error instanceof ModelProviderError) {
        return error.retryable;
    }
    if (error instanceof Error) {
        const message = [error.message, error.cause instanceof Error ? error.cause.message : ""]
            .filter(Boolean)
            .join(" ");
        if (NON_RETRYABLE_LIMIT_PATTERN.test(message)) {
            return false;
        }
        return RETRYABLE_MESSAGE_PATTERN.test(message);
    }
    return false;
}

export const DEFAULT_MAX_RETRIES = 4;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

export function parseRetryAfterMs(headers?: Headers): number | undefined {
    if (!headers) return undefined;

    const retryAfterMs = headers.get("retry-after-ms");
    if (retryAfterMs) {
        const parsed = Number.parseFloat(retryAfterMs);
        if (Number.isFinite(parsed) && parsed >= 0) {
            return parsed;
        }
    }

    const retryAfter = headers.get("retry-after");
    if (retryAfter) {
        const seconds = Number.parseFloat(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return seconds * 1000;
        }
        const dateMs = Date.parse(retryAfter);
        if (Number.isFinite(dateMs)) {
            return Math.max(0, dateMs - Date.now());
        }
    }

    return undefined;
}

export function computeRetryDelayMs(
    error: unknown,
    retryIndex: number,
    options: {
        baseDelayMs?: number;
        maxRetryDelayMs?: number;
        randomFn?: () => number;
    } = {},
): number {
    const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const randomFn = options.randomFn ?? Math.random;

    if (error instanceof ModelProviderError) {
        const serverDelay = parseRetryAfterMs(error.headers);
        if (serverDelay !== undefined) {
            if (maxRetryDelayMs > 0 && serverDelay > maxRetryDelayMs) {
                throw new ModelProviderError(
                    `Server requested ${Math.ceil(serverDelay / 1000)}s retry delay (max: ${Math.ceil(maxRetryDelayMs / 1000)}s). ${error.message}`,
                    {
                        status: error.status,
                        headers: error.headers,
                        retryable: false,
                        cause: error,
                    },
                );
            }
            return Math.max(0, Math.round(serverDelay));
        }
    }

    const exponential = Math.min(baseDelayMs * 2 ** Math.max(0, retryIndex), 8_000);
    const jitterFactor = 1 - Math.min(1, Math.max(0, randomFn())) * 0.25;
    const computed = Math.round(exponential * jitterFactor);
    return maxRetryDelayMs > 0 ? Math.min(computed, maxRetryDelayMs) : computed;
}
