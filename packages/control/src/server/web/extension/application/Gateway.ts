import { Protocol, type WebApplicationDescriptor } from "@portable-devshell/shared";
import {
    request as httpRequest,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type RequestOptions,
    type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";

import type { ControlHttpLease } from "../../../http/Api.js";
import { serveContainedStaticFile } from "../../../http/Static.js";
import type {
    WebApplicationBinding,
    WebApplicationDeclaration,
} from "@portable-devshell/extension/web";

export class WebApplicationCatalog {
    readonly #extensions: Pick<ExtensionRuntime, "listDeclarations">;
    constructor(extensions: Pick<ExtensionRuntime, "listDeclarations">) {
        this.#extensions = extensions;
    }
    list(): readonly WebApplicationDescriptor[] {
        return this.#extensions.listDeclarations("web.applications").map((registration) => {
            const declaration = registration.declaration as WebApplicationDeclaration;
            return Object.freeze({
                extensionId: registration.extensionId,
                id: declaration.id,
                title: declaration.title,
            });
        });
    }
}

import type { ExtensionRuntime } from "../../../../extension/Api.js";
import type { ControlWebSessionService } from "../../auth/Session.js";
import {
    hasCookieHeader,
    hasSameOrigin,
    readFetchSiteHeader,
    type SameOriginOptions,
} from "../../Socket.js";

interface ExtensionWebGatewayOptions {
    basePath: string;
    extensions: Pick<
        ExtensionRuntime,
        "acquireRegistration" | "generationDirectory" | "listDeclarations"
    >;
    loginPath: string;
    publicBaseUrl?: string;
    trustProxy?: boolean;
}

interface ResolvedProxyTarget {
    upstream: URL;
    upstreamPath: string;
}

export class ExtensionWebGateway {
    readonly #basePath: string;
    readonly #extensions: ExtensionWebGatewayOptions["extensions"];
    readonly #loginPath: string;
    readonly #originOptions: SameOriginOptions;

