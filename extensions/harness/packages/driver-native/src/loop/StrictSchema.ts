import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";

const { isRecord } = Core;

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

export function clearStrictFallbackCache(): void {
    strictUnsupportedEndpoints.clear();
}

export function isStrictFallbackCandidateError(err: unknown): boolean {
    if (!(err instanceof E.ModelProviderError) || err.status !== 400) return false;
    const msg = err.message;
    return (
        EXPLICIT_STRICT_SCHEMA_RE.test(msg) ||
        (TOOL_PARAM_KEYWORD_RE.test(msg) && SCHEMA_REJECTION_RE.test(msg))
    );
}

function isNullSchemaNode(node: unknown): boolean {
    return isRecord(node) && node.type === "null";
}

function isAlreadyNullable(node: C.JsonObject): boolean {
    if ("const" in node && node.const !== null) return false;
    if (Array.isArray(node.enum) && !node.enum.includes(null)) return false;
    if (node.type === "null") return true;
    if (Array.isArray(node.type) && node.type.includes("null")) return true;
    if (Array.isArray(node.anyOf) && node.anyOf.some(isNullSchemaNode)) return true;
    return false;
}

function inferScalarEnumType(values: unknown[]): C.JsonValue | undefined {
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

function makeNullable(node: C.JsonObject): C.JsonObject {
    if (isAlreadyNullable(node)) return node;
    if (Array.isArray(node.anyOf)) {
        return { ...node, anyOf: [...node.anyOf, { type: "null" }] };
    }
    if (
        typeof node.$ref === "string" ||
        node.enum !== undefined ||
        "const" in node ||
        isRecord(node.properties) ||
        node.type === "object"
    ) {
        const { description, ...rest } = node;
        return {
            ...(typeof description === "string" ? { description } : {}),
            anyOf: [rest, { type: "null" }],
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

function transformStrictNode(node: unknown): C.JsonObject | undefined {
    if (!isRecord(node)) return undefined;
    for (const key of Object.keys(node)) {
        if (STRICT_UNSUPPORTED_KEYS.has(key)) return undefined;
    }
    if (typeof node.$ref === "string") {
        if (!node.$ref.startsWith(LOCAL_DEF_PREFIX)) return undefined;
        const remainingKeys = Object.keys(node).filter(
            (k) => k !== "$ref" && !STRICT_STRIPPED_KEYS.has(k),
        );
        if (remainingKeys.length > 0) return undefined;
        return { $ref: node.$ref };
    }

    const out: C.JsonObject = {};
    if (typeof node.description === "string") out.description = node.description;

    if ("anyOf" in node) {
        if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) return undefined;
        for (const key of Object.keys(node)) {
            if (ANYOF_SIBLING_SCHEMA_KEYS.has(key)) return undefined;
        }
        const branches: C.JsonValue[] = [];
        for (const branch of node.anyOf) {
            const transformed = transformStrictNode(branch);
            if (!transformed) return undefined;
            branches.push(transformed);
        }
        out.anyOf = branches;
        return out;
    }

    const typeVal = node.type;
    const hasObjectType =
        typeVal === "object" ||
        (Array.isArray(typeVal) && typeVal.includes("object")) ||
        isRecord(node.properties);
    const hasArrayType =
        typeVal === "array" || (Array.isArray(typeVal) && typeVal.includes("array"));

    if (hasObjectType) {
        const isNullableObject =
            Array.isArray(typeVal) &&
            typeVal.length === 2 &&
            typeVal.includes("object") &&
            typeVal.includes("null");
        if (typeVal !== undefined && typeVal !== "object" && !isNullableObject) {
            return undefined;
        }
        if (!isRecord(node.properties)) return undefined;
        if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
            return undefined;
        }
        const origRequired = new Set(
            Array.isArray(node.required)
                ? node.required.filter((k): k is string => typeof k === "string")
                : [],
        );
        const newProps: C.JsonObject = {};
        for (const [propName, propSchema] of Object.entries(node.properties)) {
            const transformed = transformStrictNode(propSchema);
            if (!transformed) return undefined;
            newProps[propName] = origRequired.has(propName)
                ? transformed
                : makeNullable(transformed);
        }
        const strictObj: C.JsonObject = {
            type: "object",
            properties: newProps,
            required: Object.keys(newProps),
            additionalProperties: false,
        };
        if (isNullableObject) {
            out.anyOf = [strictObj, { type: "null" }];
            return out;
        }
        return { ...out, ...strictObj };
    }

    if (hasArrayType) {
        if (!isRecord(node.items)) return undefined;
        const transformedItems = transformStrictNode(node.items);
        if (!transformedItems) return undefined;
        out.type = typeVal as C.JsonValue;
        out.items = transformedItems;
        return out;
    }

    if (typeVal !== undefined) {
        out.type = typeVal as C.JsonValue;
    } else if (Array.isArray(node.enum)) {
        const inferred = inferScalarEnumType(node.enum);
        if (inferred === undefined) return undefined;
        out.type = inferred;
    }
    if (Array.isArray(node.enum)) out.enum = node.enum as C.JsonValue[];
    if ("const" in node) out.const = node.const as C.JsonValue;

    if (out.type === undefined && out.enum === undefined && !("const" in out)) {
        return undefined;
    }
    return out;
}

/**
 * Normalizes a JSON Schema for OpenAI/Anthropic `strict: true` constrained decoding.
 * Returns `undefined` when the schema contains open-ended objects, dynamic maps
 * (`additionalProperties` as `true` or a schema), or unsupported schema keywords,
 * allowing the caller to opt that single tool out of `strict: true` cleanly.
 */
export function toStrictToolSchema(schema: C.JsonValue | undefined): C.JsonObject | undefined {
    if (!isRecord(schema) || schema.type !== "object") return undefined;
    const { $defs, ...rootWithoutDefs } = schema;
    const transformedRoot = transformStrictNode(rootWithoutDefs);
    if (!transformedRoot) return undefined;
    if ($defs !== undefined) {
        if (!isRecord($defs)) return undefined;
        const strictDefs: C.JsonObject = {};
        for (const [defName, defSchema] of Object.entries($defs)) {
            const transformedDef = transformStrictNode(defSchema);
            if (!transformedDef) return undefined;
            strictDefs[defName] = transformedDef;
        }
        if (Object.keys(strictDefs).length > 0) {
            transformedRoot.$defs = strictDefs;
        }
    }
    return transformedRoot;
}

function resolveRef(
    node: unknown,
    rootDefs: Record<string, unknown> | undefined,
    seen: Set<string> = new Set(),
): Record<string, unknown> | undefined {
    if (!isRecord(node)) return undefined;
    if (typeof node.$ref === "string" && node.$ref.startsWith(LOCAL_DEF_PREFIX) && rootDefs) {
        const name = node.$ref.slice(LOCAL_DEF_PREFIX.length);
        if (seen.has(name)) return node;
        const target = rootDefs[name];
        if (isRecord(target)) {
            seen.add(name);
            return resolveRef(target, rootDefs, seen);
        }
    }
    return node;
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
    value: C.JsonValue,
    schema: unknown,
    rootDefs: Record<string, unknown> | undefined,
): C.JsonValue {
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
            }
        }
    }

    if (!isRecord(effective.properties)) {
        if (isRecord(effective.additionalProperties)) {
            const out: C.JsonObject = {};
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
    const out: C.JsonObject = {};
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
 * Recursively strips `null` values from optional properties that did NOT originally allow `null`
 * in `originalSchema`, making `strict: true` null-padding transparent to Ajv and downstream tools.
 */
export function stripStrictNullOptionals(
    args: C.JsonValue,
    originalSchema: C.JsonValue | undefined,
): C.JsonValue {
    if (!isRecord(originalSchema)) return args;
    const rootDefs = isRecord(originalSchema.$defs) ? originalSchema.$defs : undefined;
    return stripNullOptionalsNode(args, originalSchema, rootDefs);
}
