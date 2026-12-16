import type { ApprovalPolicy } from "./Policy.js";
import type {
    InstanceContainerConfig,
    InstanceContainerDraft,
} from "./Model.js";
import { configInputError } from "./Error.js";
import type {
    ConfigControlPatch,
    ConfigDraft,
    ConfigGlobalDraft,
    ConfigGlobalMcpOAuth2Draft,
    ConfigInstanceDraft,
    ConfigInstanceMcpDraft,
    ConfigInstancePatch,
    ConfigMcpPatch,
    ConfigView,
    ConfigWebOAuth2Draft,
    ConfigWebPatch,
    ConfigWebView,
} from "./Model.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    DEFAULT_REMOTE_INSTANCE_ACL,
    defaultConfigNormalizeContext,
    INSTANCE_EXTENSION_ID_PATTERN,
    isControlInstanceAdminOperation,
    MASKED_CONFIG_TOKEN,
    resolveRemoteInstanceAcl,
    type ConfigNormalizeContext,
    type ControlInstanceAdminOperation,
    type ControlInstanceExtensionsConfig,
    type ControlInstanceSecurityControlConfig,
    type ControlInstanceSecurityControlDraft,
    type ControlSecurityControlInstancesInput,
    type ControlSecurityRemoteInput,
} from "./Model.js";
import type {
    ControlConfig,
    ControlGlobalConfig,
    ControlInstanceAlertsConfig,
    ControlInstanceConfig,
    ControlInstanceToolsConfig,
    ControlMcpAuthConfig,
    ControlWebAuthConfig,
    ControlWebAuthMode,
} from "./Model.js";

export function createDefaultControlConfig(): ControlConfig {
    return normalizeConfigDraft({
        instances: [],
        mcp: { oauth2: { approval: "token" } },
    });
}

export function normalizeConfigDraft(
    draft: ConfigDraft,
    context: ConfigNormalizeContext = defaultConfigNormalizeContext,
): ControlConfig {
    const global = normalizeConfigGlobalDraft(draft);
    return {
        ...global,
        instances: (draft.instances ?? []).map((instance) =>
            normalizeConfigInstanceDraft(instance, context),
        ),
    };
}

export function normalizeConfigGlobalDraft(
    draft: ConfigGlobalDraft,
): ControlGlobalConfig {
    const isUnified = draft.network?.mode === "unified";
    const networkListenHost = isUnified
        ? (draft.network?.listenHost ?? draft.mcp?.listenHost ?? "0.0.0.0")
        : draft.network?.listenHost;
    const networkListenPort = isUnified
        ? (draft.network?.listenPort ?? draft.mcp?.listenPort ?? 17890)
        : draft.network?.listenPort;
    const networkPublicBaseUrl =
        draft.network?.publicBaseUrl === null
            ? undefined
            : draft.network?.publicBaseUrl?.trim() || undefined;
    const mcpListenHost =
        draft.mcp?.listenHost ?? (isUnified ? networkListenHost! : "127.0.0.1");
    const mcpListenPort =
        draft.mcp?.listenPort ?? (isUnified ? networkListenPort! : 17890);
    const webListenHost = draft.web?.listenHost ?? mcpListenHost;
    const webListenPort = draft.web?.listenPort ?? mcpListenPort;
    return {
        control: {
            artifactDirectTransfer:
                draft.control?.artifactDirectTransfer ?? false,
            ...(draft.control?.defaultInstance === undefined ||
            draft.control.defaultInstance.length === 0
                ? {}
                : { defaultInstance: draft.control.defaultInstance }),
            logLevel: draft.control?.logLevel ?? "info",
        },
        mcp: {
            ...(normalizeAdditionalBaseUrls(draft.mcp?.additionalBaseUrls) === undefined
                ? {}
                : {
                      additionalBaseUrls: normalizeAdditionalBaseUrls(
                          draft.mcp?.additionalBaseUrls,
                      ),
                  }),
            enabled: draft.mcp?.enabled ?? false,
            listenHost: mcpListenHost,
            listenPort: mcpListenPort,
            ...(draft.mcp?.modelOutput === undefined ? {} : {
                modelOutput: structuredClone(draft.mcp.modelOutput),
            }),
            oauth2: normalizeGlobalMcpOAuth2(draft.mcp?.oauth2),
            publicBaseUrl: normalizeMcpPublicBaseUrl(
                draft.mcp?.publicBaseUrl === undefined && isUnified
                    ? networkPublicBaseUrl
                    : draft.mcp?.publicBaseUrl,
                mcpListenHost,
                mcpListenPort,
            ),
        },
        ...(draft.network === undefined
            ? {}
            : {
                  network: {
                      advertisePorts: [...(draft.network.advertisePorts ?? [])],
                      direct: draft.network.direct ?? false,
                      excludeInterfaces: [...(draft.network.excludeInterfaces ?? [])],
                      iceCandidates: [...(draft.network.iceCandidates ?? [])],
                      includeInterfaces: [...(draft.network.includeInterfaces ?? [])],
                      ...(networkListenHost === undefined
                          ? {}
                          : { listenHost: networkListenHost }),
                      ...(networkListenPort === undefined
                          ? {}
                          : { listenPort: networkListenPort }),
                      mode: draft.network.mode ?? "legacy",
                      ...(networkPublicBaseUrl === undefined
                          ? {}
                          : { publicBaseUrl: networkPublicBaseUrl }),
                      stunServers: [...(draft.network.stunServers ?? [])],
                      ...(draft.network.udpPortMax === undefined ||
                      draft.network.udpPortMax === null
                          ? {}
                          : { udpPortMax: draft.network.udpPortMax }),
                      ...(draft.network.udpPortMin === undefined ||
                      draft.network.udpPortMin === null
                          ? {}
                          : { udpPortMin: draft.network.udpPortMin }),
                  },
              }),
        web: {
            auth: normalizeWebAuth(draft.web),
            enabled: draft.web?.enabled ?? false,
            listenHost: webListenHost,
            listenPort: webListenPort,
            publicBaseUrl: normalizePublicBaseUrl(
                draft.web?.publicBaseUrl === undefined && isUnified
                    ? networkPublicBaseUrl
                    : draft.web?.publicBaseUrl,
                webListenHost,
                webListenPort,
            ),
        },
    };
}

