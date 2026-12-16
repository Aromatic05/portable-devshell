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
    return {
        ...normalizeConfigGlobalDraft(draft),
        instances: (draft.instances ?? []).map((instance) =>
            normalizeConfigInstanceDraft(instance, context),
        ),
    };
}

export function normalizeConfigGlobalDraft(draft: ConfigGlobalDraft): ControlGlobalConfig {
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
    const mcpListenHost = draft.mcp?.listenHost ?? (isUnified ? networkListenHost! : "127.0.0.1");
    const mcpListenPort = draft.mcp?.listenPort ?? (isUnified ? networkListenPort! : 17890);
    const webListenHost = draft.web?.listenHost ?? mcpListenHost;
    const webListenPort = draft.web?.listenPort ?? mcpListenPort;
    const additionalBaseUrls = normalizeAdditionalBaseUrls(draft.mcp?.additionalBaseUrls);

    return {
        control: {
            artifactDirectTransfer: draft.control?.artifactDirectTransfer ?? false,
            ...optionalNonEmpty("defaultInstance", draft.control?.defaultInstance),
            logLevel: draft.control?.logLevel ?? "info",
        },
        mcp: {
            ...optionalField("additionalBaseUrls", additionalBaseUrls),
            enabled: draft.mcp?.enabled ?? false,
            listenHost: mcpListenHost,
            listenPort: mcpListenPort,
            ...optionalField("modelOutput", cloneOptional(draft.mcp?.modelOutput)),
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
                      ...optionalField("listenHost", networkListenHost),
                      ...optionalField("listenPort", networkListenPort),
                      mode: draft.network.mode ?? "legacy",
                      ...optionalField("publicBaseUrl", networkPublicBaseUrl),
                      stunServers: [...(draft.network.stunServers ?? [])],
                      ...optionalField("udpPortMax", draft.network.udpPortMax ?? undefined),
                      ...optionalField("udpPortMin", draft.network.udpPortMin ?? undefined),
                  },
              }),
        web: {
            auth: normalizeAuth(draft.web),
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
        throw configInputError("normalize", ["mcp", "path"], "config.instance.mcpPath", `must be ${expectedMcpPath}`);
    }

    const normalizedTags = draft.tags === undefined ? [] : deduplicate(draft.tags);
    const extensions = normalizeInstanceExtensions(draft.extensions);
    const securityControl = normalizeSecurityControl(draft.security?.control);
    const common = {
        approvalPolicy: cloneOptional(draft.approvalPolicy),
        alerts: cloneOptional(draft.alerts),
        ...optionalNonEmpty("createdAt", draft.createdAt),
        ...optionalNonEmpty("description", draft.description),
        enabled: draft.enabled ?? context.defaultEnabled,
        env: cloneNonEmptyRecord(draft.env),
        ...optionalField("execution", normalizeExecution(draft.execution)),
        ...optionalField("extensions", extensions),
        ...(draft.id === undefined || draft.id.length === 0 ? {} : { id: draft.id.toLowerCase() }),
        logs: cloneOptional(draft.logs),
        mcp: {
            auth: normalizeAuth(draft.mcp),
            enabled: draft.mcp?.enabled ?? context.defaultMcpEnabled,
            path: expectedMcpPath,
        },
        name: draft.name,
        security: {
            ...optionalField("control", securityControl),
            mode: draft.security?.mode ?? context.defaultSecurityMode,
            remote: normalizeSecurityRemote(
                draft.security?.remote,
                context.defaultSecurityRemote ?? DEFAULT_REMOTE_INSTANCE_ACL,
            ),
        },
        ...(normalizedTags.length === 0 ? {} : { tags: normalizedTags }),
        tools: cloneOptional(draft.tools),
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
            assertAbsentFields(draft, ["container", "ssh", "dockerBinary", "podmanBinary"], draft.provider);
            return draft.provider === "reverse"
                ? { ...common, provider: "reverse", ...optionalField("reverseInviteReservation", draft.reverseInviteReservation) }
                : { ...common, provider: "local" };
        case "ssh":
            assertAbsentFields(draft, ["container", "dockerBinary", "podmanBinary"], draft.provider);
            if (draft.ssh?.command === undefined) {
                throw configInputError("normalize", ["ssh", "command"], "config.instance.sshCommandRequired", "is required");
            }
            return { ...common, provider: "ssh", ssh: { command: draft.ssh.command } };
        case "docker":
        case "podman": {
            const otherBinary = draft.provider === "docker" ? "podmanBinary" : "dockerBinary";
            assertAbsentFields(draft, ["ssh", otherBinary], draft.provider);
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
    const mcpPatch = patch.mcp === undefined
        ? undefined
        : {
              ...patch.mcp,
              token: unmaskToken(patch.mcp.token, current.mcp.auth.mode === "token" ? current.mcp.auth.token : undefined),
          };

    const next: ConfigInstanceDraft = {
        ...base,
        enabled: patch.enabled ?? base.enabled,
        ...(patch.execution === undefined ? {} : { execution: applyNullable(patch.execution, base.execution) }),
        extensions: applyInstanceExtensionsPatch(base.extensions, patch.extensions),
        mcp: mcpPatch === undefined
            ? base.mcp
            : {
                  ...toAuthDraft(
                      mcpPatch.auth === undefined
                          ? normalizeAuth(base.mcp)
                          : normalizeAuth({ auth: mcpPatch.auth, oauth2: mcpPatch.oauth2, token: mcpPatch.token }),
                  ),
                  enabled: mcpPatch.enabled ?? base.mcp?.enabled,
                  path: applyNullable(mcpPatch.path, base.mcp?.path),
              },
        provider,
        reverseInviteReservation: providerChanged ? undefined : base.reverseInviteReservation,
        security: patch.security === undefined
            ? base.security
            : {
                  ...optionalField("control", applySecurityControlPatch(base.security?.control, patch.security.control)),
                  mode: patch.security.mode ?? base.security?.mode,
                  ...optionalField(
                      "remote",
                      patch.security.remote === undefined
                          ? base.security?.remote
                          : normalizeSecurityRemote(patch.security.remote, DEFAULT_REMOTE_INSTANCE_ACL),
                  ),
              },
        workspace: patch.workspace === undefined
            ? base.workspace
            : {
                  enabled: patch.workspace.enabled ?? base.workspace?.enabled,
                  inlineToolCalls: patch.workspace.inlineToolCalls ?? base.workspace?.inlineToolCalls,
              },
    };
    const mutable = next as unknown as Record<string, unknown>;
    const patchRecord = patch as Record<string, unknown>;
    const baseRecord = base as unknown as Record<string, unknown>;
    for (const key of NULLABLE_INSTANCE_FIELDS) {
        mutable[key] = applyNullable(patchRecord[key], baseRecord[key]);
    }
    for (const key of PROVIDER_SCOPED_NULLABLE_FIELDS) {
        mutable[key] = applyNullable(patchRecord[key], providerChanged ? undefined : baseRecord[key]);
    }
    return next;
}

export function applyConfigMcpPatch(
    current: ControlGlobalConfig["mcp"],
    patch: ConfigMcpPatch,
): ConfigGlobalDraft["mcp"] {
    const oauth2 = patch.oauth2 === undefined
        ? current.oauth2
        : normalizeGlobalMcpOAuth2({
              ...patch.oauth2,
              token: unmaskToken(patch.oauth2.token, current.oauth2.approval === "token" ? current.oauth2.token : undefined),
          });
    return {
        additionalBaseUrls: patch.additionalBaseUrls === undefined ? current.additionalBaseUrls : patch.additionalBaseUrls,
        enabled: patch.enabled ?? current.enabled,
        listenHost: patch.listenHost ?? current.listenHost,
        listenPort: patch.listenPort ?? current.listenPort,
        modelOutput: applyNullable(patch.modelOutput, current.modelOutput),
        oauth2: toGlobalMcpOAuth2Draft(oauth2),
        publicBaseUrl: patch.publicBaseUrl === undefined ? current.publicBaseUrl : patch.publicBaseUrl,
    };
}

export function applyConfigControlPatch(
    current: ControlGlobalConfig["control"],
    patch: ConfigControlPatch,
): ConfigGlobalDraft["control"] {
    return {
        artifactDirectTransfer: patch.artifactDirectTransfer ?? current.artifactDirectTransfer,
        ...optionalField("defaultInstance", applyNullable(patch.defaultInstance, current.defaultInstance)),
        logLevel: patch.logLevel ?? current.logLevel,
    };
}

export function applyConfigWebPatch(
    current: ControlGlobalConfig["web"],
    patch: ConfigWebPatch,
): ConfigGlobalDraft["web"] {
    const resolvedToken = unmaskToken(patch.token, current.auth.mode === "token" ? current.auth.token : undefined);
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
        publicBaseUrl: patch.publicBaseUrl === undefined ? current.publicBaseUrl : patch.publicBaseUrl,
    };
}

