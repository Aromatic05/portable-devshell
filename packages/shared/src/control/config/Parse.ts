import type {
    ApprovalPolicy,
    ApprovalPolicyDecision,
    ApprovalPolicyMode,
    ApprovalPolicySourceScope,
} from "./Policy.js";
import { configInputError, type ConfigPathSegment } from "./Error.js";
import type { InstanceContainerDraft } from "./Model.js";
import type {
    ConfigBatchUpdateRequest,
    ConfigControlPatch,
    ConfigDraft,
    ConfigGlobalDraft,
    ConfigGlobalMcpOAuth2Draft,
    ControlMcpModelOutputBudget,
    ConfigInstanceDraft,
    ConfigInstancePatch,
    ConfigInstanceTargetRequest,
    ConfigMcpAuthDraft,
    ConfigMcpPatch,
    ConfigUpdateInstanceRequest,
    ConfigUpdateMcpRequest,
    ConfigUpdateWebRequest,
    ConfigWebOAuth2Draft,
    ConfigWebPatch,
} from "./Model.js";
import type { JsonValue } from "../../types/Json.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    INSTANCE_EXTENSION_ID_PATTERN,
    isControlInstanceAdminOperation,
    resolveRemoteInstanceAcl,
    type ControlInstanceAdminOperation,
    type ControlInstanceAlertsConfig,
    type ControlInstanceLogsConfig,
    type ControlInstanceSecurityControlDraft,
    type ControlInstanceToolsConfig,
    type ControlProviderKind,
    type ControlSecurityControlInstancesInput,
    type ControlSecurityMode,
    type ControlSecurityRemoteInput,
    type ControlToolSchedulerConfig,
} from "./Model.js";

const instanceKeys = [
    "approvalPolicy",
    "alerts",
    "container",
    "createdAt",
    "description",
    "dockerBinary",
    "enabled",
    "env",
    "execution",
    "extensions",
    "id",
    "logs",
    "mcp",
    "name",
    "podmanBinary",
    "provider",
    "reverseInviteReservation",
    "security",
    "ssh",
    "tags",
    "tools",
    "workspace",
] as const;

const instancePatchKeys = instanceKeys.filter((key) => key !== "id" && key !== "name" && key !== "createdAt" && key !== "reverseInviteReservation");

export function parseConfigDraft(value: unknown): ConfigDraft {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["control", "instances", "mcp", "network", "web"], []);

    return {
        control:
            record.control === undefined
                ? undefined
                : parseControlDraft(record.control, ["control"]),
        instances:
            record.instances === undefined
                ? undefined
                : readArray(record.instances, ["instances"]).map(
                      (entry, index) =>
                          parseConfigInstanceDraft(entry, ["instances", index]),
                  ),
        mcp:
            record.mcp === undefined
                ? undefined
                : parseGlobalMcpDraft(record.mcp, ["mcp"]),
        network:
            record.network === undefined
                ? undefined
                : parseGlobalNetworkDraft(record.network, ["network"]),
        web:
            record.web === undefined
                ? undefined
                : parseGlobalWebDraft(record.web, ["web"]),
    };
}

export function parseConfigGlobalDraft(value: unknown): ConfigGlobalDraft {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["control", "mcp", "network", "web"], []);

    return {
        control:
            record.control === undefined
                ? undefined
                : parseControlDraft(record.control, ["control"]),
        mcp:
            record.mcp === undefined
                ? undefined
                : parseGlobalMcpDraft(record.mcp, ["mcp"]),
        network:
            record.network === undefined
                ? undefined
                : parseGlobalNetworkDraft(record.network, ["network"]),
        web:
            record.web === undefined
                ? undefined
                : parseGlobalWebDraft(record.web, ["web"]),
    };
}