    constructor(options: ExtensionWebGatewayOptions) {
        this.#basePath = Protocol.normalizeBasePath(options.basePath, {
            allowRoot: true,
            label: "Extension Web base path",
            trim: true,
        });
        this.#extensions = options.extensions;
        const trimmedLoginPath = options.loginPath.trim();
        if (!trimmedLoginPath.startsWith("/")) {
            throw new TypeError("Extension Web login path must be absolute.");
        }
        this.#loginPath = `${trimmedLoginPath.replace(/\/+$/u, "")}/`;
        this.#originOptions = {
            ...(options.publicBaseUrl === undefined
                ? {}
                : { publicBaseUrl: options.publicBaseUrl }),
            ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
        };
    }

    install(
        http: Pick<ControlHttpLease, "registerRawPrefix" | "registerUpgradePrefix">,
        sessions: ControlWebSessionService,
    ): () => void {
        const removeHttp = http.registerRawPrefix(this.#basePath, async (request, response) => {
            const target = parseExtensionTarget(request.url ?? "/", this.#basePath, false);
            if (!isAllowedExtensionHttpOrigin(request, target?.suffix, this.#originOptions)) {
                writeError(response, 403, "Forbidden");
                return;
            }
            if (target === undefined) {
                writeError(response, 404, "Extension WebUI not found");
                return;
            }
            if (!sessions.authorize(request)) {
                const method = (request.method ?? "GET").toUpperCase();
                const suffixPath = new URL(target.suffix, "http://localhost").pathname;
                if (
                    (method === "GET" || method === "HEAD") &&
                    suffixPath !== "/api" &&
                    !suffixPath.startsWith("/api/")
                ) {
                    const url = new URL(request.url ?? "/", "http://localhost");
                    const returnTo = pathMatchesPrefix(url.pathname, this.#basePath)
                        ? url.pathname + url.search
                        : `${this.#basePath}${url.pathname === "/" ? "/" : `/${url.pathname.replace(/^\/+/, "")}`}${url.search}`;
                    const login = new URL(this.#loginPath, "http://localhost");
                    login.searchParams.set("returnTo", returnTo);
                    response.statusCode = 302;
                    response.setHeader("Cache-Control", "no-store");
                    response.setHeader("Location", `${login.pathname}${login.search}`);
                    response.end();
                    return;
                }
                writeError(response, 401, "Unauthorized");
                return;
            }

            const acquired = await this.#acquireApplication(
                target.applicationId,
                "Extension WebUI unavailable",
                (status, message) => writeError(response, status, message),
            );
            if (acquired === undefined) return;
            const { extensionId, lease, registration } = acquired;
            try {
                try {
                    const source = (registration.binding as WebApplicationBinding).source;
                    if (source.kind === "files") {
                        const directory = resolve(
                            this.#extensions.generationDirectory(extensionId, lease.generation),
                            source.directory,
                        );
                        await serveStatic(request, response, directory, target.suffix);
                        return;
                    }
                    const upstream = await source.resolve();
                    if (upstream === undefined) {
                        console.warn("Extension WebUI upstream unavailable:", {
                            applicationId: target.applicationId,
                            extensionId,
                        });
                        writeError(response, 503, "Extension WebUI unavailable");
                        return;
                    }
                    await proxyHttp(
                        request,
                        response,
                        {
                            upstream: requireLoopbackUpstream(upstream),
                            upstreamPath: target.suffix,
                        },
                        target.mountPath,
                    );
                } catch (error) {
                    console.warn("Extension WebUI request failed:", {
                        applicationId: target.applicationId,
                        extensionId,
                        error: sanitizeGatewayLogError(error),
                    });
                    if (!response.headersSent) {
                        writeError(response, 503, "Extension WebUI unavailable");
                        return;
                    }
                    response.destroy();
                }
            } finally {
                lease.release();
            }
        });

        const removeUpgrade = http.registerUpgradePrefix(
            this.#basePath,
            async (request, socket, head) => {
                if (!isAllowedExtensionUpgradeOrigin(request, this.#originOptions)) {
                    rejectUpgrade(socket, 403, "Forbidden");
                    return;
                }
                const token = sessions.authorizeToken(request);
                if (token === undefined) {
                    rejectUpgrade(socket, 401, "Unauthorized");
                    return;
                }
                if (hasCookieHeader(request) && request.headers.origin === undefined) {
                    rejectUpgrade(socket, 403, "Forbidden");
                    return;
                }
                const target = parseExtensionTarget(request.url ?? "/", this.#basePath, true);
                if (target === undefined) {
                    rejectUpgrade(socket, 404, "Extension WebUI not found");
                    return;
                }
                if (!this.#hasApplication(target.applicationId)) {
                    rejectUpgrade(socket, 404, "Extension WebUI not found");
                    return;
                }
                if (socket.destroyed) return;
                const removeRevocation = sessions.onRevoked((revokedToken) => {
                    if (revokedToken === token) socket.destroy();
                });
                socket.once("close", removeRevocation);
                // Recheck after subscribing so a revocation during admission cannot be missed.
                if (sessions.authorizeToken(request) !== token) {
                    socket.destroy();
                    return;
                }
                const acquired = await this.#acquireApplication(
                    target.applicationId,
                    "Extension WebSocket unavailable",
                    (status, message) => rejectUpgrade(socket, status, message),
                );
                if (acquired === undefined) return;
                const { lease, registration } = acquired;
                let released = false;
                const release = () => {
                    if (released) return;
                    released = true;
                    lease.release();
                };
                const retirementSignal = lease.retirementSignal;
                let preProxyRejected = false;
                const rejectPreProxy = (statusCode: number, message: string) => {
                    if (preProxyRejected || socket.destroyed || socket.writableEnded) return;
                    preProxyRejected = true;
                    rejectUpgrade(socket, statusCode, message);
                };
                const onPreProxyRetire = () => {
                    rejectPreProxy(503, "Extension WebSocket unavailable");
                    release();
                };
                let retireListener: (() => void) | undefined;
                const detachRetirement = () => {
                    if (retireListener !== undefined) {
                        retirementSignal?.removeEventListener("abort", retireListener);
                        retireListener = undefined;
                    }
                };
                socket.once("close", release);
                socket.once("close", detachRetirement);
                try {
                    if (socket.destroyed) return;
                    if (retirementSignal?.aborted) {
                        onPreProxyRetire();
                        return;
                    }
                    if (retirementSignal !== undefined) {
                        retireListener = onPreProxyRetire;
                        retirementSignal.addEventListener("abort", retireListener, { once: true });
                    }
                    try {
                        const source = (registration.binding as WebApplicationBinding).source;
                        if (source.kind !== "endpoint") {
                            rejectPreProxy(404, "Extension WebSocket not found");
                            return;
                        }
                        const upstream = await source.resolve();
                        if (socket.destroyed || retirementSignal?.aborted) {
                            rejectPreProxy(503, "Extension WebSocket unavailable");
                            return;
                        }
                        if (upstream === undefined) {
                            console.warn("Extension WebSocket upstream unavailable:", {
                                applicationId: target.applicationId,
                                extensionId: acquired.extensionId,
                            });
                            rejectPreProxy(503, "Extension WebSocket unavailable");
                            return;
                        }
                        detachRetirement();
                        await proxyUpgrade(
                            request,
                            socket,
                            head,
                            {
                                upstream: requireLoopbackUpstream(upstream),
                                upstreamPath: target.suffix,
                            },
                            target.mountPath,
                            retirementSignal,
                        );
                    } catch (error) {
                        console.warn("Extension WebSocket upgrade failed:", {
                            applicationId: target.applicationId,
                            extensionId: acquired.extensionId,
                            error: sanitizeGatewayLogError(error),
                        });
                        rejectPreProxy(503, "Extension WebSocket unavailable");
                    }
                } finally {
                    detachRetirement();
                    socket.off("close", detachRetirement);
                    socket.off("close", release);
                    release();
                }
            },
        );

        return () => {
            removeUpgrade();
            removeHttp();
        };
    }

    #hasApplication(applicationId: string): boolean {
        return this.#extensions
            .listDeclarations("web.applications")
            .some((registration) => registration.id === applicationId);
    }

    async #acquireApplication(
        applicationId: string,
        unavailableMessage: string,
        fail: (status: number, message: string) => void,
    ) {
        if (!this.#hasApplication(applicationId)) {
            fail(404, "Extension WebUI not found");
            return undefined;
        }
        try {
            return await this.#extensions.acquireRegistration("web.applications", applicationId);
        } catch (error) {
            const published = this.#hasApplication(applicationId);
            if (published) {
                console.warn("Extension WebUI activation failed:", {
                    applicationId,
                    error: sanitizeGatewayLogError(error),
                });
            }
            fail(
                published ? 503 : 404,
                published ? unavailableMessage : "Extension WebUI not found",
            );
            return undefined;
        }
    }
}

