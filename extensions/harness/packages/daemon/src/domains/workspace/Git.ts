import { dirname, isAbsolute, posix, resolve } from "node:path";

import type { DevShellPool, ExecCommandResult } from "@portable-devshell/harness-bridge-devshell";
import type { GitDiffFile, GitStatusSnapshot } from "@portable-devshell/harness-contracts";

import { truncateUtf8Bytes } from "../../base/index.js";
import {
    ensureDir,
    mergeTargetEnv,
    readWorkspaceFile,
    resolveTargetPath,
    toExecTarget,
} from "./Files.js";
import type {
    GitBranchesResult,
    GitCommitResult,
    GitDiffOptions,
    GitDiffResult,
    GitDiscardResult,
    GitPushResult,
    GitSwitchBranchInput,
    GitSwitchBranchResult,
    PrStatusResult,
    WorkspaceCallOptions,
    WorkspaceTarget,
} from "./Types.js";

const INVALID_BRANCH_REF_CHARS = /[\s~^:?*[\]\\@{}'"`;|&$<>()!]/u;
const INVALID_REV_CHARS = /[\s:?*[\]\\@{}'"`;|&$<>()!]/u;
const CONFLICT_XY_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const ALLOWED_CLONE_URL_RE =
    /^(?:(?:https?|ssh|git):\/\/[A-Za-z0-9[\]]|file:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9._-]*:)/u;
const MAX_FILE_DIFF_BYTES = 256 * 1024;
const MAX_TOTAL_DIFF_BYTES = 1024 * 1024;

function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

export function validateGitRef(
    label: string,
    ref: string,
    options: { readonly allowRevOperators?: boolean } = {},
): string {
    const trimmed = ref.trim();
    if (!trimmed) throw new Error(`Invalid ${label}: must not be empty.`);
    if (trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/")) {
        throw new Error(`Invalid ${label}: "${ref}" must not start with '-' or '/'.`);
    }
    const invalidChars = options.allowRevOperators ? INVALID_REV_CHARS : INVALID_BRANCH_REF_CHARS;
    const forbiddenBranchSuffix =
        !options.allowRevOperators && (trimmed.endsWith(".") || trimmed.endsWith(".lock"));
    if (
        trimmed.includes("..") ||
        trimmed.includes("//") ||
        forbiddenBranchSuffix ||
        hasControlChars(trimmed) ||
        invalidChars.test(trimmed)
    ) {
        throw new Error(`Invalid ${label}: "${ref}" contains forbidden Git ref characters.`);
    }
    return trimmed;
}

export function validateRelativeRepoPath(rawPath: string): string {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
        throw new Error("Invalid path: must be a non-empty relative path.");
    }
    const trimmed = rawPath.trim();
    if (hasControlChars(trimmed)) {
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
    const segments = normalized.split("/");
    if (
        !normalized ||
        segments.some((seg) => !seg || seg === "." || seg === ".." || seg === ".git")
    ) {
        throw new Error(
            `Invalid path "${rawPath}": must stay within the workspace without '..' traversal.`,
        );
    }
    return normalized;
}

export function splitPatchByFile(patch: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const raw of patch.split(/^diff --git /mu).filter(Boolean)) {
        const full = `diff --git ${raw}`;
        const plusPath = /^\+\+\+ b\/([^\r\n]+)$/mu.exec(full)?.[1]?.replace(/\t$/u, "");
        const renamePath = /^rename to ([^\r\n]+)$/mu.exec(full)?.[1];
        const minusPath = /^--- a\/([^\r\n]+)$/mu.exec(full)?.[1]?.replace(/\t$/u, "");
        const headerPath = /^diff --git a\/(.+?) b\/([^\r\n]+)$/u.exec(
            full.split(/\r?\n/u, 1)[0] ?? "",
        )?.[2];
        const filePath = plusPath ?? renamePath ?? minusPath ?? headerPath;
        if (filePath) map.set(filePath, full);
    }
    return map;
}

