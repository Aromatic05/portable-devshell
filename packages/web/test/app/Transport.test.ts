import { describe, expect, it, vi } from "vitest";

import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    Rpc,
    WebChannel,
    WebRtcDataChannel,
    connectBrowserControlChannel,
    deriveWebRtcEndpoints,
    type BrowserTransportLinkInfo,
    type Channel,
    type RtcDataChannelLike,
    type RtcPeerConnectionLike,
    type WebSocketClientLike,
} from "@portable-devshell/shared";

import {
    connectBrowserWebChannel,
    rpcUrl,
} from "../../src/app/transport/Socket.js";
import { webRoutePath } from "../../src/app/transport/Route.js";
import { createWebDomainSession } from "../../src/app/transport/Client.js";

describe("WebChannel", () => {
    it("writes raw binary data and notifies close once", async () => {
        const socket = new FakeSocket();
        const channel = new WebChannel(
            socket as unknown as WebSocketClientLike,
        );
        let closeCount = 0;
        channel.onClose(() => (closeCount += 1));
        socket.open();

        await channel.write(
            new TextEncoder().encode('{"name":"server.status"}'),
        );

        expect(new TextDecoder().decode(socket.sent[0]!)).toBe(
            '{"name":"server.status"}',
        );
        socket.serverClose();
        socket.serverClose();
        expect(closeCount).toBe(1);
        await expect(channel.write(new Uint8Array())).rejects.toThrow("closed");
    });

    it("delivers ordered ArrayBuffer and Blob messages as raw data chunks", async () => {
        const socket = new FakeSocket();
        const channel = new WebChannel(
            socket as unknown as WebSocketClientLike,
        );
        socket.open();
        const chunks: string[] = [];
        let resolveFrames!: () => void;
        const received = new Promise<void>((resolve) => {
            resolveFrames = resolve;
        });
        channel.onData((data) => {
            chunks.push(new TextDecoder().decode(data));
            if (chunks.length === 2) resolveFrames();
        });

        const first = new DeferredBlob("first");
        const second = new DeferredBlob("second");
        socket.message(first);
        socket.message(second);
        await first.started;
        second.release();
        first.release();
        await received;

        expect(chunks).toEqual(["first", "second"]);
    });

    it("closes when an open send throws", async () => {
        const socket = new FakeSocket();
        const channel = new WebChannel(
            socket as unknown as WebSocketClientLike,
        );
        socket.open();
        socket.failOnSend();
        const errors: Error[] = [];
        channel.onClose((error) => {
            if (error !== undefined) errors.push(error);
        });

        await expect(channel.write(new Uint8Array([1]))).rejects.toThrow(
            "send failed",
        );

        expect(channel.closed).toBe(true);
        expect(errors).toHaveLength(1);
    });

    it("derives RPC routes from the deployed Web UI path", () => {
        const location = {
            host: "controller.example",
            pathname: "/devshell/web/",
            protocol: "https:",
        } as Location;

        expect(webRoutePath(location.pathname, "/rpc")).toBe(
            "/devshell/web/rpc",
        );
        expect(rpcUrl(location)).toBe(
            "wss://controller.example/devshell/web/rpc",
        );
        expect(webRoutePath("/unexpected", "/rpc")).toBe("/web/rpc");
    });

    it("does not create a socket for an already aborted connect", async () => {
        const controller = new AbortController();
        const reason = new Error("connect cancelled");
        controller.abort(reason);
        let factoryCalls = 0;

        await expect(
            connectBrowserWebChannel(
                controller.signal,
                "ws://controller.test/web/rpc",
                () => {
                    factoryCalls += 1;
                    return new FakeSocket() as unknown as WebSocket;
                },
            ),
        ).rejects.toBe(reason);
        expect(factoryCalls).toBe(0);
    });

    it("closes a pending socket when connect is aborted", async () => {
        const socket = new FakeSocket();
        const controller = new AbortController();
        const reason = new Error("connect cancelled");
        const connecting = connectBrowserWebChannel(
            controller.signal,
            "ws://controller.test/web/rpc",
            () => socket as unknown as WebSocket,
        );

        controller.abort(reason);

        await expect(connecting).rejects.toBe(reason);
        expect(socket.readyState).toBe(FakeSocket.CLOSED);
    });
});

