import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type {
    DiffFileRecord,
    DiffFileStatus,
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
}

interface GitExecResult {
    stdout: string;
    stderr: string;
}

function sanitizeRefSegment(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^[-.]+|[-.]+$/gu, "");
    return cleaned.length > 0 ? cleaned : "ref";
}

function validateGitRefName(label: string, ref: string): string {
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

    constructor(options: VcsServiceOptions = {}) {
        this.#gitBin = options.gitBin ?? "git";
        this.#timeoutMs = options.timeoutMs ?? 20_000;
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
    ): Promise<void> {
        const resolvedWorktree = resolve(worktreePath);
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

    async getWorkingDiff(repoPath: string): Promise<DiffFileRecord[]> {
        if (!(await this.isGitRepo(repoPath))) {
            return [];
        }

        const statusRes = await this.#git(repoPath, [
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "-z",
        ]);
        const rawTokens = statusRes.stdout.split("\0").filter((entry) => entry.length > 0);
        if (rawTokens.length === 0) {
            return [];
        }

        let hasHead = true;
        try {
            await this.#git(repoPath, ["rev-parse", "--verify", "HEAD"]);
        } catch {
            hasHead = false;
        }

        const diffTargetArgs = hasHead ? ["HEAD"] : [];
        const [diffRes, numstatRes] = await Promise.all([
            this.#git(repoPath, [
                "-c",
                "core.quotepath=false",
                "diff",
                "--no-color",
                ...diffTargetArgs,
            ]).catch(() => ({
                stdout: "",
                stderr: "",
            })),
            this.#git(repoPath, [
                "-c",
                "core.quotepath=false",
                "diff",
                "--numstat",
                "-z",
                ...diffTargetArgs,
            ]).catch(() => ({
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
            const status = isUntracked ? "added" : parseStatusChar(x !== " " ? x : y);

            if (isUntracked) {
                const absPath = join(repoPath, filePath);
                let additions = 0;
                let patch = `diff --git a/${filePath} b/${filePath}\nnew file mode 100644`;
                try {
                    // Use lstat so symlinks are never dereferenced outside the workspace
                    const info = await lstat(absPath);
                    if (
                        !info.isSymbolicLink() &&
                        info.isFile() &&
                        info.size <= MAX_UNTRACKED_PATCH_BYTES
                    ) {
                        const content = await readFile(absPath, "utf8");
                        const formatted = formatUntrackedPatch(filePath, content);
                        additions = formatted.additions;
                        patch = formatted.patch;
                    }
                } catch {
                    // Best-effort patch for unreadable/directory untracked entries.
                }
                files.push({
                    path: filePath,
                    status,
                    additions,
                    deletions: 0,
                    patch,
                });
                continue;
            }

            const counts = statByPath.get(filePath);
            files.push({
                path: filePath,
                status,
                additions: counts?.additions ?? 0,
                deletions: counts?.deletions ?? 0,
                patch: patchByPath.get(filePath) ?? "",
            });
        }

        return files;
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
