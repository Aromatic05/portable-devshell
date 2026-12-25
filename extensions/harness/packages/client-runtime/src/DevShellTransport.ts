import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type ReplayCursor,
    type ShellSnapshot,
    type StoredEventEnvelope,
    type ThreadDetailSnapshot,
    type WsClientKind,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import {
    Endpoint,
    Event,
    Rpc,
    TRANSPORT_RPC_RESULT_UNCERTAIN_CODE,
    WebChannel,
    type WebSocketClientLike,
} from "@portable-devshell/shared";
import {
    DEFAULT_BACKOFF_BASE_MS,
    DEFAULT_BACKOFF_MAX_MS,
    DEFAULT_COMMAND_TIMEOUT_MS,
    DEFAULT_HANDSHAKE_TIMEOUT_MS,
    DEFAULT_HEALTHY_RESET_MS,
    DEFAULT_PROBE_TIMEOUT_MS,
    HarnessCommandError,
    computeReconnectDelayMs,
    type ActiveThreadSubscription,
    type ConnectionState,
    type HarnessTransportLike,
    type SendCommandOptions,
} from "./Transport.js";

export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;

export interface HarnessRpcHelloResult {
    protocolVersion: string;
    eventLogId: string;
    serverVersion: string;
    latestSeq?: number;
}

export interface HarnessRpcSubscribeShellResult {
    snapshot?: ShellSnapshot;
    events?: StoredEventEnvelope[];
}

export interface HarnessRpcSubscribeThreadResult {
    snapshot?: ThreadDetailSnapshot;
    events?: StoredEventEnvelope[];
}

export interface HarnessRpcCommandResult {
    result?: JsonValue;
}

export interface HarnessRpcPingResult {
    ts: number;
}

export type RpcWebSocketFactory = (url: string, protocols: string[]) => WebSocketClientLike;

export interface DevShellTransportOptions {
    url: string | (() => string);
    clientKind?: WsClientKind;
    clientId?: string;
    webSocketFactory?: RpcWebSocketFactory;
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

interface ActiveProbe {
    promise: Promise<boolean>;
    resolve: (healthy: boolean) => void;
    timer: TimerHandle;
    controller: AbortController;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isEventDeltaPayload(value: unknown): value is { events: StoredEventEnvelope[] } {
    return isRecord(value) && Array.isArray(value.events);
}

function extractErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.length > 0) {
        return error.message;
    }
    if (typeof error === "string" && error.length > 0) {
        return error;
    }
    return "DevShell RPC transport error.";
}

function isAuthFailureError(error: unknown, depth = 0): boolean {
    if (error === undefined || error === null || depth > 5) {
        return false;
    }
    const message = extractErrorMessage(error);
    const match = /WebSocket closed(?: during connect)?: (\d{4})\b/u.exec(message);
    if (match !== null) {
        const code = Number.parseInt(match[1], 10);
        if (code === 4001 || code === 4401 || code === 4403) {
            return true;
        }
        if (code === 1008 && /auth|unauth|forbid|token/iu.test(message)) {
            return true;
        }
    }
    if (isRecord(error)) {
        if (typeof error.code === "string") {
            if (error.code === "unauthorized" || error.code === "auth_failed") {
                return true;
            }
        }
        if ("cause" in error && error.cause !== undefined) {
            return isAuthFailureError(error.cause, depth + 1);
        }
    }
    return false;
}

export class DevShellTransport implements HarnessTransportLike {
    private readonly options: DevShellTransportOptions;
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
    private handshakeComplete = false;

    private endpoint?: Endpoint;
    private rpc?: Rpc;
    private eventReceiver?: Event;
    private offTransportClose?: () => void;
    private handshakeController?: AbortController;

    private reconnectTimer?: TimerHandle;
    private healthyTimer?: TimerHandle;
    private handshakeTimer?: TimerHandle;
    private activeProbe?: ActiveProbe;

    constructor(options: DevShellTransportOptions) {
        this.options = options;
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
        void this.openSession();
    }