export function parseConfigInstanceDraft(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigInstanceDraft {
    const record = readRecord(value, path);
    assertKnownKeys(record, instanceKeys, path);

    return {
        approvalPolicy:
            record.approvalPolicy === undefined
                ? undefined
                : parseApprovalPolicy(record.approvalPolicy, [
                      ...path,
                      "approvalPolicy",
                  ]),
        alerts:
            record.alerts === undefined
                ? undefined
                : parseAlerts(record.alerts, [...path, "alerts"]),
        container:
            record.container === undefined
                ? undefined
                : parseContainerDraft(record.container, [...path, "container"]),
        createdAt: readOptionalTrimmedString(record.createdAt, [
            ...path,
            "createdAt",
        ]),
        description: readOptionalTrimmedString(record.description, [
            ...path,
            "description",
        ]),
        dockerBinary: readOptionalTrimmedString(record.dockerBinary, [
            ...path,
            "dockerBinary",
        ]),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        env: readOptionalStringRecord(record.env, [...path, "env"]),
        execution: record.execution === undefined ? undefined : parseExecution(record.execution, [...path, "execution"]),
        extensions:
            record.extensions === undefined
                ? undefined
                : parseInstanceExtensions(record.extensions, [
                      ...path,
                      "extensions",
                  ]),
        id: readOptionalTrimmedString(record.id, [...path, "id"])?.toLowerCase(),
        logs:
            record.logs === undefined
                ? undefined
                : parseLogs(record.logs, [...path, "logs"]),
        mcp:
            record.mcp === undefined
                ? undefined
                : parseInstanceMcpDraft(record.mcp, [...path, "mcp"]),
        name: readRequiredTrimmedString(record.name, [...path, "name"]),
        podmanBinary: readOptionalTrimmedString(record.podmanBinary, [
            ...path,
            "podmanBinary",
        ]),
        provider: readEnum(
            record.provider,
            [...path, "provider"],
            ["local", "ssh", "docker", "podman", "reverse"],
        ),
        reverseInviteReservation: readOptionalTrimmedString(record.reverseInviteReservation, [...path, "reverseInviteReservation"]),
        security:
            record.security === undefined
                ? undefined
                : parseSecurityDraft(record.security, [...path, "security"]),
        ssh:
            record.ssh === undefined
                ? undefined
                : parseSshDraft(record.ssh, [...path, "ssh"]),
        tags:
            record.tags === undefined
                ? undefined
                : readStringArray(record.tags, [...path, "tags"]),
        tools:
            record.tools === undefined
                ? undefined
                : parseTools(record.tools, [...path, "tools"]),
        workspace:
            record.workspace === undefined
                ? undefined
                : parseWorkspaceDraft(record.workspace, [...path, "workspace"]),
    };
}

export function parseConfigInstancePatch(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigInstancePatch {
    const record = readRecord(value, path);
    assertKnownKeys(record, instancePatchKeys, path);

    return {
        approvalPolicy: readNullable(record.approvalPolicy, (entry) =>
            parseApprovalPolicy(entry, [...path, "approvalPolicy"]),
        ),
        alerts: readNullable(record.alerts, (entry) =>
            parseAlerts(entry, [...path, "alerts"]),
        ),
        container: readNullable(record.container, (entry) =>
            parseContainerDraft(entry, [...path, "container"]),
        ),
        description: readNullable(record.description, (entry) =>
            readRequiredTrimmedString(entry, [...path, "description"]),
        ),
        dockerBinary: readNullable(record.dockerBinary, (entry) =>
            readRequiredTrimmedString(entry, [...path, "dockerBinary"]),
        ),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        env: readNullable(record.env, (entry) =>
            readStringRecord(entry, [...path, "env"]),
        ),
        ...(record.execution === undefined ? {} : { execution: readNullable(record.execution, (entry) => parseExecution(entry, [...path, "execution"])) }),
        extensions: readNullable(record.extensions, (entry) =>
            parseInstanceExtensionsPatch(entry, [...path, "extensions"]),
        ),
        logs: readNullable(record.logs, (entry) =>
            parseLogs(entry, [...path, "logs"]),
        ),
        mcp:
            record.mcp === undefined
                ? undefined
                : parseInstanceMcpPatch(record.mcp, [...path, "mcp"]),
        podmanBinary: readNullable(record.podmanBinary, (entry) =>
            readRequiredTrimmedString(entry, [...path, "podmanBinary"]),
        ),
        provider:
            record.provider === undefined
                ? undefined
                : readEnum<ControlProviderKind>(
                      record.provider,
                      [...path, "provider"],
                      ["local", "ssh", "docker", "podman", "reverse"],
                  ),
        security:
            record.security === undefined
                ? undefined
                : parseSecurityPatch(record.security, [...path, "security"]),
        ssh: readNullable(record.ssh, (entry) =>
            parseSshDraft(entry, [...path, "ssh"]),
        ),
        tags: readNullable(record.tags, (entry) =>
            readStringArray(entry, [...path, "tags"]),
        ),
        tools: readNullable(record.tools, (entry) =>
            parseTools(entry, [...path, "tools"]),
        ),
        workspace:
            record.workspace === undefined
                ? undefined
                : parseWorkspaceDraft(record.workspace, [...path, "workspace"]),
    };
}

export function parseConfigMcpPatch(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigMcpPatch {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "additionalBaseUrls",
            "enabled",
            "listenHost",
            "listenPort",
            "modelOutput",
            "oauth2",
            "publicBaseUrl",
        ],
        path,
    );

    return {
        ...(record.additionalBaseUrls === undefined
            ? {}
            : {
                  additionalBaseUrls: readNullable(
                      record.additionalBaseUrls,
                      (entry) =>
                          readStringArray(entry, [
                              ...path,
                              "additionalBaseUrls",
                          ]),
                  ),
              }),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        listenHost: readOptionalTrimmedString(record.listenHost, [
            ...path,
            "listenHost",
        ]),
        listenPort: readOptionalInteger(record.listenPort, [
            ...path,
            "listenPort",
        ]),
        ...(record.modelOutput === undefined ? {} : {
            modelOutput: readNullable(record.modelOutput, (entry) =>
                parseMcpModelOutput(entry, [...path, "modelOutput"]),
            ),
        }),
        ...(record.oauth2 === undefined
            ? {}
            : {
                  oauth2: parseGlobalMcpOAuth2Draft(record.oauth2, [
                      ...path,
                      "oauth2",
                  ]),
              }),
        publicBaseUrl: readNullable(record.publicBaseUrl, (entry) =>
            readRequiredTrimmedString(entry, [...path, "publicBaseUrl"]),
        ),
    };
}

export function parseConfigWebPatch(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigWebPatch {
    return parseGlobalWebDraft(value, path);
}

export function parseConfigUpdateInstanceRequest(
    value: unknown,
): ConfigUpdateInstanceRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["instanceName", "patch"], []);
    return {
        instanceName: readRequiredTrimmedString(record.instanceName, [
            "instanceName",
        ]),
        patch: parseConfigInstancePatch(record.patch, ["patch"]),
    };
}

export function parseConfigUpdateMcpRequest(
    value: unknown,
): ConfigUpdateMcpRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["patch"], []);
    return {
        patch: parseConfigMcpPatch(record.patch, ["patch"]),
    };
}

export function parseConfigUpdateWebRequest(
    value: unknown,
): ConfigUpdateWebRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["patch"], []);
    return { patch: parseConfigWebPatch(record.patch, ["patch"]) };
}

export function parseConfigControlPatch(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigControlPatch {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["artifactDirectTransfer", "defaultInstance", "logLevel"],
        path,
    );
    return {
        artifactDirectTransfer: readOptionalBoolean(
            record.artifactDirectTransfer,
            [...path, "artifactDirectTransfer"],
        ),
        ...(record.defaultInstance === undefined
            ? {}
            : {
                  defaultInstance: readNullable(record.defaultInstance, (entry) =>
                      readRequiredTrimmedString(entry, [
                          ...path,
                          "defaultInstance",
                      ]),
                  ),
              }),
        logLevel: readOptionalTrimmedString(record.logLevel, [
            ...path,
            "logLevel",
        ]),
    };
}

export function parseConfigBatchUpdateRequest(
    value: unknown,
): ConfigBatchUpdateRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["control", "instance", "mcp", "web"], []);
    return {
        ...(record.control === undefined
            ? {}
            : { control: parseConfigControlPatch(record.control, ["control"]) }),
        instance:
            record.instance === undefined
                ? undefined
                : parseConfigUpdateInstanceRequest(record.instance),
        mcp:
            record.mcp === undefined
                ? undefined
                : parseConfigMcpPatch(record.mcp, ["mcp"]),
        web:
            record.web === undefined
                ? undefined
                : parseConfigWebPatch(record.web, ["web"]),
    };
}

export function parseConfigInstanceTargetRequest(
    value: unknown,
): ConfigInstanceTargetRequest {
    const record = readRecord(value, []);
    assertKnownKeys(record, ["instanceName"], []);
    return {
        instanceName: readRequiredTrimmedString(record.instanceName, [
            "instanceName",
        ]),
    };
}

function parseControlDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigGlobalDraft["control"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["artifactDirectTransfer", "defaultInstance", "logLevel"],
        path,
    );
    return {
        artifactDirectTransfer: readOptionalBoolean(
            record.artifactDirectTransfer,
            [...path, "artifactDirectTransfer"],
        ),
        defaultInstance: readOptionalTrimmedString(record.defaultInstance, [
            ...path,
            "defaultInstance",
        ]),
        logLevel: readOptionalTrimmedString(record.logLevel, [
            ...path,
            "logLevel",
        ]),
    };
}

function parseGlobalNetworkDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigGlobalDraft["network"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "advertisePorts",
            "direct",
            "excludeInterfaces",
            "iceCandidates",
            "includeInterfaces",
            "listenHost",
            "listenPort",
            "mode",
            "publicBaseUrl",
            "stunServers",
            "udpPortMax",
            "udpPortMin",
        ],
        path,
    );
    const rawMode = readOptionalTrimmedString(record.mode, [...path, "mode"]);
    if (rawMode !== undefined && rawMode !== "legacy" && rawMode !== "unified") {
        throw configInputError(
            "parse",
            [...path, "mode"],
            "config.network.mode",
            'must be "legacy" or "unified"',
        );
    }
    return {
        advertisePorts:
            record.advertisePorts === undefined
                ? undefined
                : readStringArray(record.advertisePorts, [
                      ...path,
                      "advertisePorts",
                  ]),
        direct: readOptionalBoolean(record.direct, [...path, "direct"]),
        excludeInterfaces:
            record.excludeInterfaces === undefined
                ? undefined
                : readStringArray(record.excludeInterfaces, [
                      ...path,
                      "excludeInterfaces",
                  ]),
        iceCandidates:
            record.iceCandidates === undefined
                ? undefined
                : readStringArray(record.iceCandidates, [
                      ...path,
                      "iceCandidates",
                  ]),
        includeInterfaces:
            record.includeInterfaces === undefined
                ? undefined
                : readStringArray(record.includeInterfaces, [
                      ...path,
                      "includeInterfaces",
                  ]),
        listenHost: readOptionalTrimmedString(record.listenHost, [
            ...path,
            "listenHost",
        ]),
        listenPort: readOptionalInteger(record.listenPort, [
            ...path,
            "listenPort",
        ]),
        mode: rawMode,
        publicBaseUrl:
            record.publicBaseUrl === null
                ? null
                : readOptionalTrimmedString(record.publicBaseUrl, [
                      ...path,
                      "publicBaseUrl",
                  ]),
        stunServers:
            record.stunServers === undefined
                ? undefined
                : readStringArray(record.stunServers, [
                      ...path,
                      "stunServers",
                  ]),
        udpPortMax:
            record.udpPortMax === null
                ? null
                : readOptionalInteger(record.udpPortMax, [
                      ...path,
                      "udpPortMax",
                  ]),
        udpPortMin:
            record.udpPortMin === null
                ? null
                : readOptionalInteger(record.udpPortMin, [
                      ...path,
                      "udpPortMin",
                  ]),
    };
}

function parseGlobalWebDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigGlobalDraft["web"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "auth",
            "enabled",
            "listenHost",
            "listenPort",
            "oauth2",
            "publicBaseUrl",
            "token",
        ],
        path,
    );
    return {
        ...parseWebAuth(record, path),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        listenHost: readOptionalTrimmedString(record.listenHost, [
            ...path,
            "listenHost",
        ]),
        listenPort: readOptionalInteger(record.listenPort, [
            ...path,
            "listenPort",
        ]),
        publicBaseUrl: readNullable(record.publicBaseUrl, (entry) =>
            readRequiredTrimmedString(entry, [...path, "publicBaseUrl"]),
        ),
    };
}

function parseWebAuth(
    record: Record<string, unknown>,
    path: readonly ConfigPathSegment[],
): Pick<NonNullable<ConfigGlobalDraft["web"]>, "auth" | "oauth2" | "token"> {
    const auth =
        record.auth === undefined
            ? undefined
            : readEnum(
                  record.auth,
                  [...path, "auth"],
                  ["none", "oauth2", "token"],
              );
    if (auth === "none") {
        if (record.oauth2 !== undefined || record.token !== undefined) {
            throw configInputError(
                "parse",
                [...path, "auth"],
                "config.auth.unexpectedParameters",
                "must not configure oauth2 or token when auth=none",
            );
        }
        return { auth };
    }
    if (auth === "token") {
        if (record.oauth2 !== undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.unexpectedOauth2",
                "must be omitted when auth=token",
            );
        }
        if (record.token === undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.tokenRequired",
                "is required when auth=token",
            );
        }
        return {
            auth,
            token: readRequiredTrimmedString(record.token, [...path, "token"]),
        };
    }
    if (auth === "oauth2") {
        if (record.token !== undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.unexpectedToken",
                "must be omitted when auth=oauth2",
            );
        }
        if (record.oauth2 === undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.oauth2Required",
                "is required when auth=oauth2",
            );
        }
        return {
            auth,
            oauth2: parseWebOAuth2Draft(record.oauth2, [...path, "oauth2"]),
        };
    }
    if (record.oauth2 !== undefined || record.token !== undefined) {
        throw configInputError(
            "parse",
            [...path, "auth"],
            "config.auth.authRequired",
            "is required when configuring oauth2 or token",
        );
    }
    return {};
}

function parseWebOAuth2Draft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ConfigWebOAuth2Draft {
    const oauth2 = readRecord(value, path);
    assertKnownKeys(
        oauth2,
        ["documentationUrl", "requiredScopes", "resourceName"],
        path,
    );
    return {
        documentationUrl: readOptionalTrimmedString(oauth2.documentationUrl, [
            ...path,
            "documentationUrl",
        ]),
        requiredScopes:
            oauth2.requiredScopes === undefined
                ? undefined
                : readStringArray(oauth2.requiredScopes, [
                      ...path,
                      "requiredScopes",
                  ]),
        resourceName: readRequiredTrimmedString(oauth2.resourceName, [
            ...path,
            "resourceName",
        ]),
    };
}

function parseGlobalMcpDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigGlobalDraft["mcp"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "additionalBaseUrls",
            "enabled",
            "listenHost",
            "listenPort",
            "modelOutput",
            "oauth2",
            "publicBaseUrl",
        ],
        path,
    );

    return {
        ...(record.additionalBaseUrls === undefined
            ? {}
            : {
                  additionalBaseUrls: readNullable(
                      record.additionalBaseUrls,
                      (entry) =>
                          readStringArray(entry, [
                              ...path,
                              "additionalBaseUrls",
                          ]),
                  ),
              }),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        listenHost: readOptionalTrimmedString(record.listenHost, [
            ...path,
            "listenHost",
        ]),
        listenPort: readOptionalInteger(record.listenPort, [
            ...path,
            "listenPort",
        ]),
        modelOutput: record.modelOutput === undefined ? undefined
            : parseMcpModelOutput(record.modelOutput, [...path, "modelOutput"]),
        oauth2:
            record.oauth2 === undefined
                ? undefined
                : parseGlobalMcpOAuth2Draft(record.oauth2, [...path, "oauth2"]),
        publicBaseUrl: readNullable(record.publicBaseUrl, (entry) =>
            readRequiredTrimmedString(entry, [...path, "publicBaseUrl"]),
        ),
    };
}

function parseMcpModelOutput(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlMcpModelOutputBudget {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["defaultTokens", "maxTokens", "byTool"], path);
    const byToolPath = [...path, "byTool"];
    const byTool = record.byTool === undefined ? undefined
        : Object.fromEntries(Object.entries(readRecord(record.byTool, byToolPath)).map(
            ([name, tokens]) => [
                name,
                readOptionalInteger(tokens, [...byToolPath, name]),
            ],
        )) as Record<string, number>;
    return {
        defaultTokens: readOptionalInteger(record.defaultTokens, [...path, "defaultTokens"]),
        maxTokens: readOptionalInteger(record.maxTokens, [...path, "maxTokens"]),
        ...(byTool === undefined ? {} : { byTool }),
    };
}

function parseGlobalMcpOAuth2Draft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ConfigGlobalMcpOAuth2Draft {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["approval", "token"], path);
    const approval =
        record.approval === undefined
            ? undefined
            : readEnum(
                  record.approval,
                  [...path, "approval"],
                  ["token", "tui"],
              );
    const token = readOptionalTrimmedString(record.token, [...path, "token"]);
    if (approval === "tui" && token !== undefined) {
        throw configInputError(
            "parse",
            [...path, "token"],
            "config.oauth2.approvalTokenUnexpected",
            "must be omitted when approval=tui",
        );
    }
    return { approval, token };
}

export function parseMcpAuthDraft(
    value: unknown,
    path: readonly ConfigPathSegment[] = [],
): ConfigMcpAuthDraft {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["mode", "oauth2", "token"], path);
    const mode = readEnum(
        record.mode,
        [...path, "mode"],
        ["none", "oauth2", "token"],
    );

    if (mode === "none") {
        if (record.oauth2 !== undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.unexpectedOauth2",
                `must be omitted when mode=${mode}`,
            );
        }
        if (record.token !== undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.unexpectedToken",
                "must be omitted when mode=none",
            );
        }
        return { mode };
    }

    if (mode === "token") {
        if (record.oauth2 !== undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.unexpectedOauth2",
                "must be omitted when mode=token",
            );
        }
        if (record.token === undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.tokenRequired",
                "is required when mode=token",
            );
        }
        return {
            mode,
            token: readRequiredTrimmedString(record.token, [...path, "token"]),
        };
    }

    if (record.token !== undefined) {
        throw configInputError(
            "parse",
            [...path, "token"],
            "config.auth.unexpectedToken",
            "must be omitted when mode=oauth2",
        );
    }

    if (record.oauth2 === undefined) {
        throw configInputError(
            "parse",
            [...path, "oauth2"],
            "config.auth.oauth2Required",
            "is required when mode=oauth2",
        );
    }

    const oauth2 = parseMcpOAuth2Draft(record.oauth2, [...path, "oauth2"]);

    return { mode, oauth2 };
}

function parseMcpOAuth2Draft(
    value: unknown,
    path: readonly ConfigPathSegment[],
) {
    const oauth2 = readRecord(value, path);
    assertKnownKeys(
        oauth2,
        ["documentationUrl", "requiredScopes", "resourceName"],
        path,
    );

    return {
        documentationUrl: readOptionalTrimmedString(oauth2.documentationUrl, [
            ...path,
            "documentationUrl",
        ]),
        requiredScopes:
            oauth2.requiredScopes === undefined
                ? undefined
                : readStringArray(oauth2.requiredScopes, [
                      ...path,
                      "requiredScopes",
                  ]),
        resourceName: readRequiredTrimmedString(oauth2.resourceName, [
            ...path,
            "resourceName",
        ]),
    };
}

function parseInstanceMcpDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigInstanceDraft["mcp"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["auth", "enabled", "oauth2", "path", "token"],
        path,
    );

    return {
        ...parseMcpNamespaceAuth(record, path),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        path: readOptionalTrimmedString(record.path, [...path, "path"]),
    };
}

function parseInstanceMcpPatch(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigInstancePatch["mcp"]> {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["auth", "enabled", "oauth2", "path", "token"],
        path,
    );

    return {
        ...parseMcpNamespaceAuth(record, path),
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        path: readNullable(record.path, (entry) =>
            readRequiredTrimmedString(entry, [...path, "path"]),
        ),
    };
}

function parseInstanceExtensions(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigInstanceDraft["extensions"]> {
    const record = readRecord(value, path);
    const parsed: Record<string, { enabled?: boolean }> = {};
    for (const [extensionId, rawEntry] of Object.entries(record)) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(extensionId)) {
            throw configInputError(
                "parse",
                [...path, extensionId],
                "config.extensions.idInvalid",
                `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
            );
        }
        const entry = readRecord(rawEntry, [...path, extensionId]);
        assertKnownKeys(entry, ["enabled"], [...path, extensionId]);
        const enabled = readOptionalBoolean(entry.enabled, [
            ...path,
            extensionId,
            "enabled",
        ]);
        parsed[extensionId] = enabled === undefined ? {} : { enabled };
    }
    return parsed;
}

function parseInstanceExtensionsPatch(
    value: unknown,
    path: readonly ConfigPathSegment[],
): Record<string, { enabled?: boolean } | null> {
    const record = readRecord(value, path);
    const parsed: Record<string, { enabled?: boolean } | null> = {};
    for (const [extensionId, rawEntry] of Object.entries(record)) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(extensionId)) {
            throw configInputError(
                "parse",
                [...path, extensionId],
                "config.extensions.idInvalid",
                `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
            );
        }
        if (rawEntry === null) {
            parsed[extensionId] = null;
            continue;
        }
        const entry = readRecord(rawEntry, [...path, extensionId]);
        assertKnownKeys(entry, ["enabled"], [...path, extensionId]);
        const enabled = readOptionalBoolean(entry.enabled, [
            ...path,
            extensionId,
            "enabled",
        ]);
        parsed[extensionId] = enabled === undefined ? {} : { enabled };
    }
    return parsed;
}

function parseWorkspaceDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigInstanceDraft["workspace"]> {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["enabled", "inlineToolCalls"], path);
    return {
        enabled: readOptionalBoolean(record.enabled, [...path, "enabled"]),
        inlineToolCalls: readOptionalBoolean(record.inlineToolCalls, [...path, "inlineToolCalls"]),
    };
}

function parseMcpNamespaceAuth(
    record: Record<string, unknown>,
    path: readonly ConfigPathSegment[],
): Pick<NonNullable<ConfigInstanceDraft["mcp"]>, "auth" | "oauth2" | "token"> {
    const auth =
        record.auth === undefined
            ? undefined
            : readEnum(
                  record.auth,
                  [...path, "auth"],
                  ["none", "oauth2", "token"],
              );
    if (auth === "none") {
        if (record.oauth2 !== undefined || record.token !== undefined) {
            throw configInputError(
                "parse",
                [...path, "auth"],
                "config.auth.unexpectedParameters",
                "must not configure oauth2 or token when auth=none",
            );
        }
        return { auth };
    }
    if (auth === "token") {
        if (record.oauth2 !== undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.unexpectedOauth2",
                "must be omitted when auth=token",
            );
        }
        if (record.token === undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.tokenRequired",
                "is required when auth=token",
            );
        }
        return {
            auth,
            token: readRequiredTrimmedString(record.token, [...path, "token"]),
        };
    }
    if (auth === "oauth2") {
        if (record.token !== undefined) {
            throw configInputError(
                "parse",
                [...path, "token"],
                "config.auth.unexpectedToken",
                "must be omitted when auth=oauth2",
            );
        }
        if (record.oauth2 === undefined) {
            throw configInputError(
                "parse",
                [...path, "oauth2"],
                "config.auth.oauth2Required",
                "is required when auth=oauth2",
            );
        }
        return {
            auth,
            oauth2: parseMcpOAuth2Draft(record.oauth2, [...path, "oauth2"]),
        };
    }
    if (record.oauth2 !== undefined || record.token !== undefined) {
        throw configInputError(
            "parse",
            [...path, "auth"],
            "config.auth.authRequired",
            "is required when configuring oauth2 or token",
        );
    }
    return {};
}

function parseContainerDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): InstanceContainerDraft {
    const record = readRecord(value, path);
    const mode = readEnum(
        record.mode,
        [...path, "mode"],
        [
            "preset",
            "dockerfile",
            "compose",
            "existingImage",
            "existingStoppedContainer",
        ],
    );

    switch (mode) {
        case "preset":
            assertKnownKeys(
                record,
                [
                    "containerName",
                    "env",
                    "image",
                    "mode",
                    "mounts",
                    "network",
                    "preset",
                    "user",
                ],
                path,
            );
            return {
                ...parseManagedContainer(record, path),
                image: readOptionalTrimmedString(record.image, [
                    ...path,
                    "image",
                ]),
                mode,
                preset: readRequiredTrimmedString(record.preset, [
                    ...path,
                    "preset",
                ]),
            };
        case "dockerfile": {
            assertKnownKeys(
                record,
                [
                    "build",
                    "containerName",
                    "env",
                    "mode",
                    "mounts",
                    "network",
                    "user",
                ],
                path,
            );
            const build = readRecord(record.build, [...path, "build"]);
            assertKnownKeys(
                build,
                ["context", "dockerfile", "tag"],
                [...path, "build"],
            );
            return {
                ...parseManagedContainer(record, path),
                build: {
                    context: readRequiredTrimmedString(build.context, [
                        ...path,
                        "build",
                        "context",
                    ]),
                    dockerfile: readOptionalTrimmedString(build.dockerfile, [
                        ...path,
                        "build",
                        "dockerfile",
                    ]),
                    tag: readOptionalTrimmedString(build.tag, [
                        ...path,
                        "build",
                        "tag",
                    ]),
                },
                mode,
            };
        }
        case "compose": {
            assertKnownKeys(record, ["compose", "mode"], path);
            const compose = readRecord(record.compose, [...path, "compose"]);
            assertKnownKeys(
                compose,
                ["file", "projectName", "service"],
                [...path, "compose"],
            );
            return {
                compose: {
                    file: readRequiredTrimmedString(compose.file, [
                        ...path,
                        "compose",
                        "file",
                    ]),
                    projectName: readOptionalTrimmedString(
                        compose.projectName,
                        [...path, "compose", "projectName"],
                    ),
                    service: readRequiredTrimmedString(compose.service, [
                        ...path,
                        "compose",
                        "service",
                    ]),
                },
                mode,
            };
        }
        case "existingImage":
            assertKnownKeys(
                record,
                [
                    "containerName",
                    "env",
                    "image",
                    "mode",
                    "mounts",
                    "network",
                    "user",
                ],
                path,
            );
            return {
                ...parseManagedContainer(record, path),
                image: readRequiredTrimmedString(record.image, [
                    ...path,
                    "image",
                ]),
                mode,
            };
        case "existingStoppedContainer":
            assertKnownKeys(
                record,
                ["adoptLifecycle", "containerName", "mode"],
                path,
            );
            return {
                adoptLifecycle: readOptionalBoolean(record.adoptLifecycle, [
                    ...path,
                    "adoptLifecycle",
                ]),
                containerName: readRequiredTrimmedString(record.containerName, [
                    ...path,
                    "containerName",
                ]),
                mode,
            };
    }
}

