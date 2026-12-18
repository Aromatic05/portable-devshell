import { configInputError } from "./Error.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    DEFAULT_REMOTE_INSTANCE_ACL,
    defaultConfigNormalizeContext,
    INSTANCE_EXTENSION_ID_PATTERN,
    isControlInstanceAdminOperation,
    MASKED_CONFIG_TOKEN,
    resolveRemoteInstanceAcl,
    type ConfigControlPatch,
    type ConfigDraft,
    type ConfigGlobalDraft,
    type ConfigGlobalMcpOAuth2Draft,
    type ConfigInstanceDraft,
    type ConfigInstanceMcpDraft,
    type ConfigInstancePatch,
    type ConfigMcpPatch,
    type ConfigNormalizeContext,
    type ConfigView,
    type ConfigWebOAuth2Draft,
    type ConfigWebPatch,
    type ConfigWebView,
    type ControlConfig,
    type ControlGlobalConfig,
    type ControlInstanceAdminOperation,
    type ControlInstanceConfig,
    type ControlInstanceExtensionsConfig,
    type ControlInstanceSecurityControlConfig,
    type ControlInstanceSecurityControlDraft,
    type ControlMcpAuthConfig,
    type ControlSecurityControlInstancesInput,
    type ControlSecurityRemoteInput,
    type ControlWebAuthConfig,
    type ControlWebAuthMode,
    type InstanceContainerConfig,
    type InstanceContainerDraft,
} from "./Model.js";

const NULLABLE_INSTANCE_FIELDS = [
    "approvalPolicy",
    "alerts",
    "description",
    "env",
    "logs",
    "tags",
    "tools",
] as const;
const PROVIDER_SCOPED_NULLABLE_FIELDS = [
    "container",
    "dockerBinary",
    "podmanBinary",
    "ssh",
] as const;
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

const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
    value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>);
const optStr = <K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> =>
    value === undefined || value.length === 0
        ? {}
        : ({ [key]: value } as Partial<Record<K, string>>);
const cloneOpt = <T>(value: T | undefined): T | undefined =>
    value === undefined ? undefined : structuredClone(value);
const cloneNonEmpty = (rec: Record<string, string> | undefined) =>
    rec && Object.keys(rec).length > 0 ? { ...rec } : undefined;
const dedupe = <T>(values: readonly T[]): T[] => [...new Set(values)];
const applyNullable = <T>(value: T | null | undefined, fallback: T | undefined): T | undefined =>
    value === undefined ? fallback : value === null ? undefined : value;
const unmaskToken = (candidate: string | undefined, currentToken: string | undefined) =>
    candidate === MASKED_CONFIG_TOKEN ? currentToken : candidate;
const formatUrlHost = (value: string) =>
    value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;

export function createDefaultControlConfig(): ControlConfig {
    return normalizeConfigDraft({ instances: [], mcp: { oauth2: { approval: "token" } } });
}

export function normalizeConfigDraft(
    draft: ConfigDraft,
    context: ConfigNormalizeContext = defaultConfigNormalizeContext,
): ControlConfig {
    return {
        ...normalizeConfigGlobalDraft(draft),
        instances: (draft.instances ?? []).map((instance) =>
            normalizeConfigInstanceDraft(instance, context),
        ),
    };
}