export function validateCloneUrl(repoUrl: string): string {
    const trimmed = repoUrl.trim();
    if (!trimmed) throw new Error("Repository URL must not be empty.");
    if (trimmed.startsWith("-") || hasControlChars(trimmed)) {
        throw new Error(`Invalid repository URL "${repoUrl}".`);
    }
    if (trimmed.includes("::")) {
        throw new Error(`Unsupported Git remote helper in URL "${repoUrl}".`);
    }
    if (ALLOWED_CLONE_URL_RE.test(trimmed)) {
        return trimmed;
    }
    // Local paths only: no protocol (`://`) and no SCP-style `host:path` (colon before slash, except Windows drive)
    const slashIdx = trimmed.indexOf("/");
    const colonIdx = trimmed.indexOf(":");
    const hasScpColon =
        colonIdx !== -1 &&
        (slashIdx === -1 || colonIdx < slashIdx) &&
        !/^[A-Za-z]:[\\/]/u.test(trimmed);
    if (!trimmed.includes("://") && !hasScpColon) {
        return trimmed;
    }
    throw new Error(`Unsupported repository URL protocol: "${repoUrl}".`);
}

export function buildGitEnv(
    target: WorkspaceTarget,
    override?: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
    return { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...(mergeTargetEnv(target, override) ?? {}) };
}

export async function runGit(
    pool: DevShellPool,
    target: WorkspaceTarget,
    args: readonly string[],
    options: WorkspaceCallOptions & { readonly cwd?: string; readonly allowFailure?: boolean } = {},
): Promise<ExecCommandResult> {
    const res = await pool.execCommand(
        toExecTarget(target),
        ["git", "-c", "core.quotepath=false", ...args],
        {
            cwd: options.cwd ?? target.path,
            env: buildGitEnv(target, options.env),
            signal: options.signal,
            timeoutMs: options.timeoutMs,
        },
    );
    if (!options.allowFailure && res.exitCode !== 0) {
        const msg =
            res.stderr.trim() || res.stdout.trim() || `git exited with code ${res.exitCode}`;
        throw new Error(`git ${args[0] ?? ""} failed: ${msg}`);
    }
    return res;
}

async function getRepoPrefix(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions,
): Promise<string> {
    const res = await runGit(pool, target, ["rev-parse", "--show-prefix"], {
        ...options,
        allowFailure: true,
    });
    return res.exitCode === 0 ? res.stdout.trim().replace(/^\/+/u, "") : "";
}

function stripRepoPrefix(repoRelPath: string, prefix: string): string | undefined {
    if (!prefix) return repoRelPath;
    if (repoRelPath.startsWith(prefix)) return repoRelPath.slice(prefix.length);
    return undefined;
}

function stripMapPrefix<V>(map: Map<string, V>, prefix: string): Map<string, V> {
    if (!prefix) return map;
    const mapped = new Map<string, V>();
    for (const [k, v] of map.entries()) {
        const stripped = stripRepoPrefix(k, prefix);
        if (stripped) mapped.set(stripped, v);
    }
    return mapped;
}

