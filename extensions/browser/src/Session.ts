import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { decodeMessage, encodeMessage, encodeRecord, WireDecoder, WireKind } from "./Wire.js";

export interface BrowserRequestEvent {
    method: string;
    url: string;
    status: number;
}

export interface BrowserSessionOptions {
    requestTimeoutMs?: number;
    maxQueuedRequests?: number;
}

export interface BrowserRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_QUEUED_REQUESTS = 256;
const CLOSE_TIMEOUT_MS = 8_000;

function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error(
        signal.reason !== undefined ? String(signal.reason) : "Browser request was aborted.",
    );
    error.name = "AbortError";
    return error;
}

interface Reply {
    id?: number;
    result?: ExtensionJsonValue;
    error?: string;
    event?: "request";
    method?: string;
    url?: string;
    status?: number;
}
interface Pending {
    resolve(value: ExtensionJsonValue): void;
    reject(reason: Error): void;
}

/** One profile's Worker process. Only the latest complete frame is retained. */
export class BrowserSession {
    readonly #pending = new Map<number, Pending>();
    readonly #waiters = new Set<() => void>();
    readonly #requestQueue: BrowserRequestEvent[] = [];
    readonly #requestTimeoutMs: number;
    readonly #maxQueuedRequests: number;
    readonly #reader: Promise<void>;
    #requestDrain?: Promise<void>;
    #writes: Promise<void> = Promise.resolve();
    #id = 0;
    #closed = false;
    #frameSequence = 0;
    #frame?: { sequence: number; bytes: Uint8Array };
    #viewers = 0;
    #cast: Promise<ExtensionJsonValue> = Promise.resolve(null);
    #castActive = false;

