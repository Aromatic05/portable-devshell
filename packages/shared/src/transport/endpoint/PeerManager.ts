import { EnvelopeCodec, type Envelope } from "../envelope/Codec.js";
import { FrameProtocol } from "../frame/Protocol.js";
import { FrameStreamChannel } from "../frame/Stream.js";
import { Rpc } from "../packet/Rpc.js";
import { createTransportId, type Host, type PortName } from "./Address.js";
import type { Channel } from "./channel/Channel.js";
import type { Endpoint } from "./Endpoint.js";
import {
    computePeerAuthProof,
    generatePeerNonce,
    isPeerScopeExpired,
    PEER_AUTH_METHOD,
    PEER_AUTH_PORT,
    PEER_PING_METHOD,
    peerScopeFromGrant,
    verifyPeerAuthProof,
    type PeerGrant,
    type PeerLinkStatus,
    type PeerRouteState,
} from "./PeerGrant.js";

const ENVELOPE_SERVICE = "envelope";
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_PING_INTERVAL_MS = 15_000;
const DEFAULT_PING_TIMEOUT_MS = 4_000;
const DEFAULT_COOLDOWN_BASE_MS = 30_000;
const DEFAULT_COOLDOWN_MAX_MS = 300_000;
const DEFAULT_SHORT_LIVED_THRESHOLD_MS = 30_000;

export interface PeerDialSession {
    readonly offerSdp: string;
    completeAnswer(answerSdp: string, signal?: AbortSignal): Promise<Channel>;
    abort(reason?: Error): void;
}

export interface PeerAcceptSession {
    readonly answerSdp: string;
    waitOpen(signal?: AbortSignal): Promise<Channel>;
    abort(reason?: Error): void;
}

export interface PeerDirectDialer {
    createOffer(options?: {
        readonly stunServers?: readonly string[];
        readonly signal?: AbortSignal;
    }): Promise<PeerDialSession>;
    acceptOffer?(
        offerSdp: string,
        options?: {
            readonly stunServers?: readonly string[];
            readonly signal?: AbortSignal;
        },
    ): Promise<PeerAcceptSession>;
}

export interface PeerOfferExchangeInput {
    readonly targetHost: Host;
    readonly allowedPorts: readonly PortName[];
    readonly offerSdp: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PeerOfferExchangeResult {
    readonly grant: PeerGrant;
    readonly answerSdp: string;
}

export interface PeerSignaler {
    exchangeOffer(
        input: PeerOfferExchangeInput,
        signal?: AbortSignal,
    ): Promise<PeerOfferExchangeResult>;
}

export interface PeerLinkPolicyOptions {
    readonly connectTimeoutMs?: number;
    readonly pingIntervalMs?: number;
    readonly pingTimeoutMs?: number;
    readonly cooldownBaseMs?: number;
    readonly cooldownMaxMs?: number;
    readonly shortLivedThresholdMs?: number;
    readonly now?: () => number;
}

export interface PeerLinkManagerOptions extends PeerLinkPolicyOptions {
    readonly endpoint: Endpoint;
    readonly dialer?: PeerDirectDialer;
    readonly signaler?: PeerSignaler;
}

export interface EnsurePeerOptions {
    readonly allowedPorts: readonly PortName[];
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly stunServers?: readonly string[];
    readonly force?: boolean;
    readonly signal?: AbortSignal;
}

interface ActivePeerEntry {
    readonly host: Host;
    readonly grant: PeerGrant;
    readonly codec: EnvelopeCodec;
    readonly channel: Channel;
    readonly detach: () => void;
    readonly establishedAt: number;
    readonly rttMs: number;
    pingTimer?: ReturnType<typeof setInterval>;
    expiryTimer?: ReturnType<typeof setTimeout>;
}

interface CooldownEntry {
    failures: number;
    until: number;
}

type StatusListener = (status: PeerLinkStatus) => void;

export class PeerLinkManager {
    readonly #endpoint: Endpoint;
    readonly #dialer?: PeerDirectDialer;
    readonly #signaler?: PeerSignaler;
    readonly #connectTimeoutMs: number;
    readonly #pingIntervalMs: number;
    readonly #pingTimeoutMs: number;
    readonly #cooldownBaseMs: number;
    readonly #cooldownMaxMs: number;
    readonly #shortLivedThresholdMs: number;
    readonly #now: () => number;

