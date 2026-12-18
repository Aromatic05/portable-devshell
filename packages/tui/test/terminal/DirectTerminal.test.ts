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
    // Gate 1 holds promotion until relay drains clientSeq=7 ACK.
    releaseDirect();
    directStream.push({ frame: { data: "direct-out", seq: 1 }, kind: "output" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
        relayStream.closed,
        false,
        "relay must stay open while clientSeq=7 ACK is pending",
    );

    // Relay delivers the in-flight ACK -> forwarded to TUI and relay closes cleanly.
    relayStream.push({
        clientSeq: 7,
        identity: { generation: 1, terminalId: "term-1", version: 1 },
        kind: "inputAccepted",
    });
    const ackMsg = await attachment.next();
    assert.equal(ackMsg.kind, "inputAccepted");
    assert.equal(ackMsg.clientSeq, 7);
    const outMsg = await attachment.next();
    assert.equal(outMsg.kind, "output");
    assert.equal(outMsg.frame.data, "direct-out");
    assert.equal(relayStream.closed, true, "relay must close once pending ACKs drain");
    attachment.close();
});

test("TuiDirectTerminalClient preserves fallback snapshot and buffers writes during fallback", async () => {
    const firstRelay = new MockAttachment();
    const fallbackRelay = new MockAttachment();
    const directStream = new MockAttachment();
    let releaseFallback!: () => void;
    const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
    });
    let attachCount = 0;

    const client = new TuiDirectTerminalClient({
        dialDirect: async () => directStream,
        relay: {
            attach: async () => {
                attachCount += 1;
                if (attachCount === 1) return firstRelay;
                await fallbackGate;
                return fallbackRelay;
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

    directStream.push({
        kind: "seed",
        session: sampleSession,
        snapshot: { data: "init", seq: 1 },
    });
    const seedMsg = await attachment.next();
    assert.equal(seedMsg.kind, "seed");

    // Trigger fallback while fallback relay attach is still pending.
    directStream.push({ error: new Error("ICE lost"), kind: "closed" });
    await new Promise((r) => setTimeout(r, 10));

    // Write during fallback must wait for fallback relay instead of failing on closed direct.
    const writePromise = attachment.sendInput("after-drop\n", {
        clientSeq: 9,
        generation: 1,
        terminalId: "term-1",
        version: 1,
    });

    releaseFallback();
    await writePromise;
    assert.deepEqual(fallbackRelay.inputs, ["after-drop\n"]);

    // Fallback relay emits a seed carrying a newer screen snapshot (seq=5).
    // P1-03: Must be delivered as controlChanged with snapshot, never silently dropped.
    fallbackRelay.push({
        kind: "seed",
        session: { ...sampleSession, latestSeq: 5, version: 2 },
        snapshot: { data: "FULL_SCREEN_RESET", seq: 5 },
    });
    const resyncMsg = await attachment.next();
    assert.equal(resyncMsg.kind, "controlChanged");
    assert.equal(resyncMsg.snapshot?.seq, 5);
    assert.equal(resyncMsg.snapshot?.data, "FULL_SCREEN_RESET");
    assert.equal(resyncMsg.session.version, 2);
    attachment.close();
});

test("TuiDirectTerminalClient reconciles reverted terminal size and version during direct control handoff", async () => {
    const relayStream = new MockAttachment();
    const directStream = new MockAttachment();
    const directResizes: Array<{ cols: number; rows: number; version: number }> = [];
    let releaseDirect!: () => void;
    const directGate = new Promise<void>((resolve) => {
        releaseDirect = resolve;
    });

    const directWithControl: TerminalAttachment = {
        ack: () => directStream.ack(),
        close: () => directStream.close(),
        next: () => directStream.next(),
        sendControl: async (takeover, command) => {
            // Simulate Process Host reverting size to 80x24 and bumping version to 2 on Relay release.
            directStream.push({
                clientSeq: command.clientSeq,
                humanControl: takeover,
                kind: "controlChanged",
                session: { ...sampleSession, cols: 80, rows: 24, version: 2 },
                snapshot: { data: "reverted-screen", seq: 2 },
            });
        },
        sendInput: (data) => directStream.sendInput(data),
        sendResize: async (cols, rows, cmd) => {
            directResizes.push({ cols, rows, version: cmd.version });
            directStream.push({
                clientSeq: cmd.clientSeq,
                identity: {
                    generation: cmd.generation,
                    terminalId: cmd.terminalId,
                    version: cmd.version + 1,
                },
                kind: "resized",
            });
        },
    };

    const client = new TuiDirectTerminalClient({
        dialDirect: async () => {
            await directGate;
            return directWithControl;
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

    // User resizes on Relay to 120x40 before Direct finishes dialing.
    await attachment.sendResize(120, 40, {
        clientSeq: 1,
        generation: 1,
        terminalId: "term-1",
        version: 1,
    });
    relayStream.push({
        clientSeq: 1,
        identity: { generation: 1, terminalId: "term-1", version: 2 },
        kind: "resized",
    });
    const relayResized = await attachment.next();
    assert.equal(relayResized.kind, "resized");

    // Direct connects; handoff must detect 80x24 revert and re-apply 120x40 using version 2 -> 3.
    releaseDirect();
    directStream.push({ kind: "seed", session: sampleSession });

    const collected: TerminalStreamMessage[] = [];
    for (let i = 0; i < 3; i += 1) {
        collected.push(await attachment.next());
    }
    assert.deepEqual(directResizes, [{ cols: 120, rows: 40, version: 2 }]);
    const finalSync = collected.find(
        (m) => m.kind === "controlChanged" && m.session.cols === 120 && m.session.rows === 40,
    );
    assert.ok(finalSync !== undefined && finalSync.kind === "controlChanged");
    assert.equal(finalSync.session.version, 3);
    attachment.close();
});

test("TuiDirectTerminalClient aborts direct upgrade and re-attaches relay when control handoff is rejected", async () => {
    const firstRelay = new MockAttachment();
    const reattachedRelay = new MockAttachment();
    const directStream = new MockAttachment();
    const errors: string[] = [];
    const modes: TuiDirectLinkMode[] = [];
    let relayCount = 0;

    const directRejectingControl: TerminalAttachment = {
        ack: () => directStream.ack(),
        close: () => directStream.close(),
        next: () => directStream.next(),
        sendControl: async (_takeover, command) => {
            directStream.push({
                clientSeq: command.clientSeq,
                error: "another participant controls this terminal",
                humanControl: false,
                kind: "controlChanged",
                session: sampleSession,
            });
        },
        sendInput: (data) => directStream.sendInput(data),
        sendResize: (c, r) => directStream.sendResize(c, r),
    };

    const client = new TuiDirectTerminalClient({
        dialDirect: async () => directRejectingControl,
        onDirectError: (err) => errors.push(err.message),
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async () => (++relayCount === 1 ? firstRelay : reattachedRelay),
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

    directStream.push({ kind: "seed", session: sampleSession });
    reattachedRelay.push({ frame: { data: "back-on-relay", seq: 1 }, kind: "output" });

    const msg = await attachment.next();
    assert.equal(msg.kind, "output");
    assert.equal(msg.frame.data, "back-on-relay");
    assert.equal(directStream.closed, true);
    assert.equal(relayCount, 2);
    assert.ok(errors.some((e) => e.includes("another participant controls this terminal")));
    assert.deepEqual(modes, ["relay", "relay"]);
    attachment.close();
});

test("TuiDirectTerminalClient clears pending relay ops on send failure and releases direct control if relay released takeover mid-dial", async () => {
    // 1. A failed relay send must clear #pendingRelayOps so direct promotion does not stall on drain.
    const relayFailStream = new MockAttachment();
    const directFastStream = new MockAttachment();
    let releaseFastDirect!: () => void;
    const fastDirectGate = new Promise<void>((r) => {
        releaseFastDirect = r;
    });
    const failingRelay: TerminalAttachment = {
        ack: () => relayFailStream.ack(),
        close: () => relayFailStream.close(),
        next: () => relayFailStream.next(),
        sendInput: async () => {
            throw new Error("relay write failed");
        },
        sendResize: async () => {
            throw new Error("relay resize failed");
        },
        sendControl: async () => {
            throw new Error("relay control failed");
        },
    };
    const fastClient = new TuiDirectTerminalClient({
        dialDirect: async () => {
            await fastDirectGate;
            return directFastStream;
        },
        relay: {
            attach: async () => failingRelay,
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });
    const fastAttach = await fastClient.attach({
        fromSeq: 0,
        generation: 1,
        takeover: false,
        terminalId: "term-1",
    });
    await assert.rejects(
        () =>
            fastAttach.sendInput("x", {
                clientSeq: 11,
                generation: 1,
                terminalId: "term-1",
                version: 1,
            }),
        /relay write failed/,
    );
    await assert.rejects(
        () =>
            fastAttach.sendResize(100, 30, {
                clientSeq: 12,
                generation: 1,
                terminalId: "term-1",
                version: 1,
            }),
        /relay resize failed/,
    );
    await assert.rejects(
        () =>
            fastAttach.sendControl!(true, {
                clientSeq: 13,
                generation: 1,
                terminalId: "term-1",
                version: 1,
            }),
        /relay control failed/,
    );
    const promotedStart = Date.now();
    releaseFastDirect();
    directFastStream.push({ frame: { data: "promoted-fast", seq: 1 }, kind: "output" });
    const fastMsg = await fastAttach.next();
    assert.equal(fastMsg.kind, "output");
    assert.equal(fastMsg.frame.data, "promoted-fast");
    assert.ok(
        Date.now() - promotedStart < 2_000,
        "promotion must not wait for 5s relay drain after failed sends",
    );
    fastAttach.close();

    // 2. If Direct was dialed with takeover=true and user released control on Relay before promotion,
    //    promotion explicitly calls direct.sendControl(false, ...).
    const relayReleaseStream = new MockAttachment();
    const directReleaseStream = new MockAttachment();
    const directControlCalls: boolean[] = [];
    let releaseDirect2!: () => void;
    const directGate2 = new Promise<void>((r) => {
        releaseDirect2 = r;
    });
    const relayWithControl: TerminalAttachment = {
        ack: () => relayReleaseStream.ack(),
        close: () => relayReleaseStream.close(),
        next: () => relayReleaseStream.next(),
        sendControl: async (takeover, command) => {
            relayReleaseStream.push({
                clientSeq: command.clientSeq,
                humanControl: takeover,
                kind: "controlChanged",
                session: { ...sampleSession, version: 2 },
            });
        },
        sendInput: (d) => relayReleaseStream.sendInput(d),
        sendResize: (c, r) => relayReleaseStream.sendResize(c, r),
    };
    const directWithControl: TerminalAttachment = {
        ack: () => directReleaseStream.ack(),
        close: () => directReleaseStream.close(),
        next: () => directReleaseStream.next(),
        sendControl: async (takeover) => {
            directControlCalls.push(takeover);
        },
        sendInput: (d) => directReleaseStream.sendInput(d),
        sendResize: (c, r) => directReleaseStream.sendResize(c, r),
    };
    const releaseClient = new TuiDirectTerminalClient({
        dialDirect: async (input) => {
            assert.equal(input.takeover, true);
            await directGate2;
            return directWithControl;
        },
        relay: {
            attach: async () => relayWithControl,
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });
    const releaseAttach = await releaseClient.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-1",
    });
    // User releases control on Relay while Direct is still dialing.
    await releaseAttach.sendControl!(false, {
        clientSeq: 21,
        generation: 1,
        terminalId: "term-1",
        version: 1,
    });
    const ctrlMsg = await releaseAttach.next();
    assert.equal(ctrlMsg.kind, "controlChanged");
    assert.equal(ctrlMsg.humanControl, false);

    // Direct finishes dialing -> promotion must release control on Direct.
    releaseDirect2();
    directReleaseStream.push({ frame: { data: "observer-mode", seq: 1 }, kind: "output" });
    const outMsg = await releaseAttach.next();
    assert.equal(outMsg.kind, "output");
    assert.equal(outMsg.frame.data, "observer-mode");
    assert.deepEqual(directControlCalls, [false]);
    releaseAttach.close();
});
