import { isStreamGapError } from "../../client/Stream.js";
import { Errors } from "../../util/Errors.js";
import type {
    TerminalAttachInput,
    TerminalSessionDescriptor,
    TerminalStreamMessage,
} from "./Model.js";
import type { TerminalAttachment } from "./Transport.js";

const DEFAULT_OPERATION_ACK_TIMEOUT_MS = 30_000;
const MAX_GAP_RECONNECTS = 5;
const GAP_WINDOW_MS = 2_000;

interface PendingOperation {
    reject(error: Error): void;
    resolve(): void;
    timer: ReturnType<typeof setTimeout>;
}

export type TerminalControlChangedEvent = Extract<
    TerminalStreamMessage,
    { kind: "controlChanged" }
>;
export type TerminalExitMessageEvent = Extract<TerminalStreamMessage, { kind: "exit" }>["event"];

export interface TerminalStreamControllerOptions {
    attach(input: TerminalAttachInput): Promise<TerminalAttachment>;
    isClosed(): boolean;
    onCleanClose?(session: TerminalSessionDescriptor | undefined): void;
    onControlChanged(session: TerminalSessionDescriptor, event: TerminalControlChangedEvent): void;
    onExit(session: TerminalSessionDescriptor, event: TerminalExitMessageEvent): void;
    onFailure(error: Error, resultUnknown: boolean): void;
    onOutput(session: TerminalSessionDescriptor, formattedData: string): void;
    onSeed(
        session: TerminalSessionDescriptor,
        snapshot: Extract<TerminalStreamMessage, { kind: "seed" }>["snapshot"],
        isReconnect: boolean,
    ): void;
    onTransientDisconnect?(
        session: TerminalSessionDescriptor,
        error: Error,
        connectedAt: number,
    ): Promise<boolean>;
    operationAckTimeoutMs?: number;
    operationTimeoutMessage?(operation: "input" | "resize"): string;
    readSession(): TerminalSessionDescriptor | undefined;
    seedTimeoutMs?: number;
    shouldTakeover(session: TerminalSessionDescriptor): boolean;
    writeSession(session: TerminalSessionDescriptor): void;
}

/** Shared terminal stream attach/seed/ack/sequence-tracking/gap-reconnect engine for TUI and Web. */
export class TerminalStreamController {
    readonly #options: TerminalStreamControllerOptions;
    readonly #operationAckTimeoutMs: number;
    readonly #pending = new Map<number, PendingOperation>();
    #cancelSeed?: () => void;
    #clientSeq = 0;
    #gapCount = 0;
    #gapWindowStart = Date.now();
    #lastPipeWasCr = false;
    #operationTail: Promise<void> = Promise.resolve();
    #stream?: TerminalAttachment;

    constructor(options: TerminalStreamControllerOptions) {
        this.#options = options;
        this.#operationAckTimeoutMs =
            options.operationAckTimeoutMs ?? DEFAULT_OPERATION_ACK_TIMEOUT_MS;
    }

    get hasPendingOperations(): boolean {
        return this.#pending.size > 0;
    }

    get stream(): TerminalAttachment | undefined {
        return this.#stream;
    }

    close(reason = new Error("Terminal attachment was detached.")): void {
        this.#cancelSeed?.();
        this.#stream?.close();
        this.#stream = undefined;
        this.rejectPending(reason);
    }

    rejectPending(error: Error): void {
        for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.#pending.clear();
    }