    disconnect(_code = 1000, _reason = "Client disconnected"): void {
        this.desiredConnected = false;
        this.attempt = 0;
        this.generation += 1;
        this.handshakeComplete = false;
        this.clearAllTimers();
        this.resolveProbe(false);
        this.teardownSession();
        this.transition("disconnected", undefined);
    }

    probe(): Promise<boolean> {
        if (!this.desiredConnected) {
            return Promise.resolve(false);
        }

        if (this.state === "reconnecting" && this.reconnectTimer !== undefined) {
            this.clearReconnectTimer();
            void this.openSession();
            return Promise.resolve(false);
        }

        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return Promise.resolve(false);
        }

        if (this.activeProbe !== undefined) {
            return this.activeProbe.promise;
        }

        const generation = this.generation;
        const rpc = this.rpc;
        const controller = new AbortController();
        let resolveProbe!: (healthy: boolean) => void;
        const promise = new Promise<boolean>((resolve) => {
            resolveProbe = resolve;
        });

        const timer = setTimeout(() => {
            if (this.activeProbe === undefined || this.generation !== generation) {
                return;
            }
            controller.abort(new Error("Connection probe timed out."));
            this.resolveProbe(false);
            this.replaceDeadSession("Connection probe timed out.");
        }, this.probeTimeoutMs);

        this.activeProbe = {
            promise,
            resolve: resolveProbe,
            timer,
            controller,
        };

        const sentTs = this.now();
        void rpc.request<HarnessRpcPingResult>("ping", { ts: sentTs }, controller.signal).then(
            (reply) => {
                if (this.generation !== generation) {
                    return;
                }
                this.resolveProbe(true);
                this.options.onMessage?.({
                    type: "pong",
                    ts: sentTs,
                    serverTs: reply?.ts ?? this.now(),
                });
            },
            (error: unknown) => {
                if (this.generation !== generation || this.activeProbe === undefined) {
                    return;
                }
                this.resolveProbe(false);
                this.replaceDeadSession(extractErrorMessage(error));
            },
        );

