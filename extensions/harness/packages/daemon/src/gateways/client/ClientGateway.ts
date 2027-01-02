import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, relative, resolve, sep } from "node:path";
import { Readable, type Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { gzipSync } from "node:zlib";

import { createAdaptorServer } from "@hono/node-server";
import {
    ControlOfflineError,
    type TerminalAttachment,
    type TerminalStreamMessage,
} from "@portable-devshell/harness-bridge-devshell";
import {
    HARNESS_PROTOCOL_VERSION,
    HARNESS_WS_SUBPROTOCOL,
    type ChangeEventEnvelope,
    type DaemonHealth,
    type JsonValue,
    type RpcRequestEnvelope,
    type RpcResponseEnvelope,
    type TransientFrame,
} from "@portable-devshell/harness-contracts";
import { openTerminalAttachment } from "@portable-devshell/shared";
import { Hono, type Context } from "hono";
import { WebSocket, WebSocketServer } from "ws";

import {
    parseRequestUrl,
    safeTokenEquals,
    truncateUtf8Bytes,
    type ChangeBus,
} from "../../base/index.js";
import { wrapWsSocket } from "../../domains/channel/PlatformAdapters.js";
import type { McpGateway } from "../mcp/McpGateway.js";
import { AttachmentStore } from "./Attachments.js";
import {
    DomainRouteRegistry,
    hasRequiredScope,
    RpcRouteError,
    toRpcErrorShape,
    type RpcScope,
} from "./DomainRouteRegistry.js";
import { registerClientRpcRoutes, type DaemonDomains } from "./RpcHandlers.js";
import {
    parseWsTicketPurpose,
    WS_PATH_PURPOSE,
    WsTicketStore,
    type WsTicketPurpose,
} from "./WsTicketStore.js";

type GatewayHonoEnv = { Variables: { authScope: RpcScope } };

export interface DrainResult {
    readonly ok: boolean;
    readonly draining: boolean;
    readonly drained: boolean;
    readonly activeTurnCount: number;
    readonly elapsedMs: number;
}

export interface ClientGatewayOptions {
    readonly host?: string;
    readonly port?: number;
    readonly token?: string;
    readonly scopedTokens?: ReadonlyMap<string, RpcScope> | Readonly<Record<string, RpcScope>>;
    readonly wsTicketTtlMs?: number;
    readonly webDistDir?: string;
    readonly attachmentsDir: string;
    readonly attachmentMaxBytes?: number;
    readonly attachmentGracePeriodMs?: number;
    readonly mcpGateway: McpGateway;
    readonly domains: DaemonDomains;
    readonly onDrain: (timeoutMs: number) => Promise<DrainResult>;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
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
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
};

const ACTIVE_ATTACHMENT_MIMES = new Set([
    "text/html",
    "image/svg+xml",
    "application/xhtml+xml",
    "text/javascript",
    "application/javascript",
    "text/xml",
    "application/xml",
    "text/ecmascript",
    "application/ecmascript",
]);

const DEFAULT_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const RPC_WS_TRANSIENT_DROP_BYTES = 512 * 1024;
const RPC_WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const TERMINAL_WS_HIGH_WATER_BYTES = 1024 * 1024;
const TERMINAL_WS_LOW_WATER_BYTES = 256 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const COMPRESSIBLE_STATIC_EXTS = new Set([
    ".js",
    ".mjs",
    ".css",
    ".html",
    ".svg",
    ".json",
    ".txt",
    ".map",
]);
const GZIP_MIN_BYTES = 1024;
const GZIP_CACHE_MAX_ENTRIES = 64;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SIGNAL_TO_PTY_BYTE: Readonly<Record<string, string>> = {
    SIGINT: "\x03",
    SIGQUIT: "\x1c",
    SIGTSTP: "\x1a",
    EOF: "\x04",
};
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isAllowedLocalOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
    if (!origin) return true;
    try {
        const parsed = new URL(origin);
        if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) return true;
        return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    } catch {
        return false;
    }
}

function readCallbackSecret(headers: Headers): string | undefined {
    const direct =
        headers.get("x-callback-secret")?.trim() || headers.get("x-webhook-secret")?.trim();
    if (direct) return direct;
    const auth = headers.get("authorization")?.trim();
    return auth?.toLowerCase().startsWith("bearer ")
        ? auth.slice(7).trim() || undefined
        : undefined;
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array> {
    const reader = req.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Attachment exceeds maximum size of ${maxBytes} bytes`);
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}

const normalizePrefix = (raw: string | string[] | null | undefined): string => {
    const s = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
    return !s || s === "/" ? "" : (s.startsWith("/") ? s : `/${s}`).replace(/\/+$/u, "");
};

const resolvedPath = (
    pathname: string,
    rawPrefix: string | string[] | null | undefined,
): string => {
    const prefix = normalizePrefix(rawPrefix);
    if (!prefix) return pathname;
    if (pathname === prefix) return "/";
    return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) || "/" : pathname;
};

function decodeWsData(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    return "";
}

function safeWsSend(ws: WebSocket, payload: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
        ws.send(payload);
    } catch {
        // ignore closed/errored socket
    }
}

function safeWsClose(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
    try {
        ws.close(code, truncateUtf8Bytes(reason, 120).text);
    } catch {
        try {
            ws.terminate();
        } catch {
            // ignore
        }
    }
}

function extractGatewayToken(
    headers: Headers | IncomingMessage["headers"],
    url: URL,
): string | undefined {
    const get = (name: string): string | undefined => {
        if (headers instanceof Headers) return headers.get(name) ?? undefined;
        const v = headers[name.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
    };
    const direct = get("x-devshell-gateway-token")?.trim();
    if (direct) return direct;
    const auth = get("authorization")?.trim();
    if (auth) {
        const bearer = /^Bearer\s+(.+)$/iu.exec(auth);
        if (bearer?.[1]) return bearer[1].trim();
        const basic = /^Basic\s+(.+)$/iu.exec(auth);
        if (basic?.[1]) {
            try {
                const decoded = Buffer.from(basic[1].trim(), "base64").toString("utf8");
                const idx = decoded.indexOf(":");
                if (idx !== -1) return decoded.slice(idx + 1);
            } catch {
                // ignore malformed basic auth
            }
        }
    }
    return url.searchParams.get("token")?.trim() || undefined;
}

const injectBaseHref = (html: string, prefix: string): string =>
    !prefix || /<base\s/iu.test(html)
        ? html
        : html.replace(
              /<head([^>]*)>/iu,
              `<head$1><base href="${prefix.replace(/"/gu, "&quot;")}/" />`,
          );

