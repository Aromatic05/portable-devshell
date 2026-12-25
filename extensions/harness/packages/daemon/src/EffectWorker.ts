export type EffectLane = "driver" | "vcs" | "wakeup" | "channel";

export interface EffectWorkerOptions {
    onError?: (lane: EffectLane, key: string, error: unknown) => void;
}

/**
 * Multi-lane asynchronous side-effect queue (INV-4).
 *
 * Separate lanes ensure a slow or blocked driver never blocks VCS checkpoints,
 * reactive wakeups, or channel notifications, while operations sharing the
 * same `(lane, key)` (typically a threadId) execute strictly in FIFO order.
 */
export class EffectWorker {
    readonly #chains = new Map<string, Promise<void>>();
    readonly #active = new Set<Promise<void>>();
    readonly #activeByLane = new Map<EffectLane, Set<Promise<void>>>();
    readonly #onError?: (lane: EffectLane, key: string, error: unknown) => void;
    #closed = false;

    constructor(options: EffectWorkerOptions = {}) {
        this.#onError = options.onError;
    }

    enqueue<T>(lane: EffectLane, key: string, fn: () => Promise<T>): Promise<T> {
        if (this.#closed) {
            return Promise.reject(
                new Error(`EffectWorker is closed; cannot enqueue ${lane}:${key}`),
            );
        }

        const chainKey = `${lane}:${key}`;
        const previous = this.#chains.get(chainKey) ?? Promise.resolve();

        let resolveResult!: (value: T) => void;
        let rejectResult!: (reason: unknown) => void;
        const resultPromise = new Promise<T>((resolve, reject) => {
            resolveResult = resolve;
            rejectResult = reject;
        });

        const step = previous
            .catch(() => undefined)
            .then(async () => {
                try {
                    const value = await fn();
                    resolveResult(value);
                } catch (error: unknown) {
                    this.#onError?.(lane, key, error);
                    rejectResult(error);
                }
            });

        const tracked = step.finally(() => {
            this.#active.delete(tracked);
            const laneSet = this.#activeByLane.get(lane);
            if (laneSet) {
                laneSet.delete(tracked);
                if (laneSet.size === 0) {
                    this.#activeByLane.delete(lane);
                }
            }
            if (this.#chains.get(chainKey) === tracked) {
                this.#chains.delete(chainKey);
            }
        });

        this.#chains.set(chainKey, tracked);
        this.#active.add(tracked);
        let laneSet = this.#activeByLane.get(lane);
        if (!laneSet) {
            laneSet = new Set();
            this.#activeByLane.set(lane, laneSet);
        }
        laneSet.add(tracked);

        return resultPromise;
    }

    /**
     * Wait until all queued tasks (optionally filtered to a single lane or key) settle.
     */
    async drain(lane?: EffectLane, key?: string): Promise<void> {
        if (lane !== undefined && key !== undefined) {
            const chainKey = `${lane}:${key}`;
            while (true) {
                const pending = this.#chains.get(chainKey);
                if (!pending) return;
                await pending;
            }
        }

        while (true) {
            const snapshot =
                lane !== undefined ? [...(this.#activeByLane.get(lane) ?? [])] : [...this.#active];
            if (snapshot.length === 0) {
                return;
            }
            await Promise.allSettled(snapshot);
        }
    }

    pendingCount(lane?: EffectLane): number {
        if (lane !== undefined) {
            return this.#activeByLane.get(lane)?.size ?? 0;
        }
        return this.#active.size;
    }

    async close(): Promise<void> {
        this.#closed = true;
        await this.drain();
    }
}
