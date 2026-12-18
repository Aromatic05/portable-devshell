import { Input } from "../../util/Input.js";
import type { z } from "zod";
import type { JsonValue } from "../../types/Json.js";
import type { ApprovalPolicy } from "./Policy.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    INSTANCE_EXTENSION_ID_PATTERN,
    INSTANCE_NAME_PATTERN,
    type ConfigBatchUpdateRequestSchema,
    type ConfigControlPatchSchema,
    type ConfigDraftSchema,
    type ConfigGlobalDraftSchema,
    type ConfigGlobalMcpOAuth2DraftSchema,
    type ConfigInstanceDraftSchema,
    type ConfigInstanceMcpDraftSchema,
    type ConfigInstancePatchSchema,
    type ConfigInstanceTargetRequestSchema,
    type ConfigMcpPatchSchema,
    type ConfigOAuth2DraftSchema,
    type ConfigUpdateInstanceRequestSchema,
    type ConfigUpdateMcpRequestSchema,
    type ConfigUpdateWebRequestSchema,
    type ConfigWebPatchSchema,
    type ControlExecutionSchema,
    type ControlInstanceAlertsSchema,
    type ControlInstanceAlertScriptSchema,
    type ControlInstanceLogsSchema,
    type ControlInstanceToolsSchema,
    type ControlMcpAuthModeSchema,
    type ControlMcpModelOutputBudgetSchema,
    type ControlMcpOAuth2ApprovalModeSchema,
    type ControlNetworkModeSchema,
    type ControlProviderKindSchema,
    type ControlSecurityModeSchema,
    type ControlToolSchedulerSchema,
    type ControlToolSchedulerToolLimitSchema,
    type InstanceContainerDraftSchema,
    type InstanceContainerMountSchema,
} from "./Schema.js";

export { CONTROL_INSTANCE_ADMIN_OPERATIONS, INSTANCE_EXTENSION_ID_PATTERN, INSTANCE_NAME_PATTERN };
export const DEFAULT_REMOTE_INSTANCE_ACL = ["*"] as const;
export const MASKED_CONFIG_TOKEN = "********";
export const minimumAuditStorageBytes = 1024 * 1024;

export type ControlProviderKind = z.infer<typeof ControlProviderKindSchema>;
export type ControlMcpAuthMode = z.infer<typeof ControlMcpAuthModeSchema>;
export type ControlMcpOAuth2ApprovalMode = z.infer<typeof ControlMcpOAuth2ApprovalModeSchema>;
export type ControlWebAuthMode = ControlMcpAuthMode;
export type ControlSecurityMode = z.infer<typeof ControlSecurityModeSchema>;
export type ControlNetworkMode = z.infer<typeof ControlNetworkModeSchema>;
export type ControlSecurityRemoteInput = "*" | string[];
export type ControlInstanceAdminOperation = (typeof CONTROL_INSTANCE_ADMIN_OPERATIONS)[number];
export type ControlSecurityControlInstancesInput = "*" | readonly ControlInstanceAdminOperation[];

export interface ControlInstanceSecurityControlConfig {
    instances?: ControlInstanceAdminOperation[];
}
export interface ControlInstanceSecurityControlDraft {
    instances?: ControlSecurityControlInstancesInput;
}
type InstanceSecurityScope<TInstances = readonly ControlInstanceAdminOperation[]> = {
    readonly control?: { readonly instances?: TInstances };
    readonly remote?: readonly string[];
};

export const isControlInstanceAdminOperation = (
    value: unknown,
): value is ControlInstanceAdminOperation =>
    typeof value === "string" &&
    (CONTROL_INSTANCE_ADMIN_OPERATIONS as readonly string[]).includes(value);
export const isValidInstanceName = (value: string): boolean => INSTANCE_NAME_PATTERN.test(value);
export const resolveRemoteInstanceAcl = (remote?: readonly string[]): readonly string[] =>
    remote ?? DEFAULT_REMOTE_INSTANCE_ACL;
