import { controlErrorCodes, createRemoteError, type JsonValue } from "@portable-devshell/shared";

export interface ReadStringOptions {
    readonly nonEmpty?: boolean;
    readonly trim?: boolean;
}

const defaultFail = (message: string): Error => new TypeError(message);

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readRecord<
    T extends Record<string, unknown> = Record<string, unknown>,
>(
    value: unknown,
    label: string,
    fail: (message: string) => Error = defaultFail,
): T {
    if (!isRecord(value)) throw fail(`${label} requires an object payload.`);
    return value as T;
}

export function readString(
    value: unknown,
    label: string,
    options?: ReadStringOptions,
    fail: (message: string) => Error = defaultFail,
): string {
    const nonEmpty = options?.nonEmpty ?? true;
    const trim = options?.trim ?? false;
    if (typeof value !== "string") {
        throw fail(
            nonEmpty
                ? `${label} must be a non-empty string.`
                : `${label} must be a string.`,
        );
    }
    const result = trim ? value.trim() : value;
    if (nonEmpty && result.length === 0) {
        throw fail(`${label} must be a non-empty string.`);
    }
    return result;
}

export function assertOnlyKeys(
    record: Record<string, unknown>,
    allowed: readonly string[],
    label: string,
    fail: (message: string) => Error = defaultFail,
): void {
    const allowedSet = new Set(allowed);
    const unknown = Object.keys(record).find((key) => !allowedSet.has(key));
    if (unknown !== undefined) {
        throw fail(`${label} contains unknown field ${unknown}.`);
    }
}

export function registrationKey(pointId: string, id: string): string {
    return `${pointId}\u0000${id}`;
}

export function readRevisionFromPayload(payload: JsonValue | undefined, operation: string): number {
    if (
        !isRecord(payload) ||
        typeof payload.fromRevision !== "number" ||
        !Number.isSafeInteger(payload.fromRevision) ||
        payload.fromRevision < 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${operation} requires a non-negative integer fromRevision.`,
            retryable: false,
        });
    }
    return payload.fromRevision;
}