function parseExtensionTarget(value: string, basePath: string, requirePrefix: boolean) {
    const parsed = new URL(value, "http://localhost");
    const matchedPrefix = pathMatchesPrefix(parsed.pathname, basePath);
    if (requirePrefix && !matchedPrefix) return undefined;
    const pathname = matchedPrefix
        ? parsed.pathname.slice(basePath.length) || "/"
        : parsed.pathname;
    const match = /^\/([^/]+)(\/.*)?$/u.exec(pathname);
    if (match === null) return undefined;
    let applicationId: string;
    try {
        applicationId = decodeURIComponent(match[1]!);
    } catch {
        return undefined;
    }
    if (!/^[a-z][a-z0-9-]*$/u.test(applicationId)) return undefined;
    return {
        applicationId,
        mountPath: `${basePath}/${applicationId}`,
        suffix: `${match[2] ?? ""}${parsed.search}`,
    };
}

async function serveStatic(
    request: IncomingMessage,
    response: ServerResponse,
    directory: string,
    suffix: string,
): Promise<void> {
    const parsed = new URL(suffix, "http://localhost");
    await serveContainedStaticFile(request, response, {
        awaitFinish: true,
        directory,
        encodedRelativePath: parsed.pathname.replace(/^\/+/, ""),
        onError: (statusCode) =>
            writeError(
                response,
                statusCode === 400 ? 400 : 404,
                statusCode === 400
                    ? "Invalid Extension WebUI path"
                    : "Extension WebUI asset not found",
            ),
    });
}

