import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

import { ChannelBase, type Channel } from "@portable-devshell/shared";

import { resolveControlDaemonWorkingDirectory } from "../Daemon.js";

const KIND_CTRL_IN = 0x01;
const KIND_CTRL_OUT = 0x02;
const KIND_DATA = 0x03;

const OFFER_TIMEOUT_MS = 10_000;
const OPEN_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024 + 4096;

export interface ControlWebRtcOfferInput {
    readonly excludeInterfaces?: readonly string[];
    readonly iceCandidates?: readonly string[];
    readonly includeInterfaces?: readonly string[];
    readonly onOpen: (channel: Channel) => void;
    readonly sdp: string;
    readonly stunServers?: readonly string[];
    readonly udpPortRange?: readonly [number, number];
}

export interface ControlWebRtcOfferResult {
    readonly sdp: string;
    readonly sessionId: string;
}

export interface ControlWebRtcBridgeLike {
    acceptOffer(input: ControlWebRtcOfferInput): Promise<ControlWebRtcOfferResult>;
    close(): Promise<void>;
    closeSession(sessionId: string): void;
}

export interface ControlWebRtcBridgeOptions {
    readonly homeDirectory?: string;
    readonly offerTimeoutMs?: number;
    readonly openTimeoutMs?: number;
    readonly workerExecutable?: string;
}

type BridgeChild = ChildProcessByStdio<Writable, Readable, Readable>;

interface PendingOffer {
    readonly reject: (error: Error) => void;
    readonly resolve: (sdp: string) => void;
    readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingOpen {
    readonly onOpen: (channel: Channel) => void;
    readonly timer: ReturnType<typeof setTimeout>;
}

class WebRtcServerChannel extends ChannelBase {
    readonly #onCloseSession: () => void;
    readonly #pendingIncoming: Uint8Array[] = [];
    readonly #sendData: (data: Uint8Array) => Promise<void>;
    #subscribed = false;
    #writeTail: Promise<void> = Promise.resolve();

    constructor(
        sendData: (data: Uint8Array) => Promise<void>,
        onCloseSession: () => void,
    ) {
        super();
        this.#sendData = sendData;
        this.#onCloseSession = onCloseSession;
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
        const operation = this.#writeTail.then(async () => {
            if (this.closed) throw this.closeError("WebRTC channel is closed.");
            await this.#sendData(copy);
        });
        this.#writeTail = operation.catch(() => undefined);
        try {
            await operation;
        } catch (error) {
            const normalized = toError(error);
            this.close(normalized);
            throw normalized;
        }
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.#pendingIncoming.length = 0;
        this.finish(error);
        this.#onCloseSession();
    }

    receive(data: Uint8Array): void {
        if (this.closed) return;
        if (!this.#subscribed) {
            if (this.#pendingIncoming.length >= 256) {
                this.close(new Error("WebRTC pending receive queue overflow."));
                return;
            }
            this.#pendingIncoming.push(data);
            return;
        }
        this.emitData(data);
    }

    remoteClose(reason?: string): void {
        if (this.closed) return;
        this.finish(
            reason !== undefined && reason.length > 0
                ? new Error(reason)
                : undefined,
        );
    }
}

export class ControlWebRtcBridge implements ControlWebRtcBridgeLike {
    readonly #channels = new Map<string, WebRtcServerChannel>();
    readonly #homeDirectory?: string;
    readonly #offerTimeoutMs: number;
    readonly #openTimeoutMs: number;
    readonly #pendingOffers = new Map<string, PendingOffer>();
    readonly #pendingOpens = new Map<string, PendingOpen>();
    readonly #workerExecutable?: string;
    #child?: BridgeChild;
    #closed = false;
    #readBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    #stderrTail = "";
    #writeTail: Promise<void> = Promise.resolve();

