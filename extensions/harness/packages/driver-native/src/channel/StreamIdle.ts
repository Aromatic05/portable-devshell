import * as E from "../ModelErrors.js";
import { ABORT_MSG } from "./Types.js";

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

export async function* withStreamIdleTimeout<T>(
    iterable: AsyncIterable<T>,
    idleTimeoutMs: number | undefined,
    signal: AbortSignal,
    abortController?: AbortController,
): AsyncGenerator<T> {
    const resolvedMs = idleTimeoutMs === undefined ? DEFAULT_STREAM_IDLE_TIMEOUT_MS : idleTimeoutMs;
    if (!Number.isFinite(resolvedMs) || resolvedMs <= 0) {
        for await (const item of iterable) {
            if (signal.aborted) throw E.createAbortError(signal, ABORT_MSG);
            yield item;
        }
        return;
    }

    const iterator = iterable[Symbol.asyncIterator]();
    let timedOut = false;
    let aborted = false;
    let exhausted = false;

    const nextWithTimeout = (): Promise<IteratorResult<T>> => {
        if (signal.aborted) {
            aborted = true;
            return Promise.reject(E.createAbortError(signal, ABORT_MSG));
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
            let settled = false;
            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                fn();
            };
            const onAbort = () => {
                aborted = true;
                finish(() => reject(E.createAbortError(signal, ABORT_MSG)));
            };
            const timer = setTimeout(() => {
                timedOut = true;
                const err = new E.StreamInterruptedError(
                    `Model stream timed out after ${resolvedMs}ms waiting for next chunk`,
                );
                abortController?.abort(err);
                finish(() => reject(err));
            }, resolvedMs);
            timer.unref?.();
            signal.addEventListener("abort", onAbort, { once: true });

            Promise.resolve()
                .then(() => iterator.next())
                .then(
                    (result) => finish(() => resolve(result)),
                    (err: unknown) => {
                        finish(() => {
                            if (signal.aborted) {
                                reject(E.createAbortError(signal, ABORT_MSG));
                            } else if (timedOut) {
                                const reason = abortController?.signal.reason;
                                reject(
                                    reason instanceof Error
                                        ? reason
                                        : new E.StreamInterruptedError(
                                              `Model stream timed out after ${resolvedMs}ms waiting for next chunk`,
                                          ),
                                );
                            } else {
                                reject(err);
                            }
                        });
                    },
                );
        });
    };

    try {
        while (true) {
            const { value, done } = await nextWithTimeout();
            if (done) {
                exhausted = true;
                return;
            }
            yield value;
        }
    } finally {
        if (!exhausted) {
            if (timedOut || aborted) {
                void Promise.resolve()
                    .then(() => iterator.return?.())
                    .catch(() => {});
            } else {
                try {
                    await iterator.return?.();
                } catch {
                    // Ignore cleanup errors on already-closed iterators.
                }
            }
        }
    }
}
