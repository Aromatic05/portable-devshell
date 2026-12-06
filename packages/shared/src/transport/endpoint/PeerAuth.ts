import { EnvelopeCodec, type Envelope } from "../envelope/Codec.js";
import { FrameProtocol } from "../frame/Protocol.js";
import { FrameStreamChannel } from "../frame/Stream.js";
import { createTransportId, type Host } from "./Address.js";
import type { Channel } from "./channel/Channel.js";
import {
    computePeerAuthProof,
    generatePeerNonce,
    isPeerScopeExpired,
    PEER_AUTH_METHOD,
    PEER_AUTH_PORT,
    peerScopeFromGrant,
    verifyPeerAuthProof,
    type PeerGrant,
} from "./PeerGrant.js";

const ENVELOPE_SERVICE = "envelope";

export async function authenticatePeerChannel(options: {
    readonly localHost: Host;
    readonly grant: PeerGrant;
    readonly channel: Channel;
    readonly role: "opener" | "acceptor";
    readonly now?: () => number;
    readonly signal?: AbortSignal;
    readonly onOpenerVerified?: (frame: FrameProtocol, codec: EnvelopeCodec) => void;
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

        const queue = createEnvelopeQueue(codec);
        const startedAt = now();
        try {
            if (role === "opener") {
                await runInitiatorAuthHandshake(
                    localHost,
                    grant,
                    codec,
                    queue,
                    signal,
                    () => options.onOpenerVerified?.(frame, codec),
                );
            } else {
                await runTargetAuthHandshake(
                    localHost,
                    grant,
                    codec,
                    queue,
                    signal,
                    () => options.onTargetVerified?.(frame, codec),
                );
            }
        } finally {
            queue.detach();
        }
        const rttMs = Math.max(0, now() - startedAt);
        signal?.removeEventListener("abort", onAbort);
        return { frame, codec, rttMs };
    } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        frame.close();
        channel.close(error instanceof Error ? error : new Error(String(error)));
        throw error;
    }
}

async function runInitiatorAuthHandshake(
    localHost: Host,
    grant: PeerGrant,
    codec: EnvelopeCodec,
    queue: EnvelopeQueue,
    signal?: AbortSignal,
    onVerified?: () => void,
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
        queue,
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
        grant,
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
    const confirmPromise = queue.nextSync(signal, (replyEnv) => {
        const confirmReply = parseAuthReply(replyEnv, confirmId, grant);
        if (confirmReply.authenticated !== true) {
            throw new Error("Peer target rejected initiator authentication.");
        }
        // Detach the handshake listener and promote Route.peers synchronously
        // so any trailing envelopes decoded in the same chunk or next microtask
        // are delivered directly to Route without being dropped.
        queue.detach();
        onVerified?.();
        return confirmReply;
    });
    confirmPromise.catch(() => undefined);
    await codec.send({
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
    });
    await confirmPromise;
}

async function runTargetAuthHandshake(
    localHost: Host,
    grant: PeerGrant,
    codec: EnvelopeCodec,
    queue: EnvelopeQueue,
    signal?: AbortSignal,
    onVerified?: () => void,
): Promise<void> {
    if (localHost !== grant.targetHost) {
        throw new Error(
            `Target host ${localHost} does not match grant target ${grant.targetHost}.`,
        );
    }
    const challengeEnv = await queue.next(signal);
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
    const confirmPromise = queue.next(signal);
    confirmPromise.catch(() => undefined);
    await codec.send({
        source: { host: grant.targetHost, port: PEER_AUTH_PORT },
        dest: challengeEnv.source,
        packet: {
            protocol: "rpc",
            type: "reply",
            id: challengeReq.id,
            message: { targetNonce, targetProof },
        },
    });

    const confirmEnv = await confirmPromise;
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
    // Promote Route.peers strictly before sending `{ authenticated: true }`.
    queue.detach();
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
    queue: EnvelopeQueue,
    envelope: Envelope,
    requestId: string,
    grant: PeerGrant,
    signal?: AbortSignal,
): Promise<Record<string, unknown>> {
    const replyPromise = queue.next(signal);
    replyPromise.catch(() => undefined);
    await codec.send(envelope);
    const replyEnv = await replyPromise;
    return parseAuthReply(replyEnv, requestId, grant);
}

