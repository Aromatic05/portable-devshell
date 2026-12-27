import type { PermissionRule } from "../Permissions.js";
import type {
    BotAdapterDescriptor,
    BotStatusEntry,
    ChannelAdapterStatus,
    SessionChannelBinding,
    TriggerRecord,
} from "../domain/Automation.js";
import type { DiffCommentRecord, DiffFileRecord } from "../domain/Collaboration.js";
import type {
    DriverStatusEntry,
    FavoriteModelRef,
    SlashCommandDescriptor,
} from "../domain/Driver.js";
import type { ApprovalRecord, UserQuestionRecord } from "../domain/Interaction.js";
import type { GlobalSettings } from "../domain/Settings.js";
import type { StepItem, TurnRecord } from "../domain/Transcript.js";
import type {
    ProjectRecord,
    SessionRecord,
    ThreadPendingHandoff,
    ThreadPlanStep,
    ThreadRecord,
    ThreadToolSurfaceStats,
} from "../domain/Workspace.js";

export interface InstanceStatusEntry {
    name: string;
    ready: boolean;
    kind?: string;
    homeDirectory?: string;
    remoteAllowed?: boolean;
}

export interface DirectoryEntry {
    name: string;
    path: string;
    kind: "directory" | "file";
}

export interface DirectoryBrowseResponse {
    instance: string;
    path: string;
    parentPath?: string;
    homePath?: string;
    entries: DirectoryEntry[];
    exists: boolean;
}

export interface VcsBranchInfo {
    name: string;
    current: boolean;
    remote?: boolean;
    worktreePath?: string;
}

export interface VcsStatusResponse {
    isGitRepo: boolean;
    currentBranch?: string;
    branches: VcsBranchInfo[];
    worktrees?: Array<{ path: string; branch?: string; head?: string }>;
    readonly ahead?: number;
    readonly behind?: number;
}

export interface ListeningPortEntry {
    readonly port: number;
    readonly pid?: number;
    readonly command?: string;
    readonly url: string;
}

export type ThreadBackgroundKind =
    | "subagent"
    | "task"
    | "wait"
    | "schedule"
    | "workflow"
    | "port"
    | "terminal"
    | "approval"
    | "question"
    | "queue";

export type ThreadBackgroundStatus = "running" | "waiting" | "queued" | "done" | "failed";

export interface ThreadBackgroundItem {
    readonly id: string;
    readonly kind: ThreadBackgroundKind;
    readonly status: ThreadBackgroundStatus;
    readonly label: string;
    readonly detail?: string;
    readonly startedAt?: string;
    readonly conversationId?: string;
    readonly threadId?: string;
    readonly url?: string;
}

export interface ThreadActivitySnapshot {
    readonly subagents: readonly ThreadBackgroundItem[];
    readonly backgroundTasks: readonly ThreadBackgroundItem[];
    readonly ports: readonly ListeningPortEntry[];
    readonly totalToolCalls: number;
}

export interface VcsMutationResult {
    readonly ok: boolean;
    readonly summary: string;
    readonly commitHash?: string;
    readonly prUrl?: string;
}

export interface ShellSnapshot {
    eventLogId: string;
    seq: number;
    projects: ProjectRecord[];
    sessions: SessionRecord[];
    threads: ThreadRecord[];
    pendingApprovals: ApprovalRecord[];
    readonly pendingQuestions?: readonly UserQuestionRecord[];
    drivers: DriverStatusEntry[];
    instances: InstanceStatusEntry[];
    channels: ChannelAdapterStatus[];
    controlConnected: boolean;
    readonly favoriteModels?: readonly FavoriteModelRef[];
    readonly skills?: readonly SlashCommandDescriptor[];
    readonly globalSettings?: GlobalSettings;
    readonly bots?: readonly BotStatusEntry[];
    readonly botAdapters?: readonly BotAdapterDescriptor[];
    readonly triggers?: readonly TriggerRecord[];
    readonly channelBindings?: readonly SessionChannelBinding[];
}

export interface ThreadDetailSnapshot {
    eventLogId: string;
    seq: number;
    thread: ThreadRecord;
    turns: TurnRecord[];
    items: StepItem[];
    children: ThreadRecord[];
    pendingApprovals: ApprovalRecord[];
    readonly pendingQuestions?: readonly UserQuestionRecord[];
    diff: DiffFileRecord[];
    diffComments: DiffCommentRecord[];
    readonly queuedTurns?: readonly TurnRecord[];
    readonly permissionRules?: readonly PermissionRule[];
    readonly availableCommands?: readonly SlashCommandDescriptor[];
    readonly toolSurfaceStats?: ThreadToolSurfaceStats;
    readonly triggers?: readonly TriggerRecord[];
    readonly channelBindings?: readonly SessionChannelBinding[];
    readonly planSteps?: readonly ThreadPlanStep[];
    readonly hasMoreItems?: boolean;
    readonly oldestItemSeq?: number;
    readonly preparedCompactionReady?: boolean;
    readonly pendingHandoff?: ThreadPendingHandoff;
}
