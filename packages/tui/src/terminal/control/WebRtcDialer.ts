import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

import {
    ChannelBase,
    Endpoint,
    createTerminalTransport,
    type Channel,
    type PeerAcceptSession,
    type PeerDialSession,
    type PeerDirectDialer,
    type PeerLinkManager,
    type TerminalAttachInput,
    type TerminalAttachment,
} from "@portable-devshell/shared";

import type { TuiDirectDialer } from "./Direct.js";

const KIND_CTRL_IN = 0x01;
const KIND_CTRL_OUT = 0x02;
const KIND_DATA = 0x03;
const MAX_FRAME_BYTES = 16 * 1024 * 1024 + 4096;

export interface TuiWebRtcOfferSignalerInput extends TerminalAttachInput {
    readonly sdp: string;
    readonly sessionId: string;
}

export interface TuiWebRtcDialerOptions {
    readonly homeDirectory?: string;
    readonly instance: string;
    readonly signalOffer: (input: TuiWebRtcOfferSignalerInput) => Promise<{ readonly sdp: string }>;
    readonly stunServers?: readonly string[];
    readonly workerExecutable?: string;
}

export interface WorkerBridgePeerDialerOptions {
    readonly homeDirectory?: string;
    readonly stunServers?: readonly string[];
    readonly workerExecutable?: string;
}

export interface PeerRoutedTerminalScope {
    readonly terminalId: string;
    readonly generation: number;
    readonly allowTakeover: boolean;
    readonly seqOffset: number;
    readonly lease?: {
        readonly expiresAt: number;
        refresh(signal: AbortSignal): Promise<number>;
        release(): void;
    };
}

export interface PeerRoutedTerminalDialerOptions {
    readonly endpoint: Endpoint;
    readonly instance: string;
    readonly peerManager: PeerLinkManager;
    readonly resolveTerminalScope?: (
        input: {
            readonly targetHost: string;
            readonly terminalId: string;
            readonly generation: number;
            readonly takeover?: boolean;
        },
        signal?: AbortSignal,
    ) => Promise<PeerRoutedTerminalScope>;
    readonly stunServers?: readonly string[];
    readonly targetHost?: string;
}

type BridgeChild = ChildProcessByStdio<Writable, Readable, null>;

class BridgeDataChannel extends ChannelBase {
    readonly #sendData: (data: Uint8Array) => Promise<void>;
    readonly #onCloseTransport: () => void;
    #writeTail: Promise<void> = Promise.resolve();
    readonly #pendingIncoming: Uint8Array[] = [];
    #hasDataListener = false;

    constructor(sendData: (data: Uint8Array) => Promise<void>, onCloseTransport: () => void) {
        super();
        this.#sendData = sendData;
        this.#onCloseTransport = onCloseTransport;
    }

    override onData(listener: (data: Uint8Array) => void): () => void {
        const off = super.onData(listener);
        if (!this.#hasDataListener) {
            this.#hasDataListener = true;
            while (this.#pendingIncoming.length > 0 && !this.closed) {
                const chunk = this.#pendingIncoming.shift()!;
                this.emitData(chunk);
            }
        }
        return off;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw this.closeError("WebRTC bridge channel closed.");
        const copy = Uint8Array.from(data);
        const op = this.#writeTail.then(async () => {
            if (this.closed) throw this.closeError("WebRTC bridge channel closed.");
            await this.#sendData(copy);
        });
        this.#writeTail = op.catch(() => undefined);
        await op;
    }

    deliverIncoming(data: Uint8Array): void {
        if (this.closed) return;
        if (!this.#hasDataListener) {
            this.#pendingIncoming.push(data);
            return;
        }
        this.emitData(data);
    }

    remoteClose(reason?: string): void {
        if (this.closed) return;
        this.finish(reason === undefined ? undefined : new Error(reason));
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.#onCloseTransport();
        this.finish(error);
    }
}

interface SpawnedBridgeSession {
    readonly child: BridgeChild;
    readonly sessionId: string;
    readonly offerPromise: Promise<string>;
    readonly answerPromise: Promise<string>;
    readonly openPromise: Promise<Channel>;
    cleanup(): void;
}

