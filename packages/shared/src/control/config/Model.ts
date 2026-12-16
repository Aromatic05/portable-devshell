import type { JsonValue } from "../../types/Json.js";
import type { ApprovalPolicy } from "./Policy.js";

export type ControlProviderKind = "docker" | "local" | "podman" | "reverse" | "ssh";
export type ControlMcpAuthMode = "none" | "oauth2" | "token";
export type ControlMcpOAuth2ApprovalMode = "token" | "tui";
export type ControlWebAuthMode = ControlMcpAuthMode;
export type ControlSecurityMode = "disabled" | "workspace";
export type ControlSecurityRemoteInput = "*" | string[];
export const DEFAULT_REMOTE_INSTANCE_ACL = ["*"] as const;

export const CONTROL_INSTANCE_ADMIN_OPERATIONS = [
    "create", "delete", "disable", "enable", "rename", "update",
] as const;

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

export function isControlInstanceAdminOperation(value: unknown): value is ControlInstanceAdminOperation {
    return typeof value === "string" && (CONTROL_INSTANCE_ADMIN_OPERATIONS as readonly string[]).includes(value);
}

export function resolveRemoteInstanceAcl(remote?: readonly string[]): readonly string[] {
    return remote ?? DEFAULT_REMOTE_INSTANCE_ACL;
}

export function isRemoteInstanceAllowed(
    entryInstance: string,
    targetInstance: string,
    remoteAcl?: readonly string[],
): boolean {
    if (targetInstance === entryInstance) return true;
    const acl = resolveRemoteInstanceAcl(remoteAcl);
    return acl.includes("*") || acl.includes(targetInstance);
}

export function hasRemoteInstanceAccess(remoteAcl?: readonly string[]): boolean {
    return resolveRemoteInstanceAcl(remoteAcl).length > 0;
}

/**
 * Resolve `/control/instances` operations mounted into Context spaces:
 * explicit `security.control.instances` always wins; otherwise `remote` containing
 * `"*"` defaults to `["create"]` and restricted remote ACLs default to `[]`.
 */
export function resolveInstanceControlPermissions(
    security?: InstanceSecurityScope,
): readonly ControlInstanceAdminOperation[] {
    if (security?.control?.instances !== undefined) return security.control.instances;
    return resolveRemoteInstanceAcl(security?.remote).includes("*") ? ["create"] : [];
}

export function isInstanceControlOperationAllowed(
    security: InstanceSecurityScope | undefined,
    operation: ControlInstanceAdminOperation,
): boolean {
    return resolveInstanceControlPermissions(security).includes(operation);
}

/** Verify `childSecurity` effective `[security.control].instances` do not widen beyond `parentSecurity`. */
export function isInstanceControlPermissionsSubsetOf(
    childSecurity: InstanceSecurityScope<ControlSecurityControlInstancesInput> | undefined,
    parentSecurity: InstanceSecurityScope | undefined,
): boolean {
    const parentAllowed = new Set(resolveInstanceControlPermissions(parentSecurity));
    const rawChildInstances = childSecurity?.control?.instances;
    const normalizedChildInstances =
        rawChildInstances === "*" ? CONTROL_INSTANCE_ADMIN_OPERATIONS : rawChildInstances;
    const childEffective = resolveInstanceControlPermissions({
        ...(normalizedChildInstances === undefined ? {} : { control: { instances: normalizedChildInstances } }),
        ...(childSecurity?.remote === undefined ? {} : { remote: childSecurity.remote }),
    });
    return childEffective.every((op) => parentAllowed.has(op));
}

/** Verify `childRemoteAcl` does not widen beyond `parentRemoteAcl`. */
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

export interface ControlInstanceLogsConfig {
    eventBufferSize?: number;
    maxBytes?: number;
    retentionDays?: number;
}

export interface ControlInstanceAlertScriptConfig {
    command: string[];
    id: string;
    timeoutMs?: number;
}

