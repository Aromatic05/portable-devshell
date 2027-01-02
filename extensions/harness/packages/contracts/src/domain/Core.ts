import type {
    ApprovalProfile,
    AttachmentRef,
    DriverKind,
    ExecutionMode,
    JsonObject,
    JsonValue,
    PlanStep,
    ReasoningEffort,
    TokenUsage,
    TurnTiming,
} from "./Primitives.js";
import type {
    BotLongMessageMode,
    BotPlatform,
    BotPrincipalRole,
    BotToolProfile,
    CapabilityBoundary,
    ChannelChatType,
} from "./Domains.js";

export interface ProjectDefaults {
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly executionMode?: ExecutionMode;
    readonly approvalProfile?: ApprovalProfile;
    readonly reasoningEffort?: ReasoningEffort;
    readonly textGenDriverInstanceId?: string;
    readonly textGenModel?: string;
}

export interface ProjectWorktreePolicy {
    readonly enabledByDefault?: boolean;
    readonly baseRef?: string;
    readonly submodules?: "recursive" | "top-level" | "none";
    readonly sparsePatternsPath?: string;
    readonly retentionLimit?: number;
}

export interface AttachedEnvironment {
    readonly instance: string;
    readonly workspace?: string;
    readonly label?: string;
}

export interface ProjectScript {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly trigger?: "manual" | "setup" | "archive";
}

export interface Project {
    readonly id: string;
    readonly name: string;
    readonly instance: string;
    readonly path: string;
    readonly isScratch?: boolean;
    readonly instructions?: string;
    readonly defaults?: ProjectDefaults;
    readonly worktreePolicy?: ProjectWorktreePolicy;
    readonly attachedEnvironments?: readonly AttachedEnvironment[];
    readonly scripts?: readonly ProjectScript[];
    readonly createdAt: string;
    readonly updatedAt: string;
}

export type SessionLifecycle = "alive" | "settled" | "archived";

export interface PendingDriverSwitch {
    readonly targetDriverInstanceId: string;
    readonly targetModel?: string;
    readonly requestedAt: string;
}

export interface SessionForkOrigin {
    readonly sessionId: string;
    readonly threadId: string;
    readonly seq?: number;
}

export interface Session {
    readonly id: string;
    readonly projectId: string;
    readonly activeThreadId?: string;
    readonly memoryScopeId?: string;
    readonly profileId?: string;
    readonly title: string;
    readonly titleLocked?: boolean;
    readonly lifecycle: SessionLifecycle;
    readonly pendingSwitch?: PendingDriverSwitch;
    readonly forkedFrom?: SessionForkOrigin;
    readonly revision: number;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export type ThreadRole = "main" | "sidechat" | "subagent" | "automation";

export type ThreadStatus = "idle" | "running" | "waiting" | "frozen" | "failed" | "terminated";

export type ThreadBacking =
    | {
          readonly kind: "owned";
          readonly executionMode: ExecutionMode;
          readonly approvalProfile?: ApprovalProfile;
          readonly externalSessionId?: string;
      }
    | {
          readonly kind: "projected";
          readonly hostThreadId: string;
          readonly externalId?: string;
          readonly capabilities: {
              readonly canInteract: boolean;
              readonly canInterrupt: boolean;
          };
      };

export type ContextHandoffReason =
    "driver_switch" | "fork" | "sidechat" | "cache_expired" | "overflow" | "compact";

export interface ContextHandoff {
    readonly reason: ContextHandoffReason;
    readonly fromSessionId: string;
    readonly fromThreadId: string;
    readonly fromSeq: number;
    readonly summary: string;
    readonly createdAt: string;
}

export interface ThreadWorkspaceOverride {
    readonly path: string;
    readonly branch?: string;
    readonly ownedByHarness?: boolean;
}

export interface ThreadContextState {
    readonly window?: number;
    readonly inputTokens: number;
    readonly cachedTokens?: number;
    readonly cacheExpiresAt?: string;
}

export interface ThreadSpawnedBy {
    readonly turnId: string;
    readonly callId?: string;
}

export interface Thread {
    readonly id: string;
    readonly sessionId: string;
    readonly parentThreadId?: string;
    readonly segment: string;
    readonly displayName?: string;
    readonly agentType?: string;
    readonly spawnedBy?: ThreadSpawnedBy;

    readonly role: ThreadRole;
    readonly status: ThreadStatus;
    readonly backing: ThreadBacking;
    readonly handoff?: ContextHandoff;
    readonly handoffPending?: boolean;

    readonly driverInstanceId: string;
    readonly driverKind: DriverKind;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;

    readonly workspaceOverride?: ThreadWorkspaceOverride;
    readonly boundary?: CapabilityBoundary;
    readonly context?: ThreadContextState;
    readonly planSteps?: readonly PlanStep[];
    readonly suggestedPrompt?: string;
    readonly activeTool?: string;
    readonly usageLimitAutoResume?: boolean;
    readonly usageLimitResetAt?: string;
    readonly restartNote?: string;

    readonly activeSince?: string;
    readonly elapsedMs: number;

