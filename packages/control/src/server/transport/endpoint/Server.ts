import { randomUUID } from "node:crypto";

import {
    Endpoint,
    isSecurePacket,
    Rpc,
    Stream,
    createRemoteError,
    toRemoteErrorBody,
    type Channel,
    type ControlClientKind,
    type ControlHostDefinition,
    type ControlPortContext,
    type ControlPortDefinition,
    type JsonValue,
    type MessageStream,
    type Port,
    type RpcContext,
    controlErrorCodes,
} from "@portable-devshell/shared";
import {
    negotiateControlProtocol,
    readControlHelloRequest,
} from "../../Protocol.js";
import type {
    ControlAcceptedChannel,
    ControlTransportAdmission,
    ControlTransportListener,
} from "../channel/Listener.js";

export interface ControlTransportRouteProvider {
    hosts(): readonly ControlHostDefinition[];
    onChange(listener: () => void): () => void;
}

export interface ControlTransportServerOptions {
    authorizeForward?: (envelope: {
        readonly source: { readonly host: string; readonly port: string };
        readonly dest: { readonly host: string; readonly port: string };
        readonly packet?: unknown;
    }) => Promise<boolean> | boolean;
    listeners: readonly ControlTransportListener[];
    onConnectionDetached?: (connectionId: string) => void;
    onSessionNegotiated?: (session: {
        readonly connectionId: string;
        readonly host: string;
        readonly peer: ControlClientKind;
    }) => void;
    routes: ControlTransportRouteProvider;
}

interface Session {
    readonly admission: ControlTransportAdmission;
    readonly connectionId: string;
    readonly disconnected: AbortController;
    peer?: ControlClientKind;
    pending?: {
        peer: ControlClientKind;
        protocolVersion: string;
        requestId: string;
    };
    protocolVersion?: string;
}

interface PreparedContext {
    readonly context: ControlPortContext;
    finish(ok: boolean): void;
}

interface BoundPort {
    readonly port: Port;
    readonly rpc: Rpc;
    readonly stream: Stream;
    readonly offOpen: () => void;
    update(definition: ControlPortDefinition): void;
    withdraw(): void;
}

interface ActiveConnection {
    readonly channel: Channel;
    detach?: () => void;
}

export class ControlTransportServer {
    readonly #endpoint: Endpoint;
    readonly #ports = new Map<string, BoundPort>();
    readonly #sessions = new Map<Channel, Map<string, Session>>();
    readonly #hostOwners = new Map<
        string,
        { readonly channel: Channel; readonly connectionId: string }
    >();
    readonly #connections = new Set<ActiveConnection>();
    readonly #onConnectionDetached: (connectionId: string) => void;
    readonly #onSessionNegotiated?: ControlTransportServerOptions["onSessionNegotiated"];
    readonly #routes: ControlTransportRouteProvider;
    #unsubscribeRoutes?: () => void;
    #listeners: ControlTransportListener[];
    readonly #startedListeners: ControlTransportListener[] = [];
    #closePromise?: Promise<void>;
    #startPromise?: Promise<void>;
    #started = false;
    #stopping = false;

    constructor(options: ControlTransportServerOptions) {
        if (options.listeners.length === 0)
            throw new Error(
                "Control transport server requires at least one listener.",
            );
        this.#listeners = [...options.listeners];
        this.#endpoint = new Endpoint({
            host: "server",
            authorizePeerHost: (host, channel) =>
                this.#hostOwners.get(host)?.channel === channel,
            authorizeForward: (envelope, incoming) => {
                if (
                    incoming !== undefined &&
                    (isSecurePacket(envelope.packet)
                        ? ![...this.#hostOwners.values()].some((owner) => owner.channel === incoming)
                        : this.#hostOwners.get(envelope.source.host)?.channel !== incoming)
                ) {
                    return false;
                }
                return options.authorizeForward === undefined
                    ? true
                    : options.authorizeForward(envelope);
            },
        });
        this.#onConnectionDetached =
            options.onConnectionDetached ?? (() => undefined);
        this.#onSessionNegotiated = options.onSessionNegotiated;
        this.#routes = options.routes;
        this.#syncPorts();
    }

