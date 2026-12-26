import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Duplex } from "node:stream";

import {
    HARNESS_PROTOCOL_VERSION,
    type AttachmentRecord,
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
import { TerminalSessionManager } from "./TerminalSessionManager.js";

export const DAEMON_SERVER_VERSION = "0.1.0";
export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;

const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const REQUEST_BODY_READ_TIMEOUT_MS = 15_000;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_INLINE_PREVIEW_BYTES = 512 * 1024;
const ATTACHMENT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPLAY_EVENTS = 1_000;
const MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const WS_DELTA_CHUNK_MAX_BYTES = 1 * 1024 * 1024;
const SAFE_ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9-]+$/u;
const SAFE_MIME_TYPE_PATTERN =
    /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u;
const SAFE_INLINE_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "text/plain",
]);
const SAFE_PREVIEW_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
]);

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
    readonly dataDir?: string;
}

export interface StartedHarnessDaemonServer {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly wsUrl: string;
    readonly rpcUrl: string;
    readonly terminalUrl: string;
    readonly mcpBridgeUrl: string;
    readonly gatewayToken?: string;
    close(): Promise<void>;
}

interface WsClientSession {
    readonly socket: WebSocket;
    alive: boolean;
    helloDone: boolean;
    subscribedShell: boolean;
    readonly subscribedThreads: Set<string>;
}

interface RpcClientSession {
    readonly socket: WebSocket;
    alive: boolean;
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

interface TerminalClientSession {
    readonly socket: WebSocket;
    alive: boolean;
}

interface StoredAttachmentMeta {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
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

function sanitizeAttachmentMimeType(raw: string): string {
    const cleaned = raw.replace(/[\r\n\0]+/gu, "").trim();
    const baseType = cleaned.split(";")[0]?.trim().toLowerCase() ?? "";
    return SAFE_MIME_TYPE_PATTERN.test(baseType) ? baseType : "application/octet-stream";
}

function sanitizeDownloadFilename(raw: string): string {
    const cleaned = raw
        .replace(/[\r\n\0"\\/;]+/gu, "_")
        .replace(/[^\x20-\x7e]+/gu, "_")
        .trim()
        .slice(0, 120);
    return cleaned.length > 0 ? cleaned : "attachment";
}

function fitsReplayBudget(events: readonly StoredEventEnvelope[]): boolean {
    if (events.length > MAX_REPLAY_EVENTS) return false;
    if (events.length === 0) return true;
    return Buffer.byteLength(JSON.stringify(events), "utf8") <= MAX_REPLAY_BYTES;
}

function isJsonContentType(req: IncomingMessage): boolean {
    const raw = req.headers["content-type"];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== "string") return false;
    return /^application\/json(?:\s*;|$)/iu.test(value.trim());
}

function isAllowedUpgradeOrigin(req: IncomingMessage): boolean {
    const originHeader = req.headers.origin;
    const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (rawOrigin === undefined || rawOrigin.trim().length === 0) {
        // Non-browser clients (CLI, TUI, Node ws) do not send Origin
        return true;
    }
    let originUrl: URL;
    try {
        originUrl = new URL(rawOrigin);
    } catch {
        return false;
    }
    const hostname = originUrl.hostname.toLowerCase();
    if (
        hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "::1" ||
        hostname === "[::1]"
    ) {
        return true;
    }
    const reqHost = req.headers.host?.trim().toLowerCase();
    if (reqHost && originUrl.host.toLowerCase() === reqHost) {
        return true;
    }
    return false;
}

function isPathInsideDirectory(rootDir: string, candidatePath: string): boolean {
    const rel = relative(rootDir, candidatePath);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

async function readJsonBody(
    req: IncomingMessage,
    maxBytes = 4 * 1024 * 1024,
    timeoutMs = REQUEST_BODY_READ_TIMEOUT_MS,
): Promise<unknown> {
    const raw = await new Promise<string>((resolveBody, rejectBody) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;

        const finish = (error?: Error, text?: string): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("aborted", onAborted);
            if (error) {
                rejectBody(error);
            } else {
                resolveBody(text ?? "");
            }
        };

        const timer = setTimeout(() => {
            const err = new Error("Request body read timed out.");
            req.destroy();
            finish(err);
        }, timeoutMs);
        timer.unref();

        const onData = (chunk: Buffer | string): void => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
                const err = new Error("Request body exceeds maximum size.");
                req.destroy();
                finish(err);
                return;
            }
            chunks.push(buf);
        };

        const onEnd = (): void => {
            finish(undefined, Buffer.concat(chunks).toString("utf8").trim());
        };

        const onError = (err: Error): void => {
            finish(err);
        };

        const onAborted = (): void => {
            finish(new Error("Request stream aborted."));
        };

        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
    });

