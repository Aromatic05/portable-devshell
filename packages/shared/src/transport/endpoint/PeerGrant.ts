import type { Host, PortName } from "./Address.js";

export const PEER_CONTROL_PORT: PortName = "peer";
export const PEER_AUTH_PORT: PortName = "transport";
export const PEER_AUTH_METHOD = "transport.peer.auth";
export const PEER_PING_METHOD = "transport.peer.ping";

const PEER_AUTH_DOMAIN = "devshell-peer-auth-v1";
const MIN_SESSION_SECRET_BYTES = 16;

export type PeerRouteState =
    | "idle"
    | "signaling"
    | "connecting"
    | "verifying"
    | "active"
    | "fallback"
    | "revoked";

export interface PeerScope {
    readonly grantId: string;
    readonly peerHost: Host;
    readonly allowedPorts: readonly PortName[];
    readonly expiresAt: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PeerGrant {
    readonly grantId: string;
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly allowedPorts: readonly PortName[];
    readonly expiresAt: number;
    readonly sessionSecret: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PeerLinkStatus {
    readonly peerHost: Host;
    readonly state: PeerRouteState;
    readonly mode: "direct" | "relay";
    readonly grantId?: string;
    readonly rttMs?: number;
    readonly reason?: string;
}

export function isPeerScopeExpired(
    scope: PeerScope,
    now: number = Date.now(),
): boolean {
    return !Number.isFinite(scope.expiresAt) || now >= scope.expiresAt;
}

export function isPeerPortAllowed(scope: PeerScope, port: PortName): boolean {
    return scope.allowedPorts.includes(port);
}

export function peerScopeFromGrant(
    grant: PeerGrant,
    localHost: Host,
): PeerScope {
    if (grant.initiatorHost === grant.targetHost) {
        throw new Error(
            `Peer grant ${grant.grantId} cannot connect host ${grant.initiatorHost} to itself.`,
        );
    }
    if (fromBase64Url(grant.sessionSecret).byteLength < MIN_SESSION_SECRET_BYTES) {
        throw new Error(
            `Peer grant ${grant.grantId} sessionSecret must be at least ${MIN_SESSION_SECRET_BYTES} bytes.`,
        );
    }
    const peerHost =
        localHost === grant.initiatorHost
            ? grant.targetHost
            : localHost === grant.targetHost
              ? grant.initiatorHost
              : undefined;
    if (peerHost === undefined) {
        throw new Error(
            `Peer grant ${grant.grantId} does not match local host ${localHost}.`,
        );
    }
    return {
        grantId: grant.grantId,
        peerHost,
        allowedPorts: [...grant.allowedPorts],
        expiresAt: grant.expiresAt,
        ...(grant.metadata === undefined ? {} : { metadata: grant.metadata }),
    };
}

export function generatePeerNonce(): string {
    const cryptoObj = globalThis.crypto;
    if (
        cryptoObj === undefined ||
        typeof cryptoObj.getRandomValues !== "function"
    ) {
        throw new Error(
            "A cryptographically secure random source is required to generate peer nonces.",
        );
    }
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    return toBase64Url(bytes);
}

export async function computePeerAuthProof(input: {
    readonly sessionSecret: string;
    readonly grantId: string;
    readonly role: "initiator" | "target";
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly initiatorNonce: string;
    readonly targetNonce: string;
}): Promise<string> {
    const keyBytes = fromBase64Url(input.sessionSecret);
    if (keyBytes.byteLength < MIN_SESSION_SECRET_BYTES) {
        throw new Error(
            `Peer sessionSecret must be at least ${MIN_SESSION_SECRET_BYTES} bytes.`,
        );
    }
    const message = new TextEncoder().encode(
        [
            PEER_AUTH_DOMAIN,
            input.grantId,
            input.role,
            input.initiatorHost,
            input.targetHost,
            input.initiatorNonce,
            input.targetNonce,
        ].join("\n"),
    );
    const mac = await hmacSha256(keyBytes, message);
    return toBase64Url(mac);
}

export async function verifyPeerAuthProof(
    expectedProof: string,
    input: Parameters<typeof computePeerAuthProof>[0],
): Promise<boolean> {
    const actual = await computePeerAuthProof(input);
    return constantTimeEqualUtf8(expectedProof, actual);
}

export function constantTimeEqualUtf8(left: string, right: string): boolean {
    const encoder = new TextEncoder();
    const a = encoder.encode(left);
    const b = encoder.encode(right);
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a[i]! ^ b[i]!;
    }
    return diff === 0;
}

export function toBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]!);
    }
    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

export function fromBase64Url(value: string): Uint8Array {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded =
        normalized.length % 4 === 0
            ? normalized
            : normalized + "=".repeat(4 - (normalized.length % 4));
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function hmacSha256(
    key: Uint8Array,
    message: Uint8Array,
): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (subtle !== undefined) {
        const keyBuffer = new ArrayBuffer(key.byteLength);
        new Uint8Array(keyBuffer).set(key);
        const msgBuffer = new ArrayBuffer(message.byteLength);
        new Uint8Array(msgBuffer).set(message);
        const cryptoKey = await subtle.importKey(
            "raw",
            keyBuffer,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
        );
        const sig = await subtle.sign("HMAC", cryptoKey, msgBuffer);
        return new Uint8Array(sig);
    }
    return hmacSha256Fallback(key, message);
}

// Pure-TS RFC 2104 HMAC-SHA256 fallback for non-secure browser contexts where
// crypto.subtle is unavailable.
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(data: Uint8Array): Uint8Array {
    const bitLen = data.length * 8;
    const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(data);
    buf[data.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    const w = new Uint32Array(64);
    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = view.getUint32(offset + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 =
                rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
            const s1 =
                rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
            w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
        }
        let a = h0,
            b = h1,
            c = h2,
            d = h3,
            e = h4,
            f = h5,
            g = h6,
            h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, h0, false);
    outView.setUint32(4, h1, false);
    outView.setUint32(8, h2, false);
    outView.setUint32(12, h3, false);
    outView.setUint32(16, h4, false);
    outView.setUint32(20, h5, false);
    outView.setUint32(24, h6, false);
    outView.setUint32(28, h7, false);
    return out;
}

function rotr(x: number, n: number): number {
    return (x >>> n) | (x << (32 - n));
}

function hmacSha256Fallback(key: Uint8Array, message: Uint8Array): Uint8Array {
    const blockSize = 64;
    const normalized = key.length > blockSize ? sha256Fallback(key) : key;
    const keyBlock = new Uint8Array(blockSize);
    keyBlock.set(normalized);

    const oKeyPad = new Uint8Array(blockSize + 32);
    const iKeyPad = new Uint8Array(blockSize + message.length);
    for (let i = 0; i < blockSize; i++) {
        oKeyPad[i] = keyBlock[i]! ^ 0x5c;
        iKeyPad[i] = keyBlock[i]! ^ 0x36;
    }
    iKeyPad.set(message, blockSize);
    const inner = sha256Fallback(iKeyPad);
    oKeyPad.set(inner, blockSize);
    return sha256Fallback(oKeyPad);
}
