import { EventSubscription, readStreamGap, type EventStreamPort, type SubscriptionStatus } from "./Stream.js";

export interface Revisioned { readonly revision: number; }
export interface SnapshotProjectionState {
    connection?: SubscriptionStatus;
    failure?: Error;
    loading?: boolean;
    refreshing?: boolean;
    revision?: number;
    supported?: boolean;
}
export interface SnapshotProjectionOptions<State> {
    readonly debounceMs?: number;
    readonly onError?: (error: Error) => Partial<State>;
    readonly onStatus?: (status: SubscriptionStatus) => Partial<State>;
    readonly retryBaseMs?: number;
    readonly retryMaxMs?: number;
}

export class SnapshotProjection<
    State extends SnapshotProjectionState,
    Snapshot extends Revisioned,
    Event extends Revisioned,
> {
    readonly #debounceMs: number;
    readonly #initial: () => State;
    readonly #listeners = new Set<() => void>();
    readonly #load: (signal?: AbortSignal) => Promise<Snapshot>;
    readonly #onError: (error: Error) => Partial<State>;
    readonly #onStatus: (status: SubscriptionStatus) => Partial<State>;
    readonly #open: (cursor: number) => Promise<EventStreamPort<Event>>;
    readonly #project: (snapshot: Snapshot, previous: State) => Partial<State>;
    readonly #retryBaseMs?: number;
    readonly #retryMaxMs?: number;
    #dirty = false;
    #epoch = 0;
    #generation = 0;
    #inflight?: Promise<Snapshot | undefined>;
    #loaded = false;
    #pendingRevision = 0;
    #reading = false;
    #revision = 0;
    #state: State;
    #subscription?: EventSubscription<Event>;
    #timer?: ReturnType<typeof setTimeout>;

    constructor(
        initial: () => State,
        load: (signal?: AbortSignal) => Promise<Snapshot>,
        open: (cursor: number) => Promise<EventStreamPort<Event>>,
        project: (snapshot: Snapshot, previous: State) => Partial<State>,
        options: number | SnapshotProjectionOptions<State> = 100,
    ) {
        const opts: SnapshotProjectionOptions<State> = typeof options === "number" ? { debounceMs: options } : options;
        this.#initial = initial;
        this.#load = load;
        this.#open = open;
        this.#project = project;
        this.#debounceMs = opts.debounceMs ?? 100;
        this.#onError = opts.onError ?? ((failure) => ({ failure } as Partial<State>));
        this.#onStatus = opts.onStatus ?? ((connection) => ("connection" in this.#state ? { connection } : {}) as Partial<State>);
        this.#retryBaseMs = opts.retryBaseMs;
        this.#retryMaxMs = opts.retryMaxMs;
        this.#state = Object.freeze(initial());
    }

    get epoch(): number { return this.#epoch; }
    get state(): Readonly<State> { return this.#state; }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => { this.#listeners.delete(listener); };
    }

    invalidate(): void { this.#generation += 1; }

    patch(update: Partial<State> | ((current: State) => Partial<State>)): void {
        const next = typeof update === "function" ? update(this.#state) : update;
        this.#publish(next);
    }

    close(): void {
        this.#epoch += 1;
        this.#generation += 1;
        this.#listeners.clear();
        this.#stop();
        this.#loaded = false;
        this.#dirty = false;
        this.#inflight = undefined;
        this.#pendingRevision = 0;
        this.#reading = false;
        this.#revision = 0;
        this.#state = Object.freeze(this.#initial());
    }

    async mutate<T>(request: () => Promise<T>, onRetired: (value: T) => T | undefined): Promise<T | undefined> {
        const epoch = this.#epoch;
        const generation = this.#begin();
        try {
            const result = await request();
            if (epoch !== this.#epoch) return onRetired(result);
            await this.read();
            return result;
        } catch (error) {
            if (epoch === this.#epoch && generation === this.#generation) this.#fail(error);
            throw error;
        }
    }

    coalescedRead(): Promise<Snapshot | undefined> {
        if (this.#inflight !== undefined) return this.#inflight;
        const epoch = this.#epoch;
        this.#dirty = true;
        const run = (async (): Promise<Snapshot | undefined> => {
            let latest: Snapshot | undefined;
            while (this.#dirty && epoch === this.#epoch) {
                this.#dirty = false;
                const generation = this.#begin();
                try {
                    const snapshot = await this.#load();
                    if (epoch !== this.#epoch) return undefined;
                    if (generation !== this.#generation) { this.#dirty = true; continue; }
                    this.#applySnapshot(snapshot, true, epoch, generation);
                    latest = snapshot;
                } catch (error) {
                    if (epoch === this.#epoch) this.#fail(error);
                    return undefined;
                }
            }
            return latest;
        })().finally(() => { if (this.#inflight === run) this.#inflight = undefined; });
        this.#inflight = run;
        return run;
    }

    async read(signal?: AbortSignal, watch = true): Promise<Snapshot | undefined> {
        const epoch = this.#epoch;
        const generation = this.#begin();
        try {
            const snapshot = await this.#load(signal);
            if (epoch !== this.#epoch || generation !== this.#generation || signal?.aborted) return undefined;
            this.#applySnapshot(snapshot, watch, epoch, generation);
            return snapshot;
        } catch (error) {
            if (epoch !== this.#epoch || generation !== this.#generation || signal?.aborted) return undefined;
            if ((error as { code?: unknown } | null)?.code === "method_not_found" && "supported" in this.#state) {
                this.#stop();
                const previousRevision = this.#revision;
                this.#state = this.#initial();
                this.#publish({ revision: "connection" in this.#state ? previousRevision : 0, supported: false } as Partial<State>);
                return undefined;
            }
            this.#fail(error);
            return undefined;
        } finally {
            if (signal?.aborted && epoch === this.#epoch && generation === this.#generation && "loading" in this.#state) {
                this.#publish({ loading: false, refreshing: false } as Partial<State>);
            }
        }
    }

    #applySnapshot(snapshot: Snapshot, watch: boolean, epoch: number, generation: number): void {
        if (snapshot.revision < this.#revision) {
            this.#stop();
            this.#pendingRevision = snapshot.revision;
        }
        this.#revision = snapshot.revision;
        this.#loaded = true;
        this.#publish({
            ...this.#project(snapshot, this.#state),
            ...("failure" in this.#state ? { failure: undefined } : {}),
            ...("loading" in this.#state ? { loading: false, refreshing: false } : {}),
            ...("revision" in this.#state ? { revision: snapshot.revision } : {}),
            ...("supported" in this.#state ? { supported: true } : {}),
        } as Partial<State>);
        if (watch && epoch === this.#epoch && generation === this.#generation && !this.#subscription) {
            this.#watch(snapshot.revision + 1);
        }
        if (this.#pendingRevision > snapshot.revision) this.#dirty = true;
    }

    #begin(): number {
        const generation = ++this.#generation;
        if ("loading" in this.#state) this.#publish({ loading: !this.#loaded, refreshing: this.#loaded } as Partial<State>);
        return generation;
    }

    #fail(error: unknown): void {
        const normalized = error instanceof Error ? error : new Error(String(error));
        this.#publish({
            ...this.#onError(normalized),
            ...("loading" in this.#state ? { loading: false, refreshing: false } : {}),
        } as Partial<State>);
    }

    #publish(patch: Partial<State>): void {
        this.#state = Object.freeze({ ...this.#state, ...patch });
        for (const listener of [...this.#listeners]) listener();
    }

    #stop(): void {
        if (this.#timer !== undefined) { clearTimeout(this.#timer); this.#timer = undefined; }
        this.#subscription?.stop();
        this.#subscription = undefined;
    }

    #watch(cursor: number): void {
        this.#subscription = new EventSubscription<Event>(cursor, {
            eventSeq: (event) => event.revision,
            onEvent: ({ revision }) => {
                if (revision <= this.#revision) return;
                this.#pendingRevision = Math.max(this.#pendingRevision, revision);
                this.#dirty = true;
                if (this.#reading || this.#timer !== undefined) return;
                if (this.#debounceMs === 0) void this.#drain();
                else this.#timer = setTimeout(() => { void this.#drain(); }, this.#debounceMs);
            },
            onGap: async (gap) => {
                this.#pendingRevision = Math.max(this.#pendingRevision, gap.lastSeq);
                const snapshot = await this.read();
                return snapshot === undefined ? undefined : snapshot.revision + 1;
            },
            onStatusChange: (status) => {
                const patch = this.#onStatus(status);
                if (Object.keys(patch).length > 0) this.#publish(patch);
            },
            open: this.#open,
            readGapError: readStreamGap,
            ...(this.#retryBaseMs === undefined ? {} : { retryBaseMs: this.#retryBaseMs }),
            ...(this.#retryMaxMs === undefined ? {} : { retryMaxMs: this.#retryMaxMs }),
        });
        this.#subscription.start();
    }

    async #drain(): Promise<void> {
        const epoch = this.#epoch;
        this.#timer = undefined;
        this.#reading = true;
        try {
            do {
                this.#dirty = false;
                await this.read();
            } while (epoch === this.#epoch && this.#dirty);
        } finally {
            if (epoch === this.#epoch) this.#reading = false;
        }
    }
}

export const toViewModelError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error));

export class ObservableState<State extends object> {
    readonly #initial: () => State;
    readonly #listeners = new Set<() => void>();
    #state: Readonly<State>;

    constructor(initial: () => State) {
        this.#initial = initial;
        this.#state = Object.freeze(initial());
    }

    get state(): Readonly<State> { return this.#state; }
    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => { this.#listeners.delete(listener); };
    }
    patch(update: Partial<State> | ((current: Readonly<State>) => Partial<State>)): void {
        const next = typeof update === "function" ? update(this.#state) : update;
        this.#state = Object.freeze({ ...this.#state, ...next });
        for (const listener of [...this.#listeners]) listener();
    }
    reset(): void {
        this.#listeners.clear();
        this.#state = Object.freeze(this.#initial());
    }
}

export class PollingProjection<State extends object> {
    readonly #store: ObservableState<State>;
    readonly #pollIntervalMs: number;
    readonly #run: (ctx: { generation: number; isCurrent: () => boolean; signal: AbortSignal }) => Promise<void>;
    readonly #scheduleDelayMs: number;
    #activeRead?: AbortController;
    #generation = 0;
    #intervalTimer?: ReturnType<typeof setInterval>;
    #refresh?: Promise<void>;
    #refreshTimer?: ReturnType<typeof setTimeout>;

    constructor(
        initial: () => State,
        run: (ctx: { generation: number; isCurrent: () => boolean; signal: AbortSignal }) => Promise<void>,
        options: { pollIntervalMs?: number; scheduleDelayMs?: number } = {},
    ) {
        this.#store = new ObservableState(initial);
        this.#run = run;
        this.#pollIntervalMs = options.pollIntervalMs ?? 0;
        this.#scheduleDelayMs = options.scheduleDelayMs ?? 100;
    }

    get generation(): number { return this.#generation; }
    get state(): Readonly<State> { return this.#store.state; }
    subscribe(listener: () => void): () => void { return this.#store.subscribe(listener); }
    patch(update: Partial<State> | ((current: Readonly<State>) => Partial<State>)): void { this.#store.patch(update); }
    async load(): Promise<void> {
        const generation = ++this.#generation;
        this.#activeRead?.abort();
        if (this.#refresh !== undefined) await this.#refresh;
        if (generation !== this.#generation) return;
        await this.refresh();
    }
    refresh(): Promise<void> {
        if (this.#refresh !== undefined) return this.#refresh;
        const generation = this.#generation;
        const controller = new AbortController();
        this.#activeRead = controller;
        const pending = this.#run({ generation, isCurrent: () => generation === this.#generation, signal: controller.signal }).finally(() => {
            controller.abort();
            if (this.#activeRead === controller) this.#activeRead = undefined;
            if (this.#refresh === pending) this.#refresh = undefined;
        });
        this.#refresh = pending;
        return pending;
    }
    scheduleRefresh(delayMs = this.#scheduleDelayMs): void {
        if (this.#refreshTimer !== undefined) clearTimeout(this.#refreshTimer);
        this.#refreshTimer = setTimeout(() => {
            this.#refreshTimer = undefined;
            void this.refresh().catch(() => undefined);
        }, delayMs);
    }
    start(): void {
        if (this.#intervalTimer !== undefined || this.#pollIntervalMs <= 0) return;
        this.#intervalTimer = setInterval(() => { void this.refresh().catch(() => undefined); }, this.#pollIntervalMs);
    }
    stop(): void {
        if (this.#intervalTimer !== undefined) { clearInterval(this.#intervalTimer); this.#intervalTimer = undefined; }
        if (this.#refreshTimer !== undefined) { clearTimeout(this.#refreshTimer); this.#refreshTimer = undefined; }
    }
    close(): void {
        this.stop();
        this.#generation += 1;
        this.#activeRead?.abort();
        this.#activeRead = undefined;
        this.#refresh = undefined;
        this.#store.reset();
    }
}
