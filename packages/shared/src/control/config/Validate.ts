import { configInputError } from "./Error.js";
import { isValidInstanceUuid, resolveEffectiveInstanceId } from "./InstanceId.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    isControlInstanceAdminOperation,
    isValidInstanceName,
    minimumAuditStorageBytes,
    type ControlConfig,
    type ControlInstanceAlertsConfig,
    type ControlInstanceConfig,
    type ControlToolSchedulerConfig,
} from "./Model.js";

type Path = readonly (string | number)[];
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const INSTANCE_NAME_MSG = "must contain at least one '-' and only letters, digits, and '-'";

function fail(path: Path, code: string, message: string): never {
    throw configInputError("semantic", path, code, message);
}

export function validateConfigSemantics(config: ControlConfig): ControlConfig {
    const names = new Set<string>();
    const ids = new Map<string, string>();

    for (const [index, instance] of config.instances.entries()) {
        validateInstance(instance, index);
        if (names.has(instance.name)) {
            fail(["instances", index, "name"], "config.instance.duplicateName", `duplicates instance ${instance.name}`);
        }
        names.add(instance.name);
        const effectiveId = resolveEffectiveInstanceId(instance);
        const existingOwner = ids.get(effectiveId);
        if (existingOwner !== undefined) {
            fail(["instances", index, "id"], "config.instance.duplicateId", `duplicates instance id of ${existingOwner}`);
        }
        ids.set(effectiveId, instance.name);
    }

    if (config.instances.some((instance) => instance.provider === "reverse")) {
        if (!config.mcp.enabled) {
            fail(["mcp", "enabled"], "config.reverse.mcpRequired", "must be true when reverse instances are configured");
        }
        if (config.mcp.publicBaseUrl === undefined) {
            fail(["mcp", "publicBaseUrl"], "config.reverse.publicBaseUrlRequired", "is required when reverse instances are configured");
        }
    }

    if (config.control.defaultInstance !== undefined && !isValidInstanceName(config.control.defaultInstance)) {
        fail(["control", "defaultInstance"], "config.control.defaultInstanceInvalid", INSTANCE_NAME_MSG);
    }
    validateGlobalMcp(config);
    validateNetwork(config);
    validateWeb(config);
    return config;
}

function validateInstance(instance: ControlInstanceConfig, index: number): void {
    const base: Path = ["instances", index];
    if (!isValidInstanceName(instance.name)) {
        fail([...base, "name"], "config.instance.nameInvalid", INSTANCE_NAME_MSG);
    }
    if (instance.id !== undefined && !isValidInstanceUuid(instance.id)) {
        fail([...base, "id"], "config.instance.idInvalid", "must be a valid RFC 4122 UUID");
    }
    if (
        instance.createdAt !== undefined &&
        (!ISO_TIMESTAMP_PATTERN.test(instance.createdAt) || Number.isNaN(Date.parse(instance.createdAt)))
    ) {
        fail([...base, "createdAt"], "config.instance.createdAtInvalid", "must be a valid ISO-8601 timestamp");
    }
    const expectedPath = `/${instance.name}/mcp`;
    if (instance.mcp.path !== expectedPath) {
        fail([...base, "mcp", "path"], "config.instance.mcpPath", `must be ${expectedPath}`);
    }

    validateAlerts(instance.alerts, base);
    validateLogs(instance, base);
    validateScheduler(instance.tools?.scheduler, base);
    validateApprovalPolicy(instance, base);
    validateContainer(instance, base);
    validateSecurity(instance, base);
    validateInstanceMetadata(instance, base);
    validateMcpAuth(instance, base);
}

function validateInstanceMetadata(instance: ControlInstanceConfig, base: Path): void {
    if (instance.description !== undefined && instance.description.length > 256) {
        fail([...base, "description"], "config.instance.descriptionTooLong", "must be at most 256 characters");
    }
    for (const [index, tag] of (instance.tags ?? []).entries()) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u.test(tag)) {
            fail(
                [...base, "tags", index],
                "config.instance.tagInvalid",
                "must be 1-64 characters starting with an alphanumeric character and containing only letters, digits, '.', '_', ':', '/', or '-'",
            );
        }
    }
}