function acceptsGzip(header: string | null): boolean {
    if (!header) return false;
    for (const part of header.split(",")) {
        const [enc, ...params] = part.trim().toLowerCase().split(";");
        if (enc?.trim() !== "gzip") continue;
        for (const p of params) {
            const match = /^q\s*=\s*(.+)$/u.exec(p.trim());
            if (match) {
                const q = Number(match[1]);
                if (Number.isFinite(q) && q <= 0) return false;
            }
        }
        return true;
    }
    return false;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
    if (!header) return false;
    const norm = (tag: string) => tag.trim().replace(/^W\//u, "");
    const target = norm(etag);
    return header.split(",").some((part) => {
        const trimmed = part.trim();
        return trimmed === "*" || norm(trimmed) === target;
    });
}

const errJson = (
    c: Context<GatewayHonoEnv>,
    code: string,
    message: string,
    status: 400 | 401 | 403 | 404 | 413 | 415 | 503,
) => c.json({ error: { code, message } }, status);

async function readJsonBody<T extends Record<string, unknown>>(
    c: Context<GatewayHonoEnv>,
    fallback: T,
): Promise<T> {
    const parsed = await c.req.json<unknown>().catch(() => fallback);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as T)
        : fallback;
}

function serializeTerminalMessage(msg: TerminalStreamMessage): string {
    if (msg.kind === "closed" && msg.error instanceof Error) {
        return JSON.stringify({
            ...msg,
            error: {
                message: msg.error.message,
                ...("code" in msg.error ? { code: (msg.error as { code?: unknown }).code } : {}),
            },
        });
    }
    return JSON.stringify(msg);
}

function waitForWsDrain(ws: WebSocket, signal: AbortSignal): Promise<void> {
    if (
        signal.aborted ||
        ws.readyState !== WebSocket.OPEN ||
        ws.bufferedAmount < TERMINAL_WS_HIGH_WATER_BYTES
    ) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearInterval(timer);
            ws.off("close", finish);
            ws.off("error", finish);
            signal.removeEventListener("abort", finish);
            resolve();
        };
        const timer = setInterval(() => {
            if (
                signal.aborted ||
                ws.readyState !== WebSocket.OPEN ||
                ws.bufferedAmount <= TERMINAL_WS_LOW_WATER_BYTES
            ) {
                finish();
            }
        }, 15);
        timer.unref();
        ws.once("close", finish);
        ws.once("error", finish);
        signal.addEventListener("abort", finish, { once: true });
    });
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
    try {
        socket.write(
            `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${text}`,
        );
    } catch {
        // ignore
    }
    socket.destroy();
}

/**
 * Edge protocol gateway: WS `/rpc`, sidecar HTTP endpoints (`/api/attachments`, webhooks,
 * callbacks, `/mcp/bridge`), edge `WS /ws/terminal`, ops (`/api/health`, `/api/admin/drain`,
 * `/api/admin/reload-web-dist`), and static Web UI serving.
 */
export class ClientGateway {
    readonly routes = new DomainRouteRegistry();
    readonly attachments: AttachmentStore;
    readonly wsTickets: WsTicketStore;

    private readonly host: string;
    private readonly requestedPort: number;
    private readonly authEntries: readonly { readonly token: string; readonly scope: RpcScope }[];
    private readonly mcpGateway: McpGateway;
    private readonly domains: DaemonDomains;
    private readonly bus: ChangeBus;
    private readonly onDrain: (timeoutMs: number) => Promise<DrainResult>;

    private webDistDir?: string;
    private cachedIndexHtml?: string;
    private cachedIndexKey?: string;
    private readonly gzipCache = new Map<string, Buffer>();
    private draining = false;
    private closed = false;
    private httpServer?: HttpServer;
    private boundPort?: number;

    private readonly rpcWss: WebSocketServer;
    private readonly terminalWss: WebSocketServer;
    private readonly onebotWss: WebSocketServer;
    private readonly rpcClients = new Set<WebSocket>();
    private readonly terminalClients = new Set<WebSocket>();
    private readonly wsAlive = new WeakMap<WebSocket, boolean>();
    private readonly rpcScopeBySocket = new WeakMap<WebSocket, RpcScope>();
    private readonly inflightRpc = new Set<AbortController>();
    private readonly rpcAbortBySocket = new WeakMap<WebSocket, Set<AbortController>>();
    private readonly attachmentMaxBytes: number;
    private heartbeatTimer?: NodeJS.Timeout;
    private unsubChanges?: () => void;
    private unsubTransient?: () => void;

