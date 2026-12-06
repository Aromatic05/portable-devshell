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

/** Authenticated physical neighbour; business privileges live in PeerCredential. */
export interface PeerScope {
    readonly grantId: string;
    readonly peerHost: Host;
    readonly expiresAt: number;
}

/**
 * Control-issued physical link admission token used for mutual HMAC-SHA256
 * handshake (`transport.peer.auth`). `allowedPorts` records policy-admission
 * intent for signaling and audit; business-plane port and resource enforcement
 * lives exclusively in signed `PeerCredential` leases (`SecurePeer`).
 */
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
        expiresAt: grant.expiresAt,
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

interface PeerAuthInput {
    readonly sessionSecret: string;
    readonly grantId: string;
    readonly role: "initiator" | "target";
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly initiatorNonce: string;
    readonly targetNonce: string;
}

async function peerAuth(input: PeerAuthInput) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("Peer authentication requires WebCrypto.");
    const bytes = Uint8Array.from(fromBase64Url(input.sessionSecret));
    if (bytes.byteLength < MIN_SESSION_SECRET_BYTES) {
        throw new Error(
            `Peer sessionSecret must be at least ${MIN_SESSION_SECRET_BYTES} bytes.`,
        );
    }
    const key = await subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" },
        false, ["sign", "verify"]);
    const message = new TextEncoder().encode([
        PEER_AUTH_DOMAIN, input.grantId, input.role, input.initiatorHost,
        input.targetHost, input.initiatorNonce, input.targetNonce,
    ].join("\n"));
    return { subtle, key, message };
}

export async function computePeerAuthProof(input: PeerAuthInput): Promise<string> {
    const { subtle, key, message } = await peerAuth(input);
    return toBase64Url(new Uint8Array(await subtle.sign("HMAC", key, message)));
}

export async function verifyPeerAuthProof(
    expectedProof: string, input: PeerAuthInput,
): Promise<boolean> {
    const { subtle, key, message } = await peerAuth(input);
    let signature: Uint8Array<ArrayBuffer>;
    try { signature = Uint8Array.from(fromBase64Url(expectedProof)); }
    catch { return false; }
    return toBase64Url(signature) === expectedProof &&
        await subtle.verify("HMAC", key, signature, message);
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
