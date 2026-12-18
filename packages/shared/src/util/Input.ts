import type { JsonValue } from "../types/Json.js";
import { Errors } from "./Errors.js";

export interface ReadStringOptions {
    readonly nonEmpty?: boolean;
    readonly trim?: boolean;
}

export interface ReadIntegerOptions {
    readonly max?: number;
    readonly min?: number;
}

export type InputFail = (message: string) => Error;

const defaultFail: InputFail = (message) => new TypeError(message);

function resolveFail(codeOrFail?: string | InputFail): InputFail {
    if (codeOrFail === undefined) return defaultFail;
    return typeof codeOrFail === "string"
        ? (message) => Errors.remote(codeOrFail, message)
        : codeOrFail;
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue>;
function isRecord(value: unknown): value is Record<string, unknown>;
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord<T extends Record<string, unknown> = Record<string, JsonValue>>(
    value: unknown,
): T | undefined {
    return isRecord(value) ? (value as T) : undefined;
}

function record(
    value: JsonValue | undefined,
    label: string,
    fail?: InputFail,
): Record<string, JsonValue>;
function record<T extends Record<string, unknown> = Record<string, unknown>>(
    value: unknown,
    label: string,
    fail?: InputFail,
): T;
function record<T extends Record<string, unknown> = Record<string, unknown>>(
    value: unknown,
    label: string,
    fail: InputFail = defaultFail,
): T {
    if (!isRecord(value)) throw fail(`${label} requires an object payload.`);
    return value as T;
}

type CompactRecord<T extends Record<string, unknown>> = {
    [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };

function compact<T extends Record<string, unknown>>(value: T): CompactRecord<T>;
function compact<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> };
function compact<T extends object>(value: T): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = v;
    return out;
}

export const Input = Object.freeze({
    compact,
    isRecord,
    asRecord,
    record,
    string(
        value: unknown,
        label: string,
        options?: ReadStringOptions,
        fail: InputFail = defaultFail,
    ): string {
        const nonEmpty = options?.nonEmpty ?? true;
        const trim = options?.trim ?? false;
        if (typeof value !== "string") {
            throw fail(
                nonEmpty ? `${label} must be a non-empty string.` : `${label} must be a string.`,
            );
        }
        const result = trim ? value.trim() : value;
        if (nonEmpty && result.length === 0) {
            throw fail(`${label} must be a non-empty string.`);
        }
        return result;
    },
    optionalString(
        value: unknown,
        label: string,
        options?: ReadStringOptions,
        fail: InputFail = defaultFail,
    ): string | undefined {
        return value === undefined ? undefined : Input.string(value, label, options, fail);
    },
    boolean(value: unknown, label: string, fail: InputFail = defaultFail): boolean {
        if (typeof value !== "boolean") throw fail(`${label} must be a boolean.`);
        return value;
    },
    integer(
        value: unknown,
        label: string,
        options?: ReadIntegerOptions,
        fail: InputFail = defaultFail,
    ): number {
        if (typeof value !== "number" || !Number.isSafeInteger(value)) {
            throw fail(`${label} must be an integer.`);
        }
        if (options?.min !== undefined && value < options.min) {
            throw fail(`${label} must be at least ${options.min}.`);
        }
        if (options?.max !== undefined && value > options.max) {
            throw fail(`${label} must be at most ${options.max}.`);
        }
        return value;
    },
    onlyKeys(
        record: Record<string, unknown>,
        allowed: readonly string[],
        label: string,
        fail: InputFail = defaultFail,
    ): void {
        const allowedSet = new Set(allowed);
        const unknown = Object.keys(record).find((key) => !allowedSet.has(key));
        if (unknown !== undefined) throw fail(`${label} contains unknown field ${unknown}.`);
    },
    compactDeep<T = unknown>(value: unknown): T {
        if (Array.isArray(value)) return value.map((entry) => Input.compactDeep(entry)) as T;
        if (typeof value !== "object" || value === null || value instanceof Date) return value as T;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) out[k] = Input.compactDeep(v);
        }
        return out as T;
    },
    isJsonValue(value: unknown): value is JsonValue {
        if (value === null || typeof value === "string" || typeof value === "boolean") return true;
        if (typeof value === "number") return Number.isFinite(value);
        if (Array.isArray(value)) return value.every((item) => Input.isJsonValue(item));
        if (Input.isRecord(value))
            return Object.values(value).every((item) => Input.isJsonValue(item));
        return false;
    },
    toJsonValue(value: unknown): JsonValue {
        return JSON.parse(JSON.stringify(value)) as JsonValue;
    },
    revision(payload: JsonValue | undefined, operation: string): number {
        if (
            !Input.isRecord(payload) ||
            typeof payload.fromRevision !== "number" ||
            !Number.isSafeInteger(payload.fromRevision) ||
            payload.fromRevision < 0
        ) {
            throw Errors.invalidTarget(
                `${operation} requires a non-negative integer fromRevision.`,
            );
        }
        return payload.fromRevision;
    },
    registrationKey(pointId: string, id: string): string {
        return `${pointId}\u0000${id}`;
    },
    parser(codeOrFail: string | InputFail) {
        const fail = resolveFail(codeOrFail);
        return Object.freeze({
            boolean: (value: unknown, label: string) => Input.boolean(value, label, fail),
            fail,
            integer: (value: unknown, label: string, options?: ReadIntegerOptions) =>
                Input.integer(value, label, options, fail),
            onlyKeys: (
                record: Record<string, unknown>,
                allowed: readonly string[],
                label: string,
            ) => Input.onlyKeys(record, allowed, label, fail),
            optionalString: (value: unknown, label: string, options?: ReadStringOptions) =>
                Input.optionalString(value, label, options, fail),
            record: <T extends Record<string, unknown> = Record<string, JsonValue>>(
                value: unknown,
                label: string,
            ) => Input.record<T>(value, label, fail),
            string: (value: unknown, label: string, options?: ReadStringOptions) =>
                Input.string(value, label, options, fail),
        });
    },
});
