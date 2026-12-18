import type {
    Channel,
    ReverseDirectProbeSummary,
    ReverseEndpointScope,
    ReverseLinkMode,
    ReverseTransport,
    ReverseWorkerConnectionState,
} from "@portable-devshell/shared";

export interface ReverseAttachment {
    connectedAt?: string;
    credentialReplacement?: boolean;
    credentialId?: string;
    directEndpoint?: string;
    endpointScope?: ReverseEndpointScope;
    generation: number;
    handshakeCompleted?: () => void;
    linkMode?: ReverseLinkMode;
    signalState?(state: ReverseWorkerConnectionState): void;
    transport: ReverseTransport;
    signal?: AbortSignal;
}

export interface ReverseTelemetryUpdate {
    generation: number;
    lastProbe?: ReverseDirectProbeSummary;
    rttMs?: number;
}

export class TransportConnection {
    readonly #connect?: (signal?: AbortSignal) => Promise<Channel>;
    readonly #attachListeners = new Set<(input: ReverseAttachment) => Promise<unknown>>();
    readonly #telemetryListeners = new Set<(update: ReverseTelemetryUpdate) => void>();
    #attached?: Channel;

    constructor(connect?: (signal?: AbortSignal) => Promise<Channel>) {
        this.#connect = connect;
    }

    onAttach(listener: (input: ReverseAttachment) => Promise<unknown>): () => void {
        this.#attachListeners.add(listener);
        return () => this.#attachListeners.delete(listener);
    }

    onTelemetry(listener: (update: ReverseTelemetryUpdate) => void): () => void {
        this.#telemetryListeners.add(listener);
        return () => this.#telemetryListeners.delete(listener);
    }

    reportTelemetry(update: ReverseTelemetryUpdate): void {
        for (const listener of this.#telemetryListeners) listener(update);
    }

    async attach(channel: Channel, input?: ReverseAttachment): Promise<boolean> {
        const previous = this.#attached;
        this.#attached = channel;
        let ready = true;
        try {
            if (input !== undefined)
                for (const listener of this.#attachListeners)
                    if ((await listener(input)) === false) ready = false;
        } catch (error) {
            channel.close(error instanceof Error ? error : new Error(String(error)));
            if (this.#attached === channel) this.#attached = previous;
            throw error;
        }
        if (previous !== channel) previous?.close();
        return ready;
    }

    takeAttached(): Channel | undefined {
        const attached = this.#attached;
        this.#attached = undefined;
        return attached;
    }

    async connect(signal?: AbortSignal): Promise<Channel> {
        signal?.throwIfAborted();
        if (this.#connect === undefined)
            throw new Error("Worker transport connection is not attached.");
        const channel = await this.#connect(signal);
        if (signal?.aborted) {
            channel.close(
                signal.reason instanceof Error
                    ? signal.reason
                    : new Error("Worker transport connection aborted."),
            );
            signal.throwIfAborted();
        }
        return channel;
    }

    close(error?: Error): void {
        this.#attached?.close(error);
        this.#attached = undefined;
    }
}
