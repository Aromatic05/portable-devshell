import type { EnvelopeCodec } from "../envelope/Codec.js";
import type { FrameProtocol } from "../frame/Protocol.js";
import { Rpc } from "../packet/Rpc.js";
import type { Host } from "./Address.js";
import type { Channel } from "./channel/Channel.js";
import type { Endpoint } from "./Endpoint.js";
import { authenticatePeerChannel } from "./PeerAuth.js";
import {
    isPeerScopeExpired,
    PEER_AUTH_PORT,
    PEER_PING_METHOD,
    peerScopeFromGrant,
    type PeerGrant,
    type PeerLinkStatus,
    type PeerRouteState,
} from "./PeerGrant.js";

export { authenticatePeerChannel } from "./PeerAuth.js";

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
    readonly offerSdp: string;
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
    readonly stunServers?: readonly string[];
    readonly force?: boolean;
    readonly signal?: AbortSignal;
}

/** Single-source-of-truth tagged union per peer host. */
type PeerSlot =
    | {
          readonly state: "signaling" | "connecting" | "verifying";
          readonly role: "outgoing" | "incoming";
          readonly grantId?: string;
          readonly abort: AbortController;
          readonly promise?: Promise<PeerLinkStatus>;
          readonly attachCaller?: (signal?: AbortSignal) => Promise<PeerLinkStatus>;
      }
    | {
          readonly state: "active";
          readonly grant: PeerGrant;
          readonly codec: EnvelopeCodec;
          readonly channel: Channel;
          readonly detach: () => void;
          readonly establishedAt: number;
          readonly rttMs: number;
          pingTimer?: ReturnType<typeof setInterval>;
          expiryTimer?: ReturnType<typeof setTimeout>;
      }
    | {
          readonly state: "fallback" | "revoked";
          readonly grantId?: string;
          readonly reason?: string;
      };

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

    readonly #slots = new Map<Host, PeerSlot>();
    readonly #cooldowns = new Map<Host, CooldownEntry>();
    readonly #revokedGrants = new Set<string>();
    readonly #listeners = new Map<Host, Set<StatusListener>>();
    readonly #globalListeners = new Set<StatusListener>();
    readonly #pingRpc: Rpc;
    #closed = false;

    constructor(options: PeerLinkManagerOptions) {
        this.#endpoint = options.endpoint;
        this.#dialer = options.dialer;
        this.#signaler = options.signaler;
        this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
        this.#pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
        this.#pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
        this.#cooldownBaseMs = options.cooldownBaseMs ?? DEFAULT_COOLDOWN_BASE_MS;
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
        const slot = this.#slots.get(peerHost);
        if (slot === undefined) {
            return {
                peerHost,
                state: "idle",
                mode: this.#endpoint.hasPeer(peerHost) ? "direct" : "relay",
            };
        }
        return this.#slotToStatus(peerHost, slot);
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

    async ensurePeer(
        targetHost: Host,
        options: EnsurePeerOptions = {},
    ): Promise<PeerLinkStatus> {
        if (options.signal?.aborted) {
            throw toError(
                options.signal.reason ?? new Error("Direct peer upgrade aborted."),
            );
        }
        if (this.#closed) {
            return this.#setTerminal(targetHost, "fallback", "PeerLinkManager is closed.");
        }
        const current = this.#slots.get(targetHost);
        if (
            !options.force &&
            current?.state === "active" &&
            current.grant.expiresAt > this.#now()
        ) {
            return this.#slotToStatus(targetHost, current);
        }
        if (
            current !== undefined &&
            (current.state === "signaling" ||
                current.state === "connecting" ||
                current.state === "verifying") &&
            !current.abort.signal.aborted
        ) {
            if (current.attachCaller !== undefined) {
                return await current.attachCaller(options.signal);
            }
            if (current.promise !== undefined) {
                return await current.promise;
            }
        }
        if (!options.force && this.inCooldown(targetHost)) {
            return this.#setTerminal(
                targetHost,
                "fallback",
                "Direct peer upgrade is in cooldown.",
            );
        }
        return await this.#runOutgoingUpgrade(targetHost, options);
    }

    async handleIncomingOffer(
        grant: PeerGrant,
        offerSdp: string,
        options?: { readonly stunServers?: readonly string[] },
    ): Promise<{ readonly answerSdp: string }> {
        if (this.#closed) throw new Error("PeerLinkManager is closed.");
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
        const abort = new AbortController();
        this.#setSlot(scope.peerHost, {
            state: "signaling",
            role: "incoming",
            grantId: grant.grantId,
            abort,
        });
        let session: PeerAcceptSession;
        try {
            session = await this.#dialer.acceptOffer(offerSdp, {
                stunServers: options?.stunServers,
                signal: abort.signal,
            });
        } catch (error) {
            if (this.#ownedNegotiating(scope.peerHost, abort) !== undefined) {
                this.#setTerminal(
                    scope.peerHost,
                    "fallback",
                    error instanceof Error ? error.message : String(error),
                    grant.grantId,
                );
            }
            throw error;
        }
        if (
            this.#closed ||
            abort.signal.aborted ||
            this.#revokedGrants.has(grant.grantId) ||
            this.#ownedNegotiating(scope.peerHost, abort) === undefined
        ) {
            const err = new Error(
                this.#closed
                    ? "PeerLinkManager is closed."
                    : this.#revokedGrants.has(grant.grantId)
                      ? `Peer grant ${grant.grantId} was revoked during offer acceptance.`
                      : "Incoming peer offer was aborted or superseded.",
            );
            session.abort(err);
            if (
                !this.#closed &&
                !this.#revokedGrants.has(grant.grantId) &&
                this.#ownedNegotiating(scope.peerHost, abort) !== undefined
            ) {
                this.#setTerminal(
                    scope.peerHost,
                    "fallback",
                    err.message,
                    grant.grantId,
                );
            }
            throw err;
        }
        void this.#completeIncomingSession(grant, session, abort).catch(() => undefined);
        return { answerSdp: session.answerSdp };
    }

    async attachVerifiedChannel(
        grant: PeerGrant,
        channel: Channel,
        role: "opener" | "acceptor",
        signal?: AbortSignal,
    ): Promise<PeerLinkStatus> {
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        const startedAt = this.#now();
        let promoted: PeerLinkStatus | undefined;
        const promote = (verifiedFrame: FrameProtocol, verifiedCodec: EnvelopeCodec) => {
            promoted = this.#promoteActivePeer(
                scope.peerHost,
                grant,
                verifiedFrame,
                verifiedCodec,
                channel,
                Math.max(0, this.#now() - startedAt),
            );
        };
        const { frame, codec, rttMs } = await authenticatePeerChannel({
            localHost: this.#endpoint.host,
            grant,
            channel,
            role,
            now: this.#now,
            signal,
            onOpenerVerified: promote,
            onTargetVerified: promote,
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

    revokePeer(peerHost: Host, grantId?: string, reason?: string): boolean {
        if (grantId !== undefined) this.#markGrantRevoked(grantId);
        const slot = this.#slots.get(peerHost);
        const matchesSlot =
            slot !== undefined &&
            (grantId === undefined ||
                (slot.state === "active"
                    ? slot.grant.grantId === grantId
                    : slot.grantId === grantId));
        const resolvedGrantId =
            grantId ?? (slot?.state === "active" ? slot.grant.grantId : slot?.grantId);
        const resolvedReason = reason ?? "Peer route revoked by Control.";
        if (matchesSlot && slot !== undefined) {
            // Replace the slot BEFORE calling endpoint.revokePeer so synchronous
            // onDetached sees the slot has moved on and does not record spurious
            // cooldown failures or emit a duplicate "fallback" status.
            const nextSlot: PeerSlot = {
                state: "revoked",
                ...(resolvedGrantId === undefined ? {} : { grantId: resolvedGrantId }),
                reason: resolvedReason,
            };
            this.#slots.set(peerHost, nextSlot);
            this.#cleanupSlot(slot, reason ?? "Peer grant revoked.");
            const revokedRoute = this.#endpoint.revokePeer(peerHost, grantId, reason);
            if (!revokedRoute && slot.state === "active") {
                slot.detach();
            }
            this.#emitStatus(peerHost, nextSlot);
            return true;
        }
        const revokedRoute = this.#endpoint.revokePeer(peerHost, grantId, reason);
        if (revokedRoute) {
            this.#setTerminal(peerHost, "revoked", resolvedReason, resolvedGrantId);
            return true;
        }
        return false;
    }

    reset(reason = "Peer links reset."): void {
        for (const peerHost of [...this.#slots.keys()]) {
            this.revokePeer(peerHost, undefined, reason);
        }
        this.#cooldowns.clear();
    }

    revokeByGrantId(grantId: string, reason?: string): boolean {
        this.#markGrantRevoked(grantId);
        for (const [host, slot] of [...this.#slots]) {
            const slotGrantId =
                slot.state === "active" ? slot.grant.grantId : slot.grantId;
            if (slotGrantId === grantId) {
                return this.revokePeer(host, grantId, reason);
            }
        }
        return false;
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const slot of this.#slots.values()) {
            this.#cleanupSlot(slot, "PeerLinkManager closed.");
            if (slot.state === "active") slot.detach();
        }
        this.#slots.clear();
        this.#pingRpc.close();
        this.#listeners.clear();
        this.#globalListeners.clear();
    }

    async #runOutgoingUpgrade(
        targetHost: Host,
        options: EnsurePeerOptions,
    ): Promise<PeerLinkStatus> {
        if (this.#dialer === undefined || this.#signaler === undefined) {
            return this.#setTerminal(
                targetHost,
                "fallback",
                "Direct peer dialer or signaler is not configured.",
            );
        }
        const abort = new AbortController();
        const timer = setTimeout(() => {
            abort.abort(
                new Error(
                    `Direct peer upgrade to ${targetHost} timed out after ${this.#connectTimeoutMs}ms.`,
                ),
            );
        }, this.#connectTimeoutMs);
        timer.unref?.();

        let activeCallers = 0;
        let abortedByCallers = false;
        let settled = false;
        let dialSession: PeerDialSession | undefined;
        const promise = (async (): Promise<PeerLinkStatus> => {
            try {
                dialSession = await this.#dialer!.createOffer({
                    stunServers: options.stunServers,
                    signal: abort.signal,
                });
                const exchanged = await this.#signaler!.exchangeOffer(
                    {
                        targetHost,
                        offerSdp: dialSession.offerSdp,
                    },
                    abort.signal,
                );
                const scope = peerScopeFromGrant(exchanged.grant, this.#endpoint.host);
                if (scope.peerHost !== targetHost) {
                    throw new Error(
                        `Control returned grant for ${scope.peerHost}, expected ${targetHost}.`,
                    );
                }
                this.#updateNegotiating(targetHost, abort, "connecting", exchanged.grant.grantId);
                const channel = await dialSession.completeAnswer(
                    exchanged.answerSdp,
                    abort.signal,
                );
                this.#updateNegotiating(targetHost, abort, "verifying", exchanged.grant.grantId);
                return await this.attachVerifiedChannel(
                    exchanged.grant,
                    channel,
                    "opener",
                    abort.signal,
                );
            } catch (error) {
                dialSession?.abort(toError(error));
                if (this.#ownedNegotiating(targetHost, abort) === undefined) {
                    return this.status(targetHost);
                }
                if (!abortedByCallers) {
                    this.#recordFailure(targetHost);
                }
                return this.#setTerminal(
                    targetHost,
                    "fallback",
                    error instanceof Error ? error.message : String(error),
                );
            } finally {
                settled = true;
                clearTimeout(timer);
            }
        })();
        promise.catch(() => undefined);

        const attachCaller = (callerSignal?: AbortSignal): Promise<PeerLinkStatus> => {
            if (callerSignal?.aborted) {
                return Promise.reject(
                    toError(
                        callerSignal.reason ?? new Error("Direct peer upgrade aborted."),
                    ),
                );
            }
            activeCallers += 1;
            let released = false;
            const release = (wasAborted: boolean) => {
                if (released) return;
                released = true;
                activeCallers -= 1;
                if (wasAborted && activeCallers === 0 && !settled && !abort.signal.aborted) {
                    abortedByCallers = true;
                    abort.abort(new Error("Direct peer upgrade aborted by caller."));
                }
            };
            if (callerSignal === undefined) {
                return promise.finally(() => release(false));
            }
            return new Promise<PeerLinkStatus>((resolve, reject) => {
                const onCallerAbort = () => {
                    callerSignal.removeEventListener("abort", onCallerAbort);
                    release(true);
                    reject(
                        toError(
                            callerSignal.reason ?? new Error("Direct peer upgrade aborted."),
                        ),
                    );
                };
                callerSignal.addEventListener("abort", onCallerAbort, { once: true });
                promise.then(
                    (status) => {
                        callerSignal.removeEventListener("abort", onCallerAbort);
                        release(false);
                        resolve(status);
                    },
                    (error) => {
                        callerSignal.removeEventListener("abort", onCallerAbort);
                        release(false);
                        reject(error);
                    },
                );
            });
        };

        this.#setSlot(targetHost, {
            state: "signaling",
            role: "outgoing",
            abort,
            promise,
            attachCaller,
        });
        return await attachCaller(options.signal);
    }

    async #completeIncomingSession(
        grant: PeerGrant,
        session: PeerAcceptSession,
        abort: AbortController,
    ): Promise<void> {
        if (this.#closed) {
            session.abort(new Error("PeerLinkManager is closed."));
            return;
        }
        const scope = peerScopeFromGrant(grant, this.#endpoint.host);
        const timer = setTimeout(() => {
            abort.abort(
                new Error(`Incoming peer connection from ${scope.peerHost} timed out.`),
            );
        }, this.#connectTimeoutMs);
        timer.unref?.();
        try {
            if (this.#revokedGrants.has(grant.grantId)) {
                throw new Error(`Peer grant ${grant.grantId} was revoked.`);
            }
            this.#updateNegotiating(scope.peerHost, abort, "connecting", grant.grantId);
            const channel = await session.waitOpen(abort.signal);
            this.#updateNegotiating(scope.peerHost, abort, "verifying", grant.grantId);
            await this.attachVerifiedChannel(grant, channel, "acceptor", abort.signal);
        } catch (error) {
            session.abort(toError(error));
            if (
                !this.#closed &&
                !this.#revokedGrants.has(grant.grantId) &&
                this.#ownedNegotiating(scope.peerHost, abort) !== undefined
            ) {
                this.#setTerminal(
                    scope.peerHost,
                    "fallback",
                    error instanceof Error ? error.message : String(error),
                    grant.grantId,
                );
            }
        } finally {
            clearTimeout(timer);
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
            return this.#setTerminal(peerHost, "revoked", err.message, grant.grantId);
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
                if (this.#slots.get(peerHost) !== entry) return;
                this.#cleanupSlot(entry);
                if (this.#now() - entry.establishedAt < this.#shortLivedThresholdMs) {
                    this.#recordFailure(peerHost);
                }
                this.#setTerminal(
                    peerHost,
                    "fallback",
                    error?.message ?? "Direct peer channel closed.",
                    grant.grantId,
                );
            },
        );
        const entry: Extract<PeerSlot, { state: "active" }> = {
            state: "active",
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
                void this.#probePeer(peerHost, entry);
            }, this.#pingIntervalMs);
            entry.pingTimer.unref?.();
        }

        this.#cooldowns.delete(peerHost);
        return this.#setSlot(peerHost, entry);
    }

    async #probePeer(
        peerHost: Host,
        entry: Extract<PeerSlot, { state: "active" }>,
    ): Promise<void> {
        if (this.#closed || this.#slots.get(peerHost) !== entry) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(new Error("Peer liveness ping timed out."));
        }, this.#pingTimeoutMs);
        timer.unref?.();
        try {
            const rpc = new Rpc(
                this.#endpoint
                    .bind(PEER_AUTH_PORT)
                    .connectVia(peerHost, PEER_AUTH_PORT, entry.codec, entry.channel),
            );
            try {
                await rpc.request(PEER_PING_METHOD, {}, controller.signal);
            } finally {
                rpc.close();
            }
        } catch (error) {
            if (this.#slots.get(peerHost) === entry) {
                const msg = error instanceof Error ? error.message : String(error);
                const nextSlot: PeerSlot = {
                    state: "fallback",
                    grantId: entry.grant.grantId,
                    reason: msg,
                };
                this.#slots.set(peerHost, nextSlot);
                this.#cleanupSlot(entry);
                this.#recordFailure(peerHost);
                const revokedRoute = this.#endpoint.revokePeer(
                    peerHost,
                    entry.grant.grantId,
                    msg,
                );
                if (!revokedRoute) entry.detach();
                this.#emitStatus(peerHost, nextSlot);
            }
        } finally {
            clearTimeout(timer);
        }
    }

    #updateNegotiating(
        peerHost: Host,
        abort: AbortController,
        state: "connecting" | "verifying",
        grantId: string,
    ): void {
        const current = this.#ownedNegotiating(peerHost, abort);
        if (current !== undefined) {
            const next: PeerSlot = { ...current, state, grantId };
            this.#slots.set(peerHost, next);
            this.#emitStatus(peerHost, next);
        }
    }

    #ownedNegotiating(
        peerHost: Host,
        abort: AbortController,
    ): Extract<PeerSlot, { state: "signaling" | "connecting" | "verifying" }> | undefined {
        const current = this.#slots.get(peerHost);
        if (
            current !== undefined &&
            (current.state === "signaling" ||
                current.state === "connecting" ||
                current.state === "verifying") &&
            current.abort === abort
        ) {
            return current;
        }
        return undefined;
    }

    #setSlot(peerHost: Host, next: PeerSlot): PeerLinkStatus {
        const previous = this.#slots.get(peerHost);
        if (previous !== undefined && previous !== next) {
            const isSupersedingNegotiation =
                (previous.state === "signaling" ||
                    previous.state === "connecting" ||
                    previous.state === "verifying") &&
                (next.state === "signaling" ||
                    next.state === "connecting" ||
                    next.state === "verifying") &&
                previous.abort !== next.abort;
            this.#cleanupSlot(
                previous,
                isSupersedingNegotiation ? "Peer negotiation superseded." : undefined,
            );
            if (previous.state === "active" && next.state !== "active") {
                previous.detach();
            }
        }
        this.#slots.set(peerHost, next);
        return this.#emitStatus(peerHost, next);
    }

    #setTerminal(
        peerHost: Host,
        state: "fallback" | "revoked",
        reason?: string,
        grantId?: string,
    ): PeerLinkStatus {
        return this.#setSlot(peerHost, {
            state,
            ...(grantId === undefined ? {} : { grantId }),
            ...(reason === undefined ? {} : { reason }),
        });
    }

    #cleanupSlot(slot: PeerSlot, abortReason?: string): void {
        if (slot.state === "active") {
            if (slot.pingTimer !== undefined) {
                clearInterval(slot.pingTimer);
                slot.pingTimer = undefined;
            }
            if (slot.expiryTimer !== undefined) {
                clearTimeout(slot.expiryTimer);
                slot.expiryTimer = undefined;
            }
        } else if (
            (slot.state === "signaling" ||
                slot.state === "connecting" ||
                slot.state === "verifying") &&
            abortReason !== undefined &&
            !slot.abort.signal.aborted
        ) {
            slot.abort.abort(new Error(abortReason));
        }
    }

    #slotToStatus(peerHost: Host, slot: PeerSlot): PeerLinkStatus {
        const state: PeerRouteState = slot.state;
        if (slot.state === "active") {
            return {
                peerHost,
                state,
                mode: "direct",
                grantId: slot.grant.grantId,
                rttMs: slot.rttMs,
            };
        }
        return {
            peerHost,
            state,
            mode: "relay",
            ...(slot.grantId === undefined ? {} : { grantId: slot.grantId }),
            ...("reason" in slot && slot.reason !== undefined
                ? { reason: slot.reason }
                : {}),
        };
    }

    #emitStatus(peerHost: Host, slot: PeerSlot): PeerLinkStatus {
        const status = this.#slotToStatus(peerHost, slot);
        const hostListeners = this.#listeners.get(peerHost);
        if (hostListeners !== undefined) {
            for (const listener of [...hostListeners]) listener(status);
        }
        for (const listener of [...this.#globalListeners]) listener(status);
        return status;
    }

    #recordFailure(peerHost: Host): void {
        const prev = this.#cooldowns.get(peerHost);
        const failures = (prev?.failures ?? 0) + 1;
        const delay = Math.min(
            this.#cooldownMaxMs,
            this.#cooldownBaseMs * 2 ** Math.min(failures - 1, 5),
        );
        this.#cooldowns.set(peerHost, { failures, until: this.#now() + delay });
    }

    #markGrantRevoked(grantId: string): void {
        this.#revokedGrants.add(grantId);
        if (this.#revokedGrants.size > 1000) {
            const oldest = this.#revokedGrants.values().next().value;
            if (oldest !== undefined) this.#revokedGrants.delete(oldest);
        }
    }
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
