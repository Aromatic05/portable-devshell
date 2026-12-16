import { configInputError } from "./Error.js";
import {
    isValidInstanceUuid,
    resolveEffectiveInstanceId,
} from "./InstanceId.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    isControlInstanceAdminOperation,
    isValidInstanceName,
    minimumAuditStorageBytes,
} from "./Model.js";
import type {
    ControlConfig,
    ControlInstanceAlertsConfig,
    ControlInstanceConfig,
    ControlToolSchedulerConfig,
} from "./Model.js";

export function validateConfigSemantics(config: ControlConfig): ControlConfig {
    const names = new Set<string>();
    const ids = new Map<string, string>();

    for (const [index, instance] of config.instances.entries()) {
        validateInstance(instance, index);
        if (names.has(instance.name)) {
            throw configInputError(
                "semantic",
                ["instances", index, "name"],
                "config.instance.duplicateName",
                `duplicates instance ${instance.name}`,
            );
        }
        names.add(instance.name);
        const effectiveId = resolveEffectiveInstanceId(instance);
        const existingOwner = ids.get(effectiveId);
        if (existingOwner !== undefined) {
            throw configInputError(
                "semantic",
                ["instances", index, "id"],
                "config.instance.duplicateId",
                `duplicates instance id of ${existingOwner}`,
            );
        }
        ids.set(effectiveId, instance.name);
    }

    if (config.instances.some((instance) => instance.provider === "reverse")) {
        if (!config.mcp.enabled) {
            throw configInputError(
                "semantic",
                ["mcp", "enabled"],
                "config.reverse.mcpRequired",
                "must be true when reverse instances are configured",
            );
        }
        if (config.mcp.publicBaseUrl === undefined) {
            throw configInputError(
                "semantic",
                ["mcp", "publicBaseUrl"],
                "config.reverse.publicBaseUrlRequired",
                "is required when reverse instances are configured",
            );
        }
    }

    validateGlobalControl(config);
    validateGlobalMcp(config);
    validateNetwork(config);
    validateWeb(config);
    return config;
}

const ISO_TIMESTAMP_PATTERN =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function validateGlobalControl(config: ControlConfig): void {
    const defaultInstance = config.control.defaultInstance;
    if (defaultInstance !== undefined && !isValidInstanceName(defaultInstance)) {
        throw configInputError(
            "semantic",
            ["control", "defaultInstance"],
            "config.control.defaultInstanceInvalid",
            "must contain at least one '-' and only letters, digits, and '-'",
        );
    }
}

function validateInstance(
    instance: ControlInstanceConfig,
    index: number,
): void {
    const base = ["instances", index] as const;
    if (!isValidInstanceName(instance.name)) {
        throw configInputError(
            "semantic",
            [...base, "name"],
            "config.instance.nameInvalid",
            "must contain at least one '-' and only letters, digits, and '-'",
        );
    }
    if (instance.id !== undefined && !isValidInstanceUuid(instance.id)) {
        throw configInputError(
            "semantic",
            [...base, "id"],
            "config.instance.idInvalid",
            "must be a valid RFC 4122 UUID",
        );
    }
    if (
        instance.createdAt !== undefined &&
        (!ISO_TIMESTAMP_PATTERN.test(instance.createdAt) ||
            Number.isNaN(Date.parse(instance.createdAt)))
    ) {
        throw configInputError(
            "semantic",
            [...base, "createdAt"],
            "config.instance.createdAtInvalid",
            "must be a valid ISO-8601 timestamp",
        );
    }

    const expectedPath = `/${instance.name}/mcp`;
    if (instance.mcp.path !== expectedPath) {
        throw configInputError(
            "semantic",
            [...base, "mcp", "path"],
            "config.instance.mcpPath",
            `must be ${expectedPath}`,
        );
    }

    validateAlerts(instance.alerts, base);
    validateLogs(instance, base);
    validateScheduler(instance.tools?.scheduler, base);
    validateApprovalPolicy(instance, base);
    validateContainer(instance, base);
    validateSecurityRemote(instance, base);
    validateSecurityControl(instance, base);
    validateInstanceMetadata(instance, base);
    validateMcpAuth(instance, base);
}

function validateInstanceMetadata(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    if (
        instance.description !== undefined &&
        instance.description.length > 256
    ) {
        throw configInputError(
            "semantic",
            [...base, "description"],
            "config.instance.descriptionTooLong",
            "must be at most 256 characters",
        );
    }
    if (instance.tags === undefined) return;
    for (const [index, tag] of instance.tags.entries()) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u.test(tag)) {
            throw configInputError(
                "semantic",
                [...base, "tags", index],
                "config.instance.tagInvalid",
                "must be 1-64 characters starting with an alphanumeric character and containing only letters, digits, '.', '_', ':', '/', or '-'",
            );
        }
    }
}

