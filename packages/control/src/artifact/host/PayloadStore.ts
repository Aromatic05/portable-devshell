import { constants } from "node:fs";
import {
    chmod,
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    stat,
} from "node:fs/promises";
import {
    basename,
    dirname,
    extname,
    isAbsolute,
    join,
    relative,
    resolve,
    sep,
} from "node:path";
import { randomUUID } from "node:crypto";

import {
    createRemoteError,
    type ArtifactPayloadDescriptor,
} from "@portable-devshell/shared";

import { createArtifactDirectoryArchive } from "../Archive.js";
import { artifactHashFile, createArtifactHasher } from "./Hash.js";
import type { ArtifactHostAccessContext } from "./Model.js";

const RECORD_VERSION = 1;
const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_ACTIVE_PAYLOADS = 4096;
const MAX_PAYLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface StoredPayload {
    descriptor: ArtifactPayloadDescriptor;
    expiresAtMs: number;
    payloadId: string;
    version: number;
}

export class ArtifactHostPayloadStore {
    readonly #homeDirectory: string;
    readonly #maxActivePayloads: number;
    readonly #root: string;
    readonly #temporaryRoot: string;
    #activePayloadCount?: number;
    #countOperation: Promise<void> = Promise.resolve();
    #maintenanceScheduled = false;

    constructor(options: {
        homeDirectory: string;
        maxActivePayloads?: number;
        root: string;
    }) {
        this.#homeDirectory = options.homeDirectory;
        this.#maxActivePayloads =
            options.maxActivePayloads ?? DEFAULT_MAX_ACTIVE_PAYLOADS;
        this.#root = options.root;
        this.#temporaryRoot = join(options.root, "tmp");
    }

