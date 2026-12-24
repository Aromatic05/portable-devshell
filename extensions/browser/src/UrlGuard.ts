import { isIP } from "node:net";

const METADATA_HOSTNAMES = new Set([
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
]);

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
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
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

    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return true;
    }
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
        const v4 = `${(h[6]! >> 8) & 255}.${h[6]! & 255}.${(h[7]! >> 8) & 255}.${h[7]! & 255}`;
        return isPrivateIpv4(v4);
    }
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
        return true;
    }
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
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    if (h[0] === 0x2002) return true;
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    if ((h[0]! & 0xffc0) === 0xfe80) return true;
    if ((h[0]! & 0xffc0) === 0xfec0) return true;
    if ((h[0]! & 0xff00) === 0xff00) return true;

    return false;
}

export function isPrivateOrReservedIp(rawAddress: string): boolean {
    if (typeof rawAddress !== "string" || rawAddress.length === 0) return true;
    const address = rawAddress
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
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
    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    for (const pattern of allowPrivateHosts) {
        if (typeof pattern !== "string") continue;
        const entry = pattern
            .trim()
            .toLowerCase()
            .replace(/^\[|\]$/g, "");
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

export function assertSafeBrowserUrl(
    rawUrl: string,
    allowPrivateHosts: readonly string[] = [],
): URL {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid browser URL: ${rawUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(
            `Browser navigation requires an http(s) URL (blocked scheme: ${parsed.protocol}).`,
        );
    }
    if (parsed.username || parsed.password) {
        throw new Error("Blocked URL containing embedded credentials.");
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) throw new Error("Browser URL must include a hostname.");
    if (METADATA_HOSTNAMES.has(hostname)) {
        throw new Error(`Blocked cloud metadata hostname: ${hostname}`);
    }

    const allowPrivate = isHostAllowlisted(hostname, allowPrivateHosts);
    const bareHost = hostname.replace(/^\[|\]$/g, "");
    if (isIP(bareHost) !== 0) {
        if (!allowPrivate && isPrivateOrReservedIp(bareHost)) {
            throw new Error(`Blocked private or reserved IP address: ${bareHost}`);
        }
        return parsed;
    }

    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
        if (!allowPrivate) {
            throw new Error(`Blocked localhost destination: ${hostname}`);
        }
        return parsed;
    }

    return parsed;
}