function spawnBridgeSession(executable: string, signal?: AbortSignal): SpawnedBridgeSession {
    const sessionId = randomUUID();
    const child = spawn(executable, ["_webrtc-bridge"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
    }) as BridgeChild;

    let closed = false;
    let channel: BridgeDataChannel | undefined;
    let resolveOffer!: (sdp: string) => void;
    let rejectOffer!: (error: Error) => void;
    const offerPromise = new Promise<string>((resolveFn, rejectFn) => {
        resolveOffer = resolveFn;
        rejectOffer = rejectFn;
    });
    let resolveAnswer!: (sdp: string) => void;
    let rejectAnswer!: (error: Error) => void;
    const answerPromise = new Promise<string>((resolveFn, rejectFn) => {
        resolveAnswer = resolveFn;
        rejectAnswer = rejectFn;
    });
    let resolveOpen!: (ch: Channel) => void;
    let rejectOpen!: (error: Error) => void;
    const openPromise = new Promise<Channel>((resolveFn, rejectFn) => {
        resolveOpen = resolveFn;
        rejectOpen = rejectFn;
    });
    // Prevent unhandled rejection if caller only awaits one branch.
    offerPromise.catch(() => undefined);
    answerPromise.catch(() => undefined);
    openPromise.catch(() => undefined);

    const cleanup = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", onAbort);
        channel?.remoteClose("WebRTC bridge closed.");
        try {
            writeBridgeFrame(
                child,
                KIND_CTRL_IN,
                Buffer.from(JSON.stringify({ op: "close", sessionId }), "utf8"),
            );
        } catch {
            // Ignore close send failure.
        }
        try {
            if (!child.stdin.destroyed && child.stdin.writable) {
                child.stdin.end();
            }
            child.stdin.destroy();
            child.stdout.destroy();
            child.kill("SIGTERM");
            child.unref();
        } catch {
            // Ignore kill errors.
        }
    };

    const failAll = (error: Error) => {
        rejectOffer(error);
        rejectAnswer(error);
        rejectOpen(error);
        cleanup();
    };

    child.stdin.on("error", (err) => {
        if (!closed) {
            failAll(err instanceof Error ? err : new Error(String(err)));
        }
    });

    const onAbort = () => {
        failAll(new Error("WebRTC bridge dial aborted."));
    };
    if (signal?.aborted) {
        onAbort();
    } else {
        signal?.addEventListener("abort", onAbort, { once: true });
    }

    let buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4) {
            const frameLen = buffer.readUInt32BE(0);
            if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
                failAll(new Error("Invalid WebRTC bridge frame length."));
                return;
            }
            if (buffer.length < 4 + frameLen) break;
            const kind = buffer[4]!;
            const payload = buffer.subarray(5, 4 + frameLen);
            buffer = buffer.subarray(4 + frameLen);
            if (kind === KIND_CTRL_OUT) {
                let event: {
                    event: string;
                    message?: string;
                    reason?: string;
                    sdp?: string;
                    sessionId?: string;
                };
                try {
                    event = JSON.parse(payload.toString("utf8")) as typeof event;
                } catch (parseError) {
                    failAll(
                        parseError instanceof Error
                            ? parseError
                            : new Error("Invalid JSON from WebRTC bridge."),
                    );
                    return;
                }
                if (event.sessionId !== sessionId) continue;
                if (event.event === "offer" && event.sdp !== undefined) {
                    resolveOffer(event.sdp);
                } else if (event.event === "answer" && event.sdp !== undefined) {
                    resolveAnswer(event.sdp);
                } else if (event.event === "open") {
                    // Dial phase is complete: detach the dial-phase AbortSignal so
                    // aborting a single caller/terminal later never kills an active channel.
                    signal?.removeEventListener("abort", onAbort);
                    channel = new BridgeDataChannel(async (data) => {
                        const idBuf = Buffer.from(sessionId, "utf8");
                        const header = Buffer.alloc(2);
                        header.writeUInt16BE(idBuf.length, 0);
                        writeBridgeFrame(
                            child,
                            KIND_DATA,
                            Buffer.concat([header, idBuf, Buffer.from(data)]),
                        );
                    }, cleanup);
                    resolveOpen(channel);
                } else if (event.event === "error") {
                    failAll(new Error(event.message ?? "WebRTC bridge error."));
                } else if (event.event === "closed") {
                    channel?.remoteClose(event.reason ?? "WebRTC closed.");
                    cleanup();
                }
            } else if (kind === KIND_DATA && payload.length >= 2) {
                const idLen = payload.readUInt16BE(0);
                if (payload.length < 2 + idLen) continue;
                const frameSession = payload.subarray(2, 2 + idLen).toString("utf8");
                if (frameSession !== sessionId) continue;
                channel?.deliverIncoming(Uint8Array.from(payload.subarray(2 + idLen)));
            }
        }
    });
    child.once("error", (error) => failAll(error));
    child.once("exit", () => {
        const err = new Error("WebRTC bridge exited before open.");
        rejectOffer(err);
        rejectAnswer(err);
        rejectOpen(err);
        channel?.remoteClose("WebRTC bridge exited.");
    });

    return {
        child,
        sessionId,
        offerPromise,
        answerPromise,
        openPromise,
        cleanup,
    };
}

