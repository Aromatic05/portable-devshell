import { randomUUID } from "node:crypto";
import {
    artifactErrorCodes,
    controlErrorCodes,
    isArtifactTransferTerminal,
    recoverArtifactTransferStatus,
    runtimeErrorCodes,
    toRemoteErrorBody,
    type ArtifactEventType,
    type ArtifactPayloadDescriptor,
    type ArtifactTransferRecord,
    type ArtifactTransferResult,
    type ArtifactTransferStartInput,
    type WorkerArtifactApi,
    Input,
} from "@portable-devshell/shared";
import {
    ARTIFACT_RECORD_VERSION,
    ArtifactRecordStore,
    applyInstanceSlotMigration,
    artifactRemoteError,
    compactTerminalRecords,
    isInstanceSlotLive,
    matchesAnyInstanceSlot,
    mutateAndPersistRecord,
    resolveInstanceSlotId,
    resolveLiveInstanceName,
    type StoredArtifactTransfer,
} from "./RecordStore.js";
import type { ArtifactOwnershipOptions } from "./Api.js";
import type { ArtifactEventRecorder } from "./Api.js";
import type { RevocationLease } from "../object/Api.js";
import {
    readSourceInstance,
    readTransferPayloadSourceInput,
    requireArtifactEndpoint,
    sourceTypeFromPayload,
    validateTransferStart,
} from "./Source.js";

export interface ArtifactTransferServiceOptions {
    chunkBytes: number;
    commitProbeTimeoutMs?: number;
    directTransfer?: boolean;
    leaseRenewIntervalMs?: number;
    leaseTtlMs?: number;
    recordEvent: ArtifactEventRecorder;
    recordStore: ArtifactRecordStore;
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    resolveInstanceId?: (instanceName: string) => string | undefined;
    resolveInstanceName?: (instanceId: string) => string | undefined;
    schedule?: (task: () => void) => void;
    terminalHistoryLimit: number;
}

const MAX_ARTIFACT_CHUNK_BYTES = 1024 * 1024;
const ARTIFACT_TRANSFER_PAYLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const COMMIT_PROBE_TTL_MS = 30_000;
const COMMIT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSFER_LEASE_TTL_MS = 30_000;
const DEFINITIVE_COMMIT_REJECTION_CODES = new Set<string>([
    "artifact.directoryUnsafe",
    "artifact.hostPathDenied",
    "artifact.invalidReceiveId",
    "artifact.leaseExpired",
    "artifact.payloadInvalid",
    "artifact.quotaExceeded",
    "artifact.receiveAborted",
    "artifact.receiveFailed",
    "artifact.receiveNotFound",
    "artifact.receiveOffsetMismatch",
    "artifact.receiveStateConflict",
    "artifact.storageFailed",
    "artifact.targetChanged",
    "artifact.targetExists",
    "permission_denied",
    "rpc.invalidContext",
    "rpc.invalidParams",
    "tool.cancelled",
    "worker.leaseExpired",
    "worker.leaseRegistryFailed",
    "worker.stopping",
]);

interface InFlightTransferStart {
    readonly authorityInstance: string;
    readonly authorityInstanceId?: string;
    readonly ownerInstanceId?: string;
    retired: boolean;
    readonly sourceInstance: string;
    readonly targetInstance: string;
    readonly targetInstanceId?: string;
    readonly transferId: string;
}

export class ArtifactTransferService {
    readonly #activeStarts = new Set<InFlightTransferStart>();
    readonly #cancelledStarts = new Set<string>();
    readonly #leases = new Map<string, RevocationLease>();
    readonly #options: ArtifactTransferServiceOptions;
    readonly #transferExecutor: ArtifactTransferExecutor;
    readonly #transfers = new Map<string, StoredArtifactTransfer>();
    readonly #transferWaiters = new Map<string, Set<(record: ArtifactTransferRecord) => void>>();
    #generation = 0;
    #initialized = false;
    #cleanupPending = false;