export function normalizeConfigInstanceDraft(
    draft: ConfigInstanceDraft,
    context: ConfigNormalizeContext = defaultConfigNormalizeContext,
): ControlInstanceConfig {
    const expectedMcpPath = `/${draft.name}/mcp`;
    if (draft.mcp?.path !== undefined && draft.mcp.path !== expectedMcpPath) {
        throw configInputError(
            "normalize",
            ["mcp", "path"],
            "config.instance.mcpPath",
            `must be ${expectedMcpPath}`,
        );
    }

    const normalizedTags =
        draft.tags === undefined ? [] : deduplicate(draft.tags);
    const common = {
        approvalPolicy: cloneApprovalPolicy(draft.approvalPolicy),
        alerts: cloneAlerts(draft.alerts),
        ...(draft.createdAt === undefined || draft.createdAt.length === 0
            ? {}
            : { createdAt: draft.createdAt }),
        ...(draft.description === undefined || draft.description.length === 0
            ? {}
            : { description: draft.description }),
        enabled: draft.enabled ?? context.defaultEnabled,
        env: cloneNonEmptyRecord(draft.env),
        ...(draft.execution === undefined
            ? {}
            : { execution: normalizeExecution(draft.execution) }),
        ...(normalizeInstanceExtensions(draft.extensions) === undefined
            ? {}
            : { extensions: normalizeInstanceExtensions(draft.extensions) }),
        ...(draft.id === undefined || draft.id.length === 0
            ? {}
            : { id: draft.id.toLowerCase() }),
        logs: cloneOptionalRecord(draft.logs),
        mcp: {
            auth: normalizeInstanceMcpAuth(draft.mcp),
            enabled: draft.mcp?.enabled ?? context.defaultMcpEnabled,
            path: expectedMcpPath,
        },
        name: draft.name,
        security: {
            ...(normalizeSecurityControl(draft.security?.control) === undefined
                ? {}
                : { control: normalizeSecurityControl(draft.security?.control) }),
            mode: draft.security?.mode ?? context.defaultSecurityMode,
            remote: normalizeSecurityRemote(
                draft.security?.remote,
                context.defaultSecurityRemote ?? DEFAULT_REMOTE_INSTANCE_ACL,
            ),
        },
        ...(normalizedTags.length === 0 ? {} : { tags: normalizedTags }),
        tools: cloneTools(draft.tools),
        workspace: {
            enabled: draft.workspace?.enabled ?? false,
            inlineToolCalls: draft.workspace?.inlineToolCalls ?? false,
        },
    };

    if (draft.provider !== "reverse") {
        assertAbsent(draft.reverseInviteReservation, ["reverseInviteReservation"], draft.provider);
    }
    switch (draft.provider) {
        case "local":
        case "reverse":
            assertAbsent(draft.container, ["container"], draft.provider);
            assertAbsent(draft.ssh, ["ssh"], draft.provider);
            assertAbsent(draft.dockerBinary, ["dockerBinary"], draft.provider);
            assertAbsent(draft.podmanBinary, ["podmanBinary"], draft.provider);
            return draft.provider === "reverse"
                ? { ...common, provider: "reverse", ...(draft.reverseInviteReservation === undefined ? {} : { reverseInviteReservation: draft.reverseInviteReservation }) }
                : { ...common, provider: "local" };
        case "ssh": {
            assertAbsent(draft.container, ["container"], draft.provider);
            assertAbsent(draft.dockerBinary, ["dockerBinary"], draft.provider);
            assertAbsent(draft.podmanBinary, ["podmanBinary"], draft.provider);
            if (draft.ssh?.command === undefined) {
                throw configInputError(
                    "normalize",
                    ["ssh", "command"],
                    "config.instance.sshCommandRequired",
                    "is required",
                );
            }
            return {
                ...common,
                provider: "ssh",
                ssh: {
                    command: draft.ssh.command,
                },
            };
        }
        case "docker":
            assertAbsent(draft.ssh, ["ssh"], draft.provider);
            assertAbsent(draft.podmanBinary, ["podmanBinary"], draft.provider);
            if (draft.container === undefined) {
                throw configInputError(
                    "normalize",
                    ["container"],
                    "config.instance.containerRequired",
                    "is required for docker",
                );
            }
            return {
                ...common,
                container: normalizeContainer(
                    draft.container,
                    draft.name,
                    context,
                ),
                dockerBinary: draft.dockerBinary,
                provider: "docker",
            };
        case "podman":
            assertAbsent(draft.ssh, ["ssh"], draft.provider);
            assertAbsent(draft.dockerBinary, ["dockerBinary"], draft.provider);
            if (draft.container === undefined) {
                throw configInputError(
                    "normalize",
                    ["container"],
                    "config.instance.containerRequired",
                    "is required for podman",
                );
            }
            return {
                ...common,
                container: normalizeContainer(
                    draft.container,
                    draft.name,
                    context,
                ),
                podmanBinary: draft.podmanBinary,
                provider: "podman",
            };
    }
}

