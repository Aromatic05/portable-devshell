import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip, gzipSync } from "node:zlib";

import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    DriverCapabilityError,
    compactObj,
    isPathWithinRoot,
    isRecord,
} from "@portable-devshell/harness-driver-core";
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

import { scanListeningPorts } from "./HarnessOps.js";
import {
    HttpBodyError,
    constantTimeEqual,
    firstHeader as firstHeaderRaw,
    readJsonBody,
    readRawBody,
} from "./HttpUtils.js";
import { OrchestratorError, type HarnessOrchestrator } from "./Orchestrator.js";
import { TerminalSessionManager } from "./TerminalSessionManager.js";

export const DAEMON_SERVER_VERSION = "0.1.0";
export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;
const WS_MAX_PAYLOAD = 4 * 1024 * 1024;
const WS_HEARTBEAT_MS = 30_000;
const BODY_TIMEOUT_MS = 15_000;
const MAX_ATT_BYTES = 8 * 1024 * 1024;
const MAX_ATT_REQ_BYTES = 12 * 1024 * 1024;
const ATT_TOKEN_TTL_MS = 86_400_000;
const MAX_REPLAY_EVENTS = 1_000;
const MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const WS_CHUNK_BYTES = 1 * 1024 * 1024;
const WS_DEFLATE_THRESHOLD = 1024;
const JSON_GZIP_MIN_BYTES = 2048;
const STATIC_COMPRESS_MIN_BYTES = 1024;
const STATIC_CACHE_MAX_ENTRIES = 128;
const STATIC_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const STATIC_CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DELTA_COALESCE_MS = 32;
const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const COMPRESSIBLE_EXTS = new Set([
    ".html",
    ".js",
    ".mjs",
    ".css",
    ".json",
    ".svg",
    ".txt",
    ".map",
]);
const SAFE_ATT_ID = /^[A-Za-z0-9-]+$/u;
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u;
const SAFE_INLINE_MIMES = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "text/plain",
]);
const MIME_TYPES: Readonly<Record<string, string>> = Object.fromEntries(
    ".html:text/html; charset=utf-8|.js:text/javascript; charset=utf-8|.mjs:text/javascript; charset=utf-8|.css:text/css; charset=utf-8|.json:application/json; charset=utf-8|.svg:image/svg+xml|.png:image/png|.jpg:image/jpeg|.jpeg:image/jpeg|.webp:image/webp|.ico:image/x-icon|.woff2:font/woff2|.woff:font/woff|.map:application/json; charset=utf-8|.txt:text/plain; charset=utf-8"
        .split("|")
        .map((e) => e.split(":") as [string, string]),
);
const ERR_HTTP_STATUS: Readonly<Record<string, number>> = {
    "thread.not_found": 404,
    "project.not_found": 404,
    "driver.not_found": 404,
    "bot.not_found": 404,
    "workspace.file_not_found": 404,
    "workspace.file_ambiguous": 409,
    "workspace.path_forbidden": 403,
    "workspace.symlink_forbidden": 403,
    "exec.busy": 409,
    "control.offline": 503,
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
interface ClientSubscriptionState {
    readonly socket: WebSocket;
    alive: boolean;
    helloDone: boolean;
    subscribedShell: boolean;
    readonly subscribedThreads: Set<string>;
}
type WsClientSession = ClientSubscriptionState;
interface RpcClientSession extends ClientSubscriptionState {
    readonly channel: WebServerChannel;
    readonly endpoint: Endpoint;
    readonly port: Port;
    readonly rpc: Rpc;
    eventSender?: Event;
    peerHost?: Host;
    closed: boolean;
    close(): void;
}
interface StoredAttachmentMeta {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
}
interface StaticCacheEntry {
    readonly mtimeMs: number;
    readonly raw: Buffer;
    br?: Buffer;
    gzip?: Buffer;
}
const constEq = constantTimeEqual;
const firstHeader = (req: IncomingMessage, name: string): string | undefined => {
    const v = firstHeaderRaw(req.headers, name);
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
};
const sanitizeMime = (raw: string): string => {
    const base =
        raw
            .replace(/[\r\n\0]+/gu, "")
            .split(";")[0]
            ?.trim()
            .toLowerCase() ?? "";
    return SAFE_MIME_RE.test(base) ? base : "application/octet-stream";
};
const sanitizeFilename = (raw: string): string =>
    raw
        .replace(/[\r\n\0"\\/;]+/gu, "_")
        .replace(/[^\x20-\x7e]+/gu, "_")
        .trim()
        .slice(0, 120) || "attachment";
const fitsBudget = (ev: readonly C.StoredEventEnvelope[]): boolean =>
    ev.length <= MAX_REPLAY_EVENTS &&
    (ev.length === 0 || Buffer.byteLength(JSON.stringify(ev), "utf8") <= MAX_REPLAY_BYTES);
const isShellEvent = (env: C.StoredEventEnvelope): boolean =>
    env.event.type !== "item.appended" && env.event.type !== "item.delta";
function isAllowedOrigin(req: IncomingMessage): boolean {
    const raw = firstHeader(req, "origin");
    if (!raw) return true;
    try {
        const u = new URL(raw);
        const h = u.hostname.toLowerCase();
        if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") return true;
        return Boolean(
            req.headers.host?.trim() &&
            u.host.toLowerCase() === req.headers.host.trim().toLowerCase(),
        );
    } catch {
        return false;
    }
}
function extractGatewayToken(req: IncomingMessage, url: URL): string | undefined {
    const m = /^Bearer\s+(.+)$/iu.exec(firstHeader(req, "authorization") ?? "");
    return (
        m?.[1]?.trim() ||
        firstHeader(req, "x-devshell-gateway-token") ||
        url.searchParams.get("token")?.trim() ||
        undefined
    );
}
function stripBasePrefix(pathname: string, basePath?: string): string {
    for (const p of [
        ...(basePath ? [basePath.replace(/\/+$/u, "")] : []),
        "/web/extensions/harness",
    ]) {
        if (!p || p === "/") continue;
        if (pathname === p) return "/";
        if (pathname.startsWith(`${p}/`)) return pathname.slice(p.length);
    }
    return pathname;
}
function acceptsEncoding(header: string | undefined, enc: "br" | "gzip"): boolean {
    if (!header) return false;
    for (const part of header.split(",")) {
        const [rawName, ...params] = part.trim().toLowerCase().split(";");
        if (rawName?.trim() !== enc) continue;
        const qParam = params.find((p) => p.trim().startsWith("q="));
        if (qParam) {
            const q = Number.parseFloat(qParam.split("=")[1] ?? "1");
            if (!Number.isFinite(q) || q <= 0) return false;
        }
        return true;
    }
    return false;
}
function writeJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    acceptEncoding?: string,
): void {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const useGzip =
        raw.byteLength >= JSON_GZIP_MIN_BYTES && acceptsEncoding(acceptEncoding, "gzip");
    const body = useGzip ? gzipSync(raw, { level: 1 }) : raw;
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": body.byteLength,
        "cache-control": "no-store",
        ...(useGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
    });
    res.end(body);
}
const writeErr = (res: ServerResponse, status: number, code: string, message: string): void =>
    writeJson(res, status, { ok: false, code, message });
const rawToStr = (d: RawData): string =>
    typeof d === "string"
        ? d
        : Buffer.isBuffer(d)
          ? d.toString("utf8")
          : Array.isArray(d)
            ? Buffer.concat(d).toString("utf8")
            : Buffer.from(d).toString("utf8");
const sanitizePrefix = (raw: string | undefined): string | undefined =>
    !raw || !raw.startsWith("/") || raw.startsWith("//") || /[\s<>"'`\\]/u.test(raw)
        ? undefined
        : raw.replace(/\/+$/u, "") || undefined;
function injectBaseHref(html: string, baseHref: string): string {
    if (/<base\b/iu.test(html)) return html;
    const tag = `<base href="${baseHref}" />`;
    if (/<head\b[^>]*>/iu.test(html)) return html.replace(/<head\b[^>]*>/iu, (m) => `${m}${tag}`);
    if (/<html\b[^>]*>/iu.test(html))
        return html.replace(/<html\b[^>]*>/iu, (m) => `${m}<head>${tag}</head>`);
    return `${tag}${html}`;
}
const parseCursor = (v: unknown): C.ReplayCursor | undefined =>
    isRecord(v) &&
    typeof v.eventLogId === "string" &&
    v.eventLogId.length > 0 &&
    typeof v.seq === "number" &&
    Number.isInteger(v.seq) &&
    v.seq >= 0
        ? { eventLogId: v.eventLogId, seq: v.seq }
        : undefined;
const errInfo = (err: unknown): { code: string; message: string } =>
    err instanceof OrchestratorError
        ? { code: err.code, message: err.message }
        : err instanceof DriverCapabilityError
          ? { code: "driver.capability_unsupported", message: err.message }
          : { code: "command.failed", message: err instanceof Error ? err.message : String(err) };

export class HarnessDaemonServer {
    readonly #orch: HarnessOrchestrator;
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
    #deltaTimer?: ReturnType<typeof setTimeout>;
    #deltaQueue: C.StoredEventEnvelope[] = [];
    readonly #clients = new Set<WsClientSession>();
    readonly #rpcClients = new Set<RpcClientSession>();
    readonly #terminalClients = new Set<{ readonly socket: WebSocket; alive: boolean }>();
    readonly #staticCache = new Map<string, StaticCacheEntry>();
    #staticCacheBytes = 0;
    #unsubscribeStore?: () => void;
    constructor(opts: HarnessDaemonServerOptions) {
        this.#orch = opts.orchestrator;
        this.#host = opts.host ?? "127.0.0.1";
        this.#port = opts.port ?? 0;
        this.#gatewayToken = opts.gatewayToken?.trim() || undefined;
        this.#webDistDir = opts.webDistDir ? resolve(opts.webDistDir) : undefined;
        this.#basePath = opts.basePath;
        this.#dataDir = opts.dataDir ? resolve(opts.dataDir) : opts.orchestrator.dataDir;
    }
    async start(): Promise<StartedHarnessDaemonServer> {
        const httpServer = createServer((req, res) => {
            void this.#handleHttp(req, res).catch((err: unknown) => {
                if (!res.headersSent) writeJson(res, 500, { ok: false, ...errInfo(err) });
            });
        });
        const wss = new WebSocketServer({
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD,
            perMessageDeflate: { threshold: WS_DEFLATE_THRESHOLD },
        });
        const rpcWss = new WebSocketServer({
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD,
            perMessageDeflate: { threshold: WS_DEFLATE_THRESHOLD },
            handleProtocols: (p) =>
                p.has(HARNESS_DEVSHELL_RPC_SUBPROTOCOL) ? HARNESS_DEVSHELL_RPC_SUBPROTOCOL : false,
        });
        const terminalWss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });
        httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (!this.#isTrustedProxy(req) && !isAllowedOrigin(req)) {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
                socket.destroy();
                return;
            }
            const url = this.#parseUrl(req);
            const path = stripBasePrefix(url.pathname, this.#basePath);
            const ok = this.#isAuthorized(req, url);
            if (path === "/ws")
                return wss.handleUpgrade(req, socket, head, (ws) =>
                    ok ? this.#attachWsClient(ws) : ws.close(4401, "Unauthorized"),
                );
            if (path === "/rpc") {
                const proto = req.headers["sec-websocket-protocol"];
                const protos = (Array.isArray(proto) ? proto.join(",") : (proto ?? ""))
                    .split(",")
                    .map((s) => s.trim());
                if (!protos.includes(HARNESS_DEVSHELL_RPC_SUBPROTOCOL)) {
                    socket.end(
                        `HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nSec-WebSocket-Protocol: ${HARNESS_DEVSHELL_RPC_SUBPROTOCOL}\r\nContent-Length: 0\r\n\r\n`,
                    );
                    return;
                }
                return rpcWss.handleUpgrade(req, socket, head, (ws) =>
                    ok ? this.#attachRpcClient(ws) : ws.close(4401, "Unauthorized"),
                );
            }
            if (path === "/terminal") {
                const tid = url.searchParams.get("threadId")?.trim() ?? "";
                return terminalWss.handleUpgrade(req, socket, head, (ws) => {
                    if (!ok) ws.close(4401, "Unauthorized");
                    else if (!tid) ws.close(4400, "Missing threadId");
                    else void this.#attachTerminalClient(tid, ws);
                });
            }
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
        });
        await new Promise<void>((res, rej) => {
            httpServer.once("error", rej);
            httpServer.listen(this.#port, this.#host, () => {
                httpServer.off("error", rej);
                res();
            });
        });
        this.#httpServer = httpServer;
        this.#wss = wss;
        this.#rpcWss = rpcWss;
        this.#terminalWss = terminalWss;
        const port = (httpServer.address() as AddressInfo).port;
        const h = this.#host.includes(":") ? `[${this.#host}]` : this.#host;
        const url = `http://${h}:${port}`;
        const mcpBridgeUrl = `${url}/mcp/bridge`;
        this.#orch.setBridgeEndpointUrl(mcpBridgeUrl);
        this.#unsubscribeStore = this.#orch.store.subscribe((env) => {
            const ev = env.event;
            if (ev.type === "thread.deleted" || ev.type === "thread.terminated")
                this.#terminals.closeThread(ev.threadId);
            else if (
                ev.type === "thread.updated" &&
                (ev.thread.lifecycle === "settled" || ev.thread.lifecycle === "archived")
            )
                this.#terminals.closeThread(ev.thread.id);
            else if (ev.type === "project.deleted") this.#terminals.closeProject(ev.projectId);
            this.#broadcastEnvelope(env);
        });
        this.#heartbeatTimer = setInterval(() => this.#reapDeadWsClients(), WS_HEARTBEAT_MS);
        this.#heartbeatTimer.unref();
        return {
            host: this.#host,
            port,
            url,
            wsUrl: `ws://${h}:${port}/ws`,
            rpcUrl: `ws://${h}:${port}/rpc`,
            terminalUrl: `ws://${h}:${port}/terminal`,
            mcpBridgeUrl,
            ...compactObj({ gatewayToken: this.#gatewayToken }),
            close: async () => await this.close(),
        };
    }
    async close(): Promise<void> {
        if (this.#deltaTimer) {
            clearTimeout(this.#deltaTimer);
            this.#deltaTimer = undefined;
        }
        this.#deltaQueue = [];
        if (this.#heartbeatTimer) {
            clearInterval(this.#heartbeatTimer);
            this.#heartbeatTimer = undefined;
        }
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        this.#terminals.closeAll();
        for (const c of [...this.#clients, ...this.#terminalClients]) {
            try {
                c.socket.close(1001, "Server shutting down");
            } catch {
                /* ignore */
            }
        }
        this.#clients.clear();
        this.#terminalClients.clear();
        this.#staticCache.clear();
        this.#staticCacheBytes = 0;
        for (const rc of [...this.#rpcClients]) rc.close();
        this.#rpcClients.clear();
        for (const server of [this.#wss, this.#rpcWss, this.#terminalWss]) {
            if (server) await new Promise<void>((r) => server.close(() => r()));
        }
        this.#wss = this.#rpcWss = this.#terminalWss = undefined;
        if (this.#httpServer) {
            const s = this.#httpServer;
            this.#httpServer = undefined;
            s.closeIdleConnections?.();
            await new Promise<void>((r) => s.close(() => r()));
        }
    }
    #parseUrl = (req: IncomingMessage): URL =>
        new URL(req.url ?? "/", `http://${req.headers.host ?? `${this.#host}:${this.#port}`}`);
    #isAuthorized = (req: IncomingMessage, url: URL): boolean => {
        if (!this.#gatewayToken) return true;
        const tok = extractGatewayToken(req, url);
        return Boolean(tok && constEq(this.#gatewayToken, tok));
    };
    #isTrustedProxy = (req: IncomingMessage): boolean => {
        const tok = firstHeader(req, "x-devshell-gateway-token");
        return Boolean(this.#gatewayToken && tok && constEq(this.#gatewayToken, tok));
    };
    #signAttToken(id: string, expMs = Date.now() + ATT_TOKEN_TTL_MS): string | undefined {
        if (!this.#gatewayToken) return undefined;
        const exp = String(expMs);
        return `${exp}.${createHmac("sha256", this.#gatewayToken).update(`att:${id}:${exp}`).digest("base64url")}`;
    }
    #verifyAttToken(id: string, raw: string): boolean {
        if (!this.#gatewayToken) return true;
        const dot = raw.indexOf(".");
        if (dot <= 0 || dot === raw.length - 1) return false;
        const expStr = raw.slice(0, dot);
        if (!/^\d+$/u.test(expStr) || Number.parseInt(expStr, 10) <= Date.now()) return false;
        return constEq(
            createHmac("sha256", this.#gatewayToken)
                .update(`att:${id}:${expStr}`)
                .digest("base64url"),
            raw.slice(dot + 1),
        );
    }
    async #readBodyOr400(
        req: IncomingMessage,
        res: ServerResponse,
        maxBytes = 4 * 1024 * 1024,
    ): Promise<{ ok: true; body: unknown } | { ok: false }> {
        try {
            return {
                ok: true,
                body: await readJsonBody(req, {
                    maxBytes,
                    timeoutMs: BODY_TIMEOUT_MS,
                    allowEmpty: true,
                }),
            };
        } catch (err) {
            writeErr(res, 400, "invalid_json", errInfo(err).message);
            return { ok: false };
        }
    }
    async #runApi(
        res: ServerResponse,
        fn: () => Promise<unknown>,
        defaultStatus = 400,
        acceptEncoding?: string,
    ): Promise<void> {
        try {
            const payload = await fn();
            if (!res.headersSent) writeJson(res, 200, payload, acceptEncoding);
        } catch (err) {
            if (!res.headersSent) {
                const info = errInfo(err);
                writeJson(res, ERR_HTTP_STATUS[info.code] ?? defaultStatus, { ok: false, ...info });
            }
        }
    }
    async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = this.#parseUrl(req);
        const method = req.method ?? "GET";
        const route = stripBasePrefix(url.pathname, this.#basePath);
        if (route === "/mcp/bridge") return await this.#orch.bridge.handleHttpRequest(req, res);
        if (method === "GET" && route === "/api/health") {
            const latestSeq = this.#orch.store.latestSeq;
            return writeJson(res, 200, {
                ok: true,
                version: DAEMON_SERVER_VERSION,
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                eventLogId: this.#orch.store.eventLogId,
                seq: latestSeq,
                latestSeq,
                controlConnected: this.#orch.isControlConnected(),
                pid: process.pid,
                uptimeMs: Date.now() - this.#startedAt,
            });
        }
        if (
            method === "POST" &&
            route.startsWith("/api/") &&
            !route.startsWith("/api/callbacks/")
        ) {
            const ct = firstHeader(req, "content-type") ?? "";
            const isJson = /^application\/json(?:\s*;|$)/iu.test(ct);
            const isRawAttachment =
                route === "/api/attachments" &&
                Boolean(ct) &&
                !/^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:\s*;|$)/iu.test(
                    ct,
                );
            if (!isJson && !isRawAttachment) {
                return writeErr(
                    res,
                    415,
                    "unsupported_media_type",
                    route === "/api/attachments"
                        ? "Content-Type must be application/json or a binary media type."
                        : "Content-Type must be application/json.",
                );
            }
        }
        if ((method === "POST" || method === "GET") && route.startsWith("/api/callbacks/"))
            return await this.#handleCallback(req, res, url, method, route);
        if (method === "POST" && route.startsWith("/api/webhooks/"))
            return await this.#handleWebhook(req, res, route);
        if (route.startsWith("/api/")) return await this.#handleApi(req, res, url, method, route);
        if ((method === "GET" || method === "HEAD") && this.#webDistDir) {
            const fwdPrefix = sanitizePrefix(firstHeader(req, "x-forwarded-prefix"));
            if (route === "/") {
                const fwdUri =
                    firstHeader(req, "x-forwarded-uri") ?? firstHeader(req, "x-original-url");
                const redirectBase =
                    fwdPrefix &&
                    fwdUri &&
                    new URL(fwdUri, "http://localhost").pathname === fwdPrefix
                        ? fwdPrefix
                        : !fwdPrefix &&
                            [
                                ...(this.#basePath ? [this.#basePath.replace(/\/+$/u, "")] : []),
                                "/web/extensions/harness",
                            ].some((p) => p && url.pathname === p)
                          ? url.pathname
                          : undefined;
                if (redirectBase) {
                    res.writeHead(302, {
                        location: `${redirectBase}/${url.search}`,
                        "cache-control": "no-cache",
                    });
                    res.end();
                    return;
                }
            }
            if (await this.#serveStatic(req, route, method === "HEAD", res, fwdPrefix)) return;
        }
        writeErr(res, 404, "not_found", `Not found: ${route}`);
    }
    async #handleCallback(
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
        method: string,
        route: string,
    ): Promise<void> {
        const callbackId = decodeURIComponent(route.slice("/api/callbacks/".length)).trim();
        if (!callbackId) return writeErr(res, 404, "callback.not_found", "Missing callbackId.");
        const bearer = /^Bearer\s+(.+)$/iu
            .exec(firstHeader(req, "authorization") ?? "")?.[1]
            ?.trim();
        const secret =
            firstHeader(req, "x-harness-secret") ??
            bearer ??
            (url.searchParams.get("secret")?.trim() || undefined);
        let payload: C.JsonValue;
        if (method === "GET") {
            const q: Record<string, string> = {};
            for (const [k, v] of url.searchParams.entries()) if (k !== "secret") q[k] = v;
            payload = Object.keys(q).length ? { query: q } : {};
        } else {
            const r = await this.#readBodyOr400(req, res);
            if (!r.ok) return;
            payload = r.body as C.JsonValue;
        }
        const out = this.#orch.eventKernel.publishCallback(callbackId, payload, secret);
        if (out.unauthorized)
            return writeErr(res, 401, "unauthorized", "Invalid or missing callback secret.");
        writeJson(res, 200, {
            ok: true,
            callbackId: out.callbackId,
            matchedTriggers: out.matchedTriggers,
            matchedWaiters: out.matchedWaiters,
        });
    }
    async #handleWebhook(req: IncomingMessage, res: ServerResponse, route: string): Promise<void> {
        const channelId = decodeURIComponent(route.slice("/api/webhooks/".length));
        if (!channelId) return writeErr(res, 404, "not_found", "Missing channelId.");
        const r = await this.#readBodyOr400(req, res);
        if (!r.ok) return;
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers))
            headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
        try {
            writeJson(res, 200, {
                ok: true,
                result: await this.#orch.channels.handleInboundWebhook(
                    channelId,
                    r.body as C.JsonValue,
                    headers,
                ),
            });
        } catch (err) {
            writeJson(res, 403, { ok: false, ...errInfo(err) });
        }
    }
    async #handleApi(
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
        method: string,
        route: string,
    ): Promise<void> {
        const isAttGet = method === "GET" && route.startsWith("/api/attachments/");
        const attId = isAttGet
            ? decodeURIComponent(route.slice("/api/attachments/".length))
            : undefined;
        const authed = isAttGet
            ? Boolean(
                  attId &&
                  SAFE_ATT_ID.test(attId) &&
                  (this.#isAuthorized(req, url) ||
                      (url.searchParams.get("att")?.trim() &&
                          this.#verifyAttToken(attId, url.searchParams.get("att")!.trim()))),
              )
            : this.#isAuthorized(req, url);
        if (!authed) return writeErr(res, 401, "unauthorized", "Unauthorized");
        const ae = firstHeader(req, "accept-encoding");
        if (method === "GET" && route === "/api/shell")
            return writeJson(res, 200, await this.#orch.getShellSnapshot(), ae);
        if (method === "GET" && route === "/api/bots") {
            return writeJson(
                res,
                200,
                {
                    bots: this.#orch.channels.listBotStatuses(),
                    botAdapters: this.#orch.channels.listAdapterDescriptors(),
                },
                ae,
            );
        }
        if (method === "GET" && route === "/api/fs/dirs") {
            const ih = url.searchParams.get("includeHidden");
            return await this.#runApi(
                res,
                () =>
                    this.#orch.browseDirectory({
                        includeHidden: ih === "true" || ih === "1",
                        ...compactObj({
                            instance: url.searchParams.get("instance") ?? undefined,
                            path: url.searchParams.get("path") ?? undefined,
                        }),
                    }),
                400,
                ae,
            );
        }
        if (method === "GET" && route === "/api/threads/search") {
            const lim = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
            return writeJson(
                res,
                200,
                {
                    threads: this.#orch.store.searchThreads(
                        url.searchParams.get("q") ?? "",
                        compactObj({
                            projectId: url.searchParams.get("projectId") || undefined,
                            sid: url.searchParams.get("sid") || undefined,
                            limit: Number.isFinite(lim) ? lim : undefined,
                        }),
                    ),
                },
                ae,
            );
        }
        const vcsM =
            method === "POST"
                ? /^\/api\/threads\/([^/]+)\/vcs\/(stage|unstage|discard|commit|push|pr|commit-message)$/u.exec(
                      route,
                  )
                : null;
        if (vcsM)
            return await this.#handleThreadVcs(req, res, decodeURIComponent(vcsM[1]!), vcsM[2]!);
        const subM =
            /^\/api\/threads\/([^/]+)\/(files|file|exec|vcs|diff|items|ports|activity|transcript-export)$/u.exec(
                route,
            );
        if (subM)
            return await this.#handleThreadSub(
                req,
                res,
                url,
                method,
                decodeURIComponent(subM[1]!),
                subM[2]!,
            );
        if (method === "GET" && route.startsWith("/api/threads/")) {
            const tid = decodeURIComponent(route.slice("/api/threads/".length));
            const detail = await this.#orch.getThreadDetail(tid);
            return detail
                ? writeJson(res, 200, detail, ae)
                : writeErr(res, 404, "thread.not_found", `Thread "${tid}" not found.`);
        }
        if (method === "POST" && route === "/api/attachments")
            return await this.#handleAttachmentUpload(req, res, url);
        if (isAttGet && attId) return await this.#handleAttachmentDownload(res, attId);
        if (method === "GET" && route === "/api/memories")
            return writeJson(res, 200, { memories: this.#queryMemories(url) }, ae);
        if (method === "GET" && route === "/api/prompts/preview") {
            const driverId = url.searchParams.get("driverId")?.trim();
            if (!driverId)
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    "Missing required 'driverId' query parameter.",
                );
            return await this.#runApi(
                res,
                () =>
                    this.#orch.getPromptPreview(
                        compactObj({
                            driverInstanceId: driverId,
                            projectId: url.searchParams.get("projectId")?.trim() || undefined,
                        }) as { driverInstanceId: string; projectId?: string },
                    ),
                400,
                ae,
            );
        }
        if (method === "POST" && route === "/api/commands") {
            const r = await this.#readBodyOr400(req, res);
            if (!r.ok) return;
            if (!isRecord(r.body) || typeof r.body.type !== "string")
                return writeErr(
                    res,
                    400,
                    "invalid_command",
                    "Command body must be a JSON object with a string 'type'.",
                );
            return await this.#runApi(res, async () => ({
                ok: true,
                result: await this.#orch.handleCommand(r.body as unknown as C.HarnessCommand),
            }));
        }
        writeErr(res, 404, "not_found", `Unknown API route: ${route}`);
    }
    async #handleThreadVcs(
        req: IncomingMessage,
        res: ServerResponse,
        threadId: string,
        action: string,
    ): Promise<void> {
        const r = await this.#readBodyOr400(req, res);
        if (!r.ok) return;
        if (!isRecord(r.body))
            return writeErr(res, 400, "invalid_request", "Request body must be a JSON object.");
        const b = r.body;
        const isStrArr = (v: unknown): v is string[] =>
            Array.isArray(v) && v.every((p) => typeof p === "string");
        if (action === "stage" || action === "unstage") {
            if (b.paths !== undefined && !isStrArr(b.paths))
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    'Field "paths" must be an array of strings.',
                );
            return await this.#runApi(res, () =>
                action === "stage"
                    ? this.#orch.stageThreadChanges(threadId, b.paths as string[] | undefined)
                    : this.#orch.unstageThreadChanges(threadId, b.paths as string[] | undefined),
            );
        }
        if (action === "discard") {
            if (!isStrArr(b.paths) || !b.paths.length)
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    'Field "paths" must be a non-empty array of strings.',
                );
            return await this.#runApi(res, () =>
                this.#orch.discardThreadChanges(threadId, b.paths as string[]),
            );
        }
        if (action === "push" || action === "commit-message")
            return await this.#runApi(res, () =>
                action === "push"
                    ? this.#orch.pushThreadChanges(threadId)
                    : this.#orch.generateThreadCommitMessage(threadId),
            );
        if (action === "pr") {
            if (typeof b.title !== "string" || !b.title.trim())
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    'Field "title" must be a non-empty string.',
                );
            return await this.#runApi(res, () =>
                this.#orch.createThreadPullRequest(
                    threadId,
                    compactObj({
                        title: b.title as string,
                        body: typeof b.body === "string" ? b.body : undefined,
                        base: typeof b.base === "string" ? b.base : undefined,
                        draft: typeof b.draft === "boolean" ? b.draft : undefined,
                    }) as { title: string; body?: string; base?: string; draft?: boolean },
                ),
            );
        }
        if (typeof b.message !== "string" || !b.message.trim())
            return writeErr(
                res,
                400,
                "invalid_request",
                'Field "message" must be a non-empty string.',
            );
        if (b.stageAll !== undefined && typeof b.stageAll !== "boolean")
            return writeErr(res, 400, "invalid_request", 'Field "stageAll" must be a boolean.');
        return await this.#runApi(res, () =>
            this.#orch.commitThreadChanges(
                threadId,
                b.message as string,
                b.stageAll as boolean | undefined,
            ),
        );
    }
    async #handleThreadSub(
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
        method: string,
        threadId: string,
        action: string,
    ): Promise<void> {
        const ae = firstHeader(req, "accept-encoding");
        if (method === "GET" && action === "files") {
            const raw = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
            const limit = Math.min(Math.max(1, Number.isFinite(raw) ? raw : 100), 500);
            const inc = url.searchParams.get("includeDirs");
            return await this.#runApi(
                res,
                async () => ({
                    files: await this.#orch.listThreadFiles(
                        threadId,
                        url.searchParams.get("q") ?? "",
                        limit,
                        { includeDirs: inc === "true" || inc === "1" },
                    ),
                }),
                400,
                ae,
            );
        }
        if (method === "GET" && action === "file") {
            const p = url.searchParams.get("path");
            if (!p?.trim())
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    "Missing required 'path' query parameter.",
                );
            return await this.#runApi(res, () => this.#orch.readThreadFile(threadId, p), 400, ae);
        }
        if (method === "POST" && action === "exec") {
            const r = await this.#readBodyOr400(req, res);
            if (!r.ok) return;
            if (!isRecord(r.body) || typeof r.body.command !== "string" || !r.body.command.trim()) {
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    "POST /exec requires a non-empty string 'command'.",
                );
            }
            const cmd = r.body.command;
            const ac = new AbortController();
            const onClose = (): void => {
                if (!res.writableEnded) ac.abort();
            };
            res.on("close", onClose);
            try {
                await this.#runApi(res, () =>
                    this.#orch.execThreadCommand(threadId, cmd, ac.signal),
                );
            } finally {
                res.off("close", onClose);
            }
            return;
        }
        if (method === "POST" && action === "transcript-export") {
            const thread = this.#orch.store.getThread(threadId);
            if (!thread)
                return writeErr(res, 404, "thread.not_found", `Thread "${threadId}" not found.`);
            const r = await this.#readBodyOr400(req, res);
            if (!r.ok) return;
            const rawFmt =
                isRecord(r.body) && r.body.format !== undefined ? r.body.format : "jsonl";
            if (rawFmt !== "jsonl" && rawFmt !== "md")
                return writeErr(
                    res,
                    400,
                    "invalid_request",
                    "POST /transcript-export 'format' must be 'jsonl' or 'md'.",
                );
            return await this.#runApi(
                res,
                () => this.#exportThreadTranscript(thread, rawFmt),
                500,
                ae,
            );
        }
        if (
            method === "GET" &&
            (action === "items" || action === "ports" || action === "activity")
        ) {
            if (!this.#orch.store.getThread(threadId))
                return writeErr(res, 404, "thread.not_found", `Thread "${threadId}" not found.`);
            if (action === "ports")
                return await this.#runApi(res, async () => ({
                    ports: await scanListeningPorts(this.#terminals.getThreadPids(threadId)),
                }));
            if (action === "activity")
                return await this.#runApi(
                    res,
                    async () => {
                        const ports = await scanListeningPorts(
                            this.#terminals.getThreadPids(threadId),
                        );
                        return await this.#orch.getThreadActivity(
                            threadId,
                            ports,
                            this.#terminals.hasSession(threadId),
                        );
                    },
                    400,
                    ae,
                );
            const intParam = (k: string) => {
                const n = Number.parseInt(url.searchParams.get(k) ?? "", 10);
                return Number.isFinite(n) ? n : undefined;
            };
            return writeJson(
                res,
                200,
                this.#orch.store.listItemsPage(
                    threadId,
                    compactObj({ beforeSeq: intParam("beforeSeq"), limit: intParam("limit") }),
                ),
                ae,
            );
        }
        if (method === "GET" && action === "vcs")
            return await this.#runApi(res, () => this.#orch.getThreadVcsStatus(threadId), 400, ae);
        if (method === "GET" && action === "diff") {
            const iw = url.searchParams.get("ignoreWhitespace");
            return await this.#runApi(
                res,
                async () => ({
                    files: await this.#orch.getThreadDiff(
                        threadId,
                        url.searchParams.get("baseRef") ?? undefined,
                        { ignoreWhitespace: iw === "1" || iw === "true" },
                    ),
                }),
                400,
                ae,
            );
        }
        writeErr(res, 404, "not_found", `Unknown route: ${action}`);
    }
    async #exportThreadTranscript(
        thread: C.ThreadRecord,
        format: "jsonl" | "md",
    ): Promise<{
        path: string;
        format: "jsonl" | "md";
        turnCount: number;
        itemCount: number;
        bytes: number;
    }> {
        const turns = this.#orch.store.listTurns(thread.id);
        const items = this.#orch.store.listItems(thread.id);
        const exportedAt = new Date().toISOString();
        let body: string;
        if (format === "jsonl") {
            const lines = [
                JSON.stringify({ type: "thread", exportedAt, thread }),
                ...turns.map((turn) => JSON.stringify({ type: "turn", turn })),
                ...items.map((item) => JSON.stringify({ type: "item", item })),
            ];
            body = `${lines.join("\n")}\n`;
        } else {
            const out: string[] = [
                `# ${thread.title || thread.path}`,
                "",
                `- **Thread ID**: \`${thread.id}\``,
                `- **Path**: \`${thread.path}\``,
                `- **Driver**: \`${thread.driverKind}\`${thread.model ? ` (\`${thread.model}\`)` : ""}`,
                `- **Exported At**: ${exportedAt}`,
                "",
            ];
            for (const item of items) {
                if (item.kind === "user_message") {
                    out.push("## User", "", item.text, "");
                } else if (item.kind === "assistant_message") {
                    out.push("## Assistant", "", item.text, "");
                } else if (item.kind === "tool_call") {
                    out.push(`- Tool \`${item.toolName}\` (${item.status})`, "");
                } else if (item.kind === "system_notice") {
                    out.push(`> ${item.text}`, "");
                }
            }
            body = `${out.join("\n").trimEnd()}\n`;
        }
        const safeSeg = (v: string) => v.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64) || "thread";
        const dir = join(this.#dataDir, "transcripts");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const outPath = join(dir, `${safeSeg(thread.sid)}-${safeSeg(thread.id)}.${format}`);
        const tmpPath = `${outPath}.${randomUUID()}.tmp`;
        try {
            await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
            await rename(tmpPath, outPath);
        } finally {
            await rm(tmpPath, { force: true }).catch(() => {});
        }
        return {
            path: outPath,
            format,
            turnCount: turns.length,
            itemCount: items.length,
            bytes: Buffer.byteLength(body, "utf8"),
        };
    }
    async #handleAttachmentUpload(
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
    ): Promise<void> {
        const contentType = firstHeader(req, "content-type") ?? "";
        const isJson = /^application\/json(?:\s*;|$)/iu.test(contentType);
        let name: string;
        let rawMime: string;
        let buf: Buffer;
        if (isJson) {
            const r = await this.#readBodyOr400(req, res, MAX_ATT_REQ_BYTES);
            if (!r.ok) return;
            const b = r.body;
            if (
                !isRecord(b) ||
                typeof b.name !== "string" ||
                !b.name.trim() ||
                typeof b.mimeType !== "string" ||
                !b.mimeType.trim() ||
                typeof b.dataBase64 !== "string"
            ) {
                return writeErr(
                    res,
                    400,
                    "invalid_attachment",
                    "POST /api/attachments requires name, mimeType, and dataBase64.",
                );
            }
            buf = Buffer.from(b.dataBase64, "base64");
            if (buf.byteLength > MAX_ATT_BYTES)
                return writeErr(
                    res,
                    413,
                    "attachment_too_large",
                    `Attachment exceeds maximum size (${MAX_ATT_BYTES} bytes).`,
                );
            name = b.name.trim();
            rawMime = b.mimeType;
        } else {
            const rawHeaderName = firstHeader(req, "x-attachment-name");
            let decodedHeaderName = rawHeaderName;
            if (rawHeaderName) {
                try {
                    decodedHeaderName = decodeURIComponent(rawHeaderName);
                } catch {
                    decodedHeaderName = rawHeaderName;
                }
            }
            name = (url.searchParams.get("name") ?? decodedHeaderName ?? "").trim() || "attachment";
            rawMime =
                url.searchParams.get("mimeType")?.trim() ||
                contentType ||
                "application/octet-stream";
            const rawLen = Number.parseInt(firstHeader(req, "content-length") ?? "", 10);
            if (Number.isFinite(rawLen) && rawLen > MAX_ATT_BYTES) {
                res.setHeader("connection", "close");
                res.once("finish", () => req.destroy());
                return writeErr(
                    res,
                    413,
                    "attachment_too_large",
                    `Attachment exceeds maximum size (${MAX_ATT_BYTES} bytes).`,
                );
            }
            try {
                buf = await readRawBody(req, {
                    maxBytes: MAX_ATT_BYTES,
                    timeoutMs: BODY_TIMEOUT_MS,
                    tooLargeCode: "attachment_too_large",
                    tooLargeMessage: `Attachment exceeds maximum size (${MAX_ATT_BYTES} bytes).`,
                    onTooLarge: "pause",
                });
            } catch (err) {
                if (err instanceof HttpBodyError) {
                    if (err.statusCode === 413) {
                        res.setHeader("connection", "close");
                        res.once("finish", () => req.destroy());
                    }
                    return writeErr(res, err.statusCode, err.code, err.message);
                }
                return writeErr(res, 400, "invalid_attachment", errInfo(err).message);
            }
        }
        const id = randomUUID();
        const dir = join(this.#dataDir, "attachments");
        await mkdir(dir, { recursive: true });
        const binPath = join(dir, `${id}.bin`);
        const meta: StoredAttachmentMeta = {
            id,
            name,
            mimeType: sanitizeMime(rawMime),
            size: buf.byteLength,
        };
        await Promise.all([
            writeFile(binPath, buf, { mode: 0o600 }),
            writeFile(join(dir, `${id}.json`), JSON.stringify(meta), {
                encoding: "utf8",
                mode: 0o600,
            }),
        ]);
        const prefix = sanitizePrefix(firstHeader(req, "x-forwarded-prefix")) ?? "";
        const tok = this.#signAttToken(id);
        const record: C.AttachmentRecord = {
            ...meta,
            path: binPath,
            url: tok
                ? `${prefix}/api/attachments/${id}?att=${encodeURIComponent(tok)}`
                : `${prefix}/api/attachments/${id}`,
        };
        writeJson(res, 200, { attachment: record });
    }
    async #handleAttachmentDownload(res: ServerResponse, id: string): Promise<void> {
        if (!SAFE_ATT_ID.test(id))
            return writeErr(res, 400, "invalid_attachment_id", "Invalid attachment id.");
        const dir = join(this.#dataDir, "attachments");
        try {
            const [metaRaw, data] = await Promise.all([
                readFile(join(dir, `${id}.json`), "utf8"),
                readFile(join(dir, `${id}.bin`)),
            ]);
            const meta = JSON.parse(metaRaw) as StoredAttachmentMeta;
            const mime = sanitizeMime(meta.mimeType || "application/octet-stream");
            const headers: Record<string, string | number> = {
                "content-type": mime === "text/plain" ? "text/plain; charset=utf-8" : mime,
                "content-length": data.byteLength,
                "cache-control": "private, max-age=3600",
                "x-content-type-options": "nosniff",
            };
            if (!SAFE_INLINE_MIMES.has(mime)) {
                headers["content-disposition"] =
                    `attachment; filename="${sanitizeFilename(meta.name)}"`;
                headers["content-security-policy"] = "sandbox";
            }
            res.writeHead(200, headers);
            res.end(data);
        } catch {
            writeErr(res, 404, "attachment.not_found", `Attachment "${id}" not found.`);
        }
    }
    #queryMemories(url: URL): C.MemoryRecord[] {
        const sp = url.searchParams.get("scope");
        const scope =
            sp === "global" || sp === "project" || sp === "thread"
                ? (sp as C.MemoryScope)
                : undefined;
        const rawLim = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        return this.#orch.store.searchMemories({
            includeInherited: true,
            ...compactObj({
                scope,
                projectId: url.searchParams.get("projectId") ?? undefined,
                threadId: url.searchParams.get("threadId") ?? undefined,
                query: url.searchParams.get("q") || undefined,
                limit: Number.isFinite(rawLim) ? Math.min(Math.max(1, rawLim), 200) : undefined,
            }),
        });
    }
    #entryBytes = (e: StaticCacheEntry): number =>
        e.raw.byteLength + (e.br?.byteLength ?? 0) + (e.gzip?.byteLength ?? 0);
    #evictStaticCache(): void {
        while (
            this.#staticCache.size > STATIC_CACHE_MAX_ENTRIES ||
            this.#staticCacheBytes > STATIC_CACHE_MAX_BYTES
        ) {
            const oldestKey = this.#staticCache.keys().next().value as string | undefined;
            if (oldestKey === undefined) break;
            const evicted = this.#staticCache.get(oldestKey);
            this.#staticCache.delete(oldestKey);
            if (evicted) this.#staticCacheBytes -= this.#entryBytes(evicted);
        }
    }
    #putStaticCache(key: string, entry: StaticCacheEntry): void {
        const prev = this.#staticCache.get(key);
        if (prev) {
            this.#staticCacheBytes -= this.#entryBytes(prev);
            this.#staticCache.delete(key);
        }
        this.#staticCache.set(key, entry);
        this.#staticCacheBytes += this.#entryBytes(entry);
        this.#evictStaticCache();
    }
    async #serveStatic(
        req: IncomingMessage,
        route: string,
        headOnly: boolean,
        res: ServerResponse,
        fwdPrefix?: string,
    ): Promise<boolean> {
        if (!this.#webDistDir) return false;
        const rel = route === "/" ? "index.html" : route.replace(/^\/+/u, "");
        const candidate = resolve(this.#webDistDir, rel);
        if (!isPathWithinRoot(this.#webDistDir, candidate)) return false;
        const statFile = async (p: string) =>
            await stat(p)
                .then((s) => (s.isFile() ? s : undefined))
                .catch(() => undefined);
        let target: string | undefined;
        let fileStat = await statFile(candidate);
        if (fileStat) {
            target = candidate;
        } else if (!extname(rel)) {
            const fb = join(this.#webDistDir, "index.html");
            fileStat = await statFile(fb);
            if (fileStat) target = fb;
        }
        if (!target || !fileStat) return false;
        const ext = extname(target).toLowerCase();
        const cacheKey = ext === ".html" ? `${target}\0${fwdPrefix ?? ""}` : target;
        let entry = this.#staticCache.get(cacheKey);
        const cacheable = fileStat.size <= STATIC_CACHE_MAX_FILE_BYTES;
        if (entry && entry.mtimeMs === fileStat.mtimeMs) {
            this.#staticCache.delete(cacheKey);
            this.#staticCache.set(cacheKey, entry);
        } else {
            let raw: Buffer = await readFile(target);
            if (ext === ".html")
                raw = Buffer.from(
                    injectBaseHref(raw.toString("utf8"), fwdPrefix ? `${fwdPrefix}/` : "/"),
                    "utf8",
                );
            entry = { mtimeMs: fileStat.mtimeMs, raw };
            if (cacheable) this.#putStaticCache(cacheKey, entry);
        }
        const compressible =
            COMPRESSIBLE_EXTS.has(ext) && entry.raw.byteLength >= STATIC_COMPRESS_MIN_BYTES;
        let encoding: "br" | "gzip" | undefined;
        let body = entry.raw;
        if (compressible) {
            const ae = firstHeader(req, "accept-encoding");
            if (acceptsEncoding(ae, "br")) {
                if (!entry.br) {
                    entry.br = await brotliAsync(entry.raw, {
                        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
                    });
                    if (cacheable && this.#staticCache.get(cacheKey) === entry) {
                        this.#staticCacheBytes += entry.br.byteLength;
                        this.#evictStaticCache();
                    }
                }
                if (entry.br.byteLength < entry.raw.byteLength) {
                    encoding = "br";
                    body = entry.br;
                }
            } else if (acceptsEncoding(ae, "gzip")) {
                if (!entry.gzip) {
                    entry.gzip = await gzipAsync(entry.raw, { level: 6 });
                    if (cacheable && this.#staticCache.get(cacheKey) === entry) {
                        this.#staticCacheBytes += entry.gzip.byteLength;
                        this.#evictStaticCache();
                    }
                }
                if (entry.gzip.byteLength < entry.raw.byteLength) {
                    encoding = "gzip";
                    body = entry.gzip;
                }
            }
        }
        res.writeHead(200, {
            "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
            "content-length": body.byteLength,
            "cache-control": target.includes("/assets/")
                ? "public, max-age=31536000, immutable"
                : "no-cache",
            ...(compressible ? { vary: "Accept-Encoding" } : {}),
            ...(encoding ? { "content-encoding": encoding } : {}),
        });
        if (headOnly) res.end();
        else res.end(body);
        return true;
    }
    #listReplayable(
        eventLogId: string,
        seq: number,
        threadId?: string,
    ): C.StoredEventEnvelope[] | undefined {
        const r = this.#orch.store.listEventsAfter(eventLogId, seq, {
            limit: MAX_REPLAY_EVENTS + 1,
            ...compactObj({ threadId }),
        });
        if (!r.valid || r.events.length > MAX_REPLAY_EVENTS) return undefined;
        const evs = threadId ? r.events : r.events.filter(isShellEvent);
        return fitsBudget(evs) ? evs : undefined;
    }
    #tryReplay = (
        cursor: C.ReplayCursor | undefined,
        threadId?: string,
    ): C.StoredEventEnvelope[] | undefined =>
        cursor ? this.#listReplayable(cursor.eventLogId, cursor.seq, threadId) : undefined;
    #getCatchup = (eventLogId: string, seq: number, threadId?: string): C.StoredEventEnvelope[] =>
        this.#orch.store.latestSeq <= seq
            ? []
            : (this.#listReplayable(eventLogId, seq, threadId) ?? []);
    #attachWsClient(socket: WebSocket): void {
        const s: WsClientSession = {
            socket,
            alive: true,
            helloDone: false,
            subscribedShell: false,
            subscribedThreads: new Set(),
        };
        this.#clients.add(s);
        socket.on("pong", () => (s.alive = true));
        socket.on("message", (raw: RawData) => {
            s.alive = true;
            void this.#handleWsMessage(s, raw).catch((err) =>
                this.#sendWs(s, { type: "command_error", requestId: "protocol", ...errInfo(err) }),
            );
        });
        socket.on("close", () => this.#clients.delete(s));
        socket.on("error", () => this.#clients.delete(s));
    }
    async #attachTerminalClient(threadId: string, socket: WebSocket): Promise<void> {
        const s = { socket, alive: true };
        this.#terminalClients.add(s);
        socket.on("pong", () => (s.alive = true));
        socket.on("message", () => (s.alive = true));
        socket.on("close", () => this.#terminalClients.delete(s));
        socket.on("error", () => this.#terminalClients.delete(s));
        try {
            const { thread, workPath } = await this.#orch.resolveThreadLocalWorkPath(threadId);
            if (socket.readyState !== WebSocket.OPEN) {
                this.#terminalClients.delete(s);
                return;
            }
            this.#terminals.attachClient(threadId, thread.projectId, workPath, socket);
        } catch (err) {
            this.#terminalClients.delete(s);
            const info = errInfo(err);
            try {
                socket.close(
                    info.code === "thread.not_found" ? 4404 : 4400,
                    info.message.slice(0, 120),
                );
            } catch {
                /* ignore */
            }
        }
    }
    #reapDeadWsClients(): void {
        const reap = <T extends { socket: WebSocket; alive: boolean }>(
            set: Set<T>,
            drop: (c: T) => void,
        ): void => {
            for (const c of [...set]) {
                if (c.socket.readyState !== WebSocket.OPEN || !c.alive) {
                    if (!c.alive) {
                        try {
                            c.socket.terminate();
                        } catch {
                            /* ignore */
                        }
                    }
                    drop(c);
                    continue;
                }
                c.alive = false;
                try {
                    c.socket.ping();
                } catch {
                    drop(c);
                }
            }
        };
        reap(this.#clients, (c) => this.#clients.delete(c));
        reap(this.#rpcClients, (c) => c.close());
        reap(this.#terminalClients, (c) => this.#terminalClients.delete(c));
    }
    async #resolveShellSub(cursor?: C.ReplayCursor) {
        const replayed = this.#tryReplay(cursor);
        if (replayed) return { events: replayed };
        const snapshot = await this.#orch.getShellSnapshot();
        return { snapshot, events: this.#getCatchup(snapshot.eventLogId, snapshot.seq) };
    }
    async #resolveThreadSub(threadId: string, cursor?: C.ReplayCursor) {
        const replayed = this.#tryReplay(cursor, threadId);
        if (replayed) return { events: replayed };
        const snapshot = await this.#orch.getThreadDetail(threadId);
        return snapshot
            ? { snapshot, events: this.#getCatchup(snapshot.eventLogId, snapshot.seq, threadId) }
            : {};
    }
    async #handleWsMessage(s: WsClientSession, raw: RawData): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawToStr(raw));
        } catch {
            return this.#sendWs(s, {
                type: "command_error",
                requestId: "parse",
                code: "invalid_json",
                message: "WebSocket frame must contain valid JSON.",
            });
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") return;
        const msg = parsed as unknown as C.WsClientMessage;
        const reqHello = (reqId = "protocol"): boolean => {
            if (s.helloDone) return true;
            this.#sendWs(s, {
                type: "command_error",
                requestId: reqId,
                code: "protocol.hello_required",
                message: "Must send 'hello' before subscribing or sending commands.",
            });
            return false;
        };
        if (msg.type === "hello") {
            s.helloDone = true;
            return this.#sendWs(s, { type: "hello_ok", ...this.#helloPayload() });
        }
        if (msg.type === "ping")
            return this.#sendWs(s, {
                type: "pong",
                serverTs: Date.now(),
                ...compactObj({ ts: msg.ts }),
            });
        if (msg.type === "subscribe_shell" && reqHello()) {
            const sub = await this.#resolveShellSub(msg.cursor);
            if (sub.snapshot) this.#sendWs(s, { type: "shell_snapshot", snapshot: sub.snapshot });
            s.subscribedShell = true;
            if (sub.events?.length) this.#sendWsChunked(s, sub.events);
        } else if (msg.type === "subscribe_thread" && reqHello()) {
            const sub = await this.#resolveThreadSub(msg.threadId, msg.cursor);
            if (sub.snapshot) this.#sendWs(s, { type: "thread_snapshot", snapshot: sub.snapshot });
            if (sub.snapshot || sub.events) s.subscribedThreads.add(msg.threadId);
            if (sub.events?.length) this.#sendWsChunked(s, sub.events);
        } else if (msg.type === "unsubscribe_thread" && reqHello()) {
            s.subscribedThreads.delete(msg.threadId);
        } else if (msg.type === "command" && reqHello(msg.requestId)) {
            try {
                this.#sendWs(s, {
                    type: "command_ack",
                    requestId: msg.requestId,
                    result: await this.#orch.handleCommand(msg.command),
                });
            } catch (err) {
                this.#sendWs(s, {
                    type: "command_error",
                    requestId: msg.requestId,
                    ...errInfo(err),
                });
            }
        }
    }
    #attachRpcClient(socket: WebSocket): void {
        const channel = new WebServerChannel(socket as never);
        const endpoint = new Endpoint({ host: HARNESS_RPC_SERVER_HOST });
        const port = endpoint.bind(HARNESS_RPC_PORT);
        const rpc = new Rpc(port);
        const s: RpcClientSession = {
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
                if (s.closed) return;
                s.closed = true;
                this.#rpcClients.delete(s);
                for (const fn of [
                    () => s.eventSender?.close(),
                    () => s.rpc.close(),
                    () => s.port.close(),
                    () => s.endpoint.close(),
                    () => s.channel.close(),
                ]) {
                    try {
                        fn();
                    } catch {
                        /* ignore */
                    }
                }
            },
        };
        socket.on("pong", () => (s.alive = true));
        socket.on("message", () => (s.alive = true));
        const bindPeer = (ctx: RpcContext): void => {
            if (s.peerHost === ctx.peer.host && s.eventSender) return;
            s.eventSender?.close();
            s.peerHost = ctx.peer.host;
            s.eventSender = new Event(
                ctx.incoming
                    ? s.port.connectIncoming(
                          ctx.peer.host,
                          HARNESS_RPC_PORT,
                          s.port.local,
                          ctx.incoming,
                      )
                    : s.port.connect(ctx.peer.host, HARNESS_RPC_PORT),
            );
        };
        function rpcErr(code: string, message: string): never {
            throw Object.assign(new Error(message), { code });
        }
        const reqHello = (): void => {
            if (!s.helloDone)
                rpcErr(
                    "protocol.hello_required",
                    "Must complete 'hello' handshake before subscribing or sending commands.",
                );
        };
        const subReply = <T>(sub: { snapshot?: T; events?: C.StoredEventEnvelope[] }) =>
            sub.snapshot
                ? sub.events?.length
                    ? sub
                    : { snapshot: sub.snapshot }
                : { events: sub.events };
        rpc.handle("hello", (_p, ctx) => {
            bindPeer(ctx);
            s.helloDone = true;
            return this.#helloPayload();
        });
        rpc.handle("subscribeShell", async (payload, ctx) => {
            bindPeer(ctx);
            reqHello();
            const sub = await this.#resolveShellSub(
                isRecord(payload) ? parseCursor(payload.cursor) : undefined,
            );
            s.subscribedShell = true;
            return subReply(sub);
        });
        rpc.handle("subscribeThread", async (payload, ctx) => {
            bindPeer(ctx);
            reqHello();
            const tid =
                isRecord(payload) && typeof payload.threadId === "string"
                    ? payload.threadId
                    : undefined;
            if (!tid) rpcErr("invalid_request", "Missing threadId.");
            const sub = await this.#resolveThreadSub(
                tid,
                isRecord(payload) ? parseCursor(payload.cursor) : undefined,
            );
            if (!sub.snapshot && !sub.events) return {};
            s.subscribedThreads.add(tid);
            return subReply(sub);
        });
        rpc.handle("unsubscribeThread", (payload, ctx) => {
            bindPeer(ctx);
            reqHello();
            if (isRecord(payload) && typeof payload.threadId === "string")
                s.subscribedThreads.delete(payload.threadId);
            return { ok: true };
        });
        rpc.handle("command", async (payload, ctx) => {
            bindPeer(ctx);
            reqHello();
            if (
                !isRecord(payload) ||
                !isRecord(payload.command) ||
                typeof payload.command.type !== "string"
            )
                rpcErr("invalid_command", "Invalid command payload.");
            try {
                return {
                    result: await this.#orch.handleCommand(
                        payload.command as unknown as C.HarnessCommand,
                    ),
                };
            } catch (err) {
                const info = errInfo(err);
                rpcErr(info.code, info.message);
            }
        });
        rpc.handle("ping", (_p, ctx) => {
            bindPeer(ctx);
            return { ts: Date.now() };
        });
        this.#rpcClients.add(s);
        channel.onClose(() => s.close());
        void endpoint
            .accept(channel, {
                attached: (host) => {
                    if (s.peerHost === undefined) {
                        s.peerHost = host;
                        s.eventSender = new Event(s.port.connect(host, HARNESS_RPC_PORT));
                    }
                },
                detached: () => s.close(),
            })
            .catch(() => s.close());
    }
    #helloPayload = () => ({
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: DAEMON_SERVER_VERSION,
        eventLogId: this.#orch.store.eventLogId,
        latestSeq: this.#orch.store.latestSeq,
    });
    #matchesSub = (
        c: ClientSubscriptionState,
        isShell: boolean,
        threadId: string | undefined,
    ): boolean =>
        (isShell && c.subscribedShell) || Boolean(threadId && c.subscribedThreads.has(threadId));
    #broadcastEnvelope(env: C.StoredEventEnvelope): void {
        if (env.event.type !== "item.delta") {
            this.#flushDeltaQueue();
            return this.#dispatchBatch([env]);
        }
        const ev = env.event;
        const prev = this.#deltaQueue.at(-1);
        const pe = prev?.event.type === "item.delta" ? prev.event : undefined;
        const canMerge =
            pe &&
            prev!.threadId === env.threadId &&
            pe.itemId === ev.itemId &&
            pe.field === ev.field &&
            (ev.field === "text" || ev.field === "output") &&
            pe.delta !== undefined &&
            ev.delta !== undefined &&
            !pe.replace &&
            !ev.replace &&
            pe.status === ev.status &&
            pe.error === ev.error &&
            pe.streaming === ev.streaming &&
            pe.durationMs === ev.durationMs;
        if (canMerge)
            this.#deltaQueue[this.#deltaQueue.length - 1] = {
                ...env,
                event: { ...pe, delta: `${pe.delta}${ev.delta}` },
            };
        else this.#deltaQueue.push(env);
        if (!this.#deltaTimer) {
            this.#deltaTimer = setTimeout(() => this.#flushDeltaQueue(), DELTA_COALESCE_MS);
            this.#deltaTimer.unref?.();
        }
    }
    #flushDeltaQueue(): void {
        if (this.#deltaTimer) {
            clearTimeout(this.#deltaTimer);
            this.#deltaTimer = undefined;
        }
        if (!this.#deltaQueue.length) return;
        const batch = this.#deltaQueue;
        this.#deltaQueue = [];
        this.#dispatchBatch(batch);
    }
    #dispatchBatch(events: readonly C.StoredEventEnvelope[]): void {
        const filterFor = (sub: ClientSubscriptionState) =>
            events.filter((e) => this.#matchesSub(sub, isShellEvent(e), e.threadId));
        for (const c of this.#clients) {
            if (c.socket.readyState !== WebSocket.OPEN) continue;
            const matched = filterFor(c);
            if (matched.length) this.#sendWs(c, { type: "event_delta", events: matched });
        }
        for (const rc of this.#rpcClients) {
            if (rc.closed || rc.channel.closed || !rc.eventSender) continue;
            const matched = filterFor(rc);
            if (matched.length)
                void rc.eventSender.send("event_delta", { events: matched }).catch(() => undefined);
        }
    }
    #sendWsChunked(s: WsClientSession, events: readonly C.StoredEventEnvelope[]): void {
        let batch: C.StoredEventEnvelope[] = [];
        let bytes = 64;
        for (const e of events) {
            const eb = Buffer.byteLength(JSON.stringify(e), "utf8") + 2;
            if (batch.length && bytes + eb > WS_CHUNK_BYTES) {
                this.#sendWs(s, { type: "event_delta", events: batch });
                batch = [];
                bytes = 64;
            }
            batch.push(e);
            bytes += eb;
        }
        if (batch.length) this.#sendWs(s, { type: "event_delta", events: batch });
    }
    #sendWs(s: WsClientSession, msg: C.WsServerMessage): void {
        if (s.socket.readyState !== WebSocket.OPEN) return;
        try {
            s.socket.send(JSON.stringify(msg));
        } catch {
            /* ignore */
        }
    }
}
