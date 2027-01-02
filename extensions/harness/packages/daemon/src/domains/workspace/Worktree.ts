import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";

import type { DevShellPool } from "@portable-devshell/harness-bridge-devshell";
import type {
    CleanableWorktreeReport,
    PruneWorktreesResult,
    WorktreeInfo,
} from "@portable-devshell/harness-contracts";

import { rowToThread, type ChangeBus, type Store } from "../../base/index.js";
import { ensureDir, mergeTargetEnv, normalizeTargetPath, readWorkspaceFile } from "./Files.js";
import { runGit, validateGitRef } from "./Git.js";
import { loadRepoHarnessConfig, runLifecycleHooks } from "./Hooks.js";
import {
    WorktreeOwnershipError,
    type CreateWorktreeInput,
    type CreateWorktreeResult,
    type RemoveWorktreeOptions,
    type RemoveWorktreeResult,
    type WorkspaceTarget,
    type WorktreeSkipReason,
} from "./Types.js";

const AUTO_WORKTREE_BRANCH_RE = /^harness\/wt_[a-zA-Z0-9_-]+$/u;
const WORKTREE_SCAN_CONCURRENCY = 8;

interface ThreadWorkspaceOverride {
    readonly path?: string;
    readonly branch?: string;
    readonly ownedByHarness?: boolean;
}

function parseWorkspaceOverride(raw: unknown): ThreadWorkspaceOverride | undefined {
    if (!raw) return undefined;
    try {
        return JSON.parse(String(raw)) as ThreadWorkspaceOverride;
    } catch {
        return undefined;
    }
}

export function buildSemanticBranchName(label: string, worktreeId: string): string | undefined {
    const slug = label
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, "-")
        .replace(/^-+|-+$/gu, "")
        .slice(0, 36)
        .replace(/-+$/gu, "");
    if (!slug) return undefined;
    const shortId = worktreeId.replace(/^wt_/u, "").slice(0, 6) || randomUUID().slice(0, 6);
    const candidate = `harness/${slug}-${shortId}`;
    try {
        return validateGitRef("branch", candidate);
    } catch {
        return undefined;
    }
}

function rowToWorktreeInfo(row: Record<string, unknown>): WorktreeInfo {
    return {
        id: String(row.id),
        projectId: String(row.project_id),
        ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
        ...(row.thread_id ? { threadId: String(row.thread_id) } : {}),
        path: String(row.path),
        branch: String(row.branch),
        ...(row.base_ref ? { baseRef: String(row.base_ref) } : {}),
        ownedByHarness: Boolean(row.owned_by_harness),
        createdAt: String(row.created_at),
    };
}

export class WorktreeManager {
    constructor(
        private readonly store: Store,
        private readonly pool: DevShellPool,
        private readonly bus?: ChangeBus,
    ) {}

