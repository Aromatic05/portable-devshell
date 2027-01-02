import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";

import {
    ControlOfflineError,
    type DevShellPool,
    type TerminalTransport,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    DirectoryBrowseResponse,
    GitDiffFile,
    ListeningPortEntry,
    Project,
    WorktreeInfo,
} from "@portable-devshell/harness-contracts";

import type { ChangeBus, Store } from "../../base/index.js";
import {
    createWorkspaceCheckpoint,
    diffWorkspaceCheckpoints,
    listWorkspaceCheckpoints,
    pruneWorkspaceCheckpoints,
    restoreWorkspaceCheckpoint,
} from "./Checkpoint.js";
import {
    ensureDir,
    listHostDirs,
    listWorkspaceFiles,
    readWorkspaceFile,
    searchWorkspaceFiles,
    writeWorkspaceFile,
} from "./Files.js";
import {
    applyGitPatch,
    cloneGitRepo,
    commitGit,
    createPullRequest,
    discardGitChanges,
    getFailedCheckLogs,
    getGitDiff,
    getGitStatus,
    getPullRequestStatus,
    hasGitUpstream,
    initGitRepo,
    listGitBranches,
    pushGit,
    runGitConflictAction,
    stageGitFiles,
    switchGitBranch,
    unstageGitFiles,
} from "./Git.js";
import {
    execWorkspaceScript,
    listTrustedHooks,
    revokeTrustedHook,
    trustHookCommand,
} from "./Hooks.js";
import { PortDiscoveryCache, type ListPortsOptions } from "./Ports.js";
import { WorkspaceTaskManager } from "./Tasks.js";
import type {
    ExecScriptResult,
    GitDiffOptions,
    GitDiscardResult,
    GitSwitchBranchInput,
    GitSwitchBranchResult,
    ListDirsInput,
    RemoveWorktreeOptions,
    RemoveWorktreeResult,
    ResolvedAttachedEnvironment,
    ScratchProjectWorkspace,
    WorkspaceCallOptions,
    WorkspaceTarget,
} from "./Types.js";
import { WorktreeManager } from "./Worktree.js";

export interface WorkspaceDomainOptions {
    readonly store: Store;
    readonly pool: DevShellPool;
    readonly bus?: ChangeBus;
    readonly scratchRootDir?: string;
}

export class WorkspaceDomain {
    readonly store: Store;
    readonly pool: DevShellPool;
    readonly bus?: ChangeBus;
    readonly worktrees: WorktreeManager;
    readonly #scratchRootDir: string;
    readonly #ports = new PortDiscoveryCache();
    readonly tasks = new WorkspaceTaskManager();

    constructor(options: WorkspaceDomainOptions) {
        this.store = options.store;
        this.pool = options.pool;
        this.bus = options.bus;
        this.worktrees = new WorktreeManager(options.store, options.pool, options.bus);
        this.#scratchRootDir =
            options.scratchRootDir ?? join(homedir(), ".devshell-harness", "scratch");
    }

    // Files & Host Discovery
    listDirs = (
        input: ListDirsInput = {},
        opts?: WorkspaceCallOptions,
    ): Promise<DirectoryBrowseResponse> => listHostDirs(this.pool, input, opts);
    listPorts = (
        target?: WorkspaceTarget,
        opts?: ListPortsOptions,
    ): Promise<readonly ListeningPortEntry[]> => this.#ports.listPorts(this.pool, target, opts);
    listFiles = (
        t: WorkspaceTarget,
        relPath?: string,
        opts?: Parameters<typeof listWorkspaceFiles>[3],
    ) => listWorkspaceFiles(this.pool, t, relPath, opts);
    readFile = (
        t: WorkspaceTarget,
        filePath: string,
        opts?: Parameters<typeof readWorkspaceFile>[3],
    ) => readWorkspaceFile(this.pool, t, filePath, opts);
    writeFile = (
        t: WorkspaceTarget,
        filePath: string,
        content: string,
        opts?: Parameters<typeof writeWorkspaceFile>[4],
    ) => writeWorkspaceFile(this.pool, t, filePath, content, opts);
    searchFiles = (
        t: WorkspaceTarget,
        query: string,
        opts?: Parameters<typeof searchWorkspaceFiles>[3],
    ) => searchWorkspaceFiles(this.pool, t, query, opts);

