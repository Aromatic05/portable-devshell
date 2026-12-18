import { Protocol } from "@portable-devshell/shared";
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
type HttpHost = Pick<ControlHttpLease, "registerRawPrefix" | "registerUpgradePrefix">;
import type { WebApplicationBinding } from "@portable-devshell/extension/web";

import type { ExtensionRuntime } from "../../../../extension/Api.js";
import type { ControlWebSessionService } from "../../auth/Session.js";

export interface ExtensionWebGatewayOptions {
    basePath: string;
    extensions: Pick<
        ExtensionRuntime,
        "acquireRegistration" | "generationDirectory" | "listDeclarations"
    >;
    loginPath: string;
}

interface ExtensionWebRequestTarget {
    applicationId: string;
    mountPath: string;
    suffix: string;
}

interface ResolvedProxyTarget {
    upstream: URL;
    upstreamPath: string;
}

export class ExtensionWebGateway {
    readonly #basePath: string;
    readonly #extensions: ExtensionWebGatewayOptions["extensions"];
    readonly #loginPath: string;

    constructor(options: ExtensionWebGatewayOptions) {
        this.#basePath = Protocol.normalizeBasePath(options.basePath, {
            allowRoot: true,
            label: "Extension Web base path",
            trim: true,
        });
        this.#extensions = options.extensions;
        this.#loginPath = normalizeLoginPath(options.loginPath);
    }

    install(http: HttpHost, sessions: ControlWebSessionService): () => void {
        const removeHttp = http.registerRawPrefix(
            this.#basePath,
            async (request, response) => {
                const target = parseMountedRequest(
                    request.url ?? "/",
                    this.#basePath,
                );
                if (target === undefined) {
                    writeError(response, 404, "Extension WebUI not found");
                    return;
                }
                if (!sessions.authorize(request)) {
                    if (isBrowserEntryRequest(request, target.suffix)) {
                        redirectToLogin(
                            response,
                            this.#loginPath,
                            this.#returnPath(request.url ?? "/"),
                        );
                        return;
                    }
                    writeError(response, 401, "Unauthorized");
                    return;
                }

                if (!this.#hasApplication(target.applicationId)) {
                    writeError(response, 404, "Extension WebUI not found");
                    return;
                }

                let acquired;
                try {
                    acquired = await this.#extensions.acquireRegistration(
                        "web.applications",
                        target.applicationId,
                    );
                } catch {
                    const published = this.#hasApplication(
                        target.applicationId,
                    );
                    writeError(
                        response,
                        published ? 503 : 404,
                        published
                            ? "Extension WebUI unavailable"
                            : "Extension WebUI not found",
                    );
                    return;
                }
                const { extensionId, lease, registration } = acquired;
                try {
                    try {
                        const source = (
                            registration.binding as WebApplicationBinding
                        ).source;
                        if (source.kind === "files") {
                            const directory = resolve(
                                this.#extensions.generationDirectory(
                                    extensionId,
                                    lease.generation,
                                ),
                                source.directory,
                            );
                            await serveStatic(
                                request,
                                response,
                                directory,
                                target.suffix,
                            );
                            return;
                        }
                        const upstream = await source.resolve();
                        if (upstream === undefined) {
                            writeError(
                                response,
                                503,
                                "Extension WebUI unavailable",
                            );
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
                    } catch {
                        if (!response.headersSent) {
                            writeError(
                                response,
                                503,
                                "Extension WebUI unavailable",
                            );
                            return;
                        }
                        response.destroy();
                    }
                } finally {
                    lease.release();
                }
            },
        );

        const removeUpgrade = http.registerUpgradePrefix(
            this.#basePath,
            async (request, socket, head) => {
                const token = sessions.authorizeToken(request);
                if (token === undefined) {
                    rejectUpgrade(socket, 401, "Unauthorized");
                    return;
                }
                const target = parseFullRequest(
                    request.url ?? "/",
                    this.#basePath,
                );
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
                let acquired;
                try {
                    acquired = await this.#extensions.acquireRegistration(
                        "web.applications",
                        target.applicationId,
                    );
                } catch {
                    const published = this.#hasApplication(
                        target.applicationId,
                    );
                    rejectUpgrade(
                        socket,
                        published ? 503 : 404,
                        published
                            ? "Extension WebSocket unavailable"
                            : "Extension WebUI not found",
                    );
                    return;
                }
                const { lease, registration } = acquired;
                let released = false;
                const release = () => {
                    if (released) return;
                    released = true;
                    lease.release();
                };
                socket.once("close", release);
                try {
                    if (socket.destroyed) return;
                    try {
                        const source = (
                            registration.binding as WebApplicationBinding
                        ).source;
                        if (source.kind !== "endpoint") {
                            rejectUpgrade(
                                socket,
                                404,
                                "Extension WebSocket not found",
                            );
                            return;
                        }
                        const upstream = await source.resolve();
                        if (socket.destroyed) return;
                        if (upstream === undefined) {
                            rejectUpgrade(
                                socket,
                                503,
                                "Extension WebSocket unavailable",
                            );
                            return;
                        }
                        await proxyUpgrade(
                            request,
                            socket,
                            head,
                            {
                                upstream: requireLoopbackUpstream(upstream),
                                upstreamPath: target.suffix,
                            },
                            target.mountPath,
                        );
                    } catch {
                        if (!socket.destroyed)
                            rejectUpgrade(
                                socket,
                                503,
                                "Extension WebSocket unavailable",
                            );
                    }
                } finally {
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

    #returnPath(value: string): string {
        const url = new URL(value, "http://localhost");
        if (pathMatchesPrefix(url.pathname, this.#basePath))
            return url.pathname + url.search;
        const suffix =
            url.pathname === "/" ? "/" : `/${url.pathname.replace(/^\/+/, "")}`;
        return `${this.#basePath}${suffix}${url.search}`;
    }

    #hasApplication(applicationId: string): boolean {
        return this.#extensions
            .listDeclarations("web.applications")
            .some((registration) => registration.id === applicationId);
    }
}

