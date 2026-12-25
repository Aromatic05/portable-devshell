import { timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";

import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type MemoryRecord,
    type MemoryScope,
    type ReplayCursor,
    type StoredEventEnvelope,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { DriverCapabilityError } from "@portable-devshell/harness-driver-core";
import {
    Endpoint,
    Event,
    Rpc,
    WebServerChannel,
    type Host,
    type Port,
    type RpcContext,
} from "@portable-devshell/shared";
import { WebSocket, WebSocketServer, type RawData } from "ws";

import { OrchestratorError, type HarnessOrchestrator } from "./Orchestrator.js";

export const DAEMON_SERVER_VERSION = "0.1.0";
export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;

const MIME_TYPES: Readonly<Record<string, string>> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
};

export interface HarnessDaemonServerOptions {
    readonly orchestrator: HarnessOrchestrator;
    readonly host?: string;
    readonly port?: number;
    readonly gatewayToken?: string;
    readonly webDistDir?: string;
    readonly basePath?: string;
}

export interface StartedHarnessDaemonServer {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly wsUrl: string;
    readonly rpcUrl: string;
    readonly mcpBridgeUrl: string;
    readonly gatewayToken?: string;
    close(): Promise<void>;
}

interface WsClientSession {
    readonly socket: WebSocket;
    helloDone: boolean;
    subscribedShell: boolean;
    readonly subscribedThreads: Set<string>;
}

interface RpcClientSession {
    readonly channel: WebServerChannel;
    readonly endpoint: Endpoint;
    readonly port: Port;
    readonly rpc: Rpc;
    eventSender?: Event;
    peerHost?: Host;
    helloDone: boolean;
    subscribedShell: boolean;
    readonly subscribedThreads: Set<string>;
    closed: boolean;
    close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constantTimeTokenMatch(expected: string, candidate: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(candidate, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function extractGatewayToken(req: IncomingMessage, url: URL): string | undefined {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
        const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    const headerToken = req.headers["x-devshell-gateway-token"];
    if (typeof headerToken === "string" && headerToken.trim().length > 0) {
        return headerToken.trim();
    }
    const queryToken = url.searchParams.get("token");
    if (queryToken && queryToken.trim().length > 0) {
        return queryToken.trim();
    }
    return undefined;
}

function stripBasePrefix(pathname: string, basePath?: string): string {
    const prefixes = [
        ...(basePath ? [basePath.replace(/\/+$/u, "")] : []),
        "/web/extensions/harness",
    ];
    for (const prefix of prefixes) {
        if (!prefix || prefix === "/") continue;
        if (pathname === prefix) return "/";
        if (pathname.startsWith(`${prefix}/`)) {
            return pathname.slice(prefix.length);
        }
    }
    return pathname;
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
    });
    res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
            throw new Error("Request body exceeds maximum size.");
        }
        chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    return JSON.parse(text) as unknown;
}

function rawDataToString(data: RawData): string {
    if (typeof data === "string") return data;
    if (Buffer.isBuffer(data)) return data.toString("utf8");
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
    return Buffer.from(data).toString("utf8");
}

function isShellRelevantEvent(envelope: StoredEventEnvelope): boolean {
    const type = envelope.event.type;
    return type !== "item.appended" && type !== "item.delta";
}

function hasSubprotocol(req: IncomingMessage, expected: string): boolean {
    const header = req.headers["sec-websocket-protocol"];
    const value = Array.isArray(header) ? header.join(",") : header;
    return value?.split(",").some((protocol) => protocol.trim() === expected) ?? false;
}

