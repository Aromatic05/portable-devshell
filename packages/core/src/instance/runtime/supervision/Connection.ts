import type { InstanceEventInput, WorkerHandshakeResult } from "../../Api.js";
import type { StateStore } from "../../../audit/Api.js";
import {
    Endpoint,
    createRemoteError,
    runtimeErrorCodes,
    type JsonValue,
    type ReverseEnrollmentState,
    type ReverseInstanceStatus,
    type ReverseTransport,
    type ReverseWorkerConnectionState,
} from "@portable-devshell/shared";

import type { InstanceStateUpdate } from "./State.js";
import type { InstanceSnapshot } from "./State.js";
import type { WorkerProtocolClient } from "../../transport/packet/Client.js";
import type { Channel } from "@portable-devshell/shared";
import type {
    TransportConnection,
    ReverseAttachment,
} from "../../transport/endpoint/Connection.js";
import type { ResolvedWorkerInstanceConfig } from "../provision/Config.js";
import {
    getErrorCode,
    isKnownErrorCode,
    readErrorMessage,
    wrapWorkerCommandError,
} from "../execution/Error.js";
import { toEventData } from "./Event.js";
import type { WorkerTunnel } from "../execution/capability/tunnel/Tunnel.js";
import {
    canContinueWithWorkerVersion,
    updateReverseWorker,
    type ReverseWorkerUpdateTarget,
} from "./Update.js";

const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [250, 500, 1_000, 2_000, 5_000];
const reverseUpgradeTimeoutMs = 120_000;

interface PendingReverseUpdate {
    target: ReverseWorkerUpdateTarget;
    generation: number;
    connectionIdentity: object;
    sourceVersion: string;
    sourceSha256?: string;
    expired: boolean;
    timer: ReturnType<typeof setTimeout>;
}

export interface ReverseConnectionHistory {
    credentialId: string;
    lastSeenAt?: string;
    lastErrorCode?: string;
    lastErrorMessage?: string;
}

interface WorkerInstanceConnectionOptions {
    reverseHistory?: StateStore<ReverseConnectionHistory>;
    appendEvent(type: InstanceEventInput["type"], data?: JsonValue): Promise<unknown>;
    applyStateUpdate(
        update: InstanceStateUpdate,
        isCurrent?: () => boolean,
    ): Promise<InstanceSnapshot>;
    checkDaemonLiveness?: (isCurrent: () => boolean) => Promise<boolean>;
    config: ResolvedWorkerInstanceConfig;
    protocolClient: WorkerProtocolClient;
    endpoint: Endpoint;
    metadataChanged(): void;
    reconnectBackoffMs?: readonly number[];
    snapshot(): InstanceSnapshot;
    transportConnection: TransportConnection;
    tunnel: WorkerTunnel;
}

export class WorkerInstanceConnection {
    readonly #appendEvent: WorkerInstanceConnectionOptions["appendEvent"];
    readonly #applyStateUpdate: WorkerInstanceConnectionOptions["applyStateUpdate"];
    readonly #checkDaemonLiveness?: WorkerInstanceConnectionOptions["checkDaemonLiveness"];
    readonly #config: ResolvedWorkerInstanceConfig;
    readonly #protocolClient: WorkerProtocolClient;
    readonly #endpoint: Endpoint;
    readonly #metadataChanged: WorkerInstanceConnectionOptions["metadataChanged"];
    readonly #reconnectBackoffMs: readonly number[];
    readonly #snapshot: WorkerInstanceConnectionOptions["snapshot"];
    readonly #transportConnection: TransportConnection;
    readonly #tunnel: WorkerTunnel;
    readonly #unsubscribeAttach: () => void;
    readonly #unsubscribeTelemetry: () => void;
    #closed = false;
    #handshake?: WorkerHandshakeResult;
    #intentionalTransportCloseDepth = 0;
    #reconnectAttempt?: { owner: object; promise: Promise<InstanceSnapshot> };
    #reverseStatus?: ReverseInstanceStatus;
    readonly #reverseHistory?: StateStore<ReverseConnectionHistory>;
    #reverseCredentialId?: string;
    #historyQueue: Promise<void> = Promise.resolve();
    #historyRevision = 0;
    #connectionOwner = {};
    #disconnectLinkOwner?: { current: object; superseded: object };
    #reconnectLoopOwner?: object;
    #reconnectDelayCancel?: () => void;
    #refreshOwner?: object;
    #reverseReadyIdentity?: object;
    #reverseUpdate?: PendingReverseUpdate;
    #signalReverseState?: (state: ReverseWorkerConnectionState) => void;