export const hasRemoteInstanceAccess = (remoteAcl?: readonly string[]): boolean =>
    resolveRemoteInstanceAcl(remoteAcl).length > 0;
export const isRemoteInstanceAllowed = (
    entryInstance: string,
    targetInstance: string,
    remoteAcl?: readonly string[],
): boolean => {
    if (targetInstance === entryInstance) return true;
    const acl = resolveRemoteInstanceAcl(remoteAcl);
    return acl.includes("*") || acl.includes(targetInstance);
};
export const resolveInstanceControlPermissions = (
    security?: InstanceSecurityScope,
): readonly ControlInstanceAdminOperation[] =>
    security?.control?.instances !== undefined
        ? security.control.instances
        : resolveRemoteInstanceAcl(security?.remote).includes("*")
          ? ["create"]
          : [];
export const isInstanceControlOperationAllowed = (
    security: InstanceSecurityScope | undefined,
    operation: ControlInstanceAdminOperation,
): boolean => resolveInstanceControlPermissions(security).includes(operation);
export function isInstanceControlPermissionsSubsetOf(
    childSecurity: InstanceSecurityScope<ControlSecurityControlInstancesInput> | undefined,
    parentSecurity: InstanceSecurityScope | undefined,
): boolean {
    const parentAllowed = new Set(resolveInstanceControlPermissions(parentSecurity));
    const raw = childSecurity?.control?.instances;
    const normalized = raw === "*" ? CONTROL_INSTANCE_ADMIN_OPERATIONS : raw;
    return resolveInstanceControlPermissions({
        ...(normalized === undefined ? {} : { control: { instances: normalized } }),
        ...(childSecurity?.remote === undefined ? {} : { remote: childSecurity.remote }),
    }).every((op) => parentAllowed.has(op));
}
export function isRemoteAclSubsetOf(
    childRemoteAcl: readonly string[] | undefined,
    parentRemoteAcl: readonly string[] | undefined,
): boolean {
    const parent = resolveRemoteInstanceAcl(parentRemoteAcl);
    if (parent.includes("*")) return true;
    const child = resolveRemoteInstanceAcl(childRemoteAcl);
    if (child.includes("*")) return false;
    const allowed = new Set(parent);
    return child.every((target) => allowed.has(target));
}

export type ControlInstanceLogsConfig = z.infer<typeof ControlInstanceLogsSchema>;
export type ControlInstanceAlertScriptConfig = z.infer<typeof ControlInstanceAlertScriptSchema>;
export type ControlInstanceAlertsConfig = z.infer<typeof ControlInstanceAlertsSchema>;
export type ControlToolSchedulerToolLimitConfig = z.infer<
    typeof ControlToolSchedulerToolLimitSchema
>;
export type ControlToolSchedulerConfig = z.infer<typeof ControlToolSchedulerSchema>;
export type ControlInstanceToolsConfig = z.infer<typeof ControlInstanceToolsSchema>;
export type ControlExecutionConfig = z.infer<typeof ControlExecutionSchema>;
export type ControlMcpModelOutputBudget = z.infer<typeof ControlMcpModelOutputBudgetSchema>;
export type InstanceContainerMountConfig = z.infer<typeof InstanceContainerMountSchema>;
export type InstanceContainerDraft = z.infer<typeof InstanceContainerDraftSchema>;
export type InstanceContainerMode = InstanceContainerDraft["mode"];
export type InstanceContainerMountMode = InstanceContainerMountConfig["mode"];
export type InstanceContainerMountSelinuxMode = NonNullable<
    InstanceContainerMountConfig["selinux"]
>;

export interface ControlInstanceMcpConfig {
    auth: ControlMcpAuthConfig;
    enabled: boolean;
    path: string;
}
export interface ControlInstanceExtensionToggleConfig {
    enabled: boolean;
}
export type ControlInstanceExtensionsConfig = Record<string, ControlInstanceExtensionToggleConfig>;
export interface ControlInstanceWorkspaceConfig {
    enabled: boolean;
    inlineToolCalls?: boolean;
}
export interface ControlInstanceSecurityConfig {
    control?: ControlInstanceSecurityControlConfig;
    mode: ControlSecurityMode;
    remote?: string[];
}
export interface ControlInstanceSshConfig {
    command: string;
}

