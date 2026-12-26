import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type ReplayCursor,
    type ShellSnapshot,
    type StoredEventEnvelope,
    type ThreadDetailSnapshot,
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
    BaseHarnessTransport,
    HarnessCommandError,
    compactObj,
    isAuthFailureCloseCode,
    isRecord,
    type BaseTransportOptions,
    type SendCommandOptions,
} from "./Transport.js";

export const HARNESS_DEVSHELL_RPC_SUBPROTOCOL = "portable-devshell-harness-v1" as const;
export const HARNESS_RPC_PORT = "harness" as const;
export const HARNESS_RPC_SERVER_HOST = "harness-daemon" as const;

export type RpcWebSocketFactory = (url: string, protocols: string[]) => WebSocketClientLike;

export interface DevShellTransportOptions extends BaseTransportOptions {
    webSocketFactory?: RpcWebSocketFactory;
}

interface ActiveRpcProbe {
    promise: Promise<boolean>;
    resolve: (healthy: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
    controller: AbortController;
}

function extractErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.length > 0) return error.message;
    if (typeof error === "string" && error.length > 0) return error;
    return "DevShell RPC transport error.";
}

function isAuthFailureError(error: unknown, depth = 0): boolean {
    if (error === undefined || error === null || depth > 5) return false;
    const message = extractErrorMessage(error);
    const match = /WebSocket closed(?: during connect)?: (\d{4})\b/u.exec(message);
    if (match !== null && isAuthFailureCloseCode(Number.parseInt(match[1], 10), message)) {
        return true;
    }
    if (isRecord(error)) {
        if (error.code === "unauthorized" || error.code === "auth_failed") return true;
        if ("cause" in error && error.cause !== undefined) {
            return isAuthFailureError(error.cause, depth + 1);
        }
    }
    return false;
}

export class DevShellTransport extends BaseHarnessTransport<DevShellTransportOptions> {
    private endpoint?: Endpoint;
    private rpc?: Rpc;
    private eventReceiver?: Event;
    private offTransportClose?: () => void;
    private handshakeController?: AbortController;
    private activeProbe?: ActiveRpcProbe;

    connect(): void {
        if (this.desiredConnected && (this.state === "connecting" || this.state === "connected")) {
            return;
        }
        this.desiredConnected = true;
        this.clearTimer("reconnectTimer");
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
        if (!this.desiredConnected) return Promise.resolve(false);
        if (this.state === "reconnecting" && this.reconnectTimer !== undefined) {
            this.clearTimer("reconnectTimer");
            void this.openSession();
            return Promise.resolve(false);
        }
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return Promise.resolve(false);
        }
        if (this.activeProbe !== undefined) return this.activeProbe.promise;

        const generation = this.generation;
        const rpc = this.rpc;
        const controller = new AbortController();
        let resolveProbe!: (healthy: boolean) => void;
        const promise = new Promise<boolean>((resolve) => {
            resolveProbe = resolve;
        });
        const timer = setTimeout(() => {
            if (this.activeProbe === undefined || this.generation !== generation) return;
            controller.abort(new Error("Connection probe timed out."));
            this.resolveProbe(false);
            this.replaceDeadSession("Connection probe timed out.");
        }, this.probeTimeoutMs);

