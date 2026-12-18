import { Errors } from "../../../util/Errors.js";
import type { Envelope, EnvelopeCodec } from "../../envelope/Codec.js";
import type { Packet } from "../../packet/Packet.js";
import { isSecurePacket } from "../../envelope/Wire.js";
import { SecurePeer, type SignedPeerCredential } from "../SecurePeer.js";
import type { Address, Host, PortName } from "../Address.js";
import type { Channel } from "../channel/Channel.js";
import {
    isPeerScopeExpired,
    PEER_AUTH_PORT,
    PEER_PING_METHOD,
    type PeerScope,
} from "../PeerGrant.js";

export const PEER_PROMOTION_PORT = "transport";
export const PEER_PROMOTION_METHOD = "transport.peer.promote";
export type ExternalForwardResult = "forwarded" | "denied" | "unroutable";
export interface ExternalForwarder {
    canReach?(host: Host): boolean;
    forward(envelope: Envelope): Promise<ExternalForwardResult>;
}

export type PacketListener = (
    packet: Packet,
    source: Address,
    destination: Address,
    incoming?: Channel,
) => Promise<void> | void;

export class Connection {
    readonly local: Address;
    readonly remote: Address;
    readonly #port: Port;
    readonly #direct?: { codec: EnvelopeCodec; channel: Channel };

    constructor(
        port: Port,
        remote: Address,
        local: Address = port.local,
        direct?: { codec: EnvelopeCodec; channel: Channel },
    ) {
        this.#port = port;
        this.#direct = direct;
        this.local = local;
        this.remote = remote;
    }

    get channel(): Channel | undefined {
        return this.#direct?.channel;
    }

    retain(incoming?: Channel): Connection {
        if (incoming !== undefined)
            return this.#port.connectIncoming(
                this.remote.host,
                this.remote.port,
                this.local,
                incoming,
            );
        if (this.#direct !== undefined) return this;
        return this.#port.retain(this.remote, this.local);
    }

    get connected(): boolean {
        return (
            !this.#port.closed &&
            (this.#direct === undefined
                ? this.#port.canReach(this.remote)
                : !this.#direct.channel.closed)
        );
    }

    send(packet: Packet): Promise<void> {
        if (!this.connected) throw new Error("Connection is closed.");
        if (this.#direct !== undefined)
            return this.#port.sendVia(this.#direct.codec, this.remote, packet, this.local);
        return this.#port.send(this.remote, packet, this.local);
    }

    onPacket(listener: (packet: Packet, incoming?: Channel) => Promise<void> | void): () => void {
        return this.#port.onPacket((packet, source, destination, incoming) => {
            if (
                (this.#direct === undefined || incoming === this.#direct.channel) &&
                source.host === this.remote.host &&
                source.port === this.remote.port &&
                destination.host === this.local.host &&
                destination.port === this.local.port
            )
                return listener(packet, incoming);
        });
    }

    onClose(listener: (error?: Error) => void): () => void {
        const offPort = this.#port.onClose(listener);
        const offRoute =
            this.#direct === undefined
                ? this.#port.onUnreachable(this.remote, listener)
                : this.#direct.codec.onClose(listener);
        return () => {
            offPort();
            offRoute();
        };
    }
}

export class Port {
    readonly local: Address;
    readonly #closeListeners = new Set<(error?: Error) => void>();
    readonly #listeners = new Set<PacketListener>();
    readonly #route: Route;
    readonly #unbind: () => void;
    #closed = false;

    constructor(route: Route, local: Address, unbind: () => void) {
        this.#route = route;
        this.local = local;
        this.#unbind = unbind;
    }

    get closed(): boolean {
        return this.#closed;
    }

    connect(host: Host, port: PortName = this.local.port, local: Address = this.local): Connection {
        return new Connection(this, { host, port }, local);
    }

    connectVia(
        host: Host,
        port: PortName,
        codec: EnvelopeCodec,
        channel: Channel,
        local: Address = this.local,
    ): Connection {
        return new Connection(this, { host, port }, local, { codec, channel });
    }