export function normalizeConfigGlobalDraft(draft: ConfigGlobalDraft): ControlGlobalConfig {
    const isUnified = draft.network?.mode === "unified";
    const netHost = isUnified
        ? (draft.network?.listenHost ?? draft.mcp?.listenHost ?? "0.0.0.0")
        : draft.network?.listenHost;
    const netPort = isUnified
        ? (draft.network?.listenPort ?? draft.mcp?.listenPort ?? 17890)
        : draft.network?.listenPort;
    const netPublicBaseUrl =
        draft.network?.publicBaseUrl === null
            ? undefined
            : draft.network?.publicBaseUrl?.trim() || undefined;
    const mcpHost = draft.mcp?.listenHost ?? (isUnified ? netHost! : "127.0.0.1");
    const mcpPort = draft.mcp?.listenPort ?? (isUnified ? netPort! : 17890);
    const webHost = draft.web?.listenHost ?? mcpHost;
    const webPort = draft.web?.listenPort ?? mcpPort;
    const additionalBaseUrls =
        draft.mcp?.additionalBaseUrls == null
            ? undefined
            : (() => {
                  const list = dedupe(
                      draft.mcp.additionalBaseUrls.map((e) => e.trim()).filter(Boolean),
                  );
                  return list.length === 0 ? undefined : list;
              })();

    return {
        control: {
            artifactDirectTransfer: draft.control?.artifactDirectTransfer ?? false,
            ...optStr("defaultInstance", draft.control?.defaultInstance),
            logLevel: draft.control?.logLevel ?? "info",
        },
        mcp: {
            ...opt("additionalBaseUrls", additionalBaseUrls),
            enabled: draft.mcp?.enabled ?? false,
            listenHost: mcpHost,
            listenPort: mcpPort,
            ...opt("modelOutput", cloneOpt(draft.mcp?.modelOutput)),
            oauth2: normalizeGlobalMcpOAuth2(draft.mcp?.oauth2),
            publicBaseUrl: normalizeMcpPublicBaseUrl(
                draft.mcp?.publicBaseUrl === undefined && isUnified
                    ? netPublicBaseUrl
                    : draft.mcp?.publicBaseUrl,
                mcpHost,
                mcpPort,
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
                      ...opt("listenHost", netHost),
                      ...opt("listenPort", netPort),
                      mode: draft.network.mode ?? "legacy",
                      ...opt("publicBaseUrl", netPublicBaseUrl),
                      stunServers: [...(draft.network.stunServers ?? [])],
                      ...opt("udpPortMax", draft.network.udpPortMax ?? undefined),
                      ...opt("udpPortMin", draft.network.udpPortMin ?? undefined),
                  },
              }),
        web: {
            auth: normalizeAuth(draft.web),
            enabled: draft.web?.enabled ?? false,
            listenHost: webHost,
            listenPort: webPort,
            publicBaseUrl: normalizePublicBaseUrl(
                draft.web?.publicBaseUrl === undefined && isUnified
                    ? netPublicBaseUrl
                    : draft.web?.publicBaseUrl,
                webHost,
                webPort,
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
    const tags = draft.tags === undefined ? [] : dedupe(draft.tags);
    const common = {
        approvalPolicy: cloneOpt(draft.approvalPolicy),
        alerts: cloneOpt(draft.alerts),
        ...optStr("createdAt", draft.createdAt),
        ...optStr("description", draft.description),
        enabled: draft.enabled ?? context.defaultEnabled,
        env: cloneNonEmpty(draft.env),
        ...opt("execution", normalizeExecution(draft.execution)),
        ...opt("extensions", normalizeInstanceExtensions(draft.extensions)),
        ...(draft.id ? { id: draft.id.toLowerCase() } : {}),
        logs: cloneOpt(draft.logs),
        mcp: {
            auth: normalizeAuth(draft.mcp),
            enabled: draft.mcp?.enabled ?? context.defaultMcpEnabled,
            path: expectedMcpPath,
        },
        name: draft.name,
        security: {
            ...opt("control", normalizeSecurityControl(draft.security?.control)),
            mode: draft.security?.mode ?? context.defaultSecurityMode,
            remote: normalizeSecurityRemote(
                draft.security?.remote,
                context.defaultSecurityRemote ?? DEFAULT_REMOTE_INSTANCE_ACL,
            ),
        },
        ...(tags.length === 0 ? {} : { tags }),
        tools: cloneOpt(draft.tools),
        workspace: {
            enabled: draft.workspace?.enabled ?? false,
            inlineToolCalls: draft.workspace?.inlineToolCalls ?? false,
        },
    };

    if (draft.provider !== "reverse")
        assertAbsentFields(draft, ["reverseInviteReservation"], draft.provider);
    switch (draft.provider) {
        case "local":
        case "reverse":
            assertAbsentFields(
                draft,
                ["container", "ssh", "dockerBinary", "podmanBinary"],
                draft.provider,
            );
            return draft.provider === "reverse"
                ? {
                      ...common,
                      provider: "reverse",
                      ...opt("reverseInviteReservation", draft.reverseInviteReservation),
                  }
                : { ...common, provider: "local" };
        case "ssh":
            assertAbsentFields(
                draft,
                ["container", "dockerBinary", "podmanBinary"],
                draft.provider,
            );
            if (draft.ssh?.command === undefined) {
                throw configInputError(
                    "normalize",
                    ["ssh", "command"],
                    "config.instance.sshCommandRequired",
                    "is required",
                );
            }
            return { ...common, provider: "ssh", ssh: { command: draft.ssh.command } };
        case "docker":
        case "podman": {
            assertAbsentFields(
                draft,
                ["ssh", draft.provider === "docker" ? "podmanBinary" : "dockerBinary"],
                draft.provider,
            );
            if (draft.container === undefined) {
                throw configInputError(
                    "normalize",
                    ["container"],
                    "config.instance.containerRequired",
                    `is required for ${draft.provider}`,
                );
            }
            const container = normalizeContainer(draft.container, draft.name, context);
            return draft.provider === "docker"
                ? { ...common, container, dockerBinary: draft.dockerBinary, provider: "docker" }
                : { ...common, container, podmanBinary: draft.podmanBinary, provider: "podman" };
        }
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
                  token: unmaskToken(
                      patch.mcp.token,
                      current.mcp.auth.mode === "token" ? current.mcp.auth.token : undefined,
                  ),
              };

    const next: ConfigInstanceDraft = {
        ...base,
        enabled: patch.enabled ?? base.enabled,
        ...(patch.execution === undefined
            ? {}
            : { execution: applyNullable(patch.execution, base.execution) }),
        extensions: applyInstanceExtensionsPatch(base.extensions, patch.extensions),
        mcp:
            mcpPatch === undefined
                ? base.mcp
                : {
                      ...toAuthDraft(
                          mcpPatch.auth === undefined
                              ? normalizeAuth(base.mcp)
                              : normalizeAuth({
                                    auth: mcpPatch.auth,
                                    oauth2: mcpPatch.oauth2,
                                    token: mcpPatch.token,
                                }),
                      ),
                      enabled: mcpPatch.enabled ?? base.mcp?.enabled,
                      path: applyNullable(mcpPatch.path, base.mcp?.path),
                  },
        provider,
        reverseInviteReservation: providerChanged ? undefined : base.reverseInviteReservation,
        security:
            patch.security === undefined
                ? base.security
                : {
                      ...opt(
                          "control",
                          applySecurityControlPatch(base.security?.control, patch.security.control),
                      ),
                      mode: patch.security.mode ?? base.security?.mode,
                      ...opt(
                          "remote",
                          patch.security.remote === undefined
                              ? base.security?.remote
                              : normalizeSecurityRemote(
                                    patch.security.remote,
                                    DEFAULT_REMOTE_INSTANCE_ACL,
                                ),
                      ),
                  },
        workspace:
            patch.workspace === undefined
                ? base.workspace
                : {
                      enabled: patch.workspace.enabled ?? base.workspace?.enabled,
                      inlineToolCalls:
                          patch.workspace.inlineToolCalls ?? base.workspace?.inlineToolCalls,
                  },
    };
    const mutable = next as unknown as Record<string, unknown>;
    const patchRec = patch as Record<string, unknown>;
    const baseRec = base as unknown as Record<string, unknown>;
    for (const key of NULLABLE_INSTANCE_FIELDS)
        mutable[key] = applyNullable(patchRec[key], baseRec[key]);
    for (const key of PROVIDER_SCOPED_NULLABLE_FIELDS)
        mutable[key] = applyNullable(patchRec[key], providerChanged ? undefined : baseRec[key]);
    return next;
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
                  token: unmaskToken(
                      patch.oauth2.token,
                      current.oauth2.approval === "token" ? current.oauth2.token : undefined,
                  ),
              });
    return {
        additionalBaseUrls:
            patch.additionalBaseUrls === undefined
                ? current.additionalBaseUrls
                : patch.additionalBaseUrls,
        enabled: patch.enabled ?? current.enabled,
        listenHost: patch.listenHost ?? current.listenHost,
        listenPort: patch.listenPort ?? current.listenPort,
        modelOutput: applyNullable(patch.modelOutput, current.modelOutput),
        oauth2:
            oauth2.approval === "tui"
                ? { approval: "tui" }
                : { approval: "token", ...opt("token", oauth2.token) },
        publicBaseUrl:
            patch.publicBaseUrl === undefined ? current.publicBaseUrl : patch.publicBaseUrl,
    };
}

