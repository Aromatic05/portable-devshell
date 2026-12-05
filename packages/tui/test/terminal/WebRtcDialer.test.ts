import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
    Endpoint,
    Stream,
    type PeerLinkManager,
    type TerminalSessionDescriptor,
    type TerminalStreamMessage,
} from "@portable-devshell/shared";

import { ControlWebRtcBridge } from "../../../control/src/server/web/WebRtc.ts";
import {
    TuiDirectTerminalClient,
    type TuiDirectLinkMode,
} from "../../src/terminal/control/Direct.ts";
import { TuiControlTerminalPtyFactory } from "../../src/terminal/control/Pty.ts";
import { createPeerRoutedTerminalDialer, createTuiWebRtcDialer } from "../../src/terminal/control/WebRtcDialer.ts";

const WORKTREE_ROOT = resolve(import.meta.dirname, "../../../..");
const BINARY_NAME = process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker";

async function resolveTestWorkerBinary(): Promise<string | undefined> {
    const candidates = [
        ...(process.env.CARGO_TARGET_DIR === undefined
            ? []
            : [join(process.env.CARGO_TARGET_DIR, "debug", BINARY_NAME)]),
        join(WORKTREE_ROOT, "target", "debug", BINARY_NAME),
        join(WORKTREE_ROOT, "..", "..", "target", "debug", BINARY_NAME),
    ];
    for (const candidate of candidates) {
        try {
            await access(candidate);
            return candidate;
        } catch {
            // Try next candidate.
        }
    }
    return undefined;
}

const sampleSession: TerminalSessionDescriptor = {
    cols: 80,
    createdAt: "2026-12-04T00:00:00.000Z",
    generation: 1,
    instance: "worker-local",
    latestSeq: 1,
    rows: 24,
    state: "running",
    terminalId: "term-rtc-1",
    version: 1,
};

test("unified terminal dialer preserves another terminal's existing direct route", async () => {
    const scope = {
        terminalId: "term-a",
        generation: 1,
        allowTakeover: true,
        seqOffset: 0,
    };
    let upgrades = 0;
    const endpoint = {
        peerScopeFor: () => ({ metadata: { terminalScope: scope } }),
        hasPeer: () => true,
    } as unknown as Endpoint;
    const peerManager = {
        ensurePeer: async () => {
            upgrades++;
            return { state: "active" };
        },
    } as unknown as PeerLinkManager;
    const dial = createPeerRoutedTerminalDialer({
        endpoint,
        instance: "worker-a",
        peerManager,
    });
    await assert.rejects(dial({
        terminalId: "term-b",
        generation: 1,
        fromSeq: 0,
        signal: new AbortController().signal,
    }), /scoped to another terminal/);
    assert.equal(upgrades, 0, "must not replace another terminal's active route");
});

test("unified terminal dialer rejects a mismatched result from a shared negotiation", async () => {
    let scope: object | undefined;
    const endpoint = {
        peerScopeFor: () => scope === undefined ? undefined : ({ metadata: { terminalScope: scope } }),
        hasPeer: () => true,
    } as unknown as Endpoint;
    const peerManager = {
        ensurePeer: async () => {
            scope = { terminalId: "term-a", generation: 1, allowTakeover: true, seqOffset: 0 };
            return { state: "active" };
        },
    } as unknown as PeerLinkManager;
    const dial = createPeerRoutedTerminalDialer({
        endpoint,
        instance: "worker-a",
        peerManager,
    });
    await assert.rejects(dial({
        terminalId: "term-b",
        generation: 1,
        fromSeq: 0,
        signal: new AbortController().signal,
    }), /does not match the requested terminal scope/);
});