describe("WebRtcDataChannel & connectBrowserControlChannel", () => {
    it("derives WebRTC config and offer URLs from RPC WebSocket URL", () => {
        expect(
            deriveWebRtcEndpoints("wss://dev.example.com/devshell/web/rpc"),
        ).toEqual({
            configUrl: "https://dev.example.com/devshell/web/webrtc/config",
            offerUrl: "https://dev.example.com/devshell/web/webrtc/offer",
        });
    });

    it("chunks large writes into <=16 KiB SCTP messages and preserves order", async () => {
        const dc = new FakeRtcDataChannel();
        const pc = new FakeRtcPeerConnection(dc);
        dc.open();
        const channel = new WebRtcDataChannel(
            pc as unknown as RtcPeerConnectionLike,
            dc as unknown as RtcDataChannelLike,
        );

        const payload = new Uint8Array(40 * 1024);
        for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
        await channel.write(payload);

        expect(dc.sent.length).toBe(3);
        expect(dc.sent[0]!.byteLength).toBe(16 * 1024);
        expect(dc.sent[1]!.byteLength).toBe(16 * 1024);
        expect(dc.sent[2]!.byteLength).toBe(8 * 1024);

        const reassembled = new Uint8Array(40 * 1024);
        reassembled.set(dc.sent[0]!, 0);
        reassembled.set(dc.sent[1]!, 16 * 1024);
        reassembled.set(dc.sent[2]!, 32 * 1024);
        expect(reassembled).toEqual(payload);
        channel.close();
    });

    it("prefers WebRTC DataChannel when enabled and reports direct candidate info", async () => {
        const dc = new FakeRtcDataChannel();
        const pc = new FakeRtcPeerConnection(dc, {
            candidateType: "host",
            rttSec: 0.002,
        });
        const links: BrowserTransportLinkInfo[] = [];
        let wsCalls = 0;

        const channel = await connectBrowserControlChannel({
            fetch: async (url) => {
                if (url.endsWith("/webrtc/config")) {
                    return {
                        json: async () => ({
                            enabled: true,
                            stunServers: ["stun:stun.example:3478"],
                        }),
                        ok: true,
                        status: 200,
                    };
                }
                queueMicrotask(() => dc.open());
                return {
                    json: async () => ({
                        sdp: "v=0\r\nanswer",
                        sessionId: "sess-1",
                    }),
                    ok: true,
                    status: 200,
                };
            },
            onLinkChange: (link) => links.push(link),
            peerConnectionFactory: () =>
                pc as unknown as RtcPeerConnectionLike,
            protocols: ["devshell-control-rpc.v1"],
            url: "wss://controller.test/web/rpc",
            webSocketFactory: () => {
                wsCalls += 1;
                return new FakeSocket() as unknown as WebSocketClientLike;
            },
        });

        expect(wsCalls).toBe(0);
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({
            candidateType: "host",
            mode: "webrtc",
            rttMs: 2,
        });
        expect(links[0]?.diagnostics?.stunServers).toEqual([
            "stun:stun.example:3478",
        ]);
        channel.close();
    });

    it("falls back seamlessly to WSS relay when WebRTC signaling fails", async () => {
        const socket = new FakeSocket();
        const links: BrowserTransportLinkInfo[] = [];

        const channel = await connectBrowserControlChannel({
            fetch: async () => ({
                json: async () => ({ enabled: false, stunServers: [] }),
                ok: true,
                status: 200,
            }),
            onLinkChange: (link) => links.push(link),
            peerConnectionFactory: () =>
                new FakeRtcPeerConnection(
                    new FakeRtcDataChannel(),
                ) as unknown as RtcPeerConnectionLike,
            protocols: ["devshell-control-rpc.v1"],
            url: "wss://controller.test/web/rpc",
            webSocketFactory: () => {
                queueMicrotask(() => socket.open());
                return socket as unknown as WebSocketClientLike;
            },
        });

        expect(links).toHaveLength(1);
        expect(links[0]?.mode).toBe("relay");
        expect(links[0]?.fallbackReason).toContain("disabled");
        channel.close();
    });
});

class FakeRtcDataChannel extends EventTarget {
    binaryType = "arraybuffer";
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    label = "devshell-rpc";
    readyState = "connecting";
    sent: Uint8Array[] = [];

