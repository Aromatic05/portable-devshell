import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type ReplayCursor,
    type WsClientKind,
    type WsClientMessage,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";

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

export type ConnectionState =
    "disconnected" | "connecting" | "connected" | "reconnecting" | "auth_failed";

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
    readonly code: string;
    readonly requestId: string;
    readonly detail?: JsonValue;

    constructor(code: string, message: string, requestId: string, detail?: JsonValue) {
        super(message);
        this.name = "HarnessCommandError";
        this.code = code;
        this.requestId = requestId;
        this.detail = detail;
    }
}

export interface ConnectionSupervisorOptions {
    url: string | (() => string);
    clientKind?: WsClientKind;
    clientId?: string;
    webSocketFactory?: WebSocketFactory;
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
}

interface GlobalWithWebSocket {
    WebSocket?: new (url: string) => WebSocketLike;
}

export function createDefaultWebSocket(url: string): WebSocketLike {
    const ctor = (globalThis as GlobalWithWebSocket).WebSocket;
    if (typeof ctor !== "function") {
        throw new Error(
            "Global WebSocket is not available in this runtime; provide a custom webSocketFactory.",
        );
    }
    return new ctor(url);
}

export function computeReconnectDelayMs(
    attempt: number,
    baseMs = DEFAULT_BACKOFF_BASE_MS,
    maxMs = DEFAULT_BACKOFF_MAX_MS,
    random: () => number = Math.random,
): number {
    const safeAttempt = Math.max(1, Math.floor(attempt));
    const exponential = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt - 1));
    const sample = Math.min(1, Math.max(0, random()));
    // Equal jitter in [0.5 * exponential, exponential] to prevent thundering herds
    // while avoiding zero-millisecond tight retry loops.
    return Math.min(maxMs, Math.max(1, Math.round(exponential * (0.5 + 0.5 * sample))));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function extractMessageData(event: unknown): string | undefined {
    const raw = isRecord(event) && "data" in event ? event.data : event;
    if (typeof raw === "string") {
        return raw;
    }
    if (raw instanceof ArrayBuffer) {
        return new TextDecoder().decode(new Uint8Array(raw));
    }
    if (ArrayBuffer.isView(raw)) {
        return new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
    return undefined;
}

function extractCloseInfo(event: unknown): { code?: number; reason?: string } {
    if (!isRecord(event)) {
        return {};
    }
    const code = typeof event.code === "number" ? event.code : undefined;
    const reason =
        typeof event.reason === "string" && event.reason.length > 0 ? event.reason : undefined;
    return { code, reason };
}

function extractErrorMessage(event: unknown): string | undefined {
    if (event instanceof Error) {
        return event.message;
    }
    if (!isRecord(event)) {
        return undefined;
    }
    if (typeof event.message === "string" && event.message.length > 0) {
        return event.message;
    }
    if (event.error instanceof Error && event.error.message.length > 0) {
        return event.error.message;
    }
    return undefined;
}

function isAuthFailureClose(code?: number, reason?: string): boolean {
    if (code === 4001 || code === 4401 || code === 4403) {
        return true;
    }
    if (code === 1008 && reason !== undefined && /auth|unauth|forbid|token/iu.test(reason)) {
        return true;
    }
    return false;
}

function isWsServerMessage(value: unknown): value is WsServerMessage {
    if (!isRecord(value) || typeof value.type !== "string") {
        return false;
    }
    switch (value.type) {
        case "hello_ok":
        case "shell_snapshot":
        case "thread_snapshot":
        case "event_delta":
        case "command_ack":
        case "command_error":
        case "pong":
            return true;
        default:
            return false;
    }
}

export class ConnectionSupervisor implements HarnessTransportLike {
    private readonly options: ConnectionSupervisorOptions;
    private readonly webSocketFactory: WebSocketFactory;
    private readonly backoffBaseMs: number;
    private readonly backoffMaxMs: number;
    private readonly healthyResetMs: number;
    private readonly handshakeTimeoutMs: number;
    private readonly probeTimeoutMs: number;
    private readonly commandTimeoutMs: number;
    private readonly random: () => number;
    private readonly now: () => number;

    private state: ConnectionState = "disconnected";
    private lastError?: string;
    private desiredConnected = false;
    private attempt = 0;
    private generation = 0;
    private requestCounter = 0;

    private socket?: WebSocketLike;
    private detachSocket?: () => void;
    private handshakeComplete = false;
    private pendingSocketError?: string;

    private reconnectTimer?: TimerHandle;
    private healthyTimer?: TimerHandle;
    private handshakeTimer?: TimerHandle;

    private readonly pendingCommands = new Map<string, PendingCommand>();
    private activeProbe?: ActiveProbe;

    constructor(options: ConnectionSupervisorOptions) {
        this.options = options;
        this.webSocketFactory = options.webSocketFactory ?? createDefaultWebSocket;
        this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
        this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
        this.healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
        this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        this.random = options.random ?? Math.random;
        this.now = options.now ?? Date.now;
    }

    getState(): ConnectionState {
        return this.state;
    }

    getLastError(): string | undefined {
        return this.lastError;
    }

    getAttempt(): number {
        return this.attempt;
    }

    connect(): void {
        if (this.desiredConnected && (this.state === "connecting" || this.state === "connected")) {
            return;
        }
        this.desiredConnected = true;
        this.clearReconnectTimer();
        this.openSocket();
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
        if (!this.desiredConnected) {
            return Promise.resolve(false);
        }

        if (this.state === "reconnecting" && this.reconnectTimer !== undefined) {
            // Foreground/network recovery while waiting on backoff: retry immediately.
            this.clearReconnectTimer();
            this.openSocket();
            return Promise.resolve(false);
        }

        if (
            this.state !== "connected" ||
            !this.handshakeComplete ||
            this.socket === undefined ||
            this.socket.readyState !== WS_READY_STATE_OPEN
        ) {
            return Promise.resolve(false);
        }

        if (this.activeProbe !== undefined) {
            return this.activeProbe.promise;
        }

        const sentTs = this.now();
        let resolveProbe!: (healthy: boolean) => void;
        const promise = new Promise<boolean>((resolve) => {
            resolveProbe = resolve;
        });

        const probeGeneration = this.generation;
        const timer = setTimeout(() => {
            if (this.activeProbe === undefined || this.generation !== probeGeneration) {
                return;
            }
            this.resolveProbe(false);
            this.replaceDeadSocket("Connection probe timed out.");
        }, this.probeTimeoutMs);

        this.activeProbe = {
            promise,
            resolve: resolveProbe,
            timer,
            sentTs,
        };

        const sent = this.sendMessage({ type: "ping", ts: sentTs });
        if (!sent) {
            this.resolveProbe(false);
            this.replaceDeadSocket("Failed to send connection probe.");
            return Promise.resolve(false);
        }

        return promise;
    }

    sendMessage(message: WsClientMessage): boolean {
        if (this.socket === undefined || this.socket.readyState !== WS_READY_STATE_OPEN) {
            return false;
        }
        try {
            this.socket.send(JSON.stringify(message));
            return true;
        } catch {
            return false;
        }
    }

    resubscribeShell(cursor?: ReplayCursor): boolean {
        if (this.state !== "connected" || !this.handshakeComplete) {
            return false;
        }
        return this.sendMessage(
            cursor === undefined
                ? { type: "subscribe_shell" }
                : { type: "subscribe_shell", cursor },
        );
    }

    subscribeThread(threadId: string, cursor?: ReplayCursor): boolean {
        if (this.state !== "connected" || !this.handshakeComplete) {
            return false;
        }
        return this.sendMessage(
            cursor === undefined
                ? { type: "subscribe_thread", threadId }
                : { type: "subscribe_thread", threadId, cursor },
        );
    }

    unsubscribeThread(threadId: string): boolean {
        if (this.state !== "connected" || !this.handshakeComplete) {
            return false;
        }
        return this.sendMessage({ type: "unsubscribe_thread", threadId });
    }

    sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> {
        if (
            this.state !== "connected" ||
            !this.handshakeComplete ||
            this.socket === undefined ||
            this.socket.readyState !== WS_READY_STATE_OPEN
        ) {
            return Promise.reject(
                new Error(
                    `Cannot send command "${command.type}" while connection is ${this.state}.`,
                ),
            );
        }

        this.requestCounter += 1;
        const requestId = `cmd_${this.requestCounter}_${Math.floor(this.random() * 1_000_000)
            .toString(36)
            .padStart(4, "0")}`;
        const timeoutMs = options?.timeoutMs ?? this.commandTimeoutMs;

        return new Promise<JsonValue>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.pendingCommands.delete(requestId)) {
                    reject(
                        new Error(
                            `Command "${command.type}" (${requestId}) timed out after ${timeoutMs}ms.`,
                        ),
                    );
                }
            }, timeoutMs);

            this.pendingCommands.set(requestId, { resolve, reject, timer });

            const sent = this.sendMessage({
                type: "command",
                requestId,
                command,
            });
            if (!sent) {
                clearTimeout(timer);
                this.pendingCommands.delete(requestId);
                reject(new Error(`Failed to send command "${command.type}" (${requestId}).`));
            }
        });
    }

    private resolveUrl(): string {
        return typeof this.options.url === "function" ? this.options.url() : this.options.url;
    }

    private openSocket(): void {
        this.teardownSocket(true, 1000, "Replacing socket");
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.resolveProbe(false);

        const generation = ++this.generation;
        this.handshakeComplete = false;
        this.pendingSocketError = undefined;
        this.transition(this.attempt > 0 ? "reconnecting" : "connecting", this.lastError);

        let socket: WebSocketLike;
        try {
            socket = this.webSocketFactory(this.resolveUrl());
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.scheduleReconnect(message);
            return;
        }

        this.socket = socket;
        let helloSent = false;

        const sendHello = (): void => {
            if (generation !== this.generation || helloSent) {
                return;
            }
            helloSent = true;
            const sent = this.sendMessage({
                type: "hello",
                protocolVersion: HARNESS_PROTOCOL_VERSION,
                clientKind: this.options.clientKind ?? "web",
                clientId: this.options.clientId,
            });
            if (!sent) {
                this.handleSocketLoss(generation, "Failed to send hello handshake.");
            }
        };

        const onOpen = (): void => {
            sendHello();
        };

        const onMessage = (event: unknown): void => {
            if (generation !== this.generation) {
                return;
            }
            this.handleRawMessage(event);
        };

        const onError = (event: unknown): void => {
            if (generation !== this.generation) {
                return;
            }
            this.pendingSocketError = extractErrorMessage(event) ?? "WebSocket transport error.";
            if (socket.readyState === WS_READY_STATE_CLOSED) {
                this.handleSocketClose(generation, { reason: this.pendingSocketError });
            }
        };

        const onClose = (event: unknown): void => {
            if (generation !== this.generation) {
                return;
            }
            this.handleSocketClose(generation, extractCloseInfo(event));
        };

        socket.addEventListener("open", onOpen);
        socket.addEventListener("message", onMessage);
        socket.addEventListener("error", onError);
        socket.addEventListener("close", onClose);

        this.detachSocket = () => {
            socket.removeEventListener("open", onOpen);
            socket.removeEventListener("message", onMessage);
            socket.removeEventListener("error", onError);
            socket.removeEventListener("close", onClose);
        };

        this.handshakeTimer = setTimeout(() => {
            if (generation !== this.generation || this.handshakeComplete) {
                return;
            }
            this.handleSocketLoss(
                generation,
                `Handshake timed out after ${this.handshakeTimeoutMs}ms.`,
            );
        }, this.handshakeTimeoutMs);

        if (socket.readyState === WS_READY_STATE_OPEN) {
            sendHello();
        }
    }

    private handleRawMessage(event: unknown): void {
        const text = extractMessageData(event);
        if (text === undefined) {
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return;
        }
        if (!isWsServerMessage(parsed)) {
            return;
        }

        switch (parsed.type) {
            case "hello_ok": {
                this.clearHandshakeTimer();
                this.handshakeComplete = true;
                this.transition("connected", undefined);
                this.scheduleHealthyReset();
                this.options.onHelloOk?.(parsed);
                this.options.onMessage?.(parsed);
                this.sendInitialSubscriptions();
                return;
            }
            case "pong": {
                if (
                    this.activeProbe !== undefined &&
                    (parsed.ts === undefined || parsed.ts === this.activeProbe.sentTs)
                ) {
                    this.resolveProbe(true);
                }
                this.options.onMessage?.(parsed);
                return;
            }
            case "command_ack": {
                const pending = this.pendingCommands.get(parsed.requestId);
                if (pending !== undefined) {
                    clearTimeout(pending.timer);
                    this.pendingCommands.delete(parsed.requestId);
                    pending.resolve(parsed.result ?? null);
                }
                this.options.onMessage?.(parsed);
                return;
            }
            case "command_error": {
                const pending = this.pendingCommands.get(parsed.requestId);
                if (pending !== undefined) {
                    clearTimeout(pending.timer);
                    this.pendingCommands.delete(parsed.requestId);
                    pending.reject(
                        new HarnessCommandError(
                            parsed.code,
                            parsed.message,
                            parsed.requestId,
                            parsed.detail,
                        ),
                    );
                }
                this.options.onMessage?.(parsed);
                return;
            }
            default: {
                this.options.onMessage?.(parsed);
                return;
            }
        }
    }

    private sendInitialSubscriptions(): void {
        const shellCursor = this.options.getShellCursor?.();
        this.resubscribeShell(shellCursor);

        const activeThread = this.options.getActiveThreadSubscription?.();
        if (activeThread !== undefined) {
            this.subscribeThread(activeThread.threadId, activeThread.cursor);
        }
    }

    private handleSocketLoss(generation: number, reason: string): void {
        if (generation !== this.generation) {
            return;
        }
        this.teardownSocket(true, 4000, reason);
        this.handleSocketClose(generation, { reason });
    }

    private handleSocketClose(generation: number, info: { code?: number; reason?: string }): void {
        if (generation !== this.generation) {
            return;
        }
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.teardownSocket(false);
        this.handshakeComplete = false;
        this.resolveProbe(false);

        const reason =
            info.reason ??
            this.pendingSocketError ??
            (info.code !== undefined ? `Socket closed (code ${info.code}).` : "Socket closed.");
        this.pendingSocketError = undefined;

        this.rejectAllPendingCommands(new Error(`Connection lost before command ack: ${reason}`));

        if (isAuthFailureClose(info.code, info.reason)) {
            this.desiredConnected = false;
            this.clearReconnectTimer();
            this.transition("auth_failed", reason);
            return;
        }

        if (!this.desiredConnected) {
            this.transition("disconnected", undefined);
            return;
        }

        this.scheduleReconnect(reason);
    }

    private replaceDeadSocket(reason: string): void {
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.resolveProbe(false);
        this.teardownSocket(true, 4000, reason);
        this.handshakeComplete = false;
        this.rejectAllPendingCommands(
            new Error(`Connection replaced after probe failure: ${reason}`),
        );

        if (!this.desiredConnected) {
            this.transition("disconnected", undefined);
            return;
        }

        this.attempt += 1;
        this.lastError = reason;
        this.clearReconnectTimer();
        this.openSocket();
    }

    private scheduleReconnect(reason: string): void {
        this.clearReconnectTimer();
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
            if (!this.desiredConnected) {
                return;
            }
            this.openSocket();
        }, delayMs);
    }

    private scheduleHealthyReset(): void {
        this.clearHealthyTimer();
        const generation = this.generation;
        this.healthyTimer = setTimeout(() => {
            this.healthyTimer = undefined;
            if (generation === this.generation && this.state === "connected") {
                this.attempt = 0;
            }
        }, this.healthyResetMs);
    }

    private resolveProbe(healthy: boolean): void {
        if (this.activeProbe === undefined) {
            return;
        }
        const probe = this.activeProbe;
        this.activeProbe = undefined;
        clearTimeout(probe.timer);
        probe.resolve(healthy);
    }

    private rejectAllPendingCommands(error: Error): void {
        if (this.pendingCommands.size === 0) {
            return;
        }
        const entries = Array.from(this.pendingCommands.values());
        this.pendingCommands.clear();
        for (const entry of entries) {
            clearTimeout(entry.timer);
            entry.reject(error);
        }
    }

    private teardownSocket(shouldClose: boolean, code?: number, reason?: string): void {
        const socket = this.socket;
        const detach = this.detachSocket;
        this.socket = undefined;
        this.detachSocket = undefined;
        detach?.();
        if (
            shouldClose &&
            socket !== undefined &&
            socket.readyState !== WS_READY_STATE_CLOSED &&
            socket.readyState !== WS_READY_STATE_CLOSING
        ) {
            try {
                socket.close(code, reason);
            } catch {
                // Ignore close failures on already-broken sockets.
            }
        }
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer !== undefined) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
    }

    private clearHealthyTimer(): void {
        if (this.healthyTimer !== undefined) {
            clearTimeout(this.healthyTimer);
            this.healthyTimer = undefined;
        }
    }

    private clearHandshakeTimer(): void {
        if (this.handshakeTimer !== undefined) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = undefined;
        }
    }

    private clearAllTimers(): void {
        this.clearReconnectTimer();
        this.clearHealthyTimer();
        this.clearHandshakeTimer();
    }

    private transition(nextState: ConnectionState, error?: string): void {
        if (this.state === nextState && this.lastError === error) {
            return;
        }
        this.state = nextState;
        this.lastError = error;
        this.options.onStateChange?.(nextState, error);
    }
}