export function applyConfigInstancePatch(
    current: ControlInstanceConfig,
    patch: ConfigInstancePatch,
): ConfigInstanceDraft {
    const provider = patch.provider ?? current.provider;
    const providerChanged = provider !== current.provider;
    const base = toConfigInstanceDraft(current);
    const mcpPatch =
        patch.mcp === undefined
            ? undefined
            : {
                  ...patch.mcp,
                  token:
                      patch.mcp.token === MASKED_CONFIG_TOKEN &&
                      current.mcp.auth.mode === "token"
                          ? current.mcp.auth.token
                          : patch.mcp.token,
              };

    return {
        ...base,
        approvalPolicy: applyNullable(
            patch.approvalPolicy,
            base.approvalPolicy,
        ),
        alerts: applyNullable(patch.alerts, base.alerts),
        container: providerChanged
            ? applyNullable(patch.container, undefined)
            : applyNullable(patch.container, base.container),
        description: applyNullable(patch.description, base.description),
        dockerBinary: providerChanged
            ? applyNullable(patch.dockerBinary, undefined)
            : applyNullable(patch.dockerBinary, base.dockerBinary),
        enabled: patch.enabled ?? base.enabled,
        env: applyNullable(patch.env, base.env),
        ...(patch.execution === undefined
            ? {}
            : { execution: applyNullable(patch.execution, base.execution) }),
        ...(applyInstanceExtensionsPatch(base.extensions, patch.extensions) ===
        undefined
            ? { extensions: undefined }
            : {
                  extensions: applyInstanceExtensionsPatch(
                      base.extensions,
                      patch.extensions,
                  ),
              }),
        logs: applyNullable(patch.logs, base.logs),
        mcp:
            mcpPatch === undefined
                ? base.mcp
                : {
                      ...toInstanceMcpAuthDraft(
                          mcpPatch.auth === undefined
                              ? normalizeInstanceMcpAuth(base.mcp)
                              : normalizeInstanceMcpAuth({
                                    auth: mcpPatch.auth,
                                    oauth2: mcpPatch.oauth2,
                                    token: mcpPatch.token,
                                }),
                      ),
                      enabled: mcpPatch.enabled ?? base.mcp?.enabled,
                      path: applyNullable(mcpPatch.path, base.mcp?.path),
                  },
        podmanBinary: providerChanged
            ? applyNullable(patch.podmanBinary, undefined)
            : applyNullable(patch.podmanBinary, base.podmanBinary),
        provider,
        reverseInviteReservation: providerChanged ? undefined : base.reverseInviteReservation,
        security:
            patch.security === undefined
                ? base.security
                : {
                      ...(patch.security.control === undefined
                          ? base.security?.control === undefined
                              ? {}
                              : { control: base.security.control }
                          : patch.security.control === null
                            ? {}
                            : patch.security.control.instances === undefined
                              ? base.security?.control === undefined
                                  ? {}
                                  : { control: base.security.control }
                              : patch.security.control.instances === null
                                ? {}
                                : {
                                      control: {
                                          instances:
                                              normalizeSecurityControlInstances(
                                                  patch.security.control.instances,
                                              ),
                                      },
                                  }),
                      mode: patch.security.mode ?? base.security?.mode,
                      ...(patch.security.remote === undefined
                          ? base.security?.remote === undefined
                              ? {}
                              : { remote: base.security.remote }
                          : {
                                remote: normalizeSecurityRemote(
                                    patch.security.remote,
                                    DEFAULT_REMOTE_INSTANCE_ACL,
                                ),
                            }),
                  },
        ssh: providerChanged
            ? applyNullable(patch.ssh, undefined)
            : applyNullable(patch.ssh, base.ssh),
        tags: applyNullable(patch.tags, base.tags),
        tools: applyNullable(patch.tools, base.tools),
        workspace:
            patch.workspace === undefined
                ? base.workspace
                : {
                      enabled:
                          patch.workspace.enabled ?? base.workspace?.enabled,
                      inlineToolCalls:
                          patch.workspace.inlineToolCalls ?? base.workspace?.inlineToolCalls,
                  },
    };
}