export const isInstanceExtensionEnabled = (
    extensions: ControlInstanceExtensionsConfig | undefined,
    extensionId: string,
): boolean => extensions?.[extensionId]?.enabled !== false;
export const listDisabledInstanceExtensions = (
    extensions: ControlInstanceExtensionsConfig | undefined,
): string[] =>
    extensions === undefined
        ? []
        : Object.entries(extensions)
              .filter(([, cfg]) => cfg.enabled === false)
              .map(([id]) => id)
              .sort();

export interface ControlInstanceConfigBase {
    alerts?: ControlInstanceAlertsConfig;
    approvalPolicy?: ApprovalPolicy;
    createdAt?: string;
    description?: string;
    enabled: boolean;
    env?: Record<string, string>;
    execution?: ControlExecutionConfig;
    extensions?: ControlInstanceExtensionsConfig;
    id?: string;
    logs?: ControlInstanceLogsConfig;
    mcp: ControlInstanceMcpConfig;
    name: string;
    security: ControlInstanceSecurityConfig;
    tags?: string[];
    tools?: ControlInstanceToolsConfig;
    workspace: ControlInstanceWorkspaceConfig;
}
type NonContainer = { container?: undefined; dockerBinary?: undefined; podmanBinary?: undefined };
type NonSsh = { ssh?: undefined };
export interface ControlLocalInstanceConfig
    extends ControlInstanceConfigBase, NonContainer, NonSsh {
    provider: "local";
}
export interface ControlReverseInstanceConfig
    extends ControlInstanceConfigBase, NonContainer, NonSsh {
    provider: "reverse";
    reverseInviteReservation?: string;
}
export interface ControlSshInstanceConfig extends ControlInstanceConfigBase, NonContainer {
    provider: "ssh";
    ssh: ControlInstanceSshConfig;
}
export interface ControlDockerInstanceConfig extends ControlInstanceConfigBase, NonSsh {
    container: InstanceContainerConfig;
    dockerBinary?: string;
    podmanBinary?: undefined;
    provider: "docker";
}
export interface ControlPodmanInstanceConfig extends ControlInstanceConfigBase, NonSsh {
    container: InstanceContainerConfig;
    dockerBinary?: undefined;
    podmanBinary?: string;
    provider: "podman";
}
export type ControlInstanceConfig =
    | ControlDockerInstanceConfig
    | ControlLocalInstanceConfig
    | ControlPodmanInstanceConfig
    | ControlReverseInstanceConfig
    | ControlSshInstanceConfig;

export interface ControlOAuth2Config {
    documentationUrl?: string;
    requiredScopes: string[];
    resourceName: string;
}
export type ControlWebOAuth2Config = ControlOAuth2Config;
export type ControlMcpOAuth2ApprovalConfig =
    { approval: "tui"; token?: undefined } | { approval: "token"; token?: string };
export type ControlMcpAuthConfig =
    | { mode: "none" }
    | { mode: "token"; token: string }
    | { mode: "oauth2"; oauth2: ControlOAuth2Config };
export type ControlWebAuthConfig = ControlMcpAuthConfig;