    // Git & PRs
    gitStatus = (t: WorkspaceTarget, opts?: WorkspaceCallOptions) =>
        getGitStatus(this.pool, t, opts);
    gitDiff = async (
        target: WorkspaceTarget,
        opts?: GitDiffOptions,
    ): Promise<readonly GitDiffFile[]> => (await getGitDiff(this.pool, target, opts)).files;
    gitSwitchBranch = (
        target: WorkspaceTarget,
        input: GitSwitchBranchInput,
        opts?: WorkspaceCallOptions,
    ): Promise<GitSwitchBranchResult> => switchGitBranch(this.pool, target, input, opts);
    gitDiscard = (
        target: WorkspaceTarget,
        paths: readonly string[],
        opts?: WorkspaceCallOptions,
    ): Promise<GitDiscardResult> => discardGitChanges(this.pool, target, paths, opts);
    gitStage = (t: WorkspaceTarget, paths?: readonly string[], opts?: WorkspaceCallOptions) =>
        stageGitFiles(this.pool, t, paths, opts);
    gitUnstage = (t: WorkspaceTarget, paths?: readonly string[], opts?: WorkspaceCallOptions) =>
        unstageGitFiles(this.pool, t, paths, opts);
    gitStageHunk = (
        t: WorkspaceTarget,
        patch: string,
        opts?: WorkspaceCallOptions & { readonly unstage?: boolean },
    ) => applyGitPatch(this.pool, t, patch, { ...opts, cached: true, reverse: opts?.unstage });
    gitDiscardHunk = (t: WorkspaceTarget, patch: string, opts?: WorkspaceCallOptions) =>
        applyGitPatch(this.pool, t, patch, { ...opts, cached: false, reverse: true });
    gitConflictAction = (
        t: WorkspaceTarget,
        action: "continue" | "abort",
        opts?: WorkspaceCallOptions,
    ) => runGitConflictAction(this.pool, t, action, opts);
    gitHasUpstream = (t: WorkspaceTarget, opts?: WorkspaceCallOptions) =>
        hasGitUpstream(this.pool, t, opts);
    gitCommit = (t: WorkspaceTarget, msg: string, opts?: Parameters<typeof commitGit>[3]) =>
        commitGit(this.pool, t, msg, opts);
    gitPush = (t: WorkspaceTarget, opts?: Parameters<typeof pushGit>[2]) =>
        pushGit(this.pool, t, opts);
    gitBranches = (t: WorkspaceTarget, opts?: WorkspaceCallOptions) =>
        listGitBranches(this.pool, t, opts);
    initGit = (t: WorkspaceTarget, opts?: Parameters<typeof initGitRepo>[2]) =>
        initGitRepo(this.pool, t, opts);
    cloneGit = (
        t: WorkspaceTarget,
        repoUrl: string,
        destPath: string,
        opts?: Parameters<typeof cloneGitRepo>[4],
    ) => cloneGitRepo(this.pool, t, repoUrl, destPath, opts);
    createPr = (t: WorkspaceTarget, input: Parameters<typeof createPullRequest>[2]) =>
        createPullRequest(this.pool, t, input);
    getPrStatus = (t: WorkspaceTarget, prRef?: string | number, opts?: WorkspaceCallOptions) =>
        getPullRequestStatus(this.pool, t, prRef, opts);
    getFailedCheckLogs = (
        t: WorkspaceTarget,
        input?: Parameters<typeof getFailedCheckLogs>[2],
        opts?: WorkspaceCallOptions,
    ) => getFailedCheckLogs(this.pool, t, input, opts);

