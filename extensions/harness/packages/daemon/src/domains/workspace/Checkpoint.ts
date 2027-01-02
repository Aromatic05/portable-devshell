import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, join, posix, resolve } from "node:path";

import type { DevShellPool } from "@portable-devshell/harness-bridge-devshell";
import type { CheckpointInfo } from "@portable-devshell/harness-contracts";

import { toExecTarget } from "./Files.js";
import {
    applyDiffCaps,
    collectGitDiffSet,
    collectUntrackedDiffFiles,
    getRepoPrefix,
    runGit,
    validateGitRef,
} from "./Git.js";
import type { GitDiffResult, WorkspaceCallOptions, WorkspaceTarget } from "./Types.js";

const CHECKPOINT_REF_ROOT = "refs/harness/checkpoints";

function validateCheckpointRef(ref: string): string {
    const trimmed = ref.trim();
    if (!trimmed.startsWith(`${CHECKPOINT_REF_ROOT}/`)) {
        throw new Error(
            `Invalid checkpoint ref "${ref}": must start with "${CHECKPOINT_REF_ROOT}/".`,
        );
    }
    return validateGitRef("checkpoint ref", trimmed);
}

function sanitizeRefSegment(value: string): string {
    return (
        value
            .trim()
            .replace(/[^a-zA-Z0-9._-]+/gu, "-")
            .replace(/^-+|-+$/gu, "") || "default"
    );
}

function parseCheckpointMessage(subject: string): { turnId?: string; message?: string } {
    const match = /^\[turn:([^\]]+)\]\s*(.*)$/u.exec(subject);
    return match
        ? { turnId: match[1]!.trim(), message: match[2]?.trim() || undefined }
        : { message: subject.trim() || undefined };
}

export async function createWorkspaceCheckpoint(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions & { scope?: string; turnId?: string; message?: string } = {},
): Promise<CheckpointInfo> {
    const rawGitDir = (
        await runGit(pool, target, ["rev-parse", "--git-dir"], options)
    ).stdout.trim();
    const isLocal = pool.isLocalInstance(target.instance);
    const absGitDir = isLocal
        ? isAbsolute(rawGitDir)
            ? rawGitDir
            : resolve(target.path, rawGitDir)
        : rawGitDir.startsWith("/")
          ? rawGitDir
          : posix.resolve(target.path, rawGitDir);
    const tmpIndexPath = isLocal
        ? join(absGitDir, `harness-cp-index-${randomUUID()}`)
        : posix.join(absGitDir, `harness-cp-index-${randomUUID()}`);

    const headRes = await runGit(pool, target, ["rev-parse", "--verify", "HEAD"], {
        ...options,
        allowFailure: true,
    });
    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;
    const indexEnv = { ...(options.env ?? {}), GIT_INDEX_FILE: tmpIndexPath };

    try {
        if (headSha)
            await runGit(pool, target, ["read-tree", headSha], { ...options, env: indexEnv });
        await runGit(pool, target, ["add", "-A"], { ...options, env: indexEnv });
        const treeSha = (
            await runGit(pool, target, ["write-tree"], { ...options, env: indexEnv })
        ).stdout.trim();

        const body =
            options.message?.trim() ||
            (options.turnId ? `Checkpoint ${options.turnId}` : "Checkpoint");
        const commitMsg = options.turnId ? `[turn:${options.turnId}] ${body}` : body;
        const commitArgs = [
            "commit-tree",
            treeSha,
            ...(headSha ? ["-p", headSha] : []),
            "-m",
            commitMsg,
        ];
        const commitSha = (
            await runGit(pool, target, commitArgs, {
                ...options,
                env: {
                    GIT_AUTHOR_NAME: "Harness Checkpoint",
                    GIT_AUTHOR_EMAIL: "harness@localhost",
                    GIT_COMMITTER_NAME: "Harness Checkpoint",
                    GIT_COMMITTER_EMAIL: "harness@localhost",
                    ...(options.env ?? {}),
                },
            })
        ).stdout.trim();

        const ref = `${CHECKPOINT_REF_ROOT}/${sanitizeRefSegment(options.scope ?? "default")}/${Date.now()}-${randomUUID().slice(0, 8)}`;
        await runGit(pool, target, ["update-ref", ref, commitSha], options);
        return {
            ref,
            ...(options.turnId ? { turnId: options.turnId } : {}),
            ...(options.message ? { message: options.message } : {}),
            createdAt: new Date().toISOString(),
        };
    } finally {
        if (isLocal) {
            await rm(tmpIndexPath, { force: true }).catch(() => undefined);
        } else {
            await pool
                .execCommand(toExecTarget(target), ["rm", "-f", tmpIndexPath], {
                    cwd: target.path,
                    env: options.env,
                })
                .catch(() => undefined);
        }
    }
}

