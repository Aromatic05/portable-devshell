import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

import type { ReverseDirectCandidate } from "@portable-devshell/shared";

const MAX_CANDIDATES = 6;

const DEFAULT_EXCLUDED_INTERFACE_PATTERNS: readonly RegExp[] = [
    /^lo\d*$/iu,
    /^docker\d*$/iu,
    /^br-/iu,
    /^veth/iu,
    /^virbr/iu,
    /^cni/iu,
    /^flannel/iu,
    /^kube/iu,
    /^podman/iu,
    /^cali/iu,
    /^vethernet\s*\(wsl\)/iu,
];

export interface CollectDirectCandidatesOptions {
    readonly advertisePorts?: readonly string[];
    readonly excludeInterfaces?: readonly string[];
    readonly includeInterfaces?: readonly string[];
    readonly interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
    readonly listenHost?: string;
    readonly listenPort: number;
}

export function collectDirectCandidates(
    options: CollectDirectCandidatesOptions,
): ReverseDirectCandidate[] {
    if (!Number.isSafeInteger(options.listenPort) || options.listenPort <= 0) {
        return [];
    }

    const candidates: ReverseDirectCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (
        hostPort: string,
        scope: ReverseDirectCandidate["scope"],
        priority: number,
    ) => {
        const url = `wss://${hostPort}/reverse/v1/connect`;
        if (seen.has(url)) return;
        seen.add(url);
        candidates.push({
            priority,
            probeUrl: `https://${hostPort}/reverse/v1/probe`,
            scope,
            url,
        });
    };

    for (const rawEndpoint of options.advertisePorts ?? []) {
        const normalized = normalizeAdvertiseHostPort(rawEndpoint, options.listenPort);
        if (normalized === undefined) continue;
        addCandidate(normalized, classifyAdvertiseScope(normalized), 120);
    }

    const includeSet = new Set(
        (options.includeInterfaces ?? []).map((name) => name.trim()).filter(Boolean),
    );
    const excludeSet = new Set(
        (options.excludeInterfaces ?? []).map((name) => name.trim()).filter(Boolean),
    );
    const specificBindHost = normalizeSpecificListenHost(options.listenHost);
    const ifaces = options.interfaces ?? networkInterfaces();

    for (const [name, entries] of Object.entries(ifaces)) {
        if (entries === undefined) continue;
        if (excludeSet.has(name)) continue;
        if (includeSet.size > 0 && !includeSet.has(name)) continue;
        if (includeSet.size === 0 && isExcludedInterface(name)) continue;

        for (const entry of entries) {
            if (entry.internal) continue;
            if (entry.family !== "IPv4") continue;
            if (specificBindHost !== undefined && entry.address !== specificBindHost) continue;
            const classified = classifyIpv4(entry.address);
            if (classified === undefined) continue;
            addCandidate(
                `${entry.address}:${options.listenPort}`,
                classified.scope,
                classified.priority,
            );
        }
    }

    candidates.sort((left, right) => right.priority - left.priority);
    return candidates.slice(0, MAX_CANDIDATES);
}

function normalizeSpecificListenHost(listenHost: string | undefined): string | undefined {
    const trimmed = listenHost?.trim();
    if (
        trimmed === undefined ||
        trimmed.length === 0 ||
        trimmed === "0.0.0.0" ||
        trimmed === "::" ||
        trimmed === "*"
    ) {
        return undefined;
    }
    return trimmed.replace(/^\[|\]$/gu, "");
}

function isExcludedInterface(name: string): boolean {
    return DEFAULT_EXCLUDED_INTERFACE_PATTERNS.some((pattern) => pattern.test(name));
}

function classifyIpv4(
    address: string,
): { priority: number; scope: ReverseDirectCandidate["scope"] } | undefined {
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
        return undefined;
    }
    const [a, b] = parts as [number, number, number, number];
    // Exclude loopback (127/8), link-local (169.254/16), unspecified (0/8), multicast/reserved (>=224)
    if (a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254)) {
        return undefined;
    }
    // RFC1918 private LAN/intranet
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
        return { priority: 100, scope: "lan" };
    }
    // CGNAT 100.64.0.0/10 (Tailscale/Headscale/mesh)
    if (a === 100 && b >= 64 && b <= 127) {
        return { priority: 80, scope: "mesh" };
    }
    return undefined;
}

function classifyAdvertiseScope(hostPort: string): ReverseDirectCandidate["scope"] {
    const host = hostPort.startsWith("[")
        ? hostPort.slice(1, hostPort.indexOf("]"))
        : hostPort.split(":")[0] ?? "";
    const ipv4 = classifyIpv4(host);
    if (ipv4?.scope === "mesh") return "mesh";
    return "campus";
}

function normalizeAdvertiseHostPort(raw: string, defaultPort: number): string | undefined {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    // Strip optional scheme if user pasted https:// or wss://
    const withoutScheme = trimmed.replace(/^(?:https?|wss?):\/\//iu, "").replace(/\/.*$/u, "");
    if (withoutScheme.length === 0) return undefined;
    if (withoutScheme.startsWith("[")) {
        return /\]:\d+$/u.test(withoutScheme)
            ? withoutScheme
            : `${withoutScheme}:${defaultPort}`;
    }
    const firstColon = withoutScheme.indexOf(":");
    const colonIndex = withoutScheme.lastIndexOf(":");
    // Bare IPv6 address without brackets (e.g., "2001:db8::1")
    if (firstColon !== -1 && firstColon !== colonIndex) {
        return `[${withoutScheme}]:${defaultPort}`;
    }
    if (colonIndex > 0) {
        const portPart = withoutScheme.slice(colonIndex + 1);
        if (/^\d+$/u.test(portPart)) return withoutScheme;
    }
    return `${withoutScheme}:${defaultPort}`;
}