export interface ControlInstanceAlertsConfig {
    intervalMs?: number;
    maxUncommittedChanges?: number;
    scripts?: ControlInstanceAlertScriptConfig[];
    workerMemoryBytes?: number;
}

export interface ControlToolSchedulerToolLimitConfig {
    maxRunning?: number;
    queueDepth?: number;
}

export interface ControlToolSchedulerConfig extends ControlToolSchedulerToolLimitConfig {
    queueTimeoutMs?: number;
    maxRunningPerSession?: number;
    queueDepthPerSession?: number;
    byTool?: Record<string, ControlToolSchedulerToolLimitConfig>;
}

export interface ControlInstanceToolsConfig {
    scheduler?: ControlToolSchedulerConfig;
}

export interface ControlInstanceMcpConfig {
    auth: ControlMcpAuthConfig;
    enabled: boolean;
    path: string;
}

export const INSTANCE_EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;
export interface ControlInstanceExtensionToggleConfig {
    enabled: boolean;
}
export type ControlInstanceExtensionsConfig = Record<string, ControlInstanceExtensionToggleConfig>;

export function isInstanceExtensionEnabled(
    extensions: ControlInstanceExtensionsConfig | undefined,
    extensionId: string,
): boolean {
    return extensions?.[extensionId]?.enabled !== false;
}

export function listDisabledInstanceExtensions(
    extensions: ControlInstanceExtensionsConfig | undefined,
): string[] {
    if (extensions === undefined) return [];
    return Object.entries(extensions)
        .filter(([, cfg]) => cfg.enabled === false)
        .map(([id]) => id)
        .sort();
}

export interface ControlInstanceWorkspaceConfig {
    enabled: boolean;
    inlineToolCalls?: boolean;
}

export interface ControlInstanceSecurityConfig {
    control?: ControlInstanceSecurityControlConfig;
    mode: ControlSecurityMode;
    remote?: string[];
}

export interface ControlExecutionConfig {
    environment?: { order: number; name: string; content: JsonValue; phase?: "daemon" | "process" }[];
    sandbox?: { name: string; content: JsonValue; phase?: "daemon" | "process" };
}

export interface ControlInstanceSshConfig {
    command: string;
}

export const INSTANCE_NAME_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/u;
export function isValidInstanceName(value: string): boolean {
    return INSTANCE_NAME_PATTERN.test(value);
}

export interface ControlInstanceConfigBase {
    alerts?: ControlInstanceAlertsConfig;
    approvalPolicy?: ApprovalPolicy;
    createdAt?: string;
    description?: string;
    enabled: boolean;
    env?: Record<string, string>;
    execution?: ControlExecutionConfig;
    /** Per-instance extension capability enablement overrides (`[extensions.<id>]`). */
    extensions?: ControlInstanceExtensionsConfig;
    /** Stable persistent UUIDv4 identity (absent only for unmigrated legacy TOML files). */
    id?: string;
    logs?: ControlInstanceLogsConfig;
    mcp: ControlInstanceMcpConfig;
    name: string;
    security: ControlInstanceSecurityConfig;
    tags?: string[];
    tools?: ControlInstanceToolsConfig;
    workspace: ControlInstanceWorkspaceConfig;
}

interface ControlNonContainerInstanceConfig {
    container?: undefined;
    dockerBinary?: undefined;
    podmanBinary?: undefined;
}
interface ControlNonSshInstanceConfig {
    ssh?: undefined;
}

export interface ControlLocalInstanceConfig
    extends ControlInstanceConfigBase, ControlNonContainerInstanceConfig, ControlNonSshInstanceConfig {
    provider: "local";
}

export interface ControlReverseInstanceConfig
    extends ControlInstanceConfigBase, ControlNonContainerInstanceConfig, ControlNonSshInstanceConfig {
    provider: "reverse";
    /** Durable ownership of an Instance created by an Invite reservation. */
    reverseInviteReservation?: string;
}