    formatOutput(session: TerminalSessionDescriptor, data: string): string {
        if (session.pty !== false) return data;
        let result = "";
        for (let index = 0; index < data.length; index += 1) {
            const ch = data[index]!;
            if (ch === "\n" && !this.#lastPipeWasCr) result += "\r\n";
            else result += ch;
            this.#lastPipeWasCr = ch === "\r";
        }
        return result;
    }

    async attachStream(identity: TerminalSessionDescriptor, isReconnect = false): Promise<void> {
        const fromSeq = 0;
        const stream = await this.#options.attach({
            fromSeq,
            generation: identity.generation,
            ...(this.#options.shouldTakeover(identity) ? { takeover: true } : {}),
            terminalId: identity.terminalId,
        });
        if (this.#options.isClosed()) {
            stream.close();
            return;
        }
        const seed = await this.#readSeed(stream);
        if (seed === undefined || this.#options.isClosed()) {
            stream.close();
            return;
        }
        if (seed.kind !== "seed") {
            stream.close();
            if (seed.kind === "closed" && seed.error !== undefined) throw seed.error;
            throw new Error("Terminal stream seed is missing.");
        }
        this.#lastPipeWasCr = false;
        const acknowledged: TerminalSessionDescriptor = {
            ...seed.session,
            latestSeq: seed.snapshot?.seq ?? fromSeq,
        };
        this.#options.writeSession(acknowledged);
        this.#stream = stream;
        this.#options.onSeed(acknowledged, seed.snapshot, isReconnect);
        void this.#consume(stream).catch((error: unknown) => {
            if (!this.#options.isClosed()) {
                this.#options.onFailure(Errors.toError(error), this.#pending.size > 0);
            }
        });
    }

    async sendControl(takeover: boolean): Promise<void> {
        const stream = this.#stream;
        const identity = this.#options.readSession();
        if (stream === undefined || identity === undefined || stream.sendControl === undefined) {
            throw new Error("Terminal control toggle is unavailable.");
        }
        const clientSeq = ++this.#clientSeq;
        const command = {
            clientSeq,
            generation: identity.generation,
            terminalId: identity.terminalId,
            version: identity.version,
        };
        const acknowledged = this.#createPending(
            clientSeq,
            "Terminal control change timed out before acknowledgement.",
        );
        try {
            await stream.sendControl(takeover, command);
            await acknowledged;
        } catch (error) {
            this.#settlePending(clientSeq, Errors.toError(error));
            throw error;
        }
    }

    enqueueOperation(
        operation: "input" | "resize",
        payload: { data: string } | { cols: number; rows: number },
        hooks: {
            beforeSend(): Promise<boolean>;
            onError?(error: Error): void;
        },
    ): void {
        this.#operationTail = this.#operationTail
            .then(async () => {
                if (!(await hooks.beforeSend())) return;
                const stream = this.#stream;
                const identity = this.#options.readSession();
                if (stream === undefined || identity === undefined) return;
                const clientSeq = ++this.#clientSeq;
                const command = {
                    clientSeq,
                    generation: identity.generation,
                    terminalId: identity.terminalId,
                    version: identity.version,
                };
                const timeoutMessage =
                    this.#options.operationTimeoutMessage?.(operation) ??
                    `Terminal ${operation} timed out before acknowledgement.`;
                const acknowledged = this.#createPending(clientSeq, timeoutMessage);
                try {
                    if (operation === "input") {
                        await stream.sendInput((payload as { data: string }).data, command);
                    } else {
                        const dims = payload as { cols: number; rows: number };
                        await stream.sendResize(dims.cols, dims.rows, command);
                    }
                    await acknowledged;
                } catch (error) {
                    this.#settlePending(clientSeq, Errors.toError(error));
                    throw error;
                }
            })
            .catch((error: unknown) => {
                const err = Errors.toError(error);
                if (hooks.onError) hooks.onError(err);
                else if (!this.#options.isClosed()) this.#options.onFailure(err, true);
            });
    }

    async #readSeed(stream: TerminalAttachment): Promise<TerminalStreamMessage | undefined> {
        const timeoutMs = this.#options.seedTimeoutMs;
        if (timeoutMs === undefined) {
            return await stream.next();
        }
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Terminal stream seed timeout.")), timeoutMs);
            this.#cancelSeed = () => {
                reject(new Error("Terminal attachment was detached."));
                stream.close();
            };
        });
        try {
            return await Promise.race([stream.next(), deadline]);
        } catch (error) {
            if (this.#options.isClosed()) return undefined;
            stream.close();
            throw error;
        } finally {
            clearTimeout(timer!);
            this.#cancelSeed = undefined;
        }
    }

    async #consume(stream: TerminalAttachment): Promise<void> {
        const connectedAt = Date.now();
        while (!this.#options.isClosed() && this.#stream === stream) {
            const next = await stream.next();
            if (this.#options.isClosed() || this.#stream !== stream) return;
            if (next.kind === "closed") {
                if (next.session !== undefined) this.#options.writeSession(next.session);
                this.#stream = undefined;
                const identity = this.#options.readSession();
                if (
                    next.error !== undefined &&
                    isStreamGapError(next.error) &&
                    this.#pending.size === 0 &&
                    identity !== undefined &&
                    identity.state === "running" &&
                    this.#allowGapReconnect()
                ) {
                    await this.attachStream(identity, true);
                    return;
                }
                if (
                    next.error !== undefined &&
                    this.#pending.size === 0 &&
                    identity?.state === "running" &&
                    this.#options.onTransientDisconnect !== undefined
                ) {
                    const handled = await this.#options.onTransientDisconnect(
                        identity,
                        next.error,
                        connectedAt,
                    );
                    if (handled) return;
                }
                if (next.error !== undefined) throw next.error;
                this.#options.onCleanClose?.(identity);
                return;
            }
            if (next.kind === "output") {
                const frame = next.frame;
                const identity = this.#requireSession();
                if (frame.seq <= identity.latestSeq) continue;
                if (frame.seq !== identity.latestSeq + 1) {
                    if (this.#pending.size === 0 && this.#allowGapReconnect()) {
                        stream.close();
                        this.#stream = undefined;
                        await this.attachStream(identity, true);
                        return;
                    }
                    throw new Error(
                        `Terminal output gap: expected ${identity.latestSeq + 1}, received ${frame.seq}.`,
                    );
                }
                const updated: TerminalSessionDescriptor = { ...identity, latestSeq: frame.seq };
                this.#options.writeSession(updated);
                this.#options.onOutput(updated, this.formatOutput(updated, frame.data));
                await stream.ack(updated, frame.seq);
                continue;
            }
            if (next.kind === "inputAccepted" || next.kind === "resized") {
                const identity = this.#requireSession();
                if (
                    next.identity.terminalId !== identity.terminalId ||
                    next.identity.generation !== identity.generation
                ) {
                    throw new Error(
                        "Terminal acknowledgement identity does not match the active session.",
                    );
                }
                this.#options.writeSession({ ...identity, version: next.identity.version });
                this.#settlePending(next.clientSeq);
                continue;
            }
            if (next.kind === "controlChanged") {
                const identity = this.#requireSession();
                const updated: TerminalSessionDescriptor = {
                    ...next.session,
                    latestSeq: Math.max(
                        identity.latestSeq,
                        next.snapshot?.seq ?? identity.latestSeq,
                    ),
                };
                this.#options.writeSession(updated);
                if (next.error !== undefined) {
                    this.#settlePending(next.clientSeq, new Error(next.error));
                    continue;
                }
                this.#options.onControlChanged(updated, next);
                this.#settlePending(next.clientSeq);
                continue;
            }
            if (next.kind === "exit") {
                const identity = this.#requireSession();
                const exitedSession: TerminalSessionDescriptor = { ...identity, state: "exited" };
                this.#options.writeSession(exitedSession);
                this.#options.onExit(exitedSession, next.event);
            }
        }
    }

    #createPending(clientSeq: number, timeoutMessage: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(clientSeq);
                reject(new Error(timeoutMessage));
            }, this.#operationAckTimeoutMs);
            (timer as { unref?: () => void }).unref?.();
            this.#pending.set(clientSeq, { reject, resolve, timer });
        });
    }

    #settlePending(clientSeq: number, error?: Error): void {
        const pending = this.#pending.get(clientSeq);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(clientSeq);
        if (error === undefined) pending.resolve();
        else pending.reject(error);
    }

    #allowGapReconnect(): boolean {
        const now = Date.now();
        if (now - this.#gapWindowStart > GAP_WINDOW_MS) {
            this.#gapWindowStart = now;
            this.#gapCount = 0;
        }
        this.#gapCount += 1;
        return this.#gapCount <= MAX_GAP_RECONNECTS;
    }

    #requireSession(): TerminalSessionDescriptor {
        const identity = this.#options.readSession();
        if (identity === undefined) throw new Error("Terminal session identity is unavailable.");
        return identity;
    }
}
