import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";

import {
    SecurePeer,
    CREDENTIAL_HEADER,
    SECURE_PORT,
    type PeerCredential,
} from "../../../src/transport/endpoint/SecurePeer.js";
import {
    encodeWireEnvelope,
    decodeWireEnvelope,
    decodeSecureRecordPayload,
    isSecurePacket,
    type Envelope,
} from "../../../src/transport/envelope/Wire.js";

test("secure peer establishes HPKE session and protects steady-state records with AES-256-GCM", async () => {
    const a = new SecurePeer("a", { maxSessionPackets: 3 });
    const b = new SecurePeer("b");
    const router = new SecurePeer("router");
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([
        Buffer.of(4),
        Buffer.from(jwk.x!, "base64url"),
        Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    const claims: PeerCredential = {
        grantId: "g",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await a.publicKey(),
        targetKey: await b.publicKey(),
        allowedPorts: ["terminal"],
        expiresAt: Date.now() + 60_000,
        metadata: {
            terminalScope: { terminalId: "t", generation: 1, seqOffset: 4, allowTakeover: false },
        },
    };
    const issue = (claims: PeerCredential) => {
        const signed =
            CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return {
            authorityKey,
            credential:
                signed +
                "." +
                sign("sha256", Buffer.from(signed), {
                    key: key.privateKey,
                    dsaEncoding: "ieee-p1363",
                }).toString("base64url"),
        };
    };
    const credential = issue(claims);
    await a.install(credential);
    await b.install(credential);
    await assert.rejects(router.install(credential));
    const request = (id: string, terminalId = "t"): Envelope => ({
        source: { host: "a", port: "terminal" },
        dest: { host: "b", port: "terminal" },
        packet: {
            protocol: "stream",
            type: "open",
            id,
            name: "attach",
            message: { terminalId, generation: 1, seqOffset: 4 },
        },
    });
    await assert.rejects(a.seal(request("bad", "other")));
    const failures: Envelope[] = [];
    const encrypted = await a.seal(request("s"), (failure) => failures.push(failure));
    assert.equal(encrypted.dest.port, SECURE_PORT);
    assert.ok(isSecurePacket(encrypted.packet) && encrypted.packet.kind === "init");
    await assert.rejects(
        router.open({ ...encrypted, dest: { host: "router", port: SECURE_PORT } }),
    );
    const corrupted = encrypted.packet.ciphertext.slice();
    corrupted[0] ^= 1;
    await assert.rejects(
        b.open({ ...encrypted, packet: { ...encrypted.packet, ciphertext: corrupted } }),
    );
    // A transit node can change only the hop count. The inner business address
    // and authorization are authenticated independently of the physical route.
    const relayed = {
        ...encrypted,
        packet: { ...encrypted.packet, hops: encrypted.packet.hops - 1 },
    };
    const decoded = decodeWireEnvelope(encodeWireEnvelope(relayed));
    assert.deepEqual(await b.open(decoded!.envelope), request("s"));

    // Renew an existing conversation without resetting session or replay state.
    const renewed = issue({ ...claims, expiresAt: claims.expiresAt + 60_000 });
    await a.install(renewed);
    await assert.rejects(b.open(encrypted), /Replayed/);
    await assert.rejects(
        a.install(
            issue({ ...claims, allowedPorts: ["core"], expiresAt: claims.expiresAt + 120_000 }),
        ),
        /scope changed/,
    );

    // Subsequent packets use compact symmetric AES-256-GCM records, accept
    // out-of-order delivery within the window, and reject replayed records.
    const makeReply = (seq: number, bytes: Uint8Array): Envelope => ({
        source: { host: "b", port: "terminal" },
        dest: { host: "a", port: "terminal" },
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
        source: { host: "a", port: "terminal" },
        dest: { host: "b", port: "terminal" },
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
    assert.deepEqual(failures[0].packet, {
        protocol: "stream",
        type: "cancel",
        id: "s",
        error: {
            code: "transport.credentialInvalidated",
            message: "Peer authorization expired or was revoked.",
            retryable: false,
        },
    });
    await assert.rejects(a.install(renewed));
    a.reset();
    b.reset();
    router.reset();
});

test("TypeScript opens the Rust-produced secure session Record interoperability vector", async () => {
    const vector = JSON.parse(
        readFileSync(new URL("./fixtures/secure-envelope.json", import.meta.url), "utf8"),
    );
    const encoder = new TextEncoder();
    const suite = new CipherSuite({
        kem: new DhkemX25519HkdfSha256(),
        kdf: new HkdfSha256(),
        aead: new Aes256Gcm(),
    });
    const tsId = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(1));
    const rustId = await suite.kem.deriveKeyPair(new Uint8Array(32).fill(2));

    const initOuter = decodeWireEnvelope(
        Buffer.from(vector.typescriptInitEnvelope, "base64url"),
    )!.envelope;
    assert.ok(isSecurePacket(initOuter.packet) && initOuter.packet.kind === "init");
    const sessionId = initOuter.packet.sessionId;
    const tagged = (domain: string, src: string, dst: string) => {
        const parts = [encoder.encode(domain), encoder.encode(src), encoder.encode(dst)];
        const out = new Uint8Array(
            12 + parts.reduce((n, p) => n + p.byteLength, 0) + sessionId.byteLength,
        );
        const view = new DataView(out.buffer);
        let offset = 0;
        for (const part of parts) {
            view.setUint32(offset, part.byteLength, false);
            offset += 4;
            out.set(part, offset);
            offset += part.byteLength;
        }
        out.set(sessionId, offset);
        return out;
    };
    const ctx = await suite.createRecipientContext({
        recipientKey: rustId,
        senderPublicKey: tsId.publicKey,
        enc: Uint8Array.from(initOuter.packet.encapsulatedKey),
        info: tagged("devshell-secure-session-v1", "typescript", "rust"),
    });
    const r2sKeyRaw = await ctx.export(encoder.encode("devshell-session-r2s-key-v1"), 32);
    const r2sIv = new Uint8Array(
        await ctx.export(encoder.encode("devshell-session-r2s-iv-v1"), 12),
    );
    const r2sKey = await crypto.subtle.importKey("raw", r2sKeyRaw, { name: "AES-GCM" }, false, [
        "decrypt",
    ]);

    const rustOuter = decodeWireEnvelope(
        Buffer.from(vector.rustRecordEnvelope, "base64url"),
    )!.envelope;
    assert.ok(isSecurePacket(rustOuter.packet) && rustOuter.packet.kind === "record");
    assert.deepEqual(rustOuter.packet.sessionId, sessionId);
    assert.equal(rustOuter.packet.sequence, 1);
    const iv = Uint8Array.from(r2sIv);
    iv[11]! ^= 1;
    const aadPrefix = tagged("devshell-secure-record-v1", "rust", "typescript");
    const aad = new Uint8Array(aadPrefix.byteLength + 8);
    aad.set(aadPrefix, 0);
    aad[aad.byteLength - 1] = 1;
    const plaintext = new Uint8Array(
        await crypto.subtle.decrypt(
            { name: "AES-GCM", iv, additionalData: aad },
            r2sKey,
            Uint8Array.from(rustOuter.packet.ciphertext),
        ),
    );
    const decoded = decodeSecureRecordPayload(plaintext);
    assert.equal(decoded.credential, undefined);
    assert.deepEqual(decoded.envelope, {
        source: { host: "rust", port: "artifact" },
        dest: { host: "typescript", port: "artifact" },
        packet: {
            protocol: "stream",
            type: "data",
            id: "interop",
            seq: 1,
            bytes: Uint8Array.of(0, 1, 255),
        },
    });
});

test("secure peer bounds accepted Init count and retries dropped renewedToken records", async () => {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([
        Buffer.of(4),
        Buffer.from(jwk.x!, "base64url"),
        Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    const issue = (claims: PeerCredential) => {
        const signed =
            CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return {
            authorityKey,
            credential:
                signed +
                "." +
                sign("sha256", Buffer.from(signed), {
                    key: key.privateKey,
                    dsaEncoding: "ieee-p1363",
                }).toString("base64url"),
        };
    };

    const a = new SecurePeer("a", { maxSessionPackets: 1, renewalRetryMs: 1 });
    const b = new SecurePeer("b", { maxInitsPerGrant: 2, maxSeenSessions: 2 });
    const baseExpiry = Date.now() + 60_000;
    const claims: PeerCredential = {
        grantId: "g-hardened",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await a.publicKey(),
        targetKey: await b.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: baseExpiry,
    };
    const cred = issue(claims);
    await a.install(cred);
    await b.install(cred);

    const open: Envelope = {
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "open", id: "s1", name: "pull" },
    };
    const init1 = await a.seal(open);
    assert.deepEqual(await b.open(init1), open);
    // Confirm bidirectional session via reply.
    const reply1 = await b.seal({
        source: { host: "b", port: "artifact" },
        dest: { host: "a", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 1, bytes: Uint8Array.of(1) },
    });
    await a.open(reply1);

    // Renew on sender; first record carrying renewedToken is dropped in transit.
    const renewed = issue({ ...claims, expiresAt: baseExpiry + 120_000 });
    await a.install(renewed);
    const a2 = new SecurePeer("a", { maxSessionPackets: 10, renewalRetryMs: 5 });
    const b2 = new SecurePeer("b", { maxInitsPerGrant: 2, maxSeenSessions: 2 });
    const claims2: PeerCredential = {
        ...claims,
        grantId: "g-retry",
        initiatorKey: await a2.publicKey(),
        targetKey: await b2.publicKey(),
    };
    const cred2 = issue(claims2);
    await a2.install(cred2);
    await b2.install(cred2);
    await b2.open(await a2.seal(open));
    await a2.open(
        await b2.seal({
            source: { host: "b", port: "artifact" },
            dest: { host: "a", port: "artifact" },
            packet: { protocol: "stream", type: "data", id: "s1", seq: 1, bytes: Uint8Array.of(1) },
        }),
    );
    const renewed2 = issue({ ...claims2, expiresAt: baseExpiry + 180_000 });
    await a2.install(renewed2);
    // Drop first record that carries renewedToken.
    const dropped = await a2.seal({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 1, bytes: Uint8Array.of(2) },
    });
    assert.ok(isSecurePacket(dropped.packet) && dropped.packet.kind === "record");
    await new Promise((r) => setTimeout(r, 10));
    // Subsequent record after renewalRetryMs re-attaches renewedToken.
    const retried = await a2.seal({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 2, bytes: Uint8Array.of(3) },
    });
    assert.ok(isSecurePacket(retried.packet) && retried.packet.kind === "record");
    assert.deepEqual(await b2.open(retried), {
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 2, bytes: Uint8Array.of(3) },
    });

    // Per-grant / global Init cap rejects excessive Init floods on b.
    await b.open(
        await a.seal({
            source: { host: "a", port: "artifact" },
            dest: { host: "b", port: "artifact" },
            packet: { protocol: "stream", type: "data", id: "s1", seq: 1, bytes: Uint8Array.of(1) },
        }),
    );
    // maxSessionPackets=1 -> next seal emits a 2nd Init (accepted: count reaches cap 2).
    const init2 = await a.seal({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 2, bytes: Uint8Array.of(2) },
    });
    assert.ok(isSecurePacket(init2.packet) && init2.packet.kind === "init");
    await b.open(init2);
    // Confirm init2 then exhaust it to produce init3 -> exceeds b's cap (2).
    await a.open(
        await b.seal({
            source: { host: "b", port: "artifact" },
            dest: { host: "a", port: "artifact" },
            packet: { protocol: "stream", type: "data", id: "s1", seq: 2, bytes: Uint8Array.of(2) },
        }),
    );
    await b.open(
        await a.seal({
            source: { host: "a", port: "artifact" },
            dest: { host: "b", port: "artifact" },
            packet: { protocol: "stream", type: "data", id: "s1", seq: 3, bytes: Uint8Array.of(3) },
        }),
    );
    const init3 = await a.seal({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "stream", type: "data", id: "s1", seq: 4, bytes: Uint8Array.of(4) },
    });
    assert.ok(isSecurePacket(init3.packet) && init3.packet.kind === "init");
    await assert.rejects(b.open(init3), /Too many/);
    a.reset();
    b.reset();
    a2.reset();
    b2.reset();
});

