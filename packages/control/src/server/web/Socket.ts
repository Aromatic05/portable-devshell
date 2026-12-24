import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import type { ControlHttpLease } from "../http/Api.js";
type HttpHost = Pick<
    ControlHttpLease,
    | "registerRawRoute"
    | "registerRawPrefix"
    | "registerStaticDirectory"
    | "registerUpgradeHandler"
    | "registerUpgradePrefix"
>;
import {
    CONTROL_REMOTE_RPC_PATH,
    CONTROL_REMOTE_RPC_SUBPROTOCOL,
    CONTROL_WEB_BASE_PATH,
    WebServerChannel,
    type Channel,
    Protocol,
} from "@portable-devshell/shared";
import { WebSocketServer } from "ws";

const WEB_SOCKET_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;
const WEBRTC_OFFER_MAX_BODY_BYTES = 64 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

import type {
    ControlAcceptedChannel,
    ControlTransportListener,
} from "../transport/channel/Listener.js";
import { ControlWebSessionService } from "./auth/Session.js";
import {
    ControlWebSocketSessionAccess,
    type ControlWebSocketAccess,
    type ControlWebSocketAccessAuthorizer,
} from "./auth/Access.js";
import { ControlWebRtcBridge, type ControlWebRtcBridgeLike } from "./WebRtc.js";

interface ControlWebRtcOptions {
    readonly bridge?: ControlWebRtcBridgeLike;
    readonly enabled: boolean;
    readonly excludeInterfaces?: readonly string[];
    readonly homeDirectory?: string;
    readonly iceCandidates?: readonly string[];
    readonly includeInterfaces?: readonly string[];
    readonly stunServers?: readonly string[];
    readonly udpPortRange?: readonly [number, number];
    readonly workerExecutable?: string;
}

interface ControlWebSocketListenerOptions {
    access?: ControlWebSocketAccessAuthorizer;
    assetDirectory?: string;
    basePath?: string;
    http: HttpHost;
    path?: string;
    publicBaseUrl?: string;
    remotePath?: string | false;
    routeInstaller?: (http: HttpHost, sessions: ControlWebSessionService) => () => void;
    sessions: ControlWebSessionService;
    trustProxy?: boolean;
    webrtc?: ControlWebRtcOptions;
}