        this.activeProbe = { promise, resolve: resolveProbe, timer, controller };
        const sentTs = this.now();
        void rpc.request<{ ts: number }>("ping", { ts: sentTs }, controller.signal).then(
            (reply) => {
                if (this.generation !== generation) return;
                this.resolveProbe(true);
                this.options.onMessage?.({
                    type: "pong",
                    ts: sentTs,
                    serverTs: reply?.ts ?? this.now(),
                });
            },
            (error: unknown) => {
                if (this.generation !== generation || this.activeProbe === undefined) return;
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
        void this.rpc
            .request<{ snapshot?: ShellSnapshot; events?: StoredEventEnvelope[] }>(
                "subscribeShell",
                compactObj({ cursor }),
            )
            .then((result) => {
                if (this.generation !== generation) return;
                this.emitSnapshotAndEvents("shell_snapshot", result?.snapshot, result?.events);
            })
            .catch((error: unknown) => {
                if (this.generation === generation && this.desiredConnected) {
                    this.handleTransportLoss(generation, error);
                }
            });
        return true;
    }

    subscribeThread(threadId: string, cursor?: ReplayCursor): boolean {
        if (this.state !== "connected" || !this.handshakeComplete || this.rpc === undefined) {
            return false;
        }
        const generation = this.generation;
        void this.rpc
            .request<{ snapshot?: ThreadDetailSnapshot; events?: StoredEventEnvelope[] }>(
                "subscribeThread",
                { threadId, ...compactObj({ cursor }) },
            )
            .then((result) => {
                if (this.generation !== generation) return;
                this.emitSnapshotAndEvents("thread_snapshot", result?.snapshot, result?.events);
            })
            .catch((error: unknown) => {
                if (this.generation !== generation || !this.desiredConnected) return;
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
        const requestId = this.nextRequestId("rpc");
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
            const response = await this.rpc.request<{ result?: JsonValue }>(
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

    protected reconnectNow(): void {
        void this.openSession();
    }

    private emitSnapshotAndEvents(
        kind: "shell_snapshot" | "thread_snapshot",
        snapshot: ShellSnapshot | ThreadDetailSnapshot | undefined,
        events: StoredEventEnvelope[] | undefined,
    ): void {
        if (snapshot !== undefined) {
            this.options.onMessage?.(
                kind === "shell_snapshot"
                    ? { type: "shell_snapshot", snapshot: snapshot as ShellSnapshot }
                    : { type: "thread_snapshot", snapshot: snapshot as ThreadDetailSnapshot },
            );
        }
        if (events && events.length > 0) {
            const filtered = snapshot ? events.filter((event) => event.seq > snapshot.seq) : events;
            if (filtered.length > 0) {
                this.options.onMessage?.({ type: "event_delta", events: filtered });
            }
        }
    }

    private async openSession(): Promise<void> {
        this.teardownSession();
        this.clearTimer("handshakeTimer");
        this.clearTimer("healthyTimer");
        this.resolveProbe(false);

        const generation = ++this.generation;
        this.handshakeComplete = false;
        this.transition(this.attempt > 0 ? "reconnecting" : "connecting", this.lastError);

        const handshakeController = new AbortController();
        this.handshakeController = handshakeController;
        let timedOut = false;
        this.handshakeTimer = setTimeout(() => {
            if (generation !== this.generation || this.handshakeComplete) return;
            timedOut = true;
            handshakeController.abort(
                new Error(`Handshake timed out after ${this.handshakeTimeoutMs}ms.`),
            );
        }, this.handshakeTimeoutMs);

        let connectAttempted = false;
        let channelCloseError: Error | undefined;
        const endpoint = new Endpoint({
            connectChannel: async (signal) => {
                if (connectAttempted) {
                    throw new Error("DevShell RPC channel connection already attempted.");
                }
                connectAttempted = true;
                const combined = signal
                    ? AbortSignal.any([signal, handshakeController.signal])
                    : handshakeController.signal;
                const channel = await WebChannel.connect(
                    {
                        url: this.resolveUrl(),
                        protocols: [HARNESS_DEVSHELL_RPC_SUBPROTOCOL],
                        ...compactObj({ webSocketFactory: this.options.webSocketFactory }),
                    },
                    combined,
                );
                channel.onClose((err) => {
                    if (err !== undefined && channelCloseError === undefined)
                        channelCloseError = err;
                });
                return channel;
            },
        });
        this.endpoint = endpoint;

        const port = endpoint.bind(HARNESS_RPC_PORT);
        const eventReceiver = new Event(port);
        this.eventReceiver = eventReceiver;
        eventReceiver.onEvent((name, message) => {
            if (
                generation === this.generation &&
                name === "event_delta" &&
                isRecord(message) &&
                Array.isArray(message.events)
            ) {
                this.options.onMessage?.({
                    type: "event_delta",
                    events: message.events as StoredEventEnvelope[],
                });
            }
        });

        this.offTransportClose = endpoint.onTransportClose((error) => {
            if (generation === this.generation && this.handshakeComplete) {
                this.handleTransportLoss(generation, error ?? channelCloseError);
            }
        });

        try {
            const connection = await endpoint.connect(
                HARNESS_RPC_SERVER_HOST,
                HARNESS_RPC_PORT,
                handshakeController.signal,
            );
            if (generation !== this.generation) return;

            const rpc = new Rpc(connection);
            this.rpc = rpc;
            const hello = await rpc.request<{
                protocolVersion: string;
                eventLogId: string;
                serverVersion: string;
                latestSeq?: number;
            }>(
                "hello",
                {
                    protocolVersion: HARNESS_PROTOCOL_VERSION,
                    clientKind: this.options.clientKind ?? "web",
                    ...compactObj({ clientId: this.options.clientId }),
                },
                handshakeController.signal,
            );
            if (generation !== this.generation) return;

            this.clearTimer("handshakeTimer");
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
            if (generation !== this.generation) return;
            const failure = timedOut
                ? new Error(`Handshake timed out after ${this.handshakeTimeoutMs}ms.`)
                : isAuthFailureError(channelCloseError)
                  ? channelCloseError
                  : error;
            this.handleTransportLoss(generation, failure);
        }
    }

    private resetActiveSession(): void {
        this.generation += 1;
        this.clearTimer("handshakeTimer");
        this.clearTimer("healthyTimer");
        this.handshakeComplete = false;
        this.resolveProbe(false);
        this.teardownSession();
    }

    private handleTransportLoss(generation: number, error?: unknown): void {
        if (generation !== this.generation) return;
        this.resetActiveSession();

        const reason = extractErrorMessage(error);
        if (isAuthFailureError(error)) {
            this.desiredConnected = false;
            this.clearTimer("reconnectTimer");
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
        this.resetActiveSession();
        if (!this.desiredConnected) {
            this.transition("disconnected", undefined);
            return;
        }
        this.attempt += 1;
        this.lastError = reason;
        this.clearTimer("reconnectTimer");
        void this.openSession();
    }

    private resolveProbe(healthy: boolean): void {
        if (!this.activeProbe) return;
        const probe = this.activeProbe;
        this.activeProbe = undefined;
        clearTimeout(probe.timer);
        if (!healthy && !probe.controller.signal.aborted) probe.controller.abort();
        probe.resolve(healthy);
    }

    private teardownSession(): void {
        const { handshakeController, offTransportClose, eventReceiver, rpc, endpoint } = this;
        this.handshakeController = undefined;
        this.offTransportClose = undefined;
        this.eventReceiver = undefined;
        this.rpc = undefined;
        this.endpoint = undefined;

        offTransportClose?.();
        if (handshakeController && !handshakeController.signal.aborted) handshakeController.abort();
        for (const closeable of [eventReceiver, rpc, endpoint]) {
            try {
                closeable?.close();
            } catch {
                // Ignore cleanup errors.
            }
        }
    }
}