    readonly #active = new Map<Host, ActivePeerEntry>();
    readonly #inflight = new Map<Host, Promise<PeerLinkStatus>>();
    readonly #inflightAbort = new Map<Host, AbortController>();
    readonly #pendingIncoming = new Map<
        string,
        { readonly host: Host; readonly controller: AbortController }
    >();
    readonly #revokedGrants = new Set<string>();
    readonly #cooldowns = new Map<Host, CooldownEntry>();
    readonly #statuses = new Map<Host, PeerLinkStatus>();
    readonly #listeners = new Map<Host, Set<StatusListener>>();
    readonly #globalListeners = new Set<StatusListener>();
    readonly #pingRpc: Rpc;
    #closed = false;

    constructor(options: PeerLinkManagerOptions) {
        this.#endpoint = options.endpoint;
        this.#dialer = options.dialer;
        this.#signaler = options.signaler;
        this.#connectTimeoutMs =
            options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.#pingIntervalMs =
            options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
        this.#pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
        this.#cooldownBaseMs =
            options.cooldownBaseMs ?? DEFAULT_COOLDOWN_BASE_MS;
        this.#cooldownMaxMs = options.cooldownMaxMs ?? DEFAULT_COOLDOWN_MAX_MS;
        this.#shortLivedThresholdMs =
            options.shortLivedThresholdMs ?? DEFAULT_SHORT_LIVED_THRESHOLD_MS;
        this.#now = options.now ?? (() => Date.now());

        this.#pingRpc = new Rpc(this.#endpoint.bind(PEER_AUTH_PORT));
        this.#pingRpc.handle(PEER_PING_METHOD, () => ({
            pong: true,
            ts: this.#now(),
        }));
    }

    status(peerHost: Host): PeerLinkStatus {
        return (
            this.#statuses.get(peerHost) ?? {
                peerHost,
                state: "idle",
                mode: this.#endpoint.hasPeer(peerHost) ? "direct" : "relay",
            }
        );
    }

    inCooldown(peerHost: Host): boolean {
        const entry = this.#cooldowns.get(peerHost);
        return entry !== undefined && this.#now() < entry.until;
    }

    resetCooldown(peerHost: Host): void {
        this.#cooldowns.delete(peerHost);
    }

    onStatusChange(
        listenerOrHost: StatusListener | Host,
        maybeListener?: StatusListener,
    ): () => void {
        if (typeof listenerOrHost === "function") {
            this.#globalListeners.add(listenerOrHost);
            return () => this.#globalListeners.delete(listenerOrHost);
        }
        const listener = maybeListener!;
        let set = this.#listeners.get(listenerOrHost);
        if (set === undefined) {
            set = new Set();
            this.#listeners.set(listenerOrHost, set);
        }
        set.add(listener);
        return () => {
            set!.delete(listener);
            if (set!.size === 0) this.#listeners.delete(listenerOrHost);
        };
    }

    /**
     * Initiates or reuses a verified direct Peer Route to `targetHost`.
     * Never throws for transient network failures; returns `fallback` status so
     * callers continue seamlessly over the Control Gateway.
     */
    async ensurePeer(
        targetHost: Host,
        options: EnsurePeerOptions,
    ): Promise<PeerLinkStatus> {
        if (this.#closed) {
            return this.#setStatus(targetHost, "fallback", "PeerLinkManager is closed.");
        }
        const active = this.#active.get(targetHost);
        if (
            active !== undefined &&
            !isPeerScopeExpired(
                peerScopeFromGrant(active.grant, this.#endpoint.host),
                this.#now(),
            ) &&
            options.allowedPorts.every((port) =>
                active.grant.allowedPorts.includes(port),
            )
        ) {
            return this.status(targetHost);
        }
        if (!options.force && this.inCooldown(targetHost)) {
            return this.#setStatus(
                targetHost,
                "fallback",
                "Direct peer upgrade is in cooldown.",
            );
        }
        const existing = this.#inflight.get(targetHost);
        if (existing !== undefined) return await existing;

        const attempt = this.#runOutgoingUpgrade(targetHost, options).finally(() => {
            if (this.#inflight.get(targetHost) === attempt) {
                this.#inflight.delete(targetHost);
            }
        });
        this.#inflight.set(targetHost, attempt);
        return await attempt;
    }

    /**
     * Accepts an incoming WebRTC offer orchestrated by Control for `grant`.
     * Returns the Answer SDP immediately; the DataChannel handshake and route
     * promotion finish asynchronously in the background.
     */
    async handleIncomingOffer(
        grant: PeerGrant,
        offerSdp: string,
        options?: { readonly stunServers?: readonly string[] },
    ): Promise<{ readonly answerSdp: string }> {
        if (this.#closed) {
            throw new Error("PeerLinkManager is closed.");
        }
        if (this.#revokedGrants.has(grant.grantId)) {
            throw new Error(`Peer grant ${grant.grantId} was already revoked.`);
        }
        if (this.#dialer?.acceptOffer === undefined) {
            throw new Error("Peer dialer does not support accepting incoming offers.");
        }
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        if (isPeerScopeExpired(scope, this.#now())) {
            throw new Error(`Peer grant ${grant.grantId} is expired.`);
        }
        this.#setStatus(scope.peerHost, "signaling", undefined, grant.grantId);
        const session = await this.#dialer.acceptOffer(offerSdp, {
            stunServers: options?.stunServers,
        });
        void this.#completeIncomingSession(grant, session).catch(() => undefined);
        return { answerSdp: session.answerSdp };
    }

    /**
     * Authenticates and promotes an already-established raw direct `Channel`
     * (used by tests and custom transports).
     */
    async attachVerifiedChannel(
        grant: PeerGrant,
        channel: Channel,
        role: "opener" | "acceptor",
        signal?: AbortSignal,
    ): Promise<PeerLinkStatus> {
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        const startedAt = this.#now();
        this.#setStatus(scope.peerHost, "verifying", undefined, grant.grantId);
        let promoted: PeerLinkStatus | undefined;
        const { frame, codec, rttMs } = await authenticatePeerChannel({
            localHost: this.#endpoint.host,
            grant,
            channel,
            role,
            now: this.#now,
            signal,
            onTargetVerified: (verifiedFrame, verifiedCodec) => {
                promoted = this.#promoteActivePeer(
                    scope.peerHost,
                    grant,
                    verifiedFrame,
                    verifiedCodec,
                    channel,
                    Math.max(0, this.#now() - startedAt),
                );
            },
        });
        if (promoted !== undefined) return promoted;
        return this.#promoteActivePeer(
            scope.peerHost,
            grant,
            frame,
            codec,
            channel,
            rttMs ?? Math.max(0, this.#now() - startedAt),
        );
    }

    revokePeer(
        peerHost: Host,
        grantId?: string,
        reason?: string,
    ): boolean {
        if (grantId !== undefined) {
            this.#markGrantRevoked(grantId);
        }
        let abortedPending = false;
        const inflightAbort = this.#inflightAbort.get(peerHost);
        if (inflightAbort !== undefined) {
            inflightAbort.abort(new Error(reason ?? "Peer grant revoked."));
            this.#inflightAbort.delete(peerHost);
            abortedPending = true;
        }
        for (const [pendingGrantId, pending] of [...this.#pendingIncoming]) {
            if (
                pending.host === peerHost &&
                (grantId === undefined || pendingGrantId === grantId)
            ) {
                pending.controller.abort(
                    new Error(reason ?? "Peer grant revoked."),
                );
                this.#pendingIncoming.delete(pendingGrantId);
                abortedPending = true;
            }
        }
        const active = this.#active.get(peerHost);
        if (active !== undefined && (grantId === undefined || active.grant.grantId === grantId)) {
            this.#clearTimers(active);
            this.#active.delete(peerHost);
        }
        const revoked = this.#endpoint.revokePeer(peerHost, grantId, reason);
        if (revoked || active !== undefined || abortedPending) {
            this.#setStatus(
                peerHost,
                "revoked",
                reason ?? "Peer route revoked by Control.",
                grantId ?? active?.grant.grantId,
            );
            return true;
        }
        return false;
    }

    revokeByGrantId(grantId: string, reason?: string): boolean {
        this.#markGrantRevoked(grantId);
        const pending = this.#pendingIncoming.get(grantId);
        if (pending !== undefined) {
            pending.controller.abort(new Error(reason ?? "Peer grant revoked."));
            this.#pendingIncoming.delete(grantId);
            this.#setStatus(
                pending.host,
                "revoked",
                reason ?? "Peer route revoked by Control.",
                grantId,
            );
            return true;
        }
        for (const [host, entry] of this.#active) {
            if (entry.grant.grantId === grantId) {
                return this.revokePeer(host, grantId, reason);
            }
        }
        return false;
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const controller of this.#inflightAbort.values()) {
            controller.abort(new Error("PeerLinkManager closed."));
        }
        this.#inflightAbort.clear();
        for (const pending of this.#pendingIncoming.values()) {
            pending.controller.abort(new Error("PeerLinkManager closed."));
        }
        this.#pendingIncoming.clear();
        for (const entry of this.#active.values()) {
            this.#clearTimers(entry);
            entry.detach();
        }
        this.#active.clear();
        this.#pingRpc.close();
        this.#listeners.clear();
        this.#globalListeners.clear();
    }

    async #runOutgoingUpgrade(
        targetHost: Host,
        options: EnsurePeerOptions,
    ): Promise<PeerLinkStatus> {
        if (this.#dialer === undefined || this.#signaler === undefined) {
            return this.#setStatus(
                targetHost,
                "fallback",
                "Direct peer dialer or signaler is not configured.",
            );
        }
        const controller = new AbortController();
        this.#inflightAbort.set(targetHost, controller);
        const timer = setTimeout(() => {
            controller.abort(
                new Error(
                    `Direct peer upgrade to ${targetHost} timed out after ${this.#connectTimeoutMs}ms.`,
                ),
            );
        }, this.#connectTimeoutMs);
        const signal =
            options.signal === undefined
                ? controller.signal
                : AbortSignal.any([options.signal, controller.signal]);

        let dialSession: PeerDialSession | undefined;
        try {
            this.#setStatus(targetHost, "signaling");
            dialSession = await this.#dialer.createOffer({
                stunServers: options.stunServers,
                signal,
            });
            const exchanged = await this.#signaler.exchangeOffer(
                {
                    targetHost,
                    allowedPorts: options.allowedPorts,
                    offerSdp: dialSession.offerSdp,
                    metadata: options.metadata,
                },
                signal,
            );
            const scope = peerScopeFromGrant(exchanged.grant, this.#endpoint.host);
            if (scope.peerHost !== targetHost) {
                throw new Error(
                    `Control returned grant for ${scope.peerHost}, expected ${targetHost}.`,
                );
            }
            this.#setStatus(targetHost, "connecting", undefined, exchanged.grant.grantId);
            const channel = await dialSession.completeAnswer(
                exchanged.answerSdp,
                signal,
            );
            return await this.attachVerifiedChannel(
                exchanged.grant,
                channel,
                "opener",
                signal,
            );
        } catch (error) {
            dialSession?.abort(toError(error));
            this.#recordFailure(targetHost);
            return this.#setStatus(
                targetHost,
                "fallback",
                error instanceof Error ? error.message : String(error),
            );
        } finally {
            clearTimeout(timer);
            if (this.#inflightAbort.get(targetHost) === controller) {
                this.#inflightAbort.delete(targetHost);
            }
        }
    }

    async #completeIncomingSession(
        grant: PeerGrant,
        session: PeerAcceptSession,
    ): Promise<void> {
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        const controller = new AbortController();
        this.#pendingIncoming.set(grant.grantId, {
            host: scope.peerHost,
            controller,
        });
        const timer = setTimeout(() => {
            controller.abort(
                new Error(
                    `Incoming peer connection from ${scope.peerHost} timed out.`,
                ),
            );
        }, this.#connectTimeoutMs);
        try {
            if (this.#revokedGrants.has(grant.grantId)) {
                throw new Error(`Peer grant ${grant.grantId} was revoked.`);
            }
            this.#setStatus(scope.peerHost, "connecting", undefined, grant.grantId);
            const channel = await session.waitOpen(controller.signal);
            await this.attachVerifiedChannel(
                grant,
                channel,
                "acceptor",
                controller.signal,
            );
        } catch (error) {
            session.abort(toError(error));
            if (!this.#revokedGrants.has(grant.grantId)) {
                this.#setStatus(
                    scope.peerHost,
                    "fallback",
                    error instanceof Error ? error.message : String(error),
                    grant.grantId,
                );
            }
        } finally {
            clearTimeout(timer);
            this.#pendingIncoming.delete(grant.grantId);
        }
    }

    #promoteActivePeer(
        peerHost: Host,
        grant: PeerGrant,
        frame: FrameProtocol,
        codec: EnvelopeCodec,
        channel: Channel,
        rttMs: number,
    ): PeerLinkStatus {
        if (this.#closed || this.#revokedGrants.has(grant.grantId)) {
            const err = new Error(
                this.#closed
                    ? "PeerLinkManager is closed."
                    : `Peer grant ${grant.grantId} was revoked during handshake.`,
            );
            codec.close(err);
            frame.close();
            channel.close(err);
            return this.#setStatus(peerHost, "revoked", err.message, grant.grantId);
        }
        const previous = this.#active.get(peerHost);
        if (previous !== undefined) {
            this.#clearTimers(previous);
            this.#active.delete(peerHost);
        }
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        const establishedAt = this.#now();
        const detach = this.#endpoint.registerVerifiedPeer(
            peerHost,
            frame,
            codec,
            channel,
            scope,
            (error) => {
                if (this.#active.get(peerHost) !== entry) return;
                this.#clearTimers(entry);
                this.#active.delete(peerHost);
                const lifetime = this.#now() - entry.establishedAt;
                if (lifetime < this.#shortLivedThresholdMs) {
                    this.#recordFailure(peerHost);
                }
                const current = this.#statuses.get(peerHost);
                if (current?.state !== "revoked") {
                    this.#setStatus(
                        peerHost,
                        "fallback",
                        error?.message ?? "Direct peer channel closed.",
                        grant.grantId,
                    );
                }
            },
        );

        const entry: ActivePeerEntry = {
            host: peerHost,
            grant,
            codec,
            channel,
            detach,
            establishedAt,
            rttMs,
        };

        const ttlMs = Math.max(0, grant.expiresAt - this.#now());
        if (Number.isFinite(ttlMs) && ttlMs < 0x7fffffff) {
            entry.expiryTimer = setTimeout(() => {
                this.revokePeer(
                    peerHost,
                    grant.grantId,
                    `Peer grant ${grant.grantId} expired.`,
                );
            }, ttlMs);
            entry.expiryTimer.unref?.();
        }

        if (this.#pingIntervalMs > 0) {
            entry.pingTimer = setInterval(() => {
                void this.#probePeer(entry);
            }, this.#pingIntervalMs);
            entry.pingTimer.unref?.();
        }

        this.#active.set(peerHost, entry);
        this.#cooldowns.delete(peerHost);
        return this.#setStatus(peerHost, "active", undefined, grant.grantId, rttMs);
    }

    async #probePeer(entry: ActivePeerEntry): Promise<void> {
        if (this.#closed || this.#active.get(entry.host) !== entry) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(new Error("Peer liveness ping timed out."));
        }, this.#pingTimeoutMs);
        try {
            const rpc = new Rpc(
                // Pin liveness ping strictly to the direct peer codec/channel so
                // it can never silently fall back and measure the Control Gateway.
                this.#endpoint
                    .bind(PEER_AUTH_PORT)
                    .connectVia(
                        entry.host,
                        PEER_AUTH_PORT,
                        entry.codec,
                        entry.channel,
                    ),
            );
            try {
                await rpc.request(PEER_PING_METHOD, {}, controller.signal);
            } finally {
                rpc.close();
            }
        } catch (error) {
            if (this.#active.get(entry.host) === entry) {
                this.#clearTimers(entry);
                this.#active.delete(entry.host);
                this.#recordFailure(entry.host);
                this.#endpoint.revokePeer(
                    entry.host,
                    entry.grant.grantId,
                    error instanceof Error ? error.message : String(error),
                );
                this.#setStatus(
                    entry.host,
                    "fallback",
                    error instanceof Error ? error.message : String(error),
                    entry.grant.grantId,
                );
            }
        } finally {
            clearTimeout(timer);
        }
    }

    #recordFailure(peerHost: Host): void {
        const prev = this.#cooldowns.get(peerHost);
        const failures = (prev?.failures ?? 0) + 1;
        const delay = Math.min(
            this.#cooldownMaxMs,
            this.#cooldownBaseMs * 2 ** Math.min(failures - 1, 5),
        );
        this.#cooldowns.set(peerHost, {
            failures,
            until: this.#now() + delay,
        });
    }

    #markGrantRevoked(grantId: string): void {
        this.#revokedGrants.add(grantId);
        if (this.#revokedGrants.size > 1000) {
            const oldest = this.#revokedGrants.values().next().value;
            if (oldest !== undefined) this.#revokedGrants.delete(oldest);
        }
    }

    #clearTimers(entry: ActivePeerEntry): void {
        if (entry.pingTimer !== undefined) {
            clearInterval(entry.pingTimer);
            entry.pingTimer = undefined;
        }
        if (entry.expiryTimer !== undefined) {
            clearTimeout(entry.expiryTimer);
            entry.expiryTimer = undefined;
        }
    }

    #setStatus(
        peerHost: Host,
        state: PeerRouteState,
        reason?: string,
        grantId?: string,
        rttMs?: number,
    ): PeerLinkStatus {
        const next: PeerLinkStatus = {
            peerHost,
            state,
            mode: state === "active" ? "direct" : "relay",
            ...(grantId === undefined ? {} : { grantId }),
            ...(rttMs === undefined ? {} : { rttMs }),
            ...(reason === undefined ? {} : { reason }),
        };
        this.#statuses.set(peerHost, next);
        const hostListeners = this.#listeners.get(peerHost);
        if (hostListeners !== undefined) {
            for (const listener of [...hostListeners]) listener(next);
        }
        for (const listener of [...this.#globalListeners]) listener(next);
        return next;
    }
}

export async function authenticatePeerChannel(options: {
    readonly localHost: Host;
    readonly grant: PeerGrant;
    readonly channel: Channel;
    readonly role: "opener" | "acceptor";
    readonly now?: () => number;
    readonly signal?: AbortSignal;
    readonly onTargetVerified?: (frame: FrameProtocol, codec: EnvelopeCodec) => void;
}): Promise<{
    readonly frame: FrameProtocol;
    readonly codec: EnvelopeCodec;
    readonly rttMs: number;
}> {
    const { localHost, grant, channel, role, signal } = options;
    const now = options.now ?? (() => Date.now());
    const scope = peerScopeFromGrant(grant, localHost);
    if (isPeerScopeExpired(scope, now())) {
        throw new Error(`Peer grant ${grant.grantId} has expired.`);
    }
    signal?.throwIfAborted();
    const onAbort = () =>
        channel.close(
            signal?.reason instanceof Error
                ? signal.reason
                : new Error("Peer authentication aborted."),
        );
    signal?.addEventListener("abort", onAbort, { once: true });

    const frame = new FrameProtocol(channel, { role });
    let codec: EnvelopeCodec;
    try {
        if (role === "opener") {
            codec = new EnvelopeCodec(
                new FrameStreamChannel(await frame.open(ENVELOPE_SERVICE)),
            );
        } else {
            const open = await frame.nextOpen();
            if (open === undefined || open.service !== ENVELOPE_SERVICE) {
                throw new Error(`Expected ${ENVELOPE_SERVICE} service.`);
            }
            codec = new EnvelopeCodec(
                new FrameStreamChannel(await open.accept()),
            );
        }

        const startedAt = now();
        if (role === "opener") {
            await runInitiatorAuthHandshake(localHost, grant, codec, signal);
        } else {
            await runTargetAuthHandshake(
                localHost,
                grant,
                codec,
                signal,
                () => options.onTargetVerified?.(frame, codec),
            );
        }
        const rttMs = Math.max(0, now() - startedAt);
        signal?.removeEventListener("abort", onAbort);
        return { frame, codec, rttMs };
    } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        frame.close();
        channel.close(toError(error));
        throw error;
    }
}