export interface ControlNetworkConfig {
    advertisePorts: string[];
    direct: boolean;
    excludeInterfaces: string[];
    iceCandidates?: string[];
    includeInterfaces: string[];
    listenHost?: string;
    listenPort?: number;
    mode: ControlNetworkMode;
    publicBaseUrl?: string;
    stunServers: string[];
    udpPortMax?: number;
    udpPortMin?: number;
}
export interface ControlGlobalConfig {
    control: { artifactDirectTransfer: boolean; defaultInstance?: string; logLevel: string };
    mcp: {
        additionalBaseUrls?: string[];
        enabled: boolean;
        listenHost: string;
        listenPort: number;
        modelOutput?: ControlMcpModelOutputBudget;
        oauth2: ControlMcpOAuth2ApprovalConfig;
        publicBaseUrl?: string;
    };
    network?: ControlNetworkConfig;
    web: {
        auth: ControlWebAuthConfig;
        enabled: boolean;
        listenHost: string;
        listenPort: number;
        publicBaseUrl: string;
    };
}
export interface ControlConfig extends ControlGlobalConfig {
    instances: ControlInstanceConfig[];
}

export interface ConfigPresetDefinition {
    image: string;
    preset: string;
}
export type InstanceContainerPresetSchema = ConfigPresetDefinition;
export interface ConfigNormalizeContext {
    containerPresets: readonly ConfigPresetDefinition[];
    defaultEnabled: boolean;
    defaultMcpEnabled: boolean;
    /** @deprecated Retired; installed and enabled extensions are trusted without per-instance allowlists. */
    defaultModelExtensions?: readonly string[];
    defaultSecurityMode: ControlSecurityMode;
    defaultSecurityRemote?: readonly string[];
}
export const defaultConfigNormalizeContext: ConfigNormalizeContext = {
    containerPresets: [
        { image: "archlinux:latest", preset: "arch" },
        { image: "ubuntu:24.04", preset: "ubuntu" },
        { image: "debian:stable", preset: "debian" },
        { image: "alpine:latest", preset: "alpine" },
    ],
    defaultEnabled: true,
    defaultMcpEnabled: true,
    defaultSecurityMode: "disabled",
    defaultSecurityRemote: DEFAULT_REMOTE_INSTANCE_ACL,
};

export interface InstanceManagedContainerDraft {
    containerName?: string;
    env?: Record<string, string>;
    mounts?: InstanceContainerMountConfig[];
    network?: string;
    user?: string;
}
interface ManagedContainerConfig extends InstanceManagedContainerDraft {
    containerName: string;
}
export interface InstanceContainerPresetConfig extends ManagedContainerConfig {
    image: string;
    mode: "preset";
    preset: string;
}
export interface InstanceContainerDockerfileConfig extends ManagedContainerConfig {
    build: { context: string; dockerfile?: string; tag?: string };
    mode: "dockerfile";
}
export interface InstanceContainerComposeConfig {
    compose: { file: string; projectName?: string; service: string };
    mode: "compose";
}
export interface InstanceContainerExistingImageConfig extends ManagedContainerConfig {
    image: string;
    mode: "existingImage";
}
export interface InstanceContainerExistingStoppedContainerConfig {
    adoptLifecycle?: boolean;
    containerName: string;
    mode: "existingStoppedContainer";
}
export type InstanceContainerConfig =
    | InstanceContainerPresetConfig
    | InstanceContainerDockerfileConfig
    | InstanceContainerComposeConfig
    | InstanceContainerExistingImageConfig
    | InstanceContainerExistingStoppedContainerConfig;

export type ConfigWebOAuth2Draft = z.infer<typeof ConfigOAuth2DraftSchema>;
export type ConfigGlobalMcpOAuth2Draft = z.infer<typeof ConfigGlobalMcpOAuth2DraftSchema>;
export type ConfigInstanceMcpDraft = z.infer<typeof ConfigInstanceMcpDraftSchema>;
export type ConfigMcpAuthDraft = ControlMcpAuthConfig;
export type ConfigWebPatch = z.infer<typeof ConfigWebPatchSchema>;
export type ConfigControlPatch = z.infer<typeof ConfigControlPatchSchema>;
export type ConfigMcpPatch = z.infer<typeof ConfigMcpPatchSchema>;
export type ConfigGlobalDraft = z.infer<typeof ConfigGlobalDraftSchema>;

export type ConfigInstanceDraft = Omit<
    z.infer<typeof ConfigInstanceDraftSchema>,
    "approvalPolicy" | "security"