    constructor(options: WorkerInstanceConnectionOptions) {
        this.#appendEvent = options.appendEvent;
        this.#reverseHistory = options.reverseHistory;
        this.#applyStateUpdate = options.applyStateUpdate;
        this.#checkDaemonLiveness = options.checkDaemonLiveness;
        this.#config = options.config;
        this.#protocolClient = options.protocolClient;
        this.#endpoint = options.endpoint;
        this.#metadataChanged = options.metadataChanged;
        this.#reconnectBackoffMs =
            options.reconnectBackoffMs !== undefined && options.reconnectBackoffMs.length > 0
                ? options.reconnectBackoffMs
                : DEFAULT_RECONNECT_BACKOFF_MS;
        this.#snapshot = options.snapshot;
        this.#transportConnection = options.transportConnection;
        this.#tunnel = options.tunnel;
        this.#unsubscribeAttach = this.#transportConnection.onAttach((input) =>
            this.#acceptAttachedReverseChannel(input),
        );
        this.#unsubscribeTelemetry = this.#transportConnection.onTelemetry((update) => {
            if (
                this.#reverseStatus !== undefined &&
                this.#reverseStatus.availability === "online" &&
                this.#reverseStatus.generation === update.generation
            ) {
                const previousRtt = this.#reverseStatus.rttMs;
                const previousProbe = this.#reverseStatus.lastProbe;
                this.#reverseStatus = {
                    ...this.#reverseStatus,
                    lastSeenAt: new Date().toISOString(),
                    ...(update.rttMs === undefined ? {} : { rttMs: update.rttMs }),
                    ...(update.lastProbe === undefined ? {} : { lastProbe: update.lastProbe }),
                };
                if (
                    (update.rttMs !== undefined && previousRtt !== update.rttMs) ||
                    (update.lastProbe !== undefined && previousProbe !== update.lastProbe)
                ) {
                    this.#metadataChanged();
                }
            }
        });
        if (this.#config.managementMode === "selfManaged") {
            this.#reverseStatus = {
                availability: "offline",
                enrollmentState: "pending",
                managementMode: "selfManaged",
            };
        }
        this.#endpoint.onTransportClose((error) => {
            void this.#handleTransportDisconnect(
                error ?? new Error("Worker transport closed."),
            ).catch(() => undefined);
        });
    }

    get connected(): boolean {
        return this.#endpoint.connected;
    }

    get handshake(): WorkerHandshakeResult | undefined {
        return this.#handshake;
    }

    snapshotReverse(): ReverseInstanceStatus | undefined {
        return this.#reverseStatus === undefined ? undefined : { ...this.#reverseStatus };
    }

    clearHandshake(): void {
        this.#handshake = undefined;
        this.#metadataChanged();
    }

    async connectStarted(): Promise<InstanceSnapshot> {
        const owner = {};
        this.#connectionOwner = owner;
        this.#disconnectLinkOwner = undefined;
        this.#reconnectLoopOwner = undefined;
        this.#refreshOwner = undefined;
        let identity: unknown;
        const ownsOperation = () => !this.#closed && this.#connectionOwner === owner;
        const isCurrent = () =>
            ownsOperation() &&
            (identity === undefined || this.#endpoint.connectionIdentity === identity);
        const droppedOwnLink = () =>
            !this.#closed &&
            !this.#endpoint.connected &&
            this.#disconnectLinkOwner?.current === this.#connectionOwner &&
            this.#disconnectLinkOwner.superseded === owner;
        const checkCurrent = (): boolean => {
            if (isCurrent()) return true;
            if (droppedOwnLink()) throw new Error("Worker transport closed.");
            return false;
        };
        try {
            if (!ownsOperation()) return this.#snapshot();
            await this.#endpoint.reconnect();
            if (!ownsOperation()) {
                if (droppedOwnLink()) throw new Error("Worker transport closed.");
                return this.#snapshot();
            }
            identity = this.#endpoint.connectionIdentity;
            await this.#protocolClient.ping();
            if (!checkCurrent()) return this.#snapshot();
            const handshake = await this.#protocolClient.handshake(this.#config.handshake);
            if (!checkCurrent()) return this.#snapshot();
            this.#handshake = handshake;
            this.#metadataChanged();
            await this.#appendEvent("worker.transportConnected");
            if (!checkCurrent()) return this.#snapshot();
            await this.#appendEvent("instance.started", {
                workerVersion: handshake.workerVersion,
            });
            if (!checkCurrent()) return this.#snapshot();
            await this.#applyStateUpdate(
                {
                    daemonState: "running",
                    lastErrorCode: undefined,
                    lastErrorMessage: undefined,
                },
                isCurrent,
            );
            if (!checkCurrent()) return this.#snapshot();
            return await this.#applyStateUpdate(
                {
                    connectionState: "connected",
                },
                isCurrent,
            );
        } catch (error) {
            if (!isCurrent() && !droppedOwnLink()) return this.#snapshot();
            const wrappedError = this.#wrapHandshakeError(error);
            this.closeTransport();
            const failureOwner = this.#connectionOwner;
            const isFailureCurrent = () =>
                !this.#closed &&
                this.#connectionOwner === failureOwner &&
                !this.#endpoint.connected;
            this.#handshake = undefined;
            await this.#applyStateUpdate(
                {
                    connectionState: "disconnected",
                    daemonState: "running",
                    lastErrorCode: getErrorCode(
                        wrappedError,
                        runtimeErrorCodes.workerHandshakeFailed,
                    ),
                    lastErrorMessage: readErrorMessage(wrappedError),
                },
                isFailureCurrent,
            );
            this.#throwHandshakeError(error, wrappedError);
        }
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#cancelReconnectDelay();
        if (this.#reverseUpdate !== undefined) clearTimeout(this.#reverseUpdate.timer);
        this.#reverseUpdate = undefined;
        this.#unsubscribeAttach();
        this.#unsubscribeTelemetry();
        this.closeTransport();
        this.#handshake = undefined;
        if (this.#config.managementMode === "selfManaged") {
            this.markReverseOffline();
            await this.#historyQueue;
        }
        await this.#applyStateUpdate({
            connectionState: "disconnected",
            lastErrorCode: undefined,
            lastErrorMessage: undefined,
        });
    }

    async setReverseEnrollmentState(
        enrollmentState: ReverseEnrollmentState,
        credentialId?: string,
    ): Promise<InstanceSnapshot> {
        this.#requireSelfManaged();
        const revision = ++this.#historyRevision;
        let history: ReverseConnectionHistory | undefined;
        if (credentialId !== undefined && this.#reverseStatus?.availability !== "online") {
            await this.#historyQueue;
            try {
                history = await this.#reverseHistory?.get("latest");
            } catch (error) {
                console.warn("Could not restore Reverse connection history:", error);
            }
        }
        // A newer authenticated connection or disconnect owns the observation.
        if (revision !== this.#historyRevision || this.#closed) return this.#snapshot();
        const previous = this.#reverseStatus;
        if (previous?.availability === "online") {
            this.#reverseStatus = { ...previous, enrollmentState };
        } else {
            const sameCredential =
                credentialId !== undefined && this.#reverseCredentialId === credentialId;
            const restored =
                credentialId !== undefined && history?.credentialId === credentialId
                    ? history
                    : undefined;
            this.#reverseCredentialId = credentialId;
            this.#reverseStatus = {
                availability: "offline",
                managementMode: "selfManaged",
                enrollmentState,
                lastSeenAt: sameCredential
                    ? (previous?.lastSeenAt ?? restored?.lastSeenAt)
                    : restored?.lastSeenAt,
                lastErrorCode: sameCredential
                    ? (previous?.lastErrorCode ?? restored?.lastErrorCode)
                    : restored?.lastErrorCode,
                lastErrorMessage: sameCredential
                    ? (previous?.lastErrorMessage ?? restored?.lastErrorMessage)
                    : restored?.lastErrorMessage,
                ...(sameCredential && previous?.generation !== undefined
                    ? { generation: previous.generation }
                    : {}),
            };
        }
        if (previous?.enrollmentState !== enrollmentState) {
            await this.#appendEvent("reverse.enrollmentChanged", toEventData({ enrollmentState }));
        } else {
            this.#metadataChanged();
        }
        return this.#snapshot();
    }

    async acceptReverseChannel(
        channel: Channel,
        input: {
            connectedAt?: string;
            generation: number;
            transport: ReverseTransport;
        },
    ): Promise<InstanceSnapshot> {
        await this.#transportConnection.attach(channel, input);
        return this.#snapshot();
    }

    async #acceptAttachedReverseChannel(input: ReverseAttachment): Promise<boolean> {
        this.#requireSelfManaged();
        const previousGeneration = this.#reverseStatus?.generation ?? 0;
        if (
            !Number.isSafeInteger(input.generation) ||
            input.generation <= 0 ||
            (!input.credentialReplacement && input.generation <= previousGeneration)
        ) {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseGenerationInvalid,
                details: {
                    generation: input.generation,
                    instance: this.#config.name,
                    previousGeneration,
                },
                message: `Reverse connection generation must be greater than ${previousGeneration}.`,
                retryable: true,
            });
        }

        const connectedAt = input.connectedAt ?? new Date().toISOString();
        let verifiedHandshake: WorkerHandshakeResult | undefined;
        await this.#endpoint.reconnect({
            preserveExisting: true,
            signal: input.signal,
            verify: async (candidate) => {
                await this.#protocolClient.ping(candidate, input.signal);
                verifiedHandshake = await this.#protocolClient.handshake(
                    this.#config.handshake,
                    candidate,
                    input.signal,
                );
                const update = this.#reverseUpdate;
                if (update !== undefined) {
                    const matchesTarget =
                        verifiedHandshake.workerVersion === update.target.version &&
                        verifiedHandshake.workerSha256 === update.target.sha256;
                    // Advancing the original daemon's generation is serialized
                    // with the helper's expected-generation check by its lock.
                    // After timeout, a late helper cannot replace that daemon.
                    const resumingExpiredWorker =
                        update.expired &&
                        !matchesTarget &&
                        verifiedHandshake.workerVersion === update.sourceVersion &&
                        verifiedHandshake.workerSha256 === update.sourceSha256 &&
                        canContinueWithWorkerVersion(
                            verifiedHandshake,
                            this.#config.handshake.protocolRange,
                        );
                    if (
                        input.generation <= update.generation ||
                        (!matchesTarget && !resumingExpiredWorker)
                    ) {
                        throw new Error(
                            "Reverse Worker replacement does not match the staged version and SHA256.",
                        );
                    }
                }
            },
        });
        input.handshakeCompleted?.();
        input.signal?.throwIfAborted();
        if (verifiedHandshake === undefined)
            throw new Error("Reverse Worker handshake is missing.");
        const owner = {};
        this.#connectionOwner = owner;
        this.#disconnectLinkOwner = undefined;
        this.#reconnectLoopOwner = undefined;
        this.#refreshOwner = undefined;
        this.#reverseReadyIdentity = undefined;
        const identity = this.#endpoint.connectionIdentity;
        const isCurrent = () =>
            !this.#closed &&
            this.#connectionOwner === owner &&
            !input.signal?.aborted &&
            identity !== undefined &&
            this.#endpoint.connectionIdentity === identity;
        // Keep this connection-local callback after attach returns (staged is
        // not Ready). Timeout invalidates the operation owner, but may still
        // notify this same live channel. Never retain it across replacement.
        const signalState = (state: ReverseWorkerConnectionState) => {
            if (
                this.#closed ||
                input.signal?.aborted ||
                identity === undefined ||
                this.#endpoint.connectionIdentity !== identity ||
                this.#signalReverseState !== signalState
            )
                return;
            try {
                input.signalState?.(state);
            } catch (error) {
                console.warn(
                    `Reverse Worker state delivery failed for ${this.#config.name}:`,
                    error,
                );
            }
        };
        this.#signalReverseState = signalState;
        await this.#applyStateUpdate(
            { connectionState: "connecting", daemonState: "running" },
            isCurrent,
        );
        if (!isCurrent()) return false;
        this.#handshake = verifiedHandshake;
        this.#metadataChanged();
        this.#reverseCredentialId = input.credentialId;
        this.#reverseStatus = {
            availability: "online",
            connectedAt,
            ...(input.directEndpoint === undefined ? {} : { directEndpoint: input.directEndpoint }),
            ...(input.endpointScope === undefined ? {} : { endpointScope: input.endpointScope }),
            enrollmentState: "enrolled",
            generation: input.generation,
            lastSeenAt: connectedAt,
            ...(input.linkMode === undefined ? {} : { linkMode: input.linkMode }),
            managementMode: "selfManaged",
            transport: input.transport,
        };
        this.#persistReverseHistory();
        try {
            await this.#appendEvent(
                "reverse.connected",
                toEventData({
                    generation: input.generation,
                    transport: input.transport,
                }),
            );
            if (!isCurrent()) return false;
            await this.#appendEvent(
                "reverse.transportChanged",
                toEventData({
                    generation: input.generation,
                    transport: input.transport,
                }),
            );
            if (!isCurrent()) return false;
            await this.#appendEvent("worker.transportConnected");
            // This channel can carry the update, but it is not final Ready when
            // the Worker still needs replacement. Only the new handshake may
            // promote the instance and acknowledge readiness to the Worker CLI.
            if (!isCurrent()) return false;
            // A staged target survives disconnects and is accepted only by the
            // candidate verifier above. Ordinary refresh never completes it.
            const completingUpdate = this.#reverseUpdate;
            if (completingUpdate === undefined) {
                try {
                    const handshake = verifiedHandshake;
                    const target = await updateReverseWorker(
                        this.#tunnel,
                        this.#config.name,
                        handshake,
                        {
                            generation: input.generation,
                            signal: input.signal,
                            isCurrent,
                            beforeRestart: (target) => {
                                if (!isCurrent())
                                    throw new Error(
                                        "Reverse Worker update connection was superseded.",
                                    );
                                const update: PendingReverseUpdate = {
                                    target,
                                    generation: input.generation,
                                    connectionIdentity: identity!,
                                    sourceVersion: handshake.workerVersion,
                                    sourceSha256: handshake.workerSha256,
                                    expired: false,
                                    timer: setTimeout(() => {
                                        void this.#expireReverseUpdate(update).catch(
                                            () => undefined,
                                        );
                                    }, reverseUpgradeTimeoutMs),
                                };
                                update.timer.unref();
                                this.#reverseUpdate = update;
                                // Announce the upgrade before EOF can launch the
                                // detached helper; the staged reply may be lost.
                                // WSS v2 peers receive no unfamiliar state frame.
                                signalState({ state: "upgrading" });
                            },
                        },
                    );
                    if (!isCurrent()) return false;
                    if (target !== undefined) {
                        return false;
                    }
                } catch (error) {
                    if (!isCurrent()) return false;
                    console.warn(`Reverse Worker update failed for ${this.#config.name}:`, error);
                    // Once EOF could have launched the helper, only the target
                    // generation may complete negotiation, even if its reply was lost.
                    if (
                        this.#reverseUpdate !== undefined ||
                        !canContinueWithWorkerVersion(
                            verifiedHandshake,
                            this.#config.handshake.protocolRange,
                        )
                    )
                        throw error;
                }
            }
            if (!isCurrent()) return false;
            const snapshot = await this.#applyStateUpdate(
                {
                    connectionState: "connected",
                    daemonState: "running",
                    lastErrorCode: undefined,
                    lastErrorMessage: undefined,
                },
                isCurrent,
            );
            if (isCurrent() && snapshot.ready) {
                this.#reverseReadyIdentity = identity;
                if (completingUpdate !== undefined) {
                    clearTimeout(completingUpdate.timer);
                    this.#reverseUpdate = undefined;
                }
            }
            return isCurrent() && snapshot.ready;
        } catch (error) {
            if (!isCurrent()) return false;
            await this.#applyStateUpdate(
                {
                    connectionState: "failed",
                    lastErrorCode: getErrorCode(error, runtimeErrorCodes.workerHandshakeFailed),
                    lastErrorMessage: readErrorMessage(error),
                },
                isCurrent,
            );
            if (isCurrent()) signalState({ state: "failed", message: readErrorMessage(error) });
            throw error;
        }
    }

    async #expireReverseUpdate(update: PendingReverseUpdate): Promise<void> {
        if (this.#reverseUpdate !== update || this.#closed) return;
        update.expired = true;
        // A verified replacement may already own the gateway while its
        // connected events/tool catalog are still being committed. Expiry
        // must cancel only the source negotiation, not strand that candidate.
        const owner =
            this.#endpoint.connectionIdentity === update.connectionIdentity
                ? {}
                : this.#connectionOwner;
        this.#connectionOwner = owner;
        this.#disconnectLinkOwner = undefined;
        this.#reconnectLoopOwner = undefined;
        this.#refreshOwner = undefined;
        this.#reverseReadyIdentity = undefined;
        const isCurrent = () =>
            this.#reverseUpdate === update && this.#connectionOwner === owner && !this.#closed;
        const message = "Timed out waiting for the staged Reverse Worker version and SHA256.";
        // Retain the exact target for a late successful replacement; expiry
        // terminates waiting, and never blesses the old Worker via refresh.
        await this.#applyStateUpdate(
            {
                connectionState: "failed",
                lastErrorCode: runtimeErrorCodes.workerHandshakeFailed,
                lastErrorMessage: message,
            },
            isCurrent,
        );
        // Close only the superseded physical gateway, not the attached
        // candidate being verified concurrently. The source Worker reconnects
        // with a new generation, fencing its old detached helper.
        if (isCurrent() && this.#endpoint.connectionIdentity === update.connectionIdentity) {
            this.#intentionalTransportCloseDepth += 1;
            try {
                this.#endpoint.disconnect();
            } finally {
                this.#intentionalTransportCloseDepth -= 1;
            }
        }
    }

    async reconnectTransport(): Promise<InstanceSnapshot> {
        if (this.#config.managementMode === "selfManaged" && !this.#endpoint.connected) {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseTransportUnavailable,
                details: { instance: this.#config.name },
                message: `Reverse instance ${this.#config.name} is offline.`,
                retryable: true,
            });
        }
        const owner = this.#connectionOwner;
        if (this.#reconnectAttempt?.owner === owner) {
            return await this.#reconnectAttempt.promise;
        }

        const attempt: { owner: object; promise: Promise<InstanceSnapshot> } = {
            owner,
            promise: Promise.resolve(this.#snapshot()),
        };
        attempt.promise = this.refreshRunningStatus(this.#snapshot().pid, "reconnecting").finally(
            () => {
                if (this.#reconnectAttempt === attempt) {
                    this.#reconnectAttempt = undefined;
                }
            },
        );
        this.#reconnectAttempt = attempt;
        return await attempt.promise;
    }

    async refreshRunningStatus(
        pid?: number,
        connectionState: "connecting" | "reconnecting" | "connected" = this.#snapshot()
            .connectionState === "connected"
            ? "connected"
            : this.#snapshot().connectionState === "disconnected"
              ? "connecting"
              : "reconnecting",
    ): Promise<InstanceSnapshot> {
        // Only attach negotiation can admit a self-managed link. Ping and
        // handshake on the old daemon must never bypass upgrading/staged.
        if (
            this.#config.managementMode === "selfManaged" &&
            (this.#reverseReadyIdentity === undefined ||
                this.#reverseReadyIdentity !== this.#endpoint.connectionIdentity)
        )
            return this.#snapshot();
        const owner = this.#connectionOwner;
        const generation = this.#reverseStatus?.generation;
        const refreshOwner = {};
        this.#refreshOwner = refreshOwner;
        let identity = this.#endpoint.connectionIdentity;
        const ownsOperation = () =>
            !this.#closed &&
            this.#connectionOwner === owner &&
            this.#refreshOwner === refreshOwner &&
            this.#reverseStatus?.generation === generation;
        const isCurrent = () => ownsOperation() && this.#endpoint.connectionIdentity === identity;
        const shouldEmitTransportLifecycleEvents = connectionState !== "connected";

        await this.#applyStateUpdate(
            {
                connectionState,
                daemonState: "running",
                lastErrorCode: undefined,
                lastErrorMessage: undefined,
                pid,
            },
            isCurrent,
        );

        try {
            if (!isCurrent()) return this.#snapshot();
            if (!this.#endpoint.connected) {
                await this.#endpoint.reconnect();
                if (!ownsOperation()) return this.#snapshot();
                identity = this.#endpoint.connectionIdentity;
            }
            await this.#protocolClient.ping();
            if (!isCurrent()) return this.#snapshot();
            const handshake = await this.#protocolClient.handshake(this.#config.handshake);
            if (!isCurrent()) return this.#snapshot();
            this.#handshake = handshake;
            this.#metadataChanged();
            if (this.#reverseStatus !== undefined) {
                this.#reverseStatus = {
                    ...this.#reverseStatus,
                    availability: "online",
                    lastErrorCode: undefined,
                    lastErrorMessage: undefined,
                    lastSeenAt: new Date().toISOString(),
                };
            }

            if (shouldEmitTransportLifecycleEvents) {
                await this.#appendEvent("worker.transportConnected");
            }

            if (!isCurrent()) return this.#snapshot();
            return await this.#applyStateUpdate(
                {
                    connectionState: "connected",
                    daemonState: "running",
                    lastErrorCode: undefined,
                    lastErrorMessage: undefined,
                    pid,
                },
                isCurrent,
            );
        } catch (error) {
            // A reply (including failure) belongs to the exact link and
            // refresh that issued it, not whichever gateway is current now.
            if (!isCurrent()) return this.#snapshot();
            const wrappedError = this.#wrapHandshakeError(error);
            const preserveOwner =
                this.#reconnectLoopOwner !== undefined &&
                this.#connectionOwner === this.#reconnectLoopOwner;
            this.#closeTransport(preserveOwner);
            const failureOwner = this.#connectionOwner;
            const isFailureCurrent = () =>
                !this.#closed &&
                this.#connectionOwner === failureOwner &&
                !this.#endpoint.connected;
            this.#handshake = undefined;
            if (this.#config.managementMode === "selfManaged") {
                this.markReverseOffline(wrappedError);
            }
            await this.#applyStateUpdate(
                {
                    connectionState: "failed",
                    daemonState: "running",
                    lastErrorCode: getErrorCode(
                        wrappedError,
                        runtimeErrorCodes.workerHandshakeFailed,
                    ),
                    lastErrorMessage: readErrorMessage(wrappedError),
                    pid,
                },
                isFailureCurrent,
            );
            this.#throwHandshakeError(error, wrappedError);
        }
    }

    async stopSelfManaged(): Promise<InstanceSnapshot> {
        this.#requireSelfManaged();
        if (!this.#endpoint.connected) {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseSelfManagedOffline,
                details: { instance: this.#config.name },
                message: `Reverse instance ${this.#config.name} is offline.`,
                retryable: true,
            });
        }

        await this.#applyStateUpdate({
            connectionState: "connected",
            daemonState: "stopping",
            lastErrorCode: undefined,
            lastErrorMessage: undefined,
        });

        try {
            await this.#protocolClient.stop();
        } catch (error) {
            await this.#applyStateUpdate({
                connectionState: "failed",
                daemonState: "failed",
                lastErrorCode: getErrorCode(error, runtimeErrorCodes.workerStopFailed),
                lastErrorMessage: readErrorMessage(error),
            });
            throw error;
        } finally {
            this.closeTransport();
            this.#handshake = undefined;
            this.markReverseOffline();
        }

        await this.#appendEvent("instance.stopped");
        return await this.#applyStateUpdate({
            connectionState: "disconnected",
            daemonState: "stopped",
            lastErrorCode: undefined,
            lastErrorMessage: undefined,
            pid: undefined,
        });
    }

    markReverseOffline(error?: unknown): void {
        const current = this.#reverseStatus;
        // An already-offline (or never-enrolled) instance has not just been
        // seen. Repeated offline notifications must not invent a last-seen time.
        const lastSeenAt =
            current?.availability === "online" ? new Date().toISOString() : current?.lastSeenAt;
        this.#reverseStatus = {
            availability: "offline",
            enrollmentState: current?.enrollmentState ?? "pending",
            ...(current?.generation === undefined ? {} : { generation: current.generation }),
            ...(error === undefined
                ? {
                      ...(current?.lastErrorCode === undefined
                          ? {}
                          : { lastErrorCode: current.lastErrorCode }),
                      ...(current?.lastErrorMessage === undefined
                          ? {}
                          : { lastErrorMessage: current.lastErrorMessage }),
                  }
                : {
                      lastErrorCode: getErrorCode(
                          error,
                          runtimeErrorCodes.workerTransportDisconnected,
                      ),
                      lastErrorMessage: readErrorMessage(error),
                  }),
            ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
            managementMode: "selfManaged",
        };
        if (current?.availability === "online" || error !== undefined)
            this.#persistReverseHistory();
    }

    #persistReverseHistory(): void {
        this.#historyRevision++;
        const credentialId = this.#reverseCredentialId;
        const status = this.#reverseStatus;
        const store = this.#reverseHistory;
        if (credentialId === undefined || status === undefined || store === undefined) return;
        const history: ReverseConnectionHistory = {
            credentialId,
            lastSeenAt: status.lastSeenAt,
            lastErrorCode: status.lastErrorCode,
            lastErrorMessage: status.lastErrorMessage,
        };
        this.#historyQueue = this.#historyQueue
            .then(() => store.put("latest", history))
            .catch((error) => {
                console.warn("Could not persist Reverse connection history:", error);
            });
    }

    #requireSelfManaged(): void {
        if (this.#config.managementMode === "selfManaged") {
            return;
        }

        throw createRemoteError({
            code: runtimeErrorCodes.reverseInstanceNotReverse,
            details: { instance: this.#config.name },
            message: `Instance ${this.#config.name} is not a reverse instance.`,
            retryable: false,
        });
    }

    async #handleTransportDisconnect(error: unknown): Promise<void> {
        if (this.#intentionalTransportCloseDepth > 0) {
            return;
        }
        const previousOwner = this.#connectionOwner;
        const owner = {};
        this.#connectionOwner = owner;
        this.#disconnectLinkOwner = { current: owner, superseded: previousOwner };
        this.#reconnectLoopOwner = undefined;
        this.#refreshOwner = undefined;
        this.#reverseReadyIdentity = undefined;
        this.#signalReverseState = undefined;
        this.#handshake = undefined;
        const isCurrent = () =>
            this.#connectionOwner === owner && !this.#endpoint.connected && !this.#closed;
        if (this.#config.managementMode === "selfManaged") {
            this.markReverseOffline(error);
            await this.#appendEvent(
                "worker.transportDisconnected",
                toEventData({
                    errorCode: getErrorCode(error, runtimeErrorCodes.workerTransportDisconnected),
                }),
            );
            if (!isCurrent()) return;
            await this.#appendEvent(
                "reverse.disconnected",
                toEventData({
                    errorCode: getErrorCode(error, runtimeErrorCodes.workerTransportDisconnected),
                }),
            );
            await this.#applyStateUpdate(
                {
                    connectionState: "disconnected",
                    // A disconnected transport does not tell us whether the
                    // self-managed remote daemon is alive or stopped.
                    daemonState: "unknown",
                    lastErrorCode: getErrorCode(
                        error,
                        runtimeErrorCodes.workerTransportDisconnected,
                    ),
                    lastErrorMessage: readErrorMessage(error),
                    pid: undefined,
                },
                isCurrent,
            );
            return;
        }

        const daemonState = this.#snapshot().daemonState;
        await this.#appendEvent(
            "worker.transportDisconnected",
            toEventData({
                errorCode: getErrorCode(error, runtimeErrorCodes.workerTransportDisconnected),
            }),
        );

        if (!isCurrent()) return;
        await this.#applyStateUpdate(
            {
                connectionState: daemonState === "running" ? "reconnecting" : "disconnected",
                daemonState,
                lastErrorCode: getErrorCode(error, runtimeErrorCodes.workerTransportDisconnected),
                lastErrorMessage: readErrorMessage(error),
            },
            isCurrent,
        );

        if (daemonState !== "running" || !isCurrent()) {
            return;
        }

        this.#reconnectLoopOwner = owner;
        let attempt = 0;
        try {
            while (isCurrent() && this.#snapshot().daemonState === "running") {
                try {
                    await this.reconnectTransport();
                    if (this.#endpoint.connected || !isCurrent()) {
                        return;
                    }
                } catch {
                    if (!isCurrent() || this.#snapshot().daemonState !== "running") return;
                    if (this.#checkDaemonLiveness !== undefined) {
                        const alive = await this.#checkDaemonLiveness(isCurrent).catch(() => false);
                        if (!alive || !isCurrent() || this.#snapshot().daemonState !== "running") {
                            return;
                        }
                    }
                }
                if (!isCurrent() || this.#snapshot().daemonState !== "running") return;
                const backoffIndex = Math.min(attempt, this.#reconnectBackoffMs.length - 1);
                const retryDelayMs = this.#reconnectBackoffMs[backoffIndex]!;
                attempt += 1;
                await this.#waitReconnectBackoff(retryDelayMs, owner);
            }
        } finally {
            if (this.#reconnectLoopOwner === owner) {
                this.#reconnectLoopOwner = undefined;
            }
        }
    }

    #cancelReconnectDelay(): void {
        const cancel = this.#reconnectDelayCancel;
        this.#reconnectDelayCancel = undefined;
        cancel?.();
    }

    async #waitReconnectBackoff(ms: number, owner: object): Promise<void> {
        if (this.#closed || this.#connectionOwner !== owner) return;
        await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (this.#reconnectDelayCancel === finish) {
                    this.#reconnectDelayCancel = undefined;
                }
                resolve();
            };
            const timer = setTimeout(finish, ms);
            timer.unref();
            this.#reconnectDelayCancel = finish;
        });
    }

    closeTransport(): void {
        this.#closeTransport(false);
    }

    #closeTransport(preserveOwner: boolean): void {
        if (!preserveOwner) {
            this.#connectionOwner = {};
            this.#disconnectLinkOwner = undefined;
            this.#reconnectLoopOwner = undefined;
            this.#cancelReconnectDelay();
        }
        this.#refreshOwner = undefined;
        this.#reverseReadyIdentity = undefined;
        this.#signalReverseState = undefined;
        this.#intentionalTransportCloseDepth += 1;

        try {
            this.#endpoint.disconnect();
            this.#transportConnection.close();
        } finally {
            this.#intentionalTransportCloseDepth -= 1;
        }
    }

    #wrapHandshakeError(error: unknown): unknown {
        return wrapWorkerCommandError(
            error,
            runtimeErrorCodes.workerHandshakeFailed,
            `Worker handshake failed for instance ${this.#config.name}.`,
            this.#config.name,
        );
    }

    #throwHandshakeError(error: unknown, wrappedError: unknown): never {
        if (wrappedError !== error) throw wrappedError;
        if (isKnownErrorCode(error)) throw error;
        throw createRemoteError({
            code: runtimeErrorCodes.workerHandshakeFailed,
            cause: error,
            message: `Worker handshake failed for instance ${this.#config.name}.`,
            retryable: false,
            details: { instance: this.#config.name },
        });
    }
}
