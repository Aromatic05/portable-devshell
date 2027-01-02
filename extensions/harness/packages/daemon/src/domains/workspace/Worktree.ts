import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";

import type { DevShellPool } from "@portable-devshell/harness-bridge-devshell";
import type { WorktreeInfo } from "@portable-devshell/harness-contracts";

import type { ChangeBus, Store } from "../../base/index.js";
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
            try {
                const override = JSON.parse(row.workspace_override_json) as {
                    path?: string;
                    ownedByHarness?: boolean;
                };
                if (
                    override.path &&
                    normalizeTargetPath(isLocal, override.path) === normalizedRecordPath
                ) {
                    return override.ownedByHarness
                        ? "owned_by_external_harness"
                        : "in_use_by_active_thread";
                }
            } catch {
                // Ignore malformed JSON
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
