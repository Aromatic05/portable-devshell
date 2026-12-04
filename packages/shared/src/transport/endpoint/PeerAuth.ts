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
        channel.close(error instanceof Error ? error : new Error(String(error)));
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
        grant,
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
            message: { targetNonce, targetProof },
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
    // Promote Route.peers strictly before sending `{ authenticated: true }`.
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
    grant: PeerGrant,
    signal?: AbortSignal,
): Promise<Record<string, unknown>> {
    const replyPromise = nextEnvelope(codec, signal);
    await codec.send(envelope);
    const replyEnv = await replyPromise;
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
