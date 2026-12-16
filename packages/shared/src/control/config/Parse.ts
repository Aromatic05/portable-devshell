import type { z } from "zod";
import { configInputError, type ConfigPathSegment } from "./Error.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    isControlInstanceAdminOperation,
    resolveRemoteInstanceAcl,
    type ConfigBatchUpdateRequest,
    type ConfigControlPatch,
    type ConfigDraft,
    type ConfigGlobalDraft,
    type ConfigInstanceDraft,
    type ConfigInstancePatch,
    type ConfigInstanceTargetRequest,
    type ConfigMcpAuthDraft,
    type ConfigMcpPatch,
    type ConfigUpdateInstanceRequest,
    type ConfigUpdateMcpRequest,
    type ConfigUpdateWebRequest,
    type ConfigWebPatch,
    type ControlInstanceAdminOperation,
    type ControlSecurityControlInstancesInput,
} from "./Model.js";
import {
    ConfigBatchUpdateRequestSchema,
    ConfigControlPatchSchema,
    ConfigDraftSchema,
    ConfigGlobalDraftSchema,
    ConfigInstanceDraftSchema,
    ConfigInstancePatchSchema,
    ConfigInstanceTargetRequestSchema,
    ConfigMcpAuthDraftSchema,
    ConfigMcpPatchSchema,
    ConfigUpdateInstanceRequestSchema,
    ConfigUpdateMcpRequestSchema,
    ConfigUpdateWebRequestSchema,
    ConfigWebPatchSchema,
} from "./Schema.js";

type Path = readonly ConfigPathSegment[];

function parseError(path: Path, code: string, message: string): never {
    throw configInputError("parse", path, code, message);
}

function toPathSegments(basePath: Path, issuePath: readonly PropertyKey[]): ConfigPathSegment[] {
    const out: ConfigPathSegment[] = [...basePath];
    for (const seg of issuePath) {
        out.push(typeof seg === "number" ? seg : String(seg));
    }
    return out;
}

function mapZodIssueToConfigError(issue: z.core.$ZodIssue, basePath: Path): never {
    const path = toPathSegments(basePath, issue.path);

    if (issue.code === "custom") {
        const configCode = typeof issue.params?.configCode === "string"
            ? issue.params.configCode
            : "config.parse.invalid";
        parseError(path, configCode, issue.message);
    }

    if (issue.code === "unrecognized_keys") {
        const key = issue.keys[0];
        parseError(key === undefined ? path : [...path, key], "config.field.unknown", "is not supported");
    }

    if (issue.code === "too_small" && issue.origin === "string") {
        parseError(path, "config.string.empty", "must not be empty");
    }

    if (issue.code === "invalid_value") {
        if (path[path.length - 1] === "mode" && path[path.length - 2] === "network") {
            parseError(path, "config.network.mode", 'must be "legacy" or "unified"');
        }
        const values = issue.values.map(String).join(", ");
        parseError(path, "config.enum.invalid", `must be one of ${values}`);
    }

    if (issue.code === "invalid_union") {
        if ("discriminator" in issue && typeof issue.discriminator === "string") {
            const options = "options" in issue && Array.isArray(issue.options)
                ? issue.options.map(String).join(", ")
                : "";
            parseError(path, "config.enum.invalid", options ? `must be one of ${options}` : issue.message);
        }
        const firstBranch = issue.errors[0]?.[0];
        if (firstBranch !== undefined) {
            mapZodIssueToConfigError(firstBranch, basePath);
        }
        parseError(path, "config.type.json", "must be JSON-serializable");
    }

    if (issue.code === "invalid_type") {
        const expected = issue.expected;
        if (expected === "object" || expected === "record") parseError(path, "config.type.object", "must be an object");
        if (expected === "array") parseError(path, "config.type.array", "must be an array");
        if (expected === "boolean") parseError(path, "config.type.boolean", "must be a boolean");
        if (expected === "int" || expected === "number") parseError(path, "config.type.integer", "must be an integer");
        if (expected === "string") parseError(path, "config.type.string", "must be a string");
    }

    parseError(path, "config.parse.invalid", issue.message);
}

function runSchema<T>(schema: z.ZodType<T>, value: unknown, basePath: Path = []): T {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    mapZodIssueToConfigError(result.error.issues[0]!, basePath);
}

export function parseConfigDraft(value: unknown): ConfigDraft {
    return runSchema(ConfigDraftSchema, value);
}

export function parseConfigGlobalDraft(value: unknown): ConfigGlobalDraft {
    return runSchema(ConfigGlobalDraftSchema, value);
}

export function parseConfigInstanceDraft(value: unknown, path: Path = []): ConfigInstanceDraft {
    return runSchema(ConfigInstanceDraftSchema, value, path);
}

export function parseConfigInstancePatch(value: unknown, path: Path = []): ConfigInstancePatch {
    return runSchema(ConfigInstancePatchSchema, value, path);
}