export function toConfigView(config: ControlConfig, restartControlRequired = false): ConfigView {
    return {
        control: { ...config.control },
        instances: config.instances.map((instance) => {
            const draft = toConfigInstanceDraft(instance);
            delete draft.reverseInviteReservation;
            if (draft.mcp?.auth === "token") draft.mcp.token = MASKED_CONFIG_TOKEN;
            return {
                ...draft,
                security: {
                    ...optionalField("control", cloneSecurityControl(instance.security.control)),
                    effectiveMode: instance.security.mode,
                    mode: instance.security.mode,
                    remote: [...resolveRemoteInstanceAcl(instance.security.remote)],
                },
            };
        }) as unknown as ConfigView["instances"],
        mcp: {
            ...config.mcp,
            oauth2: config.mcp.oauth2.approval === "token"
                ? { ...config.mcp.oauth2, token: config.mcp.oauth2.token === undefined ? undefined : MASKED_CONFIG_TOKEN }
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
    const { auth } = web;
    return {
        auth: auth.mode,
        enabled: web.enabled,
        listenHost: web.listenHost,
        listenPort: web.listenPort,
        oauth2: auth.mode === "oauth2" ? { ...auth.oauth2, requiredScopes: [...auth.oauth2.requiredScopes] } : undefined,
        publicBaseUrl: web.publicBaseUrl,
        token: auth.mode === "token" ? MASKED_CONFIG_TOKEN : undefined,
    };
}

export function toConfigInstanceDraft(instance: ControlInstanceConfig): ConfigInstanceDraft {
    return {
        approvalPolicy: cloneOptional(instance.approvalPolicy),
        alerts: cloneOptional(instance.alerts),
        container: cloneOptional(instance.container),
        ...optionalField("createdAt", instance.createdAt),
        ...optionalField("description", instance.description),
        dockerBinary: instance.dockerBinary,
        enabled: instance.enabled,
        env: cloneOptional(instance.env),
        ...optionalField("execution", normalizeExecution(instance.execution)),
        ...optionalField("extensions", normalizeInstanceExtensions(instance.extensions)),
        ...optionalField("id", instance.id),
        logs: cloneOptional(instance.logs),
        mcp: {
            ...toAuthDraft(instance.mcp.auth),
            enabled: instance.mcp.enabled,
            path: instance.mcp.path,
        },
        name: instance.name,
        podmanBinary: instance.podmanBinary,
        provider: instance.provider,
        ...(instance.provider === "reverse" ? optionalField("reverseInviteReservation", instance.reverseInviteReservation) : {}),
        security: {
            ...optionalField("control", cloneSecurityControl(instance.security.control)),
            mode: instance.security.mode,
            ...(instance.security.remote === undefined ? {} : { remote: [...instance.security.remote] }),
        },
        ssh: cloneOptional(instance.ssh),
        ...(instance.tags === undefined || instance.tags.length === 0 ? {} : { tags: [...instance.tags] }),
        tools: cloneOptional(instance.tools),
        workspace: { ...instance.workspace },
    };
}

function normalizeSecurityRemote(value: ControlSecurityRemoteInput | undefined, fallback: readonly string[]): string[] {
    if (value === undefined) return [...fallback];
    if (value === "*") return ["*"];
    const unique = deduplicate(value);
    return unique.includes("*") ? ["*"] : unique;
}

function normalizeSecurityControl(
    value: ControlInstanceSecurityControlDraft | undefined,
): ControlInstanceSecurityControlConfig | undefined {
    if (value?.instances === undefined) return undefined;
    return { instances: normalizeSecurityControlInstances(value.instances) };
}

function normalizeSecurityControlInstances(
    value: ControlSecurityControlInstancesInput,
): ControlInstanceAdminOperation[] {
    if (value === "*") return [...CONTROL_INSTANCE_ADMIN_OPERATIONS];
    const seen = new Set(value.filter(isControlInstanceAdminOperation));
    return CONTROL_INSTANCE_ADMIN_OPERATIONS.filter((op) => seen.has(op));
}

function applySecurityControlPatch(
    base: ControlInstanceSecurityControlDraft | undefined,
    patch: NonNullable<ConfigInstancePatch["security"]>["control"],
): ControlInstanceSecurityControlDraft | undefined {
    if (patch === undefined) return base;
    if (patch === null || patch.instances === null) return undefined;
    if (patch.instances === undefined) return base;
    return { instances: normalizeSecurityControlInstances(patch.instances) };
}

function cloneSecurityControl(
    control: ControlInstanceSecurityControlConfig | undefined,
): ControlInstanceSecurityControlConfig | undefined {
    if (control === undefined) return undefined;
    return control.instances === undefined ? {} : { instances: [...control.instances] };
}

function normalizeExecution(
    execution: ControlInstanceConfig["execution"] | ConfigInstanceDraft["execution"],
): ControlInstanceConfig["execution"] {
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
            if (orders.has(entry.order)) {
                throw configInputError("normalize", ["execution", "environment", index, "order"], "config.execution.orderDuplicate", "must be unique");
            }
            orders.add(entry.order);
        }
        environment.sort((left, right) => left.order - right.order);
    }
    const sandbox = execution.sandbox === undefined ? undefined : (() => {
        if (!/^[a-z][a-z0-9-]*$/.test(execution.sandbox.name)) {
            throw configInputError("normalize", ["execution", "sandbox", "name"], "config.execution.name", "must match /^[a-z][a-z0-9-]*$/");
        }
        if (execution.sandbox.content === undefined || execution.sandbox.content === "") {
            throw configInputError("normalize", ["execution", "sandbox", "content"], "config.execution.content", "must be JSON content");
        }
        validateBuiltinSandboxContent(execution.sandbox.name, execution.sandbox.content);
        return structuredClone(execution.sandbox);
    })();
    return { ...optionalField("environment", environment), ...optionalField("sandbox", sandbox) };
}

