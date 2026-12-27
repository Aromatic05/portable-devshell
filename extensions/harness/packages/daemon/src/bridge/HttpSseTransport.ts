import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import * as T from "./ToolCatalog.js";
const { asString, compactObj, formatErrorMessage, isRecord } = Core;
const MCP_SSE_KEEPALIVE_MS = 15_000;
export interface McpBridgeSession {
    readonly sessionId: string;
    readonly token: string;
    readonly threadId: string;
    exposureMode?: C.McpToolExposureMode;
    toolNamesDigest: string;
    readonly sseStreams: Set<ServerResponse>;
    readonly keepaliveTimers: Map<ServerResponse, ReturnType<typeof setInterval>>;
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
const headerStr = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers[name.toLowerCase()];
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
};
async function readJsonBody(
    req: IncomingMessage,
    maxBytes = 2 * 1024 * 1024,
    timeoutMs = 15_000,
): Promise<unknown> {
    const raw = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("aborted", onAborted);
            fn();
        };
        const timer = setTimeout(() => {
            finish(() => {
                req.destroy();
                reject(new Error("Request body timed out."));
            });
        }, timeoutMs);
        timer.unref?.();
        const onData = (chunk: Buffer | string): void => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            bytes += buf.byteLength;
            if (bytes > maxBytes) {
                finish(() => {
                    req.destroy();
                    reject(new Error(`Request body exceeds ${maxBytes} bytes.`));
                });
                return;
            }
            chunks.push(buf);
        };
        const onEnd = (): void => finish(() => resolve(Buffer.concat(chunks, bytes)));
        const onError = (err: Error): void => finish(() => reject(err));
        const onAborted = (): void => finish(() => reject(new Error("Request aborted.")));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("aborted", onAborted);
    });
    const text = raw.toString("utf8");
    return text.trim() ? (JSON.parse(text) as unknown) : {};
}
const extractBearer = (req: IncomingMessage): string | undefined =>
    /^Bearer\s+(.+)$/iu.exec(headerStr(req, "authorization") ?? "")?.[1]?.trim() ||
    headerStr(req, "x-harness-bridge-token");
