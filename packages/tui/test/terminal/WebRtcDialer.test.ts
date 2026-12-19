import assert from "node:assert/strict";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
    ChannelBase,
    Endpoint,
    Stream,
    type PeerLinkManager,
    type TerminalSessionDescriptor,
    type TerminalStreamMessage,
} from "@portable-devshell/shared";

import { ControlWebRtcBridge } from "../../../control/src/server/web/WebRtc.ts";
import { PeerTrustAuthority } from "../../../control/src/server/peer/Coordinator.ts";
import {
    TuiDirectTerminalClient,
    type TuiDirectLinkMode,
} from "../../src/terminal/control/Direct.ts";
import { TuiControlTerminalPtyFactory } from "../../src/terminal/control/Pty.ts";
import {
    createPeerRoutedTerminalDialer,
    createTuiWebRtcDialer,
    createWorkerBridgePeerDialer,
} from "../../src/terminal/control/WebRtcDialer.ts";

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

test("unified terminal dialer authorizes each terminal without replacing the host route", async () => {
    const requested: string[] = [];
    const upgrades: unknown[] = [];
    const endpoint = {
        connect: async (host: string, port: string) => {
            assert.equal(host, "worker-a");
            assert.equal(port, "terminal");
            throw new Error("attach reached");
        },
    } as unknown as Endpoint;
    const peerManager = {
        ensurePeer: async (_host: string, options: { force?: boolean }) => {
            upgrades.push(options.force);
            return { state: "active" };
        },
    } as unknown as PeerLinkManager;
    const dial = createPeerRoutedTerminalDialer({
        endpoint,
        instance: "worker-a",
        peerManager,
        resolveTerminalScope: async ({ terminalId, generation }) => {
            requested.push(terminalId);
            return { terminalId, generation, allowTakeover: true, seqOffset: 0 };
        },
    });
    for (const terminalId of ["term-a", "term-b"])
        await assert.rejects(
            dial({ terminalId, generation: 1, fromSeq: 0, signal: new AbortController().signal }),
            /attach reached/,
        );
    assert.deepEqual(requested, ["term-a", "term-b"]);
    assert.deepEqual(upgrades, [undefined, undefined]);
});

test("unified terminal dialer uses secure gateway when direct route is unavailable", async () => {
    const endpoint = {
        connect: async () => {
            throw new Error("gateway attach reached");
        },
    } as unknown as Endpoint;
    const peerManager = {
        ensurePeer: async () => {
            throw new Error("direct unavailable");
        },
    } as unknown as PeerLinkManager;
    const dial = createPeerRoutedTerminalDialer({
        endpoint,
        instance: "worker-a",
        peerManager,
        resolveTerminalScope: async ({ terminalId, generation }) => ({
            terminalId,
            generation,
            allowTakeover: true,
            seqOffset: 0,
        }),
    });
    await assert.rejects(
        dial({
            terminalId: "term-b",
            generation: 1,
            fromSeq: 0,
            signal: new AbortController().signal,
        }),
        /gateway attach reached/,
    );
});

