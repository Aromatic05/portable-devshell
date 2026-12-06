import type {
    TerminalAttachInput,
    TerminalAttachment,
    TerminalSessionDescriptor,
    TerminalStreamCommandIdentity,
    TerminalStreamMessage,
    TerminalVersionedIdentity,
} from "@portable-devshell/shared";

import type { TuiControlTerminalClient } from "./Pty.js";

export type TuiDirectLinkMode = "relay" | "direct";

export interface TuiDirectDialInput extends TerminalAttachInput {
    readonly signal: AbortSignal;
}

export interface TuiDirectDialResult {
    readonly attachment: TerminalAttachment;
    readonly linkMode: TuiDirectLinkMode;
}

export type TuiDirectDialer = (
    input: TuiDirectDialInput,
) => Promise<TerminalAttachment | TuiDirectDialResult>;

export interface TuiDirectTerminalClientOptions {
    readonly connectTimeoutMs?: number;
    readonly dialDirect: TuiDirectDialer;
    readonly onDirectError?: (error: Error) => void;
    readonly onLinkModeChange?: (mode: TuiDirectLinkMode) => void;
    readonly relay: TuiControlTerminalClient;
}

const DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 5_000;
const RELAY_DRAIN_TIMEOUT_MS = 5_000;
const CONTROL_HANDOFF_TIMEOUT_MS = 4_000;
const HANDOFF_CONTROL_CLIENT_SEQ = 0x7fff_fff0;
const HANDOFF_RESIZE_CLIENT_SEQ = 0x7fff_fff1;

