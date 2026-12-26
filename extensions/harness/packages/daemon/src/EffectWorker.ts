export type EffectLane = "driver" | "vcs" | "wakeup" | "channel";
export interface EffectWorkerOptions {
    onError?: (lane: EffectLane, key: string, error: unknown) => void;
}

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
        const ck = `${lane}:${key}`;
        const prev = this.#chains.get(ck) ?? Promise.resolve();
        let resolveRes!: (v: T) => void;
        let rejectRes!: (r: unknown) => void;
        const result = new Promise<T>((res, rej) => {
            resolveRes = res;
            rejectRes = rej;
        });
        const tracked = prev
            .catch(() => undefined)
            .then(async () => {
                try {
                    resolveRes(await fn());
                } catch (err) {
                    this.#onError?.(lane, key, err);
                    rejectRes(err);
                }
            })
            .finally(() => {
                this.#active.delete(tracked);
                const ls = this.#activeByLane.get(lane);
                if (ls) {
                    ls.delete(tracked);
                    if (ls.size === 0) this.#activeByLane.delete(lane);
                }
                if (this.#chains.get(ck) === tracked) this.#chains.delete(ck);
            });
        this.#chains.set(ck, tracked);
        this.#active.add(tracked);
        let ls = this.#activeByLane.get(lane);
        if (!ls) {
            ls = new Set();
            this.#activeByLane.set(lane, ls);
        }
        ls.add(tracked);
        return result;
    }
    async drain(lane?: EffectLane, key?: string): Promise<void> {
        if (lane !== undefined && key !== undefined) {
            for (
                let p = this.#chains.get(`${lane}:${key}`);
                p;
                p = this.#chains.get(`${lane}:${key}`)
            ) {
                await p;
            }
            return;
        }
        for (;;) {
            const snap =
                lane !== undefined ? [...(this.#activeByLane.get(lane) ?? [])] : [...this.#active];
            if (snap.length === 0) return;
            await Promise.allSettled(snap);
        }
    }
    pendingCount = (lane?: EffectLane): number =>
        lane !== undefined ? (this.#activeByLane.get(lane)?.size ?? 0) : this.#active.size;
    async close(): Promise<void> {
        this.#closed = true;
        await this.drain();
    }
}