export async function listWorkspaceCheckpoints(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions & { scope?: string } = {},
): Promise<CheckpointInfo[]> {
    const prefix = options.scope
        ? `${CHECKPOINT_REF_ROOT}/${sanitizeRefSegment(options.scope)}`
        : CHECKPOINT_REF_ROOT;
    const res = await runGit(
        pool,
        target,
        [
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname)\t%(creatordate:iso-strict)\t%(subject)",
            prefix,
        ],
        { ...options, allowFailure: true },
    );
    if (res.exitCode !== 0) return [];
    const checkpoints: CheckpointInfo[] = [];
    for (const line of res.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        const [ref, createdAt, ...subjectParts] = line.split("\t");
        if (!ref) continue;
        const parsed = parseCheckpointMessage(subjectParts.join("\t"));
        checkpoints.push({
            ref,
            ...(parsed.turnId ? { turnId: parsed.turnId } : {}),
            ...(parsed.message ? { message: parsed.message } : {}),
            createdAt: createdAt?.trim() || new Date().toISOString(),
        });
    }
    return checkpoints;
}

export async function restoreWorkspaceCheckpoint(
    pool: DevShellPool,
    target: WorkspaceTarget,
    ref: string,
    options: WorkspaceCallOptions = {},
): Promise<{
    readonly ref: string;
    readonly restoredTree: string;
    readonly headDrifted: boolean;
    readonly checkpointParentSha?: string;
    readonly currentHeadSha?: string;
}> {
    const safeRef = validateCheckpointRef(ref);
    const [treeRes, cpParentRes, headRes] = await Promise.all([
        runGit(pool, target, ["rev-parse", "--verify", `${safeRef}^{tree}`], options),
        runGit(pool, target, ["rev-parse", "--verify", `${safeRef}^`], {
            ...options,
            allowFailure: true,
        }),
        runGit(pool, target, ["rev-parse", "--verify", "HEAD"], {
            ...options,
            allowFailure: true,
        }),
    ]);
    const treeSha = treeRes.stdout.trim();
    const checkpointParentSha =
        cpParentRes.exitCode === 0 ? cpParentRes.stdout.trim() || undefined : undefined;
    const currentHeadSha = headRes.exitCode === 0 ? headRes.stdout.trim() || undefined : undefined;
    const headDrifted = checkpointParentSha !== currentHeadSha;

    await runGit(pool, target, ["read-tree", "--reset", "-u", treeSha], options);
    await runGit(pool, target, ["clean", "-fd"], options);
    await runGit(
        pool,
        target,
        currentHeadSha ? ["reset", "--mixed", "HEAD"] : ["read-tree", "--empty"],
        options,
    );
    return {
        ref: safeRef,
        restoredTree: treeSha,
        headDrifted,
        ...(checkpointParentSha ? { checkpointParentSha } : {}),
        ...(currentHeadSha ? { currentHeadSha } : {}),
    };
}

export async function pruneWorkspaceCheckpoints(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions & { readonly scope?: string; readonly keepLast?: number } = {},
): Promise<{ readonly deleted: readonly string[]; readonly kept: number }> {
    const keepLast = Math.max(0, Math.trunc(options.keepLast ?? 20));
    const all = await listWorkspaceCheckpoints(pool, target, options);
    const toDelete = all.slice(keepLast);
    const deleted: string[] = [];
    for (const cp of toDelete) {
        if (!cp.ref.startsWith(`${CHECKPOINT_REF_ROOT}/`)) continue;
        const res = await runGit(pool, target, ["update-ref", "-d", cp.ref], {
            ...options,
            allowFailure: true,
        });
        if (res.exitCode === 0) deleted.push(cp.ref);
    }
    return { deleted, kept: all.length - deleted.length };
}

export async function diffWorkspaceCheckpoints(
    pool: DevShellPool,
    target: WorkspaceTarget,
    fromRef: string,
    toRef?: string,
    options: WorkspaceCallOptions & { readonly ignoreWhitespace?: boolean } = {},
): Promise<GitDiffResult> {
    const safeFrom = validateCheckpointRef(fromRef);
    const safeTo = toRef?.trim() ? validateCheckpointRef(toRef) : undefined;
    const prefix = await getRepoPrefix(pool, target, options);
    const baseArgs = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...(options.ignoreWhitespace ? ["-w"] : []),
        safeFrom,
        ...(safeTo ? [safeTo] : []),
    ];
    const files = await collectGitDiffSet(
        pool,
        target,
        baseArgs,
        ["--", "."],
        false,
        prefix,
        options,
    );
    if (!safeTo) {
        const seen = new Set(files.map((f) => f.path));
        files.push(...(await collectUntrackedDiffFiles(pool, target, ["--", "."], options, seen)));
    }
    return applyDiffCaps(files);
}
