import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import type { Endpoint, Event, Host, Port, Rpc, WebServerChannel } from "@portable-devshell/shared";
import { WebSocket } from "ws";

import type { HarnessOrchestrator } from "../../Orchestrator.js";

const MAX_REPLAY_EVENTS = 1_000;
const MAX_REPLAY_BYTES = 2 * 1024 * 1024;
const WS_CHUNK_BYTES = 1 * 1024 * 1024;
const DELTA_COALESCE_MS = 32;

export interface ClientSubscriptionState {
    readonly socket: WebSocket;
    alive: boolean;
    helloDone: boolean;
    subscribedShell: boolean;
    readonly subscribedThreads: Set<string>;
}
export type WsClientSession = ClientSubscriptionState;
export interface RpcClientSession extends ClientSubscriptionState {
    readonly channel: WebServerChannel;
    readonly endpoint: Endpoint;
    readonly port: Port;
    readonly rpc: Rpc;
    eventSender?: Event;
    peerHost?: Host;
    closed: boolean;
    close(): void;
}
export interface TerminalClientHandle {
    readonly socket: WebSocket;
    alive: boolean;
}

const fitsBudget = (ev: readonly C.StoredEventEnvelope[]): boolean =>
    ev.length <= MAX_REPLAY_EVENTS &&
    (ev.length === 0 || Buffer.byteLength(JSON.stringify(ev), "utf8") <= MAX_REPLAY_BYTES);
const isShellEvent = (env: C.StoredEventEnvelope): boolean =>
    env.event.type !== "item.appended" && env.event.type !== "item.delta";
const matchesSub = (
    c: ClientSubscriptionState,
    isShell: boolean,
    threadId: string | undefined,
): boolean =>
    (isShell && c.subscribedShell) || Boolean(threadId && c.subscribedThreads.has(threadId));

export class ClientHub {
    readonly #orch: HarnessOrchestrator;
    readonly clients = new Set<WsClientSession>();
    readonly rpcClients = new Set<RpcClientSession>();
    readonly terminalClients = new Set<TerminalClientHandle>();
    #deltaTimer?: ReturnType<typeof setTimeout>;
    #deltaQueue: C.StoredEventEnvelope[] = [];

    constructor(orch: HarnessOrchestrator) {
        this.#orch = orch;
    }

    async resolveShellSub(cursor?: C.ReplayCursor) {
        const replayed = this.#tryReplay(cursor);
        if (replayed) return { events: replayed };
        const snapshot = await this.#orch.getShellSnapshot();
        return { snapshot, events: this.#getCatchup(snapshot.eventLogId, snapshot.seq) };
    }

    async resolveThreadSub(threadId: string, cursor?: C.ReplayCursor) {
        const replayed = this.#tryReplay(cursor, threadId);
        if (replayed) return { events: replayed };
        const snapshot = await this.#orch.getThreadDetail(threadId);
        return snapshot
            ? { snapshot, events: this.#getCatchup(snapshot.eventLogId, snapshot.seq, threadId) }
            : {};
    }

    broadcastEnvelope(env: C.StoredEventEnvelope): void {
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

    sendWsChunked(s: WsClientSession, events: readonly C.StoredEventEnvelope[]): void {
        let batch: C.StoredEventEnvelope[] = [];
        let bytes = 64;
        for (const e of events) {
            const eb = Buffer.byteLength(JSON.stringify(e), "utf8") + 2;
            if (batch.length && bytes + eb > WS_CHUNK_BYTES) {
                this.sendWs(s, { type: "event_delta", events: batch });
                batch = [];
                bytes = 64;
            }
            batch.push(e);
            bytes += eb;
        }
        if (batch.length) this.sendWs(s, { type: "event_delta", events: batch });
    }

    sendWs(s: WsClientSession, msg: C.WsServerMessage): void {
        if (s.socket.readyState !== WebSocket.OPEN) return;
        try {
            s.socket.send(JSON.stringify(msg));
        } catch {
            /* ignore */
        }
    }

    reapDeadClients(): void {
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
        reap(this.clients, (c) => this.clients.delete(c));
        reap(this.rpcClients, (c) => c.close());
        reap(this.terminalClients, (c) => this.terminalClients.delete(c));
    }

    closeAll(): void {
        if (this.#deltaTimer) {
            clearTimeout(this.#deltaTimer);
            this.#deltaTimer = undefined;
        }
        this.#deltaQueue = [];
        for (const c of [...this.clients, ...this.terminalClients]) {
            try {
                c.socket.close(1001, "Server shutting down");
            } catch {
                /* ignore */
            }
        }
        this.clients.clear();
        this.terminalClients.clear();
        for (const rc of [...this.rpcClients]) rc.close();
        this.rpcClients.clear();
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
            events.filter((e) => matchesSub(sub, isShellEvent(e), e.threadId));
        for (const c of this.clients) {
            if (c.socket.readyState !== WebSocket.OPEN) continue;
            const matched = filterFor(c);
            if (matched.length) this.sendWs(c, { type: "event_delta", events: matched });
        }
        for (const rc of this.rpcClients) {
            if (rc.closed || rc.channel.closed || !rc.eventSender) continue;
            const matched = filterFor(rc);
            if (matched.length)
                void rc.eventSender.send("event_delta", { events: matched }).catch(() => undefined);
        }
    }
}