function validateSecurityRemote(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    const remote = instance.security.remote;
    if (remote === undefined) return;
    for (const [index, entry] of remote.entries()) {
        if (entry === "*") continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(entry)) {
            throw configInputError(
                "semantic",
                [...base, "security", "remote", index],
                "config.security.remoteInvalid",
                'must be "*" or a valid instance name',
            );
        }
    }
}

function validateSecurityControl(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    const instances = instance.security.control?.instances;
    if (instances === undefined) return;
    for (const [index, entry] of instances.entries()) {
        if (!isControlInstanceAdminOperation(entry)) {
            throw configInputError(
                "semantic",
                [...base, "security", "control", "instances", index],
                "config.security.controlInstancesInvalid",
                `must be one of ${CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ")}`,
            );
        }
    }
}

function validateAlerts(
    alerts: ControlInstanceAlertsConfig | undefined,
    base: readonly (string | number)[],
): void {
    if (alerts === undefined) return;
    if (
        alerts.intervalMs !== undefined &&
        (!Number.isSafeInteger(alerts.intervalMs) || alerts.intervalMs < 1_000)
    ) {
        throw configInputError(
            "semantic",
            [...base, "alerts", "intervalMs"],
            "config.alerts.intervalMs",
            "must be an integer of at least 1000",
        );
    }
    nonNegativeInteger(alerts.maxUncommittedChanges, [
        ...base,
        "alerts",
        "maxUncommittedChanges",
    ]);
    positiveInteger(alerts.workerMemoryBytes, [
        ...base,
        "alerts",
        "workerMemoryBytes",
    ]);
    for (const [index, script] of (alerts.scripts ?? []).entries()) {
        if (
            script.id.trim().length === 0 ||
            script.command.length === 0 ||
            script.command.some((part) => part.trim().length === 0)
        ) {
            throw configInputError(
                "semantic",
                [...base, "alerts", "scripts", index],
                "config.alerts.scriptInvalid",
                "must contain a non-empty id and command",
            );
        }
        positiveInteger(script.timeoutMs, [
            ...base,
            "alerts",
            "scripts",
            index,
            "timeoutMs",
        ]);
    }
}

function validateGlobalMcp(config: ControlConfig): void {
    if (
        !Number.isSafeInteger(config.mcp.listenPort) ||
        config.mcp.listenPort < 0 ||
        config.mcp.listenPort > 65535
    ) {
        throw configInputError(
            "semantic",
            ["mcp", "listenPort"],
            "config.mcp.listenPort",
            "must be an integer between 0 and 65535",
        );
    }

    if (config.mcp.publicBaseUrl !== undefined) {
        parseUrl(config.mcp.publicBaseUrl, ["mcp", "publicBaseUrl"]);
    }
    if (config.mcp.additionalBaseUrls !== undefined) {
        for (const [index, entry] of config.mcp.additionalBaseUrls.entries()) {
            const path = ["mcp", "additionalBaseUrls", index] as const;
            const parsed = parseUrl(entry, path);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                throw configInputError(
                    "semantic",
                    path,
                    "config.url.protocol",
                    "must use http or https",
                );
            }
            if (
                parsed.username.length > 0 ||
                parsed.password.length > 0 ||
                parsed.search.length > 0 ||
                parsed.hash.length > 0
            ) {
                throw configInputError(
                    "semantic",
                    path,
                    "config.url.invalid",
                    "must not contain credentials, query parameters, or fragments",
                );
            }
        }
    }
    const budget = config.mcp.modelOutput;
    if (budget !== undefined) {
        const check = (value: number, path: string[]) => {
            if (!Number.isSafeInteger(value) || value < 1)
                throw configInputError("semantic", ["mcp", "modelOutput", ...path],
                    "config.mcp.modelOutput", "must be a positive integer");
        };
        if (budget.maxTokens !== undefined) check(budget.maxTokens, ["maxTokens"]);
        if (budget.defaultTokens !== undefined) check(budget.defaultTokens, ["defaultTokens"]);
        for (const [tool, value] of Object.entries(budget.byTool ?? {}))
            check(value, ["byTool", tool]);
    }
    if (
        config.mcp.oauth2.approval === "token" &&
        config.mcp.oauth2.token !== undefined &&
        Buffer.byteLength(config.mcp.oauth2.token, "utf8") < 32
    ) {
        throw configInputError(
            "semantic",
            ["mcp", "oauth2", "token"],
            "config.auth.tokenWeak",
            "must contain at least 32 UTF-8 bytes",
        );
    }
}