export async function getGitStatus(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions = {},
): Promise<GitStatusSnapshot> {
    const check = await runGit(pool, target, ["rev-parse", "--is-inside-work-tree"], {
        ...options,
        allowFailure: true,
    });
    if (check.exitCode !== 0 || check.stdout.trim() !== "true") {
        return { isRepo: false, files: [] };
    }

    const [prefix, statusRes, unstagedStatRes, stagedStatRes] = await Promise.all([
        getRepoPrefix(pool, target, options),
        runGit(pool, target, ["status", "--porcelain=v1", "-b", "-uall", "-z"], options),
        runGit(pool, target, ["diff", "--numstat", "--", "."], { ...options, allowFailure: true }),
        runGit(pool, target, ["diff", "--cached", "--numstat", "--", "."], {
            ...options,
            allowFailure: true,
        }),
    ]);

    const unstagedStats = stripMapPrefix(parseNumstat(unstagedStatRes.stdout), prefix);
    const stagedStats = stripMapPrefix(parseNumstat(stagedStatRes.stdout), prefix);
    let branch: string | undefined;
    let upstream: string | undefined;
    let ahead: number | undefined;
    let behind: number | undefined;
    const files: GitDiffFile[] = [];

    const tokens = statusRes.stdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i]!;
        if (!entry) continue;
        if (entry.startsWith("## ")) {
            ({ branch, upstream, ahead, behind } = parseBranchHeader(entry.slice(3)));
            continue;
        }
        if (entry.length < 4) continue;
        const x = entry[0]!;
        const y = entry[1]!;
        const rawPath = entry.slice(3);
        let rawOldPath: string | undefined;
        if (x === "R" || x === "C" || y === "R" || y === "C") {
            rawOldPath = tokens[++i];
        }
        const path = stripRepoPrefix(rawPath, prefix);
        if (!path) continue;
        const oldPath = rawOldPath
            ? (stripRepoPrefix(rawOldPath, prefix) ?? rawOldPath)
            : undefined;

        if (CONFLICT_XY_CODES.has(`${x}${y}`)) {
            files.push({
                path,
                ...(oldPath ? { oldPath } : {}),
                status: "modified",
                staged: false,
                conflicted: true,
                additions: 0,
                deletions: 0,
            });
            continue;
        }
        if (x === "?" && y === "?") {
            files.push({ path, status: "untracked", staged: false, additions: 0, deletions: 0 });
            continue;
        }
        if (x !== " ") {
            const stats = stagedStats.get(path) ?? { additions: 0, deletions: 0 };
            files.push({
                path,
                ...(oldPath ? { oldPath } : {}),
                status: porcelainCharToStatus(x),
                staged: true,
                ...stats,
            });
        }
        if (y !== " ") {
            const stats = unstagedStats.get(path) ?? { additions: 0, deletions: 0 };
            files.push({
                path,
                ...(oldPath ? { oldPath } : {}),
                status: porcelainCharToStatus(y),
                staged: false,
                ...stats,
            });
        }
    }

    return {
        isRepo: true,
        ...(branch !== undefined ? { branch } : {}),
        ...(upstream !== undefined ? { upstream } : {}),
        ...(ahead !== undefined ? { ahead } : {}),
        ...(behind !== undefined ? { behind } : {}),
        files,
    };
}

