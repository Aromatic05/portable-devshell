import type { JsonObject, JsonValue } from "@portable-devshell/harness-contracts";
import {
    isRecord,
    toJsonValue,
    type DriverToolDescriptor,
} from "@portable-devshell/harness-driver-core";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";

const STRICT_STRIPPED_KEYS = new Set([
    "$schema",
    "$id",
    "id",
    "title",
    "default",
    "examples",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
    "contentEncoding",
    "contentMediaType",
    "readOnly",
    "writeOnly",
    "deprecated",
]);

const STRICT_UNSUPPORTED_KEYS = new Set([
    "oneOf",
    "allOf",
    "not",
    "patternProperties",
    "propertyNames",
    "dependencies",
    "dependentRequired",
    "dependentSchemas",
    "if",
    "then",
    "else",
    "contains",
    "minContains",
    "maxContains",
    "prefixItems",
    "additionalItems",
]);

const ANYOF_SIBLING_SCHEMA_KEYS = new Set([
    "type",
    "properties",
    "items",
    "enum",
    "const",
    "oneOf",
    "allOf",
    "required",
    "additionalProperties",
    "$ref",
]);

const LOCAL_DEF_PREFIX = "#/$defs/";
const MAX_STRICT_FALLBACK_CACHE = 512;
const strictUnsupportedEndpoints = new Set<string>();

const EXPLICIT_STRICT_SCHEMA_RE =
    /\bstrict\b|additionalProperties|input_schema|json[_\s-]?schema|invalid[_\s-]?schema|structured[_\s-]?output/iu;
const TOOL_PARAM_KEYWORD_RE = /\b(?:tools?|function|parameters)\b/iu;
const SCHEMA_REJECTION_RE =
    /\b(?:unsupported|unknown|unrecognized|extra inputs|not permitted|required|invalid)\b/iu;

export function makeStrictFallbackKey(provider: string, baseUrl: string, model: string): string {
    return `${provider}\0${baseUrl}\0${model}`;
}

export function isStrictModeDisabled(key: string): boolean {
    return strictUnsupportedEndpoints.has(key);
}

export function markStrictModeDisabled(key: string): void {
    if (strictUnsupportedEndpoints.has(key)) {
        strictUnsupportedEndpoints.delete(key);
    } else if (strictUnsupportedEndpoints.size >= MAX_STRICT_FALLBACK_CACHE) {
        const oldest = strictUnsupportedEndpoints.values().next().value;
        if (oldest !== undefined) strictUnsupportedEndpoints.delete(oldest);
    }
    strictUnsupportedEndpoints.add(key);
}

export function isStrictFallbackCandidateError(
    status: number | undefined,
    message: string,
): boolean {
    if (status !== 400) return false;
    return (
        EXPLICIT_STRICT_SCHEMA_RE.test(message) ||
        (TOOL_PARAM_KEYWORD_RE.test(message) && SCHEMA_REJECTION_RE.test(message))
    );
}

function isNullSchemaNode(node: unknown): boolean {
    return isRecord(node) && node.type === "null";
}

function isAlreadyNullable(node: JsonObject): boolean {
    if ("const" in node && node.const !== null) return false;
    if (Array.isArray(node.enum) && !node.enum.includes(null)) return false;
    if (node.type === "null") return true;
    if (Array.isArray(node.type) && node.type.includes("null")) return true;
    if (Array.isArray(node.anyOf) && node.anyOf.some(isNullSchemaNode)) return true;
    return false;
}

function inferScalarEnumType(values: unknown[]): JsonValue | undefined {
    if (values.length === 0) return undefined;
    let kind: "string" | "number" | "boolean" | undefined;
    let allInt = true;
    let hasNull = false;
    for (const v of values) {
        if (v === null) {
            hasNull = true;
            continue;
        }
        if (typeof v === "string") {
            if (kind !== undefined && kind !== "string") return undefined;
            kind = "string";
        } else if (typeof v === "boolean") {
            if (kind !== undefined && kind !== "boolean") return undefined;
            kind = "boolean";
        } else if (typeof v === "number" && Number.isFinite(v)) {
            if (kind !== undefined && kind !== "number") return undefined;
            kind = "number";
            if (!Number.isInteger(v)) allInt = false;
        } else {
            return undefined;
        }
    }
    if (kind === undefined) return undefined;
    const scalarType = kind === "number" ? (allInt ? "integer" : "number") : kind;
    return hasNull ? [scalarType, "null"] : scalarType;
}