function parseManagedContainer(
    record: Record<string, unknown>,
    path: readonly ConfigPathSegment[],
) {
    return {
        containerName: readOptionalTrimmedString(record.containerName, [
            ...path,
            "containerName",
        ]),
        env: readOptionalStringRecord(record.env, [...path, "env"]),
        mounts:
            record.mounts === undefined
                ? undefined
                : readArray(record.mounts, [...path, "mounts"]).map(
                      (entry, index) => {
                          const mountPath = [...path, "mounts", index] as const;
                          const mount = readRecord(entry, mountPath);
                          assertKnownKeys(
                              mount,
                              ["mode", "selinux", "source", "target"],
                              mountPath,
                          );
                          return {
                              mode: readEnum(
                                  mount.mode,
                                  [...mountPath, "mode"],
                                  ["ro", "rw"],
                              ),
                              selinux:
                                  mount.selinux === undefined
                                      ? undefined
                                      : readEnum(
                                            mount.selinux,
                                            [...mountPath, "selinux"],
                                            ["private", "shared"],
                                        ),
                              source: readRequiredTrimmedString(mount.source, [
                                  ...mountPath,
                                  "source",
                              ]),
                              target: readRequiredTrimmedString(mount.target, [
                                  ...mountPath,
                                  "target",
                              ]),
                          };
                      },
                  ),
        network: readOptionalTrimmedString(record.network, [
            ...path,
            "network",
        ]),
        user: readOptionalTrimmedString(record.user, [...path, "user"]),
    };
}

function parseApprovalPolicy(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ApprovalPolicy {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["mode", "rules"], path);

    return {
        mode: readEnum<ApprovalPolicyMode>(
            record.mode,
            [...path, "mode"],
            ["disabled", "allow", "ask", "deny"],
        ),
        rules:
            record.rules === undefined
                ? undefined
                : readArray(record.rules, [...path, "rules"]).map(
                      (entry, index) => {
                          const rulePath = [...path, "rules", index] as const;
                          const rule = readRecord(entry, rulePath);
                          assertKnownKeys(
                              rule,
                              ["decision", "match", "source", "toolName"],
                              rulePath,
                          );
                          return {
                              decision: readEnum<ApprovalPolicyDecision>(
                                  rule.decision,
                                  [...rulePath, "decision"],
                                  ["allow", "ask", "deny"],
                              ),
                              match: readEnum(
                                  rule.match,
                                  [...rulePath, "match"],
                                  ["exact"],
                              ),
                              source: readEnum<ApprovalPolicySourceScope>(
                                  rule.source,
                                  [...rulePath, "source"],
                                  ["all", "cli", "tui", "mcp"],
                              ),
                              toolName: readOptionalTrimmedString(
                                  rule.toolName,
                                  [...rulePath, "toolName"],
                              ),
                          };
                      },
                  ),
    };
}

function parseLogs(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlInstanceLogsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["eventBufferSize", "maxBytes", "retentionDays"],
        path,
    );
    return {
        eventBufferSize: readOptionalInteger(record.eventBufferSize, [
            ...path,
            "eventBufferSize",
        ]),
        maxBytes: readOptionalInteger(record.maxBytes, [...path, "maxBytes"]),
        retentionDays: readOptionalInteger(record.retentionDays, [
            ...path,
            "retentionDays",
        ]),
    };
}

function parseAlerts(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlInstanceAlertsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        ["intervalMs", "maxUncommittedChanges", "scripts", "workerMemoryBytes"],
        path,
    );
    return {
        intervalMs: readOptionalInteger(record.intervalMs, [
            ...path,
            "intervalMs",
        ]),
        maxUncommittedChanges: readOptionalInteger(
            record.maxUncommittedChanges,
            [...path, "maxUncommittedChanges"],
        ),
        scripts:
            record.scripts === undefined
                ? undefined
                : readArray(record.scripts, [...path, "scripts"]).map(
                      (entry, index) => {
                          const scriptPath = [
                              ...path,
                              "scripts",
                              index,
                          ] as const;
                          const script = readRecord(entry, scriptPath);
                          assertKnownKeys(
                              script,
                              ["command", "id", "timeoutMs"],
                              scriptPath,
                          );
                          return {
                              command: readArray(script.command, [
                                  ...scriptPath,
                                  "command",
                              ]).map((value, commandIndex) =>
                                  readRequiredTrimmedString(value, [
                                      ...scriptPath,
                                      "command",
                                      commandIndex,
                                  ]),
                              ),
                              id: readRequiredTrimmedString(script.id, [
                                  ...scriptPath,
                                  "id",
                              ]),
                              timeoutMs: readOptionalInteger(script.timeoutMs, [
                                  ...scriptPath,
                                  "timeoutMs",
                              ]),
                          };
                      },
                  ),
        workerMemoryBytes: readOptionalInteger(record.workerMemoryBytes, [
            ...path,
            "workerMemoryBytes",
        ]),
    };
}

function parseSecurityDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): {
    control?: ControlInstanceSecurityControlDraft;
    mode?: ControlSecurityMode;
    remote?: ControlSecurityRemoteInput;
} {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["control", "mode", "remote"], path);
    return {
        ...(record.control === undefined
            ? {}
            : {
                  control: parseSecurityControlDraft(record.control, [
                      ...path,
                      "control",
                  ]),
              }),
        mode:
            record.mode === undefined
                ? undefined
                : readEnum<ControlSecurityMode>(
                      record.mode,
                      [...path, "mode"],
                      ["disabled", "workspace"],
                  ),
        ...(record.remote === undefined
            ? {}
            : {
                  remote: parseSecurityRemoteInput(record.remote, [
                      ...path,
                      "remote",
                  ]),
              }),
    };
}

function parseSecurityPatch(
    value: unknown,
    path: readonly ConfigPathSegment[],
): NonNullable<ConfigInstancePatch["security"]> {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["control", "mode", "remote"], path);
    return {
        ...(record.control === undefined
            ? {}
            : {
                  control: readNullable(record.control, (entry) =>
                      parseSecurityControlPatch(entry, [...path, "control"]),
                  ),
              }),
        mode:
            record.mode === undefined
                ? undefined
                : readEnum<ControlSecurityMode>(
                      record.mode,
                      [...path, "mode"],
                      ["disabled", "workspace"],
                  ),
        ...(record.remote === undefined
            ? {}
            : {
                  remote: parseSecurityRemoteInput(record.remote, [
                      ...path,
                      "remote",
                  ]),
              }),
    };
}

function parseSecurityControlDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlInstanceSecurityControlDraft {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["instances"], path);
    return {
        ...(record.instances === undefined
            ? {}
            : {
                  instances: parseSecurityControlInstancesInput(
                      record.instances,
                      [...path, "instances"],
                  ),
              }),
    };
}