export function applyConfigMcpPatch(
    current: ControlGlobalConfig["mcp"],
    patch: ConfigMcpPatch,
): ConfigGlobalDraft["mcp"] {
    const oauth2 =
        patch.oauth2 === undefined
            ? current.oauth2
            : normalizeGlobalMcpOAuth2({
                  ...patch.oauth2,
                  token:
                      patch.oauth2.token === MASKED_CONFIG_TOKEN &&
                      current.oauth2.approval === "token"
                          ? current.oauth2.token
                          : patch.oauth2.token,
              });
    return {
        additionalBaseUrls:
            patch.additionalBaseUrls === undefined
                ? current.additionalBaseUrls
                : patch.additionalBaseUrls,
        enabled: patch.enabled ?? current.enabled,
        listenHost: patch.listenHost ?? current.listenHost,
        listenPort: patch.listenPort ?? current.listenPort,
        modelOutput: patch.modelOutput === undefined
            ? current.modelOutput
            : patch.modelOutput ?? undefined,
        oauth2: toGlobalMcpOAuth2Draft(oauth2),
        publicBaseUrl:
            patch.publicBaseUrl === undefined
                ? current.publicBaseUrl
                : patch.publicBaseUrl,
    };
}

export function applyConfigControlPatch(
    current: ControlGlobalConfig["control"],
    patch: ConfigControlPatch,
): ConfigGlobalDraft["control"] {
    const defaultInstance =
        patch.defaultInstance === undefined
            ? current.defaultInstance
            : patch.defaultInstance === null
              ? undefined
              : patch.defaultInstance;
    return {
        artifactDirectTransfer:
            patch.artifactDirectTransfer ?? current.artifactDirectTransfer,
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        logLevel: patch.logLevel ?? current.logLevel,
    };
}

export function applyConfigWebPatch(
    current: ControlGlobalConfig["web"],
    patch: ConfigWebPatch,
): ConfigGlobalDraft["web"] {
    const resolvedToken =
        patch.token === MASKED_CONFIG_TOKEN
            ? current.auth.mode === "token"
                ? current.auth.token
                : undefined
            : patch.token;
    const authDraft =
        patch.auth === undefined
            ? toWebAuthDraft(current.auth)
            : toWebAuthDraft(
                  normalizeWebAuth({
                      auth: patch.auth,
                      oauth2: patch.oauth2,
                      token: resolvedToken,
                  }),
              );
    return {
        ...authDraft,
        enabled: patch.enabled ?? current.enabled,
        listenHost: patch.listenHost ?? current.listenHost,
        listenPort: patch.listenPort ?? current.listenPort,
        publicBaseUrl:
            patch.publicBaseUrl === undefined
                ? current.publicBaseUrl
                : patch.publicBaseUrl,
    };
}

export function toConfigView(
    config: ControlConfig,
    restartControlRequired = false,
): ConfigView {
    return {
        control: { ...config.control },
        instances: config.instances.map((instance) => {
            const draft = toConfigInstanceDraft(instance);
            delete draft.reverseInviteReservation;
            if (draft.mcp?.auth === "token")
                draft.mcp.token = MASKED_CONFIG_TOKEN;
            return {
                ...draft,
                security: {
                    ...(instance.security.control === undefined
                        ? {}
                        : {
                              control: {
                                  ...(instance.security.control.instances === undefined
                                      ? {}
                                      : {
                                            instances: [
                                                ...instance.security.control.instances,
                                            ],
                                        }),
                              },
                          }),
                    effectiveMode: instance.security.mode,
                    mode: instance.security.mode,
                    remote: [...resolveRemoteInstanceAcl(instance.security.remote)],
                },
            };
        }) as unknown as ConfigView["instances"],
        mcp: {
            ...config.mcp,
            oauth2:
                config.mcp.oauth2.approval === "token"
                    ? {
                          ...config.mcp.oauth2,
                          token:
                              config.mcp.oauth2.token === undefined
                                  ? undefined
                                  : MASKED_CONFIG_TOKEN,
                      }
                    : { ...config.mcp.oauth2 },
        },
        ...(config.network === undefined
            ? {}
            : {
                  network: {
                      ...config.network,
                      advertisePorts: [...config.network.advertisePorts],
                      excludeInterfaces: [...config.network.excludeInterfaces],
                      iceCandidates: [...(config.network.iceCandidates ?? [])],
                      includeInterfaces: [...config.network.includeInterfaces],
                      stunServers: [...config.network.stunServers],
                  },
              }),
        restartControlRequired,
        web: toWebView(config.web),
    };
}

