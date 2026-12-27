import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type ReplayCursor,
    type WsClientKind,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";

import { compactObj, type ConnectionState } from "../state/Types.js";
export { compactObj, type ConnectionState };

export const WS_READY_STATE_CONNECTING = 0;
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSING = 2;
export const WS_READY_STATE_CLOSED = 3;

export const DEFAULT_BACKOFF_BASE_MS = 400;
export const DEFAULT_BACKOFF_MAX_MS = 15_000;
export const DEFAULT_HEALTHY_RESET_MS = 10_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export interface WebSocketLike {
    readonly readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
}
export type WebSocketFactory = (url: string) => WebSocketLike;
export interface ActiveThreadSubscription {
    threadId: string;
    cursor?: ReplayCursor;
}
export interface SendCommandOptions {
    timeoutMs?: number;
}

export interface HarnessTransportLike {
    getState(): ConnectionState;
    getLastError(): string | undefined;
    getAttempt(): number;
    connect(): void;
    disconnect(code?: number, reason?: string): void;
    probe(): Promise<boolean>;
    resubscribeShell(cursor?: ReplayCursor): boolean;
    subscribeThread(threadId: string, cursor?: ReplayCursor): boolean;
    unsubscribeThread(threadId: string): boolean;
    sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue>;
}

export class HarnessCommandError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly requestId: string,
        readonly detail?: JsonValue,
    ) {
        super(message);
        this.name = "HarnessCommandError";
    }
}

export interface BaseTransportOptions {
    url: string | (() => string);
    clientKind?: WsClientKind;
    clientId?: string;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    healthyResetMs?: number;
    handshakeTimeoutMs?: number;
    probeTimeoutMs?: number;
    commandTimeoutMs?: number;
    random?: () => number;
    now?: () => number;
    getShellCursor?: () => ReplayCursor | undefined;
    getActiveThreadSubscription?: () => ActiveThreadSubscription | undefined;
    onStateChange?: (state: ConnectionState, error?: string) => void;
    onHelloOk?: (message: Extract<WsServerMessage, { type: "hello_ok" }>) => void;
    onMessage?: (message: WsServerMessage) => void;
    onThreadSubscribed?: (threadId: string) => void;
}
export interface ConnectionSupervisorOptions extends BaseTransportOptions {
    webSocketFactory?: WebSocketFactory;
}

type TimerHandle = ReturnType<typeof setTimeout>;
interface PendingCommand {
    resolve: (value: JsonValue) => void;
    reject: (error: Error) => void;
    timer: TimerHandle;
}
interface ActiveProbe {
    promise: Promise<boolean>;
    resolve: (healthy: boolean) => void;
    timer: TimerHandle;
    sentTs: number;
    onCancel?: () => void;
}
export interface TimedProbeContext {
    sentTs: number;
    generation: number;
    setCancel: (fn: () => void) => void;
    fail: (reason: string) => void;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null;
export const isAuthFailureCloseCode = (code?: number, reason?: string): boolean =>
    code === 4001 ||
    code === 4401 ||
    code === 4403 ||
    (code === 1008 && reason !== undefined && /auth|unauth|forbid|token/iu.test(reason));

export function createDefaultWebSocket(url: string): WebSocketLike {
    const ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
    if (typeof ctor !== "function")
        throw new Error(
            "Global WebSocket is not available in this runtime; provide a custom webSocketFactory.",
        );
    return new ctor(url);
}

export function computeReconnectDelayMs(
    attempt: number,
    baseMs = DEFAULT_BACKOFF_BASE_MS,
    maxMs = DEFAULT_BACKOFF_MAX_MS,
    random: () => number = Math.random,
): number {
    const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(1, Math.floor(attempt)) - 1));
    return Math.min(
        maxMs,
        Math.max(1, Math.round(exp * (0.5 + 0.5 * Math.min(1, Math.max(0, random()))))),
    );
}

export abstract class BaseHarnessTransport<
    TOptions extends BaseTransportOptions,
