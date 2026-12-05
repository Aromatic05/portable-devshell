import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    ChannelBase,
    Endpoint,
    Rpc,
    Stream,
    controlErrorCodes,
    createRemoteError,
    createServerTransport,
    routeModule,
} from "@portable-devshell/shared";
import {
    createPeerRouteModule,
    PeerCoordinator,
} from "../../src/server/peer/index.js";
import { ControlTransportServer } from "../../src/server/transport/endpoint/Server.js";
import type {
    ControlAcceptedChannel,
    ControlTransportListener,
} from "../../src/server/transport/channel/Listener.js";

class TestMemoryChannel extends ChannelBase {
    peer?: TestMemoryChannel;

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
        if (peer && !peer.closed) {
            queueMicrotask(() => peer.close(error));
        }
    }
}

function createMemoryChannelPair(): [TestMemoryChannel, TestMemoryChannel] {
    const a = new TestMemoryChannel();
    const b = new TestMemoryChannel();
    a.peer = b;
    b.peer = a;
    return [a, b];
}

describe("Control PeerCoordinator & Star-Switch Gateway Forwarding", () => {
    it("discovers nodes, issues scoped grants, enforces policy boundaries, and audits events", async () => {
        const coordinator = new PeerCoordinator();
        const revokedAtWorker: string[] = [];

        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            instance: "alpha",
            capabilities: ["peer_direct"],
            acceptOffer: async (_grant, offerSdp) => ({
                answerSdp: `answer-for:${offerSdp}`,
            }),
            revokeGrant: (grantId) => {
                revokedAtWorker.push(grantId);
            },
        });

        assert.deepEqual(coordinator.discover("worker-a"), {
            host: "worker-a",
            online: true,
            kind: "worker",
            instance: "alpha",
            peerDirect: true,
        });
        assert.deepEqual(coordinator.discover("missing"), {
            host: "missing",
            online: false,
            peerDirect: false,
        });

        // TUI requesting privileged `core` port must be denied.
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "tui-1",
                    targetHost: "worker-a",
                    allowedPorts: ["core"],
                    offerSdp: "v=0-offer",
                }),
            /denies port\(s\) \[core\]/i,
        );

        // TUI requesting `terminal` port is approved with a scoped grant.
        const issued = await coordinator.exchangeOffer({
            initiatorHost: "tui-1",
            targetHost: "worker-a",
            allowedPorts: ["terminal"],
            offerSdp: "v=0-offer-term",
            metadata: { terminalId: "term-1" },
        });
        assert.equal(issued.answerSdp, "answer-for:v=0-offer-term");
        assert.deepEqual(issued.grant.allowedPorts, ["terminal"]);
        assert.equal(issued.grant.initiatorHost, "tui-1");
        assert.equal(issued.grant.targetHost, "worker-a");
        assert.equal(coordinator.activeGrants("tui-1").length, 1);

        // Revocation notifies participants and removes grant.
        assert.equal(coordinator.revokeGrant(issued.grant.grantId, "session ended"), true);
        assert.equal(coordinator.activeGrants("tui-1").length, 0);
        assert.deepEqual(revokedAtWorker, [issued.grant.grantId]);

        const events = coordinator.auditLog().map((e) => e.event);
        assert.deepEqual(events, [
            "peer.grant.denied",
            "peer.grant.issued",
            "peer.grant.revoked",
        ]);
    });

    it("arbitrates simultaneous bi-directional worker-to-worker offers deterministically", async () => {
        const coordinator = new PeerCoordinator();
        let releaseWorkerB!: () => void;
        const workerBReady = new Promise<void>((resolve) => {
            releaseWorkerB = resolve;
        });

        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => ({ answerSdp: "answer-a" }),
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => {
                await workerBReady;
                return { answerSdp: "answer-b" };
            },
        });

        // worker-a < worker-b lexicographically: worker-a wins glare arbitration.
        const offerFromA = coordinator.exchangeOffer({
            initiatorHost: "worker-a",
            targetHost: "worker-b",
            allowedPorts: ["artifact"],
            offerSdp: "offer-a",
        });

        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "worker-b",
                    targetHost: "worker-a",
                    allowedPorts: ["artifact"],
                    offerSdp: "offer-b",
                }),
            /glare conflict/i,
        );

        releaseWorkerB();
        const res = await offerFromA;
        assert.equal(res.answerSdp, "answer-b");

        // Reverse ordering: worker-b starts first, worker-a arrives concurrently ->
        // strict per-pair mutual exclusion must reject the second concurrent offer.
        let releaseWorkerA!: () => void;
        const workerAReady = new Promise<void>((resolve) => {
            releaseWorkerA = resolve;
        });
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => {
                await workerAReady;
                return { answerSdp: "answer-a-2" };
            },
        });
        const offerFromB = coordinator.exchangeOffer({
            initiatorHost: "worker-b",
            targetHost: "worker-a",
            allowedPorts: ["artifact"],
            offerSdp: "offer-b-2",
        });
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["artifact"],
                    offerSdp: "offer-a-2",
                }),
            /glare conflict/i,
        );
        releaseWorkerA();
        const resB = await offerFromB;
        assert.equal(resB.answerSdp, "answer-a-2");
    });

    it("forwards fallback RPC through O(N) star-switch setExternalForwarder under the same policy boundary", async () => {
        const coordinator = new PeerCoordinator();
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
        });

        const workerA = new Endpoint({ host: "worker-a" });
        const workerB = new Endpoint({ host: "worker-b" });
        const endpoints = new Map<string, Endpoint>([
            ["worker-a", workerA],
            ["worker-b", workerB],
        ]);
        for (const [selfHost, endpoint] of endpoints) {
            endpoint.setExternalForwarder({
                canReach: (host) => host !== selfHost && endpoints.has(host),
                forward: async (envelope) => {
                    const target = endpoints.get(envelope.dest.host);
                    if (target === undefined || target === endpoint) return "unroutable";
                    const packet =
                        typeof envelope.packet === "object" && envelope.packet !== null
                            ? (envelope.packet as { type?: unknown })
                            : undefined;
                    const isReply = packet?.type === "reply" || packet?.type === "error";
                    const decision = await coordinator.authorizeGatewayForward(
                        envelope.source.host,
                        envelope.dest.host,
                        envelope.dest.port,
                        { isReply },
                    );
                    if (!decision.allowed) return "denied";
                    await target.forwardEnvelope(envelope);
                    return "forwarded";
                },
            });
        }

        const artifactRpc = new Rpc(workerB.bind("artifact"));
        artifactRpc.handle("stat", (payload) => ({ ok: true, payload }));
        const coreRpc = new Rpc(workerB.bind("core"));
        let coreCalled = false;
        coreRpc.handle("admin", () => {
            coreCalled = true;
            return { secret: true };
        });

        // Allowed port forwards cleanly over star switch.
        const clientArtifact = new Rpc(
            workerA.bind("artifact").connect("worker-b", "artifact"),
        );
        const ok = await clientArtifact.request("stat", { id: "art-1" });
        assert.deepEqual(ok, { ok: true, payload: { id: "art-1" } });

        // Privileged port denied by Control Gateway policy.
        const denyDecision = await coordinator.authorizeGatewayForward(
            "worker-a",
            "worker-b",
            "core",
        );
        assert.equal(denyDecision.allowed, false);
        assert.match(denyDecision.reason ?? "", /denies port\(s\) \[core\]/i);
        assert.equal(coreCalled, false);

        clientArtifact.close();
        artifactRpc.close();
        coreRpc.close();
        workerA.close();
        workerB.close();
    });

    it("@control:peer route binds initiator to authenticated sourceHost, redacts sessionSecret, and blocks cross-tenant revoke", async () => {
        const coordinator = new PeerCoordinator();
        coordinator.registerNode({
            host: "tui-conn-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "tui-conn-2",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });

        const portDef = createPeerRouteModule(coordinator);
        const op = (name: string) => {
            const found = portDef.operations.find((o) => o.name === name);
            assert.ok(found, `missing operation ${name}`);
            return found.handle;
        };
        const makeCtx = (sourceHost: string) =>
            ({
                connectionId: `conn-${sourceHost}`,
                sourceHost,
                peer: "tui",
                signal: new AbortController().signal,
                afterReply: () => undefined,
            }) as never;

        // 1. Spoofing initiatorHost="worker-a" in payload must NOT bypass tui-conn-1 identity.
        const issued = (await op("offer")(
            {
                id: "req-1",
                name: "offer",
                payload: {
                    initiatorHost: "worker-a",
                    targetHost: "worker-a",
                    allowedPorts: ["terminal"],
                    offerSdp: "offer-1",
                },
            },
            makeCtx("tui-conn-1"),
        )) as { grant: { grantId: string; initiatorHost: string } };
        assert.equal(issued.grant.initiatorHost, "tui-conn-1");

        // 2. grants must redact sessionSecret and scope strictly to the caller.
        const ownGrants = (await op("grants")(
            { id: "req-2", name: "grants", payload: { host: "worker-a" } },
            makeCtx("tui-conn-1"),
        )) as { grants: Array<Record<string, unknown>> };
        assert.equal(ownGrants.grants.length, 1);
        assert.equal("sessionSecret" in ownGrants.grants[0]!, false);

        const otherGrants = (await op("grants")(
            { id: "req-3", name: "grants", payload: { host: "tui-conn-1" } },
            makeCtx("tui-conn-2"),
        )) as { grants: Array<Record<string, unknown>> };
        assert.equal(otherGrants.grants.length, 0);

        // 3. Another caller cannot revoke tui-conn-1's grant.
        await assert.rejects(
            async () =>
                await op("revoke")(
                    {
                        id: "req-4",
                        name: "revoke",
                        payload: { grantId: issued.grant.grantId },
                    },
                    makeCtx("tui-conn-2"),
                ),
            /not authorized to revoke grant/i,
        );

        // 4. Owner can revoke its own grant.
        const revoked = (await op("revoke")(
            {
                id: "req-5",
                name: "revoke",
                payload: { grantId: issued.grant.grantId },
            },
            makeCtx("tui-conn-1"),
        )) as { revoked: boolean };
        assert.equal(revoked.revoked, true);
    });

    it("denies management port 'peer' to workers and prevents zombie grants on disconnect during async acceptOffer", async () => {
        const coordinator = new PeerCoordinator();
        let releaseAccept!: () => void;
        const acceptGate = new Promise<void>((resolve) => {
            releaseAccept = resolve;
        });
        const revokedIds: string[] = [];

        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => {
                await acceptGate;
                return { answerSdp: "ans-delayed" };
            },
            revokeGrant: (grantId) => {
                revokedIds.push(grantId);
            },
        });

        // P0-2: Worker-to-Worker must NOT be granted management port `peer`.
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["peer"],
                    offerSdp: "offer-mgmt",
                }),
            /denies port\(s\) \[peer\]/i,
        );

        // P1-5: Disconnect initiator while target.acceptOffer is in flight.
        const pendingOffer = coordinator.exchangeOffer({
            initiatorHost: "worker-a",
            targetHost: "worker-b",
            allowedPorts: ["artifact"],
            offerSdp: "offer-race",
        });
        // Wait a microtask so exchangeOffer enters target.acceptOffer.
        await new Promise((r) => setTimeout(r, 10));
        coordinator.unregisterNode("worker-a", "worker-a disconnected mid-offer");
        releaseAccept();

        await assert.rejects(
            () => pendingOffer,
            /invalidated because a participant disconnected or revoked/i,
        );
        assert.equal(coordinator.activeGrants().length, 0);
        assert.ok(revokedIds.length >= 1, "target must receive cleanup revokeGrant");
    });

    it("orchestrates active Worker-to-Worker connectPeers, denies broadcast *, and allows symmetric reply-direction gateway forwarding", async () => {
        const coordinator = new PeerCoordinator();
        let completedDial: { dialId: string; grantId: string; answerSdp: string } | undefined;

        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            dialOffer: async () => ({ dialId: "dial-1", offerSdp: "offer-w2w" }),
            completeDial: async (dialId, grant, answerSdp) => {
                completedDial = { dialId, grantId: grant.grantId, answerSdp };
            },
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async (_grant, offerSdp) => ({
                answerSdp: `answer-for:${offerSdp}`,
            }),
        });

        // 1. Worker-to-Worker active orchestration: dialOffer -> exchangeOffer -> completeDial.
        const res = await coordinator.connectPeers({
            initiatorHost: "worker-a",
            targetHost: "worker-b",
            allowedPorts: ["artifact"],
        });
        assert.equal(res.answerSdp, "answer-for:offer-w2w");
        assert.deepEqual(completedDial, {
            dialId: "dial-1",
            grantId: res.grant.grantId,
            answerSdp: "answer-for:offer-w2w",
        });

        // 2. Broadcast `*` forwarding over Control Gateway is strictly denied.
        const bc = await coordinator.authorizeGatewayForward("tui-1", "*", "terminal");
        assert.equal(bc.allowed, false);

        // 3. Reply-direction Worker -> Client forwarding on `terminal` is allowed symmetrically.
        const replyAllowed = await coordinator.authorizeGatewayForward(
            "worker-b",
            "tui-1",
            "terminal",
            { isReply: true },
        );
        assert.equal(replyAllowed.allowed, true);

        // 4. Reply-direction Worker -> Client on privileged `core` is still denied.
        const replyDenied = await coordinator.authorizeGatewayForward(
            "worker-b",
            "tui-1",
            "core",
            { isReply: true },
        );
        assert.equal(replyDenied.allowed, false);
    });

    it("enforces host ownership/generation, peer.connect caller authorization, isOnline status, cancelDial cleanup, and transparent Envelope bridging", async () => {
        const coordinator = new PeerCoordinator();
        let workerBOnline = true;
        const cancelledDials: string[] = [];

        // P0-1: Host ownership & generation protection.
        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            ownerToken: "conn-1",
            capabilities: ["peer_direct"],
        });
        assert.throws(
            () =>
                coordinator.registerNode({
                    host: "tui-1",
                    kind: "tui",
                    ownerToken: "conn-2",
                    capabilities: ["peer_direct"],
                }),
            /already owned by another active session/i,
        );
        // Stale connection token cannot unregister current owner.
        assert.equal(
            coordinator.unregisterNode("tui-1", "stale close", "conn-stale"),
            false,
        );
        assert.equal(coordinator.discover("tui-1").online, true);

        // P1-4: Accurate Worker online/offline discovery via isOnline().
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            ownerToken: "inc-a",
            capabilities: ["peer_direct"],
            dialOffer: async () => ({ dialId: "dial-fail-1", offerSdp: "offer-1" }),
            completeDial: async () => undefined,
            cancelDial: (dialId) => {
                cancelledDials.push(dialId);
            },
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            ownerToken: "inc-b",
            capabilities: ["peer_direct"],
            isOnline: () => workerBOnline,
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });

        assert.equal(coordinator.discover("worker-b").online, true);
        workerBOnline = false;
        assert.equal(coordinator.discover("worker-b").online, false);
        assert.equal(coordinator.discover("worker-b").peerDirect, false);

        // P1-3: When exchangeOffer fails (target offline), connectPeers cleans up pending dial.
        await assert.rejects(
            () =>
                coordinator.connectPeers({
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["artifact"],
                }),
            /offline/i,
        );
        assert.deepEqual(cancelledDials, ["dial-fail-1"]);
        workerBOnline = true;

        // P0-2: peer.connect rejects unprivileged remote caller trying to control worker-a.
        const portDef = createPeerRouteModule(coordinator);
        const connectOp = portDef.operations.find((o) => o.name === "connect")!.handle;
        await assert.rejects(
            async () =>
                await connectOp(
                    {
                        id: "c-1",
                        name: "connect",
                        payload: {
                            initiatorHost: "worker-a",
                            targetHost: "worker-b",
                            allowedPorts: ["artifact"],
                        },
                    },
                    {
                        connectionId: "conn-1",
                        sourceHost: "tui-1",
                        peer: "tui",
                        subject: { id: "remote-user", kind: "bearer" },
                        signal: new AbortController().signal,
                        afterReply: () => undefined,
                    } as never,
                ),
            /not authorized to orchestrate peer\.connect/i,
        );

        // Authorized local admin succeeds and returns active state.
        const connected = (await connectOp(
            {
                id: "c-2",
                name: "connect",
                payload: {
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["artifact"],
                },
            },
            {
                connectionId: "conn-local",
                sourceHost: "local-cli",
                peer: "cli",
                subject: { id: "local", kind: "local-owner" },
                signal: new AbortController().signal,
                afterReply: () => undefined,
            } as never,
        )) as { state: string };
        assert.equal(connected.state, "active");

        // P0-3: Transparent Envelope-level bridging between separate Endpoints (RPC + Stream).
        const epA = new Endpoint({ host: "worker-a" });
        const epB = new Endpoint({ host: "worker-b" });
        epA.registerExternalRoute("worker-b", async (env) => {
            const dec = await coordinator.authorizeGatewayForward(
                env.source.host,
                env.dest.host,
                env.dest.port,
            );
            if (dec.allowed) await epB.forwardEnvelope(env);
        });
        epB.registerExternalRoute("worker-a", async (env) => {
            await epA.forwardEnvelope(env);
        });

        const artRpcB = new Rpc(epB.bind("artifact"));
        artRpcB.handle("stat", (p) => ({ ok: true, p }));
        const artStreamB = new Stream(epB.bind("artifact"));
        artStreamB.onOpen(async (s) => {
            const msg = await s.readMessage();
            await s.send({ echoed: msg.type === "data" ? msg.message : null });
            await s.close();
        });

        const rpcFromA = new Rpc(epA.bind("artifact").connect("worker-b", "artifact"));
        assert.deepEqual(await rpcFromA.request("stat", { id: 1 }), {
            ok: true,
            p: { id: 1 },
        });
        const streamFromA = new Stream(epA.bind("artifact").connect("worker-b", "artifact"));
        const st = await streamFromA.open("artifact.pull", {});
        await st.send({ chunk: 42 });
        const stReply = await st.readMessage();
        assert.equal(stReply.type, "data");
        assert.deepEqual(stReply.message, { echoed: { chunk: 42 } });

        rpcFromA.close();
        streamFromA.close();
        artRpcB.close();
        artStreamB.close();
        epA.close();
        epB.close();
    });

    it("prevents cross-endpoint forwarding loops, enforces target online checks, and propagates forwardEnvelope errors", async () => {
        const coordinator = new PeerCoordinator();
        let workerOnline = false;
        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "alpha-worker",
            kind: "worker",
            instance: "alpha",
            capabilities: ["peer_direct"],
            isOnline: () => workerOnline,
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });

        // 1. Offline target must be denied by authorizeGatewayForward (both dynamic and active-grant paths).
        const offlineDyn = await coordinator.authorizeGatewayForward(
            "tui-1",
            "alpha-worker",
            "terminal",
        );
        assert.equal(offlineDyn.allowed, false);
        assert.match(offlineDyn.reason ?? "", /offline/i);

        workerOnline = true;
        await coordinator.exchangeOffer({
            initiatorHost: "tui-1",
            targetHost: "alpha-worker",
            allowedPorts: ["terminal"],
            offerSdp: "offer-1",
        });
        workerOnline = false;
        const offlineGrant = await coordinator.authorizeGatewayForward(
            "tui-1",
            "alpha-worker",
            "terminal",
        );
        assert.equal(offlineGrant.allowed, false);
        assert.match(offlineGrant.reason ?? "", /offline/i);

        // 2. forwardEnvelope enforces single-hop termination (never re-enters externalForwarder)
        //    and rejects when undeliverable instead of silently swallowing errors.
        const isolated = new Endpoint({ host: "alpha" });
        let forwarderCalls = 0;
        isolated.setExternalForwarder({
            canReach: () => true,
            forward: async () => {
                forwarderCalls += 1;
                return "forwarded";
            },
        });
        await assert.rejects(
            () =>
                isolated.forwardEnvelope({
                    source: { host: "tui-1", port: "terminal" },
                    dest: { host: "alpha-worker", port: "terminal" },
                    packet: {
                        protocol: "rpc",
                        type: "request",
                        id: "r-offline",
                        method: "ping",
                    },
                }),
            /No route for alpha-worker:terminal/i,
        );
        assert.equal(
            forwarderCalls,
            0,
            "forwardEnvelope must never bounce back into externalForwarder",
        );
        isolated.close();

        // 3. When externalForwarder.canReach(workerHost) is false, Route.#dispatch routes
        //    directly to #gateway instead of bouncing into #externalForwarder.
        let forwardCalls = 0;
        const epWithExternal = new Endpoint({ host: "alpha" });
        epWithExternal.setExternalForwarder({
            canReach: (host) => host !== "alpha-worker",
            forward: async () => {
                forwardCalls += 1;
                return "forwarded";
            },
        });
        await assert.rejects(
            () =>
                epWithExternal.bind("terminal").send(
                    { host: "alpha-worker", port: "terminal" },
                    {
                        protocol: "rpc",
                        type: "request",
                        id: "r-local",
                        method: "ping",
                    },
                ),
            /No route for alpha-worker:terminal/i,
        );
        assert.equal(
            forwardCalls,
            0,
            "externalForwarder must not be invoked when canReach(dest.host) is false",
        );
        epWithExternal.close();
    });

    it("enforces host ownership across ControlTransportServer session negotiation, Route peers, and gateway forwarding", async () => {
        const coordinator = new PeerCoordinator();
        const clientHosts = new Map<string, string>();
        let acceptConnection: ((conn: ControlAcceptedChannel) => void) | undefined;
        const listener: ControlTransportListener = {
            start: async (onAccepted) => {
                acceptConnection = onAccepted;
            },
            close: async () => {
                acceptConnection = undefined;
            },
        };
        const workerEndpoint = new Endpoint({ host: "alpha-worker" });
        const workerTermRpc = new Rpc(workerEndpoint.bind("terminal"));
        workerTermRpc.handle("ping", (_payload, context) => ({
            ok: true,
            from: context.peer.host,
        }));
        coordinator.registerNode({
            host: "alpha-worker",
            kind: "worker",
            instance: "alpha",
            ownerToken: "inc-alpha",
            capabilities: ["peer_direct"],
        });

        const server = new ControlTransportServer({
            authorizeForward: async (envelope) => {
                const decision = await coordinator.authorizeGatewayForward(
                    envelope.source.host,
                    envelope.dest.host,
                    envelope.dest.port,
                );
                return decision.allowed;
            },
            listeners: [listener],
            onConnectionDetached: (connectionId) => {
                const host = clientHosts.get(connectionId);
                if (host !== undefined) {
                    clientHosts.delete(connectionId);
                    coordinator.unregisterNode(host, "closed", connectionId);
                }
            },
            onSessionNegotiated: ({ connectionId, host, peer }) => {
                try {
                    coordinator.registerNode({
                        host,
                        kind: peer === "tui" || peer === "web" ? peer : "cli",
                        ownerToken: connectionId,
                        capabilities: ["peer_direct"],
                    });
                    clientHosts.set(connectionId, host);
                } catch (error) {
                    throw createRemoteError({
                        code: controlErrorCodes.clientIdentityInvalid,
                        message:
                            error instanceof Error ? error.message : String(error),
                        retryable: false,
                    });
                }
            },
            routes: {
                hosts: () => [
                    {
                        host: "@control",
                        ports: [
                            routeModule("server", {
                                hello: () => ({
                                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                                    serverVersion: "test",
                                }),
                                ping: () => ({ ok: true }),
                            }),
                        ],
                    },
                ],
                onChange: () => () => undefined,
            },
        });
        server.setExternalForwarder({
            canReach: (host) => host === "alpha-worker",
            forward: async (envelope) => {
                if (envelope.dest.host !== "alpha-worker") return "unroutable";
                await workerEndpoint.forwardEnvelope(envelope);
                return "forwarded";
            },
        });
        workerEndpoint.setExternalForwarder({
            canReach: (host) => host !== "alpha-worker",
            forward: async (envelope) => {
                await server.forwardEnvelope(envelope);
                return "forwarded";
            },
        });
        await server.start();

        const connectClient = (host: string) =>
            new Endpoint({
                host,
                connectChannel: async () => {
                    const [clientCh, serverCh] = createMemoryChannelPair();
                    acceptConnection!({
                        admission: {
                            allowedPeers: ["tui", "cli", "web"],
                            subject: { id: `sub:${host}`, kind: "local" },
                        },
                        channel: serverCh,
                    });
                    return clientCh;
                },
            });

        // 1. Legitimate owner negotiates hello and can forward to alpha-worker.
        const owner = connectClient("tui-owner");
        await createServerTransport(owner, { clientKind: "tui" }).hello();
        const ownerTermRpc = new Rpc(await owner.connect("alpha-worker", "terminal"));
        assert.deepEqual(await ownerTermRpc.request("ping", {}), {
            ok: true,
            from: "tui-owner",
        });

        // 2. Duplicate connection claiming the same host fails server.hello,
        //    cannot run control RPCs, cannot spoof gateway forwarding, and
        //    disconnecting it does not clobber the legitimate owner's route.
        const duplicate = connectClient("tui-owner");
        await assert.rejects(
            () => createServerTransport(duplicate, { clientKind: "tui" }).hello(),
            /already owned by another active session/i,
        );
        const dupServerRpc = new Rpc(await duplicate.connect("@control", "server"));
        await assert.rejects(
            () => dupServerRpc.request("ping", {}),
            /server\.hello must be the first request/i,
        );
        const dupTermRpc = new Rpc(await duplicate.connect("alpha-worker", "terminal"));
        await assert.rejects(
            () => dupTermRpc.request("ping", {}),
            /denied/i,
        );
        dupTermRpc.close();
        dupServerRpc.close();
        duplicate.close();

        // 3. Spoofing a registered Worker host fails server.hello and cannot hijack worker routing.
        const workerSpoofer = connectClient("alpha-worker");
        await assert.rejects(
            () => createServerTransport(workerSpoofer, { clientKind: "cli" }).hello(),
            /already owned by another active session/i,
        );
        workerSpoofer.close();

        // 4. Legitimate owner still receives forwarded replies from alpha-worker unaffected.
        assert.deepEqual(await ownerTermRpc.request("ping", {}), {
            ok: true,
            from: "tui-owner",
        });

        ownerTermRpc.close();
        owner.close();
        workerTermRpc.close();
        workerEndpoint.close();
        await server.close();
    });

    it("injects Control-authoritative terminalScope and seqOffset into peer grants and exposes peer.terminalScope", async () => {
        const coordinator = new PeerCoordinator();
        let currentOffset = 12;
        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "alpha-worker",
            kind: "worker",
            instance: "alpha",
            capabilities: ["peer_direct"],
            resolveTerminalScope: ({ terminalId, generation, takeover }) => {
                if (terminalId !== "term-1") {
                    throw new Error(`Unknown terminal ${terminalId}`);
                }
                if (generation !== undefined && generation !== 3) {
                    throw new Error("Terminal generation changed.");
                }
                return {
                    terminalId,
                    generation: 3,
                    allowTakeover: takeover !== false,
                    seqOffset: currentOffset,
                };
            },
            acceptOffer: async (grant) => ({
                answerSdp: `ans:${(grant.metadata as { seqOffset?: number })?.seqOffset}`,
            }),
        });

        // Client attempts to spoof seqOffset=999 and terminalScope; Control strips and injects authoritative values.
        const exchanged = await coordinator.exchangeOffer({
            initiatorHost: "tui-1",
            targetHost: "alpha-worker",
            allowedPorts: ["terminal"],
            offerSdp: "offer-1",
            metadata: {
                terminalId: "term-1",
                generation: 3,
                takeover: false,
                seqOffset: 999,
                terminalScope: {
                    terminalId: "term-evil",
                    generation: 1,
                    allowTakeover: true,
                    seqOffset: 999,
                },
            },
        });
        assert.equal(exchanged.answerSdp, "ans:12");
        assert.deepEqual(
            (exchanged.grant.metadata as Record<string, unknown>)?.terminalScope,
            {
                terminalId: "term-1",
                generation: 3,
                allowTakeover: false,
                seqOffset: 12,
            },
        );
        assert.equal(
            (exchanged.grant.metadata as Record<string, unknown>)?.seqOffset,
            12,
        );

        // A Gateway fallback attach does not need a direct grant, but its
        // terminal coordinates must still come from the Control resolver.
        currentOffset = 25;
        assert.deepEqual(
            coordinator.prepareGatewayTerminalAttach("alpha-worker", {
                terminalId: "term-1",
                generation: 3,
                takeover: false,
                seqOffset: 999,
                fromSeq: 42,
            }),
            {
                terminalId: "term-1",
                generation: 3,
                takeover: false,
                seqOffset: 25,
                fromSeq: 42,
            },
        );
        assert.throws(() => coordinator.prepareGatewayTerminalAttach("alpha-worker", {
            terminalId: "term-1",
            generation: 2,
            seqOffset: 999,
        }), /generation changed/i);
        assert.throws(() => coordinator.prepareGatewayTerminalAttach("alpha-worker", {
            terminalId: "unknown",
            generation: 3,
        }), /unknown terminal/i);

        // peer.terminalScope RPC returns updated authoritative seqOffset and rejects unregistered callers.
        const peerMod = createPeerRouteModule(coordinator);
        const scopeOp = peerMod.operations.find((op) => op.name === "terminalScope")!.handle;
        const fresh = await scopeOp(
            {
                id: "ts-1",
                name: "terminalScope",
                payload: {
                    targetHost: "alpha-worker",
                    terminalId: "term-1",
                    generation: 3,
                    takeover: true,
                },
            },
            {
                connectionId: "c-1",
                sourceHost: "tui-1",
                peer: "tui",
                signal: new AbortController().signal,
                afterReply: () => undefined,
            } as never,
        );
        assert.deepEqual(fresh, {
            terminalId: "term-1",
            generation: 3,
            allowTakeover: true,
            seqOffset: 25,
        });
        assert.throws(
            () =>
                scopeOp(
                    {
                        id: "ts-2",
                        name: "terminalScope",
                        payload: {
                            targetHost: "alpha-worker",
                            terminalId: "term-1",
                        },
                    },
                    {
                        connectionId: "c-2",
                        sourceHost: "unknown-client",
                        peer: "cli",
                        signal: new AbortController().signal,
                        afterReply: () => undefined,
                    } as never,
                ),
            /not registered/i,
        );
    });

    it("supports local-admin CLI peer.grants(host) and peer.revoke({ host | grantId }) while restricting remote callers", async () => {
        const coordinator = new PeerCoordinator();
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });
        const exchanged = await coordinator.exchangeOffer({
            initiatorHost: "worker-a",
            targetHost: "worker-b",
            allowedPorts: ["artifact"],
            offerSdp: "offer-1",
        });

        const peerMod = createPeerRouteModule(coordinator);
        const grantsOp = peerMod.operations.find((op) => op.name === "grants")!.handle;
        const revokeOp = peerMod.operations.find((op) => op.name === "revoke")!.handle;

        const localCtx = {
            connectionId: "conn-cli",
            sourceHost: "cli-admin",
            peer: "cli",
            subject: { id: "local", kind: "local-owner" },
            signal: new AbortController().signal,
            afterReply: () => undefined,
        } as never;
        const remoteCtx = {
            connectionId: "conn-remote",
            sourceHost: "remote-tui",
            peer: "tui",
            subject: { id: "remote-user", kind: "bearer" },
            signal: new AbortController().signal,
            afterReply: () => undefined,
        } as never;

        // Remote caller is strictly confined to its own grants and cannot revoke another host.
        const remoteGrants = (await grantsOp(
            { id: "g-1", name: "grants", payload: { host: "worker-a" } },
            remoteCtx,
        )) as { grants: unknown[] };
        assert.equal(remoteGrants.grants.length, 0);
        assert.throws(
            () =>
                revokeOp(
                    { id: "r-1", name: "revoke", payload: { host: "worker-a" } },
                    remoteCtx,
                ),
            /not authorized to revoke grants for host/i,
        );

        // Local admin can inspect worker-a's grants and revoke by host.
        const inspected = (await grantsOp(
            { id: "g-2", name: "grants", payload: { host: "worker-a" } },
            localCtx,
        )) as { grants: Array<{ grantId: string }> };
        assert.equal(inspected.grants.length, 1);
        assert.equal(inspected.grants[0]!.grantId, exchanged.grant.grantId);

        const revoked = (await revokeOp(
            { id: "r-2", name: "revoke", payload: { host: "worker-a", reason: "cli" } },
            localCtx,
        )) as { revoked: boolean; count: number };
        assert.equal(revoked.revoked, true);
        assert.equal(revoked.count, 1);
        assert.equal(coordinator.activeGrants().length, 0);
    });

    it("rejects unscoped client terminal offers when resolveTerminalScope is set and prevents zombie hosts on mid-hello disconnect", async () => {
        const coordinator = new PeerCoordinator();
        coordinator.registerNode({
            host: "tui-1",
            kind: "tui",
            capabilities: ["peer_direct"],
        });
        coordinator.registerNode({
            host: "alpha-worker",
            kind: "worker",
            instance: "alpha",
            capabilities: ["peer_direct"],
            resolveTerminalScope: ({ terminalId }) => ({
                terminalId,
                generation: 1,
                allowTakeover: true,
                seqOffset: 5,
            }),
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });

        // 1. Client omitting metadata.terminalId cannot bypass terminalScope confinement.
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "tui-1",
                    targetHost: "alpha-worker",
                    allowedPorts: ["terminal"],
                    offerSdp: "offer-no-tid",
                }),
            /requires metadata\.terminalId/i,
        );

        // 2. Disconnecting mid-server.hello must never leave a zombie owner in ControlTransportServer or PeerCoordinator.
        const clientHosts = new Map<string, string>();
        let acceptConnection: ((conn: ControlAcceptedChannel) => void) | undefined;
        let releaseHello!: () => void;
        let helloEntered!: () => void;
        const helloEnteredPromise = new Promise<void>((r) => {
            helloEntered = r;
        });
        let blockFirstHello = true;
        const server = new ControlTransportServer({
            listeners: [
                {
                    start: async (onAccepted) => {
                        acceptConnection = onAccepted;
                    },
                    close: async () => {
                        acceptConnection = undefined;
                    },
                },
            ],
            onConnectionDetached: (connectionId) => {
                const host = clientHosts.get(connectionId);
                if (host !== undefined) {
                    clientHosts.delete(connectionId);
                    coordinator.unregisterNode(host, "closed", connectionId);
                }
            },
            onSessionNegotiated: ({ connectionId, host, peer }) => {
                coordinator.registerNode({
                    host,
                    kind: peer === "tui" || peer === "web" ? peer : "cli",
                    ownerToken: connectionId,
                    capabilities: ["peer_direct"],
                });
                clientHosts.set(connectionId, host);
            },
            routes: {
                hosts: () => [
                    {
                        host: "@control",
                        ports: [
                            routeModule("server", {
                                hello: async () => {
                                    if (blockFirstHello) {
                                        blockFirstHello = false;
                                        helloEntered();
                                        await new Promise<void>((r) => {
                                            releaseHello = r;
                                        });
                                    }
                                    return {
                                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                                        serverVersion: "test",
                                    };
                                },
                            }),
                        ],
                    },
                ],
                onChange: () => () => undefined,
            },
        });
        await server.start();

        const connectClient = (host: string) =>
            new Endpoint({
                host,
                connectChannel: async () => {
                    const [clientCh, serverCh] = createMemoryChannelPair();
                    acceptConnection!({
                        admission: {
                            allowedPeers: ["tui", "cli"],
                            subject: { id: "local", kind: "local-owner" },
                        },
                        channel: serverCh,
                    });
                    return clientCh;
                },
            });

        const racingClient = connectClient("tui-race");
        const racingHello = createServerTransport(racingClient, {
            clientKind: "tui",
        })
            .hello()
            .catch(() => undefined);
        await helloEnteredPromise;
        // Disconnect BEFORE hello finishes, then let hello resolve.
        racingClient.close();
        await new Promise((r) => setTimeout(r, 15));
        releaseHello();
        await racingHello;
        await new Promise((r) => setTimeout(r, 15));

        assert.equal(
            coordinator.node("tui-race"),
            undefined,
            "mid-hello disconnect must not register a zombie node",
        );

        // A subsequent legitimate client with the same host can negotiate cleanly.
        const freshClient = connectClient("tui-race");
        await createServerTransport(freshClient, { clientKind: "tui" }).hello();
        assert.equal(coordinator.node("tui-race")?.host, "tui-race");

        freshClient.close();
        await server.close();
    });
});
