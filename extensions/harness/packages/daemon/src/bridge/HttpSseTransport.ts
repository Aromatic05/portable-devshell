import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { toNodeHandler, type NodeMcpRequestHandler } from "@modelcontextprotocol/node";
import {
    ProtocolError,
    ProtocolErrorCode,
    Server,
    WebStandardStreamableHTTPServerTransport,
    type Tool,
} from "@modelcontextprotocol/server";
import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import * as T from "./ToolCatalog.js";

const { asString, compactObj, formatErrorMessage, isRecord } = Core;
const MCP_SSE_KEEPALIVE_MS = 15_000;
const MCP_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const CONNECTED_FRAME = new TextEncoder().encode(": connected\n\n");

export interface McpBridgeSession {
    readonly sessionId: string;
    readonly token: string;
    readonly threadId: string;
    exposureMode?: C.McpToolExposureMode;
    toolNamesDigest: string;
    lastActivityAt: number;
    activeStreams: number;
    readonly server: Server;
    readonly transport: WebStandardStreamableHTTPServerTransport;
}
export interface McpBridgeTransportHost {
    resolveScope(token: string): T.BridgeScopeGrant | undefined;
    listToolsForScope(
        scope: T.BridgeScopeGrant,
        options?: T.BridgeToolListOptions,
    ): readonly Core.DriverToolDescriptor[];
    callToolForScope(
        scope: T.BridgeScopeGrant,
        toolName: string,
        rawInput: C.JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: T.BridgeToolListOptions,
    ): Promise<Core.DriverToolExecutionResult>;
    onSessionClosed?(sessionId: string): void;
}
export interface McpHttpSseTransportOptions {
    readonly sessionIdleTtlMs?: number;
    readonly sweepIntervalMs?: number;
}
const hdr = (req: Request, name: string): string | undefined =>
    req.headers.get(name)?.trim() || undefined;
const extractBearer = (req: Request): string | undefined =>
    /^Bearer\s+(.+)$/iu.exec(hdr(req, "authorization") ?? "")?.[1]?.trim() ||
    hdr(req, "x-harness-bridge-token");
const rpcErr = (
    status: number,
    id: string | number | null,
    code: number,
    message: string,
    extra?: Readonly<Record<string, string>>,
): Response =>
    Response.json(
        { jsonrpc: "2.0", id, error: { code, message } },
        { status, headers: { "content-type": "application/json; charset=utf-8", ...extra } },
    );
