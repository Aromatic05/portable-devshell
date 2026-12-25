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
    type MemoryScope,
    type StoredEventEnvelope,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { DriverCapabilityError } from "@portable-devshell/harness-driver-core";
import { WebSocket, WebSocketServer, type RawData } from "ws";

import { OrchestratorError, type HarnessOrchestrator } from "./Orchestrator.js";

export const DAEMON_SERVER_VERSION = "0.1.0";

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
    readonly #clients = new Set<WsClientSession>();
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
        httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            const url = this.#parseUrl(req);
            const routePath = stripBasePrefix(url.pathname, this.#basePath);
            if (routePath !== "/ws") {
                socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
                socket.destroy();
                return;
            }

            const authorized = this.#isAuthorized(req, url);
            wss.handleUpgrade(req, socket, head, (ws) => {
                if (!authorized) {
                    ws.close(4401, "Unauthorized");
                    return;
                }
                this.#attachWsClient(ws);
            });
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

        const address = httpServer.address() as AddressInfo;
        const boundPort = address.port;
        const urlHost = this.#host.includes(":") ? `[${this.#host}]` : this.#host;
        const baseUrl = `http://${urlHost}:${boundPort}`;
        const wsUrl = `ws://${urlHost}:${boundPort}/ws`;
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

        if (this.#wss) {
            await new Promise<void>((resolveClose) => {
                this.#wss?.close(() => resolveClose());
            });
            this.#wss = undefined;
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
                const memories = this.#orchestrator.store.searchMemories({
                    ...(scope ? { scope } : {}),
                    ...(projectId ? { projectId } : {}),
                    ...(threadId ? { threadId } : {}),
                    ...(query ? { query } : {}),
                    ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
                });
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
            const served = await this.#serveStaticFile(routePath, method === "HEAD", res);
            if (served) return;
        }

        writeJson(res, 404, { ok: false, code: "not_found", message: `Not found: ${routePath}` });
    }

    async #serveStaticFile(
        routePath: string,
        headOnly: boolean,
        res: ServerResponse,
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

        const data = await readFile(targetFile);
        const mime = MIME_TYPES[extname(targetFile).toLowerCase()] ?? "application/octet-stream";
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
