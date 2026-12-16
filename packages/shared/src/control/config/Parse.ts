import { configInputError, type ConfigPathSegment } from "./Error.js";
import type {
    ApprovalPolicy,
    ApprovalPolicyDecision,
    ApprovalPolicyMode,
    ApprovalPolicySourceScope,
} from "./Policy.js";
import type { JsonValue } from "../../types/Json.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    INSTANCE_EXTENSION_ID_PATTERN,
    isControlInstanceAdminOperation,
    resolveRemoteInstanceAcl,
    type ConfigBatchUpdateRequest,
    type ConfigControlPatch,
    type ConfigDraft,
    type ConfigGlobalDraft,
    type ConfigGlobalMcpOAuth2Draft,
    type ConfigInstanceDraft,
    type ConfigInstancePatch,
    type ConfigInstanceTargetRequest,
    type ConfigMcpAuthDraft,
    type ConfigMcpPatch,
    type ConfigUpdateInstanceRequest,
    type ConfigUpdateMcpRequest,
    type ConfigUpdateWebRequest,
    type ConfigWebOAuth2Draft,
    type ConfigWebPatch,
    type ControlInstanceAdminOperation,
    type ControlInstanceAlertsConfig,
    type ControlInstanceLogsConfig,
    type ControlInstanceSecurityControlDraft,
    type ControlInstanceToolsConfig,
    type ControlMcpModelOutputBudget,
    type ControlProviderKind,
    type ControlSecurityControlInstancesInput,
    type ControlSecurityMode,
    type ControlSecurityRemoteInput,
    type ControlToolSchedulerConfig,
    type InstanceContainerDraft,
} from "./Model.js";

type Path = readonly ConfigPathSegment[];
type ParseMode = "draft" | "patch";

const PROVIDER_KINDS: readonly ControlProviderKind[] = ["local", "ssh", "docker", "podman", "reverse"];
const GLOBAL_KEYS = ["control", "mcp", "network", "web"] as const;
const INSTANCE_KEYS = [
    "approvalPolicy", "alerts", "container", "createdAt", "description", "dockerBinary",
    "enabled", "env", "execution", "extensions", "id", "logs", "mcp", "name",
    "podmanBinary", "provider", "reverseInviteReservation", "security", "ssh",
    "tags", "tools", "workspace",
] as const;
const INSTANCE_PATCH_KEYS = INSTANCE_KEYS.filter(
    (key) => key !== "id" && key !== "name" && key !== "createdAt" && key !== "reverseInviteReservation",
);

function parseError(path: Path, code: string, message: string): never {
    throw configInputError("parse", path, code, message);
}

export function parseConfigDraft(value: unknown): ConfigDraft {
    const record = readRecord(value, []);
    assertKnownKeys(record, [...GLOBAL_KEYS, "instances"], []);
    return {
        ...parseGlobalSections(record),
        instances: record.instances === undefined
            ? undefined
            : readArray(record.instances, ["instances"]).map((entry, index) =>
                  parseConfigInstanceDraft(entry, ["instances", index]),
              ),
    };
}

export function parseConfigGlobalDraft(value: unknown): ConfigGlobalDraft {
    const record = readRecord(value, []);
    assertKnownKeys(record, GLOBAL_KEYS, []);
    return parseGlobalSections(record);
}

function parseGlobalSections(record: Record<string, unknown>): ConfigGlobalDraft {
    return {
        control: record.control === undefined ? undefined : parseControlSection(record.control, ["control"], "draft"),
        mcp: record.mcp === undefined ? undefined : parseGlobalMcpSection(record.mcp, ["mcp"], "draft"),
        network: record.network === undefined ? undefined : parseGlobalNetworkDraft(record.network, ["network"]),
        web: record.web === undefined ? undefined : parseGlobalWebDraft(record.web, ["web"]),
    };
}

export function parseConfigInstanceDraft(value: unknown, path: Path = []): ConfigInstanceDraft {
    return parseInstanceSection(value, path, "draft");
}

export function parseConfigInstancePatch(value: unknown, path: Path = []): ConfigInstancePatch {
    return parseInstanceSection(value, path, "patch");
}

