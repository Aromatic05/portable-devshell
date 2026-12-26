import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import type {
    DiffFileRecord,
    DiffFileStatus,
    VcsBranchInfo,
    VcsMutationResult,
    VcsStatusResponse,
    WorktreeSpec,
    WorktreeSubmodulesMode,
} from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024;
const TARGETED_RESTORE_MAX_PATHS = 512;
const INDEX_LOCK_BACKOFFS_MS = [80, 200] as const;
const BINARY_EXTENSIONS = new Set(
    "pdf png jpg jpeg gif webp ico mp4 mov mp3 wav woff woff2 ttf zip tar gz 7z rar sqlite sqlite3 docx xlsx pptx odt ods odp epub wasm exe bin".split(
        " ",
    ),
);
export function isBinaryFormat(filePath: string): boolean {
    const name = basename(filePath);
    const dot = name.lastIndexOf(".");
    return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
const maskBinary = (f: DiffFileRecord): DiffFileRecord =>
    isBinaryFormat(f.path) ? { ...f, additions: 0, deletions: 0, patch: "Binary file" } : f;
const errText = (err: unknown): string =>
    `${(err as { stderr?: unknown })?.stderr ?? ""} ${err instanceof Error ? err.message : String(err)}`;
const split0 = (raw: string): string[] => raw.split("\0").filter(Boolean);
const CHECKPOINT_REF_PREFIX = "refs/harness/checkpoints/";
const INVALID_GIT_REF_CHARS = /[\s~^:?*[\]\\@{}]/u;
const HARDENED_DIFF_PREFIX = [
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
const hasCtrl = (s: string): boolean => {
    for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c < 32 || c === 127) return true;
    }
    return false;
};
const isStrictSubpath = (rootDir: string, candidate: string): boolean => {
    const rel = relative(rootDir, candidate);
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
};
const sanitizeRefSegment = (v: string): string =>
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
    ) {
        throw new Error(`Invalid ${label}: "${ref}" contains forbidden Git ref characters.`);
    }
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
    ) {
        throw new Error(
            `Invalid git clone URL "${url}": only remote https://, http://, ssh://, git://, or SCP-style URLs are allowed.`,
        );
    }
    return t;
}
const parseStatusChar = (c: string): DiffFileStatus =>
    c === "A" || c === "?" ? "added" : c === "D" ? "deleted" : c === "R" ? "renamed" : "modified";
