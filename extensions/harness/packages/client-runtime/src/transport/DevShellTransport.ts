import {
    HARNESS_PROTOCOL_VERSION,
    type HarnessCommand,
    type JsonValue,
    type ReplayCursor,
    type ShellSnapshot,
    type StoredEventEnvelope,
    type ThreadDetailSnapshot,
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

function extractErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.length > 0) return error.message;
    return typeof error === "string" && error.length > 0 ? error : "DevShell RPC transport error.";
}

function isAuthFailureError(error: unknown, depth = 0): boolean {
    if (error === undefined || error === null || depth > 5) return false;
    const message = extractErrorMessage(error);
    const match = /WebSocket closed(?: during connect)?: (\d{4})\b/u.exec(message);
    if (match && isAuthFailureCloseCode(Number.parseInt(match[1], 10), message)) return true;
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
    private threadSubSeq = 0;
    private readonly latestThreadSubSeq = new Map<string, number>();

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
        return this.runTimedProbe(
            Boolean(this.rpc),
            (reason) => this.replaceDeadSession(reason),
            ({ sentTs, generation, setCancel, fail }) => {
                const controller = new AbortController();
                setCancel(() => {
                    if (!controller.signal.aborted) controller.abort();
                });
                void this.rpc!.request<{ ts: number }>(
                    "ping",
                    { ts: sentTs },
                    controller.signal,
                ).then(
                    (reply) => {
                        if (this.generation !== generation) return;
                        this.resolveProbe(true);
                        this.options.onMessage?.({
                            type: "pong",
                            ts: sentTs,
                            serverTs: reply?.ts ?? this.now(),
                        });
                    },
                    (error: unknown) => fail(extractErrorMessage(error)),
                );
            },
        );
    }

    resubscribeShell(cursor?: ReplayCursor): boolean {
        if (!this.isReady() || !this.rpc) return false;
        const generation = this.generation;
        void this.rpc
            .request<{ snapshot?: ShellSnapshot; events?: StoredEventEnvelope[] }>(
                "subscribeShell",
                compactObj({ cursor }),
            )
            .then((result) => {
                if (this.generation === generation) {
                    this.emitSnapshotAndEvents("shell_snapshot", result?.snapshot, result?.events);
                }
            })
            .catch((error: unknown) => {
                if (this.generation === generation && this.desiredConnected) {
                    this.handleTransportLoss(generation, error);
                }
            });
        return true;
    }

    subscribeThread(threadId: string, cursor?: ReplayCursor): boolean {
        if (!this.isReady() || !this.rpc) return false;
        const generation = this.generation;
        const subSeq = ++this.threadSubSeq;
        this.latestThreadSubSeq.set(threadId, subSeq);
        void this.rpc
            .request<{ snapshot?: ThreadDetailSnapshot; events?: StoredEventEnvelope[] }>(
                "subscribeThread",
                { threadId, ...compactObj({ cursor }) },
            )
            .then((result) => {
                if (
                    this.generation !== generation ||
                    this.latestThreadSubSeq.get(threadId) !== subSeq
                ) {
                    return;
                }
                const subscribed = result?.snapshot !== undefined || Array.isArray(result?.events);
                if (result?.snapshot !== undefined) {
                    this.emitSnapshotAndEvents("thread_snapshot", result.snapshot, result.events);
                    if (subscribed) this.options.onThreadSubscribed?.(threadId);
                } else {
                    if (subscribed) this.options.onThreadSubscribed?.(threadId);
                    if (result?.events?.length) {
                        this.emitSnapshotAndEvents("thread_snapshot", undefined, result.events);
                    }
                }
            })
            .catch((error: unknown) => {
                if (this.generation !== generation || !this.desiredConnected) return;
                if (isRecord(error) && error.code === TRANSPORT_RPC_RESULT_UNCERTAIN_CODE) {
                    this.handleTransportLoss(generation, error);
                } else {
                    this.transition(this.state, extractErrorMessage(error));
                }
            });
        return true;
    }

    unsubscribeThread(threadId: string): boolean {
        this.latestThreadSubSeq.delete(threadId);
        if (!this.isReady() || !this.rpc) return false;
        void this.rpc.request("unsubscribeThread", { threadId }).catch(() => undefined);
        return true;
    }

    async sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> {
        if (!this.isReady() || !this.rpc) {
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
        if (events?.length) {
            const filtered = snapshot ? events.filter((e) => e.seq > snapshot.seq) : events;
            if (filtered.length)
                this.options.onMessage?.({ type: "event_delta", events: filtered });
        }
    }

    private async openSession(): Promise<void> {
        this.teardownSession();
        const generation = this.beginConnectAttempt();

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
                if (connectAttempted)
                    throw new Error("DevShell RPC channel connection already attempted.");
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
                    if (err && !channelCloseError) channelCloseError = err;
                });
                return channel;
            },
        });
        this.endpoint = endpoint;

        const eventReceiver = new Event(endpoint.bind(HARNESS_RPC_PORT));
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

            this.handshakeController = undefined;
            this.completeHelloOk({
                type: "hello_ok",
                protocolVersion: hello.protocolVersion,
                serverVersion: hello.serverVersion,
                eventLogId: hello.eventLogId,
                latestSeq: hello.latestSeq ?? 0,
            });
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
        this.handleDisconnectedOutcome(extractErrorMessage(error), isAuthFailureError(error));
    }

    private replaceDeadSession(reason: string): void {
        this.resetActiveSession();
        this.restartAfterDeadProbe(reason);
    }

    private teardownSession(): void {
        this.latestThreadSubSeq.clear();
        const { handshakeController, offTransportClose, eventReceiver, rpc, endpoint } = this;
        this.handshakeController =
            this.offTransportClose =
            this.eventReceiver =
            this.rpc =
            this.endpoint =
                undefined;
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