function validateWeb(config: ControlConfig): void {
    if (
        !Number.isSafeInteger(config.web.listenPort) ||
        config.web.listenPort < 0 ||
        config.web.listenPort > 65535
    ) {
        throw configInputError(
            "semantic",
            ["web", "listenPort"],
            "config.web.listenPort",
            "must be an integer between 0 and 65535",
        );
    }
    parseUrl(config.web.publicBaseUrl, ["web", "publicBaseUrl"]);

    const auth = config.web.auth;
    if (auth.mode === "token" && Buffer.byteLength(auth.token, "utf8") < 32) {
        throw configInputError(
            "semantic",
            ["web", "auth", "token"],
            "config.auth.tokenWeak",
            "must contain at least 32 UTF-8 bytes",
        );
    }
    if (auth.mode === "oauth2" && auth.oauth2.documentationUrl !== undefined) {
        parseUrl(auth.oauth2.documentationUrl, [
            "web",
            "auth",
            "oauth2",
            "documentationUrl",
        ]);
    }
}

function validateNetwork(config: ControlConfig): void {
    const network = config.network;
    if (network === undefined) return;
    if (
        network.listenPort !== undefined &&
        (!Number.isSafeInteger(network.listenPort) ||
            network.listenPort < 0 ||
            network.listenPort > 65535)
    ) {
        throw configInputError(
            "semantic",
            ["network", "listenPort"],
            "config.network.listenPort",
            "must be an integer between 0 and 65535",
        );
    }
    if (network.listenHost !== undefined && network.listenHost.trim().length === 0) {
        throw configInputError(
            "semantic",
            ["network", "listenHost"],
            "config.network.listenHost",
            "must not be empty",
        );
    }
    if (network.publicBaseUrl !== undefined) {
        parseUrl(network.publicBaseUrl, ["network", "publicBaseUrl"]);
    }
    if (network.mode === "unified") {
        const host = network.listenHost ?? config.mcp.listenHost;
        const port = network.listenPort ?? config.mcp.listenPort;
        if (
            config.mcp.enabled &&
            (config.mcp.listenHost !== host || config.mcp.listenPort !== port)
        ) {
            throw configInputError(
                "semantic",
                ["mcp", "listenPort"],
                "config.network.unifiedEndpointMismatch",
                "unified network mode requires mcp to share the [network] listenHost and listenPort",
            );
        }
        if (
            config.web.enabled &&
            (config.web.listenHost !== host || config.web.listenPort !== port)
        ) {
            throw configInputError(
                "semantic",
                ["web", "listenPort"],
                "config.network.unifiedEndpointMismatch",
                "unified network mode requires web to share the [network] listenHost and listenPort",
            );
        }
        if (config.web.enabled && config.web.auth.mode === "none") {
            throw configInputError(
                "semantic",
                ["web", "auth"],
                "config.network.unifiedAuthRequired",
                'unified network mode does not allow web.auth = "none"; configure "oauth2" or "token"',
            );
        }
    } else if (network.direct) {
        const directHost = network.listenHost ?? "0.0.0.0";
        const directPort = network.listenPort ?? 18443;
        if (directPort !== 0) {
            const conflicts = (other: { listenHost: string; listenPort: number }): boolean =>
                other.listenPort === directPort &&
                (other.listenHost === directHost ||
                    directHost === "0.0.0.0" ||
                    directHost === "::" ||
                    other.listenHost === "0.0.0.0" ||
                    other.listenHost === "::");
            if (config.mcp.enabled && conflicts(config.mcp)) {
                throw configInputError(
                    "semantic",
                    ["network", "listenPort"],
                    "config.network.directPortConflict",
                    'legacy direct listener port conflicts with mcp.listenPort; use a distinct port or switch to network.mode = "unified"',
                );
            }
            if (config.web.enabled && conflicts(config.web)) {
                throw configInputError(
                    "semantic",
                    ["network", "listenPort"],
                    "config.network.directPortConflict",
                    'legacy direct listener port conflicts with web.listenPort; use a distinct port or switch to network.mode = "unified"',
                );
            }
        }
    }
    for (const [index, entry] of network.advertisePorts.entries()) {
        const trimmed = entry.trim();
        if (trimmed.length === 0) {
            throw configInputError(
                "semantic",
                ["network", "advertisePorts", index],
                "config.network.advertisePorts",
                "must not be empty",
            );
        }
        const withScheme = /^(?:https?|wss?):\/\//iu.test(trimmed)
            ? trimmed
            : trimmed.includes(":") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":")
                ? `wss://[${trimmed}]`
                : `wss://${trimmed}`;
        let parsed: URL;
        try {
            parsed = new URL(withScheme);
        } catch {
            throw configInputError(
                "semantic",
                ["network", "advertisePorts", index],
                "config.network.advertisePorts",
                "must be a valid host, host:port, or [ipv6]:port",
            );
        }
        if (parsed.hostname.length === 0) {
            throw configInputError(
                "semantic",
                ["network", "advertisePorts", index],
                "config.network.advertisePorts",
                "must include a hostname or IP address",
            );
        }
        if (parsed.port.length > 0) {
            const port = Number(parsed.port);
            if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
                throw configInputError(
                    "semantic",
                    ["network", "advertisePorts", index],
                    "config.network.advertisePorts",
                    "port must be an integer between 1 and 65535",
                );
            }
        }
    }
    if (
        (network.udpPortMin !== undefined) !==
        (network.udpPortMax !== undefined)
    ) {
        throw configInputError(
            "semantic",
            [
                "network",
                network.udpPortMin === undefined ? "udpPortMin" : "udpPortMax",
            ],
            "config.network.udpPortRange",
            "udpPortMin and udpPortMax must be configured together",
        );
    }
    if (
        network.udpPortMin !== undefined &&
        network.udpPortMax !== undefined
    ) {
        if (
            !Number.isSafeInteger(network.udpPortMin) ||
            network.udpPortMin < 1 ||
            network.udpPortMin > 65535
        ) {
            throw configInputError(
                "semantic",
                ["network", "udpPortMin"],
                "config.network.udpPortMin",
                "must be an integer between 1 and 65535",
            );
        }
        if (
            !Number.isSafeInteger(network.udpPortMax) ||
            network.udpPortMax < 1 ||
            network.udpPortMax > 65535
        ) {
            throw configInputError(
                "semantic",
                ["network", "udpPortMax"],
                "config.network.udpPortMax",
                "must be an integer between 1 and 65535",
            );
        }
        if (network.udpPortMin > network.udpPortMax) {
            throw configInputError(
                "semantic",
                ["network", "udpPortMin"],
                "config.network.udpPortRange",
                "udpPortMin must be less than or equal to udpPortMax",
            );
        }
    }
    for (const [index, entry] of (network.iceCandidates ?? []).entries()) {
        const trimmed = entry.trim();
        if (trimmed.length === 0) {
            throw configInputError(
                "semantic",
                ["network", "iceCandidates", index],
                "config.network.iceCandidates",
                "must not be empty",
            );
        }
        if (trimmed.includes("://")) {
            throw configInputError(
                "semantic",
                ["network", "iceCandidates", index],
                "config.network.iceCandidates",
                "must be an IP, hostname, host:port, or [ipv6]:port without a URL scheme",
            );
        }
        const withScheme =
            trimmed.includes(":") &&
            !trimmed.startsWith("[") &&
            trimmed.indexOf(":") !== trimmed.lastIndexOf(":")
                ? `udp://[${trimmed}]`
                : `udp://${trimmed}`;
        let parsed: URL;
        try {
            parsed = new URL(withScheme);
        } catch {
            throw configInputError(
                "semantic",
                ["network", "iceCandidates", index],
                "config.network.iceCandidates",
                "must be a valid IP, hostname, host:port, or [ipv6]:port",
            );
        }
        if (
            parsed.hostname.length === 0 ||
            (parsed.pathname !== "" && parsed.pathname !== "/") ||
            parsed.search !== "" ||
            parsed.hash !== "" ||
            parsed.username !== "" ||
            parsed.password !== ""
        ) {
            throw configInputError(
                "semantic",
                ["network", "iceCandidates", index],
                "config.network.iceCandidates",
                "must not include a path, query, fragment, or credentials",
            );
        }
        if (parsed.port.length > 0) {
            const port = Number(parsed.port);
            if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
                throw configInputError(
                    "semantic",
                    ["network", "iceCandidates", index],
                    "config.network.iceCandidates",
                    "port must be an integer between 1 and 65535",
                );
            }
        }
    }
}