function buildUntrackedDiff(
    relPath: string,
    content: string,
): {
    readonly patch: string;
    readonly additions: number;
} {
    if (content.includes("\0")) {
        return {
            patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`,
            additions: 0,
        };
    }
    const lines = content.length === 0 ? [] : content.replace(/\r\n/gu, "\n").split("\n");
    const hasTrailingNl = content.endsWith("\n");
    const bodyLines = hasTrailingNl ? lines.slice(0, -1) : lines;
    const header = [
        `diff --git a/${relPath} b/${relPath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${relPath}`,
    ];
    if (bodyLines.length === 0) {
        return { patch: `${header.join("\n")}\n`, additions: 0 };
    }
    const hunk = [
        `@@ -0,0 +1,${bodyLines.length} @@`,
        ...bodyLines.map((l) => `+${l}`),
        ...(hasTrailingNl ? [] : ["\\ No newline at end of file"]),
    ];
    return {
        patch: `${header.join("\n")}\n${hunk.join("\n")}\n`,
        additions: bodyLines.length,
    };
}

export function applyDiffCaps(
    rawFiles: readonly GitDiffFile[],
    maxTotalBytes = MAX_TOTAL_DIFF_BYTES,
): GitDiffResult {
    let remainingTotal = maxTotalBytes;
    const files: GitDiffFile[] = [];
    const patches: string[] = [];

    for (const file of rawFiles) {
        if (file.patch === undefined) {
            files.push(file);
            continue;
        }
        if (remainingTotal <= 0) {
            const { patch: _omitted, ...rest } = file;
            files.push({ ...rest, truncated: true });
            continue;
        }
        const budget = Math.min(MAX_FILE_DIFF_BYTES, remainingTotal);
        const trunc = truncateUtf8Bytes(file.patch, budget);
        const finalPatch = trunc.truncated ? `${trunc.text}\n... [diff truncated]\n` : trunc.text;
        remainingTotal -= Buffer.byteLength(finalPatch, "utf8");
        patches.push(finalPatch);
        files.push({
            ...file,
            patch: finalPatch,
            ...(trunc.truncated || file.truncated ? { truncated: true } : {}),
        });
    }
    return { patch: patches.join(""), files };
}

export async function collectGitDiffSet(
    pool: DevShellPool,
    target: WorkspaceTarget,
    baseArgs: readonly string[],
    pathArgs: readonly string[],
    staged: boolean,
    prefix: string,
    options: WorkspaceCallOptions,
): Promise<GitDiffFile[]> {
    const [patchRes, numstatRes, nameStatusRes] = await Promise.all([
        runGit(pool, target, [...baseArgs, ...pathArgs], { ...options, allowFailure: true }),
        runGit(pool, target, [...baseArgs, "--numstat", ...pathArgs], {
            ...options,
            allowFailure: true,
        }),
        runGit(pool, target, [...baseArgs, "--name-status", "-z", ...pathArgs], {
            ...options,
            allowFailure: true,
        }),
    ]);

    const numstats = stripMapPrefix(parseNumstat(numstatRes.stdout), prefix);
    const patches = stripMapPrefix(splitPatchByFile(patchRes.stdout), prefix);

    const files: GitDiffFile[] = [];
    const tokens = nameStatusRes.stdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
        const statusTok = tokens[i];
        if (!statusTok) continue;
        const code = statusTok[0] ?? "M";
        const isRenameOrCopy = code === "R" || code === "C";
        const rawFirst = tokens[++i];
        if (!rawFirst) break;
        let rawOldPath: string | undefined;
        let rawFilePath = rawFirst;
        if (isRenameOrCopy) {
            rawOldPath = rawFirst;
            rawFilePath = tokens[++i] ?? "";
            if (!rawFilePath) break;
        }
        const filePath = stripRepoPrefix(rawFilePath, prefix);
        if (!filePath) continue;
        const oldPath = rawOldPath
            ? (stripRepoPrefix(rawOldPath, prefix) ?? rawOldPath)
            : undefined;
        const filePatch = patches.get(filePath);
        files.push({
            path: filePath,
            ...(oldPath ? { oldPath } : {}),
            status: porcelainCharToStatus(code),
            staged,
            ...(numstats.get(filePath) ?? { additions: 0, deletions: 0 }),
            ...(filePatch !== undefined ? { patch: filePatch } : {}),
        });
    }
    return files;
}

export async function getGitDiff(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: GitDiffOptions = {},
): Promise<GitDiffResult> {
    const safeBaseRef = options.baseRef?.trim()
        ? validateGitRef("baseRef", options.baseRef, { allowRevOperators: true })
        : undefined;
    const safePath = options.path?.trim() ? validateRelativeRepoPath(options.path) : undefined;
    const prefix = await getRepoPrefix(pool, target, options);
    const commonArgs = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...(options.ignoreWhitespace ? ["-w"] : []),
    ];
    const pathArgs = safePath ? ["--", safePath] : ["--", "."];

    const mode: "working" | "staged" | "unstaged" =
        options.mode ??
        (options.staged === true ? "staged" : options.staged === false ? "unstaged" : "working");

    if (safeBaseRef || mode === "staged" || mode === "unstaged") {
        const extra = safeBaseRef
            ? [`${safeBaseRef}...HEAD`]
            : mode === "staged"
              ? ["--cached"]
              : [];
        const files = await collectGitDiffSet(
            pool,
            target,
            [...commonArgs, ...extra],
            pathArgs,
            !safeBaseRef && mode === "staged",
            prefix,
            options,
        );
        return applyDiffCaps(files);
    }

    // Default "working" mode: staged + unstaged + synthesized untracked file diffs
    const [stagedFiles, unstagedFiles, untrackedRes] = await Promise.all([
        collectGitDiffSet(
            pool,
            target,
            [...commonArgs, "--cached"],
            pathArgs,
            true,
            prefix,
            options,
        ),
        collectGitDiffSet(pool, target, commonArgs, pathArgs, false, prefix, options),
        runGit(pool, target, ["ls-files", "--others", "--exclude-standard", "-z", ...pathArgs], {
            ...options,
            allowFailure: true,
        }),
    ]);

    const untrackedFiles: GitDiffFile[] = [];
    const untrackedPaths = untrackedRes.stdout.split("\0").filter(Boolean);
    for (const relPath of untrackedPaths) {
        const readRes = await readWorkspaceFile(pool, target, relPath, {
            ...options,
            maxBytes: MAX_FILE_DIFF_BYTES,
        }).catch(() => undefined);
        if (!readRes) {
            untrackedFiles.push({
                path: relPath,
                status: "untracked",
                staged: false,
                additions: 0,
                deletions: 0,
            });
            continue;
        }
        const synth = buildUntrackedDiff(relPath, readRes.content);
        untrackedFiles.push({
            path: relPath,
            status: "untracked",
            staged: false,
            additions: synth.additions,
            deletions: 0,
            patch: synth.patch,
            ...(readRes.truncated ? { truncated: true } : {}),
        });
    }

    return applyDiffCaps([...stagedFiles, ...unstagedFiles, ...untrackedFiles]);
}

export async function switchGitBranch(
    pool: DevShellPool,
    target: WorkspaceTarget,
    input: GitSwitchBranchInput,
    options: WorkspaceCallOptions = {},
): Promise<GitSwitchBranchResult> {
    const safeBranch = validateGitRef("branch", input.branch);
    const safeBase = input.baseRef?.trim()
        ? validateGitRef("baseRef", input.baseRef, { allowRevOperators: true })
        : undefined;
    const args = input.create
        ? ["checkout", "-b", safeBranch, ...(safeBase ? [safeBase] : [])]
        : ["checkout", safeBranch];
    await runGit(pool, target, args, options);
    return { branch: safeBranch };
}

export async function discardGitChanges(
    pool: DevShellPool,
    target: WorkspaceTarget,
    paths: readonly string[],
    options: WorkspaceCallOptions = {},
): Promise<GitDiscardResult> {
    if (!Array.isArray(paths)) {
        throw new Error("Invalid paths: expected an array of relative file paths.");
    }
    const isLocal = pool.isLocalInstance(target.instance);
    const safePaths = [...new Set(paths.map(validateRelativeRepoPath))];
    for (const relPath of safePaths) {
        resolveTargetPath(isLocal, target.path, relPath);
    }
    if (safePaths.length === 0) return { discarded: [] };

    const hasHead =
        (
            await runGit(pool, target, ["rev-parse", "--verify", "HEAD"], {
                ...options,
                allowFailure: true,
            })
        ).exitCode === 0;

    if (hasHead) {
        await runGit(pool, target, ["reset", "-q", "HEAD", "--", ...safePaths], {
            ...options,
            allowFailure: true,
        });
    } else {
        await runGit(
            pool,
            target,
            ["rm", "--cached", "-f", "-r", "--ignore-unmatch", "--", ...safePaths],
            { ...options, allowFailure: true },
        );
    }

    if (hasHead) {
        const lsRes = await runGit(pool, target, ["ls-files", "-z", "--", ...safePaths], {
            ...options,
            allowFailure: true,
        });
        const tracked = lsRes.stdout.split("\0").filter(Boolean);
        const trackedSet = new Set(tracked);
        const trackedTargets = safePaths.filter(
            (p) => trackedSet.has(p) || tracked.some((file) => file.startsWith(`${p}/`)),
        );
        if (trackedTargets.length > 0) {
            await runGit(pool, target, ["checkout", "HEAD", "--", ...trackedTargets], options);
        }
    }

    await runGit(pool, target, ["clean", "-fd", "--", ...safePaths], options);
    return { discarded: safePaths };
}

export async function stageGitFiles(
    pool: DevShellPool,
    target: WorkspaceTarget,
    paths?: readonly string[],
    options: WorkspaceCallOptions = {},
): Promise<void> {
    const safePaths = paths?.length ? [...new Set(paths.map(validateRelativeRepoPath))] : undefined;
    await runGit(
        pool,
        target,
        safePaths?.length ? ["add", "--", ...safePaths] : ["add", "-A", "--", "."],
        options,
    );
}

export async function unstageGitFiles(
    pool: DevShellPool,
    target: WorkspaceTarget,
    paths?: readonly string[],
    options: WorkspaceCallOptions = {},
): Promise<void> {
    const safePaths = paths?.length ? [...new Set(paths.map(validateRelativeRepoPath))] : undefined;
    const hasHead =
        (
            await runGit(pool, target, ["rev-parse", "--verify", "HEAD"], {
                ...options,
                allowFailure: true,
            })
        ).exitCode === 0;
    if (hasHead) {
        await runGit(
            pool,
            target,
            safePaths?.length
                ? ["reset", "HEAD", "--", ...safePaths]
                : ["reset", "HEAD", "--", "."],
            options,
        );
    } else {
        await runGit(
            pool,
            target,
            safePaths?.length
                ? ["rm", "--cached", "-r", "--", ...safePaths]
                : ["rm", "--cached", "-r", "--", "."],
            { ...options, allowFailure: true },
        );
    }
}

export async function commitGit(
    pool: DevShellPool,
    target: WorkspaceTarget,
    message: string,
    options: WorkspaceCallOptions & {
        stageAll?: boolean;
        allowEmpty?: boolean;
        author?: string;
    } = {},
): Promise<GitCommitResult> {
    const trimmed = message.trim();
    if (!trimmed) throw new Error("Commit message must not be empty.");
    if (options.stageAll) await stageGitFiles(pool, target, undefined, options);
    const args = [
        "commit",
        "-m",
        trimmed,
        ...(options.allowEmpty ? ["--allow-empty"] : []),
        ...(options.author ? ["--author", options.author] : []),
    ];
    await runGit(pool, target, args, options);

    const [shaRes, branchRes] = await Promise.all([
        runGit(pool, target, ["rev-parse", "HEAD"], options),
        runGit(pool, target, ["rev-parse", "--abbrev-ref", "HEAD"], {
            ...options,
            allowFailure: true,
        }),
    ]);
    const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : undefined;
    return {
        sha: shaRes.stdout.trim(),
        ...(branch && branch !== "HEAD" ? { branch } : {}),
        summary: trimmed.split(/\r?\n/u)[0] ?? trimmed,
    };
}

export async function pushGit(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions & {
        remote?: string;
        branch?: string;
        setUpstream?: boolean;
        forceWithLease?: boolean;
    } = {},
): Promise<GitPushResult> {
    const remote = validateGitRef("remote", options.remote?.trim() || "origin");
    let branch = options.branch?.trim();
    if (!branch) {
        const branchRes = await runGit(
            pool,
            target,
            ["rev-parse", "--abbrev-ref", "HEAD"],
            options,
        );
        branch = branchRes.stdout.trim();
        if (!branch || branch === "HEAD") {
            throw new Error("Cannot push from detached HEAD without specifying a branch.");
        }
    }
    const safeBranch = validateGitRef("branch", branch);
    const args = [
        "push",
        ...(options.setUpstream ? ["-u"] : []),
        ...(options.forceWithLease ? ["--force-with-lease"] : []),
        "--",
        remote,
        safeBranch,
    ];
    const res = await runGit(pool, target, args, options);
    return { remote, branch: safeBranch, stdout: res.stdout, stderr: res.stderr };
}

export async function listGitBranches(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions = {},
): Promise<GitBranchesResult> {
    const res = await runGit(
        pool,
        target,
        ["branch", "-a", "--format=%(HEAD)\t%(refname:short)\t%(refname)"],
        options,
    );
    let current: string | undefined;
    const local: string[] = [];
    const remote: string[] = [];
    for (const line of res.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const [head, shortName, fullRef] = line.split("\t");
        if (!shortName || !fullRef) continue;
        if (fullRef.startsWith("refs/remotes/")) {
            if (!shortName.endsWith("/HEAD")) remote.push(shortName);
        } else {
            local.push(shortName);
            if (head === "*") current = shortName;
        }
    }
    return { ...(current ? { current } : {}), local, remote };
}

export async function initGitRepo(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions & { defaultBranch?: string; initialCommit?: boolean } = {},
): Promise<{ readonly path: string; readonly branch: string }> {
    await ensureDir(pool, target, target.path, options);
    const defaultBranch = validateGitRef("defaultBranch", options.defaultBranch?.trim() || "main");
    const initRes = await runGit(pool, target, ["init", "-b", defaultBranch], {
        ...options,
        allowFailure: true,
    });
    if (initRes.exitCode !== 0) {
        await runGit(pool, target, ["init"], options);
        await runGit(
            pool,
            target,
            ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`],
            options,
        );
    }
    if (options.initialCommit) {
        await runGit(pool, target, ["commit", "--allow-empty", "-m", "Initial commit"], {
            ...options,
            env: {
                GIT_AUTHOR_NAME: "Harness",
                GIT_AUTHOR_EMAIL: "harness@localhost",
                GIT_COMMITTER_NAME: "Harness",
                GIT_COMMITTER_EMAIL: "harness@localhost",
                ...(options.env ?? {}),
            },
        });
    }
    return { path: target.path, branch: defaultBranch };
}

