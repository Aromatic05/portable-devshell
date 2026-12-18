import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import {
    decodeSecureInitPayload,
    decodeSecureRecordPayload,
    encodeSecureInitPayload,
    encodeSecureRecordPayload,
    isSecurePacket,
    type Envelope,
    type SecurePacket,
} from "../envelope/Wire.js";
import { fromBase64Url, toBase64Url } from "./PeerGrant.js";
import type { Host, PortName } from "./Address.js";

export const SECURE_PORT = "secure";
export const CREDENTIAL_HEADER = toBase64Url(
    new TextEncoder().encode('{"alg":"ES256","typ":"devshell-peer-v1"}'),
);
const encoder = new TextEncoder();
const SESSION_INFO_DOMAIN = "devshell-secure-session-v1";
const INIT_AAD_DOMAIN = "devshell-secure-init-v1";
const RECORD_AAD_DOMAIN = "devshell-secure-record-v1";
const EXPORT_S2R_KEY = encoder.encode("devshell-session-s2r-key-v1");
const EXPORT_S2R_IV = encoder.encode("devshell-session-s2r-iv-v1");
const EXPORT_R2S_KEY = encoder.encode("devshell-session-r2s-key-v1");
const EXPORT_R2S_IV = encoder.encode("devshell-session-r2s-iv-v1");
const SESSION_ID_BYTES = 16;
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const REPLAY_WINDOW = 1024;
const MAX_SESSION_PACKETS = 1 << 24;
const MAX_SESSIONS_PER_GRANT = 32;
const MAX_PENDING_SESSIONS = 32;
const MAX_SEEN_SESSIONS = 4096;
const MAX_INITS_PER_GRANT = 256;
const DEFAULT_RENEWAL_RETRY_MS = 2_000;
const suite = new CipherSuite({
    kem: new DhkemX25519HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Aes256Gcm(),
});

export interface PeerCredential {
    readonly grantId: string;
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly initiatorKey: string;
    readonly targetKey: string;
    readonly allowedPorts: readonly PortName[];
    readonly expiresAt: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SignedPeerCredential {
    readonly authorityKey: string;
    readonly credential: string;
}

export interface SecurePeerOptions {
    readonly maxSessionPackets?: number;
    readonly maxSeenSessions?: number;
    readonly maxInitsPerGrant?: number;
    readonly renewalRetryMs?: number;
}

function decodeKey(value: string, length: number): Uint8Array<ArrayBuffer> {
    const bytes = Uint8Array.from(fromBase64Url(value));
    if (bytes.length !== length || toBase64Url(bytes) !== value)
        throw new Error("Invalid credential key.");
    return bytes;
}

function claims(value: unknown): PeerCredential {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new Error("Invalid peer credential.");
    const c = value as PeerCredential;
    if (
        ![c.grantId, c.initiatorHost, c.targetHost, c.initiatorKey, c.targetKey].every(
            (v) => typeof v === "string" && v.length > 0,
        ) ||
        c.initiatorHost === c.targetHost ||
        [c.initiatorHost, c.targetHost].includes("*") ||
        !Array.isArray(c.allowedPorts) ||
        c.allowedPorts.length === 0 ||
        !c.allowedPorts.every(
            (v) => typeof v === "string" && v.length > 0 && v !== "peer" && v !== SECURE_PORT,
        ) ||
        !Number.isSafeInteger(c.expiresAt) ||
        c.expiresAt <= Date.now() ||
        (c.metadata !== undefined &&
            (typeof c.metadata !== "object" || c.metadata === null || Array.isArray(c.metadata)))
    )
        throw new Error("Invalid or expired peer credential.");
    decodeKey(c.initiatorKey, 32);
    decodeKey(c.targetKey, 32);
    return c;
}

async function verifyCredential(token: string, authorityKey: string): Promise<PeerCredential> {
    if (token.length > MAX_CREDENTIAL_BYTES) throw new Error("Peer credential too large.");
    const [header, payload, signature, ...rest] = token.split(".");
    if (header !== CREDENTIAL_HEADER || !payload || !signature || rest.length !== 0)
        throw new Error("Invalid peer credential format.");
    const key = await crypto.subtle.importKey(
        "raw",
        decodeKey(authorityKey, 65),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
    );
    const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        decodeKey(signature, 64),
        encoder.encode(header + "." + payload),
    );
    if (!valid) throw new Error("Invalid peer credential signature.");
    return claims(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(payload))),
    );
}

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();
}

function taggedContext(
    domain: string,
    source: Host,
    dest: Host,
    sessionId: Uint8Array,
): Uint8Array<ArrayBuffer> {
    // Explicit big-endian u32 length-prefixed binary encoding avoids any
    // cross-language JSON canonicalization dependence in AAD / HPKE info.
    const d = encoder.encode(domain);
    const s = encoder.encode(source);
    const t = encoder.encode(dest);
    const out = new Uint8Array(
        12 + d.byteLength + s.byteLength + t.byteLength + sessionId.byteLength,
    );
    const view = new DataView(out.buffer);
    let offset = 0;
    for (const part of [d, s, t]) {
        view.setUint32(offset, part.byteLength, false);
        offset += 4;
        out.set(part, offset);
        offset += part.byteLength;
    }
    out.set(sessionId, offset);
    return out;
}