    constructor(options: ArtifactTransferServiceOptions) {
        if (!Number.isInteger(options.chunkBytes) || options.chunkBytes <= 0) {
            throw new TypeError("Artifact chunkBytes must be a positive integer.");
        }
        const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_TRANSFER_LEASE_TTL_MS;
        this.#options = options;
        this.#transferExecutor = new ArtifactTransferExecutor({
            chunkBytes: options.chunkBytes,
            commitProbeTimeoutMs: options.commitProbeTimeoutMs ?? COMMIT_PROBE_TIMEOUT_MS,
            directTransfer: options.directTransfer ?? false,
            emitTransferEvent: (transfer, type) => this.#emitTransferEvent(transfer, type),
            getLease: (id) => this.#leases.get(id),
            getTransfer: (id) => this.#transfers.get(id),
            isRunActive: (generation) => this.#initialized && this.#generation === generation,
            leaseRenewIntervalMs:
                options.leaseRenewIntervalMs ?? Math.max(100, Math.floor(leaseTtlMs / 3)),
            leaseTtlMs,
            onTerminal: (record) => this.#finalizeTerminal(record),
            persistTransfer: (transfer) => this.#options.recordStore.persistTransfer(transfer),
            releaseLease: (id) => this.#releaseLease(id),
            resolveEndpoint: options.resolveEndpoint,
            resolveLiveInstanceName: (name, id, unbound) =>
                resolveLiveInstanceName(name, id, unbound, this.#options.resolveInstanceName),
            schedule: options.schedule ?? ((task) => queueMicrotask(task)),
        });
    }

    async initialize(): Promise<void> {
        if (this.#cleanupPending) await this.stop();
        this.#cleanupPending = true;
        this.#generation += 1;
        this.#transfers.clear();

        const resolveId = this.#options.resolveInstanceId;
        for (const transfer of await this.#options.recordStore.loadTransfers()) {
            const sourceChanged = applyInstanceSlotMigration(
                transfer.record.source.instance,
                transfer.ownerInstanceId,
                isSourceUnbound(transfer),
                resolveId,
                (r) => {
                    if (r.id !== undefined) {
                        transfer.ownerInstanceId = r.id;
                        transfer.record.ownerInstanceId = r.id;
                    } else if (r.unbound) transfer.sourceLegacyUnbound = true;
                },
                transfer.record.ownerInstanceId,
            );
            const targetChanged = applyInstanceSlotMigration(
                transfer.record.target.instance,
                transfer.targetInstanceId,
                isTargetUnbound(transfer),
                resolveId,
                (r) => {
                    if (r.id !== undefined) {
                        transfer.targetInstanceId = r.id;
                        transfer.record.targetInstanceId = r.id;
                    } else if (r.unbound) transfer.targetLegacyUnbound = true;
                },
                transfer.record.targetInstanceId,
            );
            const authorityChanged = applyInstanceSlotMigration(
                transfer.defaultInstance,
                transfer.authorityInstanceId,
                transfer.authorityLegacyUnbound === true,
                resolveId,
                (r) => {
                    if (r.id !== undefined) transfer.authorityInstanceId = r.id;
                    else if (r.unbound) transfer.authorityLegacyUnbound = true;
                },
                undefined,
                [
                    [transfer.record.source.instance, transfer.ownerInstanceId],
                    [transfer.record.target.instance, transfer.targetInstanceId],
                ],
            );

            const contextId = transfer.createdByContextId ?? transfer.record.createdByContextId;
            if (contextId !== undefined) {
                transfer.createdByContextId = contextId;
                transfer.record.createdByContextId = contextId;
            }
            if (sourceChanged || targetChanged || authorityChanged)
                await this.#options.recordStore.persistTransfer(transfer);

            const id = transfer.record.transferId;
            const cancelledInFlight =
                this.#cancelledStarts.has(id) ||
                [...this.#activeStarts].some((e) => e.retired && e.transferId === id);
            if (cancelledInFlight && !isArtifactTransferTerminal(transfer.record.status)) {
                const now = new Date().toISOString();
                transfer.cancelRequested = true;
                transfer.record.status = "cancelled";
                transfer.record.completedAt ??= now;
                transfer.record.updatedAt = now;
                await this.#options.recordStore.persistTransfer(transfer);
            }
            this.#transfers.set(id, transfer);
        }

        this.#initialized = true;
        try {
            for (const transfer of this.#transfers.values()) {
                const recovered = recoverArtifactTransferStatus(transfer.record.status);
                if (recovered === "queued") {
                    if (transfer.requiresAuthorizationLease === true) {
                        await this.#markInterrupted(
                            transfer,
                            "Artifact transfer authorization lease was lost across control restart.",
                        );
                    } else if (!this.#areTransferParticipantsLive(transfer)) {
                        await this.#cancelQueuedTransfer(transfer);
                    } else {
                        this.#transferExecutor.schedule(
                            transfer.record.transferId,
                            this.#generation,
                        );
                    }
                } else if (recovered !== transfer.record.status) {
                    await this.#markInterrupted(
                        transfer,
                        "Artifact transfer was interrupted by control restart.",
                    );
                }
            }
            await this.#compactTerminalHistory();
            this.#cleanupPending = false;
        } catch (error) {
            this.#initialized = false;
            throw error;
        }
    }

    async stop(): Promise<void> {
        if (!this.#initialized && !this.#cleanupPending) return;
        this.#initialized = false;
        this.#cleanupPending = true;
        this.#generation += 1;
        for (const entry of this.#activeStarts) entry.retired = true;
        this.#transferExecutor.cancelAll("Artifact service stopped.");
        await this.#transferExecutor.waitForCommits();
        for (const transfer of this.#transfers.values()) {
            if (
                transfer.record.status !== "queued" &&
                !isArtifactTransferTerminal(transfer.record.status)
            ) {
                await this.#markInterrupted(
                    transfer,
                    "Artifact transfer was interrupted by control shutdown.",
                );
            }
        }
        for (const transferId of [...this.#leases.keys()]) this.#releaseLease(transferId);
        this.#cleanupPending = false;
    }

    async startTransfer(
        input: ArtifactTransferStartInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactTransferResult> {
        this.#assertInitialized();
        validateTransferStart(input);
        const sourceInstance = readSourceInstance(input.instance, defaultInstance);
        requireArtifactEndpoint(this.#options.resolveEndpoint, sourceInstance, defaultInstance);
        requireArtifactEndpoint(
            this.#options.resolveEndpoint,
            input.targetInstance,
            defaultInstance,
        );

        const now = new Date().toISOString();
        const transferId = randomUUID();
        const sourceInput = readTransferPayloadSourceInput(input);
        const resolveId = this.#options.resolveInstanceId;
        const ownerInstanceId = resolveInstanceSlotId(
            sourceInstance,
            ownership?.ownerInstanceId,
            resolveId,
        );
        const targetInstanceId = resolveInstanceSlotId(
            input.targetInstance,
            ownership?.targetInstanceId,
            resolveId,
        );
        const authorityInstanceId = resolveInstanceSlotId(defaultInstance, undefined, resolveId, [
            [sourceInstance, ownerInstanceId],
            [input.targetInstance, targetInstanceId],
        ]);
        const createdByContextId = ownership?.createdByContextId;
        const record: ArtifactTransferRecord = {
            createdAt: now,
            ...(createdByContextId !== undefined ? { createdByContextId } : {}),
            ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
            source: { ...sourceInput, instance: sourceInstance },
            status: "queued",
            target: {
                instance: input.targetInstance,
                path: input.targetPath,
                workspace: input.targetWorkspace,
            },
            ...(targetInstanceId !== undefined ? { targetInstanceId } : {}),
            transferId,
            transferredBytes: 0,
            updatedAt: now,
        };
        const stored: StoredArtifactTransfer = {
            ...(authorityInstanceId !== undefined ? { authorityInstanceId } : {}),
            cancelRequested: false,
            ...(createdByContextId !== undefined ? { createdByContextId } : {}),
            defaultInstance,
            ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
            record,
            request: { ...input },
            ...(ownership?.lease !== undefined ? { requiresAuthorizationLease: true } : {}),
            ...(targetInstanceId !== undefined ? { targetInstanceId } : {}),
            version: ARTIFACT_RECORD_VERSION,
        };

        const lease = ownership?.lease;
        const isLeaseAborted = (): boolean => lease?.signal.aborted === true;
        if (isLeaseAborted()) {
            lease!.dispose();
            throw leaseRevokedError(transferId, lease);
        }

        const startGen = this.#generation;
        const inFlight: InFlightTransferStart = {
            authorityInstance: defaultInstance,
            ...(authorityInstanceId !== undefined ? { authorityInstanceId } : {}),
            ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
            retired: false,
            sourceInstance,
            targetInstance: input.targetInstance,
            ...(targetInstanceId !== undefined ? { targetInstanceId } : {}),
            transferId,
        };
        this.#activeStarts.add(inFlight);
        try {
            await this.#options.recordStore.persistTransfer(stored);
            const leaseAborted = isLeaseAborted();
            if (
                inFlight.retired ||
                !this.#initialized ||
                this.#generation !== startGen ||
                !this.#areTransferParticipantsLive(stored) ||
                leaseAborted
            ) {
                this.#cancelledStarts.add(transferId);
                const cancelledAt = new Date().toISOString();
                stored.cancelRequested = true;
                stored.record.status = "cancelled";
                stored.record.completedAt = cancelledAt;
                stored.record.updatedAt = cancelledAt;
                try {
                    await this.#options.recordStore.persistTransfer(stored);
                } catch (error) {
                    await this.#options.recordStore
                        .deleteTransfer(transferId)
                        .catch(() => undefined);
                    throw error;
                }
                if (
                    this.#initialized &&
                    (this.#generation === startGen || this.#transfers.has(transferId))
                ) {
                    this.#transfers.set(transferId, stored);
                    await this.#finalizeTerminal(stored.record).catch(() => undefined);
                }
                throw leaseAborted
                    ? leaseRevokedError(transferId, lease)
                    : instanceNotFound(defaultInstance);
            }
            this.#transfers.set(transferId, stored);
            if (lease !== undefined) this.#leases.set(transferId, lease);
            this.#transferExecutor.schedule(transferId, this.#generation);
            return { operation: "start", transfer: this.#projectTransferRecord(stored) };
        } catch (error) {
            lease?.dispose();
            this.#leases.delete(transferId);
            throw error;
        } finally {
            this.#activeStarts.delete(inFlight);
        }
    }

    getTransfer(transferId: string): ArtifactTransferRecord {
        this.#assertInitialized();
        const transfer = this.#transfers.get(transferId);
        if (transfer === undefined) throw transferNotFound(transferId);
        return this.#projectTransferRecord(transfer);
    }

    listTransfers(): ArtifactTransferRecord[] {
        this.#assertInitialized();
        return [...this.#transfers.values()]
            .map((t) => this.#projectTransferRecord(t))
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    }

    async retireInstance(instance: string, instanceId?: string): Promise<void> {
        this.#assertInitialized();
        for (const e of this.#activeStarts) {
            if (
                matchesAnyInstanceSlot(
                    [
                        [e.sourceInstance, e.ownerInstanceId],
                        [e.authorityInstance, e.authorityInstanceId],
                        [e.targetInstance, e.targetInstanceId],
                    ],
                    instance,
                    instanceId,
                )
            ) {
                e.retired = true;
            }
        }
        const transferIds = [...this.#transfers.values()]
            .filter(
                (t) =>
                    !isArtifactTransferTerminal(t.record.status) &&
                    matchesAnyInstanceSlot(
                        [
                            [t.record.source.instance, t.ownerInstanceId, isSourceUnbound(t)],
                            [t.defaultInstance, t.authorityInstanceId, t.authorityLegacyUnbound],
                            [t.record.target.instance, t.targetInstanceId, isTargetUnbound(t)],
                        ],
                        instance,
                        instanceId,
                    ),
            )
            .map((t) => t.record.transferId);
        for (const transferId of transferIds) {
            await this.cancelTransfer(transferId);
            await this.#waitForTerminalOrRemoval(transferId);
        }
    }

    async cancelTransfer(transferId: string): Promise<ArtifactTransferResult> {
        this.#assertInitialized();
        const transfer = this.#transfers.get(transferId);
        if (transfer === undefined) throw transferNotFound(transferId);
        if (isArtifactTransferTerminal(transfer.record.status)) {
            return { operation: "cancel", transfer: this.#projectTransferRecord(transfer) };
        }
        if (transfer.record.status === "queued") {
            await this.#cancelQueuedTransfer(transfer);
        } else {
            const now = new Date().toISOString();
            await this.#mutateAndPersist(transfer, () => {
                transfer.cancelRequested = true;
                transfer.record.status = "cancelling";
                transfer.record.updatedAt = now;
            });
            this.#transferExecutor.cancel(transferId);
        }
        return { operation: "cancel", transfer: this.#projectTransferRecord(transfer) };
    }

    async waitForTransfer(transferId: string): Promise<ArtifactTransferRecord> {
        const current = this.getTransfer(transferId);
        return isArtifactTransferTerminal(current.status)
            ? current
            : await this.#enqueueWaiter(transferId);
    }

    async #waitForTerminalOrRemoval(transferId: string): Promise<void> {
        const current = this.#transfers.get(transferId);
        if (current !== undefined && !isArtifactTransferTerminal(current.record.status))
            await this.#enqueueWaiter(transferId);
    }

    #enqueueWaiter(transferId: string): Promise<ArtifactTransferRecord> {
        return new Promise<ArtifactTransferRecord>((resolve) => {
            const waiters = this.#transferWaiters.get(transferId) ?? new Set();
            waiters.add(resolve);
            this.#transferWaiters.set(transferId, waiters);
        });
    }

    async #cancelQueuedTransfer(transfer: StoredArtifactTransfer): Promise<void> {
        const now = new Date().toISOString();
        await this.#mutateAndPersist(transfer, () => {
            transfer.cancelRequested = true;
            transfer.record.status = "cancelled";
            transfer.record.completedAt = now;
            transfer.record.updatedAt = now;
        });
        await this.#emitTransferEvent(transfer, "artifact.transferCancelled");
        await this.#finalizeTerminal(transfer.record);
    }

    async #markInterrupted(transfer: StoredArtifactTransfer, message: string): Promise<void> {
        const now = new Date().toISOString();
        await this.#mutateAndPersist(transfer, () => {
            transfer.record.status = "interrupted";
            transfer.record.completedAt = now;
            transfer.record.updatedAt = now;
            transfer.record.failure = {
                code: artifactErrorCodes.transferInterrupted,
                message,
                retryable: true,
            };
        });
        await this.#transferExecutor.cleanupResources(transfer);
        await this.#emitTransferEvent(transfer, "artifact.transferInterrupted");
        await this.#finalizeTerminal(transfer.record);
    }

    async #emitTransferEvent(
        transfer: StoredArtifactTransfer,
        type: ArtifactEventType,
    ): Promise<void> {
        this.#options.recordEvent(
            transfer.defaultInstance,
            type,
            Input.toJsonValue(transfer.record),
        );
    }

    #resolveTransferWaiters(record: ArtifactTransferRecord): void {
        const waiters = this.#transferWaiters.get(record.transferId);
        if (waiters === undefined) return;
        this.#transferWaiters.delete(record.transferId);
        const stored = this.#transfers.get(record.transferId);
        const projected =
            stored === undefined ? structuredClone(record) : this.#projectTransferRecord(stored);
        for (const resolve of waiters) resolve(projected);
    }

    #releaseLease(transferId: string): void {
        const lease = this.#leases.get(transferId);
        if (lease === undefined) return;
        this.#leases.delete(transferId);
        lease.dispose();
    }

    async #finalizeTerminal(record: ArtifactTransferRecord): Promise<void> {
        this.#releaseLease(record.transferId);
        await this.#compactTerminalHistory();
        this.#resolveTransferWaiters(record);
    }

    async #compactTerminalHistory(): Promise<void> {
        const terminal = [...this.#transfers.values()].filter((t) =>
            isArtifactTransferTerminal(t.record.status),
        );
        await compactTerminalRecords(
            terminal,
            this.#options.terminalHistoryLimit,
            (l, r) =>
                (l.record.completedAt ?? l.record.updatedAt).localeCompare(
                    r.record.completedAt ?? r.record.updatedAt,
                ) || l.record.createdAt.localeCompare(r.record.createdAt),
            (t) => this.#options.recordStore.deleteTransfer(t.record.transferId),
            (t) => this.#transfers.delete(t.record.transferId),
        );
    }

    #mutateAndPersist(transfer: StoredArtifactTransfer, mutate: () => void): Promise<void> {
        return mutateAndPersistRecord(transfer, mutate, (t) =>
            this.#options.recordStore.persistTransfer(t),
        );
    }

    #projectTransferRecord(transfer: StoredArtifactTransfer): ArtifactTransferRecord {
        const record = structuredClone(transfer.record);
        if (transfer.ownerInstanceId !== undefined) {
            record.ownerInstanceId = transfer.ownerInstanceId;
            const liveSource = this.#options.resolveInstanceName?.(transfer.ownerInstanceId);
            if (liveSource !== undefined) record.source.instance = liveSource;
        }
        if (transfer.targetInstanceId !== undefined) {
            record.targetInstanceId = transfer.targetInstanceId;
            const liveTarget = this.#options.resolveInstanceName?.(transfer.targetInstanceId);
            if (liveTarget !== undefined) record.target.instance = liveTarget;
        }
        if (transfer.createdByContextId !== undefined)
            record.createdByContextId = transfer.createdByContextId;
        return record;
    }

    #areTransferParticipantsLive(t: StoredArtifactTransfer): boolean {
        const { resolveInstanceName: byId, resolveInstanceId: byName } = this.#options;
        return (
            isInstanceSlotLive(
                t.record.source.instance,
                t.ownerInstanceId,
                isSourceUnbound(t),
                byId,
                byName,
            ) &&
            isInstanceSlotLive(
                t.defaultInstance,
                t.authorityInstanceId,
                t.authorityLegacyUnbound === true,
                byId,
                byName,
            ) &&
            isInstanceSlotLive(
                t.record.target.instance,
                t.targetInstanceId,
                isTargetUnbound(t),
                byId,
                byName,
            )
        );
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("ArtifactService is not initialized.");
    }
}

