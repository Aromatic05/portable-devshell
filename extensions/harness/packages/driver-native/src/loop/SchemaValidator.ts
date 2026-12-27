import type * as C from "@portable-devshell/harness-contracts";
import { isRecord } from "@portable-devshell/harness-driver-core";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";

export type SchemaValidationResult =
    | { readonly ok: true; readonly value: C.JsonValue }
    | { readonly ok: false; readonly errors: readonly string[] };

const MAX_ERRORS = 8;
const ajv = new Ajv({ coerceTypes: true, allErrors: true, strict: false });
const applyFormats = (
    typeof addFormats === "function"
        ? addFormats
        : (addFormats as unknown as { default: (instance: Ajv) => Ajv }).default
) as (instance: Ajv) => Ajv;
applyFormats(ajv);
const validatorCache = new WeakMap<object, ValidateFunction | null>();

function getValidator(schema: Record<string, unknown>): ValidateFunction | null {
    const cached = validatorCache.get(schema);
    if (cached !== undefined) return cached;
    try {
        let target = schema;
        if ("$id" in schema || "id" in schema) {
            target = { ...schema };
            delete target.$id;
            delete target.id;
        }
        const compiled = ajv.compile(target);
        validatorCache.set(schema, compiled);
        return compiled;
    } catch {
        validatorCache.set(schema, null);
        return null;
    }
}

function formatInstancePath(instancePath: string): string {
    if (!instancePath) return "";
    return instancePath
        .split("/")
        .slice(1)
        .map((seg) => seg.replace(/~1/gu, "/").replace(/~0/gu, "~"))
        .reduce(
            (acc, seg) => (/^\d+$/u.test(seg) ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg),
            "",
        );
}

function formatAjvError(err: ErrorObject): string {
    const path = formatInstancePath(err.instancePath);
    const label = path || "arguments";
    const params = err.params as Record<string, unknown>;
    if (err.keyword === "required" && typeof params.missingProperty === "string") {
        const missing = path ? `${path}.${params.missingProperty}` : params.missingProperty;
        return `missing required field "${missing}"`;
    }
    if (err.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
        const extra = path ? `${path}.${params.additionalProperty}` : params.additionalProperty;
        return `unexpected field "${extra}"`;
    }
    if (err.keyword === "enum" && Array.isArray(params.allowedValues)) {
        return `field "${label}" must be one of ${params.allowedValues.map((v) => JSON.stringify(v)).join(", ")}`;
    }
    if (err.keyword === "const" && "allowedValue" in params) {
        return `field "${label}" must equal ${JSON.stringify(params.allowedValue)}`;
    }
    if (err.keyword === "oneOf") {
        return `field "${label}" must match exactly one schema variant`;
    }
    if (err.keyword === "anyOf") {
        return `field "${label}" does not match any allowed schema variant`;
    }
    return `field "${label}" ${err.message ?? "is invalid"}`;
}

export function validateAndCoerceToolArgs(
    schema: C.JsonValue | undefined,
    input: C.JsonValue,
): SchemaValidationResult {
    if (!isRecord(schema)) return { ok: true, value: input };
    const validate = getValidator(schema);
    if (!validate) return { ok: true, value: input };
    const cloned = structuredClone(input);
    if (validate(cloned)) return { ok: true, value: cloned };
    const seen = new Set<string>();
    const errors: string[] = [];
    for (const err of validate.errors ?? []) {
        const msg = formatAjvError(err);
        if (seen.has(msg)) continue;
        seen.add(msg);
        errors.push(msg);
        if (errors.length >= MAX_ERRORS) break;
    }
    return { ok: false, errors: errors.length ? errors : ["arguments failed schema validation"] };
}
