import { Errors } from "../../util/Errors.js";
import { InstanceEventProjection } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import { type GoalSnapshot, isGoalEvent, type TaskEvent } from "./Model.js";
import type { TaskTransport } from "./Transport.js";

interface GoalInstanceState {
    failure?: Error;
    goals: GoalSnapshot[];
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}
export interface GoalViewModelState {
    instances: Record<string, GoalInstanceState>;
}
interface GoalViewModelOptions {
    onEvent?(event: TaskEvent): void;
    refreshDelayMs?: number;
    retryBaseMs?: number;
    retryMaxMs?: number;
    transport(instance: string): TaskTransport;
}

export class GoalViewModel {
    readonly #proj: InstanceEventProjection<GoalViewModelState, GoalInstanceState, TaskEvent>;

    constructor(options: GoalViewModelOptions) {
        this.#proj = new InstanceEventProjection(
            () => ({ instances: {} }),
            () => ({ goals: [], lastSeq: 0, status: "stopped" }),
            {
                ...options,
                accepts: (event) => isGoalEvent(event.type),
                open: (instance, cursor) => options.transport(instance).subscribe(cursor),
                read: async (instance, signal) => {
                    try {
                        const { goals, lastSeq } = await options
                            .transport(instance)
                            .getGoals(signal);
                        if (signal.aborted) return;
                        this.#proj.updateInstance(instance, (s) => ({
                            ...s,
                            failure: undefined,
                            goals,
                            lastSeq: Math.max(s.lastSeq, lastSeq),
                        }));
                        this.#proj.emit();
                        return lastSeq;
                    } catch (error) {
                        if (signal.aborted) return;
                        this.#proj.updateInstance(instance, (s) => ({
                            ...s,
                            failure: Errors.toError(error),
                        }));
                        this.#proj.emit();
                    }
                },
            },
        );
    }

    get state(): Readonly<GoalViewModelState> {
        return this.#proj.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#proj.subscribe(listener);
    }
    load(instance: string): Promise<void> {
        return this.#proj.load(instance);
    }
    async refresh(instance: string): Promise<void> {
        await this.#proj.refresh(instance);
    }
    stop(instance?: string): void {
        this.#proj.stop(instance);
    }
    release(instance: string): void {
        this.#proj.stop(instance);
        if (this.#proj.deleteInstance(instance)) this.#proj.emit();
    }
    close(): void {
        this.#proj.reset(true);
    }
}
