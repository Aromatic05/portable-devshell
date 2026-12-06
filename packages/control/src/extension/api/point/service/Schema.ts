import type { ExtensionJsonValue } from "@portable-devshell/extension";

export function validateServicePayload(
    schema: ExtensionJsonValue,
    value: ExtensionJsonValue,
    label: string,
): void {
    const issues = checkSchema(schema, value, "$", schema, new Set());
    if (issues.length === 0) return;
    throw new TypeError(`Invalid ${label}: ${issues.join("; ")}`);
}

function checkSchema(
    schema: ExtensionJsonValue | undefined,
    value: ExtensionJsonValue,
    path: string,
    rootSchema: ExtensionJsonValue | undefined,
    seenRefs: ReadonlySet<string>,
): string[] {
    if (schema === false) return [`${path} is disallowed by schema`];
    if (schema === true || schema === undefined) return [];
    if (!isRecord(schema)) return [];

    if (typeof schema.$ref === "string") {
        const ref = schema.$ref;
        if (seenRefs.has(ref)) return [];
        const resolved = resolveJsonPointer(rootSchema, ref);
        if (resolved === undefined) return [];
        const nextSeen = new Set(seenRefs);
        nextSeen.add(ref);
        return checkSchema(resolved, value, path, rootSchema, nextSeen);
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
        const issues: string[] = [];
        for (const branch of schema.allOf) {
            issues.push(...checkSchema(branch, value, path, rootSchema, seenRefs));
            if (issues.length >= 4) break;
        }
        return issues;
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const matched = schema.enum.some((candidate) =>
            deepEqual(candidate, value),
        );
        if (!matched) {
            return [
                `${path} must be one of ${schema.enum.map((c) => JSON.stringify(c)).join(", ")}`,
            ];
        }
    }

    if (
        "const" in schema &&
        schema.const !== undefined &&
        !deepEqual(schema.const, value)
    ) {
        return [`${path} must equal ${JSON.stringify(schema.const)}`];
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        const ok = schema.anyOf.some(
            (branch) =>
                checkSchema(branch, value, path, rootSchema, seenRefs)
                    .length === 0,
        );
        if (!ok) return [`${path} does not match any allowed schema variant`];
        return [];
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        let matches = 0;
        for (const branch of schema.oneOf) {
            if (
                checkSchema(branch, value, path, rootSchema, seenRefs)
                    .length === 0
            ) {
                matches += 1;
                if (matches > 1) break;
            }
        }
        if (matches === 0)
            return [`${path} does not match any allowed schema variant`];
        if (matches > 1)
            return [`${path} must match exactly one allowed schema variant`];
        return [];
    }

    const type = schema.type;
    if (typeof type === "string") {
        const typeIssue = checkPrimitiveType(type, value, path);
        if (typeIssue !== undefined) return [typeIssue];
    } else if (Array.isArray(type)) {
        const ok = type.some(
            (candidate) =>
                typeof candidate === "string" &&
                checkPrimitiveType(candidate, value, path) === undefined,
        );
        if (!ok) return [`${path} must be of type ${type.join(" | ")}`];
    }

    if (typeof value === "string") {
        if (
            typeof schema.minLength === "number" &&
            value.length < schema.minLength
        ) {
            return [`${path} must have length >= ${schema.minLength}`];
        }
        if (
            typeof schema.maxLength === "number" &&
            value.length > schema.maxLength
        ) {
            return [`${path} must have length <= ${schema.maxLength}`];
        }
    }

    if (typeof value === "number") {
        if (typeof schema.minimum === "number" && value < schema.minimum) {
            return [`${path} must be >= ${schema.minimum}`];
        }
        if (typeof schema.maximum === "number" && value > schema.maximum) {
            return [`${path} must be <= ${schema.maximum}`];
        }
    }

    if (Array.isArray(value)) {
        if (
            typeof schema.minItems === "number" &&
            value.length < schema.minItems
        ) {
            return [`${path} must have at least ${schema.minItems} item(s)`];
        }
        if (
            typeof schema.maxItems === "number" &&
            value.length > schema.maxItems
        ) {
            return [`${path} must have at most ${schema.maxItems} item(s)`];
        }
        if (schema.items !== undefined) {
            const issues: string[] = [];
            for (let index = 0; index < value.length; index += 1) {
                issues.push(
                    ...checkSchema(
                        schema.items,
                        value[index]!,
                        `${path}[${index}]`,
                        rootSchema,
                        seenRefs,
                    ),
                );
                if (issues.length >= 4) break;
            }
            return issues;
        }
    }

    if (
        (type === "object" || isRecord(schema.properties)) &&
        isRecord(value)
    ) {
        const issues: string[] = [];
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const required = Array.isArray(schema.required)
            ? schema.required.filter(
                  (entry): entry is string => typeof entry === "string",
              )
            : [];
        for (const key of required) {
            if (!(key in value) || value[key] === undefined) {
                issues.push(`missing required "${key}"`);
            }
        }
        if (schema.additionalProperties === false) {
            for (const key of Object.keys(value)) {
                if (!(key in properties)) {
                    issues.push(`unexpected key "${key}"`);
                }
            }
        } else if (isRecord(schema.additionalProperties)) {
            for (const [key, entryValue] of Object.entries(value)) {
                if (key in properties) continue;
                issues.push(
                    ...checkSchema(
                        schema.additionalProperties,
                        entryValue,
                        path === "$" ? key : `${path}.${key}`,
                        rootSchema,
                        seenRefs,
                    ),
                );
                if (issues.length >= 4) break;
            }
        }
        for (const [key, propSchema] of Object.entries(properties)) {
            if (!(key in value) || value[key] === undefined) continue;
            issues.push(
                ...checkSchema(
                    propSchema,
                    value[key]!,
                    path === "$" ? key : `${path}.${key}`,
                    rootSchema,
                    seenRefs,
                ),
            );
            if (issues.length >= 4) break;
        }
        return issues;
    }

    return [];
}