/**
 * Wraps a Control-relayed terminal client with Make-Before-Break direct Worker
 * PTY offload. Uses exclusive terminal sequence numbers (`fromSeq`), explicit
 * Relay ACK drain + Direct control-lease handoff, size/version reconciliation,
 * and snapshot-preserving fallback to Control.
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
    readonly #pendingRelayOps = new Set<number>();
    readonly #relayDrainWaiters = new Set<() => void>();

    #active: TerminalAttachment;
    #transitionPromise?: Promise<void>;
    #mode: TuiDirectLinkMode = "relay";
    #highestSeq: number;
    #latestVersion = 1;
    #desiredCols?: number;
    #desiredRows?: number;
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
        if (this.#transitionPromise !== undefined) {
            await this.#transitionPromise;
        }
        if (this.#closed) return;
        await this.#active.ack(identity, throughSeq);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#dialAbort.abort();
        this.#notifyRelayDrainWaiters();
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
        if (this.#transitionPromise !== undefined) {
            await this.#transitionPromise;
        }
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#active.sendControl === undefined) {
            throw new Error("Terminal control toggle is unavailable.");
        }
        const trackedRelayOp = this.#mode === "relay";
        if (trackedRelayOp) {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        try {
            await this.#active.sendControl(takeover, {
                ...command,
                version: Math.max(command.version, this.#latestVersion),
            });
        } catch (error) {
            if (trackedRelayOp) {
                this.#pendingRelayOps.delete(command.clientSeq);
                this.#notifyRelayDrainWaiters();
            }
            throw error;
        }
        this.#takeover = takeover;
    }

    async sendInput(
        data: string,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        if (this.#transitionPromise !== undefined) {
            await this.#transitionPromise;
        }
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        const trackedRelayOp = this.#mode === "relay";
        if (trackedRelayOp) {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        try {
            await this.#active.sendInput(data, {
                ...command,
                version: Math.max(command.version, this.#latestVersion),
            });
        } catch (error) {
            if (trackedRelayOp) {
                this.#pendingRelayOps.delete(command.clientSeq);
                this.#notifyRelayDrainWaiters();
            }
            throw error;
        }
    }

    async sendResize(
        cols: number,
        rows: number,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        if (this.#transitionPromise !== undefined) {
            await this.#transitionPromise;
        }
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        this.#desiredCols = cols;
        this.#desiredRows = rows;
        const trackedRelayOp = this.#mode === "relay";
        if (trackedRelayOp) {
            this.#pendingRelayOps.add(command.clientSeq);
        }
        try {
            await this.#active.sendResize(cols, rows, {
                ...command,
                version: Math.max(command.version, this.#latestVersion),
            });
        } catch (error) {
            if (trackedRelayOp) {
                this.#pendingRelayOps.delete(command.clientSeq);
                this.#notifyRelayDrainWaiters();
            }
            throw error;
        }
    }

    async #waitForRelayDrain(): Promise<void> {
        if (this.#pendingRelayOps.size === 0 || this.#closed) return;
        await new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.#relayDrainWaiters.delete(done);
                resolve();
            };
            const timer = setTimeout(done, RELAY_DRAIN_TIMEOUT_MS);
            timer.unref?.();
            this.#relayDrainWaiters.add(done);
        });
    }

    #notifyRelayDrainWaiters(): void {
        if (this.#pendingRelayOps.size > 0 && !this.#closed) return;
        for (const waiter of [...this.#relayDrainWaiters]) {
            waiter();
        }
    }

    async #tryUpgradeDirect(): Promise<void> {
        const timer = setTimeout(() => {
            this.#dialAbort.abort();
        }, this.#connectTimeoutMs);
        timer.unref?.();

        let direct: TerminalAttachment | undefined;
        try {
            const dialedTakeover = this.#takeover;
            const dialed = normalizeDialResult(
                await this.#dialDirect({
                    ...this.#attachInput,
                    fromSeq: this.#highestSeq,
                    signal: this.#dialAbort.signal,
                    takeover: dialedTakeover,
                }),
            );
            direct = dialed.attachment;
            const promotedMode = dialed.linkMode;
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

            // Gate 1: Drain in-flight Relay ACKs while Relay is still active so no
            // pending input/resize ACK is lost and Relay does not race with Direct control.
            await this.#waitForRelayDrain();
            if (this.#closed || this.#exited) {
                direct.close();
                return;
            }

            // Gate 2: Pause new client operations during the atomic handoff window.
            let resolveTransition!: () => void;
            this.#transitionPromise = new Promise<void>((resolve) => {
                resolveTransition = resolve;
            });

            try {
                const previousRelay = this.#active;
                // Mark Relay retired before closing so its pump exits silently without closing TUI.
                this.#active = direct;
                previousRelay.close();

                const bufferedDirectMessages: TerminalStreamMessage[] = [first];

                // Gate 3: If takeover=true and Direct supports explicit control handoff,
                // deterministically acquire the Process Host control lease and reconcile
                // terminal size & version before promoting Direct. Conversely, if Direct
                // was dialed with takeover=true while Relay later released human control,
                // explicitly release control on Direct before promoting it.
                if (this.#takeover && direct.sendControl !== undefined) {
                    const handoffOk = await this.#completeDirectControlHandoff(
                        direct,
                        bufferedDirectMessages,
                    );
                    if (!handoffOk) {
                        direct.close();
                        if (!this.#closed && !this.#exited) {
                            await this.#reattachRelayAfterAbortedUpgrade();
                        }
                        return;
                    }
                } else if (
                    dialedTakeover &&
                    !this.#takeover &&
                    direct.sendControl !== undefined
                ) {
                    try {
                        await direct.sendControl(false, {
                            clientSeq: HANDOFF_CONTROL_CLIENT_SEQ,
                            generation: this.#attachInput.generation,
                            terminalId: this.#attachInput.terminalId,
                            version: this.#latestVersion,
                        });
                    } catch (error) {
                        this.#onDirectError?.(
                            error instanceof Error ? error : new Error(String(error)),
                        );
                        direct.close();
                        if (!this.#closed && !this.#exited) {
                            await this.#reattachRelayAfterAbortedUpgrade();
                        }
                        return;
                    }
                }

                this.#mode = promotedMode;
                this.#onLinkModeChange?.(promotedMode);
                for (const msg of bufferedDirectMessages) {
                    this.#handleMessage(msg, direct, promotedMode);
                }
                void this.#pump(direct, promotedMode, true);
            } finally {
                this.#transitionPromise = undefined;
                resolveTransition();
            }
        } catch (error) {
            this.#onDirectError?.(
                error instanceof Error ? error : new Error(String(error)),
            );
            direct?.close();
        } finally {
            clearTimeout(timer);
        }
    }

    async #completeDirectControlHandoff(
        direct: TerminalAttachment,
        buffered: TerminalStreamMessage[],
    ): Promise<boolean> {
        try {
            await direct.sendControl!(true, {
                clientSeq: HANDOFF_CONTROL_CLIENT_SEQ,
                generation: this.#attachInput.generation,
                terminalId: this.#attachInput.terminalId,
                version: this.#latestVersion,
            });
            const deadline = Date.now() + CONTROL_HANDOFF_TIMEOUT_MS;
            let acquiredSession: TerminalSessionDescriptor | undefined;
            while (!this.#closed && !this.#exited) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    this.#onDirectError?.(
                        new Error("Direct control handoff timed out."),
                    );
                    return false;
                }
                const msg = await nextWithTimeout(direct, remaining);
                if (msg === undefined || msg.kind === "closed") {
                    this.#onDirectError?.(
                        msg?.kind === "closed" && msg.error !== undefined
                            ? msg.error
                            : new Error("Direct stream closed during control handoff."),
                    );
                    return false;
                }
                if (
                    msg.kind === "controlChanged" &&
                    msg.clientSeq === HANDOFF_CONTROL_CLIENT_SEQ
                ) {
                    if (msg.error !== undefined || !msg.humanControl) {
                        this.#onDirectError?.(
                            new Error(
                                msg.error ??
                                    "Direct control lease acquisition was rejected.",
                            ),
                        );
                        return false;
                    }
                    acquiredSession = msg.session;
                    this.#latestVersion = Math.max(
                        this.#latestVersion,
                        msg.session.version,
                    );
                    buffered.push({ ...msg, clientSeq: 0 });
                    break;
                }
                if (msg.kind === "controlChanged" && msg.clientSeq === 0) {
                    // Ignore transient unsolicited humanControl=false from Relay release during handoff.
                    continue;
                }
                buffered.push(msg);
            }
            if (acquiredSession === undefined) return false;

            // P1-02: If Process Host reverted terminal dimensions on Relay release,
            // re-apply the TUI's current size and sync the incremented version before
            // exposing Direct to subsequent client writes.
            if (
                this.#desiredCols !== undefined &&
                this.#desiredRows !== undefined &&
                (acquiredSession.cols !== this.#desiredCols ||
                    acquiredSession.rows !== this.#desiredRows)
            ) {
                await direct.sendResize(this.#desiredCols, this.#desiredRows, {
                    clientSeq: HANDOFF_RESIZE_CLIENT_SEQ,
                    generation: acquiredSession.generation,
                    terminalId: acquiredSession.terminalId,
                    version: acquiredSession.version,
                });
                const resizeDeadline = Date.now() + CONTROL_HANDOFF_TIMEOUT_MS;
                while (!this.#closed && !this.#exited) {
                    const remaining = resizeDeadline - Date.now();
                    if (remaining <= 0) {
                        this.#onDirectError?.(
                            new Error("Direct handoff resize timed out."),
                        );
                        return false;
                    }
                    const msg = await nextWithTimeout(direct, remaining);
                    if (msg === undefined || msg.kind === "closed") {
                        return false;
                    }
                    if (
                        msg.kind === "resized" &&
                        msg.clientSeq === HANDOFF_RESIZE_CLIENT_SEQ
                    ) {
                        this.#latestVersion = Math.max(
                            this.#latestVersion,
                            msg.identity.version,
                        );
                        buffered.push({
                            clientSeq: 0,
                            humanControl: true,
                            kind: "controlChanged",
                            session: {
                                ...acquiredSession,
                                cols: this.#desiredCols,
                                rows: this.#desiredRows,
                                version: msg.identity.version,
                            },
                        });
                        break;
                    }
                    buffered.push(msg);
                }
            }
            return true;
        } catch (error) {
            this.#onDirectError?.(
                error instanceof Error ? error : new Error(String(error)),
            );
            return false;
        }
    }

    async #reattachRelayAfterAbortedUpgrade(): Promise<void> {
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

    async #pump(
        stream: TerminalAttachment,
        sourceMode: TuiDirectLinkMode,
        canFallbackToRelay = sourceMode === "direct",
    ): Promise<void> {
        while (!this.#closed && this.#active === stream) {
            let message: TerminalStreamMessage;
            try {
                message = await stream.next();
            } catch (error) {
                message = {
                    error: error instanceof Error ? error : new Error(String(error)),
                    kind: "closed",
                };
            }
            if (this.#closed || this.#active !== stream) return;
            if (message.kind === "closed") {
                if (
                    canFallbackToRelay &&
                    !this.#exited &&
                    (message.error !== undefined ||
                        message.session === undefined ||
                        message.session.state === "running")
                ) {
                    await this.#fallbackToRelay(stream);
                    return;
                }
                this.#closed = true;
                this.#notifyRelayDrainWaiters();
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
            this.#latestVersion = Math.max(
                this.#latestVersion,
                message.session.version,
            );
            const hasNewerSnapshot =
                message.snapshot !== undefined &&
                message.snapshot.seq > this.#highestSeq;
            if (hasNewerSnapshot) {
                this.#highestSeq = message.snapshot!.seq;
            }
            if (alreadySeeded) {
                // P1-03: Never drop a seed carrying a newer screen snapshot
                // (e.g. during fallback to Relay takeover or mid-session resync).
                // Deliver it as a non-intrusive controlChanged state + snapshot sync.
                if (hasNewerSnapshot) {
                    this.#emit({
                        clientSeq: 0,
                        humanControl: this.#takeover,
                        kind: "controlChanged",
                        session: message.session,
                        snapshot: message.snapshot,
                    });
                }
                return;
            }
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
            this.#latestVersion = Math.max(
                this.#latestVersion,
                message.session.version,
            );
            if (sourceMode === "relay") {
                this.#pendingRelayOps.delete(message.clientSeq);
                this.#notifyRelayDrainWaiters();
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
        if (message.kind === "inputAccepted" || message.kind === "resized") {
            this.#latestVersion = Math.max(
                this.#latestVersion,
                message.identity.version,
            );
            if (sourceMode === "relay") {
                this.#pendingRelayOps.delete(message.clientSeq);
                this.#notifyRelayDrainWaiters();
            }
            this.#emit(message);
            return;
        }
        if (message.kind === "exit") {
            this.#exited = true;
            this.#emit(message);
            return;
        }
        this.#emit(message);
    }

    async #fallbackToRelay(failedDirect: TerminalAttachment): Promise<void> {
        let resolveFallback!: () => void;
        this.#transitionPromise = new Promise<void>((resolve) => {
            resolveFallback = resolve;
        });
        try {
            failedDirect.close();
            if (this.#closed || this.#exited) return;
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
        } finally {
            this.#transitionPromise = undefined;
            resolveFallback();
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
}

function normalizeDialResult(
    result: TerminalAttachment | TuiDirectDialResult,
): TuiDirectDialResult {
    return "attachment" in result
        ? result
        : { attachment: result, linkMode: "direct" };
}

async function nextWithTimeout(
    stream: TerminalAttachment,
    timeoutMs: number,
): Promise<TerminalStreamMessage | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            stream.next(),
            new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
