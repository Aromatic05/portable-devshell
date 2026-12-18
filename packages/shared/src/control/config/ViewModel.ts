import { SnapshotProjection } from "../../client/Snapshot.js";
import type {
    ConfigBatchUpdateRequest,
    ConfigDraft,
    ConfigUpdateMcpRequest,
    ConfigUpdateWebRequest,
    ConfigView,
} from "./Model.js";
import type { ConfigChangeEvent, ConfigSnapshot, ConfigTransport } from "./Transport.js";

export interface ConfigViewModelState {
    failure?: Error;
    loading: boolean;
    refreshing: boolean;
    revision: number;
    supported: boolean;
    view?: ConfigView;
}

export class ConfigViewModel {
    readonly #projection: SnapshotProjection<
        ConfigViewModelState,
        ConfigSnapshot,
        ConfigChangeEvent
    >;
    readonly #transport: ConfigTransport;

    constructor(transport: ConfigTransport) {
        this.#transport = transport;
        this.#projection = new SnapshotProjection<
            ConfigViewModelState,
            ConfigSnapshot,
            ConfigChangeEvent
        >(
            () => ({ loading: false, refreshing: false, revision: 0, supported: true }),
            () => transport.snapshot(),
            (cursor) => transport.subscribe(cursor),
            (snapshot, previous) => ({
                view:
                    previous.view !== undefined &&
                    JSON.stringify(previous.view) === JSON.stringify(snapshot.view)
                        ? previous.view
                        : snapshot.view,
            }),
        );
    }

    get state(): Readonly<ConfigViewModelState> {
        return this.#projection.state;
    }

    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }

    async get(): Promise<ConfigView | undefined> {
        return (await this.#projection.read())?.view;
    }

    async refresh(): Promise<ConfigView | undefined> {
        return (await this.#projection.read())?.view;
    }

    async update(request: ConfigBatchUpdateRequest, signal?: AbortSignal): Promise<ConfigView> {
        return (await this.#projection.mutate(
            () => this.#transport.update(request, signal),
            (view) => view,
            signal,
        ))!;
    }

    async updateMcpEndpoint(
        request: ConfigUpdateMcpRequest,
        signal?: AbortSignal,
    ): Promise<ConfigView> {
        return (await this.#projection.mutate(
            () => this.#transport.updateMcpEndpoint(request, signal),
            (view) => view,
            signal,
        ))!;
    }

    async updateWeb(request: ConfigUpdateWebRequest, signal?: AbortSignal): Promise<ConfigView> {
        return (await this.#projection.mutate(
            () => this.#transport.updateWeb(request, signal),
            (view) => view,
            signal,
        ))!;
    }

    validate(draft: ConfigDraft): Promise<ConfigView> {
        return this.#transport.validate(draft);
    }

    close(): void {
        this.#projection.close();
    }
}