function toWebView(web: ControlGlobalConfig["web"]): ConfigWebView {
    const auth = web.auth;
    return {
        auth: auth.mode,
        enabled: web.enabled,
        listenHost: web.listenHost,
        listenPort: web.listenPort,
        oauth2:
            auth.mode === "oauth2"
                ? {
                      ...auth.oauth2,
                      requiredScopes: [...auth.oauth2.requiredScopes],
                  }
                : undefined,
        publicBaseUrl: web.publicBaseUrl,
        token: auth.mode === "token" ? MASKED_CONFIG_TOKEN : undefined,
    };
}

export function toConfigInstanceDraft(
    instance: ControlInstanceConfig,
): ConfigInstanceDraft {
    return {
        approvalPolicy: cloneApprovalPolicy(instance.approvalPolicy),
        alerts: cloneAlerts(instance.alerts),
        container:
            instance.container === undefined
                ? undefined
                : cloneContainer(instance.container),
        ...(instance.createdAt === undefined
            ? {}
            : { createdAt: instance.createdAt }),
        ...(instance.description === undefined
            ? {}
            : { description: instance.description }),
        dockerBinary: instance.dockerBinary,
        enabled: instance.enabled,
        env: cloneOptionalRecord(instance.env),
        ...(instance.execution === undefined
            ? {}
            : { execution: normalizeExecution(instance.execution) }),
        ...(instance.extensions === undefined
            ? {}
            : {
                  extensions: normalizeInstanceExtensions(instance.extensions),
              }),
        ...(instance.id === undefined ? {} : { id: instance.id }),
        logs: cloneOptionalRecord(instance.logs),
        mcp: {
            ...toInstanceMcpAuthDraft(instance.mcp.auth),
            enabled: instance.mcp.enabled,
            path: instance.mcp.path,
        },
        name: instance.name,
        podmanBinary: instance.podmanBinary,
        provider: instance.provider,
        ...(instance.provider === "reverse" && instance.reverseInviteReservation !== undefined ? { reverseInviteReservation: instance.reverseInviteReservation } : {}),
        security: {
            ...(instance.security.control === undefined
                ? {}
                : {
                      control: {
                          ...(instance.security.control.instances === undefined
                              ? {}
                              : {
                                    instances: [
                                        ...instance.security.control.instances,
                                    ],
                                }),
                      },
                  }),
            mode: instance.security.mode,
            ...(instance.security.remote === undefined
                ? {}
                : { remote: [...instance.security.remote] }),
        },
        ssh: instance.ssh === undefined ? undefined : { ...instance.ssh },
        ...(instance.tags === undefined || instance.tags.length === 0
            ? {}
            : { tags: [...instance.tags] }),
        tools: cloneTools(instance.tools),
        workspace: { ...instance.workspace },
    };
}

function normalizeSecurityRemote(
    value: ControlSecurityRemoteInput | undefined,
    fallback: readonly string[],
): string[] {
    if (value === undefined) return [...fallback];
    if (value === "*") return ["*"];
    const unique = deduplicate(value);
    return unique.includes("*") ? ["*"] : unique;
}

function normalizeSecurityControl(
    value: ControlInstanceSecurityControlDraft | undefined,
): ControlInstanceSecurityControlConfig | undefined {
    if (value === undefined || value.instances === undefined) return undefined;
    return {
        instances: normalizeSecurityControlInstances(value.instances),
    };
}

function normalizeSecurityControlInstances(
    value: ControlSecurityControlInstancesInput,
): ControlInstanceAdminOperation[] {
    if (value === "*") {
        return [...CONTROL_INSTANCE_ADMIN_OPERATIONS];
    }
    const seen = new Set<ControlInstanceAdminOperation>();
    for (const entry of value) {
        if (isControlInstanceAdminOperation(entry)) {
            seen.add(entry);
        }
    }
    return CONTROL_INSTANCE_ADMIN_OPERATIONS.filter((op) => seen.has(op));
}

