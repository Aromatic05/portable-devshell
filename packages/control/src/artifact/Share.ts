import { randomBytes, randomUUID } from "node:crypto";
import {
    artifactErrorCodes,
    controlErrorCodes,
    type ArtifactEventType,
    type ArtifactShareInput,
    type ArtifactShareResult,
    type ArtifactShareRevokeResult,
    type JsonValue,
    type WorkerArtifactApi,
    KeyedMutex,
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
    type StoredArtifactShare,
} from "./RecordStore.js";
import type { ArtifactOwnershipOptions } from "./Api.js";
import type { ArtifactEventRecorder } from "./Api.js";
import {
    readSharePayloadSourceInput,
    readSourceInstance,
    requireArtifactEndpoint,
    sourceDescriptor,
} from "./Source.js";

const DEFAULT_ARTIFACT_SHARE_TTL_SECONDS = 60 * 60;
const MAX_ARTIFACT_SHARE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface ArtifactShareAccess {
    payloadId: string;
    share: ArtifactShareResult;
    sourceInstance: string;
}

interface ArtifactShareServiceOptions {
    recordEvent: ArtifactEventRecorder;
    recordStore: ArtifactRecordStore;
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    resolveInstanceId?: (instanceName: string) => string | undefined;
    resolveInstanceName?: (instanceId: string) => string | undefined;
    shareUrl: (token: string) => string;
    terminalHistoryLimit: number;
}

interface InFlightShareCreation {
    readonly authorityInstance: string;
    readonly authorityInstanceId?: string;
    readonly ownerInstanceId?: string;
    retired: boolean;
    shareId?: string;
    readonly sourceInstance: string;
}

export class ArtifactShareService {
    readonly #activeCreations = new Set<InFlightShareCreation>();
    readonly #activeDownloads = new Map<string, number>();
    readonly #activeQuotaDownloads = new Map<string, number>();
    readonly #closedPayloads = new Set<string>();
    readonly #inflightPayloadCloses = new Map<string, Promise<boolean>>();
    readonly #options: ArtifactShareServiceOptions;
    readonly #revokedCreations = new Map<string, StoredArtifactShare>();
    readonly #shareLocks = new KeyedMutex();
    readonly #shares = new Map<string, StoredArtifactShare>();
    readonly #shareIdsByToken = new Map<string, string>();
    #initialized = false;
    #lastTerminalAtMs = 0;
    #lifecycleGeneration = 0;

    constructor(options: ArtifactShareServiceOptions) {
        this.#options = options;
    }