function resolveJsonPointer(
    root: ExtensionJsonValue | undefined,
    pointer: string,
): ExtensionJsonValue | undefined {
    if (!pointer.startsWith("#/")) return undefined;
    let current: ExtensionJsonValue | undefined = root;
    for (const rawSegment of pointer.slice(2).split("/")) {
        const segment = rawSegment.replace(/~1/gu, "/").replace(/~0/gu, "~");
        if (!isRecord(current) || !(segment in current)) return undefined;
        current = current[segment];
    }
    return current;
}

function checkPrimitiveType(
    expected: string,
    value: ExtensionJsonValue,
    path: string,
): string | undefined {
    switch (expected) {
        case "string":
            return typeof value === "string"
                ? undefined
                : `${path} must be a string (got ${describeRuntimeType(value)})`;
        case "number":
            return typeof value === "number" && Number.isFinite(value)
                ? undefined
                : `${path} must be a number (got ${describeRuntimeType(value)})`;
        case "integer":
            return typeof value === "number" && Number.isSafeInteger(value)
                ? undefined
                : `${path} must be an integer (got ${describeRuntimeType(value)})`;
        case "boolean":
            return typeof value === "boolean"
                ? undefined
                : `${path} must be a boolean (got ${describeRuntimeType(value)})`;
        case "null":
            return value === null
                ? undefined
                : `${path} must be null (got ${describeRuntimeType(value)})`;
        case "array":
            return Array.isArray(value)
                ? undefined
                : `${path} must be an array (got ${describeRuntimeType(value)})`;
        case "object":
            return isRecord(value)
                ? undefined
                : `${path} must be an object (got ${describeRuntimeType(value)})`;
        default:
            return undefined;
    }
}

function describeRuntimeType(value: ExtensionJsonValue): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

function deepEqual(a: ExtensionJsonValue, b: ExtensionJsonValue): boolean {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null) return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        return a.every((item, index) => deepEqual(item, b[index]!));
    }
    if (typeof a === "object" && typeof b === "object") {
        const aKeys = Object.keys(a);
        const bKeys = Object.keys(b);
        if (aKeys.length !== bKeys.length) return false;
        return aKeys.every((key) => key in b && deepEqual(a[key]!, b[key]!));
    }
    return false;
}

function isRecord(
    value: ExtensionJsonValue | undefined,
): value is Record<string, ExtensionJsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