async function runInitiatorAuthHandshake(
    localHost: Host,
    grant: PeerGrant,
    codec: EnvelopeCodec,
    signal?: AbortSignal,
): Promise<void> {
    if (localHost !== grant.initiatorHost) {
        throw new Error(
            `Initiator host ${localHost} does not match grant initiator ${grant.initiatorHost}.`,
        );
    }
    const initiatorNonce = generatePeerNonce();
    const challengeId = createTransportId();
    const challengeReply = await sendAuthRpc(
        codec,
        {
            source: { host: grant.initiatorHost, port: PEER_AUTH_PORT },
            dest: { host: grant.targetHost, port: PEER_AUTH_PORT },
            packet: {
                protocol: "rpc",
                type: "request",
                id: challengeId,
                method: PEER_AUTH_METHOD,
                message: {
                    phase: "challenge",
                    grantId: grant.grantId,
                    initiatorHost: grant.initiatorHost,
                    targetHost: grant.targetHost,
                    initiatorNonce,
                },
            },
        },
        challengeId,
        signal,
    );

    const targetNonce = readRequiredString(challengeReply.targetNonce, "targetNonce");
    const targetProof = readRequiredString(challengeReply.targetProof, "targetProof");
    const targetValid = await verifyPeerAuthProof(targetProof, {
        sessionSecret: grant.sessionSecret,
        grantId: grant.grantId,
        role: "target",
        initiatorHost: grant.initiatorHost,
        targetHost: grant.targetHost,
        initiatorNonce,
        targetNonce,
    });
    if (!targetValid) {
        throw new Error("Peer target authentication proof is invalid.");
    }

    const initiatorProof = await computePeerAuthProof({
        sessionSecret: grant.sessionSecret,
        grantId: grant.grantId,
        role: "initiator",
        initiatorHost: grant.initiatorHost,
        targetHost: grant.targetHost,
        initiatorNonce,
        targetNonce,
    });
    const confirmId = createTransportId();
    const confirmReply = await sendAuthRpc(
        codec,
        {
            source: { host: grant.initiatorHost, port: PEER_AUTH_PORT },
            dest: { host: grant.targetHost, port: PEER_AUTH_PORT },
            packet: {
                protocol: "rpc",
                type: "request",
                id: confirmId,
                method: PEER_AUTH_METHOD,
                message: {
                    phase: "confirm",
                    grantId: grant.grantId,
                    initiatorNonce,
                    targetNonce,
                    initiatorProof,
                },
            },
        },
        confirmId,
        signal,
    );
    if (confirmReply.authenticated !== true) {
        throw new Error("Peer target rejected initiator authentication.");
    }
}