function makeNullable(node: JsonObject): JsonObject {
    if (isAlreadyNullable(node)) return node;
    if (Array.isArray(node.anyOf)) {
        return { ...node, anyOf: [...node.anyOf, { type: "null" }] };
    }
    if (typeof node.$ref === "string" || node.enum !== undefined || "const" in node) {
        const desc = typeof node.description === "string" ? node.description : undefined;
        const inner: Record<string, JsonValue> = { ...node };
        delete inner.description;
        return {
            ...(desc !== undefined ? { description: desc } : {}),
            anyOf: [inner, { type: "null" }],
        };
    }
    if (typeof node.type === "string") {
        return { ...node, type: [node.type, "null"] };
    }
    if (Array.isArray(node.type)) {
        return { ...node, type: [...node.type, "null"] };
    }
    return { anyOf: [node, { type: "null" }] };
}

function compileStrictNode(node: unknown, rootDefs: Set<string>): JsonObject | null {
    if (!isRecord(node)) return null;

    for (const key of Object.keys(node)) {
        if (STRICT_UNSUPPORTED_KEYS.has(key)) return null;
    }

    if (typeof node.$ref === "string") {
        if (!node.$ref.startsWith(LOCAL_DEF_PREFIX)) return null;
        const defName = node.$ref.slice(LOCAL_DEF_PREFIX.length);
        if (!defName || !rootDefs.has(defName)) return null;
        return { $ref: node.$ref };
    }

    if (Array.isArray(node.anyOf)) {
        for (const key of Object.keys(node)) {
            if (ANYOF_SIBLING_SCHEMA_KEYS.has(key)) return null;
        }
        const branches: JsonValue[] = [];
        for (const branch of node.anyOf) {
            const compiled = compileStrictNode(branch, rootDefs);
            if (!compiled) return null;
            branches.push(compiled);
        }
        const out: Record<string, JsonValue> = { anyOf: branches };
        if (typeof node.description === "string") out.description = node.description;
        return out;
    }

    const rawType = node.type;
    const hasProps = isRecord(node.properties);
    const isObjectType =
        rawType === "object" ||
        (Array.isArray(rawType) && rawType.includes("object")) ||
        (rawType === undefined && hasProps);

    if (isObjectType) {
        if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
            return null;
        }
        if (!hasProps) return null;

        const rawProps = node.properties as Record<string, unknown>;
        const originalRequired = new Set(
            Array.isArray(node.required)
                ? node.required.filter((k): k is string => typeof k === "string")
                : [],
        );

        const compiledProps: Record<string, JsonValue> = {};
        const allKeys: string[] = [];
        for (const [propName, propSchema] of Object.entries(rawProps)) {
            const compiledProp = compileStrictNode(propSchema, rootDefs);
            if (!compiledProp) return null;
            compiledProps[propName] = originalRequired.has(propName)
                ? compiledProp
                : makeNullable(compiledProp);
            allKeys.push(propName);
        }

        const out: Record<string, JsonValue> = {
            type:
                Array.isArray(rawType) && rawType.includes("null") ? ["object", "null"] : "object",
            properties: compiledProps,
            required: allKeys,
            additionalProperties: false,
        };
        if (typeof node.description === "string") out.description = node.description;
        return out;
    }

    const isArrayType =
        rawType === "array" || (Array.isArray(rawType) && rawType.includes("array"));
    if (isArrayType) {
        if (!isRecord(node.items)) return null;
        const compiledItems = compileStrictNode(node.items, rootDefs);
        if (!compiledItems) return null;
        const out: Record<string, JsonValue> = {
            type: Array.isArray(rawType) && rawType.includes("null") ? ["array", "null"] : "array",
            items: compiledItems,
        };
        if (typeof node.description === "string") out.description = node.description;
        return out;
    }

    const out: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(node)) {
        if (STRICT_STRIPPED_KEYS.has(key) || key === "$defs") continue;
        if (val !== undefined) {
            const jv = toJsonValue(val);
            if (jv !== undefined) out[key] = jv;
        }
    }
    if (out.type === undefined && Array.isArray(out.enum)) {
        const inferred = inferScalarEnumType(out.enum);
        if (inferred !== undefined) out.type = inferred;
    }
    if (out.type === undefined && "const" in out) {
        const inferred = inferScalarEnumType([out.const]);
        if (inferred !== undefined) out.type = inferred;
    }
    if (out.type === undefined && out.enum === undefined && !("const" in out)) {
        return null;
    }
    return out;
}

export interface CompiledStrictSchema {
    readonly strict: boolean;
    readonly schema: JsonObject;
}

