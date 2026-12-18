import { Errors } from "../../util/Errors.js";
import { ObservableState} from "../../client/Snapshot.js";
import { InstanceEventSubscription, type InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import { type GoalSnapshot, isGoalEvent, type TaskEvent } from "./Model.js";
import type { TaskTransport } from "./Transport.js";

interface GoalInstanceState {
    failure?: Error;
    goals: GoalSnapshot[];
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}
export interface GoalViewModelState { instances: Record<string, GoalInstanceState>; }
interface GoalViewModelOptions {
    onEvent?(event: TaskEvent): void;
    refreshDelayMs?: number;
    retryBaseMs?: number;
    retryMaxMs?: number;
    transport(instance: string): TaskTransport;
}

export class GoalViewModel {
    readonly #store = new ObservableState<GoalViewModelState>(() => ({ instances: {} }));
    readonly #onEvent?: (event: TaskEvent) => void;
    readonly #refreshDelayMs: number;
    readonly #refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #retryBaseMs: number;
    readonly #retryMaxMs: number;
    readonly #subscriptions = new Map<string, InstanceEventSubscription<TaskEvent>>();
    readonly #transport: (instance: string) => TaskTransport;
    readonly #wanted = new Set<string>();
    readonly #versions = new Map<string, number>();
    #versionSerial = 0;
    #epoch = 0;

    constructor(options: GoalViewModelOptions) {
        this.#onEvent = options.onEvent;
        this.#refreshDelayMs = options.refreshDelayMs ?? 100;
        this.#retryBaseMs = options.retryBaseMs ?? 500;
        this.#retryMaxMs = options.retryMaxMs ?? 15_000;
        this.#transport = options.transport;
    }

    get state(): Readonly<GoalViewModelState> { return this.#store.state; }
    subscribe(listener: () => void): () => void { return this.#store.subscribe(listener); }

    async load(instance: string): Promise<void> {
        this.#wanted.add(instance);
        const epoch = this.#epoch;
        const key = `goal:load:${instance}`;
        const version = this.#nextVersion(key);
        const lastSeq = await this.#refreshInstance(instance, epoch);
        if (!this.#wanted.has(instance) || !this.#valid(key, version, epoch) || lastSeq === undefined) return;
        this.#ensureSubscription(instance, lastSeq + 1);
    }

    async refresh(instance: string): Promise<void> {
        if (this.#wanted.has(instance) && !this.#subscriptions.has(instance)) { await this.load(instance); return; }
        await this.#refreshInstance(instance, this.#epoch);
    }

    stop(instance?: string): void {
        if (instance === undefined) {
            for (const name of this.#wanted) this.#versions.delete(`goal:load:${name}`);
            this.#wanted.clear();
            for (const timer of this.#refreshTimers.values()) clearTimeout(timer);
            this.#refreshTimers.clear();
            for (const sub of this.#subscriptions.values()) sub.stop();
            this.#subscriptions.clear();
            return;
        }
        this.#versions.delete(`goal:load:${instance}`);
        this.#wanted.delete(instance);
        const timer = this.#refreshTimers.get(instance);
        if (timer !== undefined) { clearTimeout(timer); this.#refreshTimers.delete(instance); }
        this.#subscriptions.get(instance)?.stop();
        this.#subscriptions.delete(instance);
    }

    release(instance: string): void {
        this.stop(instance);
        this.#versions.delete(`goal:${instance}`);
        if (!(instance in this.#store.state.instances)) return;
        this.#store.patch((s) => {
            const instances = { ...s.instances };
            delete instances[instance];
            return { instances };
        });
    }

    close(): void {
        this.#epoch += 1;
        this.stop();
        this.#versions.clear();
        this.#store.reset();
    }

    async #refreshInstance(instance: string, epoch: number): Promise<number | undefined> {
        const key = `goal:${instance}`;
        const version = this.#nextVersion(key);
        try {
            const envelope = await this.#transport(instance).getGoals();
            if (!this.#valid(key, version, epoch)) return undefined;
            this.#updateInstance(instance, (s) => ({
                ...s, failure: undefined, goals: envelope.goals, lastSeq: Math.max(s.lastSeq, envelope.lastSeq),
            }));
            return envelope.lastSeq;
        } catch (error) {
            if (!this.#valid(key, version, epoch)) return undefined;
            this.#updateInstance(instance, (s) => ({ ...s, failure: Errors.toError(error) }));
            return undefined;
        }
    }

    #ensureSubscription(instance: string, fromSeq: number): void {
        if (this.#subscriptions.has(instance)) return;
        const epoch = this.#epoch;
        const subscription: InstanceEventSubscription<TaskEvent> = new InstanceEventSubscription<TaskEvent>(fromSeq, {
            onEvent: (event) => {
                if (this.#epoch !== epoch || this.#subscriptions.get(instance) !== subscription || !isGoalEvent(event.type)) return;
                const name = event.instanceName;
                this.#updateInstance(name, (s) => ({ ...s, lastSeq: Math.max(s.lastSeq, event.seq) }));
                if (!this.#refreshTimers.has(name)) {
                    this.#refreshTimers.set(name, setTimeout(() => {
                        this.#refreshTimers.delete(name);
                        if (this.#epoch === epoch) void this.#refreshInstance(name, epoch);
                    }, this.#refreshDelayMs));
                }
                this.#onEvent?.(event);
            },
            onGap: async () => {
                if (this.#subscriptions.get(instance) !== subscription) return undefined;
                const lastSeq = await this.#refreshInstance(instance, epoch);
                return this.#epoch === epoch && lastSeq !== undefined && this.#subscriptions.get(instance) === subscription
                    ? lastSeq + 1
                    : undefined;
            },
            onStatusChange: (status) => {
                if (this.#epoch === epoch && this.#subscriptions.get(instance) === subscription) {
                    this.#updateInstance(instance, (s) => ({ ...s, status }));
                }
            },
            open: (cursor) => this.#transport(instance).subscribe(cursor),
            retryBaseMs: this.#retryBaseMs,
            retryMaxMs: this.#retryMaxMs,
        });
        this.#subscriptions.set(instance, subscription);
        subscription.start();
    }

    #updateInstance(instance: string, update: (state: GoalInstanceState) => GoalInstanceState): void {
        this.#store.patch((s) => ({
            instances: {
                ...s.instances,
                [instance]: update(s.instances[instance] ?? { goals: [], lastSeq: 0, status: "stopped" }),
            },
        }));
    }

    #nextVersion(key: string): number {
        const version = ++this.#versionSerial;
        this.#versions.set(key, version);
        return version;
    }

    #valid(key: string, version: number, epoch: number): boolean {
        return this.#epoch === epoch && this.#versions.get(key) === version;
    }
}