> implements HarnessTransportLike {
    protected readonly backoffBaseMs: number;
    protected readonly backoffMaxMs: number;
    protected readonly healthyResetMs: number;
    protected readonly handshakeTimeoutMs: number;
    protected readonly probeTimeoutMs: number;
    protected readonly commandTimeoutMs: number;
    protected readonly random: () => number;
    protected readonly now: () => number;
    protected state: ConnectionState = "disconnected";
    protected lastError?: string;
    protected desiredConnected = false;
    protected attempt = 0;
    protected generation = 0;
    protected requestCounter = 0;
    protected handshakeComplete = false;
    protected reconnectTimer?: TimerHandle;
    protected healthyTimer?: TimerHandle;
    protected handshakeTimer?: TimerHandle;
    protected activeProbe?: ActiveProbe;

    constructor(protected readonly options: TOptions) {
        this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
        this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
        this.healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        this.random = options.random ?? Math.random;
        this.now = options.now ?? Date.now;
    }

    getState = (): ConnectionState => this.state;
    getLastError = (): string | undefined => this.lastError;
    getAttempt = (): number => this.attempt;

    connect(): void {
        if (this.desiredConnected && (this.state === "connecting" || this.state === "connected"))
            return;
        this.desiredConnected = true;
        this.clearTimer("reconnectTimer");
        this.reconnectNow();
    }

    abstract disconnect(code?: number, reason?: string): void;
    abstract probe(): Promise<boolean>;
    abstract resubscribeShell(cursor?: ReplayCursor): boolean;
    abstract subscribeThread(threadId: string, cursor?: ReplayCursor): boolean;
    abstract unsubscribeThread(threadId: string): boolean;
    abstract sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue>;
    protected abstract reconnectNow(): void;

    protected isReady = () => this.state === "connected" && this.handshakeComplete;
    protected resolveUrl = () =>
        typeof this.options.url === "function" ? this.options.url() : this.options.url;
    protected nextRequestId(prefix: string): string {
        return `${prefix}_${++this.requestCounter}_${Math.floor(this.random() * 1_000_000)
            .toString(36)
            .padStart(4, "0")}`;
    }

    protected sendInitialSubscriptions(): void {
        this.resubscribeShell(this.options.getShellCursor?.());
        const active = this.options.getActiveThreadSubscription?.();
        if (active) this.subscribeThread(active.threadId, active.cursor);
    }

    protected beginConnectAttempt(): number {
        this.clearTimer("handshakeTimer");
        this.clearTimer("healthyTimer");
        this.resolveProbe(false);
        const generation = ++this.generation;
        this.handshakeComplete = false;
        this.transition(this.attempt > 0 ? "reconnecting" : "connecting", this.lastError);
        return generation;
    }

    protected completeHelloOk(msg: Extract<WsServerMessage, { type: "hello_ok" }>): void {
        this.clearTimer("handshakeTimer");
        this.handshakeComplete = true;
        this.transition("connected", undefined);
        this.scheduleHealthyReset();
        this.options.onHelloOk?.(msg);
        this.options.onMessage?.(msg);
        this.sendInitialSubscriptions();
    }

    protected runTimedProbe(
        canSend: boolean,
        onDead: (reason: string) => void,
        send: (ctx: TimedProbeContext) => boolean | void,
    ): Promise<boolean> {
        if (!this.desiredConnected) return Promise.resolve(false);
        if (this.state === "reconnecting" && this.reconnectTimer !== undefined) {
            this.clearTimer("reconnectTimer");
            this.reconnectNow();
            return Promise.resolve(false);
        }
        if (!this.isReady() || !canSend) return Promise.resolve(false);
        if (this.activeProbe) return this.activeProbe.promise;

        const [sentTs, generation] = [this.now(), this.generation];
        let resolve!: (healthy: boolean) => void;
        const promise = new Promise<boolean>((r) => (resolve = r));
        const fail = (reason: string) => {
            if (!this.activeProbe || this.generation !== generation) return;
            this.resolveProbe(false);
            onDead(reason);
        };
        const timer = setTimeout(() => fail("Connection probe timed out."), this.probeTimeoutMs);
        const entry: ActiveProbe = { promise, resolve, timer, sentTs };
        this.activeProbe = entry;
        if (
            send({ sentTs, generation, setCancel: (fn) => (entry.onCancel = fn), fail }) === false
        ) {
            fail("Failed to send connection probe.");
            return Promise.resolve(false);
        }
        return promise;
    }

    protected resolveProbe(healthy: boolean): void {
        const probe = this.activeProbe;
        if (!probe) return;
        this.activeProbe = undefined;
        clearTimeout(probe.timer);
        if (!healthy) probe.onCancel?.();
        probe.resolve(healthy);
    }

    protected handleDisconnectedOutcome(reason: string, authFailed: boolean): void {
        if (authFailed) {
            this.desiredConnected = false;
            this.clearTimer("reconnectTimer");
            this.transition("auth_failed", reason);
        } else if (!this.desiredConnected) this.transition("disconnected", undefined);
        else this.scheduleReconnect(reason);
    }

    protected restartAfterDeadProbe(reason: string): void {
        if (!this.desiredConnected) return this.transition("disconnected", undefined);
        this.attempt += 1;
        this.lastError = reason;
        this.clearTimer("reconnectTimer");
        this.reconnectNow();
    }

    protected scheduleReconnect(reason: string): void {
        this.clearTimer("reconnectTimer");
        this.attempt += 1;
        const delayMs = computeReconnectDelayMs(
            this.attempt,
            this.backoffBaseMs,
            this.backoffMaxMs,
            this.random,
        );
        this.transition("reconnecting", reason);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (this.desiredConnected) this.reconnectNow();
        }, delayMs);
    }

    protected scheduleHealthyReset(): void {
        this.clearTimer("healthyTimer");
        const gen = this.generation;
        this.healthyTimer = setTimeout(() => {
            this.healthyTimer = undefined;
            if (gen === this.generation && this.state === "connected") this.attempt = 0;
        }, this.healthyResetMs);
    }

    protected clearTimer(key: "reconnectTimer" | "healthyTimer" | "handshakeTimer"): void {
        if (this[key] !== undefined) {
            clearTimeout(this[key]);
            this[key] = undefined;
        }
    }

    protected clearAllTimers(): void {
        this.clearTimer("reconnectTimer");
        this.clearTimer("healthyTimer");
        this.clearTimer("handshakeTimer");
    }

    protected transition(nextState: ConnectionState, error?: string): void {
        if (this.state === nextState && this.lastError === error) return;
        this.state = nextState;
        this.lastError = error;
        this.options.onStateChange?.(nextState, error);
    }
}

