import { InstanceEventProjection } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import type { InstanceLogEntry, InstanceLogQuery, ProcessEvent } from "./Event.js";
import type { InstanceSnapshot } from "./Model.js";
import type { ProcessStartOptions, ProcessTransport } from "./Transport.js";

export interface ProcessViewModelState {
    connection: InstanceEventSubscriptionStatus;
    failure?: Error;
    lastSeq: number;
    logs: InstanceLogEntry[];
    logsLoaded: boolean;
    snapshot?: InstanceSnapshot;
}

const KEY = "";
const emptyState = (): ProcessViewModelState => ({
    connection: "stopped",
    lastSeq: 0,
    logs: [],
    logsLoaded: false,
});

export class ProcessViewModel {
    readonly #proj: InstanceEventProjection<
        { instances: Record<string, ProcessViewModelState> },
        ProcessViewModelState,
        ProcessEvent
    >;
    readonly #transport: ProcessTransport;
    #generation = 0;
    #logVersion = 0;
    #logRefreshTimer?: ReturnType<typeof setTimeout>;
    #logsDirtyGeneration?: number;
    #logsRefreshing = false;
    #readVersion = 0;

    constructor(transport: ProcessTransport) {
        this.#transport = transport;
        this.#proj = new InstanceEventProjection(
            () => ({ instances: { [KEY]: emptyState() } }),
            emptyState,
            {
                onEvent: (event) => {
                    if (event.type === "log.appended") {
                        if (this.state.logsLoaded) this.#scheduleLogRefresh();
                        return false;
                    }
                    return (
                        event.type.startsWith("instance.") ||
                        event.type.startsWith("worker.") ||
                        event.type.startsWith("reverse.")
                    );
                },
                open: (_instance, cursor) => transport.subscribe(cursor),
                read: (_instance, signal, _needCursor, gap) => this.#read(signal, gap),
            },
        );
    }

    get state(): Readonly<ProcessViewModelState> {
        return this.#proj.state.instances[KEY]!;
    }
    subscribe(listener: () => void): () => void {
        return this.#proj.subscribe(listener);
    }

    async load(signal?: AbortSignal): Promise<void> {
        this.#generation += 1;
        await this.#proj.load(KEY, signal);
    }

    async refresh(): Promise<void> {
        await this.#proj.refresh(KEY);
    }

    start(options: ProcessStartOptions = {}): Promise<InstanceSnapshot> {
        return this.#mutate(async () => await (await this.#transport.start(options)).snapshot);
    }

    stop(signal?: AbortSignal): Promise<InstanceSnapshot> {
        return this.#mutate(() => this.#transport.stop(signal));
    }

    async readLogs(query?: InstanceLogQuery, signal?: AbortSignal): Promise<InstanceLogEntry[]> {
        const generation = this.#generation;
        const version = ++this.#logVersion;
        const logs = await this.#transport.readLogs(query, signal);
        if (signal?.aborted || generation !== this.#generation || version !== this.#logVersion)
            return logs;
        this.#patch({ logs, logsLoaded: true });
        return logs;
    }

    close(): void {
        this.#generation += 1;
        ++this.#readVersion;
        ++this.#logVersion;
        if (this.#logRefreshTimer !== undefined) {
            clearTimeout(this.#logRefreshTimer);
            this.#logRefreshTimer = undefined;
        }
        this.#logsDirtyGeneration = undefined;
        this.#proj.reset(true);
    }

    async #read(signal: AbortSignal, gap: boolean): Promise<number | undefined> {
        const generation = this.#generation;
        const version = ++this.#readVersion;
        if (gap) ++this.#logVersion;
        try {
            const envelope = await this.#transport.refresh(signal);
            if (signal.aborted || generation !== this.#generation || version !== this.#readVersion)
                return undefined;
            if (gap && this.state.logsLoaded) {
                if (this.#logRefreshTimer !== undefined) {
                    clearTimeout(this.#logRefreshTimer);
                    this.#logRefreshTimer = undefined;
                }
                this.#logsDirtyGeneration = undefined;
                const reading = this.readLogs();
                const logVersion = this.#logVersion;
                await reading;
                if (
                    signal.aborted ||
                    logVersion !== this.#logVersion ||
                    generation !== this.#generation ||
                    version !== this.#readVersion
                )
                    return undefined;
            }
            this.#applySnapshot(envelope.snapshot, envelope.lastSeq);
            return envelope.lastSeq;
        } catch (error) {
            if (gap || signal.aborted) return undefined;
            throw error;
        }
    }

    async #mutate(run: () => Promise<InstanceSnapshot>): Promise<InstanceSnapshot> {
        const generation = ++this.#generation;
        const version = ++this.#readVersion;
        const snapshot = await run();
        if (generation !== this.#generation || version !== this.#readVersion) return snapshot;
        this.#applySnapshot(snapshot, snapshot.lastSeq);
        void this.refresh().catch(() => undefined);
        return snapshot;
    }

    #scheduleLogRefresh(): void {
        this.#logsDirtyGeneration = this.#generation;
        if (this.#logRefreshTimer !== undefined || this.#logsRefreshing) return;
        this.#logRefreshTimer = setTimeout(() => {
            this.#logRefreshTimer = undefined;
            const generation = this.#logsDirtyGeneration;
            this.#logsDirtyGeneration = undefined;
            if (generation !== this.#generation) return;
            this.#logsRefreshing = true;
            void this.readLogs()
                .catch(() => undefined)
                .finally(() => {
                    this.#logsRefreshing = false;
                    if (this.#logsDirtyGeneration === this.#generation) this.#scheduleLogRefresh();
                });
        }, 100);
    }

    #applySnapshot(snapshot: InstanceSnapshot, sequence: number): void {
        this.#patch({
            failure: undefined,
            lastSeq: Math.max(sequence, snapshot.lastSeq),
            snapshot,
        });
    }

    #patch(update: Partial<ProcessViewModelState>): void {
        this.#proj.updateInstance(KEY, (cur) => ({ ...cur, ...update }));
        this.#proj.emit();
    }
}