function validateMcpAuth(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    if (instance.mcp.auth.mode === "oauth2") {
        const oauth2 = instance.mcp.auth.oauth2;
        if (oauth2.documentationUrl !== undefined) {
            parseUrl(oauth2.documentationUrl, [
                ...base,
                "mcp",
                "auth",
                "oauth2",
                "documentationUrl",
            ]);
        }
    }
    if (
        instance.mcp.auth.mode === "token" &&
        Buffer.byteLength(instance.mcp.auth.token, "utf8") < 32
    ) {
        throw configInputError(
            "semantic",
            [...base, "mcp", "auth", "token"],
            "config.auth.tokenWeak",
            "must contain at least 32 UTF-8 bytes",
        );
    }
}

function validateLogs(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    const logs = instance.logs;
    if (logs === undefined) return;
    positiveInteger(logs.eventBufferSize, [...base, "logs", "eventBufferSize"]);
    positiveInteger(logs.retentionDays, [...base, "logs", "retentionDays"]);
    if (
        logs.maxBytes !== undefined &&
        (!Number.isSafeInteger(logs.maxBytes) ||
            logs.maxBytes < minimumAuditStorageBytes)
    ) {
        throw configInputError(
            "semantic",
            [...base, "logs", "maxBytes"],
            "config.logs.maxBytes",
            `must be an integer of at least ${minimumAuditStorageBytes}`,
        );
    }
}

