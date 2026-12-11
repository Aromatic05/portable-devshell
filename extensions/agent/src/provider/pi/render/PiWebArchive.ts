import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
    chmod,
    mkdir,
    readdir,
    readFile,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import type { Headers } from "tar-stream";

export const PI_WEB_ARCHIVE_FILENAME = "pi-web-standalone.tar.gz";

const TAR_BLOCK_SIZE = 512;
const READY_MARKER_FILENAME = ".pi-web-ready";
const CACHE_DIR_HASH_LENGTH = 24;
const HASH_DIR_PATTERN = /^[0-9a-f]{24,64}$/u;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIR_MODE = 0o755;

interface PendingDirectoryMode {
    depth: number;
    mode: number;
    path: string;
}

export interface EnsureExtractedPiWebOptions {
    archivePath: string;
    cacheRoot: string;
}

export async function ensureExtractedPiWebStandalone(
    options: EnsureExtractedPiWebOptions,
): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(options.archivePath)) {
        hash.update(chunk);
    }
    const fullHash = hash.digest("hex");
    const hashId = fullHash.slice(0, CACHE_DIR_HASH_LENGTH);
    const cacheRoot = resolve(options.cacheRoot);
    const targetDir = join(cacheRoot, hashId);

    if (await isValidExtractedDir(targetDir, fullHash)) {
        return targetDir;
    }

    await mkdir(cacheRoot, { recursive: true });
    const stagingDir = join(
        cacheRoot,
        `.staging-${hashId}-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
    );

    try {
        await mkdir(stagingDir, { recursive: true });
        await extractTarGzArchive(options.archivePath, stagingDir);
        if (!existsSync(join(stagingDir, "server.js"))) {
            throw new Error(
                `Extracted Pi Web standalone archive ${options.archivePath} is missing server.js.`,
            );
        }
        await writeFile(
            join(stagingDir, READY_MARKER_FILENAME),
            `${fullHash}\n`,
            "utf8",
        );

        await publishStagingDirectory(stagingDir, targetDir, fullHash);
    } catch (error) {
        await rm(stagingDir, { force: true, recursive: true }).catch(
            () => undefined,
        );
        throw error;
    }

    await pruneStaleCacheDirectories(cacheRoot, hashId);
    return targetDir;
}

export async function extractTarGzArchive(
    archivePath: string,
    targetDir: string,
): Promise<void> {
    const canonicalTarget = resolve(targetDir);
    await mkdir(canonicalTarget, { recursive: true });
    const { extract } = await import("tar-stream");
    const parser = extract();
    const extractedFiles = new Set<string>();
    const extractedDirs = new Set<string>();
    const pendingDirectoryModes: PendingDirectoryMode[] = [];
    let activeEntry: Promise<void> | undefined;
    let entryFailure: unknown;
    let lastEntryEnd = 0;
    let offset = 0;
    let lastDataEnd = 0;
    // tar-stream consumes extended headers internally. Ensure none are left
    // after the last real entry by allowing only zero-filled blocks after it.
    const trackTarEnd = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            let end = chunk.length;
            while (end > 0 && chunk[end - 1] === 0) end -= 1;
            if (end > 0) lastDataEnd = offset + end;
            offset += chunk.length;
            callback(null, chunk);
        },
    });

    parser.on("entry", (header, stream, next) => {
        // tar-stream 3.2.0 provides the body offset on the emitted header.
        const { byteOffset } = header as Headers & { byteOffset: number };
        const size = header.size ?? 0;
        lastEntryEnd =
            byteOffset + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
        activeEntry = extractEntry(header, stream).then(
            () => next(),
            (error: unknown) => {
                entryFailure = error;
                stream.destroy();
                next(error);
            },
        );
    });
    try {
        await pipeline(
            createReadStream(archivePath),
            createGunzip(),
            trackTarEnd,
            parser,
        );
    } catch (error) {
        await activeEntry;
        throw entryFailure ?? error;
    }
    if (lastDataEnd > lastEntryEnd) {
        throw new Error("Dangling extended tar header at end of archive.");
    }

    pendingDirectoryModes.sort((left, right) => right.depth - left.depth);
    for (const dir of pendingDirectoryModes) {
        await chmod(dir.path, dir.mode);
    }

    async function extractEntry(header: Headers, stream: Readable): Promise<void> {
        const { name: rawPath, size = 0, type } = header;
        const isDirectory = type === "directory";
        if (type !== "file" && !isDirectory) {
            throw new Error(`Unsupported tar entry type "${type}".`);
        }
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error(`Invalid tar entry size: ${rawPath}`);
        }
        const segments = validateArchivePath(rawPath, isDirectory);
        const normalizedPath = segments.join("/");
        const destPath = join(canonicalTarget, ...segments);
        const mode = (header.mode ?? 0) & 0o777;
        assertWithinTarget(canonicalTarget, destPath, rawPath);
        assertNoFileAncestor(extractedFiles, segments, normalizedPath);

        if (isDirectory) {
            if (size !== 0) {
                throw new Error(`Tar directory entry must have zero size: ${normalizedPath}`);
            }
            if (extractedFiles.has(normalizedPath)) {
                throw new Error(`Tar directory entry collides with existing file: ${normalizedPath}`);
            }
            stream.resume();
            await mkdir(destPath, { recursive: true });
            extractedDirs.add(normalizedPath);
            pendingDirectoryModes.push({
                depth: segments.length,
                mode: mode || DEFAULT_DIR_MODE,
                path: destPath,
            });
            return;
        }

        if (extractedFiles.has(normalizedPath)) {
            throw new Error(`Duplicate tar file entry: ${normalizedPath}`);
        }
        if (extractedDirs.has(normalizedPath)) {
            throw new Error(`Tar file entry collides with existing directory: ${normalizedPath}`);
        }
        await pipeline(stream, async (chunks) => {
            await mkdir(dirname(destPath), { recursive: true });
            await pipeline(chunks, createWriteStream(destPath, { flags: "wx" }));
        });
        await chmod(destPath, mode || DEFAULT_FILE_MODE);
        extractedFiles.add(normalizedPath);
    }
}

async function isValidExtractedDir(
    targetDir: string,
    expectedHash: string,
): Promise<boolean> {
    if (!existsSync(join(targetDir, "server.js"))) {
        return false;
    }
    try {
        const marker = await readFile(
            join(targetDir, READY_MARKER_FILENAME),
            "utf8",
        );
        return marker.trim() === expectedHash;
    } catch {
        return false;
    }
}

async function publishStagingDirectory(
    stagingDir: string,
    targetDir: string,
    expectedHash: string,
): Promise<void> {
    try {
        await rename(stagingDir, targetDir);
        return;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (
            code !== "EEXIST" &&
            code !== "ENOTEMPTY" &&
            code !== "EPERM" &&
            code !== "EACCES"
        ) {
            throw error;
        }
    }

    if (await isValidExtractedDir(targetDir, expectedHash)) {
        await rm(stagingDir, { force: true, recursive: true }).catch(
            () => undefined,
        );
        return;
    }

    await rm(targetDir, { force: true, recursive: true }).catch(
        () => undefined,
    );
    try {
        await rename(stagingDir, targetDir);
    } catch (retryError) {
        if (await isValidExtractedDir(targetDir, expectedHash)) {
            await rm(stagingDir, { force: true, recursive: true }).catch(
                () => undefined,
            );
            return;
        }
        throw retryError;
    }
}

async function pruneStaleCacheDirectories(
    cacheRoot: string,
    activeHashId: string,
): Promise<void> {
    try {
        const entries = await readdir(cacheRoot, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === activeHashId) continue;
            if (!HASH_DIR_PATTERN.test(entry.name)) continue;
            await rm(join(cacheRoot, entry.name), {
                force: true,
                recursive: true,
            }).catch(() => undefined);
        }
    } catch {
        // Best-effort pruning only
    }
}

function validateArchivePath(rawPath: string, isDirectory: boolean): string[] {
    if (
        rawPath.length === 0 ||
        rawPath.includes("\0") ||
        rawPath.includes("\\") ||
        rawPath.startsWith("/")
    ) {
        throw new Error(`Unsafe tar entry path: "${rawPath}".`);
    }
    const candidate =
        isDirectory && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    if (candidate.length === 0) {
        throw new Error(`Unsafe tar entry path: "${rawPath}".`);
    }
    const segments = candidate.split("/");
    if (WINDOWS_DRIVE_PREFIX_PATTERN.test(segments[0]!)) {
        throw new Error(`Unsafe tar entry path: "${rawPath}".`);
    }
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            throw new Error(`Unsafe tar entry path: "${rawPath}".`);
        }
    }
    return segments;
}

function assertWithinTarget(
    canonicalTarget: string,
    destPath: string,
    rawPath: string,
): void {
    const rel = relative(canonicalTarget, destPath);
    if (
        rel.length === 0 ||
        rel === ".." ||
        rel.startsWith("../") ||
        rel.startsWith("..\\") ||
        isAbsolute(rel)
    ) {
        throw new Error(`Tar entry escapes target directory: "${rawPath}".`);
    }
}

function assertNoFileAncestor(
    extractedFiles: Set<string>,
    segments: string[],
    normalizedPath: string,
): void {
    for (let i = 1; i < segments.length; i += 1) {
        const ancestor = segments.slice(0, i).join("/");
        if (extractedFiles.has(ancestor)) {
            throw new Error(
                `Tar entry traverses through existing file "${ancestor}": ${normalizedPath}`,
            );
        }
    }
}