    constructor(options: ClientGatewayOptions) {
        this.host = options.host ?? "127.0.0.1";
        this.requestedPort = options.port ?? 4190;
        const rawPairs: [string, RpcScope][] = options.token ? [[options.token, "admin"]] : [];
        if (options.scopedTokens) {
            rawPairs.push(
                ...(options.scopedTokens instanceof Map
                    ? options.scopedTokens.entries()
                    : Object.entries(options.scopedTokens)),
            );
        }
        this.authEntries = rawPairs.flatMap(([rawTok, scope]) => {
            const token = rawTok.trim();
            return token ? [{ token, scope }] : [];
        });
        this.wsTickets = new WsTicketStore(
            options.wsTicketTtlMs !== undefined ? { ttlMs: options.wsTicketTtlMs } : undefined,
        );
        this.webDistDir = options.webDistDir ? resolve(options.webDistDir) : undefined;
        this.mcpGateway = options.mcpGateway;
        this.domains = options.domains;
        this.bus = options.domains.bus;
        this.onDrain = options.onDrain;
        this.attachmentMaxBytes = options.attachmentMaxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES;
        this.attachments = new AttachmentStore({
            dir: options.attachmentsDir,
            ...(options.attachmentMaxBytes !== undefined
                ? { maxBytes: options.attachmentMaxBytes }
                : {}),
            ...(options.attachmentGracePeriodMs !== undefined
                ? { gracePeriodMs: options.attachmentGracePeriodMs }
                : {}),
        });
        registerClientRpcRoutes(this.routes, this.domains);

        this.rpcWss = new WebSocketServer({
            noServer: true,
            maxPayload: MAX_WS_PAYLOAD_BYTES,
            handleProtocols: (protocols: Set<string>) =>
                protocols.has(HARNESS_WS_SUBPROTOCOL) ? HARNESS_WS_SUBPROTOCOL : false,
        });
        this.terminalWss = new WebSocketServer({
            noServer: true,
            maxPayload: MAX_WS_PAYLOAD_BYTES,
        });
        this.onebotWss = new WebSocketServer({
            noServer: true,
            maxPayload: MAX_WS_PAYLOAD_BYTES,
        });
    }

    isDraining = (): boolean => this.draining;
    getPort = (): number | undefined => this.boundPort;
    getBaseUrl = (): string => `http://${this.host}:${this.boundPort ?? this.requestedPort}`;
    getWebDistDir = (): string | undefined => this.webDistDir;

    setDraining(draining: boolean): void {
        this.draining = draining;
        this.routes.setDraining(draining);
    }

    reloadWebDist(): { readonly webDistDir?: string; readonly exists: boolean } {
        this.cachedIndexHtml = undefined;
        this.cachedIndexKey = undefined;
        this.gzipCache.clear();
        return {
            ...(this.webDistDir ? { webDistDir: this.webDistDir } : {}),
            exists: Boolean(this.webDistDir && existsSync(this.webDistDir)),
        };
    }

    getHealth(): DaemonHealth {
        return {
            ok: !this.draining && !this.closed,
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            revision: this.bus.getRevision(),
            draining: this.draining,
            activeTurnCount: this.domains.sessions.liveRegistry.getActiveTurnCount(),
            controlConnected: this.domains.workspace.pool.isConnected(),
        };
    }

