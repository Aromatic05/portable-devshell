import { randomUUID } from "node:crypto";
import {
    artifactErrorCodes,
    controlErrorCodes,
    createRemoteError,
    isArtifactTransferTerminal,
    recoverArtifactTransferStatus,
    runtimeErrorCodes,
    toRemoteErrorBody,
} from "@portable-devshell/shared";
import type {
    ArtifactEventType,
    ArtifactPayloadDescriptor,
    ArtifactTransferRecord,
    ArtifactTransferResult,
    ArtifactTransferStartInput,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import {
    ARTIFACT_RECORD_VERSION,
    ArtifactRecordStore,
    matchesArtifactInstance,
    migrateInstanceSlot,
    resolveLiveInstanceName,
    toJsonValue,
    type StoredArtifactTransfer,
} from "./RecordStore.js";
import type { ArtifactOwnershipOptions } from "./Api.js";
import type { ArtifactEventRecorder } from "./EventLog.js";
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
        const leaseRenewIntervalMs =
            options.leaseRenewIntervalMs ?? Math.max(100, Math.floor(leaseTtlMs / 3));
        this.#options = options;
        this.#transferExecutor = new ArtifactTransferExecutor({
            chunkBytes: options.chunkBytes,
            commitProbeTimeoutMs: options.commitProbeTimeoutMs ?? COMMIT_PROBE_TIMEOUT_MS,
            directTransfer: options.directTransfer ?? false,
            emitTransferEvent: async (transfer, type) =>
                await this.#emitTransferEvent(transfer, type),
            getLease: (transferId) => this.#leases.get(transferId),
            getTransfer: (transferId) => this.#transfers.get(transferId),
            isRunActive: (generation) =>
                this.#initialized && this.#generation === generation,
            leaseRenewIntervalMs,
            leaseTtlMs,
            onTerminal: async (record) => await this.#finalizeTerminal(record),
            persistTransfer: async (transfer) =>
                await this.#options.recordStore.persistTransfer(transfer),
            releaseLease: (transferId) => this.#releaseLease(transferId),
            resolveEndpoint: options.resolveEndpoint,
            resolveLiveInstanceName: (recordedName, recordedId, legacyUnbound) =>
                resolveLiveInstanceName(
                    recordedName,
                    recordedId,
                    legacyUnbound,
                    this.#options.resolveInstanceName,
                ),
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
            const source = migrateInstanceSlot(
                transfer.record.source.instance,
                transfer.ownerInstanceId,
                isSourceUnbound(transfer),
                resolveId,
                transfer.record.ownerInstanceId,
            );
            if (source.id !== undefined) {
                transfer.ownerInstanceId = source.id;
                transfer.record.ownerInstanceId = source.id;
            } else if (source.unbound) {
                transfer.sourceLegacyUnbound = true;
            }
            const target = migrateInstanceSlot(
                transfer.record.target.instance,
                transfer.targetInstanceId,
                isTargetUnbound(transfer),
                resolveId,
                transfer.record.targetInstanceId,
            );
            if (target.id !== undefined) {
                transfer.targetInstanceId = target.id;
                transfer.record.targetInstanceId = target.id;
            } else if (target.unbound) {
                transfer.targetLegacyUnbound = true;
            }
            const authority = migrateInstanceSlot(
                transfer.defaultInstance,
                transfer.authorityInstanceId,
                transfer.authorityLegacyUnbound === true,
                resolveId === undefined
                    ? undefined
                    : (name) =>
                          name === transfer.record.source.instance &&
                          transfer.ownerInstanceId !== undefined
                              ? transfer.ownerInstanceId
                              : name === transfer.record.target.instance &&
                                  transfer.targetInstanceId !== undefined
                                ? transfer.targetInstanceId
                                : resolveId(name),
            );
            if (authority.id !== undefined) transfer.authorityInstanceId = authority.id;
            else if (authority.unbound) transfer.authorityLegacyUnbound = true;

            const contextId =
                transfer.createdByContextId ?? transfer.record.createdByContextId;
            if (contextId !== undefined) {
                transfer.createdByContextId = contextId;
                transfer.record.createdByContextId = contextId;
            }
            if (source.changed || target.changed || authority.changed) {
                await this.#options.recordStore.persistTransfer(transfer);
            }
            const id = transfer.record.transferId;
            const cancelledInFlight =
                this.#cancelledStarts.has(id) ||
                [...this.#activeStarts].some(
                    (entry) => entry.retired && entry.transferId === id,
                );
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
                        continue;
                    }
                    if (!this.#areTransferParticipantsLive(transfer)) {
                        const now = new Date().toISOString();
                        await this.#mutateAndPersist(transfer, () => {
                            transfer.cancelRequested = true;
                            transfer.record.status = "cancelled";
                            transfer.record.completedAt = now;
                            transfer.record.updatedAt = now;
                        });
                        await this.#emitTransferEvent(transfer, "artifact.transferCancelled");
                        await this.#finalizeTerminal(transfer.record);
                        continue;
                    }
                    this.#scheduleTransfer(transfer.record.transferId);
                    continue;
                }
                if (recovered === transfer.record.status) continue;
                await this.#markInterrupted(
                    transfer,
                    "Artifact transfer was interrupted by control restart.",
                );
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
                transfer.record.status === "queued" ||
                isArtifactTransferTerminal(transfer.record.status)
            ) {
                continue;
            }
            await this.#markInterrupted(
                transfer,
                "Artifact transfer was interrupted by control shutdown.",
            );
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
        requireArtifactEndpoint(this.#options.resolveEndpoint, input.targetInstance, defaultInstance);

        const now = new Date().toISOString();
        const transferId = randomUUID();
        const sourceInput = readTransferPayloadSourceInput(input);
        const resolveId = this.#options.resolveInstanceId;
        const ownerInstanceId =
            ownership?.ownerInstanceId ??
            (sourceInstance === "host" ? undefined : resolveId?.(sourceInstance));
        const targetInstanceId =
            ownership?.targetInstanceId ??
            (input.targetInstance === "host" ? undefined : resolveId?.(input.targetInstance));
        const authorityInstanceId =
            defaultInstance === "host"
                ? undefined
                : defaultInstance === sourceInstance && ownerInstanceId !== undefined
                  ? ownerInstanceId
                  : defaultInstance === input.targetInstance && targetInstanceId !== undefined
                    ? targetInstanceId
                    : resolveId?.(defaultInstance);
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
        const isLeaseAborted = () => lease?.signal.aborted === true;
        if (isLeaseAborted()) {
            lease?.dispose();
            throw createRemoteError({
                code: artifactErrorCodes.transferInterrupted,
                message:
                    lease?.revocationReason ??
                    "Artifact transfer authorization lease was revoked before start.",
                retryable: false,
                details: { transferId },
            });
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
                if (leaseAborted) {
                    throw createRemoteError({
                        code: artifactErrorCodes.transferInterrupted,
                        message:
                            ownership?.lease?.revocationReason ??
                            "Artifact transfer authorization lease was revoked before start.",
                        retryable: false,
                        details: { transferId },
                    });
                }
                throw instanceNotFound(defaultInstance);
            }
            this.#transfers.set(transferId, stored);
            if (ownership?.lease !== undefined) this.#leases.set(transferId, ownership.lease);
            this.#scheduleTransfer(transferId);
            return { operation: "start", transfer: this.#projectTransferRecord(stored) };
        } catch (error) {
            ownership?.lease?.dispose();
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
            .map((transfer) => this.#projectTransferRecord(transfer))
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    }

    async retireInstance(instance: string, instanceId?: string): Promise<void> {
        this.#assertInitialized();
        for (const entry of this.#activeStarts) {
            if (
                matchesArtifactInstance(entry.sourceInstance, entry.ownerInstanceId, false, instance, instanceId) ||
                matchesArtifactInstance(entry.authorityInstance, entry.authorityInstanceId, false, instance, instanceId) ||
                matchesArtifactInstance(entry.targetInstance, entry.targetInstanceId, false, instance, instanceId)
            ) {
                entry.retired = true;
            }
        }
        const transferIds = [...this.#transfers.values()]
            .filter(
                (t) =>
                    !isArtifactTransferTerminal(t.record.status) &&
                    (matchesArtifactInstance(t.record.source.instance, t.ownerInstanceId, isSourceUnbound(t), instance, instanceId) ||
                        matchesArtifactInstance(t.defaultInstance, t.authorityInstanceId, t.authorityLegacyUnbound === true, instance, instanceId) ||
                        matchesArtifactInstance(t.record.target.instance, t.targetInstanceId, isTargetUnbound(t), instance, instanceId)),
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
        const now = new Date().toISOString();
        if (transfer.record.status === "queued") {
            await this.#mutateAndPersist(transfer, () => {
                transfer.cancelRequested = true;
                transfer.record.status = "cancelled";
                transfer.record.completedAt = now;
                transfer.record.updatedAt = now;
            });
            await this.#emitTransferEvent(transfer, "artifact.transferCancelled");
            await this.#finalizeTerminal(transfer.record);
        } else {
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
        if (isArtifactTransferTerminal(current.status)) return current;
        return await this.#enqueueWaiter(transferId);
    }

    async #waitForTerminalOrRemoval(transferId: string): Promise<void> {
        const current = this.#transfers.get(transferId);
        if (current === undefined || isArtifactTransferTerminal(current.record.status)) return;
        await this.#enqueueWaiter(transferId);
    }

    #enqueueWaiter(transferId: string): Promise<ArtifactTransferRecord> {
        return new Promise<ArtifactTransferRecord>((resolve) => {
            const waiters = this.#transferWaiters.get(transferId) ?? new Set();
            waiters.add(resolve);
            this.#transferWaiters.set(transferId, waiters);
        });
    }

    #scheduleTransfer(transferId: string): void {
        this.#transferExecutor.schedule(transferId, this.#generation);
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
        // Artifact owns its own global event sequence; runtime events exclude artifact.*.
        this.#options.recordEvent(transfer.defaultInstance, type, toJsonValue(transfer.record));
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
        const terminal = [...this.#transfers.values()]
            .filter((transfer) => isArtifactTransferTerminal(transfer.record.status))
            .sort((left, right) => {
                const terminalAt = (
                    left.record.completedAt ?? left.record.updatedAt
                ).localeCompare(right.record.completedAt ?? right.record.updatedAt);
                return terminalAt === 0
                    ? left.record.createdAt.localeCompare(right.record.createdAt)
                    : terminalAt;
            });
        while (terminal.length > this.#options.terminalHistoryLimit) {
            const transfer = terminal.shift()!;
            try {
                await this.#options.recordStore.deleteTransfer(transfer.record.transferId);
            } catch {
                return;
            }
            this.#transfers.delete(transfer.record.transferId);
        }
    }

    async #mutateAndPersist(transfer: StoredArtifactTransfer, mutate: () => void): Promise<void> {
        const previous = structuredClone(transfer);
        mutate();
        try {
            await this.#options.recordStore.persistTransfer(transfer);
        } catch (error) {
            restoreStoredTransfer(transfer, previous);
            throw error;
        }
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
        if (transfer.createdByContextId !== undefined) {
            record.createdByContextId = transfer.createdByContextId;
        }
        return record;
    }

    #isSlotLive(
        recordedName: string,
        recordedId: string | undefined,
        unbound: boolean,
    ): boolean {
        if (recordedName === "host") return true;
        if (unbound && recordedId === undefined) return false;
        if (recordedId === undefined) return true;
        if (this.#options.resolveInstanceName !== undefined) {
            return this.#options.resolveInstanceName(recordedId) !== undefined;
        }
        if (this.#options.resolveInstanceId !== undefined) {
            const liveId = this.#options.resolveInstanceId(recordedName);
            return (
                liveId !== undefined &&
                liveId.trim().toLowerCase() === recordedId.trim().toLowerCase()
            );
        }
        return true;
    }

    #areTransferParticipantsLive(transfer: StoredArtifactTransfer): boolean {
        return (
            this.#isSlotLive(transfer.record.source.instance, transfer.ownerInstanceId, isSourceUnbound(transfer)) &&
            this.#isSlotLive(transfer.defaultInstance, transfer.authorityInstanceId, transfer.authorityLegacyUnbound === true) &&
            this.#isSlotLive(transfer.record.target.instance, transfer.targetInstanceId, isTargetUnbound(transfer))
        );
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("ArtifactService is not initialized.");
    }
}