function recordAad(prefix: Uint8Array, sequence: number): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(prefix.byteLength + 8);
    out.set(prefix, 0);
    const offset = prefix.byteLength;
    const hi = Math.floor(sequence / 0x1_0000_0000);
    const lo = sequence >>> 0;
    out[offset] = (hi >>> 24) & 0xff;
    out[offset + 1] = (hi >>> 16) & 0xff;
    out[offset + 2] = (hi >>> 8) & 0xff;
    out[offset + 3] = hi & 0xff;
    out[offset + 4] = (lo >>> 24) & 0xff;
    out[offset + 5] = (lo >>> 16) & 0xff;
    out[offset + 6] = (lo >>> 8) & 0xff;
    out[offset + 7] = lo & 0xff;
    return out;
}

function computeNonce(baseIv: Uint8Array, sequence: number): Uint8Array<ArrayBuffer> {
    const nonce = new Uint8Array(12);
    nonce.set(baseIv, 0);
    const hi = Math.floor(sequence / 0x1_0000_0000);
    const lo = sequence >>> 0;
    nonce[4]! ^= (hi >>> 24) & 0xff;
    nonce[5]! ^= (hi >>> 16) & 0xff;
    nonce[6]! ^= (hi >>> 8) & 0xff;
    nonce[7]! ^= hi & 0xff;
    nonce[8]! ^= (lo >>> 24) & 0xff;
    nonce[9]! ^= (lo >>> 16) & 0xff;
    nonce[10]! ^= (lo >>> 8) & 0xff;
    nonce[11]! ^= lo & 0xff;
    return nonce;
}

class ReplayWindow {
    #highest = 0;
    readonly #bits = new Uint32Array(REPLAY_WINDOW / 32);

