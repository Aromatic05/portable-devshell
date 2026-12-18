import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const METADATA_HOSTNAMES = new Set([
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
]);

const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (compatible; PortableDevShellWeb/0.1; +https://github.com/Aromatic05/portable-devshell)";

export function isPrivateOrReservedIp(rawAddress) {
    if (typeof rawAddress !== "string" || rawAddress.length === 0) return true;
    const address = rawAddress
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .split("%")[0];
    const family = isIP(address);
    if (family === 4) return isPrivateIpv4(address);
    if (family === 6) return isPrivateIpv6(address);
    return true;
}

function isPrivateIpv4(ip) {
    const parts = ip.split(".").map(Number);
    if (
        parts.length !== 4 ||
        parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
        return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
}

function isPrivateIpv6(ip) {
    if (ip === "::" || ip === "::1") return true;
    const v4MappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (v4MappedDotted) return isPrivateIpv4(v4MappedDotted[1]);
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (v4MappedHex) {
        const hi = parseInt(v4MappedHex[1], 16);
        const lo = parseInt(v4MappedHex[2], 16);
        return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    const firstHextet = ip.split(":")[0] || "0";
    const value = parseInt(firstHextet, 16);
    if (Number.isNaN(value)) return true;
    if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((value & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (ip.startsWith("0:") || ip.startsWith("0000:")) return true;
    return false;
}

function isHostAllowlisted(hostname, allowPrivateHosts) {
    if (!Array.isArray(allowPrivateHosts) || allowPrivateHosts.length === 0) return false;
    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    for (const pattern of allowPrivateHosts) {
        if (typeof pattern !== "string") continue;
        const entry = pattern.trim().toLowerCase();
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

export async function assertSafeUrl(rawUrl, options = {}) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid URL: ${String(rawUrl)}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Blocked non-HTTP(S) URL scheme: ${parsed.protocol}`);
    }
    if (parsed.username || parsed.password) {
        throw new Error("Blocked URL containing embedded credentials.");
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) throw new Error("URL must include a hostname.");
    if (METADATA_HOSTNAMES.has(hostname)) {
        throw new Error(`Blocked cloud metadata hostname: ${hostname}`);
    }

    const allowPrivate = isHostAllowlisted(hostname, options.allowPrivateHosts);
    const bareHost = hostname.replace(/^\[|\]$/g, "");
    if (isIP(bareHost) !== 0) {
        if (!allowPrivate && isPrivateOrReservedIp(bareHost)) {
            throw new Error(`Blocked private or reserved IP address: ${bareHost}`);
        }
        return { url: parsed, resolvedIps: [bareHost] };
    }

    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
        if (!allowPrivate) {
            throw new Error(`Blocked localhost destination: ${hostname}`);
        }
        return { url: parsed, resolvedIps: ["127.0.0.1"] };
    }

    const lookup = options.lookup ?? dnsLookup;
    let addresses;
    try {
        addresses = await lookup(bareHost, { all: true, verbatim: true });
    } catch (error) {
        throw new Error(
            `DNS resolution failed for ${bareHost}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const ips = (Array.isArray(addresses) ? addresses : [addresses])
        .map((entry) => (typeof entry === "string" ? entry : entry?.address))
        .filter(Boolean);
    if (ips.length === 0) {
        throw new Error(`DNS resolution returned no addresses for ${bareHost}.`);
    }
    if (!allowPrivate) {
        for (const ip of ips) {
            if (isPrivateOrReservedIp(ip)) {
                throw new Error(
                    `Blocked host ${bareHost} resolving to private or reserved IP ${ip}.`,
                );
            }
        }
    }
    return { url: parsed, resolvedIps: ips };
}

export async function safeFetch(rawUrl, options = {}) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const maxRedirects = options.maxRedirects ?? 8;
    const timeoutMs = options.timeoutMs ?? 20_000;
    const maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
    const method = options.method ?? "GET";
    const headers = {
        "user-agent": DEFAULT_USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/pdf,application/json,text/markdown,text/plain;q=0.9,*/*;q=0.5",
        ...(options.headers ?? {}),
    };

    const redirects = [];
    let currentUrl = rawUrl;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
        await assertSafeUrl(currentUrl, {
            allowPrivateHosts: options.allowPrivateHosts,
            lookup: options.lookup,
        });

        const response = await fetchImpl(currentUrl, {
            method,
            headers,
            body: hop === 0 ? options.body : undefined,
            redirect: "manual",
            signal,
        });

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (location) {
                if (hop === maxRedirects) {
                    throw new Error(`Exceeded maximum redirect count (${maxRedirects}).`);
                }
                const nextUrl = new URL(location, currentUrl).toString();
                redirects.push({ from: currentUrl, to: nextUrl, status: response.status });
                // Drain redirect body to avoid leaking sockets.
                await response.body?.cancel().catch(() => {});
                currentUrl = nextUrl;
                continue;
            }
        }

        const contentLength = Number(response.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Response exceeds byte budget (${contentLength} > ${maxBytes} bytes).`);
        }

        const bytes = await readBoundedBytes(response, maxBytes, signal);
        return {
            status: response.status,
            statusText: response.statusText,
            finalUrl: currentUrl,
            contentType: response.headers.get("content-type") ?? "application/octet-stream",
            headers: Object.fromEntries(response.headers.entries()),
            redirects,
            bytes,
        };
    }

    throw new Error(`Exceeded maximum redirect count (${maxRedirects}).`);
}

async function readBoundedBytes(response, maxBytes, signal) {
    if (!response.body) {
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > maxBytes) {
            throw new Error(
                `Response exceeds byte budget (${arrayBuffer.byteLength} > ${maxBytes} bytes).`,
            );
        }
        return new Uint8Array(arrayBuffer);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(`Response exceeds byte budget (${total} > ${maxBytes} bytes).`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}