function normalizeExecution(execution: ControlInstanceConfig["execution"] | ConfigInstanceDraft["execution"]): ControlInstanceConfig["execution"] {
    if (execution === undefined) return undefined;
    const environment = execution.environment?.map((entry, index) => {
        if (!Number.isInteger(entry.order) || entry.order < 1 || entry.order > 999)
            throw configInputError("normalize", ["execution", "environment", index, "order"], "config.execution.order", "must be an integer from 1 to 999");
        if (!/^[a-z][a-z0-9-]*$/.test(entry.name))
            throw configInputError("normalize", ["execution", "environment", index, "name"], "config.execution.name", "must match /^[a-z][a-z0-9-]*$/");
        if (entry.content === undefined || entry.content === "")
            throw configInputError("normalize", ["execution", "environment", index, "content"], "config.execution.content", "must be JSON content");
        return structuredClone(entry);
    });
    if (environment !== undefined) {
        const orders = new Set<number>();
        for (const [index, entry] of environment.entries()) {
            if (orders.has(entry.order)) throw configInputError("normalize", ["execution", "environment", index, "order"], "config.execution.orderDuplicate", "must be unique");
            orders.add(entry.order);
        }
        environment.sort((left, right) => left.order - right.order);
    }
    const sandbox = execution.sandbox === undefined ? undefined : (() => {
        if (!/^[a-z][a-z0-9-]*$/.test(execution.sandbox!.name)) throw configInputError("normalize", ["execution", "sandbox", "name"], "config.execution.name", "must match /^[a-z][a-z0-9-]*$/");
        if (execution.sandbox!.content === undefined || execution.sandbox!.content === "")
            throw configInputError("normalize", ["execution", "sandbox", "content"], "config.execution.content", "must be JSON content");
        validateBuiltinSandboxContent(execution.sandbox!.name, execution.sandbox!.content);
        return structuredClone(execution.sandbox);
    })();
    return { ...(environment === undefined ? {} : { environment }), ...(sandbox === undefined ? {} : { sandbox }) };
}

const DECLARATIVE_SANDBOX_NAMES = new Set(["auto", "landlock", "seatbelt"]);
const DECLARATIVE_SANDBOX_PROFILES = new Set(["workspace-write", "read-only", "strict"]);
const DECLARATIVE_SANDBOX_KEYS = new Set([
    "profile",
    "allowRead",
    "allowWrite",
    "restrictNetwork",
    "allowTcpConnect",
    "failClosed",
]);

function validateBuiltinSandboxContent(name: string, content: unknown): void {
    if (name === "bubblewrap") {
        if (typeof content !== "object" || content === null || Array.isArray(content)) {
            throw configInputError("normalize", ["execution", "sandbox", "content"], "config.execution.sandbox.content", "bubblewrap content must be a JSON object");
        }
        const args = (content as Record<string, unknown>).args;
        if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) {
            throw configInputError("normalize", ["execution", "sandbox", "content", "args"], "config.execution.sandbox.args", "bubblewrap content.args must be a string array");
        }
        return;
    }
    if (!DECLARATIVE_SANDBOX_NAMES.has(name)) return;
    if (content === null) return;
    if (typeof content !== "object" || Array.isArray(content)) {
        throw configInputError("normalize", ["execution", "sandbox", "content"], "config.execution.sandbox.content", `${name} sandbox content must be a JSON object`);
    }
    const record = content as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!DECLARATIVE_SANDBOX_KEYS.has(key)) {
            throw configInputError("normalize", ["execution", "sandbox", "content", key], "config.field.unknown", `unknown ${name} sandbox option "${key}"`);
        }
    }
    if (record.profile !== undefined && (typeof record.profile !== "string" || !DECLARATIVE_SANDBOX_PROFILES.has(record.profile))) {
        throw configInputError("normalize", ["execution", "sandbox", "content", "profile"], "config.execution.sandbox.profile", "must be one of workspace-write, read-only, strict");
    }
    for (const listKey of ["allowRead", "allowWrite"] as const) {
        const value = record[listKey];
        if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0))) {
            throw configInputError("normalize", ["execution", "sandbox", "content", listKey], "config.execution.sandbox.paths", `${listKey} must be an array of non-empty path strings`);
        }
    }
    for (const boolKey of ["restrictNetwork", "failClosed"] as const) {
        const value = record[boolKey];
        if (value !== undefined && typeof value !== "boolean") {
            throw configInputError("normalize", ["execution", "sandbox", "content", boolKey], "config.execution.sandbox.boolean", `${boolKey} must be a boolean`);
        }
    }
    if (record.allowTcpConnect !== undefined) {
        const ports = record.allowTcpConnect;
        if (!Array.isArray(ports) || !ports.every((port) => typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535)) {
            throw configInputError("normalize", ["execution", "sandbox", "content", "allowTcpConnect"], "config.execution.sandbox.ports", "allowTcpConnect must be an array of TCP port integers (1..65535)");
        }
    }
}

function normalizeInstanceMcpAuth(
    draft:
        Pick<ConfigInstanceMcpDraft, "auth" | "oauth2" | "token"> | undefined,
): ControlMcpAuthConfig {
    if (draft?.auth === undefined || draft.auth === "none")
        return { mode: "none" };
    if (draft.auth === "token") return { mode: "token", token: draft.token! };
    return {
        mode: "oauth2",
        oauth2: {
            documentationUrl: draft.oauth2!.documentationUrl,
            requiredScopes: deduplicate(draft.oauth2!.requiredScopes ?? []),
            resourceName: draft.oauth2!.resourceName,
        },
    };
}

