import { basename, isAbsolute, relative } from "node:path";

import type { DiffFileRecord, DiffFileStatus } from "@portable-devshell/harness-contracts";
import { formatPatch, parsePatch, type StructuredPatch } from "diff";

export const CHECKPOINT_REF_PREFIX = "refs/harness/checkpoints/";
const INVALID_GIT_REF_CHARS = /[\s~^:?*[\]\\@{}]/u;
export const HARDENED_DIFF_PREFIX = [
    "-c",
    "core.quotepath=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "diff",
    "--find-renames",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--submodule=short",
    "--src-prefix=a/",
    "--dst-prefix=b/",
] as const;
const BINARY_EXTENSIONS = new Set(
    "pdf png jpg jpeg gif webp ico mp4 mov mp3 wav woff woff2 ttf zip tar gz 7z rar sqlite sqlite3 docx xlsx pptx odt ods odp epub wasm exe bin".split(
        " ",
    ),
);
export interface GitCommandOutput {
    readonly stdout: string;
    readonly stderr: string;
}
export type GitExecutor = (
    cwd: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
) => Promise<GitCommandOutput>;
export interface VcsServiceOptions {
    gitBin?: string;
    timeoutMs?: number;
    worktreesRoot?: string;
    gitExecutor?: GitExecutor;
    remote?: boolean;
}
export function isBinaryFormat(filePath: string): boolean {
    const name = basename(filePath);
    const dot = name.lastIndexOf(".");
    return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
export const maskBinary = (f: DiffFileRecord): DiffFileRecord =>
    isBinaryFormat(f.path) ? { ...f, additions: 0, deletions: 0, patch: "Binary file" } : f;
export const errText = (err: unknown): string =>
    `${(err as { stderr?: unknown })?.stderr ?? ""} ${err instanceof Error ? err.message : String(err)}`;
export const split0 = (raw: string): string[] => raw.split("\0").filter(Boolean);
const hasCtrl = (s: string): boolean => {
    for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c < 32 || c === 127) return true;
    }
    return false;
};
export const isStrictSubpath = (rootDir: string, candidate: string): boolean => {
    const rel = relative(rootDir, candidate);
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
};
export const sanitizeRefSegment = (v: string): string =>
    v.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^[-.]+|[-.]+$/gu, "") || "ref";
