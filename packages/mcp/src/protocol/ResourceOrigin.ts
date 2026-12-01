import type { IncomingMessage } from "node:http";

export interface ResourceOriginCandidate {
    readonly loopbackOnly: boolean;
    readonly origin: string;
    readonly url: URL;
}

const PROXY_DETECTION_HEADERS = [
    "cf-connecting-ip",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
] as const;

export function buildLocalBindOrigins(
    listenHost: string,
    listenPort: number,
): string[] {
    if (!Number.isInteger(listenPort) || listenPort <= 0 || listenPort > 65535) {
        return [];
    }
    const normalized = stripIpv6Brackets(listenHost.trim().toLowerCase());
    if (normalized.length === 0) return [];
    const hosts: string[] = [];
    if (normalized === "127.0.0.1") {
        hosts.push("127.0.0.1", "localhost");
    } else if (normalized === "localhost") {
        hosts.push("localhost", "127.0.0.1");
    } else if (normalized === "::1") {
        hosts.push("[::1]", "localhost");
    } else if (normalized === "0.0.0.0") {
        hosts.push("127.0.0.1", "localhost");
    } else if (normalized === "::") {
        hosts.push("127.0.0.1", "[::1]", "localhost");
    } else {
        hosts.push(formatHostForUrl(normalized));
    }

    const origins: string[] = [];
    const seen = new Set<string>();
    for (const host of hosts) {
        try {
            const origin = new URL(`http://${host}:${listenPort}`).origin;
            if (seen.has(origin)) continue;
            seen.add(origin);
            origins.push(origin);
        } catch {
            // Ignore unparseable listenHost values; listener startup validates them.
        }
    }
    return origins;
}

export function resolveResourceOriginCandidates(options: {
    additionalBaseUrls?: readonly string[];
    localBindOrigins?: readonly string[];
    path: string;
    publicBaseUrl: string;
}): ResourceOriginCandidate[] {
    const canonical = buildCanonicalResourceUrl(options.publicBaseUrl, options.path);
    const requestPath = canonical.pathname;
    const seen = new Set<string>([canonical.origin]);
    const candidates: ResourceOriginCandidate[] = [
        {
            loopbackOnly: false,
            origin: canonical.origin,
            url: canonical,
        },
    ];

    for (const rawBase of [
        ...(options.additionalBaseUrls ?? []),
        ...(options.localBindOrigins ?? []),
    ]) {
        const parsed = parseHttpBaseUrl(rawBase);
        if (parsed === undefined || seen.has(parsed.origin)) continue;
        seen.add(parsed.origin);
        const aliasUrl = new URL(requestPath, parsed.origin);
        candidates.push({
            loopbackOnly: isLoopbackHostname(parsed.hostname),
            origin: parsed.origin,
            url: aliasUrl,
        });
    }

    return candidates;
}

export function selectResourceUrlForRequest(
    request: IncomingMessage,
    candidates: readonly ResourceOriginCandidate[],
    trustProxy: boolean,
): URL {
    const canonical = candidates[0]!.url;
    if (candidates.length <= 1) return canonical;

    const hasProxyHeader = hasForwardedProxyHeaders(request.headers);
    const forwarded = trustProxy ? readForwardedHeader(request.headers) : undefined;
    const host =
        (trustProxy
            ? firstHeaderValue(request.headers["x-forwarded-host"]) ?? forwarded?.host
            : undefined) ?? firstHeaderValue(request.headers.host);
    if (host === undefined) return canonical;

    const socket = request.socket as
        | { encrypted?: boolean; remoteAddress?: string }
        | undefined;
    const proto = (
        (trustProxy
            ? firstHeaderValue(request.headers["x-forwarded-proto"]) ?? forwarded?.proto
            : undefined) ?? (socket?.encrypted === true ? "https" : "http")
    ).toLowerCase();
    if (proto !== "http" && proto !== "https") return canonical;

    let candidateOrigin: string;
    try {
        candidateOrigin = new URL(`${proto}://${host}`).origin;
    } catch {
        return canonical;
    }

    const matched = candidates.find((entry) => entry.origin === candidateOrigin);
    if (matched === undefined) return canonical;
    if (matched.loopbackOnly) {
        if (hasProxyHeader) return canonical;
        if (
            socket?.remoteAddress !== undefined &&
            !isLoopbackRemoteAddress(socket.remoteAddress)
        ) {
            return canonical;
        }
    }
    return matched.url;
}

export function isLoopbackHostname(hostname: string): boolean {
    const normalized = stripIpv6Brackets(hostname.trim().toLowerCase());
    return (
        normalized === "127.0.0.1" ||
        normalized === "::1" ||
        normalized === "localhost"
    );
}

export function isLoopbackRemoteAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/u, "");
    if (normalized === "::1" || normalized === "127.0.0.1") return true;
    return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u.test(
        normalized,
    );
}

function buildCanonicalResourceUrl(publicBaseUrl: string, path: string): URL {
    const resourceUrl = new URL(publicBaseUrl);
    const pathname =
        resourceUrl.pathname === "/" ? "" : resourceUrl.pathname.replace(/\/+$/u, "");
    resourceUrl.pathname = `${pathname}${path.startsWith("/") ? path : `/${path}`}`;
    resourceUrl.search = "";
    resourceUrl.hash = "";
    return resourceUrl;
}

function parseHttpBaseUrl(value: string): URL | undefined {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return undefined;
        }
        return parsed;
    } catch {
        return undefined;
    }
}

function hasForwardedProxyHeaders(headers: IncomingMessage["headers"]): boolean {
    return PROXY_DETECTION_HEADERS.some((name) => {
        const value = headers[name];
        if (Array.isArray(value)) return value.some((entry) => entry.trim().length > 0);
        return typeof value === "string" && value.trim().length > 0;
    });
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== "string") return undefined;
    const first = raw.split(",")[0]?.trim();
    return first !== undefined && first.length > 0 ? first : undefined;
}

function readForwardedHeader(
    headers: IncomingMessage["headers"],
): { host?: string; proto?: string } | undefined {
    const first = firstHeaderValue(headers.forwarded);
    if (first === undefined) return undefined;
    let host: string | undefined;
    let proto: string | undefined;
    for (const part of first.split(";")) {
        const eq = part.indexOf("=");
        if (eq === -1) continue;
        const key = part.slice(0, eq).trim().toLowerCase();
        const rawValue = part.slice(eq + 1).trim().replace(/^"(.*)"$/u, "$1");
        if (rawValue.length === 0) continue;
        if (key === "host" && host === undefined) host = rawValue;
        if (key === "proto" && proto === undefined) proto = rawValue;
    }
    if (host === undefined && proto === undefined) return undefined;
    return { ...(host === undefined ? {} : { host }), ...(proto === undefined ? {} : { proto }) };
}

function stripIpv6Brackets(host: string): string {
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function formatHostForUrl(host: string): string {
    return host.includes(":") ? `[${host}]` : host;
}
