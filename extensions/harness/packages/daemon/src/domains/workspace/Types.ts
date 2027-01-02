import type {
    AttachedEnvironment,
    CheckpointInfo,
    DirectoryBrowseEntry,
    DirectoryBrowseResponse,
    FailedCheckLogsResult,
    GitConflictOperation,
    GitDiffFile,
    GitStatusSnapshot,
    ListeningPortEntry,
    PrCheckItem,
    ProjectWorktreePolicy,
    WorkspaceFileEntry,
    WorktreeInfo,
} from "@portable-devshell/harness-contracts";

export interface WorkspaceTarget {
    readonly instance: string;
    readonly path: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly attachedEnvironments?: readonly AttachedEnvironment[];
}

export interface WorkspaceCallOptions {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface ReadFileResult {
    readonly path: string;
    readonly content: string;
    readonly size: number;
    readonly truncated?: boolean;
}

export interface FileSearchHit {
    readonly path: string;
    readonly line?: number;
    readonly text?: string;
    readonly kind: "filename" | "content";
}

export interface ListDirsInput {
    readonly instance?: string;
    readonly path?: string;
    readonly includeHidden?: boolean;
}

export interface GitDiffOptions extends WorkspaceCallOptions {
    readonly path?: string;
    readonly mode?: "working" | "staged" | "unstaged";
    readonly staged?: boolean;
    readonly baseRef?: string;
    readonly ignoreWhitespace?: boolean;
}

export interface GitDiffResult {
    readonly patch: string;
    readonly files: readonly GitDiffFile[];
}

export interface GitSwitchBranchInput {
    readonly branch: string;
    readonly create?: boolean;
    readonly baseRef?: string;
}

export interface GitSwitchBranchResult {
    readonly branch: string;
}

export interface GitDiscardResult {
    readonly discarded: readonly string[];
}

export interface ExecScriptResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
}

export interface GitCommitResult {
    readonly sha: string;
    readonly branch?: string;
    readonly summary: string;
}

export interface GitPushResult {
    readonly remote: string;
    readonly branch: string;
    readonly stdout: string;
    readonly stderr: string;
}

export interface GitBranchesResult {
    readonly current?: string;
    readonly local: readonly string[];
    readonly remote: readonly string[];
}

export interface CreateWorktreeInput extends WorkspaceCallOptions {
    readonly projectId: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly repoTarget: WorkspaceTarget;
    readonly branch?: string;
    readonly baseRef?: string;
    readonly path?: string;
    readonly policy?: ProjectWorktreePolicy;
    readonly ownedByHarness?: boolean;
    readonly runSetupHooks?: boolean;
}

export interface CreateWorktreeResult {
    readonly worktree: WorktreeInfo;
    readonly setupHooks: readonly LifecycleHookRunResult[];
}

export interface RemoveWorktreeOptions extends WorkspaceCallOptions {
    readonly repoTarget?: WorkspaceTarget;
    readonly callerSessionId?: string;
    readonly callerThreadId?: string;
    readonly force?: boolean;
    readonly deleteBranch?: boolean;
    readonly runTeardownHooks?: boolean;
    readonly skipIfProtected?: boolean;
}

export type WorktreeSkipReason =
    | "not_found"
    | "owned_by_external_harness"
    | "owned_by_other_session"
    | "owned_by_other_thread"
    | "in_use_by_active_thread";

export interface RemoveWorktreeResult {
    readonly removed: boolean;
    readonly worktreeId?: string;
    readonly path?: string;
    readonly skippedReason?: WorktreeSkipReason;
    readonly teardownHooks: readonly LifecycleHookRunResult[];
}

export type LifecycleHookPhase = "setup" | "teardown";

export interface RepoHarnessConfig {
    readonly sourceFile: string;
    readonly setup: readonly string[];
    readonly teardown: readonly string[];
    readonly scripts: readonly {
        readonly id: string;
        readonly name: string;
        readonly command: string;
        readonly runOnWorktreeCreate?: boolean;
        readonly runOnSettle?: boolean;
    }[];
    readonly worktreeSubmodules?: "recursive" | "top-level" | "none";
    readonly worktreeSparsePatternsPath?: string;
    readonly worktreeRetentionLimit?: number;
}

export interface LifecycleHookRunResult {
    readonly phase: LifecycleHookPhase;
    readonly command: string;
    readonly ok: boolean;
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly durationMs: number;
}

export interface TrustedHookRecord {
    readonly digest: string;
    readonly projectPath: string;
    readonly hookName: string;
    readonly command: string;
    readonly createdAt: string;
}

export interface ScratchProjectWorkspace {
    readonly name: string;
    readonly instance: string;
    readonly path: string;
    readonly isScratch: true;
    readonly gitInitialized: boolean;
}

export interface ResolvedAttachedEnvironment {
    readonly instance: string;
    readonly label?: string;
    readonly requestedWorkspace?: string;
    readonly resolvedWorkspace?: string;
    readonly isPrimary: boolean;
    readonly available: boolean;
    readonly ready: boolean;
    readonly provider?: "local" | "ssh" | "docker" | "podman" | "reverse";
    readonly error?: string;
}

export interface PrStatusResult {
    readonly number: number;
    readonly url: string;
    readonly title: string;
    readonly state: "open" | "merged" | "closed";
    readonly isDraft?: boolean;
    readonly mergeable?: string;
    readonly headBranch?: string;
    readonly baseBranch?: string;
    readonly reviewDecision?: string;
    readonly checks?: readonly PrCheckItem[];
}

export class WorktreeOwnershipError extends Error {
    readonly code = "workspace.worktreeProtected";
    readonly reason: WorktreeSkipReason;

    constructor(reason: WorktreeSkipReason, message: string) {
        super(message);
        this.name = "WorktreeOwnershipError";
        this.reason = reason;
    }
}

export type {
    AttachedEnvironment,
    CheckpointInfo,
    DirectoryBrowseEntry,
    DirectoryBrowseResponse,
    FailedCheckLogsResult,
    GitConflictOperation,
    GitDiffFile,
    GitStatusSnapshot,
    ListeningPortEntry,
    PrCheckItem,
    ProjectWorktreePolicy,
    WorkspaceFileEntry,
    WorktreeInfo,
};
