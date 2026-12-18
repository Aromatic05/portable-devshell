import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import type { ComputerControlMode } from "./Store.js";
import { decodeMessage, encodeMessage, encodeRecord, WireDecoder, WireKind } from "./Wire.js";

export interface ComputerSessionOptions {
    initialControlMode?: ComputerControlMode;
    requestTimeoutMs?: number;
}

export interface ComputerRequestOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
    /** A dispatched write may outlive the caller; retain its confirmation. */
    write?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 8_000;

interface Reply {
    id?: number;
    result?: ExtensionJsonValue;
    error?: string;
    code?: string;
    event?: "desktop_changed" | "window_changed" | "webrtc_viewer_closed";
    revision?: number;
    activeWindowId?: string;
    sessionId?: number;
    viewerId?: string;
}

interface Pending {
    resolve(value: ExtensionJsonValue): void;
    reject(reason: Error): void;
}

function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error(
        signal.reason !== undefined ? String(signal.reason) : "Computer request was aborted.",
    );
    error.name = "AbortError";
    return error;
}

/**
 * One graphical desktop Worker Helper session.
 * Owns duplex RPC, latest-frame Screencast fan-out, takeover controlMode, and observation revision.
 */
export class ComputerSession {
    readonly #pending = new Map<number, Pending>();
    readonly #unconfirmedWrites = new Set<number>();
    readonly #waiters = new Set<() => void>();
    readonly #requestTimeoutMs: number;
    readonly #reader: Promise<void>;
    #writes: Promise<void> = Promise.resolve();
    #id = 0;
    #closed = false;
    #frameSequence = 0;
    #frame?: { sequence: number; bytes: Uint8Array };
    #viewers = 0;
    readonly #webrtcViewers = new Map<string, number | undefined>();
    #cast: Promise<ExtensionJsonValue> = Promise.resolve(null);
    #castActive = false;
    #castAcked = false;
    #controlMode: ComputerControlMode;
    #revision = 1;
    #activeWindowId?: string;

