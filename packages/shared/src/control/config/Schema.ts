import { z } from "zod";
import type { JsonValue } from "../../types/Json.js";

export const CONTROL_PROVIDER_KINDS = ["docker", "local", "podman", "reverse", "ssh"] as const;
export const CONTROL_MCP_AUTH_MODES = ["none", "oauth2", "token"] as const;
export const CONTROL_MCP_OAUTH2_APPROVAL_MODES = ["token", "tui"] as const;
export const CONTROL_SECURITY_MODES = ["disabled", "workspace"] as const;
export const CONTROL_NETWORK_MODES = ["legacy", "unified"] as const;
export const CONTROL_INSTANCE_ADMIN_OPERATIONS = [
    "create",
    "delete",
    "disable",
    "enable",
    "rename",
    "update",
] as const;
export const INSTANCE_EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
export const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/u;

const trimmedString = z.string().trim().min(1);
const opaqueNonEmptyString = z.string().refine((v) => v.trim().length > 0, {
    message: "must not be empty",
    params: { configCode: "config.string.empty" },
});
const stringArray = z.array(trimmedString);
const stringRecord = z.record(z.string(), z.string());
const trimmedEnum = <T extends readonly [string, ...string[]]>(values: T) =>
    z.preprocess((v) => (typeof v === "string" ? v.trim() : v), z.enum(values));
const nullableOpt = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();
const JsonValueSchema: z.ZodType<JsonValue> = z.json() as unknown as z.ZodType<JsonValue>;
const addConfigIssue = (
    ctx: z.RefinementCtx,
    configCode: string,
    message: string,
    path?: PropertyKey[],
) => ctx.addIssue({ code: "custom", message, params: { configCode }, ...(path ? { path } : {}) });

export const ControlProviderKindSchema = trimmedEnum(CONTROL_PROVIDER_KINDS);
export const ControlMcpAuthModeSchema = trimmedEnum(CONTROL_MCP_AUTH_MODES);
export const ControlMcpOAuth2ApprovalModeSchema = trimmedEnum(CONTROL_MCP_OAUTH2_APPROVAL_MODES);
export const ControlSecurityModeSchema = trimmedEnum(CONTROL_SECURITY_MODES);
export const ControlNetworkModeSchema = z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.enum(CONTROL_NETWORK_MODES, {
        error: () => ({
            message: 'must be "legacy" or "unified"',
            params: { configCode: "config.network.mode" },
        }),
    }),
);
export const ControlInstanceAdminOperationSchema = z.enum(CONTROL_INSTANCE_ADMIN_OPERATIONS);
export const ControlSecurityControlInstancesInputSchema = z
    .union([z.literal("*"), z.array(ControlInstanceAdminOperationSchema)])
    .overwrite((v) => v);

function wildcardOrStrings<T extends string>(opts: {
    allowed?: readonly T[];
    code: string;
    itemMessage?: string;
    topMessage: string;
}): z.ZodType<"*" | T[]> {
    return z
        .unknown()
        .superRefine((value, ctx) => {
            if (typeof value === "string") {
                if (value.trim() !== "*") addConfigIssue(ctx, opts.code, opts.topMessage);
                return;
            }
            if (!Array.isArray(value)) return addConfigIssue(ctx, opts.code, opts.topMessage);
            for (const [index, entry] of value.entries()) {
                if (typeof entry !== "string")
                    return addConfigIssue(ctx, "config.type.string", "must be a string", [index]);
                const trimmed = entry.trim();
                if (trimmed.length === 0)
                    return addConfigIssue(ctx, "config.string.empty", "must not be empty", [index]);
                if (opts.allowed !== undefined) {
                    if (trimmed === "*") return;
                    if (!opts.allowed.includes(trimmed as T)) {
                        return addConfigIssue(ctx, opts.code, opts.itemMessage!, [index]);
                    }
                }
            }
        })
        .transform((value) => {
            if (typeof value === "string") return "*" as const;
            const items = (value as string[]).map((entry) => entry.trim());
            return opts.allowed !== undefined && items.includes("*")
                ? ("*" as const)
                : (items as T[]);
        });
}

const allowedOpsList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
const SecurityControlInstancesRuntimeSchema = wildcardOrStrings({
    allowed: CONTROL_INSTANCE_ADMIN_OPERATIONS,
    code: "config.security.controlInstancesInvalid",
    itemMessage: `must be one of ${allowedOpsList}`,
    topMessage: `must be "*" or an array of [${allowedOpsList}]`,
});
const SecurityRemoteRuntimeSchema = wildcardOrStrings<string>({
    code: "config.security.remoteInvalid",
    topMessage: 'must be "*" or an array of instance names',
});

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
    byTool: z
        .record(z.string(), ControlToolSchedulerToolLimitSchema)
        .superRefine((record, ctx) => {
            for (const toolName of Object.keys(record)) {
                if (toolName.trim().length === 0)
                    addConfigIssue(ctx, "config.scheduler.toolName", "must not be empty", [
                        toolName,
                    ]);
            }
        })
        .optional(),
    maxRunning: z.number().int().optional(),
    maxRunningPerSession: z.number().int().optional(),
    queueDepth: z.number().int().optional(),
    queueDepthPerSession: z.number().int().optional(),
    queueTimeoutMs: z.number().int().optional(),
});
export const ControlInstanceToolsSchema = z.strictObject({
    scheduler: ControlToolSchedulerSchema.optional(),
});