test("Real devshell-worker _webrtc-bridge delivers TUI terminal attach/output/input end-to-end over local UDP DTLS", { timeout: 20_000 }, async (t) => {
    const workerBin = await resolveTestWorkerBinary();
    if (workerBin === undefined) {
        t.skip("devshell-worker binary not built");
        return;
    }

    // Worker-side WebRTC acceptor running an Endpoint hosting the "terminal" port.
    const workerBridge = new ControlWebRtcBridge({ workerExecutable: workerBin });
    const workerInputs: string[] = [];
    const workerEndpoints: Endpoint[] = [];

    t.after(async () => {
        for (const ep of workerEndpoints) ep.close();
        await workerBridge.close();
    });

    const dialDirect = createTuiWebRtcDialer({
        instance: "worker-local",
        signalOffer: async ({ sdp }) => {
            const accepted = await workerBridge.acceptOffer({
                onOpen: (channel) => {
                    const ep = new Endpoint({ host: "worker-local" });
                    workerEndpoints.push(ep);
                    const stream = new Stream(ep.bind("terminal"));
                    stream.onOpen(async (incoming, name) => {
                        if (name !== "attach") return;
                        incoming.onData((msg) => {
                            const record = msg as {
                                name?: string;
                                payload?: { clientSeq?: number; data?: string };
                            };
                            if (
                                record.name === "input" &&
                                typeof record.payload?.data === "string"
                            ) {
                                workerInputs.push(record.payload.data);
                                void incoming.send({
                                    name: "inputAccepted",
                                    payload: {
                                        clientSeq: record.payload.clientSeq ?? 1,
                                        generation: 1,
                                        terminalId: "term-rtc-1",
                                        version: 1,
                                    },
                                });
                            }
                            if (record.name === "control") {
                                void incoming.send({
                                    name: "controlChanged",
                                    payload: {
                                        clientSeq: record.payload?.clientSeq ?? 0,
                                        humanControl: true,
                                        session: { ...sampleSession, humanControl: true },
                                    },
                                });
                            }
                        });
                        await incoming.send({
                            name: "seed",
                            payload: {
                                session: sampleSession,
                                snapshot: { data: "prompt$ ", seq: 1 },
                            },
                        });
                        await incoming.send({
                            name: "output",
                            payload: { data: "webrtc-direct-ok\r\n", seq: 2 },
                        });
                    });
                    ep.accept(channel);
                },
                sdp,
            });
            return { sdp: accepted.sdp };
        },
        workerExecutable: workerBin,
    });

    const modes: TuiDirectLinkMode[] = [];
    let relayClosed = false;
    let resolveRelayNext: ((msg: { kind: "closed" }) => void) | undefined;
    const client = new TuiDirectTerminalClient({
        connectTimeoutMs: 10_000,
        dialDirect,
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async () => ({
                ack: async () => {},
                close: () => {
                    relayClosed = true;
                    resolveRelayNext?.({ kind: "closed" });
                },
                next: () =>
                    relayClosed
                        ? Promise.resolve({ kind: "closed" as const })
                        : new Promise((resolveFn) => {
                              resolveRelayNext = resolveFn;
                          }),
                sendInput: async () => {},
                sendResize: async () => {},
            }),
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 0,
        generation: 1,
        takeover: true,
        terminalId: "term-rtc-1",
    });
    t.after(() => {
        attachment.close();
    });

    const first = await attachment.next();
    assert.equal(first.kind, "seed");
    let seenOutput = false;
    let seenControl = false;
    for (let i = 0; i < 2; i += 1) {
        const nextMsg = await attachment.next();
        if (nextMsg.kind === "output") {
            assert.equal(nextMsg.frame.data, "webrtc-direct-ok\r\n");
            seenOutput = true;
        } else if (nextMsg.kind === "controlChanged") {
            assert.equal(nextMsg.humanControl, true);
            seenControl = true;
        }
    }
    assert.equal(seenOutput, true);
    assert.equal(seenControl, true);
    assert.equal(relayClosed, true, "relay attachment must close after real WebRTC direct promotion");
    assert.deepEqual(modes, ["relay", "direct"]);

    await attachment.sendInput("whoami\n", {
        clientSeq: 1,
        generation: 1,
        terminalId: "term-rtc-1",
        version: 1,
    });
    const ack = await attachment.next();
    assert.equal(ack.kind, "inputAccepted");
    assert.deepEqual(workerInputs, ["whoami\n"]);

    attachment.close();
});