function validateSecurity(instance: ControlInstanceConfig, base: Path): void {
    for (const [index, entry] of (instance.security.remote ?? []).entries()) {
        if (entry !== "*" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(entry)) {
            fail([...base, "security", "remote", index], "config.security.remoteInvalid", 'must be "*" or a valid instance name');
        }
    }
    for (const [index, entry] of (instance.security.control?.instances ?? []).entries()) {
        if (!isControlInstanceAdminOperation(entry)) {
            fail(
                [...base, "security", "control", "instances", index],
                "config.security.controlInstancesInvalid",
                `must be one of ${CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ")}`,
            );
        }
    }
}

function validateAlerts(alerts: ControlInstanceAlertsConfig | undefined, base: Path): void {
    if (alerts === undefined) return;
    validateMinInt(alerts.intervalMs, 1_000, [...base, "alerts", "intervalMs"], "config.alerts.intervalMs", "must be an integer of at least 1000");
    nonNegativeInteger(alerts.maxUncommittedChanges, [...base, "alerts", "maxUncommittedChanges"]);
    positiveInteger(alerts.workerMemoryBytes, [...base, "alerts", "workerMemoryBytes"]);
    for (const [index, script] of (alerts.scripts ?? []).entries()) {
        if (
            script.id.trim().length === 0 ||
            script.command.length === 0 ||
            script.command.some((part) => part.trim().length === 0)
        ) {
            fail([...base, "alerts", "scripts", index], "config.alerts.scriptInvalid", "must contain a non-empty id and command");
        }
        positiveInteger(script.timeoutMs, [...base, "alerts", "scripts", index, "timeoutMs"]);
    }
}

function validateGlobalMcp(config: ControlConfig): void {
    validatePort(config.mcp.listenPort, ["mcp", "listenPort"], "config.mcp.listenPort", 0);
    if (config.mcp.publicBaseUrl !== undefined) parseUrl(config.mcp.publicBaseUrl, ["mcp", "publicBaseUrl"]);
    for (const [index, entry] of (config.mcp.additionalBaseUrls ?? []).entries()) {
        const path: Path = ["mcp", "additionalBaseUrls", index];
        const parsed = parseUrl(entry, path);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            fail(path, "config.url.protocol", "must use http or https");
        }
        if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
            fail(path, "config.url.invalid", "must not contain credentials, query parameters, or fragments");
        }
    }
    const budget = config.mcp.modelOutput;
    if (budget !== undefined) {
        const check = (value: number | undefined, subPath: string[]) =>
            validateMinInt(value, 1, ["mcp", "modelOutput", ...subPath], "config.mcp.modelOutput", "must be a positive integer");
        check(budget.maxTokens, ["maxTokens"]);
        check(budget.defaultTokens, ["defaultTokens"]);
        for (const [tool, value] of Object.entries(budget.byTool ?? {})) check(value, ["byTool", tool]);
    }
    if (config.mcp.oauth2.approval === "token" && config.mcp.oauth2.token !== undefined) {
        validateStrongToken(config.mcp.oauth2.token, ["mcp", "oauth2", "token"]);
    }
}

function validateWeb(config: ControlConfig): void {
    validatePort(config.web.listenPort, ["web", "listenPort"], "config.web.listenPort", 0);
    parseUrl(config.web.publicBaseUrl, ["web", "publicBaseUrl"]);
    const auth = config.web.auth;
    if (auth.mode === "token") validateStrongToken(auth.token, ["web", "auth", "token"]);
    if (auth.mode === "oauth2" && auth.oauth2.documentationUrl !== undefined) {
        parseUrl(auth.oauth2.documentationUrl, ["web", "auth", "oauth2", "documentationUrl"]);
    }
}