    async initialize(): Promise<void> {
        await mkdir(this.#temporaryRoot, { mode: 0o700, recursive: true });
        await chmod(this.#root, 0o700);
        await chmod(this.#temporaryRoot, 0o700);
        await clearDirectory(this.#temporaryRoot);
        if (!this.#maintenanceScheduled) {
            this.#maintenanceScheduled = true;
            setImmediate(() => {
                void this.#collectExpired().catch(() => undefined);
            });
        }
    }

    async openPath(
        rawPath: string,
        expiresAtMs: number,
        workspace: string,
        context: ArtifactHostAccessContext,
    ) {
        const now = Date.now();
        if (
            !Number.isSafeInteger(expiresAtMs) ||
            expiresAtMs <= now ||
            expiresAtMs - now > MAX_PAYLOAD_TTL_MS
        ) {
            throw artifactError(
                "artifact.invalidLease",
                "Host payload expiration must be within the next 7 days.",
            );
        }
        const sourcePath = await resolveSourcePath(
            rawPath,
            workspace,
            context,
            this.#homeDirectory,
        );
        const sourceMetadata = await lstat(sourcePath);
        if (sourceMetadata.isSymbolicLink()) {
            throw artifactError(
                "artifact.directoryUnsafe",
                "Host source must not be a symbolic link.",
            );
        }
        await this.#reservePayloadSlot();
        const payloadId = randomUUID();
        const temporaryPath = join(this.#temporaryRoot, `${payloadId}.tmp`);
        const dataPath = this.#dataPath(payloadId);
        let descriptor: ArtifactPayloadDescriptor;

        try {
            if (sourceMetadata.isFile()) {
                const { blake3, bytes } = await copyAndHashFile(
                    sourcePath,
                    temporaryPath,
                );
                descriptor = {
                    mediaType: inferArtifactMediaType(sourcePath),
                    name: requireName(sourcePath),
                    payloadBlake3: blake3,
                    payloadBytes: bytes,
                    type: "file",
                };
            } else if (sourceMetadata.isDirectory()) {
                const manifest = await createArtifactDirectoryArchive(
                    sourcePath,
                    temporaryPath,
                );
                const payload = await artifactHashFile(temporaryPath);
                descriptor = {
                    entryCount: manifest.entryCount,
                    logicalBytes: manifest.logicalBytes,
                    manifestBlake3: manifest.manifestBlake3,
                    mediaType: "application/zstd",
                    name: `${requireName(sourcePath)}.tar.zst`,
                    payloadBlake3: payload.blake3,
                    payloadBytes: payload.bytes,
                    type: "directoryArchive",
                };
            } else {
                throw artifactError(
                    "artifact.directoryUnsafe",
                    "Host source must be a regular file or directory.",
                );
            }
            await rename(temporaryPath, dataPath);
            const stored: StoredPayload = {
                descriptor,
                expiresAtMs,
                payloadId,
                version: RECORD_VERSION,
            };
            await atomicWriteJson(this.#metadataPath(payloadId), stored);
            return { descriptor, expiresAtMs, payloadId };
        } catch (error) {
            await rm(temporaryPath, { force: true }).catch(() => undefined);
            await rm(dataPath, { force: true }).catch(() => undefined);
            await this.#releasePayloadSlot();
            throw error;
        }
    }

    async read(
        payloadId: string,
        offsetBytes: number,
        maxBytes: number,
    ) {
        validateId(payloadId);
        if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
            throw artifactError(
                "artifact.invalidOffset",
                "offsetBytes must be a non-negative integer.",
            );
        }
        if (
            !Number.isSafeInteger(maxBytes) ||
            maxBytes < 1 ||
            maxBytes > MAX_READ_BYTES
        ) {
            throw artifactError(
                "artifact.invalidArguments",
                `maxBytes must be between 1 and ${MAX_READ_BYTES}.`,
            );
        }
        const stored = await this.#load(payloadId);
        if (stored.expiresAtMs <= Date.now()) {
            await this.close(payloadId);
            throw artifactError(
                "artifact.payloadExpired",
                "Host payload has expired.",
            );
        }
        if (offsetBytes > stored.descriptor.payloadBytes) {
            throw artifactError(
                "artifact.invalidOffset",
                "offsetBytes exceeds payload size.",
            );
        }
        const file = await open(this.#dataPath(payloadId), "r");
        try {
            const requested = Math.min(
                maxBytes,
                stored.descriptor.payloadBytes - offsetBytes,
            );
            const buffer = Buffer.alloc(requested);
            const { bytesRead } = await file.read(
                buffer,
                0,
                requested,
                offsetBytes,
            );
            const nextOffsetBytes = offsetBytes + bytesRead;
            const eof = nextOffsetBytes >= stored.descriptor.payloadBytes;
            return {
                bytes: buffer.subarray(0, bytesRead),
                eof,
                ...(eof ? {} : { nextOffsetBytes }),
                offsetBytes,
                payloadId,
                returnedBytes: bytesRead,
                totalBytes: stored.descriptor.payloadBytes,
            };
        } finally {
            await file.close();
        }
    }

    async close(payloadId: string): Promise<void> {
        validateId(payloadId);
        await this.#removePayloadFiles(payloadId);
    }

    async #collectExpired(): Promise<void> {
        const files = await readdir(this.#root);
        for (const file of files) {
            if (!file.endsWith(".json")) {
                continue;
            }
            const payloadId = file.slice(0, -5);
            try {
                const stored = await this.#load(payloadId);
                if (stored.expiresAtMs <= Date.now()) {
                    await this.close(payloadId);
                }
            } catch (error: unknown) {
                if (isNotFound(error)) {
                    await this.#removePayloadFiles(payloadId);
                    continue;
                }
                throw error;
            }
        }
    }

    async #reservePayloadSlot(): Promise<void> {
        await this.#runCountExclusive(async () => {
            this.#activePayloadCount ??= await this.#countPayloadRecords();
            if (this.#activePayloadCount >= this.#maxActivePayloads) {
                throw artifactError(
                    "artifact.quotaExceeded",
                    "Host payload count limit exceeded.",
                );
            }
            this.#activePayloadCount += 1;
        });
    }

    async #releasePayloadSlot(): Promise<void> {
        await this.#runCountExclusive(() => {
            if (this.#activePayloadCount !== undefined) {
                this.#activePayloadCount = Math.max(
                    0,
                    this.#activePayloadCount - 1,
                );
            }
        });
    }

    async #removePayloadFiles(payloadId: string): Promise<void> {
        await this.#runCountExclusive(async () => {
            const metadataPath = this.#metadataPath(payloadId);
            let existed = false;
            try {
                existed = (await stat(metadataPath)).isFile();
            } catch (error: unknown) {
                if (!isNotFound(error)) throw error;
            }
            await rm(metadataPath, { force: true });
            await rm(this.#dataPath(payloadId), { force: true });
            if (existed && this.#activePayloadCount !== undefined) {
                this.#activePayloadCount = Math.max(
                    0,
                    this.#activePayloadCount - 1,
                );
            }
        });
    }

    async #countPayloadRecords(): Promise<number> {
        const files = await readdir(this.#root);
        return files.filter((file) => /^[0-9a-f-]{36}\.json$/u.test(file))
            .length;
    }

    async #runCountExclusive<T>(operation: () => T | Promise<T>): Promise<T> {
        const previous = this.#countOperation;
        let release!: () => void;
        this.#countOperation = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    async #load(payloadId: string): Promise<StoredPayload> {
        validateId(payloadId);
        let value: unknown;
        try {
            const body = await readFile(this.#metadataPath(payloadId), "utf8");
            try {
                value = JSON.parse(body);
            } catch {
                value = undefined;
            }
        } catch (error: unknown) {
            if (!isNotFound(error)) throw error;
            throw artifactError(
                "artifact.payloadNotFound",
                "Host payload is unavailable.",
            );
        }
        if (!isStoredPayload(value, payloadId)) {
            throw artifactError(
                "artifact.payloadNotFound",
                "Host payload metadata is invalid.",
            );
        }
        let data;
        try {
            data = await stat(this.#dataPath(payloadId));
        } catch (error: unknown) {
            if (!isNotFound(error)) throw error;
        }
        if (
            data === undefined ||
            !data.isFile() ||
            data.size !== value.descriptor.payloadBytes
        ) {
            throw artifactError(
                "artifact.contentUnavailable",
                "Host payload content is unavailable.",
            );
        }
        return value;
    }

    #dataPath(payloadId: string): string {
        return join(this.#root, `${payloadId}.bin`);
    }

    #metadataPath(payloadId: string): string {
        return join(this.#root, `${payloadId}.json`);
    }
}

