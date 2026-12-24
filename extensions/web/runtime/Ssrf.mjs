import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const METADATA_HOSTNAMES = new Set([
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
]);

const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (compatible; PortableDevShellWeb/0.1; +https://github.com/Aromatic05/portable-devshell)";

const SENSITIVE_REDIRECT_HEADERS = new Set([
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-api-key",
    "x-subscription-token",
]);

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

function parseIpv4(ip) {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
    if (nums.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    return nums;
}

function isPrivateIpv4(ip) {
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

function parseIpv6Hextets(rawIp) {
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

    const parseGroup = (text) => {
        if (text === "") return [];
        const parts = text.split(":");
        const out = [];
        for (const part of parts) {
            if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
            out.push(parseInt(part, 16));
        }
        return out;
    };

    const left = parseGroup(halves[0]);
    if (left === null) return null;
    if (halves.length === 1) return left.length === 8 ? left : null;
    const right = parseGroup(halves[1]);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateIpv6(ip) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;

    // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::a.b.c.d)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
        const v4 = `${(h[6] >> 8) & 255}.${h[6] & 255}.${(h[7] >> 8) & 255}.${h[7] & 255}`;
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
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
        return true;
    }
    // 100::/64 (Discard-Only, RFC 6666)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
        return true;
    }
    // 2001::/32 (Teredo) and 2001:db8::/32 (Documentation)
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) {
        return true;
    }
    // 2002::/16 (6to4)
    if (h[0] === 0x2002) {
        return true;
    }
    // fc00::/7 unique local
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 link-local
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 site-local (deprecated)
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 multicast
    if ((h[0] & 0xff00) === 0xff00) return true;

    return false;
}

function normalizeHostname(hostname) {
    return hostname
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/g, "");
}

function isHostAllowlisted(hostname, allowPrivateHosts) {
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
    const bareHost = normalizeHostname(parsed.hostname);
    if (!bareHost) throw new Error("URL must include a hostname.");
    if (METADATA_HOSTNAMES.has(bareHost)) {
        throw new Error(`Blocked cloud metadata hostname: ${bareHost}`);
    }

    const allowPrivate = isHostAllowlisted(bareHost, options.allowPrivateHosts);
    if (isIP(bareHost) !== 0) {
        if (!allowPrivate && isPrivateOrReservedIp(bareHost)) {
            throw new Error(`Blocked private or reserved IP address: ${bareHost}`);
        }
        return { url: parsed, resolvedIps: [bareHost] };
    }

    if (bareHost === "localhost" || bareHost.endsWith(".localhost")) {
        if (!allowPrivate) {
            throw new Error(`Blocked localhost destination: ${bareHost}`);
        }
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

function stripSensitiveHeaders(headers) {
    const cleaned = {};
    for (const [key, value] of Object.entries(headers)) {
        if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
            cleaned[key] = value;
        }
    }
    return cleaned;
}

function stripBodyHeaders(headers) {
    const cleaned = {};
    for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (lower !== "content-type" && lower !== "content-length") {
            cleaned[key] = value;
        }
    }
    return cleaned;
}

function createPinnedLookup(expectedHost, resolvedIps) {
    const normalizedExpected = normalizeHostname(expectedHost);
    const records = resolvedIps.map((address) => ({
        address,
        family: isIP(address) || 4,
    }));
    return (hostname, opts, callback) => {
        const cb = typeof opts === "function" ? opts : callback;
        const optionsObj = typeof opts === "object" && opts !== null ? opts : {};
        const requested = normalizeHostname(String(hostname));
        if (requested !== normalizedExpected) {
            cb(new Error(`Pinned DNS lookup rejected unexpected host: ${requested}`));
            return;
        }
        const filtered =
            optionsObj.family === 4 || optionsObj.family === 6
                ? records.filter((entry) => entry.family === optionsObj.family)
                : records;
        const list = filtered.length > 0 ? filtered : records;
        if (list.length === 0) {
            cb(new Error(`No pinned IP addresses available for ${requested}.`));
            return;
        }
        if (optionsObj.all) {
            cb(
                null,
                list.map((entry) => ({ address: entry.address, family: entry.family })),
            );
            return;
        }
        cb(null, list[0].address, list[0].family);
    };
}

function normalizeNodeHeaders(rawHeaders) {
    const out = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
        if (value === undefined) continue;
        out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    return out;
}