export function validateGitRefName(label: string, ref: string): string {
    const t = ref.trim();
    if (!t) throw new Error(`Invalid ${label}: must not be empty.`);
    if (t.startsWith("-") || t.startsWith("/") || t.endsWith("/"))
        throw new Error(`Invalid ${label}: "${ref}" must not start with '-' or '/'.`);
    if (
        t.includes("..") ||
        t.includes("//") ||
        t.endsWith(".") ||
        t.endsWith(".lock") ||
        hasCtrl(t) ||
        INVALID_GIT_REF_CHARS.test(t)
    )
        throw new Error(`Invalid ${label}: "${ref}" contains forbidden Git ref characters.`);
    return t;
}
export function validateVcsRelativePath(rawPath: string): string {
    if (typeof rawPath !== "string" || !rawPath.trim())
        throw new Error("Invalid path: must be a non-empty relative path string.");
    const t = rawPath.trim();
    if (hasCtrl(t)) throw new Error(`Invalid path "${rawPath}": contains control characters.`);
    if (t.startsWith("-")) throw new Error(`Invalid path "${rawPath}": must not start with '-'.`);
    if (isAbsolute(t) || t.startsWith("/") || t.startsWith("\\") || /^[A-Za-z]:/u.test(t))
        throw new Error(`Invalid path "${rawPath}": must be a relative path.`);
    const norm = t.replace(/\\/gu, "/").replace(/\/+$/u, "");
    if (!norm || norm.split("/").some((s) => !s || s === "." || s === ".."))
        throw new Error(
            `Invalid path "${rawPath}": must not contain '..' traversal or empty/dot segments.`,
        );
    return norm;
}
export function validateVcsRelativePaths(
    paths: readonly string[],
    requireNonEmpty = false,
): string[] {
    if (!Array.isArray(paths))
        throw new Error("Invalid paths: expected an array of relative file paths.");
    if (requireNonEmpty && !paths.length)
        throw new Error("At least one relative file path is required.");
    return [...new Set(paths.map((p) => validateVcsRelativePath(p)))];
}
export function validateGitCloneUrl(url: string): string {
    const t = url.trim();
    if (!t) throw new Error("Invalid git clone URL: must not be empty.");
    if (t.startsWith("-"))
        throw new Error(`Invalid git clone URL "${url}": must not start with '-'.`);
    if (hasCtrl(t) || /\s/u.test(t))
        throw new Error(`Invalid git clone URL "${url}": contains whitespace or control chars.`);
    if (/^(?:ext|fd)::/iu.test(t))
        throw new Error(`Invalid git clone URL "${url}": forbidden Git remote helper protocol.`);
    if (/^file:\/\//iu.test(t))
        throw new Error(`Invalid git clone URL "${url}": local file:// URLs are forbidden.`);
    if (
        !/^(?:https?|ssh|git):\/\/[^\s]+$/iu.test(t) &&
        !/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/u.test(t)
    )
        throw new Error(
            `Invalid git clone URL "${url}": only remote https://, http://, ssh://, git://, or SCP-style URLs are allowed.`,
        );
    return t;
}
export const parseStatusChar = (c: string): DiffFileStatus =>
    c === "A" || c === "?" ? "added" : c === "D" ? "deleted" : c === "R" ? "renamed" : "modified";
function extractPatchPath(patch: StructuredPatch): string | undefined {
    if (patch.newFileName && patch.newFileName !== "/dev/null") {
        return patch.newFileName.startsWith("b/") ? patch.newFileName.slice(2) : patch.newFileName;
    }
    if (patch.oldFileName && patch.oldFileName !== "/dev/null") {
        return patch.oldFileName.startsWith("a/") ? patch.oldFileName.slice(2) : patch.oldFileName;
    }
    return undefined;
}
function renderStructuredPatch(patch: StructuredPatch): string {
    const rendered = formatPatch(patch).trimEnd();
    if (patch.isBinary) {
        const oldName = patch.oldFileName ?? "/dev/null";
        const newName = patch.newFileName ?? "/dev/null";
        return `${rendered}\nBinary files ${oldName} and ${newName} differ`;
    }
    return rendered;
}
function parseStructuredGitPatches(rawDiff: string): Map<string, StructuredPatch> {
    const map = new Map<string, StructuredPatch>();
    if (!rawDiff.trim()) return map;
    let parsed: StructuredPatch[];
    try {
        parsed = parsePatch(rawDiff);
    } catch {
        return map;
    }
    for (const patch of parsed) {
        const filePath = extractPatchPath(patch);
        if (filePath) map.set(filePath, patch);
    }
    return map;
}
export function parsePerFilePatches(rawDiff: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const [filePath, patch] of parseStructuredGitPatches(rawDiff)) {
        map.set(filePath, renderStructuredPatch(patch));
    }
    return map;
}
export function parseNumstatZ(raw: string): Map<string, { additions: number; deletions: number }> {
    const stats = new Map<string, { additions: number; deletions: number }>();
    const tokens = raw.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry) continue;
        const t1 = entry.indexOf("\t");
        const t2 = t1 === -1 ? -1 : entry.indexOf("\t", t1 + 1);
        if (t2 === -1) continue;
        const a = entry.slice(0, t1);
        const d = entry.slice(t1 + 1, t2);
        let path = entry.slice(t2 + 1);
        if (!path) {
            path = tokens[i + 2] ?? "";
            i += 2;
            if (!path) continue;
        }
        stats.set(path, {
            additions: a === "-" ? 0 : Number.parseInt(a, 10) || 0,
            deletions: d === "-" ? 0 : Number.parseInt(d, 10) || 0,
        });
    }
    return stats;
}
export function parseGitDiffPatches(
    rawDiff: string,
    rawNumstat?: string,
    rawNameStatus?: string,
): DiffFileRecord[] {
    const structuredByPath = parseStructuredGitPatches(rawDiff);
    const statByPath = rawNumstat
        ? parseNumstatZ(rawNumstat)
        : new Map<string, { additions: number; deletions: number }>();
    const statusByPath = new Map<string, DiffFileStatus>();
    if (rawNameStatus) {
        const tokens = rawNameStatus.split("\0");
        for (let i = 0; i < tokens.length; i += 1) {
            const st = tokens[i];
            if (!st) continue;
            if (st[0] === "R" || st[0] === "C") {
                if (tokens[i + 2]) statusByPath.set(tokens[i + 2]!, "renamed");
                i += 2;
            } else {
                if (tokens[i + 1]) statusByPath.set(tokens[i + 1]!, parseStatusChar(st[0]!));
                i += 1;
            }
        }
    }
    return [
        ...new Set([...statusByPath.keys(), ...statByPath.keys(), ...structuredByPath.keys()]),
    ].map((filePath) => {
        const structured = structuredByPath.get(filePath);
        const patch = structured ? renderStructuredPatch(structured) : "";
        const status: DiffFileStatus =
            statusByPath.get(filePath) ??
            (structured?.isCreate
                ? "added"
                : structured?.isDelete
                  ? "deleted"
                  : structured?.isRename
                    ? "renamed"
                    : "modified");
        const counts = statByPath.get(filePath);
        let additions = counts?.additions ?? 0;
        let deletions = counts?.deletions ?? 0;
        if (!counts && structured) {
            for (const hunk of structured.hunks) {
                for (const line of hunk.lines) {
                    if (line.startsWith("+")) additions += 1;
                    else if (line.startsWith("-")) deletions += 1;
                }
            }
        }
        return { path: filePath, status, additions, deletions, patch };
    });
}
export function parsePorcelainZ(stdout: string) {
    const out: Array<{
        filePath: string;
        x: string;
        y: string;
        untracked: boolean;
        staged: boolean;
    }> = [];
    const tokens = stdout.split("\0").filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
        const e = tokens[i]!;
        if (e.length < 4) continue;
        const [x, y, filePath] = [e[0]!, e[1]!, e.slice(3)];
        if (x === "R" || x === "C" || y === "R" || y === "C") i += 1;
        if (filePath)
            out.push({
                filePath,
                x,
                y,
                untracked: x === "?" && y === "?",
                staged: !(x === "?" && y === "?") && x !== " " && x !== "!",
            });
    }
    return out;
}
