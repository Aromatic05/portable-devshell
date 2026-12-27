import type { JsonObject } from "@portable-devshell/harness-contracts";

export class ControlOfflineError extends Error {
    readonly code = "control.offline";
    readonly retryable = true;

    constructor(
        message = "DevShell Control is offline or unreachable; harness-daemon can continue in standalone mode.",
        options?: { cause?: unknown },
    ) {
        super(message, options);
        this.name = "ControlOfflineError";
    }
}

export class InstanceAccessDeniedError extends Error {
    readonly code = "bridge.instanceAccessDenied";
    constructor(message = "Unknown or unavailable instance.") {
        super(message);
        this.name = "InstanceAccessDeniedError";
    }
}

export class ToolUnavailableError extends Error {
    readonly code = "bridge.toolUnavailable";
    constructor(toolName: string) {
        super(`Unknown or unavailable bridge tool: ${toolName}`);
        this.name = "ToolUnavailableError";
    }
}

const OFFLINE_ERROR_CODES = new Set([
    "ENOENT",
    "ECONNREFUSED",
    "EPIPE",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "control.notRunning",
    "control.offline",
]);

export function isControlOfflineError(error: unknown): boolean {
    if (error instanceof ControlOfflineError) return true;
    let cur: unknown = error;
    for (let i = 0; i < 5 && typeof cur === "object" && cur !== null; i += 1) {
        const code = "code" in cur ? String((cur as { code?: unknown }).code) : undefined;
        if (code !== undefined && OFFLINE_ERROR_CODES.has(code)) return true;
        cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
    }
    return false;
}

export const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
    Boolean(signal?.aborted) ||
    (error instanceof Error && (error.name === "AbortError" || error.message === "Aborted"));

export function isInstanceNotReadyError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    return code === "core.instanceNotReady" || code === "mcp.instanceNotReady";
}

export const isJsonObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

export function compactProps<T extends Record<string, unknown>>(obj: T): Partial<T> {
    const out: Partial<T> = {};
    for (const key of Object.keys(obj) as Array<keyof T>) {
        if (obj[key] !== undefined) out[key] = obj[key];
    }
    return out;
}

export async function waitForValueOrAbort<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    if (!signal) return await promise;
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("Aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        return await Promise.race([promise, abortPromise]);
    } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
    }
}

export async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
    });
    try {
        await Promise.race([promise.catch(() => undefined), timeoutPromise]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
