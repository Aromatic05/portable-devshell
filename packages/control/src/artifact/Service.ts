import type {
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
import {
    ArtifactEventLog,
    DEFAULT_ARTIFACT_EVENT_HISTORY_LIMIT,
} from "./EventLog.js";
import { ArtifactRecordStore } from "./RecordStore.js";
import { ArtifactImageService } from "./Image.js";
import {
    ArtifactShareService,
    type ArtifactShareAccess,
} from "./Share.js";
import { ArtifactTransferService } from "./Transfer.js";
import { requireArtifactEndpoint } from "./Source.js";
import type { ArtifactApi, ArtifactOwnershipOptions } from "./Api.js";

export class ArtifactService implements ArtifactApi {
    readonly #resolveEndpoint: ArtifactServiceOptions["resolveEndpoint"];
    readonly #eventLog: ArtifactEventLog;
    readonly #imageService: ArtifactImageService;
    readonly #recordStore: ArtifactRecordStore;
    readonly #shareService: ArtifactShareService;
    readonly #transferService: ArtifactTransferService;
    #initialized = false;
    #cleanupPending = false;

    constructor(options: ArtifactServiceOptions) {
        this.#resolveEndpoint = options.resolveEndpoint;
        const chunkBytes = options.chunkBytes ?? DEFAULT_ARTIFACT_CHUNK_BYTES;
        if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) {
            throw new TypeError(
                "Artifact chunkBytes must be a positive integer.",
            );
        }
        const terminalHistoryLimit =
            options.terminalHistoryLimit ??
            DEFAULT_ARTIFACT_TERMINAL_HISTORY_LIMIT;
        if (
            !Number.isSafeInteger(terminalHistoryLimit) ||
            terminalHistoryLimit < 0
        ) {
            throw new TypeError(
                "Artifact terminalHistoryLimit must be a non-negative safe integer.",
            );
        }
        this.#eventLog = new ArtifactEventLog(
            options.eventHistoryLimit ?? DEFAULT_ARTIFACT_EVENT_HISTORY_LIMIT,
        );
        this.#imageService = new ArtifactImageService({
            chunkBytes,
            resolveEndpoint: options.resolveEndpoint,
            storageDir: options.storageDir,
        });
        this.#recordStore = new ArtifactRecordStore(options.storageDir);
        this.#shareService = new ArtifactShareService({
            recordEvent: (instance, type, data) =>
                this.#recordEvent(instance, type, data),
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
            recordEvent: (instance, type, data) =>
                this.#recordEvent(instance, type, data),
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
        this.#eventLog.reset();

        try {
            await this.#imageService.initialize();
            await this.#recordStore.initialize();
            await this.#shareService.initialize();
            await this.#transferService.initialize();
            this.#initialized = true;
            this.#cleanupPending = false;
        } catch (error) {
            this.#initialized = false;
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
        this.#eventLog.close();
        await this.#shareService.stop();
        await this.#transferService.stop();
        this.#cleanupPending = false;
    }

    async viewImage(
        input: ArtifactViewImageInput,
        defaultInstance: string,
        signal?: AbortSignal,
    ): Promise<ArtifactViewImageResult> {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
        return await this.#imageService.view(input, defaultInstance, signal);
    }

    async readImage(imageRef: string): Promise<ArtifactImageContent> {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
        return await this.#imageService.read(imageRef);
    }

    async persistImage(
        bytes: Buffer,
        mediaType?: import("@portable-devshell/shared").ArtifactImageMediaType,
    ): Promise<ArtifactImageContent> {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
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

    async retainText(instance: string, text: string): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }> {
        return await requireArtifactEndpoint(this.#resolveEndpoint, instance, instance).retainText(text);
    }

    async createShare(
        input: ArtifactShareInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactShareResult> {
        return await this.#shareService.createShare(
            input,
            defaultInstance,
            ownership,
        );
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
        return await this.#shareService.readSharePayload(
            access,
            offsetBytes,
            maxBytes,
            signal,
        );
    }

    async finishShareDownload(
        token: string,
        completed: boolean,
        details?: JsonValue,
        options?: { consumesQuota?: boolean },
    ): Promise<void> {
        await this.#shareService.finishShareDownload(
            token,
            completed,
            details,
            options,
        );
    }

    async retireInstance(instance: string, instanceId?: string): Promise<void> {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
        await this.#shareService.retireInstance(instance, instanceId);
        await this.#transferService.retireInstance(instance, instanceId);
    }

    async startTransfer(
        input: ArtifactTransferStartInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactTransferResult> {
        return await this.#transferService.startTransfer(
            input,
            defaultInstance,
            ownership,
        );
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
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
        return {
            lastSeq: this.#eventLog.lastSeq,
            shares: this.#shareService.listShares(),
            transfers: this.#transferService.listTransfers(),
        };
    }

    /**
     * Serves one cursor-resumable artifact event stream: an initial seed (or a
     * stream.gap when the cursor fell out of the bounded replay window), then
     * live events as they are recorded. The handler stays pending until the
     * client closes the stream or aborts.
     */
    async subscribe(
        stream: MessageStream,
        fromSeq: number,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!this.#initialized) {
            throw new Error("ArtifactService is not initialized.");
        }
        let cursor = Math.max(1, fromSeq);
        const initial = this.#eventLog.read(cursor);
        if (initial.kind === "gap") {
            await stream.send({
                name: "gap",
                payload: {
                    latestSeq: initial.lastSeq,
                    oldestAvailableSeq: initial.nextSeq,
                    requestedFromSeq: cursor,
                },
                seq: initial.lastSeq,
            });
            cursor = initial.nextSeq;
        } else {
            await stream.send({
                name: "seed",
                payload: {
                    events: initial.events as unknown as JsonValue,
                    lastSeq: initial.lastSeq,
                },
            });
            cursor = initial.lastSeq + 1;
        }

        let closed = false;
        let wake: (() => void) | undefined;
        const unsubscribe = this.#eventLog.subscribe(() => wake?.());
        const onClose = () => {
            closed = true;
            wake?.();
        };
        stream.onClose(onClose);
        stream.onCancel(onClose);
        const onAbort = () => {
            closed = true;
            wake?.();
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            while (!closed && !this.#eventLog.closed) {
                const slice = this.#eventLog.read(cursor);
                if (slice.kind === "gap") {
                    await stream.send({
                        name: "gap",
                        payload: {
                            latestSeq: slice.lastSeq,
                            oldestAvailableSeq: slice.nextSeq,
                            requestedFromSeq: cursor,
                        },
                        seq: slice.lastSeq,
                    });
                    cursor = slice.nextSeq;
                    continue;
                }
                if (slice.events.length > 0) {
                    for (const event of slice.events) {
                        await stream.send({
                            name: "event",
                            payload: event as unknown as JsonValue,
                            seq: event.seq,
                        });
                        cursor = event.seq + 1;
                        if (closed) break;
                    }
                    continue;
                }
                await new Promise<void>((resolve) => {
                    wake = resolve;
                    if (
                        closed ||
                        this.#eventLog.closed ||
                        this.#eventLog.lastSeq >= cursor
                    ) {
                        wake = undefined;
                        resolve();
                    }
                });
                wake = undefined;
            }
        } catch {
            // The client closed the stream or a send failed; stop serving it.
        } finally {
            unsubscribe();
            signal?.removeEventListener("abort", onAbort);
            void stream.close().catch((error: unknown) => console.warn(error));
        }
    }

    async cancelTransfer(transferId: string): Promise<ArtifactTransferResult> {
        return await this.#transferService.cancelTransfer(transferId);
    }

    async waitForTransfer(transferId: string): Promise<ArtifactTransferRecord> {
        return await this.#transferService.waitForTransfer(transferId);
    }

    #recordEvent(
        instance: string,
        type: ArtifactEventType,
        data?: JsonValue,
    ): void {
        this.#eventLog.record(instance, type, data);
    }
}

const DEFAULT_ARTIFACT_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_ARTIFACT_TERMINAL_HISTORY_LIMIT = 256;

interface ArtifactServiceOptions {
    chunkBytes?: number;
    directTransfer?: boolean;
    eventHistoryLimit?: number;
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
