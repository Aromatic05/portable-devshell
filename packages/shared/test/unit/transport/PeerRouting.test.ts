import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authorizeEndpoints } from "./fixtures/authorize.js";

import {
    ChannelBase,
    Endpoint,
    PeerLinkManager,
    Rpc,
    Stream,
    generatePeerNonce,
    type Channel,
    type PeerDirectDialer,
    type PeerGrant,
    type PeerLinkStatus,
    type PeerSignaler,
} from "../../../src/index.js";

class MemoryChannel extends ChannelBase {
    #peer?: MemoryChannel;

    connect(peer: MemoryChannel): void {
        this.#peer = peer;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw new Error("Channel closed.");
        const copy = Uint8Array.from(data);
        queueMicrotask(() => {
            if (!this.#peer?.closed) this.#peer?.emitData(copy);
        });
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.finish(error);
        const peer = this.#peer;
        this.#peer = undefined;
        if (peer !== undefined && !peer.closed) {
            queueMicrotask(() => peer.close(error));
        }
    }
}

function memoryChannelPair(): [MemoryChannel, MemoryChannel] {
    const a = new MemoryChannel();
    const b = new MemoryChannel();
    a.connect(b);
    b.connect(a);
    return [a, b];
}

function makeGrant(overrides: Partial<PeerGrant> = {}): PeerGrant {
    return {
        grantId: "grant-1",
        initiatorHost: "tui-a",
        targetHost: "worker-b",
        allowedPorts: ["terminal"],
        expiresAt: Date.now() + 60_000,
        sessionSecret: generatePeerNonce() + generatePeerNonce(),
        ...overrides,
    };
}

describe("Peer Routing & PeerLinkManager", () => {
    it("prefers verified direct peer route and falls back seamlessly to gateway on close or revoke", async () => {
        // Gateway hub connects tui-a and worker-b via Control.
        const control = new Endpoint({ host: "control" });
        const [tuiGw, ctrlTui] = memoryChannelPair();
        const [workerGw, ctrlWorker] = memoryChannelPair();
        const acceptTui = control.accept(ctrlTui);
        const acceptWorker = control.accept(ctrlWorker);

        const tui = new Endpoint({
            host: "tui-a",
            connectChannel: async () => tuiGw,
        });
        const worker = new Endpoint({
            host: "worker-b",
            connectChannel: async () => workerGw,
        });

        const pathsSeen: string[] = [];
        const workerTermRpc = new Rpc(worker.bind("terminal"));
        workerTermRpc.handle("echo", (payload, context) => {
            const scope =
                context.incoming === undefined
                    ? undefined
                    : worker.peerScopeForChannel(context.incoming);
            pathsSeen.push(scope === undefined ? "gateway" : `direct:${scope.grantId}`);
            return { payload, via: scope === undefined ? "gateway" : "direct" };
        });

        // Register worker-b on control by sending a bootstrap ping from worker -> control.
        const ctrlPingRpc = new Rpc(control.bind("bootstrap"));
        ctrlPingRpc.handle("ready", () => ({ ok: true }));
        const wBoot = new Rpc(await worker.connect("control", "bootstrap"));
        await wBoot.request("ready", {});
        wBoot.close();
        await acceptWorker;
        const tBoot = new Rpc(await tui.connect("control", "bootstrap"));
        await tBoot.request("ready", {});
        tBoot.close();
        await authorizeEndpoints(tui, worker, ["terminal"]);

        // 1. Before direct peer upgrade, tui -> worker-b goes through Control Gateway.
        const conn = await tui.connect("worker-b", "terminal");
        await acceptTui;
        const tuiRpc = new Rpc(conn);
        const before = (await tuiRpc.request("echo", { n: 1 })) as { via: string };
        assert.equal(before.via, "gateway");

        // Track unreachable notifications on tui -> worker-b; gateway remains alive
        // so peer teardown must NOT report worker-b unreachable.
        let unreachableCount = 0;
        const offUnreachable = tui
            .bind("terminal")
            .onUnreachable({ host: "worker-b", port: "terminal" }, () => {
                unreachableCount++;
            });

        // 2. Establish verified direct peer channel between tui-a and worker-b.
        const grant = makeGrant();
        const [directTui, directWorker] = memoryChannelPair();
        const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
        const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });

        const [tuiStatus, workerStatus] = await Promise.all([
            tuiMgr.attachVerifiedChannel(grant, directTui, "opener"),
            workerMgr.attachVerifiedChannel(grant, directWorker, "acceptor"),
        ]);
        assert.equal(tuiStatus.state, "active");
        assert.equal(tuiStatus.mode, "direct");
        assert.equal(workerStatus.state, "active");

        // Traffic now prefers the direct Peer Route.
        const during = (await tuiRpc.request("echo", { n: 2 })) as { via: string };
        assert.equal(during.via, "direct");
        assert.deepEqual(pathsSeen, ["gateway", "direct:grant-1"]);

        // 3. Revoke peer route -> immediate teardown and automatic fallback to Control Gateway.
        const revoked = tuiMgr.revokePeer("worker-b", grant.grantId, "admin revoked");
        assert.equal(revoked, true);
        assert.equal(tuiMgr.status("worker-b").state, "revoked");
        assert.equal(tuiMgr.status("worker-b").mode, "relay");
        assert.equal(unreachableCount, 0);

        const afterRevoke = (await tuiRpc.request("echo", { n: 3 })) as { via: string };
        assert.equal(afterRevoke.via, "gateway");

        offUnreachable();
        tuiRpc.close();
        tuiMgr.close();
        workerMgr.close();
        workerTermRpc.close();
        ctrlPingRpc.close();
        tui.close();
        worker.close();
        control.close();
    });

