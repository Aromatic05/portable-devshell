import {
    STREAM_GAP_CODE,
    type TerminalAttachment,
    type TerminalSessionDescriptor,
    type TerminalStreamMessage,
    type TerminalTransport,
} from "@portable-devshell/shared";

type TerminalExitEvent = Extract<
    TerminalStreamMessage,
    { kind: "exit" }
>["event"];

const OPERATION_ACK_TIMEOUT_MS = 30_000;
const SEED_TIMEOUT_MS = 30_000;
const MAX_GAP_RECONNECTS = 5;
const GAP_WINDOW_MS = 2_000;
const MAX_TRANSIENT_RECONNECTS = 3;
const RECONNECT_BASE_DELAY_MS = 500;
const STABLE_CONNECTION_MS = 5_000;

export type WebTerminalMode = "observe" | "control";

export type WebTerminalStatus =
    | "connecting"
    | "connected"
    | "exited"
    | "closed"
    | "error";

export interface WebTerminalConnectionState {
    readonly error?: string;
    readonly exit?: TerminalExitEvent;
    readonly mode: WebTerminalMode;
    readonly session?: TerminalSessionDescriptor;
    readonly status: WebTerminalStatus;
}

interface PendingOperation {
    reject(error: Error): void;
    resolve(): void;
    timer: ReturnType<typeof setTimeout>;
}

export interface WebTerminalConnectionOptions {
    cols: number;
    mode: WebTerminalMode;
    onData(data: string): void;
    onReset?(): void;
    onStateChange(state: WebTerminalConnectionState): void;
    operationAckTimeoutMs?: number;
    rows: number;
    session?: TerminalSessionDescriptor;
    transport: TerminalTransport;
    workspace?: string;
}

export class WebTerminalConnection {
    readonly #onData: (data: string) => void;
    readonly #onReset?: () => void;
    readonly #onStateChange: (state: WebTerminalConnectionState) => void;
    readonly #operationAckTimeoutMs: number;
    readonly #pending = new Map<number, PendingOperation>();
    readonly #transport: TerminalTransport;
    readonly #workspace?: string;
    #clientSeq = 0;
    #closed = false;
    #cols: number;
    #gapCount = 0;
    #gapWindowStart = Date.now();
    #reconnectAttempts = 0;
    #cancelBackoff?: () => void;
    #cancelSeed?: () => void;
    #lastPipeWasCr = false;
    #mode: WebTerminalMode;
    #operationTail: Promise<void> = Promise.resolve();
    #ready: Promise<void>;
    #rows: number;
    #session?: TerminalSessionDescriptor;
    #state: WebTerminalConnectionState;
    #stream?: TerminalAttachment;

