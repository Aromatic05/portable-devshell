import {
    createRemoteError,
    artifactErrorCodes,
    controlErrorCodes,
    runtimeErrorCodes,
} from "@portable-devshell/shared";
import type {
    ArtifactImageMediaType,
    ArtifactImageContent,
    ArtifactViewImageInput,
    ArtifactViewImageResult,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import {
    readImagePayloadSourceInput,
    readSourceInstance,
    requireArtifactEndpoint,
    sourceDescriptor,
} from "./Source.js";
import {
    chmod,
    mkdir,
    readdir,
    readFile,
    stat,
    unlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { artifactBlake3 } from "./host/Hash.js";

export const MAX_ARTIFACT_IMAGE_BYTES = 10 * 1024 * 1024;

const ARTIFACT_IMAGE_PAYLOAD_TTL_MS = 5 * 60 * 1000;

const MAX_ARTIFACT_IMAGE_CHUNK_BYTES = 1024 * 1024;

export class ArtifactImageService {
    readonly #chunkBytes: number;
    readonly #resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    readonly #store: ArtifactImageStore;

    constructor(options: {
        chunkBytes: number;
        resolveEndpoint: (
            instance: string,
            authorityInstance?: string,
        ) => WorkerArtifactApi | undefined;
        storageDir: string;
    }) {
        this.#chunkBytes = Math.min(
            options.chunkBytes,
            MAX_ARTIFACT_IMAGE_CHUNK_BYTES,
        );
        this.#resolveEndpoint = options.resolveEndpoint;
        this.#store = new ArtifactImageStore(options.storageDir);
    }

    async initialize(): Promise<void> {
        await this.#store.initialize();
    }

    async read(imageRef: string): Promise<ArtifactImageContent> {
        return await this.#store.read(imageRef);
    }

    async persist(
        bytes: Buffer,
        mediaType?: ArtifactImageMediaType,
    ): Promise<ArtifactImageContent> {
        if (bytes.length <= 0) {
            throw unsupported("Artifact image source is empty.");
        }
        if (bytes.length > MAX_ARTIFACT_IMAGE_BYTES) {
            throw createRemoteError({
                code: artifactErrorCodes.imageTooLarge,
                details: {
                    bytes: bytes.length,
                    maxBytes: MAX_ARTIFACT_IMAGE_BYTES,
                },
                message: `Artifact image exceeds the ${MAX_ARTIFACT_IMAGE_BYTES}-byte limit.`,
                retryable: false,
            });
        }
        const detected = detectArtifactImageMediaType(bytes.subarray(0, 16));
        if (mediaType !== undefined && mediaType !== detected) {
            throw unsupported(
                `Artifact image media type ${mediaType} does not match detected format ${detected}.`,
            );
        }
        return await this.#store.persist(bytes, detected);
    }

    async view(
        input: ArtifactViewImageInput,
        defaultInstance: string,
        signal?: AbortSignal,
    ): Promise<ArtifactViewImageResult> {
        throwIfAborted(signal);
        const sourceInstance = readSourceInstance(
            input.instance,
            defaultInstance,
        );
        const endpoint = requireArtifactEndpoint(
            this.#resolveEndpoint,
            sourceInstance,
            defaultInstance,
        );
        const sourceInput = readImagePayloadSourceInput(input);
        const opened = await endpoint.openArtifactPayload({
            ...sourceInput,
            expiresAtMs: Date.now() + ARTIFACT_IMAGE_PAYLOAD_TTL_MS,
        });

        try {
            if (opened.descriptor.type === "directoryArchive") {
                throw unsupported(
                    "Artifact image source must be a file or byte artifact.",
                );
            }
            if (opened.descriptor.payloadBytes <= 0) {
                throw unsupported("Artifact image source is empty.");
            }
            if (opened.descriptor.payloadBytes > MAX_ARTIFACT_IMAGE_BYTES) {
                throw createRemoteError({
                    code: artifactErrorCodes.imageTooLarge,
                    details: {
                        bytes: opened.descriptor.payloadBytes,
                        maxBytes: MAX_ARTIFACT_IMAGE_BYTES,
                    },
                    message: `Artifact image exceeds the ${MAX_ARTIFACT_IMAGE_BYTES}-byte limit.`,
                    retryable: false,
                });
            }

            const bytes = await this.#readPayload(
                endpoint,
                opened.payloadId,
                opened.descriptor.payloadBytes,
                signal,
            );
            const mediaType = detectArtifactImageMediaType(
                bytes.subarray(0, 16),
            );
            const stored = await this.#store.persist(bytes, mediaType);

            return {
                ...stored,
                name: opened.descriptor.name,
                source: sourceDescriptor(
                    sourceInstance,
                    sourceInput,
                    opened.descriptor,
                ),
            };
        } finally {
            await endpoint
                .closeArtifactPayload(opened.payloadId)
                .catch(() => undefined);
        }
    }

    async #readPayload(
        endpoint: ReturnType<typeof requireArtifactEndpoint>,
        payloadId: string,
        totalBytes: number,
        signal?: AbortSignal,
    ): Promise<Buffer> {
        const chunks: Buffer[] = [];
        let offsetBytes = 0;

        while (offsetBytes < totalBytes) {
            throwIfAborted(signal);
            const chunk = await endpoint.readArtifactPayload({
                maxBytes: Math.min(this.#chunkBytes, totalBytes - offsetBytes),
                offsetBytes,
                payloadId,
            });
            throwIfAborted(signal);
            validateChunk(chunk, payloadId, offsetBytes, totalBytes);
            const decoded = Buffer.from(chunk.bytes);
            if (decoded.length !== chunk.returnedBytes) {
                throw invalidPayload(
                    "Artifact image payload returned an invalid byte chunk.",
                );
            }
            chunks.push(decoded);
            offsetBytes += decoded.length;
        }

        const result = Buffer.concat(chunks, totalBytes);
        if (result.length !== totalBytes) {
            throw invalidPayload(
                "Artifact image payload length changed during reading.",
            );
        }
        return result;
    }
}