    listWorktrees(
        filter: {
            readonly projectId?: string;
            readonly sessionId?: string;
            readonly threadId?: string;
        } = {},
    ): WorktreeInfo[] {
        const clauses: string[] = [];
        const params: string[] = [];
        if (filter.projectId) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }
        if (filter.sessionId) {
            clauses.push("session_id = ?");
            params.push(filter.sessionId);
        }
        if (filter.threadId) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.store
            .stmt(`SELECT * FROM worktrees${where} ORDER BY created_at ASC`)
            .all(...params) as Record<string, unknown>[];
        return rows.map(rowToWorktreeInfo);
    }

    getWorktree(idOrPath: string): WorktreeInfo | undefined {
        const normalizedLocal = resolve(idOrPath);
        const normalizedPosix = posix.normalize(idOrPath);
        const row = this.store
            .stmt(
                "SELECT * FROM worktrees WHERE id = ? OR path = ? OR path = ? OR path = ? LIMIT 1",
            )
            .get(idOrPath, idOrPath, normalizedLocal, normalizedPosix) as
            Record<string, unknown> | undefined;
        return row ? rowToWorktreeInfo(row) : undefined;
    }

    registerWorktree(
        info: Omit<WorktreeInfo, "id" | "createdAt"> & {
            id?: string;
            createdAt?: string;
            isLocal?: boolean;
        },
    ): WorktreeInfo {
        const isLocal = info.isLocal ?? this.#isProjectLocal(info.projectId);
        const record: WorktreeInfo = {
            id: info.id ?? `wt_${randomUUID().slice(0, 8)}`,
            projectId: info.projectId,
            ...(info.sessionId ? { sessionId: info.sessionId } : {}),
            ...(info.threadId ? { threadId: info.threadId } : {}),
            path: normalizeTargetPath(isLocal, info.path),
            branch: info.branch,
            ...(info.baseRef ? { baseRef: info.baseRef } : {}),
            ownedByHarness: info.ownedByHarness === true,
            createdAt: info.createdAt ?? new Date().toISOString(),
        };
        this.store.transaction(() => {
            this.store
                .stmt(
                    `INSERT INTO worktrees (id, project_id, session_id, thread_id, path, branch, base_ref, owned_by_harness, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    record.id,
                    record.projectId,
                    record.sessionId ?? null,
                    record.threadId ?? null,
                    record.path,
                    record.branch,
                    record.baseRef ?? null,
                    record.ownedByHarness ? 1 : 0,
                    record.createdAt,
                );
            const rev = this.store.bumpRevision();
            this.store.onAfterCommit(() => {
                this.bus?.publishCommitted(rev, "workspace", "worktree.created", {
                    worktree: record,
                });
            });
        });
        return record;
    }

    async createWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
        const { repoTarget } = input;
        const isLocal = this.pool.isLocalInstance(repoTarget.instance);
        const id = `wt_${randomUUID().slice(0, 8)}`;
        const branch = validateGitRef("branch", input.branch?.trim() || `harness/${id}`);
        const safeBaseRef = input.baseRef?.trim()
            ? validateGitRef("baseRef", input.baseRef, { allowRevOperators: true })
            : undefined;
        const repoPath = normalizeTargetPath(isLocal, repoTarget.path);
        const repoName = isLocal ? basename(repoPath) : posix.basename(repoPath);
        const defaultRoot = isLocal
            ? resolve(dirname(repoPath), ".harness-worktrees")
            : posix.join(posix.dirname(repoPath), ".harness-worktrees");
        const worktreePath = normalizeTargetPath(
            isLocal,
            input.path?.trim()
                ? input.path.trim()
                : isLocal
                  ? resolve(defaultRoot, `${repoName}-${id}`)
                  : posix.join(defaultRoot, `${repoName}-${id}`),
        );
        const parentDir = isLocal ? dirname(worktreePath) : posix.dirname(worktreePath);
        await ensureDir(this.pool, repoTarget, parentDir, {
            env: input.env,
            signal: input.signal,
            existingCwd: repoPath,
        });

        const repoConfig = await loadRepoHarnessConfig(this.pool, repoTarget, {
            env: input.env,
            signal: input.signal,
        });
        const branchExists =
            (
                await runGit(
                    this.pool,
                    repoTarget,
                    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
                    {
                        env: input.env,
                        signal: input.signal,
                        allowFailure: true,
                    },
                )
            ).exitCode === 0;
        const addArgs = branchExists
            ? ["worktree", "add", "--", worktreePath, branch]
            : [
                  "worktree",
                  "add",
                  "-b",
                  branch,
                  "--",
                  worktreePath,
                  ...(safeBaseRef ? [safeBaseRef] : []),
              ];
        await runGit(this.pool, repoTarget, addArgs, { env: input.env, signal: input.signal });

        const wtTarget: WorkspaceTarget = {
            instance: repoTarget.instance,
            path: worktreePath,
            env: mergeTargetEnv(repoTarget, input.env),
            attachedEnvironments: repoTarget.attachedEnvironments,
        };

        let worktree: WorktreeInfo;
        try {
            const submodules = input.policy?.submodules ?? repoConfig?.worktreeSubmodules;
            if (submodules === "recursive" || submodules === "top-level") {
                const subArgs =
                    submodules === "recursive"
                        ? ["submodule", "update", "--init", "--recursive"]
                        : ["submodule", "update", "--init"];
                await runGit(this.pool, wtTarget, subArgs, {
                    env: input.env,
                    signal: input.signal,
                    allowFailure: true,
                });
            }

            const sparsePath =
                input.policy?.sparsePatternsPath ?? repoConfig?.worktreeSparsePatternsPath;
            if (sparsePath) {
                const sparseFile = await readWorkspaceFile(this.pool, repoTarget, sparsePath, {
                    env: input.env,
                    signal: input.signal,
                }).catch(() => undefined);
                const patterns = (sparseFile?.content ?? "")
                    .split(/\r?\n/u)
                    .map((line) => line.trim())
                    .filter((line) => line.length > 0 && !line.startsWith("#"));
                if (patterns.length > 0) {
                    await runGit(this.pool, wtTarget, ["sparse-checkout", "init", "--cone"], {
                        env: input.env,
                        signal: input.signal,
                    });
                    await runGit(this.pool, wtTarget, ["sparse-checkout", "set", ...patterns], {
                        env: input.env,
                        signal: input.signal,
                    });
                }
            }

            worktree = this.registerWorktree({
                id,
                projectId: input.projectId,
                sessionId: input.sessionId,
                threadId: input.threadId,
                path: worktreePath,
                branch,
                baseRef: input.baseRef ?? input.policy?.baseRef,
                ownedByHarness: input.ownedByHarness === true,
                isLocal,
            });
        } catch (error) {
            // Roll back the git worktree if post-add configuration or DB registration fails.
            await runGit(this.pool, repoTarget, ["worktree", "remove", "--force", worktreePath], {
                env: input.env,
                allowFailure: true,
            }).catch(() => undefined);
            throw error;
        }

        const setupHooks =
            input.runSetupHooks === false
                ? []
                : await runLifecycleHooks(this.pool, wtTarget, "setup", {
                      env: input.env,
                      signal: input.signal,
                      store: this.store,
                      trustProjectPath: repoPath,
                  });
        return { worktree, setupHooks };
    }

    async removeWorktree(
        idOrPath: string,
        options: RemoveWorktreeOptions = {},
    ): Promise<RemoveWorktreeResult> {
        const record = this.getWorktree(idOrPath);
        if (!record) return { removed: false, skippedReason: "not_found", teardownHooks: [] };

        const repoTarget = options.repoTarget ?? this.#resolveProjectTarget(record.projectId);
        const isLocal = this.pool.isLocalInstance(repoTarget.instance);
        const protectedReason = this.#checkProtection(record, options, isLocal);
        if (protectedReason !== undefined) {
            if (options.skipIfProtected) {
                return {
                    removed: false,
                    worktreeId: record.id,
                    path: record.path,
                    skippedReason: protectedReason,
                    teardownHooks: [],
                };
            }
            throw new WorktreeOwnershipError(
                protectedReason,
                describeProtection(record, protectedReason),
            );
        }

        const wtTarget: WorkspaceTarget = {
            instance: repoTarget.instance,
            path: record.path,
            env: mergeTargetEnv(repoTarget, options.env),
            attachedEnvironments: repoTarget.attachedEnvironments,
        };
        const missingOnDisk = isLocal && !existsSync(record.path);
        const teardownHooks =
            options.runTeardownHooks === false || missingOnDisk
                ? []
                : await runLifecycleHooks(this.pool, wtTarget, "teardown", {
                      env: options.env,
                      signal: options.signal,
                      store: this.store,
                      trustProjectPath: repoTarget.path,
                  }).catch(() => []);

        if (missingOnDisk) {
            await runGit(this.pool, repoTarget, ["worktree", "prune"], {
                env: options.env,
                signal: options.signal,
                allowFailure: true,
            });
        } else {
            const removeRes = await runGit(
                this.pool,
                repoTarget,
                ["worktree", "remove", ...(options.force ? ["--force"] : []), record.path],
                {
                    env: options.env,
                    signal: options.signal,
                    timeoutMs: options.timeoutMs,
                    allowFailure: true,
                },
            );
            if (removeRes.exitCode !== 0) {
                const errText = `${removeRes.stderr}\n${removeRes.stdout}`;
                if (/is not a working tree|no such file or directory/iu.test(errText)) {
                    await runGit(this.pool, repoTarget, ["worktree", "prune"], {
                        env: options.env,
                        signal: options.signal,
                        allowFailure: true,
                    });
                } else {
                    throw new Error(
                        `git worktree remove failed: ${errText.trim() || `exit ${removeRes.exitCode}`}`,
                    );
                }
            }
        }

        if (options.deleteBranch && record.branch) {
            await runGit(
                this.pool,
                repoTarget,
                ["branch", options.force ? "-D" : "-d", record.branch],
                { env: options.env, signal: options.signal, allowFailure: true },
            );
        }

        this.store.transaction(() => {
            this.store.stmt("DELETE FROM worktrees WHERE id = ?").run(record.id);
            const rev = this.store.bumpRevision();
            this.store.onAfterCommit(() => {
                this.bus?.publishCommitted(rev, "workspace", "worktree.removed", {
                    worktreeId: record.id,
                    path: record.path,
                });
            });
        });
        return { removed: true, worktreeId: record.id, path: record.path, teardownHooks };
    }

    /**
     * Renames an auto-generated `harness/wt_*` local branch to a semantic slug derived from
     * the session title or first prompt, skipping if already manually renamed or pushed.
     * Non-fatal: returns `{ renamed: false }` if any precondition or git step fails.
     */
    async renameWorktreeBranch(
        idOrPath: string,
        label: string,
        options: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<{
        readonly renamed: boolean;
        readonly oldBranch?: string;
        readonly branch?: string;
    }> {
        const record = this.getWorktree(idOrPath);
        if (!record || !AUTO_WORKTREE_BRANCH_RE.test(record.branch)) {
            return { renamed: false };
        }
        const nextBranch = buildSemanticBranchName(label, record.id);
        if (!nextBranch || nextBranch === record.branch) {
            return { renamed: false };
        }

        let repoTarget: WorkspaceTarget;
        try {
            repoTarget = this.#resolveProjectTarget(record.projectId);
        } catch {
            return { renamed: false };
        }
        const isLocal = this.pool.isLocalInstance(repoTarget.instance);
        if (isLocal && !existsSync(record.path)) return { renamed: false };

        const wtTarget = this.#wtTarget(repoTarget, record.path, options.env);
        const gitOpts = { env: options.env, signal: options.signal, allowFailure: true };
        const git = (target: WorkspaceTarget, args: readonly string[]) =>
            runGit(this.pool, target, args, gitOpts);

        const curHead = await git(wtTarget, ["rev-parse", "--abbrev-ref", "HEAD"]);
        if (curHead.exitCode !== 0 || curHead.stdout.trim() !== record.branch) {
            return { renamed: false };
        }

        // Skip if upstream tracking, remote ref, or target local branch already exists
        const [upstream, remoteRefs, targetExists] = await Promise.all([
            git(wtTarget, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
            git(repoTarget, [
                "for-each-ref",
                "--format=%(refname)",
                `refs/remotes/*/${record.branch}`,
            ]),
            git(repoTarget, ["show-ref", "--verify", "--quiet", `refs/heads/${nextBranch}`]),
        ]);
        if (
            (upstream.exitCode === 0 && upstream.stdout.trim()) ||
            (remoteRefs.exitCode === 0 && remoteRefs.stdout.trim()) ||
            targetExists.exitCode === 0
        ) {
            return { renamed: false };
        }

        if (
            (await git(wtTarget, ["branch", "-m", "--", record.branch, nextBranch])).exitCode !== 0
        ) {
            return { renamed: false };
        }

        const normalizedPath = normalizeTargetPath(isLocal, record.path);
        const now = new Date().toISOString();
        this.store.transaction(() => {
            this.store
                .stmt("UPDATE worktrees SET branch = ? WHERE id = ?")
                .run(nextBranch, record.id);
            const updatedThreads: ReturnType<typeof rowToThread>[] = [];
            const rows = this.store
                .stmt("SELECT * FROM threads WHERE workspace_override_json IS NOT NULL")
                .all() as Record<string, unknown>[];
            for (const row of rows) {
                const ov = parseWorkspaceOverride(row.workspace_override_json);
                if (
                    ov?.path &&
                    normalizeTargetPath(isLocal, ov.path) === normalizedPath &&
                    ov.branch !== nextBranch
                ) {
                    const nextJson = JSON.stringify({ ...ov, branch: nextBranch });
                    this.store
                        .stmt(
                            "UPDATE threads SET workspace_override_json = ?, updated_at = ? WHERE id = ?",
                        )
                        .run(nextJson, now, String(row.id));
                    updatedThreads.push(
                        rowToThread({ ...row, workspace_override_json: nextJson, updated_at: now }),
                    );
                }
            }
            const stamped = [
                {
                    rev: this.store.bumpRevision(),
                    topic: "workspace",
                    kind: "worktree.updated",
                    payload: { worktree: { ...record, branch: nextBranch } },
                },
                ...updatedThreads.map((thread) => ({
                    rev: this.store.bumpRevision(),
                    topic: "session",
                    kind: "thread.updated",
                    payload: { thread },
                })),
            ];
            this.store.onAfterCommit(() => {
                for (const item of stamped) {
                    this.bus?.publishCommitted(item.rev, item.topic, item.kind, item.payload, now);
                }
            });
        });

        return { renamed: true, oldBranch: record.branch, branch: nextBranch };
    }

    async scanCleanableWorktrees(
        filter: { readonly projectId?: string } = {},
        options: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<CleanableWorktreeReport[]> {
        const worktrees = this.listWorktrees(filter);
        if (worktrees.length === 0) return [];

        const activeRows = this.store
            .stmt(
                "SELECT id, workspace_override_json FROM threads WHERE status NOT IN ('terminated', 'frozen')",
            )
            .all() as { id: string; workspace_override_json: string | null }[];
        const activeThreadIds = new Set<string>();
        const activeWorkspacePaths = new Map<string, boolean>();
        for (const row of activeRows) {
            activeThreadIds.add(row.id);
            const ov = parseWorkspaceOverride(row.workspace_override_json);
            if (!ov?.path) continue;
            const owned = Boolean(ov.ownedByHarness);
            const localKey = `L\0${normalizeTargetPath(true, ov.path)}`;
            const remoteKey = `R\0${normalizeTargetPath(false, ov.path)}`;
            activeWorkspacePaths.set(localKey, activeWorkspacePaths.get(localKey) || owned);
            activeWorkspacePaths.set(remoteKey, activeWorkspacePaths.get(remoteKey) || owned);
        }

        const gitOpts = { env: options.env, signal: options.signal, allowFailure: true };
        const git = (target: WorkspaceTarget, args: readonly string[]) =>
            runGit(this.pool, target, args, gitOpts);
        const projectTargetCache = new Map<string, WorkspaceTarget | null>();
        const baseShaCache = new Map<string, Promise<string | undefined>>();

        const resolveTargetCached = (projectId: string): WorkspaceTarget | undefined => {
            if (projectTargetCache.has(projectId)) {
                return projectTargetCache.get(projectId) ?? undefined;
            }
            try {
                const target = this.#resolveProjectTarget(projectId);
                projectTargetCache.set(projectId, target);
                return target;
            } catch {
                projectTargetCache.set(projectId, null);
                return undefined;
            }
        };

        const resolveBaseShaCached = (
            projectId: string,
            repoTarget: WorkspaceTarget,
            baseRef: string | undefined,
        ): Promise<string | undefined> => {
            const key = `${projectId}\0${baseRef?.trim() ?? ""}`;
            let pending = baseShaCache.get(key);
            if (!pending) {
                pending = this.#resolveScanBaseSha(repoTarget, baseRef, gitOpts);
                baseShaCache.set(key, pending);
            }
            return pending;
        };

        const scanOne = async (wt: WorktreeInfo): Promise<CleanableWorktreeReport | undefined> => {
            const repoTarget = resolveTargetCached(wt.projectId);
            if (!repoTarget) return undefined;

            const isLocal = this.pool.isLocalInstance(repoTarget.instance);
            const normalizedWtPath = normalizeTargetPath(isLocal, wt.path);
            const pathKey = `${isLocal ? "L" : "R"}\0${normalizedWtPath}`;
            const matchedOverride = activeWorkspacePaths.get(pathKey);
            const hasActiveThread =
                Boolean(wt.threadId && activeThreadIds.has(wt.threadId)) ||
                matchedOverride !== undefined;
            const externalOverride = matchedOverride === true;

            const reasons: string[] = [];
            const ownedByExternal = wt.ownedByHarness === true || externalOverride;
            if (ownedByExternal) reasons.push("owned_by_external_harness");
            if (hasActiveThread) reasons.push("active_thread");

            const missingOnDisk = isLocal && !existsSync(wt.path);
            let cleanWorkingTree = true;
            let mergedIntoBase = false;
            let hasUnpushedCommits = false;

            if (missingOnDisk) {
                mergedIntoBase = true;
                reasons.push("missing_on_disk");
            } else {
                const wtTarget = this.#wtTarget(repoTarget, wt.path, options.env);
                const statusRes = await git(wtTarget, ["status", "--porcelain"]);
                cleanWorkingTree = statusRes.exitCode === 0 && !statusRes.stdout.trim();
                if (!cleanWorkingTree) reasons.push("dirty_working_tree");

                const baseSha = await resolveBaseShaCached(wt.projectId, repoTarget, wt.baseRef);
                if (baseSha) {
                    mergedIntoBase =
                        (await git(wtTarget, ["merge-base", "--is-ancestor", "HEAD", baseSha]))
                            .exitCode === 0;
                    if (
                        mergedIntoBase &&
                        wt.branch &&
                        (
                            await git(repoTarget, [
                                "show-ref",
                                "--verify",
                                "--quiet",
                                `refs/heads/${wt.branch}`,
                            ])
                        ).exitCode === 0
                    ) {
                        mergedIntoBase =
                            (
                                await git(repoTarget, [
                                    "merge-base",
                                    "--is-ancestor",
                                    `refs/heads/${wt.branch}`,
                                    baseSha,
                                ])
                            ).exitCode === 0;
                    }
                }
                if (!mergedIntoBase) reasons.push("unmerged_commits");

                const upRes = await git(wtTarget, [
                    "rev-parse",
                    "--abbrev-ref",
                    "--symbolic-full-name",
                    "@{u}",
                ]);
                if (upRes.exitCode === 0 && upRes.stdout.trim()) {
                    const ahead = await git(wtTarget, ["rev-list", "--count", "@{u}..HEAD"]);
                    hasUnpushedCommits =
                        ahead.exitCode !== 0 || Number.parseInt(ahead.stdout.trim(), 10) > 0;
                } else if (!mergedIntoBase) {
                    hasUnpushedCommits = true;
                }
                if (hasUnpushedCommits) reasons.push("unpushed_commits");
            }

            return {
                id: wt.id,
                projectId: wt.projectId,
                path: wt.path,
                branch: wt.branch,
                ...(wt.sessionId ? { sessionId: wt.sessionId } : {}),
                cleanWorkingTree,
                mergedIntoBase,
                hasUnpushedCommits,
                hasActiveThread,
                safeToRemove:
                    !ownedByExternal &&
                    !hasActiveThread &&
                    (missingOnDisk || (cleanWorkingTree && mergedIntoBase && !hasUnpushedCommits)),
                reasons,
            };
        };

        const results = new Array<CleanableWorktreeReport | undefined>(worktrees.length);
        let nextIndex = 0;
        const worker = async (): Promise<void> => {
            while (nextIndex < worktrees.length) {
                const idx = nextIndex++;
                results[idx] = await scanOne(worktrees[idx]!);
            }
        };
        const workerCount = Math.min(WORKTREE_SCAN_CONCURRENCY, worktrees.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        return results.filter((r): r is CleanableWorktreeReport => r !== undefined);
    }

    async pruneCleanableWorktrees(
        input: { readonly worktreeIds?: readonly string[]; readonly projectId?: string } = {},
        options: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<PruneWorktreesResult> {
        const scanned = await this.scanCleanableWorktrees(
            input.projectId ? { projectId: input.projectId } : {},
            options,
        );
        const byId = new Map(scanned.map((r) => [r.id, r] as const));
        const explicitIds = input.worktreeIds?.filter((id) => id.trim().length > 0);
        const removedIds: string[] = [];
        const skipped: { readonly id: string; readonly reason: string }[] = [];

        for (const id of explicitIds?.length ? explicitIds : scanned.map((r) => r.id)) {
            const report = byId.get(id);
            if (!report || !report.safeToRemove) {
                skipped.push({
                    id,
                    reason: report ? (report.reasons[0] ?? "not_safe") : "not_found",
                });
                continue;
            }
            const missingOnDisk = report.reasons.includes("missing_on_disk");
            const res = await this.removeWorktree(id, {
                force: !missingOnDisk,
                deleteBranch: !missingOnDisk,
                skipIfProtected: true,
                ...(options.env ? { env: options.env } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
            });
            if (res.removed) removedIds.push(id);
            else skipped.push({ id, reason: res.skippedReason ?? "remove_failed" });
        }
        return { removedIds, skipped };
    }

    #wtTarget(
        repoTarget: WorkspaceTarget,
        path: string,
        env?: Readonly<Record<string, string | undefined>>,
    ): WorkspaceTarget {
        return {
            instance: repoTarget.instance,
            path,
            env: mergeTargetEnv(repoTarget, env),
            attachedEnvironments: repoTarget.attachedEnvironments,
        };
    }

    async #resolveScanBaseSha(
        repoTarget: WorkspaceTarget,
        preferredBaseRef: string | undefined,
        gitOpts: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly signal?: AbortSignal;
            readonly allowFailure: boolean;
        },
    ): Promise<string | undefined> {
        for (const candidate of [preferredBaseRef?.trim(), "HEAD"].filter(Boolean) as string[]) {
            const res = await runGit(
                this.pool,
                repoTarget,
                ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
                gitOpts,
            );
            if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
        }
        return undefined;
    }

    #checkProtection(
        record: WorktreeInfo,
        options: RemoveWorktreeOptions,
        isLocal: boolean,
    ): WorktreeSkipReason | undefined {
        if (record.ownedByHarness === true) return "owned_by_external_harness";
        // Strict session check: a session caller cannot delete another session's OR an unscoped project worktree.
        if (options.callerSessionId !== undefined && record.sessionId !== options.callerSessionId) {
            return "owned_by_other_session";
        }
        if (options.callerThreadId !== undefined && record.threadId !== options.callerThreadId) {
            return "owned_by_other_thread";
        }
        const normalizedRecordPath = normalizeTargetPath(isLocal, record.path);
        const activeRows = this.store
            .stmt(
                `SELECT id, session_id, workspace_override_json FROM threads
                 WHERE workspace_override_json IS NOT NULL
                   AND status NOT IN ('terminated', 'frozen')`,
            )
            .all() as { id: string; session_id: string; workspace_override_json: string }[];
        for (const row of activeRows) {
            if (options.callerThreadId && row.id === options.callerThreadId) continue;
            if (options.callerSessionId && row.session_id === options.callerSessionId) continue;
            const override = parseWorkspaceOverride(row.workspace_override_json);
            if (
                override?.path &&
                normalizeTargetPath(isLocal, override.path) === normalizedRecordPath
            ) {
                return override.ownedByHarness
                    ? "owned_by_external_harness"
                    : "in_use_by_active_thread";
            }
        }
        return undefined;
    }

    #isProjectLocal(projectId: string): boolean {
        const row = this.store.stmt("SELECT instance FROM projects WHERE id = ?").get(projectId) as
            { instance: string } | undefined;
        return this.pool.isLocalInstance(row?.instance);
    }

    #resolveProjectTarget(projectId: string): WorkspaceTarget {
        const row = this.store
            .stmt("SELECT instance, path FROM projects WHERE id = ?")
            .get(projectId) as { instance: string; path: string } | undefined;
        if (!row) throw new Error(`Project "${projectId}" not found for worktree operation.`);
        return { instance: row.instance, path: row.path };
    }
}

function describeProtection(record: WorktreeInfo, reason: WorktreeSkipReason): string {
    switch (reason) {
        case "owned_by_external_harness":
            return `Refusing to delete worktree "${record.path}": ownedByHarness=true (managed by external harness).`;
        case "owned_by_other_session":
            return `Refusing to delete worktree "${record.path}": owned by ${record.sessionId ? `session "${record.sessionId}"` : "project scope"}.`;
        case "owned_by_other_thread":
            return `Refusing to delete worktree "${record.path}": owned by ${record.threadId ? `thread "${record.threadId}"` : "parent session"}.`;
        case "in_use_by_active_thread":
            return `Refusing to delete worktree "${record.path}": still referenced by an active thread.`;
        default:
            return `Refusing to delete worktree "${record.path}".`;
    }
}
