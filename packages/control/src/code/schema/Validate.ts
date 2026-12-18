import type { JsonValue } from "@portable-devshell/shared";
import traverse from "json-schema-traverse";
import { Errors, type XSchema } from "typebox/schema";
import { Pointer } from "typebox/value";

import type { CodeMethodDescriptor } from "../Api.js";
import { formatMethodSignature } from "./DtsEmitter.js";

// TypeBox accepts any integral Number. Constrain integer schemas without
// changing number fields, enum values, or the provider's shared declaration.
function inputSchema(schema: XSchema): XSchema {
    if (typeof schema === "boolean") return schema;
    const copy = structuredClone(schema);
    traverse(copy, function constrain(node: traverse.SchemaObject) {
        // json-schema-traverse 1.0 stops at these newer schema keywords.
        const { prefixItems, dependentSchemas, unevaluatedItems, unevaluatedProperties } = node;
        const nested: unknown[] = [
            ...(Array.isArray(prefixItems) ? prefixItems : []),
            ...Object.values(dependentSchemas ?? {}),
            unevaluatedItems,
            unevaluatedProperties,
        ];
        for (const child of nested) {
            if (typeof child === "object" && child !== null) traverse(child, constrain);
        }
        const type: unknown = node.type;
        if (
            type !== "integer" &&
            !(Array.isArray(type) && type.includes("integer") && !type.includes("number"))
        )
            return;
        node.minimum = Math.max(node.minimum ?? Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
        node.maximum = Math.min(node.maximum ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    });
    return copy;
}

export function validateMethodInput(
    namespaceId: string,
    method: CodeMethodDescriptor,
    rawInput: JsonValue | undefined,
): JsonValue {
    const input = rawInput === undefined ? {} : rawInput;
    const [valid, errors] = Errors(inputSchema(method.inputSchema as XSchema), input);
    if (valid) return input;
    const issues: string[] = [];
    for (const error of errors) {
        const path =
            error.instancePath
                .replace(/\/(\d+)(?=\/|$)/gu, "[$1]")
                .replaceAll("/", ".")
                .replace(/^\./u, "") || "$";
        switch (error.keyword) {
            case "required":
                for (const key of error.params.requiredProperties)
                    issues.push(`${path} missing required "${key}"`);
                break;
            case "additionalProperties":
                for (const key of error.params.additionalProperties)
                    issues.push(`${path} unexpected key "${key}"`);
                break;
            case "oneOf":
                issues.unshift(
                    error.params.passingSchemas.length === 0
                        ? `${path} does not match any allowed schema variant`
                        : `${path} must match exactly one allowed schema variant`,
                );
                break;
            case "type": {
                const value = Pointer.Get(input, error.instancePath);
                const actual =
                    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
                const expected = error.params.type;
                issues.push(
                    Array.isArray(expected)
                        ? `${path} must be of type ${expected.join(" | ")} (got ${actual})`
                        : `${path} must be ${/^[aeiou]/u.test(expected) ? "an" : "a"} ${expected} (got ${actual})`,
                );
                break;
            }
            default:
                issues.push(`${path} ${error.message}`);
        }
    }
    const signature = formatMethodSignature(method, `devshell.${namespaceId}`);
    throw new TypeError(
        `Invalid arguments for devshell.${namespaceId}.${method.name}: ${issues.slice(0, 4).join("; ")}\nSignature:\n  ${signature}`,
    );
}
