import assert from "node:assert/strict";
import { ChannelBase, type Channel } from "@portable-devshell/shared";
import type {
    ControlAcceptedChannel,
    ControlTransportAdmission,
    ControlTransportListener,
} from "../../src/server/transport/channel/Listener.ts";

export class MemoryChannel extends ChannelBase {
    peer?: MemoryChannel;

    bind(peer: MemoryChannel): void {
        this.peer = peer;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw this.closeError("Memory channel is closed.");
        const peer = this.peer;
        if (!peer) throw new Error("Memory channel peer is not bound.");
        if (peer.closed) throw peer.closeError("Memory channel peer is closed.");
        const copy = Uint8Array.from(data);
        queueMicrotask(() => {
            if (!peer.closed) peer.emitData(copy);
        });
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.finish(error);
        const peer = this.peer;
        this.peer = undefined;
        if (peer && !peer.closed) peer.close(error);
    }
}

export function createMemoryChannelPair(): [MemoryChannel, MemoryChannel] {
    const a = new MemoryChannel();
    const b = new MemoryChannel();
    a.bind(b);
    b.bind(a);
    return [a, b];
}

export class MemoryControlTransportListener implements ControlTransportListener {
    readonly #admission: ControlTransportAdmission;
    #accept?: (connection: ControlAcceptedChannel) => void;
    closed = false;
    started = false;

    constructor(
        admission: ControlTransportAdmission = {
            allowedPeers: ["cli", "tui"],
            subject: { id: "uid:test", kind: "local-owner" },
        },
    ) {
        this.#admission = admission;
    }

    async start(accept: (connection: ControlAcceptedChannel) => void): Promise<void> {
        assert.equal(this.started, false);
        this.started = true;
        this.#accept = accept;
    }

    async close(): Promise<void> {
        this.closed = true;
        this.#accept = undefined;
    }

    connect(admission: ControlTransportAdmission = this.#admission): Channel {
        if (!this.#accept) throw new Error("Provider is not started.");
        const [client, server] = createMemoryChannelPair();
        this.#accept({ admission, channel: server });
        return client;
    }
}

export class CallbackChannel extends ChannelBase {
    readonly #send: (data: Uint8Array) => Promise<void>;
    readonly #closeTransport: () => void;
    #writeTail: Promise<void> = Promise.resolve();

    constructor(send: (data: Uint8Array) => Promise<void>, closeTransport: () => void = () => {}) {
        super();
        this.#send = send;
        this.#closeTransport = closeTransport;
    }

    write(data: Uint8Array): Promise<void> {
        if (this.closed) return Promise.reject(new Error("Worker channel is closed."));
        const copy = Uint8Array.from(data);
        const operation = this.#writeTail.then(() => this.#send(copy));
        this.#writeTail = operation.catch(() => undefined);
        return operation;
    }

    async drain(): Promise<void> {
        for (;;) {
            const tail = this.#writeTail;
            await tail;
            if (tail === this.#writeTail) return;
        }
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.#closeTransport();
        this.finish(error);
    }

    emit(data: Uint8Array): void {
        this.emitData(data);
    }

    override finish(error?: Error): void {
        super.finish(error);
    }
}
