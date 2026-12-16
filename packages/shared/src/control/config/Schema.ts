import { z } from "zod";
import type { JsonValue } from "../../types/Json.js";

export const CONTROL_PROVIDER_KINDS = ["docker", "local", "podman", "reverse", "ssh"] as const;
export const CONTROL_MCP_AUTH_MODES = ["none", "oauth2", "token"] as const;
export const CONTROL_MCP_OAUTH2_APPROVAL_MODES = ["token", "tui"] as const;
export const CONTROL_SECURITY_MODES = ["disabled", "workspace"] as const;
export const CONTROL_NETWORK_MODES = ["legacy", "unified"] as const;
export const CONTROL_INSTANCE_ADMIN_OPERATIONS = [
    "create", "delete", "disable", "enable", "rename", "update",
] as const;
export const INSTANCE_EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
export const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/u;

// Primitive helpers
const trimmedString = z.string().trim().min(1);
const opaqueNonEmptyString = z.string().refine((value) => value.trim().length > 0, {
    message: "must not be empty",
    params: { configCode: "config.string.empty" },
});
const stringArray = z.array(trimmedString);
const stringRecord = z.record(z.string(), z.string());
const trimmedEnum = <T extends readonly [string, ...string[]]>(values: T) =>
    z.preprocess((value) => (typeof value === "string" ? value.trim() : value), z.enum(values));
const nullableOpt = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

const JsonValueSchema: z.ZodType<JsonValue> = z.json() as unknown as z.ZodType<JsonValue>;

// Primitive enum schemas
export const ControlProviderKindSchema = trimmedEnum(CONTROL_PROVIDER_KINDS);
export const ControlMcpAuthModeSchema = trimmedEnum(CONTROL_MCP_AUTH_MODES);
export const ControlMcpOAuth2ApprovalModeSchema = trimmedEnum(CONTROL_MCP_OAUTH2_APPROVAL_MODES);
export const ControlSecurityModeSchema = trimmedEnum(CONTROL_SECURITY_MODES);
export const ControlNetworkModeSchema = z.preprocess(
    (value) => (typeof value === "string" ? value.trim() : value),
    z.enum(CONTROL_NETWORK_MODES, {
        error: () => ({
            message: 'must be "legacy" or "unified"',
            params: { configCode: "config.network.mode" },
        }),
    }),
);
export const ControlInstanceAdminOperationSchema = z.enum(CONTROL_INSTANCE_ADMIN_OPERATIONS);

// Security inputs ("*" or string[])
const allowedOpsList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");

export const ControlSecurityControlInstancesInputSchema = z.union([
    z.literal("*"),
    z.array(ControlInstanceAdminOperationSchema),
]).overwrite((value) => value); // base JSON Schema shape; runtime parsing uses preprocess below

const SecurityControlInstancesRuntimeSchema: z.ZodType<"*" | (typeof CONTROL_INSTANCE_ADMIN_OPERATIONS)[number][]> = z
    .unknown()
    .superRefine((value, ctx) => {
        const topMsg = `must be "*" or an array of [${allowedOpsList}]`;
        if (typeof value === "string") {
            if (value.trim() !== "*") {
                ctx.addIssue({ code: "custom", message: topMsg, params: { configCode: "config.security.controlInstancesInvalid" } });
            }
            return;
        }
        if (!Array.isArray(value)) {
            ctx.addIssue({ code: "custom", message: topMsg, params: { configCode: "config.security.controlInstancesInvalid" } });
            return;
        }
        for (const [index, entry] of value.entries()) {
            if (typeof entry !== "string") {
                ctx.addIssue({ code: "custom", path: [index], message: "must be a string", params: { configCode: "config.type.string" } });
                return;
            }
            const trimmed = entry.trim();
            if (trimmed.length === 0) {
                ctx.addIssue({ code: "custom", path: [index], message: "must not be empty", params: { configCode: "config.string.empty" } });
                return;
            }
            if (trimmed === "*") return;
            if (!(CONTROL_INSTANCE_ADMIN_OPERATIONS as readonly string[]).includes(trimmed)) {
                ctx.addIssue({
                    code: "custom",
                    path: [index],
                    message: `must be one of ${allowedOpsList}`,
                    params: { configCode: "config.security.controlInstancesInvalid" },
                });
                return;
            }
        }
    })
    .transform((value) => {
        if (typeof value === "string") return "*" as const;
        const items = (value as string[]).map((entry) => entry.trim());
        if (items.includes("*")) return "*" as const;
        return items as (typeof CONTROL_INSTANCE_ADMIN_OPERATIONS)[number][];
    });