async function proxyHttp(
    request: IncomingMessage,
    response: ServerResponse,
    target: ResolvedProxyTarget,
    mountPath: string,
): Promise<void> {
    const { gatewayToken, url: upstreamUrl } = resolveUpstreamUrl(
        target.upstream,
        target.upstreamPath,
    );
    await new Promise<void>((resolveRequest, rejectRequest) => {
        let proxyResponse: IncomingMessage | undefined;
        let settled = false;
        const cleanup = () => {
            request.off("aborted", downstreamClosed);
            response.off("close", downstreamClosed);
            if (proxyResponse !== undefined) {
                proxyResponse.unpipe(response);
            }
            request.unpipe(proxyRequest);
        };
        const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error === undefined) resolveRequest();
            else rejectRequest(error);
        };
        const downstreamClosed = () => {
            proxyResponse?.destroy();
            proxyRequest.destroy();
            finish();
        };
        const proxyRequest = requestFor(
            upstreamUrl,
            {
                headers: proxyHeaders(request.headers, upstreamUrl, mountPath, gatewayToken),
                method: request.method ?? "GET",
            },
            (upstreamResponse) => {
                proxyResponse = upstreamResponse;
                proxyResponse.on("error", (error) => finish(error));
                if (settled || response.destroyed || !response.writable) {
                    proxyResponse.destroy();
                    return;
                }
                response.statusCode = proxyResponse.statusCode ?? 502;
                if (proxyResponse.statusMessage !== undefined)
                    response.statusMessage = proxyResponse.statusMessage;
                for (const [name, value] of Object.entries(proxyResponse.headers)) {
                    if (value !== undefined && name.toLowerCase() !== "set-cookie")
                        response.setHeader(name, value);
                }
                proxyResponse.pipe(response);
                proxyResponse.once("end", () => finish());
            },
        );
        proxyRequest.on("error", (error) => finish(error));
        request.on("error", downstreamClosed);
        response.on("error", downstreamClosed);
        request.once("aborted", downstreamClosed);
        response.once("close", downstreamClosed);
        request.pipe(proxyRequest);
    }).catch(() => {
        if (!response.headersSent && !response.destroyed && response.writable) {
            writeError(response, 502, "Extension WebUI upstream failed");
            return;
        }
        if (!response.destroyed) {
            response.destroy();
        }
    });
}

// RFC 6455 unmasked server-to-client Close frame with status code 1001 (Going Away).
const WS_CLOSE_GOING_AWAY = Buffer.from([0x88, 0x02, 0x03, 0xe9]);