    constructor(options: WebTerminalConnectionOptions) {
        this.#cols = Math.max(2, Math.floor(options.cols));
        this.#rows = Math.max(2, Math.floor(options.rows));
        this.#onData = options.onData;
        this.#onReset = options.onReset;
        this.#onStateChange = options.onStateChange;
        this.#operationAckTimeoutMs =
            options.operationAckTimeoutMs ?? OPERATION_ACK_TIMEOUT_MS;
        this.#transport = options.transport;
        this.#workspace = options.workspace;
        this.#session = options.session;
        this.#mode =
            options.session?.pty === false ? "observe" : options.mode;
        this.#state = {
            mode: this.#mode,
            ...(this.#session === undefined ? {} : { session: this.#session }),
            status: "connecting",
        };
        this.#ready = this.#connect().catch((error: unknown) => {
            if (!this.#closed) {
                this.#fail(asError(error), false);
            }
        });
    }

    get state(): WebTerminalConnectionState {
        return this.#state;
    }

    write(data: string): void {
        if (
            this.#closed ||
            this.#mode !== "control" ||
            this.#session?.pty === false ||
            this.#state.status === "exited"
        ) {
            return;
        }
        this.#enqueueOperation("input", { data });
    }

    resize(cols: number, rows: number): void {
        const nextCols = Math.max(2, Math.floor(cols));
        const nextRows = Math.max(2, Math.floor(rows));
        if (nextCols === this.#cols && nextRows === this.#rows) return;
        this.#cols = nextCols;
        this.#rows = nextRows;
        if (
            this.#closed ||
            this.#mode !== "control" ||
            this.#session?.pty === false ||
            this.#state.status !== "connected"
        ) {
            return;
        }
        this.#enqueueOperation("resize", { cols: nextCols, rows: nextRows });
    }

    async setControl(takeover: boolean): Promise<void> {
        await this.#ready;
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#session?.pty === false) {
            throw new Error("Pipe tasks are read-only.");
        }
        const desiredMode: WebTerminalMode = takeover ? "control" : "observe";
        if (this.#mode === desiredMode) return;
        const stream = this.#stream;
        const identity = this.#session;
        if (
            stream === undefined ||
            identity === undefined ||
            stream.sendControl === undefined
        ) {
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
            this.#mode = desiredMode;
            this.#publish({
                ...this.#state,
                error: undefined,
                mode: this.#mode,
                ...(this.#session === undefined
                    ? {}
                    : { session: this.#session }),
            });
            if (takeover) {
                this.#enqueueOperation("resize", {
                    cols: this.#cols,
                    rows: this.#rows,
                });
            }
        } catch (error) {
            this.#settlePending(clientSeq, asError(error));
            throw error;
        }
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#cancelBackoff?.();
        this.#cancelSeed?.();
        this.#stream?.close();
        this.#stream = undefined;
        this.#rejectPending(new Error("Terminal attachment was detached."));
        this.#publish({
            ...this.#state,
            status: "closed",
        });
    }

    async #connect(): Promise<void> {
        let identity = this.#session;
        if (identity !== undefined) {
            const listed = await this.#transport.list();
            if (this.#closed) return;
            const live = listed.find(
                (candidate) =>
                    candidate.terminalId === identity!.terminalId &&
                    candidate.state === "running",
            );
            if (live === undefined) {
                throw new Error("Selected terminal session is no longer running.");
            }
            identity = live;
            this.#session = identity;
            if (identity.pty === false) {
                this.#mode = "observe";
            }
        } else {
            if (this.#workspace === undefined || this.#workspace.length === 0) {
                throw new Error("Workspace directory is unavailable for this instance.");
            }
            identity = await this.#transport.open({
                cols: this.#cols,
                rows: this.#rows,
                workspace: this.#workspace,
            });
            if (this.#closed) return;
            this.#session = identity;
            this.#mode = "control";
        }
        await this.#attachStream(identity, false);
    }

    async #attachStream(
        identity: TerminalSessionDescriptor,
        isReconnect: boolean,
    ): Promise<void> {
        const fromSeq = 0;
        const stream = await this.#transport.attach({
            fromSeq,
            generation: identity.generation,
            ...(this.#mode === "control" && identity.pty !== false
                ? { takeover: true }
                : {}),
            terminalId: identity.terminalId,
        });
        if (this.#closed) {
            stream.close();
            return;
        }
        // Own the pending attachment without exposing it to input before the seed.
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Terminal stream seed timeout.")), SEED_TIMEOUT_MS);
            this.#cancelSeed = () => {
                reject(new Error("Terminal attachment was detached."));
                stream.close();
            };
        });
        let seed: TerminalStreamMessage;
        try {
            seed = await Promise.race([stream.next(), deadline]);
        } catch (error) {
            if (this.#closed) return;
            stream.close();
            throw error;
        } finally {
            clearTimeout(timer!);
            this.#cancelSeed = undefined;
        }
        if (this.#closed) return;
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
        this.#session = acknowledged;
        if (acknowledged.pty === false) {
            this.#mode = "observe";
        }
        if (isReconnect) {
            this.#onReset?.();
        }
        if (seed.snapshot !== undefined && seed.snapshot.data.length > 0) {
            this.#onData(this.#formatOutput(acknowledged, seed.snapshot.data));
        }
        this.#stream = stream;
        this.#publish({
            error: undefined,
            mode: this.#mode,
            session: acknowledged,
            status: "connected",
        });
        void this.#consume(stream).catch((error: unknown) => {
            if (!this.#closed) {
                this.#fail(asError(error), this.#pending.size > 0);
            }
        });
    }

    #enqueueOperation(
        operation: "input" | "resize",
        payload: { data: string } | { cols: number; rows: number },
    ): void {
        this.#operationTail = this.#operationTail
            .then(async () => {
                await this.#ready;
                if (this.#closed || this.#state.status !== "connected") return;
                const stream = this.#stream;
                const identity = this.#session;
                if (stream === undefined || identity === undefined) return;
                const clientSeq = ++this.#clientSeq;
                const command = {
                    clientSeq,
                    generation: identity.generation,
                    terminalId: identity.terminalId,
                    version: identity.version,
                };
                const acknowledged = this.#createPending(
                    clientSeq,
                    `Terminal ${operation} timed out before acknowledgement.`,
                );
                try {
                    if (operation === "input") {
                        await stream.sendInput(
                            (payload as { data: string }).data,
                            command,
                        );
                    } else {
                        const dims = payload as { cols: number; rows: number };
                        await stream.sendResize(dims.cols, dims.rows, command);
                    }
                    await acknowledged;
                } catch (error) {
                    this.#settlePending(clientSeq, asError(error));
                    throw error;
                }
            })
            .catch((error: unknown) => {
                if (!this.#closed && this.#state.status === "connected") {
                    this.#fail(asError(error), true);
                }
            });
    }

    async #consume(stream: TerminalAttachment): Promise<void> {
        const connectedAt = Date.now();
        while (!this.#closed && this.#stream === stream) {
            const next = await stream.next();
            if (this.#closed || this.#stream !== stream) return;
            if (next.kind === "closed") {
                if (next.session !== undefined) {
                    this.#session = next.session;
                }
                this.#stream = undefined;
                if (
                    next.error !== undefined &&
                    isStreamGapError(next.error) &&
                    this.#pending.size === 0
                ) {
                    const identity = this.#session;
                    if (
                        identity !== undefined &&
                        identity.state === "running" &&
                        this.#allowGapReconnect()
                    ) {
                        await this.#attachStream(identity, true);
                        return;
                    }
                }
                if (
                    next.error !== undefined && this.#pending.size === 0 &&
                    this.#session?.state === "running" && isTransientDisconnectError(next.error)
                ) {
                    // A seed alone does not mean a flapping connection has recovered.
                    if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) this.#reconnectAttempts = 0;
                    await this.#reconnect(this.#session, next.error);
                    return;
                }
                if (next.error !== undefined) throw next.error;
                if (this.#state.status !== "exited") {
                    this.#publish({
                        ...this.#state,
                        ...(this.#session === undefined
                            ? {}
                            : { session: this.#session }),
                        status: "closed",
                    });
                }
                return;
            }
            if (next.kind === "output") {
                const frame = next.frame;
                const identity = this.#requireSession();
                if (frame.seq <= identity.latestSeq) continue;
                if (frame.seq !== identity.latestSeq + 1) {
                    if (
                        this.#pending.size === 0 &&
                        this.#allowGapReconnect()
                    ) {
                        stream.close();
                        this.#stream = undefined;
                        await this.#attachStream(identity, true);
                        return;
                    }
                    throw new Error(
                        `Terminal output gap: expected ${identity.latestSeq + 1}, received ${frame.seq}.`,
                    );
                }
                const updated: TerminalSessionDescriptor = {
                    ...identity,
                    latestSeq: frame.seq,
                };
                this.#session = updated;
                this.#onData(this.#formatOutput(updated, frame.data));
                await stream.ack(updated, frame.seq);
                continue;
            }
            if (next.kind === "inputAccepted" || next.kind === "resized") {
                this.#acceptOperation(next);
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
                this.#session = updated;
                if (next.error !== undefined) {
                    this.#settlePending(next.clientSeq, new Error(next.error));
                    continue;
                }
                this.#mode = next.humanControl ? "control" : "observe";
                if (next.snapshot !== undefined && next.snapshot.data.length > 0) {
                    this.#onReset?.();
                    this.#onData(this.#formatOutput(updated, next.snapshot.data));
                }
                this.#publish({
                    ...this.#state,
                    error: undefined,
                    mode: this.#mode,
                    session: updated,
                });
                this.#settlePending(next.clientSeq);
                continue;
            }
            if (next.kind === "exit") {
                const identity = this.#requireSession();
                const exitedSession: TerminalSessionDescriptor = {
                    ...identity,
                    state: "exited",
                };
                this.#session = exitedSession;
                this.#onData(
                    `\r\n[Process exited with code ${next.event.exitCode}${
                        next.event.signal === undefined
                            ? ""
                            : ` (signal ${next.event.signal})`
                    }]\r\n`,
                );
                this.#publish({
                    error: undefined,
                    exit: next.event,
                    mode: "observe",
                    session: exitedSession,
                    status: "exited",
                });
            }
        }
    }

    #acceptOperation(
        event: Extract<
            TerminalStreamMessage,
            { kind: "inputAccepted" | "resized" }
        >,
    ): void {
        const identity = this.#requireSession();
        if (
            event.identity.terminalId !== identity.terminalId ||
            event.identity.generation !== identity.generation
        ) {
            throw new Error(
                "Terminal acknowledgement identity does not match the active session.",
            );
        }
        this.#session = { ...identity, version: event.identity.version };
        this.#settlePending(event.clientSeq);
    }

    #createPending(clientSeq: number, timeoutMessage: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(clientSeq);
                reject(new Error(timeoutMessage));
            }, this.#operationAckTimeoutMs);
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

    #rejectPending(error: Error): void {
        for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.#pending.clear();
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

    async #reconnect(identity: TerminalSessionDescriptor, failure: Error): Promise<void> {
        while (!this.#closed && this.#reconnectAttempts < MAX_TRANSIENT_RECONNECTS) {
            const delay = RECONNECT_BASE_DELAY_MS * 2 ** this.#reconnectAttempts++;
            this.#publish({ ...this.#state, error: undefined, status: "connecting" });
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, delay);
                this.#cancelBackoff = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.#cancelBackoff = undefined;
            if (this.#closed) return;
            try {
                await this.#attachStream(identity, true);
                return;
            } catch (error) {
                failure = asError(error);
                if (!isTransientDisconnectError(failure)) throw failure;
            }
        }
        throw failure;
    }

    #formatOutput(session: TerminalSessionDescriptor, data: string): string {
        if (session.pty !== false) return data;
        let result = "";
        for (let index = 0; index < data.length; index += 1) {
            const ch = data[index]!;
            if (ch === "\n" && !this.#lastPipeWasCr) {
                result += "\r\n";
            } else {
                result += ch;
            }
            this.#lastPipeWasCr = ch === "\r";
        }
        return result;
    }

    #requireSession(): TerminalSessionDescriptor {
        if (this.#session === undefined) {
            throw new Error("Terminal session identity is unavailable.");
        }
        return this.#session;
    }

    #fail(error: Error, resultUnknown: boolean): void {
        if (this.#closed || this.#state.status === "exited") return;
        this.#stream?.close();
        this.#stream = undefined;
        this.#rejectPending(error);
        const detail = `${error.message}${
            resultUnknown ? " (an in-flight operation result is unknown)" : ""
        }`;
        this.#onData(`\r\n[Terminal error: ${detail}]\r\n`);
        this.#publish({
            ...this.#state,
            error: detail,
            status: "error",
        });
    }

    #publish(next: WebTerminalConnectionState): void {
        this.#state = next;
        this.#onStateChange(next);
    }
}

function isStreamGapError(error: Error): boolean {
    return (
        "code" in error &&
        (error as { code?: unknown }).code === STREAM_GAP_CODE
    );
}

function isTransientDisconnectError(error: Error): boolean {
    if (isStreamGapError(error)) return false;
    const message = error.message.toLowerCase();
    if (
        message.includes("no longer running") ||
        message.includes("not found") ||
        message.includes("exited") ||
        message.includes("unauthorized") ||
        message.includes("forbidden") ||
        message.includes("invalid") ||
        message.includes("denied")
    ) {
        return false;
    }
    return (
        message.includes("disconnect") ||
        message.includes("network") ||
        message.includes("socket") ||
        message.includes("transport") ||
        message.includes("eof") ||
        message.includes("closed") ||
        message.includes("timeout") ||
        message.includes("reset") ||
        message.includes("aborted")
    );
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
