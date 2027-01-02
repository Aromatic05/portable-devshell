import { randomUUID } from "node:crypto";
import {
    chmod,
    mkdir,
    readdir,
    readFile as fsReadFile,
    realpath,
    rename,
    stat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import {
    shellQuoteArg,
    type DevShellPool,
    type ExecTarget,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    DirectoryBrowseEntry,
    DirectoryBrowseResponse,
    JsonValue,
    WorkspaceFileEntry,
} from "@portable-devshell/harness-contracts";

import { truncateUtf8Bytes } from "../../base/index.js";

import type {
    FileSearchHit,
    ListDirsInput,
    ReadFileResult,
    WorkspaceCallOptions,
    WorkspaceTarget,
} from "./Types.js";

const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_MAX_SEARCH_RESULTS = 200;
const REMOTE_WRITE_CHUNK_BYTES = 48 * 1024;

function isEscapingRelativePath(rel: string, isLocal: boolean): boolean {
    return (
        rel === ".." ||
        rel.startsWith("../") ||
        rel.startsWith("..\\") ||
        (isLocal ? isAbsolute(rel) : rel.startsWith("/"))
    );
}

export function toExecTarget(target: WorkspaceTarget): ExecTarget {
    return { instance: target.instance, workspace: target.path };
}

export function mergeTargetEnv(
    target: WorkspaceTarget,
    override?: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> | undefined {
    if (!target.env && !override) return undefined;
    return { ...(target.env ?? {}), ...(override ?? {}) };
}

export function normalizeTargetPath(isLocal: boolean, rawPath: string): string {
    return isLocal ? resolve(rawPath) : posix.normalize(rawPath);
}

export function resolveTargetPath(isLocal: boolean, root: string, targetPath?: string): string {
    const absRoot = normalizeTargetPath(isLocal, root);
    if (!targetPath || targetPath === "." || targetPath === "./") return absRoot;
    const candidate = isLocal
        ? isAbsolute(targetPath)
            ? resolve(targetPath)
            : resolve(absRoot, targetPath)
        : targetPath.startsWith("/")
          ? posix.normalize(targetPath)
          : posix.normalize(posix.join(absRoot, targetPath));
    const rel = isLocal ? relative(absRoot, candidate) : posix.relative(absRoot, candidate);
    if (isEscapingRelativePath(rel, isLocal)) {
        throw new Error(`Path "${targetPath}" escapes workspace root "${absRoot}".`);
    }
    return candidate;
}

export async function assertRealPathInside(
    absRoot: string,
    absPath: string,
    allowMissingLeaf = false,
): Promise<void> {
    const realRoot = await realpath(absRoot).catch(() => absRoot);
    let realTarget = await realpath(absPath).catch(() => undefined);
    if (!realTarget) {
        if (!allowMissingLeaf) return;
        // Walk up ancestors until we find an existing directory/symlink to verify containment
        let cur = dirname(absPath);
        while (true) {
            const resolved = await realpath(cur).catch(() => undefined);
            if (resolved) {
                realTarget = resolved;
                break;
            }
            const parent = dirname(cur);
            if (parent === cur) break;
            cur = parent;
        }
    }
    if (!realTarget) return;
    const rel = relative(realRoot, realTarget);
    if (isEscapingRelativePath(rel, true)) {
        throw new Error(`Path "${absPath}" escapes workspace root "${absRoot}" via symlink.`);
    }
}

/**
 * Ensures `dirPath` exists on local or remote instances using an existing parent `cwd`
 * (never a nonexistent target path) and fails loudly on non-zero exit.
 */
export async function ensureDir(
    pool: DevShellPool,
    target: WorkspaceTarget,
    dirPath: string,
    options: WorkspaceCallOptions & { readonly existingCwd?: string } = {},
): Promise<void> {
    if (pool.isLocalInstance(target.instance)) {
        await mkdir(resolve(dirPath), { recursive: true });
        return;
    }
    const execCwd = options.existingCwd ?? "/";
    const res = await pool.execCommand(
        { instance: target.instance, workspace: execCwd },
        ["mkdir", "-p", "--", dirPath],
        {
            cwd: execCwd,
            env: mergeTargetEnv(target, options.env),
            signal: options.signal,
            timeoutMs: options.timeoutMs,
        },
    );
    if (res.exitCode !== 0) {
        throw new Error(
            `Failed to create directory "${dirPath}": ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
        );
    }
}

function sortBrowseEntries(entries: DirectoryBrowseEntry[]): DirectoryBrowseEntry[] {
    return entries.sort((a, b) =>
        a.isDirectory !== b.isDirectory
            ? a.isDirectory
                ? -1
                : 1
            : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
}

function expandLocalTilde(rawPath: string | undefined, homePath: string): string {
    const trimmed = rawPath?.trim();
    if (!trimmed || trimmed === "~") return homePath;
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return join(homePath, trimmed.slice(2));
    }
    return trimmed;
}

export async function listHostDirs(
    pool: DevShellPool,
    input: ListDirsInput = {},
    options: WorkspaceCallOptions = {},
): Promise<DirectoryBrowseResponse> {
    const instance = input.instance?.trim() || "local";
    const includeHidden = input.includeHidden === true;

    if (pool.isLocalInstance(instance)) {
        const homePath = homedir();
        const requested = resolve(homePath, expandLocalTilde(input.path, homePath));
        const targetStat = await stat(requested).catch(() => undefined);
        if (!targetStat?.isDirectory()) {
            const parent = dirname(requested);
            return {
                instance,
                path: requested,
                homePath,
                ...(parent !== requested ? { parentPath: parent } : {}),
                exists: false,
                entries: [],
            };
        }

        const realDir = await realpath(requested).catch(() => requested);
        const parent = dirname(realDir);
        const dirents = await readdir(realDir, { withFileTypes: true }).catch(() => []);
        const entries: DirectoryBrowseEntry[] = [];
        for (const entry of dirents) {
            if (!includeHidden && entry.name.startsWith(".")) continue;
            const fullPath = join(realDir, entry.name);
            let isDirectory: boolean | undefined;
            if (entry.isDirectory()) {
                isDirectory = true;
            } else if (entry.isFile()) {
                isDirectory = false;
            } else if (entry.isSymbolicLink()) {
                const linkStat = await stat(fullPath).catch(() => undefined);
                if (linkStat?.isDirectory()) isDirectory = true;
                else if (linkStat?.isFile()) isDirectory = false;
            }
            if (isDirectory !== undefined) {
                entries.push({ name: entry.name, path: fullPath, isDirectory });
            }
        }
        return {
            instance,
            path: realDir,
            homePath,
            ...(parent !== realDir ? { parentPath: parent } : {}),
            exists: true,
            entries: sortBrowseEntries(entries),
        };
    }

    const instances = await pool.listInstances(options.signal).catch(() => []);
    const knownHome = instances.find((item) => item.name === instance)?.homeDirectory;
    const rawTarget = input.path?.trim() ?? "";
    const homeExpr = knownHome ? shellQuoteArg(knownHome) : '"${HOME:-/}"';
    const globExpr = includeHidden
        ? '"$REAL_TARGET"/* "$REAL_TARGET"/.[!.]* "$REAL_TARGET"/..?*'
        : '"$REAL_TARGET"/*';
    const script = [
        `HOME_DIR=${homeExpr}`,
        `RAW_TARGET=${shellQuoteArg(rawTarget)}`,
        'if [ -z "$RAW_TARGET" ] || [ "$RAW_TARGET" = "~" ]; then',
        '  TARGET="$HOME_DIR"',
        'elif [ "${RAW_TARGET#~/}" != "$RAW_TARGET" ]; then',
        '  TARGET="$HOME_DIR/${RAW_TARGET#~/}"',
        'elif [ "${RAW_TARGET#/}" = "$RAW_TARGET" ]; then',
        '  TARGET="$HOME_DIR/$RAW_TARGET"',
        "else",
        '  TARGET="$RAW_TARGET"',
        "fi",
        'printf "HOME\\t%s\\n" "$HOME_DIR"',
        'if [ ! -d "$TARGET" ]; then',
        '  printf "MISSING\\t%s\\n" "$TARGET"',
        "  exit 0",
        "fi",
        'REAL_TARGET=$(cd "$TARGET" 2>/dev/null && pwd -P) || REAL_TARGET="$TARGET"',
        'printf "EXISTS\\t%s\\n" "$REAL_TARGET"',
        `for entry in ${globExpr}; do`,
        '  [ -e "$entry" ] || continue',
        '  base=$(basename "$entry")',
        '  if [ -d "$entry" ]; then',
        '    printf "D\\t%s\\n" "$base"',
        '  elif [ -f "$entry" ]; then',
        '    printf "F\\t%s\\n" "$base"',
        "  fi",
        "done",
    ].join("\n");

    const execCwd = knownHome ?? "/";
    const execRes = await pool.execCommand({ instance, workspace: execCwd }, script, {
        cwd: execCwd,
        env: options.env,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 15_000,
    });
    if (execRes.exitCode !== 0) {
        throw new Error(
            `Failed to browse remote directory on "${instance}": ${execRes.stderr.trim() || execRes.stdout.trim() || `exit ${execRes.exitCode}`}`,
        );
    }

    let homePath = knownHome;
    let resolvedPath = rawTarget || knownHome || "/";
    let exists = false;
    const entries: DirectoryBrowseEntry[] = [];

    for (const line of execRes.stdout.split(/\r?\n/u)) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const tag = line.slice(0, tab);
        const value = line.slice(tab + 1);
        if (tag === "HOME" && value) {
            homePath = posix.normalize(value);
        } else if (tag === "EXISTS" && value) {
            exists = true;
            resolvedPath = posix.normalize(value);
        } else if (tag === "MISSING" && value) {
            exists = false;
            resolvedPath = posix.normalize(value);
        } else if ((tag === "D" || tag === "F") && value) {
            entries.push({
                name: value,
                path: posix.join(resolvedPath, value),
                isDirectory: tag === "D",
            });
        }
    }

    const parent = posix.dirname(resolvedPath);
    return {
        instance,
        path: resolvedPath,
        ...(homePath ? { homePath } : {}),
        ...(parent !== resolvedPath ? { parentPath: parent } : {}),
        exists,
        entries: exists ? sortBrowseEntries(entries) : [],
    };
}

export async function listWorkspaceFiles(
    pool: DevShellPool,
    target: WorkspaceTarget,
    relPath?: string,
    options: WorkspaceCallOptions & { includeHidden?: boolean; includeGitDir?: boolean } = {},
): Promise<WorkspaceFileEntry[]> {
    const includeHidden = options.includeHidden ?? true;
    const includeGitDir = options.includeGitDir ?? false;

    if (pool.isLocalInstance(target.instance)) {
        const absRoot = resolve(target.path);
        const dirPath = resolveTargetPath(true, absRoot, relPath);
        await assertRealPathInside(absRoot, dirPath);
        const dirents = await readdir(dirPath, { withFileTypes: true });
        const entries: WorkspaceFileEntry[] = [];
        for (const entry of dirents) {
            if (!includeGitDir && entry.name === ".git") continue;
            if (!includeHidden && entry.name.startsWith(".")) continue;
            const fullPath = join(dirPath, entry.name);
            const rel = relative(absRoot, fullPath).split("\\").join("/");
            let size: number | undefined;
            if (!entry.isDirectory()) {
                size = await stat(fullPath)
                    .then((s) => s.size)
                    .catch(() => undefined);
            }
            entries.push({
                path: rel,
                name: entry.name,
                isDirectory: entry.isDirectory(),
                ...(size !== undefined ? { size } : {}),
            });
        }
        return sortFileEntries(entries);
    }

    const remoteDir = resolveTargetPath(false, target.path, relPath);
    const relDir = posix.relative(posix.normalize(target.path), remoteDir);
    const pattern = relDir && relDir !== "." ? `${escapeGlobPattern(relDir)}/*` : "*";
    const res = await pool.callProjectedTool(
        {
            instance: target.instance,
            workspace: target.path,
            attachedEnvironments: target.attachedEnvironments,
            taskHandles: false,
            includeInstanceList: false,
        },
        "file_glob",
        { patterns: [pattern], maxDepth: 1, gitignore: false, hidden: includeHidden },
        options.signal,
    );
    return sortFileEntries(parseRemoteGlobEntries(res.structured, includeHidden, includeGitDir));
}

export async function readWorkspaceFile(
    pool: DevShellPool,
    target: WorkspaceTarget,
    filePath: string,
    options: WorkspaceCallOptions & { maxBytes?: number } = {},
): Promise<ReadFileResult> {
    const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_READ_BYTES);

    if (pool.isLocalInstance(target.instance)) {
        const absRoot = resolve(target.path);
        const absPath = resolveTargetPath(true, absRoot, filePath);
        await assertRealPathInside(absRoot, absPath);
        const raw = await fsReadFile(absPath);
        const truncatedRes = truncateUtf8Bytes(raw.toString("utf8"), maxBytes);
        return {
            path: relative(absRoot, absPath).split("\\").join("/"),
            content: truncatedRes.text,
            size: raw.byteLength,
            ...(truncatedRes.truncated ? { truncated: true } : {}),
        };
    }

    const remoteAbs = resolveTargetPath(false, target.path, filePath);
    const relPath = posix.relative(posix.normalize(target.path), remoteAbs);
    const res = await pool.callProjectedTool(
        {
            instance: target.instance,
            workspace: target.path,
            attachedEnvironments: target.attachedEnvironments,
            taskHandles: false,
            includeInstanceList: false,
        },
        "file_read",
        { files: [{ path: relPath || remoteAbs, view: "raw" }] },
        options.signal,
    );
    const parsed = parseRemoteFileRead(res.structured, res.text, res.isError === true);
    const totalBytes = Buffer.byteLength(parsed.content, "utf8");
    const truncatedRes = truncateUtf8Bytes(parsed.content, maxBytes);
    return {
        path: relPath,
        content: truncatedRes.text,
        size: totalBytes,
        ...(parsed.truncated || truncatedRes.truncated ? { truncated: true } : {}),
    };
}

export async function writeWorkspaceFile(
    pool: DevShellPool,
    target: WorkspaceTarget,
    filePath: string,
    content: string,
    options: WorkspaceCallOptions & { createParents?: boolean } = {},
): Promise<{ readonly path: string; readonly bytes: number }> {
    const createParents = options.createParents ?? true;
    const rawBuf = Buffer.from(content, "utf8");
    const bytes = rawBuf.byteLength;

    if (pool.isLocalInstance(target.instance)) {
        const absRoot = resolve(target.path);
        const absPath = resolveTargetPath(true, absRoot, filePath);
        await assertRealPathInside(absRoot, absPath, true);
        const existingMode = await stat(absPath)
            .then((s) => s.mode & 0o777)
            .catch(() => undefined);
        const parent = dirname(absPath);
        if (createParents) await mkdir(parent, { recursive: true });
        await assertRealPathInside(absRoot, parent);
        const tmpPath = join(parent, `.harness-tmp-${randomUUID()}`);
        await fsWriteFile(
            tmpPath,
            rawBuf,
            existingMode !== undefined ? { mode: existingMode } : undefined,
        );
        if (existingMode !== undefined) {
            await chmod(tmpPath, existingMode).catch(() => undefined);
        }
        await rename(tmpPath, absPath);
        return { path: relative(absRoot, absPath).split("\\").join("/"), bytes };
    }

    const remoteAbs = resolveTargetPath(false, target.path, filePath);
    const relPath = posix.relative(posix.normalize(target.path), remoteAbs);
    const parent = posix.dirname(remoteAbs);
    const tmpPath = `${parent}/.harness-tmp-${randomUUID()}`;
    const execOpts = {
        cwd: target.path,
        env: mergeTargetEnv(target, options.env),
        signal: options.signal,
        timeoutMs: options.timeoutMs,
    };

    const runStep = async (cmd: string) => {
        const res = await pool.execCommand(toExecTarget(target), cmd, execOpts);
        if (res.exitCode !== 0) {
            throw new Error(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`);
        }
    };

    try {
        await runStep(
            [
                ...(createParents ? [`mkdir -p -- ${shellQuoteArg(parent)}`] : []),
                `: > ${shellQuoteArg(tmpPath)}`,
            ].join(" && "),
        );

        // Write in bounded chunks to avoid Linux ARG_MAX (E2BIG) on large files
        for (let offset = 0; offset < rawBuf.byteLength; offset += REMOTE_WRITE_CHUNK_BYTES) {
            const b64 = rawBuf
                .subarray(offset, Math.min(offset + REMOTE_WRITE_CHUNK_BYTES, rawBuf.byteLength))
                .toString("base64");
            await runStep(
                `printf %s ${shellQuoteArg(b64)} | base64 -d >> ${shellQuoteArg(tmpPath)}`,
            );
        }

        await runStep(
            [
                `if [ -e ${shellQuoteArg(remoteAbs)} ]; then chmod --reference=${shellQuoteArg(remoteAbs)} ${shellQuoteArg(tmpPath)} 2>/dev/null || true; fi`,
                `mv -f -- ${shellQuoteArg(tmpPath)} ${shellQuoteArg(remoteAbs)}`,
            ].join(" && "),
        );
    } catch (error) {
        await pool
            .execCommand(toExecTarget(target), ["rm", "-f", "--", tmpPath], {
                cwd: target.path,
                env: mergeTargetEnv(target, options.env),
            })
            .catch(() => undefined);
        throw new Error(
            `Failed to write remote file "${relPath}": ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    return { path: relPath, bytes };
}

const SKIP_SEARCH_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    "target",
    ".turbo",
    ".cache",
    "coverage",
    "__pycache__",
]);

export async function searchWorkspaceFiles(
    pool: DevShellPool,
    target: WorkspaceTarget,
    query: string,
    options: WorkspaceCallOptions & {
        mode?: "content" | "filename" | "all";
        caseSensitive?: boolean;
        maxResults?: number;
        includeHidden?: boolean;
    } = {},
): Promise<FileSearchHit[]> {
    const mode = options.mode ?? "all";
    const trimmed = query.trim();
    if (!trimmed && mode !== "filename") return [];
    const maxResults = Math.max(
        1,
        Math.min(options.maxResults ?? DEFAULT_MAX_SEARCH_RESULTS, 1000),
    );
    const caseSensitive = options.caseSensitive ?? false;
    const includeHidden = options.includeHidden ?? false;

    if (pool.isLocalInstance(target.instance)) {
        return await searchLocalFiles(
            resolve(target.path),
            trimmed,
            mode,
            caseSensitive,
            includeHidden,
            maxResults,
            options.signal,
        );
    }

    const hits: FileSearchHit[] = [];
    const bridgeTarget = {
        instance: target.instance,
        workspace: target.path,
        attachedEnvironments: target.attachedEnvironments,
        taskHandles: false,
        includeInstanceList: false,
    };

    if (mode === "filename" || mode === "all") {
        const pattern = trimmed ? `**/*${escapeGlobPattern(trimmed)}*` : "**/*";
        const globRes = await pool.callProjectedTool(
            bridgeTarget,
            "file_glob",
            { patterns: [pattern], hidden: includeHidden },
            options.signal,
        );
        for (const entry of parseRemoteGlobEntries(globRes.structured, includeHidden, false)) {
            if (entry.isDirectory) continue;
            hits.push({ path: entry.path, kind: "filename" });
            if (hits.length >= maxResults) return hits;
        }
    }

    if ((mode === "content" || mode === "all") && trimmed) {
        const grepRes = await pool.callProjectedTool(
            bridgeTarget,
            "file_grep",
            { pattern: trimmed, syntax: "literal", caseSensitive, hidden: includeHidden },
            options.signal,
        );
        for (const hit of parseRemoteGrepHits(grepRes.structured)) {
            hits.push(hit);
            if (hits.length >= maxResults) return hits;
        }
    }
    return hits;
}

export function escapeGlobPattern(value: string): string {
    return value.replace(/[\\*?[\]{}()!]/gu, (ch) => `\\${ch}`);
}

async function searchLocalFiles(
    absRoot: string,
    query: string,
    mode: "content" | "filename" | "all",
    caseSensitive: boolean,
    includeHidden: boolean,
    maxResults: number,
    signal?: AbortSignal,
): Promise<FileSearchHit[]> {
    const hits: FileSearchHit[] = [];
    const needle = caseSensitive ? query : query.toLowerCase();
    const queue = [absRoot];

    while (queue.length > 0 && hits.length < maxResults) {
        signal?.throwIfAborted();
        const dir = queue.shift()!;
        const dirents = await readdir(dir, { withFileTypes: true }).catch(() => []);
        dirents.sort((a, b) =>
            a.isDirectory() !== b.isDirectory()
                ? a.isDirectory()
                    ? 1
                    : -1
                : a.name.localeCompare(b.name),
        );
        for (const entry of dirents) {
            if (hits.length >= maxResults) break;
            if (entry.isDirectory() && SKIP_SEARCH_DIRS.has(entry.name)) continue;
            if (!includeHidden && entry.name.startsWith(".")) continue;
            const fullPath = join(dir, entry.name);
            const rel = relative(absRoot, fullPath).split("\\").join("/");
            if (entry.isDirectory()) {
                queue.push(fullPath);
                continue;
            }
            if (mode === "filename" || mode === "all") {
                const hay = caseSensitive ? rel : rel.toLowerCase();
                if (!needle || hay.includes(needle)) {
                    hits.push({ path: rel, kind: "filename" });
                    if (hits.length >= maxResults) break;
                }
            }
            if (mode === "filename" || !needle) continue;
            if (mode === "content" || mode === "all") {
                try {
                    const info = await stat(fullPath);
                    if (info.size > DEFAULT_MAX_READ_BYTES) continue;
                    const buf = await fsReadFile(fullPath);
                    if (buf.includes(0)) continue;
                    const lines = buf.toString("utf8").split(/\r?\n/u);
                    for (let i = 0; i < lines.length && hits.length < maxResults; i += 1) {
                        const line = lines[i]!;
                        if ((caseSensitive ? line : line.toLowerCase()).includes(needle)) {
                            hits.push({
                                path: rel,
                                line: i + 1,
                                text: line.trim(),
                                kind: "content",
                            });
                        }
                    }
                } catch {
                    // Ignore unreadable files during search
                }
            }
        }
    }
    return hits;
}

function sortFileEntries(entries: WorkspaceFileEntry[]): WorkspaceFileEntry[] {
    return entries.sort((a, b) =>
        a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name),
    );
}

function extractErrorMessage(err: JsonValue | undefined): string | undefined {
    if (typeof err === "string" && err.trim().length > 0) return err.trim();
    if (typeof err === "object" && err !== null && !Array.isArray(err)) {
        const msg = (err as Record<string, JsonValue>).message;
        return typeof msg === "string" && msg.trim().length > 0 ? msg.trim() : JSON.stringify(err);
    }
    return undefined;
}

function parseRemoteGlobEntries(
    structured: JsonValue,
    includeHidden: boolean,
    includeGitDir: boolean,
): WorkspaceFileEntry[] {
    if (typeof structured !== "object" || structured === null || Array.isArray(structured))
        return [];
    const rawEntries = (structured as Record<string, JsonValue>).entries;
    if (!Array.isArray(rawEntries)) return [];
    const out: WorkspaceFileEntry[] = [];
    for (const item of rawEntries) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const rec = item as Record<string, JsonValue>;
        const rawPath =
            typeof rec.path === "string"
                ? rec.path.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "")
                : undefined;
        if (!rawPath || rawPath === ".") continue;
        const name = posix.basename(rawPath);
        if (!includeGitDir && name === ".git") continue;
        if (!includeHidden && name.startsWith(".")) continue;
        out.push({
            path: rawPath,
            name,
            isDirectory: rec.type === "directory",
            ...(typeof rec.size === "number" ? { size: rec.size } : {}),
        });
    }
    return out;
}

export function parseRemoteFileRead(
    structured: JsonValue,
    fallbackText: string,
    isError = false,
): { readonly content: string; readonly truncated: boolean } {
    if (typeof structured === "object" && structured !== null && !Array.isArray(structured)) {
        const rec = structured as Record<string, JsonValue>;
        const topErr = extractErrorMessage(rec.error);
        if (topErr !== undefined) throw new Error(topErr);
        if (Array.isArray(rec.files) && rec.files.length > 0) {
            const first = rec.files[0];
            if (typeof first === "object" && first !== null && !Array.isArray(first)) {
                const fileRec = first as Record<string, JsonValue>;
                const fileErr = extractErrorMessage(fileRec.error);
                if (fileErr !== undefined) throw new Error(fileErr);
                if (typeof fileRec.content === "string") {
                    return { content: fileRec.content, truncated: fileRec.truncated === true };
                }
            }
        }
        if (typeof rec.content === "string") {
            return { content: rec.content, truncated: rec.truncated === true };
        }
    }
    if (isError) {
        throw new Error(fallbackText.trim() || "Remote file read failed.");
    }
    return { content: fallbackText, truncated: false };
}

function parseRemoteGrepHits(structured: JsonValue): FileSearchHit[] {
    if (typeof structured !== "object" || structured === null || Array.isArray(structured))
        return [];
    const files = (structured as Record<string, JsonValue>).files;
    if (!Array.isArray(files)) return [];
    const hits: FileSearchHit[] = [];
    for (const entry of files) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
        const rec = entry as Record<string, JsonValue>;
        const filePath =
            typeof rec.path === "string" ? rec.path.replace(/^(?:\.\/)+/u, "") : undefined;
        if (!filePath) continue;
        if (typeof rec.content === "string") {
            for (const rawLine of rec.content.split(/\r?\n/u)) {
                const match = /^(\d+)[:\-](.*)$/u.exec(rawLine);
                if (match) {
                    hits.push({
                        path: filePath,
                        line: Number(match[1]),
                        text: match[2]!.trim(),
                        kind: "content",
                    });
                }
            }
        } else {
            hits.push({ path: filePath, kind: "content" });
        }
    }
    return hits;
}