function toInstanceMcpAuthDraft(
    auth: ControlMcpAuthConfig,
): Partial<Pick<ConfigInstanceMcpDraft, "auth" | "oauth2" | "token">> {
    if (auth.mode === "none") return { auth: "none" };
    if (auth.mode === "token") return { auth: "token", token: auth.token };
    return {
        auth: "oauth2",
        oauth2: {
            ...auth.oauth2,
            requiredScopes: [...auth.oauth2.requiredScopes],
        },
    };
}

function normalizeGlobalMcpOAuth2(
    draft: ConfigGlobalMcpOAuth2Draft | undefined,
): ControlGlobalConfig["mcp"]["oauth2"] {
    if (draft === undefined) return { approval: "tui" };
    const approval = draft.approval ?? "token";
    if (approval === "tui") return { approval };
    return {
        approval,
        ...(draft.token === undefined ? {} : { token: draft.token }),
    };
}

function toGlobalMcpOAuth2Draft(
    config: ControlGlobalConfig["mcp"]["oauth2"],
): ConfigGlobalMcpOAuth2Draft {
    return config.approval === "tui"
        ? { approval: "tui" }
        : {
              approval: "token",
              ...(config.token === undefined ? {} : { token: config.token }),
          };
}

function normalizeWebAuth(
    draft:
        | {
              auth?: ControlWebAuthMode;
              oauth2?: ConfigWebOAuth2Draft;
              token?: string;
          }
        | undefined,
): ControlWebAuthConfig {
    if (draft?.auth === undefined || draft.auth === "none")
        return { mode: "none" };
    if (draft.auth === "token") return { mode: "token", token: draft.token! };
    return {
        mode: "oauth2",
        oauth2: {
            documentationUrl: draft.oauth2!.documentationUrl,
            requiredScopes: deduplicate(draft.oauth2!.requiredScopes ?? []),
            resourceName: draft.oauth2!.resourceName,
        },
    };
}

function toWebAuthDraft(auth: ControlWebAuthConfig): {
    auth: ControlWebAuthMode;
    oauth2?: ConfigWebOAuth2Draft;
    token?: string;
} {
    if (auth.mode === "none") return { auth: "none" };
    if (auth.mode === "token") return { auth: "token", token: auth.token };
    return {
        auth: "oauth2",
        oauth2: {
            ...auth.oauth2,
            requiredScopes: [...auth.oauth2.requiredScopes],
        },
    };
}