async function proxyUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: ResolvedProxyTarget,
    mountPath: string,
    retirementSignal?: AbortSignal,
): Promise<void> {
    const { gatewayToken, url: upstreamUrl } = resolveUpstreamUrl(
        target.upstream,
        target.upstreamPath,
    );
    await new Promise<void>((resolveSocket, rejectSocket) => {
        let upstreamSocket: Duplex | undefined;
        let upstreamResponse: IncomingMessage | undefined;
        let responseStarted = false;
        let upgraded = false;
        let settled = false;
        const cleanup = () => {
            retirementSignal?.removeEventListener("abort", onRetire);
            socket.off("close", downstreamClosed);
            upstreamSocket?.off("close", upstreamClosed);
            if (upstreamSocket !== undefined) {
                socket.unpipe(upstreamSocket);
                upstreamSocket.unpipe(socket);
            }
            if (upstreamResponse !== undefined) {
                upstreamResponse.unpipe(socket);
                if (!upstreamResponse.destroyed) upstreamResponse.destroy();
            }
        };
        const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            if ((error === undefined || responseStarted) && !socket.destroyed) socket.destroy();
            if (upstreamSocket !== undefined && !upstreamSocket.destroyed) upstreamSocket.destroy();
            if (error === undefined) resolveSocket();
            else rejectSocket(error);
        };
        const onRetire = () => {
            if (settled) return;
            settled = true;
            cleanup();
            proxyRequest.destroy();
            if (upstreamSocket !== undefined && !upstreamSocket.destroyed) upstreamSocket.destroy();
            if (upgraded && !socket.destroyed && socket.writable) {
                socket.end(WS_CLOSE_GOING_AWAY);
                const forceDestroy = setTimeout(() => {
                    if (!socket.destroyed) socket.destroy();
                }, 250);
                forceDestroy.unref?.();
                socket.once("close", () => clearTimeout(forceDestroy));
            } else if (!socket.destroyed) {
                socket.destroy();
            }
            resolveSocket();
        };
        const downstreamClosed = () => {
            proxyRequest.destroy();
            finish();
        };
        const downstreamError = () => {
            proxyRequest.destroy();
            finish();
        };
        const upstreamClosed = () => finish();
        const upstreamError = (error: unknown) => finish(error);
        const proxyRequest = requestFor(upstreamUrl, {
            headers: {
                ...proxyHeaders(request.headers, upstreamUrl, mountPath, gatewayToken),
                connection: "Upgrade",
                upgrade: request.headers.upgrade ?? "websocket",
            },
            method: request.method ?? "GET",
        });
        // Keep error listeners attached on both sockets through teardown so
        // asynchronous next-tick EPIPE/writeAfterFIN errors cannot crash Control.
        socket.on("error", downstreamError);
        proxyRequest.on("error", upstreamError);
        proxyRequest.once("upgrade", (proxyResponse, connectedUpstream, upstreamHead) => {
            connectedUpstream.on("error", upstreamError);
            if (settled || socket.destroyed || !socket.writable) {
                connectedUpstream.destroy();
                return;
            }
            responseStarted = true;
            upgraded = true;
            upstreamSocket = connectedUpstream;
            writeUpgradeResponse(socket, proxyResponse);
            if (upstreamHead.length > 0 && !socket.destroyed && socket.writable) {
                socket.write(upstreamHead);
            }
            if (head.length > 0 && !upstreamSocket.destroyed && upstreamSocket.writable) {
                upstreamSocket.write(head);
            }
            socket.pipe(upstreamSocket);
            upstreamSocket.pipe(socket);
            upstreamSocket.once("close", upstreamClosed);
        });
        proxyRequest.once("response", (proxyResponse) => {
            upstreamResponse = proxyResponse;
            proxyResponse.on("error", upstreamError);
            if (settled || socket.destroyed || !socket.writable) {
                proxyResponse.destroy();
                return;
            }
            responseStarted = true;
            writeUpgradeResponse(socket, proxyResponse);
            proxyResponse.pipe(socket);
            proxyResponse.once("end", () => finish());
        });
        socket.once("close", downstreamClosed);
        if (retirementSignal?.aborted) {
            onRetire();
            return;
        }
        retirementSignal?.addEventListener("abort", onRetire, { once: true });
        proxyRequest.end();
    }).catch(() => {
        if (!socket.destroyed && socket.writable) {
            rejectUpgrade(socket, 502, "Extension WebSocket upstream failed");
        }
    });
}

function requestFor(
    url: URL,
    options: Pick<RequestOptions, "headers" | "method">,
    onResponse?: (response: IncomingMessage) => void,
) {
    return url.protocol === "https:"
        ? httpsRequest(url, options, onResponse)
        : httpRequest(url, options, onResponse);
}

function proxyHeaders(
    headers: IncomingHttpHeaders,
    upstream: URL,
    mountPath: string,
    gatewayToken?: string,
): IncomingHttpHeaders {
    const next = { ...headers };
    for (const name of [
        "authorization",
        "cookie",
        "forwarded",
        "host",
        "proxy-authorization",
        "x-devshell-gateway-token",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-port",
        "x-forwarded-proto",
    ]) {
        delete next[name];
    }
    next.host = upstream.host;
    next["x-forwarded-prefix"] = mountPath;
    if (gatewayToken !== undefined) {
        next["x-devshell-gateway-token"] = gatewayToken;
    }
    return next;
}

function resolveUpstreamUrl(base: URL, suffix: string): { gatewayToken?: string; url: URL } {
    const parsed = new URL(suffix, "http://localhost");
    const result = new URL(base.toString());
    let gatewayToken: string | undefined;
    if (result.password.length > 0) {
        gatewayToken = decodeURIComponent(result.password);
    }
    result.username = "";
    result.password = "";
    const prefix = result.pathname.replace(/\/+$/u, "");
    // URL gives an empty or query-only suffix a pathname of "/".
    const pathname = suffix.startsWith("/") ? parsed.pathname : "";
    result.pathname = `${prefix}${pathname}` || "/";
    result.search = parsed.search;
    result.hash = "";
    return { ...(gatewayToken === undefined ? {} : { gatewayToken }), url: result };
}