function parseSecurityControlPatch(
    value: unknown,
    path: readonly ConfigPathSegment[],
): { instances?: ControlSecurityControlInstancesInput | null } {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["instances"], path);
    return {
        ...(record.instances === undefined
            ? {}
            : {
                  instances: readNullable(record.instances, (entry) =>
                      parseSecurityControlInstancesInput(entry, [
                          ...path,
                          "instances",
                      ]),
                  ),
              }),
    };
}

function parseSecurityControlInstancesInput(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlSecurityControlInstancesInput {
    const allowedList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "*") return "*";
        throw configInputError(
            "parse",
            path,
            "config.security.controlInstancesInvalid",
            `must be "*" or an array of [${allowedList}]`,
        );
    }
    if (!Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.security.controlInstancesInvalid",
            `must be "*" or an array of [${allowedList}]`,
        );
    }
    const result: ControlInstanceAdminOperation[] = [];
    for (const [index, entry] of value.entries()) {
        const trimmed = readRequiredTrimmedString(entry, [...path, index]);
        if (trimmed === "*") {
            return "*";
        }
        if (!isControlInstanceAdminOperation(trimmed)) {
            throw configInputError(
                "parse",
                [...path, index],
                "config.security.controlInstancesInvalid",
                `must be one of ${allowedList}`,
            );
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
    path: readonly ConfigPathSegment[] = ["security"],
): ParsedDelegatedInstanceSecurity {
    if (rawSecurity === undefined) {
        return {};
    }
    const record = readRecord(rawSecurity, path);
    const remote =
        record.remote === undefined
            ? undefined
            : parseStrictDelegatedRemoteInput(record.remote, [
                  ...path,
                  "remote",
              ]);
    let controlInstances: ControlSecurityControlInstancesInput | undefined;
    if (record.control !== undefined) {
        const controlRecord = readRecord(record.control, [...path, "control"]);
        assertKnownKeys(controlRecord, ["instances"], [...path, "control"]);
        if (controlRecord.instances !== undefined) {
            controlInstances = parseStrictDelegatedControlInstancesInput(
                controlRecord.instances,
                [...path, "control", "instances"],
            );
        }
    }
    return {
        ...(controlInstances === undefined ? {} : { controlInstances }),
        ...(remote === undefined ? {} : { remote }),
    };
}

function parseStrictDelegatedRemoteInput(
    value: unknown,
    path: readonly ConfigPathSegment[],
): readonly string[] {
    if (typeof value === "string") {
        if (value === "*") return ["*"];
        throw configInputError(
            "parse",
            path,
            "config.security.remoteInvalid",
            'must be exact "*" or an array of trimmed instance names',
        );
    }
    if (!Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.security.remoteInvalid",
            'must be exact "*" or an array of trimmed instance names',
        );
    }
    const items: string[] = [];
    for (const [index, entry] of value.entries()) {
        if (
            typeof entry !== "string" ||
            entry.length === 0 ||
            entry !== entry.trim()
        ) {
            throw configInputError(
                "parse",
                [...path, index],
                "config.security.remoteInvalid",
                "must be a non-empty string without leading or trailing whitespace",
            );
        }
        items.push(entry);
    }
    return resolveRemoteInstanceAcl(items);
}

function parseStrictDelegatedControlInstancesInput(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlSecurityControlInstancesInput {
    const allowedList = CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ");
    if (typeof value === "string") {
        if (value === "*") return "*";
        throw configInputError(
            "parse",
            path,
            "config.security.controlInstancesInvalid",
            `must be exact "*" or an array of [${allowedList}]`,
        );
    }
    if (!Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.security.controlInstancesInvalid",
            `must be exact "*" or an array of [${allowedList}]`,
        );
    }
    const result: ControlInstanceAdminOperation[] = [];
    for (const [index, entry] of value.entries()) {
        if (
            typeof entry !== "string" ||
            entry !== entry.trim() ||
            !isControlInstanceAdminOperation(entry)
        ) {
            throw configInputError(
                "parse",
                [...path, index],
                "config.security.controlInstancesInvalid",
                `must be an exact operation name in [${allowedList}]`,
            );
        }
        result.push(entry);
    }
    return result;
}

function parseSecurityRemoteInput(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlSecurityRemoteInput {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed === "*") return "*";
        throw configInputError(
            "parse",
            path,
            "config.security.remoteInvalid",
            'must be "*" or an array of instance names',
        );
    }
    if (!Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.security.remoteInvalid",
            'must be "*" or an array of instance names',
        );
    }
    return value.map((entry, index) =>
        readRequiredTrimmedString(entry, [...path, index]),
    );
}

function parseSshDraft(
    value: unknown,
    path: readonly ConfigPathSegment[],
): { command?: string } {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["command"], path);
    return {
        command: readOptionalOpaqueString(record.command, [...path, "command"]),
    };
}

function parseTools(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlInstanceToolsConfig {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["scheduler"], path);
    return {
        scheduler:
            record.scheduler === undefined
                ? undefined
                : parseScheduler(record.scheduler, [...path, "scheduler"]),
    };
}

function parseScheduler(
    value: unknown,
    path: readonly ConfigPathSegment[],
): ControlToolSchedulerConfig {
    const record = readRecord(value, path);
    assertKnownKeys(
        record,
        [
            "byTool",
            "maxRunning",
            "maxRunningPerSession",
            "queueDepth",
            "queueDepthPerSession",
            "queueTimeoutMs",
        ],
        path,
    );

    let byTool:
        | Record<string, { maxRunning?: number; queueDepth?: number }>
        | undefined;
    if (record.byTool !== undefined) {
        const rawByTool = readRecord(record.byTool, [...path, "byTool"]);
        byTool = Object.fromEntries(
            Object.entries(rawByTool).map(([toolName, value]) => {
                if (toolName.trim().length === 0) {
                    throw configInputError(
                        "parse",
                        [...path, "byTool", toolName],
                        "config.scheduler.toolName",
                        "must not be empty",
                    );
                }
                const toolPath = [...path, "byTool", toolName] as const;
                const tool = readRecord(value, toolPath);
                assertKnownKeys(tool, ["maxRunning", "queueDepth"], toolPath);
                return [
                    toolName,
                    {
                        maxRunning: readOptionalInteger(tool.maxRunning, [
                            ...toolPath,
                            "maxRunning",
                        ]),
                        queueDepth: readOptionalInteger(tool.queueDepth, [
                            ...toolPath,
                            "queueDepth",
                        ]),
                    },
                ];
            }),
        );
    }

    return {
        byTool,
        maxRunning: readOptionalInteger(record.maxRunning, [
            ...path,
            "maxRunning",
        ]),
        maxRunningPerSession: readOptionalInteger(record.maxRunningPerSession, [
            ...path,
            "maxRunningPerSession",
        ]),
        queueDepth: readOptionalInteger(record.queueDepth, [
            ...path,
            "queueDepth",
        ]),
        queueDepthPerSession: readOptionalInteger(record.queueDepthPerSession, [
            ...path,
            "queueDepthPerSession",
        ]),
        queueTimeoutMs: readOptionalInteger(record.queueTimeoutMs, [
            ...path,
            "queueTimeoutMs",
        ]),
    };
}