    constructor(
        private readonly process: ExtensionWorkerProcess,
        private readonly onRequest: (event: BrowserRequestEvent) => Promise<void>,
        private readonly onFailure: (error: unknown) => void,
        options: BrowserSessionOptions = {},
    ) {
        this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#maxQueuedRequests = options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS;
        if (
            typeof this.#requestTimeoutMs !== "number" ||
            Number.isNaN(this.#requestTimeoutMs) ||
            this.#requestTimeoutMs < 0
        ) {
            throw new RangeError("Browser request timeout must be a non-negative number.");
        }
        if (!Number.isInteger(this.#maxQueuedRequests) || this.#maxQueuedRequests < 0) {
            throw new RangeError("Browser request queue capacity must be a non-negative integer.");
        }
        this.#reader = this.#read()
            .catch((error) => {
                this.onFailure(error);
                this.#end(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => this.process.close());
    }

    get closed() {
        return this.#closed;
    }

    request(
        op: string,
        args: ExtensionJsonValue = null,
        options?: BrowserRequestOptions,
    ): Promise<ExtensionJsonValue> {
        if (this.#closed) return Promise.reject(new Error("Browser session is closed."));
        const signal = options?.signal;
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
        if (typeof timeoutMs !== "number" || Number.isNaN(timeoutMs) || timeoutMs < 0) {
            return Promise.reject(
                new RangeError("Browser request timeout must be a non-negative number."),
            );
        }
        const id = ++this.#id;
        let dispatched = false;
        let cancellationSent = false;
        const cancelRemote = () => {
            if (cancellationSent || this.#closed) return;
            cancellationSent = true;
            const packet = encodeMessage({ id: ++this.#id, op: "cancel", args: { id } });
            this.#writes = this.#writes
                .then(async () => {
                    if (!this.#closed) await this.process.write(packet);
                })
                .catch((error) => {
                    this.#end(error instanceof Error ? error : new Error(String(error)));
                });
        };
        const result = new Promise<ExtensionJsonValue>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                signal?.removeEventListener("abort", onAbort);
            };
            const settle = (finish: () => void) => {
                if (!this.#pending.delete(id)) return;
                cleanup();
                finish();
            };
            const onAbort = () => {
                if (!dispatched) {
                    settle(() => reject(abortError(signal!)));
                } else {
                    // A queued Worker request can be cancelled; a started CLI
                    // command must report its actual outcome, not a false rollback.
                    cancelRemote();
                }
            };
            this.#pending.set(id, {
                resolve: (value) => {
                    cleanup();
                    resolve(value);
                },
                reject: (reason) => {
                    cleanup();
                    reject(reason);
                },
            });
            if (Number.isFinite(timeoutMs)) {
                timer = setTimeout(() => {
                    if (dispatched) cancelRemote();
                    const uncertainty = dispatched
                        ? " Worker outcome is unconfirmed; do not blindly retry."
                        : "";
                    settle(() =>
                        reject(
                            new Error(
                                `Browser request "${op}" timed out after ${timeoutMs}ms.${uncertainty}`,
                            ),
                        ),
                    );
                }, timeoutMs);
            }
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        const packet = encodeMessage({ id, op, args });
        this.#writes = this.#writes
            .then(async () => {
                if (!this.#pending.has(id) || this.#closed) return;
                dispatched = true;
                await this.process.write(packet);
            })
            .catch((error) => {
                this.#end(error instanceof Error ? error : new Error(String(error)));
            });
        return result;
    }

    #awaitCast(signal: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (signal.aborted || this.#closed) return resolve();
            const onAbort = () => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
            this.#cast.then(
                () => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                },
                (error) => {
                    signal.removeEventListener("abort", onAbort);
                    if (signal.aborted || this.#closed) resolve();
                    else reject(error);
                },
            );
        });
    }

    async *frames(signal: AbortSignal): AsyncGenerator<Uint8Array> {
        signal.throwIfAborted();
        this.#viewers++;
        if (this.#viewers === 1) {
            this.#cast = this.#cast
                .catch(() => null)
                .then(async () => {
                    const value = await this.request("cast", true);
                    if (this.#viewers === 0) {
                        if (!this.#closed) await this.request("cast", false).catch(() => undefined);
                        return value;
                    }
                    this.#castActive = true;
                    return value;
                });
        }
        try {
            await this.#awaitCast(signal);
            let sequence = 0;
            while (!this.#closed && !signal.aborted) {
                if (this.#frame !== undefined && this.#frame.sequence > sequence) {
                    sequence = this.#frame.sequence;
                    yield this.#frame.bytes;
                } else {
                    await new Promise<void>((resolve) => {
                        const done = () => {
                            this.#waiters.delete(done);
                            signal.removeEventListener("abort", done);
                            resolve();
                        };
                        this.#waiters.add(done);
                        signal.addEventListener("abort", done, { once: true });
                        if (
                            signal.aborted ||
                            this.#closed ||
                            (this.#frame?.sequence ?? 0) > sequence
                        )
                            done();
                    });
                }
            }
        } finally {
            if (--this.#viewers === 0) {
                this.#frame = undefined;
                if (this.#castActive && !this.#closed) {
                    this.#castActive = false;
                    const stopCast = this.#cast
                        .catch(() => null)
                        .then(() => this.request("cast", false));
                    this.#cast = stopCast;
                    try {
                        await stopCast;
                    } catch {
                        // Guard cleanup errors so they never mask the primary failure.
                    }
                }
            }
        }
    }

    async close(): Promise<void> {
        if (!this.#closed) {
            try {
                await this.request("close", null, { timeoutMs: CLOSE_TIMEOUT_MS }).catch(
                    () => undefined,
                );
            } finally {
                await this.process.close();
            }
        } else {
            await this.process.close();
        }
        await this.#reader;
        await this.#flushRequests();
    }

    async #read(): Promise<void> {
        const decoder = new WireDecoder();
        for (;;) {
            const bytes = await this.process.read();
            if (bytes === undefined) break;
            for (const record of decoder.push(bytes)) {
                if (record.kind === WireKind.frame) {
                    if (this.#viewers === 0) continue;
                    this.#frame = {
                        sequence: ++this.#frameSequence,
                        bytes: encodeRecord(record.kind, record.data),
                    };
                    for (const wake of this.#waiters) wake();
                    continue;
                }
                const reply = decodeMessage(record) as Reply;
                if (
                    reply.event === "request" &&
                    reply.method !== undefined &&
                    reply.url !== undefined &&
                    reply.status !== undefined
                ) {
                    this.#enqueueRequest({
                        method: reply.method,
                        url: reply.url,
                        status: reply.status,
                    });
                } else if (reply.id !== undefined) {
                    const pending = this.#pending.get(reply.id);
                    this.#pending.delete(reply.id);
                    if (reply.error !== undefined) pending?.reject(new Error(reply.error));
                    else pending?.resolve(reply.result ?? null);
                }
            }
        }
        this.#end(new Error("Browser Worker process exited."));
    }

    #enqueueRequest(event: BrowserRequestEvent): void {
        if (this.#maxQueuedRequests === 0) return;
        while (this.#requestQueue.length >= this.#maxQueuedRequests) {
            this.#requestQueue.shift();
        }
        this.#requestQueue.push(event);
        if (this.#requestDrain === undefined) {
            this.#requestDrain = this.#drainRequests();
        }
    }

    async #drainRequests(): Promise<void> {
        try {
            while (this.#requestQueue.length > 0) {
                const event = this.#requestQueue.shift()!;
                try {
                    await this.onRequest(event);
                } catch (error) {
                    this.onFailure(error);
                }
            }
        } finally {
            this.#requestDrain = undefined;
            if (this.#requestQueue.length > 0) {
                this.#requestDrain = this.#drainRequests();
            }
        }
    }

    async #flushRequests(): Promise<void> {
        while (this.#requestDrain !== undefined) {
            await this.#requestDrain;
        }
    }

    #end(error: Error): void {
        this.#closed = true;
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        for (const wake of this.#waiters) wake();
    }
}