const SecurityRemoteRuntimeSchema: z.ZodType<"*" | string[]> = z
    .unknown()
    .superRefine((value, ctx) => {
        const topMsg = 'must be "*" or an array of instance names';
        if (typeof value === "string") {
            if (value.trim() !== "*") {
                ctx.addIssue({ code: "custom", message: topMsg, params: { configCode: "config.security.remoteInvalid" } });
            }
            return;
        }
        if (!Array.isArray(value)) {
            ctx.addIssue({ code: "custom", message: topMsg, params: { configCode: "config.security.remoteInvalid" } });
            return;
        }
        for (const [index, entry] of value.entries()) {
            if (typeof entry !== "string") {
                ctx.addIssue({ code: "custom", path: [index], message: "must be a string", params: { configCode: "config.type.string" } });
                return;
            }
            if (entry.trim().length === 0) {
                ctx.addIssue({ code: "custom", path: [index], message: "must not be empty", params: { configCode: "config.string.empty" } });
                return;
            }
        }
    })
    .transform((value) => {
        if (typeof value === "string") return "*" as const;
        return (value as string[]).map((entry) => entry.trim());
    });

// Approval policy
export const ApprovalPolicyRuleSchema = z.strictObject({
    decision: trimmedEnum(["allow", "ask", "deny"] as const),
    match: trimmedEnum(["exact"] as const),
    source: trimmedEnum(["all", "cli", "tui", "mcp"] as const),
    toolName: trimmedString.optional(),
});

export const ApprovalPolicySchema = z.strictObject({
    mode: trimmedEnum(["disabled", "allow", "ask", "deny"] as const),
    rules: z.array(ApprovalPolicyRuleSchema).optional(),
});

// Logs, Alerts, Tools, Execution, SSH, Workspace, Extensions
export const ControlInstanceLogsSchema = z.strictObject({
    eventBufferSize: z.number().int().optional(),
    maxBytes: z.number().int().optional(),
    retentionDays: z.number().int().optional(),
});

export const ControlInstanceAlertScriptSchema = z.strictObject({
    command: stringArray,
    id: trimmedString,
    timeoutMs: z.number().int().optional(),
});

export const ControlInstanceAlertsSchema = z.strictObject({
    intervalMs: z.number().int().optional(),
    maxUncommittedChanges: z.number().int().optional(),
    scripts: z.array(ControlInstanceAlertScriptSchema).optional(),
    workerMemoryBytes: z.number().int().optional(),
});

export const ControlToolSchedulerToolLimitSchema = z.strictObject({
    maxRunning: z.number().int().optional(),
    queueDepth: z.number().int().optional(),
});

export const ControlToolSchedulerSchema = z.strictObject({
    byTool: z.record(z.string(), ControlToolSchedulerToolLimitSchema).superRefine((record, ctx) => {
        for (const toolName of Object.keys(record)) {
            if (toolName.trim().length === 0) {
                ctx.addIssue({
                    code: "custom",
                    path: [toolName],
                    message: "must not be empty",
                    params: { configCode: "config.scheduler.toolName" },
                });
            }
        }
    }).optional(),
    maxRunning: z.number().int().optional(),
    maxRunningPerSession: z.number().int().optional(),
    queueDepth: z.number().int().optional(),
    queueDepthPerSession: z.number().int().optional(),
    queueTimeoutMs: z.number().int().optional(),
});

export const ControlInstanceToolsSchema = z.strictObject({
    scheduler: ControlToolSchedulerSchema.optional(),
});

export const ControlExecutionEnvironmentStageSchema = z.strictObject({
    order: z.number().int(),
    name: trimmedString,
    content: JsonValueSchema,
    phase: trimmedEnum(["daemon", "process"] as const).optional(),
});

