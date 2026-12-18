import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { CREDENTIAL_HEADER, type Endpoint, type PeerCredential } from "../../../../src/index.js";

/** Synthetic test-only authority for memory endpoint routing fixtures. */
export async function authorizeEndpoints(
    a: Endpoint,
    b: Endpoint,
    allowedPorts: readonly string[],
    ttlMs = 60_000,
) {
    const key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = key.publicKey.export({ format: "jwk" });
    const authorityKey = Buffer.concat([
        Buffer.of(4),
        Buffer.from(jwk.x!, "base64url"),
        Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    const claims: PeerCredential = {
        grantId: randomUUID(),
        initiatorHost: a.host,
        targetHost: b.host,
        initiatorKey: await a.securePublicKey(),
        targetKey: await b.securePublicKey(),
        allowedPorts,
        expiresAt: Date.now() + ttlMs,
    };
    const signed =
        CREDENTIAL_HEADER + "." + Buffer.from(JSON.stringify(claims)).toString("base64url");
    const credential =
        signed +
        "." +
        sign("sha256", Buffer.from(signed), {
            key: key.privateKey,
            dsaEncoding: "ieee-p1363",
        }).toString("base64url");
    const issued = { authorityKey, credential };
    await a.installPeerCredential(issued);
    await b.installPeerCredential(issued);
    return claims;
}