test("unified terminal dialer reports relay linkMode when direct peer falls back to secure gateway", async (t) => {
    class MemoryChannel extends ChannelBase {
        peer?: MemoryChannel;
        async write(data: Uint8Array): Promise<void> {
            if (this.closed) throw new Error("Channel closed.");
            const copy = Uint8Array.from(data);
            queueMicrotask(() => {
                if (!this.peer?.closed) this.peer?.emitData(copy);
            });
        }
        close(error?: Error): void {
            if (this.closed) return;
            this.finish(error);
            const peer = this.peer;
            this.peer = undefined;
            if (peer && !peer.closed) queueMicrotask(() => peer.close(error));
        }
    }
    const clientCh = new MemoryChannel();
    const serverCh = new MemoryChannel();
    clientCh.peer = serverCh;
    serverCh.peer = clientCh;

    const gateway = new Endpoint({ host: "worker-a" });
    const endpoint = new Endpoint({
        host: "tui-local",
        connectChannel: async () => clientCh,
    });
    t.after(() => {
        endpoint.close();
        gateway.close();
    });
    const accepted = gateway.accept(serverCh);
    const streamServer = new Stream(gateway.bind("terminal"));
    streamServer.onOpen(async (incoming, name) => {
        if (name !== "attach") return;
        await incoming.send({
            name: "seed",
            payload: { session: sampleSession, snapshot: { data: "gw$ ", seq: 1 } },
        });
        await incoming.send({
            name: "output",
            payload: { data: "secure-gateway-ok\r\n", seq: 2 },
        });
    });

    const peerManager = {
        ensurePeer: async () => ({
            peerHost: "worker-a",
            state: "fallback",
            mode: "relay",
            reason: "direct unavailable",
        }),
    } as unknown as PeerLinkManager;

    const dialDirect = createPeerRoutedTerminalDialer({
        endpoint,
        instance: "worker-a",
        peerManager,
        resolveTerminalScope: async ({ terminalId, generation }) => ({
            terminalId,
            generation,
            allowTakeover: false,
            seqOffset: 0,
        }),
    });

    const modes: TuiDirectLinkMode[] = [];
    let relayClosed = false;
    let resolveRelayNext: ((msg: { kind: "closed" }) => void) | undefined;
    const client = new TuiDirectTerminalClient({
        connectTimeoutMs: 5_000,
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
        takeover: false,
        terminalId: "term-rtc-1",
    });
    t.after(() => attachment.close());

    const seed = await attachment.next();
    assert.equal(seed.kind, "seed");
    const out = await attachment.next();
    assert.equal(out.kind, "output");
    assert.equal(out.frame.data, "secure-gateway-ok\r\n");
    await accepted;
    assert.equal(relayClosed, true);
    assert.equal(modes.includes("direct"), false, "gateway fallback must never report direct mode");
    assert.ok(modes.every((mode) => mode === "relay"));
});

test(
    "Real devshell-worker _webrtc-bridge delivers TUI terminal attach/output/input end-to-end over local UDP DTLS",
    { timeout: 20_000 },
    async (t) => {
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
        assert.equal(
            relayClosed,
            true,
            "relay attachment must close after real WebRTC direct promotion",
        );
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
    },
);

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
    const observedModes: Array<{ instance: string; mode: TuiDirectLinkMode }> = [];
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
            onLinkModeChange: (instance, mode) => observedModes.push({ instance, mode }),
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

test(
    "createWorkerBridgePeerDialer does not deadlock on large stderr output or crash on broken stdin",
    { timeout: 10_000 },
    async (t) => {
        if (process.platform === "win32") {
            t.skip("POSIX executable script test");
            return;
        }
        const dir = await mkdtemp(join(tmpdir(), "webrtc-bridge-stderr-"));
        const scriptPath = join(dir, "fake-worker");
        // Writes 256 KB to stderr (exceeding typical 64 KB pipe buffer) and exits
        // immediately without reading stdin so stdin writes encounter EPIPE.
        const script = [
            `#!${process.execPath}`,
            `process.stderr.write("x".repeat(256 * 1024));`,
            `process.exit(1);`,
        ].join("\n");
        await writeFile(scriptPath, script, "utf8");
        await chmod(scriptPath, 0o755);
        t.after(async () => {
            await rm(dir, { recursive: true, force: true });
        });

        const dialer = createWorkerBridgePeerDialer({ workerExecutable: scriptPath });
        await assert.rejects(() => dialer.createOffer(), /WebRTC bridge|EPIPE|not writable/i);
    },
);