async function runTargetAuthHandshake(
    localHost: Host,
    grant: PeerGrant,
    codec: EnvelopeCodec,
    signal?: AbortSignal,
    onVerified?: () => void,
): Promise<void> {
    if (localHost !== grant.targetHost) {
        throw new Error(
            `Target host ${localHost} does not match grant target ${grant.targetHost}.`,
        );
    }
    const challengeEnv = await nextEnvelope(codec, signal);
    const challengeReq = expectAuthRequest(challengeEnv, "challenge", grant);
    const initiatorNonce = readRequiredString(
        challengeReq.message.initiatorNonce,
        "initiatorNonce",
    );
    const targetNonce = generatePeerNonce();
    const targetProof = await computePeerAuthProof({
        sessionSecret: grant.sessionSecret,
        grantId: grant.grantId,
        role: "target",
        initiatorHost: grant.initiatorHost,
        targetHost: grant.targetHost,
        initiatorNonce,
        targetNonce,
    });
    await codec.send({
        source: { host: grant.targetHost, port: PEER_AUTH_PORT },
        dest: challengeEnv.source,
        packet: {
            protocol: "rpc",
            type: "reply",
            id: challengeReq.id,
            message: {
                targetNonce,
                targetProof,
            },
        },
    });

    const confirmEnv = await nextEnvelope(codec, signal);
    const confirmReq = expectAuthRequest(confirmEnv, "confirm", grant);
    const confirmInitiatorNonce = readRequiredString(
        confirmReq.message.initiatorNonce,
        "initiatorNonce",
    );
    const confirmTargetNonce = readRequiredString(
        confirmReq.message.targetNonce,
        "targetNonce",
    );
    const initiatorProof = readRequiredString(
        confirmReq.message.initiatorProof,
        "initiatorProof",
    );
    if (
        confirmInitiatorNonce !== initiatorNonce ||
        confirmTargetNonce !== targetNonce
    ) {
        await sendAuthError(codec, confirmEnv, confirmReq.id, "Nonce mismatch.");
        throw new Error("Peer initiator nonce mismatch.");
    }
    const valid = await verifyPeerAuthProof(initiatorProof, {
        sessionSecret: grant.sessionSecret,
        grantId: grant.grantId,
        role: "initiator",
        initiatorHost: grant.initiatorHost,
        targetHost: grant.targetHost,
        initiatorNonce,
        targetNonce,
    });
    if (!valid) {
        await sendAuthError(
            codec,
            confirmEnv,
            confirmReq.id,
            "Initiator authentication proof is invalid.",
        );
        throw new Error("Peer initiator authentication proof is invalid.");
    }
    // Promote the peer route BEFORE sending `{ authenticated: true }` so the
    // target's Route listener is strictly attached before the initiator's first
    // application envelope can arrive over the direct channel.
    onVerified?.();
    await codec.send({
        source: { host: grant.targetHost, port: PEER_AUTH_PORT },
        dest: confirmEnv.source,
        packet: {
            protocol: "rpc",
            type: "reply",
            id: confirmReq.id,
            message: { authenticated: true },
        },
    });
}

