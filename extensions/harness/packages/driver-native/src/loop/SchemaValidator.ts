import type * as C from "@portable-devshell/harness-contracts";
import { isRecord } from "@portable-devshell/harness-driver-core";

export type SchemaValidationResult =
    | { readonly ok: true; readonly value: C.JsonValue }
    | { readonly ok: false; readonly errors: readonly string[] };

const MAX_ERRORS = 8;
const NUMERIC_STRING_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function jsonTypeOf(value: C.JsonValue): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function coerceScalar(value: C.JsonValue, allowedTypes: readonly string[]): C.JsonValue {
    if (typeof value !== "string" || allowedTypes.includes("string")) return value;
    const trimmed = value.trim();
    if (allowedTypes.includes("number") || allowedTypes.includes("integer")) {
        if (trimmed.length > 0 && NUMERIC_STRING_RE.test(trimmed)) {
            const parsed = Number(trimmed);
            if (
                Number.isFinite(parsed) &&
                (allowedTypes.includes("number") || Number.isInteger(parsed))
            ) {
                return parsed;
            }
        }
    }
    if (allowedTypes.includes("boolean")) {
        const lower = trimmed.toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
    }
    return value;
}

function matchesType(value: C.JsonValue, expected: string): boolean {
    if (expected === "null") return value === null;
    if (expected === "array") return Array.isArray(value);
    if (expected === "object") return isRecord(value);
    if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
    if (expected === "number") return typeof value === "number" && Number.isFinite(value);
    return typeof value === expected;
}

function jsonEqual(a: C.JsonValue, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
    return JSON.stringify(a) === JSON.stringify(b);
}

function validateNode(
    schema: Record<string, unknown>,
    rawValue: C.JsonValue,
    path: string,
    errors: string[],
): C.JsonValue {
    const label = path || "arguments";
    const pushErr = (msg: string) => {
        if (errors.length < MAX_ERRORS) errors.push(msg);
    };

    const rawType = schema.type;
    const allowedTypes =
        typeof rawType === "string"
            ? [rawType]
            : Array.isArray(rawType)
              ? rawType.filter((t): t is string => typeof t === "string")
              : [];

    let value = allowedTypes.length ? coerceScalar(rawValue, allowedTypes) : rawValue;

    const union = Array.isArray(schema.anyOf)
        ? schema.anyOf
        : Array.isArray(schema.oneOf)
          ? schema.oneOf
          : undefined;
    if (union?.length) {
        for (const sub of union) {
            if (!isRecord(sub)) continue;
            const subErrors: string[] = [];
            const coerced = validateNode(sub, value, path, subErrors);
            if (subErrors.length === 0) return coerced;
        }
        pushErr(`field "${label}" does not match any allowed schema variant`);
        return value;
    }

    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesType(value, t))) {
        pushErr(`field "${label}" expected ${allowedTypes.join(" | ")}, got ${jsonTypeOf(value)}`);
        return value;
    }

    if ("const" in schema && !jsonEqual(value, schema.const)) {
        pushErr(`field "${label}" must equal ${JSON.stringify(schema.const)}`);
        return value;
    }

    if (Array.isArray(schema.enum) && !schema.enum.some((e) => jsonEqual(value, e))) {
        pushErr(
            `field "${label}" must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`,
        );
        return value;
    }

    if (typeof value === "string") {
        if (typeof schema.minLength === "number" && value.length < schema.minLength) {
            pushErr(`field "${label}" length must be >= ${schema.minLength}`);
        }
        if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
            pushErr(`field "${label}" length must be <= ${schema.maxLength}`);
        }
    } else if (typeof value === "number") {
        if (typeof schema.minimum === "number" && value < schema.minimum) {
            pushErr(`field "${label}" must be >= ${schema.minimum}`);
        }
        if (typeof schema.maximum === "number" && value > schema.maximum) {
            pushErr(`field "${label}" must be <= ${schema.maximum}`);
        }
    } else if (Array.isArray(value)) {
        if (typeof schema.minItems === "number" && value.length < schema.minItems) {
            pushErr(`field "${label}" must have at least ${schema.minItems} item(s)`);
        }
        if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
            pushErr(`field "${label}" must have at most ${schema.maxItems} item(s)`);
        }
        if (isRecord(schema.items)) {
            let changed = false;
            const nextArr = value.map((item, idx) => {
                const nextItem = validateNode(
                    schema.items as Record<string, unknown>,
                    item,
                    path ? `${path}[${idx}]` : `[${idx}]`,
                    errors,
                );
                if (nextItem !== item) changed = true;
                return nextItem;
            });
            if (changed) value = nextArr;
        }
    } else if (isRecord(value)) {
        const obj = value as C.JsonObject;
        if (Array.isArray(schema.required)) {
            for (const reqKey of schema.required) {
                if (typeof reqKey === "string" && !(reqKey in obj)) {
                    pushErr(`missing required field "${path ? `${path}.${reqKey}` : reqKey}"`);
                }
            }
        }
        const props = isRecord(schema.properties) ? schema.properties : undefined;
        let cloned: C.JsonObject | undefined;
        for (const [k, v] of Object.entries(obj)) {
            const childPath = path ? `${path}.${k}` : k;
            const propSchema = props?.[k];
            if (isRecord(propSchema)) {
                const coerced = validateNode(propSchema, v, childPath, errors);
                if (coerced !== v) {
                    cloned ??= { ...obj };
                    cloned[k] = coerced;
                }
            } else if (schema.additionalProperties === false) {
                pushErr(`unexpected field "${childPath}"`);
            } else if (isRecord(schema.additionalProperties)) {
                const coerced = validateNode(schema.additionalProperties, v, childPath, errors);
                if (coerced !== v) {
                    cloned ??= { ...obj };
                    cloned[k] = coerced;
                }
            }
        }
        if (cloned) value = cloned;
    }

    return value;
}

export function validateAndCoerceToolArgs(
    schema: C.JsonValue | undefined,
    input: C.JsonValue,
): SchemaValidationResult {
    if (!isRecord(schema)) return { ok: true, value: input };
    const errors: string[] = [];
    const value = validateNode(schema, input, "", errors);
    return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