function inferArtifactMediaType(filePath: string): string {
    switch (extname(filePath).toLowerCase()) {
        case ".png":
            return "image/png";
        case ".jpg":
        case ".jpeg":
            return "image/jpeg";
        case ".webp":
            return "image/webp";
        case ".gif":
            return "image/gif";
        case ".svg":
            return "image/svg+xml";
        case ".pdf":
            return "application/pdf";
        case ".json":
            return "application/json";
        case ".md":
            return "text/markdown; charset=utf-8";
        case ".txt":
        case ".log":
            return "text/plain; charset=utf-8";
        case ".csv":
            return "text/csv; charset=utf-8";
        case ".html":
        case ".htm":
            return "text/html; charset=utf-8";
        case ".mp4":
            return "video/mp4";
        case ".mp3":
            return "audio/mpeg";
        case ".wav":
            return "audio/wav";
        case ".zip":
            return "application/zip";
        case ".tar":
            return "application/x-tar";
        case ".gz":
            return "application/gzip";
        case ".zst":
            return "application/zstd";
        default:
            return "application/octet-stream";
    }
}

async function resolveSourcePath(
    rawPath: string,
    rawWorkspace: string,
    context: ArtifactHostAccessContext,
    homeDirectory: string,
): Promise<string> {
    if (rawPath.length === 0) {
        throw artifactError(
            "artifact.hostPathDenied",
            "Host source path must not be empty.",
        );
    }
    if (!isAbsolute(rawWorkspace)) {
        throw artifactError(
            "artifact.hostPathDenied",
            "Host workspace must be an absolute path.",
        );
    }
    const workspace = await realpath(rawWorkspace).catch((error: unknown) => {
        throw artifactError(
            "artifact.hostPathDenied",
            "Host workspace is unavailable.",
            error,
        );
    });
    const expanded =
        rawPath === "~"
            ? homeDirectory
            : rawPath.startsWith("~/")
              ? join(homeDirectory, rawPath.slice(2))
              : rawPath;
    const requested = isAbsolute(expanded)
        ? resolve(expanded)
        : resolve(workspace, expanded);
    const requestedMetadata = await lstat(requested).catch((error: unknown) => {
        throw artifactError(
            "artifact.hostPathDenied",
            "Host source path is unavailable.",
            error,
        );
    });
    if (requestedMetadata.isSymbolicLink()) {
        throw artifactError(
            "artifact.directoryUnsafe",
            "Host source must not be a symbolic link.",
        );
    }
    const canonical = await realpath(requested);

    if (context.securityMode === "workspace") {
        if (context.provider !== "local") {
            throw artifactError(
                "artifact.hostPathDenied",
                "Workspace-restricted host access requires a local authority instance.",
            );
        }
        if (!isWithin(workspace, canonical)) {
            throw artifactError(
                "artifact.hostPathDenied",
                "Host source path is outside the authorized instance workspace.",
            );
        }
    }
    return canonical;
}

