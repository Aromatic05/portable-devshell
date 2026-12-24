import {
    Errors,
    createRemoteError,
    readCommandDiagnostic,
    runtimeErrorCodes,
    type CommandDiagnostic,
} from "@portable-devshell/shared";
import { toJsonDetails } from "../../transport/endpoint/channel/worker/Error.js";

export { readCommandDiagnostic };

export function getErrorCode(error: unknown, fallback: string): string {
    return Errors.code(error) ?? fallback;
}

export function readErrorMessage(error: unknown): string {
    if (typeof error === "object" && error !== null && "details" in error) {
        const details = error.details;
        if (typeof details === "object" && details !== null && !Array.isArray(details)) {
            const causeMessage = (details as Record<string, unknown>).causeMessage;
            if (typeof causeMessage === "string" && causeMessage.length > 0) {
                return causeMessage;
            }
        }
    }
    return error instanceof Error ? error.message : String(error);
}

export function isKnownErrorCode(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
    );
}

export function withInstanceDetails(
    details: CommandDiagnostic | undefined,
    instance: string,
): CommandDiagnostic {
    return {
        ...(details ?? {}),
        instance,
    };
}

export function wrapWorkerCommandError(
    error: unknown,
    code: string,
    message: string,
    instance: string,
): unknown {
    if (
        !isKnownErrorCode(error) ||
        getErrorCode(error, code) === code ||
        getErrorCode(error, code) !== runtimeErrorCodes.providerFailed
    ) {
        return error;
    }

    return createRemoteError({
        code,
        cause: error,
        message,
        retryable: false,
        details: toJsonDetails(
            withInstanceDetails(
                readCommandDiagnostic((error as { details?: unknown }).details),
                instance,
            ),
        ),
    });
}
