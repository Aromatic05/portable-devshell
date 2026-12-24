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
    type JsonValue,
} from "@portable-devshell/shared";
import { isEntryInstanceAllowedTarget } from "../../src/instance/Public.js";
import {
    createPeerControlObject,
    defaultPeerLinkPolicy,
    defaultPeerPolicy,
    defaultPeerVisibility,
    PeerCoordinator,
    type PeerAuditEvent,
} from "../../src/server/peer/index.js";
import type { ControlAcceptedChannel } from "../../src/server/transport/channel/Listener.js";
import { ControlTransportServer } from "../../src/server/transport/endpoint/Server.js";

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
        if (peer && !peer.closed) queueMicrotask(() => peer.close(error));
    }
}

function createMemoryChannelPair(): [TestMemoryChannel, TestMemoryChannel] {
    const a = new TestMemoryChannel();
    const b = new TestMemoryChannel();
    a.peer = b;
    b.peer = a;
    return [a, b];
}

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

const peerCtx = (
    sourceHost: string,
    peer: "cli" | "tui" | "web" = "tui",
    subject?: { readonly id: string; readonly kind: string },
) =>
    ({
        afterReply: () => undefined,
        connectionId: `conn-${sourceHost}`,
        host: "@control",
        peer,
        requestId: `req-${sourceHost}`,
        signal: new AbortController().signal,
        sourceHost,
        ...(subject ? { subject } : {}),
    }) as never;

const LOCAL_ADMIN_CTX = () => peerCtx("cli-admin", "cli", { id: "local", kind: "local-owner" });
const REMOTE_CTX = (host = "remote-tui") =>
    peerCtx(host, "tui", { id: "remote-user", kind: "remote-client" });

function createPeerCaller(coordinator: PeerCoordinator) {
    const spec = createPeerControlObject(coordinator);
    const handle = {
        definitionId: spec.definition.id,
        objectId: spec.objectId,
        path: "/network/peers",
    };
    return async <T = unknown>(
        name: string,
        payload: unknown,
        ctx: ReturnType<typeof peerCtx>,
    ): Promise<T> =>
        (await spec.handler(handle, name, payload as never, {
            portContext: ctx,
            signal: (ctx as { signal?: AbortSignal }).signal ?? new AbortController().signal,
        })) as T;
}

const regNode = (
    c: PeerCoordinator,
    host: string,
    kind: "cli" | "tui" | "web" | "worker",
    extra: Record<string, unknown> = {},
) => c.registerNode({ capabilities: ["peer_direct"], host, kind, ...extra } as never);

function regTrustedWorker(c: PeerCoordinator, ep: Endpoint, extra: Record<string, unknown> = {}) {
    let authKey = "";
    regNode(c, ep.host, "worker", {
        configureTrust: async (key: string) => {
            authKey = key;
            return ep.securePublicKey();
        },
        installCredential: async (credential: string) =>
            ep.installPeerCredential({ authorityKey: authKey, credential }),
        ...extra,
    });
}

function createAclCoordinator(
    acls: Map<string, string[]>,
    opts: { onAudit?: (e: PeerAuditEvent) => void; withVisibility?: boolean } = {},
) {
    const instances = {
        get: (name: string) => {
            const remoteAcl = acls.get(name);
            return remoteAcl === undefined ? undefined : { config: { remoteAcl } };
        },
    } as unknown as Parameters<typeof isEntryInstanceAllowedTarget>[0];
    const checkAcl = (
        initiator: { readonly host: string; readonly instance?: string; readonly kind: string },
        target: { readonly host: string; readonly instance?: string },
    ) => {
        if (initiator.kind !== "worker") return undefined;
        return initiator.instance !== undefined &&
            target.instance !== undefined &&
            isEntryInstanceAllowedTarget(instances, initiator.instance, target.instance)
            ? undefined
            : `Instance ${target.instance ?? target.host} is not accessible from ${initiator.instance ?? initiator.host}.`;
    };
    return new PeerCoordinator({
        ...(opts.onAudit ? { onAudit: opts.onAudit } : {}),
        ...(opts.withVisibility
            ? {
                  canDiscover: (input) => {
                      if (!defaultPeerVisibility(input)) return false;
                      if (input.isLocalAdmin) return true;
                      if (input.caller?.kind === "worker") {
                          return (
                              input.caller.host === input.target.host ||
                              (input.target.kind === "worker" &&
                                  input.caller.instance !== undefined &&
                                  input.target.instance !== undefined &&
                                  isEntryInstanceAllowedTarget(
                                      instances,
                                      input.caller.instance,
                                      input.target.instance,
                                  ))
                          );
                      }
                      return true;
                  },
              }
            : {}),
        linkPolicy: (input) => {
            const base = defaultPeerLinkPolicy(input);
            if (!base.allowed) return base;
            const reason = checkAcl(input.initiator, input.target);
            return reason ? { allowed: false, reason } : base;
        },
        policy: (input) => {
            const base = defaultPeerPolicy(input);
            if (!base.allowed) return base;
            const reason = checkAcl(input.initiator, input.target);
            return reason ? { allowed: false, reason } : base;
        },
    });
}