function parseInstanceSection(value: unknown, path: Path, mode: "draft"): ConfigInstanceDraft;
function parseInstanceSection(value: unknown, path: Path, mode: "patch"): ConfigInstancePatch;
function parseInstanceSection(value: unknown, path: Path, mode: ParseMode): ConfigInstanceDraft | ConfigInstancePatch {
    const record = readRecord(value, path);
    assertKnownKeys(record, mode === "draft" ? INSTANCE_KEYS : INSTANCE_PATCH_KEYS, path);

    const common = {
        approvalPolicy: parseField(record.approvalPolicy, [...path, "approvalPolicy"], parseApprovalPolicy, mode),
        alerts: parseField(record.alerts, [...path, "alerts"], parseAlerts, mode),
        container: parseField(record.container, [...path, "container"], parseContainerDraft, mode),
        description: parseField(record.description, [...path, "description"], readRequiredTrimmedString, mode),
        dockerBinary: parseField(record.dockerBinary, [...path, "dockerBinary"], readRequiredTrimmedString, mode),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        env: parseField(record.env, [...path, "env"], readStringRecord, mode),
        extensions: parseField(record.extensions, [...path, "extensions"], (v, p) => parseInstanceExtensions(v, p, mode), mode),
        logs: parseField(record.logs, [...path, "logs"], parseLogs, mode),
        mcp: record.mcp === undefined ? undefined : parseInstanceMcp(record.mcp, [...path, "mcp"], mode),
        podmanBinary: parseField(record.podmanBinary, [...path, "podmanBinary"], readRequiredTrimmedString, mode),
        security: record.security === undefined ? undefined : parseSecurity(record.security, [...path, "security"], mode),
        ssh: parseField(record.ssh, [...path, "ssh"], parseSshDraft, mode),
        tags: parseField(record.tags, [...path, "tags"], readStringArray, mode),
        tools: parseField(record.tools, [...path, "tools"], parseTools, mode),
        workspace: record.workspace === undefined ? undefined : parseWorkspaceDraft(record.workspace, [...path, "workspace"]),
    };

    if (mode === "patch") {
        return {
            ...common,
            ...(record.execution === undefined
                ? {}
                : { execution: readNullable(record.execution, (entry) => parseExecution(entry, [...path, "execution"])) }),
            provider: record.provider === undefined ? undefined : readEnum(record.provider, [...path, "provider"], PROVIDER_KINDS),
        } as ConfigInstancePatch;
    }

    return {
        ...common,
        createdAt: readOptionalTrimmedString(record.createdAt, [...path, "createdAt"]),
        execution: record.execution === undefined ? undefined : parseExecution(record.execution, [...path, "execution"]),
        id: readOptionalTrimmedString(record.id, [...path, "id"])?.toLowerCase(),
        name: readRequiredTrimmedString(record.name, [...path, "name"]),
        provider: readEnum(record.provider, [...path, "provider"], PROVIDER_KINDS),
        reverseInviteReservation: readOptionalTrimmedString(record.reverseInviteReservation, [...path, "reverseInviteReservation"]),
    } as ConfigInstanceDraft;
}

export function parseConfigMcpPatch(value: unknown, path: Path = []): ConfigMcpPatch {
    return parseGlobalMcpSection(value, path, "patch");
}

export function parseConfigWebPatch(value: unknown, path: Path = []): ConfigWebPatch {
    return parseGlobalWebDraft(value, path);
}

export function parseConfigUpdateInstanceRequest(value: unknown): ConfigUpdateInstanceRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["instanceName", "patch"], []);
    return {
        instanceName: readRequiredTrimmedString(record.instanceName, ["instanceName"]),
        patch: parseConfigInstancePatch(record.patch, ["patch"]),
    };
}

export function parseConfigUpdateMcpRequest(value: unknown): ConfigUpdateMcpRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["patch"], []);
    return { patch: parseConfigMcpPatch(record.patch, ["patch"]) };
}

export function parseConfigUpdateWebRequest(value: unknown): ConfigUpdateWebRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["patch"], []);
    return { patch: parseConfigWebPatch(record.patch, ["patch"]) };
}

export function parseConfigControlPatch(value: unknown, path: Path = []): ConfigControlPatch {
    return parseControlSection(value, path, "patch");
}

export function parseConfigBatchUpdateRequest(value: unknown): ConfigBatchUpdateRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["control", "instance", "mcp", "web"], []);
    return {
        ...(record.control === undefined ? {} : { control: parseConfigControlPatch(record.control, ["control"]) }),
        instance: record.instance === undefined ? undefined : parseConfigUpdateInstanceRequest(record.instance),
        mcp: record.mcp === undefined ? undefined : parseConfigMcpPatch(record.mcp, ["mcp"]),
        web: record.web === undefined ? undefined : parseConfigWebPatch(record.web, ["web"]),
    };
}

export function parseConfigInstanceTargetRequest(value: unknown): ConfigInstanceTargetRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["instanceName"], []);
    return { instanceName: readRequiredTrimmedString(record.instanceName, ["instanceName"]) };
}