function pinnedNodeFetch(parsedUrl, resolvedIps, { method, headers, body, maxBytes, signal }) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new Error("Request aborted."));
            return;
        }
        const isHttps = parsedUrl.protocol === "https:";
        const requestFn = isHttps ? httpsRequest : httpRequest;
        const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
        const requestHeaders = { ...headers };
        const hasAcceptEncoding = Object.keys(requestHeaders).some(
            (key) => key.toLowerCase() === "accept-encoding",
        );
        if (!hasAcceptEncoding) {
            requestHeaders["accept-encoding"] = "gzip, deflate, br";
        }
        if (
            (typeof body === "string" || body instanceof Uint8Array) &&
            !Object.keys(requestHeaders).some((key) => key.toLowerCase() === "content-length")
        ) {
            requestHeaders["content-length"] = String(Buffer.byteLength(body));
        }
        const reqOptions = {
            method,
            headers: requestHeaders,
            lookup: createPinnedLookup(bareHost, resolvedIps),
            signal,
            ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        };

        let settled = false;
        const finishError = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        const finishOk = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };

        const req = requestFn(parsedUrl, reqOptions, (res) => {
            const status = res.statusCode ?? 0;
            const statusText = res.statusMessage ?? "";
            const responseHeaders = normalizeNodeHeaders(res.headers);

            if (status >= 300 && status < 400 && responseHeaders.location) {
                res.resume();
                res.destroy();
                finishOk({
                    status,
                    statusText,
                    headers: responseHeaders,
                    bytes: new Uint8Array(0),
                    isRedirect: true,
                });
                return;
            }

            const contentLength = Number(responseHeaders["content-length"] ?? "0");
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                res.destroy();
                finishError(
                    new Error(
                        `Response exceeds byte budget (${contentLength} > ${maxBytes} bytes).`,
                    ),
                );
                return;
            }

            const encoding = (responseHeaders["content-encoding"] ?? "").toLowerCase().trim();
            let rawBytes = 0;
            res.on("data", (chunk) => {
                rawBytes += chunk.byteLength;
                if (rawBytes > maxBytes) {
                    res.destroy(
                        new Error(
                            `Response exceeds byte budget (${rawBytes} > ${maxBytes} bytes).`,
                        ),
                    );
                }
            });

            let stream = res;
            if (encoding === "gzip" || encoding === "x-gzip") {
                stream = res.pipe(createGunzip());
            } else if (encoding === "deflate") {
                stream = res.pipe(createInflate());
            } else if (encoding === "br") {
                stream = res.pipe(createBrotliDecompress());
            }

            const chunks = [];
            let total = 0;
            const onAbort = () => {
                res.destroy();
                if (stream !== res) stream.destroy();
                finishError(signal.reason ?? new Error("Request aborted."));
            };
            signal?.addEventListener("abort", onAbort, { once: true });

            stream.on("data", (chunk) => {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.byteLength;
                if (total > maxBytes) {
                    res.destroy();
                    if (stream !== res) stream.destroy();
                    signal?.removeEventListener("abort", onAbort);
                    finishError(
                        new Error(`Response exceeds byte budget (${total} > ${maxBytes} bytes).`),
                    );
                    return;
                }
                chunks.push(buf);
            });
            stream.on("error", (error) => {
                signal?.removeEventListener("abort", onAbort);
                res.destroy();
                finishError(error);
            });
            if (stream !== res) {
                res.on("error", (error) => {
                    signal?.removeEventListener("abort", onAbort);
                    stream.destroy();
                    finishError(error);
                });
            }
            stream.on("end", () => {
                signal?.removeEventListener("abort", onAbort);
                const merged = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) {
                    merged.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                finishOk({
                    status,
                    statusText,
                    headers: responseHeaders,
                    bytes: merged,
                    isRedirect: false,
                });
            });
        });

        req.on("error", finishError);
        if (body !== undefined && body !== null) {
            req.write(body);
        }
        req.end();
    });
}

export async function safeFetch(rawUrl, options = {}) {
    const customFetch = options.fetch;
    const maxRedirects = options.maxRedirects ?? 8;
    const timeoutMs = options.timeoutMs ?? 20_000;
    const maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
    let currentMethod = options.method ?? "GET";
    let currentBody = options.body;
    let currentHeaders = {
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
        const checked = await assertSafeUrl(currentUrl, {
            allowPrivateHosts: options.allowPrivateHosts,
            lookup: options.lookup,
        });

        let status;
        let statusText;
        let responseHeaders;
        let location;
        let bytes;

        if (customFetch) {
            const response = await customFetch(currentUrl, {
                method: currentMethod,
                headers: { ...currentHeaders },
                body: currentBody,
                redirect: "manual",
                signal,
            });
            status = response.status;
            statusText = response.statusText;
            responseHeaders = Object.fromEntries(response.headers.entries());
            location = response.headers.get("location");

            if (status >= 300 && status < 400 && location) {
                await response.body?.cancel().catch(() => {});
            } else {
                const contentLength = Number(response.headers.get("content-length") ?? "0");
                if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                    await response.body?.cancel().catch(() => {});
                    throw new Error(
                        `Response exceeds byte budget (${contentLength} > ${maxBytes} bytes).`,
                    );
                }
                bytes = await readBoundedBytes(response, maxBytes, signal);
            }
        } else {
            const pinned = await pinnedNodeFetch(checked.url, checked.resolvedIps, {
                body: currentBody,
                headers: currentHeaders,
                maxBytes,
                method: currentMethod,
                signal,
            });
            status = pinned.status;
            statusText = pinned.statusText;
            responseHeaders = pinned.headers;
            location = pinned.headers.location ?? null;
            bytes = pinned.bytes;
        }

        if (status >= 300 && status < 400 && location) {
            if (hop === maxRedirects) {
                throw new Error(`Exceeded maximum redirect count (${maxRedirects}).`);
            }
            const nextParsed = new URL(location, currentUrl);
            const nextUrl = nextParsed.toString();
            if (nextParsed.origin !== checked.url.origin) {
                currentHeaders = stripSensitiveHeaders(currentHeaders);
            }
            if (
                status === 303 ||
                ((status === 301 || status === 302) && currentMethod.toUpperCase() === "POST")
            ) {
                currentMethod = "GET";
                currentBody = undefined;
                currentHeaders = stripBodyHeaders(currentHeaders);
            }
            redirects.push({ from: currentUrl, to: nextUrl, status });
            currentUrl = nextUrl;
            continue;
        }

        return {
            status,
            statusText,
            finalUrl: currentUrl,
            contentType: responseHeaders["content-type"] ?? "application/octet-stream",
            headers: responseHeaders,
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
