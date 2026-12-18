import { SnapshotProjection } from "../../client/Snapshot.js";
import type { EventStreamPort, SubscriptionStatus } from "../../client/Stream.js";
import type {
    ArtifactShareInput,
    ArtifactShareResult,
    ArtifactSnapshot,
    ArtifactTransferRecord,
    ArtifactTransferResult,
    ArtifactTransferStartInput,
} from "./Model.js";
import type { ArtifactTransport } from "./Transport.js";

export interface ArtifactViewModelState {
    failure?: Error;
    lastSeq: number;
    shares: ArtifactShareResult[];
    status: SubscriptionStatus;
    transfers: ArtifactTransferRecord[];
}

interface ArtifactViewModelOptions {
    refreshDelayMs?: number;
    retryBaseMs?: number;
    retryMaxMs?: number;
}

type RevisionedArtifactSnapshot = ArtifactSnapshot & { readonly revision: number };
type RevisionedArtifactEvent = { readonly revision: number };

export class ArtifactViewModel {
    readonly #projection: SnapshotProjection<
        ArtifactViewModelState,
        RevisionedArtifactSnapshot,
        RevisionedArtifactEvent
    >;
    readonly #transport: ArtifactTransport;
    #active = false;
    #generation = 0;

    constructor(transport: ArtifactTransport, options: ArtifactViewModelOptions = {}) {
        this.#transport = transport;
        this.#projection = new SnapshotProjection<
            ArtifactViewModelState,
            RevisionedArtifactSnapshot,
            RevisionedArtifactEvent
        >(
            () => ({ lastSeq: 0, shares: [], status: "stopped", transfers: [] }),
            async () => {
                const snapshot = await transport.snapshot();
                return { ...snapshot, revision: snapshot.lastSeq };
            },
            async (fromSeq) => wrapArtifactStream(await transport.subscribe(fromSeq)),
            (snapshot) => ({
                failure: undefined,
                lastSeq: snapshot.lastSeq,
                shares: [...snapshot.shares].sort(
                    (left, right) => right.expiresAtMs - left.expiresAtMs,
                ),
                transfers: [...snapshot.transfers].sort((left, right) =>
                    right.createdAt.localeCompare(left.createdAt),
                ),
            }),
            {
                debounceMs: options.refreshDelayMs ?? 100,
                onStatus: (status) => ({ status }),
                retryBaseMs: options.retryBaseMs ?? 500,
                retryMaxMs: options.retryMaxMs ?? 15_000,
            },
        );
    }

    get state(): Readonly<ArtifactViewModelState> {
        return this.#projection.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }

    async load(): Promise<void> {
        this.#active = true;
        await this.#projection.read(undefined, true);
    }

    async refresh(): Promise<void> {
        await this.#projection.read(undefined, this.#active);
    }

    async revokeShare(shareId: string, signal?: AbortSignal): Promise<void> {
        const generation = this.#generation;
        await this.#transport.revokeShare(shareId, signal);
        if (generation === this.#generation) await this.refresh();
    }

    async cancelTransfer(transferId: string, signal?: AbortSignal): Promise<void> {
        const generation = this.#generation;
        await this.#transport.cancelTransfer(transferId, signal);
        if (generation === this.#generation) await this.refresh();
    }

    async createShare(
        defaultInstance: string,
        input: ArtifactShareInput,
        signal?: AbortSignal,
    ): Promise<ArtifactShareResult> {
        const generation = this.#generation;
        const share = await this.#transport.createShare(defaultInstance, input, signal);
        if (generation === this.#generation) await this.refresh();
        return share;
    }

    async startTransfer(
        defaultInstance: string,
        input: ArtifactTransferStartInput,
        signal?: AbortSignal,
    ): Promise<ArtifactTransferResult> {
        const generation = this.#generation;
        const result = await this.#transport.startTransfer(defaultInstance, input, signal);
        if (generation === this.#generation) await this.refresh();
        return result;
    }

    close(): void {
        this.#active = false;
        this.#generation += 1;
        this.#projection.close();
    }
}

function wrapArtifactStream(
    stream: EventStreamPort<{ readonly seq: number }>,
): EventStreamPort<RevisionedArtifactEvent> {
    return {
        close: () => stream.close(),
        next: async () => {
            const msg = await stream.next();
            return msg.kind === "event"
                ? { kind: "event", event: { revision: msg.event.seq } }
                : msg;
        },
    };
}