function parseControlSection(value: unknown, path: Path, mode: "draft"): NonNullable<ConfigGlobalDraft["control"]>;
function parseControlSection(value: unknown, path: Path, mode: "patch"): ConfigControlPatch;
function parseControlSection(value: unknown, path: Path, mode: ParseMode): NonNullable<ConfigGlobalDraft["control"]> | ConfigControlPatch {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["artifactDirectTransfer", "defaultInstance", "logLevel"], path);
    const base = {
        artifactDirectTransfer: readOptionalBoolean(record.artifactDirectTransfer, [...path, "artifactDirectTransfer"]),
        logLevel: readOptionalTrimmedString(record.logLevel, [...path, "logLevel"]),
    };
    if (mode === "draft") {
        return { ...base, defaultInstance: readOptionalTrimmedString(record.defaultInstance, [...path, "defaultInstance"]) };
    }
    return {
        ...base,
        ...(record.defaultInstance === undefined
            ? {}
            : { defaultInstance: readNullable(record.defaultInstance, (e) => readRequiredTrimmedString(e, [...path, "defaultInstance"])) }),
    };
}

function parseGlobalNetworkDraft(value: unknown, path: Path): NonNullable<ConfigGlobalDraft["network"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "advertisePorts", "direct", "excludeInterfaces", "iceCandidates", "includeInterfaces",
            "listenHost", "listenPort", "mode", "publicBaseUrl", "stunServers", "udpPortMax", "udpPortMin",
        ],
        path,
    );
    const rawMode = readOptionalTrimmedString(record.mode, [...path, "mode"]);
    if (rawMode !== undefined && rawMode !== "legacy" && rawMode !== "unified") {
        parseError([...path, "mode"], "config.network.mode", 'must be "legacy" or "unified"');
    }
    const optStrings = (key: string) =>
        record[key] === undefined ? undefined : readStringArray(record[key], [...path, key]);
    return {
        advertisePorts: optStrings("advertisePorts"),
        direct: readOptionalBoolean(record.direct, [...path, "direct"]),
        excludeInterfaces: optStrings("excludeInterfaces"),
        iceCandidates: optStrings("iceCandidates"),
        includeInterfaces: optStrings("includeInterfaces"),
        listenHost: readOptionalTrimmedString(record.listenHost, [...path, "listenHost"]),
        listenPort: readOptionalInteger(record.listenPort, [...path, "listenPort"]),
        mode: rawMode,
        publicBaseUrl: record.publicBaseUrl === null ? null : readOptionalTrimmedString(record.publicBaseUrl, [...path, "publicBaseUrl"]),
        stunServers: optStrings("stunServers"),
        udpPortMax: record.udpPortMax === null ? null : readOptionalInteger(record.udpPortMax, [...path, "udpPortMax"]),
        udpPortMin: record.udpPortMin === null ? null : readOptionalInteger(record.udpPortMin, [...path, "udpPortMin"]),
    };
}

function parseGlobalWebDraft(value: unknown, path: Path): NonNullable<ConfigGlobalDraft["web"]> {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["auth", "enabled", "listenHost", "listenPort", "oauth2", "publicBaseUrl", "token"], path);
    return {
        ...parseFlatAuth(record, path),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        listenHost: readOptionalTrimmedString(record.listenHost, [...path, "listenHost"]),
        listenPort: readOptionalInteger(record.listenPort, [...path, "listenPort"]),
        publicBaseUrl: readNullable(record.publicBaseUrl, (entry) => readRequiredTrimmedString(entry, [...path, "publicBaseUrl"])),
    };
}

function parseFlatAuth(
    record: Record<string, unknown>,
    path: Path,
): Pick<NonNullable<ConfigGlobalDraft["web"]>, "auth" | "oauth2" | "token"> {
    const auth = record.auth === undefined
        ? undefined
        : readEnum(record.auth, [...path, "auth"], ["none", "oauth2", "token"]);
    if (auth === "none") {
        if (record.oauth2 !== undefined || record.token !== undefined) {
            parseError([...path, "auth"], "config.auth.unexpectedParameters", "must not configure oauth2 or token when auth=none");
        }
        return { auth };
    }
    if (auth === "token") {
        if (record.oauth2 !== undefined) parseError([...path, "oauth2"], "config.auth.unexpectedOauth2", "must be omitted when auth=token");
        if (record.token === undefined) parseError([...path, "token"], "config.auth.tokenRequired", "is required when auth=token");
        return { auth, token: readRequiredTrimmedString(record.token, [...path, "token"]) };
    }
    if (auth === "oauth2") {
        if (record.token !== undefined) parseError([...path, "token"], "config.auth.unexpectedToken", "must be omitted when auth=oauth2");
        if (record.oauth2 === undefined) parseError([...path, "oauth2"], "config.auth.oauth2Required", "is required when auth=oauth2");
        return { auth, oauth2: parseOAuth2Draft(record.oauth2, [...path, "oauth2"]) };
    }
    if (record.oauth2 !== undefined || record.token !== undefined) {
        parseError([...path, "auth"], "config.auth.authRequired", "is required when configuring oauth2 or token");
    }
    return {};
}