async function copyAndHashFile(
    sourcePath: string,
    targetPath: string,
): Promise<{ blake3: string; bytes: number }> {
    const source = await open(
        sourcePath,
        constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const target = await open(
        targetPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
    );
    const hasher = await createArtifactHasher();
    let bytes = 0;
    try {
        const sourceMetadata = await source.stat();
        if (!sourceMetadata.isFile()) {
            throw artifactError(
                "artifact.directoryUnsafe",
                "Host source is not a regular file.",
            );
        }
        const buffer = Buffer.allocUnsafe(64 * 1024);
        while (true) {
            const { bytesRead } = await source.read(
                buffer,
                0,
                buffer.length,
                null,
            );
            if (bytesRead === 0) {
                break;
            }
            const chunk = buffer.subarray(0, bytesRead);
            hasher.update(chunk);
            await writeAll(target, chunk);
            bytes += bytesRead;
        }
        await target.sync();
        return { blake3: hasher.digest("hex"), bytes };
    } finally {
        await Promise.allSettled([source.close(), target.close()]);
    }
}

async function writeAll(
    file: import("node:fs/promises").FileHandle,
    bytes: Buffer,
): Promise<void> {
    let offset = 0;
    while (offset < bytes.length) {
        const { bytesWritten } = await file.write(
            bytes,
            offset,
            bytes.length - offset,
            null,
        );
        if (bytesWritten <= 0) {
            throw artifactError(
                "artifact.storageFailed",
                "Host payload snapshot stopped making progress.",
            );
        }
        offset += bytesWritten;
    }
}

function requireName(path: string): string {
    const name = basename(path);
    if (name.length === 0 || name === "." || name === "..") {
        throw artifactError(
            "artifact.directoryUnsafe",
            "Host source has no usable file name.",
        );
    }
    return name;
}

function isWithin(root: string, candidate: string): boolean {
    const child = relative(root, candidate);
    return (
        child === "" ||
        (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child))
    );
}

function validateId(value: string): void {
    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
            value,
        )
    ) {
        throw artifactError(
            "artifact.invalidPayloadId",
            "payloadId is invalid.",
        );
    }
}

function isStoredPayload(
    value: unknown,
    payloadId: string,
): value is StoredPayload {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const record = value as Partial<StoredPayload>;
    return (
        record.version === RECORD_VERSION &&
        record.payloadId === payloadId &&
        typeof record.expiresAtMs === "number" &&
        typeof record.descriptor === "object" &&
        record.descriptor !== null &&
        typeof record.descriptor.payloadBytes === "number"
    );
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
        await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
        await file.sync();
    } catch (error) {
        await file.close().catch(() => undefined);
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
    await file.close();
    await rename(temporary, path).catch(async (error) => {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    });
    await syncDirectory(dirname(path));
}

async function syncDirectory(path: string): Promise<void> {
    if (process.platform === "win32") return;
    const directory = await open(path, "r");
    try {
        await directory.sync();
    } finally {
        await directory.close();
    }
}

async function clearDirectory(path: string): Promise<void> {
    for (const name of await readdir(path)) {
        await rm(join(path, name), { force: true, recursive: true });
    }
}

function artifactError(code: string, message: string, cause?: unknown) {
    return createRemoteError({
        code,
        message:
            cause instanceof Error ? `${message} ${cause.message}` : message,
        retryable: false,
    });
}

function isNotFound(error: unknown): error is NodeJS.ErrnoException {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