    connectIncoming(host: Host, port: PortName, local: Address, incoming: Channel): Connection {
        const codec = this.#route.codecFor(incoming);
        if (codec === undefined) throw new Error("Incoming Channel is unavailable.");
        return this.connectVia(host, port, codec, incoming, local);
    }

    retain(remote: Address, local: Address): Connection {
        const direct = this.#route.directFor(remote);
        return new Connection(this, remote, local, direct);
    }

    canReach(dest: Address): boolean {
        return this.#route.canReach(dest);
    }

    onClose(listener: (error?: Error) => void): () => void {
        if (this.#closed) {
            queueMicrotask(() => listener());
            return () => undefined;
        }
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    onUnreachable(dest: Address, listener: (error?: Error) => void): () => void {
        return this.#route.onUnreachable(dest, listener);
    }

    send(dest: Address, packet: Packet, source: Address = this.local): Promise<void> {
        if (this.#closed) throw new Error("Port is closed.");
        return this.#route.send(source, dest, packet);
    }

    sendVia(codec: EnvelopeCodec, dest: Address, packet: Packet, source: Address): Promise<void> {
        if (this.#closed) throw new Error("Port is closed.");
        return this.#route.sendVia(codec, { source, dest, packet });
    }

    broadcast(port: PortName, packet: Packet): Promise<void> {
        return this.send({ host: "*", port }, packet);
    }

    onPacket(listener: PacketListener): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#listeners.clear();
        this.#unbind();
        const listeners = [...this.#closeListeners];
        this.#closeListeners.clear();
        for (const listener of listeners) listener();
    }

    async receive(
        packet: Packet,
        source: Address,
        destination: Address = this.local,
        incoming?: Channel,
    ): Promise<void> {
        for (const listener of this.#listeners)
            await listener(packet, source, destination, incoming);
    }
}

export class Route {
    readonly #localHost?: Host;
    #secure?: SecurePeer;
    readonly #secureHosts = new Set<Host>();
    readonly #authorizeForward?: (
        envelope: Envelope,
        incoming?: Channel,
    ) => Promise<boolean> | boolean;
    readonly #ports = new Map<Host, Map<PortName, Port>>();
    readonly #peers = new Map<Host, EnvelopeCodec>();
    readonly #externalRoutes = new Map<Host, (envelope: Envelope) => Promise<void>>();
    #externalForwarder?: ExternalForwarder;
    readonly #incomingCodecs = new WeakMap<Channel, EnvelopeCodec>();
    // A second channel from the same Host is a candidate until the existing
    // channel actually closes. Verifier replies use their incoming channel.
    readonly #peerCandidates = new Map<
        Host,
        Map<
            EnvelopeCodec,
            {
                channel: Channel;
                wasActive: boolean;
            }
        >
    >();
    readonly #acceptedChannels = new WeakMap<EnvelopeCodec, Channel>();
    readonly #peerScopes = new WeakMap<EnvelopeCodec, PeerScope>();
    readonly #reachability = new Set<{
        dest: Address;
        listener: (error?: Error) => void;
        reachable: boolean;
    }>();
    #gateway?: EnvelopeCodec;

    constructor(
        localHost?: Host,
        authorizeForward?: (envelope: Envelope, incoming?: Channel) => Promise<boolean> | boolean,
    ) {
        this.#localHost = localHost;
        this.#authorizeForward = authorizeForward;
    }

    #identity(): SecurePeer {
        if (!this.#localHost) throw new Error("A secure route requires a local identity.");
        return (this.#secure ??= new SecurePeer(this.#localHost));
    }

    securePublicKey(): Promise<string> {
        return this.#identity().publicKey();
    }

    async installCredential(input: SignedPeerCredential, replaceAuthority = false): Promise<void> {
        const c = await this.#identity().install(input, replaceAuthority);
        this.#secureHosts.add(c.initiatorHost === this.#localHost ? c.targetHost : c.initiatorHost);
    }

    resetCredentials(): void {
        this.#secure?.reset();
        this.#secure = undefined;
        this.#secureHosts.clear();
    }

    revokeCredential(grantId: string, expiresAt?: number): void {
        this.#secure?.revoke(grantId, expiresAt);
    }

    #invalidate(envelope: Envelope, channel?: Channel): void {
        // Local notification only: never send an unauthenticated error to a peer.
        queueMicrotask(() => {
            void this.#ports
                .get(envelope.dest.host)
                ?.get(envelope.dest.port)
                ?.receive(envelope.packet, envelope.source, envelope.dest, channel)
                .catch(() => undefined);
        });
    }

    #protect(envelope: Envelope, channel?: Channel): Promise<Envelope> {
        if (
            this.#secureHosts.has(envelope.dest.host) &&
            !isSecurePacket(envelope.packet) &&
            !isPeerLivenessPing(envelope)
        )
            return this.#identity().seal(envelope, (failed) => this.#invalidate(failed, channel));
        return Promise.resolve(envelope);
    }

    async sendVia(codec: EnvelopeCodec, envelope: Envelope): Promise<void> {
        const channel = this.#acceptedChannels.get(codec);
        if (channel?.closed) throw new Error("Channel is closed.");
        const protectedEnvelope = await this.#protect(envelope, channel);
        if (
            this.#peerScopes.has(codec) &&
            !isSecurePacket(protectedEnvelope.packet) &&
            !isPeerLivenessPing(protectedEnvelope)
        ) {
            if (protectedEnvelope !== envelope) {
                void this.#secure?.rollbackSend(protectedEnvelope, envelope);
            }
            throw new Error("Verified peer links require a secure Envelope.");
        }
        try {
            await codec.send(protectedEnvelope);
        } catch (error) {
            if (protectedEnvelope !== envelope) {
                await this.#secure?.rollbackSend(protectedEnvelope, envelope);
            }
            throw error;
        }
    }

    directFor(dest: Address): { codec: EnvelopeCodec; channel: Channel } | undefined {
        if (this.#ports.get(dest.host)?.has(dest.port)) return undefined;
        const peer = this.#activePeerFor(dest.host);
        const codec = peer ?? this.#gateway;
        if (codec === undefined) return undefined;
        return { codec, channel: this.#acceptedChannels.get(codec)! };
    }

    codecFor(channel: Channel): EnvelopeCodec | undefined {
        return this.#incomingCodecs.get(channel);
    }

    hasPeer(host: Host): boolean {
        return this.#activePeerFor(host) !== undefined;
    }

    peerScopeFor(host: Host): PeerScope | undefined {
        const codec = this.#activePeerFor(host);
        return codec === undefined ? undefined : this.#peerScopes.get(codec);
    }

    peerScopeForChannel(channel: Channel): PeerScope | undefined {
        const codec = this.#incomingCodecs.get(channel);
        return codec === undefined ? undefined : this.#peerScopes.get(codec);
    }

    /**
     * Registers an authenticated direct peer channel for a specific host.
     * A verified physical link carries opaque ciphertext and neighbour-local
     * liveness only. Unscoped dedicated channels retain their existing contract.
     */
    registerPeer(
        host: Host,
        codec: EnvelopeCodec,
        channel: Channel,
        scope?: PeerScope,
        lifecycle?: { detached?(host: Host, error?: Error): void },
    ): () => void {
        if (scope !== undefined && scope.peerHost !== host) {
            throw new Error(
                `Peer scope host ${scope.peerHost} does not match registered host ${host}.`,
            );
        }
        this.#incomingCodecs.set(channel, codec);
        this.#acceptedChannels.set(codec, channel);
        if (scope !== undefined) {
            this.#peerScopes.set(codec, scope);
            this.#secureHosts.add(host);
        }
        const previous = this.#peers.get(host);
        const previousChannel =
            previous === undefined ? undefined : this.#acceptedChannels.get(previous);
        this.#peers.set(host, codec);
        this.#refreshReachability();
        if (previous !== undefined && previous !== codec) {
            // Close superseded direct peer codec and underlying channel
            // asynchronously so in-flight promotion completes cleanly without
            // leaking child transport resources.
            const replacedError = new Error(`Peer route for ${host} replaced.`);
            queueMicrotask(() => {
                previous.close(replacedError);
                previousChannel?.close(replacedError);
            });
        }

        let detached = false;
        const detach = (error?: Error) => {
            if (detached) return;
            detached = true;
            this.#incomingCodecs.delete(channel);
            this.#peerScopes.delete(codec);
            if (this.#peers.get(host) === codec) {
                this.#peers.delete(host);
            }
            lifecycle?.detached?.(host, error);
            this.#refreshReachability(error);
        };

        const offEnvelope = codec.onEnvelope((envelope) => {
            if (
                scope !== undefined &&
                (isPeerScopeExpired(scope) ||
                    (!isSecurePacket(envelope.packet) &&
                        !(
                            envelope.source.host === host &&
                            envelope.dest.host === this.#localHost &&
                            isPeerLivenessPing(envelope)
                        )))
            )
                return;
            void this.#dispatch(envelope, codec, channel).catch((error) => {
                if (!isSecurePacket(envelope.packet)) codec.close(Errors.toError(error));
            });
        });
        const offClose = codec.onClose(detach);
        return () => {
            offEnvelope();
            offClose();
            detach();
        };
    }

    revokePeer(host: Host, grantId?: string, reason?: string): boolean {
        const codec = this.#peers.get(host);
        if (codec === undefined) return false;
        if (grantId !== undefined) {
            const scope = this.#peerScopes.get(codec);
            if (scope?.grantId !== grantId) return false;
        }
        this.#peers.delete(host);
        const channel = this.#acceptedChannels.get(codec);
        if (channel !== undefined) {
            this.#incomingCodecs.delete(channel);
        }
        this.#peerScopes.delete(codec);
        const error = new Error(reason ?? `Peer route for ${host} revoked.`);
        codec.close(error);
        channel?.close(error);
        this.#refreshReachability(error);
        return true;
    }

    bind(host: Host, port: PortName): Port {
        let ports = this.#ports.get(host);
        if (ports === undefined) {
            ports = new Map();
            this.#ports.set(host, ports);
        }
        if (ports.has(port)) throw new Error(host + ":" + port + " is already bound.");
        const binding = new Port(this, { host, port }, () => {
            ports!.delete(port);
            if (ports!.size === 0) this.#ports.delete(host);
            this.#refreshReachability();
        });
        ports.set(port, binding);
        this.#refreshReachability();
        return binding;
    }

    canReach(dest: Address): boolean {
        return (
            this.#ports.get(dest.host)?.has(dest.port) === true ||
            (dest.host !== "*" && this.#ports.get("*")?.has(dest.port) === true) ||
            this.#activePeerFor(dest.host) !== undefined ||
            this.#externalRoutes.has(dest.host) ||
            this.#externalForwarder?.canReach?.(dest.host) === true ||
            this.#gateway !== undefined
        );
    }

    /**
     * Registers a transparent Envelope-level external route for `host` (used by
     * Control to bridge separate Worker/Client Endpoints into one unified
     * Envelope routing table for RPC, Event, and Stream traffic).
     */
    registerExternalRoute(host: Host, forward: (envelope: Envelope) => Promise<void>): () => void {
        this.#externalRoutes.set(host, forward);
        this.#refreshReachability();
        return () => {
            if (this.#externalRoutes.get(host) === forward) {
                this.#externalRoutes.delete(host);
                this.#refreshReachability();
            }
        };
    }

    /**
     * Sets an O(N) star-topology external forwarder invoked when an Envelope
     * has no local port, direct peer, or static external route.
     */
    setExternalForwarder(
        forwarder?: ExternalForwarder | ((envelope: Envelope) => Promise<ExternalForwardResult>),
    ): void {
        this.#externalForwarder =
            typeof forwarder === "function" ? { forward: forwarder } : forwarder;
        this.#refreshReachability();
    }

    /**
     * Dispatches a raw Envelope from another bridged Endpoint into this Route.
     * Enforces single-hop termination: forwarded envelopes only deliver to local
     * ports, directly attached peers, or this Route's gateway, never re-entering
     * external routes or forwarders. Local port callbacks run on a microtask so
     * stream.open() cannot deadlock with an in-process onOpen handler; wire sends
     * propagate errors directly to the caller.
     */
    forwardEnvelope(envelope: Envelope): Promise<void> {
        if (envelope.dest.host === "*") {
            return Promise.reject(
                new Error("External envelope forwarding does not permit wildcard destinations."),
            );
        }
        return this.#dispatch(envelope, undefined, undefined, true);
    }

    onUnreachable(dest: Address, listener: (error?: Error) => void): () => void {
        const watcher = {
            dest,
            listener,
            reachable: this.canReach(dest),
        };
        this.#reachability.add(watcher);
        return () => this.#reachability.delete(watcher);
    }

    /**
     * Explicitly binds an already-attached incoming channel as the active peer
     * route for `host` after application-level session ownership is verified.
     */
    bindPeerHost(host: Host, channel: Channel): boolean {
        const codec = this.#incomingCodecs.get(channel);
        if (codec === undefined) return false;
        this.#peers.set(host, codec);
        this.#refreshReachability();
        return true;
    }

    attach(
        codec: EnvelopeCodec,
        channel: Channel,
        lifecycle?: { attached(host: Host): void; detached(host: Host): void },
        preserveExisting = false,
        authorizePromotion?: (host: Host, channel: Channel) => boolean,
        authorizePeerHost?: (host: Host, channel: Channel) => boolean,
    ): () => void {
        const hosts = new Set<Host>();
        this.#incomingCodecs.set(channel, codec);
        this.#acceptedChannels.set(codec, channel);
        const detach = (error?: Error) => {
            this.#incomingCodecs.delete(channel);
            for (const host of hosts) {
                const candidates = this.#peerCandidates.get(host);
                if (this.#peers.get(host) === codec) {
                    const replacement = [...(candidates ?? [])].find(
                        ([, entry]) =>
                            entry.wasActive || authorizePromotion?.(host, entry.channel) === true,
                    )?.[0];
                    if (replacement !== undefined) {
                        candidates!.delete(replacement);
                        this.#peers.set(host, replacement);
                    } else {
                        this.#peers.delete(host);
                    }
                } else {
                    candidates?.delete(codec);
                }
                if (candidates?.size === 0) this.#peerCandidates.delete(host);
                lifecycle?.detached(host);
            }
            hosts.clear();
            this.#refreshReachability(error);
        };
        const offEnvelope = codec.onEnvelope((envelope) => {
            if (isSecurePacket(envelope.packet)) {
                const authenticated = [...hosts].some(
                    (host) =>
                        this.#peers.get(host) === codec &&
                        (authorizePeerHost === undefined || authorizePeerHost(host, channel)),
                );
                if (authenticated)
                    void this.#dispatch(envelope, codec, channel).catch(() => undefined);
                return;
            }
            if (!hosts.has(envelope.source.host)) {
                hosts.add(envelope.source.host);
                lifecycle?.attached(envelope.source.host);
            }
            const host = envelope.source.host;
            const packet = envelope.packet as {
                protocol?: string;
                type?: string;
                method?: string;
                id?: string;
            } | null;
            const promote =
                packet?.protocol === "rpc" &&
                packet.type === "request" &&
                packet.method === PEER_PROMOTION_METHOD &&
                typeof packet.id === "string" &&
                envelope.source.port === PEER_PROMOTION_PORT &&
                envelope.dest.port === PEER_PROMOTION_PORT;
            const active = this.#peers.get(host);
            if (
                promote &&
                preserveExisting &&
                active !== codec &&
                authorizePromotion?.(host, channel) !== true
            ) {
                void codec
                    .send({
                        source: envelope.dest,
                        dest: envelope.source,
                        packet: {
                            protocol: "rpc",
                            type: "error",
                            id: packet.id,
                            error: {
                                code: "transport.peerPromotionUnverified",
                                message: "Peer promotion requires an authorized candidate.",
                                retryable: false,
                            },
                        },
                    })
                    .catch((error) => codec.close(Errors.toError(error)));
                return;
            }
            const canBindHost = authorizePeerHost === undefined || authorizePeerHost(host, channel);
            if (!canBindHost) {
                // Host ownership is not yet authorized for this channel; do not
                // register or overwrite `#peers` (e.g. before server.hello or on
                // duplicate/spoofed host attempts). Local port delivery still runs
                // so handshake RPCs can negotiate or reject explicitly.
            } else if (!preserveExisting) {
                // Independent Control sessions may reuse a Host identity.
                // Retain the ordinary latest-peer behavior for those endpoints.
                this.#peers.set(host, codec);
            } else if (promote && active !== codec) {
                // The new gateway was verified before requesting promotion.
                // Retain the old channel for rollback until it closes.
                let candidates = this.#peerCandidates.get(host);
                if (candidates === undefined) {
                    candidates = new Map();
                    this.#peerCandidates.set(host, candidates);
                }
                candidates.delete(codec);
                if (active !== undefined) {
                    const oldChannel = this.#acceptedChannels.get(active);
                    if (oldChannel !== undefined)
                        candidates.set(active, { channel: oldChannel, wasActive: true });
                }
                this.#peers.set(host, codec);
            } else if (active === undefined && this.#peerCandidates.get(host) === undefined) {
                // An initial Host may bind on first traffic, but a Host with
                // existing candidates must pass promotion verification.
                this.#peers.set(host, codec);
            } else if (active !== codec) {
                let candidates = this.#peerCandidates.get(host);
                if (candidates === undefined) {
                    candidates = new Map();
                    this.#peerCandidates.set(host, candidates);
                }
                candidates.set(codec, {
                    channel,
                    wasActive: candidates.get(codec)?.wasActive ?? false,
                });
            }
            this.#refreshReachability();
            if (promote) {
                void codec
                    .send({
                        source: envelope.dest,
                        dest: envelope.source,
                        packet: {
                            protocol: "rpc",
                            type: "reply",
                            id: packet.id,
                            message: { promoted: true },
                        },
                    })
                    .catch((error) => codec.close(Errors.toError(error)));
            } else {
                void this.#dispatch(envelope, codec, channel).catch((error) =>
                    codec.close(Errors.toError(error)),
                );
            }
        });
        const offClose = codec.onClose(detach);
        return () => {
            offEnvelope();
            offClose();
            detach();
        };
    }

    gateway(codec: EnvelopeCodec, channel: Channel, staged = false): () => void {
        this.#incomingCodecs.set(channel, codec);
        this.#acceptedChannels.set(codec, channel);
        if (!staged) this.activateGateway(codec);
        const offEnvelope = codec.onEnvelope((envelope) => {
            // Only replies to candidate-specific verification calls may enter
            // the local routing table before cutover. Ordinary traffic stays
            // on the established gateway until handshake succeeds.
            if (staged && this.#gateway !== codec) {
                const packet = envelope.packet as { protocol?: string; type?: string } | null;
                if (
                    packet?.protocol !== "rpc" ||
                    (packet.type !== "reply" && packet.type !== "error")
                )
                    return;
            }
            void this.#dispatch(envelope, codec, channel).catch((error) => {
                if (!isSecurePacket(envelope.packet)) codec.close(Errors.toError(error));
            });
        });
        const offClose = codec.onClose((error) => {
            this.#incomingCodecs.delete(channel);
            if (this.#gateway === codec) {
                this.#gateway = undefined;
                this.#refreshReachability(error);
            }
        });
        return () => {
            offEnvelope();
            offClose();
            this.#incomingCodecs.delete(channel);
            if (this.#gateway === codec) {
                this.#gateway = undefined;
                this.#refreshReachability();
            }
        };
    }