function isSourceUnbound(transfer: StoredArtifactTransfer): boolean {
    return (
        transfer.sourceLegacyUnbound === true ||
        (transfer.legacyUnbound === true && transfer.ownerInstanceId === undefined)
    );
}

function isTargetUnbound(transfer: StoredArtifactTransfer): boolean {
    return (
        transfer.targetLegacyUnbound === true ||
        (transfer.legacyUnbound === true && transfer.targetInstanceId === undefined)
    );
}

function restoreStoredTransfer(
    target: StoredArtifactTransfer,
    previous: StoredArtifactTransfer,
): void {
    for (const key of Object.keys(target) as Array<keyof StoredArtifactTransfer>) {
        delete target[key];
    }
    for (const [key, value] of Object.entries(structuredClone(previous))) {
        if (value !== undefined) (target as unknown as Record<string, unknown>)[key] = value;
    }
}

function transferNotFound(transferId: string) {
    return createRemoteError({
        code: artifactErrorCodes.transferNotFound,
        message: "Artifact transfer was not found.",
        retryable: false,
        details: { transferId },
    });
}

function instanceNotFound(instance: string) {
    return createRemoteError({
        code: controlErrorCodes.instanceNotFound,
        details: { instance },
        message: `Instance ${instance} was not found.`,
        retryable: false,
    });
}