test("TuiControlTerminalPtyFactory auto-upgrades via directOffer and updates linkMode", async (t) => {
    const workerBin = await resolveTestWorkerBinary();
    if (workerBin === undefined) {
        t.skip("devshell-worker binary not built");
        return;
    }

    const workerBridge = new ControlWebRtcBridge({ workerExecutable: workerBin });
    const workerEndpoints: Endpoint[] = [];
    t.after(async () => {
        for (const ep of workerEndpoints) ep.close();
        await workerBridge.close();
    });

    let relayClosed = false;
    let resolveRelayNext: ((msg: TerminalStreamMessage) => void) | undefined;
    let relayStep = 0;
    const observedModes: Array<{ instance: string; mode: TuiDirectLinkMode }> =
        [];
    let linkModeNotifies = 0;

    const factory = new TuiControlTerminalPtyFactory({
        client: () => ({
            attach: async () => ({
                ack: async () => {},
                close: () => {
                    relayClosed = true;
                    resolveRelayNext?.({ kind: "closed" });
                },
                next: async () =>
                    relayStep++ === 0
                        ? { kind: "seed", session: sampleSession }
                        : new Promise((resolveFn) => {
                              resolveRelayNext = resolveFn;
                          }),
                sendInput: async () => {},
                sendResize: async () => {},
            }),
            directOffer: async ({ sdp }) => {
                const accepted = await workerBridge.acceptOffer({
                    onOpen: (channel) => {
                        const ep = new Endpoint({ host: "worker-local" });
                        workerEndpoints.push(ep);
                        const streamServer = new Stream(ep.bind("terminal"));
                        streamServer.onOpen(async (incoming, name) => {
                            if (name !== "attach") return;
                            incoming.onData((msg) => {
                                const record = msg as {
                                    name?: string;
                                    payload?: { clientSeq?: number };
                                };
                                if (record.name === "control") {
                                    void incoming.send({
                                        name: "controlChanged",
                                        payload: {
                                            clientSeq: record.payload?.clientSeq ?? 0,
                                            humanControl: true,
                                            session: { ...sampleSession, humanControl: true },
                                        },
                                    });
                                }
                            });
                            await incoming.send({
                                name: "seed",
                                payload: { session: sampleSession },
                            });
                            await incoming.send({
                                name: "output",
                                payload: {
                                    data: "factory-direct-ok\r\n",
                                    seq: 1,
                                },
                            });
                        });
                        ep.accept(channel);
                    },
                    sdp,
                });
                return { sdp: accepted.sdp };
            },
            kill: async () => sampleSession,
            open: async () => sampleSession,
        }),
        direct: {
            enabled: true,
            onLinkModeChange: (instance, mode) =>
                observedModes.push({ instance, mode }),
            workerExecutable: workerBin,
        },
        workspaceForInstance: () => "/workspace",
    });

    const off = factory.subscribeLinkMode(() => {
        linkModeNotifies += 1;
    });
    t.after(off);

    const pty = factory.create("worker-local")("worker-local", [], {
        columns: 80,
        environment: {},
        rows: 24,
    });
    t.after(() => pty.kill());

    let received = "";
    await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(
            () => rejectReady(new Error("Timed out waiting for direct PTY output")),
            5_000,
        );
        pty.onData((chunk) => {
            received += chunk;
            if (received.includes("factory-direct-ok")) {
                clearTimeout(timer);
                resolveReady();
            }
        });
    });

    assert.equal(factory.linkMode("worker-local"), "direct");
    assert.equal(relayClosed, true);
    assert.ok(linkModeNotifies >= 2);
    assert.deepEqual(observedModes, [
        { instance: "worker-local", mode: "relay" },
        { instance: "worker-local", mode: "direct" },
    ]);
});
