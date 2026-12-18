import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    ChannelBase,
    Endpoint,
    isSecurePacket,
    Rpc,
    Stream,
    controlErrorCodes,
    createRemoteError,
    createServerTransport,
    routeModule,
} from "@portable-devshell/shared";
import {
    createPeerControlObject,
    defaultPeerLinkPolicy,
    defaultPeerPolicy,
    defaultPeerVisibility,
    PeerCoordinator,
    type PeerAuditEvent,
} from "../../src/server/peer/index.js";

function createPeerTestAdapter(coordinator: PeerCoordinator) {
    const spec = createPeerControlObject(coordinator);
    const handle = {
        definitionId: spec.definition.id,
        objectId: spec.objectId,
        path: "/network/peers",
    };
    return {
        operations: spec.definition.methods.map((m) => ({
            name: m.name,
            handle: (
                request: { id: string; name: string; payload?: unknown },
                context: { signal?: AbortSignal },
            ) =>
                spec.handler(handle, m.name, request.payload as never, {
                    portContext: context as never,
                    signal: context.signal ?? new AbortController().signal,
                }),
        })),
    };
}
import { isEntryInstanceAllowedTarget } from "../../src/instance/Public.js";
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

        // Physical link offers targeting non-worker peers must be denied by linkPolicy.
        coordinator.registerNode({
            host: "tui-2",
            kind: "tui",
            capabilities: ["peer_direct"],
            acceptOffer: async () => ({ answerSdp: "unused" }),
        });
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "tui-1",
                    targetHost: "tui-2",
                    offerSdp: "v=0-offer",
                }),
            /is not a worker/i,
        );

        // TUI requesting a physical link to worker-a receives a pure physical grant.
        const issued = await coordinator.exchangeOffer({
            initiatorHost: "tui-1",
            targetHost: "worker-a",
            offerSdp: "v=0-offer-term",
        });
        assert.equal(issued.answerSdp, "answer-for:v=0-offer-term");
        assert.equal("allowedPorts" in issued.grant, false);
        assert.equal("metadata" in issued.grant, false);
        assert.equal(issued.grant.initiatorHost, "tui-1");
        assert.equal(issued.grant.targetHost, "worker-a");
        assert.equal(coordinator.activeGrants("tui-1").length, 1);

        // Revocation notifies participants and removes grant.
        assert.equal(coordinator.revokeGrant(issued.grant.grantId, "session ended"), true);
        assert.equal(coordinator.activeGrants("tui-1").length, 0);
        assert.deepEqual(revokedAtWorker, [issued.grant.grantId]);

        const events = coordinator.auditLog().map((e) => e.event);
        assert.deepEqual(events, ["peer.grant.denied", "peer.grant.issued", "peer.grant.revoked"]);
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
            offerSdp: "offer-a",
        });

        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "worker-b",
                    targetHost: "worker-a",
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
            offerSdp: "offer-b-2",
        });
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    offerSdp: "offer-a-2",
                }),
            /glare conflict/i,
        );
        releaseWorkerA();
        const resB = await offerFromB;
        assert.equal(resB.answerSdp, "answer-a-2");
    });

    it("forwards authenticated RPC through the star switch without exposing business ports", async () => {
        const coordinator = new PeerCoordinator();
        const workerA = new Endpoint({ host: "worker-a" });
        const workerB = new Endpoint({ host: "worker-b" });
        let authorityKey = "";
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            configureTrust: async (key) => {
                authorityKey = key;
                return workerA.securePublicKey();
            },
            installCredential: async (credential) =>
                workerA.installPeerCredential({ authorityKey, credential }),
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            configureTrust: async () => workerB.securePublicKey(),
        });
        const input = {
            initiatorHost: "worker-a",
            targetHost: "worker-b",
            allowedPorts: ["artifact"],
        };
        const issued = await coordinator.authorizeCredential(input);
        await workerB.installPeerCredential(issued);
        for (const [source, target] of [
            [workerA, workerB],
            [workerB, workerA],
        ]) {
            source.setExternalForwarder({
                canReach: (host) => host === target.host,
                forward: async (envelope) => {
                    assert.ok(isSecurePacket(envelope.packet));
                    assert.equal(envelope.dest.port, "secure");
                    await target.forwardEnvelope(envelope);
                    return "forwarded";
                },
            });
        }
        const artifactRpc = new Rpc(workerB.bind("artifact"));
        artifactRpc.handle("stat", (payload) => ({ ok: true, payload }));
        const client = new Rpc(workerA.bind("artifact").connect("worker-b", "artifact"));
        try {
            assert.deepEqual(await client.request("stat", { id: "art-1" }), {
                ok: true,
                payload: { id: "art-1" },
            });
            await assert.rejects(
                coordinator.authorizeCredential({ ...input, allowedPorts: ["core"] }),
                /denies port/,
            );
            const denied = new Rpc(workerA.bind("core").connect("worker-b", "core"));
            try {
                await assert.rejects(denied.request("admin", {}), /credential/);
            } finally {
                denied.close();
            }
        } finally {
            client.close();
            artifactRpc.close();
            workerA.close();
            workerB.close();
        }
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

        const portDef = createPeerTestAdapter(coordinator);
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

        // P1-5: Disconnect initiator while target.acceptOffer is in flight.
        const pendingOffer = coordinator.exchangeOffer({
            initiatorHost: "worker-a",
            targetHost: "worker-b",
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

    it("orchestrates active Worker-to-Worker connectPeers", async () => {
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
        assert.equal(coordinator.unregisterNode("tui-1", "stale close", "conn-stale"), false);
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
        const portDef = createPeerTestAdapter(coordinator);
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
                        subject: { id: "remote-user", kind: "remote-client" },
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
            await epB.forwardEnvelope(env);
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
        const workerOnline = false;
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

        // Offline peers cannot obtain an end-to-end credential.
        await assert.rejects(
            coordinator.authorizeCredential({
                initiatorHost: "tui-1",
                targetHost: "alpha-worker",
                allowedPorts: ["terminal"],
            }),
            /unavailable/i,
        );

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
        const workerTermStream = new Stream(workerEndpoint.bind("terminal"));
        workerTermStream.onOpen(async (stream) => {
            await stream.send({ ok: true });
            await stream.close();
        });
        coordinator.registerNode({
            host: "alpha-worker",
            kind: "worker",
            instance: "alpha",
            ownerToken: "inc-alpha",
            capabilities: ["peer_direct"],
            configureTrust: async () => workerEndpoint.securePublicKey(),
            resolveTerminalScope: ({ terminalId }) => ({
                terminalId,
                generation: 1,
                allowTakeover: false,
                seqOffset: 0,
            }),
        });

        const server = new ControlTransportServer({
            authorizeForward: (envelope) => isSecurePacket(envelope.packet),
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
                        message: error instanceof Error ? error.message : String(error),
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
        const forwardedSources: string[] = [];
        server.setExternalForwarder({
            canReach: (host) => host === "alpha-worker",
            forward: async (envelope) => {
                if (envelope.dest.host !== "alpha-worker") return "unroutable";
                forwardedSources.push(envelope.source.host);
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
        const issued = await coordinator.authorizeCredential({
            initiatorHost: owner.host,
            targetHost: workerEndpoint.host,
            allowedPorts: ["terminal"],
            publicKey: await owner.securePublicKey(),
            metadata: { terminalId: "t", generation: 1, takeover: false },
        });
        await owner.installPeerCredential(issued);
        await workerEndpoint.installPeerCredential(issued);
        const ownerTermStream = new Stream(await owner.connect("alpha-worker", "terminal"));
        const verifyOwner = async () => {
            const stream = await ownerTermStream.open("attach", {
                terminalId: "t",
                generation: 1,
                seqOffset: 0,
                takeover: false,
            });
            const message = await stream.readMessage();
            assert.equal(message.type, "data");
            assert.deepEqual(message.message, { ok: true });
        };
        await verifyOwner();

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
        await assert.rejects(() => dupTermRpc.request("ping", {}), /denied/i);
        dupTermRpc.close();
        dupServerRpc.close();
        duplicate.close();

        // 3. Spoofing any `*-worker` host (registered or future) is reserved by Control at server.hello.
        const workerSpoofer = connectClient("alpha-worker");
        await assert.rejects(
            () => createServerTransport(workerSpoofer, { clientKind: "cli" }).hello(),
            /reserved by Control/i,
        );
        workerSpoofer.close();

        const futureWorkerSpoofer = connectClient("future-worker");
        await assert.rejects(
            () => createServerTransport(futureWorkerSpoofer, { clientKind: "cli" }).hello(),
            /reserved by Control/i,
        );
        futureWorkerSpoofer.close();

        // 4. An authenticated sibling client cannot forward a SecurePacket with a spoofed source.host.
        const otherClient = connectClient("tui-other");
        await createServerTransport(otherClient, { clientKind: "tui" }).hello();
        const countBeforeSpoof = forwardedSources.length;
        const spoofPort = otherClient.bind("secure", "tui-owner");
        await spoofPort.send(
            { host: "alpha-worker", port: "secure" },
            {
                protocol: "secure",
                kind: "record",
                sessionId: new Uint8Array(16).fill(1),
                sequence: 1,
                ciphertext: new Uint8Array(32).fill(2),
                hops: 8,
            },
            { host: "tui-owner", port: "secure" },
        );
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(
            forwardedSources.length,
            countBeforeSpoof,
            "ControlTransportServer must not forward SecurePackets whose source.host does not match the incoming client",
        );
        otherClient.close();

        const controlSpoofer = connectClient("server");
        await assert.rejects(
            () => createServerTransport(controlSpoofer, { clientKind: "cli" }).hello(),
            /reserved by Control/i,
        );
        controlSpoofer.close();

        // 4. Legitimate owner still receives forwarded replies from alpha-worker unaffected.
        await verifyOwner();
        ownerTermStream.close();
        owner.close();
        workerTermStream.close();
        workerEndpoint.close();
        await server.close();
    });

    it("injects Control-authoritative terminalScope into signed credentials, not physical grants", async () => {
        const coordinator = new PeerCoordinator();
        let currentOffset = 12;
        const tui = new Endpoint({ host: "tui-1" });
        const worker = new Endpoint({ host: "alpha-worker" });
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
            configureTrust: async () => worker.securePublicKey(),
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
                answerSdp: `ans:${grant.grantId}`,
            }),
        });

        const input = {
            initiatorHost: "tui-1",
            targetHost: "alpha-worker",
            allowedPorts: ["terminal"],
            publicKey: await tui.securePublicKey(),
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
        };
        const issued = await coordinator.authorizeCredential(input);
        const expected = {
            terminalId: "term-1",
            generation: 3,
            allowTakeover: false,
            seqOffset: 12,
        };
        assert.deepEqual(issued.terminalScope, expected);
        await tui.installPeerCredential(issued);
        assert.deepEqual(
            coordinator.activeCredentials("tui-1")[0].metadata?.terminalScope,
            expected,
        );
        const exchanged = await coordinator.exchangeOffer({
            initiatorHost: input.initiatorHost,
            targetHost: input.targetHost,
            offerSdp: "offer-1",
        });
        assert.equal("metadata" in exchanged.grant, false);
        assert.equal("allowedPorts" in exchanged.grant, false);

        currentOffset = 25;
        assert.deepEqual((await coordinator.authorizeCredential(input)).terminalScope, {
            ...expected,
            seqOffset: 25,
        });
        await assert.rejects(
            coordinator.authorizeCredential({
                ...input,
                metadata: { terminalId: "term-1", generation: 2 },
            }),
            /generation changed/i,
        );
        await assert.rejects(
            coordinator.authorizeCredential({
                ...input,
                metadata: { terminalId: "unknown", generation: 3 },
            }),
            /unknown terminal/i,
        );
        tui.close();
        worker.close();

        // The public signing route binds the initiator to the authenticated session.
        const authorize = createPeerTestAdapter(coordinator).operations.find(
            (op) => op.name === "authorize",
        )!.handle;
        await assert.rejects(
            async () =>
                authorize(
                    {
                        id: "ts-2",
                        name: "authorize",
                        payload: {
                            targetHost: "alpha-worker",
                            allowedPorts: ["terminal"],
                            publicKey: input.publicKey,
                            metadata: input.metadata,
                            initiatorHost: "tui-1",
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
            /unavailable/i,
        );
    });

    it("renews the same data lease, rechecks scope and rejects revoked renewals", async () => {
        let now = Date.now();
        let generation = 1;
        const coordinator = new PeerCoordinator({ now: () => now, defaultTtlMs: 1000 });
        const client = new Endpoint({ host: "tui-lease" });
        const worker = new Endpoint({ host: "worker-lease" });
        let authorityKey = "";
        const installed: string[] = [];
        const revoked: string[] = [];
        coordinator.registerNode({ host: client.host, kind: "tui", capabilities: ["peer_direct"] });
        coordinator.registerNode({
            host: worker.host,
            kind: "worker",
            capabilities: ["peer_direct"],
            configureTrust: async (key) => {
                authorityKey = key;
                return worker.securePublicKey();
            },
            installCredential: async (credential) => {
                installed.push(credential);
                await worker.installPeerCredential({ authorityKey, credential });
            },
            revokeCredential: async (id) => {
                revoked.push(id);
                worker.revokePeerCredential(id);
            },
            resolveTerminalScope: ({ terminalId }) => ({
                terminalId,
                generation,
                seqOffset: 0,
                allowTakeover: false,
            }),
        });
        try {
            const issued = await coordinator.authorizeCredential({
                initiatorHost: client.host,
                targetHost: worker.host,
                allowedPorts: ["terminal"],
                publicKey: await client.securePublicKey(),
                metadata: { terminalId: "t", generation: 1, takeover: false },
            });
            await client.installPeerCredential(issued);
            await assert.rejects(coordinator.renewCredential("other", issued.grantId), /not owned/);
            now += 600;
            const renewal = await coordinator.renewCredential(client.host, issued.grantId);
            assert.equal(renewal.grantId, issued.grantId);
            assert.equal(renewal.expiresAt, issued.expiresAt + 600);
            await client.installPeerCredential(renewal);
            assert.equal(installed.length, 2);
            generation = 2;
            await assert.rejects(
                coordinator.renewCredential(client.host, issued.grantId),
                /authorization changed/,
            );
            assert.deepEqual(revoked, [issued.grantId]);
            await assert.rejects(
                coordinator.renewCredential(client.host, issued.grantId),
                /revoked/,
            );
        } finally {
            coordinator.close();
            client.close();
            worker.close();
        }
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
            offerSdp: "offer-1",
        });

        const peerMod = createPeerTestAdapter(coordinator);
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
            subject: { id: "remote-user", kind: "remote-client" },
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
            () => revokeOp({ id: "r-1", name: "revoke", payload: { host: "worker-a" } }, remoteCtx),
            /not authorized to revoke grants for host/i,
        );

        // Local admin can inspect worker-a's grants (tagged by kind) and revoke by host.
        const inspected = (await grantsOp(
            { id: "g-2", name: "grants", payload: { host: "worker-a" } },
            localCtx,
        )) as { grants: Array<{ kind: "link" | "credential"; grantId: string }> };
        assert.equal(inspected.grants.length, 1);
        assert.equal(inspected.grants[0]!.kind, "link");
        assert.equal(inspected.grants[0]!.grantId, exchanged.grant.grantId);

        const revoked = (await revokeOp(
            { id: "r-2", name: "revoke", payload: { host: "worker-a", reason: "cli" } },
            localCtx,
        )) as { revoked: boolean; count: number };
        assert.equal(revoked.revoked, true);
        assert.equal(revoked.count, 1);
        assert.equal(coordinator.activeGrants().length, 0);
    });

    it("rejects unscoped terminal credentials and prevents zombie hosts on mid-hello disconnect", async () => {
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
            configureTrust: async () => {
                throw new Error("Unscoped credential must be rejected before key exchange.");
            },
            resolveTerminalScope: ({ terminalId }) => ({
                terminalId,
                generation: 1,
                allowTakeover: true,
                seqOffset: 5,
            }),
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
        });

        await assert.rejects(
            coordinator.authorizeCredential({
                initiatorHost: "tui-1",
                targetHost: "alpha-worker",
                allowedPorts: ["terminal"],
            }),
            /requires terminalId/i,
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

    it("enforces remote instance ACL on peer discovery, listing, authorization, and lease renewal", async () => {
        const acls = new Map<string, string[]>([
            ["alpha", ["beta"]],
            ["beta", []],
            ["gamma", ["*"]],
        ]);
        const instances = {
            get: (name: string) => {
                const remoteAcl = acls.get(name);
                return remoteAcl === undefined ? undefined : { config: { remoteAcl } };
            },
        } as unknown as Parameters<typeof isEntryInstanceAllowedTarget>[0];

        const workerAlpha = new Endpoint({ host: "alpha-worker" });
        const workerBeta = new Endpoint({ host: "beta-worker" });
        const workerGamma = new Endpoint({ host: "gamma-worker" });
        const audit: PeerAuditEvent[] = [];
        const coordinator = new PeerCoordinator({
            onAudit: (event) => audit.push(event),
            linkPolicy: (input) => {
                const base = defaultPeerLinkPolicy(input);
                if (!base.allowed) return base;
                if (input.initiator.kind === "worker") {
                    if (
                        input.initiator.instance === undefined ||
                        input.target.instance === undefined ||
                        !isEntryInstanceAllowedTarget(
                            instances,
                            input.initiator.instance,
                            input.target.instance,
                        )
                    ) {
                        return {
                            allowed: false,
                            reason: `Instance ${input.target.instance ?? input.target.host} is not accessible from ${input.initiator.instance ?? input.initiator.host}.`,
                        };
                    }
                }
                return base;
            },
            policy: (input) => {
                const base = defaultPeerPolicy(input);
                if (!base.allowed) return base;
                if (input.initiator.kind === "worker") {
                    if (
                        input.initiator.instance === undefined ||
                        input.target.instance === undefined ||
                        !isEntryInstanceAllowedTarget(
                            instances,
                            input.initiator.instance,
                            input.target.instance,
                        )
                    ) {
                        return {
                            allowed: false,
                            reason: `Instance ${input.target.instance ?? input.target.host} is not accessible from ${input.initiator.instance ?? input.initiator.host}.`,
                        };
                    }
                }
                return base;
            },
            canDiscover: (input) => {
                if (!defaultPeerVisibility(input)) return false;
                if (input.isLocalAdmin) return true;
                if (input.caller?.kind === "worker") {
                    if (input.caller.host === input.target.host) return true;
                    return (
                        input.target.kind === "worker" &&
                        input.caller.instance !== undefined &&
                        input.target.instance !== undefined &&
                        isEntryInstanceAllowedTarget(
                            instances,
                            input.caller.instance,
                            input.target.instance,
                        )
                    );
                }
                return true;
            },
        });
        for (const [host, instance, ep] of [
            ["alpha-worker", "alpha", workerAlpha],
            ["beta-worker", "beta", workerBeta],
            ["gamma-worker", "gamma", workerGamma],
        ] as const) {
            let authKey = "";
            coordinator.registerNode({
                host,
                kind: "worker",
                instance,
                capabilities: ["peer_direct"],
                configureTrust: async (key) => {
                    authKey = key;
                    return ep.securePublicKey();
                },
                installCredential: async (credential) =>
                    ep.installPeerCredential({ authorityKey: authKey, credential }),
                acceptOffer: async () => ({ answerSdp: "v=0\r\nanswer" }),
            });
        }
        coordinator.registerNode({ host: "tui-1", kind: "tui", capabilities: ["peer_direct"] });
        coordinator.registerNode({ host: "web-1", kind: "web", capabilities: ["peer_direct"] });

        const peerMod = createPeerTestAdapter(coordinator);
        const op = (name: string) => peerMod.operations.find((o) => o.name === name)!.handle;
        const makeCtx = (
            sourceHost: string,
            peer: "tui" | "cli" | "web" = "cli",
            subject?: { readonly id: string; readonly kind: "local-owner" | "remote-client" },
        ) => ({
            connectionId: `conn-${sourceHost}`,
            host: "@control",
            peer,
            requestId: `req-${sourceHost}`,
            sourceHost,
            signal: new AbortController().signal,
            afterReply: () => undefined,
            ...(subject === undefined ? {} : { subject }),
        });

        // Worker alpha can only discover self + beta (not gamma, not clients).
        const alphaDiscoverBeta = (await op("discover")(
            { id: "d1", name: "discover", payload: { targetHost: "beta-worker" } },
            makeCtx("alpha-worker"),
        )) as { online: boolean; peerDirect: boolean };
        assert.equal(alphaDiscoverBeta.online, true);
        assert.equal(alphaDiscoverBeta.peerDirect, true);

        const alphaDiscoverGamma = (await op("discover")(
            { id: "d2", name: "discover", payload: { targetHost: "gamma-worker" } },
            makeCtx("alpha-worker"),
        )) as { online: boolean; peerDirect: boolean; kind?: string };
        assert.deepEqual(alphaDiscoverGamma, {
            host: "gamma-worker",
            online: false,
            peerDirect: false,
        });

        const alphaList = (await op("list")(
            { id: "l1", name: "list", payload: {} },
            makeCtx("alpha-worker"),
        )) as { nodes: Array<{ host: string }> };
        assert.deepEqual(alphaList.nodes.map((n) => n.host).sort(), [
            "alpha-worker",
            "beta-worker",
        ]);

        // Non-admin web client cannot enumerate sibling clients, but local-owner admin can.
        const webList = (await op("list")(
            { id: "l2", name: "list", payload: {} },
            makeCtx("web-1", "web"),
        )) as { nodes: Array<{ host: string }> };
        assert.equal(
            webList.nodes.some((n) => n.host === "tui-1"),
            false,
        );
        assert.equal(
            webList.nodes.some((n) => n.host === "web-1"),
            true,
        );

        const adminList = (await op("list")(
            { id: "l3", name: "list", payload: {} },
            makeCtx("tui-1", "tui", { id: "local", kind: "local-owner" }),
        )) as { nodes: Array<{ host: string }> };
        assert.equal(
            adminList.nodes.some((n) => n.host === "web-1"),
            true,
        );

        // Unauthorized worker-to-worker offer & authorize are rejected.
        await assert.rejects(
            () =>
                coordinator.exchangeOffer({
                    initiatorHost: "alpha-worker",
                    targetHost: "gamma-worker",
                    offerSdp: "v=0\r\noffer",
                }),
            /not accessible from alpha/i,
        );
        assert.equal(audit.at(-1)?.event, "peer.grant.denied");

        await assert.rejects(
            () =>
                coordinator.authorizeCredential({
                    initiatorHost: "alpha-worker",
                    targetHost: "gamma-worker",
                    allowedPorts: ["artifact"],
                }),
            /not accessible from alpha/i,
        );
        // Management port `peer` is always denied on logical credentials.
        await assert.rejects(
            () =>
                coordinator.authorizeCredential({
                    initiatorHost: "alpha-worker",
                    targetHost: "beta-worker",
                    allowedPorts: ["peer"],
                }),
            /denies port\(s\) \[peer\]/i,
        );

        // Authorized alpha -> beta succeeds, then fails renewal when ACL is narrowed.
        const lease = await coordinator.authorizeCredential({
            initiatorHost: "alpha-worker",
            targetHost: "beta-worker",
            allowedPorts: ["artifact"],
        });
        acls.set("alpha", []);
        await assert.rejects(
            () => coordinator.renewCredential("alpha-worker", lease.grantId),
            /no longer authorized/i,
        );

        coordinator.close();
        workerAlpha.close();
        workerBeta.close();
        workerGamma.close();
    });

    it("revokes active physical grants and credentials on revalidatePolicies when remote ACL tightens", async () => {
        const acls = new Map<string, string[]>([
            ["alpha", ["beta"]],
            ["gamma", ["beta"]],
            ["beta", []],
        ]);
        const instances = {
            get: (name: string) => {
                const remoteAcl = acls.get(name);
                return remoteAcl === undefined ? undefined : { config: { remoteAcl } };
            },
        } as unknown as Parameters<typeof isEntryInstanceAllowedTarget>[0];

        const workerAlpha = new Endpoint({ host: "alpha-worker" });
        const workerBeta = new Endpoint({ host: "beta-worker" });
        const workerGamma = new Endpoint({ host: "gamma-worker" });
        const revokedGrants: string[] = [];
        const revokedCredentials: string[] = [];

        const checkAcl = (
            initiator: { readonly kind: string; readonly instance?: string; readonly host: string },
            target: { readonly instance?: string; readonly host: string },
        ) => {
            if (initiator.kind !== "worker") return undefined;
            if (
                initiator.instance === undefined ||
                target.instance === undefined ||
                !isEntryInstanceAllowedTarget(instances, initiator.instance, target.instance)
            ) {
                return `Instance ${target.instance ?? target.host} is not accessible from ${initiator.instance ?? initiator.host}.`;
            }
            return undefined;
        };

        const coordinator = new PeerCoordinator({
            linkPolicy: (input) => {
                const base = defaultPeerLinkPolicy(input);
                if (!base.allowed) return base;
                const denial = checkAcl(input.initiator, input.target);
                return denial === undefined ? base : { allowed: false, reason: denial };
            },
            policy: (input) => {
                const base = defaultPeerPolicy(input);
                if (!base.allowed) return base;
                const denial = checkAcl(input.initiator, input.target);
                return denial === undefined ? base : { allowed: false, reason: denial };
            },
        });
        for (const [host, instance, ep] of [
            ["alpha-worker", "alpha", workerAlpha],
            ["beta-worker", "beta", workerBeta],
            ["gamma-worker", "gamma", workerGamma],
        ] as const) {
            let authKey = "";
            coordinator.registerNode({
                host,
                kind: "worker",
                instance,
                capabilities: ["peer_direct"],
                configureTrust: async (key) => {
                    authKey = key;
                    return ep.securePublicKey();
                },
                installCredential: async (credential) =>
                    ep.installPeerCredential({ authorityKey: authKey, credential }),
                revokeCredential: async (grantId) => {
                    revokedCredentials.push(`${host}:${grantId}`);
                },
                acceptOffer: async () => ({ answerSdp: "v=0\r\nanswer" }),
                revokeGrant: (grantId) => {
                    revokedGrants.push(`${host}:${grantId}`);
                },
            });
        }

        const alphaGrant = await coordinator.exchangeOffer({
            initiatorHost: "alpha-worker",
            targetHost: "beta-worker",
            offerSdp: "offer-alpha-beta",
        });
        const alphaCred = await coordinator.authorizeCredential({
            initiatorHost: "alpha-worker",
            targetHost: "beta-worker",
            allowedPorts: ["artifact"],
        });
        const gammaGrant = await coordinator.exchangeOffer({
            initiatorHost: "gamma-worker",
            targetHost: "beta-worker",
            offerSdp: "offer-gamma-beta",
        });
        const gammaCred = await coordinator.authorizeCredential({
            initiatorHost: "gamma-worker",
            targetHost: "beta-worker",
            allowedPorts: ["artifact"],
        });

        // Tighten alpha's ACL to deny beta while leaving gamma -> beta allowed.
        acls.set("alpha", []);
        const revokedCount = await coordinator.revalidatePolicies("ACL tightened");
        assert.equal(revokedCount, 2);
        assert.deepEqual(
            coordinator.activeGrants().map((g) => g.grantId),
            [gammaGrant.grant.grantId],
        );
        assert.deepEqual(
            coordinator.activeCredentials().map((c) => c.grantId),
            [gammaCred.grantId],
        );
        assert.ok(revokedGrants.includes(`beta-worker:${alphaGrant.grant.grantId}`));
        assert.ok(revokedCredentials.includes(`beta-worker:${alphaCred.grantId}`));
        assert.ok(revokedCredentials.includes(`alpha-worker:${alphaCred.grantId}`));

        coordinator.close();
        workerAlpha.close();
        workerBeta.close();
        workerGamma.close();
    });

    it("defers credential revocation while worker is offline, stops retries on unregister, and cleans up orphaned credentials in connectPeers", async () => {
        const coordinator = new PeerCoordinator({ defaultTtlMs: 60_000 });
        const workerA = new Endpoint({ host: "worker-a" });
        const workerB = new Endpoint({ host: "worker-b" });
        let workerBOnline = true;
        const revokeCallsA: string[] = [];
        const revokeCallsB: string[] = [];

        let authA = "";
        let authB = "";
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            configureTrust: async (k) => {
                authA = k;
                return workerA.securePublicKey();
            },
            installCredential: async (c) =>
                workerA.installPeerCredential({ authorityKey: authA, credential: c }),
            revokeCredential: async (id) => {
                revokeCallsA.push(id);
            },
            dialOffer: async () => ({ dialId: "dial-1", offerSdp: "v=0-offer" }),
            completeDial: async () => {
                throw new Error("ICE failed");
            },
        });
        coordinator.registerNode({
            host: "worker-b",
            kind: "worker",
            capabilities: ["peer_direct"],
            isOnline: () => workerBOnline,
            configureTrust: async (k) => {
                authB = k;
                return workerB.securePublicKey();
            },
            installCredential: async (c) =>
                workerB.installPeerCredential({ authorityKey: authB, credential: c }),
            revokeCredential: async (id) => {
                revokeCallsB.push(id);
            },
            acceptOffer: async () => ({ answerSdp: "v=0-ans" }),
        });

        // 1. connectPeers cleans up orphaned credential when completeDial fails.
        await assert.rejects(
            () =>
                coordinator.connectPeers({
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["artifact"],
                }),
            /ICE failed/,
        );
        assert.equal(coordinator.activeCredentials().length, 0);
        assert.equal(coordinator.activeGrants().length, 0);
        assert.equal(revokeCallsA.length, 1);
        assert.equal(revokeCallsB.length, 1);

        // 2. Successful connectPeers returns credentialGrantId (including through peer.connect route).
        coordinator.registerNode({
            host: "worker-a",
            kind: "worker",
            capabilities: ["peer_direct"],
            configureTrust: async (k) => {
                authA = k;
                return workerA.securePublicKey();
            },
            installCredential: async (c) =>
                workerA.installPeerCredential({ authorityKey: authA, credential: c }),
            revokeCredential: async (id) => {
                revokeCallsA.push(id);
            },
            dialOffer: async () => ({ dialId: "dial-2", offerSdp: "v=0-offer-2" }),
            completeDial: async () => undefined,
        });
        const peerMod = createPeerTestAdapter(coordinator);
        const connectOp = peerMod.operations.find((o) => o.name === "connect")!.handle;
        const connected = (await connectOp(
            {
                id: "c-cred",
                name: "connect",
                payload: {
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                    allowedPorts: ["artifact"],
                },
            },
            {
                connectionId: "conn-local",
                sourceHost: "cli-admin",
                peer: "cli",
                subject: { id: "local", kind: "local-owner" },
                signal: new AbortController().signal,
                afterReply: () => undefined,
            } as never,
        )) as { state: string; grantId: string; credentialGrantId?: string };
        assert.equal(connected.state, "active");
        assert.ok(
            typeof connected.credentialGrantId === "string" &&
                connected.credentialGrantId.length > 0,
        );

        // 3. Offline worker defers revocation without calling revokeCredential and without spamming audit log;
        //    unregistering the offline node cancels pending retries permanently.
        const credBeforeOffline = connected.credentialGrantId!;
        const revokeCallsBBefore = revokeCallsB.length;
        workerBOnline = false;
        assert.equal(coordinator.revokeGrant(credBeforeOffline, "offline revoke"), true);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(
            revokeCallsB.length,
            revokeCallsBBefore,
            "revokeCredential must not be called while worker-b is offline",
        );
        const deferredAudits = coordinator
            .auditLog()
            .filter(
                (e) =>
                    e.grantId === credBeforeOffline && e.reason?.includes("deferred while offline"),
            );
        assert.equal(deferredAudits.length, 1);

        // Unregister worker-b before retry fires: retries must stop cleanly.
        coordinator.unregisterNode("worker-b", "worker-b unregistered");
        workerBOnline = true;
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(
            revokeCallsB.length,
            revokeCallsBBefore,
            "unregistered worker must not receive stale revocation retries",
        );

        coordinator.close();
        workerA.close();
        workerB.close();
    });

    it("discover reports peerDirect=false for workers whose configureTrust has not succeeded or failed", async () => {
        const coordinator = new PeerCoordinator();
        const workerEp = new Endpoint({ host: "worker-legacy" });
        let trustSupported = false;

        coordinator.registerNode({
            host: "worker-legacy",
            kind: "worker",
            instance: "legacy",
            capabilities: ["peer_direct"],
            isOnline: () => true,
            configureTrust: async () => {
                if (!trustSupported) {
                    throw new Error("Tool method not found.");
                }
                return await workerEp.securePublicKey();
            },
            acceptOffer: async () => ({ answerSdp: "v=0\r\n" }),
        });

        // After initializeTrust fails (e.g. legacy worker returning rpc.methodNotFound), peerDirect must be false.
        assert.equal(coordinator.discover("worker-legacy").online, true);
        await assert.rejects(
            () => coordinator.initializeTrust("worker-legacy"),
            /Tool method not found/,
        );
        assert.equal(coordinator.discover("worker-legacy").peerDirect, false);

        // Once trust initializes, peerDirect becomes true.
        trustSupported = true;
        await coordinator.initializeTrust("worker-legacy");
        assert.equal(coordinator.discover("worker-legacy").peerDirect, true);

        // If a subsequent trust re-initialization fails, stale trust is cleared.
        trustSupported = false;
        await assert.rejects(
            () => coordinator.initializeTrust("worker-legacy"),
            /Tool method not found/,
        );
        assert.equal(coordinator.discover("worker-legacy").peerDirect, false);

        coordinator.close();
        workerEp.close();
    });
});