export function applyConfigControlPatch(
    current: ControlGlobalConfig["control"],
    patch: ConfigControlPatch,
): ConfigGlobalDraft["control"] {
    return {
        artifactDirectTransfer: patch.artifactDirectTransfer ?? current.artifactDirectTransfer,
        ...opt("defaultInstance", applyNullable(patch.defaultInstance, current.defaultInstance)),
        logLevel: patch.logLevel ?? current.logLevel,
    };
}

export function applyConfigWebPatch(
    current: ControlGlobalConfig["web"],
    patch: ConfigWebPatch,
): ConfigGlobalDraft["web"] {
    const resolvedToken = unmaskToken(
        patch.token,
        current.auth.mode === "token" ? current.auth.token : undefined,
    );
    const authDraft = toAuthDraft(
        patch.auth === undefined
            ? current.auth
            : normalizeAuth({ auth: patch.auth, oauth2: patch.oauth2, token: resolvedToken }),
    );
    return {
        ...authDraft,
        enabled: patch.enabled ?? current.enabled,
        listenHost: patch.listenHost ?? current.listenHost,
        listenPort: patch.listenPort ?? current.listenPort,
        publicBaseUrl:
            patch.publicBaseUrl === undefined ? current.publicBaseUrl : patch.publicBaseUrl,
    };
}

