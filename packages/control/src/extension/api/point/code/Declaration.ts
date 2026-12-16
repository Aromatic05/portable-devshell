import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import {
    objects,
    type CodeMethodDeclaration,
    type CodeObjectAudience,
    type CodeObjectDeclaration,
    type CodeObjectScopeLevel,
} from "@portable-devshell/extension/code";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import {
    createCodeObjectSandboxBinding,
    validateCodeObjectBinding,
} from "./Sandbox.js";

export const codeObjectsExtensionPointDefinition: ExtensionPointDefinition =
    Object.freeze({
        createSandboxBinding: createCodeObjectSandboxBinding,
        id: objects.id,
        parseDeclaration: parseCodeObjectDeclaration,
        validateBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ) {
            validateCodeObjectBinding(binding, context);
        },
    });

function parseCodeObjectDeclaration(
    value: ExtensionPointDeclaration,
): CodeObjectDeclaration {
    const record = value as ExtensionPointDeclaration &
        Record<string, ExtensionJsonValue | undefined>;
    const allowed = new Set([
        "callable",
        "callableExample",
        "callableInterface",
        "callableSignature",
        "handleMethods",
        "id",
        "methods",
        "requiresWorkspace",
        "scopeLevel",
        "summary",
    ]);
    const unknown = Object.keys(record).find((key) => !allowed.has(key));
    if (unknown !== undefined) {
        throw new TypeError(
            `${objects.id} declaration has unknown field ${unknown}.`,
        );
    }
    if (!/^[a-z][a-zA-Z0-9]*$/u.test(value.id)) {
        throw new TypeError(
            `${objects.id} declaration id must be a camelCase JavaScript identifier.`,
        );
    }
    const scopeLevel = readScopeLevel(record.scopeLevel);
    const summary = readString(record.summary, "summary");
    let callable: boolean | undefined;
    if (record.callable !== undefined) {
        if (typeof record.callable !== "boolean") {
            throw new TypeError(
                `${objects.id} declaration callable must be a boolean.`,
            );
        }
        callable = record.callable;
    }
    let requiresWorkspace: boolean | undefined;
    if (record.requiresWorkspace !== undefined) {
        if (typeof record.requiresWorkspace !== "boolean") {
            throw new TypeError(
                `${objects.id} declaration requiresWorkspace must be a boolean.`,
            );
        }
        if (scopeLevel !== "instance") {
            throw new TypeError(
                `${objects.id} declaration requiresWorkspace is only valid when scopeLevel is "instance".`,
            );
        }
        requiresWorkspace = record.requiresWorkspace;
    }
    const callableSignature =
        record.callableSignature === undefined
            ? undefined
            : readString(record.callableSignature, "callableSignature");
    const callableInterface =
        record.callableInterface === undefined
            ? undefined
            : readString(record.callableInterface, "callableInterface");
    const callableExample =
        record.callableExample === undefined
            ? undefined
            : readString(record.callableExample, "callableExample");
    const handleMethods =
        record.handleMethods === undefined
            ? undefined
            : readMethods(record.handleMethods, "handleMethods");
    if (
        callable !== true &&
        (callableSignature !== undefined ||
            callableInterface !== undefined ||
            callableExample !== undefined ||
            handleMethods !== undefined)
    ) {
        throw new TypeError(
            `${objects.id} declaration callable metadata and handleMethods require callable: true.`,
        );
    }
    const methods = readMethods(record.methods, "methods");
    return Object.freeze({
        ...(callable === undefined ? {} : { callable }),
        ...(callableExample === undefined ? {} : { callableExample }),
        ...(callableInterface === undefined ? {} : { callableInterface }),
        ...(callableSignature === undefined ? {} : { callableSignature }),
        ...(handleMethods === undefined ? {} : { handleMethods }),
        id: value.id,
        methods,
        ...(requiresWorkspace === undefined ? {} : { requiresWorkspace }),
        scopeLevel,
        summary,
    });
}