const DECLARATIVE_SANDBOX_NAMES = new Set(["auto", "landlock", "seatbelt"]);
const DECLARATIVE_SANDBOX_PROFILES = new Set(["workspace-write", "read-only", "strict"]);
const DECLARATIVE_SANDBOX_KEYS = new Set([
    "profile", "allowRead", "allowWrite", "restrictNetwork", "allowTcpConnect", "failClosed",
]);

function validateBuiltinSandboxContent(name: string, content: unknown): void {
    const base = ["execution", "sandbox", "content"] as const;
    if (name === "bubblewrap") {
        if (typeof content !== "object" || content === null || Array.isArray(content)) {
            throw configInputError("normalize", base, "config.execution.sandbox.content", "bubblewrap content must be a JSON object");
        }
        const args = (content as Record<string, unknown>).args;
        if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) {
            throw configInputError("normalize", [...base, "args"], "config.execution.sandbox.args", "bubblewrap content.args must be a string array");
        }
        return;
    }
    if (!DECLARATIVE_SANDBOX_NAMES.has(name) || content === null) return;
    if (typeof content !== "object" || Array.isArray(content)) {
        throw configInputError("normalize", base, "config.execution.sandbox.content", `${name} sandbox content must be a JSON object`);
    }
    const record = content as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!DECLARATIVE_SANDBOX_KEYS.has(key)) {
            throw configInputError("normalize", [...base, key], "config.field.unknown", `unknown ${name} sandbox option "${key}"`);
        }
    }
    if (record.profile !== undefined && (typeof record.profile !== "string" || !DECLARATIVE_SANDBOX_PROFILES.has(record.profile))) {
        throw configInputError("normalize", [...base, "profile"], "config.execution.sandbox.profile", "must be one of workspace-write, read-only, strict");
    }
    for (const listKey of ["allowRead", "allowWrite"] as const) {
        const value = record[listKey];
        if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0))) {
            throw configInputError("normalize", [...base, listKey], "config.execution.sandbox.paths", `${listKey} must be an array of non-empty path strings`);
        }
    }
    for (const boolKey of ["restrictNetwork", "failClosed"] as const) {
        if (record[boolKey] !== undefined && typeof record[boolKey] !== "boolean") {
            throw configInputError("normalize", [...base, boolKey], "config.execution.sandbox.boolean", `${boolKey} must be a boolean`);
        }
    }
    if (record.allowTcpConnect !== undefined) {
        const ports = record.allowTcpConnect;
        if (!Array.isArray(ports) || !ports.every((port) => typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535)) {
            throw configInputError("normalize", [...base, "allowTcpConnect"], "config.execution.sandbox.ports", "allowTcpConnect must be an array of TCP port integers (1..65535)");
        }
    }
}

