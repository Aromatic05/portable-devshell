import {
    type TerminalExitMessageEvent,
    type TerminalSessionDescriptor,
    type TerminalTransport,
    Errors,
    TerminalStreamController,
    isStreamGapError,
} from "@portable-devshell/shared";

const SEED_TIMEOUT_MS = 30_000;
const MAX_TRANSIENT_RECONNECTS = 3;
const RECONNECT_BASE_DELAY_MS = 500;
const STABLE_CONNECTION_MS = 5_000;

export type WebTerminalMode = "observe" | "control";
export type WebTerminalStatus = "connecting" | "connected" | "exited" | "closed" | "error";

export interface WebTerminalConnectionState {
    readonly error?: string;
    readonly exit?: TerminalExitMessageEvent;
    readonly mode: WebTerminalMode;
    readonly session?: TerminalSessionDescriptor;
    readonly status: WebTerminalStatus;
}

export interface WebTerminalConnectionOptions {
    cols: number;
    mode: WebTerminalMode;
    onData(data: string): void;
    onReset?(): void;
    onStateChange(state: WebTerminalConnectionState): void;
    operationAckTimeoutMs?: number;
    rows: number;
    terminalId?: string;
    transport: TerminalTransport;
    workspace?: string;
}

export class WebTerminalConnection {
    readonly #controller: TerminalStreamController;
    readonly #onData: (data: string) => void;
    readonly #onReset?: () => void;
    readonly #onStateChange: (state: WebTerminalConnectionState) => void;
    readonly #transport: TerminalTransport;
    readonly #workspace?: string;
    #cancelBackoff?: () => void;
    #closed = false;
    #cols: number;
    #mode: WebTerminalMode;
    #ready: Promise<void>;
    #reconnectAttempts = 0;
    #rows: number;
    #session?: TerminalSessionDescriptor;
    #state: WebTerminalConnectionState;

