import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
    assertSafeUrl,
    isPrivateOrReservedIp,
    normalizeHostname,
} from "../../../packages/shared/dist/network/Ssrf.js";

export { assertSafeUrl, isPrivateOrReservedIp };

const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (compatible; PortableDevShellWeb/0.1; +https://github.com/Aromatic05/portable-devshell)";

const SENSITIVE_REDIRECT_HEADERS = new Set([
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-api-key",
    "x-subscription-token",
]);
const BODY_HEADERS = new Set(["content-type", "content-length"]);

const filterHeaders = (headers, omit) =>
    Object.fromEntries(Object.entries(headers).filter(([k]) => !omit.has(k.toLowerCase())));

const concatChunks = (chunks, total) => {
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
};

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
                finishOk({
                    status,
                    statusText,
                    headers: responseHeaders,
                    bytes: concatChunks(chunks, total),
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
                currentHeaders = filterHeaders(currentHeaders, SENSITIVE_REDIRECT_HEADERS);
            }
            if (
                status === 303 ||
                ((status === 301 || status === 302) && currentMethod.toUpperCase() === "POST")
            ) {
                currentMethod = "GET";
                currentBody = undefined;
                currentHeaders = filterHeaders(currentHeaders, BODY_HEADERS);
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
    return concatChunks(chunks, total);
}
