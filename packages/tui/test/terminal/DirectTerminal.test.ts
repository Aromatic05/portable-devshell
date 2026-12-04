import assert from "node:assert/strict";
import test from "node:test";

import type {
    TerminalAttachInput,
    TerminalAttachment,
    TerminalSessionDescriptor,
    TerminalStreamMessage,
} from "@portable-devshell/shared";

import {
    TuiDirectTerminalClient,
    type TuiDirectLinkMode,
} from "../../src/terminal/control/Direct.ts";

class MockAttachment implements TerminalAttachment {
    readonly #queue: TerminalStreamMessage[] = [];
    readonly #waiters: Array<(msg: TerminalStreamMessage) => void> = [];
    readonly inputs: string[] = [];
    readonly resizes: Array<{ cols: number; rows: number }> = [];
    closed = false;

    push(message: TerminalStreamMessage): void {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(message);
        else this.#queue.push(message);
    }

    async ack(): Promise<void> {}

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.push({ kind: "closed" });
    }

    next(): Promise<TerminalStreamMessage> {
        const item = this.#queue.shift();
        if (item !== undefined) return Promise.resolve(item);
        return new Promise((resolve) => this.#waiters.push(resolve));
    }

    async sendInput(data: string): Promise<void> {
        this.inputs.push(data);
    }

    async sendResize(cols: number, rows: number): Promise<void> {
        this.resizes.push({ cols, rows });
    }
}

const sampleSession: TerminalSessionDescriptor = {
    cols: 80,
    createdAt: "2026-12-04T00:00:00.000Z",
    generation: 1,
    instance: "worker-a",
    latestSeq: 1,
    rows: 24,
    state: "running",
    terminalId: "term-1",
    version: 1,
};

test("TuiDirectTerminalClient upgrades Make-Before-Break, deduplicates overlapping seqs, and routes input directly", async () => {
    const relayStream = new MockAttachment();
    const directStream = new MockAttachment();
    const modes: TuiDirectLinkMode[] = [];

    let releaseDirect!: (stream: TerminalAttachment) => void;
    const directPromise = new Promise<TerminalAttachment>((resolve) => {
        releaseDirect = resolve;
    });

    const client = new TuiDirectTerminalClient({
        dialDirect: () => directPromise,
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async () => relayStream,
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-1",
    });

    // Initial relay frame arrives immediately.
    relayStream.push({ kind: "seed", session: sampleSession, snapshot: { data: "$ ", seq: 1 } });
    relayStream.push({ frame: { data: "hello ", seq: 2 }, kind: "output" });
    assert.equal((await attachment.next()).kind, "seed");
    const firstOut = await attachment.next();
    assert.equal(firstOut.kind, "output");
    assert.equal(firstOut.frame.data, "hello ");

    // Direct stream connects and sends overlapping seq=2 plus new seq=3.
    releaseDirect(directStream);
    directStream.push({ frame: { data: "hello ", seq: 2 }, kind: "output" });
    directStream.push({ frame: { data: "world", seq: 3 }, kind: "output" });

    const secondOut = await attachment.next();
    assert.equal(secondOut.kind, "output");
    assert.equal(secondOut.frame.seq, 3);
    assert.equal(secondOut.frame.data, "world");
    assert.equal(relayStream.closed, true, "relay attachment must close after direct promotion");
    assert.deepEqual(modes, ["relay", "direct"]);

    // Subsequent input routes straight to direct stream, never relay.
    await attachment.sendInput("ls\n", {
        clientSeq: 1,
        generation: 1,
        terminalId: "term-1",
        version: 1,
    });
    assert.deepEqual(directStream.inputs, ["ls\n"]);
    assert.deepEqual(relayStream.inputs, []);
    attachment.close();
});

test("TuiDirectTerminalClient falls back seamlessly to relay with fromSeq = highestSeq + 1 when direct drops", async () => {
    const firstRelay = new MockAttachment();
    const fallbackRelay = new MockAttachment();
    const directStream = new MockAttachment();
    const modes: TuiDirectLinkMode[] = [];
    const relayAttachInputs: TerminalAttachInput[] = [];

    const client = new TuiDirectTerminalClient({
        dialDirect: async () => directStream,
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async (input) => {
                relayAttachInputs.push(input);
                return relayAttachInputs.length === 1 ? firstRelay : fallbackRelay;
            },
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-1",
    });

    directStream.push({ frame: { data: "direct-1", seq: 1 }, kind: "output" });
    const msg1 = await attachment.next();
    assert.equal(msg1.kind, "output");
    assert.equal(msg1.frame.data, "direct-1");

    // Simulate abrupt direct UDP drop.
    directStream.push({ error: new Error("ICE disconnected"), kind: "closed" });
    fallbackRelay.push({ frame: { data: "relay-2", seq: 2 }, kind: "output" });

    const msg2 = await attachment.next();
    assert.equal(msg2.kind, "output");
    assert.equal(msg2.frame.seq, 2);
    assert.equal(msg2.frame.data, "relay-2");
    assert.equal(relayAttachInputs.length, 2);
    assert.equal(relayAttachInputs[1]?.fromSeq, 1);
    assert.deepEqual(modes, ["relay", "direct", "relay"]);
    attachment.close();
});

test("TuiDirectTerminalClient keeps relay untouched when direct dial times out", async () => {
    const relayStream = new MockAttachment();
    const modes: TuiDirectLinkMode[] = [];
    let aborted = false;

    const client = new TuiDirectTerminalClient({
        connectTimeoutMs: 40,
        dialDirect: ({ signal }) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => {
                    aborted = true;
                    reject(new Error("aborted"));
                });
            }),
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async () => relayStream,
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-1",
    });

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(aborted, true);
    assert.equal(relayStream.closed, false);

    relayStream.push({ frame: { data: "still-alive", seq: 1 }, kind: "output" });
    const msg = await attachment.next();
    assert.equal(msg.kind, "output");
    assert.equal(msg.frame.data, "still-alive");
    assert.deepEqual(modes, ["relay"]);
    attachment.close();
});

test("TuiDirectTerminalClient drains in-flight relay operation ACKs before closing relay on promotion", async () => {
    const relayStream = new MockAttachment();
    const directStream = new MockAttachment();
    let releaseDirect!: () => void;
    const directGate = new Promise<void>((resolve) => {
        releaseDirect = resolve;
    });

    const client = new TuiDirectTerminalClient({
        dialDirect: async () => {
            await directGate;
            return directStream;
        },
        relay: {
            attach: async () => relayStream,
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-1",
    });

    // Send input while still on relay (in-flight before direct promotes).
    await attachment.sendInput("ls\n", {
        clientSeq: 7,
        generation: 1,
        terminalId: "term-1",
        version: 1,
    });

    // Promote direct before relay ACK for clientSeq=7 arrives.
    releaseDirect();
    directStream.push({ frame: { data: "direct-out", seq: 1 }, kind: "output" });
    const outMsg = await attachment.next();
    assert.equal(outMsg.kind, "output");
    assert.equal(relayStream.closed, false, "relay must stay open while clientSeq=7 ACK is pending");

    // Relay delivers the in-flight ACK -> forwarded to TUI and relay closes cleanly.
    relayStream.push({
        clientSeq: 7,
        identity: { generation: 1, terminalId: "term-1", version: 1 },
        kind: "inputAccepted",
    });
    const ackMsg = await attachment.next();
    assert.equal(ackMsg.kind, "inputAccepted");
    assert.equal(ackMsg.clientSeq, 7);
    assert.equal(relayStream.closed, true, "relay must close once pending ACKs drain");
    attachment.close();
});
