import {
    BinaryWireDecoder,
    WireKind,
    decodeWireMessage,
    encodeWireMessage,
    encodeWireRecord,
} from "./Wire.js";

export interface WorkerWireProcess {
    read(): Promise<Uint8Array | undefined>;
    write(bytes: Uint8Array): Promise<void>;
    close(): Promise<void>;
}

export interface WorkerWireReply<TValue = unknown> {
    id?: number;
    result?: TValue;
    error?: string;
    code?: string;
    [key: string]: unknown;
}

export interface WorkerWireRequestOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
    unconfirmedOnAbandon?: boolean;
}

export interface WorkerWireCastConfig<TValue = unknown> {
    startArgs: TValue;
    stopArgs: TValue;
    onStarted?: (value: TValue) => void;
    onStopped?: () => void;
    onFrame?: () => void;
}

export interface WorkerWireSessionConfig<TValue = unknown> {
    label: string;
    exitMessage: string;
    maxRecord: number;
    wireLabel: string;
    requestTimeoutMs?: number;
    closeTimeoutMs?: number;
    validateTimeout?: boolean;
    cancelMode?: "none" | "deferred-on-dispatch" | "immediate";
    timeoutUncertaintyNotice?: string;
    endOnCloseMessage?: string;
    cast?: WorkerWireCastConfig<TValue>;
    onFailure: (error: unknown) => void;
    onMessage?: (reply: WorkerWireReply<TValue>) => boolean | void;
    mapReplyError?: (reply: WorkerWireReply<TValue>) => Error;
    onUnconfirmedAbandon?: (id: number, reason: Error) => Error;
    onReplySettled?: (id: number) => void;
    onEnd?: () => void;
}

interface Pending<TValue> {
    resolve(value: TValue): void;
    reject(reason: Error): void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 8_000;

function abortError(signal: AbortSignal, label: string): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error(
        signal.reason !== undefined ? String(signal.reason) : `${label} request was aborted.`,
    );
    error.name = "AbortError";
    return error;
}

function validateNonNegativeTimeout(timeoutMs: number, label: string): void {
    if (typeof timeoutMs !== "number" || Number.isNaN(timeoutMs) || timeoutMs < 0) {
        throw new RangeError(`${label} request timeout must be a non-negative number.`);
    }
}

/** Shared duplex RPC and latest-frame screencast session over a length-prefixed wire process. */
export class WorkerWireSession<TValue = unknown> {
    readonly #pending = new Map<number, Pending<TValue>>();
    readonly #waiters = new Set<() => void>();
    readonly #requestTimeoutMs: number;
    readonly #closeTimeoutMs: number;
    readonly #reader: Promise<void>;
    #writes: Promise<void> = Promise.resolve();
    #id = 0;
    #closed = false;
    #frameSequence = 0;
    #frame?: { sequence: number; bytes: Uint8Array };
    #viewers = 0;
    #cast: Promise<TValue> = Promise.resolve(null as TValue);
    #castActive = false;

