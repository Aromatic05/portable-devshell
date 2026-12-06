import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";

import { SecurePeer, CREDENTIAL_HEADER, SECURE_PORT, type PeerCredential } from "../../../src/transport/endpoint/SecurePeer.js";
import { encodeWireEnvelope, decodeWireEnvelope, decodeSecureRecordPayload, isSecurePacket, type Envelope } from "../../../src/transport/envelope/Wire.js";

test("secure peer establishes HPKE session and protects steady-state records with AES-256-GCM", async () => {
    const a = new SecurePeer("a", { maxSessionPackets: 3 });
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
    assert.ok(isSecurePacket(encrypted.packet) && encrypted.packet.kind === "init");
    await assert.rejects(router.open({ ...encrypted, dest: { host: "router", port: SECURE_PORT } }));
    const corrupted = encrypted.packet.ciphertext.slice();
    corrupted[0] ^= 1;
    await assert.rejects(b.open({ ...encrypted, packet: { ...encrypted.packet, ciphertext: corrupted } }));
    // A transit node can change only the hop count. The inner business address
    // and authorization are authenticated independently of the physical route.
    const relayed = { ...encrypted, packet: { ...encrypted.packet, hops: encrypted.packet.hops - 1 } };
    const decoded = decodeWireEnvelope(encodeWireEnvelope(relayed));
    assert.deepEqual(await b.open(decoded!.envelope), request("s"));

    // Renew an existing conversation without resetting session or replay state.
    const renewed = issue({ ...claims, expiresAt: claims.expiresAt + 60_000 });
    await a.install(renewed);
    await assert.rejects(b.open(encrypted), /Replayed/);
    await assert.rejects(a.install(issue({ ...claims, allowedPorts: ["core"],
        expiresAt: claims.expiresAt + 120_000 })), /scope changed/);

    // Subsequent packets use compact symmetric AES-256-GCM records, accept
    // out-of-order delivery within the window, and reject replayed records.
    const makeReply = (seq: number, bytes: Uint8Array): Envelope => ({
        source: { host: "b", port: "terminal" }, dest: { host: "a", port: "terminal" },
        packet: { protocol: "stream", type: "data", id: "s", seq, bytes },
    });
    const r1 = await b.seal(makeReply(1, Uint8Array.of(0, 1, 255)));
    const r2 = await b.seal(makeReply(2, Uint8Array.of(4, 5, 6)));
    assert.ok(isSecurePacket(r1.packet) && r1.packet.kind === "record" && r1.packet.sequence === 1);
    assert.ok(isSecurePacket(r2.packet) && r2.packet.kind === "record" && r2.packet.sequence === 2);
    assert.deepEqual(await a.open(r2), makeReply(2, Uint8Array.of(4, 5, 6)));
    assert.deepEqual(await a.open(r1), makeReply(1, Uint8Array.of(0, 1, 255)));
    await assert.rejects(a.open(r1), /Replayed/);
    await assert.rejects(a.open(r2), /Replayed/);

    // Tampered sequence fails AEAD authentication.
    const r3 = await b.seal(makeReply(3, Uint8Array.of(7)));
    assert.ok(isSecurePacket(r3.packet) && r3.packet.kind === "record");
    await assert.rejects(a.open({ ...r3, packet: { ...r3.packet, sequence: 99 } }));
    assert.deepEqual(await a.open(r3), makeReply(3, Uint8Array.of(7)));

    // Sender propagates renewed token on the next symmetric record and rotates
    // automatically via HPKE Init once maxSessionPackets (3) is reached.
    const makeData = (seq: number): Envelope => ({
        source: { host: "a", port: "terminal" }, dest: { host: "b", port: "terminal" },
        packet: { protocol: "stream", type: "data", id: "s", seq, bytes: Uint8Array.of(seq) },
    });
    const d1 = await a.seal(makeData(1));
    const d2 = await a.seal(makeData(2));
    const d3 = await a.seal(makeData(3));
    const d4 = await a.seal(makeData(4));
    assert.ok(isSecurePacket(d1.packet) && d1.packet.kind === "record");
    assert.ok(isSecurePacket(d2.packet) && d2.packet.kind === "record");
    assert.ok(isSecurePacket(d3.packet) && d3.packet.kind === "record");
    assert.ok(isSecurePacket(d4.packet) && d4.packet.kind === "init");
    assert.deepEqual(await b.open(d1), makeData(1));
    // Rekeyed session and in-flight old-session packets coexist cleanly.
    assert.deepEqual(await b.open(d4), makeData(4));
    assert.deepEqual(await b.open(d2), makeData(2));
    assert.deepEqual(await b.open(d3), makeData(3));
    // Responder replies adopt the newest session seamlessly.
    const r4 = await b.seal(makeReply(4, Uint8Array.of(9)));
    assert.ok(isSecurePacket(r4.packet) && r4.packet.kind === "record");
    assert.deepEqual(r4.packet.sessionId, d4.packet.sessionId);
    assert.deepEqual(await a.open(r4), makeReply(4, Uint8Array.of(9)));

    b.revoke("g");
    await assert.rejects(b.open(await a.seal(request("next"))));
    a.revoke("g");
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].packet, { protocol: "stream", type: "cancel", id: "s",
        error: { code: "transport.credentialInvalidated", message: "Peer authorization expired or was revoked.", retryable: false } });
    await assert.rejects(a.install(renewed));
    a.reset(); b.reset(); router.reset();
});