function validateNetwork(config: ControlConfig): void {
    const network = config.network;
    if (network === undefined) return;
    if (network.listenPort !== undefined) {
        validatePort(network.listenPort, ["network", "listenPort"], "config.network.listenPort", 0);
    }
    if (network.listenHost !== undefined && network.listenHost.trim().length === 0) {
        fail(["network", "listenHost"], "config.network.listenHost", "must not be empty");
    }
    if (network.publicBaseUrl !== undefined) parseUrl(network.publicBaseUrl, ["network", "publicBaseUrl"]);

    const endpoints = [
        ["mcp", config.mcp] as const,
        ["web", config.web] as const,
    ];
    if (network.mode === "unified") {
        const host = network.listenHost ?? config.mcp.listenHost;
        const port = network.listenPort ?? config.mcp.listenPort;
        for (const [name, ep] of endpoints) {
            if (ep.enabled && (ep.listenHost !== host || ep.listenPort !== port)) {
                fail(
                    [name, "listenPort"],
                    "config.network.unifiedEndpointMismatch",
                    `unified network mode requires ${name} to share the [network] listenHost and listenPort`,
                );
            }
        }
        if (config.web.enabled && config.web.auth.mode === "none") {
            fail(
                ["web", "auth"],
                "config.network.unifiedAuthRequired",
                'unified network mode does not allow web.auth = "none"; configure "oauth2" or "token"',
            );
        }
    } else if (network.direct) {
        const directHost = network.listenHost ?? "0.0.0.0";
        const directPort = network.listenPort ?? 18443;
        if (directPort !== 0) {
            const isWildcard = (h: string) => h === "0.0.0.0" || h === "::";
            for (const [name, ep] of endpoints) {
                if (
                    ep.enabled &&
                    ep.listenPort === directPort &&
                    (ep.listenHost === directHost || isWildcard(directHost) || isWildcard(ep.listenHost))
                ) {
                    fail(
                        ["network", "listenPort"],
                        "config.network.directPortConflict",
                        `legacy direct listener port conflicts with ${name}.listenPort; use a distinct port or switch to network.mode = "unified"`,
                    );
                }
            }
        }
    }

    for (const [index, entry] of network.advertisePorts.entries()) {
        validateNetworkHostEntry(entry, ["network", "advertisePorts", index], "config.network.advertisePorts", true);
    }
    if ((network.udpPortMin !== undefined) !== (network.udpPortMax !== undefined)) {
        fail(
            ["network", network.udpPortMin === undefined ? "udpPortMin" : "udpPortMax"],
            "config.network.udpPortRange",
            "udpPortMin and udpPortMax must be configured together",
        );
    }
    if (network.udpPortMin !== undefined && network.udpPortMax !== undefined) {
        validatePort(network.udpPortMin, ["network", "udpPortMin"], "config.network.udpPortMin", 1);
        validatePort(network.udpPortMax, ["network", "udpPortMax"], "config.network.udpPortMax", 1);
        if (network.udpPortMin > network.udpPortMax) {
            fail(["network", "udpPortMin"], "config.network.udpPortRange", "udpPortMin must be less than or equal to udpPortMax");
        }
    }
    for (const [index, entry] of (network.iceCandidates ?? []).entries()) {
        validateNetworkHostEntry(entry, ["network", "iceCandidates", index], "config.network.iceCandidates", false);
    }
}

function validateNetworkHostEntry(entry: string, path: Path, code: string, allowScheme: boolean): void {
    const trimmed = entry.trim();
    if (trimmed.length === 0) fail(path, code, "must not be empty");
    if (!allowScheme && trimmed.includes("://")) {
        fail(path, code, "must be an IP, hostname, host:port, or [ipv6]:port without a URL scheme");
    }
    const isBareIpv6 = trimmed.includes(":") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme = allowScheme && /^(?:https?|wss?):\/\//iu.test(trimmed)
        ? trimmed
        : `${allowScheme ? "wss" : "udp"}://${isBareIpv6 ? `[${trimmed}]` : trimmed}`;
    let parsed: URL;
    try {
        parsed = new URL(withScheme);
    } catch {
        fail(
            path,
            code,
            allowScheme
                ? "must be a valid host, host:port, or [ipv6]:port"
                : "must be a valid IP, hostname, host:port, or [ipv6]:port",
        );
    }
    if (allowScheme) {
        if (parsed.hostname.length === 0) fail(path, code, "must include a hostname or IP address");
    } else if (
        parsed.hostname.length === 0 ||
        (parsed.pathname !== "" && parsed.pathname !== "/") ||
        parsed.search !== "" ||
        parsed.hash !== "" ||
        parsed.username !== "" ||
        parsed.password !== ""
    ) {
        fail(path, code, "must not include a path, query, fragment, or credentials");
    }
    if (parsed.port.length > 0) {
        validatePort(Number(parsed.port), path, code, 1, "port must be an integer between 1 and 65535");
    }
}

