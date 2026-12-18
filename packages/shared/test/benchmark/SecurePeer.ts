// Standalone, local synthetic benchmark. No network or production identity.
import { generateKeyPairSync, sign } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
    SecurePeer,
    CREDENTIAL_HEADER,
    type PeerCredential,
} from "../../src/transport/endpoint/SecurePeer.js";
import {
    encodeWireEnvelope,
    decodeWireEnvelope,
    isSecurePacket,
    type Envelope,
} from "../../src/transport/envelope/Wire.js";

const a = new SecurePeer("bench-a"),
    b = new SecurePeer("bench-b");
const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = key.publicKey.export({ format: "jwk" });
const authorityKey = Buffer.concat([
    Buffer.of(4),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
]).toString("base64url");
const claims: PeerCredential = {
    grantId: "benchmark",
    initiatorHost: "bench-a",
    targetHost: "bench-b",
    initiatorKey: await a.publicKey(),
    targetKey: await b.publicKey(),
    allowedPorts: ["artifact"],
    expiresAt: Date.now() + 600_000,
};
const signed = CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
const issued = {
    authorityKey,
    credential:
        signed +
        "." +
        sign("sha256", Buffer.from(signed), {
            key: key.privateKey,
            dsaEncoding: "ieee-p1363",
        }).toString("base64url"),
};
await a.install(issued);
await b.install(issued);
const source = { host: "bench-a", port: "artifact" },
    dest = { host: "bench-b", port: "artifact" };
const open: Envelope = {
    source,
    dest,
    packet: { protocol: "stream", type: "open", id: "bench", name: "pull" },
};
const init = await a.seal(open);
await b.open(init);
if (isSecurePacket(init.packet)) {
    const ack = await b.sealAck(init.packet.sessionId);
    if (ack) await a.open(ack);
}
let seq = 0;
const samples = 3;
for (const size of [64, 4096, 65536]) {
    const bytes = new Uint8Array(size).fill(42);
    for (const secure of [false, true]) {
        const count = size === 65536 ? 300 : 1000;
        const run = async (n: number) => {
            let wireBytes = 0;
            const start = performance.now();
            for (let i = 0; i < n; i++) {
                const envelope: Envelope = {
                    source,
                    dest,
                    packet: { protocol: "stream", type: "data", id: "bench", seq: ++seq, bytes },
                };
                const wire = encodeWireEnvelope(secure ? await a.seal(envelope) : envelope);
                const decoded = decodeWireEnvelope(wire)!.envelope;
                const received = secure ? await b.open(decoded) : decoded;
                if (
                    !received ||
                    (received.packet as { bytes: Uint8Array }).bytes.byteLength !== size
                )
                    throw new Error("Payload mismatch");
                wireBytes += wire.byteLength;
            }
            return { elapsed: performance.now() - start, wireBytes: wireBytes / n };
        };
        await run(50);
        const results = [];
        for (let i = 0; i < samples; i++) results.push(await run(count));
        results.sort((a, b) => a.elapsed - b.elapsed);
        const mid = results[1];
        console.log(
            JSON.stringify({
                runtime: "TypeScript",
                mode: secure ? "session" : "plain",
                size,
                count,
                usPerEnvelope: (mid.elapsed * 1000) / count,
                mibPerSec: (size * count) / (mid.elapsed / 1000) / 1048576,
                wireBytes: mid.wireBytes,
            }),
        );
    }
}
a.reset();
b.reset();