const isSourceUnbound = (t: StoredArtifactTransfer): boolean =>
    t.sourceLegacyUnbound === true || (t.legacyUnbound === true && t.ownerInstanceId === undefined);
const isTargetUnbound = (t: StoredArtifactTransfer): boolean =>
    t.targetLegacyUnbound === true ||
    (t.legacyUnbound === true && t.targetInstanceId === undefined);
const transferNotFound = (transferId: string) =>
    artifactRemoteError(artifactErrorCodes.transferNotFound, "Artifact transfer was not found.", {
        transferId,
    });
const instanceNotFound = (instance: string) =>
    artifactRemoteError(controlErrorCodes.instanceNotFound, `Instance ${instance} was not found.`, {
        instance,
    });
const leaseRevokedError = (transferId: string, lease?: RevocationLease) =>
    artifactRemoteError(
        artifactErrorCodes.transferInterrupted,
        lease?.revocationReason ??
            "Artifact transfer authorization lease was revoked before start.",
        { transferId },
    );

interface ArtifactTransferExecutorOptions {
    chunkBytes: number;
    commitProbeTimeoutMs: number;
    directTransfer: boolean;
    emitTransferEvent: (transfer: StoredArtifactTransfer, type: ArtifactEventType) => Promise<void>;
    getLease?: (transferId: string) => RevocationLease | undefined;
    getTransfer: (transferId: string) => StoredArtifactTransfer | undefined;
    isRunActive: (generation: number) => boolean;
    leaseRenewIntervalMs: number;
    leaseTtlMs: number;
    onTerminal: (record: ArtifactTransferRecord) => Promise<void>;
    persistTransfer: (transfer: StoredArtifactTransfer) => Promise<void>;
    releaseLease?: (transferId: string) => void;
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    resolveLiveInstanceName: (
        recordedName: string,
        recordedId: string | undefined,
        legacyUnbound?: boolean,
    ) => string | undefined;
    schedule: (task: () => void) => void;
}

