import { randomBytes, randomUUID } from "node:crypto";

import {
    createRemoteError,
    artifactErrorCodes,
    type ArtifactEventType,
    type ArtifactShareInput,
    type ArtifactShareResult,
    type ArtifactShareRevokeResult,
    type JsonValue,
    type WorkerArtifactApi,
    controlErrorCodes,
} from "@portable-devshell/shared";

import {
    ARTIFACT_RECORD_VERSION,
    ArtifactRecordStore,
    type StoredArtifactShare,
} from "./RecordStore.js";
import type { ArtifactEventRecorder } from "./EventLog.js";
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
    shareUrl: (token: string) => string;
    terminalHistoryLimit: number;
}

export class ArtifactShareService {
    readonly #activeDownloads = new Map<string, number>();
    readonly #activeQuotaDownloads = new Map<string, number>();
    readonly #shareQueues = new Map<string, Promise<unknown>>();
    readonly #recordEvent: ArtifactEventRecorder;
    readonly #recordStore: ArtifactRecordStore;
    readonly #resolveEndpoint: ArtifactShareServiceOptions["resolveEndpoint"];
    readonly #shareUrl: ArtifactShareServiceOptions["shareUrl"];
    readonly #terminalHistoryLimit: number;
    readonly #shares = new Map<string, StoredArtifactShare>();
    readonly #shareIdsByToken = new Map<string, string>();
    #initialized = false;
    #lastTerminalAtMs = 0;

    constructor(options: ArtifactShareServiceOptions) {
        this.#recordEvent = options.recordEvent;
        this.#recordStore = options.recordStore;
        this.#resolveEndpoint = options.resolveEndpoint;
        this.#shareUrl = options.shareUrl;
        this.#terminalHistoryLimit = options.terminalHistoryLimit;
    }

    async initialize(): Promise<void> {
        this.#activeDownloads.clear();
        this.#activeQuotaDownloads.clear();
        this.#shares.clear();
        this.#shareIdsByToken.clear();

        for (const share of await this.#recordStore.loadShares()) {
            share.authorityInstance ??= share.sourceInstance;
            share.result.downloadCount ??= 0;
            this.#shares.set(share.result.shareId, share);
            this.#shareIdsByToken.set(share.token, share.result.shareId);
            this.#lastTerminalAtMs = Math.max(
                this.#lastTerminalAtMs,
                share.terminalAtMs ?? 0,
            );
        }