function withAccept(req: Request, required: readonly string[]): Request {
    const cur = req.headers.get("accept") ?? "";
    if (required.every((t) => cur.includes(t))) return req;
    const headers = new Headers(req.headers);
    headers.set("accept", [cur, ...required].filter(Boolean).join(", "));
    return new Request(req.url, { method: req.method, headers, signal: req.signal });
}
class PayloadTooLargeError extends Error {}
async function readBoundedBody(req: Request, maxBytes: number): Promise<string> {
    const len = Number.parseInt(hdr(req, "content-length") ?? "", 10);
    if (Number.isFinite(len) && len > maxBytes)
        throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
    if (!req.body) return "";
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if ((bytes += value.byteLength) > maxBytes) {
                void reader.cancel().catch(() => {});
                throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes.`);
            }
            chunks.push(value);
        }
        return Buffer.concat(chunks, bytes).toString("utf8");
    } finally {
        reader.releaseLock();
    }
}
function normalizeInit(body: Record<string, unknown>): Record<string, unknown> {
    if (body.method !== "initialize") return body;
    const p = isRecord(body.params) ? body.params : {};
    return {
        ...body,
        params: {
            protocolVersion: asString(p.protocolVersion) ?? T.MCP_PROTOCOL_VERSION,
            capabilities: isRecord(p.capabilities) ? p.capabilities : {},
            clientInfo: isRecord(p.clientInfo)
                ? p.clientInfo
                : { name: "mcp-client", version: "0.0.0" },
            ...p,
        },
    };
}
function wrapSse(res: Response, sess: McpBridgeSession): Response {
    if (
        res.status !== 200 ||
        !res.body ||
        !res.headers.get("content-type")?.includes("text/event-stream")
    )
        return res;
    const reader = res.body.getReader();
    let active = true;
    const done = () => {
        if (!active) return;
        active = false;
        sess.activeStreams = Math.max(0, sess.activeStreams - 1);
        sess.lastActivityAt = Date.now();
    };
    sess.activeStreams += 1;
    const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(CONNECTED_FRAME),
        async pull(c) {
            try {
                const { done: eof, value } = await reader.read();
                if (eof) {
                    done();
                    return c.close();
                }
                sess.lastActivityAt = Date.now();
                c.enqueue(value);
            } catch {
                done();
                try {
                    c.close();
                } catch {
                    // Ignore controller close errors when stream is already closed
                }
            }
        },
        cancel: async () => {
            done();
            await reader.cancel().catch(() => {});
        },
    });
    return new Response(body, { status: res.status, headers: res.headers });
}
export class McpHttpSseTransport {
    readonly #host: McpBridgeTransportHost;
    readonly #sessions = new Map<string, McpBridgeSession>();
    readonly #sessionIdleTtlMs: number;
    readonly #sweepTimer?: ReturnType<typeof setInterval>;
    readonly #nodeHandler: NodeMcpRequestHandler;
    constructor(host: McpBridgeTransportHost, options: McpHttpSseTransportOptions = {}) {
        this.#host = host;
        this.#sessionIdleTtlMs = options.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
        const sweepMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
        if (sweepMs > 0) {
            this.#sweepTimer = setInterval(() => this.evictIdleSessions(), sweepMs);
            this.#sweepTimer.unref();
        }
        this.#nodeHandler = toNodeHandler({ fetch: (req) => this.handleWebRequest(req) });
    }
    get sessionCount(): number {
        return this.#sessions.size;
    }
    evictIdleSessions(now = Date.now()): number {
        let count = 0;
        for (const [id, s] of [...this.#sessions.entries()]) {
            if (s.activeStreams === 0 && now - s.lastActivityAt > this.#sessionIdleTtlMs) {
                void this.#closeSession(id);
                count += 1;
            }
        }
        return count;
    }
    close(): void {
        if (this.#sweepTimer) clearInterval(this.#sweepTimer);
        for (const id of [...this.#sessions.keys()]) void this.#closeSession(id);
    }
    notifyToolsListChanged(threadId: string): void {
        for (const s of this.#sessions.values()) {
            if (s.threadId !== threadId) continue;
            const scope = this.#host.resolveScope(s.token);
            if (!scope) continue;
            const digest = this.#digest(scope, s.sessionId, s.exposureMode);
            if (digest === s.toolNamesDigest) continue;
            s.toolNamesDigest = digest;
            void s.server.sendToolListChanged().catch(() => {});
        }
    }
    closeSessionsForToken(token: string): void {
        for (const [id, s] of [...this.#sessions.entries()])
            if (s.token === token) void this.#closeSession(id);
    }
    handleRequest = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
        this.#nodeHandler(req, res);
    async handleWebRequest(req: Request): Promise<Response> {
        const method = req.method.toUpperCase();
        if (method !== "POST" && method !== "GET" && method !== "DELETE")
            return rpcErr(405, null, -32600, "Method Not Allowed; use GET, POST, or DELETE.", {
                allow: "GET, POST, DELETE",
            });
        const token = extractBearer(req);
        const scope = token ? this.#host.resolveScope(token) : undefined;
        if (!token || !scope)
            return rpcErr(
                401,
                null,
                -32001,
                token ? "Invalid or expired bridge token." : "Missing scoped bridge Bearer token.",
            );
        const reqSid = hdr(req, "mcp-session-id");
        const rawExp = hdr(req, T.MCP_TOOL_EXPOSURE_HEADER);
        const reqExp =
            rawExp && T.VALID_EXPOSURES.has(rawExp) ? (rawExp as C.McpToolExposureMode) : undefined;
        if (method !== "POST") {
            if (!reqSid) return rpcErr(400, null, -32600, "Missing Mcp-Session-Id header.");
            const sess = this.#sessions.get(reqSid);
            if (!sess || sess.token !== token)
                return rpcErr(404, null, -32001, "Unknown or expired MCP session.");
            sess.lastActivityAt = Date.now();
            if (method === "DELETE") {
                await this.#closeSession(reqSid);
                return new Response(null, { status: 204 });
            }
            return wrapSse(
                await sess.transport.handleRequest(withAccept(req, ["text/event-stream"])),
                sess,
            );
        }
        let body: unknown;
        try {
            const txt = await readBoundedBody(req, MCP_MAX_BODY_BYTES);
            body = txt.trim() ? (JSON.parse(txt) as unknown) : {};
        } catch (e) {
            if (e instanceof PayloadTooLargeError)
                return rpcErr(413, null, -32600, formatErrorMessage(e));
            return rpcErr(400, null, -32700, `Parse error: ${formatErrorMessage(e)}`);
        }
        if (!isRecord(body)) return rpcErr(400, null, -32600, "Invalid JSON-RPC request object.");
        const id = (body.id as string | number | null | undefined) ?? null;
        const rpcMethod = asString(body.method);
        if (!rpcMethod) return rpcErr(400, id, -32600, "Missing JSON-RPC method.");
        const postReq = withAccept(req, ["application/json", "text/event-stream"]);
        if (rpcMethod === "initialize") {
            this.evictIdleSessions();
            const sess = await this.#createSession(scope, token, reqExp);
            const res = await sess.transport.handleRequest(postReq, {
                parsedBody: normalizeInit(body),
            });
            if (res.status >= 400) await this.#closeSession(sess.sessionId);
            return res;
        }
        if (!reqSid) {
            const transport = new WebStandardStreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true,
            });
            const server = this.#buildServer(token, () => undefined, reqExp, req.signal);
            await server.connect(transport);
            try {
                return await transport.handleRequest(postReq, { parsedBody: body });
            } finally {
                await transport.close().catch(() => {});
                await server.close().catch(() => {});
            }
        }
        const sess = this.#sessions.get(reqSid);
        if (!sess || sess.token !== token)
            return rpcErr(404, id, -32001, "Unknown or expired MCP session.");
        sess.lastActivityAt = Date.now();
        if (reqExp) sess.exposureMode = reqExp;
        try {
            return await sess.transport.handleRequest(postReq, { parsedBody: body });
        } finally {
            sess.lastActivityAt = Date.now();
        }
    }
    #digest = (
        scope: T.BridgeScopeGrant,
        sessionId: string,
        exposureMode?: C.McpToolExposureMode,
    ): string =>
        this.#host
            .listToolsForScope(scope, { sessionId, ...compactObj({ exposureMode }) })
            .map((d) => d.name)
            .join(",");
    #buildServer(
        token: string,
        getSession: () => McpBridgeSession | undefined,
        fallbackExp?: C.McpToolExposureMode,
        fallbackSig?: AbortSignal,
    ): Server {
        const server = new Server(
            { name: "devshell-harness-bridge", version: "0.1.0" },
            { capabilities: { tools: { listChanged: true } } },
        );
        const resolveOpts = () => {
            const scope = this.#host.resolveScope(token);
            if (!scope)
                throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Bridge token revoked.");
            const s = getSession();
            return {
                scope,
                s,
                opts: compactObj({
                    exposureMode: s?.exposureMode ?? fallbackExp ?? scope.exposureMode,
                    sessionId: s?.sessionId,
                }),
            };
        };
        server.setRequestHandler("tools/list", async () => {
            const { scope, s, opts } = resolveOpts();
            const list = this.#host.listToolsForScope(scope, opts);
            if (s) s.toolNamesDigest = list.map((d) => d.name).join(",");
            return {
                tools: list.map(({ name, description, inputSchema }) => ({
                    name,
                    description,
                    inputSchema: inputSchema as Tool["inputSchema"],
                })),
            };
        });
        server.setRequestHandler("tools/call", async (request, ctx) => {
            const { scope, s, opts } = resolveOpts();
            const pToken = request.params._meta?.progressToken;
            let pCount = 0;
            const onProgress =
                s && pToken !== undefined
                    ? (chunk: string) => {
                          void server
                              .notification({
                                  method: "notifications/progress",
                                  params: {
                                      progressToken: pToken,
                                      progress: (pCount += 1),
                                      message: chunk,
                                  },
                              })
                              .catch(() => {});
                      }
                    : undefined;
            const postSig = ctx.http?.req?.signal ?? fallbackSig;
            const result = await this.#host.callToolForScope(
                scope,
                request.params.name,
                (request.params.arguments ?? {}) as C.JsonValue,
                postSig ? AbortSignal.any([ctx.mcpReq.signal, postSig]) : ctx.mcpReq.signal,
                onProgress,
                opts,
            );
            return {
                content: [{ type: "text" as const, text: result.output }],
                isError: result.isError === true,
            };
        });
        return server;
    }
    async #createSession(
        scope: T.BridgeScopeGrant,
        token: string,
        reqExp?: C.McpToolExposureMode,
    ): Promise<McpBridgeSession> {
        const sessionId = randomBytes(16).toString("hex");
        const exp = reqExp ?? scope.exposureMode;
        const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => sessionId,
            enableJsonResponse: true,
            keepAliveMs: MCP_SSE_KEEPALIVE_MS,
            onsessionclosed: () => void this.#closeSession(sessionId),
        });
        const server = this.#buildServer(token, () => sess);
        const sess: McpBridgeSession = {
            sessionId,
            token,
            threadId: scope.threadId,
            ...compactObj({ exposureMode: exp }),
            toolNamesDigest: this.#digest(scope, sessionId, exp),
            lastActivityAt: Date.now(),
            activeStreams: 0,
            server,
            transport,
        };
        await server.connect(transport);
        this.#sessions.set(sessionId, sess);
        return sess;
    }
    async #closeSession(sessionId: string): Promise<void> {
        const s = this.#sessions.get(sessionId);
        if (!s) return;
        this.#sessions.delete(sessionId);
        this.#host.onSessionClosed?.(sessionId);
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
    }
}