    if (!raw) return {};
    return JSON.parse(raw) as unknown;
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

function mapOrchestratorErrorToHttpStatus(code: string): number {
    switch (code) {
        case "thread.not_found":
        case "project.not_found":
        case "bot.not_found":
        case "workspace.file_not_found":
            return 404;
        case "workspace.path_forbidden":
        case "workspace.symlink_forbidden":
            return 403;
        case "exec.busy":
            return 409;
        case "control.offline":
            return 503;
        default:
            return 400;
    }
}

export class HarnessDaemonServer {
    readonly #orchestrator: HarnessOrchestrator;
    readonly #host: string;
    readonly #port: number;
    readonly #gatewayToken?: string;
    readonly #webDistDir?: string;
    readonly #basePath?: string;
    readonly #dataDir: string;
    readonly #startedAt = Date.now();
    readonly #terminals = new TerminalSessionManager();

    #httpServer?: Server;
    #wss?: WebSocketServer;
    #rpcWss?: WebSocketServer;
    #terminalWss?: WebSocketServer;
    #heartbeatTimer?: ReturnType<typeof setInterval>;
    readonly #clients = new Set<WsClientSession>();
    readonly #rpcClients = new Set<RpcClientSession>();
    readonly #terminalClients = new Set<TerminalClientSession>();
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
        this.#dataDir = options.dataDir ? resolve(options.dataDir) : options.orchestrator.dataDir;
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

        const wss = new WebSocketServer({
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD_BYTES,
        });
        const rpcWss = new WebSocketServer({
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD_BYTES,
            handleProtocols: (protocols) =>
                protocols.has(HARNESS_DEVSHELL_RPC_SUBPROTOCOL)
                    ? HARNESS_DEVSHELL_RPC_SUBPROTOCOL
                    : false,
        });
        const terminalWss = new WebSocketServer({
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD_BYTES,
        });

        httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (!this.#isTrustedGatewayProxyHeader(req) && !isAllowedUpgradeOrigin(req)) {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
                socket.destroy();
                return;
            }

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

            if (routePath === "/terminal") {
                const authorized = this.#isAuthorized(req, url);
                const threadId = url.searchParams.get("threadId")?.trim() ?? "";
                terminalWss.handleUpgrade(req, socket, head, (ws) => {
                    if (!authorized) {
                        ws.close(4401, "Unauthorized");
                        return;
                    }
                    if (!threadId) {
                        ws.close(4400, "Missing threadId");
                        return;
                    }
                    void this.#attachTerminalClient(threadId, ws);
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
        this.#terminalWss = terminalWss;

        const address = httpServer.address() as AddressInfo;
        const boundPort = address.port;
        const urlHost = this.#host.includes(":") ? `[${this.#host}]` : this.#host;
        const baseUrl = `http://${urlHost}:${boundPort}`;
        const wsUrl = `ws://${urlHost}:${boundPort}/ws`;
        const rpcUrl = `ws://${urlHost}:${boundPort}/rpc`;
        const terminalUrl = `ws://${urlHost}:${boundPort}/terminal`;
        const mcpBridgeUrl = `${baseUrl}/mcp/bridge`;

        this.#orchestrator.setBridgeEndpointUrl(mcpBridgeUrl);

        this.#unsubscribeStore = this.#orchestrator.store.subscribe((envelope) => {
            if (
                envelope.event.type === "thread.deleted" ||
                envelope.event.type === "thread.terminated"
            ) {
                this.#terminals.closeThread(envelope.event.threadId);
            } else if (envelope.event.type === "project.deleted") {
                this.#terminals.closeProject(envelope.event.projectId);
            }
            this.#broadcastEnvelope(envelope);
        });

        this.#heartbeatTimer = setInterval(() => {
            this.#reapDeadWsClients();
        }, WS_HEARTBEAT_INTERVAL_MS);
        this.#heartbeatTimer.unref();

        return {
            host: this.#host,
            port: boundPort,
            url: baseUrl,
            wsUrl,
            rpcUrl,
            terminalUrl,
            mcpBridgeUrl,
            ...(this.#gatewayToken !== undefined ? { gatewayToken: this.#gatewayToken } : {}),
            close: async () => await this.close(),
        };
    }