    // Worktrees
    createWorktree = (input: Parameters<WorktreeManager["createWorktree"]>[0]) =>
        this.worktrees.createWorktree(input);
    listWorktrees = (filter?: Parameters<WorktreeManager["listWorktrees"]>[0]): WorktreeInfo[] =>
        this.worktrees.listWorktrees(filter);
    removeWorktree = (idOrPath: string, opts?: RemoveWorktreeOptions) =>
        this.worktrees.removeWorktree(idOrPath, opts);
    renameWorktreeBranch = (idOrPath: string, label: string, opts?: WorkspaceCallOptions) =>
        this.worktrees.renameWorktreeBranch(idOrPath, label, opts);
    scanCleanableWorktrees = (
        filter?: { readonly projectId?: string },
        opts?: WorkspaceCallOptions,
    ) => this.worktrees.scanCleanableWorktrees(filter, opts);
    pruneCleanableWorktrees = (
        input?: { readonly worktreeIds?: readonly string[]; readonly projectId?: string },
        opts?: WorkspaceCallOptions,
    ) => this.worktrees.pruneCleanableWorktrees(input, opts);

    // Checkpoints
    createCheckpoint = (
        t: WorkspaceTarget,
        opts?: Parameters<typeof createWorkspaceCheckpoint>[2],
    ) => createWorkspaceCheckpoint(this.pool, t, opts);
    listCheckpoints = (t: WorkspaceTarget, opts?: Parameters<typeof listWorkspaceCheckpoints>[2]) =>
        listWorkspaceCheckpoints(this.pool, t, opts);
    restoreCheckpoint = (t: WorkspaceTarget, ref: string, opts?: WorkspaceCallOptions) =>
        restoreWorkspaceCheckpoint(this.pool, t, ref, opts);
    pruneCheckpoints = (
        t: WorkspaceTarget,
        opts?: Parameters<typeof pruneWorkspaceCheckpoints>[2],
    ) => pruneWorkspaceCheckpoints(this.pool, t, opts);
    diffCheckpoints = (
        t: WorkspaceTarget,
        fromRef: string,
        toRef?: string,
        opts?: WorkspaceCallOptions & { readonly ignoreWhitespace?: boolean },
    ) => diffWorkspaceCheckpoints(this.pool, t, fromRef, toRef, opts);

    // Hook trust, scripts & edge terminal
    trustHook = (projectPath: string, hookName: string, command: string) =>
        trustHookCommand(this.store, projectPath, hookName, command);
    revokeTrustedHook = (digest: string) => revokeTrustedHook(this.store, digest);
    listTrustedHooks = () => listTrustedHooks(this.store);
    execScript = (
        target: WorkspaceTarget,
        command: string,
        opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<ExecScriptResult> => execWorkspaceScript(this.pool, target, command, opts);
    openTerminalTransport = (instance: string, signal?: AbortSignal): Promise<TerminalTransport> =>
        this.pool.openTerminalTransport(instance, signal);
    dispose = (): void => {
        this.tasks.dispose();
    };

    async createScratchWorkspace(
        input: WorkspaceCallOptions & {
            name?: string;
            instance?: string;
            baseDir?: string;
            initGit?: boolean;
            defaultBranch?: string;
        } = {},
    ): Promise<ScratchProjectWorkspace> {
        const instance = input.instance?.trim() || "local";
        const slug =
            (input.name ?? `scratch-${randomUUID().slice(0, 8)}`)
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9._-]+/gu, "-")
                .replace(/^-+|-+$/gu, "") || `scratch-${randomUUID().slice(0, 8)}`;
        const isLocal = this.pool.isLocalInstance(instance);

        let workspacePath: string;
        let existingCwd: string | undefined;
        if (isLocal) {
            workspacePath = resolve(input.baseDir ?? this.#scratchRootDir, slug);
        } else {
            const instances = await this.pool.listInstances(input.signal);
            const remoteHome = instances.find((i) => i.name === instance)?.homeDirectory ?? "/tmp";
            const remoteBase =
                input.baseDir?.trim() || posix.join(remoteHome, ".devshell-harness", "scratch");
            workspacePath = posix.join(remoteBase, slug);
            existingCwd = remoteHome;
        }

        const target: WorkspaceTarget = { instance, path: workspacePath, env: input.env };
        await ensureDir(this.pool, target, workspacePath, {
            env: input.env,
            signal: input.signal,
            existingCwd,
        });

        let gitInitialized = false;
        if (input.initGit) {
            await this.initGit(target, {
                defaultBranch: input.defaultBranch,
                env: input.env,
                signal: input.signal,
            });
            gitInitialized = true;
        }
        return {
            name: input.name?.trim() || slug,
            instance,
            path: workspacePath,
            isScratch: true,
            gitInitialized,
        };
    }