    async initialize(): Promise<void> {
        this.#lifecycleGeneration += 1;
        this.#activeDownloads.clear();
        this.#activeQuotaDownloads.clear();
        this.#shares.clear();
        this.#shareIdsByToken.clear();

        const resolveId = this.#options.resolveInstanceId;
        for (const loaded of await this.#options.recordStore.loadShares()) {
            const revoked = this.#revokedCreations.get(loaded.result.shareId);
            const inFlight = [...this.#activeCreations].find(
                (e) => e.retired && e.shareId === loaded.result.shareId,
            );
            const share = revoked !== undefined ? structuredClone(revoked) : loaded;
            let forcePersist =
                revoked !== undefined &&
                (loaded.result.state !== revoked.result.state ||
                    loaded.payloadClosed !== revoked.payloadClosed);
            if (
                revoked === undefined &&
                inFlight !== undefined &&
                share.result.state === "active"
            ) {
                share.result.state = "revoked";
                share.terminalAtMs ??= this.#nextTerminalAtMs();
                forcePersist = true;
            }
            share.authorityInstance ??= share.sourceInstance;
            const ownerChanged = applyInstanceSlotMigration(
                share.sourceInstance,
                share.ownerInstanceId,
                share.legacyUnbound === true,
                resolveId,
                (r) => {
                    if (r.id !== undefined) {
                        share.ownerInstanceId = r.id;
                        share.result.ownerInstanceId = r.id;
                    } else if (r.unbound) share.legacyUnbound = true;
                },
                share.result.ownerInstanceId,
            );
            const authorityChanged = applyInstanceSlotMigration(
                share.authorityInstance,
                share.authorityInstanceId,
                share.authorityLegacyUnbound === true,
                resolveId,
                (r) => {
                    if (r.id !== undefined) share.authorityInstanceId = r.id;
                    else if (r.unbound) share.authorityLegacyUnbound = true;
                },
                undefined,
                [[share.sourceInstance, share.ownerInstanceId]],
            );

            const contextId = share.createdByContextId ?? share.result.createdByContextId;
            if (contextId !== undefined) {
                share.createdByContextId = contextId;
                share.result.createdByContextId = contextId;
            }
            share.result.downloadCount ??= 0;
            if (forcePersist || ownerChanged || authorityChanged)
                await this.#options.recordStore.persistShare(share);
            this.#shares.set(share.result.shareId, share);
            this.#shareIdsByToken.set(share.token, share.result.shareId);
            this.#lastTerminalAtMs = Math.max(this.#lastTerminalAtMs, share.terminalAtMs ?? 0);
        }

        this.#initialized = true;
        const now = Date.now();
        for (const share of this.#shares.values()) {
            const { state, maxDownloads, downloadCount = 0, expiresAtMs } = share.result;
            if (
                state === "active" &&
                (!this.#isOwnerStillLive(share.sourceInstance, share.ownerInstanceId) ||
                    !this.#isOwnerStillLive(share.authorityInstance, share.authorityInstanceId))
            ) {
                await this.#transitionTerminal(share, "revoked", "artifact.shareRevoked");
            } else if (
                state === "active" &&
                maxDownloads !== undefined &&
                downloadCount >= maxDownloads
            ) {
                await this.#transitionTerminal(share, "exhausted", "artifact.shareExhausted");
            } else if (state === "active" && expiresAtMs <= now) {
                await this.#transitionTerminal(share, "expired", "artifact.shareExpired");
            } else if (state !== "active" && !share.payloadClosed) {
                await this.#closeSharePayload(share);
            }
        }
        await this.#compactTerminalHistory();
    }

    async stop(): Promise<void> {
        // The HTTP host has stopped admitting downloads. Drain completions
        // registered by response finish before releasing any remaining leases.
        this.#initialized = false;
        this.#lifecycleGeneration += 1;
        for (const creation of this.#activeCreations) creation.retired = true;
        await this.#shareLocks.drain();
        this.#activeDownloads.clear();
        this.#activeQuotaDownloads.clear();
    }

    async createShare(
        input: ArtifactShareInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactShareResult> {
        this.#assertInitialized();
        const sourceInstance = readSourceInstance(input.instance, defaultInstance);
        const endpoint = requireArtifactEndpoint(
            this.#options.resolveEndpoint,
            sourceInstance,
            defaultInstance,
        );
        const expiresInSeconds = input.expiresInSeconds ?? DEFAULT_ARTIFACT_SHARE_TTL_SECONDS;
        if (
            input.maxDownloads !== undefined &&
            (!Number.isSafeInteger(input.maxDownloads) || input.maxDownloads < 1)
        ) {
            throw artifactRemoteError(
                controlErrorCodes.invalidTarget,
                "maxDownloads must be a positive safe integer.",
            );
        }
        if (
            !Number.isInteger(expiresInSeconds) ||
            expiresInSeconds < 60 ||
            expiresInSeconds > MAX_ARTIFACT_SHARE_TTL_SECONDS
        ) {
            throw artifactRemoteError(
                controlErrorCodes.invalidTarget,
                `expiresInSeconds must be between 60 and ${MAX_ARTIFACT_SHARE_TTL_SECONDS}.`,
            );
        }

        const sourceInput = readSharePayloadSourceInput(input);
        const resolveId = this.#options.resolveInstanceId;
        const ownerInstanceId = resolveInstanceSlotId(
            sourceInstance,
            ownership?.ownerInstanceId,
            resolveId,
        );
        const authorityInstanceId = resolveInstanceSlotId(defaultInstance, undefined, resolveId, [
            [sourceInstance, ownerInstanceId],
        ]);
        const createdByContextId = ownership?.createdByContextId;
        const creationGeneration = this.#lifecycleGeneration;
        const creation: InFlightShareCreation = {
            authorityInstance: defaultInstance,
            ...(authorityInstanceId !== undefined ? { authorityInstanceId } : {}),
            ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
            retired: false,
            sourceInstance,
        };
        const isInvalidated = (): boolean =>
            creation.retired ||
            !this.#initialized ||
            this.#lifecycleGeneration !== creationGeneration ||
            !this.#isOwnerStillLive(sourceInstance, ownerInstanceId) ||
            !this.#isOwnerStillLive(defaultInstance, authorityInstanceId);
        this.#activeCreations.add(creation);
        const expiresAtMs = Date.now() + expiresInSeconds * 1000;
        try {
            const opened = await endpoint.openArtifactPayload({ ...sourceInput, expiresAtMs });
            if (isInvalidated()) {
                await endpoint.closeArtifactPayload(opened.payloadId).catch(() => undefined);
                throw retiredShareError(sourceInstance);
            }
            const shareId = randomUUID();
            creation.shareId = shareId;
            const token = randomBytes(32).toString("base64url");
            const stored: StoredArtifactShare = {
                authorityInstance: defaultInstance,
                ...(authorityInstanceId !== undefined ? { authorityInstanceId } : {}),
                ...(createdByContextId !== undefined ? { createdByContextId } : {}),
                ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
                payloadClosed: false,
                payloadId: opened.payloadId,
                result: {
                    blake3: opened.descriptor.payloadBlake3,
                    bytes: opened.descriptor.payloadBytes,
                    ...(createdByContextId !== undefined ? { createdByContextId } : {}),
                    downloadCount: 0,
                    downloadName: opened.descriptor.name,
                    expiresAtMs,
                    ...(input.maxDownloads !== undefined
                        ? { maxDownloads: input.maxDownloads }
                        : {}),
                    mediaType: opened.descriptor.mediaType,
                    ...(ownerInstanceId !== undefined ? { ownerInstanceId } : {}),
                    shareId,
                    source: sourceDescriptor(sourceInstance, sourceInput, opened.descriptor),
                    state: "active",
                    url: this.#options.shareUrl(token),
                },
                sourceInstance,
                token,
                version: ARTIFACT_RECORD_VERSION,
            };
            try {
                await this.#options.recordStore.persistShare(stored);
            } catch (error) {
                await endpoint.closeArtifactPayload(opened.payloadId).catch(() => undefined);
                throw error;
            }
            if (isInvalidated()) {
                // Roll back directly using the captured endpoint and record store;
                // never rely on revokeShare() which fails after stop() or UUID retirement.
                stored.payloadClosed = await this.#closePayloadOnce(
                    shareId,
                    opened.payloadId,
                    endpoint,
                );
                stored.result.state = "revoked";
                stored.terminalAtMs = this.#nextTerminalAtMs();
                this.#revokedCreations.set(shareId, structuredClone(stored));
                let rollbackPersistError: unknown;
                try {
                    await this.#options.recordStore.persistShare(stored);
                } catch (error) {
                    rollbackPersistError = error;
                    await this.#options.recordStore.deleteShare(shareId).catch(() => undefined);
                }
                if (
                    this.#initialized &&
                    (this.#lifecycleGeneration === creationGeneration ||
                        this.#shares.has(shareId) ||
                        rollbackPersistError !== undefined)
                ) {
                    this.#shares.set(shareId, stored);
                    this.#shareIdsByToken.set(token, shareId);
                    if (rollbackPersistError === undefined)
                        await this.#compactTerminalHistory().catch(() => undefined);
                }
                if (rollbackPersistError !== undefined) throw rollbackPersistError;
                throw retiredShareError(sourceInstance);
            }
            this.#shares.set(shareId, stored);
            this.#shareIdsByToken.set(token, shareId);
            this.#record("artifact.shareCreated", stored.authorityInstance, stored.result);
            return structuredClone(stored.result);
        } finally {
            this.#activeCreations.delete(creation);
        }
    }

    listShares(): ArtifactShareResult[] {
        this.#assertInitialized();
        return [...this.#shares.values()]
            .map((share) => {
                const result = structuredClone(share.result);
                if (share.ownerInstanceId !== undefined) {
                    result.ownerInstanceId = share.ownerInstanceId;
                    const currentName = this.#options.resolveInstanceName?.(share.ownerInstanceId);
                    if (currentName !== undefined) result.source.instance = currentName;
                }
                if (share.createdByContextId !== undefined)
                    result.createdByContextId = share.createdByContextId;
                if (result.state === "active") {
                    try {
                        result.url = this.#options.shareUrl(share.token);
                    } catch {
                        result.url = "";
                    }
                }
                return result;
            })
            .sort((left, right) => right.expiresAtMs - left.expiresAtMs);
    }

    async retireInstance(instance: string, instanceId?: string): Promise<void> {
        this.#assertInitialized();
        for (const c of this.#activeCreations) {
            if (
                matchesAnyInstanceSlot(
                    [
                        [c.sourceInstance, c.ownerInstanceId],
                        [c.authorityInstance, c.authorityInstanceId],
                    ],
                    instance,
                    instanceId,
                )
            )
                c.retired = true;
        }
        const shareIds = [...this.#shares.values()]
            .filter(
                (s) =>
                    s.result.state === "active" &&
                    matchesAnyInstanceSlot(
                        [
                            [s.sourceInstance, s.ownerInstanceId, s.legacyUnbound],
                            [s.authorityInstance, s.authorityInstanceId, s.authorityLegacyUnbound],
                        ],
                        instance,
                        instanceId,
                    ),
            )
            .map((s) => s.result.shareId);
        for (const shareId of shareIds) await this.revokeShare(shareId);
    }

    async revokeShare(shareId: string): Promise<ArtifactShareRevokeResult> {
        return await this.#exclusiveShare(shareId, async () => {
            this.#assertInitialized();
            const share = this.#shares.get(shareId);
            if (share === undefined)
                throw artifactRemoteError(
                    artifactErrorCodes.shareNotFound,
                    "Artifact share was not found.",
                    { shareId },
                );
            await this.#transitionTerminal(share, "revoked", "artifact.shareRevoked", true);
            return { revoked: true, shareId };
        });
    }

    async resolveShare(token: string): Promise<ArtifactShareAccess> {
        const shareId = this.#shareIdsByToken.get(token);
        return shareId === undefined
            ? await this.#resolveShareLocked(token)
            : await this.#exclusiveShare(shareId, () => this.#resolveShareLocked(token));
    }

    async #resolveShareLocked(token: string): Promise<ArtifactShareAccess> {
        this.#assertInitialized();
        const shareId = this.#shareIdsByToken.get(token);
        const share = shareId === undefined ? undefined : this.#shares.get(shareId);
        if (share === undefined)
            throw artifactRemoteError(
                artifactErrorCodes.shareNotFound,
                "Artifact share was not found.",
            );
        const details = { shareId: share.result.shareId };
        if (share.result.state === "revoked")
            throw artifactRemoteError(
                artifactErrorCodes.shareRevoked,
                "Artifact share has been revoked.",
                details,
            );
        if (share.result.state === "exhausted") throw exhaustedShare(share.result.shareId);
        if (share.result.state === "expired" || share.result.expiresAtMs <= Date.now()) {
            await this.#transitionTerminal(share, "expired", "artifact.shareExpired");
            throw artifactRemoteError(
                artifactErrorCodes.shareExpired,
                "Artifact share has expired.",
                details,
            );
        }
        return {
            payloadId: share.payloadId,
            share: structuredClone(share.result),
            sourceInstance: share.sourceInstance,
        };
    }

    async beginShareDownload(
        token: string,
        options?: { consumesQuota?: boolean },
    ): Promise<ArtifactShareAccess> {
        const shareId = this.#shareIdsByToken.get(token);
        if (shareId === undefined) return await this.#resolveShareLocked(token);
        return await this.#exclusiveShare(shareId, async () => {
            const consumesQuota = options?.consumesQuota ?? true;
            const access = await this.#resolveShareLocked(token);
            const share = this.#shares.get(shareId)!;
            const active = this.#activeDownloads.get(shareId) ?? 0;
            const activeQuota = this.#activeQuotaDownloads.get(shareId) ?? 0;
            if (
                share.result.maxDownloads !== undefined &&
                (share.result.downloadCount ?? 0) + (consumesQuota ? activeQuota : 0) >=
                    share.result.maxDownloads
            ) {
                throw exhaustedShare(shareId);
            }
            this.#activeDownloads.set(shareId, active + 1);
            if (consumesQuota) this.#activeQuotaDownloads.set(shareId, activeQuota + 1);
            return access;
        });
    }

    async readSharePayload(
        access: ArtifactShareAccess,
        offsetBytes: number,
        maxBytes: number,
        signal?: AbortSignal,
    ) {
        const share = this.#shares.get(access.share.shareId);
        const liveSourceInstance = resolveLiveInstanceName(
            access.sourceInstance,
            share?.ownerInstanceId ?? access.share.ownerInstanceId,
            share?.legacyUnbound,
            this.#options.resolveInstanceName,
        );
        if (liveSourceInstance === undefined) {
            throw artifactRemoteError(
                controlErrorCodes.instanceNotFound,
                `Instance ${access.sourceInstance} was not found.`,
                { instance: access.sourceInstance },
            );
        }
        const endpoint = requireArtifactEndpoint(
            this.#options.resolveEndpoint,
            liveSourceInstance,
            share?.authorityInstance ?? liveSourceInstance,
        );
        return await endpoint.readArtifactPayload(
            { maxBytes, offsetBytes, payloadId: access.payloadId },
            signal,
        );
    }

    async finishShareDownload(
        token: string,
        completed: boolean,
        details?: JsonValue,
        options?: { consumesQuota?: boolean },
    ): Promise<void> {
        const shareId = this.#shareIdsByToken.get(token);
        if (shareId === undefined) return;
        await this.#exclusiveShare(shareId, async () => {
            const consumesQuota = options?.consumesQuota ?? true;
            const share = this.#shares.get(shareId);
            if (share === undefined || (this.#activeDownloads.get(shareId) ?? 0) === 0) return;
            if (!completed) {
                this.#releaseDownload(shareId, consumesQuota);
                if (
                    share.result.state === "active" &&
                    share.result.maxDownloads !== undefined &&
                    (share.result.downloadCount ?? 0) >= share.result.maxDownloads &&
                    (this.#activeDownloads.get(shareId) ?? 0) === 0
                ) {
                    await this.#transitionTerminal(share, "exhausted", "artifact.shareExhausted");
                }
                if (share.result.state !== "active") await this.#compactTerminalHistory();
                return;
            }
            try {
                await this.#commitDownload(share, details, consumesQuota);
            } finally {
                if (share.result.state !== "active") await this.#compactTerminalHistory();
            }
        });
    }

    #exclusiveShare<T>(shareId: string, operation: () => Promise<T>): Promise<T> {
        return this.#shareLocks.run(shareId, operation);
    }

    async #commitDownload(
        share: StoredArtifactShare,
        details?: JsonValue,
        consumesQuota = true,
    ): Promise<void> {
        const shareId = share.result.shareId;
        const remainingActive = Math.max(0, (this.#activeDownloads.get(shareId) ?? 1) - 1);
        const next = structuredClone(share);
        if (consumesQuota) next.result.downloadCount = (share.result.downloadCount ?? 0) + 1;
        const exhausted =
            next.result.state === "active" &&
            next.result.maxDownloads !== undefined &&
            (next.result.downloadCount ?? 0) >= next.result.maxDownloads &&
            remainingActive === 0;
        if (exhausted) {
            next.result.state = "exhausted";
            next.terminalAtMs = this.#nextTerminalAtMs();
        }
        try {
            if (consumesQuota || exhausted) await this.#options.recordStore.persistShare(next);
            share.result = next.result;
            share.terminalAtMs = next.terminalAtMs;
        } finally {
            // Exactly one release, including persistence failure.
            this.#releaseDownload(shareId, consumesQuota);
        }
        this.#record("artifact.shareDownloaded", share.authorityInstance, {
            ...(Input.isRecord(details) ? details : {}),
            downloadCount: share.result.downloadCount ?? 0,
            ...(consumesQuota ? {} : { partialRange: true }),
            shareId,
        });
        if (exhausted) {
            await this.#closeSharePayload(share);
            this.#record("artifact.shareExhausted", share.authorityInstance, share.result);
            await this.#compactTerminalHistory();
        }
    }

    #releaseDownload(shareId: string, consumesQuota: boolean): void {
        decrementCounter(this.#activeDownloads, shareId);
        if (consumesQuota) decrementCounter(this.#activeQuotaDownloads, shareId);
    }

    async #transitionTerminal(
        share: StoredArtifactShare,
        state: "revoked" | "exhausted" | "expired",
        eventType: ArtifactEventType,
        skipIfSameState = false,
    ): Promise<void> {
        if (share.result.state !== state) {
            await mutateAndPersistRecord(
                share,
                () => {
                    share.result.state = state;
                    share.terminalAtMs = this.#nextTerminalAtMs();
                },
                (s) => this.#options.recordStore.persistShare(s),
            );
        } else if (skipIfSameState) return;
        await this.#closeSharePayload(share);
        this.#record(eventType, share.authorityInstance, share.result);
        await this.#compactTerminalHistory();
    }

    async #compactTerminalHistory(): Promise<void> {
        const terminal = [...this.#shares.values()].filter(
            (s) =>
                s.result.state !== "active" &&
                (this.#activeDownloads.get(s.result.shareId) ?? 0) === 0,
        );
        await compactTerminalRecords(
            terminal,
            this.#options.terminalHistoryLimit,
            (l, r) =>
                (l.terminalAtMs ?? l.result.expiresAtMs) -
                    (r.terminalAtMs ?? r.result.expiresAtMs) ||
                l.result.shareId.localeCompare(r.result.shareId),
            (s) => this.#options.recordStore.deleteShare(s.result.shareId),
            (s) => {
                this.#shares.delete(s.result.shareId);
                this.#shareIdsByToken.delete(s.token);
            },
        );
    }

    #nextTerminalAtMs(): number {
        return (this.#lastTerminalAtMs = Math.max(Date.now(), this.#lastTerminalAtMs + 1));
    }

    async #closePayloadOnce(
        shareId: string,
        payloadId: string,
        endpoint: WorkerArtifactApi,
    ): Promise<boolean> {
        if (this.#closedPayloads.has(shareId)) return true;
        const existing = this.#inflightPayloadCloses.get(shareId);
        if (existing !== undefined) return await existing;
        const promise = endpoint
            .closeArtifactPayload(payloadId)
            .then(
                () => {
                    this.#closedPayloads.add(shareId);
                    return true;
                },
                () => false,
            )
            .finally(() => {
                if (this.#inflightPayloadCloses.get(shareId) === promise)
                    this.#inflightPayloadCloses.delete(shareId);
            });
        this.#inflightPayloadCloses.set(shareId, promise);
        return await promise;
    }

    async #closeSharePayload(share: StoredArtifactShare): Promise<void> {
        if (share.payloadClosed) return;
        const liveSourceInstance = resolveLiveInstanceName(
            share.sourceInstance,
            share.ownerInstanceId,
            share.legacyUnbound,
            this.#options.resolveInstanceName,
        );
        const endpoint =
            liveSourceInstance === undefined
                ? undefined
                : this.#options.resolveEndpoint(liveSourceInstance, share.authorityInstance);
        if (
            endpoint === undefined ||
            !(await this.#closePayloadOnce(share.result.shareId, share.payloadId, endpoint))
        )
            return;
        share.payloadClosed = true;
        await this.#options.recordStore.persistShare(share).catch(() => undefined);
    }

    #record(type: ArtifactEventType, instance: string, data?: unknown): void {
        this.#options.recordEvent(
            instance,
            type,
            data === undefined ? undefined : Input.toJsonValue(data),
        );
    }

    #isOwnerStillLive(sourceInstance: string, ownerInstanceId: string | undefined): boolean {
        return isInstanceSlotLive(
            sourceInstance,
            ownerInstanceId,
            false,
            this.#options.resolveInstanceName,
            this.#options.resolveInstanceId,
        );
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("ArtifactService is not initialized.");
    }
}

const decrementCounter = (map: Map<string, number>, key: string): void => {
    const count = map.get(key) ?? 0;
    if (count <= 1) map.delete(key);
    else map.set(key, count - 1);
};
const exhaustedShare = (shareId: string) =>
    artifactRemoteError(
        artifactErrorCodes.shareExhausted,
        "Artifact share has reached its download limit.",
        { shareId },
    );
const retiredShareError = (sourceInstance: string) =>
    artifactRemoteError(
        controlErrorCodes.instanceNotFound,
        `Instance ${sourceInstance} was retired while creating the artifact share.`,
        { instance: sourceInstance },
    );
