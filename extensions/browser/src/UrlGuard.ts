import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const METADATA_HOSTNAMES = new Set([
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
]);

export interface SafeUrlCheckOptions {
    allowedProtocols?: readonly string[];
    allowPrivateHosts?: readonly string[];
    lookup?: (
        hostname: string,
        options: { all: true; verbatim: true },
    ) => Promise<
        ReadonlyArray<{ address: string; family?: number } | string> | { address: string } | string
    >;
}

export interface SafeUrlSyncResult {
    readonly allowPrivate: boolean;
    readonly bareHost: string;
    readonly isLiteralIp: boolean;
    readonly isLocalhost: boolean;
    readonly url: URL;
}

export interface SafeUrlAsyncResult {
    readonly resolvedIps: string[];
    readonly url: URL;
}

function normalizeHostname(hostname: string): string {
    return hostname
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/gu, "")
        .replace(/\.+$/u, "");
}

function parseIpv4(ip: string): [number, number, number, number] | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return nums as [number, number, number, number];
}

function isPrivateIpv4(ip: string): boolean {
    const parts = parseIpv4(ip);
    if (!parts) return true;
    const [a, b, c] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
}

export function parseIpv6Hextets(rawIp: string): number[] | null {
    let ip = rawIp.toLowerCase();
    const lastColon = ip.lastIndexOf(":");
    if (ip.includes(".")) {
        if (lastColon === -1) return null;
        const v4 = parseIpv4(ip.slice(lastColon + 1));
        if (!v4) return null;
        const hi = ((v4[0] << 8) | v4[1]).toString(16);
        const lo = ((v4[2] << 8) | v4[3]).toString(16);
        ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = ip.split("::");
    if (halves.length > 2) return null;

    const parseGroup = (text: string): number[] | null => {
        if (text === "") return [];
        const parts = text.split(":");
        const out: number[] = [];
        for (const part of parts) {
            if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
            out.push(parseInt(part, 16));
        }
        return out;
    };

    const left = parseGroup(halves[0]!);
    if (left === null) return null;
    if (halves.length === 1) return left.length === 8 ? left : null;
    const right = parseGroup(halves[1]!);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(ip: string): boolean {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;

    // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::a.b.c.d)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
        const v4 = `${(h[6]! >> 8) & 255}.${h[6]! & 255}.${(h[7]! >> 8) & 255}.${h[7]! & 255}`;
        return isPrivateIpv4(v4);
    }
    // ::ffff:0:0:0/96 (IPv4-translated SIIT, RFC 2765)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
        return true;
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (
        h[0] === 0x0064 &&
        h[1] === 0xff9b &&
        h[2] === 0 &&
        h[3] === 0 &&
        h[4] === 0 &&
        h[5] === 0
    ) {
        return true;
    }
    // 64:ff9b:1::/48 (NAT64 local-use prefix)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    // 100::/64 (Discard-Only, RFC 6666)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // 2001::/32 (Teredo) and 2001:db8::/32 (Documentation)
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    // 2002::/16 (6to4)
    if (h[0] === 0x2002) return true;
    // fc00::/7 (Unique Local)
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-Local)
    if ((h[0]! & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated Site-Local)
    if ((h[0]! & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((h[0]! & 0xff00) === 0xff00) return true;

    return false;
}

export function isPrivateOrReservedIp(rawAddress: string): boolean {
    if (typeof rawAddress !== "string" || rawAddress.length === 0) return true;
    const address = rawAddress
        .toLowerCase()
        .replace(/^\[|\]$/gu, "")
        .split("%")[0]!;
    const family = isIP(address);
    if (family === 4) return isPrivateIpv4(address);
    if (family === 6) return isPrivateIpv6(address);
    return true;
}

export function isHostAllowlisted(
    hostname: string,
    allowPrivateHosts: readonly string[] | undefined,
): boolean {
    if (!Array.isArray(allowPrivateHosts) || allowPrivateHosts.length === 0) return false;
    const normalized = normalizeHostname(hostname);
    for (const pattern of allowPrivateHosts) {
        if (typeof pattern !== "string") continue;
        const entry = normalizeHostname(pattern);
        if (!entry) continue;
        if (entry === "*") return true;
        if (entry === normalized) return true;
        if (
            entry.startsWith("*.") &&
            normalized.endsWith(entry.slice(1)) &&
            normalized.length > entry.length - 1
        ) {
            return true;
        }
    }
    return false;
}

export function assertSafeUrlSync(
    rawUrl: string,
    options: SafeUrlCheckOptions = {},
): SafeUrlSyncResult {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid browser URL: ${String(rawUrl)}`);
    }
    const allowedProtocols = options.allowedProtocols ?? ["http:", "https:"];
    if (!allowedProtocols.includes(parsed.protocol)) {
        const expected =
            allowedProtocols.includes("ws:") || allowedProtocols.includes("wss:")
                ? "ws(s)"
                : "http(s)";
        throw new Error(
            `Browser navigation requires an ${expected} URL (blocked scheme: ${parsed.protocol}).`,
        );
    }
    if (parsed.username || parsed.password) {
        throw new Error("Blocked URL containing embedded credentials.");
    }
    const bareHost = normalizeHostname(parsed.hostname);
    if (!bareHost) throw new Error("Browser URL must include a hostname.");
    if (METADATA_HOSTNAMES.has(bareHost)) {
        throw new Error(`Blocked cloud metadata hostname: ${bareHost}`);
    }

    const allowPrivate = isHostAllowlisted(bareHost, options.allowPrivateHosts);
    if (isIP(bareHost) !== 0) {
        if (!allowPrivate && isPrivateOrReservedIp(bareHost)) {
            throw new Error(`Blocked private or reserved IP address: ${bareHost}`);
        }
        return { allowPrivate, bareHost, isLiteralIp: true, isLocalhost: false, url: parsed };
    }

    if (bareHost === "localhost" || bareHost.endsWith(".localhost")) {
        if (!allowPrivate) {
            throw new Error(`Blocked localhost destination: ${bareHost}`);
        }
        return { allowPrivate, bareHost, isLiteralIp: false, isLocalhost: true, url: parsed };
    }

    return { allowPrivate, bareHost, isLiteralIp: false, isLocalhost: false, url: parsed };
}

export function assertSafeBrowserUrl(
    rawUrl: string,
    allowPrivateHosts: readonly string[] = [],
): URL {
    return assertSafeUrlSync(rawUrl, { allowPrivateHosts }).url;
}

export async function assertSafeUrl(
    rawUrl: string,
    options: SafeUrlCheckOptions = {},
): Promise<SafeUrlAsyncResult> {
    const checked = assertSafeUrlSync(rawUrl, options);
    if (checked.isLiteralIp) {
        return { resolvedIps: [checked.bareHost], url: checked.url };
    }
    if (checked.allowPrivate) {
        return { resolvedIps: [], url: checked.url };
    }

    const lookup = options.lookup ?? dnsLookup;
    let addresses:
        ReadonlyArray<{ address: string; family?: number } | string> | { address: string } | string;
    try {
        addresses = await lookup(checked.bareHost, { all: true, verbatim: true });
    } catch (error) {
        throw new Error(
            `DNS resolution failed for ${checked.bareHost}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const ips = (Array.isArray(addresses) ? addresses : [addresses])
        .map((entry) => (typeof entry === "string" ? entry : entry?.address))
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (ips.length === 0) {
        throw new Error(`DNS resolution returned no addresses for ${checked.bareHost}.`);
    }
    for (const ip of ips) {
        if (isPrivateOrReservedIp(ip)) {
            throw new Error(
                `Blocked host ${checked.bareHost} resolving to private or reserved IP ${ip}.`,
            );
        }
    }
    return { resolvedIps: ips, url: checked.url };
}

export async function assertSafeWebSocketUrl(
    rawUrl: string,
    options: SafeUrlCheckOptions = {},
): Promise<SafeUrlAsyncResult> {
    return await assertSafeUrl(rawUrl, {
        ...options,
        allowedProtocols: ["ws:", "wss:"],
    });
}