function parseOAuth2Draft(value: unknown, path: Path): ConfigWebOAuth2Draft {
    const oauth2 = readRecord(value, path);
    assertKnownKeys(oauth2, ["documentationUrl", "requiredScopes", "resourceName"], path);
    return {
        documentationUrl: readOptionalTrimmedString(oauth2.documentationUrl, [...path, "documentationUrl"]),
        requiredScopes: oauth2.requiredScopes === undefined ? undefined : readStringArray(oauth2.requiredScopes, [...path, "requiredScopes"]),
        resourceName: readRequiredTrimmedString(oauth2.resourceName, [...path, "resourceName"]),
    };
}

function parseGlobalMcpSection(value: unknown, path: Path, mode: "draft"): NonNullable<ConfigGlobalDraft["mcp"]>;
function parseGlobalMcpSection(value: unknown, path: Path, mode: "patch"): ConfigMcpPatch;
function parseGlobalMcpSection(value: unknown, path: Path, mode: ParseMode): NonNullable<ConfigGlobalDraft["mcp"]> | ConfigMcpPatch {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["additionalBaseUrls", "enabled", "listenHost", "listenPort", "modelOutput", "oauth2", "publicBaseUrl"],
        path,
    );
    const common = {
        ...(record.additionalBaseUrls === undefined
            ? {}
            : { additionalBaseUrls: readNullable(record.additionalBaseUrls, (e) => readStringArray(e, [...path, "additionalBaseUrls"])) }),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        listenHost: readOptionalTrimmedString(record.listenHost, [...path, "listenHost"]),
        listenPort: readOptionalInteger(record.listenPort, [...path, "listenPort"]),
        publicBaseUrl: readNullable(record.publicBaseUrl, (entry) => readRequiredTrimmedString(entry, [...path, "publicBaseUrl"])),
    };
    if (mode === "patch") {
        return {
            ...common,
            ...(record.modelOutput === undefined
                ? {}
                : { modelOutput: readNullable(record.modelOutput, (e) => parseMcpModelOutput(e, [...path, "modelOutput"])) }),
            ...(record.oauth2 === undefined
                ? {}
                : { oauth2: parseGlobalMcpOAuth2Draft(record.oauth2, [...path, "oauth2"]) }),
        };
    }
    return {
        ...common,
        modelOutput: record.modelOutput === undefined ? undefined : parseMcpModelOutput(record.modelOutput, [...path, "modelOutput"]),
        oauth2: record.oauth2 === undefined ? undefined : parseGlobalMcpOAuth2Draft(record.oauth2, [...path, "oauth2"]),
    };
}

function parseMcpModelOutput(value: unknown, path: Path): ControlMcpModelOutputBudget {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["defaultTokens", "maxTokens", "byTool"], path);
    const byToolPath = [...path, "byTool"];
    const byTool = record.byTool === undefined
        ? undefined
        : Object.fromEntries(
              Object.entries(readRecord(record.byTool, byToolPath)).map(([name, tokens]) => [
                  name,
                  readRequiredInteger(tokens, [...byToolPath, name]),
              ]),
          );
    return {
        defaultTokens: readOptionalInteger(record.defaultTokens, [...path, "defaultTokens"]),
        maxTokens: readOptionalInteger(record.maxTokens, [...path, "maxTokens"]),
        ...(byTool === undefined ? {} : { byTool }),
    };
}

function parseGlobalMcpOAuth2Draft(value: unknown, path: Path): ConfigGlobalMcpOAuth2Draft {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["approval", "token"], path);
    const approval = record.approval === undefined ? undefined : readEnum(record.approval, [...path, "approval"], ["token", "tui"]);
    const token = readOptionalTrimmedString(record.token, [...path, "token"]);
    if (approval === "tui" && token !== undefined) {
        parseError([...path, "token"], "config.oauth2.approvalTokenUnexpected", "must be omitted when approval=tui");
    }
    return { approval, token };
}

export function parseMcpAuthDraft(value: unknown, path: Path = []): ConfigMcpAuthDraft {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["mode", "oauth2", "token"], path);
    const mode = readEnum(record.mode, [...path, "mode"], ["none", "oauth2", "token"]);
    if (mode === "none") {
        if (record.oauth2 !== undefined) parseError([...path, "oauth2"], "config.auth.unexpectedOauth2", "must be omitted when mode=none");
        if (record.token !== undefined) parseError([...path, "token"], "config.auth.unexpectedToken", "must be omitted when mode=none");
        return { mode };
    }
    if (mode === "token") {
        if (record.oauth2 !== undefined) parseError([...path, "oauth2"], "config.auth.unexpectedOauth2", "must be omitted when mode=token");
        if (record.token === undefined) parseError([...path, "token"], "config.auth.tokenRequired", "is required when mode=token");
        return { mode, token: readRequiredTrimmedString(record.token, [...path, "token"]) };
    }
    if (record.token !== undefined) parseError([...path, "token"], "config.auth.unexpectedToken", "must be omitted when mode=oauth2");
    if (record.oauth2 === undefined) parseError([...path, "oauth2"], "config.auth.oauth2Required", "is required when mode=oauth2");
    return { mode, oauth2: parseOAuth2Draft(record.oauth2, [...path, "oauth2"]) };
}