    async close(): Promise<void> {
        if (this.#heartbeatTimer) {
            clearInterval(this.#heartbeatTimer);
            this.#heartbeatTimer = undefined;
        }
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;

        this.#terminals.closeAll();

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

        for (const termClient of [...this.#terminalClients]) {
            try {
                termClient.socket.close(1001, "Server shutting down");
            } catch {
                // ignore
            }
        }
        this.#terminalClients.clear();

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

        if (this.#terminalWss) {
            await new Promise<void>((resolveClose) => {
                this.#terminalWss?.close(() => resolveClose());
            });
            this.#terminalWss = undefined;
        }

        if (this.#httpServer) {
            const server = this.#httpServer;
            this.#httpServer = undefined;
            server.closeIdleConnections?.();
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

    #isTrustedGatewayProxyHeader(req: IncomingMessage): boolean {
        if (!this.#gatewayToken) return false;
        const headerToken = req.headers["x-devshell-gateway-token"];
        if (typeof headerToken !== "string" || headerToken.trim().length === 0) {
            return false;
        }
        return constantTimeTokenMatch(this.#gatewayToken, headerToken.trim());
    }

    #signAttachmentToken(
        attachmentId: string,
        expiresAtMs = Date.now() + ATTACHMENT_TOKEN_TTL_MS,
    ): string | undefined {
        if (!this.#gatewayToken) return undefined;
        const exp = String(expiresAtMs);
        const sig = createHmac("sha256", this.#gatewayToken)
            .update(`att:${attachmentId}:${exp}`)
            .digest("base64url");
        return `${exp}.${sig}`;
    }

    #verifyAttachmentToken(attachmentId: string, rawToken: string): boolean {
        if (!this.#gatewayToken) return true;
        const dotIdx = rawToken.indexOf(".");
        if (dotIdx <= 0 || dotIdx === rawToken.length - 1) return false;
        const expStr = rawToken.slice(0, dotIdx);
        const sig = rawToken.slice(dotIdx + 1);
        if (!/^\d+$/u.test(expStr)) return false;
        const expMs = Number.parseInt(expStr, 10);
        if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
        const expected = createHmac("sha256", this.#gatewayToken)
            .update(`att:${attachmentId}:${expStr}`)
            .digest("base64url");
        return constantTimeTokenMatch(expected, sig);
    }

    #isAttachmentAuthorized(req: IncomingMessage, url: URL, attachmentId: string): boolean {
        if (this.#isAuthorized(req, url)) {
            return true;
        }
        const attToken = url.searchParams.get("att")?.trim();
        if (attToken && this.#verifyAttachmentToken(attachmentId, attToken)) {
            return true;
        }
        return false;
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

        // B-8: Lightweight health endpoint (never calls getShellSnapshot or spawns CLIs!)
        if (method === "GET" && routePath === "/api/health") {
            const latestSeq = this.#orchestrator.store.latestSeq;
            writeJson(res, 200, {
                ok: true,
                version: DAEMON_SERVER_VERSION,
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                eventLogId: this.#orchestrator.store.eventLogId,
                seq: latestSeq,
                latestSeq,
                controlConnected: this.#orchestrator.isControlConnected(),
                pid: process.pid,
                uptimeMs: Date.now() - this.#startedAt,
            });
            return;
        }

        // B-1: Block browser simple-request CSRF on all POST /api/* & /api/webhooks/* routes
        // (Exempt /api/callbacks/ which performs its own callbackSecret auth and accepts JSON or empty/text bodies)
        if (
            method === "POST" &&
            routePath.startsWith("/api/") &&
            !routePath.startsWith("/api/callbacks/")
        ) {
            if (!isJsonContentType(req)) {
                writeJson(res, 415, {
                    ok: false,
                    code: "unsupported_media_type",
                    message: "Content-Type must be application/json.",
                });
                return;
            }
        }

        // External HTTP callback ingress for EventKernel waiters & persisted Triggers
        if ((method === "POST" || method === "GET") && routePath.startsWith("/api/callbacks/")) {
            const callbackId = decodeURIComponent(routePath.slice("/api/callbacks/".length)).trim();
            if (!callbackId) {
                writeJson(res, 404, {
                    ok: false,
                    code: "callback.not_found",
                    message: "Missing callbackId.",
                });
                return;
            }

            let providedSecret = readFirstHeader(req, "x-harness-secret");
            if (!providedSecret) {
                const authHeader = readFirstHeader(req, "authorization");
                if (authHeader) {
                    const bearerMatch = /^Bearer\s+(.+)$/iu.exec(authHeader);
                    if (bearerMatch?.[1]) {
                        providedSecret = bearerMatch[1].trim();
                    }
                }
            }
            if (!providedSecret) {
                const querySecret = url.searchParams.get("secret")?.trim();
                if (querySecret) {
                    providedSecret = querySecret;
                }
            }

            let payload: JsonValue;
            if (method === "GET") {
                const queryObj: Record<string, string> = {};
                for (const [k, v] of url.searchParams.entries()) {
                    if (k === "secret") continue;
                    queryObj[k] = v;
                }
                payload = Object.keys(queryObj).length > 0 ? { query: queryObj } : {};
            } else {
                try {
                    payload = (await readJsonBody(req)) as JsonValue;
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_json",
                        message: info.message,
                    });
                    return;
                }
            }

            const result = this.#orchestrator.eventKernel.publishCallback(
                callbackId,
                payload,
                providedSecret,
            );
            if (result.unauthorized) {
                writeJson(res, 401, {
                    ok: false,
                    code: "unauthorized",
                    message: "Invalid or missing callback secret.",
                });
                return;
            }
            writeJson(res, 200, {
                ok: true,
                callbackId: result.callbackId,
                matchedTriggers: result.matchedTriggers,
                matchedWaiters: result.matchedWaiters,
            });
            return;
        }

        // Inbound channel webhooks (uses channel-level secret with fail-closed timingSafeEqual)
        if (method === "POST" && routePath.startsWith("/api/webhooks/")) {
            const channelId = decodeURIComponent(routePath.slice("/api/webhooks/".length));
            if (!channelId) {
                writeJson(res, 404, { ok: false, message: "Missing channelId." });
                return;
            }
            let body: JsonValue;
            try {
                body = (await readJsonBody(req)) as JsonValue;
            } catch (error: unknown) {
                const info = extractErrorInfo(error);
                writeJson(res, 400, { ok: false, code: "invalid_json", message: info.message });
                return;
            }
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
                writeJson(res, 403, { ok: false, code: info.code, message: info.message });
            }
            return;
        }

        // Authenticated /api/* routes
        if (routePath.startsWith("/api/")) {
            const isAttachmentGet = method === "GET" && routePath.startsWith("/api/attachments/");
            const attachmentIdForAuth = isAttachmentGet
                ? decodeURIComponent(routePath.slice("/api/attachments/".length))
                : undefined;
            const authorized = isAttachmentGet
                ? attachmentIdForAuth !== undefined &&
                  SAFE_ATTACHMENT_ID_PATTERN.test(attachmentIdForAuth) &&
                  this.#isAttachmentAuthorized(req, url, attachmentIdForAuth)
                : this.#isAuthorized(req, url);
            if (!authorized) {
                writeJson(res, 401, { ok: false, code: "unauthorized", message: "Unauthorized" });
                return;
            }

            if (method === "GET" && routePath === "/api/shell") {
                const snapshot = await this.#orchestrator.getShellSnapshot();
                writeJson(res, 200, snapshot);
                return;
            }

            if (method === "GET" && routePath === "/api/bots") {
                writeJson(res, 200, {
                    bots: this.#orchestrator.channels.listBotStatuses(),
                    botAdapters: this.#orchestrator.channels.listAdapterDescriptors(),
                });
                return;
            }

            if (method === "GET" && routePath === "/api/fs/dirs") {
                const instance = url.searchParams.get("instance") ?? undefined;
                const dirPath = url.searchParams.get("path") ?? undefined;
                const includeHiddenRaw = url.searchParams.get("includeHidden");
                const includeHidden = includeHiddenRaw === "true" || includeHiddenRaw === "1";
                try {
                    const result = await this.#orchestrator.browseDirectory({
                        ...(instance !== undefined ? { instance } : {}),
                        ...(dirPath !== undefined ? { path: dirPath } : {}),
                        includeHidden,
                    });
                    writeJson(res, 200, result);
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                        ok: false,
                        code: info.code,
                        message: info.message,
                    });
                }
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

            // Thread VCS mutation routes: POST /api/threads/:id/vcs/(stage|unstage|discard|commit)
            const threadVcsMutationMatch =
                /^\/api\/threads\/([^/]+)\/vcs\/(stage|unstage|discard|commit)$/u.exec(routePath);
            if (method === "POST" && threadVcsMutationMatch) {
                const threadId = decodeURIComponent(threadVcsMutationMatch[1]);
                const vcsAction = threadVcsMutationMatch[2];
                let body: unknown;
                try {
                    body = await readJsonBody(req);
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_json",
                        message: info.message,
                    });
                    return;
                }
                if (!isRecord(body)) {
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_request",
                        message: "Request body must be a JSON object.",
                    });
                    return;
                }
                try {
                    if (vcsAction === "stage" || vcsAction === "unstage") {
                        let paths: string[] | undefined;
                        if (body.paths !== undefined) {
                            if (
                                !Array.isArray(body.paths) ||
                                !body.paths.every((p) => typeof p === "string")
                            ) {
                                writeJson(res, 400, {
                                    ok: false,
                                    code: "invalid_request",
                                    message: 'Field "paths" must be an array of strings.',
                                });
                                return;
                            }
                            paths = body.paths as string[];
                        }
                        const result =
                            vcsAction === "stage"
                                ? await this.#orchestrator.stageThreadChanges(threadId, paths)
                                : await this.#orchestrator.unstageThreadChanges(threadId, paths);
                        writeJson(res, 200, result);
                        return;
                    }
                    if (vcsAction === "discard") {
                        if (
                            !Array.isArray(body.paths) ||
                            body.paths.length === 0 ||
                            !body.paths.every((p) => typeof p === "string")
                        ) {
                            writeJson(res, 400, {
                                ok: false,
                                code: "invalid_request",
                                message: 'Field "paths" must be a non-empty array of strings.',
                            });
                            return;
                        }
                        const result = await this.#orchestrator.discardThreadChanges(
                            threadId,
                            body.paths as string[],
                        );
                        writeJson(res, 200, result);
                        return;
                    }
                    // vcsAction === "commit"
                    if (typeof body.message !== "string" || body.message.trim().length === 0) {
                        writeJson(res, 400, {
                            ok: false,
                            code: "invalid_request",
                            message: 'Field "message" must be a non-empty string.',
                        });
                        return;
                    }
                    if (body.stageAll !== undefined && typeof body.stageAll !== "boolean") {
                        writeJson(res, 400, {
                            ok: false,
                            code: "invalid_request",
                            message: 'Field "stageAll" must be a boolean.',
                        });
                        return;
                    }
                    const result = await this.#orchestrator.commitThreadChanges(
                        threadId,
                        body.message,
                        body.stageAll,
                    );
                    writeJson(res, 200, result);
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                        ok: false,
                        code: info.code,
                        message: info.message,
                    });
                }
                return;
            }

            // Thread sub-routes: /api/threads/:id/(files|file|exec|vcs|diff)
            const threadSubMatch = /^\/api\/threads\/([^/]+)\/(files|file|exec|vcs|diff)$/u.exec(
                routePath,
            );
            if (threadSubMatch) {
                const threadId = decodeURIComponent(threadSubMatch[1]);
                const subAction = threadSubMatch[2];

                if (method === "GET" && subAction === "files") {
                    const q = url.searchParams.get("q") ?? "";
                    const limitRaw = url.searchParams.get("limit");
                    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
                    const limit = Math.min(
                        Math.max(1, Number.isFinite(parsedLimit) ? parsedLimit : 100),
                        500,
                    );
                    const includeDirs =
                        url.searchParams.get("includeDirs") === "true" ||
                        url.searchParams.get("includeDirs") === "1";
                    try {
                        const files = await this.#orchestrator.listThreadFiles(threadId, q, limit, {
                            includeDirs,
                        });
                        writeJson(res, 200, { files });
                    } catch (error: unknown) {
                        const info = extractErrorInfo(error);
                        writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                            ok: false,
                            code: info.code,
                            message: info.message,
                        });
                    }
                    return;
                }

                if (method === "GET" && subAction === "file") {
                    const relPath = url.searchParams.get("path");
                    if (!relPath || relPath.trim().length === 0) {
                        writeJson(res, 400, {
                            ok: false,
                            code: "invalid_request",
                            message: "Missing required 'path' query parameter.",
                        });
                        return;
                    }
                    try {
                        const result = await this.#orchestrator.readThreadFile(threadId, relPath);
                        writeJson(res, 200, result);
                    } catch (error: unknown) {
                        const info = extractErrorInfo(error);
                        writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                            ok: false,
                            code: info.code,
                            message: info.message,
                        });
                    }
                    return;
                }

                if (method === "POST" && subAction === "exec") {
                    let body: unknown;
                    try {
                        body = await readJsonBody(req);
                    } catch (error: unknown) {
                        const info = extractErrorInfo(error);
                        writeJson(res, 400, {
                            ok: false,
                            code: "invalid_json",
                            message: info.message,
                        });
                        return;
                    }
                    if (
                        !isRecord(body) ||
                        typeof body.command !== "string" ||
                        !body.command.trim()
                    ) {
                        writeJson(res, 400, {
                            ok: false,
                            code: "invalid_request",
                            message: "POST /exec requires a non-empty string 'command'.",
                        });
                        return;
                    }
                    const abortController = new AbortController();
                    const onResClose = (): void => {
                        if (!res.writableEnded) {
                            abortController.abort();
                        }
                    };
                    res.on("close", onResClose);
                    try {
                        const execResult = await this.#orchestrator.execThreadCommand(
                            threadId,
                            body.command,
                            abortController.signal,
                        );
                        if (!res.headersSent) {
                            writeJson(res, 200, execResult);
                        }
                    } catch (error: unknown) {
                        if (!res.headersSent) {
                            const info = extractErrorInfo(error);
                            writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                                ok: false,
                                code: info.code,
                                message: info.message,
                            });
                        }
                    } finally {
                        res.off("close", onResClose);
                    }
                    return;
                }

                if (method === "GET" && subAction === "vcs") {
                    try {
                        const status = await this.#orchestrator.getThreadVcsStatus(threadId);
                        writeJson(res, 200, status);
                    } catch (error: unknown) {
                        const info = extractErrorInfo(error);
                        writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                            ok: false,
                            code: info.code,
                            message: info.message,
                        });
                    }
                    return;
                }

                if (method === "GET" && subAction === "diff") {
                    const baseRef = url.searchParams.get("baseRef") ?? undefined;
                    const ignoreWhitespaceRaw = url.searchParams.get("ignoreWhitespace");
                    const ignoreWhitespace =
                        ignoreWhitespaceRaw === "1" || ignoreWhitespaceRaw === "true";
                    try {
                        const files = await this.#orchestrator.getThreadDiff(threadId, baseRef, {
                            ignoreWhitespace,
                        });
                        writeJson(res, 200, { files });
                    } catch (error: unknown) {
                        const info = extractErrorInfo(error);
                        writeJson(res, mapOrchestratorErrorToHttpStatus(info.code), {
                            ok: false,
                            code: info.code,
                            message: info.message,
                        });
                    }
                    return;
                }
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

            if (method === "POST" && routePath === "/api/attachments") {
                let body: unknown;
                try {
                    body = await readJsonBody(req, MAX_ATTACHMENT_REQUEST_BYTES);
                } catch (error: unknown) {
                    const info = extractErrorInfo(error);
                    writeJson(res, 400, { ok: false, code: "invalid_json", message: info.message });
                    return;
                }
                if (
                    !isRecord(body) ||
                    typeof body.name !== "string" ||
                    !body.name.trim() ||
                    typeof body.mimeType !== "string" ||
                    !body.mimeType.trim() ||
                    typeof body.dataBase64 !== "string"
                ) {
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_attachment",
                        message: "POST /api/attachments requires name, mimeType, and dataBase64.",
                    });
                    return;
                }
                const buffer = Buffer.from(body.dataBase64, "base64");
                if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
                    writeJson(res, 413, {
                        ok: false,
                        code: "attachment_too_large",
                        message: `Attachment exceeds maximum size (${MAX_ATTACHMENT_BYTES} bytes).`,
                    });
                    return;
                }
                const id = randomUUID();
                const attachmentsDir = join(this.#dataDir, "attachments");
                await mkdir(attachmentsDir, { recursive: true });
                const binPath = join(attachmentsDir, `${id}.bin`);
                const metaPath = join(attachmentsDir, `${id}.json`);
                const safeMimeType = sanitizeAttachmentMimeType(body.mimeType);
                const meta: StoredAttachmentMeta = {
                    id,
                    name: body.name.trim(),
                    mimeType: safeMimeType,
                    size: buffer.byteLength,
                };
                await writeFile(binPath, buffer, { mode: 0o600 });
                await writeFile(metaPath, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });

                const forwardedPrefix =
                    sanitizeForwardedPrefix(readFirstHeader(req, "x-forwarded-prefix")) ?? "";
                const signedAttToken = this.#signAttachmentToken(id);
                const attachmentUrl =
                    signedAttToken !== undefined
                        ? `${forwardedPrefix}/api/attachments/${id}?att=${encodeURIComponent(signedAttToken)}`
                        : `${forwardedPrefix}/api/attachments/${id}`;
                const record: AttachmentRecord = {
                    id: meta.id,
                    name: meta.name,
                    mimeType: meta.mimeType,
                    size: meta.size,
                    path: binPath,
                    url: attachmentUrl,
                    ...(SAFE_PREVIEW_IMAGE_MIME_TYPES.has(meta.mimeType) &&
                    meta.size <= MAX_INLINE_PREVIEW_BYTES
                        ? { previewDataUrl: `data:${meta.mimeType};base64,${body.dataBase64}` }
                        : {}),
                };
                writeJson(res, 200, { attachment: record });
                return;
            }

            if (method === "GET" && routePath.startsWith("/api/attachments/")) {
                const attachmentId = decodeURIComponent(
                    routePath.slice("/api/attachments/".length),
                );
                if (!SAFE_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
                    writeJson(res, 400, {
                        ok: false,
                        code: "invalid_attachment_id",
                        message: "Invalid attachment id.",
                    });
                    return;
                }
                const attachmentsDir = join(this.#dataDir, "attachments");
                const binPath = join(attachmentsDir, `${attachmentId}.bin`);
                const metaPath = join(attachmentsDir, `${attachmentId}.json`);
                try {
                    const [metaRaw, data] = await Promise.all([
                        readFile(metaPath, "utf8"),
                        readFile(binPath),
                    ]);
                    const meta = JSON.parse(metaRaw) as StoredAttachmentMeta;
                    const safeMime = sanitizeAttachmentMimeType(
                        meta.mimeType || "application/octet-stream",
                    );
                    const safeInline = SAFE_INLINE_ATTACHMENT_MIME_TYPES.has(safeMime);
                    const headers: Record<string, string | number> = {
                        "content-type":
                            safeMime === "text/plain" ? "text/plain; charset=utf-8" : safeMime,
                        "content-length": data.byteLength,
                        "cache-control": "private, max-age=3600",
                        "x-content-type-options": "nosniff",
                    };
                    if (!safeInline) {
                        const downloadName = sanitizeDownloadFilename(meta.name);
                        headers["content-disposition"] = `attachment; filename="${downloadName}"`;
                        headers["content-security-policy"] = "sandbox";
                    }
                    res.writeHead(200, headers);
                    res.end(data);
                } catch {
                    writeJson(res, 404, {
                        ok: false,
                        code: "attachment.not_found",
                        message: `Attachment "${attachmentId}" not found.`,
                    });
                }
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

        // B-8: use relative() check to avoid prefix-sibling path traversal bugs
        if (!isPathInsideDirectory(this.#webDistDir, candidate)) {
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
            alive: true,
            helloDone: false,
            subscribedShell: false,
            subscribedThreads: new Set(),
        };
        this.#clients.add(session);

        socket.on("pong", () => {
            session.alive = true;
        });

        socket.on("message", (raw: RawData) => {
            session.alive = true;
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

    async #attachTerminalClient(threadId: string, socket: WebSocket): Promise<void> {
        const termSession: TerminalClientSession = { socket, alive: true };
        this.#terminalClients.add(termSession);
        socket.on("pong", () => {
            termSession.alive = true;
        });
        socket.on("message", () => {
            termSession.alive = true;
        });
        socket.on("close", () => {
            this.#terminalClients.delete(termSession);
        });
        socket.on("error", () => {
            this.#terminalClients.delete(termSession);
        });

        try {
            const { thread, workPath } =
                await this.#orchestrator.resolveThreadLocalWorkPath(threadId);
            if (socket.readyState !== WebSocket.OPEN) {
                this.#terminalClients.delete(termSession);
                return;
            }
            this.#terminals.attachClient(threadId, thread.projectId, workPath, socket);
        } catch (error: unknown) {
            this.#terminalClients.delete(termSession);
            const info = extractErrorInfo(error);
            const code = info.code === "thread.not_found" ? 4404 : 4400;
            try {
                socket.close(code, info.message.slice(0, 120));
            } catch {
                // ignore
            }
        }
    }

    #reapDeadWsClients(): void {
        for (const client of [...this.#clients]) {
            if (client.socket.readyState !== WebSocket.OPEN) {
                this.#clients.delete(client);
                continue;
            }
            if (!client.alive) {
                this.#clients.delete(client);
                try {
                    client.socket.terminate();
                } catch {
                    // ignore
                }
                continue;
            }
            client.alive = false;
            try {
                client.socket.ping();
            } catch {
                this.#clients.delete(client);
            }
        }

        for (const rpcClient of [...this.#rpcClients]) {
            if (rpcClient.closed || rpcClient.socket.readyState !== WebSocket.OPEN) {
                rpcClient.close();
                continue;
            }
            if (!rpcClient.alive) {
                try {
                    rpcClient.socket.terminate();
                } catch {
                    // ignore
                }
                rpcClient.close();
                continue;
            }
            rpcClient.alive = false;
            try {
                rpcClient.socket.ping();
            } catch {
                rpcClient.close();
            }
        }

        for (const termClient of [...this.#terminalClients]) {
            if (termClient.socket.readyState !== WebSocket.OPEN) {
                this.#terminalClients.delete(termClient);
                continue;
            }
            if (!termClient.alive) {
                this.#terminalClients.delete(termClient);
                try {
                    termClient.socket.terminate();
                } catch {
                    // ignore
                }
                continue;
            }
            termClient.alive = false;
            try {
                termClient.socket.ping();
            } catch {
                this.#terminalClients.delete(termClient);
            }
        }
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
                if (!session.helloDone) {
                    this.#sendWs(session, {
                        type: "command_error",
                        requestId: "protocol",
                        code: "protocol.hello_required",
                        message: "Must send 'hello' before subscribing.",
                    });
                    return;
                }
                if (msg.cursor) {
                    const replay = this.#orchestrator.store.listEventsAfter(
                        msg.cursor.eventLogId,
                        msg.cursor.seq,
                        { limit: MAX_REPLAY_EVENTS + 1 },
                    );
                    if (replay.valid && replay.events.length <= MAX_REPLAY_EVENTS) {
                        const shellEvents = replay.events.filter(isShellRelevantEvent);
                        if (fitsReplayBudget(shellEvents)) {
                            if (shellEvents.length > 0) {
                                this.#sendWsEventDeltasChunked(session, shellEvents);
                            }
                            session.subscribedShell = true;
                            return;
                        }
                    }
                }
                // B-8: Capture & send snapshot BEFORE subscribing to live deltas (no delta-before-snapshot race)
                const snapshot = await this.#orchestrator.getShellSnapshot();
                this.#sendWs(session, {
                    type: "shell_snapshot",
                    snapshot,
                });
                session.subscribedShell = true;
                if (this.#orchestrator.store.latestSeq > snapshot.seq) {
                    const catchup = this.#orchestrator.store.listEventsAfter(
                        snapshot.eventLogId,
                        snapshot.seq,
                        { limit: MAX_REPLAY_EVENTS + 1 },
                    );
                    const delta = catchup.valid ? catchup.events.filter(isShellRelevantEvent) : [];
                    if (delta.length > 0 && delta.length <= MAX_REPLAY_EVENTS) {
                        this.#sendWsEventDeltasChunked(session, delta);
                    }
                }
                return;
            }

            case "subscribe_thread": {
                if (!session.helloDone) {
                    this.#sendWs(session, {
                        type: "command_error",
                        requestId: "protocol",
                        code: "protocol.hello_required",
                        message: "Must send 'hello' before subscribing.",
                    });
                    return;
                }
                if (msg.cursor) {
                    const replay = this.#orchestrator.store.listEventsAfter(
                        msg.cursor.eventLogId,
                        msg.cursor.seq,
                        { threadId: msg.threadId, limit: MAX_REPLAY_EVENTS + 1 },
                    );
                    if (
                        replay.valid &&
                        replay.events.length <= MAX_REPLAY_EVENTS &&
                        fitsReplayBudget(replay.events)
                    ) {
                        if (replay.events.length > 0) {
                            this.#sendWsEventDeltasChunked(session, replay.events);
                        }
                        session.subscribedThreads.add(msg.threadId);
                        return;
                    }
                }
                const detail = await this.#orchestrator.getThreadDetail(msg.threadId);
                if (detail) {
                    this.#sendWs(session, {
                        type: "thread_snapshot",
                        snapshot: detail,
                    });
                    session.subscribedThreads.add(msg.threadId);
                    if (this.#orchestrator.store.latestSeq > detail.seq) {
                        const catchup = this.#orchestrator.store.listEventsAfter(
                            detail.eventLogId,
                            detail.seq,
                            { threadId: msg.threadId, limit: MAX_REPLAY_EVENTS + 1 },
                        );
                        if (
                            catchup.valid &&
                            catchup.events.length > 0 &&
                            catchup.events.length <= MAX_REPLAY_EVENTS
                        ) {
                            this.#sendWsEventDeltasChunked(session, catchup.events);
                        }
                    }
                }
                return;
            }

            case "unsubscribe_thread": {
                if (!session.helloDone) {
                    this.#sendWs(session, {
                        type: "command_error",
                        requestId: "protocol",
                        code: "protocol.hello_required",
                        message: "Must send 'hello' before unsubscribing.",
                    });
                    return;
                }
                session.subscribedThreads.delete(msg.threadId);
                return;
            }

            case "command": {
                if (!session.helloDone) {
                    this.#sendWs(session, {
                        type: "command_error",
                        requestId: msg.requestId,
                        code: "protocol.hello_required",
                        message: "Must send 'hello' before sending commands.",
                    });
                    return;
                }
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
            socket,
            alive: true,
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

        socket.on("pong", () => {
            session.alive = true;
        });
        socket.on("message", () => {
            session.alive = true;
        });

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

        const requireRpcHello = (): void => {
            if (!session.helloDone) {
                throw Object.assign(
                    new Error(
                        "Must complete 'hello' handshake before subscribing or sending commands.",
                    ),
                    { code: "protocol.hello_required" },
                );
            }
        };

        rpc.handle("subscribeShell", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            requireRpcHello();
            const cursor = isRecord(payload) ? parseReplayCursor(payload.cursor) : undefined;
            if (cursor !== undefined) {
                const replay = this.#orchestrator.store.listEventsAfter(
                    cursor.eventLogId,
                    cursor.seq,
                    { limit: MAX_REPLAY_EVENTS + 1 },
                );
                if (replay.valid && replay.events.length <= MAX_REPLAY_EVENTS) {
                    const shellEvents = replay.events.filter(isShellRelevantEvent);
                    if (fitsReplayBudget(shellEvents)) {
                        session.subscribedShell = true;
                        return { events: shellEvents };
                    }
                }
            }
            // P0-2: Subscribe AFTER snapshot capture and return catch-up events (seq > snapshot.seq)
            const snapshot = await this.#orchestrator.getShellSnapshot();
            session.subscribedShell = true;
            let events: StoredEventEnvelope[] | undefined;
            if (this.#orchestrator.store.latestSeq > snapshot.seq) {
                const catchup = this.#orchestrator.store.listEventsAfter(
                    snapshot.eventLogId,
                    snapshot.seq,
                    { limit: MAX_REPLAY_EVENTS + 1 },
                );
                const delta = catchup.valid ? catchup.events.filter(isShellRelevantEvent) : [];
                if (delta.length > 0 && fitsReplayBudget(delta)) {
                    events = delta;
                }
            }
            return events !== undefined ? { snapshot, events } : { snapshot };
        });

        rpc.handle("subscribeThread", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            requireRpcHello();
            const threadId =
                isRecord(payload) && typeof payload.threadId === "string"
                    ? payload.threadId
                    : undefined;
            if (!threadId) {
                throw Object.assign(new Error("Missing threadId."), { code: "invalid_request" });
            }
            const cursor = isRecord(payload) ? parseReplayCursor(payload.cursor) : undefined;
            if (cursor !== undefined) {
                const replay = this.#orchestrator.store.listEventsAfter(
                    cursor.eventLogId,
                    cursor.seq,
                    { threadId, limit: MAX_REPLAY_EVENTS + 1 },
                );
                if (
                    replay.valid &&
                    replay.events.length <= MAX_REPLAY_EVENTS &&
                    fitsReplayBudget(replay.events)
                ) {
                    session.subscribedThreads.add(threadId);
                    return { events: replay.events };
                }
            }
            // P0-2: Subscribe AFTER snapshot capture and return catch-up events (seq > snapshot.seq)
            const snapshot = await this.#orchestrator.getThreadDetail(threadId);
            if (snapshot) {
                session.subscribedThreads.add(threadId);
                let events: StoredEventEnvelope[] | undefined;
                if (this.#orchestrator.store.latestSeq > snapshot.seq) {
                    const catchup = this.#orchestrator.store.listEventsAfter(
                        snapshot.eventLogId,
                        snapshot.seq,
                        { threadId, limit: MAX_REPLAY_EVENTS + 1 },
                    );
                    if (
                        catchup.valid &&
                        catchup.events.length > 0 &&
                        fitsReplayBudget(catchup.events)
                    ) {
                        events = catchup.events;
                    }
                }
                return events !== undefined ? { snapshot, events } : { snapshot };
            }
            return {};
        });

        rpc.handle("unsubscribeThread", (payload, ctx) => {
            bindPeerEventSender(ctx);
            requireRpcHello();
            if (isRecord(payload) && typeof payload.threadId === "string") {
                session.subscribedThreads.delete(payload.threadId);
            }
            return { ok: true };
        });

        rpc.handle("command", async (payload, ctx) => {
            bindPeerEventSender(ctx);
            requireRpcHello();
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

    #sendWsEventDeltasChunked(
        session: WsClientSession,
        events: readonly StoredEventEnvelope[],
    ): void {
        let batch: StoredEventEnvelope[] = [];
        let batchBytes = 64;
        for (const event of events) {
            const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 2;
            if (batch.length > 0 && batchBytes + eventBytes > WS_DELTA_CHUNK_MAX_BYTES) {
                this.#sendWs(session, { type: "event_delta", events: batch });
                batch = [];
                batchBytes = 64;
            }
            batch.push(event);
            batchBytes += eventBytes;
        }
        if (batch.length > 0) {
            this.#sendWs(session, { type: "event_delta", events: batch });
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