const WS_SERVER_TYPES = new Set(
    "hello_ok shell_snapshot thread_snapshot thread_subscribed event_delta command_ack command_error pong".split(
        " ",
    ),
);

function extractMessageData(event: unknown): string | undefined {
    const raw = isRecord(event) && "data" in event ? event.data : event;
    if (typeof raw === "string") return raw;
    if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw));
    if (ArrayBuffer.isView(raw))
        return new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    return undefined;
}

function extractWsErrorMessage(event: unknown): string | undefined {
    if (event instanceof Error) return event.message;
    if (!isRecord(event)) return undefined;
    if (typeof event.message === "string" && event.message.length) return event.message;
    return event.error instanceof Error && event.error.message.length
        ? event.error.message
        : undefined;
}

export class ConnectionSupervisor extends BaseHarnessTransport<ConnectionSupervisorOptions> {
    private readonly webSocketFactory: WebSocketFactory;
    private socket?: WebSocketLike;
    private detachSocket?: () => void;
    private pendingSocketError?: string;
    private readonly pendingCommands = new Map<string, PendingCommand>();

    constructor(options: ConnectionSupervisorOptions) {
        super(options);
        this.webSocketFactory = options.webSocketFactory ?? createDefaultWebSocket;
    }

    disconnect(code = 1000, reason = "Client disconnected"): void {
        this.desiredConnected = false;
        this.attempt = 0;
        this.clearAllTimers();
        this.resolveProbe(false);
        this.rejectAllPendingCommands(new Error("Connection closed by client."));
        this.teardownSocket(true, code, reason);
        this.transition("disconnected", undefined);
    }