/**
 * Business-agnostic `PeerDirectDialer` backed by `devshell-worker _webrtc-bridge`.
 * Used by `PeerLinkManager` for unified direct Peer Routes (TUI <-> Worker, CLI <-> Worker, etc.).
 */
export function createWorkerBridgePeerDialer(
    options: WorkerBridgePeerDialerOptions = {},
): PeerDirectDialer {
    const executable = resolveWorkerExecutable({
        homeDirectory: options.homeDirectory,
        workerExecutable: options.workerExecutable,
    });
    return {
        async createOffer(callOptions): Promise<PeerDialSession> {
            const session = spawnBridgeSession(executable, callOptions?.signal);
            const stunServers = [...(callOptions?.stunServers ?? options.stunServers ?? [])];
            let offerSdp: string;
            try {
                writeBridgeFrame(
                    session.child,
                    KIND_CTRL_IN,
                    Buffer.from(
                        JSON.stringify({
                            op: "dial",
                            sessionId: session.sessionId,
                            stunServers,
                        }),
                        "utf8",
                    ),
                );
                offerSdp = await session.offerPromise;
            } catch (error) {
                session.cleanup();
                throw error;
            }
            return {
                offerSdp,
                async completeAnswer(answerSdp, signal): Promise<Channel> {
                    if (signal?.aborted) {
                        session.cleanup();
                        throw new Error("WebRTC bridge answer aborted.");
                    }
                    writeBridgeFrame(
                        session.child,
                        KIND_CTRL_IN,
                        Buffer.from(
                            JSON.stringify({
                                op: "answer",
                                sdp: answerSdp,
                                sessionId: session.sessionId,
                            }),
                            "utf8",
                        ),
                    );
                    return await awaitWithAbort(
                        session.openPromise,
                        signal,
                        "WebRTC bridge answer aborted.",
                        () => session.cleanup(),
                    );
                },
                abort() {
                    session.cleanup();
                },
            };
        },
        async acceptOffer(offerSdp, callOptions): Promise<PeerAcceptSession> {
            const session = spawnBridgeSession(executable, callOptions?.signal);
            const stunServers = [...(callOptions?.stunServers ?? options.stunServers ?? [])];
            let answerSdp: string;
            try {
                writeBridgeFrame(
                    session.child,
                    KIND_CTRL_IN,
                    Buffer.from(
                        JSON.stringify({
                            op: "offer",
                            sdp: offerSdp,
                            sessionId: session.sessionId,
                            stunServers,
                        }),
                        "utf8",
                    ),
                );
                answerSdp = await session.answerPromise;
            } catch (error) {
                session.cleanup();
                throw error;
            }
            return {
                answerSdp,
                async waitOpen(signal): Promise<Channel> {
                    if (signal?.aborted) {
                        session.cleanup();
                        throw new Error("WebRTC bridge accept aborted.");
                    }
                    return await awaitWithAbort(
                        session.openPromise,
                        signal,
                        "WebRTC bridge accept aborted.",
                        () => session.cleanup(),
                    );
                },
                abort() {
                    session.cleanup();
                },
            };
        },
    };
}