function readFirstHeader(req: IncomingMessage, name: string): string | undefined {
    const raw = req.headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeForwardedPrefix(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    if (!raw.startsWith("/") || raw.startsWith("//")) return undefined;
    if (/[\s<>"'`\\]/u.test(raw)) return undefined;
    const normalized = raw.replace(/\/+$/u, "");
    return normalized.length > 0 ? normalized : undefined;
}

function injectBaseHref(html: string, baseHref: string): string {
    if (/<base\b/iu.test(html)) {
        return html;
    }
    const baseTag = `<base href="${baseHref}" />`;
    if (/<head\b[^>]*>/iu.test(html)) {
        return html.replace(/<head\b[^>]*>/iu, (match) => `${match}${baseTag}`);
    }
    if (/<html\b[^>]*>/iu.test(html)) {
        return html.replace(/<html\b[^>]*>/iu, (match) => `${match}<head>${baseTag}</head>`);
    }
    return `${baseTag}${html}`;
}

function parseReplayCursor(value: unknown): ReplayCursor | undefined {
    if (!isRecord(value)) return undefined;
    if (
        typeof value.eventLogId === "string" &&
        value.eventLogId.length > 0 &&
        typeof value.seq === "number" &&
        Number.isInteger(value.seq) &&
        value.seq >= 0
    ) {
        return { eventLogId: value.eventLogId, seq: value.seq };
    }
    return undefined;
}

function extractErrorInfo(error: unknown): { code: string; message: string } {
    if (error instanceof OrchestratorError) {
        return { code: error.code, message: error.message };
    }
    if (error instanceof DriverCapabilityError) {
        return { code: "driver.capability_unsupported", message: error.message };
    }
    if (error instanceof Error) {
        return { code: "command.failed", message: error.message };
    }
    return { code: "command.failed", message: String(error) };
}

export class HarnessDaemonServer {
    readonly #orchestrator: HarnessOrchestrator;
    readonly #host: string;
    readonly #port: number;
    readonly #gatewayToken?: string;
    readonly #webDistDir?: string;
    readonly #basePath?: string;
    readonly #startedAt = Date.now();

    #httpServer?: Server;
    #wss?: WebSocketServer;
    #rpcWss?: WebSocketServer;
    readonly #clients = new Set<WsClientSession>();
    readonly #rpcClients = new Set<RpcClientSession>();
    #unsubscribeStore?: () => void;

    constructor(options: HarnessDaemonServerOptions) {
        this.#orchestrator = options.orchestrator;
        this.#host = options.host ?? "127.0.0.1";
        this.#port = options.port ?? 0;
        this.#gatewayToken =
            options.gatewayToken && options.gatewayToken.trim().length > 0
                ? options.gatewayToken.trim()
                : undefined;
        this.#webDistDir = options.webDistDir ? resolve(options.webDistDir) : undefined;
        this.#basePath = options.basePath;
    }

    async start(): Promise<StartedHarnessDaemonServer> {
        const httpServer = createServer((req, res) => {
            void this.#handleHttp(req, res).catch((error: unknown) => {
                if (!res.headersSent) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 500, { ok: false, code: info.code, message: info.message });
                }
            });
        });

        const wss = new WebSocketServer({ noServer: true });
        const rpcWss = new WebSocketServer({
            noServer: true,
            handleProtocols: (protocols) =>
                protocols.has(HARNESS_DEVSHELL_RPC_SUBPROTOCOL)
                    ? HARNESS_DEVSHELL_RPC_SUBPROTOCOL
                    : false,
        });

        httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            const url = this.#parseUrl(req);
            const routePath = stripBasePrefix(url.pathname, this.#basePath);
            if (routePath === "/ws") {
                const authorized = this.#isAuthorized(req, url);
                wss.handleUpgrade(req, socket, head, (ws) => {
                    if (!authorized) {
                        ws.close(4401, "Unauthorized");
                        return;
                    }
                    this.#attachWsClient(ws);
                });
                return;
            }

            if (routePath === "/rpc") {
                if (!hasSubprotocol(req, HARNESS_DEVSHELL_RPC_SUBPROTOCOL)) {
                    socket.end(
                        [
                            "HTTP/1.1 426 Upgrade Required",
                            "Connection: close",
                            `Sec-WebSocket-Protocol: ${HARNESS_DEVSHELL_RPC_SUBPROTOCOL}`,
                            "Content-Length: 0",
                            "",
                            "",
                        ].join("\r\n"),
                    );
                    return;
                }
                const authorized = this.#isAuthorized(req, url);
                rpcWss.handleUpgrade(req, socket, head, (ws) => {
                    if (!authorized) {
                        ws.close(4401, "Unauthorized");
                        return;
                    }
                    this.#attachRpcClient(ws);
                });
                return;
            }

            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
        });

        await new Promise<void>((resolveListen, rejectListen) => {
            httpServer.once("error", rejectListen);
            httpServer.listen(this.#port, this.#host, () => {
                httpServer.off("error", rejectListen);
                resolveListen();
            });
        });

        this.#httpServer = httpServer;
        this.#wss = wss;
        this.#rpcWss = rpcWss;

        const address = httpServer.address() as AddressInfo;
        const boundPort = address.port;
        const urlHost = this.#host.includes(":") ? `[${this.#host}]` : this.#host;
        const baseUrl = `http://${urlHost}:${boundPort}`;
        const wsUrl = `ws://${urlHost}:${boundPort}/ws`;
        const rpcUrl = `ws://${urlHost}:${boundPort}/rpc`;
        const mcpBridgeUrl = `${baseUrl}/mcp/bridge`;

        this.#orchestrator.setBridgeEndpointUrl(mcpBridgeUrl);

        this.#unsubscribeStore = this.#orchestrator.store.subscribe((envelope) => {
            this.#broadcastEnvelope(envelope);
        });

        return {
            host: this.#host,
            port: boundPort,
            url: baseUrl,
            wsUrl,
            rpcUrl,
            mcpBridgeUrl,
            ...(this.#gatewayToken !== undefined ? { gatewayToken: this.#gatewayToken } : {}),
            close: async () => await this.close(),
        };
    }

    async close(): Promise<void> {
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;

        for (const client of this.#clients) {
            try {
                client.socket.close(1001, "Server shutting down");
            } catch {
                // ignore
            }
        }
        this.#clients.clear();

        for (const rpcClient of [...this.#rpcClients]) {
            rpcClient.close();
        }
        this.#rpcClients.clear();

        if (this.#wss) {
            await new Promise<void>((resolveClose) => {
                this.#wss?.close(() => resolveClose());
            });
            this.#wss = undefined;
        }

        if (this.#rpcWss) {
            await new Promise<void>((resolveClose) => {
                this.#rpcWss?.close(() => resolveClose());
            });
            this.#rpcWss = undefined;
        }

        if (this.#httpServer) {
            const server = this.#httpServer;
            this.#httpServer = undefined;
            await new Promise<void>((resolveClose) => {
                server.close(() => resolveClose());
            });
        }
    }

    // ---- HTTP Routing ----

    #parseUrl(req: IncomingMessage): URL {
        const host = req.headers.host ?? `${this.#host}:${this.#port}`;
        return new URL(req.url ?? "/", `http://${host}`);
    }

    #isAuthorized(req: IncomingMessage, url: URL): boolean {
        if (!this.#gatewayToken) return true;
        const token = extractGatewayToken(req, url);
        if (!token) return false;
        return constantTimeTokenMatch(this.#gatewayToken, token);
    }

    async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = this.#parseUrl(req);
        const method = req.method ?? "GET";
        const routePath = stripBasePrefix(url.pathname, this.#basePath);

        // Per-Thread Scoped MCP Bridge authenticates with its own short-lived Bearer token
        if (routePath === "/mcp/bridge") {
            await this.#orchestrator.bridge.handleHttpRequest(req, res);
            return;
        }

        // Health endpoint is open for Control gateway probes
        if (method === "GET" && routePath === "/api/health") {
            const snapshot = await this.#orchestrator.getShellSnapshot();
            writeJson(res, 200, {
                ok: true,
                version: DAEMON_SERVER_VERSION,
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                eventLogId: snapshot.eventLogId,
                latestSeq: snapshot.seq,
                controlConnected: snapshot.controlConnected,
                uptimeMs: Date.now() - this.#startedAt,
            });
            return;
        }

        // Inbound channel webhooks (uses channel-level secret if configured)
        if (method === "POST" && routePath.startsWith("/api/webhooks/")) {
            const channelId = decodeURIComponent(routePath.slice("/api/webhooks/".length));
            if (!channelId) {
                writeJson(res, 404, { ok: false, message: "Missing channelId." });
                return;
            }
            const body = (await readJsonBody(req)) as JsonValue;
            const headers: Record<string, string | undefined> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
            }
            try {
                const result = await this.#orchestrator.channels.handleInboundWebhook(
                    channelId,
                    body,
                    headers,
                );
                writeJson(res, 200, { ok: true, result });
            } catch (error: unknown) {
                const info = extractErrorInfo(error);
                writeJson(res, 400, { ok: false, code: info.code, message: info.message });
            }
            return;
        }

        // Authenticated /api/* routes
        if (routePath.startsWith("/api/")) {
            if (!this.#isAuthorized(req, url)) {
                writeJson(res, 401, { ok: false, code: "unauthorized", message: "Unauthorized" });
                return;
            }

            if (method === "GET" && routePath === "/api/shell") {
                const snapshot = await this.#orchestrator.getShellSnapshot();
                writeJson(res, 200, snapshot);
                return;
            }

            if (method === "GET" && routePath === "/api/threads/search") {
                const q = url.searchParams.get("q") ?? "";
                const projectId = url.searchParams.get("projectId") ?? undefined;
                const sid = url.searchParams.get("sid") ?? undefined;
                const limitRaw = url.searchParams.get("limit");
                const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
                const threads = this.#orchestrator.store.searchThreads(q, {
                    ...(projectId ? { projectId } : {}),
                    ...(sid ? { sid } : {}),
                    ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
                });
                writeJson(res, 200, { threads });
                return;
            }

            if (method === "GET" && routePath.startsWith("/api/threads/")) {
                const threadId = decodeURIComponent(routePath.slice("/api/threads/".length));
                const detail = await this.#orchestrator.getThreadDetail(threadId);
                if (!detail) {
                    writeJson(res, 404, {
                        ok: false,
                        code: "thread.not_found",
                        message: `Thread "${threadId}" not found.`,
                    });
                    return;
                }
                writeJson(res, 200, detail);
                return;
            }

            if (method === "GET" && routePath === "/api/memories") {
                const scopeParam = url.searchParams.get("scope") ?? undefined;
                const scope =
                    scopeParam === "global" || scopeParam === "project" || scopeParam === "thread"
                        ? (scopeParam as MemoryScope)
                        : undefined;
                const projectId = url.searchParams.get("projectId") ?? undefined;
                const threadId = url.searchParams.get("threadId") ?? undefined;
                const query = url.searchParams.get("q") ?? undefined;
                const limitRaw = url.searchParams.get("limit");
                const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
                const safeLimit =
                    limit !== undefined && Number.isFinite(limit)
                        ? Math.min(Math.max(1, limit), 200)
                        : undefined;

                let memories: MemoryRecord[];
                if (scope === undefined && (projectId !== undefined || threadId !== undefined)) {
                    // When scope is omitted alongside projectId/threadId, return global + project + thread
                    // memories relevant to the context instead of filtering out global or thread scopes.
                    const byId = new Map<string, MemoryRecord>();
                    const addAll = (items: readonly MemoryRecord[]) => {
                        for (const item of items) {
                            byId.set(item.id, item);
                        }
                    };
                    addAll(
                        this.#orchestrator.store.searchMemories({
                            scope: "global",
                            ...(query ? { query } : {}),
                            ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
                        }),
                    );
                    if (projectId !== undefined) {
                        addAll(
                            this.#orchestrator.store.searchMemories({
                                scope: "project",
                                projectId,
                                ...(query ? { query } : {}),
                                ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
                            }),
                        );
                        if (threadId === undefined) {
                            const projectThreads = this.#orchestrator.store.listThreads({
                                projectId,
                            });
                            for (const thread of projectThreads) {
                                addAll(
                                    this.#orchestrator.store.searchMemories({
                                        scope: "thread",
                                        threadId: thread.id,
                                        ...(query ? { query } : {}),
                                        ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
                                    }),
                                );
                            }
                        }
                    }
                    if (threadId !== undefined) {
                        addAll(
                            this.#orchestrator.store.searchMemories({
                                scope: "thread",
                                threadId,
                                ...(query ? { query } : {}),
                                ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
                            }),
                        );
                    }
                    memories = Array.from(byId.values()).sort((a, b) =>
                        b.updatedAt.localeCompare(a.updatedAt),
                    );
                    if (safeLimit !== undefined && memories.length > safeLimit) {
                        memories = memories.slice(0, safeLimit);
                    }
                } else {
                    memories = this.#orchestrator.store.searchMemories({
                        ...(scope ? { scope } : {}),
                        ...(projectId ? { projectId } : {}),
                        ...(threadId ? { threadId } : {}),
                        ...(query ? { query } : {}),
                        ...(safeLimit !== undefined ? { limit: safeLimit } : {}),
                    });
                }
                writeJson(res, 200, { memories });
                return;
            }

            if (method === "POST" && routePath === "/api/commands") {
                let body: unknown;
                try {
                    body = await readJsonBody(req);
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 400, { ok: false, code: "invalid_json", message: info.message });
                    return;
                }
                if (!isRecord(body) || typeof body.type !== "string") {
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_command",
                        message: "Command body must be a JSON object with a string 'type'.",
                    });
                    return;
                }
                try {
                    const result = await this.#orchestrator.handleCommand(
                        body as unknown as HarnessCommand,
                    );
                    writeJson(res, 200, { ok: true, result });
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 400, { ok: false, code: info.code, message: info.message });
                }
                return;
            }

            writeJson(res, 404, {
                ok: false,
                code: "not_found",
                message: `Unknown API route: ${routePath}`,
            });
            return;
        }

        // Static WebUI hosting (SPA fallback for non-API routes)
        if ((method === "GET" || method === "HEAD") && this.#webDistDir) {
            const forwardedPrefix = sanitizeForwardedPrefix(
                readFirstHeader(req, "x-forwarded-prefix"),
            );

            // Redirect direct non-trailing-slash mount requests (or proxies supplying x-forwarded-uri)
            // so relative `./assets/*` URLs never resolve against the parent path and 404.
            if (routePath === "/") {
                const forwardedUri =
                    readFirstHeader(req, "x-forwarded-uri") ??
                    readFirstHeader(req, "x-original-url");
                if (forwardedPrefix !== undefined && forwardedUri !== undefined) {
                    const origPath = new URL(forwardedUri, "http://localhost").pathname;
                    if (origPath === forwardedPrefix) {
                        res.writeHead(302, {
                            location: `${forwardedPrefix}/${url.search}`,
                            "cache-control": "no-cache",
                        });
                        res.end();
                        return;
                    }
                } else if (forwardedPrefix === undefined) {
                    const barePrefixes = [
                        ...(this.#basePath ? [this.#basePath.replace(/\/+$/u, "")] : []),
                        "/web/extensions/harness",
                    ];
                    if (barePrefixes.some((prefix) => prefix && url.pathname === prefix)) {
                        res.writeHead(302, {
                            location: `${url.pathname}/${url.search}`,
                            "cache-control": "no-cache",
                        });
                        res.end();
                        return;
                    }
                }
            }

            const served = await this.#serveStaticFile(
                routePath,
                method === "HEAD",
                res,
                forwardedPrefix,
            );
            if (served) return;
        }

        writeJson(res, 404, { ok: false, code: "not_found", message: `Not found: ${routePath}` });
    }

    async #serveStaticFile(
        routePath: string,
        headOnly: boolean,
        res: ServerResponse,
        forwardedPrefix?: string,
    ): Promise<boolean> {
        if (!this.#webDistDir) return false;

        const cleanRelative = routePath === "/" ? "index.html" : routePath.replace(/^\/+/u, "");
        const candidate = resolve(this.#webDistDir, cleanRelative);

        // Guard against path traversal
        if (!candidate.startsWith(this.#webDistDir)) {
            return false;
        }

        let targetFile: string | undefined;
        try {
            const info = await stat(candidate);
            if (info.isFile()) {
                targetFile = candidate;
            }
        } catch {
            targetFile = undefined;
        }

        // SPA fallback to index.html for client-side routes without file extension
        if (!targetFile && !extname(cleanRelative)) {
            const fallback = join(this.#webDistDir, "index.html");
            try {
                const info = await stat(fallback);
                if (info.isFile()) {
                    targetFile = fallback;
                }
            } catch {
                targetFile = undefined;
            }
        }

        if (!targetFile) return false;

        let data: Buffer = await readFile(targetFile);
        const mime = MIME_TYPES[extname(targetFile).toLowerCase()] ?? "application/octet-stream";
        if (forwardedPrefix !== undefined && extname(targetFile).toLowerCase() === ".html") {
            const rewritten = injectBaseHref(data.toString("utf8"), `${forwardedPrefix}/`);
            data = Buffer.from(rewritten, "utf8");
        }
        const isHashedAsset = targetFile.includes("/assets/");
        res.writeHead(200, {
            "content-type": mime,
            "content-length": data.byteLength,
            "cache-control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache",
        });
        if (headOnly) {
            res.end();
        } else {
            res.end(data);
        }
        return true;
    }

    // ---- WebSocket RPC & Live Streaming ----

    #attachWsClient(socket: WebSocket): void {
        const session: WsClientSession = {
            socket,
            helloDone: false,
            subscribedShell: false,
            subscribedThreads: new Set(),
        };
        this.#clients.add(session);

        socket.on("message", (raw: RawData) => {
            void this.#handleWsMessage(session, raw).catch((error: unknown) => {
                const info = extractErrorInfo(error);
                this.#sendWs(session, {
                    type: "command_error",
                    requestId: "protocol",
                    code: info.code,
                    message: info.message,
                });
            });
        });

        socket.on("close", () => {
            this.#clients.delete(session);
        });

        socket.on("error", () => {
            this.#clients.delete(session);
        });
    }

    async #handleWsMessage(session: WsClientSession, raw: RawData): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawDataToString(raw));
        } catch {
            this.#sendWs(session, {
                type: "command_error",
                requestId: "parse",
                code: "invalid_json",
                message: "WebSocket frame must contain valid JSON.",
            });
            return;
        }

        if (!isRecord(parsed) || typeof parsed.type !== "string") {
            return;
        }

        const msg = parsed as unknown as WsClientMessage;

        switch (msg.type) {
            case "hello": {
                session.helloDone = true;
                this.#sendWs(session, {
                    type: "hello_ok",
                    protocolVersion: HARNESS_PROTOCOL_VERSION,
                    serverVersion: DAEMON_SERVER_VERSION,
                    eventLogId: this.#orchestrator.store.eventLogId,
                    latestSeq: this.#orchestrator.store.latestSeq,
                });
                return;
            }

            case "ping": {
                this.#sendWs(session, {
                    type: "pong",
                    ...(msg.ts !== undefined ? { ts: msg.ts } : {}),
                    serverTs: Date.now(),
                });
                return;
            }

            case "subscribe_shell": {
                session.subscribedShell = true;
                if (msg.cursor) {
                    const replay = this.#orchestrator.store.listEventsAfter(
                        msg.cursor.eventLogId,
                        msg.cursor.seq,
                    );
                    if (replay.valid) {
                        const shellEvents = replay.events.filter(isShellRelevantEvent);
                        if (shellEvents.length > 0) {
                            this.#sendWs(session, {
                                type: "event_delta",
                                events: shellEvents,
                            });
                        }
                        return;
                    }
                }
                const snapshot = await this.#orchestrator.getShellSnapshot();
                this.#sendWs(session, {
                    type: "shell_snapshot",
                    snapshot,
                });
                return;
            }

            case "subscribe_thread": {
                session.subscribedThreads.add(msg.threadId);
                if (msg.cursor) {
                    const replay = this.#orchestrator.store.listEventsAfter(
                        msg.cursor.eventLogId,
                        msg.cursor.seq,
                        { threadId: msg.threadId },
                    );
                    if (replay.valid) {
                        if (replay.events.length > 0) {
                            this.#sendWs(session, {
                                type: "event_delta",
                                events: replay.events,
                            });
                        }
                        return;
                    }
                }
                const detail = await this.#orchestrator.getThreadDetail(msg.threadId);
                if (detail) {
                    this.#sendWs(session, {
                        type: "thread_snapshot",
                        snapshot: detail,
                    });
                }
                return;
            }

            case "unsubscribe_thread": {
                session.subscribedThreads.delete(msg.threadId);
                return;
            }

            case "command": {
                try {
                    const result = await this.#orchestrator.handleCommand(msg.command);
                    this.#sendWs(session, {
                        type: "command_ack",
                        requestId: msg.requestId,
                        result,
                    });
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    this.#sendWs(session, {
                        type: "command_error",
                        requestId: msg.requestId,
                        code: info.code,
                        message: info.message,
                    });
                }
                return;
            }
        }
    }

    // ---- DevShell Native RPC Protocol Stack (/rpc) ----

    #attachRpcClient(socket: WebSocket): void {
        const channel = new WebServerChannel(socket as never);
        const endpoint = new Endpoint({ host: HARNESS_RPC_SERVER_HOST });
        const port = endpoint.bind(HARNESS_RPC_PORT);
        const rpc = new Rpc(port);

        const session: RpcClientSession = {
            channel,
            endpoint,
            port,
            rpc,
            helloDone: false,
            subscribedShell: false,
            subscribedThreads: new Set(),
            closed: false,
            close: () => {
                if (session.closed) return;
                session.closed = true;
                this.#rpcClients.delete(session);
                try {
                    session.eventSender?.close();
                } catch {
                    // ignore
                }
                try {
                    session.rpc.close();
                } catch {
                    // ignore
                }
                try {
                    session.port.close();
                } catch {
                    // ignore
                }
                try {
                    session.endpoint.close();
                } catch {
                    // ignore
                }
                try {
                    session.channel.close();
                } catch {
                    // ignore
                }
            },
        };

        const bindPeerEventSender = (ctx: RpcContext): void => {
            if (session.peerHost === ctx.peer.host && session.eventSender !== undefined) {
                return;
            }
            session.eventSender?.close();
            session.peerHost = ctx.peer.host;
            const conn =
                ctx.incoming !== undefined
                    ? session.port.connectIncoming(
                          ctx.peer.host,
                          HARNESS_RPC_PORT,
                          session.port.local,
                          ctx.incoming,
                      )
                    : session.port.connect(ctx.peer.host, HARNESS_RPC_PORT);
            session.eventSender = new Event(conn);
        };

        rpc.handle("hello", (_payload, ctx) => {
            bindPeerEventSender(ctx);
            session.helloDone = true;
            return {
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                eventLogId: this.#orchestrator.store.eventLogId,
                serverVersion: DAEMON_SERVER_VERSION,
                latestSeq: this.#orchestrator.store.latestSeq,
            };
        });

        rpc.handle("subscribeShell", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            session.subscribedShell = true;
            const cursor = isRecord(payload) ? parseReplayCursor(payload.cursor) : undefined;
            if (cursor !== undefined) {
                const replay = this.#orchestrator.store.listEventsAfter(
                    cursor.eventLogId,
                    cursor.seq,
                );
                if (replay.valid) {
                    return { events: replay.events.filter(isShellRelevantEvent) };
                }
            }
            const snapshot = await this.#orchestrator.getShellSnapshot();
            return { snapshot };
        });

        rpc.handle("subscribeThread", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            const threadId =
                isRecord(payload) && typeof payload.threadId === "string"
                    ? payload.threadId
                    : undefined;
            if (!threadId) {
                throw Object.assign(new Error("Missing threadId."), { code: "invalid_request" });
            }
            session.subscribedThreads.add(threadId);
            const cursor = isRecord(payload) ? parseReplayCursor(payload.cursor) : undefined;
            if (cursor !== undefined) {
                const replay = this.#orchestrator.store.listEventsAfter(
                    cursor.eventLogId,
                    cursor.seq,
                    { threadId },
                );
                if (replay.valid) {
                    return { events: replay.events };
                }
            }
            const snapshot = await this.#orchestrator.getThreadDetail(threadId);
            return snapshot ? { snapshot } : {};
        });

        rpc.handle("unsubscribeThread", (payload, ctx) => {
            bindPeerEventSender(ctx);
            if (isRecord(payload) && typeof payload.threadId === "string") {
                session.subscribedThreads.delete(payload.threadId);
            }
            return { ok: true };
        });

        rpc.handle("command", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            if (
                !isRecord(payload) ||
                !isRecord(payload.command) ||
                typeof payload.command.type !== "string"
            ) {
                throw Object.assign(new Error("Invalid command payload."), {
                    code: "invalid_command",
                });
            }
            try {
                const result = await this.#orchestrator.handleCommand(
                    payload.command as unknown as HarnessCommand,
                );
                return { result };
            } catch (error: unknown) {
                const info = extractErrorInfo(error);
                throw Object.assign(new Error(info.message), { code: info.code });
            }
        });

        rpc.handle("ping", (_payload, ctx) => {
            bindPeerEventSender(ctx);
            return { ts: Date.now() };
        });

        this.#rpcClients.add(session);
        channel.onClose(() => {
            session.close();
        });

        void endpoint
            .accept(channel, {
                attached: (host) => {
                    if (session.peerHost === undefined) {
                        session.peerHost = host;
                        session.eventSender = new Event(
                            session.port.connect(host, HARNESS_RPC_PORT),
                        );
                    }
                },
                detached: () => {
                    session.close();
                },
            })
            .catch(() => {
                session.close();
            });
    }

    #broadcastEnvelope(envelope: StoredEventEnvelope): void {
        const shellRelevant = isShellRelevantEvent(envelope);
        const threadId = envelope.threadId;

        for (const client of this.#clients) {
            if (client.socket.readyState !== WebSocket.OPEN) continue;
            const wantsShell = shellRelevant && client.subscribedShell;
            const wantsThread = threadId !== undefined && client.subscribedThreads.has(threadId);
            if (!wantsShell && !wantsThread) continue;
            this.#sendWs(client, {
                type: "event_delta",
                events: [envelope],
            });
        }

        for (const rpcClient of this.#rpcClients) {
            if (rpcClient.closed || rpcClient.channel.closed || rpcClient.eventSender === undefined)
                continue;
            const wantsShell = shellRelevant && rpcClient.subscribedShell;
            const wantsThread = threadId !== undefined && rpcClient.subscribedThreads.has(threadId);
            if (!wantsShell && !wantsThread) continue;
            void rpcClient.eventSender
                .send("event_delta", { events: [envelope] })
                .catch(() => undefined);
        }
    }

    #sendWs(session: WsClientSession, message: WsServerMessage): void {
        if (session.socket.readyState !== WebSocket.OPEN) return;
        try {
            session.socket.send(JSON.stringify(message));
        } catch {
            // Ignore transient socket send failures on disconnect.
        }
    }
}