function normalizePublicBaseUrl(
    value: string | null | undefined,
    listenHost: string,
    listenPort: number,
): string {
    const source = value === null ? undefined : value;
    if (source === undefined)
        return `http://${formatUrlHost(listenHost)}:${listenPort}`;
    if (/^https?:\/\//iu.test(source)) return source;
    return `http://${formatUrlHost(source)}:${listenPort}`;
}

function normalizeMcpPublicBaseUrl(
    value: string | null | undefined,
    listenHost: string,
    listenPort: number,
): string | undefined {
    return value === null
        ? undefined
        : normalizePublicBaseUrl(value, listenHost, listenPort);
}

function formatUrlHost(value: string): string {
    return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

function normalizeContainer(
    draft: InstanceContainerDraft,
    instanceName: string,
    context: ConfigNormalizeContext,
): InstanceContainerConfig {
    const defaultContainerName = `devshell-${instanceName}`;
    switch (draft.mode) {
        case "preset": {
            const preset = context.containerPresets.find(
                (entry) => entry.preset === draft.preset,
            );
            if (preset === undefined) {
                throw configInputError(
                    "normalize",
                    ["container", "preset"],
                    "config.container.presetUnknown",
                    `must be one of ${context.containerPresets.map((entry) => entry.preset).join(", ")}`,
                );
            }
            return {
                ...normalizeManagedContainer(draft, defaultContainerName),
                image: draft.image ?? preset.image,
                mode: "preset",
                preset: draft.preset,
            };
        }
        case "dockerfile":
            return {
                ...normalizeManagedContainer(draft, defaultContainerName),
                build: {
                    context: draft.build.context,
                    dockerfile: draft.build.dockerfile,
                    tag: draft.build.tag ?? `devshell-${instanceName}:latest`,
                },
                mode: "dockerfile",
            };
        case "compose":
            return {
                compose: { ...draft.compose },
                mode: "compose",
            };
        case "existingImage":
            return {
                ...normalizeManagedContainer(draft, defaultContainerName),
                image: draft.image,
                mode: "existingImage",
            };
        case "existingStoppedContainer":
            return {
                adoptLifecycle: draft.adoptLifecycle,
                containerName: draft.containerName,
                mode: "existingStoppedContainer",
            };
    }
}

function normalizeManagedContainer(
    draft: Extract<
        InstanceContainerDraft,
        { mode: "preset" | "dockerfile" | "existingImage" }
    >,
    defaultContainerName: string,
) {
    return {
        containerName: draft.containerName ?? defaultContainerName,
        env: cloneNonEmptyRecord(draft.env),
        mounts:
            draft.mounts === undefined || draft.mounts.length === 0
                ? undefined
                : draft.mounts.map((mount) => ({ ...mount })),
        network: draft.network,
        user: draft.user,
    };
}

function cloneContainer<T extends InstanceContainerConfig>(container: T): T {
    switch (container.mode) {
        case "preset":
        case "existingImage":
            return {
                ...container,
                env: cloneOptionalRecord(container.env),
                mounts: container.mounts?.map((mount) => ({ ...mount })),
            } as T;
        case "dockerfile":
            return {
                ...container,
                build: { ...container.build },
                env: cloneOptionalRecord(container.env),
                mounts: container.mounts?.map((mount) => ({ ...mount })),
            } as T;
        case "compose":
            return { ...container, compose: { ...container.compose } } as T;
        case "existingStoppedContainer":
            return { ...container } as T;
    }
}

function cloneApprovalPolicy(
    policy: ApprovalPolicy | undefined,
): ApprovalPolicy | undefined {
    return policy === undefined
        ? undefined
        : {
              mode: policy.mode,
              rules: policy.rules?.map((rule) => ({ ...rule })),
          };
}

function cloneTools(
    tools: ControlInstanceToolsConfig | undefined,
): ControlInstanceToolsConfig | undefined {
    return tools === undefined
        ? undefined
        : {
              scheduler:
                  tools.scheduler === undefined
                      ? undefined
                      : {
                            ...tools.scheduler,
                            byTool:
                                tools.scheduler.byTool === undefined
                                    ? undefined
                                    : Object.fromEntries(
                                          Object.entries(
                                              tools.scheduler.byTool,
                                          ).map(([name, limits]) => [
                                              name,
                                              { ...limits },
                                          ]),
                                      ),
                        },
          };
}

function cloneAlerts(
    alerts: ControlInstanceAlertsConfig | undefined,
): ControlInstanceAlertsConfig | undefined {
    return alerts === undefined
        ? undefined
        : {
              ...alerts,
              scripts: alerts.scripts?.map((script) => ({
                  ...script,
                  command: [...script.command],
              })),
          };
}

function cloneOptionalRecord<T>(record: T | undefined): T | undefined {
    return record === undefined ? undefined : ({ ...record } as T);
}

function cloneNonEmptyRecord(
    record: Record<string, string> | undefined,
): Record<string, string> | undefined {
    return record === undefined || Object.keys(record).length === 0
        ? undefined
        : { ...record };
}

function deduplicate<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}

function normalizeAdditionalBaseUrls(
    values: readonly string[] | null | undefined,
): string[] | undefined {
    if (values === undefined || values === null) return undefined;
    const normalized = deduplicate(
        values.map((entry) => entry.trim()).filter((entry) => entry.length > 0),
    );
    return normalized.length === 0 ? undefined : normalized;
}

function applyNullable<T>(
    value: T | null | undefined,
    fallback: T | undefined,
): T | undefined {
    return value === undefined ? fallback : value === null ? undefined : value;
}

function normalizeInstanceExtensions(
    extensions: ConfigInstanceDraft["extensions"],
): ControlInstanceExtensionsConfig | undefined {
    if (extensions === undefined) return undefined;
    const normalized: ControlInstanceExtensionsConfig = {};
    for (const extensionId of Object.keys(extensions).sort()) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(extensionId)) {
            throw configInputError(
                "normalize",
                ["extensions", extensionId],
                "config.extensions.idInvalid",
                `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
            );
        }
        const entry = extensions[extensionId];
        if (entry === undefined || entry.enabled === undefined) continue;
        normalized[extensionId] = { enabled: entry.enabled };
    }
    return Object.keys(normalized).length === 0 ? undefined : normalized;
}

function applyInstanceExtensionsPatch(
    base: ConfigInstanceDraft["extensions"],
    patch: ConfigInstancePatch["extensions"],
): ConfigInstanceDraft["extensions"] {
    if (patch === undefined) return base;
    if (patch === null) return undefined;
    const merged: Record<string, { enabled?: boolean }> = {};
    if (base !== undefined) {
        for (const [id, value] of Object.entries(base)) {
            merged[id] = { ...value };
        }
    }
    for (const [id, value] of Object.entries(patch)) {
        if (value === null) {
            delete merged[id];
            continue;
        }
        if (value.enabled === undefined) {
            continue;
        }
        merged[id] = { enabled: value.enabled };
    }
    return Object.keys(merged).length === 0 ? undefined : merged;
}

function assertAbsent(
    value: unknown,
    path: readonly string[],
    provider: string,
): void {
    if (value !== undefined) {
        throw configInputError(
            "normalize",
            path,
            "config.instance.providerField",
            `is not supported for provider ${provider}`,
        );
    }
}