export function compileStrictSchema(rawSchema: Record<string, unknown>): CompiledStrictSchema {
    const fallback = (toJsonValue(rawSchema) ?? {}) as JsonObject;
    const rawDefs = isRecord(rawSchema.$defs) ? rawSchema.$defs : undefined;
    const defNames = new Set(rawDefs ? Object.keys(rawDefs) : []);

    const compiledDefs: Record<string, JsonValue> = {};
    if (rawDefs) {
        for (const [defName, defSchema] of Object.entries(rawDefs)) {
            const compiledDef = compileStrictNode(defSchema, defNames);
            if (!compiledDef) return { strict: false, schema: fallback };
            compiledDefs[defName] = compiledDef;
        }
    }

    const rootTarget: Record<string, unknown> =
        rawSchema.type === "object" && !isRecord(rawSchema.properties)
            ? { ...rawSchema, properties: {} }
            : rawSchema;

    const compiledRoot = compileStrictNode(rootTarget, defNames);
    if (!compiledRoot || compiledRoot.type !== "object") {
        return { strict: false, schema: fallback };
    }

    const finalSchema: JsonObject =
        Object.keys(compiledDefs).length > 0
            ? { ...compiledRoot, $defs: compiledDefs }
            : compiledRoot;
    return { strict: true, schema: finalSchema };
}

export function buildStrictToolList<T>(
    tools: readonly DriverToolDescriptor[],
    enableStrict: boolean,
    format: (tool: DriverToolDescriptor, parameters: JsonObject, strict: boolean) => T,
): { readonly tools: readonly T[]; readonly usedStrictTools: boolean } {
    let usedStrictTools = false;
    const mapped = tools.map((tool) => {
        if (!enableStrict) {
            return format(tool, (toJsonValue(tool.inputSchema) ?? {}) as JsonObject, false);
        }
        const compiled = compileStrictSchema(tool.inputSchema);
        if (compiled.strict) usedStrictTools = true;
        return format(tool, compiled.schema, compiled.strict);
    });
    return { tools: mapped, usedStrictTools };
}

function resolveRef(
    schema: unknown,
    rootDefs: Record<string, unknown> | undefined,
    seen: Set<string> = new Set(),
): Record<string, unknown> | undefined {
    if (!isRecord(schema)) return undefined;
    if (typeof schema.$ref === "string" && schema.$ref.startsWith(LOCAL_DEF_PREFIX)) {
        const name = schema.$ref.slice(LOCAL_DEF_PREFIX.length);
        if (!rootDefs || seen.has(name)) return undefined;
        seen.add(name);
        return resolveRef(rootDefs[name], rootDefs, seen);
    }
    return schema;
}

function schemaAllowsNull(
    schema: unknown,
    rootDefs: Record<string, unknown> | undefined,
    seen: Set<string> = new Set(),
): boolean {
    const resolved = resolveRef(schema, rootDefs, seen);
    if (!resolved) return false;
    if ("const" in resolved && resolved.const !== null) return false;
    if (Array.isArray(resolved.enum) && !resolved.enum.includes(null)) return false;
    if (
        resolved.type !== undefined &&
        resolved.type !== "null" &&
        !(Array.isArray(resolved.type) && resolved.type.includes("null"))
    ) {
        return false;
    }
    if (resolved.type === "null") return true;
    if (Array.isArray(resolved.type) && resolved.type.includes("null")) return true;
    if ("const" in resolved && resolved.const === null) return true;
    if (Array.isArray(resolved.enum) && resolved.enum.includes(null)) return true;
    for (const unionKey of ["anyOf", "oneOf"] as const) {
        const branches = resolved[unionKey];
        if (
            Array.isArray(branches) &&
            branches.some((b) => schemaAllowsNull(b, rootDefs, new Set(seen)))
        ) {
            return true;
        }
    }
    return false;
}