export const ControlExecutionSandboxStageSchema = z.strictObject({
    name: trimmedString,
    content: JsonValueSchema,
    phase: trimmedEnum(["daemon", "process"] as const).optional(),
});

export const ControlExecutionSchema = z.strictObject({
    environment: z.array(ControlExecutionEnvironmentStageSchema).optional(),
    sandbox: ControlExecutionSandboxStageSchema.optional(),
});

export const ControlInstanceSshDraftSchema = z.strictObject({
    command: opaqueNonEmptyString.optional(),
});

export const ControlInstanceWorkspaceDraftSchema = z.strictObject({
    enabled: z.boolean().optional(),
    inlineToolCalls: z.boolean().optional(),
});

const extensionToggleEntrySchema = z.strictObject({ enabled: z.boolean().optional() });
const extensionIdGuard = (record: Record<string, unknown>, ctx: z.RefinementCtx) => {
    for (const extensionId of Object.keys(record)) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(extensionId)) {
            ctx.addIssue({
                code: "custom",
                path: [extensionId],
                message: `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
                params: { configCode: "config.extensions.idInvalid" },
            });
        }
    }
};

export const ControlInstanceExtensionsDraftSchema = z
    .record(z.string(), extensionToggleEntrySchema)
    .superRefine(extensionIdGuard);

export const ControlInstanceExtensionsPatchSchema = z
    .record(z.string(), extensionToggleEntrySchema.nullable())
    .superRefine(extensionIdGuard);

// Container
export const InstanceContainerMountSchema = z.strictObject({
    mode: trimmedEnum(["ro", "rw"] as const),
    selinux: trimmedEnum(["private", "shared"] as const).optional(),
    source: trimmedString,
    target: trimmedString,
});

const managedContainerShape = {
    containerName: trimmedString.optional(),
    env: stringRecord.optional(),
    mounts: z.array(InstanceContainerMountSchema).optional(),
    network: trimmedString.optional(),
    user: trimmedString.optional(),
};

const InstanceContainerDraftUnion = z.discriminatedUnion("mode", [
    z.strictObject({ ...managedContainerShape, image: trimmedString.optional(), mode: z.literal("preset"), preset: trimmedString }),
    z.strictObject({
        ...managedContainerShape,
        build: z.strictObject({ context: trimmedString, dockerfile: trimmedString.optional(), tag: trimmedString.optional() }),
        mode: z.literal("dockerfile"),
    }),
    z.strictObject({
        compose: z.strictObject({ file: trimmedString, projectName: trimmedString.optional(), service: trimmedString }),
        mode: z.literal("compose"),
    }),
    z.strictObject({ ...managedContainerShape, image: trimmedString, mode: z.literal("existingImage") }),
    z.strictObject({ adoptLifecycle: z.boolean().optional(), containerName: trimmedString, mode: z.literal("existingStoppedContainer") }),
]);

export const InstanceContainerDraftSchema = z.preprocess(
    (value) =>
        typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>).mode === "string"
            ? { ...(value as Record<string, unknown>), mode: ((value as Record<string, unknown>).mode as string).trim() }
            : value,
    InstanceContainerDraftUnion,
);

// Auth & OAuth2
export const ConfigOAuth2DraftSchema = z.strictObject({
    documentationUrl: trimmedString.optional(),
    requiredScopes: stringArray.optional(),
    resourceName: trimmedString,
});

export const ConfigGlobalMcpOAuth2DraftSchema = z.strictObject({
    approval: ControlMcpOAuth2ApprovalModeSchema.optional(),
    token: trimmedString.optional(),
}).superRefine((value, ctx) => {
    if (value.approval === "tui" && value.token !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: ["token"],
            message: "must be omitted when approval=tui",
            params: { configCode: "config.oauth2.approvalTokenUnexpected" },
        });
    }
});

function validateFlatAuth(
    value: { auth?: "none" | "oauth2" | "token"; oauth2?: unknown; token?: unknown },
    ctx: z.RefinementCtx,
): void {
    if (value.auth === "none") {
        if (value.oauth2 !== undefined || value.token !== undefined) {
            ctx.addIssue({ code: "custom", path: ["auth"], message: "must not configure oauth2 or token when auth=none", params: { configCode: "config.auth.unexpectedParameters" } });
        }
    } else if (value.auth === "token") {
        if (value.oauth2 !== undefined) ctx.addIssue({ code: "custom", path: ["oauth2"], message: "must be omitted when auth=token", params: { configCode: "config.auth.unexpectedOauth2" } });
        if (value.token === undefined) ctx.addIssue({ code: "custom", path: ["token"], message: "is required when auth=token", params: { configCode: "config.auth.tokenRequired" } });
    } else if (value.auth === "oauth2") {
        if (value.token !== undefined) ctx.addIssue({ code: "custom", path: ["token"], message: "must be omitted when auth=oauth2", params: { configCode: "config.auth.unexpectedToken" } });
        if (value.oauth2 === undefined) ctx.addIssue({ code: "custom", path: ["oauth2"], message: "is required when auth=oauth2", params: { configCode: "config.auth.oauth2Required" } });
    } else if (value.oauth2 !== undefined || value.token !== undefined) {
        ctx.addIssue({ code: "custom", path: ["auth"], message: "is required when configuring oauth2 or token", params: { configCode: "config.auth.authRequired" } });
    }
}

export const ConfigMcpAuthDraftSchema = z.strictObject({
    mode: ControlMcpAuthModeSchema,
    oauth2: ConfigOAuth2DraftSchema.optional(),
    token: trimmedString.optional(),
}).superRefine((value, ctx) => {
    if (value.mode === "none") {
        if (value.oauth2 !== undefined) ctx.addIssue({ code: "custom", path: ["oauth2"], message: "must be omitted when mode=none", params: { configCode: "config.auth.unexpectedOauth2" } });
        if (value.token !== undefined) ctx.addIssue({ code: "custom", path: ["token"], message: "must be omitted when mode=none", params: { configCode: "config.auth.unexpectedToken" } });
    } else if (value.mode === "token") {
        if (value.oauth2 !== undefined) ctx.addIssue({ code: "custom", path: ["oauth2"], message: "must be omitted when mode=token", params: { configCode: "config.auth.unexpectedOauth2" } });
        if (value.token === undefined) ctx.addIssue({ code: "custom", path: ["token"], message: "is required when mode=token", params: { configCode: "config.auth.tokenRequired" } });
    } else {
        if (value.token !== undefined) ctx.addIssue({ code: "custom", path: ["token"], message: "must be omitted when mode=oauth2", params: { configCode: "config.auth.unexpectedToken" } });
        if (value.oauth2 === undefined) ctx.addIssue({ code: "custom", path: ["oauth2"], message: "is required when mode=oauth2", params: { configCode: "config.auth.oauth2Required" } });
    }
});

// Global sections (Draft & Patch derived from shared shapes)
export const ControlMcpModelOutputBudgetSchema = z.strictObject({
    byTool: z.record(z.string(), z.number().int()).optional(),
    defaultTokens: z.number().int().optional(),
    maxTokens: z.number().int().optional(),
});

const controlBaseShape = {
    artifactDirectTransfer: z.boolean().optional(),
    logLevel: trimmedString.optional(),
};
export const ConfigControlDraftSchema = z.strictObject({
    ...controlBaseShape,
    defaultInstance: trimmedString.optional(),
});
export const ConfigControlPatchSchema = z.strictObject({
    ...controlBaseShape,
    defaultInstance: nullableOpt(trimmedString),
});

const globalMcpBaseShape = {
    additionalBaseUrls: nullableOpt(stringArray),
    enabled: z.boolean().optional(),
    listenHost: trimmedString.optional(),
    listenPort: z.number().int().optional(),
    oauth2: ConfigGlobalMcpOAuth2DraftSchema.optional(),
    publicBaseUrl: nullableOpt(trimmedString),
};
export const ConfigGlobalMcpDraftSchema = z.strictObject({
    ...globalMcpBaseShape,
    modelOutput: ControlMcpModelOutputBudgetSchema.optional(),
});
export const ConfigMcpPatchSchema = z.strictObject({
    ...globalMcpBaseShape,
    modelOutput: nullableOpt(ControlMcpModelOutputBudgetSchema),
});

export const ConfigGlobalNetworkDraftSchema = z.strictObject({
    advertisePorts: stringArray.optional(),
    direct: z.boolean().optional(),
    excludeInterfaces: stringArray.optional(),
    iceCandidates: stringArray.optional(),
    includeInterfaces: stringArray.optional(),
    listenHost: trimmedString.optional(),
    listenPort: z.number().int().optional(),
    mode: ControlNetworkModeSchema.optional(),
    publicBaseUrl: nullableOpt(trimmedString),
    stunServers: stringArray.optional(),
    udpPortMax: nullableOpt(z.number().int()),
    udpPortMin: nullableOpt(z.number().int()),
});

export const ConfigWebPatchSchema = z.strictObject({
    auth: ControlMcpAuthModeSchema.optional(),
    enabled: z.boolean().optional(),
    listenHost: trimmedString.optional(),
    listenPort: z.number().int().optional(),
    oauth2: ConfigOAuth2DraftSchema.optional(),
    publicBaseUrl: nullableOpt(trimmedString),
    token: trimmedString.optional(),
}).superRefine(validateFlatAuth);

// Instance sections (Draft & Patch derived from shared shapes)
const instanceMcpBaseShape = {
    auth: ControlMcpAuthModeSchema.optional(),
    enabled: z.boolean().optional(),
    oauth2: ConfigOAuth2DraftSchema.optional(),
    token: trimmedString.optional(),
};
export const ConfigInstanceMcpDraftSchema = z.strictObject({
    ...instanceMcpBaseShape,
    path: trimmedString.optional(),
}).superRefine(validateFlatAuth);
export const ConfigInstanceMcpPatchSchema = z.strictObject({
    ...instanceMcpBaseShape,
    path: nullableOpt(trimmedString),
}).superRefine(validateFlatAuth);

const instanceSecurityDraftShape = {
    control: z.strictObject({ instances: SecurityControlInstancesRuntimeSchema.optional() }).optional(),
    mode: ControlSecurityModeSchema.optional(),
    remote: SecurityRemoteRuntimeSchema.optional(),
};
const instanceSecurityPatchShape = {
    control: nullableOpt(z.strictObject({ instances: nullableOpt(SecurityControlInstancesRuntimeSchema) })),
    mode: ControlSecurityModeSchema.optional(),
    remote: SecurityRemoteRuntimeSchema.optional(),
};

export const ConfigInstanceDraftSchema = z.strictObject({
    alerts: ControlInstanceAlertsSchema.optional(),
    approvalPolicy: ApprovalPolicySchema.optional(),
    container: InstanceContainerDraftSchema.optional(),
    createdAt: trimmedString.optional(),
    description: trimmedString.optional(),
    dockerBinary: trimmedString.optional(),
    enabled: z.boolean().optional(),
    env: stringRecord.optional(),
    execution: ControlExecutionSchema.optional(),
    extensions: ControlInstanceExtensionsDraftSchema.optional(),
    id: trimmedString.transform((value) => value.toLowerCase()).optional(),
    logs: ControlInstanceLogsSchema.optional(),
    mcp: ConfigInstanceMcpDraftSchema.optional(),
    name: trimmedString,
    podmanBinary: trimmedString.optional(),
    provider: ControlProviderKindSchema,
    reverseInviteReservation: trimmedString.optional(),
    security: z.strictObject(instanceSecurityDraftShape).optional(),
    ssh: ControlInstanceSshDraftSchema.optional(),
    tags: stringArray.optional(),
    tools: ControlInstanceToolsSchema.optional(),
    workspace: ControlInstanceWorkspaceDraftSchema.optional(),
});

export const ConfigInstancePatchSchema = z.strictObject({
    alerts: nullableOpt(ControlInstanceAlertsSchema),
    approvalPolicy: nullableOpt(ApprovalPolicySchema),
    container: nullableOpt(InstanceContainerDraftSchema),
    description: nullableOpt(trimmedString),
    dockerBinary: nullableOpt(trimmedString),
    enabled: z.boolean().optional(),
    env: nullableOpt(stringRecord),
    execution: nullableOpt(ControlExecutionSchema),
    extensions: nullableOpt(ControlInstanceExtensionsPatchSchema),
    logs: nullableOpt(ControlInstanceLogsSchema),
    mcp: ConfigInstanceMcpPatchSchema.optional(),
    podmanBinary: nullableOpt(trimmedString),
    provider: ControlProviderKindSchema.optional(),
    security: z.strictObject(instanceSecurityPatchShape).optional(),
    ssh: nullableOpt(ControlInstanceSshDraftSchema),
    tags: nullableOpt(stringArray),
    tools: nullableOpt(ControlInstanceToolsSchema),
    workspace: ControlInstanceWorkspaceDraftSchema.optional(),
});

export const ConfigGlobalDraftSchema = z.strictObject({
    control: ConfigControlDraftSchema.optional(),
    mcp: ConfigGlobalMcpDraftSchema.optional(),
    network: ConfigGlobalNetworkDraftSchema.optional(),
    web: ConfigWebPatchSchema.optional(),
});

export const ConfigDraftSchema = z.strictObject({
    control: ConfigControlDraftSchema.optional(),
    instances: z.array(ConfigInstanceDraftSchema).optional(),
    mcp: ConfigGlobalMcpDraftSchema.optional(),
    network: ConfigGlobalNetworkDraftSchema.optional(),
    web: ConfigWebPatchSchema.optional(),
});

// RPC request schemas
export const ConfigUpdateInstanceRequestSchema = z.strictObject({
    instanceName: trimmedString,
    patch: ConfigInstancePatchSchema,
});

export const ConfigUpdateMcpRequestSchema = z.strictObject({
    patch: ConfigMcpPatchSchema,
});

export const ConfigUpdateWebRequestSchema = z.strictObject({
    patch: ConfigWebPatchSchema,
});

export const ConfigBatchUpdateRequestSchema = z.strictObject({
    control: ConfigControlPatchSchema.optional(),
    instance: ConfigUpdateInstanceRequestSchema.optional(),
    mcp: ConfigMcpPatchSchema.optional(),
    web: ConfigWebPatchSchema.optional(),
});

export const ConfigInstanceTargetRequestSchema = z.strictObject({
    instanceName: trimmedString,
});

// JSON Schema export (Draft 2020-12) for models, forms, and `/control/config` `schema({ domain? })`
const JsonSchemaSecuritySection = z.strictObject({
    control: z.strictObject({ instances: ControlSecurityControlInstancesInputSchema.optional() }).optional(),
    mode: ControlSecurityModeSchema.optional(),
    remote: z.union([z.literal("*"), stringArray]).optional(),
});

const JsonSchemaConfigDraft = ConfigDraftSchema.extend({
    instances: z.array(ConfigInstanceDraftSchema.extend({
        security: JsonSchemaSecuritySection.optional(),
    })).optional(),
});

export type ControlConfigJsonSchemaSection = "control" | "mcp" | "network" | "web" | "instance";

const JSON_SCHEMA_SECTION_MAP = {
    control: ConfigControlDraftSchema,
    mcp: ConfigGlobalMcpDraftSchema,
    network: ConfigGlobalNetworkDraftSchema,
    web: ConfigWebPatchSchema,
    instance: ConfigInstanceDraftSchema.extend({ security: JsonSchemaSecuritySection.optional() }),
} as const;

export const CONTROL_CONFIG_CORE_JSON_SCHEMA: Record<string, unknown> = z.toJSONSchema(
    JsonSchemaConfigDraft,
    { unrepresentable: "any" },
) as Record<string, unknown>;

export function getControlConfigCoreJsonSchema(section?: ControlConfigJsonSchemaSection): Record<string, unknown> {
    if (section === undefined) return structuredClone(CONTROL_CONFIG_CORE_JSON_SCHEMA);
    return z.toJSONSchema(JSON_SCHEMA_SECTION_MAP[section], { unrepresentable: "any" }) as Record<string, unknown>;
}