type FlatAuthDraft = Pick<ConfigInstanceMcpDraft, "auth" | "oauth2" | "token">;

function normalizeAuth(draft: FlatAuthDraft | undefined): ControlMcpAuthConfig & ControlWebAuthConfig {
    if (draft?.auth === undefined || draft.auth === "none") return { mode: "none" };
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
    return approval === "tui" ? { approval } : { approval, ...optionalField("token", draft.token) };
}

function toGlobalMcpOAuth2Draft(config: ControlGlobalConfig["mcp"]["oauth2"]): ConfigGlobalMcpOAuth2Draft {
    return config.approval === "tui"
        ? { approval: "tui" }
        : { approval: "token", ...optionalField("token", config.token) };
}

function unmaskToken(candidate: string | undefined, currentToken: string | undefined): string | undefined {
    return candidate === MASKED_CONFIG_TOKEN ? currentToken : candidate;
}

function normalizePublicBaseUrl(value: string | null | undefined, listenHost: string, listenPort: number): string {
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
            const preset = context.containerPresets.find((entry) => entry.preset === draft.preset);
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
            return { compose: { ...draft.compose }, mode: "compose" };
        case "existingImage":
            return { ...normalizeManagedContainer(draft, defaultContainerName), image: draft.image, mode: "existingImage" };
        case "existingStoppedContainer":
            return { adoptLifecycle: draft.adoptLifecycle, containerName: draft.containerName, mode: "existingStoppedContainer" };
    }
}