export class ControlWebSocketListener implements ControlTransportListener {
    readonly #access: ControlWebSocketAccessAuthorizer;
    readonly #assetDirectory?: string;
    readonly #basePath: string;
    readonly #channelsByAccess = new Map<string, Set<Channel>>();
    readonly #http: HttpHost;
    readonly #originOptions: SameOriginOptions;
    readonly #paths: Array<{
        accessKind: ControlWebSocketAccess["kind"];
        path: string;
    }>;
    readonly #pendingWebRtcByAccess = new Map<string, Set<{ cancel(): void }>>();
    readonly #routeInstaller?: ControlWebSocketListenerOptions["routeInstaller"];
    readonly #sessions: ControlWebSessionService;
    #webrtc?: ControlWebRtcOptions;
    readonly #webrtcBridge?: ControlWebRtcBridgeLike;
    readonly #ownsWebRtcBridge: boolean;
    #unsubscribeRevocation?: () => void;
    #accept?: (connection: ControlAcceptedChannel) => void;
    #removeRoutes?: () => void;
    #routesInstalled = false;
    #started = false;
    #webSocketServer?: WebSocketServer;

    constructor(options: ControlWebSocketListenerOptions) {
        this.#assetDirectory = options.assetDirectory;
        this.#basePath = Protocol.normalizeBasePath(options.basePath ?? CONTROL_WEB_BASE_PATH);
        this.#http = options.http;
        this.#originOptions = {
            ...(options.publicBaseUrl === undefined
                ? {}
                : { publicBaseUrl: options.publicBaseUrl }),
            ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
        };
        this.#routeInstaller = options.routeInstaller;
        this.#sessions = options.sessions;
        this.#webrtc = options.webrtc;
        if (options.webrtc?.enabled === true) {
            if (options.webrtc.bridge !== undefined) {
                this.#webrtcBridge = options.webrtc.bridge;
                this.#ownsWebRtcBridge = false;
            } else {
                this.#webrtcBridge = new ControlWebRtcBridge({
                    homeDirectory: options.webrtc.homeDirectory,
                    workerExecutable: options.webrtc.workerExecutable,
                });
                this.#ownsWebRtcBridge = true;
            }
        } else {
            this.#ownsWebRtcBridge = false;
        }
        this.#access = options.access ?? new ControlWebSocketSessionAccess(options.sessions);
        const browserPath = normalizeAbsolutePath(options.path ?? `${this.#basePath}/rpc`);
        const remotePath =
            options.remotePath ?? (options.access === undefined ? false : CONTROL_REMOTE_RPC_PATH);
        const normalizedRemotePath =
            remotePath === false ? undefined : normalizeAbsolutePath(remotePath);
        if (normalizedRemotePath === browserPath) {
            throw new Error("Control browser and native WebSocket paths must be distinct.");
        }
        this.#paths = [
            { accessKind: "browser", path: browserPath },
            ...(normalizedRemotePath === undefined
                ? []
                : [
                      {
                          accessKind: "native" as const,
                          path: normalizedRemotePath,
                      },
                  ]),
        ];
    }

    async start(accept: (connection: ControlAcceptedChannel) => void): Promise<void> {
        if (this.#started) return;
        this.#accept = accept;
        this.#unsubscribeRevocation = this.#access.onRevoked((key) => {
            this.#closeAccessChannels(key);
        });
        if (!this.#routesInstalled) {
            const removeRoutes = [this.#sessions.install(this.#http)];
            removeRoutes.push(
                this.#http.registerRawRoute(
                    "get",
                    `${this.#basePath}/webrtc/config`,
                    async (request, response) => {
                        if (!this.#started) {
                            writeJsonResponse(response, 503, { error: "Service Unavailable" });
                            return;
                        }
                        if ((await this.#requireBrowserAccess(request, response)) === undefined)
                            return;
                        const enabled =
                            this.#webrtc?.enabled === true && this.#webrtcBridge !== undefined;
                        writeJsonResponse(response, 200, {
                            enabled,
                            stunServers: enabled ? [...(this.#webrtc?.stunServers ?? [])] : [],
                        });
                    },
                ),
            );
            removeRoutes.push(
                this.#http.registerRawRoute(
                    "post",
                    `${this.#basePath}/webrtc/offer`,
                    async (request, response) => {
                        await this.#handleWebRtcOffer(request, response);
                    },
                ),
            );
            if (this.#routeInstaller !== undefined) {
                removeRoutes.push(this.#routeInstaller(this.#http, this.#sessions));
            }
            if (this.#assetDirectory !== undefined) {
                removeRoutes.push(
                    this.#http.registerStaticDirectory(this.#basePath, this.#assetDirectory),
                );
                if (this.#basePath !== "/") {
                    removeRoutes.push(
                        this.#http.registerRawRoute("get", "/", (request, response) => {
                            const search = new URL(request.url ?? "/", "http://localhost").search;
                            response.statusCode = 302;
                            response.setHeader("Location", `${this.#basePath}/${search}`);
                            response.setHeader("Cache-Control", "no-cache");
                            response.end();
                        }),
                    );
                }
            }
            for (const route of this.#paths) {
                removeRoutes.push(
                    this.#http.registerUpgradeHandler(route.path, async (request, socket, head) => {
                        await this.#handleUpgrade(request, socket, head, route.accessKind);
                    }),
                );
            }
            this.#removeRoutes = () => {
                for (const remove of removeRoutes.reverse()) remove();
            };
            this.#routesInstalled = true;
        }
        this.#webSocketServer = new WebSocketServer({
            clientTracking: true,
            handleProtocols: (protocols) =>
                protocols.has(CONTROL_REMOTE_RPC_SUBPROTOCOL)
                    ? CONTROL_REMOTE_RPC_SUBPROTOCOL
                    : false,
            maxPayload: WEB_SOCKET_MAX_MESSAGE_SIZE,
            noServer: true,
        });
        this.#started = true;
    }

    async close(): Promise<void> {
        this.#started = false;
        this.#accept = undefined;
        this.#sessions.stop();
        this.#unsubscribeRevocation?.();
        this.#unsubscribeRevocation = undefined;
        for (const pending of [...this.#pendingWebRtcByAccess.values()]) {
            for (const entry of [...pending]) entry.cancel();
        }
        this.#pendingWebRtcByAccess.clear();
        for (const channels of [...this.#channelsByAccess.values()]) {
            for (const channel of [...channels]) {
                channel.close(new Error("Control server stopping."));
            }
        }
        this.#channelsByAccess.clear();
        this.#removeRoutes?.();
        this.#removeRoutes = undefined;
        this.#routesInstalled = false;
        if (this.#ownsWebRtcBridge && this.#webrtcBridge !== undefined) {
            await this.#webrtcBridge.close().catch(() => undefined);
        }
        const server = this.#webSocketServer;
        this.#webSocketServer = undefined;
        if (server === undefined) return;
        for (const socket of server.clients) {
            socket.close(1001, "control server stopping");
            socket.terminate();
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    async #handleUpgrade(
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        expectedAccessKind: ControlWebSocketAccess["kind"],
    ): Promise<void> {
        const server = this.#webSocketServer;
        const accept = this.#accept;
        if (!this.#started || server === undefined || accept === undefined) {
            writeUpgradeError(socket, 503, "Service Unavailable");
            return;
        }
        if (!hasSameOrigin(request, this.#originOptions)) {
            writeUpgradeError(socket, 403, "Forbidden");
            return;
        }
        const fetchSite = readFetchSiteHeader(request);
        if (
            fetchSite !== undefined &&
            (expectedAccessKind === "browser"
                ? fetchSite !== "same-origin"
                : fetchSite === "cross-site")
        ) {
            writeUpgradeError(socket, 403, "Forbidden");
            return;
        }
        const access = await this.#authorizeAccess(request, expectedAccessKind);
        if (access === undefined) {
            writeUpgradeError(socket, 401, "Unauthorized");
            return;
        }
        if (
            hasCookieHeader(request) &&
            (request.headers.origin === undefined ||
                (fetchSite !== undefined && fetchSite !== "same-origin"))
        ) {
            writeUpgradeError(socket, 403, "Forbidden");
            return;
        }
        if (!hasProtocol(request, CONTROL_REMOTE_RPC_SUBPROTOCOL)) {
            writeUpgradeError(socket, 426, "Upgrade Required", {
                "Sec-WebSocket-Protocol": CONTROL_REMOTE_RPC_SUBPROTOCOL,
            });
            return;
        }
        server.handleUpgrade(request, socket, head, (webSocket) => {
            const channel = new WebServerChannel(webSocket as never);
            this.#registerAccessChannel(access, channel);
            accept({
                admission: {
                    allowedPeers: access.kind === "browser" ? ["web"] : ["cli", "tui"],
                    subject: {
                        id: access.key,
                        kind:
                            access.kind === "browser"
                                ? "web-session"
                                : access.authMethod === "oauth2"
                                  ? "oauth2"
                                  : "bearer",
                    },
                },
                channel,
            });
        });
    }

    updateWebRtcNetwork(options: {
        readonly excludeInterfaces?: readonly string[];
        readonly iceCandidates?: readonly string[];
        readonly includeInterfaces?: readonly string[];
        readonly udpPortRange?: readonly [number, number];
    }): void {
        if (this.#webrtc === undefined) return;
        this.#webrtc = {
            ...this.#webrtc,
            excludeInterfaces: options.excludeInterfaces,
            iceCandidates: options.iceCandidates,
            includeInterfaces: options.includeInterfaces,
            udpPortRange: options.udpPortRange,
        };
    }

    async #handleWebRtcOffer(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const accept = this.#accept;
        const bridge = this.#webrtcBridge;
        if (!this.#started || accept === undefined) {
            writeJsonResponse(response, 503, { error: "Service Unavailable" });
            return;
        }
        if (this.#webrtc?.enabled !== true || bridge === undefined) {
            writeJsonResponse(response, 404, { error: "WebRTC transport is disabled." });
            return;
        }
        const access = await this.#requireBrowserAccess(request, response);
        if (access === undefined) return;
        let body: unknown;
        try {
            body = await readJsonBody(request, WEBRTC_OFFER_MAX_BODY_BYTES);
        } catch (error) {
            const status =
                error instanceof Error && error.message === "Body too large." ? 413 : 400;
            writeJsonResponse(response, status, {
                error: error instanceof Error ? error.message : "Invalid JSON body.",
            });
            return;
        }
        if (
            typeof body !== "object" ||
            body === null ||
            typeof (body as { sdp?: unknown }).sdp !== "string" ||
            (body as { sdp: string }).sdp.trim().length === 0
        ) {
            writeJsonResponse(response, 400, { error: "Missing WebRTC SDP offer." });
            return;
        }
        const offerSdp = (body as { sdp: string }).sdp;

        let revoked = false;
        let sessionId: string | undefined;
        let openedChannel: Channel | undefined;
        const pendingSet = this.#pendingWebRtcByAccess.get(access.key) ?? new Set();
        this.#pendingWebRtcByAccess.set(access.key, pendingSet);
        const pendingEntry = {
            cancel: () => {
                revoked = true;
                if (sessionId !== undefined) {
                    bridge.closeSession(sessionId);
                }
                if (openedChannel !== undefined) {
                    openedChannel.close(new Error("Control client authorization was revoked."));
                }
            },
        };
        pendingSet.add(pendingEntry);
        const cleanupPending = () => {
            pendingSet.delete(pendingEntry);
            if (pendingSet.size === 0) {
                this.#pendingWebRtcByAccess.delete(access.key);
            }
        };

        try {
            const result = await bridge.acceptOffer({
                excludeInterfaces: this.#webrtc.excludeInterfaces,
                iceCandidates: this.#webrtc.iceCandidates,
                includeInterfaces: this.#webrtc.includeInterfaces,
                ...(this.#webrtc.udpPortRange === undefined
                    ? {}
                    : { udpPortRange: this.#webrtc.udpPortRange }),
                onOpen: (channel) => {
                    openedChannel = channel;
                    cleanupPending();
                    if (
                        revoked ||
                        !this.#started ||
                        this.#accept !== accept ||
                        (access.expiresAtMs !== undefined && access.expiresAtMs <= Date.now())
                    ) {
                        channel.close(new Error("Control client authorization was revoked."));
                        return;
                    }
                    this.#registerAccessChannel(access, channel);
                    accept({
                        admission: {
                            allowedPeers: ["web"],
                            subject: {
                                id: access.key,
                                kind: "web-session",
                            },
                        },
                        channel,
                    });
                },
                sdp: offerSdp,
                stunServers: this.#webrtc.stunServers,
            });
            sessionId = result.sessionId;
            if (revoked || !this.#started) {
                cleanupPending();
                bridge.closeSession(result.sessionId);
                writeJsonResponse(response, 401, { error: "Unauthorized" });
                return;
            }
            writeJsonResponse(response, 200, {
                sdp: result.sdp,
                sessionId: result.sessionId,
            });
        } catch (error) {
            cleanupPending();
            writeJsonResponse(response, 502, {
                error: error instanceof Error ? error.message : "WebRTC negotiation failed.",
            });
        }
    }

    async #authorizeAccess(
        request: IncomingMessage,
        expectedKind: ControlWebSocketAccess["kind"],
    ): Promise<ControlWebSocketAccess | undefined> {
        const access = await this.#access.authorize(request);
        if (
            access === undefined ||
            access.kind !== expectedKind ||
            (access.expiresAtMs !== undefined && access.expiresAtMs <= Date.now())
        ) {
            return undefined;
        }
        return access;
    }

    async #requireBrowserAccess(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<ControlWebSocketAccess | undefined> {
        if (!hasSameOrigin(request, this.#originOptions)) {
            writeJsonResponse(response, 403, { error: "Forbidden" });
            return undefined;
        }
        const fetchSite = readFetchSiteHeader(request);
        if (fetchSite !== undefined && fetchSite !== "same-origin") {
            writeJsonResponse(response, 403, { error: "Forbidden" });
            return undefined;
        }
        const access = await this.#authorizeAccess(request, "browser");
        if (access === undefined) {
            writeJsonResponse(response, 401, { error: "Unauthorized" });
            return undefined;
        }
        const method = (request.method ?? "GET").toUpperCase();
        const isSafeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
        if (!isSafeMethod && hasCookieHeader(request) && request.headers.origin === undefined) {
            writeJsonResponse(response, 403, { error: "Forbidden" });
            return undefined;
        }
        return access;
    }

    #registerAccessChannel(access: ControlWebSocketAccess, channel: Channel): void {
        const channels = this.#channelsByAccess.get(access.key) ?? new Set();
        channels.add(channel);
        this.#channelsByAccess.set(access.key, channels);
        let expiryTimer: ReturnType<typeof setTimeout> | undefined;
        let closed = false;
        const scheduleExpiry = (expiresAtMs: number): void => {
            if (closed) return;
            const remaining = expiresAtMs - Date.now();
            if (remaining <= 0) {
                channel.close(new Error("Control client authorization expired."));
                return;
            }
            expiryTimer = setTimeout(
                () => {
                    expiryTimer = undefined;
                    if (closed) return;
                    if (Date.now() >= expiresAtMs) {
                        channel.close(new Error("Control client authorization expired."));
                    } else {
                        scheduleExpiry(expiresAtMs);
                    }
                },
                Math.min(remaining, MAX_TIMER_DELAY_MS),
            );
            expiryTimer.unref?.();
        };
        channel.onClose(() => {
            closed = true;
            if (expiryTimer !== undefined) {
                clearTimeout(expiryTimer);
                expiryTimer = undefined;
            }
            channels.delete(channel);
            if (channels.size === 0) this.#channelsByAccess.delete(access.key);
        });
        if (access.expiresAtMs !== undefined) {
            scheduleExpiry(access.expiresAtMs);
        }
    }

    #closeAccessChannels(key: string): void {
        const pending = this.#pendingWebRtcByAccess.get(key);
        if (pending !== undefined) {
            this.#pendingWebRtcByAccess.delete(key);
            for (const entry of [...pending]) {
                entry.cancel();
            }
        }
        const channels = this.#channelsByAccess.get(key);
        if (channels === undefined) return;
        this.#channelsByAccess.delete(key);
        for (const channel of [...channels]) {
            channel.close(new Error("Control client authorization was revoked."));
        }
    }
}

function normalizeAbsolutePath(value: string): string {
    if (!value.startsWith("/")) throw new Error("Control WebSocket path must be absolute.");
    return value.replace(/\/+$/u, "");
}

function hasProtocol(request: IncomingMessage, expected: string): boolean {
    const header = request.headers["sec-websocket-protocol"];
    const value = Array.isArray(header) ? header.join(",") : header;
    return value?.split(",").some((protocol) => protocol.trim() === expected) ?? false;
}

export interface SameOriginOptions {
    readonly publicBaseUrl?: string;
    readonly trustProxy?: boolean;
}

export function readFetchSiteHeader(request: IncomingMessage): string | undefined {
    const header = request.headers["sec-fetch-site"];
    const value = Array.isArray(header) ? header[0] : header;
    return value?.trim().toLowerCase();
}

export function hasCookieHeader(request: IncomingMessage): boolean {
    const cookie = request.headers.cookie;
    if (Array.isArray(cookie)) return cookie.some((entry) => entry.trim().length > 0);
    return typeof cookie === "string" && cookie.trim().length > 0;
}

export function hasSameOrigin(request: IncomingMessage, options: SameOriginOptions = {}): boolean {
    const rawOrigin = request.headers.origin;
    if (rawOrigin === undefined) return true;
    if (Array.isArray(rawOrigin)) return false;
    let parsedOrigin: URL;
    try {
        parsedOrigin = new URL(rawOrigin);
    } catch {
        return false;
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
        return false;
    }
    const normalizedOrigin = parsedOrigin.origin;
    const allowedOrigins = resolveExpectedOrigins(request, options);
    return allowedOrigins.has(normalizedOrigin);
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
    if (typeof address !== "string") return false;
    const trimmed = address
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/gu, "");
    return (
        trimmed === "::1" ||
        /^127(?:\.\d{1,3}){3}$/u.test(trimmed) ||
        /^::ffff:127(?:\.\d{1,3}){3}$/u.test(trimmed)
    );
}

function isLoopbackOriginUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

function resolveExpectedOrigins(request: IncomingMessage, options: SameOriginOptions): Set<string> {
    const allowed = new Set<string>();
    let hasNonLoopbackPublicBase = false;
    const addOrigin = (candidate: string | undefined): URL | undefined => {
        if (candidate === undefined || candidate.trim().length === 0) return undefined;
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                allowed.add(parsed.origin);
                return parsed;
            }
        } catch {
            // Ignore malformed candidate origins.
        }
        return undefined;
    };
    const addHost = (scheme: "http" | "https", rawHost: string | undefined) => {
        if (rawHost === undefined) return;
        const trimmed = rawHost.trim();
        if (trimmed.length === 0 || /[\s/\\@]/u.test(trimmed)) return;
        addOrigin(`${scheme}://${trimmed}`);
    };

    const publicParsed = addOrigin(options.publicBaseUrl);
    if (publicParsed !== undefined && !isLoopbackOriginUrl(publicParsed)) {
        hasNonLoopbackPublicBase = true;
    }

    const encrypted = (request.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
    const trustedProxyPeer =
        options.trustProxy === true && isLoopbackRemoteAddress(request.socket?.remoteAddress);
    const forwardedProto = trustedProxyPeer
        ? readFirstHeaderToken(request.headers["x-forwarded-proto"])?.toLowerCase()
        : undefined;
    const scheme: "http" | "https" =
        forwardedProto === "https" || forwardedProto === "http"
            ? forwardedProto
            : encrypted
              ? "https"
              : "http";

    const hostHeader = Array.isArray(request.headers.host)
        ? request.headers.host[0]
        : request.headers.host;
    addHost(scheme, hostHeader);

    if (trustedProxyPeer && !hasNonLoopbackPublicBase) {
        const forwardedHost = readFirstHeaderToken(request.headers["x-forwarded-host"]);
        addHost(scheme, forwardedHost);
    }

    return allowed;
}

function readFirstHeaderToken(value: string | string[] | undefined): string | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== "string") return undefined;
    const first = raw.split(",", 1)[0]?.trim();
    return first && first.length > 0 ? first : undefined;
}

function writeUpgradeError(
    socket: Duplex,
    statusCode: number,
    statusText: string,
    headers: Record<string, string> = {},
): void {
    const lines = [
        `HTTP/1.1 ${statusCode} ${statusText}`,
        "Connection: close",
        "Content-Length: 0",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
    ];
    socket.end(lines.join("\r\n"));
}

function writeJsonResponse(response: ServerResponse, statusCode: number, payload: unknown): void {
    if (response.writableEnded) return;
    const body = JSON.stringify(payload);
    response.statusCode = statusCode;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Length", Buffer.byteLength(body));
    response.end(body);
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of request) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, "utf8");
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) throw new Error("Body too large.");
        chunks.push(buf);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new Error("Invalid JSON body.");
    }
}
