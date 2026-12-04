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
    type TerminalAttachInput,
} from "@portable-devshell/shared";

import type { TuiDirectDialer } from "./Direct.js";

const KIND_CTRL_IN = 0x01;
const KIND_CTRL_OUT = 0x02;
const KIND_DATA = 0x03;
const MAX_FRAME_BYTES = 16 * 1024 * 1024 + 4096;

export interface TuiWebRtcOfferSignalerInput extends TerminalAttachInput {
    readonly sdp: string;
    readonly sessionId: string;
    readonly signal: AbortSignal;
}

export interface TuiWebRtcDialerOptions {
    readonly homeDirectory?: string;
    readonly instance: string;
    readonly signalOffer: (
        input: TuiWebRtcOfferSignalerInput,
    ) => Promise<{ sdp: string }>;
    readonly stunServers?: readonly string[];
    readonly workerExecutable?: string;
}

type BridgeChild = ChildProcessByStdio<Writable, Readable, Readable>;

class BridgeDataChannel extends ChannelBase {
    readonly #onClose: () => void;
    readonly #pendingIncoming: Uint8Array[] = [];
    readonly #sendData: (data: Uint8Array) => Promise<void>;
    #subscribed = false;
    #writeTail: Promise<void> = Promise.resolve();

    constructor(
        sendData: (data: Uint8Array) => Promise<void>,
        onClose: () => void,
    ) {
        super();
        this.#sendData = sendData;
        this.#onClose = onClose;
    }

    override onData(listener: (data: Uint8Array) => void): () => void {
        const off = super.onData(listener);
        this.#subscribed = true;
        if (this.#pendingIncoming.length > 0) {
            queueMicrotask(() => {
                while (!this.closed && this.#pendingIncoming.length > 0) {
                    const next = this.#pendingIncoming.shift()!;
                    this.emitData(next);
                }
            });
        }
        return off;
    }

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw this.closeError("WebRTC channel is closed.");
        const copy = Uint8Array.from(data);
        const op = this.#writeTail.then(async () => {
            if (this.closed) throw this.closeError("WebRTC channel is closed.");
            await this.#sendData(copy);
        });
        this.#writeTail = op.catch(() => undefined);
        await op;
    }

    deliverIncoming(data: Uint8Array): void {
        if (this.closed) return;
        if (!this.#subscribed) {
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
        this.#pendingIncoming.length = 0;
        this.finish(error);
        this.#onClose();
    }
}

/**
 * Creates a TUI direct terminal dialer backed by `devshell-worker _webrtc-bridge`
 * (`Dial` -> Control SDP signaling -> `Answer` -> standard Endpoint/TerminalAttachment).
 */
