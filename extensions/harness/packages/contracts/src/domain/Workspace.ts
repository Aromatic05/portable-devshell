import type { ApprovalProfile, CapabilityBoundary, PermissionRule } from "../Permissions.js";
import type { BotPersona } from "./Automation.js";
import type {
    DriverKind,
    ExecutionMode,
    HandoffReason,
    McpToolExposureMode,
    ReasoningEffort,
    RunState,
    TargetSpec,
    ThreadLifecycle,
    ThreadOrigin,
    WorktreeSubmodulesMode,
} from "./Primitives.js";

export interface ThreadPendingHandoff {
    readonly reason: HandoffReason;
    readonly fromDriverInstanceId: string;
    readonly fromDriverKind: DriverKind;
    readonly fromModel?: string;
    readonly sourceSeq: number;
    readonly createdAt: string;
}

export interface HandoffNoticeMeta {
    readonly reason: HandoffReason;
    readonly fromDriverInstanceId: string;
    readonly fromDriverKind: DriverKind;
    readonly fromModel?: string;
    readonly toDriverInstanceId: string;
    readonly toDriverKind: DriverKind;
    readonly toModel?: string;
    readonly sourceSeq: number;
}

export interface ProjectScriptRecord {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly description?: string;
    readonly runOnWorktreeCreate?: boolean;
    readonly runOnSettle?: boolean;
    readonly stopOnSettle?: boolean;
    readonly previewUrl?: string;
}

export interface ProjectAttachedEnvironment {
    readonly instance: string;
    readonly workspace?: string;
    readonly label?: string;
}

export interface ProjectRecord {
    id: string;
    name: string;
    target: TargetSpec;
    defaultDriverInstanceId?: string;
    gitWorktreeDefault?: boolean;
    instructions?: string;
    readonly isScratch?: boolean;
    readonly defaultModel?: string;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    readonly worktreeBaseRef?: string;
    readonly worktreeSubmodules?: WorktreeSubmodulesMode;
    readonly worktreeSparsePatternsPath?: string;
    readonly worktreeRetentionLimit?: number;
    readonly textGenDriverInstanceId?: string;
    readonly textGenModel?: string;
    readonly approvalRules?: readonly PermissionRule[];
    readonly scripts?: readonly ProjectScriptRecord[];
    createdAt: string;
    updatedAt: string;
}

export interface SessionRecord {
    sid: string;
    projectId: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    archived?: boolean;
}

export interface ThreadPlanStep {
    readonly id: string;
    readonly title: string;
    readonly status: "pending" | "in_progress" | "done" | "blocked";
    readonly detail?: string;
}

export interface ThreadToolSurfaceStats {
    readonly directCount: number;
    readonly searchableCount: number;
    readonly exposureMode: McpToolExposureMode;
    readonly devshellEnabled: boolean;
}

export interface ThreadRecord {
    id: string;
    sid: string;
    projectId: string;
    path: string;
    parentThreadId?: string;
    parentPath?: string;
    origin: ThreadOrigin;
    lifecycle: ThreadLifecycle;
    runState: RunState;
    driverInstanceId: string;
    driverKind: DriverKind;
    model?: string;
    executionMode: ExecutionMode;
    target: TargetSpec;
    title: string;
    externalSessionId?: string;
    lastTurnId?: string;
    pendingApprovalCount: number;
    lastActivity?: string;
    readonly pinned?: boolean;
    readonly unread?: boolean;
    readonly isSideChat?: boolean;
    readonly forkedFromThreadId?: string;
    readonly forkedFromTurnId?: string;
    readonly groupId?: string;
    readonly groupName?: string;
    readonly snoozedUntil?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    readonly capabilityBoundary?: CapabilityBoundary;
    readonly contextWindow?: number;
    readonly totalTokens?: number;
    readonly latestInputTokens?: number;
    readonly latestCachedTokens?: number;
    readonly latestOutputTokens?: number;
    readonly promptCacheExpiresAt?: string;
    readonly usageLimitResetAt?: string;
    readonly usageLimitAutoResume?: boolean;
    readonly restartNote?: string;
    readonly linkedPrUrl?: string;
    readonly suggestedPrompt?: string;
    readonly compactionSummary?: string;
    readonly compactedUpToSeq?: number;
    readonly pendingHandoff?: ThreadPendingHandoff;
    readonly isBot?: boolean;
    readonly botPersona?: BotPersona;
    readonly planSteps?: readonly ThreadPlanStep[];
    createdAt: string;
    updatedAt: string;
}

export interface ThreadSearchHit extends ThreadRecord {
    readonly matchExcerpt?: string;
    readonly matchSource?: "title" | "path" | "message";
}