    constructor(options: ControlWebRtcBridgeOptions = {}) {
        this.#homeDirectory = options.homeDirectory;
        this.#offerTimeoutMs = options.offerTimeoutMs ?? OFFER_TIMEOUT_MS;
        this.#openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
        this.#workerExecutable = options.workerExecutable;
    }

    async acceptOffer(
        input: ControlWebRtcOfferInput,
    ): Promise<ControlWebRtcOfferResult> {
        if (this.#closed) {
            throw new Error("Control WebRTC bridge is closed.");
        }
        const child = this.#ensureChild();
        const sessionId = randomUUID();

        const answerPromise = new Promise<string>((resolveAnswer, rejectAnswer) => {
            const timer = setTimeout(() => {
                this.#pendingOffers.delete(sessionId);
                this.#clearPendingOpen(sessionId);
                this.closeSession(sessionId);
                rejectAnswer(new Error("WebRTC offer negotiation timed out."));
            }, this.#offerTimeoutMs);
            timer.unref?.();
            this.#pendingOffers.set(sessionId, {
                reject: rejectAnswer,
                resolve: resolveAnswer,
                timer,
            });
        });

        const openTimer = setTimeout(() => {
            const pending = this.#pendingOpens.get(sessionId);
            if (pending === undefined) return;
            this.#pendingOpens.delete(sessionId);
            this.closeSession(sessionId);
        }, this.#openTimeoutMs);
        openTimer.unref?.();
        this.#pendingOpens.set(sessionId, {
            onOpen: input.onOpen,
            timer: openTimer,
        });

        try {
            await this.#writeControl(child, {
                excludeInterfaces: [...(input.excludeInterfaces ?? [])],
                iceCandidates: [...(input.iceCandidates ?? [])],
                includeInterfaces: [...(input.includeInterfaces ?? [])],
                op: "offer",
                sdp: input.sdp,
                sessionId,
                stunServers: [...(input.stunServers ?? [])],
                ...(input.udpPortRange === undefined
                    ? {}
                    : { udpPortRange: [input.udpPortRange[0], input.udpPortRange[1]] }),
            });
            const sdp = await answerPromise;
            return { sdp, sessionId };
        } catch (error) {
            this.#clearPendingOffer(sessionId);
            this.#clearPendingOpen(sessionId);
            throw error;
        }
    }

    /**
     * Client-side dial helper used by integration tests to verify real
     * end-to-end WebRTC DataChannel connections over local UDP.
     */
    async dial(input: {
        readonly onOpen: (channel: Channel) => void;
        readonly stunServers?: readonly string[];
    }): Promise<{
        readonly acceptAnswer: (sdp: string) => Promise<void>;
        readonly sdp: string;
        readonly sessionId: string;
    }> {
        if (this.#closed) {
            throw new Error("Control WebRTC bridge is closed.");
        }
        const child = this.#ensureChild();
        const sessionId = randomUUID();

        const offerPromise = new Promise<string>((resolveOffer, rejectOffer) => {
            const timer = setTimeout(() => {
                this.#pendingOffers.delete(sessionId);
                this.#clearPendingOpen(sessionId);
                this.closeSession(sessionId);
                rejectOffer(new Error("WebRTC dial timed out."));
            }, this.#offerTimeoutMs);
            timer.unref?.();
            this.#pendingOffers.set(sessionId, {
                reject: rejectOffer,
                resolve: resolveOffer,
                timer,
            });
        });

        const openTimer = setTimeout(() => {
            const pending = this.#pendingOpens.get(sessionId);
            if (pending === undefined) return;
            this.#pendingOpens.delete(sessionId);
            this.closeSession(sessionId);
        }, this.#openTimeoutMs);
        openTimer.unref?.();
        this.#pendingOpens.set(sessionId, {
            onOpen: input.onOpen,
            timer: openTimer,
        });

        try {
            await this.#writeControl(child, {
                op: "dial",
                sessionId,
                stunServers: [...(input.stunServers ?? [])],
            });
            const sdp = await offerPromise;
            return {
                acceptAnswer: async (answerSdp: string) => {
                    const active = this.#child;
                    if (active === undefined || this.#closed) {
                        throw new Error("WebRTC bridge stopped before answer.");
                    }
                    await this.#writeControl(active, {
                        op: "answer",
                        sdp: answerSdp,
                        sessionId,
                    });
                },
                sdp,
                sessionId,
            };
        } catch (error) {
            this.#clearPendingOffer(sessionId);
            this.#clearPendingOpen(sessionId);
            throw error;
        }
    }

    closeSession(sessionId: string): void {
        this.#clearPendingOpen(sessionId);
        const channel = this.#channels.get(sessionId);
        if (channel !== undefined) {
            this.#channels.delete(sessionId);
            channel.remoteClose("WebRTC session closed.");
        }
        const child = this.#child;
        if (child !== undefined && !child.killed && child.exitCode === null) {
            void this.#writeControl(child, { op: "close", sessionId }).catch(
                () => undefined,
            );
        }
    }

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        const child = this.#child;
        this.#child = undefined;
        this.#failAllSessions(new Error("Control WebRTC bridge stopped."));
        if (child === undefined) return;
        try {
            child.stdin.end();
        } catch {
            // Ignore stdin end failures during shutdown.
        }
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((resolveExit) => {
            const killTimer = setTimeout(() => {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Best-effort cleanup.
                }
            }, 1_500);
            killTimer.unref?.();
            child.once("exit", () => {
                clearTimeout(killTimer);
                resolveExit();
            });
            try {
                child.kill("SIGTERM");
            } catch {
                clearTimeout(killTimer);
                resolveExit();
            }
        });
    }

    #ensureChild(): BridgeChild {
        if (
            this.#child !== undefined &&
            !this.#child.killed &&
            this.#child.exitCode === null
        ) {
            return this.#child;
        }
        const executable = resolveWebRtcBridgeExecutable({
            homeDirectory: this.#homeDirectory,
            workerExecutable: this.#workerExecutable,
        });
        const child = spawn(executable, ["_webrtc-bridge"], {
            cwd: resolveControlDaemonWorkingDirectory(this.#homeDirectory),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        this.#child = child;
        this.#readBuffer = Buffer.alloc(0);
        this.#stderrTail = "";
        this.#writeTail = Promise.resolve();

        child.stdin.on("error", () => {
            // Handled per-write and on child exit.
        });
        child.stdout.on("data", (chunk: Buffer) => {
            if (this.#child !== child) return;
            this.#onStdoutData(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            this.#stderrTail = (this.#stderrTail + chunk.toString("utf8")).slice(
                -2048,
            );
        });
        child.once("error", (error) => {
            if (this.#child === child) this.#child = undefined;
            this.#failAllSessions(
                new Error(
                    `Failed to start WebRTC bridge (${executable}): ${error.message}`,
                ),
            );
        });
        child.once("exit", (code, signal) => {
            if (this.#child === child) this.#child = undefined;
            const suffix = this.#stderrTail.trim();
            const message =
                suffix.length > 0
                    ? `WebRTC bridge exited (${code ?? signal}): ${suffix}`
                    : `WebRTC bridge exited (${code ?? signal}).`;
            this.#failAllSessions(new Error(message));
        });
        return child;
    }

    #onStdoutData(chunk: Buffer): void {
        this.#readBuffer =
            this.#readBuffer.byteLength === 0
                ? chunk
                : Buffer.concat([this.#readBuffer, chunk]);
        while (this.#readBuffer.byteLength >= 4) {
            const frameLen = this.#readBuffer.readUInt32BE(0);
            if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
                const child = this.#child;
                this.#child = undefined;
                child?.kill("SIGTERM");
                this.#failAllSessions(
                    new Error(`WebRTC bridge protocol error: invalid frame length ${frameLen}.`),
                );
                return;
            }
            if (this.#readBuffer.byteLength < 4 + frameLen) {
                return;
            }
            const kind = this.#readBuffer[4]!;
            const payload = this.#readBuffer.subarray(5, 4 + frameLen);
            this.#readBuffer = this.#readBuffer.subarray(4 + frameLen);
            this.#handleBridgeFrame(kind, payload);
        }
    }

    #handleBridgeFrame(kind: number, payload: Buffer): void {
        if (kind === KIND_CTRL_OUT) {
            let event: Record<string, unknown>;
            try {
                event = JSON.parse(payload.toString("utf8")) as Record<
                    string,
                    unknown
                >;
            } catch {
                return;
            }
            const eventType = event.event;
            const sessionId =
                typeof event.sessionId === "string" ? event.sessionId : "";

            if (
                (eventType === "answer" || eventType === "offer") &&
                typeof event.sdp === "string"
            ) {
                const pending = this.#pendingOffers.get(sessionId);
                if (pending !== undefined) {
                    this.#pendingOffers.delete(sessionId);
                    clearTimeout(pending.timer);
                    pending.resolve(event.sdp);
                }
                return;
            }
            if (eventType === "error") {
                const message =
                    typeof event.message === "string"
                        ? event.message
                        : "WebRTC bridge error.";
                const pending = this.#pendingOffers.get(sessionId);
                if (pending !== undefined) {
                    this.#pendingOffers.delete(sessionId);
                    clearTimeout(pending.timer);
                    pending.reject(new Error(message));
                }
                this.#clearPendingOpen(sessionId);
                const channel = this.#channels.get(sessionId);
                if (channel !== undefined) {
                    this.#channels.delete(sessionId);
                    channel.remoteClose(message);
                }
                return;
            }
            if (eventType === "open") {
                const pending = this.#pendingOpens.get(sessionId);
                if (pending === undefined) {
                    this.closeSession(sessionId);
                    return;
                }
                this.#pendingOpens.delete(sessionId);
                clearTimeout(pending.timer);
                const channel = new WebRtcServerChannel(
                    async (data) => {
                        const active = this.#child;
                        if (
                            active === undefined ||
                            active.killed ||
                            active.exitCode !== null
                        ) {
                            throw new Error("WebRTC bridge is not running.");
                        }
                        await this.#writeData(active, sessionId, data);
                    },
                    () => {
                        if (this.#channels.get(sessionId) === channel) {
                            this.#channels.delete(sessionId);
                        }
                        const active = this.#child;
                        if (
                            active !== undefined &&
                            !active.killed &&
                            active.exitCode === null
                        ) {
                            void this.#writeControl(active, {
                                op: "close",
                                sessionId,
                            }).catch(() => undefined);
                        }
                    },
                );
                this.#channels.set(sessionId, channel);
                try {
                    pending.onOpen(channel);
                } catch (error) {
                    channel.close(toError(error));
                }
                return;
            }
            if (eventType === "closed") {
                const reason =
                    typeof event.reason === "string" ? event.reason : undefined;
                const pendingOffer = this.#pendingOffers.get(sessionId);
                if (pendingOffer !== undefined) {
                    this.#pendingOffers.delete(sessionId);
                    clearTimeout(pendingOffer.timer);
                    pendingOffer.reject(
                        new Error(reason ?? "WebRTC session closed."),
                    );
                }
                this.#clearPendingOpen(sessionId);
                const channel = this.#channels.get(sessionId);
                if (channel !== undefined) {
                    this.#channels.delete(sessionId);
                    channel.remoteClose(reason);
                }
            }
            return;
        }

        if (kind === KIND_DATA) {
            if (payload.byteLength < 2) return;
            const sidLen = payload.readUInt16BE(0);
            if (payload.byteLength < 2 + sidLen) return;
            const sessionId = payload
                .subarray(2, 2 + sidLen)
                .toString("utf8");
            const channel = this.#channels.get(sessionId);
            if (channel === undefined) return;
            const data = Uint8Array.from(payload.subarray(2 + sidLen));
            channel.receive(data);
        }
    }

    #writeControl(
        child: BridgeChild,
        payload: Record<string, unknown>,
    ): Promise<void> {
        const encoded = Buffer.from(JSON.stringify(payload), "utf8");
        return this.#writeFrame(child, KIND_CTRL_IN, encoded);
    }

    #writeData(
        child: BridgeChild,
        sessionId: string,
        data: Uint8Array,
    ): Promise<void> {
        const sid = Buffer.from(sessionId, "utf8");
        const payload = Buffer.allocUnsafe(2 + sid.byteLength + data.byteLength);
        payload.writeUInt16BE(sid.byteLength, 0);
        sid.copy(payload, 2);
        Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(
            payload,
            2 + sid.byteLength,
        );
        return this.#writeFrame(child, KIND_DATA, payload);
    }

    #writeFrame(
        child: BridgeChild,
        kind: number,
        payload: Buffer,
    ): Promise<void> {
        const header = Buffer.allocUnsafe(5);
        header.writeUInt32BE(1 + payload.byteLength, 0);
        header[4] = kind;
        const frame = Buffer.concat([header, payload]);

        const operation = this.#writeTail.then(async () => {
            if (
                this.#child !== child ||
                child.killed ||
                child.exitCode !== null ||
                child.stdin.destroyed
            ) {
                throw new Error("WebRTC bridge stdin is closed.");
            }
            await new Promise<void>((resolveWrite, rejectWrite) => {
                child.stdin.write(frame, (error) => {
                    if (error != null) rejectWrite(error);
                    else resolveWrite();
                });
            });
        });
        this.#writeTail = operation.catch(() => undefined);
        return operation;
    }

    #clearPendingOffer(sessionId: string): void {
        const pending = this.#pendingOffers.get(sessionId);
        if (pending === undefined) return;
        this.#pendingOffers.delete(sessionId);
        clearTimeout(pending.timer);
    }

    #clearPendingOpen(sessionId: string): void {
        const pending = this.#pendingOpens.get(sessionId);
        if (pending === undefined) return;
        this.#pendingOpens.delete(sessionId);
        clearTimeout(pending.timer);
    }

    #failAllSessions(error: Error): void {
        for (const [id, pending] of [...this.#pendingOffers.entries()]) {
            this.#pendingOffers.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        for (const [id, pending] of [...this.#pendingOpens.entries()]) {
            this.#pendingOpens.delete(id);
            clearTimeout(pending.timer);
        }
        for (const [id, channel] of [...this.#channels.entries()]) {
            this.#channels.delete(id);
            channel.remoteClose(error.message);
        }
    }
}

export function resolveWebRtcBridgeExecutable(options: {
    readonly homeDirectory?: string;
    readonly workerExecutable?: string;
} = {}): string {
    if (
        options.workerExecutable !== undefined &&
        options.workerExecutable.length > 0
    ) {
        return options.workerExecutable;
    }
    const envOverride = process.env.DEVSHELL_WORKER_BIN?.trim();
    if (envOverride !== undefined && envOverride.length > 0) {
        return envOverride;
    }
    const home =
        process.env.PORTABLE_DEVSHELL_HOME?.trim() ||
        resolve(options.homeDirectory ?? homedir(), ".devshell");
    const installedName =
        process.platform === "win32"
            ? "devshell-worker.exe"
            : "devshell-worker";
    const installedPath = resolve(home, "bin", installedName);
    if (isReadableFile(installedPath)) {
        return installedPath;
    }
    return "devshell-worker";
}

function isReadableFile(path: string): boolean {
    try {
        accessSync(path, constants.R_OK);
        return true;
    } catch {
        return false;
    }
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