    async resolveAttachedEnvironments(
        project: Pick<Project, "instance" | "path" | "attachedEnvironments">,
        signal?: AbortSignal,
    ): Promise<ResolvedAttachedEnvironment[]> {
        let controlInstances: Awaited<ReturnType<DevShellPool["listInstances"]>> | undefined;
        let controlError: string | undefined;
        try {
            controlInstances = await this.pool.listInstances(signal);
        } catch (error) {
            controlError =
                error instanceof ControlOfflineError
                    ? error.message
                    : error instanceof Error
                      ? error.message
                      : String(error);
        }
        const byName = new Map(
            (controlInstances ?? []).map((entry) => [entry.name, entry] as const),
        );

        const resolveOne = (
            instance: string,
            requestedWorkspace: string | undefined,
            isPrimary: boolean,
            label?: string,
        ): ResolvedAttachedEnvironment => {
            const matched = byName.get(instance);
            if (matched) {
                const resolvedWorkspace = requestedWorkspace || matched.homeDirectory;
                return {
                    instance,
                    ...(label ? { label } : {}),
                    ...(requestedWorkspace ? { requestedWorkspace } : {}),
                    ...(resolvedWorkspace ? { resolvedWorkspace } : {}),
                    isPrimary,
                    available: matched.enabled,
                    ready: matched.ready,
                    ...(matched.provider ? { provider: matched.provider } : {}),
                };
            }
            if (this.pool.isLocalInstance(instance)) {
                return {
                    instance,
                    ...(label ? { label } : {}),
                    ...(requestedWorkspace
                        ? { requestedWorkspace, resolvedWorkspace: requestedWorkspace }
                        : {}),
                    isPrimary,
                    available: true,
                    ready: true,
                    provider: "local",
                };
            }
            return {
                instance,
                ...(label ? { label } : {}),
                ...(requestedWorkspace
                    ? { requestedWorkspace, resolvedWorkspace: requestedWorkspace }
                    : {}),
                isPrimary,
                available: false,
                ready: false,
                error: controlError ?? `Instance "${instance}" not found in DevShell Control.`,
            };
        };

        const seen = new Set([project.instance]);
        const resolved = [resolveOne(project.instance, project.path, true)];
        for (const attached of project.attachedEnvironments ?? []) {
            const name = attached.instance.trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            resolved.push(
                resolveOne(name, attached.workspace?.trim() || undefined, false, attached.label),
            );
        }
        return resolved;
    }

    async cleanupSessionWorktrees(
        sessionId: string,
        options: Pick<RemoveWorktreeOptions, "force" | "deleteBranch" | "signal" | "env"> = {},
    ): Promise<RemoveWorktreeResult[]> {
        const results: RemoveWorktreeResult[] = [];
        for (const wt of this.listWorktrees({ sessionId })) {
            results.push(
                await this.removeWorktree(wt.id, {
                    deleteBranch: true,
                    ...options,
                    callerSessionId: sessionId,
                    skipIfProtected: true,
                }),
            );
        }
        return results;
    }

    async cleanupProjectWorktrees(
        projectId: string,
        options: Pick<RemoveWorktreeOptions, "force" | "deleteBranch" | "signal" | "env"> = {},
    ): Promise<RemoveWorktreeResult[]> {
        const results: RemoveWorktreeResult[] = [];
        for (const wt of this.listWorktrees({ projectId })) {
            results.push(
                await this.removeWorktree(wt.id, {
                    force: true,
                    deleteBranch: true,
                    ...options,
                    skipIfProtected: true,
                }),
            );
        }
        return results;
    }
}