    it("authorizes business ports independently of the physical peer grant", async () => {
        const tui = new Endpoint({ host: "tui-a" });
        const worker = new Endpoint({ host: "worker-b" });

        const workerTermRpc = new Rpc(worker.bind("terminal"));
        workerTermRpc.handle("ping", () => ({ ok: true }));
        const workerCoreRpc = new Rpc(worker.bind("core"));
        workerCoreRpc.handle("secretOp", () => ({ leaked: true }));
        const workerCoreStream = new Stream(worker.bind("tool"));
        workerCoreStream.onOpen(() => undefined);

        await authorizeEndpoints(tui, worker, ["terminal"]);
        const grant = makeGrant({ allowedPorts: ["core"] });
        const [directTui, directWorker] = memoryChannelPair();
        const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
        const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });
        await Promise.all([
            tuiMgr.attachVerifiedChannel(grant, directTui, "opener"),
            workerMgr.attachVerifiedChannel(grant, directWorker, "acceptor"),
        ]);

        // Authorized port works.
        const termRpc = new Rpc(await tui.connect("worker-b", "terminal"));
        assert.deepEqual(await termRpc.request("ping", {}), { ok: true });
        termRpc.close();

        // Unauthorized RPC port is rejected with permission_denied.
        const coreRpc = new Rpc(await tui.connect("worker-b", "core"));
        await assert.rejects(
            () => coreRpc.request("secretOp", {}),
            /credential/i,
        );
        coreRpc.close();

        // Unauthorized Stream cannot be sealed or sent.
        const toolStream = new Stream(await tui.connect("worker-b", "tool"));
        await assert.rejects(() => toolStream.open("exec", {}), /credential/i);
        toolStream.close();