function validateScheduler(
    scheduler: ControlToolSchedulerConfig | undefined,
    base: readonly (string | number)[],
): void {
    if (scheduler === undefined) return;
    positiveInteger(scheduler.maxRunning, [
        ...base,
        "tools",
        "scheduler",
        "maxRunning",
    ]);
    nonNegativeInteger(scheduler.queueDepth, [
        ...base,
        "tools",
        "scheduler",
        "queueDepth",
    ]);
    positiveInteger(scheduler.queueTimeoutMs, [
        ...base,
        "tools",
        "scheduler",
        "queueTimeoutMs",
    ]);
    positiveInteger(scheduler.maxRunningPerSession, [
        ...base,
        "tools",
        "scheduler",
        "maxRunningPerSession",
    ]);
    nonNegativeInteger(scheduler.queueDepthPerSession, [
        ...base,
        "tools",
        "scheduler",
        "queueDepthPerSession",
    ]);
    for (const [toolName, limits] of Object.entries(scheduler.byTool ?? {})) {
        positiveInteger(limits.maxRunning, [
            ...base,
            "tools",
            "scheduler",
            "byTool",
            toolName,
            "maxRunning",
        ]);
        nonNegativeInteger(limits.queueDepth, [
            ...base,
            "tools",
            "scheduler",
            "byTool",
            toolName,
            "queueDepth",
        ]);
    }
}

function validateApprovalPolicy(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    for (const [index, rule] of (
        instance.approvalPolicy?.rules ?? []
    ).entries()) {
        if (rule.toolName !== undefined && rule.toolName.trim().length === 0) {
            throw configInputError(
                "semantic",
                [...base, "approvalPolicy", "rules", index, "toolName"],
                "config.approval.toolName",
                "must not be empty",
            );
        }
    }
}

function validateContainer(
    instance: ControlInstanceConfig,
    base: readonly (string | number)[],
): void {
    const container = instance.container;
    if (container === undefined) return;
    if (container.mode === "preset" && container.preset.length === 0) {
        throw configInputError(
            "semantic",
            [...base, "container", "preset"],
            "config.container.preset",
            "must not be empty",
        );
    }
    if ("env" in container) {
        for (const [key, value] of Object.entries(container.env ?? {})) {
            if (key.length === 0 || value.length === 0) {
                throw configInputError(
                    "semantic",
                    [...base, "container", "env", key],
                    "config.container.env",
                    "key and value must not be empty",
                );
            }
        }
    }
    for (const [index, mount] of ("mounts" in container
        ? (container.mounts ?? [])
        : []
    ).entries()) {
        if (mount.source.length === 0) {
            throw configInputError(
                "semantic",
                [...base, "container", "mounts", index, "source"],
                "config.mount.source",
                "must not be empty",
            );
        }
        if (mount.target.length === 0) {
            throw configInputError(
                "semantic",
                [...base, "container", "mounts", index, "target"],
                "config.mount.target",
                "must not be empty",
            );
        }
    }
}

function positiveInteger(
    value: number | undefined,
    path: readonly (string | number)[],
): void {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw configInputError(
            "semantic",
            path,
            "config.number.positive",
            "must be a positive integer",
        );
    }
}

function nonNegativeInteger(
    value: number | undefined,
    path: readonly (string | number)[],
): void {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw configInputError(
            "semantic",
            path,
            "config.number.nonNegative",
            "must be a non-negative integer",
        );
    }
}

function parseUrl(value: string, path: readonly (string | number)[]): URL {
    try {
        return new URL(value);
    } catch {
        throw configInputError(
            "semantic",
            path,
            "config.url.invalid",
            "must be a valid URL",
        );
    }
}