async function startPeerServer(
    coordinator: PeerCoordinator,
    opts: {
        authorizeForward?: (env: { packet: unknown }) => boolean;
        onHello?: () => Promise<unknown> | unknown;
        subject?: (host: string) => { id: string; kind: string };
    } = {},
) {
    const clientHosts = new Map<string, string>();
    let acceptConnection: ((conn: ControlAcceptedChannel) => void) | undefined;
    const server = new ControlTransportServer({
        ...(opts.authorizeForward ? { authorizeForward: opts.authorizeForward as never } : {}),
        listeners: [
            {
                close: async () => {
                    acceptConnection = undefined;
                },
                start: async (onAccepted) => {
                    acceptConnection = onAccepted;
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
            try {
                regNode(coordinator, host, peer === "tui" || peer === "web" ? peer : "cli", {
                    ownerToken: connectionId,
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
                            hello: async () =>
                                ((await opts.onHello?.()) ?? {
                                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                                    serverVersion: "test",
                                }) as JsonValue,
                            ping: () => ({ ok: true }),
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
            connectChannel: async () => {
                const [clientCh, serverCh] = createMemoryChannelPair();
                acceptConnection!({
                    admission: {
                        allowedPeers: ["tui", "cli", "web"],
                        subject: opts.subject?.(host) ?? { id: `sub:${host}`, kind: "local" },
                    },
                    channel: serverCh,
                });
                return clientCh;
            },
            host,
        });
    return { connectClient, server };
}

describe("Control PeerCoordinator & Star-Switch Gateway Forwarding", () => {
    it("discovers nodes, issues scoped grants, enforces policy boundaries, and audits events", async () => {
        const c = new PeerCoordinator();
        const revoked: string[] = [];
        regNode(c, "tui-1", "tui");
        regNode(c, "worker-a", "worker", {
            acceptOffer: async (_g: unknown, offerSdp: string) => ({
                answerSdp: `answer-for:${offerSdp}`,
            }),
            instance: "alpha",
            revokeGrant: (id: string) => revoked.push(id),
        });
        assert.deepEqual(c.discover("worker-a"), {
            host: "worker-a",
            instance: "alpha",
            kind: "worker",
            online: true,
            peerDirect: true,
        });
        assert.deepEqual(c.discover("missing"), {
            host: "missing",
            online: false,
            peerDirect: false,
        });

        regNode(c, "tui-2", "tui", { acceptOffer: async () => ({ answerSdp: "unused" }) });
        await assert.rejects(
            () =>
                c.exchangeOffer({
                    initiatorHost: "tui-1",
                    offerSdp: "v=0-offer",
                    targetHost: "tui-2",
                }),
            /is not a worker/i,
        );
        const issued = await c.exchangeOffer({
            initiatorHost: "tui-1",
            offerSdp: "v=0-offer-term",
            targetHost: "worker-a",
        });
        assert.deepEqual(
            [
                issued.answerSdp,
                "allowedPorts" in issued.grant,
                "metadata" in issued.grant,
                issued.grant.initiatorHost,
                issued.grant.targetHost,
                c.activeGrants("tui-1").length,
            ],
            ["answer-for:v=0-offer-term", false, false, "tui-1", "worker-a", 1],
        );
        assert.equal(c.revokeGrant(issued.grant.grantId, "session ended"), true);
        assert.deepEqual([c.activeGrants("tui-1").length, revoked], [0, [issued.grant.grantId]]);
        assert.deepEqual(
            c.auditLog().map((e) => e.event),
            ["peer.grant.denied", "peer.grant.issued", "peer.grant.revoked"],
        );
    });

    it("arbitrates simultaneous bi-directional worker-to-worker offers deterministically", async () => {
        const c = new PeerCoordinator();
        const gateB = deferred();
        regNode(c, "worker-a", "worker", { acceptOffer: async () => ({ answerSdp: "answer-a" }) });
        regNode(c, "worker-b", "worker", {
            acceptOffer: async () => {
                await gateB.promise;
                return { answerSdp: "answer-b" };
            },
        });
        const fromA = c.exchangeOffer({
            initiatorHost: "worker-a",
            offerSdp: "offer-a",
            targetHost: "worker-b",
        });
        await assert.rejects(
            () =>
                c.exchangeOffer({
                    initiatorHost: "worker-b",
                    offerSdp: "offer-b",
                    targetHost: "worker-a",
                }),
            /glare conflict/i,
        );
        gateB.resolve();
        assert.equal((await fromA).answerSdp, "answer-b");

        const gateA = deferred();
        regNode(c, "worker-a", "worker", {
            acceptOffer: async () => {
                await gateA.promise;
                return { answerSdp: "answer-a-2" };
            },
        });
        const fromB = c.exchangeOffer({
            initiatorHost: "worker-b",
            offerSdp: "offer-b-2",
            targetHost: "worker-a",
        });
        await assert.rejects(
            () =>
                c.exchangeOffer({
                    initiatorHost: "worker-a",
                    offerSdp: "offer-a-2",
                    targetHost: "worker-b",
                }),
            /glare conflict/i,
        );
        gateA.resolve();
        assert.equal((await fromB).answerSdp, "answer-a-2");
    });

    it("forwards authenticated RPC through the star switch without exposing business ports", async () => {
        const c = new PeerCoordinator();
        const workerA = new Endpoint({ host: "worker-a" });
        const workerB = new Endpoint({ host: "worker-b" });
        regTrustedWorker(c, workerA);
        regNode(c, "worker-b", "worker", { configureTrust: async () => workerB.securePublicKey() });
        const input = {
            allowedPorts: ["artifact"],
            initiatorHost: "worker-a",
            targetHost: "worker-b",
        };
        await workerB.installPeerCredential(await c.authorizeCredential(input));
        for (const [src, dst] of [
            [workerA, workerB],
            [workerB, workerA],
        ]) {
            src.setExternalForwarder({
                canReach: (host) => host === dst.host,
                forward: async (env) => {
                    assert.ok(isSecurePacket(env.packet) && env.dest.port === "secure");
                    await dst.forwardEnvelope(env);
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
                c.authorizeCredential({ ...input, allowedPorts: ["core"] }),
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
        const c = new PeerCoordinator();
        regNode(c, "tui-conn-1", "tui");
        regNode(c, "tui-conn-2", "tui");
        regNode(c, "worker-a", "worker", { acceptOffer: async () => ({ answerSdp: "ans-1" }) });
        const call = createPeerCaller(c);

        const issued = await call<{ grant: { grantId: string; initiatorHost: string } }>(
            "offer",
            {
                allowedPorts: ["terminal"],
                initiatorHost: "worker-a",
                offerSdp: "offer-1",
                targetHost: "worker-a",
            },
            peerCtx("tui-conn-1"),
        );
        assert.equal(issued.grant.initiatorHost, "tui-conn-1");

        const own = await call<{ grants: Array<Record<string, unknown>> }>(
            "grants",
            { host: "worker-a" },
            peerCtx("tui-conn-1"),
        );
        assert.deepEqual([own.grants.length, "sessionSecret" in own.grants[0]!], [1, false]);
        assert.equal(
            (
                await call<{ grants: unknown[] }>(
                    "grants",
                    { host: "tui-conn-1" },
                    peerCtx("tui-conn-2"),
                )
            ).grants.length,
            0,
        );
        await assert.rejects(
            () => call("revoke", { grantId: issued.grant.grantId }, peerCtx("tui-conn-2")),
            /not authorized to revoke grant/i,
        );
        assert.equal(
            (
                await call<{ revoked: boolean }>(
                    "revoke",
                    { grantId: issued.grant.grantId },
                    peerCtx("tui-conn-1"),
                )
            ).revoked,
            true,
        );
    });

    it("denies management port 'peer' to workers and prevents zombie grants on disconnect during async acceptOffer", async () => {
        const c = new PeerCoordinator();
        const gate = deferred();
        const revokedIds: string[] = [];
        regNode(c, "worker-a", "worker");
        regNode(c, "worker-b", "worker", {
            acceptOffer: async () => {
                await gate.promise;
                return { answerSdp: "ans-delayed" };
            },
            revokeGrant: (id: string) => revokedIds.push(id),
        });
        const pending = c.exchangeOffer({
            initiatorHost: "worker-a",
            offerSdp: "offer-race",
            targetHost: "worker-b",
        });
        await new Promise((r) => setTimeout(r, 10));
        c.unregisterNode("worker-a", "worker-a disconnected mid-offer");
        gate.resolve();
        await assert.rejects(
            () => pending,
            /invalidated because a participant disconnected or revoked/i,
        );
        assert.equal(c.activeGrants().length, 0);
        assert.ok(revokedIds.length >= 1);
    });

    it("orchestrates active Worker-to-Worker connectPeers", async () => {
        const c = new PeerCoordinator();
        let completedDial: { answerSdp: string; dialId: string; grantId: string } | undefined;
        regNode(c, "tui-1", "tui");
        regNode(c, "worker-a", "worker", {
            completeDial: async (dialId: string, grant: { grantId: string }, answerSdp: string) => {
                completedDial = { answerSdp, dialId, grantId: grant.grantId };
            },
            dialOffer: async () => ({ dialId: "dial-1", offerSdp: "offer-w2w" }),
        });
        regNode(c, "worker-b", "worker", {
            acceptOffer: async (_g: unknown, sdp: string) => ({ answerSdp: `answer-for:${sdp}` }),
        });
        const res = await c.connectPeers({
            allowedPorts: ["artifact"],
            initiatorHost: "worker-a",
            targetHost: "worker-b",
        });
        assert.equal(res.answerSdp, "answer-for:offer-w2w");
        assert.deepEqual(completedDial, {
            answerSdp: "answer-for:offer-w2w",
            dialId: "dial-1",
            grantId: res.grant.grantId,
        });
    });

    it("enforces host ownership/generation, peer.connect caller authorization, isOnline status, cancelDial cleanup, and transparent Envelope bridging", async () => {
        const c = new PeerCoordinator();
        let workerBOnline = true;
        const cancelledDials: string[] = [];
        regNode(c, "tui-1", "tui", { ownerToken: "conn-1" });
        assert.throws(
            () => regNode(c, "tui-1", "tui", { ownerToken: "conn-2" }),
            /already owned by another active session/i,
        );
        assert.deepEqual(
            [c.unregisterNode("tui-1", "stale close", "conn-stale"), c.discover("tui-1").online],
            [false, true],
        );

        regNode(c, "worker-a", "worker", {
            cancelDial: (id: string) => cancelledDials.push(id),
            completeDial: async () => undefined,
            dialOffer: async () => ({ dialId: "dial-fail-1", offerSdp: "offer-1" }),
            ownerToken: "inc-a",
        });
        regNode(c, "worker-b", "worker", {
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
            isOnline: () => workerBOnline,
            ownerToken: "inc-b",
        });
        assert.equal(c.discover("worker-b").online, true);
        workerBOnline = false;
        assert.deepEqual(
            [c.discover("worker-b").online, c.discover("worker-b").peerDirect],
            [false, false],
        );
        await assert.rejects(
            () =>
                c.connectPeers({
                    allowedPorts: ["artifact"],
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                }),
            /offline/i,
        );
        assert.deepEqual(cancelledDials, ["dial-fail-1"]);
        workerBOnline = true;

        const call = createPeerCaller(c);
        const payload = {
            allowedPorts: ["artifact"],
            initiatorHost: "worker-a",
            targetHost: "worker-b",
        };
        await assert.rejects(
            () => call("connect", payload, REMOTE_CTX("tui-1")),
            /not authorized to orchestrate peer\.connect/i,
        );
        assert.equal(
            (await call<{ state: string }>("connect", payload, LOCAL_ADMIN_CTX())).state,
            "active",
        );

        const epA = new Endpoint({ host: "worker-a" }),
            epB = new Endpoint({ host: "worker-b" });
        epA.registerExternalRoute("worker-b", async (env) => epB.forwardEnvelope(env));
        epB.registerExternalRoute("worker-a", async (env) => epA.forwardEnvelope(env));
        const artRpcB = new Rpc(epB.bind("artifact"));
        artRpcB.handle("stat", (p) => ({ ok: true, p }));
        const artStreamB = new Stream(epB.bind("artifact"));
        artStreamB.onOpen(async (s) => {
            const msg = await s.readMessage();
            await s.send({ echoed: msg.type === "data" ? msg.message : null });
            await s.close();
        });
        const rpcFromA = new Rpc(epA.bind("artifact").connect("worker-b", "artifact"));
        assert.deepEqual(await rpcFromA.request("stat", { id: 1 }), { ok: true, p: { id: 1 } });
        const streamFromA = new Stream(epA.bind("artifact").connect("worker-b", "artifact"));
        const st = await streamFromA.open("artifact.pull", {});
        await st.send({ chunk: 42 });
        const reply = await st.readMessage();
        assert.deepEqual(
            [reply.type, reply.type === "data" ? reply.message : null],
            ["data", { echoed: { chunk: 42 } }],
        );
        for (const r of [rpcFromA, streamFromA, artRpcB, artStreamB, epA, epB]) r.close();
    });

    it("prevents cross-endpoint forwarding loops, enforces target online checks, and propagates forwardEnvelope errors", async () => {
        const c = new PeerCoordinator();
        regNode(c, "tui-1", "tui");
        regNode(c, "alpha-worker", "worker", {
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
            instance: "alpha",
            isOnline: () => false,
        });
        await assert.rejects(
            c.authorizeCredential({
                allowedPorts: ["terminal"],
                initiatorHost: "tui-1",
                targetHost: "alpha-worker",
            }),
            /unavailable/i,
        );

        let forwarderCalls = 0;
        const isolated = new Endpoint({ host: "alpha" });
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
                    dest: { host: "alpha-worker", port: "terminal" },
                    packet: { id: "r-offline", method: "ping", protocol: "rpc", type: "request" },
                    source: { host: "tui-1", port: "terminal" },
                }),
            /No route for alpha-worker:terminal/i,
        );
        assert.equal(forwarderCalls, 0);
        isolated.close();

        let forwardCalls = 0;
        const ep = new Endpoint({ host: "alpha" });
        ep.setExternalForwarder({
            canReach: (host) => host !== "alpha-worker",
            forward: async () => {
                forwardCalls += 1;
                return "forwarded";
            },
        });
        await assert.rejects(
            () =>
                ep
                    .bind("terminal")
                    .send(
                        { host: "alpha-worker", port: "terminal" },
                        { id: "r-local", method: "ping", protocol: "rpc", type: "request" },
                    ),
            /No route for alpha-worker:terminal/i,
        );
        assert.equal(forwardCalls, 0);
        ep.close();
    });

    it("enforces host ownership across ControlTransportServer session negotiation, Route peers, and gateway forwarding", async () => {
        const c = new PeerCoordinator();
        const workerEp = new Endpoint({ host: "alpha-worker" });
        const workerTermStream = new Stream(workerEp.bind("terminal"));
        workerTermStream.onOpen(async (s) => {
            await s.send({ ok: true });
            await s.close();
        });
        regNode(c, "alpha-worker", "worker", {
            configureTrust: async () => workerEp.securePublicKey(),
            instance: "alpha",
            ownerToken: "inc-alpha",
            resolveTerminalScope: ({ terminalId }: { terminalId: string }) => ({
                allowTakeover: false,
                generation: 1,
                seqOffset: 0,
                terminalId,
            }),
        });
        const { connectClient, server } = await startPeerServer(c, {
            authorizeForward: (env) => isSecurePacket(env.packet as never),
        });
        const forwardedSources: string[] = [];
        server.setExternalForwarder({
            canReach: (host) => host === "alpha-worker",
            forward: async (env) => {
                if (env.dest.host !== "alpha-worker") return "unroutable";
                forwardedSources.push(env.source.host);
                await workerEp.forwardEnvelope(env);
                return "forwarded";
            },
        });
        workerEp.setExternalForwarder({
            canReach: (host) => host !== "alpha-worker",
            forward: async (env) => {
                await server.forwardEnvelope(env);
                return "forwarded";
            },
        });

        const owner = connectClient("tui-owner");
        await createServerTransport(owner, { clientKind: "tui" }).hello();
        const issued = await c.authorizeCredential({
            allowedPorts: ["terminal"],
            initiatorHost: owner.host,
            metadata: { generation: 1, takeover: false, terminalId: "t" },
            publicKey: await owner.securePublicKey(),
            targetHost: workerEp.host,
        });
        await owner.installPeerCredential(issued);
        await workerEp.installPeerCredential(issued);
        const ownerTermStream = new Stream(await owner.connect("alpha-worker", "terminal"));
        const verifyOwner = async () => {
            const st = await ownerTermStream.open("attach", {
                generation: 1,
                seqOffset: 0,
                takeover: false,
                terminalId: "t",
            });
            const msg = await st.readMessage();
            assert.deepEqual(
                [msg.type, msg.type === "data" ? msg.message : null],
                ["data", { ok: true }],
            );
        };
        await verifyOwner();

        const dup = connectClient("tui-owner");
        await assert.rejects(
            () => createServerTransport(dup, { clientKind: "tui" }).hello(),
            /already owned by another active session/i,
        );
        const dupSrv = new Rpc(await dup.connect("@control", "server"));
        await assert.rejects(
            () => dupSrv.request("ping", {}),
            /server\.hello must be the first request/i,
        );
        const dupTerm = new Rpc(await dup.connect("alpha-worker", "terminal"));
        await assert.rejects(() => dupTerm.request("ping", {}), /denied/i);
        for (const r of [dupTerm, dupSrv, dup]) r.close();

        for (const reserved of ["alpha-worker", "future-worker", "server"]) {
            const spoofer = connectClient(reserved);
            await assert.rejects(
                () => createServerTransport(spoofer, { clientKind: "cli" }).hello(),
                /reserved by Control/i,
            );
            spoofer.close();
        }

        const other = connectClient("tui-other");
        await createServerTransport(other, { clientKind: "tui" }).hello();
        const before = forwardedSources.length;
        await other.bind("secure", "tui-owner").send(
            { host: "alpha-worker", port: "secure" },
            {
                ciphertext: new Uint8Array(32).fill(2),
                hops: 8,
                kind: "record",
                protocol: "secure",
                sequence: 1,
                sessionId: new Uint8Array(16).fill(1),
            },
            { host: "tui-owner", port: "secure" },
        );
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(forwardedSources.length, before);
        other.close();

        await verifyOwner();
        for (const r of [ownerTermStream, owner, workerTermStream, workerEp]) r.close();
        await server.close();
    });

    it("injects Control-authoritative terminalScope into signed credentials, not physical grants", async () => {
        const c = new PeerCoordinator();
        let currentOffset = 12;
        const tui = new Endpoint({ host: "tui-1" }),
            worker = new Endpoint({ host: "alpha-worker" });
        regNode(c, "tui-1", "tui");
        regNode(c, "alpha-worker", "worker", {
            acceptOffer: async (g: { grantId: string }) => ({ answerSdp: `ans:${g.grantId}` }),
            configureTrust: async () => worker.securePublicKey(),
            instance: "alpha",
            resolveTerminalScope: ({
                generation,
                takeover,
                terminalId,
            }: {
                generation?: number;
                takeover?: boolean;
                terminalId: string;
            }) => {
                if (terminalId !== "term-1") throw new Error(`Unknown terminal ${terminalId}`);
                if (generation !== undefined && generation !== 3)
                    throw new Error("Terminal generation changed.");
                return {
                    allowTakeover: takeover !== false,
                    generation: 3,
                    seqOffset: currentOffset,
                    terminalId,
                };
            },
        });
        const input = {
            allowedPorts: ["terminal"],
            initiatorHost: "tui-1",
            metadata: {
                generation: 3,
                seqOffset: 999,
                takeover: false,
                terminalId: "term-1",
                terminalScope: {
                    allowTakeover: true,
                    generation: 1,
                    seqOffset: 999,
                    terminalId: "term-evil",
                },
            },
            publicKey: await tui.securePublicKey(),
            targetHost: "alpha-worker",
        };
        const expected = {
            allowTakeover: false,
            generation: 3,
            seqOffset: 12,
            terminalId: "term-1",
        };
        const issued = await c.authorizeCredential(input);
        assert.deepEqual(issued.terminalScope, expected);
        await tui.installPeerCredential(issued);
        assert.deepEqual(c.activeCredentials("tui-1")[0]!.metadata?.terminalScope, expected);
        const exchanged = await c.exchangeOffer({
            initiatorHost: "tui-1",
            offerSdp: "offer-1",
            targetHost: "alpha-worker",
        });
        assert.deepEqual(
            ["metadata" in exchanged.grant, "allowedPorts" in exchanged.grant],
            [false, false],
        );

        currentOffset = 25;
        assert.deepEqual((await c.authorizeCredential(input)).terminalScope, {
            ...expected,
            seqOffset: 25,
        });
        await assert.rejects(
            c.authorizeCredential({ ...input, metadata: { generation: 2, terminalId: "term-1" } }),
            /generation changed/i,
        );
        await assert.rejects(
            c.authorizeCredential({ ...input, metadata: { generation: 3, terminalId: "unknown" } }),
            /unknown terminal/i,
        );
        tui.close();
        worker.close();

        await assert.rejects(
            () => createPeerCaller(c)("authorize", input, peerCtx("unknown-client", "cli")),
            /unavailable/i,
        );
    });

    it("renews the same data lease, rechecks scope and rejects revoked renewals", async () => {
        let now = Date.now(),
            generation = 1;
        const c = new PeerCoordinator({ defaultTtlMs: 1000, now: () => now });
        const client = new Endpoint({ host: "tui-lease" }),
            worker = new Endpoint({ host: "worker-lease" });
        let authKey = "";
        const installed: string[] = [],
            revoked: string[] = [];
        regNode(c, client.host, "tui");
        regNode(c, worker.host, "worker", {
            configureTrust: async (k: string) => {
                authKey = k;
                return worker.securePublicKey();
            },
            installCredential: async (cred: string) => {
                installed.push(cred);
                await worker.installPeerCredential({ authorityKey: authKey, credential: cred });
            },
            resolveTerminalScope: ({ terminalId }: { terminalId: string }) => ({
                allowTakeover: false,
                generation,
                seqOffset: 0,
                terminalId,
            }),
            revokeCredential: async (id: string) => {
                revoked.push(id);
                worker.revokePeerCredential(id);
            },
        });
        try {
            const issued = await c.authorizeCredential({
                allowedPorts: ["terminal"],
                initiatorHost: client.host,
                metadata: { generation: 1, takeover: false, terminalId: "t" },
                publicKey: await client.securePublicKey(),
                targetHost: worker.host,
            });
            await client.installPeerCredential(issued);
            await assert.rejects(c.renewCredential("other", issued.grantId), /not owned/);
            now += 600;
            const renewal = await c.renewCredential(client.host, issued.grantId);
            assert.deepEqual(
                [renewal.grantId, renewal.expiresAt],
                [issued.grantId, issued.expiresAt + 600],
            );
            await client.installPeerCredential(renewal);
            assert.equal(installed.length, 2);
            generation = 2;
            await assert.rejects(
                c.renewCredential(client.host, issued.grantId),
                /authorization changed/,
            );
            assert.deepEqual(revoked, [issued.grantId]);
            await assert.rejects(c.renewCredential(client.host, issued.grantId), /revoked/);
        } finally {
            c.close();
            client.close();
            worker.close();
        }
    });

    it("supports local-admin CLI peer.grants(host) and peer.revoke({ host | grantId }) while restricting remote callers", async () => {
        const c = new PeerCoordinator();
        regNode(c, "worker-a", "worker");
        regNode(c, "worker-b", "worker", { acceptOffer: async () => ({ answerSdp: "ans-1" }) });
        const exchanged = await c.exchangeOffer({
            initiatorHost: "worker-a",
            offerSdp: "offer-1",
            targetHost: "worker-b",
        });
        const call = createPeerCaller(c);

        assert.equal(
            (await call<{ grants: unknown[] }>("grants", { host: "worker-a" }, REMOTE_CTX())).grants
                .length,
            0,
        );
        await assert.rejects(
            () => call("revoke", { host: "worker-a" }, REMOTE_CTX()),
            /not authorized to revoke grants for host/i,
        );

        const inspected = await call<{ grants: Array<{ grantId: string; kind: string }> }>(
            "grants",
            { host: "worker-a" },
            LOCAL_ADMIN_CTX(),
        );
        assert.deepEqual(
            [inspected.grants.length, inspected.grants[0]!.kind, inspected.grants[0]!.grantId],
            [1, "link", exchanged.grant.grantId],
        );
        const rev = await call<{ count: number; revoked: boolean }>(
            "revoke",
            { host: "worker-a", reason: "cli" },
            LOCAL_ADMIN_CTX(),
        );
        assert.deepEqual([rev.revoked, rev.count, c.activeGrants().length], [true, 1, 0]);
    });

    it("rejects unscoped terminal credentials and prevents zombie hosts on mid-hello disconnect", async () => {
        const c = new PeerCoordinator();
        regNode(c, "tui-1", "tui");
        regNode(c, "alpha-worker", "worker", {
            acceptOffer: async () => ({ answerSdp: "ans-1" }),
            configureTrust: async () => {
                throw new Error("Unscoped credential must be rejected before key exchange.");
            },
            instance: "alpha",
            resolveTerminalScope: ({ terminalId }: { terminalId: string }) => ({
                allowTakeover: true,
                generation: 1,
                seqOffset: 5,
                terminalId,
            }),
        });
        await assert.rejects(
            c.authorizeCredential({
                allowedPorts: ["terminal"],
                initiatorHost: "tui-1",
                targetHost: "alpha-worker",
            }),
            /requires terminalId/i,
        );

        const entered = deferred(),
            release = deferred();
        let blockFirst = true;
        const { connectClient, server } = await startPeerServer(c, {
            onHello: async () => {
                if (blockFirst) {
                    blockFirst = false;
                    entered.resolve();
                    await release.promise;
                }
                return { protocolVersion: CONTROL_PROTOCOL_VERSION, serverVersion: "test" };
            },
            subject: () => ({ id: "local", kind: "local-owner" }),
        });

        const racing = connectClient("tui-race");
        const racingHello = createServerTransport(racing, { clientKind: "tui" })
            .hello()
            .catch(() => undefined);
        await entered.promise;
        racing.close();
        await new Promise((r) => setTimeout(r, 15));
        release.resolve();
        await racingHello;
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(c.node("tui-race"), undefined);

        const fresh = connectClient("tui-race");
        await createServerTransport(fresh, { clientKind: "tui" }).hello();
        assert.equal(c.node("tui-race")?.host, "tui-race");
        fresh.close();
        await server.close();
    });

    it("enforces remote instance ACL on peer discovery, listing, authorization, and lease renewal", async () => {
        const acls = new Map<string, string[]>([
            ["alpha", ["beta"]],
            ["beta", []],
            ["gamma", ["*"]],
        ]);
        const audit: PeerAuditEvent[] = [];
        const c = createAclCoordinator(acls, {
            onAudit: (e) => audit.push(e),
            withVisibility: true,
        });
        const eps = [
            new Endpoint({ host: "alpha-worker" }),
            new Endpoint({ host: "beta-worker" }),
            new Endpoint({ host: "gamma-worker" }),
        ];
        for (const [ep, inst] of [
            [eps[0]!, "alpha"],
            [eps[1]!, "beta"],
            [eps[2]!, "gamma"],
        ] as const) {
            regTrustedWorker(c, ep, {
                acceptOffer: async () => ({ answerSdp: "v=0\r\nanswer" }),
                instance: inst,
            });
        }
        regNode(c, "tui-1", "tui");
        regNode(c, "web-1", "web");
        const call = createPeerCaller(c);

        const dBeta = await call<{ online: boolean; peerDirect: boolean }>(
            "discover",
            { targetHost: "beta-worker" },
            peerCtx("alpha-worker", "cli"),
        );
        assert.deepEqual([dBeta.online, dBeta.peerDirect], [true, true]);
        assert.deepEqual(
            await call("discover", { targetHost: "gamma-worker" }, peerCtx("alpha-worker", "cli")),
            { host: "gamma-worker", online: false, peerDirect: false },
        );
        assert.deepEqual(
            (
                await call<{ nodes: Array<{ host: string }> }>(
                    "list",
                    {},
                    peerCtx("alpha-worker", "cli"),
                )
            ).nodes
                .map((n) => n.host)
                .sort(),
            ["alpha-worker", "beta-worker"],
        );
        const webNodes = (
            await call<{ nodes: Array<{ host: string }> }>("list", {}, peerCtx("web-1", "web"))
        ).nodes;
        assert.deepEqual(
            [webNodes.some((n) => n.host === "tui-1"), webNodes.some((n) => n.host === "web-1")],
            [false, true],
        );
        const adminNodes = (
            await call<{ nodes: Array<{ host: string }> }>(
                "list",
                {},
                peerCtx("tui-1", "tui", { id: "local", kind: "local-owner" }),
            )
        ).nodes;
        assert.equal(
            adminNodes.some((n) => n.host === "web-1"),
            true,
        );

        await assert.rejects(
            () =>
                c.exchangeOffer({
                    initiatorHost: "alpha-worker",
                    offerSdp: "v=0\r\noffer",
                    targetHost: "gamma-worker",
                }),
            /not accessible from alpha/i,
        );
        assert.equal(audit.at(-1)?.event, "peer.grant.denied");
        await assert.rejects(
            () =>
                c.authorizeCredential({
                    allowedPorts: ["artifact"],
                    initiatorHost: "alpha-worker",
                    targetHost: "gamma-worker",
                }),
            /not accessible from alpha/i,
        );
        await assert.rejects(
            () =>
                c.authorizeCredential({
                    allowedPorts: ["peer"],
                    initiatorHost: "alpha-worker",
                    targetHost: "beta-worker",
                }),
            /denies port\(s\) \[peer\]/i,
        );

        const lease = await c.authorizeCredential({
            allowedPorts: ["artifact"],
            initiatorHost: "alpha-worker",
            targetHost: "beta-worker",
        });
        acls.set("alpha", []);
        await assert.rejects(
            () => c.renewCredential("alpha-worker", lease.grantId),
            /no longer authorized/i,
        );
        c.close();
        for (const ep of eps) ep.close();
    });

    it("revokes active physical grants and credentials on revalidatePolicies when remote ACL tightens", async () => {
        const acls = new Map<string, string[]>([
            ["alpha", ["beta"]],
            ["gamma", ["beta"]],
            ["beta", []],
        ]);
        const c = createAclCoordinator(acls);
        const eps = [
            new Endpoint({ host: "alpha-worker" }),
            new Endpoint({ host: "beta-worker" }),
            new Endpoint({ host: "gamma-worker" }),
        ];
        const revokedGrants: string[] = [],
            revokedCreds: string[] = [];
        for (const [ep, inst] of [
            [eps[0]!, "alpha"],
            [eps[1]!, "beta"],
            [eps[2]!, "gamma"],
        ] as const) {
            regTrustedWorker(c, ep, {
                acceptOffer: async () => ({ answerSdp: "v=0\r\nanswer" }),
                instance: inst,
                revokeCredential: async (id: string) => revokedCreds.push(`${ep.host}:${id}`),
                revokeGrant: (id: string) => revokedGrants.push(`${ep.host}:${id}`),
            });
        }
        const aGrant = await c.exchangeOffer({
            initiatorHost: "alpha-worker",
            offerSdp: "offer-alpha-beta",
            targetHost: "beta-worker",
        });
        const aCred = await c.authorizeCredential({
            allowedPorts: ["artifact"],
            initiatorHost: "alpha-worker",
            targetHost: "beta-worker",
        });
        const gGrant = await c.exchangeOffer({
            initiatorHost: "gamma-worker",
            offerSdp: "offer-gamma-beta",
            targetHost: "beta-worker",
        });
        const gCred = await c.authorizeCredential({
            allowedPorts: ["artifact"],
            initiatorHost: "gamma-worker",
            targetHost: "beta-worker",
        });

        acls.set("alpha", []);
        assert.equal(await c.revalidatePolicies("ACL tightened"), 2);
        assert.deepEqual(
            c.activeGrants().map((g) => g.grantId),
            [gGrant.grant.grantId],
        );
        assert.deepEqual(
            c.activeCredentials().map((x) => x.grantId),
            [gCred.grantId],
        );
        assert.ok(revokedGrants.includes(`beta-worker:${aGrant.grant.grantId}`));
        assert.ok(revokedCreds.includes(`beta-worker:${aCred.grantId}`));
        assert.ok(revokedCreds.includes(`alpha-worker:${aCred.grantId}`));
        c.close();
        for (const ep of eps) ep.close();
    });

    it("defers credential revocation while worker is offline, stops retries on unregister, and cleans up orphaned credentials in connectPeers", async () => {
        const c = new PeerCoordinator({ defaultTtlMs: 60_000 });
        const workerA = new Endpoint({ host: "worker-a" }),
            workerB = new Endpoint({ host: "worker-b" });
        let workerBOnline = true;
        const revokeA: string[] = [],
            revokeB: string[] = [];
        regTrustedWorker(c, workerA, {
            completeDial: async () => {
                throw new Error("ICE failed");
            },
            dialOffer: async () => ({ dialId: "dial-1", offerSdp: "v=0-offer" }),
            revokeCredential: async (id: string) => revokeA.push(id),
        });
        regTrustedWorker(c, workerB, {
            acceptOffer: async () => ({ answerSdp: "v=0-ans" }),
            isOnline: () => workerBOnline,
            revokeCredential: async (id: string) => revokeB.push(id),
        });

        await assert.rejects(
            () =>
                c.connectPeers({
                    allowedPorts: ["artifact"],
                    initiatorHost: "worker-a",
                    targetHost: "worker-b",
                }),
            /ICE failed/,
        );
        assert.deepEqual(
            [c.activeCredentials().length, c.activeGrants().length, revokeA.length, revokeB.length],
            [0, 0, 1, 1],
        );

        regTrustedWorker(c, workerA, {
            completeDial: async () => undefined,
            dialOffer: async () => ({ dialId: "dial-2", offerSdp: "v=0-offer-2" }),
            revokeCredential: async (id: string) => revokeA.push(id),
        });
        const connected = await createPeerCaller(c)<{ credentialGrantId?: string; state: string }>(
            "connect",
            { allowedPorts: ["artifact"], initiatorHost: "worker-a", targetHost: "worker-b" },
            LOCAL_ADMIN_CTX(),
        );
        assert.equal(connected.state, "active");
        assert.ok(
            typeof connected.credentialGrantId === "string" &&
                connected.credentialGrantId.length > 0,
        );

        const credId = connected.credentialGrantId!;
        const revBefore = revokeB.length;
        workerBOnline = false;
        assert.equal(c.revokeGrant(credId, "offline revoke"), true);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(revokeB.length, revBefore);
        assert.equal(
            c
                .auditLog()
                .filter((e) => e.grantId === credId && e.reason?.includes("deferred while offline"))
                .length,
            1,
        );

        c.unregisterNode("worker-b", "worker-b unregistered");
        workerBOnline = true;
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(revokeB.length, revBefore);
        c.close();
        workerA.close();
        workerB.close();
    });

    it("discover reports peerDirect=false for workers whose configureTrust has not succeeded or failed", async () => {
        const c = new PeerCoordinator();
        const workerEp = new Endpoint({ host: "worker-legacy" });
        let trustSupported = false;
        regNode(c, "worker-legacy", "worker", {
            acceptOffer: async () => ({ answerSdp: "v=0\r\n" }),
            configureTrust: async () => {
                if (!trustSupported) throw new Error("Tool method not found.");
                return await workerEp.securePublicKey();
            },
            instance: "legacy",
            isOnline: () => true,
        });
        assert.equal(c.discover("worker-legacy").online, true);
        await assert.rejects(() => c.initializeTrust("worker-legacy"), /Tool method not found/);
        assert.equal(c.discover("worker-legacy").peerDirect, false);
        trustSupported = true;
        await c.initializeTrust("worker-legacy");
        assert.equal(c.discover("worker-legacy").peerDirect, true);
        trustSupported = false;
        await assert.rejects(() => c.initializeTrust("worker-legacy"), /Tool method not found/);
        assert.equal(c.discover("worker-legacy").peerDirect, false);
        c.close();
        workerEp.close();
    });
});
