import { Aes128Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import {
    decodeSecurePayload, encodeSecurePayload, isSecurePacket,
    type Envelope, type SecurePacket,
} from "../envelope/Wire.js";
import { fromBase64Url, toBase64Url } from "./PeerGrant.js";
import type { Host, PortName } from "./Address.js";

export const SECURE_PORT = "secure";
export const CREDENTIAL_HEADER = toBase64Url(
    new TextEncoder().encode('{"alg":"ES256","typ":"devshell-peer-v1"}'),
);
const INFO = new TextEncoder().encode("devshell-secure-envelope-v1");
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const REPLAY_WINDOW = 1024;
const suite = new CipherSuite({
    kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm(),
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
    if (![c.grantId, c.initiatorHost, c.targetHost, c.initiatorKey, c.targetKey]
        .every((v) => typeof v === "string" && v.length > 0) ||
        c.initiatorHost === c.targetHost ||
        [c.initiatorHost, c.targetHost].includes("*") ||
        !Array.isArray(c.allowedPorts) || c.allowedPorts.length === 0 ||
        !c.allowedPorts.every((v) => typeof v === "string" && v.length > 0 &&
            v !== "peer" && v !== SECURE_PORT) ||
        !Number.isSafeInteger(c.expiresAt) || c.expiresAt <= Date.now() ||
        (c.metadata !== undefined && (typeof c.metadata !== "object" ||
            c.metadata === null || Array.isArray(c.metadata))))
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
    const key = await crypto.subtle.importKey("raw", decodeKey(authorityKey, 65),
        { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
        decodeKey(signature, 64), new TextEncoder().encode(header + "." + payload));
    if (!valid) throw new Error("Invalid peer credential signature.");
    return claims(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(payload))));
}

function aad(source: Host, dest: Host): Uint8Array {
    // Length-prefixing is unnecessary: JSON escapes delimiters in the two strings.
    return new TextEncoder().encode(JSON.stringify([source, dest]));
}

function endpoints(c: PeerCredential, local: Host): { localKey: string; peerKey: string; peerHost: Host } {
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

function packetInfo(envelope: Envelope): {
    key?: string; initial: boolean; final: boolean; request: boolean; packet: Record<string, unknown>;
} {
    const packet = envelope.packet as Record<string, unknown>;
    if (!packet || (packet.protocol !== "rpc" && packet.protocol !== "stream" && packet.protocol !== "event"))
        throw new Error("Unsupported secure application packet.");
    if (packet.protocol === "event")
        return { initial: true, final: true, request: false, packet };
    const rpc = packet.protocol === "rpc";
    if (!(rpc ? ["request", "reply", "error", "cancel"] : ["open", "data", "fin", "close", "cancel"]).includes(packet.type as string))
        throw new Error("Unsupported secure packet kind.");
    const initial = rpc ? packet.type === "request" : packet.type === "open";
    if (typeof packet.id !== "string" || packet.id.length === 0)
        throw new Error("Secure packet id is missing.");
    const addresses = [envelope.source, envelope.dest].sort((a, b) =>
        a.host < b.host ? -1 : a.host > b.host ? 1 : 0);
    return {
        key: JSON.stringify([addresses.map(a => [a.host, a.port]), packet.protocol, packet.id]),
        initial, request: initial,
        final: rpc ? packet.type === "reply" || packet.type === "error" || packet.type === "cancel"
            : packet.type === "close" || packet.type === "cancel",
        packet,
    };
}

function permitsInitial(c: PeerCredential, e: Envelope, packet: Record<string, unknown>): boolean {
    if (e.source.host !== c.initiatorHost || e.dest.host !== c.targetHost ||
        !c.allowedPorts.includes(e.dest.port)) return false;
    const scope = c.metadata?.terminalScope as Record<string, unknown> | undefined;
    if (scope === undefined) return true;
    if (scope === null || typeof scope !== "object" || typeof scope.terminalId !== "string" ||
        !Number.isSafeInteger(scope.generation) || !Number.isSafeInteger(scope.seqOffset) ||
        typeof scope.allowTakeover !== "boolean") return false;
    const message = packet.message as Record<string, unknown> | undefined;
    return e.dest.port === "terminal" && packet.protocol === "stream" &&
        packet.type === "open" && packet.name === "attach" &&
        message?.terminalId === scope.terminalId && message?.generation === scope.generation &&
        message?.seqOffset === scope.seqOffset &&
        (message?.takeover !== true || scope.allowTakeover === true);
}

interface CredentialState {
    claims: PeerCredential;
    token: string;
    readonly peerKey: CryptoKey;
    sequence: number;
    highest: number;
    readonly received: Set<number>;
}

/** Local cryptographic identity. The Control authority only receives public keys. */
export class SecurePeer {
    readonly #host: Host;
    readonly #identity = suite.kem.generateKeyPair();
    #tail = Promise.resolve();
    #authority?: string;
    readonly #credentials = new Map<string, CredentialState>();
    readonly #tokens = new Map<string, CredentialState>();
    readonly #conversations = new Map<string, Conversation>();
    readonly #revoked = new Map<string, number>();
    #expiryTimer?: ReturnType<typeof setTimeout>;
    #deadline = Infinity;

    constructor(host: Host) { this.#host = host; }

    async publicKey(): Promise<string> {
        return toBase64Url(new Uint8Array(await suite.kem.serializePublicKey((await this.#identity).publicKey)));
    }

    #run<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#tail.then(operation);
        this.#tail = result.then(() => undefined, () => undefined);
        return result;
    }

    install(input: SignedPeerCredential, replaceAuthority = false): Promise<PeerCredential> {
        return this.#run(async () => {
            const c = await verifyCredential(input.credential, input.authorityKey);
            if (endpoints(c, this.#host).localKey !== await this.publicKey())
                throw new Error("Credential belongs to a different local key.");
            if (this.#authority !== undefined && this.#authority !== input.authorityKey) {
                if (!replaceAuthority) throw new Error("Peer trust authority changed.");
                // This switch is only authorized by the caller's authenticated
                // management session, never by a forwarded secure packet.
                this.reset();
            }
            this.#authority = input.authorityKey;
            await this.#state(input.credential, c);
            return c;
        });
    }

    revoke(grantId: string, expiresAt?: number): void {
        // The issuer supplies the maximum signed lease lifetime even when a
        // revocation races the initial credential installation.
        const deadline = Math.max(this.#revoked.get(grantId) ?? 0,
            this.#credentials.get(grantId)?.claims.expiresAt ?? 0,
            expiresAt ?? (this.#credentials.has(grantId) ? 0 : Infinity));
        this.#revoked.set(grantId, deadline);
        this.#prune();
    }

    reset(): void {
        clearTimeout(this.#expiryTimer);
        this.#deadline = Infinity;
        for (const conversation of this.#conversations.values()) conversation.invalidate?.();
        this.#conversations.clear();
        this.#credentials.clear();
        this.#tokens.clear();
        this.#revoked.clear();
        this.#authority = undefined;
    }

    #scheduleExpiry(): void {
        let deadline = Infinity;
        for (const state of this.#credentials.values())
            deadline = Math.min(deadline, state.claims.expiresAt);
        for (const expiry of this.#revoked.values())
            deadline = Math.min(deadline, expiry);
        if (deadline === this.#deadline) return;
        clearTimeout(this.#expiryTimer);
        this.#deadline = deadline;
        if (deadline !== Infinity) {
            this.#expiryTimer = setTimeout(() => {
                this.#deadline = Infinity;
                this.#prune();
            }, Math.max(1, Math.min(0x7fffffff, deadline - Date.now())));
            this.#expiryTimer.unref?.();
        }
    }

    #prune(): void {
        const now = Date.now();
        for (const [id, expiry] of this.#revoked)
            if (expiry <= now) this.#revoked.delete(id);
        for (const [id, state] of this.#credentials) {
            if (state.claims.expiresAt <= now || this.#revoked.has(id)) {
                this.#tokens.delete(state.token);
                this.#credentials.delete(id);
            }
        }
        for (const [key, conversation] of this.#conversations) {
            if (!this.#credentials.has(conversation.grantId)) {
                this.#conversations.delete(key);
                conversation.invalidate?.();
            }
        }
        this.#scheduleExpiry();
    }

    async #state(token: string, verified?: PeerCredential): Promise<CredentialState> {
        this.#prune();
        const cached = this.#tokens.get(token);
        if (cached) return cached;
        if (!this.#authority) throw new Error("No trusted peer authority.");
        const c = verified ?? await verifyCredential(token, this.#authority);
        const { localKey, peerKey } = endpoints(c, this.#host);
        if (localKey !== await this.publicKey() || this.#revoked.has(c.grantId))
            throw new Error("Peer credential is not valid for this identity.");
        const existing = this.#credentials.get(c.grantId);
        if (existing) {
            // A lease renewal may only extend the same immutable capability.
            if (JSON.stringify({ ...c, expiresAt: 0 }) !==
                JSON.stringify({ ...existing.claims, expiresAt: 0 }))
                throw new Error("Peer credential scope changed during renewal.");
            if (c.expiresAt > existing.claims.expiresAt) {
                this.#tokens.delete(existing.token);
                existing.claims = c;
                existing.token = token;
                this.#tokens.set(token, existing);
                this.#scheduleExpiry();
            }
            return existing;
        }
        const key = await suite.kem.deserializePublicKey(decodeKey(peerKey, 32));
        const state = { claims: c, token, peerKey: key, sequence: 0, highest: 0, received: new Set<number>() };
        this.#credentials.set(c.grantId, state);
        this.#tokens.set(token, state);
        this.#scheduleExpiry();
        return state;
    }

    #check(envelope: Envelope, state: CredentialState, invalidate?: (envelope: Envelope) => void): void {
        const c = state.claims;
        const info = packetInfo(envelope);
        if (c.expiresAt <= Date.now() || this.#revoked.has(c.grantId))
            throw new Error("Peer credential expired or revoked.");
        const { peerHost } = endpoints(c, this.#host);
        if (!(envelope.source.host === this.#host && envelope.dest.host === peerHost) &&
            !(envelope.dest.host === this.#host && envelope.source.host === peerHost))
            throw new Error("Peer credential address mismatch.");
        if (info.initial) {
            if (!permitsInitial(c, envelope, info.packet) || (info.key && this.#conversations.has(info.key)))
                throw new Error("Peer operation is not authorized.");
            if (info.key) {
                const outgoing = envelope.source.host === this.#host;
                const id = info.packet.id as string;
                const error = { code: "transport.credentialInvalidated", message: "Peer authorization expired or was revoked.", retryable: false };
                const packet = info.packet.protocol === "stream"
                    ? { protocol: "stream", type: "cancel", id, error }
                    : outgoing ? { protocol: "rpc", type: "error", id, error }
                    : { protocol: "rpc", type: "cancel", id };
                this.#conversations.set(info.key, {
                    grantId: c.grantId, origin: envelope.source.host,
                    invalidate: invalidate && (() => invalidate({
                        source: outgoing ? envelope.dest : envelope.source,
                        dest: outgoing ? envelope.source : envelope.dest,
                        packet,
                    })),
                });
            }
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
        if (info.final && info.key) this.#conversations.delete(info.key);
    }

    seal(envelope: Envelope, invalidate?: (envelope: Envelope) => void): Promise<Envelope> {
        return this.#run(() => this.#seal(envelope, invalidate));
    }

    async #seal(envelope: Envelope, invalidate?: (envelope: Envelope) => void): Promise<Envelope> {
        if (envelope.source.host !== this.#host) throw new Error("Invalid local sender.");
        this.#prune();
        const info = packetInfo(envelope);
        const state = info.initial
            ? [...this.#credentials.values()].find(state => permitsInitial(state.claims, envelope, info.packet))
            : info.key ? this.#credentials.get(this.#conversations.get(info.key)?.grantId ?? "") : undefined;
        if (!state) throw new Error("No authorized peer credential.");
        const token = state.token;
        if (state.sequence >= Number.MAX_SAFE_INTEGER) throw new Error("Peer sequence exhausted.");
        const sequence = ++state.sequence;
        const result = await suite.seal({
            recipientPublicKey: state.peerKey, senderKey: await this.#identity, info: INFO,
        }, encodeSecurePayload(token, sequence, envelope), aad(envelope.source.host, envelope.dest.host));
        this.#check(envelope, state, invalidate);
        return {
            source: { host: envelope.source.host, port: SECURE_PORT },
            dest: { host: envelope.dest.host, port: SECURE_PORT },
            packet: {
                protocol: "secure", senderKey: fromBase64Url(await this.publicKey()),
                encapsulatedKey: new Uint8Array(result.enc), ciphertext: new Uint8Array(result.ct), hops: 8,
            } satisfies SecurePacket,
        };
    }

    open(outer: Envelope, invalidate?: (envelope: Envelope) => void): Promise<Envelope> {
        return this.#run(() => this.#open(outer, invalidate));
    }

    async #open(outer: Envelope, invalidate?: (envelope: Envelope) => void): Promise<Envelope> {
        if (outer.dest.host !== this.#host || outer.source.port !== SECURE_PORT ||
            outer.dest.port !== SECURE_PORT || !isSecurePacket(outer.packet))
            throw new Error("Secure packet is not addressed here.");
        const packet = outer.packet;
        const sender = await suite.kem.deserializePublicKey(packet.senderKey);
        const plaintext = await suite.open({
            recipientKey: await this.#identity, senderPublicKey: sender, enc: packet.encapsulatedKey,
            info: INFO,
        }, packet.ciphertext, aad(outer.source.host, outer.dest.host));
        const { credential: token, sequence, envelope } = decodeSecurePayload(new Uint8Array(plaintext));
        const state = await this.#state(token);
        const { peerHost, peerKey } = endpoints(state.claims, this.#host);
        if (peerHost !== outer.source.host || peerKey !== toBase64Url(packet.senderKey) ||
            envelope.source.host !== outer.source.host || envelope.dest.host !== this.#host)
            throw new Error("Secure sender identity mismatch.");
        if (sequence <= 0 || sequence <= state.highest - REPLAY_WINDOW || state.received.has(sequence))
            throw new Error("Replayed secure packet.");
        this.#check(envelope, state, invalidate);
        state.highest = Math.max(state.highest, sequence);
        state.received.add(sequence);
        for (const seen of state.received)
            if (seen <= state.highest - REPLAY_WINDOW) state.received.delete(seen);
        return envelope;
    }
}
