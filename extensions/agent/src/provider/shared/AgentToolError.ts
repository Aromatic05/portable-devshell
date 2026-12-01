import type { JsonValue } from "@portable-devshell/shared";

const TOOL_CALL_ERROR_PAYLOAD_SYMBOL = Symbol.for(
    "portable-devshell.toolcall.errorPayload",
);
const UNKNOWN_ERROR_CODE = "error.unknown";

export interface AgentToolErrorPayload {
    cause?: JsonValue;
    code?: string;
    comment?: string[];
    commentPath?: string;
    commentInstance?: string;
    commentBytes?: number;
    commentExpiresAtMs?: number;
    details?: JsonValue;
    message: string;
    retryable?: boolean;
}

export function encodeAgentToolError(error: unknown): AgentToolErrorPayload {
    const payload: AgentToolErrorPayload = { message: errorMessage(error) };
    if (typeof error !== "object" || error === null) return payload;
    if ("code" in error && typeof error.code === "string")
        payload.code = error.code;
    if ("retryable" in error && typeof error.retryable === "boolean")
        payload.retryable = error.retryable;
    if ("details" in error && isJsonValue(error.details))
        payload.details = error.details;
    const cause = extractErrorCauseBody(error);
    if (cause !== undefined) payload.cause = cause;
    // ToolCall's Comment Hook attaches advice to its error payload, not to
    // Error.details. Preserve it across both Agent provider boundaries.
    const attached = readAttachedToolCallErrorPayload(error);
    const attachedComment = typeof attached === "object" && attached !== null &&
        !Array.isArray(attached) ? attached.comment : undefined;
    const directComment = "comment" in error ? error.comment : undefined;
    const comment = Array.isArray(attachedComment) ? attachedComment : directComment;
    if (Array.isArray(comment)) {
        const entries = comment.filter(
            (entry): entry is string => typeof entry === "string" && entry.length > 0,
        );
        if (entries.length > 0) payload.comment = entries;
    }
    const recovery = typeof attached === "object" && attached !== null &&
        !Array.isArray(attached) ? attached : undefined;
    const path = recovery?.commentPath ?? ("commentPath" in error ? error.commentPath : undefined);
    const instance = recovery?.commentInstance ?? ("commentInstance" in error ? error.commentInstance : undefined);
    const bytes = recovery?.commentBytes ?? ("commentBytes" in error ? error.commentBytes : undefined);
    const expires = recovery?.commentExpiresAtMs ?? ("commentExpiresAtMs" in error ? error.commentExpiresAtMs : undefined);
    if (typeof path === "string") payload.commentPath = path;
    if (typeof instance === "string") payload.commentInstance = instance;
    if (typeof bytes === "number") payload.commentBytes = bytes;
    if (typeof expires === "number") payload.commentExpiresAtMs = expires;
    return payload;
}

function readAttachedToolCallErrorPayload(error: object): JsonValue | undefined {
    return (error as Record<symbol, JsonValue | undefined>)[
        TOOL_CALL_ERROR_PAYLOAD_SYMBOL
    ];
}

function extractErrorCauseBody(error: object): JsonValue | undefined {
    const rawCause = "cause" in error ? error.cause : undefined;
    return toErrorBody(rawCause, new Set<object>([error]));
}

function toErrorBody(
    value: unknown,
    seen: Set<object>,
): Record<string, JsonValue> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return undefined;
    if (seen.has(value)) return undefined;
    const candidate = value as {
        cause?: unknown;
        code?: unknown;
        details?: unknown;
        message?: unknown;
        retryable?: unknown;
    };
    if (typeof candidate.message !== "string") return undefined;
    seen.add(value);
    const cause = toErrorBody(candidate.cause, seen);
    return {
        code:
            typeof candidate.code === "string"
                ? candidate.code
                : UNKNOWN_ERROR_CODE,
        ...(cause === undefined ? {} : { cause }),
        ...(isJsonValue(candidate.details)
            ? { details: candidate.details }
            : {}),
        message: candidate.message,
        retryable:
            typeof candidate.retryable === "boolean"
                ? candidate.retryable
                : false,
    };
}

// OpenCode's child protocol carries error text. Render the same structured
// facts Pi receives without changing that existing IPC contract.
export function formatAgentToolError(error: unknown): string {
    const payload = encodeAgentToolError(error);
    return [
        payload.code === undefined
            ? payload.message
            : `[${payload.code}] ${payload.message}`,
        ...(payload.retryable === undefined ? [] : [`retryable=${payload.retryable}`]),
        ...(payload.details === undefined ? [] : [`details=${JSON.stringify(payload.details)}`]),
        ...(payload.cause === undefined ? [] : [`cause=${JSON.stringify(payload.cause)}`]),
        ...(payload.comment === undefined ? [] : [`comment:\n${payload.comment.join("\n")}`]),
        ...(payload.commentPath === undefined ? [] : [`commentRecovery=${payload.commentPath}; read via file_read${payload.commentInstance === undefined ? "" : ` on instance=${payload.commentInstance}`}`]),
    ].join("\n");
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (
        typeof error === "object" && error !== null &&
        "message" in error && typeof error.message === "string"
    ) return error.message;
    return String(error);
}

function isJsonValue(value: unknown): value is JsonValue {
    return isJsonValueInner(value, new Set<object>());
}

function isJsonValueInner(value: unknown, ancestors: Set<object>): value is JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean")
        return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object") return false;
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    try {
        if (Array.isArray(value))
            return value.every((entry) => isJsonValueInner(entry, ancestors));
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return false;
        return Object.values(value).every((entry) =>
            isJsonValueInner(entry, ancestors),
        );
    } finally {
        ancestors.delete(value);
    }
}