export async function cloneGitRepo(
    pool: DevShellPool,
    target: WorkspaceTarget,
    repoUrl: string,
    destPath: string,
    options: WorkspaceCallOptions & { branch?: string; depth?: number; submodules?: boolean } = {},
): Promise<{ readonly path: string }> {
    const trimmedUrl = validateCloneUrl(repoUrl);
    const safeBranch = options.branch ? validateGitRef("branch", options.branch) : undefined;
    const parentDir = pool.isLocalInstance(target.instance)
        ? dirname(resolve(destPath))
        : posix.dirname(destPath);
    await ensureDir(pool, target, parentDir, options);

    const args = [
        "clone",
        ...(safeBranch ? ["--branch", safeBranch] : []),
        ...(options.depth !== undefined && options.depth > 0
            ? ["--depth", String(options.depth)]
            : []),
        ...(options.submodules ? ["--recurse-submodules"] : []),
        "--",
        trimmedUrl,
        destPath,
    ];
    await runGit(pool, { ...target, path: parentDir }, args, { ...options, cwd: parentDir });
    return { path: destPath };
}

export async function createPullRequest(
    pool: DevShellPool,
    target: WorkspaceTarget,
    input: WorkspaceCallOptions & {
        title: string;
        body?: string;
        base?: string;
        head?: string;
        draft?: boolean;
    },
): Promise<PrStatusResult> {
    const args = [
        "gh",
        "pr",
        "create",
        "--title",
        input.title,
        "--body",
        input.body ?? "",
        ...(input.base ? ["--base", input.base] : []),
        ...(input.head ? ["--head", input.head] : []),
        ...(input.draft ? ["--draft"] : []),
    ];
    const createRes = await pool.execCommand(toExecTarget(target), args, {
        cwd: target.path,
        env: buildGitEnv(target, input.env),
        signal: input.signal,
        timeoutMs: input.timeoutMs ?? 60_000,
    });
    if (createRes.exitCode !== 0) {
        throw new Error(
            `gh pr create failed: ${createRes.stderr.trim() || createRes.stdout.trim() || `exit ${createRes.exitCode}`}`,
        );
    }
    const prUrl = createRes.stdout.trim().split(/\r?\n/u).pop()?.trim();
    const status = await getPullRequestStatus(pool, target, prUrl || undefined, input);
    if (status) return status;
    const numMatch = prUrl?.match(/\/pull\/(\d+)/u);
    return {
        number: numMatch ? Number(numMatch[1]) : 0,
        url: prUrl ?? "",
        title: input.title,
        state: "open",
        ...(input.draft ? { isDraft: true } : {}),
        ...(input.head ? { headBranch: input.head } : {}),
        ...(input.base ? { baseBranch: input.base } : {}),
    };
}