    constructor(
        private readonly process: WorkerWireProcess,
        private readonly config: WorkerWireSessionConfig<TValue>,
    ) {
        this.#requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#closeTimeoutMs = config.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
        if (config.validateTimeout) {
            validateNonNegativeTimeout(this.#requestTimeoutMs, config.label);
        }
        this.#reader = this.#read()
            .catch((error: unknown) => {
                this.config.onFailure(error);
                this.#end(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => this.process.close());
    }

    get closed(): boolean {
        return this.#closed;
    }

    get viewers(): number {
        return this.#viewers;
    }

    sendMessage(value: unknown, swallowError = false): void {
        if (this.#closed) return;
        const packet = encodeWireMessage(value, this.config.maxRecord, this.config.wireLabel);
        this.#writes = this.#writes
            .then(async () => {
                if (!this.#closed) await this.process.write(packet);
            })
            .catch((error: unknown) => {
                if (!swallowError) {
                    this.#end(error instanceof Error ? error : new Error(String(error)));
                }
            });
    }

    request(
        op: string,
        args: TValue = null as TValue,
        options?: WorkerWireRequestOptions,
    ): Promise<TValue> {
        if (this.#closed) {
            return Promise.reject(new Error(`${this.config.label} session is closed.`));
        }
        const signal = options?.signal;
        if (signal?.aborted) return Promise.reject(abortError(signal, this.config.label));
        const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
        if (this.config.validateTimeout) {
            try {
                validateNonNegativeTimeout(timeoutMs, this.config.label);
            } catch (error) {
                return Promise.reject(error);
            }
        }
        const id = ++this.#id;
        let dispatched = false;
        let cancellationSent = false;
        const cancelMode = this.config.cancelMode ?? "none";
        const cancelRemote = () => {
            if (cancellationSent || this.#closed) return;
            cancellationSent = true;
            this.sendMessage({ id: ++this.#id, op: "cancel", args: { id } });
        };

        const result = new Promise<TValue>((resolve, reject) => {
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
            const abandon = (reason: Error) => {
                if (
                    options?.unconfirmedOnAbandon &&
                    dispatched &&
                    this.#pending.has(id) &&
                    this.config.onUnconfirmedAbandon
                ) {
                    cleanup();
                    reject(this.config.onUnconfirmedAbandon(id, reason));
                } else {
                    settle(() => reject(reason));
                }
            };
            const onAbort = () => {
                if (cancelMode === "immediate") {
                    cancelRemote();
                    settle(() => reject(abortError(signal!, this.config.label)));
                } else if (cancelMode === "deferred-on-dispatch") {
                    if (!dispatched) settle(() => reject(abortError(signal!, this.config.label)));
                    else cancelRemote();
                } else {
                    abandon(abortError(signal!, this.config.label));
                }
            };
            this.#pending.set(id, {
                resolve: (value) => {
                    cleanup();
                    this.config.onReplySettled?.(id);
                    resolve(value);
                },
                reject: (reason) => {
                    cleanup();
                    this.config.onReplySettled?.(id);
                    reject(reason);
                },
            });
            if (Number.isFinite(timeoutMs)) {
                timer = setTimeout(() => {
                    if (
                        cancelMode === "immediate" ||
                        (cancelMode === "deferred-on-dispatch" && dispatched)
                    ) {
                        cancelRemote();
                    }
                    const uncertainty =
                        dispatched && this.config.timeoutUncertaintyNotice
                            ? this.config.timeoutUncertaintyNotice
                            : "";
                    const timeoutErr = new Error(
                        `${this.config.label} request "${op}" timed out after ${timeoutMs}ms.${uncertainty}`,
                    );
                    if (cancelMode === "none") abandon(timeoutErr);
                    else settle(() => reject(timeoutErr));
                }, timeoutMs);
            }
            signal?.addEventListener("abort", onAbort, { once: true });
        });

        const packet = encodeWireMessage(
            { id, op, args },
            this.config.maxRecord,
            this.config.wireLabel,
        );
        this.#writes = this.#writes
            .then(async () => {
                if (!this.#pending.has(id) || this.#closed) return;
                dispatched = true;
                await this.process.write(packet);
            })
            .catch((error: unknown) => {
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
        const cast = this.config.cast;
        if (!cast) throw new Error(`${this.config.label} session does not support screencast.`);
        signal.throwIfAborted();
        this.#viewers++;
        if (this.#viewers === 1) {
            this.#cast = this.#cast
                .catch(() => null as TValue)
                .then(async () => {
                    const value = await this.request("cast", cast.startArgs);
                    if (this.#viewers === 0) {
                        if (!this.#closed) {
                            await this.request("cast", cast.stopArgs).catch(() => undefined);
                        }
                        return value;
                    }
                    this.#castActive = true;
                    cast.onStarted?.(value);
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
                        ) {
                            done();
                        }
                    });
                }
            }
        } finally {
            if (--this.#viewers === 0) {
                this.#frame = undefined;
                if (this.#castActive && !this.#closed) {
                    this.#castActive = false;
                    cast.onStopped?.();
                    const stopCast = this.#cast
                        .catch(() => null as TValue)
                        .then(() => this.request("cast", cast.stopArgs));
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
        if (this.config.endOnCloseMessage !== undefined) {
            if (!this.#closed) {
                try {
                    await Promise.race([
                        this.request("close", null as TValue, {
                            timeoutMs: this.#closeTimeoutMs,
                        }).catch(() => undefined),
                        new Promise<void>((resolve) => setTimeout(resolve, this.#closeTimeoutMs)),
                    ]);
                } finally {
                    this.#end(new Error(this.config.endOnCloseMessage));
                }
            }
            await this.process.close().catch(() => undefined);
            await this.#reader.catch(() => undefined);
            return;
        }
        if (!this.#closed) {
            try {
                await this.request("close", null as TValue, {
                    timeoutMs: this.#closeTimeoutMs,
                }).catch(() => undefined);
            } finally {
                await this.process.close();
            }
        } else {
            await this.process.close();
        }
        await this.#reader;
    }

    async #read(): Promise<void> {
        const decoder = new BinaryWireDecoder(this.config.maxRecord, this.config.wireLabel);
        for (;;) {
            const bytes = await this.process.read();
            if (bytes === undefined) break;
            for (const record of decoder.push(bytes)) {
                if (this.config.cast && record.kind === WireKind.frame) {
                    if (this.#viewers === 0) continue;
                    this.config.cast.onFrame?.();
                    this.#frame = {
                        sequence: ++this.#frameSequence,
                        bytes: encodeWireRecord(
                            record.kind,
                            record.data,
                            this.config.maxRecord,
                            this.config.wireLabel,
                        ),
                    };
                    for (const wake of this.#waiters) wake();
                    continue;
                }
                const reply = decodeWireMessage(record) as WorkerWireReply<TValue>;
                if (this.config.onMessage?.(reply) === true) continue;
                if (typeof reply?.id === "number") {
                    const pending = this.#pending.get(reply.id);
                    if (!pending) continue;
                    this.#pending.delete(reply.id);
                    if (reply.error !== undefined) {
                        pending.reject(
                            this.config.mapReplyError
                                ? this.config.mapReplyError(reply)
                                : new Error(reply.error),
                        );
                    } else {
                        pending.resolve((reply.result ?? null) as TValue);
                    }
                }
            }
        }
        this.#end(new Error(this.config.exitMessage));
    }

    #end(error: Error): void {
        if (this.#closed) return;
        this.#closed = true;
        this.config.onEnd?.();
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        for (const wake of this.#waiters) wake();
    }
}
