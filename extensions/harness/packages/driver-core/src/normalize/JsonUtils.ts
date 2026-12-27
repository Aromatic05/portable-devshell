import type { JsonObject, JsonValue } from "@portable-devshell/harness-contracts";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    isRecord(value) ? value : undefined;

export function pickRecord(obj: unknown, ...keys: string[]): Record<string, unknown> | undefined {
    if (!isRecord(obj)) return undefined;
    for (const key of keys) {
        const value = obj[key];
        if (isRecord(value)) return value;
    }
    return undefined;
}

export const asString = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

export function asOptionalString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export const asNumber = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const asBoolean = (value: unknown): boolean | undefined =>
    typeof value === "boolean" ? value : undefined;

export const asStringArray = (value: unknown): string[] | undefined =>
    Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : undefined;

export function toJsonValue(value: unknown): JsonValue {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
    ) {
        return value;
    }
    if (Array.isArray(value)) return value.map(toJsonValue);
    if (isRecord(value)) {
        const result: JsonObject = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) result[key] = toJsonValue(entry);
        }
        return result;
    }
    return String(value);
}

export const asJsonValue = toJsonValue;

export function pickString(obj: unknown, ...keys: string[]): string | undefined {
    if (!isRecord(obj)) return undefined;
    for (const key of keys) {
        const value = asOptionalString(obj[key]);
        if (value !== undefined) return value;
    }
    return undefined;
}

export function pickNumber(obj: unknown, ...keys: string[]): number | undefined {
    if (!isRecord(obj)) return undefined;
    for (const key of keys) {
        const value = asNumber(obj[key]);
        if (value !== undefined) return value;
    }
    return undefined;
}

export type Compacted<T> = {
    [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
    [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

export function compactObj<T extends Record<string, unknown>>(obj: T): Compacted<T> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
        if (obj[key] !== undefined) out[key] = obj[key];
    }
    return out as Compacted<T>;
}

export function setBoundedMapEntry<K, V>(
    map: Map<K, V>,
    key: K,
    value: V,
    maxSize: number,
): K | undefined {
    map.delete(key);
    map.set(key, value);
    let evicted: K | undefined;
    while (map.size > maxSize) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
        evicted = oldest;
    }
    return evicted;
}

export class SingleFlightMap<K, V> {
    readonly #inflight = new Map<K, Promise<V>>();

    run(key: K, task: () => Promise<V>): Promise<V> {
        const existing = this.#inflight.get(key);
        if (existing) return existing;
        const promise = Promise.resolve()
            .then(task)
            .finally(() => {
                if (this.#inflight.get(key) === promise) this.#inflight.delete(key);
            });
        this.#inflight.set(key, promise);
        return promise;
    }
    has(key: K): boolean {
        return this.#inflight.has(key);
    }
    values(): IterableIterator<Promise<V>> {
        return this.#inflight.values();
    }
}

export class KeyedLockMap<K> {
    readonly #chains = new Map<K, Promise<void>>();

    async run<T>(key: K, task: () => Promise<T>): Promise<T> {
        const prev = this.#chains.get(key) ?? Promise.resolve();
        let release!: () => void;
        const tail = prev
            .catch(() => undefined)
            .then(
                () =>
                    new Promise<void>((resolve) => {
                        release = resolve;
                    }),
            );
        this.#chains.set(key, tail);
        await prev.catch(() => undefined);
        try {
            return await task();
        } finally {
            release();
            if (this.#chains.get(key) === tail) this.#chains.delete(key);
        }
    }
    values(): IterableIterator<Promise<void>> {
        return this.#chains.values();
    }
}

export const formatErrorMessage = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);
