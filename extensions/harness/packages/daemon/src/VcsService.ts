import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import type {
    DiffFileRecord,
    DiffFileStatus,
    VcsBranchInfo,
    VcsMutationResult,
    VcsStatusResponse,
    WorktreeSpec,
} from "@portable-devshell/harness-contracts";

const execFileAsync = promisify(execFile);

const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024;
const CHECKPOINT_REF_PREFIX = "refs/harness/checkpoints/";
const INVALID_GIT_REF_CHARS = /[\s~^:?*[\]\\@{}]/u;

function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            return true;
        }
    }
    return false;
}

export interface VcsServiceOptions {
    gitBin?: string;
    timeoutMs?: number;
    worktreesRoot?: string;
}

const HARDENED_DIFF_PREFIX_ARGS: readonly string[] = [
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
];

function isStrictSubpath(rootDir: string, candidatePath: string): boolean {
    const rel = relative(rootDir, candidatePath);
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

interface GitExecResult {
    stdout: string;
    stderr: string;
}

function sanitizeRefSegment(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^[-.]+|[-.]+$/gu, "");
    return cleaned.length > 0 ? cleaned : "ref";
}

export function validateGitRefName(label: string, ref: string): string {
    const trimmed = ref.trim();
    if (trimmed.length === 0) {
        throw new Error(`Invalid ${label}: must not be empty.`);
    }
    if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/")) {
        throw new Error(`Invalid ${label}: "${ref}" must not start with '-' or '/'.`);
    }
    if (
        trimmed.includes("..") ||
        trimmed.includes("//") ||
        trimmed.endsWith(".") ||
        trimmed.endsWith(".lock") ||
        hasControlChar(trimmed) ||
        INVALID_GIT_REF_CHARS.test(trimmed)
    ) {
        throw new Error(`Invalid ${label}: "${ref}" contains forbidden Git ref characters.`);
    }
    return trimmed;
}

export function validateVcsRelativePath(rawPath: string): string {
    if (typeof rawPath !== "string") {
        throw new Error("Invalid path: must be a non-empty relative path string.");
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) {
        throw new Error("Invalid path: must not be empty.");
    }
    if (hasControlChar(trimmed)) {
        throw new Error(`Invalid path "${rawPath}": contains control characters.`);
    }
    if (trimmed.startsWith("-")) {
        throw new Error(`Invalid path "${rawPath}": must not start with '-'.`);
    }
    if (
        isAbsolute(trimmed) ||
        trimmed.startsWith("/") ||
        trimmed.startsWith("\\") ||
        /^[A-Za-z]:/u.test(trimmed)
    ) {
        throw new Error(`Invalid path "${rawPath}": must be a relative path.`);
    }
    const normalized = trimmed.replace(/\\/gu, "/").replace(/\/+$/u, "");
    if (normalized.length === 0) {
        throw new Error(`Invalid path "${rawPath}": must not be empty.`);
    }
    const segments = normalized.split("/");
    if (segments.some((seg) => seg === ".." || seg === "." || seg.length === 0)) {
        throw new Error(
            `Invalid path "${rawPath}": must not contain '..' traversal or empty/dot segments.`,
        );
    }
    return normalized;
}

export function validateVcsRelativePaths(
    paths: readonly string[],
    requireNonEmpty = false,
): string[] {
    if (!Array.isArray(paths)) {
        throw new Error("Invalid paths: expected an array of relative file paths.");
    }
    if (requireNonEmpty && paths.length === 0) {
        throw new Error("At least one relative file path is required.");
    }
    const seen = new Set<string>();
    const validated: string[] = [];
    for (const rawPath of paths) {
        const safe = validateVcsRelativePath(rawPath);
        if (!seen.has(safe)) {
            seen.add(safe);
            validated.push(safe);
        }
    }
    return validated;
}

