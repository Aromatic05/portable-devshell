import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { WorkerWireSession } from "@portable-devshell/shared";
import type { ComputerControlMode } from "./Store.js";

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

const MAX_RECORD = 16 * 1024 * 1024;
const EXTENSION_CODE_RE = /^[a-z][A-Za-z0-9]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*)+$/u;

/**
 * One graphical desktop Worker Helper session.
 * Owns duplex RPC, latest-frame Screencast fan-out, takeover controlMode, and observation revision.
 */
export class ComputerSession {
    readonly #wire: WorkerWireSession<ExtensionJsonValue>;
    readonly #unconfirmedWrites = new Set<number>();
    readonly #webrtcViewers = new Map<string, number | undefined>();
    #castAcked = false;
    #controlMode: ComputerControlMode;
    #revision = 1;
    #activeWindowId?: string;

    constructor(
        process: ExtensionWorkerProcess,
        onFailure: (error: unknown) => void,
        options: ComputerSessionOptions = {},
    ) {
        this.#controlMode = options.initialControlMode ?? "shared";
        this.#wire = new WorkerWireSession<ExtensionJsonValue>(process, {
            cancelMode: "none",
            cast: {
                onFrame: () => {
                    if (this.#castAcked) this.#wire.sendMessage({ id: 0, op: "castAck" }, true);
                },
                onStarted: (value) => {
                    this.#castAcked =
                        typeof value === "object" &&
                        value !== null &&
                        !Array.isArray(value) &&
                        value.acked === true;
                },
                onStopped: () => {
                    this.#castAcked = false;
                },
                startArgs: { enabled: true },
                stopArgs: { enabled: false },
            },
            closeTimeoutMs: 8_000,
            exitMessage: "Computer Worker process exited.",
            label: "Computer",
            mapReplyError: (reply) =>
                typeof reply.code === "string" && EXTENSION_CODE_RE.test(reply.code)
                    ? new ExtensionError({
                          code: reply.code,
                          message: reply.error ?? "",
                          retryable: reply.code === "computer.stale_observation",
                      })
                    : new Error(reply.error),
            maxRecord: MAX_RECORD,
            onEnd: () => {
                this.#webrtcViewers.clear();
            },
            onFailure,
            onMessage: (reply) => {
                if (reply.event === "webrtc_viewer_closed" && typeof reply.viewerId === "string") {
                    this.removeWebRtcViewer(
                        reply.viewerId,
                        typeof reply.sessionId === "number" ? reply.sessionId : undefined,
                    );
                    return true;
                }
                if (reply.event === "desktop_changed" || reply.event === "window_changed") {
                    if (typeof reply.activeWindowId === "string") {
                        this.#activeWindowId = reply.activeWindowId;
                    }
                    const rev = typeof reply.revision === "number" ? reply.revision : 0;
                    this.#revision = Math.max(this.#revision + 1, rev);
                    return true;
                }
                return false;
            },
            onReplySettled: (id) => {
                if (this.#unconfirmedWrites.delete(id)) this.bumpRevision();
            },
            onUnconfirmedAbandon: (id, reason) => {
                // Keep the request until the Helper replies. Control must not
                // grant takeover or issue another write while its outcome is unknown.
                this.#unconfirmedWrites.add(id);
                this.bumpRevision();
                return new Error(
                    `${reason.message} Desktop write outcome is unconfirmed; do not retry until the Worker replies.`,
                    { cause: reason },
                );
            },
            ...(options.requestTimeoutMs === undefined
                ? {}
                : { requestTimeoutMs: options.requestTimeoutMs }),
            wireLabel: "Computer",
        });
    }

    get closed(): boolean {
        return this.#wire.closed;
    }

    get controlMode(): ComputerControlMode {
        return this.#controlMode;
    }

    get revision(): number {
        return this.#revision;
    }

    get viewers(): number {
        return this.#wire.viewers + this.#webrtcViewers.size;
    }

    addWebRtcViewer(viewerId: string, sessionId?: number): void {
        if (!this.#wire.closed) this.#webrtcViewers.set(viewerId, sessionId);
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
                details: { controlMode: this.controlMode, currentRevision: this.revision },
                message:
                    "Desktop control is in Agent Focus mode. Switch to Shared or Human Takeover before sending viewer input.",
                retryable: true,
            });
        }
        if (options.actor === "model" && this.#controlMode === "human") {
            throw new ExtensionError({
                code: "computer.human_takeover",
                details: { controlMode: this.#controlMode, currentRevision: this.#revision },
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
        if (this.#wire.closed || options?.signal?.aborted) {
            return this.#wire.request(op, args, options);
        }
        if (options?.write) this.assertWritesSettled();
        return this.#wire.request(op, args, {
            ...(options?.signal === undefined ? {} : { signal: options.signal }),
            ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options?.write ? { unconfirmedOnAbandon: true } : {}),
        });
    }

    frames(signal: AbortSignal): AsyncGenerator<Uint8Array> {
        return this.#wire.frames(signal);
    }

    close(): Promise<void> {
        return this.#wire.close();
    }
}
