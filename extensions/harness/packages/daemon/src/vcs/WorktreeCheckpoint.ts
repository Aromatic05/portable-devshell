import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { WorktreeSpec, WorktreeSubmodulesMode } from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import * as G from "./GitParsers.js";
const { CHECKPOINT_REF_PREFIX, isStrictSubpath, sanitizeRefSegment, split0, validateGitRefName } =
    G;
const TARGETED_RESTORE_MAX_PATHS = 512;
export interface WorktreeCheckpointHost {
    readonly remote: boolean;
    readonly worktreesRoot?: string;
    git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<G.GitCommandOutput>;
    isGitRepo(repoPath: string): Promise<boolean>;
    requireRepo(repoPath: string): Promise<void>;
    validatePathsInRepo(
        repoPath: string,
        paths: readonly string[],
        requireNonEmpty: boolean,
    ): string[];
}
async function withTempIndex<T>(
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
export async function createWorktreeOp(
    host: WorktreeCheckpointHost,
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
    await host.requireRepo(repoPath);
    const resolved = resolve(worktreePath);
    await host.git(repoPath, [
        "worktree",
        "add",
        "-b",
        safeBranch,
        resolved,
        ...(safeBase ? [safeBase] : []),
    ]);
    if (options?.sparsePatternsPath?.trim() && !host.remote) {
        const safeSparse = host.validatePathsInRepo(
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
            await host
                .git(resolved, ["sparse-checkout", "set", "--no-cone", ...patterns])
                .catch(() => undefined);
    }
    if (options?.submodules === "recursive" || options?.submodules === "top-level")
        await host
            .git(resolved, [
                "submodule",
                "update",
                "--init",
                ...(options.submodules === "recursive" ? ["--recursive"] : []),
            ])
            .catch(() => undefined);
    return { branch: safeBranch, path: resolved, ...compactObj({ baseRef: safeBase }) };
}
export async function restoreMissingWorktreeOp(
    host: WorktreeCheckpointHost,
    repoPath: string,
    spec: WorktreeSpec,
): Promise<boolean> {
    if (
        !host.remote &&
        (await stat(spec.path).then(
            (s) => s.isDirectory(),
            () => false,
        ))
    )
        return true;
    if (!(await host.isGitRepo(repoPath))) return false;
    try {
        const safeBranch = validateGitRefName("branch", spec.branch);
        const resolved = resolve(spec.path);
        await host.git(repoPath, ["worktree", "prune"]).catch(() => undefined);
        const hasBranch = await host
            .git(repoPath, ["rev-parse", "--verify", `refs/heads/${safeBranch}`])
            .then(
                () => true,
                () => false,
            );
        const safeBase =
            !hasBranch && spec.baseRef?.trim()
                ? validateGitRefName("baseRef", spec.baseRef)
                : undefined;
        await host.git(
            repoPath,
            hasBranch
                ? ["worktree", "add", resolved, safeBranch]
                : ["worktree", "add", "-b", safeBranch, resolved, ...(safeBase ? [safeBase] : [])],
        );
        return true;
    } catch {
        return false;
    }
}
export async function removeWorktreeOp(
    host: WorktreeCheckpointHost,
    repoPath: string,
    worktreePath: string,
    branchName?: string,
    allowedWorktreesRoot?: string,
): Promise<void> {
    const resolved = resolve(worktreePath);
    const root = allowedWorktreesRoot ? resolve(allowedWorktreesRoot) : host.worktreesRoot;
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
    if (await host.isGitRepo(repoPath)) {
        await host
            .git(repoPath, ["worktree", "remove", "--force", resolved])
            .catch(() => undefined);
        await host.git(repoPath, ["worktree", "prune"]).catch(() => undefined);
        if (branchName?.startsWith("harness/")) {
            try {
                await host
                    .git(repoPath, ["branch", "-D", validateGitRefName("branchName", branchName)])
                    .catch(() => undefined);
            } catch {
                /* ignore */
            }
        }
    }
    await rm(resolved, { recursive: true, force: true }).catch(() => undefined);
}
async function writeWorkingTreeSnapshot(
    host: WorktreeCheckpointHost,
    repoPath: string,
    env: NodeJS.ProcessEnv,
): Promise<{ head?: string; tree: string }> {
    const head = await host
        .git(repoPath, ["rev-parse", "--verify", "HEAD"], env)
        .then((r) => r.stdout.trim() || undefined)
        .catch(() => undefined);
    if (head) await host.git(repoPath, ["read-tree", head], env);
    await host.git(repoPath, ["add", "-A"], env);
    const tree = (await host.git(repoPath, ["write-tree"], env)).stdout.trim();
    return { ...(head ? { head } : {}), tree };
}
export async function captureTreeSnapshotOp(
    host: WorktreeCheckpointHost,
    repoPath: string,
): Promise<string | undefined> {
    if (host.remote || !(await host.isGitRepo(repoPath))) return undefined;
    return await withTempIndex(
        "devshell-harness-git-",
        { GIT_OPTIONAL_LOCKS: "0" },
        async (env) => {
            const { tree } = await writeWorkingTreeSnapshot(host, repoPath, env);
            return tree || undefined;
        },
    ).catch(() => undefined);
}
export async function captureCheckpointOp(
    host: WorktreeCheckpointHost,
    repoPath: string,
    threadId: string,
    turnId: string,
): Promise<string | undefined> {
    if (host.remote || !(await host.isGitRepo(repoPath))) return undefined;
    const [safeThread, safeTurn] = [sanitizeRefSegment(threadId), sanitizeRefSegment(turnId)];
    const checkpointRef = `${CHECKPOINT_REF_PREFIX}${safeThread}/${safeTurn}`;
    return await withTempIndex(
        "devshell-harness-git-",
        {
            GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "DevShell Harness",
            GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "harness@portable-devshell.local",
            GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "DevShell Harness",
            GIT_COMMITTER_EMAIL:
                process.env.GIT_COMMITTER_EMAIL ?? "harness@portable-devshell.local",
        },
        async (env) => {
            const { head, tree } = await writeWorkingTreeSnapshot(host, repoPath, env);
            const commit = (
                await host.git(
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
            await host.git(repoPath, ["update-ref", checkpointRef, commit]);
            return checkpointRef;
        },
    );
}
export async function restoreCheckpointOp(
    host: WorktreeCheckpointHost,
    repoPath: string,
    checkpointRef: string,
): Promise<boolean> {
    const trimmed = checkpointRef.trim();
    if (!trimmed.startsWith(CHECKPOINT_REF_PREFIX))
        throw new Error(
            `Invalid checkpoint ref "${checkpointRef}": must start with "${CHECKPOINT_REF_PREFIX}".`,
        );
    const safeRef = validateGitRefName("checkpointRef", trimmed);
    if (!(await host.isGitRepo(repoPath))) return false;
    if (
        !(await host.git(repoPath, ["rev-parse", "--verify", `${safeRef}^{tree}`]).then(
            () => true,
            () => false,
        ))
    )
        return false;
    const [diffRaw, untrackedRaw, cpRaw] = await Promise.all([
        host.git(repoPath, ["diff", "--name-only", "-z", safeRef]),
        host.git(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"]),
        host.git(repoPath, ["ls-tree", "-r", "--name-only", "-z", safeRef]),
    ]);
    const cpFiles = new Set(split0(cpRaw.stdout));
    const changed = [...new Set([...split0(diffRaw.stdout), ...split0(untrackedRaw.stdout)])];
    const hasIgnoreChange = changed.some((p) => /^\.git(ignore|attributes)$/u.test(basename(p)));
    if (!hasIgnoreChange && changed.length <= TARGETED_RESTORE_MAX_PATHS) {
        const toDelete = changed.filter((p) => !cpFiles.has(p));
        const toCheckout = changed.filter((p) => cpFiles.has(p));
        if (toDelete.length) {
            await host
                .git(repoPath, ["rm", "-f", "--cached", "--ignore-unmatch", "--", ...toDelete])
                .catch(() => undefined);
            for (const rel of toDelete)
                await rm(join(repoPath, rel), { force: true }).catch(() => undefined);
        }
        if (toCheckout.length) await host.git(repoPath, ["checkout", safeRef, "--", ...toCheckout]);
        return true;
    }
    return await withTempIndex("devshell-harness-restore-", {}, async (env) => {
        const trackedRaw = await host.git(repoPath, ["ls-files", "-z"]);
        for (const rel of [...split0(trackedRaw.stdout), ...split0(untrackedRaw.stdout)])
            if (!cpFiles.has(rel))
                await rm(join(repoPath, rel), { force: true }).catch(() => undefined);
        await host.git(repoPath, ["read-tree", safeRef], env);
        await host.git(repoPath, ["checkout-index", "-a", "-f"], env);
        return true;
    });
}