interface ArtifactTransferExecutorOptions {
    chunkBytes: number;
    commitProbeTimeoutMs: number;
    directTransfer: boolean;
    emitTransferEvent: (
        transfer: StoredArtifactTransfer,
        type: ArtifactEventType,
    ) => Promise<void>;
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
    constructor() { super("Artifact transfer was cancelled."); }
}

class ArtifactServiceStoppedError extends Error {
    constructor() { super("Artifact service generation is no longer active."); }
}

class AmbiguousCommitOutcomeError extends Error {
    constructor() {
        super("Artifact transfer commit confirmation was lost and target state could not be verified.");
    }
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
        for (const controller of this.#controllers.values()) controller.abort(reason);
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
        return Math.min(this.#options.chunkBytes, MAX_ARTIFACT_CHUNK_BYTES, totalBytes - offsetBytes);
    }

    async #run(transferId: string, generation: number): Promise<void> {
        if (!this.#options.isRunActive(generation) || this.#runningTransfers.has(transferId)) return;
        const transfer = this.#options.getTransfer(transferId);
        if (transfer === undefined || transfer.record.status !== "queued") return;

        this.#runningTransfers.add(transferId);
        const controller = new AbortController();
        this.#controllers.set(transferId, controller);
        const lease = this.#options.getLease?.(transferId);
        const signal = controller.signal;
        let sourceEndpoint: WorkerArtifactApi | undefined;
        let targetEndpoint: WorkerArtifactApi | undefined;
        let commitBarrier: Promise<void> | undefined;
        let resolveCommitBarrier: (() => void) | undefined;
        let committed = false;
        let emittedCompleted = false;
        let terminalNotified = false;
        let workerLeaseRegistered = false;
        let renewInFlight = false;
        const onLeaseAbort =
            lease === undefined
                ? undefined
                : () => {
                      controller.abort(
                          lease.revocationReason ??
                              lease.signal.reason ??
                              "Artifact transfer lease revoked.",
                      );
                      if (targetEndpoint !== undefined) {
                          void targetEndpoint
                              .revokeOperationLease?.(lease.id)
                              .catch(() => undefined);
                      }
                  };
        if (lease !== undefined && onLeaseAbort !== undefined) {
            if (lease.signal.aborted) onLeaseAbort();
            else lease.signal.addEventListener("abort", onLeaseAbort, { once: true });
        }
        const renewTimer =
            lease === undefined
                ? undefined
                : setInterval(() => {
                      if (committed || signal.aborted) return;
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
                          !workerLeaseRegistered ||
                          targetEndpoint?.renewOperationLease === undefined
                      ) {
                          return;
                      }
                      renewInFlight = true;
                      void targetEndpoint
                          .renewOperationLease(lease.id, this.#options.leaseTtlMs)
                          .catch((err: unknown) => {
                              const code = toRemoteErrorBody(err)?.code;
                              if (
                                  code === "worker.leaseExpired" ||
                                  code === "artifact.leaseExpired"
                              ) {
                                  controller.abort("Worker operation lease expired.");
                                  void lease.revoke("Worker operation lease expired.");
                              }
                          })
                          .finally(() => {
                              renewInFlight = false;
                          });
                  }, this.#options.leaseRenewIntervalMs);
        renewTimer?.unref?.();
        try {
            this.#throwIfCancelled(transfer, lease, signal);
            const { liveAuthority, liveSource, liveTarget } = this.#resolveLiveNames(transfer);
            if (liveAuthority === undefined) throw instanceNotFound(transfer.defaultInstance);
            if (liveSource === undefined) throw instanceNotFound(transfer.record.source.instance);
            if (liveTarget === undefined) throw instanceNotFound(transfer.record.target.instance);
            sourceEndpoint = requireArtifactEndpoint(
                this.#options.resolveEndpoint, liveSource, transfer.defaultInstance,
            );
            targetEndpoint = requireArtifactEndpoint(
                this.#options.resolveEndpoint, liveTarget, transfer.defaultInstance,
            );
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
            transfer.record.payload = opened.descriptor;
            transfer.record.totalBytes = opened.descriptor.payloadBytes;
            transfer.record.source.type = sourceTypeFromPayload(opened.descriptor);
            transfer.record.updatedAt = new Date().toISOString();
            await this.#options.persistTransfer(transfer);
            this.#assertRunActive(generation);
            this.#throwIfCancelled(transfer, lease, signal);

            const receiveInput = {
                descriptor: opened.descriptor,
                ...(lease === undefined
                    ? {}
                    : {
                          leaseTtlMs: this.#options.leaseTtlMs,
                          operationLeaseId: lease.id,
                      }),
                overwrite: transfer.request.overwrite ?? false,
                targetPath: transfer.request.targetPath,
                workspace: transfer.request.targetWorkspace,
            };
            const receive = await targetEndpoint.beginArtifactReceive(receiveInput, signal);
            workerLeaseRegistered = lease !== undefined;
            transfer.receiveId = receive.receiveId;
            this.#assertRunActive(generation);
            transfer.record.status = "transferring";
            transfer.record.updatedAt = new Date().toISOString();
            await this.#options.persistTransfer(transfer);
            this.#assertRunActive(generation);

            let receiveId = receive.receiveId;
            let offsetBytes = receive.nextOffsetBytes;
            let directComplete = false;
            const totalBytes = opened.descriptor.payloadBytes;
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
                    if (direct.urls.length === 0 || direct.nextOffsetBytes !== offsetBytes) {
                        throw new Error("Artifact direct receiver returned invalid state.");
                    }
                    while (offsetBytes < totalBytes) {
                        this.#throwIfCancelled(transfer, lease, signal);
                        const pushed = await sourceEndpoint.pushArtifactPayloadDirect({
                            maxBytes: this.#nextChunkBytes(totalBytes, offsetBytes),
                            offsetBytes,
                            payloadId: opened.payloadId,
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
                    if (receiverId !== undefined) {
                        await targetEndpoint
                            .closeArtifactDirectReceive(receiverId)
                            .catch(() => undefined);
                    }
                }
            }

            if (!directComplete) {
                while (offsetBytes < totalBytes) {
                    this.#throwIfCancelled(transfer, lease, signal);
                    const chunk = await sourceEndpoint.readArtifactPayload(
                        {
                            maxBytes: this.#nextChunkBytes(totalBytes, offsetBytes),
                            offsetBytes,
                            payloadId: opened.payloadId,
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
                        throw createRemoteError({
                            code: artifactErrorCodes.payloadInvalid,
                            message: "Artifact receiver returned an unexpected offset.",
                            retryable: true,
                            details: {
                                actual: written.nextOffsetBytes,
                                expected: offsetBytes + chunk.returnedBytes,
                                transferId,
                            },
                        });
                    }
                    offsetBytes = written.nextOffsetBytes;
                    await this.#recordProgress(transfer, offsetBytes);
                    this.#assertRunActive(generation);
                }
            }

            for (const status of ["verifying", "committing"] as const) {
                this.#throwIfCancelled(transfer, lease, signal);
                this.#assertRunActive(generation);
                transfer.record.status = status;
                transfer.record.updatedAt = new Date().toISOString();
                await this.#options.persistTransfer(transfer);
            }
            this.#throwIfCancelled(transfer, lease, signal);
            this.#assertRunActive(generation);
            if (this.#resolveLiveNames(transfer).liveAuthority === undefined) {
                throw new ArtifactTransferCancelledError();
            }
            commitBarrier = new Promise<void>((resolve) => { resolveCommitBarrier = resolve; });
            this.#commitBarriers.add(commitBarrier);
            let finished: { blake3: string; bytes: number; receiveId: string; targetPath: string };
            try {
                finished =
                    lease === undefined
                        ? await targetEndpoint.finishArtifactReceive(receiveId)
                        : await targetEndpoint.finishArtifactReceive(receiveId, {
                              operationLeaseId: lease.id,
                              signal,
                          });
                if (
                    finished.bytes !== totalBytes ||
                    finished.blake3 !== opened.descriptor.payloadBlake3
                ) {
                    throw createRemoteError({
                        code: artifactErrorCodes.payloadInvalid,
                        message:
                            "Artifact receiver verification result does not match the source payload.",
                        retryable: false,
                        details: { transferId },
                    });
                }
                committed = true;
            } catch (commitError) {
                if (isDefinitiveCommitRejection(commitError)) throw commitError;
                const outcome = await this.#reconcileAmbiguousCommit(
                    targetEndpoint,
                    transfer,
                    opened.descriptor,
                );
                if (outcome === "committed") {
                    committed = true;
                    finished = {
                        blake3: opened.descriptor.payloadBlake3,
                        bytes: totalBytes,
                        receiveId,
                        targetPath: transfer.request.targetPath,
                    };
                } else if (outcome === "not-committed") {
                    throw commitError;
                } else {
                    throw new AmbiguousCommitOutcomeError();
                }
            }
            if (renewTimer !== undefined) clearInterval(renewTimer);
            transfer.receiveId = undefined;
            transfer.record.status = "completed";
            transfer.record.completedAt = new Date().toISOString();
            transfer.record.updatedAt = transfer.record.completedAt;
            transfer.record.transferredBytes = totalBytes;
            transfer.record.failure = undefined;
            await this.#closePayload(transfer, sourceEndpoint);
            await this.#options.persistTransfer(transfer);
            emittedCompleted = true;
            await this.#options.emitTransferEvent(transfer, "artifact.transferCompleted");
            terminalNotified = true;
            await this.#options.onTerminal(transfer.record);
        } catch (error) {
            if (committed) {
                transfer.receiveId = undefined;
                transfer.record.status = "completed";
                transfer.record.completedAt ??= new Date().toISOString();
                transfer.record.updatedAt = transfer.record.completedAt;
                transfer.record.transferredBytes =
                    transfer.record.totalBytes ?? transfer.record.transferredBytes;
                transfer.record.failure = undefined;
                await this.#closePayload(transfer, sourceEndpoint);
                if (!emittedCompleted) {
                    emittedCompleted = true;
                    await this.#options
                        .emitTransferEvent(transfer, "artifact.transferCompleted")
                        .catch(() => undefined);
                }
                if (!terminalNotified) {
                    terminalNotified = true;
                    await this.#options.onTerminal(transfer.record).catch(() => undefined);
                }
                return;
            }
            if (
                !this.#options.isRunActive(generation) ||
                error instanceof ArtifactServiceStoppedError
            ) {
                await this.cleanupResources(transfer);
                return;
            }
            await this.#handleFailure(transfer, error, sourceEndpoint, targetEndpoint, lease);
        } finally {
            if (renewTimer !== undefined) clearInterval(renewTimer);
            if (lease !== undefined && onLeaseAbort !== undefined) {
                lease.signal.removeEventListener("abort", onLeaseAbort);
            }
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

    async #reconcileAmbiguousCommit(
        targetEndpoint: WorkerArtifactApi,
        transfer: StoredArtifactTransfer,
        expected: ArtifactPayloadDescriptor,
    ): Promise<"committed" | "not-committed" | "unknown"> {
        const deadline = Date.now() + this.#options.commitProbeTimeoutMs;
        let probed: Awaited<ReturnType<WorkerArtifactApi["openArtifactPayload"]>> | undefined;
        try {
            const openRemaining = Math.max(1, deadline - Date.now());
            probed = await targetEndpoint.openArtifactPayload(
                {
                    expiresAtMs: Date.now() + COMMIT_PROBE_TTL_MS,
                    path: transfer.request.targetPath,
                    workspace: transfer.request.targetWorkspace,
                },
                AbortSignal.timeout(openRemaining),
            );
            if (expected.type === "directoryArchive") {
                return probed.descriptor.type === "directoryArchive" &&
                    probed.descriptor.manifestBlake3 === expected.manifestBlake3 &&
                    probed.descriptor.entryCount === expected.entryCount &&
                    probed.descriptor.logicalBytes === expected.logicalBytes
                    ? "committed"
                    : "not-committed";
            }
            return probed.descriptor.type !== "directoryArchive" &&
                probed.descriptor.payloadBytes === expected.payloadBytes &&
                probed.descriptor.payloadBlake3 === expected.payloadBlake3
                ? "committed"
                : "not-committed";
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
        throw createRemoteError({
            code: artifactErrorCodes.payloadInvalid,
            message: "Artifact source returned an invalid payload chunk.",
            retryable: true,
        });
    }
}

function isDefinitiveCommitRejection(error: unknown): boolean {
    const body = toRemoteErrorBody(error);
    return body !== undefined && DEFINITIVE_COMMIT_REJECTION_CODES.has(body.code);
}

function failureFromError(error: unknown) {
    const body = toRemoteErrorBody(error);
    if (body !== undefined) {
        return { code: body.code, message: body.message, retryable: body.retryable };
    }
    return {
        code: runtimeErrorCodes.providerFailed,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
    };
}
