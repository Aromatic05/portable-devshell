import type {
    TerminalAttachInput,
    TerminalAttachment,
    TerminalStreamCommandIdentity,
    TerminalStreamMessage,
    TerminalVersionedIdentity,
} from "@portable-devshell/shared";

import type { TuiControlTerminalClient } from "./Pty.js";

export type TuiDirectLinkMode = "relay" | "direct";

export interface TuiDirectDialInput extends TerminalAttachInput {
    readonly signal: AbortSignal;
}

export type TuiDirectDialer = (
    input: TuiDirectDialInput,
) => Promise<TerminalAttachment>;

export interface TuiDirectTerminalClientOptions {
    readonly connectTimeoutMs?: number;
    readonly dialDirect: TuiDirectDialer;
    readonly onDirectError?: (error: Error) => void;
    readonly onLinkModeChange?: (mode: TuiDirectLinkMode) => void;
    readonly relay: TuiControlTerminalClient;
}

const DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Wraps a Control-relayed terminal client with best-effort Make-Before-Break
 * direct Worker PTY offload. Uses terminal sequence numbers (`seq` / `fromSeq`)
 * to guarantee gapless, duplicate-free cutover and automatic fallback to Control.
 */
export class TuiDirectTerminalClient implements TuiControlTerminalClient {
    readonly #connectTimeoutMs: number;
    readonly #dialDirect: TuiDirectDialer;
    readonly #onDirectError?: (error: Error) => void;
    readonly #onLinkModeChange?: (mode: TuiDirectLinkMode) => void;
    readonly #relay: TuiControlTerminalClient;

    constructor(options: TuiDirectTerminalClientOptions) {
        this.#relay = options.relay;
        this.#dialDirect = options.dialDirect;
        this.#onDirectError = options.onDirectError;
        this.#onLinkModeChange = options.onLinkModeChange;
        this.#connectTimeoutMs =
            options.connectTimeoutMs ?? DEFAULT_DIRECT_CONNECT_TIMEOUT_MS;
    }

    open: TuiControlTerminalClient["open"] = (input) => this.#relay.open(input);
    kill: TuiControlTerminalClient["kill"] = (identity) =>
        this.#relay.kill(identity);

    get list(): TuiControlTerminalClient["list"] {
        return this.#relay.list?.bind(this.#relay);
    }

    async attach(input: TerminalAttachInput): Promise<TerminalAttachment> {
        const relayStream = await this.#relay.attach(input);
        return new TuiDirectTerminalAttachment({
            attachInput: input,
            connectTimeoutMs: this.#connectTimeoutMs,
            dialDirect: this.#dialDirect,
            initialRelay: relayStream,
            onDirectError: this.#onDirectError,
            onLinkModeChange: this.#onLinkModeChange,
            reattachRelay: (nextInput) => this.#relay.attach(nextInput),
        });
    }
}

interface AttachmentOptions {
    readonly attachInput: TerminalAttachInput;
    readonly connectTimeoutMs: number;
    readonly dialDirect: TuiDirectDialer;
    readonly initialRelay: TerminalAttachment;
    readonly onDirectError?: (error: Error) => void;
    readonly onLinkModeChange?: (mode: TuiDirectLinkMode) => void;
    readonly reattachRelay: (
        input: TerminalAttachInput,
    ) => Promise<TerminalAttachment>;
}

