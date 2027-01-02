import { Errors } from "@portable-devshell/shared";

export { isAbortError } from "@portable-devshell/harness-contracts";

export class ControlOfflineError extends Error {
    readonly code = "control.offline";
    readonly retryable = true;

    constructor(message = "DevShell Control is offline or unreachable.", options?: ErrorOptions) {
        super(message, options);
        this.name = "ControlOfflineError";
    }
}

export class ToolUnavailableError extends Error {
    readonly code = "bridge.toolUnavailable";

    constructor(toolName: string) {
        super(`DevShell tool "${toolName}" is not available in this session.`);
        this.name = "ToolUnavailableError";
    }
}

export class InstanceAccessDeniedError extends Error {
    readonly code = "bridge.instanceAccessDenied";

    constructor(instance?: string) {
        super(
            instance
                ? `Access to DevShell instance "${instance}" is not allowed in this session.`
                : "Access to the requested DevShell instance is not allowed in this session.",
        );
        this.name = "InstanceAccessDeniedError";
    }
}

const OFFLINE_ERROR_CODES = new Set([
    "control.notRunning",
    "control.offline",
    "ECONNREFUSED",
    "ECONNRESET",
    "EPIPE",
    "ETIMEDOUT",
    "ENETUNREACH",
    "EHOSTUNREACH",
]);

export function isControlOfflineError(
    error: unknown,
    options: { readonly allowEnoent?: boolean } = {},
): boolean {
    if (error instanceof ControlOfflineError) return true;
    if (typeof error !== "object" || error === null) return false;
    const candidate = error as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") {
        if (OFFLINE_ERROR_CODES.has(candidate.code)) return true;
        if (options.allowEnoent && candidate.code === "ENOENT") return true;
    }
    if (typeof candidate.message === "string") {
        if (
            /(Control server is not running|Endpoint closed|transport closed|WebSocket connection failed|ECONNREFUSED)/iu.test(
                candidate.message,
            )
        ) {
            return true;
        }
        if (options.allowEnoent && /\bENOENT\b/u.test(candidate.message)) {
            return true;
        }
    }
    if (candidate.cause !== undefined && candidate.cause !== error) {
        return isControlOfflineError(candidate.cause, options);
    }
    return false;
}

export async function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(Errors.abort(signal, "Operation aborted."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
}

export async function waitWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
): Promise<T | undefined> {
    if (timeoutMs <= 0) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } catch {
        return undefined;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