export function detectArtifactImageMediaType(
    header: Uint8Array,
): ArtifactImageMediaType {
    const bytes = Buffer.from(header);
    if (
        bytes.length >= 8 &&
        bytes
            .subarray(0, 8)
            .equals(
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            )
    ) {
        return "image/png";
    }
    if (
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
    ) {
        return "image/jpeg";
    }
    if (bytes.length >= 6) {
        const gif = bytes.subarray(0, 6).toString("ascii");
        if (gif === "GIF87a" || gif === "GIF89a") {
            return "image/gif";
        }
    }
    if (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
        return "image/webp";
    }
    throw unsupported(
        "Unsupported artifact image format; expected PNG, JPEG, GIF, or WebP.",
    );
}

function validateChunk(
    chunk: {
        eof: boolean;
        nextOffsetBytes?: number;
        offsetBytes: number;
        payloadId: string;
        returnedBytes: number;
        totalBytes: number;
    },
    payloadId: string,
    expectedOffset: number,
    expectedTotal: number,
): void {
    if (
        chunk.payloadId !== payloadId ||
        chunk.offsetBytes !== expectedOffset ||
        chunk.totalBytes !== expectedTotal ||
        !Number.isSafeInteger(chunk.returnedBytes) ||
        chunk.returnedBytes <= 0 ||
        chunk.returnedBytes > expectedTotal - expectedOffset
    ) {
        throw invalidPayload(
            "Artifact image payload returned inconsistent chunk metadata.",
        );
    }
    const expectedNext = expectedOffset + chunk.returnedBytes;
    if (chunk.eof !== expectedNext >= expectedTotal) {
        throw invalidPayload(
            "Artifact image payload returned an inconsistent eof marker.",
        );
    }
    if (!chunk.eof && chunk.nextOffsetBytes !== expectedNext) {
        throw invalidPayload(
            "Artifact image payload returned an unexpected next offset.",
        );
    }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted !== true) {
        return;
    }
    throw createRemoteError({
        code: runtimeErrorCodes.toolCallCancelled,
        cause: signal.reason,
        details: {
            reason:
                typeof signal.reason === "string"
                    ? signal.reason
                    : "client cancelled",
        },
        message: "Artifact image viewing was cancelled by the client.",
        retryable: true,
    });
}

function unsupported(message: string) {
    return createRemoteError({
        code: artifactErrorCodes.imageUnsupported,
        message,
        retryable: false,
    });
}

function invalidPayload(message: string) {
    return createRemoteError({
        code: artifactErrorCodes.payloadInvalid,
        message,
        retryable: true,
    });
}

const IMAGE_REF_PATTERN = /^([0-9a-f]{64})\.(png|jpg|gif|webp)$/u;
const DEFAULT_ARTIFACT_IMAGE_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_ARTIFACT_IMAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ARTIFACT_IMAGE_PRUNE_INTERVAL = 32;

export class ArtifactImageStore {
    readonly #root: string;
    readonly #maxBytes: number;
    readonly #retentionMs: number;
    #writesSincePrune = 0;
    #pruning?: Promise<void>;

    constructor(
        storageDir: string,
        options?: {
            maxBytes?: number;
            retentionMs?: number;
        },
    ) {
        this.#root = join(storageDir, "images");
        this.#maxBytes = options?.maxBytes ?? DEFAULT_ARTIFACT_IMAGE_MAX_BYTES;
        this.#retentionMs =
            options?.retentionMs ?? DEFAULT_ARTIFACT_IMAGE_RETENTION_MS;
    }

