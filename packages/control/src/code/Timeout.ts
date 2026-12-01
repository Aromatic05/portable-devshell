import {
    controlErrorCodes,
    createRemoteError,
    type JsonValue,
} from "@portable-devshell/shared";

export const CODE_EVAL_MIN_TIMEOUT_MS = 1;
export const CODE_EVAL_DEFAULT_TIMEOUT_MS = 120_000;
export const CODE_EVAL_MAX_TIMEOUT_MS = 600_000;

export function parseCodeEvalTimeoutMs(
    value: JsonValue | undefined,
    options: {
        readonly allowNull?: boolean;
        readonly label: string;
        readonly maxTimeoutMs?: number;
    },
): number | undefined {
    if (value === undefined || (options.allowNull === true && value === null)) {
        return undefined;
    }
    const maxTimeoutMs = options.maxTimeoutMs ?? CODE_EVAL_MAX_TIMEOUT_MS;
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < CODE_EVAL_MIN_TIMEOUT_MS ||
        value > maxTimeoutMs
    ) {
        throw createRemoteError({
            code: controlErrorCodes.codeEvalInvalid,
            message: `${options.label} timeoutMs must be an integer between ${CODE_EVAL_MIN_TIMEOUT_MS} and ${maxTimeoutMs}.`,
            retryable: false,
        });
    }
    return value;
}

export function resolveCodeEvalTimeoutMs(
    requested: number | undefined,
    limits: { readonly defaultTimeoutMs: number; readonly maxTimeoutMs: number },
): number {
    if (requested === undefined) return limits.defaultTimeoutMs;
    if (!Number.isFinite(requested) || requested < CODE_EVAL_MIN_TIMEOUT_MS) {
        throw createRemoteError({
            code: controlErrorCodes.codeEvalInvalid,
            message: "timeoutMs must be a positive number.",
            retryable: false,
        });
    }
    return Math.min(Math.floor(requested), limits.maxTimeoutMs);
}
