import assert from "node:assert/strict";

export interface Deferred<T = void> {
    promise: Promise<T>;
    resolve: [T] extends [void] ? () => void : (value: T) => void;
    reject: (reason?: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
    let resolve!: Deferred<T>["resolve"];
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res as Deferred<T>["resolve"];
        reject = rej;
    });
    return { promise, reject, resolve };
}

export const barrier = deferred;

export async function waitUntil(
    predicate: () => boolean | Promise<boolean>,
    options: { intervalMs?: number; message?: string | (() => string); timeoutMs?: number } = {},
): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const intervalMs = options.intervalMs ?? 5;
    const deadline = performance.now() + timeoutMs;
    while (!(await predicate())) {
        if (performance.now() >= deadline) {
            const detail =
                typeof options.message === "function"
                    ? options.message()
                    : (options.message ?? "Condition was not reached within timeout");
            assert.fail(detail);
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}

export async function drainMicrotasks(ticks = 4): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
}