function parsePerFilePatches(rawDiff: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const section of rawDiff.split(/^diff --git /mu)) {
        if (!section.trim()) continue;
        const nl = section.indexOf("\n");
        const m = /^a\/(.+?)\s+b\/(.+)$/u.exec((nl === -1 ? section : section.slice(0, nl)).trim());
        if (m) map.set(m[2]!, `diff --git ${section}`.trimEnd());
    }
    return map;
}
function parseNumstatZ(raw: string): Map<string, { additions: number; deletions: number }> {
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
    const patchByPath = parsePerFilePatches(rawDiff);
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
    return [...new Set([...statusByPath.keys(), ...statByPath.keys(), ...patchByPath.keys()])].map(
        (filePath) => {
            const patch = patchByPath.get(filePath) ?? "";
            const status: DiffFileStatus =
                statusByPath.get(filePath) ??
                (patch.includes("\nnew file mode ")
                    ? "added"
                    : patch.includes("\ndeleted file mode ")
                      ? "deleted"
                      : patch.includes("\nrename from ")
                        ? "renamed"
                        : "modified");
            const counts = statByPath.get(filePath);
            let additions = counts?.additions ?? 0;
            let deletions = counts?.deletions ?? 0;
            if (!counts && patch) {
                for (const line of patch.split(/\r?\n/u)) {
                    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
                    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
                }
            }
            return { path: filePath, status, additions, deletions, patch };
        },
    );
}
function parsePorcelainZ(stdout: string) {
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

export class VcsService {
    readonly #gitBin: string;
    readonly #timeoutMs: number;
    readonly #worktreesRoot?: string;
    readonly #gitExecutor?: GitExecutor;
    readonly #remote: boolean;
    constructor(options: VcsServiceOptions = {}) {
        this.#gitBin = options.gitBin ?? "git";
        this.#timeoutMs = options.timeoutMs ?? 20_000;
        this.#worktreesRoot = options.worktreesRoot ? resolve(options.worktreesRoot) : undefined;
        this.#gitExecutor = options.gitExecutor;
        this.#remote = options.remote === true;
    }
    withExecutor(gitExecutor: GitExecutor, options?: { remote?: boolean }): VcsService {
        return new VcsService({
            gitBin: this.#gitBin,
            timeoutMs: this.#timeoutMs,
            ...compactObj({ worktreesRoot: this.#worktreesRoot }),
            gitExecutor,
            remote: options?.remote ?? true,
        });
    }
    isGitRepo = (repoPath: string): Promise<boolean> =>
        this.#git(repoPath, ["rev-parse", "--is-inside-work-tree"])
            .then((r) => this.#remote || r.stdout.trim() === "true")
            .catch(() => false);
    async createWorktree(
        repoPath: string,
        branchName: string,
        worktreePath: string,
        baseRef?: string,
        options?: {
            readonly submodules?: WorktreeSubmodulesMode;
            readonly sparsePatternsPath?: string;
        },
    ): Promise<WorktreeSpec> {
        const safeBranch = validateGitRefName("branchName", branchName);
        const safeBase = baseRef?.trim() ? validateGitRefName("baseRef", baseRef) : undefined;
        await this.#requireRepo(repoPath);
        const resolved = resolve(worktreePath);
        await this.#git(repoPath, [
            "worktree",
            "add",
            "-b",
            safeBranch,
            resolved,
            ...(safeBase ? [safeBase] : []),
        ]);
        if (options?.sparsePatternsPath?.trim() && !this.#remote) {
            const safeSparse = this.#validatePathsInRepo(
                repoPath,
                [options.sparsePatternsPath],
                false,
            )[0];
            const patterns = safeSparse
                ? await readFile(join(repoPath, safeSparse), "utf8")
                      .then((r) =>
                          r
                              .split(/\r?\n/u)
                              .map((l) => l.trim())
                              .filter((l) => l && !l.startsWith("#")),
                      )
                      .catch(() => [])
                : [];
            if (patterns.length)
                await this.#git(resolved, [
                    "sparse-checkout",
                    "set",
                    "--no-cone",
                    ...patterns,
                ]).catch(() => undefined);
        }
        if (options?.submodules === "recursive" || options?.submodules === "top-level") {
            await this.#git(resolved, [
                "submodule",
                "update",
                "--init",
                ...(options.submodules === "recursive" ? ["--recursive"] : []),
            ]).catch(() => undefined);
        }
        return { branch: safeBranch, path: resolved, ...compactObj({ baseRef: safeBase }) };
    }
    async restoreMissingWorktree(repoPath: string, spec: WorktreeSpec): Promise<boolean> {
        if (
            !this.#remote &&
            (await stat(spec.path).then(
                (s) => s.isDirectory(),
                () => false,
            ))
        )
            return true;
        if (!(await this.isGitRepo(repoPath))) return false;
        try {
            const safeBranch = validateGitRefName("branch", spec.branch);
            const resolved = resolve(spec.path);
            await this.#git(repoPath, ["worktree", "prune"]).catch(() => undefined);
            const hasBranch = await this.#git(repoPath, [
                "rev-parse",
                "--verify",
                `refs/heads/${safeBranch}`,
            ]).then(
                () => true,
                () => false,
            );
            const safeBase =
                !hasBranch && spec.baseRef?.trim()
                    ? validateGitRefName("baseRef", spec.baseRef)
                    : undefined;
            await this.#git(
                repoPath,
                hasBranch
                    ? ["worktree", "add", resolved, safeBranch]
                    : [
                          "worktree",
                          "add",
                          "-b",
                          safeBranch,
                          resolved,
                          ...(safeBase ? [safeBase] : []),
                      ],
            );
            return true;
        } catch {
            return false;
        }
    }
    async removeWorktree(
        repoPath: string,
        worktreePath: string,
        branchName?: string,
        allowedWorktreesRoot?: string,
    ): Promise<void> {
        const resolved = resolve(worktreePath);
        const root = allowedWorktreesRoot ? resolve(allowedWorktreesRoot) : this.#worktreesRoot;
        if (root) {
            if (!isStrictSubpath(root, resolved))
                throw new Error(
                    `Refusing to remove worktree "${worktreePath}" outside allowed worktrees root.`,
                );
            const realRoot = await realpath(root).catch(() => root);
            const realTarget = await realpath(resolved).catch(() => undefined);
            if (realTarget && !isStrictSubpath(realRoot, realTarget))
                throw new Error(
                    `Refusing to remove worktree "${worktreePath}" whose realpath escapes allowed worktrees root.`,
                );
        }
        if (await this.isGitRepo(repoPath)) {
            await this.#git(repoPath, ["worktree", "remove", "--force", resolved]).catch(
                () => undefined,
            );
            await this.#git(repoPath, ["worktree", "prune"]).catch(() => undefined);
            if (branchName?.startsWith("harness/")) {
                try {
                    await this.#git(repoPath, [
                        "branch",
                        "-D",
                        validateGitRefName("branchName", branchName),
                    ]).catch(() => undefined);
                } catch {
                    /* ignore */
                }
            }
        }
        await rm(resolved, { recursive: true, force: true }).catch(() => undefined);
    }
    async captureCheckpoint(
        repoPath: string,
        threadId: string,
        turnId: string,
    ): Promise<string | undefined> {
        if (!(await this.isGitRepo(repoPath))) return undefined;
        const [safeThread, safeTurn] = [sanitizeRefSegment(threadId), sanitizeRefSegment(turnId)];
        const checkpointRef = `${CHECKPOINT_REF_PREFIX}${safeThread}/${safeTurn}`;
        return await this.#withTempIndex(
            "devshell-harness-git-",
            {
                GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "DevShell Harness",
                GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "harness@portable-devshell.local",
                GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "DevShell Harness",
                GIT_COMMITTER_EMAIL:
                    process.env.GIT_COMMITTER_EMAIL ?? "harness@portable-devshell.local",
            },
            async (env) => {
                const head = await this.#git(repoPath, ["rev-parse", "--verify", "HEAD"], env)
                    .then((r) => r.stdout.trim() || undefined)
                    .catch(() => undefined);
                if (head) await this.#git(repoPath, ["read-tree", head], env);
                await this.#git(repoPath, ["add", "-A"], env);
                const tree = (await this.#git(repoPath, ["write-tree"], env)).stdout.trim();
                const commit = (
                    await this.#git(
                        repoPath,
                        [
                            "commit-tree",
                            tree,
                            ...(head ? ["-p", head] : []),
                            "-m",
                            `harness checkpoint ${safeThread}/${safeTurn}`,
                        ],
                        env,
                    )
                ).stdout.trim();
                await this.#git(repoPath, ["update-ref", checkpointRef, commit]);
                return checkpointRef;
            },
        );
    }
    async restoreCheckpoint(repoPath: string, checkpointRef: string): Promise<boolean> {
        const trimmed = checkpointRef.trim();
        if (!trimmed.startsWith(CHECKPOINT_REF_PREFIX))
            throw new Error(
                `Invalid checkpoint ref "${checkpointRef}": must start with "${CHECKPOINT_REF_PREFIX}".`,
            );
        const safeRef = validateGitRefName("checkpointRef", trimmed);
        if (!(await this.isGitRepo(repoPath))) return false;
        if (
            !(await this.#git(repoPath, ["rev-parse", "--verify", `${safeRef}^{tree}`]).then(
                () => true,
                () => false,
            ))
        )
            return false;
        const [diffRaw, untrackedRaw, cpRaw] = await Promise.all([
            this.#git(repoPath, ["diff", "--name-only", "-z", safeRef]),
            this.#git(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"]),
            this.#git(repoPath, ["ls-tree", "-r", "--name-only", "-z", safeRef]),
        ]);
        const cpFiles = new Set(split0(cpRaw.stdout));
        const changed = [...new Set([...split0(diffRaw.stdout), ...split0(untrackedRaw.stdout)])];
        const hasIgnoreChange = changed.some((p) =>
            /^\.git(ignore|attributes)$/u.test(basename(p)),
        );
        if (!hasIgnoreChange && changed.length <= TARGETED_RESTORE_MAX_PATHS) {
            const toDelete = changed.filter((p) => !cpFiles.has(p));
            const toCheckout = changed.filter((p) => cpFiles.has(p));
            if (toDelete.length) {
                await this.#git(repoPath, [
                    "rm",
                    "-f",
                    "--cached",
                    "--ignore-unmatch",
                    "--",
                    ...toDelete,
                ]).catch(() => undefined);
                for (const rel of toDelete)
                    await rm(join(repoPath, rel), { force: true }).catch(() => undefined);
            }
            if (toCheckout.length)
                await this.#git(repoPath, ["checkout", safeRef, "--", ...toCheckout]);
            return true;
        }
        return await this.#withTempIndex("devshell-harness-restore-", {}, async (env) => {
            const trackedRaw = await this.#git(repoPath, ["ls-files", "-z"]);
            for (const rel of [...split0(trackedRaw.stdout), ...split0(untrackedRaw.stdout)]) {
                if (!cpFiles.has(rel))
                    await rm(join(repoPath, rel), { force: true }).catch(() => undefined);
            }
            await this.#git(repoPath, ["read-tree", safeRef], env);
            await this.#git(repoPath, ["checkout-index", "-a", "-f"], env);
            return true;
        });
    }
    async getStatus(workPath: string): Promise<VcsStatusResponse> {
        if (!(await this.isGitRepo(workPath))) return { isGitRepo: false, branches: [] };
        const gitOut = (args: readonly string[]) =>
            this.#git(workPath, args)
                .then((r) => r.stdout)
                .catch(() => "");
        const currentBranch =
            (await gitOut(["symbolic-ref", "--short", "HEAD"])).trim() ||
            (await gitOut(["rev-parse", "--short", "HEAD"])).trim() ||
            undefined;
        const worktrees: Array<{ path: string; branch?: string; head?: string }> = [];
        const branchWt = new Map<string, string>();
        let cur: { path: string; branch?: string; head?: string } | undefined;
        const flush = (): void => {
            if (cur) {
                worktrees.push(cur);
                if (cur.branch) branchWt.set(cur.branch, cur.path);
                cur = undefined;
            }
        };
        for (const line of (await gitOut(["worktree", "list", "--porcelain"]))
            .split(/\r?\n/u)
            .map((l) => l.trim())) {
            if (!line) flush();
            else if (line.startsWith("worktree ")) {
                flush();
                cur = { path: line.slice(9).trim() };
            } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5).trim();
            else if (cur && line.startsWith("branch "))
                cur.branch = line
                    .slice(7)
                    .trim()
                    .replace(/^refs\/heads\//u, "");
        }
        flush();
        const branches: VcsBranchInfo[] = [];
        const seenLocal = new Set<string>();
        for (const line of (
            await gitOut(["for-each-ref", "--format=%(refname:short)\t%(HEAD)", "refs/heads"])
        ).split(/\r?\n/u)) {
            const [name, headFlag] = line.split("\t");
            if (!name?.trim()) continue;
            seenLocal.add(name);
            branches.push({
                name,
                current: headFlag?.trim() === "*",
                remote: false,
                ...compactObj({ worktreePath: branchWt.get(name) }),
            });
        }
        if (currentBranch && !seenLocal.has(currentBranch))
            branches.unshift({ name: currentBranch, current: true, remote: false });
        for (const name of (
            await gitOut(["for-each-ref", "--format=%(refname:short)", "refs/remotes"])
        )
            .split(/\r?\n/u)
            .map((s) => s.trim())) {
            if (name && !name.endsWith("/HEAD"))
                branches.push({ name, current: false, remote: true });
        }
        return {
            isGitRepo: true,
            branches,
            ...compactObj({
                currentBranch,
                worktrees: worktrees.length ? worktrees : undefined,
                ...(await this.getAheadBehind(workPath)),
            }),
        };
    }
    async getAheadBehind(repoPath: string): Promise<{ ahead?: number; behind?: number }> {
        try {
            const { stdout } = await this.#git(repoPath, [
                "rev-list",
                "--left-right",
                "--count",
                "@{u}...HEAD",
            ]);
            const [behind, ahead] = stdout
                .trim()
                .split(/\s+/u)
                .map((s) => Number.parseInt(s, 10));
            return compactObj({
                ahead: Number.isFinite(ahead) ? ahead : undefined,
                behind: Number.isFinite(behind) ? behind : undefined,
            });
        } catch {
            return {};
        }
    }
    async pushChanges(repoPath: string): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        try {
            await this.#git(repoPath, ["push"]);
            return { ok: true, summary: "Pushed branch to upstream." };
        } catch (err) {
            if (!/no upstream|set-upstream/iu.test(errText(err))) throw err;
            const branch = (
                await this.#git(repoPath, ["symbolic-ref", "--short", "HEAD"])
            ).stdout.trim();
            if (!branch) throw err;
            const safeBranch = validateGitRefName("branch", branch);
            await this.#git(repoPath, ["push", "-u", "origin", safeBranch]);
            return { ok: true, summary: `Pushed branch "${safeBranch}" to origin.` };
        }
    }
    async createPullRequest(
        repoPath: string,
        opts: {
            readonly title: string;
            readonly body?: string;
            readonly base?: string;
            readonly draft?: boolean;
        },
    ): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const title = opts.title.trim();
        if (!title) throw new Error("Pull request title must not be empty.");
        const safeBase = opts.base?.trim() ? validateGitRefName("base", opts.base) : undefined;
        try {
            const res = await execFileAsync(
                "gh",
                [
                    "pr",
                    "create",
                    "--title",
                    title,
                    "--body",
                    opts.body ?? "",
                    ...(safeBase ? ["--base", safeBase] : []),
                    ...(opts.draft ? ["--draft"] : []),
                ],
                {
                    cwd: repoPath,
                    timeout: Math.max(this.#timeoutMs, 30_000),
                    maxBuffer: MAX_GIT_BUFFER_BYTES,
                },
            );
            const prUrl = /https?:\/\/\S+/u.exec(String(res.stdout ?? "").trim())?.[0];
            return {
                ok: true,
                summary: prUrl ? `Created PR: ${prUrl}` : `Created PR: ${title}`,
                ...compactObj({ prUrl }),
            };
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT")
                throw new Error("GitHub CLI (gh) is not installed or unavailable in PATH.");
            throw err;
        }
    }
    async switchBranch(
        workPath: string,
        branch: string,
        options?: { create?: boolean; baseRef?: string },
    ): Promise<{ branch: string; created: boolean }> {
        const safeBranch = validateGitRefName("branch", branch);
        const safeBase = options?.baseRef?.trim()
            ? validateGitRefName("baseRef", options.baseRef)
            : undefined;
        await this.#requireRepo(workPath);
        await this.#git(
            workPath,
            options?.create
                ? ["checkout", "-b", safeBranch, ...(safeBase ? [safeBase] : [])]
                : ["checkout", safeBranch],
        );
        return { branch: safeBranch, created: options?.create === true };
    }
    async initRepo(targetDir: string): Promise<{ path: string; initialized: boolean }> {
        const resolved = this.#remote ? targetDir : resolve(targetDir);
        if (!this.#remote) await mkdir(resolved, { recursive: true });
        await this.#git(resolved, ["init"]);
        return { path: resolved, initialized: true };
    }
    async cloneRepo(url: string, targetDir: string): Promise<{ path: string; url: string }> {
        const safeUrl = validateGitCloneUrl(url);
        const resolved = this.#remote ? targetDir : resolve(targetDir);
        if (this.#remote) {
            await this.#git(dirname(resolved), ["clone", "--", safeUrl, resolved]);
            return { path: resolved, url: safeUrl };
        }
        const parent = dirname(resolved);
        await mkdir(parent, { recursive: true });
        await execFileAsync(this.#gitBin, ["clone", "--", safeUrl, resolved], {
            cwd: parent,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
        const safeBase = baseRef?.trim() ? validateGitRefName("baseRef", baseRef) : undefined;
        const ignoreWs = options?.ignoreWhitespace === true;
        const wsArgs = ignoreWs ? ["-w"] : [];
        if (this.#remote) {
            const diffArgs = [
                "-c",
                "core.quotepath=false",
                "diff",
                "--no-color",
                ...wsArgs,
                safeBase ?? "HEAD",
            ];
            return await this.#git(repoPath, diffArgs)
                .then((r) => parseGitDiffPatches(r.stdout).map(maskBinary))
                .catch(() => []);
        }
        if (!(await this.isGitRepo(repoPath))) return [];
        const roEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
        const gitSafe = (args: readonly string[]) =>
            this.#git(repoPath, args, roEnv).catch(() => ({ stdout: "", stderr: "" }));
        const stRes = await gitSafe([
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "-z",
        ]);
        const entries = parsePorcelainZ(stRes.stdout);
        if (!safeBase && !entries.length) return [];
        const target = safeBase
            ? [safeBase]
            : (await this.#hasHead(repoPath, roEnv))
              ? ["HEAD"]
              : [];
        const [diffRes, numRes, nsRes] = await Promise.all([
            gitSafe([...HARDENED_DIFF_PREFIX, ...wsArgs, ...target]),
            gitSafe([
                "-c",
                "core.quotepath=false",
                "diff",
                "--numstat",
                "-z",
                ...wsArgs,
                ...target,
            ]),
            safeBase
                ? gitSafe([
                      "-c",
                      "core.quotepath=false",
                      "diff",
                      "--name-status",
                      "-z",
                      ...wsArgs,
                      safeBase,
                  ])
                : Promise.resolve({ stdout: "", stderr: "" }),
        ]);
        let files: DiffFileRecord[];
        if (safeBase) {
            const stagedByPath = new Map(entries.map((e) => [e.filePath, e.staged]));
            files = parseGitDiffPatches(diffRes.stdout, numRes.stdout, nsRes.stdout).map((f) => {
                const s = stagedByPath.get(f.path);
                return { ...maskBinary(f), ...(s !== undefined ? { staged: s } : {}) };
            });
        } else {
            const patches = parsePerFilePatches(diffRes.stdout);
            const stats = parseNumstatZ(numRes.stdout);
            files = [];
            const seenT = new Set<string>();
            for (const e of entries) {
                if (e.untracked || seenT.has(e.filePath)) continue;
                seenT.add(e.filePath);
                const status = parseStatusChar(e.x !== " " ? e.x : e.y);
                const bin = isBinaryFormat(e.filePath);
                if (
                    !bin &&
                    ignoreWs &&
                    status === "modified" &&
                    !patches.has(e.filePath) &&
                    !stats.has(e.filePath)
                )
                    continue;
                const c = stats.get(e.filePath);
                files.push({
                    path: e.filePath,
                    status,
                    additions: bin ? 0 : (c?.additions ?? 0),
                    deletions: bin ? 0 : (c?.deletions ?? 0),
                    patch: bin ? "Binary file" : (patches.get(e.filePath) ?? ""),
                    staged: e.staged,
                });
            }
        }
        const seen = new Set(files.map((f) => f.path));
        for (const e of entries) {
            if (e.untracked && !seen.has(e.filePath)) {
                seen.add(e.filePath);
                files.push(await this.#buildUntrackedDiff(repoPath, e.filePath));
            }
        }
        return files;
    }
    async stageChanges(repoPath: string, paths?: readonly string[]): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        if (!paths?.length) {
            await this.#git(repoPath, ["add", "-A"]);
            return { ok: true, summary: "Staged all changes." };
        }
        const safe = this.#validatePathsInRepo(repoPath, paths, false);
        await this.#git(repoPath, ["add", "--", ...safe]);
        return { ok: true, summary: `Staged ${safe.length} file(s).` };
    }
    async unstageChanges(repoPath: string, paths?: readonly string[]): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const hasHead = await this.#hasHead(repoPath);
        if (!paths?.length) {
            if (hasHead) await this.#git(repoPath, ["reset", "HEAD"]);
            else
                await this.#git(repoPath, ["rm", "--cached", "-r", "--", "."]).catch(
                    () => undefined,
                );
            return { ok: true, summary: "Unstaged all changes." };
        }
        const safe = this.#validatePathsInRepo(repoPath, paths, false);
        await this.#git(
            repoPath,
            hasHead ? ["reset", "HEAD", "--", ...safe] : ["rm", "--cached", "-r", "--", ...safe],
        );
        return { ok: true, summary: `Unstaged ${safe.length} file(s).` };
    }
    async discardChanges(repoPath: string, paths: readonly string[]): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const safe = this.#validatePathsInRepo(repoPath, paths, true);
        const tracked = (
            await this.#git(repoPath, ["ls-files", "-z", "--", ...safe]).catch(() => ({
                stdout: "",
            }))
        ).stdout
            .split("\0")
            .filter(Boolean);
        const trackedSet = new Set(tracked);
        const trackedTargets = safe.filter(
            (p) => trackedSet.has(p) || tracked.some((f) => f.startsWith(`${p}/`)),
        );
        const untrackedTargets = safe.filter((p) => !trackedTargets.includes(p));
        if (trackedTargets.length)
            await this.#git(repoPath, ["checkout", "--", ...trackedTargets]).catch(() => undefined);
        if (untrackedTargets.length)
            await this.#git(repoPath, ["clean", "-fd", "--", ...untrackedTargets]);
        return { ok: true, summary: `Discarded changes for ${safe.length} path(s).` };
    }
    async commitChanges(
        repoPath: string,
        message: string,
        stageAll?: boolean,
    ): Promise<VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (!trimmed) throw new Error("Commit message must not be empty.");
        if (stageAll) await this.#git(repoPath, ["add", "-A"]);
        await this.#git(repoPath, ["commit", "-m", trimmed]);
        const commitHash =
            (await this.#git(repoPath, ["rev-parse", "--short", "HEAD"])).stdout.trim() ||
            undefined;
        const firstLine = trimmed.split(/\r?\n/u)[0] ?? trimmed;
        return {
            ok: true,
            summary: commitHash
                ? `Committed ${commitHash}: ${firstLine}`
                : `Committed: ${firstLine}`,
            ...compactObj({ commitHash }),
        };
    }
    fetchQuiet = async (repoPath: string): Promise<boolean> =>
        (await this.isGitRepo(repoPath)) &&
        this.#git(repoPath, ["fetch", "--quiet"]).then(
            () => true,
            () => false,
        );
    async checkPullRequestMerged(
        repoPath: string,
        prUrl: string,
    ): Promise<{ readonly merged: boolean; readonly state?: string }> {
        const target = prUrl.trim();
        if (!target || target.startsWith("-")) return { merged: false };
        try {
            const r = await execFileAsync(
                "gh",
                ["pr", "view", target, "--json", "state,mergedAt"],
                {
                    cwd: repoPath,
                    timeout: Math.min(this.#timeoutMs, 15_000),
                    maxBuffer: 512_000,
                },
            );
            const data = JSON.parse(String(r.stdout ?? "{}")) as {
                state?: string;
                mergedAt?: string | null;
            };
            return {
                merged: data.state === "MERGED" || Boolean(data.mergedAt),
                ...compactObj({ state: data.state }),
            };
        } catch {
            return { merged: false };
        }
    }
    async #requireRepo(repoPath: string): Promise<void> {
        if (!(await this.isGitRepo(repoPath)))
            throw new Error(`Path "${repoPath}" is not a Git repository.`);
    }
    #hasHead = (repoPath: string, env?: NodeJS.ProcessEnv): Promise<boolean> =>
        this.#git(repoPath, ["rev-parse", "--verify", "HEAD"], env).then(
            () => true,
            () => false,
        );
    #validatePathsInRepo(
        repoPath: string,
        paths: readonly string[],
        requireNonEmpty: boolean,
    ): string[] {
        const safe = validateVcsRelativePaths(paths, requireNonEmpty);
        if (!this.#remote) {
            const root = resolve(repoPath);
            for (const p of safe)
                if (!isStrictSubpath(root, resolve(root, p)))
                    throw new Error(`Path "${p}" escapes repository root.`);
        }
        return safe;
    }
    async #withTempIndex<T>(
        prefix: string,
        extraEnv: Record<string, string>,
        fn: (env: NodeJS.ProcessEnv) => Promise<T>,
    ): Promise<T> {
        const tempDir = await mkdtemp(join(tmpdir(), prefix));
        try {
            return await fn({
                ...process.env,
                ...extraEnv,
                GIT_INDEX_FILE: join(tempDir, `index-${randomUUID()}`),
            });
        } finally {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
    async #buildUntrackedDiff(repoPath: string, filePath: string): Promise<DiffFileRecord> {
        if (isBinaryFormat(filePath))
            return {
                path: filePath,
                status: "added",
                additions: 0,
                deletions: 0,
                patch: "Binary file",
                staged: false,
            };
        let additions = 0;
        let patch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644`;
        try {
            const abs = join(repoPath, filePath);
            const info = await lstat(abs);
            if (!info.isSymbolicLink() && info.isFile() && info.size <= MAX_UNTRACKED_PATCH_BYTES) {
                const lines = (await readFile(abs, "utf8")).split(/\r?\n/u);
                if (lines.length && lines[lines.length - 1] === "") lines.pop();
                additions = lines.length;
                const hdr = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@`;
                patch = lines.length ? `${hdr}\n${lines.map((l) => `+${l}`).join("\n")}` : hdr;
            }
        } catch {
            /* ignore */
        }
        return { path: filePath, status: "added", additions, deletions: 0, patch, staged: false };
    }
    async #git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
        for (let attempt = 0; ; attempt += 1) {
            try {
                if (this.#gitExecutor) return await this.#gitExecutor(cwd, args, env);
                const r = await execFileAsync(this.#gitBin, [...args], {
                    cwd,
                    env: env ?? process.env,
                    timeout: this.#timeoutMs,
                    maxBuffer: MAX_GIT_BUFFER_BYTES,
                });
                return { stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
            } catch (err) {
                if (attempt < INDEX_LOCK_BACKOFFS_MS.length && /index\.lock/iu.test(errText(err))) {
                    await new Promise((r) => setTimeout(r, INDEX_LOCK_BACKOFFS_MS[attempt]!));
                    continue;
                }
                throw err;
            }
        }
    }
}