    constructor(options: WebTerminalConnectionOptions) {
        this.#cols = Math.max(2, Math.floor(options.cols));
        this.#rows = Math.max(2, Math.floor(options.rows));
        this.#onData = options.onData;
        this.#onReset = options.onReset;
        this.#onStateChange = options.onStateChange;
        this.#transport = options.transport;
        this.#workspace = options.workspace;
        this.#mode = options.mode;
        this.#state = { mode: this.#mode, status: "connecting" };
        this.#controller = new TerminalStreamController({
            attach: (input) => this.#transport.attach(input),
            isClosed: () => this.#closed,
            onCleanClose: (session) => {
                if (this.#state.status !== "exited") {
                    this.#publish({
                        ...this.#state,
                        ...(session === undefined ? {} : { session }),
                        status: "closed",
                    });
                }
            },
            onControlChanged: (updated, event) => {
                this.#mode = event.humanControl ? "control" : "observe";
                if (event.snapshot !== undefined && event.snapshot.data.length > 0) {
                    this.#onReset?.();
                    this.#onData(this.#controller.formatOutput(updated, event.snapshot.data));
                }
                this.#publish({
                    ...this.#state,
                    error: undefined,
                    mode: this.#mode,
                    session: updated,
                });
            },
            onExit: (exitedSession, event) => {
                this.#onData(
                    `\r\n[Process exited with code ${event.exitCode}${
                        event.signal === undefined ? "" : ` (signal ${event.signal})`
                    }]\r\n`,
                );
                this.#publish({
                    error: undefined,
                    exit: event,
                    mode: "observe",
                    session: exitedSession,
                    status: "exited",
                });
            },
            onFailure: (error, resultUnknown) => this.#fail(error, resultUnknown),
            onOutput: (_session, data) => this.#onData(data),
            onSeed: (acknowledged, snapshot, isReconnect) => {
                if (acknowledged.pty === false) this.#mode = "observe";
                if (isReconnect) this.#onReset?.();
                if (snapshot !== undefined && snapshot.data.length > 0) {
                    this.#onData(this.#controller.formatOutput(acknowledged, snapshot.data));
                }
                this.#publish({
                    error: undefined,
                    mode: this.#mode,
                    session: acknowledged,
                    status: "connected",
                });
            },
            onTransientDisconnect: async (identity, error, connectedAt) => {
                if (!isTransientDisconnectError(error)) return false;
                // A seed alone does not mean a flapping connection has recovered.
                if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) this.#reconnectAttempts = 0;
                await this.#reconnect(identity, error);
                return true;
            },
            ...(options.operationAckTimeoutMs === undefined
                ? {}
                : { operationAckTimeoutMs: options.operationAckTimeoutMs }),
            readSession: () => this.#session,
            seedTimeoutMs: SEED_TIMEOUT_MS,
            shouldTakeover: (identity) => this.#mode === "control" && identity.pty !== false,
            writeSession: (session) => {
                this.#session = session;
            },
        });
        this.#ready = this.#connect(options.terminalId).catch((error: unknown) => {
            if (!this.#closed) this.#fail(Errors.toError(error), false);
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
        this.#enqueue("input", { data });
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
        this.#enqueue("resize", { cols: nextCols, rows: nextRows });
    }

    async setControl(takeover: boolean): Promise<void> {
        await this.#ready;
        if (this.#closed) throw new Error("Terminal attachment is closed.");
        if (this.#session?.pty === false) throw new Error("Pipe tasks are read-only.");
        const desiredMode: WebTerminalMode = takeover ? "control" : "observe";
        if (this.#mode === desiredMode) return;
        await this.#controller.sendControl(takeover);
        this.#mode = desiredMode;
        this.#publish({
            ...this.#state,
            error: undefined,
            mode: this.#mode,
            ...(this.#session === undefined ? {} : { session: this.#session }),
        });
        if (takeover) {
            this.#enqueue("resize", { cols: this.#cols, rows: this.#rows });
        }
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#cancelBackoff?.();
        this.#controller.close();
        this.#publish({ ...this.#state, status: "closed" });
    }

    async #connect(terminalId?: string): Promise<void> {
        let identity: TerminalSessionDescriptor;
        if (terminalId !== undefined) {
            const listed = await this.#transport.list();
            if (this.#closed) return;
            const live = listed.find(
                (candidate) => candidate.terminalId === terminalId && candidate.state === "running",
            );
            if (live === undefined) {
                throw new Error("Selected terminal session is no longer running.");
            }
            identity = live;
            if (identity.pty === false) this.#mode = "observe";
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
            this.#mode = "control";
        }
        this.#session = identity;
        await this.#controller.attachStream(identity, false);
    }

    #enqueue(
        operation: "input" | "resize",
        payload: { data: string } | { cols: number; rows: number },
    ): void {
        this.#controller.enqueueOperation(operation, payload, {
            beforeSend: async () => {
                await this.#ready;
                return (
                    !this.#closed && this.#state.status === "connected" && this.#mode === "control"
                );
            },
            onError: (error) => {
                if (!this.#closed && this.#state.status === "connected") {
                    this.#fail(error, true);
                }
            },
        });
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
                await this.#controller.attachStream(identity, true);
                return;
            } catch (error) {
                failure = Errors.toError(error);
                if (!isTransientDisconnectError(failure)) throw failure;
            }
        }
        throw failure;
    }

    #fail(error: Error, resultUnknown: boolean): void {
        if (this.#closed || this.#state.status === "exited") return;
        this.#controller.close(error);
        const detail = `${error.message}${
            resultUnknown ? " (an in-flight operation result is unknown)" : ""
        }`;
        this.#onData(`\r\n[Terminal error: ${detail}]\r\n`);
        this.#publish({
            ...this.#state,
            error: detail,
            session: this.#session,
            status: "error",
        });
    }

    #publish(next: WebTerminalConnectionState): void {
        this.#state = next;
        this.#onStateChange(next);
    }
}

const PERMANENT_ERROR_TOKENS = [
    "no longer running",
    "not found",
    "exited",
    "unauthorized",
    "forbidden",
    "invalid",
    "denied",
];
const TRANSIENT_ERROR_TOKENS = [
    "disconnect",
    "network",
    "socket",
    "transport",
    "eof",
    "closed",
    "timeout",
    "reset",
    "aborted",
];

function isTransientDisconnectError(error: Error): boolean {
    if (isStreamGapError(error)) return false;
    const message = error.message.toLowerCase();
    return (
        !PERMANENT_ERROR_TOKENS.some((token) => message.includes(token)) &&
        TRANSIENT_ERROR_TOKENS.some((token) => message.includes(token))
    );
}
