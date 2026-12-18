import { configInputError } from "./Error.js";
import { isValidInstanceUuid, resolveEffectiveInstanceId } from "./InstanceId.js";
import {
    CONTROL_INSTANCE_ADMIN_OPERATIONS,
    isControlInstanceAdminOperation,
    isValidInstanceName,
    minimumAuditStorageBytes,
    type ControlConfig,
    type ControlInstanceConfig,
} from "./Model.js";

type Path = readonly (string | number)[];
const ISO_TIMESTAMP_PATTERN =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const INSTANCE_NAME_MSG = "must contain at least one '-' and only letters, digits, and '-'";

function fail(path: Path, code: string, message: string): never {
    throw configInputError("semantic", path, code, message);
}
const checkMinInt = (
    value: number | undefined,
    min: number,
    path: Path,
    code: string,
    message: string,
) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min))
        fail(path, code, message);
};
const posInt = (value: number | undefined, path: Path) =>
    checkMinInt(value, 1, path, "config.number.positive", "must be a positive integer");
const nonNegInt = (value: number | undefined, path: Path) =>
    checkMinInt(value, 0, path, "config.number.nonNegative", "must be a non-negative integer");
const checkPort = (
    value: number,
    path: Path,
    code: string,
    min: 0 | 1,
    msg = `must be an integer between ${min} and 65535`,
) => {
    if (!Number.isSafeInteger(value) || value < min || value > 65535) fail(path, code, msg);
};
const checkStrongToken = (token: string, path: Path) => {
    if (Buffer.byteLength(token, "utf8") < 32)
        fail(path, "config.auth.tokenWeak", "must contain at least 32 UTF-8 bytes");
};
const parseUrl = (value: string, path: Path): URL => {
    try {
        return new URL(value);
    } catch {
        fail(path, "config.url.invalid", "must be a valid URL");
    }
};

export function validateConfigSemantics(config: ControlConfig): ControlConfig {
    const names = new Set<string>();
    const ids = new Map<string, string>();
    for (const [index, instance] of config.instances.entries()) {
        validateInstance(instance, index);
        if (names.has(instance.name))
            fail(
                ["instances", index, "name"],
                "config.instance.duplicateName",
                `duplicates instance ${instance.name}`,
            );
        names.add(instance.name);
        const effectiveId = resolveEffectiveInstanceId(instance);
        const existing = ids.get(effectiveId);
        if (existing !== undefined)
            fail(
                ["instances", index, "id"],
                "config.instance.duplicateId",
                `duplicates instance id of ${existing}`,
            );
        ids.set(effectiveId, instance.name);
    }

    if (config.instances.some((i) => i.provider === "reverse")) {
        if (!config.mcp.enabled)
            fail(
                ["mcp", "enabled"],
                "config.reverse.mcpRequired",
                "must be true when reverse instances are configured",
            );
        if (config.mcp.publicBaseUrl === undefined)
            fail(
                ["mcp", "publicBaseUrl"],
                "config.reverse.publicBaseUrlRequired",
                "is required when reverse instances are configured",
            );
    }
    if (
        config.control.defaultInstance !== undefined &&
        !isValidInstanceName(config.control.defaultInstance)
    ) {
        fail(
            ["control", "defaultInstance"],
            "config.control.defaultInstanceInvalid",
            INSTANCE_NAME_MSG,
        );
    }

    validateGlobalMcp(config);
    validateNetwork(config);
    validateWeb(config);
    return config;
}

