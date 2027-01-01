export class DriverError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    readonly usageLimitResetAt?: string;

    constructor(code: string, message: string, retryable = false, usageLimitResetAt?: string) {
        super(message);
        this.name = "DriverError";
        this.code = code;
        this.retryable = retryable;
        this.usageLimitResetAt = usageLimitResetAt;
    }
}

export function normalizeDriverError(err: unknown): DriverError {
    if (err instanceof DriverError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    if (lower.includes("abort") || lower.includes("cancel")) {
        return new DriverError("driver.aborted", msg, false);
    }
    if (lower.includes("rate limit") || lower.includes("usage limit") || lower.includes("429")) {
        return new DriverError("driver.usage_limit", msg, true);
    }
    if (lower.includes("timeout") || lower.includes("timed out")) {
        return new DriverError("driver.timeout", msg, true);
    }
    return new DriverError("driver.failed", msg, false);
}