    probe(): Promise<boolean> {
        return this.runTimedProbe(
            this.socket?.readyState === WS_READY_STATE_OPEN,
            (reason) => this.replaceDeadSocket(reason),
            ({ sentTs }) => this.sendMessage({ type: "ping", ts: sentTs }),
        );
    }

    sendMessage(message: WsClientMessage): boolean {
        if (this.socket?.readyState !== WS_READY_STATE_OPEN) return false;
        try {
            this.socket.send(JSON.stringify(message));
            return true;
        } catch {
            return false;
        }
    }

    resubscribeShell = (cursor?: ReplayCursor) =>
        this.isReady() && this.sendMessage({ type: "subscribe_shell", ...compactObj({ cursor }) });
    subscribeThread = (threadId: string, cursor?: ReplayCursor) =>
        this.isReady() &&
        this.sendMessage({ type: "subscribe_thread", threadId, ...compactObj({ cursor }) });
    unsubscribeThread = (threadId: string) =>
        this.isReady() && this.sendMessage({ type: "unsubscribe_thread", threadId });

    sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> {
        if (!this.isReady() || this.socket?.readyState !== WS_READY_STATE_OPEN)
            return Promise.reject(
                new Error(
                    `Cannot send command "${command.type}" while connection is ${this.state}.`,
                ),
            );
        const requestId = this.nextRequestId("cmd");
        const timeoutMs = options?.timeoutMs ?? this.commandTimeoutMs;
        return new Promise<JsonValue>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.pendingCommands.delete(requestId))
                    reject(
                        new Error(
                            `Command "${command.type}" (${requestId}) timed out after ${timeoutMs}ms.`,
                        ),
                    );
            }, timeoutMs);
            this.pendingCommands.set(requestId, { resolve, reject, timer });
            if (!this.sendMessage({ type: "command", requestId, command })) {
                clearTimeout(timer);
                this.pendingCommands.delete(requestId);
                reject(new Error(`Failed to send command "${command.type}" (${requestId}).`));
            }
        });
    }

    protected reconnectNow(): void {
        this.openSocket();
    }

    private openSocket(): void {
        this.teardownSocket(true, 1000, "Replacing socket");
        const generation = this.beginConnectAttempt();
        this.pendingSocketError = undefined;

        let socket: WebSocketLike;
        try {
            socket = this.webSocketFactory(this.resolveUrl());
        } catch (error) {
            return this.scheduleReconnect(error instanceof Error ? error.message : String(error));
        }

        this.socket = socket;
        let helloSent = false;
        const sendHello = () => {
            if (generation !== this.generation || helloSent) return;
            helloSent = true;
            if (
                !this.sendMessage({
                    type: "hello",
                    protocolVersion: HARNESS_PROTOCOL_VERSION,
                    clientKind: this.options.clientKind ?? "web",
                    clientId: this.options.clientId,
                })
            )
                this.handleSocketLoss(generation, "Failed to send hello handshake.");
        };

        const handlers: readonly [string, (e: unknown) => void][] = [
            ["open", () => sendHello()],
            ["message", (e) => generation === this.generation && this.handleRawMessage(e)],
            [
                "error",
                (e) => {
                    if (generation !== this.generation) return;
                    this.pendingSocketError =
                        extractWsErrorMessage(e) ?? "WebSocket transport error.";
                    if (socket.readyState === WS_READY_STATE_CLOSED)
                        this.handleSocketClose(generation, { reason: this.pendingSocketError });
                },
            ],
            [
                "close",
                (e) => {
                    if (generation !== this.generation) return;
                    const code = isRecord(e) && typeof e.code === "number" ? e.code : undefined;
                    const reason =
                        isRecord(e) && typeof e.reason === "string" && e.reason.length
                            ? e.reason
                            : undefined;
                    this.handleSocketClose(generation, { code, reason });
                },
            ],
        ];
        handlers.forEach(([t, fn]) => socket.addEventListener(t, fn));
        this.detachSocket = () => handlers.forEach(([t, fn]) => socket.removeEventListener(t, fn));

        this.handshakeTimer = setTimeout(() => {
            if (generation === this.generation && !this.handshakeComplete)
                this.handleSocketLoss(
                    generation,
                    `Handshake timed out after ${this.handshakeTimeoutMs}ms.`,
                );
        }, this.handshakeTimeoutMs);

        if (socket.readyState === WS_READY_STATE_OPEN) sendHello();
    }

    private handleRawMessage(event: unknown): void {
        const text = extractMessageData(event);
        if (text === undefined) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return;
        }
        if (
            !isRecord(parsed) ||
            typeof parsed.type !== "string" ||
            !WS_SERVER_TYPES.has(parsed.type)
        )
            return;
        const msg = parsed as WsServerMessage;
        if (msg.type === "hello_ok") return this.completeHelloOk(msg);
        if (msg.type === "thread_subscribed") {
            if (typeof msg.threadId === "string") {
                this.options.onThreadSubscribed?.(msg.threadId);
            }
            this.options.onMessage?.(msg);
            return;
        }
        if (
            msg.type === "pong" &&
            this.activeProbe &&
            (msg.ts === undefined || msg.ts === this.activeProbe.sentTs)
        )
            this.resolveProbe(true);
        else if (msg.type === "command_ack" || msg.type === "command_error") {
            const pending = this.pendingCommands.get(msg.requestId);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingCommands.delete(msg.requestId);
                if (msg.type === "command_ack") pending.resolve(msg.result ?? null);
                else
                    pending.reject(
                        new HarnessCommandError(msg.code, msg.message, msg.requestId, msg.detail),
                    );
            }
        }
        this.options.onMessage?.(msg);
    }

    private handleSocketLoss(generation: number, reason: string): void {
        if (generation !== this.generation) return;
        this.teardownSocket(true, 4000, reason);
        this.handleSocketClose(generation, { reason });
    }

    private resetActiveSocket(shouldClose: boolean, closeReason: string, rejectMsg: string): void {
        this.clearTimer("handshakeTimer");
        this.clearTimer("healthyTimer");
        this.teardownSocket(
            shouldClose,
            shouldClose ? 4000 : undefined,
            shouldClose ? closeReason : undefined,
        );
        this.handshakeComplete = false;
        this.resolveProbe(false);
        this.rejectAllPendingCommands(new Error(rejectMsg));
    }

    private handleSocketClose(generation: number, info: { code?: number; reason?: string }): void {
        if (generation !== this.generation) return;
        const reason =
            info.reason ??
            this.pendingSocketError ??
            (info.code !== undefined ? `Socket closed (code ${info.code}).` : "Socket closed.");
        this.pendingSocketError = undefined;
        this.resetActiveSocket(false, reason, `Connection lost before command ack: ${reason}`);
        this.handleDisconnectedOutcome(reason, isAuthFailureCloseCode(info.code, info.reason));
    }

    private replaceDeadSocket(reason: string): void {
        this.resetActiveSocket(true, reason, `Connection replaced after probe failure: ${reason}`);
        this.restartAfterDeadProbe(reason);
    }

    private rejectAllPendingCommands(error: Error): void {
        if (!this.pendingCommands.size) return;
        const entries = [...this.pendingCommands.values()];
        this.pendingCommands.clear();
        for (const e of entries) {
            clearTimeout(e.timer);
            e.reject(error);
        }
    }

    private teardownSocket(shouldClose: boolean, code?: number, reason?: string): void {
        const { socket, detachSocket } = this;
        this.socket = this.detachSocket = undefined;
        detachSocket?.();
        if (
            shouldClose &&
            socket &&
            socket.readyState !== WS_READY_STATE_CLOSED &&
            socket.readyState !== WS_READY_STATE_CLOSING
        ) {
            try {
                socket.close(code, reason);
            } catch {
                // Ignore socket close errors during teardown.
            }
        }
    }
}