> & {
    approvalPolicy?: ApprovalPolicy;
    security?: {
        control?: ControlInstanceSecurityControlDraft;
        mode?: ControlSecurityMode;
        remote?: ControlSecurityRemoteInput;
    };
};
export type ConfigInstancePatch = Omit<
    z.infer<typeof ConfigInstancePatchSchema>,
    "approvalPolicy" | "security"
> & {
    approvalPolicy?: ApprovalPolicy | null;
    security?: {
        control?: { instances?: ControlSecurityControlInstancesInput | null } | null;
        mode?: ControlSecurityMode;
        remote?: ControlSecurityRemoteInput;
    };
};
export type ConfigDraft = Omit<z.infer<typeof ConfigDraftSchema>, "instances"> & {
    instances?: ConfigInstanceDraft[];
};
export type ConfigUpdateInstanceRequest = Omit<
    z.infer<typeof ConfigUpdateInstanceRequestSchema>,
    "patch"
> & { patch: ConfigInstancePatch };
export type ConfigUpdateMcpRequest = z.infer<typeof ConfigUpdateMcpRequestSchema>;
export type ConfigUpdateWebRequest = z.infer<typeof ConfigUpdateWebRequestSchema>;
export type ConfigBatchUpdateRequest = Omit<
    z.infer<typeof ConfigBatchUpdateRequestSchema>,
    "instance"
> & { instance?: ConfigUpdateInstanceRequest };
export type ConfigInstanceTargetRequest = z.infer<typeof ConfigInstanceTargetRequestSchema>;

const configInstanceRestartPaths = [
    "alerts",
    "env",
    "provider",
    "ssh",
    "container",
    "dockerBinary",
    "podmanBinary",
    "logs",
    "tools",
] as const;
type RestartConfig = ControlInstanceConfig | Readonly<Record<string, JsonValue>>;
const securityMode = (c: RestartConfig) =>
    Input.isRecord(c.security as JsonValue | undefined)
        ? (c.security as Record<string, JsonValue>).mode
        : undefined;

export function configInstanceRequiresRestart(
    previous: RestartConfig,
    next: RestartConfig,
): boolean {
    return (
        securityMode(previous) !== securityMode(next) ||
        (next.provider !== "reverse" &&
            JSON.stringify(previous.execution) !== JSON.stringify(next.execution)) ||
        configInstanceRestartPaths.some(
            (path) => JSON.stringify(previous[path]) !== JSON.stringify(next[path]),
        )
    );
}

export function configInstanceChangedPaths(
    previous: Readonly<Record<string, JsonValue>>,
    next: Readonly<Record<string, JsonValue>>,
    prefix = "",
): string[] {
    return [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort().flatMap((key) => {
        const path = prefix ? `${prefix}.${key}` : key;
        const before = previous[key];
        const after = next[key];
        if (Input.isRecord(before) && Input.isRecord(after))
            return configInstanceChangedPaths(before, after, path);
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
    });
}

export type ConfigInstanceView = ControlInstanceConfig extends infer T
    ? T extends ControlInstanceConfig
        ? Omit<T, "security"> & {
              security: {
                  control?: ControlInstanceSecurityControlConfig;
                  effectiveMode: ControlSecurityMode;
                  mode: ControlSecurityMode;
                  remote: string[];
              };
          }
        : never
    : never;

export interface ConfigWebView {
    auth: ControlWebAuthMode;
    enabled: boolean;
    listenHost: string;
    listenPort: number;
    oauth2?: ControlWebOAuth2Config;
    publicBaseUrl: string;
    token?: string;
}
export interface ConfigView {
    cleanupPending?: boolean;
    cleanupWarnings?: string[];
    control: ControlGlobalConfig["control"];
    instances: ConfigInstanceView[];
    mcp: ControlGlobalConfig["mcp"];
    network?: ControlNetworkConfig;
    restartControlRequired: boolean;
    web: ConfigWebView;
}