export function validateGitCloneUrl(url: string): string {
    const trimmed = url.trim();
    if (trimmed.length === 0) {
        throw new Error("Invalid git clone URL: must not be empty.");
    }
    if (trimmed.startsWith("-")) {
        throw new Error(`Invalid git clone URL "${url}": must not start with '-'.`);
    }
    if (hasControlChar(trimmed) || /\s/u.test(trimmed)) {
        throw new Error(`Invalid git clone URL "${url}": contains whitespace or control chars.`);
    }
    if (/^(?:ext|fd)::/iu.test(trimmed)) {
        throw new Error(`Invalid git clone URL "${url}": forbidden Git remote helper protocol.`);
    }
    if (/^file:\/\//iu.test(trimmed)) {
        throw new Error(`Invalid git clone URL "${url}": local file:// URLs are forbidden.`);
    }
    const isRemoteScheme = /^(?:https?|ssh|git):\/\/[^\s]+$/iu.test(trimmed);
    const isScpStyle = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/u.test(trimmed);
    if (!isRemoteScheme && !isScpStyle) {
        throw new Error(
            `Invalid git clone URL "${url}": only remote https://, http://, ssh://, git://, or SCP-style URLs are allowed.`,
        );
    }
    return trimmed;
}

export function parseGitDiffPatches(
    rawDiff: string,
    rawNumstat?: string,
    rawNameStatus?: string,
): DiffFileRecord[] {
    const patchByPath = parsePerFilePatches(rawDiff);
    const statByPath = rawNumstat ? parseNumstatZ(rawNumstat) : new Map();
    const statusByPath = new Map<string, DiffFileStatus>();

    if (rawNameStatus && rawNameStatus.length > 0) {
        const tokens = rawNameStatus.split("\0");
        for (let i = 0; i < tokens.length; i += 1) {
            const statusToken = tokens[i];
            if (!statusToken) continue;
            const code = statusToken[0];
            if (code === "R" || code === "C") {
                const destPath = tokens[i + 2];
                i += 2;
                if (destPath) {
                    statusByPath.set(destPath, "renamed");
                }
            } else {
                const filePath = tokens[i + 1];
                i += 1;
                if (filePath) {
                    statusByPath.set(filePath, parseStatusChar(code));
                }
            }
        }
    }

    const orderedPaths = new Set<string>([
        ...statusByPath.keys(),
        ...statByPath.keys(),
        ...patchByPath.keys(),
    ]);
    const files: DiffFileRecord[] = [];
    for (const filePath of orderedPaths) {
        const patch = patchByPath.get(filePath) ?? "";
        let status = statusByPath.get(filePath);
        if (!status) {
            if (patch.includes("\nnew file mode ")) {
                status = "added";
            } else if (patch.includes("\ndeleted file mode ")) {
                status = "deleted";
            } else if (patch.includes("\nrename from ")) {
                status = "renamed";
            } else {
                status = "modified";
            }
        }
        const counts = statByPath.get(filePath);
        let additions = counts?.additions ?? 0;
        let deletions = counts?.deletions ?? 0;
        if (!counts && patch.length > 0) {
            for (const line of patch.split(/\r?\n/u)) {
                if (line.startsWith("+") && !line.startsWith("+++")) {
                    additions += 1;
                } else if (line.startsWith("-") && !line.startsWith("---")) {
                    deletions += 1;
                }
            }
        }
        files.push({
            path: filePath,
            status,
            additions,
            deletions,
            patch,
        });
    }
    return files;
}

function validateCheckpointRef(checkpointRef: string): string {
    const trimmed = checkpointRef.trim();
    if (!trimmed.startsWith(CHECKPOINT_REF_PREFIX)) {
        throw new Error(
            `Invalid checkpoint ref "${checkpointRef}": must start with "${CHECKPOINT_REF_PREFIX}".`,
        );
    }
    return validateGitRefName("checkpointRef", trimmed);
}

function parseStatusChar(code: string): DiffFileStatus {
    switch (code) {
        case "A":
        case "?":
            return "added";
        case "D":
            return "deleted";
        case "R":
            return "renamed";
        default:
            return "modified";
    }
}

function parsePerFilePatches(rawDiff: string): Map<string, string> {
    const map = new Map<string, string>();
    if (!rawDiff.trim()) {
        return map;
    }
    const sections = rawDiff.split(/^diff --git /mu);
    for (const section of sections) {
        const trimmed = section.trim();
        if (!trimmed) continue;
        const fullPatch = `diff --git ${section}`;
        const firstLineEnd = section.indexOf("\n");
        const header = firstLineEnd === -1 ? section : section.slice(0, firstLineEnd);
        const match = /^a\/(.+?)\s+b\/(.+)$/u.exec(header.trim());
        if (match) {
            const targetPath = match[2];
            map.set(targetPath, fullPatch.trimEnd());
        }
    }
    return map;
}