export function createTuiWebRtcDialer(
    options: TuiWebRtcDialerOptions,
): TuiDirectDialer {
    return async (input) => {
        const executable = resolveWorkerExecutable({
            homeDirectory: options.homeDirectory,
            workerExecutable: options.workerExecutable,
        });
        const sessionId = randomUUID();
        const child = spawn(executable, ["_webrtc-bridge"], {
            stdio: ["pipe", "pipe", "pipe"],
        }) as BridgeChild;

        let closed = false;
        let channel: BridgeDataChannel | undefined;
        let endpoint: Endpoint | undefined;
        let resolveOffer!: (sdp: string) => void;
        let rejectOffer!: (error: Error) => void;
        const offerPromise = new Promise<string>((resolveFn, rejectFn) => {
            resolveOffer = resolveFn;
            rejectOffer = rejectFn;
        });
        let resolveOpen!: (ch: Channel) => void;
        let rejectOpen!: (error: Error) => void;
        const openPromise = new Promise<Channel>((resolveFn, rejectFn) => {
            resolveOpen = resolveFn;
            rejectOpen = rejectFn;
        });

        const cleanup = () => {
            if (closed) return;
            closed = true;
            endpoint?.close();
            channel?.remoteClose("TUI WebRTC dialer closed.");
            try {
                writeBridgeFrame(child, KIND_CTRL_IN, Buffer.from(JSON.stringify({ op: "close", sessionId }), "utf8"));
            } catch {
                // Ignore close send failure.
            }
            try {
                child.stdin.end();
                child.kill("SIGTERM");
                child.unref();
            } catch {
                // Ignore kill errors.
            }
        };

        const onAbort = () => {
            rejectOffer(new Error("TUI WebRTC dial aborted."));
            rejectOpen(new Error("TUI WebRTC open aborted."));
            cleanup();
        };
        if (input.signal.aborted) {
            onAbort();
            throw new Error("TUI WebRTC dial aborted.");
        }
        input.signal.addEventListener("abort", onAbort, { once: true });

        let buffer = Buffer.alloc(0);
        child.stdout.on("data", (chunk: Buffer) => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 4) {
                const frameLen = buffer.readUInt32BE(0);
                if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
                    cleanup();
                    return;
                }
                if (buffer.length < 4 + frameLen) break;
                const kind = buffer[4]!;
                const payload = buffer.subarray(5, 4 + frameLen);
                buffer = buffer.subarray(4 + frameLen);
                if (kind === KIND_CTRL_OUT) {
                    const event = JSON.parse(payload.toString("utf8")) as {
                        event: string;
                        message?: string;
                        reason?: string;
                        sdp?: string;
                        sessionId?: string;
                    };
                    if (event.sessionId !== sessionId) continue;
                    if (event.event === "offer" && event.sdp !== undefined) {
                        resolveOffer(event.sdp);
                    } else if (event.event === "open") {
                        channel = new BridgeDataChannel(
                            async (data) => {
                                const idBuf = Buffer.from(sessionId, "utf8");
                                const header = Buffer.alloc(2);
                                header.writeUInt16BE(idBuf.length, 0);
                                writeBridgeFrame(
                                    child,
                                    KIND_DATA,
                                    Buffer.concat([header, idBuf, Buffer.from(data)]),
                                );
                            },
                            cleanup,
                        );
                        resolveOpen(channel);
                    } else if (event.event === "error") {
                        const err = new Error(event.message ?? "WebRTC bridge error.");
                        rejectOffer(err);
                        rejectOpen(err);
                        cleanup();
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
        child.once("error", (error) => {
            rejectOffer(error);
            rejectOpen(error);
            cleanup();
        });
        child.once("exit", () => {
            rejectOffer(new Error("WebRTC bridge exited before offer."));
            rejectOpen(new Error("WebRTC bridge exited before open."));
            channel?.remoteClose("WebRTC bridge exited.");
        });

        try {
            writeBridgeFrame(
                child,
                KIND_CTRL_IN,
                Buffer.from(
                    JSON.stringify({
                        op: "dial",
                        sessionId,
                        stunServers: [...(options.stunServers ?? [])],
                    }),
                    "utf8",
                ),
            );
            const offerSdp = await offerPromise;
            const { sdp: answerSdp } = await options.signalOffer({
                ...input,
                sdp: offerSdp,
                sessionId,
            });
            writeBridgeFrame(
                child,
                KIND_CTRL_IN,
                Buffer.from(
                    JSON.stringify({
                        op: "answer",
                        sdp: answerSdp,
                        sessionId,
                    }),
                    "utf8",
                ),
            );
            const openChannel = await openPromise;
            endpoint = new Endpoint({
                connectChannel: async () => openChannel,
            });
            const transport = createTerminalTransport(endpoint, options.instance);
            const attachment = await Promise.race([
                transport.attach({
                    fromSeq: input.fromSeq,
                    generation: input.generation,
                    takeover: input.takeover,
                    terminalId: input.terminalId,
                }),
                new Promise<never>((_resolve, reject) => {
                    if (input.signal.aborted) {
                        reject(new Error("TUI WebRTC attach aborted."));
                        return;
                    }
                    input.signal.addEventListener(
                        "abort",
                        () => reject(new Error("TUI WebRTC attach aborted.")),
                        { once: true },
                    );
                }),
            ]);
            input.signal.removeEventListener("abort", onAbort);

            return {
                ack: (identity, throughSeq) => attachment.ack(identity, throughSeq),
                close: () => {
                    attachment.close();
                    cleanup();
                },
                next: () => attachment.next(),
                ...(attachment.sendControl === undefined
                    ? {}
                    : {
                          sendControl: (takeover, command) =>
                              attachment.sendControl!(takeover, command),
                      }),
                sendInput: (data, command) => attachment.sendInput(data, command),
                sendResize: (cols, rows, command) =>
                    attachment.sendResize(cols, rows, command),
            };
        } catch (error) {
            input.signal.removeEventListener("abort", onAbort);
            cleanup();
            throw error;
        }
    };
}

function writeBridgeFrame(child: BridgeChild, kind: number, payload: Buffer): void {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(1 + payload.length, 0);
    header[4] = kind;
    child.stdin.write(Buffer.concat([header, payload]));
}

function resolveWorkerExecutable(options: {
    homeDirectory?: string;
    workerExecutable?: string;
}): string {
    if (options.workerExecutable !== undefined) return options.workerExecutable;
    const binaryName = process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker";
    const candidates = [
        resolve(options.homeDirectory ?? homedir(), ".devshell", "bin", binaryName),
        resolve(process.cwd(), "target", "debug", binaryName),
        resolve(process.cwd(), "target", "release", binaryName),
    ];
    for (const candidate of candidates) {
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            // Try next candidate.
        }
    }
    return binaryName;
}