test("TypeScript opens the Rust-produced secure session Record interoperability vector", async () => {
    const vector = JSON.parse(readFileSync(new URL("./fixtures/secure-envelope.json", import.meta.url), "utf8"));
    const encoder = new TextEncoder();
    const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
    const tsId = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(1));
    const rustId = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(2));

    const initOuter = decodeWireEnvelope(Buffer.from(vector.typescriptInitEnvelope, "base64url"))!.envelope;
    assert.ok(isSecurePacket(initOuter.packet) && initOuter.packet.kind === "init");
    const sessionId = initOuter.packet.sessionId;
    const concat = (a: Uint8Array, b: Uint8Array) => {
        const out = new Uint8Array(a.byteLength + b.byteLength);
        out.set(a, 0); out.set(b, a.byteLength);
        return out;
    };
    const ctx = await suite.createRecipientContext({
        recipientKey: rustId,
        senderPublicKey: tsId.publicKey,
        enc: Uint8Array.from(initOuter.packet.encapsulatedKey),
        info: concat(encoder.encode(JSON.stringify(["devshell-secure-session-v1", "typescript", "rust"])), sessionId),
    });
    const r2sKeyRaw = await ctx.export(encoder.encode("devshell-session-r2s-key-v1"), 32);
    const r2sIv = new Uint8Array(await ctx.export(encoder.encode("devshell-session-r2s-iv-v1"), 12));
    const r2sKey = await crypto.subtle.importKey("raw", r2sKeyRaw, { name: "AES-GCM" }, false, ["decrypt"]);

    const rustOuter = decodeWireEnvelope(Buffer.from(vector.rustRecordEnvelope, "base64url"))!.envelope;
    assert.ok(isSecurePacket(rustOuter.packet) && rustOuter.packet.kind === "record");
    assert.deepEqual(rustOuter.packet.sessionId, sessionId);
    assert.equal(rustOuter.packet.sequence, 1);
    const iv = Uint8Array.from(r2sIv);
    iv[11]! ^= 1;
    const aadPrefix = concat(encoder.encode(JSON.stringify(["devshell-secure-record-v1", "rust", "typescript"])), sessionId);
    const aad = new Uint8Array(aadPrefix.byteLength + 8);
    aad.set(aadPrefix, 0);
    aad[aad.byteLength - 1] = 1;
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: aad },
        r2sKey,
        Uint8Array.from(rustOuter.packet.ciphertext),
    ));
    const decoded = decodeSecureRecordPayload(plaintext);
    assert.equal(decoded.credential, undefined);
    assert.deepEqual(decoded.envelope, {
        source: { host: "rust", port: "artifact" }, dest: { host: "typescript", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "interop", seq: 1, bytes: Uint8Array.of(0, 1, 255) },
    });
});