function readMethods(
    value: ExtensionJsonValue | undefined,
    fieldName = "methods",
): CodeMethodDeclaration[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${objects.id} declaration ${fieldName} must be an array.`);
    }
    const seen = new Set<string>();
    const parsed: CodeMethodDeclaration[] = [];
    for (const candidate of value) {
        if (
            typeof candidate !== "object" ||
            candidate === null ||
            Array.isArray(candidate)
        ) {
            throw new TypeError(
                `${objects.id} declaration method entries must be objects.`,
            );
        }
        const record = candidate as Record<string, ExtensionJsonValue | undefined>;
        const allowed = new Set([
            "audiences",
            "example",
            "inputSchema",
            "maintenanceWhenDisabled",
            "mutating",
            "name",
            "outputSchema",
            "requiresWorkspace",
            "summary",
            "visibility",
        ]);
        const unknown = Object.keys(record).find((key) => !allowed.has(key));
        if (unknown !== undefined) {
            throw new TypeError(
                `${objects.id} method declaration has unknown field ${unknown}.`,
            );
        }
        const name = readString(record.name, "method.name");
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name)) {
            throw new TypeError(
                `${objects.id} method name "${name}" must be a valid JavaScript identifier.`,
            );
        }
        if (seen.has(name)) {
            throw new TypeError(
                `${objects.id} declaration contains duplicate method "${name}".`,
            );
        }
        seen.add(name);
        const audiences = readAudiences(record.audiences);
        const inputSchema = readSchema(record.inputSchema, "method.inputSchema");
        const outputSchema =
            record.outputSchema === undefined
                ? undefined
                : readSchema(record.outputSchema, "method.outputSchema");
        const example =
            record.example === undefined
                ? undefined
                : readString(record.example, "method.example");
        let maintenanceWhenDisabled: boolean | undefined;
        if (record.maintenanceWhenDisabled !== undefined) {
            if (typeof record.maintenanceWhenDisabled !== "boolean") {
                throw new TypeError(
                    `${objects.id} method maintenanceWhenDisabled must be a boolean.`,
                );
            }
            maintenanceWhenDisabled = record.maintenanceWhenDisabled;
        }
        let mutating: boolean | undefined;
        if (record.mutating !== undefined) {
            if (typeof record.mutating !== "boolean") {
                throw new TypeError(
                    `${objects.id} method mutating must be a boolean.`,
                );
            }
            mutating = record.mutating;
        }
        let requiresWorkspace: boolean | undefined;
        if (record.requiresWorkspace !== undefined) {
            if (typeof record.requiresWorkspace !== "boolean") {
                throw new TypeError(
                    `${objects.id} method requiresWorkspace must be a boolean.`,
                );
            }
            requiresWorkspace = record.requiresWorkspace;
        }
        let visibility: "caller" | "context" | "owner" | undefined;
        if (record.visibility !== undefined) {
            if (
                record.visibility !== "caller" &&
                record.visibility !== "context" &&
                record.visibility !== "owner"
            ) {
                throw new TypeError(
                    `${objects.id} method visibility must be "caller", "context", or "owner".`,
                );
            }
            visibility = record.visibility;
        }
        parsed.push(
            Object.freeze({
                audiences,
                ...(example === undefined ? {} : { example }),
                inputSchema,
                ...(maintenanceWhenDisabled === undefined
                    ? {}
                    : { maintenanceWhenDisabled }),
                ...(mutating === undefined ? {} : { mutating }),
                name,
                ...(outputSchema === undefined ? {} : { outputSchema }),
                ...(requiresWorkspace === undefined ? {} : { requiresWorkspace }),
                summary: readString(record.summary, "method.summary"),
                ...(visibility === undefined ? {} : { visibility }),
            }) as CodeMethodDeclaration,
        );
    }
    return Object.freeze(parsed) as CodeMethodDeclaration[];
}

function readScopeLevel(
    value: ExtensionJsonValue | undefined,
): CodeObjectScopeLevel {
    if (value === "control" || value === "instance") return value;
    throw new TypeError(
        `${objects.id} declaration scopeLevel must be "control" or "instance".`,
    );
}

function readAudiences(
    value: ExtensionJsonValue | undefined,
): CodeObjectAudience[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new TypeError(
            `${objects.id} method audiences must be a non-empty array.`,
        );
    }
    const result: CodeObjectAudience[] = [];
    for (const entry of value) {
        if (entry !== "native" && entry !== "model") {
            throw new TypeError(
                `${objects.id} method audience must be "native" or "model".`,
            );
        }
        if (!result.includes(entry)) result.push(entry);
    }
    return Object.freeze(result) as CodeObjectAudience[];
}

function readString(
    value: ExtensionJsonValue | undefined,
    field: string,
): string {
    if (typeof value === "string" && value.length > 0 && value.trim() === value)
        return value;
    throw new TypeError(
        `${objects.id} declaration ${field} must be a non-empty trimmed string.`,
    );
}

function readSchema(
    value: ExtensionJsonValue | undefined,
    field: string,
): ExtensionJsonValue {
    if (
        typeof value === "boolean" ||
        (typeof value === "object" && value !== null && !Array.isArray(value))
    ) {
        return value;
    }
    throw new TypeError(
        `${objects.id} declaration ${field} must be a JSON Schema object or boolean.`,
    );
}
