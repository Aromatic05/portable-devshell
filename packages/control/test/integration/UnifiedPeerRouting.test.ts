import { authorizeEndpoints } from "../../../shared/test/unit/transport/fixtures/authorize.js";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
    ChannelBase,
    Endpoint,
    PeerLinkManager,
    Rpc,
    Stream,
    type PeerSignaler,
} from "@portable-devshell/shared";

import { createWorkerBridgePeerDialer } from "../../../tui/src/terminal/control/WebRtcDialer.ts";
import { PeerCoordinator } from "../../src/server/peer/index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const WORKER_BIN = join(
    REPO_ROOT,
    "target",
    "debug",
    process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker",
);

async function hasWorkerBinary(): Promise<boolean> {
    try {
        await access(WORKER_BIN);
        return true;
    } catch {
        return false;
    }
}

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

test(
    "Unified TUI <-> Worker direct Peer Route over real str0m UDP/DTLS with Control arbitration, credential enforcement, and gateway fallback",
    { timeout: 30_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        // Control Gateway Hub connecting TUI and Worker.
        const control = new Endpoint({ host: "control" });
        const [tuiGw, ctrlTui] = memoryChannelPair();
        const [workerGw, ctrlWorker] = memoryChannelPair();
        const acceptTui = control.accept(ctrlTui);
        const acceptWorker = control.accept(ctrlWorker);

        const tui = new Endpoint({
            host: "tui-client",
            connectChannel: async () => tuiGw,
        });
        const worker = new Endpoint({
            host: "alpha-worker",
            connectChannel: async () => workerGw,
        });

        // Bootstrap worker registration on Control Gateway.
        const bootRpc = new Rpc(control.bind("bootstrap"));
        bootRpc.handle("ready", () => ({ ok: true }));
        const wBoot = new Rpc(await worker.connect("control", "bootstrap"));
        await wBoot.request("ready", {});
        wBoot.close();
        await acceptWorker;

        // Bind terminal (allowed on direct) and core (denied on direct) on worker.
        const workerTermRpc = new Rpc(worker.bind("terminal"));
        workerTermRpc.handle("pingTerminal", (_payload, context) => ({
            via:
                context.incoming !== undefined &&
                worker.peerScopeForChannel(context.incoming) !== undefined
                    ? "direct"
                    : "gateway",
        }));
        const workerCoreRpc = new Rpc(worker.bind("core"));
        const workerCoreSeen: string[] = [];
        workerCoreRpc.handle("privilegedOp", (_payload, context) => {
            const via =
                context.incoming !== undefined &&
                worker.peerScopeForChannel(context.incoming) !== undefined
                    ? "direct"
                    : "gateway";
            workerCoreSeen.push(via);
            return { via };
        });
        const workerTermStream = new Stream(worker.bind("terminal"));
        workerTermStream.onOpen(async (stream) => {
            const incoming = await stream.readMessage();
            await stream.send({
                echo: incoming.type === "data" ? incoming.message : null,
                direct: true,
            });
            await stream.close();
        });

        // Set up real str0m _webrtc-bridge dialers on both TUI and Worker.
        const dialer = createWorkerBridgePeerDialer({
            workerExecutable: WORKER_BIN,
        });
        const coordinator = new PeerCoordinator();

        const workerPeerMgr = new PeerLinkManager({
            endpoint: worker,
            dialer,
            pingIntervalMs: 0,
        });

        const tuiSignaler: PeerSignaler = {
            exchangeOffer: async (input, signal) =>
                await coordinator.exchangeOffer({
                    initiatorHost: tui.host,
                    targetHost: input.targetHost,
                    allowedPorts: input.allowedPorts,
                    offerSdp: input.offerSdp,
                    metadata: input.metadata,
                    signal,
                }),
        };
        const tuiPeerMgr = new PeerLinkManager({
            endpoint: tui,
            dialer,
            signaler: tuiSignaler,
            connectTimeoutMs: 12_000,
            pingIntervalMs: 0,
        });

        coordinator.registerNode({
            host: tui.host,
            kind: "tui",
            capabilities: ["peer_direct"],
            revokeGrant: (grantId, reason) => {
                tuiPeerMgr.revokeByGrantId(grantId, reason);
            },
        });
        coordinator.registerNode({
            host: worker.host,
            kind: "worker",
            instance: "alpha",
            capabilities: ["peer_direct"],
            acceptOffer: async (grant, offerSdp) =>
                await workerPeerMgr.handleIncomingOffer(grant, offerSdp),
            revokeGrant: (grantId, reason) => {
                workerPeerMgr.revokeByGrantId(grantId, reason);
            },
        });

        const tBoot = new Rpc(await tui.connect("control", "bootstrap"));
        await tBoot.request("ready", {});
        tBoot.close();
        await authorizeEndpoints(tui, worker, ["terminal"]);

        // 1. Before upgrade: TUI -> Worker routes via Control Gateway.
        const termConn = await tui.connect("alpha-worker", "terminal");
        await acceptTui;
        const tuiTermRpc = new Rpc(termConn);
        assert.deepEqual(await tuiTermRpc.request("pingTerminal", {}), {
            via: "gateway",
        });

        // 2. Upgrade to direct Peer Route via Control + real UDP/DTLS + mutual HMAC auth.
        const dialAbort = new AbortController();
        const status = await tuiPeerMgr.ensurePeer("alpha-worker", {
            allowedPorts: ["terminal"],
            metadata: { terminalId: "t-1" },
            signal: dialAbort.signal,
        });
        assert.equal(status.state, "active", `expected active, got ${JSON.stringify(status)}`);
        assert.equal(status.mode, "direct");
        assert.ok(status.grantId);

        // Aborting the dial-phase AbortSignal after DataChannel open MUST NOT
        // tear down the established shared WebRTC bridge channel.
        dialAbort.abort(new Error("initiating terminal closed"));
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(tui.hasPeer("alpha-worker"), true);

        // 3. RPC and Stream now route directly over the verified UDP/DTLS Peer Route.
        assert.deepEqual(await tuiTermRpc.request("pingTerminal", {}), {
            via: "direct",
        });
        const tuiStreamClient = new Stream(await tui.connect("alpha-worker", "terminal"));
        const s = await tuiStreamClient.open("terminal.attach", { terminalId: "t-1" });
        await s.send({ hello: "world" });
        const reply = await s.readMessage();
        assert.equal(reply.type, "data");
        assert.deepEqual(reply.message, { echo: { hello: "world" }, direct: true });
        tuiStreamClient.close();

        // 4. Business authorization is independent of the physical route.
        const coreRpc = new Rpc(await tui.connect("alpha-worker", "core"));
        await assert.rejects(() => coreRpc.request("privilegedOp", {}), /credential/i);
        assert.deepEqual(workerCoreSeen, []);
        coreRpc.close();

        // 5. Control revokes grant -> immediate teardown & transparent fallback to Control Gateway.
        assert.equal(
            coordinator.revokeGrant(status.grantId!, "policy revoked"),
            true,
        );
        assert.equal(tuiPeerMgr.status("alpha-worker").state, "revoked");
        assert.equal(tui.hasPeer("alpha-worker"), false);

        assert.deepEqual(await tuiTermRpc.request("pingTerminal", {}), {
            via: "gateway",
        });

        tuiTermRpc.close();
        tuiPeerMgr.close();
        workerPeerMgr.close();
        workerTermRpc.close();
        workerCoreRpc.close();
        workerTermStream.close();
        bootRpc.close();
        tui.close();
        worker.close();
        control.close();
    },
);