    allows(sequence: number): boolean {
        if (sequence <= 0 || sequence > MAX_SESSION_PACKETS) return false;
        if (sequence > this.#highest) return true;
        if (this.#highest - sequence >= REPLAY_WINDOW) return false;
        const index = sequence & (REPLAY_WINDOW - 1);
        return (this.#bits[index >>> 5]! & (1 << (index & 31))) === 0;
    }

    accept(sequence: number): void {
        if (sequence > this.#highest) {
            const delta = sequence - this.#highest;
            if (delta >= REPLAY_WINDOW) {
                this.#bits.fill(0);
            } else {
                for (let s = this.#highest + 1; s <= sequence; s++) {
                    const index = s & (REPLAY_WINDOW - 1);
                    this.#bits[index >>> 5]! &= ~(1 << (index & 31));
                }
            }
            this.#highest = sequence;
        }
        const index = sequence & (REPLAY_WINDOW - 1);
        this.#bits[index >>> 5]! |= 1 << (index & 31);
    }
}

function endpoints(
    c: PeerCredential,
    local: Host,
): { localKey: string; peerKey: string; peerHost: Host } {
    if (c.initiatorHost === local)
        return { localKey: c.initiatorKey, peerKey: c.targetKey, peerHost: c.targetHost };
    if (c.targetHost === local)
        return { localKey: c.targetKey, peerKey: c.initiatorKey, peerHost: c.initiatorHost };
    throw new Error("Credential is not addressed to this endpoint.");
}

interface Conversation {
    readonly grantId: string;
    readonly origin: Host;
    readonly invalidate?: () => void;
}

interface PacketInfo {
    readonly key?: string;
    readonly initial: boolean;
    readonly final: boolean;
    readonly request: boolean;
    readonly packet: Record<string, unknown>;
}

function packetInfo(envelope: Envelope): PacketInfo {
    const packet = envelope.packet as Record<string, unknown>;
    if (
        !packet ||
        (packet.protocol !== "rpc" && packet.protocol !== "stream" && packet.protocol !== "event")
    )
        throw new Error("Unsupported secure application packet.");
    if (packet.protocol === "event") return { initial: true, final: true, request: false, packet };
    const rpc = packet.protocol === "rpc";
    if (
        !(
            rpc
                ? ["request", "reply", "error", "cancel"]
                : ["open", "data", "fin", "close", "cancel"]
        ).includes(packet.type as string)
    )
        throw new Error("Unsupported secure packet kind.");
    const initial = rpc ? packet.type === "request" : packet.type === "open";
    if (typeof packet.id !== "string" || packet.id.length === 0)
        throw new Error("Secure packet id is missing.");
    const addresses = [envelope.source, envelope.dest].sort((a, b) =>
        a.host < b.host ? -1 : a.host > b.host ? 1 : 0,
    );
    return {
        key: JSON.stringify([addresses.map((a) => [a.host, a.port]), packet.protocol, packet.id]),
        initial,
        request: initial,
        final: rpc
            ? packet.type === "reply" || packet.type === "error" || packet.type === "cancel"
            : packet.type === "close" || packet.type === "cancel",
        packet,
    };
}

function permitsInitial(c: PeerCredential, e: Envelope, packet: Record<string, unknown>): boolean {
    if (
        e.source.host !== c.initiatorHost ||
        e.dest.host !== c.targetHost ||
        !c.allowedPorts.includes(e.dest.port)
    )
        return false;
    const scope = c.metadata?.terminalScope as Record<string, unknown> | undefined;
    if (scope === undefined) return true;
    if (
        scope === null ||
        typeof scope !== "object" ||
        typeof scope.terminalId !== "string" ||
        !Number.isSafeInteger(scope.generation) ||
        !Number.isSafeInteger(scope.seqOffset) ||
        typeof scope.allowTakeover !== "boolean"
    )
        return false;
    const message = packet.message as Record<string, unknown> | undefined;
    return (
        e.dest.port === "terminal" &&
        packet.protocol === "stream" &&
        packet.type === "open" &&
        packet.name === "attach" &&
        message?.terminalId === scope.terminalId &&
        message?.generation === scope.generation &&
        message?.seqOffset === scope.seqOffset &&
        (message?.takeover !== true || scope.allowTakeover === true)
    );
}

interface SessionState {
    readonly id: Uint8Array;
    readonly idKey: string;
    readonly grantId: string;
    readonly peerHost: Host;
    readonly createdSeq: number;
    readonly sendKey: CryptoKey;
    readonly sendIv: Uint8Array;
    readonly recvKey: CryptoKey;
    readonly recvIv: Uint8Array;
    readonly sendAadPrefix: Uint8Array;
    readonly recvAadPrefix: Uint8Array;
    confirmed: boolean;
    sentToken: string;
    tokenRetryAt: number;
    sendSeq: number;
    readonly replay: ReplayWindow;
}

interface SeenSessionEntry {
    readonly grantId: string;
    readonly expiresAt: number;
}

interface CredentialState {
    claims: PeerCredential;
    previousExpiresAt: number;
    token: string;
    readonly peerKey: CryptoKey;
    activeSession?: string;
    readonly confirmedSessions: string[];
    readonly pendingSessions: string[];
}

async function deriveSessionKeys(
    ctx: { export(context: ArrayBufferView, length: number): Promise<ArrayBuffer> },
    creator: boolean,
): Promise<{ sendKey: CryptoKey; sendIv: Uint8Array; recvKey: CryptoKey; recvIv: Uint8Array }> {
    const [s2rKeyRaw, s2rIvRaw, r2sKeyRaw, r2sIvRaw] = await Promise.all([
        ctx.export(EXPORT_S2R_KEY, 32),
        ctx.export(EXPORT_S2R_IV, 12),
        ctx.export(EXPORT_R2S_KEY, 32),
        ctx.export(EXPORT_R2S_IV, 12),
    ]);
    try {
        const [sendKey, recvKey] = await Promise.all([
            crypto.subtle.importKey(
                "raw",
                creator ? s2rKeyRaw : r2sKeyRaw,
                { name: "AES-GCM" },
                false,
                ["encrypt"],
            ),
            crypto.subtle.importKey(
                "raw",
                creator ? r2sKeyRaw : s2rKeyRaw,
                { name: "AES-GCM" },
                false,
                ["decrypt"],
            ),
        ]);
        return {
            sendKey,
            sendIv: new Uint8Array(creator ? s2rIvRaw : r2sIvRaw),
            recvKey,
            recvIv: new Uint8Array(creator ? r2sIvRaw : s2rIvRaw),
        };
    } finally {
        new Uint8Array(s2rKeyRaw).fill(0);
        new Uint8Array(r2sKeyRaw).fill(0);
    }
}

function zeroizeSession(session: SessionState): void {
    session.sendIv.fill(0);
    session.recvIv.fill(0);
}

/**
 * Local cryptographic identity. Uses RFC 9180 HPKE Auth to establish a
 * bidirectional session once per grant (and on rekey) and AES-256-GCM with
 * explicit sequence numbers for steady-state data envelopes.
 */
export class SecurePeer {
    readonly #host: Host;
    readonly #maxSessionPackets: number;
    readonly #maxSeenSessions: number;
    readonly #maxInitsPerGrant: number;
    readonly #renewalRetryMs: number;
    readonly #identity = suite.kem.generateKeyPair();
    #publicKeyBytesPromise?: Promise<Uint8Array>;
    #publicKeyBase64Promise?: Promise<string>;
    #tail = Promise.resolve();
    #epoch = 0;
    #inFlight = false;
    #needsReset = false;
    #needsPrune = false;
    #nextSessionSeq = 0;
    #authority?: string;
    readonly #credentials = new Map<string, CredentialState>();
    readonly #tokens = new Map<string, CredentialState>();
    readonly #sessions = new Map<string, SessionState>();
    readonly #seenSessions = new Map<string, SeenSessionEntry>();
    readonly #conversations = new Map<string, Conversation>();
    readonly #revoked = new Map<string, number>();
    #expiryTimer?: ReturnType<typeof setTimeout>;
    #deadline = Infinity;

    constructor(host: Host, options?: SecurePeerOptions) {
        this.#host = host;
        const limit = options?.maxSessionPackets ?? MAX_SESSION_PACKETS;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SESSION_PACKETS)
            throw new Error("Invalid maxSessionPackets.");
        const maxSeen = options?.maxSeenSessions ?? MAX_SEEN_SESSIONS;
        if (!Number.isSafeInteger(maxSeen) || maxSeen < 1 || maxSeen > MAX_SEEN_SESSIONS)
            throw new Error("Invalid maxSeenSessions.");
        const maxInits = options?.maxInitsPerGrant ?? MAX_INITS_PER_GRANT;
        if (!Number.isSafeInteger(maxInits) || maxInits < 1 || maxInits > MAX_INITS_PER_GRANT)
            throw new Error("Invalid maxInitsPerGrant.");
        const retryMs = options?.renewalRetryMs ?? DEFAULT_RENEWAL_RETRY_MS;
        if (!Number.isSafeInteger(retryMs) || retryMs < 0)
            throw new Error("Invalid renewalRetryMs.");
        this.#maxSessionPackets = limit;
        this.#maxSeenSessions = maxSeen;
        this.#maxInitsPerGrant = maxInits;
        this.#renewalRetryMs = retryMs;
    }

    #publicKeyBytes(): Promise<Uint8Array> {
        return (this.#publicKeyBytesPromise ??= this.#identity
            .then((pair) => suite.kem.serializePublicKey(pair.publicKey))
            .then((raw) => new Uint8Array(raw)));
    }

    publicKey(): Promise<string> {
        return (this.#publicKeyBase64Promise ??= this.#publicKeyBytes().then(toBase64Url));
    }

    #flushDeferredLifecycle(): void {
        if (this.#needsReset) {
            this.#needsReset = false;
            this.#needsPrune = false;
            this.#resetSync();
        } else if (this.#needsPrune) {
            this.#needsPrune = false;
            this.#prune();
        }
    }

    #run<T>(operation: () => Promise<T>, callEpoch: number): Promise<T> {
        const result = this.#tail.then(async () => {
            this.#flushDeferredLifecycle();
            if (callEpoch !== this.#epoch) throw new Error("SecurePeer was reset.");
            this.#inFlight = true;
            try {
                return await operation();
            } finally {
                this.#inFlight = false;
                this.#flushDeferredLifecycle();
            }
        });
        this.#tail = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    #assertLive(epoch: number, state?: CredentialState): void {
        if (this.#epoch !== epoch || this.#needsReset) throw new Error("SecurePeer was reset.");
        if (
            state !== undefined &&
            (this.#revoked.has(state.claims.grantId) ||
                state.claims.expiresAt <= Date.now() ||
                this.#credentials.get(state.claims.grantId) !== state)
        ) {
            throw new Error("Peer credential expired or revoked.");
        }
    }

    install(input: SignedPeerCredential, replaceAuthority = false): Promise<PeerCredential> {
        const epoch = this.#epoch;
        return this.#run(async () => {
            const c = await verifyCredential(input.credential, input.authorityKey);
            const localPubKey = await this.publicKey();
            this.#assertLive(epoch);
            if (endpoints(c, this.#host).localKey !== localPubKey)
                throw new Error("Credential belongs to a different local key.");
            if (this.#authority !== undefined && this.#authority !== input.authorityKey) {
                if (!replaceAuthority) throw new Error("Peer trust authority changed.");
                // This switch is only authorized by the caller's authenticated
                // management session, never by a forwarded secure packet.
                this.#resetSync();
            }
            this.#authority = input.authorityKey;
            await this.#state(input.credential, epoch, c);
            return c;
        }, epoch);
    }

    revoke(grantId: string, expiresAt?: number): void {
        // The issuer supplies the maximum signed lease lifetime even when a
        // revocation races the initial credential installation.
        const deadline = Math.max(
            this.#revoked.get(grantId) ?? 0,
            this.#credentials.get(grantId)?.claims.expiresAt ?? 0,
            expiresAt ?? (this.#credentials.has(grantId) ? 0 : Infinity),
        );
        this.#revoked.set(grantId, deadline);
        if (this.#inFlight) {
            this.#needsPrune = true;
        } else {
            this.#prune();
        }
    }

    reset(): void {
        this.#epoch++;
        clearTimeout(this.#expiryTimer);
        this.#deadline = Infinity;
        if (this.#inFlight) {
            this.#needsReset = true;
        } else {
            this.#needsReset = false;
            this.#needsPrune = false;
            this.#resetSync();
        }
    }

    #resetSync(): void {
        clearTimeout(this.#expiryTimer);
        this.#deadline = Infinity;
        for (const conversation of this.#conversations.values()) conversation.invalidate?.();
        this.#conversations.clear();
        for (const session of this.#sessions.values()) zeroizeSession(session);
        this.#sessions.clear();
        this.#seenSessions.clear();
        this.#credentials.clear();
        this.#tokens.clear();
        this.#revoked.clear();
        this.#authority = undefined;
    }

    #scheduleExpiry(): void {
        let deadline = Infinity;
        for (const state of this.#credentials.values())
            deadline = Math.min(deadline, state.claims.expiresAt);
        for (const expiry of this.#revoked.values()) deadline = Math.min(deadline, expiry);
        // Active sessions remain bounded by their owning credential's expiresAt.
        // Scheduling a renewed session's stale initial seenSessions timestamp
        // would pin the timer to 1ms until the session ends.
        for (const [idKey, entry] of this.#seenSessions)
            if (!this.#sessions.has(idKey)) deadline = Math.min(deadline, entry.expiresAt);
        if (deadline === this.#deadline) return;
        clearTimeout(this.#expiryTimer);
        this.#deadline = deadline;
        if (deadline !== Infinity) {
            this.#expiryTimer = setTimeout(
                () => {
                    this.#deadline = Infinity;
                    if (this.#inFlight) {
                        this.#needsPrune = true;
                    } else {
                        this.#prune();
                    }
                },
                Math.max(1, Math.min(0x7fffffff, deadline - Date.now())),
            );
            this.#expiryTimer.unref?.();
        }
    }

    #removeSession(idKey: string): void {
        const session = this.#sessions.get(idKey);
        if (session) {
            zeroizeSession(session);
            this.#sessions.delete(idKey);
        }
        const seen = this.#seenSessions.get(idKey);
        if (seen && seen.expiresAt <= Date.now()) this.#seenSessions.delete(idKey);
    }

    #grantSeenCount(grantId: string): number {
        let count = 0;
        for (const entry of this.#seenSessions.values()) {
            if (entry.grantId === grantId) count++;
        }
        return count;
    }

    #prune(): void {
        const now = Date.now();
        for (const [id, expiry] of this.#revoked) if (expiry <= now) this.#revoked.delete(id);
        for (const [id, state] of this.#credentials) {
            if (state.claims.expiresAt <= now || this.#revoked.has(id)) {
                this.#tokens.delete(state.token);
                for (const idKey of state.confirmedSessions) this.#removeSession(idKey);
                for (const idKey of state.pendingSessions) this.#removeSession(idKey);
                this.#credentials.delete(id);
            }
        }
        for (const [idKey, entry] of this.#seenSessions)
            if (entry.expiresAt <= now && !this.#sessions.has(idKey))
                this.#seenSessions.delete(idKey);
        for (const [key, conversation] of this.#conversations) {
            if (!this.#credentials.has(conversation.grantId)) {
                this.#conversations.delete(key);
                conversation.invalidate?.();
            }
        }
        this.#scheduleExpiry();
    }

    #registerPendingSession(state: CredentialState, session: SessionState): void {
        this.#sessions.set(session.idKey, session);
        state.pendingSessions.push(session.idKey);
        while (state.pendingSessions.length > MAX_PENDING_SESSIONS) {
            const evicted = state.pendingSessions.shift()!;
            this.#removeSession(evicted);
        }
        this.#scheduleExpiry();
    }

    #confirmSession(state: CredentialState, session: SessionState, seenExpiresAt?: number): void {
        session.confirmed = true;
        this.#sessions.set(session.idKey, session);
        if (seenExpiresAt !== undefined) {
            const prior = this.#seenSessions.get(session.idKey);
            this.#seenSessions.set(session.idKey, {
                grantId: state.claims.grantId,
                expiresAt: Math.max(prior?.expiresAt ?? 0, seenExpiresAt),
            });
        }
        const pendingIndex = state.pendingSessions.indexOf(session.idKey);
        if (pendingIndex >= 0) state.pendingSessions.splice(pendingIndex, 1);
        if (!state.confirmedSessions.includes(session.idKey)) {
            state.confirmedSessions.push(session.idKey);
            while (state.confirmedSessions.length > MAX_SESSIONS_PER_GRANT) {
                const evicted = state.confirmedSessions.shift()!;
                this.#removeSession(evicted);
                if (state.activeSession === evicted) state.activeSession = undefined;
            }
        }
        const currentActive = state.activeSession
            ? this.#sessions.get(state.activeSession)
            : undefined;
        if (!currentActive || session.createdSeq >= currentActive.createdSeq) {
            state.activeSession = session.idKey;
        }
        this.#scheduleExpiry();
    }

    async #state(
        token: string,
        epoch: number,
        verified?: PeerCredential,
        options?: { readonly skipPrune?: boolean; readonly expectedGrantId?: string },
    ): Promise<{ state: CredentialState; tokenExpiresAt: number }> {
        if (!options?.skipPrune) this.#prune();
        const cached = this.#tokens.get(token);
        if (cached) {
            if (
                options?.expectedGrantId !== undefined &&
                cached.claims.grantId !== options.expectedGrantId
            )
                throw new Error("Secure session credential mismatch.");
            return { state: cached, tokenExpiresAt: cached.claims.expiresAt };
        }
        if (!this.#authority) throw new Error("No trusted peer authority.");
        const c = verified ?? (await verifyCredential(token, this.#authority));
        const localPubKey = await this.publicKey();
        this.#assertLive(epoch);
        if (options?.expectedGrantId !== undefined && c.grantId !== options.expectedGrantId)
            throw new Error("Secure session credential mismatch.");
        const { localKey, peerKey } = endpoints(c, this.#host);
        if (localKey !== localPubKey || this.#revoked.has(c.grantId) || c.expiresAt <= Date.now())
            throw new Error("Peer credential is not valid for this identity.");
        const existing = this.#credentials.get(c.grantId);
        if (existing) {
            // A lease renewal may only extend the same immutable capability.
            if (
                JSON.stringify({ ...c, expiresAt: 0 }) !==
                JSON.stringify({ ...existing.claims, expiresAt: 0 })
            )
                throw new Error("Peer credential scope changed during renewal.");
            if (c.expiresAt > existing.claims.expiresAt) {
                existing.previousExpiresAt = Math.max(
                    existing.previousExpiresAt,
                    existing.claims.expiresAt,
                );
                this.#tokens.delete(existing.token);
                existing.claims = c;
                existing.token = token;
                this.#tokens.set(token, existing);
                this.#scheduleExpiry();
            }
            return { state: existing, tokenExpiresAt: c.expiresAt };
        }
        const key = await suite.kem.deserializePublicKey(decodeKey(peerKey, 32));
        this.#assertLive(epoch);
        if (this.#revoked.has(c.grantId) || c.expiresAt <= Date.now())
            throw new Error("Peer credential is not valid for this identity.");
        const state: CredentialState = {
            claims: c,
            previousExpiresAt: 0,
            token,
            peerKey: key,
            confirmedSessions: [],
            pendingSessions: [],
        };
        this.#credentials.set(c.grantId, state);
        this.#tokens.set(token, state);
        this.#scheduleExpiry();
        return { state, tokenExpiresAt: c.expiresAt };
    }

    #validate(envelope: Envelope, state: CredentialState, info: PacketInfo): void {
        const c = state.claims;
        if (c.expiresAt <= Date.now() || this.#revoked.has(c.grantId))
            throw new Error("Peer credential expired or revoked.");
        const { peerHost } = endpoints(c, this.#host);
        if (
            !(envelope.source.host === this.#host && envelope.dest.host === peerHost) &&
            !(envelope.dest.host === this.#host && envelope.source.host === peerHost)
        )
            throw new Error("Peer credential address mismatch.");
        if (info.initial) {
            if (
                !permitsInitial(c, envelope, info.packet) ||
                (info.key && this.#conversations.has(info.key))
            )
                throw new Error("Peer operation is not authorized.");
            return;
        }
        const existing = info.key && this.#conversations.get(info.key);
        if (!existing || existing.grantId !== c.grantId)
            throw new Error("Peer packet has no matching authorized operation.");
        if (info.packet.protocol === "rpc") {
            const cancel = info.packet.type === "cancel";
            if ((envelope.source.host === existing.origin) !== cancel)
                throw new Error("Invalid RPC direction.");
        }
    }

    #commit(
        envelope: Envelope,
        state: CredentialState,
        info: PacketInfo,
        invalidate?: (envelope: Envelope) => void,
    ): void {
        const c = state.claims;
        if (info.initial) {
            if (info.key) {
                const outgoing = envelope.source.host === this.#host;
                const id = info.packet.id as string;
                const error = {
                    code: "transport.credentialInvalidated",
                    message: "Peer authorization expired or was revoked.",
                    retryable: false,
                };
                const packet =
                    info.packet.protocol === "stream"
                        ? { protocol: "stream", type: "cancel", id, error }
                        : outgoing
                          ? { protocol: "rpc", type: "error", id, error }
                          : { protocol: "rpc", type: "cancel", id };
                this.#conversations.set(info.key, {
                    grantId: c.grantId,
                    origin: envelope.source.host,
                    invalidate:
                        invalidate &&
                        (() =>
                            invalidate({
                                source: outgoing ? envelope.dest : envelope.source,
                                dest: outgoing ? envelope.source : envelope.dest,
                                packet,
                            })),
                });
            }
            return;
        }
        if (info.final && info.key) this.#conversations.delete(info.key);
    }

    seal(envelope: Envelope, invalidate?: (envelope: Envelope) => void): Promise<Envelope> {
        const epoch = this.#epoch;
        return this.#run(() => this.#seal(envelope, epoch, invalidate), epoch);
    }

    async #seal(
        envelope: Envelope,
        epoch: number,
        invalidate?: (envelope: Envelope) => void,
    ): Promise<Envelope> {
        if (envelope.source.host !== this.#host) throw new Error("Invalid local sender.");
        this.#prune();
        const info = packetInfo(envelope);
        const state = info.initial
            ? [...this.#credentials.values()].find((s) =>
                  permitsInitial(s.claims, envelope, info.packet),
              )
            : info.key
              ? this.#credentials.get(this.#conversations.get(info.key)?.grantId ?? "")
              : undefined;
        if (!state) throw new Error("No authorized peer credential.");
        this.#validate(envelope, state, info);

        const active = state.activeSession ? this.#sessions.get(state.activeSession) : undefined;
        if (active && active.confirmed && active.sendSeq < this.#maxSessionPackets) {
            const now = Date.now();
            const sequence = active.sendSeq + 1;
            const shouldAttachToken =
                active.sentToken !== state.token ||
                (active.tokenRetryAt > 0 && now >= active.tokenRetryAt);
            const renewedToken = shouldAttachToken ? state.token : undefined;
            const plaintext = asBufferSource(encodeSecureRecordPayload(envelope, renewedToken));
            const ciphertext = new Uint8Array(
                await crypto.subtle.encrypt(
                    {
                        name: "AES-GCM",
                        iv: computeNonce(active.sendIv, sequence),
                        additionalData: recordAad(active.sendAadPrefix, sequence),
                    },
                    active.sendKey,
                    plaintext,
                ),
            );
            this.#assertLive(epoch, state);
            active.sendSeq = sequence;
            if (renewedToken !== undefined) {
                active.sentToken = renewedToken;
                active.tokenRetryAt = this.#renewalRetryMs > 0 ? now + this.#renewalRetryMs : 0;
            }
            this.#commit(envelope, state, info, invalidate);
            return {
                source: { host: envelope.source.host, port: SECURE_PORT },
                dest: { host: envelope.dest.host, port: SECURE_PORT },
                packet: {
                    protocol: "secure",
                    kind: "record",
                    sessionId: active.id.slice(),
                    sequence,
                    ciphertext,
                    hops: 8,
                } satisfies SecurePacket,
            };
        }

        const sessionId = new Uint8Array(SESSION_ID_BYTES);
        crypto.getRandomValues(sessionId);
        const ctx = await suite.createSenderContext({
            recipientPublicKey: state.peerKey,
            senderKey: await this.#identity,
            info: taggedContext(
                SESSION_INFO_DOMAIN,
                envelope.source.host,
                envelope.dest.host,
                sessionId,
            ),
        });
        const ciphertext = new Uint8Array(
            await ctx.seal(
                Uint8Array.from(encodeSecureInitPayload(state.token, envelope)),
                taggedContext(INIT_AAD_DOMAIN, envelope.source.host, envelope.dest.host, sessionId),
            ),
        );
        const keys = await deriveSessionKeys(ctx, true);
        const senderKey = Uint8Array.from(await this.#publicKeyBytes());
        this.#assertLive(epoch, state);
        const idKey = toBase64Url(sessionId);
        const session: SessionState = {
            id: sessionId,
            idKey,
            grantId: state.claims.grantId,
            peerHost: envelope.dest.host,
            createdSeq: ++this.#nextSessionSeq,
            ...keys,
            sendAadPrefix: taggedContext(
                RECORD_AAD_DOMAIN,
                envelope.source.host,
                envelope.dest.host,
                sessionId,
            ),
            recvAadPrefix: taggedContext(
                RECORD_AAD_DOMAIN,
                envelope.dest.host,
                envelope.source.host,
                sessionId,
            ),
            confirmed: false,
            sentToken: state.token,
            tokenRetryAt: 0,
            sendSeq: 0,
            replay: new ReplayWindow(),
        };
        this.#registerPendingSession(state, session);
        this.#commit(envelope, state, info, invalidate);
        return {
            source: { host: envelope.source.host, port: SECURE_PORT },
            dest: { host: envelope.dest.host, port: SECURE_PORT },
            packet: {
                protocol: "secure",
                kind: "init",
                sessionId: Uint8Array.from(sessionId),
                senderKey,
                encapsulatedKey: new Uint8Array(ctx.enc),
                ciphertext,
                hops: 8,
            } satisfies SecurePacket,
        };
    }

    /**
     * Emits an authenticated empty-envelope `SecureRecord` to confirm a newly
     * opened `SecureInit` session immediately, allowing unidirectional streams
     * to transition into symmetric `Record` mode within 1 RTT.
     */
    sealAck(sessionId: Uint8Array): Promise<Envelope | undefined> {
        const epoch = this.#epoch;
        return this.#run(async () => {
            if (sessionId.byteLength !== SESSION_ID_BYTES) return undefined;
            this.#prune();
            const session = this.#sessions.get(toBase64Url(sessionId));
            if (!session || !session.confirmed || session.sendSeq >= this.#maxSessionPackets)
                return undefined;
            const state = this.#credentials.get(session.grantId);
            if (
                !state ||
                state.claims.expiresAt <= Date.now() ||
                this.#revoked.has(session.grantId)
            )
                return undefined;
            const sequence = session.sendSeq + 1;
            const plaintext = asBufferSource(encodeSecureRecordPayload(undefined));
            const ciphertext = new Uint8Array(
                await crypto.subtle.encrypt(
                    {
                        name: "AES-GCM",
                        iv: computeNonce(session.sendIv, sequence),
                        additionalData: recordAad(session.sendAadPrefix, sequence),
                    },
                    session.sendKey,
                    plaintext,
                ),
            );
            if (
                this.#epoch !== epoch ||
                this.#needsReset ||
                this.#revoked.has(session.grantId) ||
                state.claims.expiresAt <= Date.now() ||
                this.#credentials.get(session.grantId) !== state
            ) {
                return undefined;
            }
            session.sendSeq = sequence;
            return {
                source: { host: this.#host, port: SECURE_PORT },
                dest: { host: session.peerHost, port: SECURE_PORT },
                packet: {
                    protocol: "secure",
                    kind: "record",
                    sessionId: session.id.slice(),
                    sequence,
                    ciphertext,
                    hops: 8,
                } satisfies SecurePacket,
            };
        }, epoch);
    }

    /**
     * Cleans up an unconfirmed `Init` session or resets renewal retry state
     * when transport transmission fails after `seal()`.
     */
    rollbackSend(outer: Envelope, inner?: Envelope): Promise<void> {
        const epoch = this.#epoch;
        return this.#run(async () => {
            if (
                !isSecurePacket(outer.packet) ||
                outer.packet.sessionId.byteLength !== SESSION_ID_BYTES
            )
                return;
            const idKey = toBase64Url(outer.packet.sessionId);
            const session = this.#sessions.get(idKey);
            if (session) {
                if (outer.packet.kind === "init" && !session.confirmed && session.sendSeq === 0) {
                    const state = this.#credentials.get(session.grantId);
                    if (state) {
                        const idx = state.pendingSessions.indexOf(idKey);
                        if (idx >= 0) state.pendingSessions.splice(idx, 1);
                    }
                    this.#removeSession(idKey);
                    this.#scheduleExpiry();
                } else if (outer.packet.kind === "record" && session.tokenRetryAt > 0) {
                    session.tokenRetryAt = 1;
                }
            }
            if (inner !== undefined) {
                try {
                    const info = packetInfo(inner);
                    if (info.initial && info.key) this.#conversations.delete(info.key);
                } catch {
                    // Ignore malformed inner envelope on rollback.
                }
            }
        }, epoch).catch(() => undefined);
    }

    open(
        outer: Envelope,
        invalidate?: (envelope: Envelope) => void,
    ): Promise<Envelope | undefined> {
        const epoch = this.#epoch;
        return this.#run(() => this.#open(outer, epoch, invalidate), epoch);
    }

    async #open(
        outer: Envelope,
        epoch: number,
        invalidate?: (envelope: Envelope) => void,
    ): Promise<Envelope | undefined> {
        if (
            outer.dest.host !== this.#host ||
            outer.source.port !== SECURE_PORT ||
            outer.dest.port !== SECURE_PORT ||
            !isSecurePacket(outer.packet)
        )
            throw new Error("Secure packet is not addressed here.");
        this.#prune();
        const packet = outer.packet;
        if (packet.sessionId.byteLength !== SESSION_ID_BYTES)
            throw new Error("Invalid secure session id.");
        const idKey = toBase64Url(packet.sessionId);

        if (packet.kind === "record") {
            const session = this.#sessions.get(idKey);
            if (!session || session.peerHost !== outer.source.host)
                throw new Error("Unknown secure session.");
            const state = this.#credentials.get(session.grantId);
            const now = Date.now();
            if (!state || state.claims.expiresAt <= now || this.#revoked.has(session.grantId))
                throw new Error("Peer credential expired or revoked.");
            if (!session.replay.allows(packet.sequence)) throw new Error("Replayed secure packet.");
            const plaintext = new Uint8Array(
                await crypto.subtle.decrypt(
                    {
                        name: "AES-GCM",
                        iv: computeNonce(session.recvIv, packet.sequence),
                        additionalData: recordAad(session.recvAadPrefix, packet.sequence),
                    },
                    session.recvKey,
                    asBufferSource(packet.ciphertext),
                ),
            );
            this.#assertLive(epoch);
            if (
                this.#revoked.has(session.grantId) ||
                this.#credentials.get(session.grantId) !== state
            )
                throw new Error("Peer credential expired or revoked.");
            const { envelope, credential: renewedToken } = decodeSecureRecordPayload(plaintext);
            if (renewedToken !== undefined) {
                const { state: updated } = await this.#state(renewedToken, epoch, undefined, {
                    skipPrune: true,
                    expectedGrantId: session.grantId,
                });
                if (updated.claims.grantId !== session.grantId)
                    throw new Error("Secure session credential mismatch.");
                if (renewedToken === state.token) {
                    session.sentToken = renewedToken;
                    session.tokenRetryAt = 0;
                }
            } else if (
                session.tokenRetryAt > 0 &&
                state.previousExpiresAt > 0 &&
                now > state.previousExpiresAt
            ) {
                // Peer accepted our traffic after the prior lease expired, proving it holds the renewed lease.
                session.tokenRetryAt = 0;
            }
            this.#assertLive(epoch, state);
            if (envelope === undefined) {
                // Authenticated empty-envelope Session Ack: confirms receipt of
                // our SecureInit without delivering an application packet.
                session.replay.accept(packet.sequence);
                if (!session.confirmed) this.#confirmSession(state, session);
                return undefined;
            }
            if (envelope.source.host !== outer.source.host || envelope.dest.host !== this.#host)
                throw new Error("Secure envelope address mismatch.");
            const info = packetInfo(envelope);
            this.#validate(envelope, state, info);
            session.replay.accept(packet.sequence);
            if (!session.confirmed) this.#confirmSession(state, session);
            this.#commit(envelope, state, info, invalidate);
            return envelope;
        }

        if (packet.senderKey.byteLength !== 32 || packet.encapsulatedKey.byteLength !== 32)
            throw new Error("Invalid secure init key.");
        if (this.#seenSessions.has(idKey) || this.#sessions.has(idKey))
            throw new Error("Replayed secure packet.");
        if (this.#seenSessions.size >= this.#maxSeenSessions)
            throw new Error("Too many active secure sessions.");
        const sender = await suite.kem.deserializePublicKey(Uint8Array.from(packet.senderKey));
        const ctx = await suite.createRecipientContext({
            recipientKey: await this.#identity,
            senderPublicKey: sender,
            enc: Uint8Array.from(packet.encapsulatedKey),
            info: taggedContext(
                SESSION_INFO_DOMAIN,
                outer.source.host,
                outer.dest.host,
                packet.sessionId,
            ),
        });
        const plaintext = await ctx.open(
            Uint8Array.from(packet.ciphertext),
            taggedContext(INIT_AAD_DOMAIN, outer.source.host, outer.dest.host, packet.sessionId),
        );
        this.#assertLive(epoch);
        const { credential: token, envelope } = decodeSecureInitPayload(new Uint8Array(plaintext));
        const { state, tokenExpiresAt } = await this.#state(token, epoch);
        if (this.#grantSeenCount(state.claims.grantId) >= this.#maxInitsPerGrant)
            throw new Error("Too many secure sessions for grant.");
        const { peerHost, peerKey } = endpoints(state.claims, this.#host);
        if (
            peerHost !== outer.source.host ||
            peerKey !== toBase64Url(packet.senderKey) ||
            envelope.source.host !== outer.source.host ||
            envelope.dest.host !== this.#host
        )
            throw new Error("Secure sender identity mismatch.");
        const info = packetInfo(envelope);
        this.#validate(envelope, state, info);
        const keys = await deriveSessionKeys(ctx, false);
        this.#assertLive(epoch, state);
        const session: SessionState = {
            id: Uint8Array.from(packet.sessionId),
            idKey,
            grantId: state.claims.grantId,
            peerHost: outer.source.host,
            createdSeq: ++this.#nextSessionSeq,
            ...keys,
            sendAadPrefix: taggedContext(
                RECORD_AAD_DOMAIN,
                this.#host,
                outer.source.host,
                packet.sessionId,
            ),
            recvAadPrefix: taggedContext(
                RECORD_AAD_DOMAIN,
                outer.source.host,
                this.#host,
                packet.sessionId,
            ),
            confirmed: true,
            sentToken: token,
            tokenRetryAt: 0,
            sendSeq: 0,
            replay: new ReplayWindow(),
        };
        this.#confirmSession(state, session, tokenExpiresAt);
        this.#commit(envelope, state, info, invalidate);
        return envelope;
    }
}
