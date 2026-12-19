import { randomUUID } from "node:crypto";

export interface SandboxHandlePoolOptions<T> {
    readonly acceptanceError?: () => Error | undefined;
    readonly closeItem?: (item: T) => Promise<void> | void;
    readonly closeErrorMessage: string;
    readonly label: string;
    readonly stoppedErrorMessage: string;
}

export class SandboxHandlePool<T> {
    readonly #acceptanceError: () => Error | undefined;
    #cleanup?: Promise<void>;
    readonly #closeErrorMessage: string;
    readonly #closeItem?: (item: T) => Promise<void> | void;
    readonly #items = new Map<string, T>();
    readonly #label: string;
    readonly #stoppedErrorMessage: string;

    get closing(): boolean {
        return this.#cleanup !== undefined;
    }

    constructor(options: SandboxHandlePoolOptions<T>) {
        this.#acceptanceError = options.acceptanceError ?? (() => undefined);
        this.#closeItem = options.closeItem;
        this.#closeErrorMessage = options.closeErrorMessage;
        this.#label = options.label;
        this.#stoppedErrorMessage = options.stoppedErrorMessage;
    }

    checkAcceptance(): Error | undefined {
        return (
            this.#acceptanceError() ??
            (this.#cleanup === undefined ? undefined : new Error(this.#stoppedErrorMessage))
        );
    }

    add(item: T): string {
        const id = randomUUID();
        this.#items.set(id, item);
        return id;
    }

    deleteIfMatch(id: string, item: T): boolean {
        if (this.#items.get(id) !== item) return false;
        this.#items.delete(id);
        return true;
    }

    delete(id: string): T | undefined {
        const item = this.#items.get(id);
        if (item !== undefined) this.#items.delete(id);
        return item;
    }

    require(id: string): T {
        const item = this.#items.get(id);
        if (item !== undefined) return item;
        throw new Error(`${this.#label} is unavailable: ${id}.`);
    }

    clearWith(fn: (item: T) => void): void {
        for (const item of this.#items.values()) fn(item);
        this.#items.clear();
    }

    async close(id: string): Promise<void> {
        const item = this.delete(id);
        if (item !== undefined && this.#closeItem !== undefined) {
            await this.#closeItem(item);
        }
    }

    async closeAll(): Promise<void> {
        this.#cleanup ??= (async () => {
            const items = [...this.#items.values()];
            this.#items.clear();
            if (this.#closeItem === undefined) return;
            const closeItem = this.#closeItem;
            const settled = await Promise.allSettled(
                items.map(async (item) => await closeItem(item)),
            );
            const failures = settled.flatMap((result) =>
                result.status === "rejected" ? [result.reason] : [],
            );
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, this.#closeErrorMessage);
        })();
        await this.#cleanup;
    }
}
