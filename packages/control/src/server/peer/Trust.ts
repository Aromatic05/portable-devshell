import { generateKeyPairSync, sign } from "node:crypto";
import {
    CREDENTIAL_HEADER,
    toBase64Url,
    type PeerCredential,
    type SignedPeerCredential,
} from "@portable-devshell/shared";

/** The authority signs public identity bindings; it never receives private node keys. */
export class PeerTrustAuthority {
    readonly #key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    readonly publicKey: string;

    constructor() {
        const key = this.#key.publicKey.export({ format: "jwk" });
        this.publicKey = toBase64Url(
            Buffer.concat([
                Buffer.of(4),
                Buffer.from(key.x!, "base64url"),
                Buffer.from(key.y!, "base64url"),
            ]),
        );
    }

    issue(claims: PeerCredential): SignedPeerCredential {
        const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
        const message = CREDENTIAL_HEADER + "." + payload;
        const signature = sign("sha256", Buffer.from(message), {
            key: this.#key.privateKey,
            dsaEncoding: "ieee-p1363",
        });
        return {
            authorityKey: this.publicKey,
            credential: message + "." + signature.toString("base64url"),
        };
    }
}