/**
 * Parses `git diff --numstat -z` output, handling both normal entries
 * (`add\tdel\tpath\0`) and rename/copy entries (`add\tdel\t\0oldPath\0newPath\0`).
 */
function parseNumstatZ(rawNumstat: string): Map<string, { additions: number; deletions: number }> {
    const stats = new Map<string, { additions: number; deletions: number }>();
    if (rawNumstat.length === 0) {
        return stats;
    }
    const tokens = rawNumstat.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry) continue;
        const firstTab = entry.indexOf("\t");
        if (firstTab === -1) continue;
        const secondTab = entry.indexOf("\t", firstTab + 1);
        if (secondTab === -1) continue;
        const addStr = entry.slice(0, firstTab);
        const delStr = entry.slice(firstTab + 1, secondTab);
        const pathPart = entry.slice(secondTab + 1);
        const additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
        const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;

        let filePath = pathPart;
        if (filePath.length === 0) {
            // Rename/copy format: empty path followed by source path token and dest path token
            const destPath = tokens[i + 2];
            i += 2;
            if (!destPath) continue;
            filePath = destPath;
        }
        stats.set(filePath, { additions, deletions });
    }
    return stats;
}

function formatUntrackedPatch(
    filePath: string,
    content: string,
): {
    additions: number;
    patch: string;
} {
    const lines = content.length === 0 ? [] : content.split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
    }
    const body = lines.map((line) => `+${line}`).join("\n");
    const header = [
        `diff --git a/${filePath} b/${filePath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${filePath}`,
        `@@ -0,0 +1,${lines.length} @@`,
    ].join("\n");
    return {
        additions: lines.length,
        patch: body.length > 0 ? `${header}\n${body}` : header,
    };
}

export class VcsService {
    readonly #gitBin: string;
    readonly #timeoutMs: number;
    readonly #worktreesRoot?: string;

    constructor(options: VcsServiceOptions = {}) {
        this.#gitBin = options.gitBin ?? "git";
        this.#timeoutMs = options.timeoutMs ?? 20_000;
        this.#worktreesRoot = options.worktreesRoot ? resolve(options.worktreesRoot) : undefined;
    }

    async isGitRepo(repoPath: string): Promise<boolean> {
        try {
            const { stdout } = await this.#git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
            return stdout.trim() === "true";
        } catch {
            return false;
        }
    }