/** Keep an attachment's authorization alive only while it is being used. */
function attachLease(
    attachment: TerminalAttachment,
    lease: NonNullable<PeerRoutedTerminalScope["lease"]>,
): TerminalAttachment {
    const lifetime = new AbortController();
    let expiresAt = lease.expiresAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectFailure!: (error: unknown) => void;
    const failure = new Promise<never>((_, reject) => {
        rejectFailure = reject;
    });
    void failure.catch(() => undefined);
    const close = () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        clearTimeout(timer);
        try {
            attachment.close();
        } catch (error) {
            lease.release();
            throw error;
        }
        const closing = attachment.closing;
        if (closing === undefined) {
            lease.release();
            return;
        }
        const releaseOnce = () => {
            clearTimeout(releaseTimer);
            lease.release();
        };
        const releaseTimer = setTimeout(releaseOnce, 250);
        releaseTimer.unref?.();
        void closing.finally(releaseOnce);
    };
    const schedule = () => {
        const delay = Math.max(1, Math.min(30_000, Math.floor((expiresAt - Date.now()) / 3)));
        timer = setTimeout(async () => {
            if (lifetime.signal.aborted) return;
            try {
                expiresAt = await lease.refresh(
                    AbortSignal.any([
                        lifetime.signal,
                        AbortSignal.timeout(Math.max(1, Math.min(5000, expiresAt - Date.now()))),
                    ]),
                );
                if (!lifetime.signal.aborted) schedule();
            } catch (error) {
                if (!lifetime.signal.aborted) {
                    rejectFailure(
                        new Error("Terminal authorization expired or was revoked.", {
                            cause: error,
                        }),
                    );
                    close();
                }
            }
        }, delay);
        timer.unref?.();
    };
    schedule();
    return {
        ack: (...args) => attachment.ack(...args),
        sendInput: (...args) => attachment.sendInput(...args),
        sendResize: (...args) => attachment.sendResize(...args),
        ...(attachment.sendControl === undefined
            ? {}
            : {
                  sendControl: (
                      ...args: Parameters<NonNullable<TerminalAttachment["sendControl"]>>
                  ) => attachment.sendControl!(...args),
              }),
        close,
        async next() {
            try {
                const next = await Promise.race([failure, attachment.next()]);
                if (next.kind === "closed") close();
                return next;
            } catch (error) {
                close();
                throw error;
            }
        },
    };
}

export function createPeerRoutedTerminalDialer(
    options: PeerRoutedTerminalDialerOptions,
): TuiDirectDialer {
    const targetHost = options.targetHost ?? options.instance;
    return async (input) => {
        if (!options.resolveTerminalScope)
            throw new Error("Secure terminal credential is unavailable.");
        const scope = await options.resolveTerminalScope(
            {
                targetHost,
                terminalId: input.terminalId,
                generation: input.generation,
                ...(input.takeover === undefined ? {} : { takeover: input.takeover }),
            },
            input.signal,
        );
        try {
            // A credential authorizes the operation, not the link. Reuse any
            // direct link, with the secure gateway as the ordinary fallback.
            const hasDirectPeer = () =>
                typeof options.endpoint.hasPeer === "function"
                    ? options.endpoint.hasPeer(targetHost)
                    : true;
            let directReady = false;
            try {
                const status = await options.peerManager.ensurePeer(targetHost, {
                    stunServers: options.stunServers,
                    signal: input.signal,
                });
                directReady = status.state === "active" && hasDirectPeer();
            } catch (error) {
                if (input.signal.aborted) throw error;
            }
            input.signal.throwIfAborted();
            const attachment = await attachWithAbort(
                createTerminalTransport(options.endpoint, targetHost).attach({
                    fromSeq: input.fromSeq,
                    generation: input.generation,
                    seqOffset: scope.seqOffset,
                    takeover: input.takeover,
                    terminalId: input.terminalId,
                }),
                input.signal,
                "Peer-routed terminal attach aborted.",
            );
            const wrapped = scope.lease ? attachLease(attachment, scope.lease) : attachment;
            return {
                attachment: wrapped,
                linkMode: directReady && hasDirectPeer() ? "direct" : "relay",
            };
        } catch (error) {
            scope.lease?.release();
            throw error;
        }
    };
}

