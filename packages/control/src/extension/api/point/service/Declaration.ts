import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import {
    provides,
    type ExtensionServiceDeclaration,
    type ExtensionServiceOperationDeclaration,
} from "@portable-devshell/extension/service";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import {
    createServiceSandboxBinding,
    validateServiceBinding,
} from "./Sandbox.js";

const SERVICE_ID_PATTERN =
    /^([a-z][a-z0-9-]*)\.([a-z][a-z0-9-]*)@([1-9]\d*)$/u;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function parseServiceContractId(serviceId: string): {
    readonly major: number;
    readonly name: string;
    readonly providerExtensionId: string;
} {
    const match = SERVICE_ID_PATTERN.exec(serviceId);
    if (match === null) {
        throw new TypeError(
            `${provides.id} id "${serviceId}" must match <extensionId>.<service-name>@<major>.`,
        );
    }
    const major = Number(match[3]);
    if (!Number.isSafeInteger(major)) {
        throw new TypeError(
            `${provides.id} id "${serviceId}" has an unsafe major version.`,
        );
    }
    return {
        major,
        name: match[2]!,
        providerExtensionId: match[1]!,
    };
}

export function tryParseServiceContractId(
    serviceId: string,
): {
    readonly major: number;
    readonly name: string;
    readonly providerExtensionId: string;
} | undefined {
    try {
        return parseServiceContractId(serviceId);
    } catch {
        return undefined;
    }
}

export const servicesProvidesExtensionPointDefinition: ExtensionPointDefinition =
    Object.freeze({
        createSandboxBinding: createServiceSandboxBinding,
        id: provides.id,
        parseDeclaration: parseServiceDeclaration,
        validateBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ) {
            validateServiceBinding(binding, context);
        },
    });

function parseServiceDeclaration(
    value: ExtensionPointDeclaration,
    extensionId: string,
): ExtensionServiceDeclaration {
    const record = value as ExtensionPointDeclaration &
        Record<string, ExtensionJsonValue | undefined>;
    const allowed = new Set(["id", "operations", "summary", "version"]);
    const unknown = Object.keys(record).find((key) => !allowed.has(key));
    if (unknown !== undefined) {
        throw new TypeError(
            `${provides.id} declaration has unknown field ${unknown}.`,
        );
    }
    const parsedId = parseServiceContractId(value.id);
    if (parsedId.providerExtensionId !== extensionId) {
        throw new TypeError(
            `${provides.id} declaration "${value.id}" must be namespaced under owning Extension "${extensionId}.".`,
        );
    }
    const version = readString(record.version, "version");
    const semverMatch = SEMVER_PATTERN.exec(version);
    if (semverMatch === null) {
        throw new TypeError(
            `${provides.id} declaration version "${version}" must be an x.y.z semver string.`,
        );
    }
    const versionMajor = Number(semverMatch[1]);
    if (versionMajor !== parsedId.major) {
        throw new TypeError(
            `${provides.id} declaration "${value.id}" major (@${parsedId.major}) must match version major (${versionMajor}).`,
        );
    }
    const summary = readString(record.summary, "summary");
    const operations = readOperations(record.operations);
    return Object.freeze({
        id: value.id,
        operations,
        summary,
        version,
    });
}

function readOperations(
    value: ExtensionJsonValue | undefined,
): ExtensionServiceOperationDeclaration[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new TypeError(
            `${provides.id} declaration operations must be a non-empty array.`,
        );
    }
    const seen = new Set<string>();
    const parsed: ExtensionServiceOperationDeclaration[] = [];
    for (const candidate of value) {
        if (
            typeof candidate !== "object" ||
            candidate === null ||
            Array.isArray(candidate)
        ) {
            throw new TypeError(
                `${provides.id} declaration operation entries must be objects.`,
            );
        }
        const record = candidate as Record<
            string,
            ExtensionJsonValue | undefined
        >;
        const allowed = new Set([
            "inputSchema",
            "name",
            "outputSchema",
            "summary",
        ]);
        const unknown = Object.keys(record).find((key) => !allowed.has(key));
        if (unknown !== undefined) {
            throw new TypeError(
                `${provides.id} operation declaration has unknown field ${unknown}.`,
            );
        }
        const name = readString(record.name, "operation.name");
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name)) {
            throw new TypeError(
                `${provides.id} operation name "${name}" must be a valid JavaScript identifier.`,
            );
        }
        if (seen.has(name)) {
            throw new TypeError(
                `${provides.id} declaration contains duplicate operation "${name}".`,
            );
        }
        seen.add(name);
        const inputSchema = readSchema(
            record.inputSchema,
            "operation.inputSchema",
        );
        const outputSchema =
            record.outputSchema === undefined
                ? undefined
                : readSchema(record.outputSchema, "operation.outputSchema");
        const summary =
            record.summary === undefined
                ? undefined
                : readString(record.summary, "operation.summary");
        parsed.push(
            Object.freeze({
                inputSchema,
                name,
                ...(outputSchema === undefined ? {} : { outputSchema }),
                ...(summary === undefined ? {} : { summary }),
            }) as ExtensionServiceOperationDeclaration,
        );
    }
    return Object.freeze(parsed) as ExtensionServiceOperationDeclaration[];
}

function readString(
    value: ExtensionJsonValue | undefined,
    field: string,
): string {
    if (typeof value === "string" && value.length > 0 && value.trim() === value)
        return value;
    throw new TypeError(
        `${provides.id} declaration ${field} must be a non-empty trimmed string.`,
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
        `${provides.id} declaration ${field} must be a JSON Schema object or boolean.`,
    );
}