function readRecord(
    value: unknown,
    path: readonly ConfigPathSegment[],
): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.type.object",
            "must be an object",
        );
    }
    return value as Record<string, unknown>;
}

function parseExecution(value: unknown, path: readonly ConfigPathSegment[]) {
    const record = readRecord(value, path);
    assertKnownKeys(record, ["environment", "sandbox"], path);
    const environment = record.environment === undefined
        ? undefined
        : readArray(record.environment, [...path, "environment"]).map((entry, index) => {
              const itemPath = [...path, "environment", index];
              const item = readRecord(entry, itemPath);
              assertKnownKeys(item, ["order", "name", "content", "phase"], itemPath);
              return {
                  order: readRequiredInteger(item.order, [...itemPath, "order"]),
                  name: readRequiredTrimmedString(item.name, [...itemPath, "name"]),
                  content: readJsonValue(item.content, [...itemPath, "content"]),
                  ...(item.phase === undefined ? {} : { phase: readEnum(item.phase, [...itemPath, "phase"], ["daemon", "process"]) }),
              };
          });
    const sandbox = record.sandbox === undefined ? undefined : (() => {
        const itemPath = [...path, "sandbox"];
        const item = readRecord(record.sandbox, itemPath);
        assertKnownKeys(item, ["name", "content", "phase"], itemPath);
        return {
            name: readRequiredTrimmedString(item.name, [...itemPath, "name"]),
            content: readJsonValue(item.content, [...itemPath, "content"]),
            ...(item.phase === undefined ? {} : { phase: readEnum(item.phase, [...itemPath, "phase"], ["daemon", "process"]) }),
        };
    })();
    return { environment, sandbox };
}

function readJsonValue(value: unknown, path: readonly ConfigPathSegment[]): JsonValue {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map((entry, index) => readJsonValue(entry, [...path, index]));
    if (typeof value === "object") {
        const record = value as Record<string, unknown>;
        return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, readJsonValue(entry, [...path, key])]));
    }
    throw configInputError("parse", path, "config.type.json", "must be JSON data");
}

function readRequiredInteger(value: unknown, path: readonly ConfigPathSegment[]): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw configInputError("parse", path, "config.type.integer", "must be an integer");
    return value;
}

function readArray(
    value: unknown,
    path: readonly ConfigPathSegment[],
): unknown[] {
    if (!Array.isArray(value)) {
        throw configInputError(
            "parse",
            path,
            "config.type.array",
            "must be an array",
        );
    }
    return value;
}

function readRequiredTrimmedString(
    value: unknown,
    path: readonly ConfigPathSegment[],
): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw configInputError(
            "parse",
            path,
            "config.type.nonEmptyString",
            "must be a non-empty string",
        );
    }
    return value.trim();
}

function readOptionalTrimmedString(
    value: unknown,
    path: readonly ConfigPathSegment[],
): string | undefined {
    if (value === undefined) return undefined;
    return readRequiredTrimmedString(value, path);
}

function readOptionalOpaqueString(
    value: unknown,
    path: readonly ConfigPathSegment[],
): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim().length === 0) {
        throw configInputError(
            "parse",
            path,
            "config.type.nonEmptyString",
            "must be a non-empty string",
        );
    }
    return value;
}

function readOptionalBoolean(
    value: unknown,
    path: readonly ConfigPathSegment[],
): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") {
        throw configInputError(
            "parse",
            path,
            "config.type.boolean",
            "must be a boolean",
        );
    }
    return value;
}

function readOptionalInteger(
    value: unknown,
    path: readonly ConfigPathSegment[],
): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw configInputError(
            "parse",
            path,
            "config.type.integer",
            "must be an integer",
        );
    }
    return value;
}

function readStringArray(
    value: unknown,
    path: readonly ConfigPathSegment[],
): string[] {
    return readArray(value, path).map((entry, index) =>
        readRequiredTrimmedString(entry, [...path, index]),
    );
}

function readStringRecord(
    value: unknown,
    path: readonly ConfigPathSegment[],
): Record<string, string> {
    const record = readRecord(value, path);
    return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => {
            if (typeof entry !== "string") {
                throw configInputError(
                    "parse",
                    [...path, key],
                    "config.type.string",
                    "must be a string",
                );
            }
            return [key, entry];
        }),
    );
}

function readOptionalStringRecord(
    value: unknown,
    path: readonly ConfigPathSegment[],
): Record<string, string> | undefined {
    return value === undefined ? undefined : readStringRecord(value, path);
}

function readEnum<T extends string>(
    value: unknown,
    path: readonly ConfigPathSegment[],
    values: readonly T[],
): T {
    const normalized = readRequiredTrimmedString(value, path);
    if ((values as readonly string[]).includes(normalized))
        return normalized as T;
    throw configInputError(
        "parse",
        path,
        "config.enum.invalid",
        `must be one of ${values.join(", ")}`,
    );
}

function readNullable<T>(
    value: unknown,
    parse: (value: unknown) => T,
): T | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return parse(value);
}

function assertKnownKeys(
    record: Record<string, unknown>,
    allowed: readonly string[],
    path: readonly ConfigPathSegment[],
): void {
    const allowedKeys = new Set(allowed);
    const unknown = Object.keys(record).find((key) => !allowedKeys.has(key));
    if (unknown !== undefined) {
        throw configInputError(
            "parse",
            [...path, unknown],
            "config.field.unknown",
            "is not supported",
        );
    }
}