        return promise;
    }

    resubscribeShell(cursor?: ReplayCursor): boolean {
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return false;
        }
        const generation = this.generation;
        const payload = cursor === undefined ? {} : { cursor };
        void this.rpc
            .request<HarnessRpcSubscribeShellResult>("subscribeShell", payload)
            .then((result) => {
                if (this.generation !== generation) {
                    return;
                }
                const snapshot = result?.snapshot;
                if (snapshot !== undefined) {
                    this.options.onMessage?.({
                        type: "shell_snapshot",
                        snapshot,
                    });
                }
                if (result?.events !== undefined && result.events.length > 0) {
                    const events =
                        snapshot !== undefined
                            ? result.events.filter((event) => event.seq > snapshot.seq)
                            : result.events;
                    if (events.length > 0) {
                        this.options.onMessage?.({
                            type: "event_delta",
                            events,
                        });
                    }
                }
            })
            .catch((error: unknown) => {
                if (this.generation !== generation || !this.desiredConnected) {
                    return;
                }
                this.handleTransportLoss(generation, error);
            });
        return true;
    }

    subscribeThread(threadId: string, cursor?: ReplayCursor): boolean {
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return false;
        }
        const generation = this.generation;
        const payload = cursor === undefined ? { threadId } : { threadId, cursor };
        void this.rpc
            .request<HarnessRpcSubscribeThreadResult>("subscribeThread", payload)
            .then((result) => {
                if (this.generation !== generation) {
                    return;
                }
                const snapshot = result?.snapshot;
                if (snapshot !== undefined) {
                    this.options.onMessage?.({
                        type: "thread_snapshot",
                        snapshot,
                    });
                }
                if (result?.events !== undefined && result.events.length > 0) {
                    const events =
                        snapshot !== undefined
                            ? result.events.filter((event) => event.seq > snapshot.seq)
                            : result.events;
                    if (events.length > 0) {
                        this.options.onMessage?.({
                            type: "event_delta",
                            events,
                        });
                    }
                }
            })
            .catch((error: unknown) => {
                if (this.generation !== generation || !this.desiredConnected) {
                    return;
                }
                if (isRecord(error) && error.code === TRANSPORT_RPC_RESULT_UNCERTAIN_CODE) {
                    this.handleTransportLoss(generation, error);
                    return;
                }
                this.transition(this.state, extractErrorMessage(error));
            });
        return true;
    }

    unsubscribeThread(threadId: string): boolean {
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return false;
        }
        void this.rpc.request("unsubscribeThread", { threadId }).catch(() => undefined);
        return true;
    }

    async sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> {
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            throw new Error(
                `Cannot send command "${command.type}" while connection is ${this.state}.`,
            );
        }

        this.requestCounter += 1;
        const requestId = `rpc_${this.requestCounter}_${Math.floor(this.random() * 1_000_000)
            .toString(36)
            .padStart(4, "0")}`;
        const timeoutMs = options?.timeoutMs ?? this.commandTimeoutMs;
        const controller = new AbortController();
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort(
                new Error(
                    `Command "${command.type}" (${requestId}) timed out after ${timeoutMs}ms.`,
                ),
            );
        }, timeoutMs);

        try {
            const response = await this.rpc.request<HarnessRpcCommandResult>(
                "command",
                { command },
                controller.signal,
            );
            return response?.result ?? null;
        } catch (error: unknown) {
            if (timedOut) {
                throw new Error(
                    `Command "${command.type}" (${requestId}) timed out after ${timeoutMs}ms.`,
                );
            }
            if (isRecord(error) && typeof error.code === "string") {
                if (error.code === TRANSPORT_RPC_RESULT_UNCERTAIN_CODE) {
                    throw new Error(
                        `Connection lost before command ack: ${extractErrorMessage(error)}`,
                    );
                }
                const detail =
                    "details" in error ? (error.details as JsonValue | undefined) : undefined;
                throw new HarnessCommandError(
                    error.code,
                    extractErrorMessage(error),
                    requestId,
                    detail,
                );
            }
            throw error instanceof Error ? error : new Error(extractErrorMessage(error));
        } finally {
            clearTimeout(timer);
        }
    }

    private resolveUrl(): string {
        return typeof this.options.url === "function" ? this.options.url() : this.options.url;
    }

    private async openSession(): Promise<void> {
        this.teardownSession();
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.resolveProbe(false);

        const generation = ++this.generation;
        this.handshakeComplete = false;
        this.transition(this.attempt > 0 ? "reconnecting" : "connecting", this.lastError);

        const handshakeController = new AbortController();
        this.handshakeController = handshakeController;
        let timedOut = false;

        this.handshakeTimer = setTimeout(() => {
            if (generation !== this.generation || this.handshakeComplete) {
                return;
            }
            timedOut = true;
            handshakeController.abort(
                new Error(`Handshake timed out after ${this.handshakeTimeoutMs}ms.`),
            );
        }, this.handshakeTimeoutMs);

        let connectAttempted = false;
        let channelCloseError: Error | undefined;
        const endpoint = new Endpoint({
            connectChannel: async (signal) => {
                // Enforce single retry owner: allow only one channel open per DevShellTransport attempt.
                if (connectAttempted) {
                    throw new Error("DevShell RPC channel connection already attempted.");
                }
                connectAttempted = true;
                const combined =
                    signal !== undefined
                        ? AbortSignal.any([signal, handshakeController.signal])
                        : handshakeController.signal;
                const channel = await WebChannel.connect(
                    {
                        url: this.resolveUrl(),
                        protocols: [HARNESS_DEVSHELL_RPC_SUBPROTOCOL],
                        ...(this.options.webSocketFactory !== undefined
                            ? { webSocketFactory: this.options.webSocketFactory }
                            : {}),
                    },
                    combined,
                );
                channel.onClose((err) => {
                    if (err !== undefined && channelCloseError === undefined) {
                        channelCloseError = err;
                    }
                });
                return channel;
            },
        });
        this.endpoint = endpoint;

        const port = endpoint.bind(HARNESS_RPC_PORT);
        const eventReceiver = new Event(port);
        this.eventReceiver = eventReceiver;
        eventReceiver.onEvent((name, message) => {
            if (generation !== this.generation) {
                return;
            }
            if (name === "event_delta" && isEventDeltaPayload(message)) {
                this.options.onMessage?.({
                    type: "event_delta",
                    events: message.events,
                });
            }
        });

        this.offTransportClose = endpoint.onTransportClose((error) => {
            if (generation !== this.generation || !this.handshakeComplete) {
                return;
            }
            this.handleTransportLoss(generation, error ?? channelCloseError);
        });

        try {
            const connection = await endpoint.connect(
                HARNESS_RPC_SERVER_HOST,
                HARNESS_RPC_PORT,
                handshakeController.signal,
            );
            if (generation !== this.generation) {
                return;
            }

            const rpc = new Rpc(connection);
            this.rpc = rpc;

            const hello = await rpc.request<HarnessRpcHelloResult>(
                "hello",
                {
                    protocolVersion: HARNESS_PROTOCOL_VERSION,
                    clientKind: this.options.clientKind ?? "web",
                    ...(this.options.clientId !== undefined
                        ? { clientId: this.options.clientId }
                        : {}),
                },
                handshakeController.signal,
            );

            if (generation !== this.generation) {
                return;
            }

            this.clearHandshakeTimer();
            this.handshakeController = undefined;
            this.handshakeComplete = true;
            this.transition("connected", undefined);
            this.scheduleHealthyReset();

            const helloOk: Extract<WsServerMessage, { type: "hello_ok" }> = {
                type: "hello_ok",
                protocolVersion: hello.protocolVersion,
                serverVersion: hello.serverVersion,
                eventLogId: hello.eventLogId,
                latestSeq: hello.latestSeq ?? 0,
            };
            this.options.onHelloOk?.(helloOk);
            this.options.onMessage?.(helloOk);
            this.sendInitialSubscriptions();
        } catch (error: unknown) {
            if (generation !== this.generation) {
                return;
            }
            const failure = timedOut
                ? new Error(`Handshake timed out after ${this.handshakeTimeoutMs}ms.`)
                : isAuthFailureError(channelCloseError)
                  ? channelCloseError
                  : error;
            this.handleTransportLoss(generation, failure);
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

    private handleTransportLoss(generation: number, error?: unknown): void {
        if (generation !== this.generation) {
            return;
        }
        this.generation += 1;
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.handshakeComplete = false;
        this.resolveProbe(false);
        this.teardownSession();

        const reason = extractErrorMessage(error);
        if (isAuthFailureError(error)) {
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

    private replaceDeadSession(reason: string): void {
        this.generation += 1;
        this.clearHandshakeTimer();
        this.clearHealthyTimer();
        this.resolveProbe(false);
        this.handshakeComplete = false;
        this.teardownSession();

        if (!this.desiredConnected) {
            this.transition("disconnected", undefined);
            return;
        }

        this.attempt += 1;
        this.lastError = reason;
        this.clearReconnectTimer();
        void this.openSession();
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
            void this.openSession();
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
        if (!healthy && !probe.controller.signal.aborted) {
            probe.controller.abort();
        }
        probe.resolve(healthy);
    }

    private teardownSession(): void {
        const controller = this.handshakeController;
        const offClose = this.offTransportClose;
        const eventReceiver = this.eventReceiver;
        const rpc = this.rpc;
        const endpoint = this.endpoint;

        this.handshakeController = undefined;
        this.offTransportClose = undefined;
        this.eventReceiver = undefined;
        this.rpc = undefined;
        this.endpoint = undefined;

        offClose?.();
        if (controller !== undefined && !controller.signal.aborted) {
            controller.abort();
        }
        try {
            eventReceiver?.close();
        } catch {
            // Ignore cleanup errors.
        }
        try {
            rpc?.close();
        } catch {
            // Ignore cleanup errors.
        }
        try {
            endpoint?.close();
        } catch {
            // Ignore cleanup errors.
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
