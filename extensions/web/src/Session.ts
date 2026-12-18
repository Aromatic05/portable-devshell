import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { decodeMessage, encodeMessage, WireDecoder } from "./Wire.js";

export interface WebSessionOptions {
    requestTimeoutMs?: number;
}

export interface WebRequestOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 5_000;

interface Reply {
    error?: string;
    id?: number;
    result?: ExtensionJsonValue;
}

interface Pending {
    reject(reason: Error): void;
    resolve(value: ExtensionJsonValue): void;
}

function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error(
        signal.reason !== undefined ? String(signal.reason) : "Web helper request was aborted.",
    );
    error.name = "AbortError";
    return error;
}

/** One Worker helper process per Instance speaking length-prefixed JSON. */
export class WebSession {
    readonly #pending = new Map<number, Pending>();
    readonly #reader: Promise<void>;
    readonly #requestTimeoutMs: number;
    #writes: Promise<void> = Promise.resolve();
    #id = 0;
    #closed = false;

    constructor(
        private readonly process: ExtensionWorkerProcess,
        private readonly onFailure: (error: unknown) => void,
        options: WebSessionOptions = {},
    ) {
        this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#reader = this.#read()
            .catch((error: unknown) => {
                this.onFailure(error);
                this.#end(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => this.process.close());
    }

    get closed(): boolean {
        return this.#closed;
    }

    request(
        op: string,
        args: ExtensionJsonValue = null,
        options?: WebRequestOptions,
    ): Promise<ExtensionJsonValue> {
        if (this.#closed) return Promise.reject(new Error("Web helper session is closed."));
        const signal = options?.signal;
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
        const id = ++this.#id;
        let cancelled = false;

        const sendCancel = () => {
            if (cancelled || this.#closed) return;
            cancelled = true;
            const packet = encodeMessage({ id: ++this.#id, op: "cancel", args: { id } });
            this.#writes = this.#writes
                .then(async () => {
                    if (!this.#closed) await this.process.write(packet);
                })
                .catch((error: unknown) => {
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
            const onAbort = () => {
                sendCancel();
                if (!this.#pending.delete(id)) return;
                cleanup();
                reject(abortError(signal!));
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
                    sendCancel();
                    if (!this.#pending.delete(id)) return;
                    cleanup();
                    reject(new Error(`Web helper request "${op}" timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            }
            signal?.addEventListener("abort", onAbort, { once: true });
        });

        const packet = encodeMessage({ id, op, args });
        this.#writes = this.#writes
            .then(async () => {
                if (this.#closed || !this.#pending.has(id)) return;
                await this.process.write(packet);
            })
            .catch((error: unknown) => {
                const failure = error instanceof Error ? error : new Error(String(error));
                const entry = this.#pending.get(id);
                if (entry) {
                    this.#pending.delete(id);
                    entry.reject(failure);
                }
                this.#end(failure);
            });

        return result;
    }

    async close(): Promise<void> {
        if (!this.#closed) {
            try {
                await Promise.race([
                    this.request("close", null, { timeoutMs: CLOSE_TIMEOUT_MS }).catch(
                        () => undefined,
                    ),
                    new Promise<void>((resolve) => setTimeout(resolve, CLOSE_TIMEOUT_MS)),
                ]);
            } finally {
                this.#end(new Error("Web helper session closed."));
            }
        }
        await this.process.close().catch(() => undefined);
        await this.#reader.catch(() => undefined);
    }

    async #read(): Promise<void> {
        const decoder = new WireDecoder();
        for (;;) {
            const chunk = await this.process.read();
            if (chunk === undefined) break;
            for (const record of decoder.push(chunk)) {
                const reply = decodeMessage(record) as Reply;
                if (typeof reply?.id !== "number") continue;
                const entry = this.#pending.get(reply.id);
                if (!entry) continue;
                this.#pending.delete(reply.id);
                if (reply.error !== undefined) {
                    entry.reject(new Error(reply.error));
                } else {
                    entry.resolve(reply.result ?? null);
                }
            }
        }
        this.#end(new Error("Web helper process exited."));
    }

    #end(error: Error): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const entry of this.#pending.values()) {
            entry.reject(error);
        }
        this.#pending.clear();
    }
}