    activateGateway(codec: EnvelopeCodec): void {
        this.#gateway = codec;
        this.#refreshReachability();
    }

    restoreGateway(codec: EnvelopeCodec): void {
        this.activateGateway(codec);
    }

    async send(source: Address, dest: Address, packet: Packet): Promise<void> {
        if (dest.host !== "*" && !this.canReach(dest)) {
            throw new Error(`No route for ${dest.host}:${dest.port}.`);
        }
        const plain: Envelope = { source, dest, packet };
        const protectedEnvelope = await this.#protect(plain);
        try {
            await this.#dispatch(protectedEnvelope);
        } catch (error) {
            if (protectedEnvelope !== plain) {
                await this.#secure?.rollbackSend(protectedEnvelope, plain);
            }
            throw error;
        }
    }

    async #receiveSecure(envelope: Envelope, channel?: Channel): Promise<void> {
        const secure = this.#secure;
        if (!secure) return;
        let inner: Envelope | undefined;
        try {
            inner = await secure.open(envelope, (failed) => this.#invalidate(failed, channel));
        } catch {
            return;
        }
        if (this.#secure !== secure) return;
        if (isSecurePacket(envelope.packet) && envelope.packet.kind === "init") {
            const ack = await secure.sealAck(envelope.packet.sessionId).catch(() => undefined);
            if (this.#secure !== secure) return;
            if (ack !== undefined) {
                void this.#dispatch(ack).catch(() => undefined);
            }
        }
        if (inner === undefined || this.#secure !== secure) return;
        this.#secureHosts.add(inner.source.host);
        await this.#ports
            .get(inner.dest.host)
            ?.get(inner.dest.port)
            ?.receive(inner.packet, inner.source, inner.dest, channel);
    }

    async #dispatch(
        envelope: Envelope,
        incoming?: EnvelopeCodec,
        channel?: Channel,
        bridged = false,
    ): Promise<void> {
        const packet = envelope.packet;
        const secure = isSecurePacket(packet);
        if (secure) {
            if (envelope.dest.host === this.#localHost) {
                return deliver(() => this.#receiveSecure(envelope, channel), bridged);
            }
            if (envelope.dest.host === "*" || packet.hops === 0) return;
            if (incoming !== undefined)
                envelope = { ...envelope, packet: { ...packet, hops: packet.hops - 1 } };
        } else if (
            (incoming !== undefined || bridged) &&
            this.#secureHosts.has(envelope.source.host) &&
            !isPeerLivenessPing(envelope)
        ) {
            return; // No downgrade of an authenticated logical peer to plaintext.
        }
        if (envelope.dest.host === "*") {
            const deliveries: Array<Promise<void> | void> = [];
            for (const [host, ports] of this.#ports) {
                if (host === "*") continue;
                if (host === envelope.source.host) continue;
                const port = ports.get(envelope.dest.port);
                if (port !== undefined)
                    deliveries.push(
                        port.receive(
                            envelope.packet,
                            envelope.source,
                            { host, port: envelope.dest.port },
                            channel,
                        ),
                    );
            }
            const canForwardBroadcast =
                incoming === undefined ||
                this.#authorizeForward === undefined ||
                (await this.#authorizeForward(envelope, channel));
            if (!canForwardBroadcast) {
                await Promise.all(deliveries);
                return;
            }
            for (const [host, peer] of this.#peers) {
                if (
                    host === envelope.source.host ||
                    peer === incoming ||
                    this.#peerScopes.has(peer)
                )
                    continue;
                deliveries.push(peer.send(envelope));
            }
            if (this.#gateway !== undefined && this.#gateway !== incoming)
                deliveries.push(this.#gateway.send(envelope));
            await Promise.all(deliveries);
            return;
        }

        const { source, dest } = envelope;
        const exact = secure ? undefined : this.#ports.get(dest.host)?.get(dest.port);
        if (exact !== undefined) {
            return deliver(() => exact.receive(envelope.packet, source, dest, channel), bridged);
        }

        const peer = this.#activePeerFor(dest.host);
        const direct = peer !== incoming ? peer : undefined;
        if (
            direct &&
            this.#peerScopes.has(direct) &&
            !secure &&
            !(source.host === this.#localHost && isPeerLivenessPing(envelope))
        ) {
            throw new Error("Verified peer links require a secure Envelope.");
        }
        const external =
            !bridged && direct === undefined ? this.#externalRoutes.get(dest.host) : undefined;
        const forwarder =
            !bridged &&
            direct === undefined &&
            external === undefined &&
            this.#externalForwarder?.canReach?.(dest.host) !== false
                ? this.#externalForwarder
                : undefined;
        const gateway = this.#gateway !== incoming ? this.#gateway : undefined;

        const deny = () =>
            incoming === undefined
                ? undefined
                : replyRouteFailure(
                      incoming,
                      envelope,
                      "permission_denied",
                      `Gateway forwarding denied from ${source.host} to ${dest.host}:${dest.port}.`,
                  );
        if (direct || external || forwarder || gateway) {
            if (
                incoming &&
                this.#authorizeForward &&
                !(await this.#authorizeForward(envelope, channel))
            ) {
                await deny();
                return;
            }
            if (direct) return direct.send(envelope);
            if (external) return external(envelope);
            if (forwarder) {
                const result = await forwarder.forward(envelope);
                if (result === "forwarded") return;
                if (result === "denied") {
                    await deny();
                    return;
                }
            }
            if (gateway) return gateway.send(envelope);
        }

        const fallback = secure ? undefined : this.#ports.get("*")?.get(dest.port);
        if (fallback !== undefined) {
            return deliver(() => fallback.receive(envelope.packet, source, dest, channel), bridged);
        }
        const message = `No route for ${dest.host}:${dest.port}.`;
        if (incoming !== undefined) {
            // A transit node has no authenticated business error to return
            // for a secure Envelope. Do not tear down the shared link.
            await replyRouteFailure(incoming, envelope, "route_not_found", message);
            return;
        }
        throw new Error(message);
    }

    #refreshReachability(error?: Error): void {
        for (const watcher of this.#reachability) {
            const reachable = this.canReach(watcher.dest);
            if (watcher.reachable && !reachable) watcher.listener(error);
            watcher.reachable = reachable;
        }
    }

    #activePeerFor(host: Host): EnvelopeCodec | undefined {
        const codec = this.#peers.get(host);
        if (codec === undefined) return undefined;
        const scope = this.#peerScopes.get(codec);
        if (scope !== undefined && isPeerScopeExpired(scope)) {
            this.revokePeer(host, scope.grantId, `Peer grant ${scope.grantId} expired.`);
            return undefined;
        }
        return codec;
    }
}

function isPeerLivenessPing(envelope: Envelope): boolean {
    if (envelope.dest.port !== PEER_AUTH_PORT || envelope.source.port !== PEER_AUTH_PORT) {
        return false;
    }
    const packet = envelope.packet as {
        protocol?: string;
        type?: string;
        method?: string;
    } | null;
    if (packet?.protocol !== "rpc") return false;
    return (
        (packet.type === "request" && packet.method === PEER_PING_METHOD) ||
        packet.type === "reply" ||
        packet.type === "error"
    );
}

async function replyRouteFailure(
    codec: EnvelopeCodec,
    envelope: Envelope,
    code: "permission_denied" | "route_not_found",
    message: string,
): Promise<void> {
    if (typeof envelope.packet !== "object" || envelope.packet === null) return;
    const packet = envelope.packet as Record<string, unknown>;
    if (typeof packet.id !== "string") return;
    if (packet.protocol === "rpc" && packet.type === "request") {
        await codec.send({
            source: envelope.dest,
            dest: envelope.source,
            packet: {
                protocol: "rpc",
                type: "error",
                id: packet.id,
                error: { code, message, retryable: false },
            },
        });
        return;
    }
    if (packet.protocol === "stream" && packet.type === "open") {
        await codec.send({
            source: envelope.dest,
            dest: envelope.source,
            packet: {
                protocol: "stream",
                type: "cancel",
                id: packet.id,
                error: { code, message, retryable: false },
            },
        });
    }
}

function deliver(callback: () => Promise<void> | void, deferred: boolean): Promise<void> | void {
    if (deferred) {
        queueMicrotask(() => {
            void Promise.resolve()
                .then(callback)
                .catch(() => undefined);
        });
        return;
    }
    return callback();
}
