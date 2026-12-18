// Synthetic in-process routing benchmark using production Endpoint and peer authentication.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import {
    ChannelBase,
    Endpoint,
    PeerLinkManager,
    Rpc,
    generatePeerNonce,
    type PeerGrant,
} from "../../src/index.js";
import { authorizeEndpoints } from "../unit/transport/fixtures/authorize.js";

class MeteredChannel extends ChannelBase {
    peer?: MeteredChannel;
    bytes = 0;
    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw new Error("Channel closed.");
        this.bytes += data.byteLength;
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
function pair(): [MeteredChannel, MeteredChannel] {
    const a = new MeteredChannel(),
        b = new MeteredChannel();
    a.peer = b;
    b.peer = a;
    return [a, b];
}
const control = new Endpoint({ host: "control" });
const [aGw, ctrlA] = pair(),
    [bGw, ctrlB] = pair();
const a = new Endpoint({ host: "bench-a", connectChannel: async () => aGw });
const b = new Endpoint({ host: "bench-b", connectChannel: async () => bGw });
const acceptA = control.accept(ctrlA),
    acceptB = control.accept(ctrlB);
const boot = new Rpc(control.bind("bootstrap"));
boot.handle("ready", () => ({ ok: true }));
const server = new Rpc(b.bind("artifact"));
server.handle("echo", (payload, context) => ({
    payload,
    direct: context.incoming !== undefined && b.peerScopeForChannel(context.incoming) !== undefined,
}));
const aMgr = new PeerLinkManager({ endpoint: a, pingIntervalMs: 0 });
const bMgr = new PeerLinkManager({ endpoint: b, pingIntervalMs: 0 });
let client: Rpc | undefined;
try {
    for (const endpoint of [a, b]) {
        const rpc = new Rpc(await endpoint.connect("control", "bootstrap"));
        await rpc.request("ready", {});
        rpc.close();
    }
    await Promise.all([acceptA, acceptB]);
    await authorizeEndpoints(a, b, ["artifact"], 600_000);
    const rpc = (client = new Rpc(await a.connect(b.host, "artifact")));
    const controlBytes = () => aGw.bytes + ctrlA.bytes + bGw.bytes + ctrlB.bytes;
    const count = 300;
    async function measure(direct: boolean, size: number) {
        const payload = { data: "x".repeat(size) };
        const run = async (n: number) => {
            await setImmediate();
            const initial = controlBytes(),
                start = performance.now();
            const latency: number[] = [];
            for (let i = 0; i < n; i++) {
                const sent = performance.now();
                const result = (await rpc.request("echo", payload)) as {
                    payload: typeof payload;
                    direct: boolean;
                };
                latency.push(performance.now() - sent);
                assert.equal(result.payload.data, payload.data);
                assert.equal(result.direct, direct);
            }
            await setImmediate();
            latency.sort((x, y) => x - y);
            return {
                elapsed: performance.now() - start,
                p50: latency[Math.floor(n * 0.5)],
                p95: latency[Math.floor(n * 0.95)],
                controlBytes: controlBytes() - initial,
            };
        };
        await run(20);
        const rounds = [await run(count), await run(count), await run(count)].sort(
            (x, y) => x.elapsed - y.elapsed,
        );
        const mid = rounds[1];
        console.log(
            JSON.stringify({
                route: direct ? "direct" : "gateway",
                size,
                count,
                meanRttMs: mid.elapsed / count,
                p50RttMs: mid.p50,
                p95RttMs: mid.p95,
                rpcPerSecond: (count * 1000) / mid.elapsed,
                controlBytesPerRpc: mid.controlBytes / count,
            }),
        );
        if (direct) assert.equal(mid.controlBytes, 0);
        else assert.ok(mid.controlBytes > 0);
    }
    for (const size of [64, 4096]) await measure(false, size);
    const grant: PeerGrant = {
        grantId: "benchmark-route",
        initiatorHost: a.host,
        targetHost: b.host,
        expiresAt: Date.now() + 600_000,
        sessionSecret: generatePeerNonce() + generatePeerNonce(),
    };
    const [directA, directB] = pair();
    const statuses = await Promise.all([
        aMgr.attachVerifiedChannel(grant, directA, "opener"),
        bMgr.attachVerifiedChannel(grant, directB, "acceptor"),
    ]);
    assert.ok(statuses.every((status) => status.state === "active"));
    for (const size of [64, 4096]) await measure(true, size);
    assert.equal(aMgr.revokePeer(b.host, grant.grantId, "benchmark finished"), true);
    assert.equal(
        ((await rpc.request("echo", { data: "fallback" })) as { direct: boolean }).direct,
        false,
    );
} finally {
    client?.close();
    aMgr.close();
    bMgr.close();
    server.close();
    boot.close();
    a.close();
    b.close();
    control.close();
}