    async initialize(): Promise<void> {
        await mkdir(this.#root, { mode: 0o700, recursive: true });
        await chmod(this.#root, 0o700);
        await this.prune().catch(() => undefined);
    }

    async persist(
        bytes: Buffer,
        mediaType: ArtifactImageMediaType,
    ): Promise<ArtifactImageContent> {
        const blake3 = await artifactBlake3(bytes);
        const imageRef = `${blake3}.${extensionForMediaType(mediaType)}`;
        const directory = join(this.#root, blake3.slice(0, 2));
        const path = join(directory, imageRef);
        await mkdir(directory, { mode: 0o700, recursive: true });
        await chmod(directory, 0o700);
        try {
            await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
        } catch (error) {
            if (!isNodeError(error, "EEXIST")) throw error;
            const now = new Date();
            await utimes(path, now, now).catch(() => undefined);
        }
        await chmod(path, 0o600);
        this.#writesSincePrune += 1;
        if (this.#writesSincePrune >= ARTIFACT_IMAGE_PRUNE_INTERVAL) {
            this.#writesSincePrune = 0;
            void this.prune().catch(() => undefined);
        }
        return result(blake3, imageRef, mediaType, bytes);
    }

    async prune(nowMs = Date.now()): Promise<void> {
        if (this.#pruning !== undefined) {
            await this.#pruning;
            return;
        }
        this.#pruning = this.#prune(nowMs).finally(() => {
            this.#pruning = undefined;
        });
        await this.#pruning;
    }

    async #prune(nowMs: number): Promise<void> {
        let prefixes: string[];
        try {
            prefixes = await readdir(this.#root);
        } catch (error) {
            if (isNodeError(error, "ENOENT")) return;
            throw error;
        }
        const entries: Array<{ path: string; bytes: number; mtimeMs: number }> =
            [];
        const cutoffMs = nowMs - this.#retentionMs;
        let totalBytes = 0;

        for (const prefix of prefixes) {
            const dir = join(this.#root, prefix);
            let files: string[];
            try {
                files = await readdir(dir);
            } catch {
                continue;
            }
            for (const name of files) {
                if (!IMAGE_REF_PATTERN.test(name)) continue;
                const filePath = join(dir, name);
                let info;
                try {
                    info = await stat(filePath);
                } catch {
                    continue;
                }
                if (!info.isFile()) continue;
                if (info.mtimeMs < cutoffMs) {
                    await unlink(filePath).catch(() => undefined);
                    continue;
                }
                totalBytes += info.size;
                entries.push({
                    bytes: info.size,
                    mtimeMs: info.mtimeMs,
                    path: filePath,
                });
            }
        }

        if (totalBytes <= this.#maxBytes) return;
        entries.sort((left, right) => left.mtimeMs - right.mtimeMs);
        for (const entry of entries) {
            if (totalBytes <= this.#maxBytes) break;
            await unlink(entry.path).catch(() => undefined);
            totalBytes -= entry.bytes;
        }
    }

    async read(imageRef: string): Promise<ArtifactImageContent> {
        const parsed = parseImageRef(imageRef);
        const path = join(this.#root, parsed.blake3.slice(0, 2), imageRef);
        let bytes: Buffer;
        try {
            bytes = await readFile(path);
        } catch (error) {
            if (isNodeError(error, "ENOENT"))
                throw unavailable(
                    imageRef,
                    "Stored artifact image is unavailable.",
                );
            throw error;
        }
        const actualBlake3 = await artifactBlake3(bytes);
        if (actualBlake3 !== parsed.blake3) {
            throw unavailable(
                imageRef,
                "Stored artifact image failed its content hash check.",
            );
        }
        return result(
            parsed.blake3,
            imageRef,
            mediaTypeForExtension(parsed.extension),
            bytes,
        );
    }
}

function parseImageRef(imageRef: string): {
    blake3: string;
    extension: "gif" | "jpg" | "png" | "webp";
} {
    const match = IMAGE_REF_PATTERN.exec(imageRef);
    if (match === null) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { imageRef },
            message: "Invalid artifact image reference.",
            retryable: false,
        });
    }
    return {
        blake3: match[1]!,
        extension: match[2]! as "gif" | "jpg" | "png" | "webp",
    };
}

function extensionForMediaType(
    mediaType: ArtifactImageMediaType,
): "gif" | "jpg" | "png" | "webp" {
    switch (mediaType) {
        case "image/gif":
            return "gif";
        case "image/jpeg":
            return "jpg";
        case "image/png":
            return "png";
        case "image/webp":
            return "webp";
    }
}

function mediaTypeForExtension(
    extension: "gif" | "jpg" | "png" | "webp",
): ArtifactImageMediaType {
    switch (extension) {
        case "gif":
            return "image/gif";
        case "jpg":
            return "image/jpeg";
        case "png":
            return "image/png";
        case "webp":
            return "image/webp";
    }
}

function result(
    blake3: string,
    imageRef: string,
    mediaType: ArtifactImageMediaType,
    bytes: Buffer,
): ArtifactImageContent {
    return {
        blake3,
        bytes: bytes.length,
        content: bytes.toString("base64"),
        encoding: "base64",
        imageRef,
        mediaType,
    };
}

function unavailable(imageRef: string, message: string) {
    return createRemoteError({
        code: artifactErrorCodes.contentUnavailable,
        details: { imageRef },
        message,
        retryable: false,
    });
}

function isNodeError(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    );
}