function parseInstanceMcp(value: unknown, path: Path, mode: ParseMode) {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["auth", "enabled", "oauth2", "path", "token"], path);
    return {
        ...parseFlatAuth(record, path),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        path: parseField(record.path, [...path, "path"], readRequiredTrimmedString, mode),
    };
}

function parseInstanceExtensions(
    value: unknown,
    path: Path,
    mode: ParseMode,
): Record<string, { enabled?: boolean } | null> {
    const record = readRecord(value, path);
    const parsed: Record<string, { enabled?: boolean } | null> = {};
    for (const [extensionId, rawEntry] of Object.entries(record)) {
        const entryPath = [...path, extensionId];
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(extensionId)) {
            parseError(entryPath, "config.extensions.idInvalid", `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`);
        }
        if (mode === "patch" && rawEntry === null) {
            parsed[extensionId] = null;
            continue;
        }
        const entry = readRecord(rawEntry, entryPath);
        assertKnownKeys(entry, ["enabled"], entryPath);
        const enabled = readOptionalBoolean(entry.enabled, [...entryPath, "enabled"]);
        parsed[extensionId] = enabled === undefined ? {} : { enabled };
    }
    return parsed;
}

function parseWorkspaceDraft(value: unknown, path: Path): NonNullable<ConfigInstanceDraft["workspace"]> {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["enabled", "inlineToolCalls"], path);
    return {
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        inlineToolCalls: readOptionalBoolean(record.inlineToolCalls, [...path, "inlineToolCalls"]),
    };
}

const MANAGED_CONTAINER_KEYS = ["containerName", "env", "mode", "mounts", "network", "user"] as const;

function parseContainerDraft(value: unknown, path: Path): InstanceContainerDraft {
    const record = readRecord(value, path);
    const mode = readEnum(
        record.mode,
        [...path, "mode"],
        ["preset", "dockerfile", "compose", "existingImage", "existingStoppedContainer"],
    );

    switch (mode) {
        case "preset":
            assertKnownKeys(record, [...MANAGED_CONTAINER_KEYS, "image", "preset"], path);
            return {
                ...parseManagedContainer(record, path),
                image: readOptionalTrimmedString(record.image, [...path, "image"]),
                mode,
                preset: readRequiredTrimmedString(record.preset, [...path, "preset"]),
            };
        case "dockerfile": {
            assertKnownKeys(record, [...MANAGED_CONTAINER_KEYS, "build"], path);
            const buildPath = [...path, "build"];
            const build = readRecord(record.build, buildPath);
            assertKnownKeys(build, ["context", "dockerfile", "tag"], buildPath);
            return {
                ...parseManagedContainer(record, path),
                build: {
                    context: readRequiredTrimmedString(build.context, [...buildPath, "context"]),
                    dockerfile: readOptionalTrimmedString(build.dockerfile, [...buildPath, "dockerfile"]),
                    tag: readOptionalTrimmedString(build.tag, [...buildPath, "tag"]),
                },
                mode,
            };
        }
        case "compose": {
            assertKnownKeys(record, ["compose", "mode"], path);
            const composePath = [...path, "compose"];
            const compose = readRecord(record.compose, composePath);
            assertKnownKeys(compose, ["file", "projectName", "service"], composePath);
            return {
                compose: {
                    file: readRequiredTrimmedString(compose.file, [...composePath, "file"]),
                    projectName: readOptionalTrimmedString(compose.projectName, [...composePath, "projectName"]),
                    service: readRequiredTrimmedString(compose.service, [...composePath, "service"]),
                },
                mode,
            };
        }
        case "existingImage":
            assertKnownKeys(record, [...MANAGED_CONTAINER_KEYS, "image"], path);
            return {
                ...parseManagedContainer(record, path),
                image: readRequiredTrimmedString(record.image, [...path, "image"]),
                mode,
            };
        case "existingStoppedContainer":
            assertKnownKeys(record, ["adoptLifecycle", "containerName", "mode"], path);
            return {
                adoptLifecycle: readOptionalBoolean(record.adoptLifecycle, [...path, "adoptLifecycle"]),
                containerName: readRequiredTrimmedString(record.containerName, [...path, "containerName"]),
                mode,
            };
    }
}