export function toConfigView(config: ControlConfig, restartControlRequired = false): ConfigView {
    const { auth } = config.web;
    const web: ConfigWebView = {
        auth: auth.mode,
        enabled: config.web.enabled,
        listenHost: config.web.listenHost,
        listenPort: config.web.listenPort,
        oauth2:
            auth.mode === "oauth2"
                ? { ...auth.oauth2, requiredScopes: [...auth.oauth2.requiredScopes] }
                : undefined,
        publicBaseUrl: config.web.publicBaseUrl,
        token: auth.mode === "token" ? MASKED_CONFIG_TOKEN : undefined,
    };
    return {
        control: { ...config.control },
        instances: config.instances.map((instance) => {
            const draft = toConfigInstanceDraft(instance);
            delete draft.reverseInviteReservation;
            if (draft.mcp?.auth === "token") draft.mcp.token = MASKED_CONFIG_TOKEN;
            return {
                ...draft,
                security: {
                    ...opt("control", cloneSecurityControl(instance.security.control)),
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
        web,
    };
}

export function toConfigInstanceDraft(instance: ControlInstanceConfig): ConfigInstanceDraft {
    return {
        approvalPolicy: cloneOpt(instance.approvalPolicy),
        alerts: cloneOpt(instance.alerts),
        container: cloneOpt(instance.container),
        ...opt("createdAt", instance.createdAt),
        ...opt("description", instance.description),
        dockerBinary: instance.dockerBinary,
        enabled: instance.enabled,
        env: cloneOpt(instance.env),
        ...opt("execution", normalizeExecution(instance.execution)),
        ...opt("extensions", normalizeInstanceExtensions(instance.extensions)),
        ...opt("id", instance.id),
        logs: cloneOpt(instance.logs),
        mcp: {
            ...toAuthDraft(instance.mcp.auth),
            enabled: instance.mcp.enabled,
            path: instance.mcp.path,
        },
        name: instance.name,
        podmanBinary: instance.podmanBinary,
        provider: instance.provider,
        ...(instance.provider === "reverse"
            ? opt("reverseInviteReservation", instance.reverseInviteReservation)
            : {}),
        security: {
            ...opt("control", cloneSecurityControl(instance.security.control)),
            mode: instance.security.mode,
            ...(instance.security.remote === undefined
                ? {}
                : { remote: [...instance.security.remote] }),
        },
        ssh: cloneOpt(instance.ssh),
        ...(instance.tags && instance.tags.length > 0 ? { tags: [...instance.tags] } : {}),
        tools: cloneOpt(instance.tools),
        workspace: { ...instance.workspace },
    };
}

function normalizeSecurityRemote(
    value: ControlSecurityRemoteInput | undefined,
    fallback: readonly string[],
): string[] {
    if (value === undefined) return [...fallback];
    if (value === "*") return ["*"];
    const unique = dedupe(value);
    return unique.includes("*") ? ["*"] : unique;
}

function normalizeSecurityControlInstances(
    value: ControlSecurityControlInstancesInput,
): ControlInstanceAdminOperation[] {
    if (value === "*") return [...CONTROL_INSTANCE_ADMIN_OPERATIONS];
    const seen = new Set(value.filter(isControlInstanceAdminOperation));
    return CONTROL_INSTANCE_ADMIN_OPERATIONS.filter((op) => seen.has(op));
}

function normalizeSecurityControl(
    value: ControlInstanceSecurityControlDraft | undefined,
): ControlInstanceSecurityControlConfig | undefined {
    return value?.instances === undefined
        ? undefined
        : { instances: normalizeSecurityControlInstances(value.instances) };
}

function applySecurityControlPatch(
    base: ControlInstanceSecurityControlDraft | undefined,
    patch: NonNullable<ConfigInstancePatch["security"]>["control"],
): ControlInstanceSecurityControlDraft | undefined {
    if (patch === undefined) return base;
    if (patch === null || patch.instances === null) return undefined;
    return patch.instances === undefined
        ? base
        : { instances: normalizeSecurityControlInstances(patch.instances) };
}

function cloneSecurityControl(
    control: ControlInstanceSecurityControlConfig | undefined,
): ControlInstanceSecurityControlConfig | undefined {
    return control === undefined
        ? undefined
        : control.instances === undefined
          ? {}
          : { instances: [...control.instances] };
}

function normalizeExecution(
    execution: ControlInstanceConfig["execution"] | ConfigInstanceDraft["execution"],
): ControlInstanceConfig["execution"] {
    if (execution === undefined) return undefined;
    const environment = execution.environment?.map((entry, index) => {
        if (!Number.isInteger(entry.order) || entry.order < 1 || entry.order > 999) {
            throw configInputError(
                "normalize",
                ["execution", "environment", index, "order"],
                "config.execution.order",
                "must be an integer from 1 to 999",
            );
        }
        if (!/^[a-z][a-z0-9-]*$/.test(entry.name)) {
            throw configInputError(
                "normalize",
                ["execution", "environment", index, "name"],
                "config.execution.name",
                "must match /^[a-z][a-z0-9-]*$/",
            );
        }
        if (entry.content === undefined || entry.content === "") {
            throw configInputError(
                "normalize",
                ["execution", "environment", index, "content"],
                "config.execution.content",
                "must be JSON content",
            );
        }
        return structuredClone(entry);
    });
    if (environment !== undefined) {
        const orders = new Set<number>();
        for (const [index, entry] of environment.entries()) {
            if (orders.has(entry.order)) {
                throw configInputError(
                    "normalize",
                    ["execution", "environment", index, "order"],
                    "config.execution.orderDuplicate",
                    "must be unique",
                );
            }
            orders.add(entry.order);
        }
        environment.sort((a, b) => a.order - b.order);
    }
    const sandbox =
        execution.sandbox === undefined
            ? undefined
            : (() => {
                  if (!/^[a-z][a-z0-9-]*$/.test(execution.sandbox.name)) {
                      throw configInputError(
                          "normalize",
                          ["execution", "sandbox", "name"],
                          "config.execution.name",
                          "must match /^[a-z][a-z0-9-]*$/",
                      );
                  }
                  if (execution.sandbox.content === undefined || execution.sandbox.content === "") {
                      throw configInputError(
                          "normalize",
                          ["execution", "sandbox", "content"],
                          "config.execution.content",
                          "must be JSON content",
                      );
                  }
                  validateBuiltinSandboxContent(execution.sandbox.name, execution.sandbox.content);
                  return structuredClone(execution.sandbox);
              })();
    return { ...opt("environment", environment), ...opt("sandbox", sandbox) };
}

function validateBuiltinSandboxContent(name: string, content: unknown): void {
    const base = ["execution", "sandbox", "content"] as const;
    if (name === "bubblewrap") {
        if (typeof content !== "object" || content === null || Array.isArray(content)) {
            throw configInputError(
                "normalize",
                base,
                "config.execution.sandbox.content",
                "bubblewrap content must be a JSON object",
            );
        }
        const args = (content as Record<string, unknown>).args;
        if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) {
            throw configInputError(
                "normalize",
                [...base, "args"],
                "config.execution.sandbox.args",
                "bubblewrap content.args must be a string array",
            );
        }
        return;
    }
    if (!DECLARATIVE_SANDBOX_NAMES.has(name) || content === null) return;
    if (typeof content !== "object" || Array.isArray(content)) {
        throw configInputError(
            "normalize",
            base,
            "config.execution.sandbox.content",
            `${name} sandbox content must be a JSON object`,
        );
    }
    const rec = content as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
        if (!DECLARATIVE_SANDBOX_KEYS.has(key)) {
            throw configInputError(
                "normalize",
                [...base, key],
                "config.field.unknown",
                `unknown ${name} sandbox option "${key}"`,
            );
        }
    }
    if (
        rec.profile !== undefined &&
        (typeof rec.profile !== "string" || !DECLARATIVE_SANDBOX_PROFILES.has(rec.profile))
    ) {
        throw configInputError(
            "normalize",
            [...base, "profile"],
            "config.execution.sandbox.profile",
            "must be one of workspace-write, read-only, strict",
        );
    }
    for (const k of ["allowRead", "allowWrite"] as const) {
        if (
            rec[k] !== undefined &&
            (!Array.isArray(rec[k]) ||
                !(rec[k] as unknown[]).every((i) => typeof i === "string" && i.length > 0))
        ) {
            throw configInputError(
                "normalize",
                [...base, k],
                "config.execution.sandbox.paths",
                `${k} must be an array of non-empty path strings`,
            );
        }
    }
    for (const k of ["restrictNetwork", "failClosed"] as const) {
        if (rec[k] !== undefined && typeof rec[k] !== "boolean") {
            throw configInputError(
                "normalize",
                [...base, k],
                "config.execution.sandbox.boolean",
                `${k} must be a boolean`,
            );
        }
    }
    if (rec.allowTcpConnect !== undefined) {
        const ports = rec.allowTcpConnect;
        if (
            !Array.isArray(ports) ||
            !ports.every(
                (p) => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535,
            )
        ) {
            throw configInputError(
                "normalize",
                [...base, "allowTcpConnect"],
                "config.execution.sandbox.ports",
                "allowTcpConnect must be an array of TCP port integers (1..65535)",
            );
        }
    }
}

type FlatAuthDraft = Pick<ConfigInstanceMcpDraft, "auth" | "oauth2" | "token">;
function normalizeAuth(
    draft: FlatAuthDraft | undefined,
): ControlMcpAuthConfig & ControlWebAuthConfig {
    if (draft?.auth === undefined || draft.auth === "none") return { mode: "none" };
    if (draft.auth === "token") return { mode: "token", token: draft.token! };
    return {
        mode: "oauth2",
        oauth2: {
            documentationUrl: draft.oauth2!.documentationUrl,
            requiredScopes: dedupe(draft.oauth2!.requiredScopes ?? []),
            resourceName: draft.oauth2!.resourceName,
        },
    };
}

function toAuthDraft(auth: ControlMcpAuthConfig | ControlWebAuthConfig): {
    auth: ControlWebAuthMode;
    oauth2?: ConfigWebOAuth2Draft;
    token?: string;
} {
    if (auth.mode === "none") return { auth: "none" };
    if (auth.mode === "token") return { auth: "token", token: auth.token };
    return {
        auth: "oauth2",
        oauth2: { ...auth.oauth2, requiredScopes: [...auth.oauth2.requiredScopes] },
    };
}

function normalizeGlobalMcpOAuth2(
    draft: ConfigGlobalMcpOAuth2Draft | undefined,
): ControlGlobalConfig["mcp"]["oauth2"] {
    if (draft === undefined) return { approval: "tui" };
    const approval = draft.approval ?? "token";
    return approval === "tui" ? { approval } : { approval, ...opt("token", draft.token) };
}

function normalizePublicBaseUrl(
    value: string | null | undefined,
    listenHost: string,
    listenPort: number,
): string {
    const source = value === null ? undefined : value;
    if (source === undefined) return `http://${formatUrlHost(listenHost)}:${listenPort}`;
    return /^https?:\/\//iu.test(source) ? source : `http://${formatUrlHost(source)}:${listenPort}`;
}

function normalizeMcpPublicBaseUrl(
    value: string | null | undefined,
    listenHost: string,
    listenPort: number,
): string | undefined {
    return value === null ? undefined : normalizePublicBaseUrl(value, listenHost, listenPort);
}

function normalizeContainer(
    draft: InstanceContainerDraft,
    instanceName: string,
    context: ConfigNormalizeContext,
): InstanceContainerConfig {
    const defaultName = `devshell-${instanceName}`;
    const managed = (
        d: Extract<InstanceContainerDraft, { mode: "preset" | "dockerfile" | "existingImage" }>,
    ) => ({
        containerName: d.containerName ?? defaultName,
        env: cloneNonEmpty(d.env),
        mounts: d.mounts && d.mounts.length > 0 ? d.mounts.map((m) => ({ ...m })) : undefined,
        network: d.network,
        user: d.user,
    });
    switch (draft.mode) {
        case "preset": {
            const preset = context.containerPresets.find((entry) => entry.preset === draft.preset);
            if (preset === undefined) {
                throw configInputError(
                    "normalize",
                    ["container", "preset"],
                    "config.container.presetUnknown",
                    `must be one of ${context.containerPresets.map((e) => e.preset).join(", ")}`,
                );
            }
            return {
                ...managed(draft),
                image: draft.image ?? preset.image,
                mode: "preset",
                preset: draft.preset,
            };
        }
        case "dockerfile":
            return {
                ...managed(draft),
                build: {
                    context: draft.build.context,
                    dockerfile: draft.build.dockerfile,
                    tag: draft.build.tag ?? `devshell-${instanceName}:latest`,
                },
                mode: "dockerfile",
            };
        case "compose":
            return { compose: { ...draft.compose }, mode: "compose" };
        case "existingImage":
            return { ...managed(draft), image: draft.image, mode: "existingImage" };
        case "existingStoppedContainer":
            return {
                adoptLifecycle: draft.adoptLifecycle,
                containerName: draft.containerName,
                mode: "existingStoppedContainer",
            };
    }
}

function normalizeInstanceExtensions(
    extensions: ConfigInstanceDraft["extensions"],
): ControlInstanceExtensionsConfig | undefined {
    if (extensions === undefined) return undefined;
    const normalized: ControlInstanceExtensionsConfig = {};
    for (const id of Object.keys(extensions).sort()) {
        if (!INSTANCE_EXTENSION_ID_PATTERN.test(id)) {
            throw configInputError(
                "normalize",
                ["extensions", id],
                "config.extensions.idInvalid",
                `must match ${INSTANCE_EXTENSION_ID_PATTERN.source}`,
            );
        }
        const entry = extensions[id];
        if (entry?.enabled !== undefined) normalized[id] = { enabled: entry.enabled };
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
    for (const [id, value] of Object.entries(base ?? {})) merged[id] = { ...value };
    for (const [id, value] of Object.entries(patch)) {
        if (value === null) delete merged[id];
        else if (value.enabled !== undefined) merged[id] = { enabled: value.enabled };
    }
    return Object.keys(merged).length === 0 ? undefined : merged;
}

function assertAbsentFields(
    draft: ConfigInstanceDraft,
    fields: readonly (keyof ConfigInstanceDraft)[],
    provider: string,
): void {
    for (const field of fields) {
        if (draft[field] !== undefined) {
            throw configInputError(
                "normalize",
                [field],
                "config.instance.providerField",
                `is not supported for provider ${provider}`,
            );
        }
    }
}
