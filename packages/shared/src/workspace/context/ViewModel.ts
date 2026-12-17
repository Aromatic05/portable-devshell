import { SnapshotProjection } from "../../client/Snapshot.js";
import type { SubscriptionStatus } from "../../client/Stream.js";
import type { ContextRecord } from "./Model.js";
import type { ContextChangeEvent, ContextSnapshot, ContextTransport } from "./Transport.js";

export interface ContextViewModelState {
    connection: SubscriptionStatus;
    contexts: ContextRecord[];
    failure?: Error;
    revision: number;
}

export class ContextViewModel {
    readonly #projection: SnapshotProjection<
        ContextViewModelState,
        ContextSnapshot,
        ContextChangeEvent
    >;
    readonly #transport: ContextTransport;
    #generation = 0;
    #wantSubscription = false;

    constructor(transport: ContextTransport) {
        this.#transport = transport;
        this.#projection = new SnapshotProjection<
            ContextViewModelState,
            ContextSnapshot,
            ContextChangeEvent
        >(
            () => ({ connection: "stopped", contexts: [], revision: 0 }),
            (signal) => transport.snapshot(signal),
            (cursor) => transport.subscribe(cursor),
            (snapshot) => ({
                contexts: [...snapshot.contexts].sort((left, right) =>
                    left.createdAt.localeCompare(right.createdAt),
                ),
            }),
            0,
        );
    }

    get state(): Readonly<ContextViewModelState> {
        return this.#projection.state;
    }

    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }

    async load(signal?: AbortSignal): Promise<void> {
        this.#wantSubscription = true;
        await this.#projection.read(signal, true);
    }

    async refresh(signal?: AbortSignal): Promise<void> {
        await this.#projection.read(signal, this.#wantSubscription);
    }

    async disable(ctxId: string, signal?: AbortSignal): Promise<ContextRecord> {
        const generation = this.#generation;
        const record = await this.#transport.disable(ctxId, signal);
        if (generation === this.#generation && !signal?.aborted) await this.refresh(signal);
        return record;
    }

    async renew(ctxId: string, signal?: AbortSignal): Promise<ContextRecord> {
        const generation = this.#generation;
        const record = await this.#transport.renew(ctxId, signal);
        if (generation === this.#generation && !signal?.aborted) await this.refresh(signal);
        return record;
    }

    close(): void {
        this.#generation += 1;
        this.#wantSubscription = false;
        this.#projection.close();
    }
}