async function sendAuthRpc(
    codec: EnvelopeCodec,
    envelope: Envelope,
    requestId: string,
    signal?: AbortSignal,
): Promise<Record<string, unknown>> {
    const replyPromise = nextEnvelope(codec, signal);
    await codec.send(envelope);
    const replyEnv = await replyPromise;
    const packet = replyEnv.packet as {
        protocol?: string;
        type?: string;
        id?: string;
        message?: unknown;
        error?: { message?: string };
    } | null;
    if (packet?.protocol !== "rpc" || packet.id !== requestId) {
        throw new Error("Unexpected packet during peer authentication.");
    }
    if (packet.type === "error") {
        throw new Error(packet.error?.message ?? "Peer authentication failed.");
    }
    if (
        packet.type !== "reply" ||
        typeof packet.message !== "object" ||
        packet.message === null
    ) {
        throw new Error("Invalid peer authentication reply.");
    }
    return packet.message as Record<string, unknown>;
}

function expectAuthRequest(
    envelope: Envelope,
    expectedPhase: "challenge" | "confirm",
    grant: PeerGrant,
): { id: string; message: Record<string, unknown> } {
    if (
        envelope.source.host !== grant.initiatorHost ||
        envelope.dest.host !== grant.targetHost ||
        envelope.dest.port !== PEER_AUTH_PORT
    ) {
        throw new Error("Unexpected peer auth envelope addressing.");
    }
    const packet = envelope.packet as {
        protocol?: string;
        type?: string;
        id?: string;
        method?: string;
        message?: unknown;
    } | null;
    if (
        packet?.protocol !== "rpc" ||
        packet.type !== "request" ||
        packet.method !== PEER_AUTH_METHOD ||
        typeof packet.id !== "string" ||
        typeof packet.message !== "object" ||
        packet.message === null
    ) {
        throw new Error("Expected transport.peer.auth RPC request.");
    }
    const message = packet.message as Record<string, unknown>;
    if (message.phase !== expectedPhase || message.grantId !== grant.grantId) {
        throw new Error(
            `Expected peer auth phase ${expectedPhase} for grant ${grant.grantId}.`,
        );
    }
    return { id: packet.id, message };
}

async function sendAuthError(
    codec: EnvelopeCodec,
    envelope: Envelope,
    id: string,
    message: string,
): Promise<void> {
    await codec.send({
        source: envelope.dest,
        dest: envelope.source,
        packet: {
            protocol: "rpc",
            type: "error",
            id,
            error: { code: "permission_denied", message, retryable: false },
        },
    });
}

function nextEnvelope(
    codec: EnvelopeCodec,
    signal?: AbortSignal,
): Promise<Envelope> {
    if (signal?.aborted) {
        return Promise.reject(
            signal.reason instanceof Error
                ? signal.reason
                : new Error("Peer authentication aborted."),
        );
    }
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            offEnv();
            offClose();
            signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
            cleanup();
            reject(
                signal?.reason instanceof Error
                    ? signal.reason
                    : new Error("Peer authentication aborted."),
            );
        };
        const offEnv = codec.onEnvelope((envelope) => {
            cleanup();
            resolve(envelope);
        });
        const offClose = codec.onClose((error) => {
            cleanup();
            reject(error ?? new Error("Peer channel closed during authentication."));
        });
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function readRequiredString(value: unknown, field: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Peer auth field ${field} must be a non-empty string.`);
    }
    return value;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