function parseManagedContainer(record: Record<string, unknown>, path: Path) {
    return {
        containerName: readOptionalTrimmedString(record.containerName, [...path, "containerName"]),
        env: readOptionalStringRecord(record.env, [...path, "env"]),
        mounts: record.mounts === undefined
            ? undefined
            : readArray(record.mounts, [...path, "mounts"]).map((entry, index) => {
                  const mountPath = [...path, "mounts", index];
                  const mount = readRecord(entry, mountPath);
                  assertKnownKeys(mount, ["mode", "selinux", "source", "target"], mountPath);
                  return {
                      mode: readEnum(mount.mode, [...mountPath, "mode"], ["ro", "rw"]),
                      selinux: mount.selinux === undefined
                          ? undefined
                          : readEnum(mount.selinux, [...mountPath, "selinux"], ["private", "shared"]),
                      source: readRequiredTrimmedString(mount.source, [...mountPath, "source"]),
                      target: readRequiredTrimmedString(mount.target, [...mountPath, "target"]),
                  };
              }),
        network: readOptionalTrimmedString(record.network, [...path, "network"]),
        user: readOptionalTrimmedString(record.user, [...path, "user"]),
    };
}

function parseApprovalPolicy(value: unknown, path: Path): ApprovalPolicy {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["mode", "rules"], path);
    return {
        mode: readEnum<ApprovalPolicyMode>(record.mode, [...path, "mode"], ["disabled", "allow", "ask", "deny"]),
        rules: record.rules === undefined
            ? undefined
            : readArray(record.rules, [...path, "rules"]).map((entry, index) => {
                  const rulePath = [...path, "rules", index];
                  const rule = readRecord(entry, rulePath);
                  assertKnownKeys(rule, ["decision", "match", "source", "toolName"], rulePath);
                  return {
                      decision: readEnum<ApprovalPolicyDecision>(rule.decision, [...rulePath, "decision"], ["allow", "ask", "deny"]),
                      match: readEnum(rule.match, [...rulePath, "match"], ["exact"]),
                      source: readEnum<ApprovalPolicySourceScope>(rule.source, [...rulePath, "source"], ["all", "cli", "tui", "mcp"]),
                      toolName: readOptionalTrimmedString(rule.toolName, [...rulePath, "toolName"]),
                  };
              }),
    };
}

function parseLogs(value: unknown, path: Path): ControlInstanceLogsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["eventBufferSize", "maxBytes", "retentionDays"], path);
    return {
        eventBufferSize: readOptionalInteger(record.eventBufferSize, [...path, "eventBufferSize"]),
        maxBytes: readOptionalInteger(record.maxBytes, [...path, "maxBytes"]),
        retentionDays: readOptionalInteger(record.retentionDays, [...path, "retentionDays"]),
    };
}

function parseAlerts(value: unknown, path: Path): ControlInstanceAlertsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["intervalMs", "maxUncommittedChanges", "scripts", "workerMemoryBytes"], path);
    return {
        intervalMs: readOptionalInteger(record.intervalMs, [...path, "intervalMs"]),
        maxUncommittedChanges: readOptionalInteger(record.maxUncommittedChanges, [...path, "maxUncommittedChanges"]),
        scripts: record.scripts === undefined
            ? undefined
            : readArray(record.scripts, [...path, "scripts"]).map((entry, index) => {
                  const scriptPath = [...path, "scripts", index];
                  const script = readRecord(entry, scriptPath);
                  assertKnownKeys(script, ["command", "id", "timeoutMs"], scriptPath);
                  return {
                      command: readStringArray(script.command, [...scriptPath, "command"]),
                      id: readRequiredTrimmedString(script.id, [...scriptPath, "id"]),
                      timeoutMs: readOptionalInteger(script.timeoutMs, [...scriptPath, "timeoutMs"]),
                  };
              }),
        workerMemoryBytes: readOptionalInteger(record.workerMemoryBytes, [...path, "workerMemoryBytes"]),
    };
}

function parseSecurity(value: unknown, path: Path, mode: ParseMode) {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["control", "mode", "remote"], path);
    return {
        ...(record.control === undefined
            ? {}
            : { control: parseField(record.control, [...path, "control"], (v, p) => parseSecurityControl(v, p, mode), mode) }),
        mode: record.mode === undefined
            ? undefined
            : readEnum<ControlSecurityMode>(record.mode, [...path, "mode"], ["disabled", "workspace"]),
        ...(record.remote === undefined
            ? {}
            : { remote: parseSecurityRemoteInput(record.remote, [...path, "remote"], false) }),
    };
}

function parseSecurityControl(
    value: unknown,
    path: Path,
    mode: ParseMode,
): ControlInstanceSecurityControlDraft | { instances?: ControlSecurityControlInstancesInput | null } {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["instances"], path);
    return {
        ...(record.instances === undefined
            ? {}
            : {
                  instances: parseField(
                      record.instances,
                      [...path, "instances"],
                      (v, p) => parseSecurityControlInstancesInput(v, p, false),
                      mode,
                  ),
              }),
    };
}