function validateInstance(instance: ControlInstanceConfig, index: number): void {
    const base: Path = ["instances", index];
    if (!isValidInstanceName(instance.name))
        fail([...base, "name"], "config.instance.nameInvalid", INSTANCE_NAME_MSG);
    if (instance.id !== undefined && !isValidInstanceUuid(instance.id))
        fail([...base, "id"], "config.instance.idInvalid", "must be a valid RFC 4122 UUID");
    if (
        instance.createdAt !== undefined &&
        (!ISO_TIMESTAMP_PATTERN.test(instance.createdAt) ||
            Number.isNaN(Date.parse(instance.createdAt)))
    ) {
        fail(
            [...base, "createdAt"],
            "config.instance.createdAtInvalid",
            "must be a valid ISO-8601 timestamp",
        );
    }
    const expectedPath = `/${instance.name}/mcp`;
    if (instance.mcp.path !== expectedPath)
        fail([...base, "mcp", "path"], "config.instance.mcpPath", `must be ${expectedPath}`);

    if (instance.alerts) {
        checkMinInt(
            instance.alerts.intervalMs,
            1_000,
            [...base, "alerts", "intervalMs"],
            "config.alerts.intervalMs",
            "must be an integer of at least 1000",
        );
        nonNegInt(instance.alerts.maxUncommittedChanges, [
            ...base,
            "alerts",
            "maxUncommittedChanges",
        ]);
        posInt(instance.alerts.workerMemoryBytes, [...base, "alerts", "workerMemoryBytes"]);
        for (const [i, script] of (instance.alerts.scripts ?? []).entries()) {
            if (
                !script.id.trim() ||
                script.command.length === 0 ||
                script.command.some((p) => !p.trim())
            ) {
                fail(
                    [...base, "alerts", "scripts", i],
                    "config.alerts.scriptInvalid",
                    "must contain a non-empty id and command",
                );
            }
            posInt(script.timeoutMs, [...base, "alerts", "scripts", i, "timeoutMs"]);
        }
    }
    if (instance.logs) {
        posInt(instance.logs.eventBufferSize, [...base, "logs", "eventBufferSize"]);
        posInt(instance.logs.retentionDays, [...base, "logs", "retentionDays"]);
        checkMinInt(
            instance.logs.maxBytes,
            minimumAuditStorageBytes,
            [...base, "logs", "maxBytes"],
            "config.logs.maxBytes",
            `must be an integer of at least ${minimumAuditStorageBytes}`,
        );
    }
    if (instance.tools?.scheduler) {
        const s = instance.tools.scheduler;
        const sb: Path = [...base, "tools", "scheduler"];
        posInt(s.maxRunning, [...sb, "maxRunning"]);
        nonNegInt(s.queueDepth, [...sb, "queueDepth"]);
        posInt(s.queueTimeoutMs, [...sb, "queueTimeoutMs"]);
        posInt(s.maxRunningPerSession, [...sb, "maxRunningPerSession"]);
        nonNegInt(s.queueDepthPerSession, [...sb, "queueDepthPerSession"]);
        for (const [toolName, limits] of Object.entries(s.byTool ?? {})) {
            posInt(limits.maxRunning, [...sb, "byTool", toolName, "maxRunning"]);
            nonNegInt(limits.queueDepth, [...sb, "byTool", toolName, "queueDepth"]);
        }
    }
    for (const [i, rule] of (instance.approvalPolicy?.rules ?? []).entries()) {
        if (rule.toolName !== undefined && !rule.toolName.trim()) {
            fail(
                [...base, "approvalPolicy", "rules", i, "toolName"],
                "config.approval.toolName",
                "must not be empty",
            );
        }
    }
    if (instance.container) {
        const c = instance.container;
        if (c.mode === "preset" && !c.preset)
            fail([...base, "container", "preset"], "config.container.preset", "must not be empty");
        if ("env" in c) {
            for (const [k, v] of Object.entries(c.env ?? {})) {
                if (!k || !v)
                    fail(
                        [...base, "container", "env", k],
                        "config.container.env",
                        "key and value must not be empty",
                    );
            }
        }
        for (const [i, mount] of ("mounts" in c ? (c.mounts ?? []) : []).entries()) {
            if (!mount.source)
                fail(
                    [...base, "container", "mounts", i, "source"],
                    "config.mount.source",
                    "must not be empty",
                );
            if (!mount.target)
                fail(
                    [...base, "container", "mounts", i, "target"],
                    "config.mount.target",
                    "must not be empty",
                );
        }
    }
    for (const [i, entry] of (instance.security.remote ?? []).entries()) {
        if (entry !== "*" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(entry)) {
            fail(
                [...base, "security", "remote", i],
                "config.security.remoteInvalid",
                'must be "*" or a valid instance name',
            );
        }
    }
    for (const [i, entry] of (instance.security.control?.instances ?? []).entries()) {
        if (!isControlInstanceAdminOperation(entry)) {
            fail(
                [...base, "security", "control", "instances", i],
                "config.security.controlInstancesInvalid",
                `must be one of ${CONTROL_INSTANCE_ADMIN_OPERATIONS.join(", ")}`,
            );
        }
    }
    if (instance.description !== undefined && instance.description.length > 256) {
        fail(
            [...base, "description"],
            "config.instance.descriptionTooLong",
            "must be at most 256 characters",
        );
    }
    for (const [i, tag] of (instance.tags ?? []).entries()) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u.test(tag)) {
            fail(
                [...base, "tags", i],
                "config.instance.tagInvalid",
                "must be 1-64 characters starting with an alphanumeric character and containing only letters, digits, '.', '_', ':', '/', or '-'",
            );
        }
    }
    if (
        instance.mcp.auth.mode === "oauth2" &&
        instance.mcp.auth.oauth2.documentationUrl !== undefined
    ) {
        parseUrl(instance.mcp.auth.oauth2.documentationUrl, [
            ...base,
            "mcp",
            "auth",
            "oauth2",
            "documentationUrl",
        ]);
    }
    if (instance.mcp.auth.mode === "token")
        checkStrongToken(instance.mcp.auth.token, [...base, "mcp", "auth", "token"]);
}