function stripNullOptionalsNode(
    value: JsonValue,
    schema: unknown,
    rootDefs: Record<string, unknown> | undefined,
): JsonValue {
    const resolved = resolveRef(schema, rootDefs);
    if (!resolved) return value;

    if (Array.isArray(value)) {
        let itemsSchema = isRecord(resolved.items) ? resolved.items : undefined;
        if (!itemsSchema) {
            const union = Array.isArray(resolved.anyOf)
                ? resolved.anyOf
                : Array.isArray(resolved.oneOf)
                  ? resolved.oneOf
                  : undefined;
            if (union) {
                const arrBranches = union
                    .map((b) => resolveRef(b, rootDefs))
                    .filter((b): b is Record<string, unknown> => Boolean(b && isRecord(b.items)));
                if (arrBranches.length === 1) {
                    itemsSchema = arrBranches[0]!.items as Record<string, unknown>;
                }
            }
        }
        if (!itemsSchema) return value;
        return value.map((item) => stripNullOptionalsNode(item, itemsSchema, rootDefs));
    }

    if (!isRecord(value)) return value;

    let effective: Record<string, unknown> = resolved;
    if (!isRecord(effective.properties)) {
        const union = Array.isArray(effective.anyOf)
            ? effective.anyOf
            : Array.isArray(effective.oneOf)
              ? effective.oneOf
              : undefined;
        if (union) {
            const objBranches = union
                .map((b) => resolveRef(b, rootDefs))
                .filter((b): b is Record<string, unknown> => Boolean(b && isRecord(b.properties)));
            if (objBranches.length === 1) {
                effective = objBranches[0]!;
            } else if (objBranches.length > 1) {
                const matched = objBranches.filter((branch) => {
                    const props = branch.properties as Record<string, unknown>;
                    const req = Array.isArray(branch.required)
                        ? branch.required.filter((k): k is string => typeof k === "string")
                        : [];
                    for (const rk of req) {
                        if (!(rk in value) || value[rk] === null) return false;
                    }
                    for (const [k, propSchema] of Object.entries(props)) {
                        if (!(k in value)) continue;
                        const ps = resolveRef(propSchema, rootDefs);
                        if (ps && "const" in ps && value[k] !== ps.const) return false;
                        if (ps && Array.isArray(ps.enum) && !ps.enum.includes(value[k])) {
                            return false;
                        }
                    }
                    return true;
                });
                if (matched.length === 1) {
                    effective = matched[0]!;
                }
            }
        }
    }

    if (!isRecord(effective.properties)) {
        if (isRecord(effective.additionalProperties)) {
            const out: Record<string, JsonValue> = {};
            for (const [k, v] of Object.entries(value)) {
                out[k] = stripNullOptionalsNode(v, effective.additionalProperties, rootDefs);
            }
            return out;
        }
        return value;
    }

    const requiredSet = new Set(
        Array.isArray(effective.required)
            ? effective.required.filter((k): k is string => typeof k === "string")
            : [],
    );
    const props = effective.properties;
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        const propSchema = props[key];
        if (entry === null) {
            if (
                propSchema !== undefined &&
                !requiredSet.has(key) &&
                !schemaAllowsNull(propSchema, rootDefs)
            ) {
                continue;
            }
            out[key] = null;
            continue;
        }
        if (propSchema !== undefined) {
            out[key] = stripNullOptionalsNode(entry, propSchema, rootDefs);
        } else if (isRecord(effective.additionalProperties)) {
            out[key] = stripNullOptionalsNode(entry, effective.additionalProperties, rootDefs);
        } else {
            out[key] = entry;
        }
    }
    return out;
}

/**
 * Recursively strips `null` values from optional properties that did not originally allow `null`,
 * making strict-mode null-padding transparent to Ajv validation and downstream tools.
 */
export function stripStrictNullOptionals(
    args: JsonValue,
    originalSchema: Record<string, unknown> | undefined,
): JsonValue {
    if (!isRecord(originalSchema)) return args;
    const rootDefs = isRecord(originalSchema.$defs) ? originalSchema.$defs : undefined;
    return stripNullOptionalsNode(args, originalSchema, rootDefs);
}

export type SchemaValidationResult =
    | { readonly ok: true; readonly value: JsonValue }
    | { readonly ok: false; readonly errors: readonly string[] };

const MAX_VALIDATION_ERRORS = 8;
const ajv = new Ajv({ coerceTypes: false, allErrors: true, strict: false });
const formatPlugin: unknown = addFormats;
const applyFormats =
    typeof formatPlugin === "function"
        ? formatPlugin
        : isRecord(formatPlugin) && typeof formatPlugin.default === "function"
          ? formatPlugin.default
          : undefined;
if (applyFormats) applyFormats(ajv);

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

export function validateToolArgs(
    schema: Record<string, unknown> | undefined,
    input: JsonValue,
): SchemaValidationResult {
    if (!isRecord(schema)) return { ok: true, value: input };
    const normalized = stripStrictNullOptionals(input, schema);
    const validate = getValidator(schema);
    if (!validate) return { ok: true, value: normalized };
    const cloned = structuredClone(normalized);
    if (validate(cloned)) {
        return { ok: true, value: toJsonValue(cloned) ?? null };
    }
    const seen = new Set<string>();
    const errors: string[] = [];
    for (const err of validate.errors ?? []) {
        const msg = formatAjvError(err);
        if (seen.has(msg)) continue;
        seen.add(msg);
        errors.push(msg);
        if (errors.length >= MAX_VALIDATION_ERRORS) break;
    }
    return {
        ok: false,
        errors: errors.length > 0 ? errors : ["arguments failed schema validation"],
    };
}
