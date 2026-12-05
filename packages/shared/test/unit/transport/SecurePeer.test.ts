import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Aes128Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";

import { SecurePeer, CREDENTIAL_HEADER, SECURE_PORT, type PeerCredential } from "../../../src/transport/endpoint/SecurePeer.js";
import { encodeWireEnvelope, decodeWireEnvelope, decodeSecurePayload, isSecurePacket, type Envelope } from "../../../src/transport/envelope/Wire.js";

test("secure peer authorizes logical terminal streams independently of the link", async () => {
    const a = new SecurePeer("a");
    const b = new SecurePeer("b");
    const router = new SecurePeer("router");
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
    const claims: PeerCredential = {
        grantId: "g", initiatorHost: "a", targetHost: "b",
        initiatorKey: await a.publicKey(), targetKey: await b.publicKey(),
        allowedPorts: ["terminal"], expiresAt: Date.now() + 60_000,
        metadata: { terminalScope: { terminalId: "t", generation: 1, seqOffset: 4, allowTakeover: false } },
    };
    const issue = (claims: PeerCredential) => {
        const signed = CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return { authorityKey, credential: signed + "." + sign("sha256", Buffer.from(signed), {
            key: key.privateKey, dsaEncoding: "ieee-p1363",
        }).toString("base64url") };
    };
    const credential = issue(claims);
    await a.install(credential);
    await b.install(credential);
    await assert.rejects(router.install(credential));
    const request = (id: string, terminalId = "t"): Envelope => ({
        source: { host: "a", port: "terminal" }, dest: { host: "b", port: "terminal" },
        packet: { protocol: "stream", type: "open", id, name: "attach",
            message: { terminalId, generation: 1, seqOffset: 4 } },
    });
    await assert.rejects(a.seal(request("bad", "other")));
    const failures: Envelope[] = [];
    const encrypted = await a.seal(request("s"), failure => failures.push(failure));
    assert.equal(encrypted.dest.port, SECURE_PORT);
    assert.ok(isSecurePacket(encrypted.packet));
    await assert.rejects(router.open({ ...encrypted, dest: { host: "router", port: SECURE_PORT } }));
    const corrupted = encrypted.packet.ciphertext.slice();
    corrupted[0] ^= 1;
    await assert.rejects(b.open({ ...encrypted, packet: { ...encrypted.packet, ciphertext: corrupted } }));
    // A transit node can change only the hop count. The inner business address
    // and authorization are authenticated independently of the physical route.
    const relayed = { ...encrypted, packet: { ...encrypted.packet, hops: encrypted.packet.hops - 1 } };
    const decoded = decodeWireEnvelope(encodeWireEnvelope(relayed));
    assert.deepEqual(await b.open(decoded!.envelope), request("s"));
    // Renew an existing conversation without resetting sequence or replay state.
    const renewed = issue({ ...claims, expiresAt: claims.expiresAt + 60_000 });
    await a.install(renewed);
    await b.install(renewed);
    await assert.rejects(b.open(encrypted), /Replayed/);
    await assert.rejects(a.install(issue({ ...claims, allowedPorts: ["core"],
        expiresAt: claims.expiresAt + 120_000 })), /scope changed/);
    const data: Envelope = {
        source: { host: "b", port: "terminal" }, dest: { host: "a", port: "terminal" },
        packet: { protocol: "stream", type: "data", id: "s", seq: 1, bytes: Uint8Array.of(0, 1, 255) },
    };
    assert.deepEqual(await a.open(await b.seal(data)), data);
    b.revoke("g");
    await assert.rejects(b.open(await a.seal(request("next"))));
    a.revoke("g");
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].packet, { protocol: "stream", type: "cancel", id: "s",
        error: { code: "transport.credentialInvalidated", message: "Peer authorization expired or was revoked.", retryable: false } });
    await assert.rejects(a.install(renewed));
    a.reset(); b.reset(); router.reset();
});

test("TypeScript opens the Rust-produced secure Envelope interoperability vector", async () => {
    const vector = JSON.parse(readFileSync(new URL("./fixtures/secure-envelope.json", import.meta.url), "utf8"));
    const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
    const identity = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(1));
    const sender = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(2));
    const outer = decodeWireEnvelope(Buffer.from(vector.rustEnvelope, "base64url"))!.envelope;
    assert.ok(isSecurePacket(outer.packet));
    assert.deepEqual(outer.packet.senderKey, new Uint8Array(await suite.kem.serializePublicKey(sender.publicKey)));
    const plaintext = await suite.open({
        recipientKey: identity,
        senderPublicKey: sender.publicKey,
        enc: outer.packet.encapsulatedKey,
        info: new TextEncoder().encode("devshell-secure-envelope-v1"),
    }, outer.packet.ciphertext, new TextEncoder().encode(JSON.stringify(["rust", "typescript"])));
    const decoded = decodeSecurePayload(new Uint8Array(plaintext));
    assert.equal(decoded.credential, vector.credential);
    assert.equal(decoded.sequence, 1);
    assert.deepEqual(decoded.envelope, {
        source: { host: "rust", port: "artifact" }, dest: { host: "typescript", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "interop", seq: 1, bytes: Uint8Array.of(0, 1, 255) },
    });
});
