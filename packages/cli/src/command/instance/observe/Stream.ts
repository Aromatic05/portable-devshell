import type { CliClientEventStream } from "../../../transport/Client.js";

export interface CliCommandWatchStreamOptions {
    loadFromSeq(): Promise<number>;
    maxEvents?: number;
    signal?: AbortSignal | void;
    onEvent(): Promise<void>;
    subscribe(fromSeq: number): Promise<CliClientEventStream>;
}

export async function followCliCommandWatchStream(
    options: CliCommandWatchStreamOptions,
): Promise<void> {
    let handled = 0;
    let stream: CliClientEventStream | undefined;
    try {
        while (!options.signal?.aborted) {
            const fromSeq = await options.loadFromSeq();
            if (options.signal?.aborted) return;
            if (options.maxEvents !== undefined && handled >= options.maxEvents) {
                return;
            }
            try {
                const subscribed = await untilOutputClosed(async () => {
                    const candidate = await options.subscribe(fromSeq);
                    // Closing the client can race a just-completed subscription.
                    if (options.signal?.aborted) candidate.close();
                    return candidate;
                }, options.signal);
                if (subscribed === outputClosed) return;
                stream = subscribed;
            } catch (error) {
                if (isStreamGap(error)) {
                    continue;
                }
                throw error;
            }
            while (
                !options.signal?.aborted &&
                (options.maxEvents === undefined || handled < options.maxEvents)
            ) {
                try {
                    const active = stream;
                    const event = await untilOutputClosed(() => active.nextEvent(), options.signal);
                    if (event === outputClosed) return;
                } catch (error) {
                    stream.close();
                    stream = undefined;
                    if (isStreamGap(error)) {
                        break;
                    }
                    throw error;
                }
                handled += 1;
                await options.onEvent();
            }
            if (stream !== undefined) {
                return;
            }
        }
    } finally {
        stream?.close();
    }
}

const outputClosed = Symbol("watch output closed");

async function untilOutputClosed<T>(
    run: () => Promise<T>,
    signal?: AbortSignal | void,
): Promise<T | typeof outputClosed> {
    if (signal === undefined) return await run();
    if (signal.aborted) return outputClosed;
    const pending = run();
    if (signal.aborted) {
        void pending.catch(() => undefined);
        return outputClosed;
    }
    let onAbort!: () => void;
    const stopped = new Promise<typeof outputClosed>((resolve) => {
        onAbort = () => {
            void pending.catch(() => undefined);
            resolve(outputClosed);
        };
    });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
        return await Promise.race([pending, stopped]);
    } finally {
        signal.removeEventListener("abort", onAbort);
    }
}

function isStreamGap(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "stream.gap"
    );
}