function parseMountedRequest(
    value: string,
    basePath: string,
): ExtensionWebRequestTarget | undefined {
    const parsed = new URL(value, "http://localhost");
    if (pathMatchesPrefix(parsed.pathname, basePath))
        return parseFullRequest(value, basePath);
    return parseExtensionSuffix(`${parsed.pathname}${parsed.search}`, basePath);
}

function parseFullRequest(
    value: string,
    basePath: string,
): ExtensionWebRequestTarget | undefined {
    const parsed = new URL(value, "http://localhost");
    if (!pathMatchesPrefix(parsed.pathname, basePath)) return undefined;
    const suffix = parsed.pathname.slice(basePath.length) || "/";
    return parseExtensionSuffix(`${suffix}${parsed.search}`, basePath);
}

function parseExtensionSuffix(
    value: string,
    basePath: string,
): ExtensionWebRequestTarget | undefined {
    const parsed = new URL(value, "http://localhost");
    const match = /^\/([^/]+)(\/.*)?$/u.exec(parsed.pathname);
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
                statusCode === 400 ? "Invalid Extension WebUI path" : "Extension WebUI asset not found",
            ),
    });
}

async function proxyHttp(
    request: IncomingMessage,
    response: ServerResponse,
    target: ResolvedProxyTarget,
    mountPath: string,
): Promise<void> {
    const upstreamUrl = resolveUpstreamUrl(
        target.upstream,
        target.upstreamPath,
    );
    await new Promise<void>((resolveRequest, rejectRequest) => {
        let proxyResponse: IncomingMessage | undefined;
        let settled = false;
        const cleanup = () => {
            request.off("aborted", downstreamClosed);
            response.off("close", downstreamClosed);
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
                headers: proxyHeaders(request.headers, upstreamUrl, mountPath),
                method: request.method ?? "GET",
            },
            (upstreamResponse) => {
                proxyResponse = upstreamResponse;
                response.statusCode = proxyResponse.statusCode ?? 502;
                if (proxyResponse.statusMessage !== undefined)
                    response.statusMessage = proxyResponse.statusMessage;
                copyResponseHeaders(proxyResponse.headers, response);
                proxyResponse.pipe(response);
                proxyResponse.once("end", () => finish());
                proxyResponse.once("error", (error) => finish(error));
            },
        );
        proxyRequest.once("error", (error) => finish(error));
        request.once("aborted", downstreamClosed);
        response.once("close", downstreamClosed);
        request.pipe(proxyRequest);
    }).catch((error) => {
        if (!response.headersSent) {
            writeError(response, 502, "Extension WebUI upstream failed");
            return;
        }
        response.destroy(error instanceof Error ? error : undefined);
    });
}