/**
 * Legacy-compatible TUI direct terminal dialer backed by `devshell-worker _webrtc-bridge`
 * and `terminal.directOffer`, now reusing `createWorkerBridgePeerDialer` and
 * `Endpoint.registerPeerChannel` instead of duplicating bridge framing.
 */
export function createTuiWebRtcDialer(options: TuiWebRtcDialerOptions): TuiDirectDialer {
    const peerDialer = createWorkerBridgePeerDialer({
        homeDirectory: options.homeDirectory,
        stunServers: options.stunServers,
        workerExecutable: options.workerExecutable,
    });
    return async (input) => {
        const sessionId = randomUUID();
        const dialSession = await peerDialer.createOffer({
            stunServers: options.stunServers,
            signal: input.signal,
        });
        let endpoint: Endpoint | undefined;
        try {
            const { sdp: answerSdp } = await options.signalOffer({
                ...input,
                sdp: dialSession.offerSdp,
                sessionId,
            });
            const openChannel = await dialSession.completeAnswer(answerSdp, input.signal);
            endpoint = new Endpoint();
            await endpoint.registerPeerChannel(options.instance, openChannel, {
                role: "opener",
            });
            const transport = createTerminalTransport(endpoint, options.instance);
            const attachment = await attachWithAbort(
                transport.attach({
                    fromSeq: input.fromSeq,
                    generation: input.generation,
                    takeover: input.takeover,
                    terminalId: input.terminalId,
                }),
                input.signal,
                "TUI WebRTC attach aborted.",
            );
            return {
                ack: (identity, throughSeq) => attachment.ack(identity, throughSeq),
                close: () => {
                    attachment.close();
                    endpoint?.close();
                    dialSession.abort();
                },
                next: () => attachment.next(),
                ...(attachment.sendControl === undefined
                    ? {}
                    : {
                          sendControl: (takeover, command) =>
                              attachment.sendControl!(takeover, command),
                      }),
                sendInput: (data, command) => attachment.sendInput(data, command),
                sendResize: (cols, rows, command) => attachment.sendResize(cols, rows, command),
            };
        } catch (error) {
            endpoint?.close();
            dialSession.abort(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    };
}

function awaitWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    message: string,
    onAbort?: () => void,
): Promise<T> {
    if (signal === undefined) return promise;
    if (signal.aborted) {
        onAbort?.();
        return Promise.reject(new Error(message));
    }
    return new Promise<T>((resolve, reject) => {
        const handleAbort = () => {
            onAbort?.();
            reject(new Error(message));
        };
        signal.addEventListener("abort", handleAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", handleAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", handleAbort);
                reject(error);
            },
        );
    });
}

async function attachWithAbort<T extends { close(): void }>(
    attachPromise: Promise<T>,
    signal: AbortSignal,
    message: string,
): Promise<T> {
    let aborted = false;
    try {
        return await awaitWithAbort(attachPromise, signal, message, () => {
            aborted = true;
        });
    } catch (error) {
        if (aborted) {
            void attachPromise.then(
                (attachment) => attachment.close(),
                () => undefined,
            );
        }
        throw error;
    }
}

function writeBridgeFrame(child: BridgeChild, kind: number, payload: Buffer): void {
    if (child.stdin.destroyed || !child.stdin.writable) {
        throw new Error("WebRTC bridge stdin is not writable.");
    }
    const header = Buffer.alloc(5);
    header.writeUInt32BE(1 + payload.length, 0);
    header[4] = kind;
    child.stdin.write(Buffer.concat([header, payload]));
}

function resolveWorkerExecutable(options: {
    homeDirectory?: string;
    workerExecutable?: string;
}): string {
    const candidates: string[] = [];
    if (options.workerExecutable !== undefined && options.workerExecutable.length > 0) {
        candidates.push(options.workerExecutable);
    }
    const envBin = process.env.DEVSHELL_WORKER_BIN?.trim();
    if (envBin !== undefined && envBin.length > 0) {
        candidates.push(envBin);
    }
    const home = options.homeDirectory ?? homedir();
    const ext = process.platform === "win32" ? ".exe" : "";
    candidates.push(resolve(home, ".devshell", "bin", `devshell-worker${ext}`));
    for (const candidate of candidates) {
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            // Try next candidate.
        }
    }
    return `devshell-worker${ext}`;
}