test("secure peer avoids Init blackholes, handles pre-confirmation pipelining, confirms via Ack, and rolls back failed sends", async () => {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([
        Buffer.of(4),
        Buffer.from(jwk.x!, "base64url"),
        Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    const issue = (claims: PeerCredential) => {
        const signed =
            CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return {
            authorityKey,
            credential:
                signed +
                "." +
                sign("sha256", Buffer.from(signed), {
                    key: key.privateKey,
                    dsaEncoding: "ieee-p1363",
                }).toString("base64url"),
        };
    };

    const a = new SecurePeer("a");
    const b = new SecurePeer("b");
    const claims: PeerCredential = {
        grantId: "g-reliable",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await a.publicKey(),
        targetKey: await b.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: Date.now() + 60_000,
    };
    const cred = issue(claims);
    await a.install(cred);
    await b.install(cred);

    const req = (id: string): Envelope => ({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "rpc", type: "request", id, method: "artifact.stat" },
    });

    // 1. Send failure rolls back unconfirmed Init and initial conversation key.
    const failed = await a.seal(req("r-fail"));
    assert.ok(isSecurePacket(failed.packet) && failed.packet.kind === "init");
    await a.rollbackSend(failed, req("r-fail"));
    // Re-sealing the same request id succeeds after rollback.
    const lost = await a.seal(req("r-fail"));
    assert.ok(isSecurePacket(lost.packet) && lost.packet.kind === "init");

    // 2. Simulate `lost` SecureInit dropped on the wire: next pipelined request
    // MUST still emit a self-contained SecureInit (never a doomed Record).
    const r2 = await a.seal(req("r-2"));
    const r3 = await a.seal(req("r-3"));
    assert.ok(isSecurePacket(r2.packet) && r2.packet.kind === "init");
    assert.ok(isSecurePacket(r3.packet) && r3.packet.kind === "init");

    // 3. Deliver r3 BEFORE r2 (out-of-order across paths): both open cleanly!
    assert.deepEqual(await b.open(r3), req("r-3"));
    assert.deepEqual(await b.open(r2), req("r-2"));

    // 4. Unidirectional confirmation via authenticated empty-envelope Ack:
    // without any application reply, Ack promotes the session to Record mode.
    const ack = await b.sealAck(r2.packet.sessionId);
    assert.ok(ack !== undefined && isSecurePacket(ack.packet) && ack.packet.kind === "record");
    assert.equal(await a.open(ack), undefined);
    // Replaying the Ack is rejected.
    await assert.rejects(a.open(ack), /Replayed/);

    // Subsequent requests now use symmetric AES-256-GCM Records!
    const r4 = await a.seal(req("r-4"));
    assert.ok(isSecurePacket(r4.packet) && r4.packet.kind === "record");
    assert.deepEqual(r4.packet.sessionId, r2.packet.sessionId);
    assert.deepEqual(await b.open(r4), req("r-4"));
    a.reset();
    b.reset();
});

test("secure peer avoids 1ms expiry spin after renewal, serializes mid-await revoke/reset, and handles >4 pipelined Inits with out-of-order Acks", async () => {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([
        Buffer.of(4),
        Buffer.from(jwk.x!, "base64url"),
        Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    const issue = (claims: PeerCredential) => {
        const signed =
            CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
        return {
            authorityKey,
            credential:
                signed +
                "." +
                sign("sha256", Buffer.from(signed), {
                    key: key.privateKey,
                    dsaEncoding: "ieee-p1363",
                }).toString("base64url"),
        };
    };
    const req = (id: string): Envelope => ({
        source: { host: "a", port: "artifact" },
        dest: { host: "b", port: "artifact" },
        packet: { protocol: "rpc", type: "request", id, method: "artifact.stat" },
    });

    // 1. Synchronous and mid-await revoke()/reset() never commit state or return revoked packets.
    const aRace = new SecurePeer("a");
    const bRace = new SecurePeer("b");
    const raceClaims: PeerCredential = {
        grantId: "g-race",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await aRace.publicKey(),
        targetKey: await bRace.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: Date.now() + 60_000,
    };
    const raceCred = issue(raceClaims);
    await aRace.install(raceCred);
    await bRace.install(raceCred);
    const raceFailures: Envelope[] = [];
    const inflightSeal = aRace.seal(req("r-revoked"), (f) => raceFailures.push(f));
    // Yield one microtask so #seal() enters #run() and suspends mid-HPKE await.
    await Promise.resolve();
    aRace.revoke("g-race", raceClaims.expiresAt);
    await assert.rejects(inflightSeal, /expired or revoked|No authorized peer credential/);
    assert.equal(raceFailures.length, 0);

    // Pre-seal a valid Init from another fresh sender, then race b.open() with b.revoke() mid-await.
    const aRace2 = new SecurePeer("a");
    const raceClaims2: PeerCredential = {
        grantId: "g-race-open",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await aRace2.publicKey(),
        targetKey: await bRace.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: Date.now() + 60_000,
    };
    const raceCred2 = issue(raceClaims2);
    await aRace2.install(raceCred2);
    await bRace.install(raceCred2);
    const initForRace = await aRace2.seal(req("r-open-race"));
    const inflightOpen = bRace.open(initForRace);
    await Promise.resolve();
    bRace.revoke("g-race-open", raceClaims2.expiresAt);
    await assert.rejects(inflightOpen, /expired or revoked|not valid/);

    // Race seal() with reset() mid-await, then verify a fresh install after reset succeeds.
    const inflightResetSeal = aRace2.seal(req("r-reset-race"));
    await Promise.resolve();
    aRace2.reset();
    await assert.rejects(inflightResetSeal, /reset/);
    await aRace2.install(raceCred2);
    aRace.reset();
    aRace2.reset();
    bRace.reset();

    // 2. >4 pipelined Inits before 1 RTT + out-of-order Ack must not evict or downgrade activeSession.
    const aPipe = new SecurePeer("a");
    const bPipe = new SecurePeer("b");
    const pipeClaims: PeerCredential = {
        grantId: "g-pipe",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await aPipe.publicKey(),
        targetKey: await bPipe.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: Date.now() + 60_000,
    };
    const pipeCred = issue(pipeClaims);
    await aPipe.install(pipeCred);
    await bPipe.install(pipeCred);
    const inits: Envelope[] = [];
    for (let i = 1; i <= 6; i++) inits.push(await aPipe.seal(req(`p-${i}`)));
    const acks: Envelope[] = [];
    for (const init of inits) {
        assert.ok(isSecurePacket(init.packet) && init.packet.kind === "init");
        await bPipe.open(init);
        const ack = await bPipe.sealAck(init.packet.sessionId);
        assert.ok(ack !== undefined);
        acks.push(ack);
    }
    // Deliver newest Ack (sid6) BEFORE oldest Ack (sid1).
    await aPipe.open(acks[5]!);
    await aPipe.open(acks[0]!);
    const nextRecord = await aPipe.seal(req("p-after"));
    assert.ok(isSecurePacket(nextRecord.packet) && nextRecord.packet.kind === "record");
    assert.ok(isSecurePacket(inits[5]!.packet));
    assert.deepEqual(nextRecord.packet.sessionId, inits[5]!.packet.sessionId);
    assert.deepEqual(await bPipe.open(nextRecord), req("p-after"));
    aPipe.reset();
    bPipe.reset();

    // 3. Renewing a credential past initial expiresAt must not cause 1ms expiry timer spin.
    const aSpin = new SecurePeer("a");
    const bSpin = new SecurePeer("b");
    const shortExpiry = Date.now() + 25;
    const spinClaims: PeerCredential = {
        grantId: "g-spin",
        initiatorHost: "a",
        targetHost: "b",
        initiatorKey: await aSpin.publicKey(),
        targetKey: await bSpin.publicKey(),
        allowedPorts: ["artifact"],
        expiresAt: shortExpiry,
    };
    await aSpin.install(issue(spinClaims));
    await bSpin.install(issue(spinClaims));
    const spinInit = await aSpin.seal(req("spin-1"));
    await bSpin.open(spinInit);
    const longExpiry = Date.now() + 60_000;
    await aSpin.install(issue({ ...spinClaims, expiresAt: longExpiry }));
    await bSpin.install(issue({ ...spinClaims, expiresAt: longExpiry }));
    const origSetTimeout = globalThis.setTimeout;
    let shortTimers = 0;
    globalThis.setTimeout = ((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
    ) => {
        if (typeof delay === "number" && delay <= 5) shortTimers++;
        return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;
    try {
        await new Promise((r) => origSetTimeout(r, 60));
    } finally {
        globalThis.setTimeout = origSetTimeout;
    }
    assert.equal(
        shortTimers,
        0,
        `Expected no 1ms expiry timer spin after renewal, saw ${shortTimers}`,
    );
    aSpin.reset();
    bSpin.reset();
});
