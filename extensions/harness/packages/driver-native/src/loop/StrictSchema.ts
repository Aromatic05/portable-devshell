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

const LOCAL_DEF_PREFIX = "#/$defs/";
const MAX_STRICT_FALLBACK_CACHE = 512;
const strictUnsupportedEndpoints = new Set<string>();

const NON_STRICT_400_RE =
    /invalid_encrypted_content|prompt_cache_retention|model_not_found|model\b.*\bdoes not exist|invalid_api_key|authentication_error|permission_error|billing|quota/iu;

const EXPLICIT_STRICT_400_RE =
    /\bstrict\b|additionalProperties|input_schema|json.?schema|extra inputs are not permitted|unknown parameter|unrecognized request argument|unsupported parameter|invalid schema/iu;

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
    return (
        err instanceof E.ModelProviderError &&
        err.status === 400 &&
        !NON_STRICT_400_RE.test(err.message) &&
        !(err.code !== undefined && NON_STRICT_400_RE.test(err.code))
    );
}

export function isExplicitStrictSchemaError(err: unknown): boolean {
    return (
        err instanceof E.ModelProviderError &&
        err.status === 400 &&
        EXPLICIT_STRICT_400_RE.test(err.message)
    );
}

function isNullSchemaNode(node: unknown): boolean {
    return isRecord(node) && node.type === "null";
}

function isAlreadyNullable(node: C.JsonObject): boolean {
    if (node.type === "null") return true;
    if (Array.isArray(node.type) && node.type.includes("null")) {
        if (Array.isArray(node.enum) && !node.enum.includes(null)) return false;
        if ("const" in node && node.const !== null) return false;
        return true;
    }
    if (Array.isArray(node.anyOf) && node.anyOf.some(isNullSchemaNode)) return true;
    return false;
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

    if (Array.isArray(node.anyOf)) {
        if (node.anyOf.length === 0) return undefined;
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
        out.type = (typeVal as C.JsonValue) ?? "object";
        out.properties = newProps;
        out.required = Object.keys(newProps);
        out.additionalProperties = false;
        return out;
    }

    if (hasArrayType) {
        if (!isRecord(node.items)) return undefined;
        const transformedItems = transformStrictNode(node.items);
        if (!transformedItems) return undefined;
        out.type = typeVal as C.JsonValue;
        out.items = transformedItems;
        return out;
    }

    if (typeVal !== undefined) out.type = typeVal as C.JsonValue;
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
        const itemsSchema = isRecord(resolved.items) ? resolved.items : undefined;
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