export async function getPullRequestStatus(
    pool: DevShellPool,
    target: WorkspaceTarget,
    prRef?: string | number,
    options: WorkspaceCallOptions = {},
): Promise<PrStatusResult | null> {
    const args = [
        "gh",
        "pr",
        "view",
        ...(prRef !== undefined && String(prRef).trim().length > 0 ? [String(prRef).trim()] : []),
        "--json",
        "number,url,title,state,isDraft,mergeable,headRefName,baseRefName,reviewDecision",
    ];
    const res = await pool.execCommand(toExecTarget(target), args, {
        cwd: target.path,
        env: buildGitEnv(target, options.env),
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 30_000,
    });
    if (res.exitCode !== 0) {
        if (
            /no pull requests found|could not resolve to a PullRequest/iu.test(
                `${res.stderr}\n${res.stdout}`,
            )
        ) {
            return null;
        }
        throw new Error(
            `gh pr view failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
        );
    }
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    const rawState = String(parsed.state ?? "OPEN").toUpperCase();
    const state: PrStatusResult["state"] =
        rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : "open";
    return {
        number: Number(parsed.number ?? 0),
        url: String(parsed.url ?? ""),
        title: String(parsed.title ?? ""),
        state,
        ...(typeof parsed.isDraft === "boolean" ? { isDraft: parsed.isDraft } : {}),
        ...(typeof parsed.mergeable === "string" && parsed.mergeable
            ? { mergeable: parsed.mergeable }
            : {}),
        ...(typeof parsed.headRefName === "string" && parsed.headRefName
            ? { headBranch: parsed.headRefName }
            : {}),
        ...(typeof parsed.baseRefName === "string" && parsed.baseRefName
            ? { baseBranch: parsed.baseRefName }
            : {}),
        ...(typeof parsed.reviewDecision === "string" && parsed.reviewDecision
            ? { reviewDecision: parsed.reviewDecision }
            : {}),
    };
}

export function parseBranchHeader(header: string): {
    branch?: string;
    upstream?: string;
    ahead?: number;
    behind?: number;
} {
    const noCommits = /^No commits yet on (.+)$/u.exec(header);
    if (noCommits) return { branch: noCommits[1]!.trim() };
    if (header.startsWith("HEAD (no branch)")) return {};

    const bracketMatch = /^(.*?)(?: \[(.+)\])?$/u.exec(header);
    const mainPart = (bracketMatch?.[1] ?? header).trim();
    const bracket = bracketMatch?.[2] ?? "";
    const dotsIdx = mainPart.indexOf("...");
    const branch = (dotsIdx === -1 ? mainPart : mainPart.slice(0, dotsIdx)).trim() || undefined;
    const upstream = dotsIdx === -1 ? undefined : mainPart.slice(dotsIdx + 3).trim() || undefined;
    const aheadMatch = /ahead (\d+)/u.exec(bracket);
    const behindMatch = /behind (\d+)/u.exec(bracket);
    return {
        ...(branch ? { branch } : {}),
        ...(upstream ? { upstream } : {}),
        ...(aheadMatch ? { ahead: Number(aheadMatch[1]) } : {}),
        ...(behindMatch ? { behind: Number(behindMatch[1]) } : {}),
    };
}

function porcelainCharToStatus(ch: string): GitDiffFile["status"] {
    if (ch === "A") return "added";
    if (ch === "D") return "deleted";
    if (ch === "R" || ch === "C") return "renamed";
    if (ch === "?") return "untracked";
    return "modified";
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
    const map = new Map<string, { additions: number; deletions: number }>();
    for (const line of output.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const additions = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
        const deletions = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
        const rawPath = parts.slice(2).join("\t");
        const brace = /^(.*)\{.* => (.*)\}(.*)$/u.exec(rawPath);
        const filePath = brace
            ? `${brace[1]}${brace[2]}${brace[3]}`.replace(/\/+/gu, "/")
            : rawPath.includes(" => ")
              ? rawPath.slice(rawPath.indexOf(" => ") + 4).trim()
              : rawPath.trim();
        map.set(filePath, { additions, deletions });
    }
    return map;
}