function validateMcpAuth(instance: ControlInstanceConfig, base: Path): void {
    if (instance.mcp.auth.mode === "oauth2" && instance.mcp.auth.oauth2.documentationUrl !== undefined) {
        parseUrl(instance.mcp.auth.oauth2.documentationUrl, [...base, "mcp", "auth", "oauth2", "documentationUrl"]);
    }
    if (instance.mcp.auth.mode === "token") {
        validateStrongToken(instance.mcp.auth.token, [...base, "mcp", "auth", "token"]);
    }
}

function validateLogs(instance: ControlInstanceConfig, base: Path): void {
    const logs = instance.logs;
    if (logs === undefined) return;
    positiveInteger(logs.eventBufferSize, [...base, "logs", "eventBufferSize"]);
    positiveInteger(logs.retentionDays, [...base, "logs", "retentionDays"]);
    validateMinInt(
        logs.maxBytes,
        minimumAuditStorageBytes,
        [...base, "logs", "maxBytes"],
        "config.logs.maxBytes",
        `must be an integer of at least ${minimumAuditStorageBytes}`,
    );
}

function validateScheduler(scheduler: ControlToolSchedulerConfig | undefined, base: Path): void {
    if (scheduler === undefined) return;
    const sBase: Path = [...base, "tools", "scheduler"];
    positiveInteger(scheduler.maxRunning, [...sBase, "maxRunning"]);
    nonNegativeInteger(scheduler.queueDepth, [...sBase, "queueDepth"]);
    positiveInteger(scheduler.queueTimeoutMs, [...sBase, "queueTimeoutMs"]);
    positiveInteger(scheduler.maxRunningPerSession, [...sBase, "maxRunningPerSession"]);
    nonNegativeInteger(scheduler.queueDepthPerSession, [...sBase, "queueDepthPerSession"]);
    for (const [toolName, limits] of Object.entries(scheduler.byTool ?? {})) {
        positiveInteger(limits.maxRunning, [...sBase, "byTool", toolName, "maxRunning"]);
        nonNegativeInteger(limits.queueDepth, [...sBase, "byTool", toolName, "queueDepth"]);
    }
}

function validateApprovalPolicy(instance: ControlInstanceConfig, base: Path): void {
    for (const [index, rule] of (instance.approvalPolicy?.rules ?? []).entries()) {
        if (rule.toolName !== undefined && rule.toolName.trim().length === 0) {
            fail([...base, "approvalPolicy", "rules", index, "toolName"], "config.approval.toolName", "must not be empty");
        }
    }
}

function validateContainer(instance: ControlInstanceConfig, base: Path): void {
    const container = instance.container;
    if (container === undefined) return;
    if (container.mode === "preset" && container.preset.length === 0) {
        fail([...base, "container", "preset"], "config.container.preset", "must not be empty");
    }
    if ("env" in container) {
        for (const [key, value] of Object.entries(container.env ?? {})) {
            if (key.length === 0 || value.length === 0) {
                fail([...base, "container", "env", key], "config.container.env", "key and value must not be empty");
            }
        }
    }
    for (const [index, mount] of ("mounts" in container ? (container.mounts ?? []) : []).entries()) {
        if (mount.source.length === 0) fail([...base, "container", "mounts", index, "source"], "config.mount.source", "must not be empty");
        if (mount.target.length === 0) fail([...base, "container", "mounts", index, "target"], "config.mount.target", "must not be empty");
    }
}

function validateStrongToken(token: string, path: Path): void {
    if (Buffer.byteLength(token, "utf8") < 32) {
        fail(path, "config.auth.tokenWeak", "must contain at least 32 UTF-8 bytes");
    }
}

function validatePort(value: number, path: Path, code: string, min: 0 | 1, message = `must be an integer between ${min} and 65535`): void {
    if (!Number.isSafeInteger(value) || value < min || value > 65535) fail(path, code, message);
}

function validateMinInt(value: number | undefined, min: number, path: Path, code: string, message: string): void {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) fail(path, code, message);
}

function positiveInteger(value: number | undefined, path: Path): void {
    validateMinInt(value, 1, path, "config.number.positive", "must be a positive integer");
}

function nonNegativeInteger(value: number | undefined, path: Path): void {
    validateMinInt(value, 0, path, "config.number.nonNegative", "must be a non-negative integer");
}

function parseUrl(value: string, path: Path): URL {
    try {
        return new URL(value);
    } catch {
        fail(path, "config.url.invalid", "must be a valid URL");
    }
}
