import { deriveCapabilityUuid } from "@portable-devshell/shared";
import type {
    ArtifactEvent,
    ArtifactEventType,
    ArtifactImageContent,
    ArtifactSnapshot,
    ArtifactShareInput,
    ArtifactShareResult,
    ArtifactShareRevokeResult,
    ArtifactTransferRecord,
    ArtifactTransferResult,
    ArtifactTransferStartInput,
    ArtifactViewImageInput,
    ArtifactViewImageResult,
    ArtifactPayloadChunk,
    JsonValue,
    MessageStream,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import type { StreamEvent, StreamNode } from "../object/Api.js";
import { attachStreamNode, CONTROL_ROOT_UUID, ObjectRegistry } from "../object/Public.js";
import { ArtifactRecordStore } from "./RecordStore.js";
import { ArtifactImageService } from "./Image.js";
import { ArtifactShareService, type ArtifactShareAccess } from "./Share.js";
import { ArtifactTransferService } from "./Transfer.js";
import { requireArtifactEndpoint } from "./Source.js";
import type { ArtifactApi, ArtifactOwnershipOptions } from "./Api.js";

export class ArtifactService implements ArtifactApi {
    readonly #eventHistoryLimit: number;
    readonly #imageService: ArtifactImageService;
    readonly #objectRegistry: ObjectRegistry;
    readonly #recordStore: ArtifactRecordStore;
    readonly #resolveEndpoint: ArtifactServiceOptions["resolveEndpoint"];
    readonly #shareService: ArtifactShareService;
    readonly #transferService: ArtifactTransferService;
    #eventStream?: StreamNode;
    #streamAbort?: AbortController;
    #initialized = false;
    #cleanupPending = false;

    constructor(options: ArtifactServiceOptions) {
        this.#resolveEndpoint = options.resolveEndpoint;
        const chunkBytes = options.chunkBytes ?? DEFAULT_ARTIFACT_CHUNK_BYTES;
        if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
            throw new TypeError("Artifact chunkBytes must be a positive integer.");
        }
        const terminalHistoryLimit =
            options.terminalHistoryLimit ?? DEFAULT_ARTIFACT_TERMINAL_HISTORY_LIMIT;
        if (!Number.isSafeInteger(terminalHistoryLimit) || terminalHistoryLimit < 0) {
            throw new TypeError(
                "Artifact terminalHistoryLimit must be a non-negative safe integer.",
            );
        }
        this.#eventHistoryLimit = options.eventHistoryLimit ?? DEFAULT_ARTIFACT_EVENT_HISTORY_LIMIT;
        if (!Number.isSafeInteger(this.#eventHistoryLimit) || this.#eventHistoryLimit < 1) {
            throw new TypeError("Artifact eventHistoryLimit must be a positive integer.");
        }
        this.#objectRegistry = options.objectRegistry;
        this.#imageService = new ArtifactImageService({
            chunkBytes,
            resolveEndpoint: options.resolveEndpoint,
            storageDir: options.storageDir,
        });
        this.#recordStore = new ArtifactRecordStore(this.#objectRegistry);
        this.#shareService = new ArtifactShareService({
            recordEvent: (instance, type, data) => this.#recordEvent(instance, type, data),
            recordStore: this.#recordStore,
            resolveEndpoint: options.resolveEndpoint,
            ...(options.resolveInstanceId === undefined
                ? {}
                : { resolveInstanceId: options.resolveInstanceId }),
            ...(options.resolveInstanceName === undefined
                ? {}
                : { resolveInstanceName: options.resolveInstanceName }),
            shareUrl: options.shareUrl,
            terminalHistoryLimit,
        });
        this.#transferService = new ArtifactTransferService({
            chunkBytes,
            directTransfer: options.directTransfer,
            recordEvent: (instance, type, data) => this.#recordEvent(instance, type, data),
            recordStore: this.#recordStore,
            resolveEndpoint: options.resolveEndpoint,
            ...(options.resolveInstanceId === undefined
                ? {}
                : { resolveInstanceId: options.resolveInstanceId }),
            ...(options.resolveInstanceName === undefined
                ? {}
                : { resolveInstanceName: options.resolveInstanceName }),
            schedule: options.schedule,
            terminalHistoryLimit,
        });
    }

    async initialize(): Promise<void> {
        if (this.#initialized) {
            return;
        }

        if (this.#cleanupPending) await this.stop();
        this.#cleanupPending = true;
        this.#streamAbort = new AbortController();
        this.#objectRegistry.removeControlObject("/artifacts/events");
        this.#eventStream = this.#objectRegistry.stream(
            "/artifacts/events",
            "stream",
            deriveCapabilityUuid(CONTROL_ROOT_UUID, "/artifacts/events"),
            {
                maxAgeMs: 30 * 86_400_000,
                maxBytes: 16 * 1024 * 1024,
                maxEntries: this.#eventHistoryLimit,
            },
        );

        try {
            await this.#imageService.initialize();
            await this.#shareService.initialize();
            await this.#transferService.initialize();
            this.#initialized = true;
            this.#cleanupPending = false;
        } catch (error) {
            this.#initialized = false;
            this.#streamAbort?.abort();
            this.#streamAbort = undefined;
            this.#objectRegistry.removeControlObject("/artifacts/events");
            this.#eventStream = undefined;
            await this.#shareService.stop();
            try {
                await this.#transferService.stop();
                this.#cleanupPending = false;
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    "Artifact service initialization failed and cleanup was incomplete.",
                );
            }
            throw error;
        }
    }

    async stop(): Promise<void> {
        if (!this.#initialized && !this.#cleanupPending) {
            return;
        }

        this.#initialized = false;
        this.#cleanupPending = true;
        this.#streamAbort?.abort();
        this.#streamAbort = undefined;
        this.#objectRegistry.removeControlObject("/artifacts/events");
        this.#eventStream = undefined;
        await this.#shareService.stop();
        await this.#transferService.stop();
        this.#cleanupPending = false;
    }

    async viewImage(
        input: ArtifactViewImageInput,
        defaultInstance: string,
        signal?: AbortSignal,
    ): Promise<ArtifactViewImageResult> {
        this.#assertInitialized();
        return await this.#imageService.view(input, defaultInstance, signal);
    }
    async readImage(imageRef: string): Promise<ArtifactImageContent> {
        this.#assertInitialized();
        return await this.#imageService.read(imageRef);
    }
    async persistImage(
        bytes: Buffer,
        mediaType?: import("@portable-devshell/shared").ArtifactImageMediaType,
    ): Promise<ArtifactImageContent> {
        this.#assertInitialized();
        return await this.#imageService.persist(bytes, mediaType);
    }
    async commitDirectory(
        instance: string,
        input: import("@portable-devshell/shared").ArtifactDirectoryCommitInput,
    ): Promise<import("@portable-devshell/shared").ArtifactDirectoryRecord> {
        return await requireArtifactEndpoint(
            this.#resolveEndpoint,
            instance,
            instance,
        ).commitDirectory(input);
    }
    async inspectDirectory(
        instance: string,
        artifactId: string,
    ): Promise<import("@portable-devshell/shared").ArtifactDirectoryRecord | undefined> {
        return await requireArtifactEndpoint(
            this.#resolveEndpoint,
            instance,
            instance,
        ).inspectDirectory(artifactId);
    }
    async listDirectories(
        instance: string,
    ): Promise<readonly import("@portable-devshell/shared").ArtifactDirectoryRecord[]> {
        return await requireArtifactEndpoint(
            this.#resolveEndpoint,
            instance,
            instance,
        ).listDirectories();
    }
    async retainText(
        instance: string,
        text: string,
    ): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }> {
        return await requireArtifactEndpoint(this.#resolveEndpoint, instance, instance).retainText(
            text,
        );
    }
    async createShare(
        input: ArtifactShareInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactShareResult> {
        return await this.#shareService.createShare(input, defaultInstance, ownership);
    }
    listShares(): ArtifactShareResult[] {
        return this.#shareService.listShares();
    }
    async revokeShare(shareId: string): Promise<ArtifactShareRevokeResult> {
        return await this.#shareService.revokeShare(shareId);
    }
    async resolveShare(token: string): Promise<ArtifactShareAccess> {
        return await this.#shareService.resolveShare(token);
    }
    async beginShareDownload(
        token: string,
        options?: { consumesQuota?: boolean },
    ): Promise<ArtifactShareAccess> {
        return await this.#shareService.beginShareDownload(token, options);
    }
    async readSharePayload(
        access: ArtifactShareAccess,
        offsetBytes: number,
        maxBytes: number,
        signal?: AbortSignal,
    ): Promise<ArtifactPayloadChunk> {
        return await this.#shareService.readSharePayload(access, offsetBytes, maxBytes, signal);
    }
    async finishShareDownload(
        token: string,
        completed: boolean,
        details?: JsonValue,
        options?: { consumesQuota?: boolean },
    ): Promise<void> {
        await this.#shareService.finishShareDownload(token, completed, details, options);
    }
    async retireInstance(instance: string, instanceId?: string): Promise<void> {
        this.#assertInitialized();
        await this.#shareService.retireInstance(instance, instanceId);
        await this.#transferService.retireInstance(instance, instanceId);
    }
    async startTransfer(
        input: ArtifactTransferStartInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactTransferResult> {
        return await this.#transferService.startTransfer(input, defaultInstance, ownership);
    }
    getTransfer(transferId: string): ArtifactTransferRecord {
        return this.#transferService.getTransfer(transferId);
    }
    listTransfers(): ArtifactTransferRecord[] {
        return this.#transferService.listTransfers();
    }

    /**
     * Captures the authoritative shares, transfers, and global event cursor in
     * one synchronous read. Because reads and event recording never interleave
     * inside a single tick, a subscriber that resumes from `lastSeq + 1` sees
     * every event that is not already reflected in this snapshot.
     */
    snapshot(): ArtifactSnapshot {
        this.#assertInitialized();
        return {
            lastSeq: this.#eventStream?.headSeq ?? 0,
            shares: this.#shareService.listShares(),
            transfers: this.#transferService.listTransfers(),
        };
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("ArtifactService is not initialized.");
    }

    async subscribe(stream: MessageStream, fromSeq: number, signal?: AbortSignal): Promise<void> {
        if (!this.#initialized || this.#eventStream === undefined) {
            throw new Error("ArtifactService is not initialized.");
        }
        const combined =
            signal && this.#streamAbort
                ? AbortSignal.any([signal, this.#streamAbort.signal])
                : (signal ?? this.#streamAbort?.signal);
        await attachStreamNode(stream, this.#eventStream, {
            formatEvent: (entry) => ({
                payload: toArtifactEvent(entry) as unknown as JsonValue,
                seq: entry.seq,
            }),
            formatGap: (page, requestedFromSeq) => ({
                payload: {
                    latestSeq: page.headSeq,
                    oldestAvailableSeq: page.oldestSeq,
                    requestedFromSeq,
                },
                seq: page.headSeq,
            }),
            formatSeed: (page) =>
                ({
                    events: page.events.map(toArtifactEvent),
                    lastSeq: page.headSeq,
                }) as unknown as JsonValue,
            fromSeq: Math.max(1, fromSeq),
            limit: 1000,
            perEventAfterSeed: true,
            signal: combined,
        });
    }

    async cancelTransfer(transferId: string): Promise<ArtifactTransferResult> {
        return await this.#transferService.cancelTransfer(transferId);
    }

    async waitForTransfer(transferId: string): Promise<ArtifactTransferRecord> {
        return await this.#transferService.waitForTransfer(transferId);
    }

    #recordEvent(instance: string, type: ArtifactEventType, data?: JsonValue): void {
        if (this.#eventStream === undefined || this.#streamAbort?.signal.aborted) return;
        const seq = this.#eventStream.append(type, "info", {
            instance,
            ...(data === undefined ? {} : { data }),
        });
        if (seq > this.#eventHistoryLimit && seq % 64 === 0) this.#objectRegistry.sweep();
    }
}

function toArtifactEvent(entry: StreamEvent): ArtifactEvent {
    const raw =
        typeof entry.data === "object" && entry.data !== null && !Array.isArray(entry.data)
            ? (entry.data as { data?: JsonValue; instance?: string })
            : {};
    return {
        at: entry.at,
        ...(raw.data === undefined ? {} : { data: raw.data }),
        instance: raw.instance ?? "",
        seq: entry.seq,
        type: entry.type as ArtifactEventType,
    };
}

const DEFAULT_ARTIFACT_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_ARTIFACT_EVENT_HISTORY_LIMIT = 512;
const DEFAULT_ARTIFACT_TERMINAL_HISTORY_LIMIT = 256;

interface ArtifactServiceOptions {
    chunkBytes?: number;
    directTransfer?: boolean;
    eventHistoryLimit?: number;
    objectRegistry: ObjectRegistry;
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    resolveInstanceId?: (instanceName: string) => string | undefined;
    resolveInstanceName?: (instanceId: string) => string | undefined;
    schedule?: (task: () => void) => void;
    shareUrl: (token: string) => string;
    storageDir: string;
    terminalHistoryLimit?: number;
}