function normalizeManagedContainer(
    draft: Extract<InstanceContainerDraft, { mode: "preset" | "dockerfile" | "existingImage" }>,
    defaultContainerName: string,
) {
    return {
        containerName: draft.containerName ?? defaultContainerName,
        env: cloneNonEmptyRecord(draft.env),
        mounts: draft.mounts === undefined || draft.mounts.length === 0
            ? undefined
            : draft.mounts.map((mount) => ({ ...mount })),
        network: draft.network,
        user: draft.user,
    };
}

function cloneOptional<T>(value: T | undefined): T | undefined {
    return value === undefined ? undefined : structuredClone(value);
}

function cloneNonEmptyRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
    return record === undefined || Object.keys(record).length === 0 ? undefined : { ...record };
}

function deduplicate<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}

function normalizeAdditionalBaseUrls(values: readonly string[] | null | undefined): string[] | undefined {
    if (values === undefined || values === null) return undefined;
    const normalized = deduplicate(values.map((entry) => entry.trim()).filter((entry) => entry.length > 0));
    return normalized.length === 0 ? undefined : normalized;
}

function applyNullable<T>(value: T | null | undefined, fallback: T | undefined): T | undefined {
    return value === undefined ? fallback : value === null ? undefined : value;
}

function optionalField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
    return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>);
}

function optionalNonEmpty<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
    return value === undefined || value.length === 0 ? {} : ({ [key]: value } as Partial<Record<K, string>>);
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
        if (entry?.enabled !== undefined) normalized[extensionId] = { enabled: entry.enabled };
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
    for (const field of fields) assertAbsent(draft[field], [field], provider);
}

function assertAbsent(value: unknown, path: readonly string[], provider: string): void {
    if (value !== undefined) {
        throw configInputError("normalize", path, "config.instance.providerField", `is not supported for provider ${provider}`);
    }
}