    async start(): Promise<void> {
        if (this.#startPromise !== undefined) return await this.#startPromise;
        const start = this.#startAfterClose();
        this.#startPromise = start;
        try {
            await start;
        } finally {
            if (this.#startPromise === start) this.#startPromise = undefined;
        }
    }

    registerExternalRoute(
        host: string,
        forward: (envelope: Parameters<Endpoint["forwardEnvelope"]>[0]) => Promise<void>,
    ): () => void {
        return this.#endpoint.registerExternalRoute(host, forward);
    }

    setExternalForwarder(
        forwarder?: Parameters<Endpoint["setExternalForwarder"]>[0],
    ): void {
        this.#endpoint.setExternalForwarder(forwarder);
    }

    forwardEnvelope(
        envelope: Parameters<Endpoint["forwardEnvelope"]>[0],
    ): Promise<void> {
        return this.#endpoint.forwardEnvelope(envelope);
    }

    async #startAfterClose(): Promise<void> {
        const close = this.#closePromise;
        if (close !== undefined) await close;
        if (this.#started) return;
        if (this.#startedListeners.length > 0) await this.#closeListeners();
        await this.#startInternal();
    }

    async close(): Promise<void> {
        this.#stopping = true;
        if (this.#closePromise !== undefined) return await this.#closePromise;
        const close = this.#closeAfterStart();
        this.#closePromise = close;
        try {
            await close;
        } finally {
            if (this.#closePromise === close) this.#closePromise = undefined;
        }
    }

    async replaceListener(
        previous: ControlTransportListener,
        next: ControlTransportListener,
    ): Promise<void> {
        if (!this.#started)
            throw new Error("Control transport server is not started.");
        const index = this.#listeners.indexOf(previous);
        if (index < 0 || !this.#startedListeners.includes(previous))
            throw new Error("Control transport listener is not active.");

        const accept = (connection: ControlAcceptedChannel) =>
            void this.#accept(connection);
        await next.start(accept);
        try {
            await previous.close();
        } catch (error) {
            const rollbackFailures: unknown[] = [];
            await next.close().catch((rollbackError) => {
                rollbackFailures.push(rollbackError);
                if (!this.#startedListeners.includes(next))
                    this.#startedListeners.push(next);
            });
            await previous.start(accept).catch((rollbackError) => {
                rollbackFailures.push(rollbackError);
            });
            if (rollbackFailures.length > 0)
                throw new AggregateError(
                    [error, ...rollbackFailures],
                    "Control transport listener replacement failed and rollback was incomplete.",
                );
            throw error;
        }
        this.#listeners[index] = next;
        const startedIndex = this.#startedListeners.indexOf(previous);
        this.#startedListeners[startedIndex] = next;
    }

    async #startInternal(): Promise<void> {
        this.#stopping = false;
        this.#subscribeRoutes();
        try {
            for (const listener of this.#listeners) {
                await listener.start(
                    (connection) => void this.#accept(connection),
                );
                this.#startedListeners.push(listener);
            }
            this.#started = true;
        } catch (error) {
            this.#stopping = true;
            this.#unsubscribeRouteChanges();
            this.#closeConnections();
            try {
                await this.#closeListeners();
            } catch (closeError) {
                throw new AggregateError(
                    [error, closeError],
                    "Control transport server failed to start and clean up.",
                );
            }
            throw error;
        }
    }

    async #closeAfterStart(): Promise<void> {
        await this.#startPromise?.catch(() => undefined);
        await this.#closeInternal();
    }

    async #closeInternal(): Promise<void> {
        this.#stopping = true;
        this.#unsubscribeRouteChanges();
        this.#closeConnections();
        try {
            await this.#closeListeners();
        } finally {
            this.#started = false;
        }
    }

    #subscribeRoutes(): void {
        if (this.#unsubscribeRoutes !== undefined) return;
        this.#syncPorts();
        this.#unsubscribeRoutes = this.#routes.onChange(() =>
            this.#syncPorts(),
        );
    }

    #unsubscribeRouteChanges(): void {
        this.#unsubscribeRoutes?.();
        this.#unsubscribeRoutes = undefined;
    }

    #closeConnections(): void {
        for (const connection of this.#connections) {
            connection.detach?.();
            connection.channel.close();
        }
        this.#connections.clear();
    }

    async #closeListeners(): Promise<void> {
        const failures: unknown[] = [];
        const listeners = this.#startedListeners.splice(0);
        const failed = new Set<ControlTransportListener>();
        for (const listener of [...listeners].reverse())
            await listener.close().catch((error) => {
                failed.add(listener);
                failures.push(error);
            });
        for (const listener of listeners)
            if (failed.has(listener)) this.#startedListeners.push(listener);
        if (failures.length > 0)
            throw new AggregateError(
                failures,
                "Control transport listeners failed to close.",
            );
    }

    async #accept({
        admission,
        channel,
    }: ControlAcceptedChannel): Promise<void> {
        if (this.#stopping) {
            channel.close(new Error("Control transport server is stopping."));
            return;
        }
        const active: ActiveConnection = { channel };
        const sessions = new Map<string, Session>();
        this.#sessions.set(channel, sessions);
        this.#connections.add(active);
        const detached = (host: string) => {
            const session = sessions.get(host);
            if (session === undefined) return;
            session.pending = undefined;
            session.disconnected.abort(new Error("Control connection closed."));
            sessions.delete(host);
            if (this.#hostOwners.get(host)?.connectionId === session.connectionId) {
                this.#hostOwners.delete(host);
            }
            this.#onConnectionDetached(session.connectionId);
        };
        channel.onClose(() => {
            for (const host of sessions.keys()) detached(host);
            this.#sessions.delete(channel);
            this.#connections.delete(active);
        });
        try {
            active.detach = await this.#endpoint.accept(channel, {
                attached: (host) => {
                    sessions.set(host, {
                        admission,
                        connectionId: randomUUID(),
                        disconnected: new AbortController(),
                    });
                },
                detached,
            });
        } catch (error) {
            channel.close(
                error instanceof Error ? error : new Error(String(error)),
            );
            return;
        }
    }

    #syncPorts(): void {
        const definitions = new Map<
            string,
            { host: string; port: ControlPortDefinition }
        >();
        for (const host of this.#routes.hosts())
            for (const port of host.ports)
                definitions.set(`${host.host}\u0000${port.name}`, {
                    host: host.host,
                    port,
                });

        for (const [key, bound] of this.#ports)
            if (!definitions.has(key)) {
                bound.withdraw();
            }

        for (const [key, definition] of definitions) {
            const bound = this.#ports.get(key);
            if (bound !== undefined) {
                bound.update(definition.port);
                continue;
            }
            const port = this.#endpoint.bind(
                definition.port.name,
                definition.host,
            );
            const rpc = new Rpc(port);
            const stream = new Stream(port);
            let operations = new Map(
                definition.port.operations.map((operation) => [operation.name, operation.handle]),
            );
            let streamHandlers = new Map(
                (definition.port.streams ?? []).map((operation) => [operation.name, operation.handle]),
            );
            let active = 0;
            let withdrawn = false;
            const disposeWithdrawn = () => {
                if (!withdrawn || active !== 0) return;
                offOpen();
                stream.close();
                rpc.close();
                port.close();
                this.#ports.delete(key);
            };
            const registered = new Map<string, () => void>();
            const register = (name: string) => {
                registered.set(name, rpc.handle(name, async (payload: unknown, rpc: RpcContext) => {
                    const operation = operations.get(name)!;
                    const prepared = this.#context(
                        rpc.local.host,
                        definition.port.name,
                        name,
                        payload as JsonValue | undefined,
                        rpc,
                    );
                    active += 1;
                    rpc.afterReply(() => {
                        active -= 1;
                        disposeWithdrawn();
                    });
                    try {
                        const result = await operation(
                            {
                                id: rpc.requestId,
                                name,
                                ...(payload === undefined
                                    ? {}
                                    : { payload: payload as JsonValue }),
                            },
                            prepared.context,
                        );
                        prepared.finish(true);
                        return result;
                    } catch (error) {
                        prepared.finish(false);
                        throw error;
                    }
                }));
            };
            for (const name of operations.keys()) register(name);
            const offOpen = stream.onOpen(
                async (messageStream, name, payload, peer, local, incoming) => {
                    const handle = streamHandlers.get(name);
                    if (handle === undefined) {
                        await messageStream.cancel({
                            code: "method_not_found",
                            message: `Stream method ${name} was not found.`,
                        });
                        return;
                    }
                    const controller = new AbortController();
                    messageStream.onClose(() => controller.abort());
                    messageStream.onCancel(() => controller.abort());
                    const context = this.#streamContext(
                        local.host,
                        peer.host,
                        incoming,
                        messageStream,
                        controller.signal,
                    );
                    active += 1;
                    const disconnect = () => messageStream.acceptCancel({ message: "Control connection closed." });
                    context.signal.addEventListener("abort", disconnect, { once: true });
                    if (context.signal.aborted) disconnect();
                    try {
                        await handle(
                            messageStream,
                            {
                                id: messageStream.id,
                                name,
                                ...(payload === undefined
                                    ? {}
                                    : { payload: payload as JsonValue }),
                            },
                            context,
                        );
                    } catch (error) {
                        const body = toRemoteErrorBody(error);
                        await messageStream.cancel(
                            body === undefined
                                ? { message: String(error) }
                                : {
                                      code: body.code,
                                      ...(body.details === undefined
                                          ? {}
                                          : { details: body.details }),
                                      message: body.message,
                                      retryable: body.retryable,
                                  },
                        );
                    } finally {
                        context.signal.removeEventListener("abort", disconnect);
                        active -= 1;
                        disposeWithdrawn();
                    }
                },
            );
            this.#ports.set(key, {
                port, rpc, stream, offOpen,
                withdraw: () => {
                    withdrawn = true;
                    operations.clear();
                    streamHandlers.clear();
                    for (const release of registered.values()) release();
                    registered.clear();
                    disposeWithdrawn();
                },
                update: (next) => {
                    withdrawn = false;
                    const nextOperations = new Map(next.operations.map((operation) => [
                        operation.name, operation.handle,
                    ]));
                    const nextStreams = new Map((next.streams ?? []).map((operation) => [
                        operation.name, operation.handle,
                    ]));
                    // Keep the Port and active streams/RPC requests alive across route generations.
                    operations = nextOperations;
                    streamHandlers = nextStreams;
                    for (const [name, release] of registered) {
                        if (nextOperations.has(name)) continue;
                        release();
                        registered.delete(name);
                    }
                    for (const name of nextOperations.keys()) {
                        if (!registered.has(name)) register(name);
                    }
                },
            });
        }
    }

    #context(
        host: string,
        port: string,
        operation: string,
        payload: JsonValue | undefined,
        rpc: RpcContext,
    ): PreparedContext {
        const session = this.#session(rpc.incoming, rpc.peer.host);
        if (host === "@control" && port === "server" && operation === "hello") {
            if (session.peer !== undefined)
                throw createRemoteError({
                    code: controlErrorCodes.clientIdentityInvalid,
                    message:
                        "Control connection identity is already negotiated.",
                    retryable: false,
                });
            if (session.pending !== undefined)
                throw createRemoteError({
                    code: controlErrorCodes.clientIdentityInvalid,
                    message:
                        "Control connection identity negotiation is already in progress.",
                    retryable: false,
                });
            if (rpc.peer.host === "*" || rpc.peer.host === this.#endpoint.host ||
                this.#routes.hosts().some(route => route.host === rpc.peer.host))
                throw createRemoteError({
                    code: controlErrorCodes.clientIdentityInvalid,
                    message: "Client host is reserved by Control.",
                    retryable: false,
                });
            const request = readControlHelloRequest(payload);
            if (!session.admission.allowedPeers.includes(request.clientKind))
                throw createRemoteError({
                    code: controlErrorCodes.clientIdentityInvalid,
                    message: `Control transport subject ${session.admission.subject.id} cannot connect as ${request.clientKind}.`,
                    retryable: false,
                });
            const negotiated = negotiateControlProtocol(
                payload,
                request.clientKind,
            );
            const pending = {
                peer: request.clientKind,
                protocolVersion: String(negotiated.protocolVersion),
                requestId: rpc.requestId,
            };
            session.pending = pending;
            return {
                context: {
                    afterReply: rpc.afterReply,
                    connectionId: session.connectionId,
                    host,
                    peer: pending.peer,
                    protocolVersion: pending.protocolVersion,
                    requestId: rpc.requestId,
                    signal: AbortSignal.any([rpc.signal, session.disconnected.signal]),
                    sourceHost: rpc.peer.host,
                    subject: session.admission.subject,
                },
                finish: (ok) => {
                    if (session.pending !== pending) return;
                    try {
                        if (ok) {
                            if (
                                session.disconnected.signal.aborted ||
                                rpc.incoming?.closed === true
                            ) {
                                throw createRemoteError({
                                    code: controlErrorCodes.clientIdentityInvalid,
                                    message:
                                        "Control connection closed before session negotiation completed.",
                                    retryable: false,
                                });
                            }
                            this.#onSessionNegotiated?.({
                                connectionId: session.connectionId,
                                host: rpc.peer.host,
                                peer: pending.peer,
                            });
                            session.peer = pending.peer;
                            session.protocolVersion = pending.protocolVersion;
                            if (rpc.incoming !== undefined) {
                                this.#hostOwners.set(rpc.peer.host, {
                                    channel: rpc.incoming,
                                    connectionId: session.connectionId,
                                });
                                this.#endpoint.bindPeerHost(
                                    rpc.peer.host,
                                    rpc.incoming,
                                );
                            }
                        }
                    } finally {
                        session.pending = undefined;
                    }
                },
            };
        }
        if (session.peer === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.clientIdentityRequired,
                message:
                    "server.hello must be the first request on a Control connection.",
                retryable: false,
            });
        }
        return {
            context: {
                afterReply: rpc.afterReply,
                connectionId: session.connectionId,
                host,
                peer: session.peer,
                ...(session.protocolVersion === undefined
                    ? {}
                    : { protocolVersion: session.protocolVersion }),
                requestId: rpc.requestId,
                signal: AbortSignal.any([rpc.signal, session.disconnected.signal]),
                sourceHost: rpc.peer.host,
                subject: session.admission.subject,
            },
            finish() {},
        };
    }

    #streamContext(
        host: string,
        peerHost: string,
        incoming: Channel | undefined,
        stream: MessageStream,
        signal: AbortSignal,
    ): ControlPortContext {
        const session = this.#session(incoming, peerHost);
        if (session.peer === undefined)
            throw createRemoteError({
                code: controlErrorCodes.clientIdentityRequired,
                message:
                    "server.hello must be the first request on a Control connection.",
                retryable: false,
            });
        return {
            afterReply: (action) => queueMicrotask(() => void action()),
            connectionId: session.connectionId,
            host,
            peer: session.peer,
            ...(session.protocolVersion === undefined
                ? {}
                : { protocolVersion: session.protocolVersion }),
            requestId: stream.id,
            signal: AbortSignal.any([signal, session.disconnected.signal]),
            sourceHost: peerHost,
            subject: session.admission.subject,
        };
    }

    #session(incoming: Channel | undefined, host: string): Session {
        const session =
            incoming === undefined
                ? undefined
                : this.#sessions.get(incoming)?.get(host);
        if (session === undefined)
            throw createRemoteError({
                code: controlErrorCodes.clientIdentityRequired,
                message: "Control connection session is unavailable.",
                retryable: false,
            });
        return session;
    }
}