const executionStageBase = {
    content: JsonValueSchema,
    name: trimmedString,
    phase: trimmedEnum(["daemon", "process"] as const).optional(),
};
export const ControlExecutionEnvironmentStageSchema = z.strictObject({
    ...executionStageBase,
    order: z.number().int(),
});
export const ControlExecutionSandboxStageSchema = z.strictObject(executionStageBase);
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
    for (const id of Object.keys(record)) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(id)) {
            addConfigIssue(
                ctx,
                "config.extensions.idInvalid",
                `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
                [id],
            );
        }
    }
};
export const ControlInstanceExtensionsDraftSchema = z
    .record(z.string(), extensionToggleEntrySchema)
    .superRefine(extensionIdGuard);
export const ControlInstanceExtensionsPatchSchema = z
    .record(z.string(), extensionToggleEntrySchema.nullable())
    .superRefine(extensionIdGuard);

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
    z.strictObject({
        ...managedContainerShape,
        image: trimmedString.optional(),
        mode: z.literal("preset"),
        preset: trimmedString,
    }),
    z.strictObject({
        ...managedContainerShape,
        build: z.strictObject({
            context: trimmedString,
            dockerfile: trimmedString.optional(),
            tag: trimmedString.optional(),
        }),
        mode: z.literal("dockerfile"),
    }),
    z.strictObject({
        compose: z.strictObject({
            file: trimmedString,
            projectName: trimmedString.optional(),
            service: trimmedString,
        }),
        mode: z.literal("compose"),
    }),
    z.strictObject({
        ...managedContainerShape,
        image: trimmedString,
        mode: z.literal("existingImage"),
    }),
    z.strictObject({
        adoptLifecycle: z.boolean().optional(),
        containerName: trimmedString,
        mode: z.literal("existingStoppedContainer"),
    }),
]);
export const InstanceContainerDraftSchema = z.preprocess(
    (v) =>
        typeof v === "object" &&
        v !== null &&
        !Array.isArray(v) &&
        typeof (v as Record<string, unknown>).mode === "string"
            ? {
                  ...(v as Record<string, unknown>),
                  mode: ((v as Record<string, unknown>).mode as string).trim(),
              }
            : v,
    InstanceContainerDraftUnion,
);

export const ConfigOAuth2DraftSchema = z.strictObject({
    documentationUrl: trimmedString.optional(),
    requiredScopes: stringArray.optional(),
    resourceName: trimmedString,
});
export const ConfigGlobalMcpOAuth2DraftSchema = z
    .strictObject({
        approval: ControlMcpOAuth2ApprovalModeSchema.optional(),
        token: trimmedString.optional(),
    })
    .superRefine((v, ctx) => {
        if (v.approval === "tui" && v.token !== undefined) {
            addConfigIssue(
                ctx,
                "config.oauth2.approvalTokenUnexpected",
                "must be omitted when approval=tui",
                ["token"],
            );
        }
    });

function validateAuthFields(
    mode: "none" | "oauth2" | "token" | undefined,
    oauth2: unknown,
    token: unknown,
    key: "auth" | "mode",
    ctx: z.RefinementCtx,
): void {
    if (mode === "none") {
        if (key === "auth") {
            if (oauth2 !== undefined || token !== undefined) {
                addConfigIssue(
                    ctx,
                    "config.auth.unexpectedParameters",
                    "must not configure oauth2 or token when auth=none",
                    ["auth"],
                );
            }
        } else {
            if (oauth2 !== undefined)
                addConfigIssue(
                    ctx,
                    "config.auth.unexpectedOauth2",
                    "must be omitted when mode=none",
                    ["oauth2"],
                );
            if (token !== undefined)
                addConfigIssue(
                    ctx,
                    "config.auth.unexpectedToken",
                    "must be omitted when mode=none",
                    ["token"],
                );
        }
    } else if (mode === "token") {
        if (oauth2 !== undefined)
            addConfigIssue(
                ctx,
                "config.auth.unexpectedOauth2",
                `must be omitted when ${key}=token`,
                ["oauth2"],
            );
        if (token === undefined)
            addConfigIssue(ctx, "config.auth.tokenRequired", `is required when ${key}=token`, [
                "token",
            ]);
    } else if (mode === "oauth2") {
        if (token !== undefined)
            addConfigIssue(
                ctx,
                "config.auth.unexpectedToken",
                `must be omitted when ${key}=oauth2`,
                ["token"],
            );
        if (oauth2 === undefined)
            addConfigIssue(ctx, "config.auth.oauth2Required", `is required when ${key}=oauth2`, [
                "oauth2",
            ]);
    } else if (oauth2 !== undefined || token !== undefined) {
        addConfigIssue(
            ctx,
            "config.auth.authRequired",
            "is required when configuring oauth2 or token",
            ["auth"],
        );
    }
}
const validateFlatAuth = (
    v: { auth?: "none" | "oauth2" | "token"; oauth2?: unknown; token?: unknown },
    ctx: z.RefinementCtx,
) => validateAuthFields(v.auth, v.oauth2, v.token, "auth", ctx);

export const ConfigMcpAuthDraftSchema = z
    .strictObject({
        mode: ControlMcpAuthModeSchema,
        oauth2: ConfigOAuth2DraftSchema.optional(),
        token: trimmedString.optional(),
    })
    .superRefine((v, ctx) => validateAuthFields(v.mode, v.oauth2, v.token, "mode", ctx));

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

const flatAuthShape = {
    auth: ControlMcpAuthModeSchema.optional(),
    enabled: z.boolean().optional(),
    oauth2: ConfigOAuth2DraftSchema.optional(),
    token: trimmedString.optional(),
};
export const ConfigWebPatchSchema = z
    .strictObject({
        ...flatAuthShape,
        listenHost: trimmedString.optional(),
        listenPort: z.number().int().optional(),
        publicBaseUrl: nullableOpt(trimmedString),
    })
    .superRefine(validateFlatAuth);
export const ConfigInstanceMcpDraftSchema = z
    .strictObject({ ...flatAuthShape, path: trimmedString.optional() })
    .superRefine(validateFlatAuth);
export const ConfigInstanceMcpPatchSchema = z
    .strictObject({ ...flatAuthShape, path: nullableOpt(trimmedString) })
    .superRefine(validateFlatAuth);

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
    id: trimmedString.transform((v) => v.toLowerCase()).optional(),
    logs: ControlInstanceLogsSchema.optional(),
    mcp: ConfigInstanceMcpDraftSchema.optional(),
    name: trimmedString,
    podmanBinary: trimmedString.optional(),
    provider: ControlProviderKindSchema,
    reverseInviteReservation: trimmedString.optional(),
    security: z
        .strictObject({
            control: z
                .strictObject({ instances: SecurityControlInstancesRuntimeSchema.optional() })
                .optional(),
            mode: ControlSecurityModeSchema.optional(),
            remote: SecurityRemoteRuntimeSchema.optional(),
        })
        .optional(),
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
    security: z
        .strictObject({
            control: nullableOpt(
                z.strictObject({ instances: nullableOpt(SecurityControlInstancesRuntimeSchema) }),
            ),
            mode: ControlSecurityModeSchema.optional(),
            remote: SecurityRemoteRuntimeSchema.optional(),
        })
        .optional(),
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
export const ConfigDraftSchema = ConfigGlobalDraftSchema.extend({
    instances: z.array(ConfigInstanceDraftSchema).optional(),
});

export const ConfigUpdateInstanceRequestSchema = z.strictObject({
    instanceName: trimmedString,
    patch: ConfigInstancePatchSchema,
});
export const ConfigUpdateMcpRequestSchema = z.strictObject({ patch: ConfigMcpPatchSchema });
export const ConfigUpdateWebRequestSchema = z.strictObject({ patch: ConfigWebPatchSchema });
export const ConfigBatchUpdateRequestSchema = z.strictObject({
    control: ConfigControlPatchSchema.optional(),
    instance: ConfigUpdateInstanceRequestSchema.optional(),
    mcp: ConfigMcpPatchSchema.optional(),
    web: ConfigWebPatchSchema.optional(),
});
export const ConfigInstanceTargetRequestSchema = z.strictObject({ instanceName: trimmedString });

const JsonSchemaSecuritySection = z.strictObject({
    control: z
        .strictObject({ instances: ControlSecurityControlInstancesInputSchema.optional() })
        .optional(),
    mode: ControlSecurityModeSchema.optional(),
    remote: z.union([z.literal("*"), stringArray]).optional(),
});
const JsonSchemaInstance = ConfigInstanceDraftSchema.extend({
    security: JsonSchemaSecuritySection.optional(),
});
const JsonSchemaConfigDraft = ConfigDraftSchema.extend({
    instances: z.array(JsonSchemaInstance).optional(),
});

export type ControlConfigJsonSchemaSection = "control" | "mcp" | "network" | "web" | "instance";
const JSON_SCHEMA_SECTION_MAP = {
    control: ConfigControlDraftSchema,
    instance: JsonSchemaInstance,
    mcp: ConfigGlobalMcpDraftSchema,
    network: ConfigGlobalNetworkDraftSchema,
    web: ConfigWebPatchSchema,
} as const;

export const CONTROL_CONFIG_CORE_JSON_SCHEMA: Record<string, unknown> = z.toJSONSchema(
    JsonSchemaConfigDraft,
    { unrepresentable: "any" },
) as Record<string, unknown>;

export function getControlConfigCoreJsonSchema(
    section?: ControlConfigJsonSchemaSection,
): Record<string, unknown> {
    if (section === undefined) return structuredClone(CONTROL_CONFIG_CORE_JSON_SCHEMA);
    return z.toJSONSchema(JSON_SCHEMA_SECTION_MAP[section], { unrepresentable: "any" }) as Record<
        string,
        unknown
    >;
}
