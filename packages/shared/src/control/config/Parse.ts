import { Input } from "../../util/Input.js";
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

const TYPE_ERRORS: Readonly<Record<string, readonly [string, string]>> = {
    array: ["config.type.array", "must be an array"],
    boolean: ["config.type.boolean", "must be a boolean"],
    int: ["config.type.integer", "must be an integer"],
    number: ["config.type.integer", "must be an integer"],
    object: ["config.type.object", "must be an object"],
    record: ["config.type.object", "must be an object"],
    string: ["config.type.string", "must be a string"],
};

function parseError(path: Path, code: string, message: string): never {
    throw configInputError("parse", path, code, message);
}

function mapZodIssueToConfigError(issue: z.core.$ZodIssue, basePath: Path): never {
    const path: ConfigPathSegment[] = [
        ...basePath,
        ...issue.path.map((s) => (typeof s === "number" ? s : String(s))),
    ];
    if (issue.code === "custom") {
        parseError(
            path,
            typeof issue.params?.configCode === "string"
                ? issue.params.configCode
                : "config.parse.invalid",
            issue.message,
        );
    }
    if (issue.code === "unrecognized_keys") {
        const key = issue.keys[0];
        parseError(
            key === undefined ? path : [...path, key],
            "config.field.unknown",
            "is not supported",
        );
    }
    if (issue.code === "too_small" && issue.origin === "string") {
        parseError(path, "config.string.empty", "must not be empty");
    }
    if (issue.code === "invalid_value") {
        if (path.at(-1) === "mode" && path.at(-2) === "network") {
            parseError(path, "config.network.mode", 'must be "legacy" or "unified"');
        }
        parseError(
            path,
            "config.enum.invalid",
            `must be one of ${issue.values.map(String).join(", ")}`,
        );
    }
    if (issue.code === "invalid_union") {
        if ("discriminator" in issue && typeof issue.discriminator === "string") {
            const options =
                "options" in issue && Array.isArray(issue.options)
                    ? issue.options.map(String).join(", ")
                    : "";
            parseError(
                path,
                "config.enum.invalid",
                options ? `must be one of ${options}` : issue.message,
            );
        }
        const firstBranch = issue.errors[0]?.[0];
        if (firstBranch !== undefined) mapZodIssueToConfigError(firstBranch, basePath);
        parseError(path, "config.type.json", "must be JSON-serializable");
    }
    if (issue.code === "invalid_type") {
        const mapped = TYPE_ERRORS[issue.expected];
        if (mapped !== undefined) parseError(path, mapped[0], mapped[1]);
    }
    parseError(path, "config.parse.invalid", issue.message);
}

function runSchema<T>(schema: z.ZodType<T>, value: unknown, basePath: Path = []): T {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    mapZodIssueToConfigError(result.error.issues[0]!, basePath);
}

export const parseConfigDraft = (v: unknown): ConfigDraft => runSchema(ConfigDraftSchema, v);
export const parseConfigGlobalDraft = (v: unknown): ConfigGlobalDraft =>
    runSchema(ConfigGlobalDraftSchema, v);
export const parseConfigInstanceDraft = (v: unknown, path: Path = []): ConfigInstanceDraft =>
    runSchema(ConfigInstanceDraftSchema, v, path);
export const parseConfigInstancePatch = (v: unknown, path: Path = []): ConfigInstancePatch =>
    runSchema(ConfigInstancePatchSchema, v, path);
export const parseConfigMcpPatch = (v: unknown, path: Path = []): ConfigMcpPatch =>
    runSchema(ConfigMcpPatchSchema, v, path);
export const parseConfigWebPatch = (v: unknown, path: Path = []): ConfigWebPatch =>
    runSchema(ConfigWebPatchSchema, v, path);
export const parseConfigControlPatch = (v: unknown, path: Path = []): ConfigControlPatch =>
    runSchema(ConfigControlPatchSchema, v, path);
export const parseConfigUpdateInstanceRequest = (v: unknown): ConfigUpdateInstanceRequest =>
    runSchema(ConfigUpdateInstanceRequestSchema, v);
export const parseConfigUpdateMcpRequest = (v: unknown): ConfigUpdateMcpRequest =>
    runSchema(ConfigUpdateMcpRequestSchema, v);
export const parseConfigUpdateWebRequest = (v: unknown): ConfigUpdateWebRequest =>
    runSchema(ConfigUpdateWebRequestSchema, v);
export const parseConfigBatchUpdateRequest = (v: unknown): ConfigBatchUpdateRequest =>
    runSchema(ConfigBatchUpdateRequestSchema, v);
export const parseConfigInstanceTargetRequest = (v: unknown): ConfigInstanceTargetRequest =>
    runSchema(ConfigInstanceTargetRequestSchema, v);
export const parseMcpAuthDraft = (v: unknown, path: Path = []): ConfigMcpAuthDraft =>
    runSchema(ConfigMcpAuthDraftSchema, v, path) as ConfigMcpAuthDraft;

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
    const record = Input.asRecord(rawSecurity);
    if (record === undefined) parseError(path, "config.type.object", "must be an object");
    const remote =
        record.remote === undefined
            ? undefined
            : parseStrictRemote(record.remote, [...path, "remote"]);
    let controlInstances: ControlSecurityControlInstancesInput | undefined;
    if (record.control !== undefined) {
        const controlPath = [...path, "control"];
        const controlRecord = Input.asRecord(record.control);
        if (controlRecord === undefined)
            parseError(controlPath, "config.type.object", "must be an object");
        for (const key of Object.keys(controlRecord)) {
            if (key !== "instances")
                parseError([...controlPath, key], "config.field.unknown", "is not supported");
        }
        if (controlRecord.instances !== undefined) {
            controlInstances = parseStrictControlInstances(controlRecord.instances, [
                ...controlPath,
                "instances",
            ]);
        }
    }
    return {
        ...(controlInstances === undefined ? {} : { controlInstances }),
        ...(remote === undefined ? {} : { remote }),
    };
}

function parseStrictRemote(value: unknown, path: Path): readonly string[] {
    const code = "config.security.remoteInvalid";
    if (value === "*") return ["*"];
    if (!Array.isArray(value))
        parseError(path, code, 'must be exact "*" or an array of trimmed instance names');
    const items = value.map((entry, index) => {
        if (typeof entry !== "string" || entry.length === 0 || entry !== entry.trim()) {
            parseError(
                [...path, index],
                code,
                "must be a non-empty string without leading or trailing whitespace",
            );
        }
        return entry;
    });
    return resolveRemoteInstanceAcl(items);
}

function parseStrictControlInstances(
    value: unknown,
    path: Path,
): ControlSecurityControlInstancesInput {
    const code = "config.security.controlInstancesInvalid";
    const allowedList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
    if (value === "*") return "*";
    if (!Array.isArray(value))
        parseError(path, code, `must be exact "*" or an array of [${allowedList}]`);
    return value.map((entry, index): ControlInstanceAdminOperation => {
        if (
            typeof entry !== "string" ||
            entry !== entry.trim() ||
            !isControlInstanceAdminOperation(entry)
        ) {
            parseError(
                [...path, index],
                code,
                `must be an exact operation name in [${allowedList}]`,
            );
        }
        return entry;
    });
}
