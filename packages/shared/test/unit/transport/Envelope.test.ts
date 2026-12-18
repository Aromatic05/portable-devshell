import assert from "node:assert/strict";
import test from "node:test";

import { type Channel } from "@portable-devshell/shared";
import { EnvelopeCodec, type Envelope } from "@portable-devshell/shared/testing";
import { encodeWireEnvelope } from "../../../src/transport/envelope/Wire.js";

class FragmentChannel implements Channel {
    readonly #closeListeners = new Set<(error?: Error) => void>();
    readonly #dataListeners = new Set<(data: Uint8Array) => void>();
    #closed = false;
    #peer?: FragmentChannel;

    get closed(): boolean {
        return this.#closed;
    }

    connect(peer: FragmentChannel): void {
        this.#peer = peer;
    }

    async write(data: Uint8Array): Promise<void> {
        const peer = this.#peer;
        if (this.#closed || peer === undefined || peer.#closed)
            throw new Error("Channel is closed.");
        for (const byte of data) peer.#accept(Uint8Array.of(byte));
    }

    onData(listener: (data: Uint8Array) => void): () => void {
        this.#dataListeners.add(listener);
        return () => this.#dataListeners.delete(listener);
    }

    onClose(listener: (error?: Error) => void): () => void {
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    close(error?: Error): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const listener of this.#closeListeners) listener(error);
        if (this.#peer !== undefined) this.#peer.#remoteClose(error);
    }

    inject(data: Uint8Array): void {
        this.#accept(data);
    }

    #accept(data: Uint8Array): void {
        if (this.#closed) return;
        for (const listener of this.#dataListeners) listener(data);
    }

    #remoteClose(error?: Error): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const listener of this.#closeListeners) listener(error);
    }
}

test("EnvelopeCodec restores byte-at-a-time fragmentation", async () => {
    const left = new FragmentChannel();
    const right = new FragmentChannel();
    left.connect(right);
    right.connect(left);
    const sender = new EnvelopeCodec(left);
    const receiver = new EnvelopeCodec(right);
    const received = new Promise<Envelope>((resolve) => receiver.onEnvelope(resolve));
    const envelope: Envelope = {
        source: { host: "a", port: "tool" },
        dest: { host: "b", port: "tool" },
        packet: { protocol: "event", name: "progress", message: { value: 1 } },
    };
    await sender.send(envelope);
    assert.deepEqual(await received, envelope);
});

test("EnvelopeCodec preserves raw Stream DATA bytes", async () => {
    const left = new FragmentChannel();
    const right = new FragmentChannel();
    left.connect(right);
    right.connect(left);
    const sender = new EnvelopeCodec(left);
    const receiver = new EnvelopeCodec(right);
    const received = new Promise<Envelope>((resolve) => receiver.onEnvelope(resolve));
    const envelope: Envelope = {
        source: { host: "a", port: "process" },
        dest: { host: "b", port: "process" },
        packet: {
            protocol: "stream",
            type: "data",
            id: "stream-1",
            seq: 1,
            bytes: Uint8Array.of(0, 1, 2, 254, 255),
        },
    };
    await sender.send(envelope);
    assert.deepEqual(await received, envelope);
});

test("Envelope encoding preserves the length-delimited UTF-8 wire representation", () => {
    const encoded = encodeWireEnvelope({
        source: { host: "a", port: "tool" },
        dest: { host: "b", port: "tool" },
        packet: {
            protocol: "event",
            name: "progress",
            message: { text: "\u4e2d\u6587\ud83d\ude00\ud800" },
        },
    });
    assert.equal(
        Buffer.from(encoded).toString("hex"),
        "660a090a01611204746f6f6c12090a01621204746f6f6c1a4e0a4c7b2270726f746f636f6c223a226576656e74222c226e616d65223a2270726f6772657373222c226d657373616765223a7b2274657874223a22e4b8ade69687f09f98805c7564383030227d7d",
    );
});

test("EnvelopeCodec preserves an unread tail after releasing an oversized receive buffer", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const channel = new FragmentChannel();
    const codec = new EnvelopeCodec(channel);
    const received: Envelope[] = [];
    codec.onEnvelope((envelope) => received.push(envelope));
    const large: Envelope = {
        source: { host: "a", port: "process" },
        dest: { host: "b", port: "process" },
        packet: {
            protocol: "stream",
            type: "data",
            id: "stream-1",
            seq: 1,
            bytes: new Uint8Array(512 * 1024).fill(42),
        },
    };
    const small: Envelope = {
        source: large.source,
        dest: large.dest,
        packet: { protocol: "event", name: "progress", message: { value: 2 } },
    };
    const encoded = encodeWireEnvelope(large);
    const tail = encodeWireEnvelope(small);
    const combined = new Uint8Array(encoded.byteLength + 2);
    combined.set(encoded);
    combined.set(tail.subarray(0, 2), encoded.byteLength);
    for (let offset = 0; offset < combined.byteLength; offset += 64 * 1024)
        channel.inject(combined.subarray(offset, offset + 64 * 1024));
    assert.deepEqual(received, [large]);
    t.mock.timers.tick(250);
    channel.inject(tail.subarray(2));
    channel.inject(tail);
    assert.deepEqual(received, [large, small, small]);
    assert.equal(channel.closed, false);
});

test("EnvelopeCodec closes malformed wire envelopes", async () => {
    const channel = new FragmentChannel();
    const codec = new EnvelopeCodec(channel);
    const closed = new Promise<Error | undefined>((resolve) => codec.onClose(resolve));
    channel.inject(Uint8Array.of(0));
    assert.match((await closed)?.message ?? "", /Envelope source/u);
});

test("oversized outgoing Envelope logs only size and route metadata", async (t) => {
    const warning = t.mock.method(console, "warn", () => undefined);
    const codec = new EnvelopeCodec(new FragmentChannel());
    const envelope: Envelope = {
        source: { host: "server", port: "process" },
        dest: { host: "ui", port: "process" },
        packet: {
            protocol: "event",
            name: "huge",
            message: { secret: "private-content" + "x".repeat(16 * 1024 * 1024) },
        },
    };
    await assert.rejects(codec.send(envelope), /Envelope exceeds 16777216 bytes/u);
    assert.equal(warning.mock.callCount(), 1);
    const [description, detail] = warning.mock.calls[0]!.arguments;
    assert.match(String(description), /rejected on send/u);
    assert.equal((detail as { sourcePort?: string }).sourcePort, "process");
    assert.equal((detail as { destPort?: string }).destPort, "process");
    assert.ok((detail as { sizeBytes: number }).sizeBytes > 16 * 1024 * 1024);
    assert.ok(!JSON.stringify(detail).includes("private-content"));
});

test("oversized inbound Envelope logs the declared byte count", async (t) => {
    const warning = t.mock.method(console, "warn", () => undefined);
    const channel = new FragmentChannel();
    const codec = new EnvelopeCodec(channel);
    const closed = new Promise<Error | undefined>((resolve) => codec.onClose(resolve));
    channel.inject(Uint8Array.of(0x81, 0x80, 0x80, 0x08));
    assert.match((await closed)?.message ?? "", /Envelope exceeds 16777216 bytes/u);
    assert.equal(warning.mock.callCount(), 1);
    const [, detail] = warning.mock.calls[0]!.arguments;
    assert.equal((detail as { sizeBytes: number }).sizeBytes, 16 * 1024 * 1024 + 1);
});