export interface ControlSshInstanceConfig
    extends ControlInstanceConfigBase, ControlNonContainerInstanceConfig {
    provider: "ssh";
    ssh: ControlInstanceSshConfig;
}

export interface ControlDockerInstanceConfig
    extends ControlInstanceConfigBase, ControlNonSshInstanceConfig {
    container: InstanceContainerConfig;
    dockerBinary?: string;
    podmanBinary?: undefined;
    provider: "docker";
}

export interface ControlPodmanInstanceConfig
    extends ControlInstanceConfigBase, ControlNonSshInstanceConfig {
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
    | { approval: "tui"; token?: undefined }
    | { approval: "token"; token?: string };

export interface ControlMcpModelOutputBudget {
    defaultTokens?: number;
    maxTokens?: number;
    byTool?: Record<string, number>;
}

export type ControlMcpAuthConfig =
    | { mode: "none"; oauth2?: undefined }
    | { mode: "token"; oauth2?: undefined; token: string }
    | { mode: "oauth2"; oauth2: ControlOAuth2Config };

export type ControlWebAuthConfig =
    | { mode: "none"; oauth2?: undefined; token?: undefined }
    | { mode: "token"; oauth2?: undefined; token: string }
    | { mode: "oauth2"; oauth2: ControlWebOAuth2Config; token?: undefined };

export type ControlNetworkMode = "legacy" | "unified";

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
    control: {
        artifactDirectTransfer: boolean;
        defaultInstance?: string;
        logLevel: string;
    };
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

export const MASKED_CONFIG_TOKEN = "********";
export const minimumAuditStorageBytes = 1024 * 1024;

export type InstanceContainerMode =
    | "preset"
    | "dockerfile"
    | "compose"
    | "existingImage"
    | "existingStoppedContainer";
export type InstanceContainerMountMode = "ro" | "rw";
export type InstanceContainerMountSelinuxMode = "private" | "shared";

export interface InstanceContainerMountConfig {
    mode: InstanceContainerMountMode;
    selinux?: InstanceContainerMountSelinuxMode;
    source: string;
    target: string;
}

export type InstanceContainerPresetSchema = ConfigPresetDefinition;

export interface InstanceManagedContainerDraft {
    containerName?: string;
    env?: Record<string, string>;
    mounts?: InstanceContainerMountConfig[];
    network?: string;
    user?: string;
}

interface InstanceManagedContainerConfig extends InstanceManagedContainerDraft {
    containerName: string;
}

interface InstanceContainerBuildSpec {
    context: string;
    dockerfile?: string;
    tag?: string;
}

interface InstanceContainerComposeSpec {
    file: string;
    projectName?: string;
    service: string;
}

export interface InstanceContainerPresetConfig extends InstanceManagedContainerConfig {
    image: string;
    mode: "preset";
    preset: string;
}

export interface InstanceContainerDockerfileConfig extends InstanceManagedContainerConfig {
    build: InstanceContainerBuildSpec;
    mode: "dockerfile";
}

export interface InstanceContainerComposeConfig {
    compose: InstanceContainerComposeSpec;
    mode: "compose";
}

export interface InstanceContainerExistingImageConfig extends InstanceManagedContainerConfig {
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

export type InstanceContainerDraft =
    | (InstanceManagedContainerDraft & { image?: string; mode: "preset"; preset: string })
    | (InstanceManagedContainerDraft & { build: InstanceContainerBuildSpec; mode: "dockerfile" })
    | InstanceContainerComposeConfig
    | (InstanceManagedContainerDraft & { image: string; mode: "existingImage" })
    | InstanceContainerExistingStoppedContainerConfig;

export interface ConfigInstanceMcpDraft {
    auth?: ControlMcpAuthMode;
    enabled?: boolean;
    oauth2?: ConfigOAuth2Draft;
    path?: string;
    token?: string;
}

export interface ConfigInstanceDraft {
    alerts?: ControlInstanceAlertsConfig;
    approvalPolicy?: ApprovalPolicy;
    container?: InstanceContainerDraft;
    createdAt?: string;
    description?: string;
    dockerBinary?: string;
    enabled?: boolean;
    env?: Record<string, string>;
    execution?: ControlExecutionConfig;
    extensions?: Record<string, Partial<ControlInstanceExtensionToggleConfig>>;
    id?: string;
    logs?: ControlInstanceLogsConfig;
    mcp?: ConfigInstanceMcpDraft;
    name: string;
    podmanBinary?: string;
    provider: ControlProviderKind;
    reverseInviteReservation?: string;
    security?: {
        control?: ControlInstanceSecurityControlDraft;
        mode?: ControlSecurityMode;
        remote?: ControlSecurityRemoteInput;
    };
    ssh?: Partial<ControlInstanceSshConfig>;
    tags?: string[];
    tools?: ControlInstanceToolsConfig;
    workspace?: Partial<ControlInstanceWorkspaceConfig>;
}

interface ConfigOAuth2Draft {
    documentationUrl?: string;
    requiredScopes?: string[];
    resourceName: string;
}
export type ConfigWebOAuth2Draft = ConfigOAuth2Draft;

export interface ConfigGlobalMcpOAuth2Draft {
    approval?: ControlMcpOAuth2ApprovalMode;
    token?: string;
}

export type ConfigMcpAuthDraft =
    | { mode: "none" }
    | { mode: "token"; token: string }
    | { mode: "oauth2"; oauth2: ConfigOAuth2Draft };

type ConfigNullable<T> = T | null;

export interface ConfigWebPatch {
    auth?: ControlWebAuthMode;
    enabled?: boolean;
    listenHost?: string;
    listenPort?: number;
    oauth2?: ConfigWebOAuth2Draft;
    publicBaseUrl?: ConfigNullable<string>;
    token?: string;
}

export interface ConfigGlobalDraft {
    control?: {
        artifactDirectTransfer?: boolean;
        defaultInstance?: string;
        logLevel?: string;
    };
    mcp?: {
        additionalBaseUrls?: ConfigNullable<string[]>;
        enabled?: boolean;
        listenHost?: string;
        listenPort?: number;
        modelOutput?: ControlMcpModelOutputBudget;
        oauth2?: ConfigGlobalMcpOAuth2Draft;
        publicBaseUrl?: ConfigNullable<string>;
    };
    network?: {
        advertisePorts?: string[];
        direct?: boolean;
        excludeInterfaces?: string[];
        iceCandidates?: string[];
        includeInterfaces?: string[];
        listenHost?: string;
        listenPort?: number;
        mode?: ControlNetworkMode;
        publicBaseUrl?: ConfigNullable<string>;
        stunServers?: string[];
        udpPortMax?: ConfigNullable<number>;
        udpPortMin?: ConfigNullable<number>;
    };
    web?: ConfigWebPatch;
}

export interface ConfigDraft extends ConfigGlobalDraft {
    instances?: ConfigInstanceDraft[];
}

export interface ConfigInstancePatch {
    alerts?: ConfigNullable<ControlInstanceAlertsConfig>;
    approvalPolicy?: ConfigNullable<ApprovalPolicy>;
    container?: ConfigNullable<InstanceContainerDraft>;
    description?: ConfigNullable<string>;
    dockerBinary?: ConfigNullable<string>;
    enabled?: boolean;
    env?: ConfigNullable<Record<string, string>>;
    execution?: ConfigNullable<ControlExecutionConfig>;
    extensions?: ConfigNullable<Record<string, ConfigNullable<Partial<ControlInstanceExtensionToggleConfig>>>>;
    logs?: ConfigNullable<ControlInstanceLogsConfig>;
    mcp?: Omit<ConfigInstanceMcpDraft, "path"> & { path?: ConfigNullable<string> };
    podmanBinary?: ConfigNullable<string>;
    provider?: ControlProviderKind;
    security?: {
        control?: ConfigNullable<{ instances?: ConfigNullable<ControlSecurityControlInstancesInput> }>;
        mode?: ControlSecurityMode;
        remote?: ControlSecurityRemoteInput;
    };
    ssh?: ConfigNullable<Partial<ControlInstanceSshConfig>>;
    tags?: ConfigNullable<string[]>;
    tools?: ConfigNullable<ControlInstanceToolsConfig>;
    workspace?: Partial<ControlInstanceWorkspaceConfig>;
}

export interface ConfigMcpPatch {
    additionalBaseUrls?: ConfigNullable<string[]>;
    enabled?: boolean;
    listenHost?: string;
    listenPort?: number;
    modelOutput?: ConfigNullable<ControlMcpModelOutputBudget>;
    oauth2?: ConfigGlobalMcpOAuth2Draft;
    publicBaseUrl?: ConfigNullable<string>;
}

export interface ConfigUpdateInstanceRequest {
    instanceName: string;
    patch: ConfigInstancePatch;
}

export interface ConfigUpdateMcpRequest {
    patch: ConfigMcpPatch;
}

export interface ConfigUpdateWebRequest {
    patch: ConfigWebPatch;
}

export interface ConfigControlPatch {
    artifactDirectTransfer?: boolean;
    defaultInstance?: ConfigNullable<string>;
    logLevel?: string;
}

export interface ConfigBatchUpdateRequest {
    control?: ConfigControlPatch;
    instance?: ConfigUpdateInstanceRequest;
    mcp?: ConfigMcpPatch;
    web?: ConfigWebPatch;
}

const configInstanceRestartPaths = [
    "alerts", "env", "provider", "ssh", "container", "dockerBinary", "podmanBinary", "logs", "tools",
] as const;

type RestartConfig = ControlInstanceConfig | Readonly<Record<string, JsonValue>>;

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function securityMode(config: RestartConfig): unknown {
    const security = config.security;
    return isJsonRecord(security as JsonValue | undefined) ? (security as Record<string, JsonValue>).mode : undefined;
}

export function configInstanceRequiresRestart(previous: RestartConfig, next: RestartConfig): boolean {
    // Only controller-managed workers receive execution config in their startup environment.
    return securityMode(previous) !== securityMode(next) ||
        (next.provider !== "reverse" && JSON.stringify(previous.execution) !== JSON.stringify(next.execution)) ||
        configInstanceRestartPaths.some((path) => JSON.stringify(previous[path]) !== JSON.stringify(next[path]));
}

export function configInstanceChangedPaths(
    previous: Readonly<Record<string, JsonValue>>,
    next: Readonly<Record<string, JsonValue>>,
    prefix = "",
): string[] {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    return [...keys].sort().flatMap((key) => {
        const path = prefix.length === 0 ? key : `${prefix}.${key}`;
        const before = previous[key];
        const after = next[key];
        if (isJsonRecord(before) && isJsonRecord(after)) {
            return configInstanceChangedPaths(before, after, path);
        }
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
    });
}

export interface ConfigInstanceTargetRequest {
    instanceName: string;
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

export interface ConfigView {
    /** Present on committed instance operations with incomplete retirement. */
    cleanupPending?: boolean;
    cleanupWarnings?: string[];
    control: ControlGlobalConfig["control"];
    instances: ConfigInstanceView[];
    mcp: ControlGlobalConfig["mcp"];
    network?: ControlNetworkConfig;
    restartControlRequired: boolean;
    web: ConfigWebView;
}

export interface ConfigWebView {
    auth: ControlWebAuthMode;
    enabled: boolean;
    listenHost: string;
    listenPort: number;
    oauth2?: ControlWebOAuth2Config;
    publicBaseUrl: string;
    token?: string;
}