class ArtifactTransferCancelledError extends Error {
    constructor() {
        super("Artifact transfer was cancelled.");
    }
}
class ArtifactServiceStoppedError extends Error {
    constructor() {
        super("Artifact service generation is no longer active.");
    }
}
class AmbiguousCommitOutcomeError extends Error {
    constructor() {
        super(
            "Artifact transfer commit confirmation was lost and target state could not be verified.",
        );
    }
}

interface RunLeaseState {
    committed: boolean;
    targetEndpoint?: WorkerArtifactApi;
    workerLeaseRegistered: boolean;
}

export class ArtifactTransferExecutor {
    readonly #options: ArtifactTransferExecutorOptions;
    readonly #commitBarriers = new Set<Promise<void>>();
    readonly #controllers = new Map<string, AbortController>();
    readonly #runningTransfers = new Set<string>();

    constructor(options: ArtifactTransferExecutorOptions) {
        this.#options = options;
    }

    schedule(transferId: string, generation: number): void {
        this.#options.schedule(() => {
            void this.#run(transferId, generation).catch(() => undefined);
        });
    }
    async waitForCommits(): Promise<void> {
        if (this.#commitBarriers.size > 0) await Promise.all([...this.#commitBarriers]);
    }
    cancel(transferId: string, reason = "Artifact transfer was cancelled."): void {
        this.#controllers.get(transferId)?.abort(reason);
    }
    cancelAll(reason = "Artifact service stopped."): void {
        for (const c of this.#controllers.values()) c.abort(reason);
    }

    async cleanupResources(transfer: StoredArtifactTransfer): Promise<void> {
        const { liveSource, liveTarget } = this.#resolveLiveNames(transfer);
        const sourceEndpoint =
            liveSource === undefined
                ? undefined
                : this.#options.resolveEndpoint(liveSource, transfer.defaultInstance);
        const targetEndpoint =
            liveTarget === undefined
                ? undefined
                : this.#options.resolveEndpoint(liveTarget, transfer.defaultInstance);
        if (transfer.receiveId !== undefined && targetEndpoint !== undefined) {
            await targetEndpoint.abortArtifactReceive(transfer.receiveId).catch(() => undefined);
            transfer.receiveId = undefined;
        }
        await this.#closePayload(transfer, sourceEndpoint);
        await this.#options.persistTransfer(transfer);
    }

    #resolveLiveNames(transfer: StoredArtifactTransfer) {
        return {
            liveAuthority: this.#options.resolveLiveInstanceName(
                transfer.defaultInstance,
                transfer.authorityInstanceId,
                transfer.authorityLegacyUnbound === true,
            ),
            liveSource: this.#options.resolveLiveInstanceName(
                transfer.record.source.instance,
                transfer.ownerInstanceId,
                isSourceUnbound(transfer),
            ),
            liveTarget: this.#options.resolveLiveInstanceName(
                transfer.record.target.instance,
                transfer.targetInstanceId,
                isTargetUnbound(transfer),
            ),
        };
    }

    #nextChunkBytes(totalBytes: number, offsetBytes: number): number {
        return Math.min(
            this.#options.chunkBytes,
            MAX_ARTIFACT_CHUNK_BYTES,
            totalBytes - offsetBytes,
        );
    }

    #attachLeaseMonitor(
        lease: RevocationLease | undefined,
        controller: AbortController,
        state: RunLeaseState,
    ) {
        if (lease === undefined) return { detach: () => undefined, stopTimer: () => undefined };
        let renewInFlight = false;
        const onLeaseAbort = () => {
            controller.abort(
                lease.revocationReason ?? lease.signal.reason ?? "Artifact transfer lease revoked.",
            );
            void state.targetEndpoint?.revokeOperationLease?.(lease.id).catch(() => undefined);
        };
        if (lease.signal.aborted) onLeaseAbort();
        else lease.signal.addEventListener("abort", onLeaseAbort, { once: true });
        const renewTimer = setInterval(() => {
            if (state.committed || controller.signal.aborted) return;
            const renewed = lease.renew(this.#options.leaseTtlMs);
            if (!renewed.allowed) {
                controller.abort(
                    renewed.reason ??
                        lease.revocationReason ??
                        "Artifact transfer lease renewal denied.",
                );
                return;
            }
            if (
                renewInFlight ||
                !state.workerLeaseRegistered ||
                state.targetEndpoint?.renewOperationLease === undefined
            )
                return;
            renewInFlight = true;
            void state.targetEndpoint
                .renewOperationLease(lease.id, this.#options.leaseTtlMs)
                .catch((err: unknown) => {
                    const code = toRemoteErrorBody(err)?.code;
                    if (code === "worker.leaseExpired" || code === "artifact.leaseExpired") {
                        controller.abort("Worker operation lease expired.");
                        void lease.revoke("Worker operation lease expired.");
                    }
                })
                .finally(() => {
                    renewInFlight = false;
                });
        }, this.#options.leaseRenewIntervalMs);
        renewTimer.unref?.();
        return {
            detach: () => {
                clearInterval(renewTimer);
                lease.signal.removeEventListener("abort", onLeaseAbort);
            },
            stopTimer: () => clearInterval(renewTimer),
        };
    }

    async #run(transferId: string, generation: number): Promise<void> {
        if (!this.#options.isRunActive(generation) || this.#runningTransfers.has(transferId))
            return;
        const transfer = this.#options.getTransfer(transferId);
        if (transfer === undefined || transfer.record.status !== "queued") return;

        this.#runningTransfers.add(transferId);
        const controller = new AbortController();
        this.#controllers.set(transferId, controller);
        const lease = this.#options.getLease?.(transferId);
        const signal = controller.signal;
        const leaseState: RunLeaseState = { committed: false, workerLeaseRegistered: false };
        const monitor = this.#attachLeaseMonitor(lease, controller, leaseState);
        let sourceEndpoint: WorkerArtifactApi | undefined;
        let commitBarrier: Promise<void> | undefined;
        let resolveCommitBarrier: (() => void) | undefined;
        let emittedCompleted = false;
        let terminalNotified = false;
        let totalBytes = 0;

        const finalizeCompleted = async (swallowErrors: boolean): Promise<void> => {
            transfer.receiveId = undefined;
            transfer.record.status = "completed";
            transfer.record.completedAt ??= new Date().toISOString();
            transfer.record.updatedAt = transfer.record.completedAt;
            transfer.record.transferredBytes = transfer.record.totalBytes ?? totalBytes;
            transfer.record.failure = undefined;
            await this.#closePayload(transfer, sourceEndpoint);
            if (!swallowErrors) await this.#options.persistTransfer(transfer);
            if (!emittedCompleted) {
                emittedCompleted = true;
                const p = this.#options.emitTransferEvent(transfer, "artifact.transferCompleted");
                await (swallowErrors ? p.catch(() => undefined) : p);
            }
            if (!terminalNotified) {
                terminalNotified = true;
                const p = this.#options.onTerminal(transfer.record);
                await (swallowErrors ? p.catch(() => undefined) : p);
            }
        };

        try {
            this.#throwIfCancelled(transfer, lease, signal);
            const { liveAuthority, liveSource, liveTarget } = this.#resolveLiveNames(transfer);
            if (liveAuthority === undefined) throw instanceNotFound(transfer.defaultInstance);
            if (liveSource === undefined) throw instanceNotFound(transfer.record.source.instance);
            if (liveTarget === undefined) throw instanceNotFound(transfer.record.target.instance);
            sourceEndpoint = requireArtifactEndpoint(
                this.#options.resolveEndpoint,
                liveSource,
                transfer.defaultInstance,
            );
            const targetEndpoint = requireArtifactEndpoint(
                this.#options.resolveEndpoint,
                liveTarget,
                transfer.defaultInstance,
            );
            leaseState.targetEndpoint = targetEndpoint;

            const startedAt = new Date().toISOString();
            transfer.record.status = "preparing";
            transfer.record.startedAt = startedAt;
            transfer.record.updatedAt = startedAt;
            await this.#options.persistTransfer(transfer);
            this.#assertRunActive(generation);
            await this.#options.emitTransferEvent(transfer, "artifact.transferStarted");

            const opened = await sourceEndpoint.openArtifactPayload(
                {
                    ...readTransferPayloadSourceInput(transfer.request),
                    expiresAtMs: Date.now() + ARTIFACT_TRANSFER_PAYLOAD_TTL_MS,
                },
                signal,
            );
            transfer.payloadId = opened.payloadId;
            this.#assertRunActive(generation);
            totalBytes = opened.descriptor.payloadBytes;
            transfer.record.payload = opened.descriptor;
            transfer.record.totalBytes = totalBytes;
            transfer.record.source.type = sourceTypeFromPayload(opened.descriptor);
            transfer.record.updatedAt = new Date().toISOString();
            await this.#options.persistTransfer(transfer);
            this.#assertRunActive(generation);
            this.#throwIfCancelled(transfer, lease, signal);

            const receiveInput = {
                descriptor: opened.descriptor,
                ...(lease === undefined
                    ? {}
                    : { leaseTtlMs: this.#options.leaseTtlMs, operationLeaseId: lease.id }),
                overwrite: transfer.request.overwrite ?? false,
                targetPath: transfer.request.targetPath,
                workspace: transfer.request.targetWorkspace,
            };
            const receive = await targetEndpoint.beginArtifactReceive(receiveInput, signal);
            leaseState.workerLeaseRegistered = lease !== undefined;
            transfer.receiveId = receive.receiveId;
            this.#assertRunActive(generation);
            transfer.record.status = "transferring";
            transfer.record.updatedAt = new Date().toISOString();
            await this.#options.persistTransfer(transfer);
            this.#assertRunActive(generation);

            const receiveId = await this.#transferPayload({
                generation,
                initialOffset: receive.nextOffsetBytes,
                initialReceiveId: receive.receiveId,
                lease,
                liveSource,
                liveTarget,
                payloadId: opened.payloadId,
                receiveInput,
                signal,
                sourceEndpoint,
                targetEndpoint,
                totalBytes,
                transfer,
            });

            for (const status of ["verifying", "committing"] as const) {
                this.#throwIfCancelled(transfer, lease, signal);
                this.#assertRunActive(generation);
                transfer.record.status = status;
                transfer.record.updatedAt = new Date().toISOString();
                await this.#options.persistTransfer(transfer);
            }
            this.#throwIfCancelled(transfer, lease, signal);
            this.#assertRunActive(generation);
            if (this.#resolveLiveNames(transfer).liveAuthority === undefined)
                throw new ArtifactTransferCancelledError();

            commitBarrier = new Promise<void>((resolve) => {
                resolveCommitBarrier = resolve;
            });
            this.#commitBarriers.add(commitBarrier);
            await this.#commitReceive(
                targetEndpoint,
                receiveId,
                transfer,
                opened.descriptor,
                lease,
                signal,
            );
            leaseState.committed = true;
            monitor.stopTimer();
            await finalizeCompleted(false);
        } catch (error) {
            if (leaseState.committed) {
                await finalizeCompleted(true);
                return;
            }
            if (
                !this.#options.isRunActive(generation) ||
                error instanceof ArtifactServiceStoppedError
            ) {
                await this.cleanupResources(transfer);
                return;
            }
            await this.#handleFailure(
                transfer,
                error,
                sourceEndpoint,
                leaseState.targetEndpoint,
                lease,
            );
        } finally {
            monitor.detach();
            await this.#closePayload(transfer, sourceEndpoint);
            this.#runningTransfers.delete(transferId);
            this.#controllers.delete(transferId);
            if (commitBarrier !== undefined) {
                this.#commitBarriers.delete(commitBarrier);
                resolveCommitBarrier?.();
            }
            lease?.dispose();
            this.#options.releaseLease?.(transferId);
        }
    }

    async #transferPayload(ctx: {
        generation: number;
        initialOffset: number;
        initialReceiveId: string;
        lease?: RevocationLease;
        liveSource: string;
        liveTarget: string;
        payloadId: string;
        receiveInput: Parameters<WorkerArtifactApi["beginArtifactReceive"]>[0];
        signal: AbortSignal;
        sourceEndpoint: WorkerArtifactApi;
        targetEndpoint: WorkerArtifactApi;
        totalBytes: number;
        transfer: StoredArtifactTransfer;
    }): Promise<string> {
        const {
            generation,
            lease,
            liveSource,
            liveTarget,
            payloadId,
            receiveInput,
            signal,
            sourceEndpoint,
            targetEndpoint,
            totalBytes,
            transfer,
        } = ctx;
        let receiveId = ctx.initialReceiveId;
        let offsetBytes = ctx.initialOffset;
        let directComplete = false;

        if (
            this.#options.directTransfer &&
            liveSource !== liveTarget &&
            sourceEndpoint.pushArtifactPayloadDirect !== undefined &&
            targetEndpoint.openArtifactDirectReceive !== undefined &&
            targetEndpoint.closeArtifactDirectReceive !== undefined
        ) {
            let receiverId: string | undefined;
            try {
                const direct = await targetEndpoint.openArtifactDirectReceive(
                    { expiresAtMs: Date.now() + 5 * 60_000, receiveId },
                    signal,
                );
                receiverId = direct.receiverId;
                if (direct.urls.length === 0 || direct.nextOffsetBytes !== offsetBytes)
                    throw new Error("Artifact direct receiver returned invalid state.");
                while (offsetBytes < totalBytes) {
                    this.#throwIfCancelled(transfer, lease, signal);
                    const pushed = await sourceEndpoint.pushArtifactPayloadDirect({
                        maxBytes: this.#nextChunkBytes(totalBytes, offsetBytes),
                        offsetBytes,
                        payloadId,
                        urls: direct.urls,
                    });
                    this.#assertRunActive(generation);
                    if (
                        pushed.pushedBytes <= 0 ||
                        pushed.nextOffsetBytes !== offsetBytes + pushed.pushedBytes ||
                        pushed.nextOffsetBytes > totalBytes
                    ) {
                        throw new Error("Artifact direct transfer returned an invalid offset.");
                    }
                    offsetBytes = pushed.nextOffsetBytes;
                    await this.#recordProgress(transfer, offsetBytes);
                    this.#assertRunActive(generation);
                }
                directComplete = true;
            } catch {
                this.#throwIfCancelled(transfer, lease, signal);
                this.#assertRunActive(generation);
                if (receiverId !== undefined) {
                    await targetEndpoint
                        .closeArtifactDirectReceive(receiverId)
                        .catch(() => undefined);
                    receiverId = undefined;
                }
                await targetEndpoint.abortArtifactReceive(receiveId);
                const restarted = await targetEndpoint.beginArtifactReceive(receiveInput, signal);
                receiveId = restarted.receiveId;
                transfer.receiveId = receiveId;
                offsetBytes = restarted.nextOffsetBytes;
                await this.#recordProgress(transfer, offsetBytes);
                this.#assertRunActive(generation);
            } finally {
                if (receiverId !== undefined)
                    await targetEndpoint
                        .closeArtifactDirectReceive(receiverId)
                        .catch(() => undefined);
            }
        }

        if (!directComplete) {
            while (offsetBytes < totalBytes) {
                this.#throwIfCancelled(transfer, lease, signal);
                const chunk = await sourceEndpoint.readArtifactPayload(
                    {
                        maxBytes: this.#nextChunkBytes(totalBytes, offsetBytes),
                        offsetBytes,
                        payloadId,
                    },
                    signal,
                );
                this.#assertRunActive(generation);
                validatePayloadChunk(chunk, offsetBytes, totalBytes);
                const written = await targetEndpoint.writeArtifactReceive(
                    { bytes: chunk.bytes, offsetBytes, receiveId },
                    signal,
                );
                this.#assertRunActive(generation);
                if (written.nextOffsetBytes !== offsetBytes + chunk.returnedBytes) {
                    throw artifactRemoteError(
                        artifactErrorCodes.payloadInvalid,
                        "Artifact receiver returned an unexpected offset.",
                        {
                            actual: written.nextOffsetBytes,
                            expected: offsetBytes + chunk.returnedBytes,
                            transferId: transfer.record.transferId,
                        },
                        true,
                    );
                }
                offsetBytes = written.nextOffsetBytes;
                await this.#recordProgress(transfer, offsetBytes);
                this.#assertRunActive(generation);
            }
        }
        return receiveId;
    }

    async #commitReceive(
        targetEndpoint: WorkerArtifactApi,
        receiveId: string,
        transfer: StoredArtifactTransfer,
        expected: ArtifactPayloadDescriptor,
        lease: RevocationLease | undefined,
        signal: AbortSignal,
    ): Promise<void> {
        try {
            const finished =
                lease === undefined
                    ? await targetEndpoint.finishArtifactReceive(receiveId)
                    : await targetEndpoint.finishArtifactReceive(receiveId, {
                          operationLeaseId: lease.id,
                          signal,
                      });
            if (
                finished.bytes !== expected.payloadBytes ||
                finished.blake3 !== expected.payloadBlake3
            ) {
                throw artifactRemoteError(
                    artifactErrorCodes.payloadInvalid,
                    "Artifact receiver verification result does not match the source payload.",
                    { transferId: transfer.record.transferId },
                );
            }
        } catch (commitError) {
            if (isDefinitiveCommitRejection(commitError)) throw commitError;
            const outcome = await this.#reconcileAmbiguousCommit(
                targetEndpoint,
                transfer,
                expected,
            );
            if (outcome === "committed") return;
            throw outcome === "not-committed" ? commitError : new AmbiguousCommitOutcomeError();
        }
    }

    async #reconcileAmbiguousCommit(
        targetEndpoint: WorkerArtifactApi,
        transfer: StoredArtifactTransfer,
        expected: ArtifactPayloadDescriptor,
    ): Promise<"committed" | "not-committed" | "unknown"> {
        const deadline = Date.now() + this.#options.commitProbeTimeoutMs;
        let probed: Awaited<ReturnType<WorkerArtifactApi["openArtifactPayload"]>> | undefined;
        try {
            probed = await targetEndpoint.openArtifactPayload(
                {
                    expiresAtMs: Date.now() + COMMIT_PROBE_TTL_MS,
                    path: transfer.request.targetPath,
                    workspace: transfer.request.targetWorkspace,
                },
                AbortSignal.timeout(Math.max(1, deadline - Date.now())),
            );
            const matched =
                expected.type === "directoryArchive"
                    ? probed.descriptor.type === "directoryArchive" &&
                      probed.descriptor.manifestBlake3 === expected.manifestBlake3 &&
                      probed.descriptor.entryCount === expected.entryCount &&
                      probed.descriptor.logicalBytes === expected.logicalBytes
                    : probed.descriptor.type !== "directoryArchive" &&
                      probed.descriptor.payloadBytes === expected.payloadBytes &&
                      probed.descriptor.payloadBlake3 === expected.payloadBlake3;
            return matched ? "committed" : "not-committed";
        } catch {
            return "unknown";
        } finally {
            if (probed !== undefined) {
                const closeRemaining = Math.max(0, deadline - Date.now());
                const closePromise = targetEndpoint
                    .closeArtifactPayload(probed.payloadId)
                    .catch(() => undefined);
                if (closeRemaining > 0) {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    await Promise.race([
                        closePromise,
                        new Promise<void>((resolve) => {
                            timer = setTimeout(resolve, closeRemaining);
                            timer.unref?.();
                        }),
                    ]).finally(() => {
                        if (timer !== undefined) clearTimeout(timer);
                    });
                }
            }
        }
    }

    async #recordProgress(transfer: StoredArtifactTransfer, offsetBytes: number): Promise<void> {
        transfer.record.transferredBytes = offsetBytes;
        transfer.record.updatedAt = new Date().toISOString();
        await this.#options.persistTransfer(transfer);
        await this.#options.emitTransferEvent(transfer, "artifact.transferProgress");
    }

    async #handleFailure(
        transfer: StoredArtifactTransfer,
        error: unknown,
        sourceEndpoint?: WorkerArtifactApi,
        targetEndpoint?: WorkerArtifactApi,
        lease?: RevocationLease,
    ): Promise<void> {
        if (transfer.receiveId !== undefined && targetEndpoint !== undefined) {
            await targetEndpoint.abortArtifactReceive(transfer.receiveId).catch(() => undefined);
            transfer.receiveId = undefined;
        }
        const now = new Date().toISOString();
        const ambiguous = error instanceof AmbiguousCommitOutcomeError;
        const cancelled =
            !ambiguous &&
            (error instanceof ArtifactTransferCancelledError ||
                transfer.cancelRequested ||
                lease?.signal.aborted === true);
        transfer.record.status = cancelled ? "cancelled" : "failed";
        transfer.record.completedAt = now;
        transfer.record.updatedAt = now;
        transfer.record.failure = cancelled
            ? undefined
            : ambiguous
              ? {
                    code: artifactErrorCodes.transferInterrupted,
                    message:
                        "Artifact transfer commit confirmation was lost and target state could not be verified.",
                    retryable: true,
                }
              : failureFromError(error);
        await this.#options.persistTransfer(transfer);
        await this.#options.emitTransferEvent(
            transfer,
            cancelled ? "artifact.transferCancelled" : "artifact.transferFailed",
        );
        await this.#closePayload(transfer, sourceEndpoint);
        await this.#options.onTerminal(transfer.record);
    }

    async #closePayload(
        transfer: StoredArtifactTransfer,
        sourceEndpoint: WorkerArtifactApi | undefined,
    ): Promise<void> {
        if (transfer.payloadId === undefined || sourceEndpoint === undefined) return;
        try {
            await sourceEndpoint.closeArtifactPayload(transfer.payloadId);
            transfer.payloadId = undefined;
            await this.#options.persistTransfer(transfer);
        } catch {
            // Keep the persisted payload id for restart cleanup.
        }
    }

    #throwIfCancelled(
        transfer: StoredArtifactTransfer,
        lease?: RevocationLease,
        signal?: AbortSignal,
    ): void {
        if (
            transfer.cancelRequested ||
            transfer.record.status === "cancelling" ||
            lease?.signal.aborted === true ||
            signal?.aborted === true
        ) {
            throw new ArtifactTransferCancelledError();
        }
    }

    #assertRunActive(generation: number): void {
        if (!this.#options.isRunActive(generation)) throw new ArtifactServiceStoppedError();
    }
}

function validatePayloadChunk(
    chunk: { offsetBytes: number; returnedBytes: number; totalBytes: number },
    expectedOffset: number,
    totalBytes: number,
): void {
    if (
        chunk.offsetBytes !== expectedOffset ||
        chunk.totalBytes !== totalBytes ||
        chunk.returnedBytes <= 0 ||
        chunk.returnedBytes > totalBytes - expectedOffset
    ) {
        throw artifactRemoteError(
            artifactErrorCodes.payloadInvalid,
            "Artifact source returned an invalid payload chunk.",
            undefined,
            true,
        );
    }
}

const isDefinitiveCommitRejection = (error: unknown): boolean => {
    const body = toRemoteErrorBody(error);
    return body !== undefined && DEFINITIVE_COMMIT_REJECTION_CODES.has(body.code);
};

function failureFromError(error: unknown) {
    const body = toRemoteErrorBody(error);
    return body !== undefined
        ? { code: body.code, message: body.message, retryable: body.retryable }
        : {
              code: runtimeErrorCodes.providerFailed,
              message: error instanceof Error ? error.message : String(error),
              retryable: true,
          };
}