function requireLoopbackUpstream(value: URL): URL {
    const url = new URL(value.toString());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Extension WebUI upstream must use http or https.");
    }
    const hostname = url.hostname.toLowerCase();
    const loopback =
        hostname === "localhost" ||
        hostname === "::1" ||
        hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/u.test(hostname);
    if (!loopback) throw new Error("Extension WebUI upstream must be loopback-only.");
    return url;
}

function writeUpgradeResponse(socket: Duplex, response: IncomingMessage): void {
    const statusCode = response.statusCode ?? 502;
    const statusMessage = response.statusMessage ?? "Bad Gateway";
    socket.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\n`);
    for (let index = 0; index < response.rawHeaders.length; index += 2) {
        const name = response.rawHeaders[index];
        const value = response.rawHeaders[index + 1];
        if (name === undefined || value === undefined || name.toLowerCase() === "set-cookie")
            continue;
        socket.write(`${name}: ${value}\r\n`);
    }
    socket.write("\r\n");
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
    if (socket.destroyed || socket.writableEnded) return;
    const body = `${message}\n`;
    const statusText =
        statusCode === 401
            ? "Unauthorized"
            : statusCode === 403
              ? "Forbidden"
              : statusCode === 404
                ? "Not Found"
                : statusCode === 503
                  ? "Service Unavailable"
                  : "Bad Gateway";
    socket.end(
        [
            `HTTP/1.1 ${statusCode} ${statusText}`,
            "Connection: close",
            "Content-Type: text/plain; charset=utf-8",
            `Content-Length: ${Buffer.byteLength(body)}`,
            "",
            body,
        ].join("\r\n"),
    );
}

function writeError(response: ServerResponse, statusCode: number, message: string): void {
    if (response.writableEnded || response.headersSent) {
        if (!response.writableEnded) response.destroy();
        return;
    }
    response.statusCode = statusCode;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: message }));
}

function readHeaderLower(request: IncomingMessage, name: string): string | undefined {
    const header = request.headers[name];
    const value = Array.isArray(header) ? header[0] : header;
    return value?.trim().toLowerCase();
}

function isAllowedExtensionHttpOrigin(
    request: IncomingMessage,
    suffix: string | undefined,
    options: SameOriginOptions,
): boolean {
    if (!hasSameOrigin(request, options)) return false;
    const method = (request.method ?? "GET").toUpperCase();
    const fetchSite = readFetchSiteHeader(request);
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
        if (fetchSite === "cross-site" || fetchSite === "same-site") {
            const fetchMode = readHeaderLower(request, "sec-fetch-mode");
            const fetchDest = readHeaderLower(request, "sec-fetch-dest");
            if (fetchMode !== "navigate" || fetchDest !== "document") return false;
            if (suffix !== undefined) {
                const suffixPath = new URL(suffix, "http://localhost").pathname;
                if (suffixPath === "/api" || suffixPath.startsWith("/api/")) return false;
            }
        }
        return true;
    }
    if (fetchSite !== undefined && fetchSite !== "same-origin") {
        return false;
    }
    if (hasCookieHeader(request)) {
        return request.headers.origin !== undefined;
    }
    return request.headers.origin !== undefined || fetchSite === "same-origin";
}

function isAllowedExtensionUpgradeOrigin(
    request: IncomingMessage,
    options: SameOriginOptions,
): boolean {
    if (!hasSameOrigin(request, options)) return false;
    const fetchSite = readFetchSiteHeader(request);
    return fetchSite === undefined || fetchSite === "same-origin";
}

function sanitizeGatewayLogError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return raw
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/giu, "$1***@")
        .replace(
            /([?&](?:access_token|api_key|auth|code|key|password|secret|token)=)[^&\s#]+/giu,
            "$1***",
        )
        .replace(/(Bearer\s+)\S+/giu, "$1***");
}

function pathMatchesPrefix(pathname: string, prefix: string): boolean {
    return prefix === "/" || pathname === prefix || pathname.startsWith(`${prefix}/`);
}