function parseSecurityControlInstancesInput(
    value: unknown,
    path: Path,
    strict = false,
): ControlSecurityControlInstancesInput {
    const allowedList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
    const topMsg = strict
        ? `must be exact "*" or an array of [${allowedList}]`
        : `must be "*" or an array of [${allowedList}]`;
    if (typeof value === "string") {
        if ((strict ? value : value.trim()) === "*") return "*";
        parseError(path, "config.security.controlInstancesInvalid", topMsg);
    }
    if (!Array.isArray(value)) parseError(path, "config.security.controlInstancesInvalid", topMsg);

    const result: ControlInstanceAdminOperation[] = [];
    for (const [index, entry] of value.entries()) {
        const entryPath = [...path, index];
        if (strict) {
            if (typeof entry !== "string" || entry !== entry.trim() || !isControlInstanceAdminOperation(entry)) {
                parseError(entryPath, "config.security.controlInstancesInvalid", `must be an exact operation name in [${allowedList}]`);
            }
            result.push(entry);
            continue;
        }
        const trimmed = readRequiredTrimmedString(entry, entryPath);
        if (trimmed === "*") return "*";
        if (!isControlInstanceAdminOperation(trimmed)) {
            parseError(entryPath, "config.security.controlInstancesInvalid", `must be one of ${allowedList}`);
        }
        result.push(trimmed);
    }
    return result;
}

export interface ParsedDelegatedInstanceSecurity {
    readonly controlInstances?: ControlSecurityControlInstancesInput;
    readonly remote?: readonly string[];
}

export function parseDelegatedInstanceSecurity(
    rawSecurity: unknown,
    path: Path = ["security"],
): ParsedDelegatedInstanceSecurity {
    if (rawSecurity === undefined) return {};
    const record = readRecord(rawSecurity, path);
    const remote = record.remote === undefined
        ? undefined
        : parseSecurityRemoteInput(record.remote, [...path, "remote"], true);
    let controlInstances: ControlSecurityControlInstancesInput | undefined;
    if (record.control !== undefined) {
        const controlPath = [...path, "control"];
        const controlRecord = readRecord(record.control, controlPath);
        assertKnownKeys(controlRecord, ["instances"], controlPath);
        if (controlRecord.instances !== undefined) {
            controlInstances = parseSecurityControlInstancesInput(
                controlRecord.instances,
                [...controlPath, "instances"],
                true,
            );
        }
    }
    return {
        ...(controlInstances === undefined ? {} : { controlInstances }),
        ...(remote === undefined ? {} : { remote }),
    };
}

function parseSecurityRemoteInput(value: unknown, path: Path, strict: true): readonly string[];
function parseSecurityRemoteInput(value: unknown, path: Path, strict?: false): ControlSecurityRemoteInput;
function parseSecurityRemoteInput(
    value: unknown,
    path: Path,
    strict = false,
): ControlSecurityRemoteInput | readonly string[] {
    const topMsg = strict
        ? 'must be exact "*" or an array of trimmed instance names'
        : 'must be "*" or an array of instance names';
    if (typeof value === "string") {
        if ((strict ? value : value.trim()) === "*") return strict ? ["*"] : "*";
        parseError(path, "config.security.remoteInvalid", topMsg);
    }
    if (!Array.isArray(value)) parseError(path, "config.security.remoteInvalid", topMsg);
    if (!strict) {
        return value.map((entry, index) => readRequiredTrimmedString(entry, [...path, index]));
    }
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

function parseSshDraft(value: unknown, path: Path): { command?: string } {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["command"], path);
    return { command: readOptionalOpaqueString(record.command, [...path, "command"]) };
}

function parseTools(value: unknown, path: Path): ControlInstanceToolsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["scheduler"], path);
    return {
        scheduler: record.scheduler === undefined ? undefined : parseScheduler(record.scheduler, [...path, "scheduler"]),
    };
}

function parseScheduler(value: unknown, path: Path): ControlToolSchedulerConfig {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["byTool", "maxRunning", "maxRunningPerSession", "queueDepth", "queueDepthPerSession", "queueTimeoutMs"],
        path,
    );

    let byTool: Record<string, { maxRunning?: number; queueDepth?: number }> | undefined;
    if (record.byTool !== undefined) {
        const rawByTool = readRecord(record.byTool, [...path, "byTool"]);
        byTool = Object.fromEntries(
            Object.entries(rawByTool).map(([toolName, entry]) => {
                const toolPath = [...path, "byTool", toolName];
                if (toolName.trim().length === 0) parseError(toolPath, "config.scheduler.toolName", "must not be empty");
                const tool = readRecord(entry, toolPath);
                assertKnownKeys(tool, ["maxRunning", "queueDepth"], toolPath);
                return [
                    toolName,
                    {
                        maxRunning: readOptionalInteger(tool.maxRunning, [...toolPath, "maxRunning"]),
                        queueDepth: readOptionalInteger(tool.queueDepth, [...toolPath, "queueDepth"]),
                    },
                ];
            }),
        );
    }

    return {
        byTool,
        maxRunning: readOptionalInteger(record.maxRunning, [...path, "maxRunning"]),
        maxRunningPerSession: readOptionalInteger(record.maxRunningPerSession, [...path, "maxRunningPerSession"]),
        queueDepth: readOptionalInteger(record.queueDepth, [...path, "queueDepth"]),
        queueDepthPerSession: readOptionalInteger(record.queueDepthPerSession, [...path, "queueDepthPerSession"]),
        queueTimeoutMs: readOptionalInteger(record.queueTimeoutMs, [...path, "queueTimeoutMs"]),
    };
}