function validateGlobalMcp(config: ControlConfig): void {
    checkPort(config.mcp.listenPort, ["mcp", "listenPort"], "config.mcp.listenPort", 0);
    if (config.mcp.publicBaseUrl !== undefined)
        parseUrl(config.mcp.publicBaseUrl, ["mcp", "publicBaseUrl"]);
    for (const [i, entry] of (config.mcp.additionalBaseUrls ?? []).entries()) {
        const path: Path = ["mcp", "additionalBaseUrls", i];
        const parsed = parseUrl(entry, path);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
            fail(path, "config.url.protocol", "must use http or https");
        if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            fail(
                path,
                "config.url.invalid",
                "must not contain credentials, query parameters, or fragments",
            );
        }
    }
    const budget = config.mcp.modelOutput;
    if (budget) {
        const check = (v: number | undefined, sub: string[]) =>
            checkMinInt(
                v,
                1,
                ["mcp", "modelOutput", ...sub],
                "config.mcp.modelOutput",
                "must be a positive integer",
            );
        check(budget.maxTokens, ["maxTokens"]);
        check(budget.defaultTokens, ["defaultTokens"]);
        for (const [tool, v] of Object.entries(budget.byTool ?? {})) check(v, ["byTool", tool]);
    }
    if (config.mcp.oauth2.approval === "token" && config.mcp.oauth2.token !== undefined) {
        checkStrongToken(config.mcp.oauth2.token, ["mcp", "oauth2", "token"]);
    }
}

function validateWeb(config: ControlConfig): void {
    checkPort(config.web.listenPort, ["web", "listenPort"], "config.web.listenPort", 0);
    parseUrl(config.web.publicBaseUrl, ["web", "publicBaseUrl"]);
    const { auth } = config.web;
    if (auth.mode === "token") checkStrongToken(auth.token, ["web", "auth", "token"]);
    if (auth.mode === "oauth2" && auth.oauth2.documentationUrl !== undefined) {
        parseUrl(auth.oauth2.documentationUrl, ["web", "auth", "oauth2", "documentationUrl"]);
    }
}

function validateNetwork(config: ControlConfig): void {
    const net = config.network;
    if (!net) return;
    if (net.listenPort !== undefined)
        checkPort(net.listenPort, ["network", "listenPort"], "config.network.listenPort", 0);
    if (net.listenHost !== undefined && !net.listenHost.trim())
        fail(["network", "listenHost"], "config.network.listenHost", "must not be empty");
    if (net.publicBaseUrl !== undefined) parseUrl(net.publicBaseUrl, ["network", "publicBaseUrl"]);

    const endpoints = [["mcp", config.mcp] as const, ["web", config.web] as const];
    if (net.mode === "unified") {
        const host = net.listenHost ?? config.mcp.listenHost;
        const port = net.listenPort ?? config.mcp.listenPort;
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
    } else if (net.direct) {
        const directHost = net.listenHost ?? "0.0.0.0";
        const directPort = net.listenPort ?? 18443;
        const isWild = (h: string) => h === "0.0.0.0" || h === "::";
        if (directPort !== 0) {
            for (const [name, ep] of endpoints) {
                if (
                    ep.enabled &&
                    ep.listenPort === directPort &&
                    (ep.listenHost === directHost || isWild(directHost) || isWild(ep.listenHost))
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
    for (const [i, entry] of net.advertisePorts.entries())
        validateNetworkHostEntry(
            entry,
            ["network", "advertisePorts", i],
            "config.network.advertisePorts",
            true,
        );
    if ((net.udpPortMin !== undefined) !== (net.udpPortMax !== undefined)) {
        fail(
            ["network", net.udpPortMin === undefined ? "udpPortMin" : "udpPortMax"],
            "config.network.udpPortRange",
            "udpPortMin and udpPortMax must be configured together",
        );
    }
    if (net.udpPortMin !== undefined && net.udpPortMax !== undefined) {
        checkPort(net.udpPortMin, ["network", "udpPortMin"], "config.network.udpPortMin", 1);
        checkPort(net.udpPortMax, ["network", "udpPortMax"], "config.network.udpPortMax", 1);
        if (net.udpPortMin > net.udpPortMax)
            fail(
                ["network", "udpPortMin"],
                "config.network.udpPortRange",
                "udpPortMin must be less than or equal to udpPortMax",
            );
    }
    for (const [i, entry] of (net.iceCandidates ?? []).entries())
        validateNetworkHostEntry(
            entry,
            ["network", "iceCandidates", i],
            "config.network.iceCandidates",
            false,
        );
}

function validateNetworkHostEntry(
    entry: string,
    path: Path,
    code: string,
    allowScheme: boolean,
): void {
    const trimmed = entry.trim();
    if (!trimmed) fail(path, code, "must not be empty");
    if (!allowScheme && trimmed.includes("://"))
        fail(path, code, "must be an IP, hostname, host:port, or [ipv6]:port without a URL scheme");
    const isBareIpv6 =
        trimmed.includes(":") &&
        !trimmed.startsWith("[") &&
        trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme =
        allowScheme && /^(?:https?|wss?):\/\//iu.test(trimmed)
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
        if (!parsed.hostname) fail(path, code, "must include a hostname or IP address");
    } else if (
        !parsed.hostname ||
        (parsed.pathname !== "" && parsed.pathname !== "/") ||
        parsed.search ||
        parsed.hash ||
        parsed.username ||
        parsed.password
    ) {
        fail(path, code, "must not include a path, query, fragment, or credentials");
    }
    if (parsed.port)
        checkPort(
            Number(parsed.port),
            path,
            code,
            1,
            "port must be an integer between 1 and 65535",
        );
}