    readonly revision: number;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export type TurnState = "queued" | "running" | "completed" | "failed" | "aborted";

export type TurnOriginKind = "bot" | "host" | "trigger" | "subagent";

export interface TurnOrigin {
    readonly kind: TurnOriginKind;
    readonly platform?: BotPlatform;
    readonly botId?: string;
    readonly bindingId?: string;
    readonly bindingVersion?: number;
    readonly chatType?: ChannelChatType;
    readonly externalChatId?: string;
    readonly topicId?: string;
    readonly senderId?: string;
    readonly messageId?: string;
    readonly messageIds?: readonly string[];
    readonly memoryScopeId?: string;
    readonly senderRole?: BotPrincipalRole;
    readonly toolProfile?: BotToolProfile;
    readonly effectiveBoundary?: CapabilityBoundary;
    readonly effectiveApprovalProfile?: ApprovalProfile;
    readonly canCrossChannelSend?: boolean;
    readonly longMessageMode?: BotLongMessageMode;
    readonly triggerId?: string;
    readonly parentTurnId?: string;
    readonly silentWhenOk?: boolean;
    readonly capturedAt: string;
}

export interface Turn {
    readonly id: string;
    readonly threadId: string;
    readonly state: TurnState;
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly origin?: TurnOrigin;
    readonly checkpointRef?: string;
    readonly usage?: TokenUsage;
    readonly timing?: TurnTiming;
    readonly error?: string;
    readonly createdAt: string;
    readonly startedAt?: string;
    readonly completedAt?: string;
}

export interface StepItemBase {
    readonly id: string;
    readonly threadId: string;
    readonly turnId?: string;
    readonly seq: number;
    readonly createdAt: string;
}

export interface UserMessageItem extends StepItemBase {
    readonly kind: "user_message";
    readonly text: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly steer?: boolean;
}

export interface AssistantMessageItem extends StepItemBase {
    readonly kind: "assistant_message";
    readonly text: string;
    readonly segmentIndex?: number;
}

export interface ReasoningItem extends StepItemBase {
    readonly kind: "reasoning";
    readonly text: string;
}

export interface ToolCallItem extends StepItemBase {
    readonly kind: "tool_call";
    readonly callId: string;
    readonly toolName: string;
    readonly input?: JsonValue;
    readonly status: "running" | "completed" | "failed" | "cancelled";
    readonly durationMs?: number;
}

export interface ToolResultItem extends StepItemBase {
    readonly kind: "tool_result";
    readonly callId: string;
    readonly toolName: string;
    readonly output?: string;
    readonly structured?: JsonValue;
    readonly isError?: boolean;
    readonly truncated?: boolean;
    readonly artifactPath?: string;
}

export interface PlanUpdateItem extends StepItemBase {
    readonly kind: "plan_update";
    readonly steps: readonly PlanStep[];
}

export interface CompactionItem extends StepItemBase {
    readonly kind: "compaction";
    readonly summary: string;
    readonly tokensBefore?: number;
    readonly tokensAfter?: number;
}

export interface HandoffItem extends StepItemBase {
    readonly kind: "handoff";
    readonly handoff: ContextHandoff;
}

export interface UiRenderItem extends StepItemBase {
    readonly kind: "ui_render";
    readonly title?: string;
    readonly spec: JsonObject;
}

export interface DiffSummaryItem extends StepItemBase {
    readonly kind: "diff_summary";
    readonly files: readonly {
        readonly path: string;
        readonly additions: number;
        readonly deletions: number;
        readonly status?: "added" | "modified" | "deleted" | "renamed";
    }[];
}

export interface StatusNoteItem extends StepItemBase {
    readonly kind: "status_note";
    readonly text: string;
    readonly level?: "info" | "warning";
}

export interface ErrorItem extends StepItemBase {
    readonly kind: "error";
    readonly code?: string;
    readonly message: string;
}

export type StepItem =
    | UserMessageItem
    | AssistantMessageItem
    | ReasoningItem
    | ToolCallItem
    | ToolResultItem
    | PlanUpdateItem
    | CompactionItem
    | HandoffItem
    | UiRenderItem
    | DiffSummaryItem
    | StatusNoteItem
    | ErrorItem;

export type InteractionKind = "approval" | "question";
export type InteractionStatus = "pending" | "resolved" | "cancelled";

export interface QuestionOption {
    readonly label: string;
    readonly value?: string;
    readonly description?: string;
}

export interface QuestionPrompt {
    readonly id: string;
    readonly header?: string;
    readonly question: string;
    readonly options?: readonly QuestionOption[];
    readonly multiSelect?: boolean;
    readonly allowFreeText?: boolean;
}

export interface Interaction {
    readonly id: string;
    readonly threadId: string;
    readonly turnId?: string;
    readonly kind: InteractionKind;
    readonly status: InteractionStatus;
    readonly toolName?: string;
    readonly toolInput?: JsonValue;
    readonly title?: string;
    readonly description?: string;
    readonly questions?: readonly QuestionPrompt[];
    readonly resolution?: {
        readonly decision?: "allow" | "deny" | "allow_session" | "allow_project";
        readonly answers?: Record<string, string | readonly string[]>;
        readonly text?: string;
        readonly attachments?: readonly AttachmentRef[];
        readonly resolvedAt: string;
    };
    readonly createdAt: string;
    readonly updatedAt: string;
}