function writeRpc(
    res: ServerResponse,
    status: number,
    payload: Record<string, unknown>,
    extraHeaders?: Readonly<Record<string, string>>,
): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        ...(extraHeaders ?? {}),
    });
    res.end(body);
}
const writeRpcErr = (
    res: ServerResponse,
    status: number,
    id: string | number | null,
    code: number,
    message: string,
    hdrs?: Readonly<Record<string, string>>,
): void => writeRpc(res, status, { jsonrpc: "2.0", id, error: { code, message } }, hdrs);
export class McpHttpSseTransport {
    readonly #host: McpBridgeTransportHost;
    readonly #sessions = new Map<string, McpBridgeSession>();
    constructor(host: McpBridgeTransportHost) {
        this.#host = host;
    }
    notifyToolsListChanged(threadId: string): void {
        for (const s of this.#sessions.values()) {
            if (s.threadId !== threadId) continue;
            const scope = this.#host.resolveScope(s.token);
            if (!scope) continue;
            const digest = this.#host
                .listToolsForScope(scope, {
                    sessionId: s.sessionId,
                    ...compactObj({ exposureMode: s.exposureMode }),
                })
                .map((d) => d.name)
                .join(",");
            if (digest === s.toolNamesDigest) continue;
            s.toolNamesDigest = digest;
            this.#broadcastSse(s, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
    }
    closeSessionsForToken(token: string): void {
        for (const [id, s] of [...this.#sessions.entries()])
            if (s.token === token) this.#closeSession(id);
    }
    async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const method = req.method ?? "GET";
        if (method !== "POST" && method !== "GET" && method !== "DELETE")
            return writeRpcErr(
                res,
                405,
                null,
                -32600,
                "Method Not Allowed; use GET, POST, or DELETE.",
                { allow: "GET, POST, DELETE" },
            );
        const token = extractBearer(req);
        const scope = token ? this.#host.resolveScope(token) : undefined;
        if (!token || !scope)
            return writeRpcErr(
                res,
                401,
                null,
                -32001,
                token ? "Invalid or expired bridge token." : "Missing scoped bridge Bearer token.",
            );
        const reqSid = headerStr(req, "mcp-session-id");
        const rawExp = headerStr(req, T.MCP_TOOL_EXPOSURE_HEADER);
        const reqExp =
            rawExp && T.VALID_EXPOSURES.has(rawExp) ? (rawExp as C.McpToolExposureMode) : undefined;
        if (method !== "POST") {
            if (!reqSid)
                return writeRpcErr(res, 400, null, -32600, "Missing Mcp-Session-Id header.");
            const sess = this.#sessions.get(reqSid);
            if (!sess || sess.token !== token)
                return writeRpcErr(res, 404, null, -32001, "Unknown or expired MCP session.");
            if (method === "DELETE") {
                this.#closeSession(reqSid);
                res.writeHead(204);
                res.end();
                return;
            }
            return this.#openSseStream(sess, res);
        }
        let body: unknown;
        try {
            body = await readJsonBody(req);
        } catch (e) {
            return writeRpcErr(res, 400, null, -32700, `Parse error: ${formatErrorMessage(e)}`);
        }
        if (!isRecord(body))
            return writeRpcErr(res, 400, null, -32600, "Invalid JSON-RPC request object.");
        const id = (body.id as string | number | null | undefined) ?? null;
        const rpcMethod = asString(body.method);
        if (!rpcMethod) return writeRpcErr(res, 400, id, -32600, "Missing JSON-RPC method.");
        let session: McpBridgeSession | undefined;
        if (rpcMethod !== "initialize" && reqSid) {
            const found = this.#sessions.get(reqSid);
            if (!found || found.token !== token)
                return writeRpcErr(res, 404, id, -32001, "Unknown or expired MCP session.");
            session = found;
        }
        const sHeaders = session ? { "mcp-session-id": session.sessionId } : undefined;
        const ac = new AbortController();
        const onClose = (): void => {
            if (!res.writableEnded) ac.abort();
        };
        res.on("close", onClose);
        try {
            await this.#dispatchRpc(
                res,
                scope,
                token,
                session,
                sHeaders,
                id,
                rpcMethod,
                body,
                reqExp,
                ac.signal,
            );
        } catch (e) {
            if (!res.headersSent)
                writeRpcErr(res, 200, id, -32603, formatErrorMessage(e), sHeaders);
        } finally {
            res.off("close", onClose);
        }
    }
    async #dispatchRpc(
        res: ServerResponse,
        scope: T.BridgeScopeGrant,
        token: string,
        session: McpBridgeSession | undefined,
        sHeaders: Readonly<Record<string, string>> | undefined,
        id: string | number | null,
        rpcMethod: string,
        body: Record<string, unknown>,
        reqExp: C.McpToolExposureMode | undefined,
        signal: AbortSignal,
    ): Promise<void> {
        if (rpcMethod === "initialize") {
            const sessionId = randomBytes(16).toString("hex");
            const exp = reqExp ?? scope.exposureMode;
            this.#sessions.set(sessionId, {
                sessionId,
                token,
                threadId: scope.threadId,
                ...compactObj({ exposureMode: exp }),
                toolNamesDigest: this.#host
                    .listToolsForScope(scope, { sessionId, ...compactObj({ exposureMode: exp }) })
                    .map((d) => d.name)
                    .join(","),
                sseStreams: new Set(),
                keepaliveTimers: new Map(),
            });
            return writeRpc(
                res,
                200,
                {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion: T.MCP_PROTOCOL_VERSION,
                        capabilities: { tools: { listChanged: true } },
                        serverInfo: { name: "devshell-harness-bridge", version: "0.1.0" },
                    },
                },
                { "mcp-session-id": sessionId },
            );
        }
        if (rpcMethod === "notifications/initialized") {
            res.writeHead(202, sHeaders);
            res.end();
            return;
        }
        if (rpcMethod === "ping")
            return writeRpc(res, 200, { jsonrpc: "2.0", id, result: {} }, sHeaders);
        if (session && reqExp) session.exposureMode = reqExp;
        const listOpts = compactObj({
            exposureMode: reqExp ?? session?.exposureMode ?? scope.exposureMode,
            sessionId: session?.sessionId,
        });
        if (rpcMethod === "tools/list") {
            const list = this.#host.listToolsForScope(scope, listOpts);
            if (session) session.toolNamesDigest = list.map((d) => d.name).join(",");
            return writeRpc(
                res,
                200,
                {
                    jsonrpc: "2.0",
                    id,
                    result: {
                        tools: list.map(({ name, description, inputSchema }) => ({
                            name,
                            description,
                            inputSchema,
                        })),
                    },
                },
                sHeaders,
            );
        }
        if (rpcMethod !== "tools/call")
            return writeRpcErr(res, 200, id, -32601, `Method not found: ${rpcMethod}`, sHeaders);
        const params = isRecord(body.params) ? body.params : {};
        const toolName = asString(params.name);
        if (!toolName)
            return writeRpcErr(
                res,
                200,
                id,
                -32602,
                "Missing params.name for tools/call.",
                sHeaders,
            );
        const meta = isRecord(params._meta) ? params._meta : undefined;
        const pToken =
            typeof meta?.progressToken === "string" || typeof meta?.progressToken === "number"
                ? meta.progressToken
                : undefined;
        let pCount = 0;
        const onProgress =
            session && pToken !== undefined
                ? (chunk: string) =>
                      this.#broadcastSse(session, {
                          jsonrpc: "2.0",
                          method: "notifications/progress",
                          params: {
                              progressToken: pToken,
                              progress: (pCount += 1),
                              message: chunk,
                          },
                      })
                : undefined;
        const result = await this.#host.callToolForScope(
            scope,
            toolName,
            (params.arguments ?? {}) as C.JsonValue,
            signal,
            onProgress,
            listOpts,
        );
        writeRpc(
            res,
            200,
            {
                jsonrpc: "2.0",
                id,
                result: {
                    content: [{ type: "text", text: result.output }],
                    isError: result.isError === true,
                },
            },
            sHeaders,
        );
    }
    #openSseStream(sess: McpBridgeSession, res: ServerResponse): void {
        res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "mcp-session-id": sess.sessionId,
        });
        res.write(": connected\n\n");
        sess.sseStreams.add(res);
        const timer = setInterval(() => {
            if (res.writableEnded) return this.#detachSse(sess, res);
            try {
                res.write(": keepalive\n\n");
            } catch {
                this.#detachSse(sess, res);
            }
        }, MCP_SSE_KEEPALIVE_MS);
        timer.unref();
        sess.keepaliveTimers.set(res, timer);
        res.on("close", () => this.#detachSse(sess, res));
    }
    #broadcastSse(s: McpBridgeSession, payload: unknown): void {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const stream of [...s.sseStreams]) {
            if (stream.writableEnded) {
                this.#detachSse(s, stream);
                continue;
            }
            try {
                stream.write(frame);
            } catch {
                this.#detachSse(s, stream);
            }
        }
    }
    #detachSse(s: McpBridgeSession, stream: ServerResponse): void {
        s.sseStreams.delete(stream);
        const t = s.keepaliveTimers.get(stream);
        if (t) {
            clearInterval(t);
            s.keepaliveTimers.delete(stream);
        }
    }
    #closeSession(sessionId: string): void {
        const s = this.#sessions.get(sessionId);
        if (!s) return;
        this.#sessions.delete(sessionId);
        this.#host.onSessionClosed?.(sessionId);
        for (const stream of [...s.sseStreams]) {
            this.#detachSse(s, stream);
            if (!stream.writableEnded) {
                try {
                    stream.end();
                } catch {
                    /* ignore */
                }
            }
        }
    }
}