function parseExecution(value: unknown, path: Path) {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["environment", "sandbox"], path);
    const parseStage = (raw: unknown, itemPath: Path, withOrder: boolean) => {
        const item = readRecord(raw, itemPath);
        assertKnownKeys(item, withOrder ? ["order", "name", "content", "phase"] : ["name", "content", "phase"], itemPath);
        return {
            ...(withOrder ? { order: readRequiredInteger(item.order, [...itemPath, "order"]) } : {}),
            name: readRequiredTrimmedString(item.name, [...itemPath, "name"]),
            content: readJsonValue(item.content, [...itemPath, "content"]),
            ...(item.phase === undefined ? {} : { phase: readEnum(item.phase, [...itemPath, "phase"], ["daemon", "process"]) }),
        };
    };
    const environment = record.environment === undefined
        ? undefined
        : readArray(record.environment, [...path, "environment"]).map((entry, index) =>
              parseStage(entry, [...path, "environment", index], true) as {
                  order: number; name: string; content: JsonValue; phase?: "daemon" | "process";
              },
          );
    const sandbox = record.sandbox === undefined
        ? undefined
        : parseStage(record.sandbox, [...path, "sandbox"], false) as {
              name: string; content: JsonValue; phase?: "daemon" | "process";
          };
    return { environment, sandbox };
}

function readRecord(value: unknown, path: Path): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        parseError(path, "config.type.object", "must be an object");
    }
    return value as Record<string, unknown>;
}

function readJsonValue(value: unknown, path: Path): JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map((entry, index) => readJsonValue(entry, [...path, index]));
    if (typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, readJsonValue(entry, [...path, key])]),
        );
    }
    parseError(path, "config.type.json", "must be JSON data");
}

function readRequiredInteger(value: unknown, path: Path): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        parseError(path, "config.type.integer", "must be an integer");
    }
    return value;
}

function readOptionalInteger(value: unknown, path: Path): number | undefined {
    return value === undefined ? undefined : readRequiredInteger(value, path);
}

function readArray(value: unknown, path: Path): unknown[] {
    if (!Array.isArray(value)) parseError(path, "config.type.array", "must be an array");
    return value;
}

function readRequiredTrimmedString(value: unknown, path: Path): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        parseError(path, "config.type.nonEmptyString", "must be a non-empty string");
    }
    return value.trim();
}

function readOptionalTrimmedString(value: unknown, path: Path): string | undefined {
    return value === undefined ? undefined : readRequiredTrimmedString(value, path);
}

function readOptionalOpaqueString(value: unknown, path: Path): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim().length === 0) {
        parseError(path, "config.type.nonEmptyString", "must be a non-empty string");
    }
    return value;
}

function readOptionalBoolean(value: unknown, path: Path): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") parseError(path, "config.type.boolean", "must be a boolean");
    return value;
}

function readStringArray(value: unknown, path: Path): string[] {
    return readArray(value, path).map((entry, index) => readRequiredTrimmedString(entry, [...path, index]));
}

function readStringRecord(value: unknown, path: Path): Record<string, string> {
    const record = readRecord(value, path);
    return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => {
            if (typeof entry !== "string") parseError([...path, key], "config.type.string", "must be a string");
            return [key, entry];
        }),
    );
}

function readOptionalStringRecord(value: unknown, path: Path): Record<string, string> | undefined {
    return value === undefined ? undefined : readStringRecord(value, path);
}

function readEnum<T extends string>(value: unknown, path: Path, values: readonly T[]): T {
    const normalized = readRequiredTrimmedString(value, path);
    if ((values as readonly string[]).includes(normalized)) return normalized as T;
    parseError(path, "config.enum.invalid", `must be one of ${values.join(", ")}`);
}

function readNullable<T>(value: unknown, parse: (value: unknown) => T): T | null | undefined {
    return value === undefined ? undefined : value === null ? null : parse(value);
}

function parseField<T>(
    value: unknown,
    path: Path,
    parse: (entry: unknown, path: Path) => T,
    mode: ParseMode,
): T | null | undefined {
    if (value === undefined) return undefined;
    if (value === null && mode === "patch") return null;
    return parse(value, path);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: readonly string[], path: Path): void {
    const allowedKeys = new Set(allowed);
    const unknown = Object.keys(record).find((key) => !allowedKeys.has(key));
    if (unknown !== undefined) parseError([...path, unknown], "config.field.unknown", "is not supported");
}