function parseAuthReply(
    replyEnv: Envelope,
    requestId: string,
    grant: PeerGrant,
): Record<string, unknown> {
    if (
        replyEnv.source.host !== grant.targetHost ||
        replyEnv.dest.host !== grant.initiatorHost ||
        replyEnv.source.port !== PEER_AUTH_PORT ||
        replyEnv.dest.port !== PEER_AUTH_PORT
    ) {
        throw new Error("Unexpected peer auth reply envelope addressing.");
    }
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

interface EnvelopeQueue {
    next(signal?: AbortSignal): Promise<Envelope>;
    nextSync<T>(
        signal: AbortSignal | undefined,
        handle: (envelope: Envelope) => T,
    ): Promise<T>;
    detach(): void;
}

function createEnvelopeQueue(codec: EnvelopeCodec): EnvelopeQueue {
    const buffered: Envelope[] = [];
    let closed = false;
    let closeError: Error | undefined;
    let detached = false;
    let waiter:
        | {
              readonly resolve: (envelope: Envelope) => void;
              readonly reject: (error: Error) => void;
              readonly cleanup: () => void;
          }
        | undefined;

    const offEnv = codec.onEnvelope((envelope) => {
        if (detached) return;
        if (waiter !== undefined) {
            const active = waiter;
            waiter = undefined;
            active.cleanup();
            active.resolve(envelope);
            return;
        }
        buffered.push(envelope);
    });
    const offClose = codec.onClose((error) => {
        closed = true;
        closeError = error;
        if (waiter !== undefined) {
            const active = waiter;
            waiter = undefined;
            active.cleanup();
            active.reject(
                error ?? new Error("Peer channel closed during authentication."),
            );
        }
    });

    const detach = () => {
        if (detached) return;
        detached = true;
        offEnv();
        offClose();
        if (waiter !== undefined) {
            const active = waiter;
            waiter = undefined;
            active.cleanup();
            active.reject(new Error("Peer authentication queue detached."));
        }
    };

    const nextSync = <T>(
        signal: AbortSignal | undefined,
        handle: (envelope: Envelope) => T,
    ): Promise<T> => {
        if (signal?.aborted) {
            return Promise.reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new Error("Peer authentication aborted."),
            );
        }
        if (buffered.length > 0) {
            const envelope = buffered.shift()!;
            try {
                return Promise.resolve(handle(envelope));
            } catch (error) {
                return Promise.reject(
                    error instanceof Error ? error : new Error(String(error)),
                );
            }
        }
        if (closed) {
            return Promise.reject(
                closeError ?? new Error("Peer channel closed during authentication."),
            );
        }
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                if (waiter !== undefined) {
                    const active = waiter;
                    waiter = undefined;
                    active.cleanup();
                }
                reject(
                    signal?.reason instanceof Error
                        ? signal.reason
                        : new Error("Peer authentication aborted."),
                );
            };
            const cleanup = () => {
                signal?.removeEventListener("abort", onAbort);
            };
            waiter = {
                cleanup,
                resolve: (envelope) => {
                    try {
                        resolve(handle(envelope));
                    } catch (error) {
                        reject(
                            error instanceof Error ? error : new Error(String(error)),
                        );
                    }
                },
                reject,
            };
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    };

    return {
        next: (signal) => nextSync(signal, (envelope) => envelope),
        nextSync,
        detach,
    };
}

function readRequiredString(value: unknown, field: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Peer auth field ${field} must be a non-empty string.`);
    }
    return value;
}
