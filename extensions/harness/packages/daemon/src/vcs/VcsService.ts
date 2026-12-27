import { execFile } from "node:child_process";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import * as G from "./GitParsers.js";
import * as WC from "./WorktreeCheckpoint.js";
const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024;
const INDEX_LOCK_BACKOFFS_MS = [80, 200] as const;
const VCS_STATUS_CACHE_TTL_MS = 5_000;
const MAX_STATUS_CACHE_ENTRIES = 128;
export class VcsService {
    readonly #gitBin: string;
    readonly #timeoutMs: number;
    readonly #worktreesRoot?: string;
    readonly #gitExecutor?: G.GitExecutor;
    readonly #remote: boolean;
    readonly #statusCache = new Map<
        string,
        { readonly value: C.VcsStatusResponse; readonly expiresAt: number }
    >();
    readonly #statusInFlight = new Map<string, Promise<C.VcsStatusResponse>>();
    #statusCacheEpoch = 0;
    constructor(options: G.VcsServiceOptions = {}) {
        this.#gitBin = options.gitBin ?? "git";
        this.#timeoutMs = options.timeoutMs ?? 20_000;
        this.#worktreesRoot = options.worktreesRoot ? resolve(options.worktreesRoot) : undefined;
        this.#gitExecutor = options.gitExecutor;
        this.#remote = options.remote === true;
    }
    withExecutor(gitExecutor: G.GitExecutor, options?: { remote?: boolean }): VcsService {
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
    #host(): WC.WorktreeCheckpointHost {
        return {
            remote: this.#remote,
            worktreesRoot: this.#worktreesRoot,
            git: (cwd, args, env) => this.#git(cwd, args, env),
            isGitRepo: (p) => this.isGitRepo(p),
            requireRepo: (p) => this.#requireRepo(p),
            validatePathsInRepo: (p, paths, req) => this.#validatePathsInRepo(p, paths, req),
        };
    }
    createWorktree = async (
        repoPath: string,
        branchName: string,
        worktreePath: string,
        baseRef?: string,
        options?: {
            readonly submodules?: C.WorktreeSubmodulesMode;
            readonly sparsePatternsPath?: string;
        },
    ): Promise<C.WorktreeSpec> => {
        try {
            return await WC.createWorktreeOp(
                this.#host(),
                repoPath,
                branchName,
                worktreePath,
                baseRef,
                options,
            );
        } finally {
            this.invalidateStatusCache(repoPath);
            this.invalidateStatusCache(worktreePath);
        }
    };
    restoreMissingWorktree = async (repoPath: string, spec: C.WorktreeSpec): Promise<boolean> => {
        try {
            return await WC.restoreMissingWorktreeOp(this.#host(), repoPath, spec);
        } finally {
            this.invalidateStatusCache(repoPath);
            this.invalidateStatusCache(spec.path);
        }
    };
    removeWorktree = async (
        repoPath: string,
        worktreePath: string,
        branchName?: string,
        allowedWorktreesRoot?: string,
    ): Promise<void> => {
        try {
            await WC.removeWorktreeOp(
                this.#host(),
                repoPath,
                worktreePath,
                branchName,
                allowedWorktreesRoot,
            );
        } finally {
            this.invalidateStatusCache(repoPath);
            this.invalidateStatusCache(worktreePath);
        }
    };
    captureTreeSnapshot = (repoPath: string): Promise<string | undefined> =>
        WC.captureTreeSnapshotOp(this.#host(), repoPath);
    captureCheckpoint = (
        repoPath: string,
        threadId: string,
        turnId: string,
    ): Promise<string | undefined> =>
        WC.captureCheckpointOp(this.#host(), repoPath, threadId, turnId);
    restoreCheckpoint = async (repoPath: string, checkpointRef: string): Promise<boolean> => {
        try {
            return await WC.restoreCheckpointOp(this.#host(), repoPath, checkpointRef);
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    };
    invalidateStatusCache(repoPath?: string): void {
        this.#statusCacheEpoch += 1;
        if (!repoPath) {
            this.#statusCache.clear();
            return;
        }
        const key = this.#statusCacheKey(repoPath);
        const related = new Set<string>([key]);
        const direct = this.#statusCache.get(key);
        if (direct?.value.worktrees) {
            for (const wt of direct.value.worktrees) related.add(this.#statusCacheKey(wt.path));
        }
        for (const [k, entry] of this.#statusCache) {
            if (
                related.has(k) ||
                entry.value.worktrees?.some((wt) => related.has(this.#statusCacheKey(wt.path)))
            ) {
                this.#statusCache.delete(k);
            }
        }
    }
    #statusCacheKey(workPath: string): string {
        return this.#remote ? workPath : resolve(workPath);
    }
    #cloneStatus(res: C.VcsStatusResponse): C.VcsStatusResponse {
        return {
            ...res,
            branches: res.branches.map((b) => ({ ...b })),
            ...(res.worktrees ? { worktrees: res.worktrees.map((w) => ({ ...w })) } : {}),
        };
    }
    async getStatus(workPath: string): Promise<C.VcsStatusResponse> {
        const key = this.#statusCacheKey(workPath);
        const now = Date.now();
        const cached = this.#statusCache.get(key);
        if (cached && now < cached.expiresAt) return this.#cloneStatus(cached.value);
        const existing = this.#statusInFlight.get(key);
        if (existing) return this.#cloneStatus(await existing);
        const startEpoch = this.#statusCacheEpoch;
        const task = (async (): Promise<C.VcsStatusResponse> => {
            const value = await this.#computeStatus(workPath);
            if (this.#statusCacheEpoch === startEpoch) {
                if (this.#statusCache.size >= MAX_STATUS_CACHE_ENTRIES) {
                    const firstKey = this.#statusCache.keys().next().value;
                    if (firstKey !== undefined) this.#statusCache.delete(firstKey);
                }
                this.#statusCache.set(key, {
                    value,
                    expiresAt: Date.now() + VCS_STATUS_CACHE_TTL_MS,
                });
            }
            return value;
        })().finally(() => {
            if (this.#statusInFlight.get(key) === task) this.#statusInFlight.delete(key);
        });
        this.#statusInFlight.set(key, task);
        return this.#cloneStatus(await task);
    }
    async #computeStatus(workPath: string): Promise<C.VcsStatusResponse> {
        const gitOut = (args: readonly string[]) =>
            this.#git(workPath, args)
                .then((r) => r.stdout)
                .catch(() => "");
        const [isRepo, symRefOut, worktreeOut, localRefsOut, remoteRefsOut, aheadBehind] =
            await Promise.all([
                this.isGitRepo(workPath),
                gitOut(["symbolic-ref", "--short", "HEAD"]),
                gitOut(["worktree", "list", "--porcelain"]),
                gitOut(["for-each-ref", "--format=%(refname:short)\t%(HEAD)", "refs/heads"]),
                gitOut(["for-each-ref", "--format=%(refname:short)", "refs/remotes"]),
                this.getAheadBehind(workPath),
            ]);
        if (!isRepo) return { isGitRepo: false, branches: [] };
        const currentBranch =
            symRefOut.trim() ||
            (await gitOut(["rev-parse", "--short", "HEAD"])).trim() ||
            undefined;
        const worktrees: Array<{ path: string; branch?: string; head?: string }> = [];
        const branchWt = new Map<string, string>();
        let cur: { path: string; branch?: string; head?: string } | undefined;
        const flush = () => {
            if (cur) {
                worktrees.push(cur);
                if (cur.branch) branchWt.set(cur.branch, cur.path);
                cur = undefined;
            }
        };
        for (const line of worktreeOut.split(/\r?\n/u).map((l) => l.trim())) {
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
        const branches: C.VcsBranchInfo[] = [];
        const seenLocal = new Set<string>();
        for (const line of localRefsOut.split(/\r?\n/u)) {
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
        for (const name of remoteRefsOut.split(/\r?\n/u).map((s) => s.trim()))
            if (name && !name.endsWith("/HEAD"))
                branches.push({ name, current: false, remote: true });
        return {
            isGitRepo: true,
            branches,
            ...compactObj({
                currentBranch,
                worktrees: worktrees.length ? worktrees : undefined,
                ...aheadBehind,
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
    async pushChanges(repoPath: string): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        try {
            await this.#git(repoPath, ["push"]);
            return { ok: true, summary: "Pushed branch to upstream." };
        } catch (err) {
            if (!/no upstream|set-upstream/iu.test(G.errText(err))) throw err;
            const branch = (
                await this.#git(repoPath, ["symbolic-ref", "--short", "HEAD"])
            ).stdout.trim();
            if (!branch) throw err;
            const safeBranch = G.validateGitRefName("branch", branch);
            await this.#git(repoPath, ["push", "-u", "origin", safeBranch]);
            return { ok: true, summary: `Pushed branch "${safeBranch}" to origin.` };
        } finally {
            this.invalidateStatusCache(repoPath);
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
    ): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const title = opts.title.trim();
        if (!title) throw new Error("Pull request title must not be empty.");
        const safeBase = opts.base?.trim() ? G.validateGitRefName("base", opts.base) : undefined;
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
        const safeBranch = G.validateGitRefName("branch", branch);
        const safeBase = options?.baseRef?.trim()
            ? G.validateGitRefName("baseRef", options.baseRef)
            : undefined;
        await this.#requireRepo(workPath);
        try {
            await this.#git(
                workPath,
                options?.create
                    ? ["checkout", "-b", safeBranch, ...(safeBase ? [safeBase] : [])]
                    : ["checkout", safeBranch],
            );
            return { branch: safeBranch, created: options?.create === true };
        } finally {
            this.invalidateStatusCache(workPath);
        }
    }
    async initRepo(targetDir: string): Promise<{ path: string; initialized: boolean }> {
        const resolved = this.#remote ? targetDir : resolve(targetDir);
        if (!this.#remote) await mkdir(resolved, { recursive: true });
        try {
            await this.#git(resolved, ["init"]);
            return { path: resolved, initialized: true };
        } finally {
            this.invalidateStatusCache(resolved);
        }
    }
    async cloneRepo(url: string, targetDir: string): Promise<{ path: string; url: string }> {
        const safeUrl = G.validateGitCloneUrl(url);
        const resolved = this.#remote ? targetDir : resolve(targetDir);
        try {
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
        } finally {
            this.invalidateStatusCache(resolved);
        }
    }
    async getWorkingDiff(
        repoPath: string,
        baseRef?: string,
        options?: { readonly ignoreWhitespace?: boolean },
    ): Promise<C.DiffFileRecord[]> {
        const safeBase = baseRef?.trim() ? G.validateGitRefName("baseRef", baseRef) : undefined;
        const ignoreWs = options?.ignoreWhitespace === true;
        const wsArgs = ignoreWs ? ["-w"] : [];
        if (this.#remote)
            return await this.#git(repoPath, [
                "-c",
                "core.quotepath=false",
                "diff",
                "--no-color",
                ...wsArgs,
                safeBase ?? "HEAD",
            ])
                .then((r) => G.parseGitDiffPatches(r.stdout).map(G.maskBinary))
                .catch(() => []);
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
        const entries = G.parsePorcelainZ(stRes.stdout);
        if (!safeBase && !entries.length) return [];
        const target = safeBase
            ? [safeBase]
            : (await this.#hasHead(repoPath, roEnv))
              ? ["HEAD"]
              : [];
        const [diffRes, numRes, nsRes] = await Promise.all([
            gitSafe([...G.HARDENED_DIFF_PREFIX, ...wsArgs, ...target]),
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
        let files: C.DiffFileRecord[];
        if (safeBase) {
            const stagedByPath = new Map(entries.map((e) => [e.filePath, e.staged]));
            files = G.parseGitDiffPatches(diffRes.stdout, numRes.stdout, nsRes.stdout).map((f) => {
                const s = stagedByPath.get(f.path);
                return { ...G.maskBinary(f), ...(s !== undefined ? { staged: s } : {}) };
            });
        } else {
            const patches = G.parsePerFilePatches(diffRes.stdout);
            const stats = G.parseNumstatZ(numRes.stdout);
            files = [];
            const seenT = new Set<string>();
            for (const e of entries) {
                if (e.untracked || seenT.has(e.filePath)) continue;
                seenT.add(e.filePath);
                const status = G.parseStatusChar(e.x !== " " ? e.x : e.y);
                const bin = G.isBinaryFormat(e.filePath);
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
        for (const e of entries)
            if (e.untracked && !seen.has(e.filePath)) {
                seen.add(e.filePath);
                files.push(await this.#buildUntrackedDiff(repoPath, e.filePath));
            }
        return files;
    }
    async getDiffBetweenRefs(
        repoPath: string,
        fromRef: string,
        toRef: string,
        options?: { readonly includePatch?: boolean; readonly ignoreWhitespace?: boolean },
    ): Promise<C.DiffFileRecord[]> {
        const safeFrom = G.validateGitRefName("fromRef", fromRef);
        const safeTo = G.validateGitRefName("toRef", toRef);
        const ignoreWs = options?.ignoreWhitespace === true;
        const includePatch = options?.includePatch !== false;
        const wsArgs = ignoreWs ? ["-w"] : [];
        if (this.#remote || !(await this.isGitRepo(repoPath))) return [];
        const roEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
        const gitSafe = (args: readonly string[]) =>
            this.#git(repoPath, args, roEnv).catch(() => ({ stdout: "", stderr: "" }));
        const [fromTree, toTree] = await Promise.all([
            gitSafe(["rev-parse", "--verify", `${safeFrom}^{tree}`]).then((r) => r.stdout.trim()),
            gitSafe(["rev-parse", "--verify", `${safeTo}^{tree}`]).then((r) => r.stdout.trim()),
        ]);
        if (!fromTree || !toTree || fromTree === toTree) return [];
        const range = [fromTree, toTree];
        const [diffRes, numRes, nsRes] = await Promise.all([
            includePatch
                ? gitSafe([...G.HARDENED_DIFF_PREFIX, ...wsArgs, ...range])
                : Promise.resolve({ stdout: "", stderr: "" }),
            gitSafe([
                "-c",
                "core.quotepath=false",
                "diff",
                "--find-renames",
                "--numstat",
                "-z",
                ...wsArgs,
                ...range,
            ]),
            gitSafe([
                "-c",
                "core.quotepath=false",
                "diff",
                "--find-renames",
                "--name-status",
                "-z",
                ...wsArgs,
                ...range,
            ]),
        ]);
        return G.parseGitDiffPatches(diffRes.stdout, numRes.stdout, nsRes.stdout).map(G.maskBinary);
    }
    async stageChanges(repoPath: string, paths?: readonly string[]): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        try {
            if (!paths?.length) {
                await this.#git(repoPath, ["add", "-A"]);
                return { ok: true, summary: "Staged all changes." };
            }
            const safe = this.#validatePathsInRepo(repoPath, paths, false);
            await this.#git(repoPath, ["add", "--", ...safe]);
            return { ok: true, summary: `Staged ${safe.length} file(s).` };
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    }
    async unstageChanges(
        repoPath: string,
        paths?: readonly string[],
    ): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        try {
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
                hasHead
                    ? ["reset", "HEAD", "--", ...safe]
                    : ["rm", "--cached", "-r", "--", ...safe],
            );
            return { ok: true, summary: `Unstaged ${safe.length} file(s).` };
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    }
    async discardChanges(repoPath: string, paths: readonly string[]): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const safe = this.#validatePathsInRepo(repoPath, paths, true);
        try {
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
                await this.#git(repoPath, ["checkout", "--", ...trackedTargets]).catch(
                    () => undefined,
                );
            if (untrackedTargets.length)
                await this.#git(repoPath, ["clean", "-fd", "--", ...untrackedTargets]);
            return { ok: true, summary: `Discarded changes for ${safe.length} path(s).` };
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    }
    async commitChanges(
        repoPath: string,
        message: string,
        stageAll?: boolean,
    ): Promise<C.VcsMutationResult> {
        await this.#requireRepo(repoPath);
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (!trimmed) throw new Error("Commit message must not be empty.");
        try {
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
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    }
    fetchQuiet = async (repoPath: string): Promise<boolean> => {
        if (!(await this.isGitRepo(repoPath))) return false;
        try {
            return await this.#git(repoPath, ["fetch", "--quiet"]).then(
                () => true,
                () => false,
            );
        } finally {
            this.invalidateStatusCache(repoPath);
        }
    };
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
        const safe = G.validateVcsRelativePaths(paths, requireNonEmpty);
        if (!this.#remote) {
            const root = resolve(repoPath);
            for (const p of safe)
                if (!G.isStrictSubpath(root, resolve(root, p)))
                    throw new Error(`Path "${p}" escapes repository root.`);
        }
        return safe;
    }
    async #buildUntrackedDiff(repoPath: string, filePath: string): Promise<C.DiffFileRecord> {
        if (G.isBinaryFormat(filePath))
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
                if (
                    attempt < INDEX_LOCK_BACKOFFS_MS.length &&
                    /index\.lock/iu.test(G.errText(err))
                ) {
                    await new Promise((r) => setTimeout(r, INDEX_LOCK_BACKOFFS_MS[attempt]!));
                    continue;
                }
                throw err;
            }
        }
    }
}