    open(): void {
        this.readyState = "open";
        this.dispatchEvent(new Event("open"));
    }

    send(data: ArrayBufferView | ArrayBuffer): void {
        const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
        this.sent.push(Uint8Array.from(bytes));
    }

    close(): void {
        if (this.readyState === "closed") return;
        this.readyState = "closed";
        this.dispatchEvent(new Event("close"));
    }
}

class FakeRtcPeerConnection extends EventTarget {
    iceConnectionState = "new";
    iceGatheringState = "complete";
    localDescription: { sdp?: string; type: string } | null = null;
    readonly #dc: FakeRtcDataChannel;
    readonly #stats?: { candidateType: string; rttSec: number };

    constructor(
        dc: FakeRtcDataChannel,
        stats?: { candidateType: string; rttSec: number },
    ) {
        super();
        this.#dc = dc;
        this.#stats = stats;
    }

    createDataChannel(): RtcDataChannelLike {
        return this.#dc as unknown as RtcDataChannelLike;
    }

    async createOffer(): Promise<{ sdp?: string; type: string }> {
        return { sdp: "v=0\r\noffer", type: "offer" };
    }

    async setLocalDescription(desc: {
        sdp?: string;
        type: string;
    }): Promise<void> {
        this.localDescription = desc;
    }

    async setRemoteDescription(): Promise<void> {
        this.iceConnectionState = "connected";
    }

    async getStats(): Promise<Map<string, Record<string, unknown>>> {
        const map = new Map<string, Record<string, unknown>>();
        if (this.#stats !== undefined) {
            map.set("remote-1", {
                candidateType: this.#stats.candidateType,
                id: "remote-1",
                type: "remote-candidate",
            });
            map.set("local-1", {
                candidateType: this.#stats.candidateType,
                id: "local-1",
                type: "local-candidate",
            });
            map.set("pair-1", {
                currentRoundTripTime: this.#stats.rttSec,
                id: "pair-1",
                localCandidateId: "local-1",
                remoteCandidateId: "remote-1",
                selected: true,
                state: "succeeded",
                type: "candidate-pair",
            });
        }
        return map;
    }

    close(): void {
        this.iceConnectionState = "closed";
    }
}

class FakeSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    binaryType = "";
    readyState = FakeSocket.CONNECTING;
    sent: Uint8Array[] = [];
    #failSend = false;

    send(data: ArrayBufferView | ArrayBuffer): void {
        if (this.#failSend) throw new Error("send failed");
        const bytes = ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
        this.sent.push(Uint8Array.from(bytes));
    }

    failOnSend(): void {
        this.#failSend = true;
    }

    close(): void {
        this.serverClose(1000);
    }

    open(): void {
        this.readyState = FakeSocket.OPEN;
        this.dispatchEvent(new Event("open"));
    }

    serverClose(code = 1006): void {
        this.readyState = FakeSocket.CLOSED;
        const event = new Event("close") as Event & {
            code?: number;
            reason?: string;
        };
        event.code = code;
        event.reason = "";
        this.dispatchEvent(event);
    }

    message(data: ArrayBuffer | Blob): void {
        this.dispatchEvent(new MessageEvent("message", { data }));
    }
}

class DeferredBlob extends Blob {
    readonly started: Promise<void>;
    readonly #ready: Promise<void>;
    #markStarted!: () => void;
    #release!: () => void;

    constructor(value: string) {
        super([value]);
        this.started = new Promise((resolve) => {
            this.#markStarted = resolve;
        });
        this.#ready = new Promise((resolve) => {
            this.#release = resolve;
        });
    }

    release(): void {
        this.#release();
    }

    override async arrayBuffer(): Promise<ArrayBuffer> {
        this.#markStarted();
        await this.#ready;
        return await super.arrayBuffer();
    }
}

