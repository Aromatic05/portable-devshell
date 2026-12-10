import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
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
import { gunzipSync } from "node:zlib";

export const PI_WEB_ARCHIVE_FILENAME = "pi-web-standalone.tar.gz";

const TAR_BLOCK_SIZE = 512;
const READY_MARKER_FILENAME = ".pi-web-ready";
const CACHE_DIR_HASH_LENGTH = 24;
const HASH_DIR_PATTERN = /^[0-9a-f]{24,64}$/u;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIR_MODE = 0o755;

interface PaxAttributes {
    path?: string;
    size?: number;
}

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
    const archiveBytes = await readFile(options.archivePath);
    const fullHash = createHash("sha256").update(archiveBytes).digest("hex");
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
        await extractTarGzBuffer(archiveBytes, stagingDir);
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
    const archiveBytes = await readFile(archivePath);
    await extractTarGzBuffer(archiveBytes, targetDir);
}

export async function extractTarGzBuffer(
    archiveBytes: Buffer,
    targetDir: string,
): Promise<void> {
    const tarBuffer = gunzipSync(archiveBytes);
    const canonicalTarget = resolve(targetDir);
    await mkdir(canonicalTarget, { recursive: true });

    const extractedFiles = new Set<string>();
    const extractedDirs = new Set<string>();
    const pendingDirectoryModes: PendingDirectoryMode[] = [];

    let pendingPax: PaxAttributes | undefined;
    let pendingLongPath: string | undefined;
    let offset = 0;

    while (offset < tarBuffer.length) {
        const remaining = tarBuffer.length - offset;
        if (remaining < TAR_BLOCK_SIZE) {
            if (isZeroBlock(tarBuffer.subarray(offset))) {
                break;
            }
            throw new Error(
                `Truncated tar header at byte offset ${offset} (${remaining} bytes remaining).`,
            );
        }

        const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);
        if (isZeroBlock(header)) {
            if (pendingPax !== undefined || pendingLongPath !== undefined) {
                throw new Error(
                    "Dangling extended tar header before end of archive.",
                );
            }
            break;
        }

        verifyHeaderChecksum(header, offset);

        const headerSize = parseTarNumber(header.subarray(124, 136), "size");
        const parsedMode = parseTarNumber(header.subarray(100, 108), "mode");
        const typeflag = String.fromCharCode(header[156]!);

        offset += TAR_BLOCK_SIZE;

        if (typeflag === "x") {
            const payload = readEntryPayload(tarBuffer, offset, headerSize);
            offset += alignToBlock(headerSize);
            pendingPax = {
                ...pendingPax,
                ...parsePaxExtendedHeader(payload),
            };
            continue;
        }

        if (typeflag === "L") {
            const payload = readEntryPayload(tarBuffer, offset, headerSize);
            offset += alignToBlock(headerSize);
            pendingLongPath = decodeLongLinkPath(payload);
            continue;
        }

        const pax = pendingPax;
        const longPath = pendingLongPath;
        pendingPax = undefined;
        pendingLongPath = undefined;

        const isFile = typeflag === "0" || typeflag === "\0";
        const isDirectory = typeflag === "5";
        if (!isFile && !isDirectory) {
            throw new Error(
                `Unsupported tar entry type "${formatTypeflag(typeflag)}".`,
            );
        }

        const effectiveSize = pax?.size ?? headerSize;
        const payload = readEntryPayload(tarBuffer, offset, effectiveSize);
        offset += alignToBlock(effectiveSize);

        const rawPath = pax?.path ?? longPath ?? readUstarPath(header);
        const segments = validateArchivePath(rawPath, isDirectory);
        const normalizedPath = segments.join("/");
        const destPath = join(canonicalTarget, ...segments);
        assertWithinTarget(canonicalTarget, destPath, rawPath);

        if (isDirectory) {
            if (effectiveSize !== 0) {
                throw new Error(
                    `Tar directory entry must have zero size: ${normalizedPath}`,
                );
            }
            if (extractedFiles.has(normalizedPath)) {
                throw new Error(
                    `Tar directory entry collides with existing file: ${normalizedPath}`,
                );
            }
            assertNoFileAncestor(extractedFiles, segments, normalizedPath);
            await mkdir(destPath, { recursive: true });
            extractedDirs.add(normalizedPath);
            const dirMode = parsedMode & 0o777;
            pendingDirectoryModes.push({
                depth: segments.length,
                mode: dirMode !== 0 ? dirMode : DEFAULT_DIR_MODE,
                path: destPath,
            });
            continue;
        }

        if (extractedFiles.has(normalizedPath)) {
            throw new Error(`Duplicate tar file entry: ${normalizedPath}`);
        }
        if (extractedDirs.has(normalizedPath)) {
            throw new Error(
                `Tar file entry collides with existing directory: ${normalizedPath}`,
            );
        }
        assertNoFileAncestor(extractedFiles, segments, normalizedPath);

        await mkdir(dirname(destPath), { recursive: true });
        await writeFile(destPath, payload);
        const fileMode = parsedMode & 0o777;
        await chmod(destPath, fileMode !== 0 ? fileMode : DEFAULT_FILE_MODE);
        extractedFiles.add(normalizedPath);
    }

    if (pendingPax !== undefined || pendingLongPath !== undefined) {
        throw new Error("Dangling extended tar header at end of archive.");
    }

    pendingDirectoryModes.sort((left, right) => right.depth - left.depth);
    for (const dir of pendingDirectoryModes) {
        await chmod(dir.path, dir.mode);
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

function isZeroBlock(block: Buffer): boolean {
    for (let i = 0; i < block.length; i += 1) {
        if (block[i] !== 0) return false;
    }
    return true;
}

function verifyHeaderChecksum(header: Buffer, offset: number): void {
    const stored = parseTarNumber(header.subarray(148, 156), "checksum");
    let unsignedSum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
        unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (stored !== unsignedSum) {
        throw new Error(
            `Invalid tar header checksum at byte offset ${offset}: expected ${unsignedSum}, got ${stored}.`,
        );
    }
}

function parseTarNumber(field: Buffer, fieldName: string): number {
    if (field.length > 0 && (field[0]! & 0x80) !== 0) {
        let value = field[0]! & 0x7f;
        for (let i = 1; i < field.length; i += 1) {
            value = value * 256 + field[i]!;
            if (!Number.isSafeInteger(value)) {
                throw new Error(
                    `Tar ${fieldName} field exceeds safe integer range.`,
                );
            }
        }
        return value;
    }
    const text = readNullTerminatedAscii(field).trim();
    if (text.length === 0) return 0;
    if (!/^[0-7]+$/u.test(text)) {
        throw new Error(`Invalid octal tar ${fieldName} field: "${text}".`);
    }
    const parsed = Number.parseInt(text, 8);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid tar ${fieldName} field: "${text}".`);
    }
    return parsed;
}

function readNullTerminatedAscii(buffer: Buffer): string {
    const nullIndex = buffer.indexOf(0);
    const slice = nullIndex === -1 ? buffer : buffer.subarray(0, nullIndex);
    return slice.toString("latin1");
}

function readNullTerminatedUtf8(buffer: Buffer): string {
    const nullIndex = buffer.indexOf(0);
    const slice = nullIndex === -1 ? buffer : buffer.subarray(0, nullIndex);
    return slice.toString("utf8");
}

function readUstarPath(header: Buffer): string {
    const name = readNullTerminatedUtf8(header.subarray(0, 100));
    const magic = header.subarray(257, 263).toString("latin1");
    const prefix = magic.startsWith("ustar")
        ? readNullTerminatedUtf8(header.subarray(345, 500))
        : "";
    return prefix.length > 0 ? `${prefix}/${name}` : name;
}

function decodeLongLinkPath(payload: Buffer): string {
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) {
        end -= 1;
    }
    return payload.subarray(0, end).toString("utf8");
}

function parsePaxExtendedHeader(data: Buffer): PaxAttributes {
    const attributes: PaxAttributes = {};
    let pos = 0;
    while (pos < data.length) {
        const spaceIndex = data.indexOf(0x20, pos);
        if (spaceIndex === -1) {
            throw new Error(
                "Malformed PAX extended header: missing space delimiter.",
            );
        }
        const lengthText = data.subarray(pos, spaceIndex).toString("ascii");
        if (!/^\d+$/u.test(lengthText)) {
            throw new Error(
                `Malformed PAX extended header length: "${lengthText}".`,
            );
        }
        const recordLength = Number.parseInt(lengthText, 10);
        if (
            !Number.isSafeInteger(recordLength) ||
            recordLength <= spaceIndex - pos + 1 ||
            pos + recordLength > data.length
        ) {
            throw new Error(
                `Invalid PAX extended header record length: ${recordLength}.`,
            );
        }
        const recordEnd = pos + recordLength;
        if (data[recordEnd - 1] !== 0x0a) {
            throw new Error(
                "Malformed PAX extended header: missing trailing newline.",
            );
        }
        const body = data.subarray(spaceIndex + 1, recordEnd - 1);
        const eqIndex = body.indexOf(0x3d);
        if (eqIndex <= 0) {
            throw new Error(
                "Malformed PAX extended header: missing key=value separator.",
            );
        }
        const key = body.subarray(0, eqIndex).toString("utf8");
        const value = body.subarray(eqIndex + 1).toString("utf8");
        if (key === "path") {
            attributes.path = value;
        } else if (key === "size") {
            if (!/^\d+$/u.test(value)) {
                throw new Error(`Invalid PAX size attribute: "${value}".`);
            }
            const parsed = Number.parseInt(value, 10);
            if (!Number.isSafeInteger(parsed) || parsed < 0) {
                throw new Error(`Out-of-range PAX size attribute: "${value}".`);
            }
            attributes.size = parsed;
        }
        pos = recordEnd;
    }
    return attributes;
}

function readEntryPayload(
    tarBuffer: Buffer,
    offset: number,
    size: number,
): Buffer {
    const paddedSize = alignToBlock(size);
    if (offset + paddedSize > tarBuffer.length) {
        throw new Error(
            `Truncated tar entry payload at byte offset ${offset} (expected ${paddedSize} bytes).`,
        );
    }
    return tarBuffer.subarray(offset, offset + size);
}

function alignToBlock(size: number): number {
    return Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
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

function formatTypeflag(typeflag: string): string {
    const code = typeflag.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
        return typeflag;
    }
    return `0x${code.toString(16).padStart(2, "0")}`;
}
