import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";

import { getRequestListener } from "@hono/node-server";
import { compactObj } from "@portable-devshell/harness-driver-core";
import { WebSocketServer } from "ws";

import type { HarnessOrchestrator } from "../orchestrator/Orchestrator.js";
import { TerminalSessionManager } from "../services/TerminalSessionManager.js";

import * as H from "./HttpUtils.js";
import { createApiApp } from "./routes/ApiRouter.js";
import { readWebDistPointer, StaticAssetServer } from "./StaticAssets.js";
import { ClientHub } from "./ws/ClientHub.js";
import {
    HARNESS_DEVSHELL_RPC_SUBPROTOCOL,
    attachRpcClient,
    attachWsClient,
} from "./ws/RpcGateway.js";
import { attachTerminalClient } from "./ws/TerminalGateway.js";

export const DAEMON_SERVER_VERSION = "0.1.0";
const WS_MAX_PAYLOAD = 4 * 1024 * 1024;
const WS_HEARTBEAT_MS = 30_000;
const WS_DEFLATE_THRESHOLD = 1024;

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
    reloadWebDist(webDistDir?: string): Promise<string | undefined>;
    close(): Promise<void>;
}

export class HarnessDaemonServer {
    readonly #orch: HarnessOrchestrator;
    readonly #host: string;
    readonly #port: number;
    readonly #gatewayToken?: string;
    readonly #basePath?: string;
    readonly #dataDir: string;
    readonly #startedAt = Date.now();
    readonly #terminals = new TerminalSessionManager();
    readonly #staticAssets?: StaticAssetServer;
    readonly #hub: ClientHub;
    #httpServer?: Server;
    #wss?: WebSocketServer;
    #rpcWss?: WebSocketServer;
    #terminalWss?: WebSocketServer;
    #heartbeatTimer?: ReturnType<typeof setInterval>;
    #unsubscribeStore?: () => void;

    constructor(opts: HarnessDaemonServerOptions) {
        this.#orch = opts.orchestrator;
        this.#host = opts.host ?? "127.0.0.1";
        this.#port = opts.port ?? 0;
        this.#gatewayToken = opts.gatewayToken?.trim() || undefined;
        this.#basePath = opts.basePath;
        this.#dataDir = opts.dataDir ? resolve(opts.dataDir) : opts.orchestrator.dataDir;
        this.#staticAssets = opts.webDistDir
            ? new StaticAssetServer(opts.webDistDir, {
                  allowedRoots: [join(this.#dataDir, "web-dist-hot"), resolve(opts.webDistDir)],
              })
            : undefined;
        this.#hub = new ClientHub(this.#orch);
    }

    async start(): Promise<StartedHarnessDaemonServer> {
        const app = createApiApp({
            orch: this.#orch,
            terminals: this.#terminals,
            staticAssets: this.#staticAssets,
            basePath: this.#basePath,
            dataDir: this.#dataDir,
            gatewayToken: this.#gatewayToken,
            serverVersion: DAEMON_SERVER_VERSION,
            startedAt: this.#startedAt,
            isAuthorized: (req, url) => this.#isAuthorized(req, url),
            ...(this.#staticAssets
                ? {
                      reloadWebDist: async (dir?: string) => {
                          const updated = await this.reloadWebDist(dir);
                          if (!updated)
                              throw new Error("Static WebUI asset server is not enabled.");
                          return updated;
                      },
                  }
                : {}),
        });
        const httpServer = createServer(
            getRequestListener(app.fetch, { overrideGlobalObjects: false }),
        );
        const wsOpts = {
            noServer: true,
            maxPayload: WS_MAX_PAYLOAD,
            perMessageDeflate: { threshold: WS_DEFLATE_THRESHOLD },
        };
        const wss = new WebSocketServer(wsOpts);
        const rpcWss = new WebSocketServer({
            ...wsOpts,
            handleProtocols: (p) =>
                p.has(HARNESS_DEVSHELL_RPC_SUBPROTOCOL) ? HARNESS_DEVSHELL_RPC_SUBPROTOCOL : false,
        });
        const terminalWss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });
        httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (!this.#isTrustedProxy(req) && !H.isAllowedOrigin(req)) {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
                socket.destroy();
                return;
            }
            const url = this.#parseUrl(req);
            const path = H.stripBasePrefix(url.pathname, this.#basePath);
            const ok = this.#isAuthorized(req, url);
            if (path === "/ws")
                return wss.handleUpgrade(req, socket, head, (ws) =>
                    ok
                        ? attachWsClient(this.#hub, this.#orch, DAEMON_SERVER_VERSION, ws)
                        : ws.close(4401, "Unauthorized"),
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
                    ok
                        ? attachRpcClient(this.#hub, this.#orch, DAEMON_SERVER_VERSION, ws)
                        : ws.close(4401, "Unauthorized"),
                );
            }
            if (path === "/terminal") {
                const tid = url.searchParams.get("threadId")?.trim() ?? "";
                return terminalWss.handleUpgrade(req, socket, head, (ws) => {
                    if (!ok) ws.close(4401, "Unauthorized");
                    else if (!tid) ws.close(4400, "Missing threadId");
                    else void attachTerminalClient(this.#hub, this.#orch, this.#terminals, tid, ws);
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
            this.#hub.broadcastEnvelope(env);
        });
        this.#heartbeatTimer = setInterval(() => this.#hub.reapDeadClients(), WS_HEARTBEAT_MS);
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
            reloadWebDist: async (webDistDir?: string) => await this.reloadWebDist(webDistDir),
            close: async () => await this.close(),
        };
    }

    async reloadWebDist(webDistDir?: string): Promise<string | undefined> {
        if (!this.#staticAssets) return undefined;
        const explicit = webDistDir?.trim();
        if (explicit) return this.#staticAssets.setRootDir(explicit);
        const pointer = await readWebDistPointer(this.#dataDir);
        if (pointer !== undefined) return this.#staticAssets.setRootDir(pointer);
        this.#staticAssets.clear();
        return this.#staticAssets.getRootDir();
    }

    async close(): Promise<void> {
        if (this.#heartbeatTimer) {
            clearInterval(this.#heartbeatTimer);
            this.#heartbeatTimer = undefined;
        }
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        this.#terminals.closeAll();
        this.#hub.closeAll();
        this.#staticAssets?.clear();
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

    #isAuthorized = (req: IncomingMessage | Request, url: URL): boolean => {
        if (!this.#gatewayToken) return true;
        const tok = H.extractGatewayToken(req, url);
        return Boolean(tok && H.constantTimeEqual(this.#gatewayToken, tok));
    };

    #isTrustedProxy = (req: IncomingMessage): boolean => {
        const tok = H.headerStr(req, "x-devshell-gateway-token");
        return Boolean(this.#gatewayToken && tok && H.constantTimeEqual(this.#gatewayToken, tok));
    };
}