        tuiMgr.close();
        workerMgr.close();
        workerTermRpc.close();
        workerCoreRpc.close();
        workerCoreStream.close();
        tui.close();
        worker.close();
    });

    it("ends idle operations on credential revocation or expiry without closing the direct link", { timeout: 5000 }, async () => {
        for (const expires of [false, true]) {
            const tui = new Endpoint({ host: "tui-a" });
            const worker = new Endpoint({ host: "worker-b" });
            const grant = makeGrant();
            const claims = await authorizeEndpoints(tui, worker, ["terminal"], expires ? 500 : 60_000);
            const [directTui, directWorker] = memoryChannelPair();
            const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
            const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });
            const serverRpc = new Rpc(worker.bind("terminal"));
            const serverStream = new Stream(worker.bind("terminal"));
            let rpcStarted!: () => void;
            const started = new Promise<void>(resolve => { rpcStarted = resolve; });
            let aborted!: () => void;
            const cancelled = new Promise<void>(resolve => { aborted = resolve; });
            serverRpc.handle("wait", (_payload, context) => new Promise(resolve => {
                context.signal.addEventListener("abort", () => { aborted(); resolve(null); }, { once: true });
                rpcStarted();
            }));
            let opened!: () => void;
            const open = new Promise<void>(resolve => { opened = resolve; });
            serverStream.onOpen(() => { opened(); });
            try {
                await Promise.all([
                    tuiMgr.attachVerifiedChannel(grant, directTui, "opener"),
                    workerMgr.attachVerifiedChannel(grant, directWorker, "acceptor"),
                ]);
                const rpc = new Rpc(await tui.connect("worker-b", "terminal"));
                const streams = new Stream(await tui.connect("worker-b", "terminal"));
                try {
                    const stream = await streams.open("idle", {});
                    const read = assert.rejects(stream.read(), /authorization expired or was revoked/i);
                    const call = assert.rejects(rpc.request("wait", {}), /authorization expired or was revoked/i);
                    await Promise.all([started, open]);
                    if (!expires) {
                        tui.revokePeerCredential(claims.grantId);
                        worker.revokePeerCredential(claims.grantId);
                    }
                    await Promise.all([read, call, cancelled]);
                    assert.equal(tui.hasPeer(worker.host), true);
                    assert.equal(worker.hasPeer(tui.host), true);
                } finally {
                    rpc.close(); streams.close();
                }
            } finally {
                serverRpc.close(); serverStream.close();
                tuiMgr.close(); workerMgr.close(); tui.close(); worker.close();
            }
        }
    });

    it("rejects mismatched sessionSecret during mutual HMAC peer authentication", async () => {
        const tui = new Endpoint({ host: "tui-a" });
        const worker = new Endpoint({ host: "worker-b" });
        const grantA = makeGrant({ sessionSecret: generatePeerNonce() + generatePeerNonce() });
        const grantB = { ...grantA, sessionSecret: generatePeerNonce() + generatePeerNonce() };
        const [directTui, directWorker] = memoryChannelPair();

        const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
        const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });

        await Promise.all([
            assert.rejects(
                () => tuiMgr.attachVerifiedChannel(grantA, directTui, "opener"),
                /authentication proof is invalid|closed/i,
            ),
            assert.rejects(
                () => workerMgr.attachVerifiedChannel(grantB, directWorker, "acceptor"),
                /closed|authentication/i,
            ),
        ]);
        assert.equal(tui.hasPeer("worker-b"), false);
        assert.equal(worker.hasPeer("tui-a"), false);

        tuiMgr.close();
        workerMgr.close();
        tui.close();
        worker.close();
    });

    it("manages upgrade timeout, cooldown backoff, and short-lived disconnect fallback", async () => {
        let now = 1_000_000;
        const tui = new Endpoint({ host: "tui-a" });
        let offerCalls = 0;

        const failingDialer: PeerDirectDialer = {
            async createOffer() {
                offerCalls++;
                return {
                    offerSdp: "v=0-offer",
                    async completeAnswer() {
                        throw new Error("ICE failed");
                    },
                    abort() {},
                };
            },
        };
        const signaler: PeerSignaler = {
            async exchangeOffer(input) {
                return {
                    grant: makeGrant({
                        targetHost: input.targetHost,
                        expiresAt: now + 60_000,
                    }),
                    answerSdp: "v=0-answer",
                };
            },
        };

        const statuses: PeerLinkStatus[] = [];
        const mgr = new PeerLinkManager({
            endpoint: tui,
            dialer: failingDialer,
            signaler,
            cooldownBaseMs: 10_000,
            cooldownMaxMs: 60_000,
            pingIntervalMs: 0,
            now: () => now,
        });
        mgr.onStatusChange("worker-b", (s) => statuses.push(s));

        const first = await mgr.ensurePeer("worker-b", { allowedPorts: ["terminal"] });
        assert.equal(first.state, "fallback");
        assert.equal(first.mode, "relay");
        assert.equal(offerCalls, 1);
        assert.equal(mgr.inCooldown("worker-b"), true);

        // Second call during cooldown skips dialing and immediately stays in fallback.
        const second = await mgr.ensurePeer("worker-b", { allowedPorts: ["terminal"] });
        assert.equal(second.state, "fallback");
        assert.equal(offerCalls, 1);

        // After cooldown expires, retry proceeds.
        now += 10_001;
        assert.equal(mgr.inCooldown("worker-b"), false);
        await mgr.ensurePeer("worker-b", { allowedPorts: ["terminal"] });
        assert.equal(offerCalls, 2);

        mgr.close();
        tui.close();
    });

    it("aborts superseded negotiation slots when handleIncomingOffer replaces an in-flight outgoing upgrade", async () => {
        const hostA = new Endpoint({ host: "worker-a" });
        let outgoingAborted = false;
        const dialer: PeerDirectDialer = {
            async createOffer(options) {
                options?.signal?.addEventListener("abort", () => {
                    outgoingAborted = true;
                });
                return {
                    offerSdp: "v=0-out",
                    async completeAnswer(_answer, signal) {
                        return await new Promise((_resolve, reject) => {
                            signal?.addEventListener("abort", () => {
                                outgoingAborted = true;
                                reject(new Error("aborted"));
                            });
                        });
                    },
                    abort() {
                        outgoingAborted = true;
                    },
                };
            },
            async acceptOffer() {
                return {
                    answerSdp: "v=0-in-ans",
                    async waitOpen(signal) {
                        return await new Promise((_resolve, reject) => {
                            signal?.addEventListener("abort", () =>
                                reject(new Error("aborted")),
                            );
                        });
                    },
                    abort() {},
                };
            },
        };
        const signaler: PeerSignaler = {
            async exchangeOffer(input) {
                return {
                    grant: makeGrant({
                        initiatorHost: "worker-a",
                        targetHost: input.targetHost,
                    }),
                    answerSdp: "v=0-out-ans",
                };
            },
        };
        const mgr = new PeerLinkManager({
            endpoint: hostA,
            dialer,
            signaler,
            connectTimeoutMs: 5_000,
            pingIntervalMs: 0,
        });

        const outgoingPromise = mgr.ensurePeer("worker-b", {
            allowedPorts: ["artifact"],
        });
        await new Promise((r) => setTimeout(r, 10));
        await mgr.handleIncomingOffer(
            makeGrant({
                grantId: "g-incoming-supersede",
                initiatorHost: "worker-b",
                targetHost: "worker-a",
                allowedPorts: ["artifact"],
            }),
            "v=0-in-offer",
        );
        assert.equal(
            outgoingAborted,
            true,
            "superseded outgoing negotiation must be aborted immediately",
        );
        await outgoingPromise;
        mgr.close();
        hostA.close();
    });
});
