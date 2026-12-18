import { Errors } from "../util/Errors.js";
import {
    EventSubscription,
    InstanceEventSubscription,
    readStreamGap,
    type EventStreamPort,
    type InstanceEventRecord,
    type InstanceEventStreamPort,
    type InstanceEventSubscriptionStatus,
    type SubscriptionStatus,
} from "./Stream.js";

export interface Revisioned {
    readonly revision: number;
}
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
        const opts: SnapshotProjectionOptions<State> =
            typeof options === "number" ? { debounceMs: options } : options;
        this.#initial = initial;
        this.#load = load;
        this.#open = open;
        this.#project = project;
        this.#debounceMs = opts.debounceMs ?? 100;
        this.#onError = opts.onError ?? ((failure) => ({ failure }) as Partial<State>);
        this.#onStatus =
            opts.onStatus ??
            ((connection) => ("connection" in this.#state ? { connection } : {}) as Partial<State>);
        this.#retryBaseMs = opts.retryBaseMs;
        this.#retryMaxMs = opts.retryMaxMs;
        this.#state = Object.freeze(initial());
    }

    get epoch(): number {
        return this.#epoch;
    }
    get state(): Readonly<State> {
        return this.#state;
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    invalidate(): void {
        this.#generation += 1;
    }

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
        this.#revision = 0;
        this.#state = Object.freeze(this.#initial());
    }

    restartWatch(): void {
        this.#subscription?.wake(this.#revision + 1);
    }

    async mutate<T>(
        request: () => Promise<T>,
        onRetired: (value: T) => T | undefined,
        signal?: AbortSignal,
    ): Promise<T | undefined> {
        const epoch = this.#epoch;
        const generation = this.#begin();
        try {
            const result = await request();
            if (epoch !== this.#epoch) return onRetired(result);
            await this.read();
            return result;
        } catch (error) {
            if (epoch === this.#epoch) {
                if (!signal?.aborted) this.#fail(error);
                else if (generation === this.#generation && "loading" in this.#state) {
                    this.#publish({ loading: false, refreshing: false } as Partial<State>);
                }
            }
            throw error;
        }
    }

    coalescedRead(): Promise<Snapshot | undefined> {
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }
        if (this.#inflight !== undefined) {
            if (this.#loaded) this.#dirty = true;
            return this.#inflight;
        }
        const epoch = this.#epoch;
        this.#dirty = true;
        const run = (async (): Promise<Snapshot | undefined> => {
            let latest: Snapshot | undefined;
            while (this.#dirty && epoch === this.#epoch) {
                this.#dirty = false;
                const generation = this.#generation + 1;
                const snapshot = await this.read();
                if (epoch !== this.#epoch) return undefined;
                if (snapshot !== undefined) latest = snapshot;
                else if (generation !== this.#generation) this.#dirty = true;
                else return undefined;
            }
            return latest;
        })().finally(() => {
            if (this.#inflight === run) this.#inflight = undefined;
        });
        this.#inflight = run;
        return run;
    }

    async read(signal?: AbortSignal, watch = true): Promise<Snapshot | undefined> {
        const epoch = this.#epoch;
        const generation = this.#begin();
        try {
            const snapshot = await this.#load(signal);
            if (epoch !== this.#epoch || generation !== this.#generation || signal?.aborted)
                return undefined;
            this.#applySnapshot(snapshot, watch, epoch, generation);
            return snapshot;
        } catch (error) {
            if (epoch !== this.#epoch || generation !== this.#generation || signal?.aborted)
                return undefined;
            if (
                (error as { code?: unknown } | null)?.code === "method_not_found" &&
                "supported" in this.#state
            ) {
                this.#stop();
                const previousRevision = this.#revision;
                this.#state = this.#initial();
                this.#publish({
                    revision: "connection" in this.#state ? previousRevision : 0,
                    supported: false,
                } as Partial<State>);
                return undefined;
            }
            this.#fail(error);
            return undefined;
        } finally {
            if (
                signal?.aborted &&
                epoch === this.#epoch &&
                generation === this.#generation &&
                "loading" in this.#state
            ) {
                this.#publish({ loading: false, refreshing: false } as Partial<State>);
            }
        }
    }

    #applySnapshot(snapshot: Snapshot, watch: boolean, epoch: number, generation: number): void {
        if (snapshot.revision < this.#revision) this.#stop();
        this.#revision = snapshot.revision;
        this.#loaded = true;
        this.#publish({
            ...this.#project(snapshot, this.#state),
            ...("failure" in this.#state ? { failure: undefined } : {}),
            ...("loading" in this.#state ? { loading: false, refreshing: false } : {}),
            ...("revision" in this.#state ? { revision: snapshot.revision } : {}),
            ...("supported" in this.#state ? { supported: true } : {}),
        } as Partial<State>);
        if (watch && epoch === this.#epoch && generation === this.#generation) {
            if (!this.#subscription) this.#watch(snapshot.revision + 1);
            else this.#subscription.wake(snapshot.revision + 1);
        }
    }

    #begin(): number {
        const generation = ++this.#generation;
        if ("loading" in this.#state)
            this.#publish({ loading: !this.#loaded, refreshing: this.#loaded } as Partial<State>);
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
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }
        this.#subscription?.stop();
        this.#subscription = undefined;
    }

    #watch(cursor: number): void {
        this.#subscription = new EventSubscription<Event>(cursor, {
            eventSeq: (event) => event.revision,
            onEvent: ({ revision }) => {
                if (revision <= this.#revision) return;
                this.#dirty = true;
                if (this.#inflight !== undefined || this.#timer !== undefined) return;
                if (this.#debounceMs === 0) void this.coalescedRead();
                else
                    this.#timer = setTimeout(() => {
                        this.#timer = undefined;
                        void this.coalescedRead();
                    }, this.#debounceMs);
            },
            onGap: async () => {
                const snapshot = await this.coalescedRead();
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
}

export class ObservableState<State extends object> {
    readonly #initial: () => State;
    readonly #listeners = new Set<() => void>();
    #state: Readonly<State>;

    constructor(initial: () => State) {
        this.#initial = initial;
        this.#state = Object.freeze(initial());
    }

    get state(): Readonly<State> {
        return this.#state;
    }
    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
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
    readonly #run: (ctx: {
        generation: number;
        isCurrent: () => boolean;
        signal: AbortSignal;
    }) => Promise<void>;
    readonly #scheduleDelayMs: number;
    #activeRead?: AbortController;
    #generation = 0;
    #intervalTimer?: ReturnType<typeof setInterval>;
    #refresh?: Promise<void>;
    #refreshTimer?: ReturnType<typeof setTimeout>;

    constructor(
        initial: () => State,
        run: (ctx: {
            generation: number;
            isCurrent: () => boolean;
            signal: AbortSignal;
        }) => Promise<void>,
        options: { pollIntervalMs?: number; scheduleDelayMs?: number } = {},
    ) {
        this.#store = new ObservableState(initial);
        this.#run = run;
        this.#pollIntervalMs = options.pollIntervalMs ?? 0;
        this.#scheduleDelayMs = options.scheduleDelayMs ?? 100;
    }

    get generation(): number {
        return this.#generation;
    }
    get state(): Readonly<State> {
        return this.#store.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#store.subscribe(listener);
    }
    patch(update: Partial<State> | ((current: Readonly<State>) => Partial<State>)): void {
        this.#store.patch(update);
    }
    async load(): Promise<void> {
        const generation = ++this.#generation;
        this.#activeRead?.abort();
        if (this.#refresh !== undefined) await this.#refresh.catch(() => undefined);
        if (generation !== this.#generation) return;
        await this.refresh();
    }
    refresh(): Promise<void> {
        if (this.#refresh !== undefined) return this.#refresh;
        const generation = this.#generation;
        const controller = new AbortController();
        this.#activeRead = controller;
        const pending = this.#run({
            generation,
            isCurrent: () => generation === this.#generation,
            signal: controller.signal,
        }).finally(() => {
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
        this.#intervalTimer = setInterval(() => {
            void this.refresh().catch(() => undefined);
        }, this.#pollIntervalMs);
    }
    stop(): void {
        if (this.#intervalTimer !== undefined) {
            clearInterval(this.#intervalTimer);
            this.#intervalTimer = undefined;
        }
        if (this.#refreshTimer !== undefined) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = undefined;
        }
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

export interface InstanceProjectionItem {
    connection?: InstanceEventSubscriptionStatus;
    lastSeq: number;
    status?: InstanceEventSubscriptionStatus;
}

export interface InstanceProjectionState<Item extends InstanceProjectionItem> {
    failures?: Record<string, Error>;
    instances: Record<string, Item>;
}

interface InstanceWatch<Event extends InstanceEventRecord> {
    abort: AbortController;
    wanted: boolean;
    read?: AbortController;
    stream?: InstanceEventSubscription<Event>;
    timer?: ReturnType<typeof setTimeout>;
}

export class InstanceEventProjection<
    State extends InstanceProjectionState<Item>,
    Item extends InstanceProjectionItem,
    Event extends InstanceEventRecord,
> {
    readonly #listeners = new Set<() => void>();
    readonly #watches = new Map<string, InstanceWatch<Event>>();
    #published: State;
    #state: State;

    constructor(
        private readonly createInitial: () => State,
        private readonly createItem: () => Item,
        private readonly options: {
            read(
                instance: string,
                signal: AbortSignal,
                needCursor: boolean,
                gap: boolean,
            ): Promise<number | undefined>;
            open(instance: string, fromSeq: number): Promise<InstanceEventStreamPort<Event>>;
            abortPrevious?: boolean;
            accepts?(event: Event): boolean;
            onEvent?(event: Event): boolean | void;
            refreshDelayMs?: number;
            retryBaseMs?: number;
            retryMaxMs?: number;
        },
    ) {
        this.#state = createInitial();
        this.#published = this.#state;
    }

    get draft(): State {
        return this.#state;
    }
    get state(): Readonly<State> {
        return this.#published;
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    #watch(instance: string): InstanceWatch<Event> {
        let watch = this.#watches.get(instance);
        if (!watch)
            this.#watches.set(instance, (watch = { abort: new AbortController(), wanted: false }));
        return watch;
    }

    /** A page or mutation can outlive a refresh, but never its instance. */
    lifetime(instance: string): () => boolean {
        const watch = this.#watch(instance);
        return () => this.#watches.get(instance) === watch;
    }

    isWanted(instance: string): boolean {
        return this.#watches.get(instance)?.wanted === true;
    }

    resubscribe(instance: string, fromSeq: number): void {
        const watch = this.#watch(instance);
        clearTimeout(watch.timer);
        watch.timer = undefined;
        watch.stream?.stop();
        watch.stream = undefined;
        this.#subscribe(instance, watch, fromSeq);
    }

    async load(instance: string, signal?: AbortSignal): Promise<void> {
        this.#watch(instance).wanted = true;
        await this.refresh(instance, signal);
    }

    async refresh(
        instance: string,
        signal?: AbortSignal,
        gap = false,
    ): Promise<number | undefined> {
        const watch = this.#watch(instance);
        let base: AbortSignal;
        if (this.options.abortPrevious === false) {
            base = watch.abort.signal;
        } else {
            const previous = watch.read;
            const read = (watch.read = new AbortController());
            previous?.abort();
            base = read.signal;
        }
        const active = signal ? AbortSignal.any([base, signal]) : base;
        const lastSeq = await this.options.read(
            instance,
            active,
            gap || (watch.wanted && !watch.stream),
            gap,
        );
        if (active.aborted || lastSeq === undefined) return;
        if (watch.wanted) {
            if (!watch.stream) this.#subscribe(instance, watch, lastSeq + 1);
            else watch.stream.wake(lastSeq + 1);
        }
        return lastSeq + 1;
    }

    #subscribe(instance: string, watch: InstanceWatch<Event>, fromSeq: number): void {
        const current = () => this.#watches.get(instance) === watch;
        const { accepts, onEvent, open, retryBaseMs, retryMaxMs, refreshDelayMs } = this.options;
        watch.stream = new InstanceEventSubscription<Event>(fromSeq, {
            open: (cursor) => open(instance, cursor),
            onGap: () => (current() ? this.refresh(instance, undefined, true) : undefined),
            onEvent: (event) => {
                if (
                    !current() ||
                    (instance !== "" && event.instanceName !== instance) ||
                    (accepts && !accepts(event))
                )
                    return;
                const refresh = onEvent?.(event) !== false;
                if (refresh) {
                    watch.timer ??= setTimeout(() => {
                        watch.timer = undefined;
                        if (current()) void this.refresh(instance).catch(() => undefined);
                    }, refreshDelayMs ?? 100);
                }
                if (instance !== "") {
                    this.updateInstance(instance, (item) => ({
                        ...item,
                        lastSeq: Math.max(item.lastSeq, event.seq),
                    }));
                    this.emit();
                }
            },
            onStatusChange: (status) => {
                if (!current()) return;
                this.updateInstance(instance, (item) => ({
                    ...item,
                    ["connection" in item ? "connection" : "status"]: status,
                }));
                this.emit();
            },
            retryBaseMs,
            retryMaxMs,
        });
        watch.stream.start();
    }

    updateInstance(instance: string, update: (item: Item) => Item): void {
        this.#state.instances = {
            ...this.#state.instances,
            [instance]: update(this.#state.instances[instance] ?? this.createItem()),
        };
    }

    deleteInstance(instance: string): boolean {
        if (!(instance in this.#state.instances)) return false;
        const instances = { ...this.#state.instances };
        delete instances[instance];
        this.#state.instances = instances;
        return true;
    }

    setFailure(key: string, error: unknown): void {
        this.#state.failures = { ...this.#state.failures, [key]: Errors.toError(error) };
    }

    clearFailure(key: string): void {
        if (this.#state.failures?.[key] === undefined) return;
        const failures = { ...this.#state.failures };
        delete failures[key];
        this.#state.failures = failures;
    }

    emit(): void {
        this.#published = this.#state;
        this.#state = {
            ...this.#published,
            ...(this.#published.failures === undefined
                ? {}
                : { failures: { ...this.#published.failures } }),
            instances: { ...this.#published.instances },
        };
        for (const listener of this.#listeners) listener();
    }

    stop(instance?: string): void {
        if (instance === undefined) {
            for (const name of this.#watches.keys()) this.stop(name);
            return;
        }
        const watch = this.#watches.get(instance);
        this.#watches.delete(instance);
        watch?.abort.abort();
        watch?.read?.abort();
        clearTimeout(watch?.timer);
        watch?.stream?.stop();
    }

    orphanInstances(retained: ReadonlySet<string>): string[] {
        return [...this.#watches.keys()].filter((name) => !retained.has(name));
    }

    reset(clearListeners = false): void {
        this.stop();
        this.#state = this.createInitial();
        if (clearListeners) {
            this.#listeners.clear();
            this.#published = this.#state;
        } else {
            this.emit();
        }
    }
}
