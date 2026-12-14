import type { JsonValue } from "@portable-devshell/shared";
import type {
    QuickJSContext,
    QuickJSDeferredPromise,
    QuickJSHandle,
    QuickJSRuntime,
} from "quickjs-emscripten";

import type { QuickJsEngineLimits } from "../Api.js";
import { toErrorMessage, toQuickJsHandle } from "./ValueCodec.js";

export interface AsyncSchedulerOptions {
    readonly jsonParseHandle: QuickJSHandle;
    readonly limits: Pick<
        QuickJsEngineLimits,
        "maxConcurrentCalls" | "maxQueuedCalls"
    >;
    readonly runSyncSlice: <T>(work: () => T) => T;
    readonly runtime: QuickJSRuntime;
    readonly signal: AbortSignal;
    readonly vm: QuickJSContext;
}

export class AsyncScheduler {
    readonly #activeDeferreds = new Set<QuickJSDeferredPromise>();
    readonly #activeTimers = new Set<ReturnType<typeof setTimeout>>();
    readonly #jsonParseHandle: QuickJSHandle;
    readonly #limits: Pick<
        QuickJsEngineLimits,
        "maxConcurrentCalls" | "maxQueuedCalls"
    >;
    readonly #onAbort: () => void;
    readonly #pendingQueue: Array<() => void> = [];
    readonly #runSyncSlice: <T>(work: () => T) => T;
    readonly #runtime: QuickJSRuntime;
    readonly #signal: AbortSignal;
    readonly #vm: QuickJSContext;

    #disposed = false;
    #inFlight = 0;
    #notifyWaiter?: () => void;
    #toolCalls = 0;

    constructor(options: AsyncSchedulerOptions) {
        this.#jsonParseHandle = options.jsonParseHandle;
        this.#limits = options.limits;
        this.#runSyncSlice = options.runSyncSlice;
        this.#runtime = options.runtime;
        this.#signal = options.signal;
        this.#vm = options.vm;
        this.#onAbort = () => this.#wake();
        this.#signal.addEventListener("abort", this.#onAbort, { once: true });
    }

    get toolCalls(): number {
        return this.#toolCalls;
    }

    hasPendingWork(): boolean {
        return (
            this.#inFlight > 0 ||
            this.#pendingQueue.length > 0 ||
            this.#activeTimers.size > 0
        );
    }

    registerTimer(timer: ReturnType<typeof setTimeout>): void {
        this.#activeTimers.add(timer);
    }

    unregisterTimer(timer: ReturnType<typeof setTimeout>): void {
        this.#activeTimers.delete(timer);
    }

    drainPendingJobs(): void {
        this.#runSyncSlice(() => {
            while (true) {
                const pending = this.#runtime.executePendingJobs();
                if (pending.error !== undefined) {
                    pending.error.dispose();
                    return;
                }
                if (pending.value === 0) return;
            }
        });
    }

    waitForEvent(): Promise<void> {
        if (this.#signal.aborted || this.#disposed) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            this.#notifyWaiter = resolve;
        });
    }

    bridgeAsync(
        operation: () => Promise<JsonValue | undefined>,
        countAsCall: boolean,
    ): QuickJSHandle {
        const maxPending =
            this.#limits.maxConcurrentCalls + this.#limits.maxQueuedCalls;
        if (this.#inFlight + this.#pendingQueue.length >= maxPending) {
            throw new Error(
                `Maximum pending host calls (${maxPending}) exceeded.`,
            );
        }
        const deferred = this.#vm.newPromise();
        this.#activeDeferreds.add(deferred);
        if (countAsCall) this.#toolCalls += 1;

        const startOperation = () => {
            if (this.#disposed || this.#signal.aborted) {
                this.#activeDeferreds.delete(deferred);
                if (deferred.alive) deferred.dispose();
                this.#wake();
                return;
            }
            this.#inFlight += 1;
            void Promise.resolve()
                .then(() => {
                    // The script may have ended before this microtask runs.
                    this.#signal.throwIfAborted();
                    return operation();
                })
                .then(
                    (result) => {
                        this.#inFlight = Math.max(0, this.#inFlight - 1);
                        this.#activeDeferreds.delete(deferred);
                        if (this.#disposed || this.#signal.aborted) {
                            if (deferred.alive) deferred.dispose();
                            this.#wake();
                            return;
                        }
                        try {
                            this.#runSyncSlice(() => {
                                const handle = toQuickJsHandle(
                                    this.#vm,
                                    this.#jsonParseHandle,
                                    result,
                                );
                                try {
                                    // Promise resolution can invoke a guest-defined `then` getter.
                                    deferred.resolve(handle);
                                } finally {
                                    handle.dispose();
                                }
                            });
                        } catch (error) {
                            const errHandle = this.#vm.newError(
                                toErrorMessage(error),
                            );
                            deferred.reject(errHandle);
                            errHandle.dispose();
                        } finally {
                            if (deferred.alive) deferred.dispose();
                            this.drainPendingJobs();
                            this.#pumpQueue();
                            this.#wake();
                        }
                    },
                    (error: unknown) => {
                        this.#inFlight = Math.max(0, this.#inFlight - 1);
                        this.#activeDeferreds.delete(deferred);
                        if (this.#disposed || this.#signal.aborted) {
                            if (deferred.alive) deferred.dispose();
                            this.#wake();
                            return;
                        }
                        const errHandle = this.#vm.newError(
                            toErrorMessage(error),
                        );
                        deferred.reject(errHandle);
                        errHandle.dispose();
                        if (deferred.alive) deferred.dispose();
                        this.drainPendingJobs();
                        this.#pumpQueue();
                        this.#wake();
                    },
                );
        };

        if (this.#inFlight < this.#limits.maxConcurrentCalls) {
            startOperation();
        } else {
            this.#pendingQueue.push(startOperation);
        }
        return deferred.handle;
    }

    dispose(): void {
        this.#disposed = true;
        this.#signal.removeEventListener("abort", this.#onAbort);
        this.#wake();
        this.#pendingQueue.length = 0;
        for (const activeTimer of this.#activeTimers) {
            clearTimeout(activeTimer);
        }
        this.#activeTimers.clear();
        for (const deferred of this.#activeDeferreds) {
            if (deferred.alive) deferred.dispose();
        }
        this.#activeDeferreds.clear();
    }

    #pumpQueue(): void {
        while (
            !this.#disposed &&
            !this.#signal.aborted &&
            this.#inFlight < this.#limits.maxConcurrentCalls &&
            this.#pendingQueue.length > 0
        ) {
            const next = this.#pendingQueue.shift()!;
            next();
        }
    }

    #wake(): void {
        const cb = this.#notifyWaiter;
        this.#notifyWaiter = undefined;
        cb?.();
    }
}