async function proxyUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: ResolvedProxyTarget,
    mountPath: string,
): Promise<void> {
    const upstreamUrl = resolveUpstreamUrl(
        target.upstream,
        target.upstreamPath,
    );
    await new Promise<void>((resolveSocket, rejectSocket) => {
        let upstreamSocket: Duplex | undefined;
        let responseStarted = false;
        let settled = false;
        const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            socket.off("close", downstreamClosed);
            upstreamSocket?.off("close", upstreamClosed);
            if ((error === undefined || responseStarted) && !socket.destroyed)
                socket.destroy();
            if (upstreamSocket !== undefined && !upstreamSocket.destroyed)
                upstreamSocket.destroy();
            if (error === undefined) resolveSocket();
            else rejectSocket(error);
        };
        const downstreamClosed = () => {
            proxyRequest.destroy();
            finish();
        };
        const upstreamClosed = () => finish();
        const proxyRequest = requestFor(upstreamUrl, {
            headers: {
                ...proxyHeaders(request.headers, upstreamUrl, mountPath),
                connection: "Upgrade",
                upgrade: request.headers.upgrade ?? "websocket",
            },
            method: request.method ?? "GET",
        });
        proxyRequest.once(
            "upgrade",
            (proxyResponse, connectedUpstream, upstreamHead) => {
                if (settled || socket.destroyed) {
                    connectedUpstream.destroy();
                    return;
                }
                responseStarted = true;
                upstreamSocket = connectedUpstream;
                writeUpgradeResponse(socket, proxyResponse);
                if (upstreamHead.length > 0) socket.write(upstreamHead);
                if (head.length > 0) upstreamSocket.write(head);
                socket.pipe(upstreamSocket);
                upstreamSocket.pipe(socket);
                upstreamSocket.once("close", upstreamClosed);
            },
        );
        proxyRequest.once("response", (proxyResponse) => {
            if (settled || socket.destroyed) {
                proxyResponse.destroy();
                return;
            }
            responseStarted = true;
            writeUpgradeResponse(socket, proxyResponse);
            proxyResponse.pipe(socket);
            proxyResponse.once("end", () => finish());
        });
        proxyRequest.once("error", (error) => finish(error));
        socket.once("close", downstreamClosed);
        proxyRequest.end();
    }).catch(() => {
        if (!socket.destroyed) {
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
): IncomingHttpHeaders {
    const next = { ...headers };
    for (const name of [
        "authorization",
        "cookie",
        "forwarded",
        "host",
        "proxy-authorization",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-port",
        "x-forwarded-proto",
    ]) {
        delete next[name];
    }
    next.host = upstream.host;
    next["x-forwarded-prefix"] = mountPath;
    return next;
}

function copyResponseHeaders(
    headers: IncomingHttpHeaders,
    response: ServerResponse,
): void {
    for (const [name, value] of Object.entries(headers)) {
        if (value === undefined || name.toLowerCase() === "set-cookie")
            continue;
        response.setHeader(name, value);
    }
}

function resolveUpstreamUrl(base: URL, suffix: string): URL {
    const parsed = new URL(suffix, "http://localhost");
    const result = new URL(base.toString());
    const prefix = result.pathname.replace(/\/+$/u, "");
    // URL gives an empty or query-only suffix a pathname of "/".
    const pathname = suffix.startsWith("/") ? parsed.pathname : "";
    result.pathname = `${prefix}${pathname}` || "/";
    result.search = parsed.search;
    result.hash = "";
    return result;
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
    if (!loopback)
        throw new Error("Extension WebUI upstream must be loopback-only.");
    return url;
}

function writeUpgradeResponse(socket: Duplex, response: IncomingMessage): void {
    const statusCode = response.statusCode ?? 502;
    const statusMessage = response.statusMessage ?? "Bad Gateway";
    socket.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\n`);
    for (let index = 0; index < response.rawHeaders.length; index += 2) {
        const name = response.rawHeaders[index];
        const value = response.rawHeaders[index + 1];
        if (
            name === undefined ||
            value === undefined ||
            name.toLowerCase() === "set-cookie"
        )
            continue;
        socket.write(`${name}: ${value}\r\n`);
    }
    socket.write("\r\n");
}

function rejectUpgrade(
    socket: Duplex,
    statusCode: number,
    message: string,
): void {
    const body = `${message}\n`;
    socket.end(
        [
            `HTTP/1.1 ${statusCode} ${upgradeStatusText(statusCode)}`,
            "Connection: close",
            "Content-Type: text/plain; charset=utf-8",
            `Content-Length: ${Buffer.byteLength(body)}`,
            "",
            body,
        ].join("\r\n"),
    );
}

function upgradeStatusText(statusCode: number): string {
    if (statusCode === 401) return "Unauthorized";
    if (statusCode === 404) return "Not Found";
    if (statusCode === 503) return "Service Unavailable";
    return "Bad Gateway";
}

function writeError(
    response: ServerResponse,
    statusCode: number,
    message: string,
): void {
    if (response.writableEnded || response.headersSent) {
        if (!response.writableEnded) response.destroy();
        return;
    }
    response.statusCode = statusCode;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: message }));
}

function isBrowserEntryRequest(
    request: IncomingMessage,
    suffix: string,
): boolean {
    const method = (request.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return false;
    const pathname = new URL(suffix, "http://localhost").pathname;
    return pathname !== "/api" && !pathname.startsWith("/api/");
}

function redirectToLogin(
    response: ServerResponse,
    loginPath: string,
    returnTo: string,
): void {
    const login = new URL(loginPath, "http://localhost");
    login.searchParams.set("returnTo", returnTo);
    response.statusCode = 302;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Location", `${login.pathname}${login.search}`);
    response.end();
}

function normalizeLoginPath(value: string): string {
    const trimmed = value.trim();
    if (!trimmed.startsWith("/"))
        throw new TypeError("Extension Web login path must be absolute.");
    return `${trimmed.replace(/\/+$/u, "")}/`;
}

function pathMatchesPrefix(pathname: string, prefix: string): boolean {
    return (
        prefix === "/" ||
        pathname === prefix ||
        pathname.startsWith(`${prefix}/`)
    );
}