test("createPeerRoutedTerminalDialer flushes secure stream close before revoking lease without unhandled rejections", async (t) => {
    class MemoryChannel extends ChannelBase {
        peer?: MemoryChannel;
        async write(data: Uint8Array): Promise<void> {
            if (this.closed) throw this.closeError("Channel closed.");
            const copy = Uint8Array.from(data);
            queueMicrotask(() => {
                if (this.peer && !this.peer.closed) this.peer.emitData(copy);
            });
        }
        close(error?: Error): void {
            if (this.closed) return;
            this.finish(error);
            const peer = this.peer;
            this.peer = undefined;
            if (peer && !peer.closed) queueMicrotask(() => peer.close(error));
        }
    }
    const clientCh = new MemoryChannel();
    const workerCh = new MemoryChannel();
    clientCh.peer = workerCh;
    workerCh.peer = clientCh;

    const authority = new PeerTrustAuthority();
    const worker = new Endpoint({ host: "worker-sec" });
    const client = new Endpoint({ host: "tui-sec" });
    t.after(() => {
        client.close();
        worker.close();
    });

    await Promise.all([
        client.registerPeerChannel("worker-sec", clientCh, { role: "opener" }),
        worker.registerPeerChannel("tui-sec", workerCh, { role: "acceptor" }),
    ]);

    const workerPub = await worker.securePublicKey();
    const clientPub = await client.securePublicKey();
    const grantId = "grant-close-flush-1";
    const expiresAt = Date.now() + 60_000;
    const signed = authority.issue({
        grantId,
        initiatorHost: "tui-sec",
        initiatorKey: clientPub,
        targetHost: "worker-sec",
        targetKey: workerPub,
        allowedPorts: ["terminal"],
        expiresAt,
        metadata: {
            terminalId: "term-rtc-1",
            generation: 1,
            allowTakeover: false,
            seqOffset: 0,
        },
    });
    await worker.installPeerCredential(signed);

    let remoteClosed = false;
    let resolveRemoteClosed!: () => void;
    const remoteClosedPromise = new Promise<void>((r) => {
        resolveRemoteClosed = r;
    });
    const streamServer = new Stream(worker.bind("terminal"));
    streamServer.onOpen(async (incoming, name) => {
        if (name !== "attach") return;
        incoming.onClose(() => {
            remoteClosed = true;
            resolveRemoteClosed();
        });
        await incoming.send({
            name: "seed",
            payload: { session: sampleSession },
        });
    });

    let leaseReleased = false;
    let resolveLeaseReleased!: () => void;
    const leaseReleasedPromise = new Promise<void>((r) => {
        resolveLeaseReleased = r;
    });

    const peerManager = {
        ensurePeer: async () => ({
            peerHost: "worker-sec",
            state: "fallback",
            mode: "relay",
            reason: "gateway only",
        }),
    } as unknown as PeerLinkManager;

    const dialDirect = createPeerRoutedTerminalDialer({
        endpoint: client,
        instance: "worker-sec",
        peerManager,
        resolveTerminalScope: async ({ terminalId, generation }) => {
            await client.installPeerCredential(signed);
            return {
                terminalId,
                generation,
                allowTakeover: false,
                seqOffset: 0,
                lease: {
                    expiresAt,
                    refresh: async () => expiresAt,
                    release: () => {
                        if (leaseReleased) return;
                        leaseReleased = true;
                        client.revokePeerCredential(grantId, expiresAt);
                        resolveLeaseReleased();
                    },
                },
            };
        },
    });

    const dialed = await dialDirect({
        fromSeq: 0,
        generation: 1,
        signal: new AbortController().signal,
        takeover: false,
        terminalId: "term-rtc-1",
    });
    const attachment = "attachment" in dialed ? dialed.attachment : dialed;
    const seed = await attachment.next();
    assert.equal(seed.kind, "seed");

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    t.after(() => process.off("unhandledRejection", onUnhandled));

    attachment.close();
    await Promise.race([
        Promise.all([remoteClosedPromise, leaseReleasedPromise]),
        new Promise((_, reject) =>
            setTimeout(
                () => reject(new Error("Timed out waiting for stream close and lease release")),
                3_000,
            ),
        ),
    ]);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(remoteClosed, true, "remote worker must receive graceful encrypted stream.close");
    assert.equal(
        leaseReleased,
        true,
        "credential lease must be released after stream close settles",
    );
    assert.deepEqual(
        unhandled,
        [],
        "closing a leased secure terminal must not emit unhandled rejections",
    );
});
