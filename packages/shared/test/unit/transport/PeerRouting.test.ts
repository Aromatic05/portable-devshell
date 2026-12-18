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
        const grant = makeGrant();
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
        await assert.rejects(() => coreRpc.request("secretOp", {}), /credential/i);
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

    it(
        "ends idle operations on credential revocation or expiry without closing the direct link",
        { timeout: 5000 },
        async () => {
            for (const expires of [false, true]) {
                const tui = new Endpoint({ host: "tui-a" });
                const worker = new Endpoint({ host: "worker-b" });
                const grant = makeGrant();
                const claims = await authorizeEndpoints(
                    tui,
                    worker,
                    ["terminal"],
                    expires ? 500 : 60_000,
                );
                const [directTui, directWorker] = memoryChannelPair();
                const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
                const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });
                const serverRpc = new Rpc(worker.bind("terminal"));
                const serverStream = new Stream(worker.bind("terminal"));
                let rpcStarted!: () => void;
                const started = new Promise<void>((resolve) => {
                    rpcStarted = resolve;
                });
                let aborted!: () => void;
                const cancelled = new Promise<void>((resolve) => {
                    aborted = resolve;
                });
                serverRpc.handle(
                    "wait",
                    (_payload, context) =>
                        new Promise((resolve) => {
                            context.signal.addEventListener(
                                "abort",
                                () => {
                                    aborted();
                                    resolve(null);
                                },
                                { once: true },
                            );
                            rpcStarted();
                        }),
                );
                let opened!: () => void;
                const open = new Promise<void>((resolve) => {
                    opened = resolve;
                });
                serverStream.onOpen(() => {
                    opened();
                });
                try {
                    await Promise.all([
                        tuiMgr.attachVerifiedChannel(grant, directTui, "opener"),
                        workerMgr.attachVerifiedChannel(grant, directWorker, "acceptor"),
                    ]);
                    const rpc = new Rpc(await tui.connect("worker-b", "terminal"));
                    const streams = new Stream(await tui.connect("worker-b", "terminal"));
                    try {
                        const stream = await streams.open("idle", {});
                        const read = assert.rejects(
                            stream.read(),
                            /authorization expired or was revoked/i,
                        );
                        const call = assert.rejects(
                            rpc.request("wait", {}),
                            /authorization expired or was revoked/i,
                        );
                        await Promise.all([started, open]);
                        if (!expires) {
                            tui.revokePeerCredential(claims.grantId);
                            worker.revokePeerCredential(claims.grantId);
                        }
                        await Promise.all([read, call, cancelled]);
                        assert.equal(tui.hasPeer(worker.host), true);
                        assert.equal(worker.hasPeer(tui.host), true);
                    } finally {
                        rpc.close();
                        streams.close();
                    }
                } finally {
                    serverRpc.close();
                    serverStream.close();
                    tuiMgr.close();
                    workerMgr.close();
                    tui.close();
                    worker.close();
                }
            }
        },
    );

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

        const first = await mgr.ensurePeer("worker-b");
        assert.equal(first.state, "fallback");
        assert.equal(first.mode, "relay");
        assert.equal(offerCalls, 1);
        assert.equal(mgr.inCooldown("worker-b"), true);

        // Second call during cooldown skips dialing and immediately stays in fallback.
        const second = await mgr.ensurePeer("worker-b");
        assert.equal(second.state, "fallback");
        assert.equal(offerCalls, 1);

        // After cooldown expires, retry proceeds.
        now += 10_001;
        assert.equal(mgr.inCooldown("worker-b"), false);
        await mgr.ensurePeer("worker-b");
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
                            signal?.addEventListener("abort", () => reject(new Error("aborted")));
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

        const outgoingPromise = mgr.ensurePeer("worker-b");
        await new Promise((r) => setTimeout(r, 10));
        await mgr.handleIncomingOffer(
            makeGrant({
                grantId: "g-incoming-supersede",
                initiatorHost: "worker-b",
                targetHost: "worker-a",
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

    it("completes PeerAuth over synchronous channels and preserves trailing envelopes on opener promotion", async () => {
        class SyncMemoryChannel extends ChannelBase {
            #peer?: SyncMemoryChannel;
            connect(peer: SyncMemoryChannel): void {
                this.#peer = peer;
            }
            async write(data: Uint8Array): Promise<void> {
                if (this.closed) throw new Error("Channel closed.");
                const copy = Uint8Array.from(data);
                if (!this.#peer?.closed) this.#peer?.emitData(copy);
            }
            close(error?: Error): void {
                if (this.closed) return;
                this.finish(error);
                const peer = this.#peer;
                this.#peer = undefined;
                if (peer !== undefined && !peer.closed) peer.close(error);
            }
        }

        const chA = new SyncMemoryChannel();
        const chB = new SyncMemoryChannel();
        chA.connect(chB);
        chB.connect(chA);

        const tui = new Endpoint({ host: "tui-a" });
        const worker = new Endpoint({ host: "worker-b" });
        await authorizeEndpoints(worker, tui, ["terminal"]);
        const tuiTermRpc = new Rpc(tui.bind("terminal"));
        tuiTermRpc.handle("notify", (payload) => ({ received: payload }));

        const tuiMgr = new PeerLinkManager({ endpoint: tui, pingIntervalMs: 0 });
        const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });
        const grant = makeGrant({ grantId: "grant-sync-auth" });

        // Target starts sending an application RPC immediately as soon as
        // attachVerifiedChannel finishes (potentially before opener's await resumes).
        let workerPushPromise!: Promise<unknown>;
        const workerAttach = workerMgr
            .attachVerifiedChannel(grant, chB, "acceptor")
            .then((status) => {
                const rpc = new Rpc(worker.bind("terminal").connect("tui-a", "terminal"));
                workerPushPromise = rpc.request("notify", { seq: 1 }).finally(() => rpc.close());
                return status;
            });
        const openerAttach = tuiMgr.attachVerifiedChannel(grant, chA, "opener");

        const [openerStatus, workerStatus] = await Promise.all([openerAttach, workerAttach]);
        assert.equal(openerStatus.state, "active");
        assert.equal(workerStatus.state, "active");
        assert.deepEqual(await workerPushPromise, { received: { seq: 1 } });

        tuiTermRpc.close();
        tuiMgr.close();
        workerMgr.close();
        tui.close();
        worker.close();
    });

    it("transitions handleIncomingOffer to fallback on error and aborts accepted session if revoked mid-flight", async () => {
        const host = new Endpoint({ host: "worker-b" });
        const failingDialer: PeerDirectDialer = {
            async createOffer() {
                throw new Error("unused");
            },
            async acceptOffer() {
                throw new Error("SDP rejected");
            },
        };
        const mgrFail = new PeerLinkManager({
            endpoint: host,
            dialer: failingDialer,
            pingIntervalMs: 0,
        });
        await assert.rejects(
            () => mgrFail.handleIncomingOffer(makeGrant({ grantId: "g-accept-fail" }), "v=0-bad"),
            /SDP rejected/,
        );
        assert.equal(mgrFail.status("tui-a").state, "fallback");
        mgrFail.close();

        // Mid-flight revoke while acceptOffer is pending: signal is aborted and
        // any resolved session is immediately aborted without promoting.
        let acceptSignalAborted = false;
        let sessionAborted = false;
        let releaseAccept!: () => void;
        const acceptGate = new Promise<void>((r) => {
            releaseAccept = r;
        });
        const revocableDialer: PeerDirectDialer = {
            async createOffer() {
                throw new Error("unused");
            },
            async acceptOffer(_sdp, options) {
                options?.signal?.addEventListener("abort", () => {
                    acceptSignalAborted = true;
                });
                await acceptGate;
                return {
                    answerSdp: "v=0-late-answer",
                    async waitOpen() {
                        throw new Error("should never waitOpen");
                    },
                    abort() {
                        sessionAborted = true;
                    },
                };
            },
        };
        const mgrRevoke = new PeerLinkManager({
            endpoint: host,
            dialer: revocableDialer,
            pingIntervalMs: 0,
        });
        const incoming = mgrRevoke.handleIncomingOffer(
            makeGrant({ grantId: "g-revoke-midflight" }),
            "v=0-offer",
        );
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(mgrRevoke.revokeByGrantId("g-revoke-midflight", "revoked mid-flight"), true);
        assert.equal(acceptSignalAborted, true);
        releaseAccept();
        await assert.rejects(() => incoming, /revoked/i);
        assert.equal(sessionAborted, true);
        assert.equal(mgrRevoke.status("tui-a").state, "revoked");
        mgrRevoke.close();
        host.close();
    });

    it("does not apply spurious cooldown or emit fallback on clean revokePeer, and decouples caller aborts in ensurePeer", async () => {
        // 1. Clean revokePeer on a newly established short-lived active peer.
        const tui = new Endpoint({ host: "tui-a" });
        const worker = new Endpoint({ host: "worker-b" });
        const [directTui, directWorker] = memoryChannelPair();
        const tuiMgr = new PeerLinkManager({
            endpoint: tui,
            pingIntervalMs: 0,
            shortLivedThresholdMs: 60_000,
        });
        const workerMgr = new PeerLinkManager({ endpoint: worker, pingIntervalMs: 0 });
        const grant = makeGrant({ grantId: "g-clean-revoke" });
        await Promise.all([
            tuiMgr.attachVerifiedChannel(grant, directTui, "opener"),
            workerMgr.attachVerifiedChannel(grant, directWorker, "acceptor"),
        ]);
        const observedStates: string[] = [];
        tuiMgr.onStatusChange("worker-b", (s) => observedStates.push(s.state));
        assert.equal(tuiMgr.revokePeer("worker-b", grant.grantId, "clean revoke"), true);
        assert.equal(tuiMgr.inCooldown("worker-b"), false);
        assert.deepEqual(observedStates, ["revoked"]);
        tuiMgr.close();
        workerMgr.close();
        tui.close();
        worker.close();

        // 2. Shared ensurePeer: aborting caller A must not fail caller B;
        //    aborting the sole caller must not trigger cooldown.
        const hostA = new Endpoint({ host: "tui-a" });
        const hostB = new Endpoint({ host: "worker-b" });
        const workerMgrB = new PeerLinkManager({ endpoint: hostB, pingIntervalMs: 0 });
        const sharedGrant = makeGrant({ grantId: "g-shared-ensure" });
        let releaseOffer!: () => void;
        let offerGate = new Promise<void>((r) => {
            releaseOffer = r;
        });
        let dialAborts = 0;
        const dialer: PeerDirectDialer = {
            async createOffer(options) {
                options?.signal?.addEventListener("abort", () => {
                    dialAborts += 1;
                });
                await offerGate;
                if (options?.signal?.aborted) throw new Error("aborted");
                return {
                    offerSdp: "v=0-offer",
                    async completeAnswer() {
                        const [chA, chB] = memoryChannelPair();
                        void workerMgrB
                            .attachVerifiedChannel(sharedGrant, chB, "acceptor")
                            .catch(() => undefined);
                        return chA;
                    },
                    abort() {
                        dialAborts += 1;
                    },
                };
            },
        };
        const signaler: PeerSignaler = {
            async exchangeOffer() {
                return {
                    grant: sharedGrant,
                    answerSdp: "v=0-answer",
                };
            },
        };
        const sharedMgr = new PeerLinkManager({
            endpoint: hostA,
            dialer,
            signaler,
            pingIntervalMs: 0,
        });

        const abortA = new AbortController();
        const abortB = new AbortController();
        const callA = sharedMgr.ensurePeer("worker-b", { signal: abortA.signal });
        const callB = sharedMgr.ensurePeer("worker-b", { signal: abortB.signal });
        abortA.abort(new Error("caller A cancelled"));
        await assert.rejects(() => callA, /caller A cancelled/);
        assert.equal(dialAborts, 0, "shared dial must continue while caller B is still waiting");
        releaseOffer();
        const statusB = await callB;
        assert.equal(statusB.state, "active");
        sharedMgr.revokePeer("worker-b");

        // Sole caller abort cancels dialer cleanly without recording cooldown failure.
        offerGate = new Promise<void>((r) => {
            releaseOffer = r;
        });
        const abortSolo = new AbortController();
        const callSolo = sharedMgr.ensurePeer("worker-b", { signal: abortSolo.signal });
        await new Promise((r) => setTimeout(r, 10));
        abortSolo.abort(new Error("solo cancelled"));
        await assert.rejects(() => callSolo, /solo cancelled/);
        releaseOffer();
        await new Promise((r) => setTimeout(r, 10));
        assert.ok(dialAborts >= 1, "sole caller abort should cancel underlying dialer");
        assert.equal(
            sharedMgr.inCooldown("worker-b"),
            false,
            "caller-only abort must not trigger cooldown",
        );

        sharedMgr.close();
        workerMgrB.close();
        hostA.close();
        hostB.close();
    });
});