    async createWorktree(
        repoPath: string,
        branchName: string,
        worktreePath: string,
        baseRef?: string,
    ): Promise<WorktreeSpec> {
        const safeBranch = validateGitRefName("branchName", branchName);
        const safeBaseRef =
            baseRef !== undefined && baseRef.trim().length > 0
                ? validateGitRefName("baseRef", baseRef)
                : undefined;

        const isRepo = await this.isGitRepo(repoPath);
        if (!isRepo) {
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
        }

        const resolvedWorktree = resolve(worktreePath);
        const args = ["worktree", "add", "-b", safeBranch, "--", resolvedWorktree];
        if (safeBaseRef !== undefined) {
            // `git worktree add -b <branch> <path> <commit-ish>` does not accept `--` before path
            await this.#git(repoPath, [
                "worktree",
                "add",
                "-b",
                safeBranch,
                resolvedWorktree,
                safeBaseRef,
            ]);
        } else {
            await this.#git(
                repoPath,
                args.filter((arg) => arg !== "--"),
            );
        }
        return {
            branch: safeBranch,
            path: resolvedWorktree,
            ...(safeBaseRef !== undefined ? { baseRef: safeBaseRef } : {}),
        };
    }

    async removeWorktree(
        repoPath: string,
        worktreePath: string,
        branchName?: string,
        allowedWorktreesRoot?: string,
    ): Promise<void> {
        const resolvedWorktree = resolve(worktreePath);
        const effectiveRoot = allowedWorktreesRoot
            ? resolve(allowedWorktreesRoot)
            : this.#worktreesRoot;
        if (effectiveRoot !== undefined) {
            if (!isStrictSubpath(effectiveRoot, resolvedWorktree)) {
                throw new Error(
                    `Refusing to remove worktree "${worktreePath}" outside allowed worktrees root.`,
                );
            }
            const realRoot = await realpath(effectiveRoot).catch(() => effectiveRoot);
            const realTarget = await realpath(resolvedWorktree).catch(() => undefined);
            if (realTarget !== undefined && !isStrictSubpath(realRoot, realTarget)) {
                throw new Error(
                    `Refusing to remove worktree "${worktreePath}" whose realpath escapes allowed worktrees root.`,
                );
            }
        }
        if (await this.isGitRepo(repoPath)) {
            await this.#git(repoPath, ["worktree", "remove", "--force", resolvedWorktree]).catch(
                () => undefined,
            );
            await this.#git(repoPath, ["worktree", "prune"]).catch(() => undefined);
            if (branchName !== undefined && branchName.startsWith("harness/")) {
                try {
                    const safeBranch = validateGitRefName("branchName", branchName);
                    await this.#git(repoPath, ["branch", "-D", safeBranch]).catch(() => undefined);
                } catch {
                    // Ignore invalid branch names on cleanup
                }
            }
        }
        await rm(resolvedWorktree, { recursive: true, force: true }).catch(() => undefined);
    }

    /**
     * Captures a hidden Git ref checkpoint (`refs/harness/checkpoints/<threadId>/<turnId>`)
     * using an isolated temporary `GIT_INDEX_FILE` so the user's real index and branch
     * commit history are never modified.
     */
    async captureCheckpoint(
        repoPath: string,
        threadId: string,
        turnId: string,
    ): Promise<string | undefined> {
        if (!(await this.isGitRepo(repoPath))) {
            return undefined;
        }

        const safeThread = sanitizeRefSegment(threadId);
        const safeTurn = sanitizeRefSegment(turnId);
        const checkpointRef = `${CHECKPOINT_REF_PREFIX}${safeThread}/${safeTurn}`;

        const tempDir = await mkdtemp(join(tmpdir(), "devshell-harness-git-"));
        const tempIndex = join(tempDir, `index-${randomUUID()}`);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_INDEX_FILE: tempIndex,
            GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "DevShell Harness",
            GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "harness@portable-devshell.local",
            GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "DevShell Harness",
            GIT_COMMITTER_EMAIL:
                process.env.GIT_COMMITTER_EMAIL ?? "harness@portable-devshell.local",
        };

        try {
            let headCommit: string | undefined;
            try {
                const head = await this.#git(repoPath, ["rev-parse", "--verify", "HEAD"], env);
                headCommit = head.stdout.trim() || undefined;
            } catch {
                headCommit = undefined;
            }

            if (headCommit) {
                await this.#git(repoPath, ["read-tree", headCommit], env);
            }
            await this.#git(repoPath, ["add", "-A"], env);
            const tree = await this.#git(repoPath, ["write-tree"], env);
            const treeHash = tree.stdout.trim();

            const commitArgs = ["commit-tree", treeHash];
            if (headCommit) {
                commitArgs.push("-p", headCommit);
            }
            commitArgs.push("-m", `harness checkpoint ${safeThread}/${safeTurn}`);

            const commit = await this.#git(repoPath, commitArgs, env);
            const commitHash = commit.stdout.trim();
            await this.#git(repoPath, ["update-ref", checkpointRef, commitHash]);
            return checkpointRef;
        } finally {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /**
     * Restores the working tree to a previously captured hidden checkpoint ref
     * without altering branch HEAD or polluting the real Git index.
     */
    async restoreCheckpoint(repoPath: string, checkpointRef: string): Promise<boolean> {
        const safeRef = validateCheckpointRef(checkpointRef);
        if (!(await this.isGitRepo(repoPath))) {
            return false;
        }

        try {
            await this.#git(repoPath, ["rev-parse", "--verify", `${safeRef}^{tree}`]);
        } catch {
            return false;
        }

        const tempDir = await mkdtemp(join(tmpdir(), "devshell-harness-restore-"));
        const tempIndex = join(tempDir, `index-${randomUUID()}`);
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_INDEX_FILE: tempIndex,
        };

        try {
            const checkpointFilesRaw = await this.#git(repoPath, [
                "ls-tree",
                "-r",
                "--name-only",
                "-z",
                safeRef,
            ]);
            const checkpointFiles = new Set(
                checkpointFilesRaw.stdout.split("\0").filter((entry) => entry.length > 0),
            );

            const currentTrackedRaw = await this.#git(repoPath, ["ls-files", "-z"]);
            const currentUntrackedRaw = await this.#git(repoPath, [
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
            ]);
            const currentFiles = [
                ...currentTrackedRaw.stdout.split("\0"),
                ...currentUntrackedRaw.stdout.split("\0"),
            ].filter((entry) => entry.length > 0);

            for (const relPath of currentFiles) {
                if (!checkpointFiles.has(relPath)) {
                    await rm(join(repoPath, relPath), { force: true }).catch(() => undefined);
                }
            }

            await this.#git(repoPath, ["read-tree", safeRef], env);
            await this.#git(repoPath, ["checkout-index", "-a", "-f"], env);
            return true;
        } finally {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    async getStatus(workPath: string): Promise<VcsStatusResponse> {
        if (!(await this.isGitRepo(workPath))) {
            return { isGitRepo: false, branches: [] };
        }

        let currentBranch: string | undefined;
        try {
            const res = await this.#git(workPath, ["symbolic-ref", "--short", "HEAD"]);
            currentBranch = res.stdout.trim() || undefined;
        } catch {
            try {
                const detached = await this.#git(workPath, ["rev-parse", "--short", "HEAD"]);
                currentBranch = detached.stdout.trim() || undefined;
            } catch {
                currentBranch = undefined;
            }
        }

        const worktrees: Array<{ path: string; branch?: string; head?: string }> = [];
        const branchWorktreeMap = new Map<string, string>();
        try {
            const wtRes = await this.#git(workPath, ["worktree", "list", "--porcelain"]);
            let current: { path: string; branch?: string; head?: string } | undefined;
            const flush = (): void => {
                if (!current) return;
                worktrees.push(current);
                if (current.branch) {
                    branchWorktreeMap.set(current.branch, current.path);
                }
                current = undefined;
            };
            for (const rawLine of wtRes.stdout.split(/\r?\n/u)) {
                const line = rawLine.trim();
                if (!line) {
                    flush();
                    continue;
                }
                if (line.startsWith("worktree ")) {
                    flush();
                    current = { path: line.slice("worktree ".length).trim() };
                } else if (current && line.startsWith("HEAD ")) {
                    current.head = line.slice("HEAD ".length).trim();
                } else if (current && line.startsWith("branch ")) {
                    const ref = line.slice("branch ".length).trim();
                    current.branch = ref.startsWith("refs/heads/")
                        ? ref.slice("refs/heads/".length)
                        : ref;
                }
            }
            flush();
        } catch {
            // Best-effort worktree listing
        }

        const branches: VcsBranchInfo[] = [];
        const seenLocal = new Set<string>();
        try {
            const localRes = await this.#git(workPath, [
                "for-each-ref",
                "--format=%(refname:short)\t%(HEAD)",
                "refs/heads",
            ]);
            for (const line of localRes.stdout.split(/\r?\n/u)) {
                if (!line.trim()) continue;
                const [name, headFlag] = line.split("\t");
                if (!name) continue;
                seenLocal.add(name);
                const wtPath = branchWorktreeMap.get(name);
                branches.push({
                    name,
                    current: headFlag?.trim() === "*",
                    remote: false,
                    ...(wtPath !== undefined ? { worktreePath: wtPath } : {}),
                });
            }
        } catch {
            // ignore
        }

        if (currentBranch !== undefined && !seenLocal.has(currentBranch)) {
            branches.unshift({
                name: currentBranch,
                current: true,
                remote: false,
            });
        }

        try {
            const remoteRes = await this.#git(workPath, [
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/remotes",
            ]);
            for (const line of remoteRes.stdout.split(/\r?\n/u)) {
                const name = line.trim();
                if (!name || name.endsWith("/HEAD")) continue;
                branches.push({
                    name,
                    current: false,
                    remote: true,
                });
            }
        } catch {
            // ignore
        }

        return {
            isGitRepo: true,
            ...(currentBranch !== undefined ? { currentBranch } : {}),
            branches,
            ...(worktrees.length > 0 ? { worktrees } : {}),
        };
    }

    async switchBranch(
        workPath: string,
        branch: string,
        options?: { create?: boolean; baseRef?: string },
    ): Promise<{ branch: string; created: boolean }> {
        const safeBranch = validateGitRefName("branch", branch);
        const safeBaseRef =
            options?.baseRef !== undefined && options.baseRef.trim().length > 0
                ? validateGitRefName("baseRef", options.baseRef)
                : undefined;

        if (!(await this.isGitRepo(workPath))) {
            throw new Error(`Path "${workPath}" is not a Git repository.`);
        }

        if (options?.create === true) {
            const args =
                safeBaseRef !== undefined
                    ? ["checkout", "-b", safeBranch, safeBaseRef]
                    : ["checkout", "-b", safeBranch];
            await this.#git(workPath, args);
            return { branch: safeBranch, created: true };
        }

        await this.#git(workPath, ["checkout", safeBranch]);
        return { branch: safeBranch, created: false };
    }

    async initRepo(targetDir: string): Promise<{ path: string; initialized: boolean }> {
        const resolved = resolve(targetDir);
        await mkdir(resolved, { recursive: true });
        await this.#git(resolved, ["init"]);
        return { path: resolved, initialized: true };
    }

    async cloneRepo(url: string, targetDir: string): Promise<{ path: string; url: string }> {
        const safeUrl = validateGitCloneUrl(url);
        const resolved = resolve(targetDir);
        const parent = dirname(resolved);
        await mkdir(parent, { recursive: true });
        await execFileAsync(this.#gitBin, ["clone", "--", safeUrl, resolved], {
            cwd: parent,
            env: {
                ...process.env,
                GIT_TERMINAL_PROMPT: "0",
            },
            timeout: Math.max(this.#timeoutMs, 120_000),
            maxBuffer: MAX_GIT_BUFFER_BYTES,
        });
        return { path: resolved, url: safeUrl };
    }

    async getWorkingDiff(
        repoPath: string,
        baseRef?: string,
        options?: { readonly ignoreWhitespace?: boolean },
    ): Promise<DiffFileRecord[]> {
        const safeBaseRef =
            baseRef !== undefined && baseRef.trim().length > 0
                ? validateGitRefName("baseRef", baseRef)
                : undefined;
        const ignoreWhitespace = options?.ignoreWhitespace === true;
        const wsArgs = ignoreWhitespace ? ["-w"] : [];

        if (!(await this.isGitRepo(repoPath))) {
            return [];
        }

        const readOnlyEnv: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_OPTIONAL_LOCKS: "0",
        };

        if (safeBaseRef !== undefined) {
            const [diffRes, numstatRes, nameStatusRes, statusRes] = await Promise.all([
                this.#git(
                    repoPath,
                    [...HARDENED_DIFF_PREFIX_ARGS, ...wsArgs, safeBaseRef],
                    readOnlyEnv,
                ).catch(() => ({ stdout: "", stderr: "" })),
                this.#git(
                    repoPath,
                    [
                        "-c",
                        "core.quotepath=false",
                        "diff",
                        "--numstat",
                        "-z",
                        ...wsArgs,
                        safeBaseRef,
                    ],
                    readOnlyEnv,
                ).catch(() => ({ stdout: "", stderr: "" })),
                this.#git(
                    repoPath,
                    [
                        "-c",
                        "core.quotepath=false",
                        "diff",
                        "--name-status",
                        "-z",
                        ...wsArgs,
                        safeBaseRef,
                    ],
                    readOnlyEnv,
                ).catch(() => ({ stdout: "", stderr: "" })),
                this.#git(
                    repoPath,
                    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z"],
                    readOnlyEnv,
                ).catch(() => ({ stdout: "", stderr: "" })),
            ]);

            const stagedByPath = new Map<string, boolean>();
            const untrackedPaths: string[] = [];
            const rawTokens = statusRes.stdout.split("\0").filter((entry) => entry.length > 0);
            for (let i = 0; i < rawTokens.length; i += 1) {
                const entry = rawTokens[i];
                if (entry.length < 4) continue;
                const x = entry[0];
                const y = entry[1];
                const filePath = entry.slice(3);
                if (x === "R" || x === "C" || y === "R" || y === "C") {
                    i += 1;
                }
                if (!filePath) continue;
                const isUntracked = x === "?" && y === "?";
                if (isUntracked) {
                    untrackedPaths.push(filePath);
                    stagedByPath.set(filePath, false);
                } else {
                    stagedByPath.set(filePath, x !== " " && x !== "!");
                }
            }

            const files = parseGitDiffPatches(
                diffRes.stdout,
                numstatRes.stdout,
                nameStatusRes.stdout,
            ).map((file) => {
                const staged = stagedByPath.get(file.path);
                return staged !== undefined ? { ...file, staged } : file;
            });
            const seen = new Set(files.map((f) => f.path));
            for (const filePath of untrackedPaths) {
                if (seen.has(filePath)) continue;
                seen.add(filePath);
                files.push(await this.#buildUntrackedDiffRecord(repoPath, filePath));
            }
            return files;
        }

        const statusRes = await this.#git(
            repoPath,
            ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z"],
            readOnlyEnv,
        );
        const rawTokens = statusRes.stdout.split("\0").filter((entry) => entry.length > 0);
        if (rawTokens.length === 0) {
            return [];
        }

        let hasHead = true;
        try {
            await this.#git(repoPath, ["rev-parse", "--verify", "HEAD"], readOnlyEnv);
        } catch {
            hasHead = false;
        }

        const diffTargetArgs = hasHead ? ["HEAD"] : [];
        const [diffRes, numstatRes] = await Promise.all([
            this.#git(
                repoPath,
                [...HARDENED_DIFF_PREFIX_ARGS, ...wsArgs, ...diffTargetArgs],
                readOnlyEnv,
            ).catch(() => ({
                stdout: "",
                stderr: "",
            })),
            this.#git(
                repoPath,
                [
                    "-c",
                    "core.quotepath=false",
                    "diff",
                    "--numstat",
                    "-z",
                    ...wsArgs,
                    ...diffTargetArgs,
                ],
                readOnlyEnv,
            ).catch(() => ({
                stdout: "",
                stderr: "",
            })),
        ]);

        const patchByPath = parsePerFilePatches(diffRes.stdout);
        const statByPath = parseNumstatZ(numstatRes.stdout);

        const files: DiffFileRecord[] = [];
        const seen = new Set<string>();

        for (let i = 0; i < rawTokens.length; i += 1) {
            const entry = rawTokens[i];
            if (entry.length < 4) continue;
            const x = entry[0];
            const y = entry[1];
            const filePath = entry.slice(3);

            // In `-z` porcelain output, rename/copy entries are followed by the source path token.
            if (x === "R" || x === "C" || y === "R" || y === "C") {
                i += 1;
            }
            if (!filePath || seen.has(filePath)) continue;
            seen.add(filePath);

            const isUntracked = x === "?" && y === "?";
            const isStaged = !isUntracked && x !== " " && x !== "!";
            const status = isUntracked ? "added" : parseStatusChar(x !== " " ? x : y);

            if (isUntracked) {
                files.push(await this.#buildUntrackedDiffRecord(repoPath, filePath));
                continue;
            }

            if (
                ignoreWhitespace &&
                status === "modified" &&
                !patchByPath.has(filePath) &&
                !statByPath.has(filePath)
            ) {
                continue;
            }

            const counts = statByPath.get(filePath);
            files.push({
                path: filePath,
                status,
                additions: counts?.additions ?? 0,
                deletions: counts?.deletions ?? 0,
                patch: patchByPath.get(filePath) ?? "",
                staged: isStaged,
            });
        }

        return files;
    }

    async stageChanges(repoPath: string, paths?: readonly string[]): Promise<VcsMutationResult> {
        if (!(await this.isGitRepo(repoPath))) {
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
        }
        if (paths !== undefined && paths.length > 0) {
            const safePaths = validateVcsRelativePaths(paths, false);
            for (const p of safePaths) {
                if (!isStrictSubpath(resolve(repoPath), resolve(repoPath, p))) {
                    throw new Error(`Path "${p}" escapes repository root.`);
                }
            }
            await this.#git(repoPath, ["add", "--", ...safePaths]);
            return {
                ok: true,
                summary: `Staged ${safePaths.length} file(s).`,
            };
        }
        await this.#git(repoPath, ["add", "-A"]);
        return {
            ok: true,
            summary: "Staged all changes.",
        };
    }

    async unstageChanges(repoPath: string, paths?: readonly string[]): Promise<VcsMutationResult> {
        if (!(await this.isGitRepo(repoPath))) {
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
        }
        let hasHead = true;
        try {
            await this.#git(repoPath, ["rev-parse", "--verify", "HEAD"]);
        } catch {
            hasHead = false;
        }
        if (paths !== undefined && paths.length > 0) {
            const safePaths = validateVcsRelativePaths(paths, false);
            for (const p of safePaths) {
                if (!isStrictSubpath(resolve(repoPath), resolve(repoPath, p))) {
                    throw new Error(`Path "${p}" escapes repository root.`);
                }
            }
            if (hasHead) {
                await this.#git(repoPath, ["reset", "HEAD", "--", ...safePaths]);
            } else {
                await this.#git(repoPath, ["rm", "--cached", "-r", "--", ...safePaths]);
            }
            return {
                ok: true,
                summary: `Unstaged ${safePaths.length} file(s).`,
            };
        }
        if (hasHead) {
            await this.#git(repoPath, ["reset", "HEAD"]);
        } else {
            await this.#git(repoPath, ["rm", "--cached", "-r", "--", "."]).catch(() => undefined);
        }
        return {
            ok: true,
            summary: "Unstaged all changes.",
        };
    }

    async discardChanges(repoPath: string, paths: readonly string[]): Promise<VcsMutationResult> {
        if (!(await this.isGitRepo(repoPath))) {
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
        }
        const safePaths = validateVcsRelativePaths(paths, true);
        for (const p of safePaths) {
            if (!isStrictSubpath(resolve(repoPath), resolve(repoPath, p))) {
                throw new Error(`Path "${p}" escapes repository root.`);
            }
        }

        const trackedRaw = await this.#git(repoPath, ["ls-files", "-z", "--", ...safePaths]).catch(
            () => ({ stdout: "", stderr: "" }),
        );
        const trackedFiles = trackedRaw.stdout.split("\0").filter((entry) => entry.length > 0);
        const trackedSet = new Set(trackedFiles);

        const trackedTargets: string[] = [];
        const untrackedTargets: string[] = [];
        for (const p of safePaths) {
            const hasTrackedMatch =
                trackedSet.has(p) || trackedFiles.some((file) => file.startsWith(`${p}/`));
            if (hasTrackedMatch) {
                trackedTargets.push(p);
            } else {
                untrackedTargets.push(p);
            }
        }

        if (trackedTargets.length > 0) {
            await this.#git(repoPath, ["checkout", "--", ...trackedTargets]).catch(() => undefined);
        }
        if (untrackedTargets.length > 0) {
            await this.#git(repoPath, ["clean", "-fd", "--", ...untrackedTargets]);
        }

        return {
            ok: true,
            summary: `Discarded changes for ${safePaths.length} path(s).`,
        };
    }

    async commitChanges(
        repoPath: string,
        message: string,
        stageAll?: boolean,
    ): Promise<VcsMutationResult> {
        if (!(await this.isGitRepo(repoPath))) {
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
        }
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (trimmed.length === 0) {
            throw new Error("Commit message must not be empty.");
        }
        if (stageAll === true) {
            await this.#git(repoPath, ["add", "-A"]);
        }
        await this.#git(repoPath, ["commit", "-m", trimmed]);
        const hashRes = await this.#git(repoPath, ["rev-parse", "--short", "HEAD"]);
        const commitHash = hashRes.stdout.trim() || undefined;
        const firstLine = trimmed.split(/\r?\n/u)[0] ?? trimmed;
        return {
            ok: true,
            ...(commitHash !== undefined ? { commitHash } : {}),
            summary: commitHash
                ? `Committed ${commitHash}: ${firstLine}`
                : `Committed: ${firstLine}`,
        };
    }

    async #buildUntrackedDiffRecord(repoPath: string, filePath: string): Promise<DiffFileRecord> {
        const absPath = join(repoPath, filePath);
        let additions = 0;
        let patch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644`;
        try {
            // Use lstat so symlinks are never dereferenced outside the workspace
            const info = await lstat(absPath);
            if (!info.isSymbolicLink() && info.isFile() && info.size <= MAX_UNTRACKED_PATCH_BYTES) {
                const content = await readFile(absPath, "utf8");
                const formatted = formatUntrackedPatch(filePath, content);
                additions = formatted.additions;
                patch = formatted.patch;
            }
        } catch {
            // Best-effort patch for unreadable/directory untracked entries.
        }
        return {
            path: filePath,
            status: "added",
            additions,
            deletions: 0,
            patch,
            staged: false,
        };
    }

    async #git(
        cwd: string,
        args: readonly string[],
        env?: NodeJS.ProcessEnv,
    ): Promise<GitExecResult> {
        const result = await execFileAsync(this.#gitBin, [...args], {
            cwd,
            env: env ?? process.env,
            timeout: this.#timeoutMs,
            maxBuffer: MAX_GIT_BUFFER_BYTES,
        });
        return {
            stdout: String(result.stdout ?? ""),
            stderr: String(result.stderr ?? ""),
        };
    }
}