        this.#initialized = true;
        const now = Date.now();
        for (const share of this.#shares.values()) {
            if (
                share.result.state === "active" &&
                share.result.maxDownloads !== undefined &&
                (share.result.downloadCount ?? 0) >= share.result.maxDownloads
            ) {
                await this.#exhaustShare(share);
            } else if (
                share.result.state === "active" &&
                share.result.expiresAtMs <= now
            ) {
                await this.#expireShare(share);
            } else if (
                share.result.state !== "active" &&
                !share.payloadClosed
            ) {
                await this.#closeSharePayload(share);
            }
        }
        await this.#compactTerminalHistory();
    }

    async stop(): Promise<void> {
        // The HTTP host has stopped admitting downloads. Drain completions
        // registered by response finish before releasing any remaining leases.
        this.#initialized = false;
        while (this.#shareQueues.size > 0) {
            await Promise.allSettled([...this.#shareQueues.values()]);
        }
        this.#activeDownloads.clear();
        this.#activeQuotaDownloads.clear();
    }

    async createShare(
        input: ArtifactShareInput,
        defaultInstance: string,
    ): Promise<ArtifactShareResult> {
        this.#assertInitialized();
        const sourceInstance = readSourceInstance(
            input.instance,
            defaultInstance,
        );
        const endpoint = requireArtifactEndpoint(
            this.#resolveEndpoint,
            sourceInstance,
            defaultInstance,
        );
        const expiresInSeconds =
            input.expiresInSeconds ?? DEFAULT_ARTIFACT_SHARE_TTL_SECONDS;
        if (
            input.maxDownloads !== undefined &&
            (!Number.isSafeInteger(input.maxDownloads) ||
                input.maxDownloads < 1)
        ) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: "maxDownloads must be a positive safe integer.",
                retryable: false,
            });
        }

        if (
            !Number.isInteger(expiresInSeconds) ||
            expiresInSeconds < 60 ||
            expiresInSeconds > MAX_ARTIFACT_SHARE_TTL_SECONDS
        ) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `expiresInSeconds must be between 60 and ${MAX_ARTIFACT_SHARE_TTL_SECONDS}.`,
                retryable: false,
            });
        }

        const sourceInput = readSharePayloadSourceInput(input);
        const expiresAtMs = Date.now() + expiresInSeconds * 1000;
        const opened = await endpoint.openArtifactPayload({
            ...sourceInput,
            expiresAtMs,
        });
        const shareId = randomUUID();
        const token = randomBytes(32).toString("base64url");
        let stored: StoredArtifactShare;
        try {
            stored = {
                authorityInstance: defaultInstance,
                payloadClosed: false,
                payloadId: opened.payloadId,
                result: {
                    blake3: opened.descriptor.payloadBlake3,
                    bytes: opened.descriptor.payloadBytes,
                    downloadCount: 0,
                    downloadName: opened.descriptor.name,
                    expiresAtMs,
                    ...(input.maxDownloads === undefined
                        ? {}
                        : { maxDownloads: input.maxDownloads }),
                    mediaType: opened.descriptor.mediaType,
                    shareId,
                    source: sourceDescriptor(
                        sourceInstance,
                        sourceInput,
                        opened.descriptor,
                    ),
                    state: "active",
                    url: this.#shareUrl(token),
                },
                sourceInstance,
                token,
                version: ARTIFACT_RECORD_VERSION,
            };
            await this.#recordStore.persistShare(stored);
        } catch (error) {
            await endpoint
                .closeArtifactPayload(opened.payloadId)
                .catch(() => undefined);
            throw error;
        }

        this.#shares.set(shareId, stored);
        this.#shareIdsByToken.set(token, shareId);
        this.#record("artifact.shareCreated", stored.authorityInstance, stored.result);
        return structuredClone(stored.result);
    }

    listShares(): ArtifactShareResult[] {
        this.#assertInitialized();
        return [...this.#shares.values()]
            .map((share) => {
                const result = structuredClone(share.result);
                if (result.state === "active") {
                    // The bearer token and quota belong to the Share, not its
                    // original HTTP entrance. Project the currently running
                    // route without creating or mutating the durable record.
                    try {
                        result.url = this.#shareUrl(share.token);
                    } catch {
                        result.url = "";
                    }
                }
                return result;
            })
            .sort((left, right) => right.expiresAtMs - left.expiresAtMs);
    }

    async retireInstance(instance: string): Promise<void> {
        this.#assertInitialized();
        const shareIds = [...this.#shares.values()]
            .filter(
                (share) =>
                    share.result.state === "active" &&
                    (share.sourceInstance === instance ||
                        share.authorityInstance === instance),
            )
            .map((share) => share.result.shareId);
        for (const shareId of shareIds) {
            await this.revokeShare(shareId);
        }
    }

    async revokeShare(shareId: string): Promise<ArtifactShareRevokeResult> {
        return await this.#exclusiveShare(shareId, () =>
            this.#revokeShareLocked(shareId),
        );
    }

    async #revokeShareLocked(
        shareId: string,
    ): Promise<ArtifactShareRevokeResult> {
        this.#assertInitialized();
        const share = this.#shares.get(shareId);
        if (share === undefined) {
            throw createRemoteError({
                code: artifactErrorCodes.shareNotFound,
                message: "Artifact share was not found.",
                retryable: false,
                details: { shareId },
            });
        }

        if (share.result.state !== "revoked") {
            const previousState = share.result.state;
            const previousTerminalAtMs = share.terminalAtMs;
            share.result.state = "revoked";
            share.terminalAtMs = this.#nextTerminalAtMs();
            try {
                await this.#recordStore.persistShare(share);
            } catch (error) {
                share.result.state = previousState;
                share.terminalAtMs = previousTerminalAtMs;
                throw error;
            }
            await this.#closeSharePayload(share);
            this.#record(
                "artifact.shareRevoked",
                share.authorityInstance,
                share.result,
            );
            await this.#compactTerminalHistory();
        }

        return { revoked: true, shareId };
    }

    async resolveShare(token: string): Promise<ArtifactShareAccess> {
        const shareId = this.#shareIdsByToken.get(token);
        if (shareId === undefined) return await this.#resolveShareLocked(token);
        return await this.#exclusiveShare(shareId, () =>
            this.#resolveShareLocked(token),
        );
    }

    async #resolveShareLocked(token: string): Promise<ArtifactShareAccess> {
        this.#assertInitialized();
        const shareId = this.#shareIdsByToken.get(token);
        const share =
            shareId === undefined ? undefined : this.#shares.get(shareId);

        if (share === undefined) {
            throw createRemoteError({
                code: artifactErrorCodes.shareNotFound,
                message: "Artifact share was not found.",
                retryable: false,
            });
        }
        if (share.result.state === "revoked") {
            throw createRemoteError({
                code: artifactErrorCodes.shareRevoked,
                message: "Artifact share has been revoked.",
                retryable: false,
                details: { shareId: share.result.shareId },
            });
        }
        if (share.result.state === "exhausted") {
            throw exhaustedShare(share.result.shareId);
        }
        if (
            share.result.state === "expired" ||
            share.result.expiresAtMs <= Date.now()
        ) {
            await this.#expireShare(share);
            throw createRemoteError({
                code: artifactErrorCodes.shareExpired,
                message: "Artifact share has expired.",
                retryable: false,
                details: { shareId: share.result.shareId },
            });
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
                (share.result.downloadCount ?? 0) +
                    (consumesQuota ? activeQuota : 0) >=
                    share.result.maxDownloads
            ) {
                throw exhaustedShare(shareId);
            }
            this.#activeDownloads.set(shareId, active + 1);
            if (consumesQuota) {
                this.#activeQuotaDownloads.set(shareId, activeQuota + 1);
            }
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
        const endpoint = requireArtifactEndpoint(
            this.#resolveEndpoint,
            access.sourceInstance,
            share?.authorityInstance ?? access.sourceInstance,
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
            if (
                share === undefined ||
                (this.#activeDownloads.get(shareId) ?? 0) === 0
            )
                return;
            if (!completed) {
                this.#releaseDownload(share.result.shareId, consumesQuota);
                if (
                    share.result.state === "active" &&
                    share.result.maxDownloads !== undefined &&
                    (share.result.downloadCount ?? 0) >=
                        share.result.maxDownloads &&
                    (this.#activeDownloads.get(share.result.shareId) ?? 0) === 0
                ) {
                    await this.#exhaustShare(share);
                }
                if (share.result.state !== "active")
                    await this.#compactTerminalHistory();
                return;
            }

            try {
                await this.#commitDownload(share, details, consumesQuota);
            } finally {
                if (share.result.state !== "active")
                    await this.#compactTerminalHistory();
            }
        });
    }

    // Persisting one completion must not race another completion, expiry or
    // revocation of the same share. Keep independent shares concurrent.
    async #exclusiveShare<T>(
        shareId: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const previous = this.#shareQueues.get(shareId) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(operation);
        this.#shareQueues.set(shareId, current);
        try {
            return await current;
        } finally {
            if (this.#shareQueues.get(shareId) === current)
                this.#shareQueues.delete(shareId);
        }
    }

    async #commitDownload(
        share: StoredArtifactShare,
        details?: JsonValue,
        consumesQuota: boolean = true,
    ): Promise<void> {
        const shareId = share.result.shareId;
        const active = this.#activeDownloads.get(shareId) ?? 1;
        const remainingActive = Math.max(0, active - 1);
        const next = structuredClone(share);
        if (consumesQuota) {
            next.result.downloadCount = (share.result.downloadCount ?? 0) + 1;
        }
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
            if (consumesQuota || exhausted)
                await this.#recordStore.persistShare(next);
            share.result = next.result;
            share.terminalAtMs = next.terminalAtMs;
        } finally {
            // Exactly one release, including persistence failure. The failed
            // write never publishes a provisional count to other operations.
            this.#releaseDownload(shareId, consumesQuota);
        }

        const downloadData = {
            ...(isJsonRecord(details) ? details : {}),
            downloadCount: share.result.downloadCount ?? 0,
            ...(consumesQuota ? {} : { partialRange: true }),
            shareId,
        };
        this.#record(
            "artifact.shareDownloaded",
            share.authorityInstance,
            downloadData,
        );
        if (exhausted) {
            await this.#closeSharePayload(share);
            this.#record(
                "artifact.shareExhausted",
                share.authorityInstance,
                share.result,
            );
            await this.#compactTerminalHistory();
        }
    }

    #releaseDownload(shareId: string, consumesQuota: boolean): void {
        const active = this.#activeDownloads.get(shareId) ?? 0;
        if (active <= 1) this.#activeDownloads.delete(shareId);
        else this.#activeDownloads.set(shareId, active - 1);
        if (consumesQuota) {
            const activeQuota = this.#activeQuotaDownloads.get(shareId) ?? 0;
            if (activeQuota <= 1) this.#activeQuotaDownloads.delete(shareId);
            else this.#activeQuotaDownloads.set(shareId, activeQuota - 1);
        }
    }

    async #exhaustShare(share: StoredArtifactShare): Promise<void> {
        if (share.result.state !== "exhausted") {
            const previousState = share.result.state;
            const previousTerminalAtMs = share.terminalAtMs;
            share.result.state = "exhausted";
            share.terminalAtMs = this.#nextTerminalAtMs();
            try {
                await this.#recordStore.persistShare(share);
            } catch (error) {
                share.result.state = previousState;
                share.terminalAtMs = previousTerminalAtMs;
                throw error;
            }
        }
        await this.#closeSharePayload(share);
        this.#record(
            "artifact.shareExhausted",
            share.authorityInstance,
            share.result,
        );
        await this.#compactTerminalHistory();
    }

    async #expireShare(share: StoredArtifactShare): Promise<void> {
        if (share.result.state !== "expired") {
            const previousState = share.result.state;
            const previousTerminalAtMs = share.terminalAtMs;
            share.result.state = "expired";
            share.terminalAtMs = this.#nextTerminalAtMs();
            try {
                await this.#recordStore.persistShare(share);
            } catch (error) {
                share.result.state = previousState;
                share.terminalAtMs = previousTerminalAtMs;
                throw error;
            }
        }
        await this.#closeSharePayload(share);
        this.#record(
            "artifact.shareExpired",
            share.authorityInstance,
            share.result,
        );
        await this.#compactTerminalHistory();
    }

    async #compactTerminalHistory(): Promise<void> {
        const terminal = [...this.#shares.values()]
            .filter(
                (share) =>
                    share.result.state !== "active" &&
                    (this.#activeDownloads.get(share.result.shareId) ?? 0) ===
                        0,
            )
            .sort((left, right) => {
                const byTime =
                    (left.terminalAtMs ?? left.result.expiresAtMs) -
                    (right.terminalAtMs ?? right.result.expiresAtMs);
                return byTime === 0
                    ? left.result.shareId.localeCompare(right.result.shareId)
                    : byTime;
            });
        while (terminal.length > this.#terminalHistoryLimit) {
            const share = terminal.shift()!;
            try {
                await this.#recordStore.deleteShare(share.result.shareId);
            } catch {
                return;
            }
            this.#shares.delete(share.result.shareId);
            this.#shareIdsByToken.delete(share.token);
        }
    }

    #nextTerminalAtMs(): number {
        this.#lastTerminalAtMs = Math.max(
            Date.now(),
            this.#lastTerminalAtMs + 1,
        );
        return this.#lastTerminalAtMs;
    }

    async #closeSharePayload(share: StoredArtifactShare): Promise<void> {
        if (share.payloadClosed) return;
        const endpoint = this.#resolveEndpoint(
            share.sourceInstance,
            share.authorityInstance,
        );
        if (endpoint === undefined) return;

        try {
            await endpoint.closeArtifactPayload(share.payloadId);
            share.payloadClosed = true;
            await this.#recordStore.persistShare(share);
        } catch {
            // Keep payloadClosed false so a later initialize or revoke can retry.
        }
    }

    #record(type: ArtifactEventType, instance: string, data?: unknown): void {
        this.#recordEvent(
            instance,
            type,
            data === undefined ? undefined : toJsonValue(data),
        );
    }

    #assertInitialized(): void {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
    }
}

function toJsonValue(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function isJsonRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exhaustedShare(shareId: string) {
    return createRemoteError({
        code: artifactErrorCodes.shareExhausted,
        message: "Artifact share has reached its download limit.",
        retryable: false,
        details: { shareId },
    });
}
