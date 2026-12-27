import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";
import { Endpoint, Event, Rpc, WebServerChannel, type RpcContext } from "@portable-devshell/shared";
import type { RawData, WebSocket } from "ws";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import { errInfo, parseCursor, rawToStr } from "../HttpUtils.js";

import type { ClientHub, RpcClientSession, WsClientSession } from "./ClientHub.js";

export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;
const helloPayload = (orch: HarnessOrchestrator, serverVersion: string) => ({
    protocolVersion: HARNESS_PROTOCOL_VERSION,
    serverVersion,
    eventLogId: orch.store.eventLogId,
    latestSeq: orch.store.latestSeq,
});
export function attachWsClient(
    hub: ClientHub,
    orch: HarnessOrchestrator,
    serverVersion: string,
    socket: WebSocket,
): void {
    const s: WsClientSession = {
        socket,
        alive: true,
        helloDone: false,
        subscribedShell: false,
        subscribedThreads: new Set(),
    };
    hub.clients.add(s);
    socket.on("pong", () => (s.alive = true));
    socket.on("message", (raw: RawData) => {
        s.alive = true;
        void handleWsMessage(hub, orch, serverVersion, s, raw).catch((err) =>
            hub.sendWs(s, { type: "command_error", requestId: "protocol", ...errInfo(err) }),
        );
    });
    socket.on("close", () => hub.clients.delete(s));
    socket.on("error", () => hub.clients.delete(s));
}
async function handleWsMessage(
    hub: ClientHub,
    orch: HarnessOrchestrator,
    serverVersion: string,
    s: WsClientSession,
    raw: RawData,
): Promise<void> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawToStr(raw));
    } catch {
        return hub.sendWs(s, {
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
        hub.sendWs(s, {
            type: "command_error",
            requestId: reqId,
            code: "protocol.hello_required",
            message: "Must send 'hello' before subscribing or sending commands.",
        });
        return false;
    };
    if (msg.type === "hello") {
        s.helloDone = true;
        return hub.sendWs(s, { type: "hello_ok", ...helloPayload(orch, serverVersion) });
    }
    if (msg.type === "ping")
        return hub.sendWs(s, { type: "pong", serverTs: Date.now(), ...compactObj({ ts: msg.ts }) });
    if (msg.type === "subscribe_shell" && reqHello()) {
        const sub = await hub.resolveShellSub(msg.cursor);
        if (sub.snapshot) hub.sendWs(s, { type: "shell_snapshot", snapshot: sub.snapshot });
        s.subscribedShell = true;
        if (sub.events?.length) hub.sendWsChunked(s, sub.events);
    } else if (msg.type === "subscribe_thread" && reqHello()) {
        const sub = await hub.resolveThreadSub(msg.threadId, msg.cursor);
        if (sub.snapshot) hub.sendWs(s, { type: "thread_snapshot", snapshot: sub.snapshot });
        if (sub.snapshot || sub.events) {
            s.subscribedThreads.add(msg.threadId);
            hub.sendWs(s, { type: "thread_subscribed", threadId: msg.threadId });
        }
        if (sub.events?.length) hub.sendWsChunked(s, sub.events);
    } else if (msg.type === "unsubscribe_thread" && reqHello()) {
        s.subscribedThreads.delete(msg.threadId);
    } else if (msg.type === "command" && reqHello(msg.requestId)) {
        try {
            hub.sendWs(s, {
                type: "command_ack",
                requestId: msg.requestId,
                result: await orch.handleCommand(msg.command),
            });
        } catch (err) {
            hub.sendWs(s, { type: "command_error", requestId: msg.requestId, ...errInfo(err) });
        }
    }
}
export function attachRpcClient(
    hub: ClientHub,
    orch: HarnessOrchestrator,
    serverVersion: string,
    socket: WebSocket,
): void {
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
            hub.rpcClients.delete(s);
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
        return helloPayload(orch, serverVersion);
    });
    rpc.handle("subscribeShell", async (payload, ctx) => {
        bindPeer(ctx);
        reqHello();
        const sub = await hub.resolveShellSub(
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
        const sub = await hub.resolveThreadSub(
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
                result: await orch.handleCommand(payload.command as unknown as C.HarnessCommand),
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
    hub.rpcClients.add(s);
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
