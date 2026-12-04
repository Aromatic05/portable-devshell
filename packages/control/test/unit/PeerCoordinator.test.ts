import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Endpoint, Rpc } from "@portable-devshell/shared";
import {
    ControlGatewayForwarder,
    PeerCoordinator,
} from "../../src/server/peer/index.js";

describe("Control PeerCoordinator & ControlGatewayForwarder", () => {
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
    });

    it("forwards fallback RPC through ControlGatewayForwarder under the same policy boundary", async () => {
        const coordinator = new PeerCoordinator();
        const forwarder = new ControlGatewayForwarder(coordinator);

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

        const workerB = new Endpoint({ host: "worker-b" });
        const artifactRpc = new Rpc(workerB.bind("artifact"));
        artifactRpc.handle("stat", (payload) => ({ ok: true, payload }));
        const coreRpc = new Rpc(workerB.bind("core"));
        coreRpc.handle("admin", () => ({ secret: true }));

        forwarder.attachEndpoint("worker-b", workerB);

        // Allowed port forwards cleanly.
        const ok = await forwarder.forwardRpc({
            sourceHost: "worker-a",
            destHost: "worker-b",
            destPort: "artifact",
            method: "stat",
            payload: { id: "art-1" },
        });
        assert.deepEqual(ok, { ok: true, payload: { id: "art-1" } });

        // Privileged port denied even over Control Gateway fallback.
        await assert.rejects(
            () =>
                forwarder.forwardRpc({
                    sourceHost: "worker-a",
                    destHost: "worker-b",
                    destPort: "core",
                    method: "admin",
                }),
            /denies port\(s\) \[core\]/i,
        );

        artifactRpc.close();
        coreRpc.close();
        workerB.close();
    });
});