class TuiDirectTerminalAttachment implements TerminalAttachment {
    readonly #attachInput: TerminalAttachInput;
    readonly #connectTimeoutMs: number;
    readonly #dialDirect: TuiDirectDialer;
    readonly #onDirectError?: (error: Error) => void;
    readonly #onLinkModeChange?: (mode: TuiDirectLinkMode) => void;
    readonly #reattachRelay: (
        input: TerminalAttachInput,
    ) => Promise<TerminalAttachment>;
    readonly #queue: TerminalStreamMessage[] = [];
    readonly #waiters: Array<(msg: TerminalStreamMessage) => void> = [];
    readonly #dialAbort = new AbortController();

    #active: TerminalAttachment;
    #drainingRelay?: TerminalAttachment;
    #drainingTimer?: ReturnType<typeof setTimeout>;
    #mode: TuiDirectLinkMode = "relay";
    #highestSeq: number;
    readonly #pendingRelayOps = new Set<number>();
    #closed = false;
    #exited = false;
    #seeded = false;
    #takeover: boolean;

    constructor(options: AttachmentOptions) {
        this.#attachInput = options.attachInput;
        this.#connectTimeoutMs = options.connectTimeoutMs;
        this.#dialDirect = options.dialDirect;
        this.#onDirectError = options.onDirectError;
        this.#onLinkModeChange = options.onLinkModeChange;
        this.#reattachRelay = options.reattachRelay;
        this.#active = options.initialRelay;
        this.#highestSeq = Math.max(0, options.attachInput.fromSeq);
        this.#takeover = options.attachInput.takeover === true;
        this.#onLinkModeChange?.("relay");
        void this.#pump(options.initialRelay, "relay");
        void this.#tryUpgradeDirect();
    }

    get mode(): TuiDirectLinkMode {
        return this.#mode;
    }

    async ack(
        identity: TerminalVersionedIdentity,
        throughSeq: number,
    ): Promise<void> {
        if (this.#closed) return;
        await this.#active.ack(identity, throughSeq);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#dialAbort.abort();
        this.#finishRelayDrain();
        this.#active.close();
        this.#emit({ kind: "closed" });
    }

    next(): Promise<TerminalStreamMessage> {
        const queued = this.#queue.shift();
        if (queued !== undefined) return Promise.resolve(queued);
        if (this.#closed) return Promise.resolve({ kind: "closed" });
        return new Promise((resolve) => {
            this.#waiters.push(resolve);
        });
    }

    async sendControl(
        takeover: boolean,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#active.sendControl === undefined) {
            throw new Error("Terminal control toggle is unavailable.");
        }
        if (this.#mode === "relay") {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        await this.#active.sendControl(takeover, command);
        this.#takeover = takeover;
    }

    async sendInput(
        data: string,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#mode === "relay") {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        await this.#active.sendInput(data, command);
    }

    async sendResize(
        cols: number,
        rows: number,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#mode === "relay") {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        await this.#active.sendResize(cols, rows, command);
    }

    async #tryUpgradeDirect(): Promise<void> {
        const timer = setTimeout(() => {
            this.#dialAbort.abort();
        }, this.#connectTimeoutMs);
        timer.unref?.();

        let direct: TerminalAttachment | undefined;
        try {
            direct = await this.#dialDirect({
                ...this.#attachInput,
                fromSeq: this.#highestSeq,
                signal: this.#dialAbort.signal,
                takeover: this.#takeover,
            });
            if (this.#closed || this.#exited) {
                direct.close();
                return;
            }
            const first = await Promise.race([
                direct.next(),
                new Promise<never>((_resolve, reject) => {
                    if (this.#dialAbort.signal.aborted) {
                        reject(new Error("Direct terminal upgrade timed out."));
                        return;
                    }
                    this.#dialAbort.signal.addEventListener(
                        "abort",
                        () => reject(new Error("Direct terminal upgrade timed out.")),
                        { once: true },
                    );
                }),
            ]);
            if (this.#closed || this.#exited || first.kind === "closed") {
                if (first.kind === "closed" && first.error !== undefined) {
                    this.#onDirectError?.(first.error);
                }
                direct.close();
                return;
            }
            clearTimeout(timer);
            const previousRelay = this.#active;
            this.#active = direct;
            this.#mode = "direct";
            this.#onLinkModeChange?.("direct");
            if (this.#pendingRelayOps.size > 0) {
                this.#drainingRelay = previousRelay;
                this.#drainingTimer = setTimeout(() => {
                    this.#finishRelayDrain();
                }, RELAY_DRAIN_TIMEOUT_MS);
                this.#drainingTimer.unref?.();
            } else {
                previousRelay.close();
            }
            this.#handleMessage(first, direct, "direct");
            void this.#pump(direct, "direct");
        } catch (error) {
            this.#onDirectError?.(
                error instanceof Error ? error : new Error(String(error)),
            );
            direct?.close();
        } finally {
            clearTimeout(timer);
        }
    }

    async #pump(
        stream: TerminalAttachment,
        sourceMode: TuiDirectLinkMode,
    ): Promise<void> {
        while (
            !this.#closed &&
            (this.#active === stream || this.#drainingRelay === stream)
        ) {
            let message: TerminalStreamMessage;
            try {
                message = await stream.next();
            } catch (error) {
                message = {
                    error: error instanceof Error ? error : new Error(String(error)),
                    kind: "closed",
                };
            }
            if (this.#closed) return;
            if (this.#drainingRelay === stream) {
                if (message.kind === "closed") {
                    this.#finishRelayDrain();
                    return;
                }
                if (
                    (message.kind === "inputAccepted" ||
                        message.kind === "resized" ||
                        message.kind === "controlChanged") &&
                    this.#pendingRelayOps.delete(message.clientSeq)
                ) {
                    if (message.kind === "controlChanged") {
                        this.#takeover = message.humanControl;
                    }
                    this.#emit(message);
                    if (this.#pendingRelayOps.size === 0) {
                        this.#finishRelayDrain();
                        return;
                    }
                }
                continue;
            }
            if (this.#active !== stream) return;
            if (message.kind === "closed") {
                if (
                    sourceMode === "direct" &&
                    !this.#exited &&
                    (message.error !== undefined ||
                        message.session === undefined ||
                        message.session.state === "running")
                ) {
                    await this.#fallbackToRelay(stream);
                    return;
                }
                this.#closed = true;
                this.#emit(message);
                return;
            }
            this.#handleMessage(message, stream, sourceMode);
        }
    }

    #handleMessage(
        message: TerminalStreamMessage,
        stream: TerminalAttachment,
        sourceMode: TuiDirectLinkMode,
    ): void {
        if (this.#closed || this.#active !== stream) return;
        if (message.kind === "seed") {
            const alreadySeeded = this.#seeded;
            this.#seeded = true;
            if (
                message.snapshot !== undefined &&
                message.snapshot.seq > this.#highestSeq
            ) {
                this.#highestSeq = message.snapshot.seq;
            }
            // Suppress redundant seed during silent mid-session upgrade/fallback.
            if (alreadySeeded) return;
            this.#emit(message);
            return;
        }
        if (message.kind === "output") {
            if (message.frame.seq <= this.#highestSeq) return;
            this.#highestSeq = message.frame.seq;
            this.#emit(message);
            return;
        }
        if (message.kind === "controlChanged") {
            if (sourceMode === "relay") {
                this.#pendingRelayOps.delete(message.clientSeq);
            }
            if (
                message.snapshot !== undefined &&
                message.snapshot.seq > this.#highestSeq
            ) {
                this.#highestSeq = message.snapshot.seq;
            }
            this.#takeover = message.humanControl;
            this.#emit(message);
            return;
        }
        if (
            sourceMode === "relay" &&
            (message.kind === "inputAccepted" || message.kind === "resized")
        ) {
            this.#pendingRelayOps.delete(message.clientSeq);
        }
        if (message.kind === "exit") {
            this.#exited = true;
            this.#emit(message);
            return;
        }
        this.#emit(message);
    }

    async #fallbackToRelay(failedDirect: TerminalAttachment): Promise<void> {
        failedDirect.close();
        if (this.#closed || this.#exited) return;
        try {
            const relay = await this.#reattachRelay({
                ...this.#attachInput,
                fromSeq: this.#highestSeq,
                takeover: this.#takeover,
            });
            if (this.#closed || this.#exited) {
                relay.close();
                return;
            }
            this.#active = relay;
            this.#mode = "relay";
            this.#onLinkModeChange?.("relay");
            void this.#pump(relay, "relay");
        } catch (error) {
            this.#closed = true;
            this.#emit({
                error: error instanceof Error ? error : new Error(String(error)),
                kind: "closed",
            });
        }
    }

    #emit(message: TerminalStreamMessage): void {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) {
            waiter(message);
            return;
        }
        this.#queue.push(message);
    }

    #finishRelayDrain(): void {
        if (this.#drainingTimer !== undefined) {
            clearTimeout(this.#drainingTimer);
            this.#drainingTimer = undefined;
        }
        const draining = this.#drainingRelay;
        this.#drainingRelay = undefined;
        this.#pendingRelayOps.clear();
        draining?.close();
    }
}
const RELAY_DRAIN_TIMEOUT_MS = 5_000;