    async start(): Promise<{ readonly host: string; readonly port: number }> {
        if (this.httpServer) return { host: this.host, port: this.boundPort ?? this.requestedPort };
        const app = this.buildHonoApp();
        const server = createAdaptorServer({ fetch: app.fetch }) as HttpServer;

        // Route `/mcp/bridge` directly to `McpGateway.handleNodeRequest` for zero-buffer SSE,
        // and strip `x-forwarded-prefix` from `req.url` before Hono routing so reverse-proxied
        // requests (e.g. `/web/extensions/harness/api/health`) match Hono routes cleanly.
        const honoListeners = server.listeners("request").slice();
        server.removeAllListeners("request");
        server.on("request", (req: IncomingMessage, res: ServerResponse) => {
            const url = parseRequestUrl(req.url, req.headers.host);
            if (!url) {
                res.statusCode = 400;
                res.end("Invalid request URL");
                return;
            }
            const path = resolvedPath(url.pathname, req.headers["x-forwarded-prefix"]);
            if (path !== url.pathname) {
                req.url = `${path}${url.search}`;
            }
            if (path === "/mcp/bridge" || path.startsWith("/mcp/bridge/")) {
                void this.mcpGateway.handleNodeRequest(req, res).catch(() => {
                    if (!res.headersSent) res.statusCode = 500;
                    if (!res.writableEnded) res.end();
                });
                return;
            }
            for (const fn of honoListeners) {
                (fn as (r: IncomingMessage, s: ServerResponse) => void).call(server, req, res);
            }
        });
        server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));

        this.unsubChanges = this.bus.subscribeChanges((ev) => this.broadcastRpc(ev));
        this.unsubTransient = this.bus.subscribeTransient((fr) => this.broadcastRpc(fr));
        this.heartbeatTimer = setInterval(
            () => this.sweepDeadWebSockets(),
            WS_HEARTBEAT_INTERVAL_MS,
        );
        this.heartbeatTimer.unref();

        await new Promise<void>((res, rej) => {
            const onErr = (err: Error) => {
                server.off("listening", onOk);
                rej(err);
            };
            const onOk = () => {
                server.off("error", onErr);
                res();
            };
            server.once("error", onErr);
            server.once("listening", onOk);
            server.listen(this.requestedPort, this.host);
        });

        this.httpServer = server;
        this.boundPort = (server.address() as AddressInfo).port;
        return { host: this.host, port: this.boundPort };
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.setDraining(true);
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
        this.unsubChanges?.();
        this.unsubChanges = undefined;
        this.unsubTransient?.();
        this.unsubTransient = undefined;
        for (const c of this.inflightRpc) c.abort();
        this.inflightRpc.clear();
        for (const ws of [...this.rpcClients, ...this.terminalClients]) {
            safeWsClose(ws, 1001, "daemon shutting down");
        }
        this.rpcClients.clear();
        this.terminalClients.clear();
        this.wsTickets.clear();
        this.gzipCache.clear();
        this.rpcWss.close();
        this.terminalWss.close();
        this.onebotWss.close();
        const server = this.httpServer;
        this.httpServer = undefined;
        if (server) {
            await new Promise<void>((done) => {
                server.close(() => done());
                server.closeIdleConnections?.();
                server.closeAllConnections?.();
            });
        }
    }

    private hasAuth(): boolean {
        return this.authEntries.length > 0;
    }

    private resolveTokenScope(provided: string | undefined): RpcScope | undefined {
        if (!provided) return undefined;
        let matched: RpcScope | undefined;
        for (const entry of this.authEntries) {
            if (safeTokenEquals(entry.token, provided)) {
                if (!matched || hasRequiredScope(entry.scope, matched)) matched = entry.scope;
            }
        }
        return matched;
    }

    // ─── Hono HTTP Routes ────────────────────────────────────────────────────

    private buildHonoApp(): Hono<GatewayHonoEnv> {
        const app = new Hono<GatewayHonoEnv>();

        const requireScope = (c: Context<GatewayHonoEnv>, required: RpcScope) => {
            const actual = c.get("authScope");
            if (!actual) return errJson(c, "auth.unauthorized", "Unauthorized", 401);
            if (!hasRequiredScope(actual, required)) {
                return errJson(
                    c,
                    "auth.forbidden",
                    `Forbidden: insufficient scope "${actual}" (requires "${required}")`,
                    403,
                );
            }
            return undefined;
        };

        app.use("*", async (c, next) => {
            const url = new URL(c.req.url);
            const path = resolvedPath(url.pathname, c.req.header("x-forwarded-prefix"));
            const isPublicHook =
                path.startsWith("/api/webhooks/") || path.startsWith("/api/callbacks/");
            const isPublicWebShell =
                (c.req.method === "GET" || c.req.method === "HEAD") &&
                !path.startsWith("/api/") &&
                !path.startsWith("/ws/") &&
                path !== "/rpc";
            if (this.hasAuth()) {
                if (isPublicHook || isPublicWebShell) return next();
                const scope = this.resolveTokenScope(extractGatewayToken(c.req.raw.headers, url));
                if (!scope) {
                    return errJson(c, "auth.unauthorized", "Unauthorized", 401);
                }
                c.set("authScope", scope);
                return next();
            }
            // Tokenless local mode: harden all mutating endpoints against cross-origin CSRF
            if (!isPublicHook && MUTATING_METHODS.has(c.req.method.toUpperCase())) {
                if (!isAllowedLocalOrigin(c.req.header("origin"), c.req.header("host"))) {
                    return errJson(c, "auth.forbidden_origin", "Forbidden origin", 403);
                }
                if (path !== "/api/attachments") {
                    const ct = (c.req.header("content-type") ?? "")
                        .split(";")[0]!
                        .trim()
                        .toLowerCase();
                    if (ct !== "application/json") {
                        return errJson(
                            c,
                            "http.unsupported_media_type",
                            "Content-Type must be application/json",
                            415,
                        );
                    }
                }
            }
            c.set("authScope", "admin");
            return next();
        });

        app.get("/api/health", (c) => c.json(this.getHealth(), 200));

        app.post("/api/auth/ws-ticket", async (c) => {
            const scope = c.get("authScope");
            if (!scope) return errJson(c, "auth.unauthorized", "Unauthorized", 401);
            const body = await readJsonBody<{ purpose?: unknown }>(c, {});
            let purpose: WsTicketPurpose | undefined;
            if (body.purpose !== undefined) {
                purpose = parseWsTicketPurpose(body.purpose);
                if (!purpose) {
                    return errJson(c, "auth.invalid_purpose", "Invalid WS ticket purpose", 400);
                }
            }
            c.header("cache-control", "no-store");
            return c.json(this.wsTickets.issue(scope, purpose), 200);
        });

        app.post("/api/admin/drain", async (c) => {
            const denied = requireScope(c, "admin");
            if (denied) return denied;
            const body = await readJsonBody<{ timeoutMs?: unknown }>(c, {});
            const timeoutMs =
                typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
                    ? Math.max(0, Math.trunc(body.timeoutMs))
                    : 30_000;
            return c.json(await this.onDrain(timeoutMs), 200);
        });

        app.post("/api/admin/reload-web-dist", (c) => {
            const denied = requireScope(c, "admin");
            if (denied) return denied;
            // Never allow request body to override configured webDistDir
            return c.json({ ok: true, ...this.reloadWebDist() }, 200);
        });

        app.post("/api/attachments", async (c) => {
            const denied = requireScope(c, "operate");
            if (denied) return denied;
            if (this.draining) return errJson(c, "daemon.draining", "Daemon is draining", 503);
            try {
                const ct = c.req.header("content-type") ?? "";
                const cl = Number(c.req.header("content-length"));
                const maxAllowed = ct.includes("multipart/form-data")
                    ? this.attachmentMaxBytes + 65_536
                    : this.attachmentMaxBytes;
                if (Number.isFinite(cl) && cl > maxAllowed) {
                    return errJson(
                        c,
                        "attachments.upload_failed",
                        `Attachment exceeds maximum size of ${this.attachmentMaxBytes} bytes`,
                        413,
                    );
                }
                let name = c.req.header("x-filename")?.trim() || "attachment.bin";
                let mimeType = ct.split(";")[0]?.trim() || "application/octet-stream";
                let data: Uint8Array;
                if (ct.includes("multipart/form-data")) {
                    const file = (await c.req.formData()).get("file");
                    if (!(file instanceof Blob)) {
                        return errJson(c, "attachments.missing_file", "Field 'file' required", 400);
                    }
                    if (file.size > this.attachmentMaxBytes) {
                        return errJson(
                            c,
                            "attachments.upload_failed",
                            `Attachment exceeds maximum size of ${this.attachmentMaxBytes} bytes`,
                            413,
                        );
                    }
                    const named = file as Blob & { readonly name?: string };
                    if (typeof named.name === "string" && named.name.trim()) name = named.name;
                    mimeType = file.type || "application/octet-stream";
                    data = new Uint8Array(await file.arrayBuffer());
                } else {
                    data = await readBoundedBody(c.req.raw, this.attachmentMaxBytes);
                }
                return c.json(await this.attachments.save({ name, mimeType, data }), 201);
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                return errJson(
                    c,
                    "attachments.upload_failed",
                    msg,
                    msg.includes("maximum size") ? 413 : 400,
                );
            }
        });

        app.get("/api/attachments/:id", async (c) => {
            const denied = requireScope(c, "read");
            if (denied) return denied;
            const found = await this.attachments.get(c.req.param("id"));
            if (!found) return errJson(c, "attachments.not_found", "Not found", 404);
            const baseMime = found.meta.mimeType.split(";")[0]!.trim().toLowerCase();
            const isActive = ACTIVE_ATTACHMENT_MIMES.has(baseMime) || baseMime.endsWith("+xml");
            const body = Readable.toWeb(createReadStream(found.filePath)) as ReadableStream;
            return new Response(body, {
                status: 200,
                headers: {
                    "content-type": found.meta.mimeType,
                    "content-length": String(found.meta.size),
                    "content-disposition": `${isActive ? "attachment" : "inline"}; filename="${found.meta.name}"`,
                    "cache-control": "private, max-age=86400",
                    "x-content-type-options": "nosniff",
                    "content-security-policy": "sandbox",
                },
            });
        });

        app.post("/api/webhooks/:channelId", async (c) => {
            if (this.draining) return c.json({ ok: false, error: "daemon.draining" }, 503);
            const rawBody = Buffer.from(await c.req.arrayBuffer());
            if (rawBody.byteLength > 5 * 1024 * 1024) {
                return c.json({ ok: false, error: "Webhook payload too large" }, 413);
            }
            const rawText = rawBody.toString("utf8");
            let body: unknown = {};
            try {
                body = rawText.trim() ? JSON.parse(rawText) : {};
            } catch {
                return c.json({ ok: false, error: "Invalid JSON webhook body" }, 400);
            }
            const headers: Record<string, string> = {};
            c.req.raw.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
            const res = await this.domains.channels.handleWebhook(
                c.req.param("channelId"),
                body,
                headers,
                rawBody,
            );
            return c.json(res, res.status as 200 | 202 | 400 | 401 | 403 | 404 | 409 | 429 | 503);
        });

        app.post("/api/callbacks/:callbackId", async (c) => {
            if (this.draining) return c.json({ ok: false, error: "daemon.draining" }, 503);
            let payload: JsonValue | undefined;
            try {
                const raw = await c.req.text();
                if (raw.trim()) payload = JSON.parse(raw) as JsonValue;
            } catch {
                return c.json({ ok: false, error: "Invalid JSON callback body" }, 400);
            }
            const secret = readCallbackSecret(c.req.raw.headers);
            const res = this.domains.automation.handleCallback(
                c.req.param("callbackId") ?? "",
                payload,
                secret ? { secret } : undefined,
            );
            return c.json(res, res.status as 200 | 202 | 400 | 401 | 404 | 409 | 503);
        });

        app.get("*", (c) => this.serveWebStatic(c.req.raw));
        return app;
    }

    private async serveWebStatic(req: Request): Promise<Response> {
        const prefix = normalizePrefix(req.headers.get("x-forwarded-prefix"));
        const relPath = resolvedPath(new URL(req.url).pathname, prefix);
        if (
            relPath.startsWith("/api/") ||
            relPath === "/rpc" ||
            relPath.startsWith("/ws/") ||
            relPath.startsWith("/mcp/")
        ) {
            return new Response(
                JSON.stringify({ error: { code: "http.not_found", message: "Not found" } }),
                { status: 404, headers: { "content-type": "application/json" } },
            );
        }
        if (!this.webDistDir || !existsSync(this.webDistDir)) {
            return new Response(
                JSON.stringify({
                    error: { code: "web_dist.missing", message: "Web UI bundle not found" },
                }),
                { status: 404, headers: { "content-type": "application/json" } },
            );
        }

        const rootDir = resolve(this.webDistDir);
        const trimmed = relPath.replace(/^\/+/u, "");
        if (trimmed) {
            const candidate = resolve(rootDir, trimmed);
            const rel = relative(rootDir, candidate);
            if (!rel.startsWith("..") && !rel.startsWith(sep)) {
                const info = await stat(candidate).catch(() => undefined);
                if (info?.isFile()) {
                    const ext = extname(candidate).toLowerCase();
                    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
                    const cacheControl =
                        ext !== ".html" && trimmed.startsWith("assets/")
                            ? "public, max-age=31536000, immutable"
                            : "no-cache";
                    const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
                    if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
                        return new Response(null, {
                            status: 304,
                            headers: {
                                etag,
                                "cache-control": cacheControl,
                                ...(COMPRESSIBLE_STATIC_EXTS.has(ext)
                                    ? { vary: "Accept-Encoding" }
                                    : {}),
                            },
                        });
                    }
                    const buf = await readFile(candidate);
                    const rawBuf =
                        ext === ".html" && prefix
                            ? Buffer.from(injectBaseHref(buf.toString("utf8"), prefix), "utf8")
                            : buf;
                    const cacheKey = `${candidate}:${info.mtimeMs}:${info.size}${ext === ".html" && prefix ? `:${prefix}` : ""}`;
                    return this.buildStaticResponse(req, rawBuf, {
                        cacheKey,
                        ext,
                        mime,
                        cacheControl,
                        etag,
                    });
                }
            }
        }

        try {
            const indexPath = join(rootDir, "index.html");
            if (this.cachedIndexHtml === undefined) {
                const [html, info] = await Promise.all([
                    readFile(indexPath, "utf8"),
                    stat(indexPath),
                ]);
                this.cachedIndexHtml = html;
                this.cachedIndexKey = `${indexPath}:${info.mtimeMs}:${info.size}`;
            }
            const rawBuf = Buffer.from(injectBaseHref(this.cachedIndexHtml, prefix), "utf8");
            return this.buildStaticResponse(req, rawBuf, {
                cacheKey: `${this.cachedIndexKey ?? indexPath}:${prefix}`,
                ext: ".html",
                mime: "text/html; charset=utf-8",
                cacheControl: "no-cache",
            });
        } catch {
            return new Response("index.html not found", { status: 404 });
        }
    }

    private getGzippedStatic(cacheKey: string, raw: Buffer): Buffer {
        const hit = this.gzipCache.get(cacheKey);
        if (hit) {
            this.gzipCache.delete(cacheKey);
            this.gzipCache.set(cacheKey, hit);
            return hit;
        }
        const compressed = gzipSync(raw);
        if (this.gzipCache.size >= GZIP_CACHE_MAX_ENTRIES) {
            const oldest = this.gzipCache.keys().next().value;
            if (oldest !== undefined) this.gzipCache.delete(oldest);
        }
        this.gzipCache.set(cacheKey, compressed);
        return compressed;
    }

    private buildStaticResponse(
        req: Request,
        rawBuf: Buffer,
        opts: {
            readonly cacheKey: string;
            readonly ext: string;
            readonly mime: string;
            readonly cacheControl: string;
            readonly etag?: string;
        },
    ): Response {
        const compressible = COMPRESSIBLE_STATIC_EXTS.has(opts.ext);
        const useGzip =
            compressible &&
            rawBuf.byteLength >= GZIP_MIN_BYTES &&
            acceptsGzip(req.headers.get("accept-encoding"));
        const body = useGzip ? this.getGzippedStatic(opts.cacheKey, rawBuf) : rawBuf;
        const headers: Record<string, string> = {
            "content-type": opts.mime,
            "content-length": String(body.byteLength),
            "cache-control": opts.cacheControl,
            ...(opts.etag ? { etag: opts.etag } : {}),
            ...(compressible ? { vary: "Accept-Encoding" } : {}),
            ...(useGzip ? { "content-encoding": "gzip" } : {}),
        };
        return new Response(req.method === "HEAD" ? null : new Uint8Array(body), {
            status: 200,
            headers,
        });
    }

    // ─── WebSocket Upgrades (`/rpc` & `/ws/terminal`) ────────────────────────

    private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
        if (this.closed) return rejectUpgrade(socket, 503, "Service Unavailable");
        const url = parseRequestUrl(req.url, req.headers.host);
        if (!url) return rejectUpgrade(socket, 400, "Invalid request URL");
        const path = resolvedPath(url.pathname, req.headers["x-forwarded-prefix"]);
        if (path.startsWith("/api/ws/onebot/")) {
            if (this.draining) return rejectUpgrade(socket, 503, "Service Unavailable");
            let botId: string;
            try {
                botId = decodeURIComponent(path.slice("/api/ws/onebot/".length));
            } catch {
                return rejectUpgrade(socket, 400, "Invalid OneBot botId");
            }
            if (!botId || botId.includes("/")) {
                return rejectUpgrade(socket, 400, "Invalid OneBot botId");
            }
            const headers: Record<string, string | undefined> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
            }
            const check = this.domains.channels.validateOneBotReverseWs(botId, headers);
            if (!check.ok) {
                return rejectUpgrade(socket, check.status, check.reason ?? "Unauthorized");
            }
            this.onebotWss.handleUpgrade(req, socket, head, (ws) => {
                this.domains.channels.attachOneBotReverseWs(botId, wrapWsSocket(ws), check.selfId);
            });
            return;
        }
        const purpose = WS_PATH_PURPOSE[path];
        const rawTicket = url.searchParams.get("ticket")?.trim() || undefined;
        if (!this.hasAuth() && !isAllowedLocalOrigin(req.headers.origin, req.headers.host)) {
            return rejectUpgrade(socket, 403, "Forbidden origin");
        }
        let authScope: RpcScope;
        if (rawTicket) {
            if (!purpose) return rejectUpgrade(socket, 404, "Not Found");
            const consumed = this.wsTickets.consume(rawTicket, purpose);
            if (!consumed) return rejectUpgrade(socket, 401, "Unauthorized");
            authScope = consumed.scope;
        } else if (this.hasAuth()) {
            const scope = this.resolveTokenScope(extractGatewayToken(req.headers, url));
            if (!scope) return rejectUpgrade(socket, 401, "Unauthorized");
            authScope = scope;
        } else {
            authScope = "admin";
        }
        if (path === "/rpc") {
            this.rpcWss.handleUpgrade(req, socket, head, (ws) =>
                this.attachRpcSocket(ws, authScope),
            );
        } else if (path === "/ws/terminal") {
            if (!hasRequiredScope(authScope, "operate")) {
                return rejectUpgrade(socket, 403, "Forbidden");
            }
            this.terminalWss.handleUpgrade(req, socket, head, (ws) => {
                void this.attachTerminalSocket(ws, url);
            });
        } else if (path === "/ws/auth-terminal") {
            if (!hasRequiredScope(authScope, "admin")) {
                return rejectUpgrade(socket, 403, "Forbidden");
            }
            this.terminalWss.handleUpgrade(req, socket, head, (ws) => {
                this.attachAuthTerminalSocket(ws, url);
            });
        } else {
            rejectUpgrade(socket, 404, "Not Found");
        }
    }

    private attachAuthTerminalSocket(ws: WebSocket, url: URL): void {
        const flowId = url.searchParams.get("flowId")?.trim();
        if (!flowId) {
            safeWsClose(ws, 1008, "flowId is required");
            return;
        }
        const session = this.domains.providers.getAuthTerminalSession(flowId);
        if (!session) {
            safeWsClose(ws, 1008, "Auth terminal session not found");
            return;
        }
        this.terminalClients.add(ws);
        this.trackHeartbeat(ws);
        const decoder = new StringDecoder("utf8");
        const detach = session.attach({
            onData: (chunk) => {
                const text = decoder.write(chunk);
                if (text) safeWsSend(ws, JSON.stringify({ type: "data", data: text }));
            },
            onExit: (code) => {
                const tail = decoder.end();
                if (tail) safeWsSend(ws, JSON.stringify({ type: "data", data: tail }));
                safeWsSend(ws, JSON.stringify({ type: "exit", code }));
                safeWsClose(ws, 1000, "auth terminal exited");
            },
        });
        const cleanup = () => {
            this.terminalClients.delete(ws);
            detach();
        };
        ws.on("close", cleanup);
        ws.on("error", cleanup);
        ws.on("message", (raw) => {
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(decodeWsData(raw)) as Record<string, unknown>;
            } catch {
                return;
            }
            if (msg.type === "input" && typeof msg.data === "string") {
                session.write(msg.data);
            } else if (
                msg.type === "resize" &&
                typeof msg.cols === "number" &&
                typeof msg.rows === "number"
            ) {
                session.resize(msg.cols, msg.rows);
            }
        });
    }

    private trackHeartbeat(ws: WebSocket): void {
        this.wsAlive.set(ws, true);
        ws.on("pong", () => {
            this.wsAlive.set(ws, true);
        });
    }

    private sweepDeadWebSockets(): void {
        for (const ws of [...this.rpcClients, ...this.terminalClients]) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            if (this.wsAlive.get(ws) === false) {
                try {
                    ws.terminate();
                } catch {
                    // ignore
                }
                continue;
            }
            this.wsAlive.set(ws, false);
            try {
                ws.ping();
            } catch {
                // ignore
            }
        }
    }
    private attachRpcSocket(ws: WebSocket, scope: RpcScope): void {
        this.rpcClients.add(ws);
        this.rpcScopeBySocket.set(ws, scope);
        this.trackHeartbeat(ws);
        const inflight = new Set<AbortController>();
        this.rpcAbortBySocket.set(ws, inflight);
        ws.on("close", () => {
            this.rpcClients.delete(ws);
            for (const ctrl of inflight) ctrl.abort();
            inflight.clear();
        });
        ws.on("error", () => this.rpcClients.delete(ws));
        ws.on("message", (raw) => void this.handleRpcMessage(ws, raw));
    }

    private async handleRpcMessage(ws: WebSocket, raw: unknown): Promise<void> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(decodeWsData(raw));
        } catch {
            return;
        }
        if (
            typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed) ||
            (parsed as { type?: unknown }).type !== "req"
        ) {
            return;
        }
        const env = parsed as RpcRequestEnvelope;
        if (typeof env.id !== "string" || typeof env.method !== "string") return;

        const ctrl = new AbortController();
        this.inflightRpc.add(ctrl);
        const socketInflight = this.rpcAbortBySocket.get(ws);
        socketInflight?.add(ctrl);

        let response: RpcResponseEnvelope;
        try {
            const scope = this.rpcScopeBySocket.get(ws) ?? "read";
            const result = await this.routes.dispatch(env.method, env.params, {
                signal: ctrl.signal,
                requestId: env.id,
                scope,
            });
            response = {
                type: "res",
                id: env.id,
                ok: true,
                ...(result !== undefined ? { result } : {}),
            };
        } catch (error) {
            response = { type: "res", id: env.id, ok: false, error: toRpcErrorShape(error).error };
        } finally {
            socketInflight?.delete(ctrl);
            this.inflightRpc.delete(ctrl);
        }
        safeWsSend(ws, JSON.stringify(response));
    }

    private broadcastRpc(envelope: ChangeEventEnvelope | TransientFrame): void {
        if (this.rpcClients.size === 0) return;
        const isDroppableTransient =
            envelope.type === "transient" &&
            (envelope.kind === "item.delta" || envelope.kind === "usage.updated");
        let payload: string | undefined;
        for (const ws of this.rpcClients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            const buffered = ws.bufferedAmount;
            if (buffered > RPC_WS_MAX_BUFFERED_BYTES) {
                this.rpcClients.delete(ws);
                safeWsClose(ws, 1008, "slow consumer");
                continue;
            }
            if (isDroppableTransient && buffered > RPC_WS_TRANSIENT_DROP_BYTES) {
                continue;
            }
            payload ??= JSON.stringify(envelope);
            safeWsSend(ws, payload);
        }
    }

    private async attachTerminalSocket(ws: WebSocket, url: URL): Promise<void> {
        this.terminalClients.add(ws);
        this.trackHeartbeat(ws);
        const abort = new AbortController();
        let attachment: TerminalAttachment | undefined;
        let closed = false;
        const cleanup = () => {
            closed = true;
            this.terminalClients.delete(ws);
            abort.abort();
            try {
                attachment?.close();
            } catch {
                // ignore
            }
        };
        ws.on("close", cleanup);
        ws.on("error", cleanup);

        try {
            const tid = url.searchParams.get("threadId")?.trim() || undefined;
            const sid = url.searchParams.get("sessionId")?.trim() || undefined;
            let instance = url.searchParams.get("instance")?.trim() || undefined;
            let workspacePath =
                url.searchParams.get("workspace")?.trim() ||
                url.searchParams.get("cwd")?.trim() ||
                undefined;
            if (tid) {
                const thread = this.domains.sessions.getThread(tid);
                const session = thread
                    ? this.domains.sessions.getSession(thread.sessionId)
                    : undefined;
                const project = session ? this.domains.projects.get(session.projectId) : undefined;
                instance ??= project?.instance;
                workspacePath ??= thread?.workspaceOverride?.path ?? project?.path;
            } else if (sid) {
                const session = this.domains.sessions.getSession(sid);
                const project = session ? this.domains.projects.get(session.projectId) : undefined;
                const active = session?.activeThreadId
                    ? this.domains.sessions.getThread(session.activeThreadId)
                    : undefined;
                instance ??= project?.instance;
                workspacePath ??= active?.workspaceOverride?.path ?? project?.path;
            }
            const transport = await this.domains.workspace.openTerminalTransport(
                instance ?? "local",
                abort.signal,
            );
            if (closed) return;

            let terminalId = url.searchParams.get("terminalId")?.trim() || undefined;
            const rawGen = Number(url.searchParams.get("generation"));
            let generation = Number.isSafeInteger(rawGen) ? rawGen : 0;
            let version = 0;
            let openedHere = false;
            if (!terminalId) {
                const openInput = {
                    workspace: workspacePath ?? process.cwd(),
                    cols: Math.max(20, Number(url.searchParams.get("cols")) || 120),
                    rows: Math.max(5, Number(url.searchParams.get("rows")) || 32),
                };
                openedHere = true;
                attachment = await openTerminalAttachment(transport, openInput);
            } else {
                attachment = await transport.attach({
                    terminalId,
                    generation,
                    fromSeq: Math.max(0, Number(url.searchParams.get("fromSeq")) || 0),
                });
            }
            const firstMsg = await attachment.next();
            if (firstMsg.kind === "seed" || firstMsg.kind === "controlChanged") {
                terminalId = firstMsg.session.terminalId;
                generation = firstMsg.session.generation;
                version = firstMsg.session.version;
            }
            if (closed) {
                attachment.close();
                if (openedHere && terminalId) {
                    await transport.kill({ terminalId, generation, version }).catch(() => {});
                }
                return;
            }

            let clientSeq = 0;
            ws.on("message", (raw) => {
                if (!attachment || !terminalId) return;
                let msg: Record<string, unknown>;
                try {
                    msg = JSON.parse(decodeWsData(raw)) as Record<string, unknown>;
                } catch {
                    return;
                }
                const kind = String(msg.type ?? msg.kind ?? "");
                const hasExplicitSeq =
                    typeof msg.clientSeq === "number" && Number.isSafeInteger(msg.clientSeq);
                const seq = hasExplicitSeq ? (msg.clientSeq as number) : ++clientSeq;
                const sendOpts = hasExplicitSeq ? undefined : { noReply: true };
                const id = { terminalId, generation, version };
                if ((kind === "input" || kind === "data") && typeof msg.data === "string") {
                    void attachment
                        .sendInput(msg.data, { ...id, clientSeq: seq }, sendOpts)
                        .catch(() => {});
                } else if (kind === "signal" && typeof msg.signal === "string") {
                    const byte = SIGNAL_TO_PTY_BYTE[msg.signal.trim().toUpperCase()];
                    if (byte) {
                        void attachment
                            .sendInput(byte, { ...id, clientSeq: seq }, sendOpts)
                            .catch(() => {});
                    }
                } else if (
                    kind === "resize" &&
                    typeof msg.cols === "number" &&
                    typeof msg.rows === "number"
                ) {
                    void attachment
                        .sendResize(msg.cols, msg.rows, { ...id, clientSeq: seq }, sendOpts)
                        .catch(() => {});
                } else if (kind === "ack" && typeof msg.throughSeq === "number") {
                    void attachment.ack(id, msg.throughSeq).catch(() => {});
                } else if (kind === "control" && typeof msg.takeover === "boolean") {
                    void attachment
                        .sendControl?.(msg.takeover, { ...id, clientSeq: seq })
                        .catch(() => {});
                }
            });

            safeWsSend(ws, serializeTerminalMessage(firstMsg));
            if (firstMsg.kind === "closed" || firstMsg.kind === "exit") {
                safeWsClose(ws, 1000, "terminal ended");
                return;
            }
            while (!closed && ws.readyState === WebSocket.OPEN) {
                if (ws.bufferedAmount >= TERMINAL_WS_HIGH_WATER_BYTES) {
                    await waitForWsDrain(ws, abort.signal);
                    if (closed || ws.readyState !== WebSocket.OPEN) break;
                }
                const msg = await attachment.next();
                if (closed || ws.readyState !== WebSocket.OPEN) break;
                if (msg.kind === "seed" || msg.kind === "controlChanged") {
                    terminalId = msg.session.terminalId;
                    generation = msg.session.generation;
                    version = msg.session.version;
                }
                safeWsSend(ws, serializeTerminalMessage(msg));
                if (msg.kind === "closed" || msg.kind === "exit") break;
            }
            safeWsClose(ws, 1000, "terminal ended");
        } catch (error) {
            const code =
                error instanceof ControlOfflineError
                    ? "control.offline"
                    : error instanceof RpcRouteError
                      ? error.code
                      : "terminal.unavailable";
            const message =
                error instanceof Error ? error.message : "DevShell terminal unavailable";
            safeWsSend(ws, JSON.stringify({ kind: "error", code, message }));
            safeWsSend(ws, JSON.stringify({ kind: "closed", error: { code, message } }));
            safeWsClose(ws, 1011, message);
        } finally {
            cleanup();
        }
    }
}