describe("web domain transport", () => {
    it("reports an unexpected persistent transport close", async () => {
        const clientChannel = new MemoryChannel();
        const serverChannel = new MemoryChannel();
        clientChannel.connect(serverChannel);
        serverChannel.connect(clientChannel);
        const server = new Endpoint({ host: "control" });
        const accepting = server.accept(serverChannel);
        const service = new Rpc(server.bind("server", "@control"), {
            hello: () => ({
                capabilities: ["request", "stream", "streamResume"],
                protocolVersion: CONTROL_PROTOCOL_VERSION,
            }),
        });
        const objectService = new Rpc(server.bind("object", "@control"), {
            invoke: () => ({ instanceCount: 0, ok: true }),
        });
        const domains = createWebDomainSession(async () => clientChannel);
        const closed = new Promise<string>((resolve) => {
            const unsubscribe = domains.server.subscribe(() => {
                const state = domains.server.state;
                if (state.status !== "offline") return;
                unsubscribe();
                resolve(state.failure?.message ?? "closed");
            });
        });
        await domains.server.connect();
        await accepting;

        serverChannel.close(new Error("transport lost"));

        expect(await closed).toBe("transport lost");
        service.close();
        objectService.close();
        server.close();
        domains.close();
    });

    it("enters WebRTC cooldown after an unexpected WebRTC drop and clears it on manual reconnect", async () => {
        const skipWebRtcFlags: boolean[] = [];
        const activeServers: Array<{
            channel: MemoryChannel;
            server: Endpoint;
            service: Rpc;
        }> = [];
        const hello = vi.fn(() => ({
            capabilities: ["request", "stream", "streamResume"],
            protocolVersion: CONTROL_PROTOCOL_VERSION,
        }));
        const createServerPair = () => {
            const clientChannel = new MemoryChannel();
            const serverChannel = new MemoryChannel();
            clientChannel.connect(serverChannel);
            serverChannel.connect(clientChannel);
            const server = new Endpoint({ host: "control" });
            void server.accept(serverChannel);
            const service = new Rpc(server.bind("server", "@control"), {
                hello,
            });
            new Rpc(server.bind("object", "@control"), {
                invoke: () => ({ instanceCount: 0, ok: true }),
            });
            activeServers.push({ channel: serverChannel, server, service });
            return clientChannel;
        };

        const domains = createWebDomainSession(async (_signal, options) => {
            const skip = options?.webrtc === false;
            skipWebRtcFlags.push(skip);
            options?.onLinkChange?.({
                candidateType: skip ? undefined : "srflx",
                mode: skip ? "relay" : "webrtc",
                rttMs: skip ? undefined : 120,
            });
            return createServerPair();
        });

        await domains.server.connect();
        expect(skipWebRtcFlags).toEqual([false]);
        expect(domains.transportLink?.mode).toBe("webrtc");

        // Unexpected mid-session WebRTC drop should trigger cooldown on next automatic connect.
        activeServers[0]!.channel.close(new Error("sctp closed"));
        await vi.waitFor(() => expect(hello).toHaveBeenCalledTimes(2));
        expect(domains.server.state.status).toBe("online");
        expect(skipWebRtcFlags).toEqual([false, true]);
        expect(domains.transportLink?.mode).toBe("relay");

        // Explicit user reconnect clears the cooldown so WebRTC is tried again.
        await domains.reconnect();
        expect(hello).toHaveBeenCalledTimes(3);
        expect(skipWebRtcFlags).toEqual([false, true, false]);
        expect(domains.transportLink?.mode).toBe("webrtc");

        domains.close();
        for (const entry of activeServers) {
            entry.service.close();
            entry.server.close();
        }
    });
});

class MemoryChannel implements Channel {
    closed = false;
    readonly #data = new Set<(data: Uint8Array) => void>();
    readonly #close = new Set<(error?: Error) => void>();
    #peer?: MemoryChannel;

    connect(peer: MemoryChannel): void {
        this.#peer = peer;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw new Error("channel closed");
        const peer = this.#peer;
        if (peer === undefined || peer.closed) throw new Error("peer closed");
        const copy = Uint8Array.from(data);
        queueMicrotask(() => {
            for (const listener of peer.#data) listener(copy);
        });
    }

    onData(listener: (data: Uint8Array) => void): () => void {
        this.#data.add(listener);
        return () => this.#data.delete(listener);
    }

    onClose(listener: (error?: Error) => void): () => void {
        this.#close.add(listener);
        return () => this.#close.delete(listener);
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.closed = true;
        for (const listener of this.#close) listener(error);
        const peer = this.#peer;
        if (peer !== undefined && !peer.closed) {
            peer.closed = true;
            queueMicrotask(() => {
                for (const listener of peer.#close) listener(error);
            });
        }
    }
}