export function parseConfigMcpPatch(value: unknown, path: Path = []): ConfigMcpPatch {
    return runSchema(ConfigMcpPatchSchema, value, path);
}

export function parseConfigWebPatch(value: unknown, path: Path = []): ConfigWebPatch {
    return runSchema(ConfigWebPatchSchema, value, path);
}

export function parseConfigControlPatch(value: unknown, path: Path = []): ConfigControlPatch {
    return runSchema(ConfigControlPatchSchema, value, path);
}

export function parseConfigUpdateInstanceRequest(value: unknown): ConfigUpdateInstanceRequest {
    return runSchema(ConfigUpdateInstanceRequestSchema, value);
}

export function parseConfigUpdateMcpRequest(value: unknown): ConfigUpdateMcpRequest {
    return runSchema(ConfigUpdateMcpRequestSchema, value);
}

export function parseConfigUpdateWebRequest(value: unknown): ConfigUpdateWebRequest {
    return runSchema(ConfigUpdateWebRequestSchema, value);
}

export function parseConfigBatchUpdateRequest(value: unknown): ConfigBatchUpdateRequest {
    return runSchema(ConfigBatchUpdateRequestSchema, value);
}

export function parseConfigInstanceTargetRequest(value: unknown): ConfigInstanceTargetRequest {
    return runSchema(ConfigInstanceTargetRequestSchema, value);
}

export function parseMcpAuthDraft(value: unknown, path: Path = []): ConfigMcpAuthDraft {
    return runSchema(ConfigMcpAuthDraftSchema, value, path) as ConfigMcpAuthDraft;
}

// Strict delegated security parser (rejects untrimmed strings & unknown keys)
export interface ParsedDelegatedInstanceSecurity {
    readonly controlInstances?: ControlSecurityControlInstancesInput;
    readonly remote?: readonly string[];
}

export function parseDelegatedInstanceSecurity(
    rawSecurity: unknown,
    path: Path = ["security"],
): ParsedDelegatedInstanceSecurity {
    if (rawSecurity === undefined) return {};
    if (typeof rawSecurity !== "object" || rawSecurity === null || Array.isArray(rawSecurity)) {
        parseError(path, "config.type.object", "must be an object");
    }
    const record = rawSecurity as Record<string, unknown>;
    const remote = record.remote === undefined
        ? undefined
        : parseStrictRemote(record.remote, [...path, "remote"]);

    let controlInstances: ControlSecurityControlInstancesInput | undefined;
    if (record.control !== undefined) {
        const controlPath = [...path, "control"];
        if (typeof record.control !== "object" || record.control === null || Array.isArray(record.control)) {
            parseError(controlPath, "config.type.object", "must be an object");
        }
        const controlRecord = record.control as Record<string, unknown>;
        for (const key of Object.keys(controlRecord)) {
            if (key !== "instances") parseError([...controlPath, key], "config.field.unknown", "is not supported");
        }
        if (controlRecord.instances !== undefined) {
            controlInstances = parseStrictControlInstances(controlRecord.instances, [...controlPath, "instances"]);
        }
    }
    return {
        ...(controlInstances === undefined ? {} : { controlInstances }),
        ...(remote === undefined ? {} : { remote }),
    };
}

function parseStrictRemote(value: unknown, path: Path): readonly string[] {
    const topMsg = 'must be exact "*" or an array of trimmed instance names';
    if (typeof value === "string") {
        if (value === "*") return ["*"];
        parseError(path, "config.security.remoteInvalid", topMsg);
    }
    if (!Array.isArray(value)) parseError(path, "config.security.remoteInvalid", topMsg);
    const items: string[] = [];
    for (const [index, entry] of value.entries()) {
        if (typeof entry !== "string" || entry.length === 0 || entry !== entry.trim()) {
            parseError(
                [...path, index],
                "config.security.remoteInvalid",
                "must be a non-empty string without leading or trailing whitespace",
            );
        }
        items.push(entry);
    }
    return resolveRemoteInstanceAcl(items);
}

function parseStrictControlInstances(value: unknown, path: Path): ControlSecurityControlInstancesInput {
    const allowedList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
    const topMsg = `must be exact "*" or an array of [${allowedList}]`;
    if (typeof value === "string") {
        if (value === "*") return "*";
        parseError(path, "config.security.controlInstancesInvalid", topMsg);
    }
    if (!Array.isArray(value)) parseError(path, "config.security.controlInstancesInvalid", topMsg);
    const result: ControlInstanceAdminOperation[] = [];
    for (const [index, entry] of value.entries()) {
        if (typeof entry !== "string" || entry !== entry.trim() || !isControlInstanceAdminOperation(entry)) {
            parseError([...path, index], "config.security.controlInstancesInvalid", `must be an exact operation name in [${allowedList}]`);
        }
        result.push(entry);
    }
    return result;
}