    constructor(
        private readonly process: ExtensionWorkerProcess,
        private readonly onFailure: (error: unknown) => void,
        options: ComputerSessionOptions = {},
    ) {
        this.#controlMode = options.initialControlMode ?? "shared";
        this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#reader = this.#read()
            .catch((error) => {
                this.onFailure(error);
                this.#end(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => this.process.close());
    }

    get closed(): boolean {
        return this.#closed;
    }

    get controlMode(): ComputerControlMode {
        return this.#controlMode;
    }

    get revision(): number {
        return this.#revision;
    }

    get viewers(): number {
        return this.#viewers + this.#webrtcViewers.size;
    }

    addWebRtcViewer(viewerId: string, sessionId?: number): void {
        if (!this.#closed) this.#webrtcViewers.set(viewerId, sessionId);
    }

    removeWebRtcViewer(viewerId: string, sessionId?: number): void {
        if (sessionId !== undefined && this.#webrtcViewers.get(viewerId) !== sessionId) {
            return;
        }
        this.#webrtcViewers.delete(viewerId);
    }

    get activeWindowId(): string | undefined {
        return this.#activeWindowId;
    }

    status(): ExtensionJsonValue {
        return {
            ...(this.#activeWindowId === undefined ? {} : { activeWindowId: this.#activeWindowId }),
            controlMode: this.#controlMode,
            revision: this.#revision,
            viewers: this.viewers,
        };
    }

    setControlMode(mode: ComputerControlMode): number {
        this.#controlMode = mode;
        this.#revision += 1;
        return this.#revision;
    }

    bumpRevision(): number {
        this.#revision += 1;
        return this.#revision;
    }

    assertWritesSettled(): void {
        if (this.#unconfirmedWrites.size !== 0) {
            throw new ExtensionError({
                code: "computer.write_unconfirmed",
                message:
                    "A previous desktop write has not been confirmed by the Worker. Wait for its reply or close the computer session before changing control or writing again.",
                retryable: true,
            });
        }
    }

    assertWriteAllowed(options: {
        actor: "model" | "human" | "cli";
        expectedRevision?: number;
    }): void {
        this.assertWritesSettled();
        if (options.actor === "human" && this.controlMode === "agent") {
            throw new ExtensionError({
                code: "computer.agent_focus",
                details: {
                    controlMode: this.controlMode,
                    currentRevision: this.revision,
                },
                message:
                    "Desktop control is in Agent Focus mode. Switch to Shared or Human Takeover before sending viewer input.",
                retryable: true,
            });
        }
        if (options.actor === "model" && this.#controlMode === "human") {
            throw new ExtensionError({
                code: "computer.human_takeover",
                details: {
                    controlMode: this.#controlMode,
                    currentRevision: this.#revision,
                },
                message:
                    "Desktop control is currently taken over by the human user. Wait until control is handed back before performing write actions.",
                retryable: true,
            });
        }
        if (options.expectedRevision !== undefined && options.expectedRevision !== this.#revision) {
            throw new ExtensionError({
                code: "computer.stale_observation",
                details: {
                    currentRevision: this.#revision,
                    expectedRevision: options.expectedRevision,
                },
                message: `Stale desktop observation: expected revision ${options.expectedRevision}, current revision is ${this.#revision}. Call observe() again before retrying.`,
                retryable: true,
            });
        }
    }

    request(
        op: string,
        args: ExtensionJsonValue = null,
        options?: ComputerRequestOptions,
    ): Promise<ExtensionJsonValue> {
        if (this.#closed) return Promise.reject(new Error("Computer session is closed."));
        const signal = options?.signal;
        if (signal?.aborted) return Promise.reject(abortError(signal));
        const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
        if (options?.write) this.assertWritesSettled();
        const id = ++this.#id;
        let dispatched = false;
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
            const abandon = (reason: Error) => {
                if (options?.write && dispatched && this.#pending.has(id)) {
                    // Keep the request until the Helper replies. Control must not
                    // grant takeover or issue another write while its outcome is unknown.
                    cleanup();
                    this.#unconfirmedWrites.add(id);
                    this.bumpRevision();
                    reject(
                        new Error(
                            `${reason.message} Desktop write outcome is unconfirmed; do not retry until the Worker replies.`,
                            { cause: reason },
                        ),
                    );
                } else {
                    settle(() => reject(reason));
                }
            };
            const confirm = () => {
                cleanup();
                if (this.#unconfirmedWrites.delete(id)) this.bumpRevision();
            };
            const onAbort = () => abandon(abortError(signal!));
            this.#pending.set(id, {
                resolve: (value) => {
                    confirm();
                    resolve(value);
                },
                reject: (reason) => {
                    confirm();
                    reject(reason);
                },
            });
            if (Number.isFinite(timeoutMs)) {
                timer = setTimeout(() => {
                    abandon(new Error(`Computer request "${op}" timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            }
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        const packet = encodeMessage({ args, id, op });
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
                    const value = await this.request("cast", { enabled: true });
                    if (this.#viewers === 0) {
                        if (!this.#closed)
                            await this.request("cast", { enabled: false }).catch(() => undefined);
                        return value;
                    }
                    this.#castActive = true;
                    this.#castAcked =
                        typeof value === "object" &&
                        value !== null &&
                        !Array.isArray(value) &&
                        value.acked === true;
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
                    this.#castAcked = false;
                    const stopCast = this.#cast
                        .catch(() => null)
                        .then(() => this.request("cast", { enabled: false }));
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
    }

    async #read(): Promise<void> {
        const decoder = new WireDecoder();
        for (;;) {
            const bytes = await this.process.read();
            if (bytes === undefined) break;
            for (const record of decoder.push(bytes)) {
                if (record.kind === WireKind.frame) {
                    if (this.#viewers === 0) continue;
                    if (this.#castAcked && !this.#closed) {
                        const ack = encodeMessage({ id: 0, op: "castAck" });
                        this.#writes = this.#writes
                            .then(async () => {
                                if (!this.#closed) await this.process.write(ack);
                            })
                            .catch(() => undefined);
                    }
                    this.#frame = {
                        bytes: encodeRecord(record.kind, record.data),
                        sequence: ++this.#frameSequence,
                    };
                    for (const wake of this.#waiters) wake();
                    continue;
                }
                const reply = decodeMessage(record) as Reply;
                if (reply.event === "webrtc_viewer_closed" && typeof reply.viewerId === "string") {
                    this.removeWebRtcViewer(
                        reply.viewerId,
                        typeof reply.sessionId === "number" ? reply.sessionId : undefined,
                    );
                    continue;
                }
                if (reply.event === "desktop_changed" || reply.event === "window_changed") {
                    if (typeof reply.activeWindowId === "string") {
                        this.#activeWindowId = reply.activeWindowId;
                    }
                    this.#revision = Math.max(this.#revision + 1, reply.revision ?? 0);
                    continue;
                }
                if (reply.id !== undefined) {
                    const pending = this.#pending.get(reply.id);
                    this.#pending.delete(reply.id);
                    if (reply.error !== undefined) {
                        const err =
                            typeof reply.code === "string" &&
                            /^[a-z][A-Za-z0-9]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*)+$/u.test(reply.code)
                                ? new ExtensionError({
                                      code: reply.code,
                                      message: reply.error,
                                      retryable: reply.code === "computer.stale_observation",
                                  })
                                : new Error(reply.error);
                        pending?.reject(err);
                    } else {
                        pending?.resolve(reply.result ?? null);
                    }
                }
            }
        }
        this.#end(new Error("Computer Worker process exited."));
    }

    #end(error: Error): void {
        this.#closed = true;
        this.#webrtcViewers.clear();
        for (const pending of this.#pending.values()) pending.reject(error);
        this.#pending.clear();
        for (const wake of this.#waiters) wake();
    }
}
