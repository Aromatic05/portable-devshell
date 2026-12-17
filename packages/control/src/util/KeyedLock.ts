interface ReadWriteWaiter {
    readonly exclusive: boolean;
    readonly grant: () => void;
}

interface ReadWriteState {
    activeShared: number;
    exclusiveActive: boolean;
    readonly queue: ReadWriteWaiter[];
}

/**
 * Per-key FIFO async mutex that serializes operations sharing a key and
 * automatically cleans up idle entries once the queue drains.
 */
export class KeyedMutex {
    readonly #chains = new Map<string, Promise<void>>();

    async run<Result>(
        key: string,
        operation: () => Promise<Result>,
    ): Promise<Result> {
        const previous = this.#chains.get(key) ?? Promise.resolve();
        const current = previous.then(operation, operation);
        const completion = current.then(
            () => undefined,
            () => undefined,
        );
        this.#chains.set(key, completion);
        try {
            return await current;
        } finally {
            if (this.#chains.get(key) === completion) {
                this.#chains.delete(key);
            }
        }
    }
}

/**
 * Per-key FIFO read-write lock supporting concurrent shared readers and
 * exclusive writers without writer starvation, pruning idle lock entries.
 */
export class KeyedReadWriteLock {
    readonly #states = new Map<string, ReadWriteState>();

    async runExclusive<Result>(
        key: string,
        operation: () => Promise<Result>,
    ): Promise<Result> {
        await this.#acquire(key, true);
        try {
            return await operation();
        } finally {
            this.#release(key, true);
        }
    }

    async runShared<Result>(
        key: string,
        operation: () => Promise<Result>,
    ): Promise<Result> {
        await this.#acquire(key, false);
        try {
            return await operation();
        } finally {
            this.#release(key, false);
        }
    }

    #acquire(key: string, exclusive: boolean): Promise<void> | void {
        let state = this.#states.get(key);
        if (state === undefined) {
            state = { activeShared: 0, exclusiveActive: false, queue: [] };
            this.#states.set(key, state);
        }
        if (exclusive) {
            if (
                !state.exclusiveActive &&
                state.activeShared === 0 &&
                state.queue.length === 0
            ) {
                state.exclusiveActive = true;
                return;
            }
        } else if (!state.exclusiveActive && state.queue.length === 0) {
            state.activeShared += 1;
            return;
        }
        return new Promise<void>((resolve) => {
            state.queue.push({ exclusive, grant: resolve });
        });
    }

    #release(key: string, exclusive: boolean): void {
        const state = this.#states.get(key);
        if (state === undefined) return;
        if (exclusive) {
            state.exclusiveActive = false;
        } else {
            state.activeShared = Math.max(0, state.activeShared - 1);
        }
        this.#drain(key, state);
    }

    #drain(key: string, state: ReadWriteState): void {
        if (state.exclusiveActive) return;
        if (state.queue.length === 0) {
            if (state.activeShared === 0) {
                this.#states.delete(key);
            }
            return;
        }
        const head = state.queue[0]!;
        if (head.exclusive) {
            if (state.activeShared === 0) {
                state.queue.shift();
                state.exclusiveActive = true;
                head.grant();
            }
            return;
        }
        while (state.queue.length > 0 && !state.queue[0]!.exclusive) {
            const waiter = state.queue.shift()!;
            state.activeShared += 1;
            waiter.grant();
        }
    }
}
