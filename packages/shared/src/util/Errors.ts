import { createRemoteError, type RemoteError } from "../transport/Error.js";
import { controlErrorCodes } from "../types/Error.js";
import type { JsonValue } from "../types/Json.js";

export const Errors = Object.freeze({
    abort(signal: AbortSignal | undefined, fallback = "Operation was aborted."): Error {
        return signal?.reason instanceof Error ? signal.reason : new Error(fallback);
    },
    code(error: unknown): string | undefined {
        return typeof error === "object" &&
            error !== null &&
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : undefined;
    },
    invalidTarget(message: string, details?: Record<string, JsonValue>): RemoteError {
        return createRemoteError({
            code: controlErrorCodes.invalidTarget,
            ...(details === undefined ? {} : { details }),
            message,
            retryable: false,
        });
    },
    isEnoent(error: unknown): error is NodeJS.ErrnoException {
        return Errors.code(error) === "ENOENT";
    },
    message(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    },
    remote(
        code: string,
        message: string,
        details?: Record<string, JsonValue>,
        retryable = false,
    ): RemoteError {
        return createRemoteError({
            code,
            ...(details === undefined ? {} : { details }),
            message,
            retryable,
        });
    },
    toError(error: unknown): Error {
        return error instanceof Error ? error : new Error(String(error));
    },
});
