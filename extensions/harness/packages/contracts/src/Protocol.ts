import type {
    AgentEventKind,
    ApprovalDecision,
    ApprovalRecord,
    AttachmentRecord,
    AttachmentRef,
    BotAdapterDescriptor,
    BotConfigRecord,
    BotPersona,
    BotStatusEntry,
    ChannelAdapterStatus,
    ChannelReplyMode,
    DiffCommentRecord,
    DiffFileRecord,
    DriverInstanceConfig,
    DriverKind,
    DriverStatusEntry,
    EventMatcher,
    EventWaitMatchMode,
    ExecutionMode,
    FavoriteModelRef,
    GlobalSettings,
    GlobalSettingsPatch,
    HarnessEventMatch,
    InteractMode,
    JsonValue,
    MemoryScope,
    ProjectAttachedEnvironment,
    ProjectRecord,
    ProjectScriptRecord,
    ReasoningEffort,
    RunState,
    SessionChannelBinding,
    SessionRecord,
    SlashCommandDescriptor,
    StepItem,
    TargetSpec,
    ThreadLifecycle,
    ThreadOrigin,
    ThreadPendingHandoff,
    ThreadPlanStep,
    ThreadRecord,
    ThreadToolSurfaceStats,
    TriggerContextMode,
    TriggerRecord,
    TurnRecord,
    UserQuestionRecord,
    WorktreeSubmodulesMode,
} from "./Domain.js";
import type { ReplayCursor, StoredEventEnvelope } from "./Events.js";
import type { ApprovalProfile, CapabilityBoundary, PermissionRule } from "./Permissions.js";

export const HARNESS_PROTOCOL_VERSION = "1.0.0" as const;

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

export type HarnessCommand =
    | {
          type: "project.create";
          name: string;
          target: TargetSpec;
          defaultDriverInstanceId?: string;
          gitWorktreeDefault?: boolean;
          instructions?: string;
          defaultModel?: string;
          defaultExecutionMode?: ExecutionMode;
          defaultApprovalProfile?: ApprovalProfile;
          defaultReasoningEffort?: ReasoningEffort;
          allowedInstances?: readonly string[];
          attachedEnvironments?: readonly ProjectAttachedEnvironment[];
          worktreeBaseRef?: string;
          worktreeSubmodules?: WorktreeSubmodulesMode;
          worktreeSparsePatternsPath?: string;
          worktreeRetentionLimit?: number;
          textGenDriverInstanceId?: string;
          textGenModel?: string;
          approvalRules?: readonly PermissionRule[];
          scripts?: readonly ProjectScriptRecord[];
      }
    | {
          type: "project.update";
          projectId: string;
          name?: string;
          target?: TargetSpec;
          defaultDriverInstanceId?: string | null;
          gitWorktreeDefault?: boolean;
          instructions?: string | null;
          defaultModel?: string | null;
          defaultExecutionMode?: ExecutionMode | null;
          defaultApprovalProfile?: ApprovalProfile | null;
          defaultReasoningEffort?: ReasoningEffort | null;
          allowedInstances?: readonly string[] | null;
          attachedEnvironments?: readonly ProjectAttachedEnvironment[] | null;
          worktreeBaseRef?: string | null;
          worktreeSubmodules?: WorktreeSubmodulesMode | null;
          worktreeSparsePatternsPath?: string | null;
          worktreeRetentionLimit?: number | null;
          textGenDriverInstanceId?: string | null;
          textGenModel?: string | null;
          approvalRules?: readonly PermissionRule[] | null;
          scripts?: readonly ProjectScriptRecord[] | null;
      }
    | { type: "project.delete"; projectId: string }
    | { type: "project.open_scratch"; instance?: string }
    | { type: "project.init_git"; name: string; instance?: string; parentDir?: string }
    | {
          type: "project.clone_git";
          url: string;
          instance?: string;
          parentDir?: string;
          name?: string;
      }
    | {
          type: "thread.create";
          projectId: string;
          sid?: string;
          parentThreadId?: string;
          name?: string;
          title?: string;
          origin?: ThreadOrigin;
          driverInstanceId?: string;
          model?: string;
          executionMode?: ExecutionMode;
          reasoningEffort?: ReasoningEffort;
          approvalProfile?: ApprovalProfile;
          capabilityBoundary?: Partial<CapabilityBoundary>;
          target?: TargetSpec;
          worktree?: boolean;
          groupId?: string;
          groupName?: string;
          isSideChat?: boolean;
          isBot?: boolean;
          botPersona?: BotPersona;
      }
    | {
          type: "thread.update";
          threadId: string;
          title?: string;
          pinned?: boolean;
          unread?: boolean;
          archived?: boolean;
          settled?: boolean;
          snoozedUntil?: string | null;
          groupId?: string | null;
          groupName?: string | null;
          usageLimitAutoResume?: boolean;
          approvalProfile?: ApprovalProfile;
          executionMode?: ExecutionMode;
          reasoningEffort?: ReasoningEffort;
          capabilityBoundary?: Partial<CapabilityBoundary>;
          propagateToChildren?: boolean;
          isBot?: boolean;
          botPersona?: BotPersona | null;
      }
    | { type: "thread.delete"; threadId: string }
    | {
          type: "thread.send";
          threadId: string;
          message: string;
          mode?: InteractMode;
          executionMode?: ExecutionMode;
          driverInstanceId?: string;
          model?: string;
          reasoningEffort?: ReasoningEffort;
          approvalProfile?: ApprovalProfile;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
          idempotencyKey?: string;
      }
    | { type: "thread.cancel_queued_turn"; threadId: string; turnId: string }
    | { type: "thread.edit_queued_turn"; threadId: string; turnId: string; message: string }
    | { type: "thread.compact"; threadId: string }
    | { type: "thread.abort"; threadId: string }
    | { type: "thread.terminate"; threadId: string; reason?: string }
    | { type: "thread.rollback"; threadId: string; turnId: string; restoreFiles?: boolean }
    | {
          type: "thread.edit_and_resend";
          threadId: string;
          turnId: string;
          message: string;
          restoreFiles?: boolean;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
      }
    | { type: "thread.switch_driver"; threadId: string; driverInstanceId: string; model?: string }
    | {
          type: "thread.handoff";
          threadId: string;
          targetDriverInstanceId?: string;
          targetModel?: string;
          cancel?: boolean;
      }
    | { type: "thread.move_project"; threadId: string; projectId: string }
    | {
          type: "thread.fork";
          threadId: string;
          title?: string;
          fromTurnId?: string;
          sideChat?: boolean;
          worktree?: boolean;
          driverInstanceId?: string;
          model?: string;
          groupId?: string;
          groupName?: string;
      }
    | { type: "thread.settle"; threadId: string; unsettle?: boolean }
    | { type: "thread.regenerate_title"; threadId: string }
    | { type: "thread.clear"; threadId: string }
    | {
          type: "vcs.switch_branch";
          threadId: string;
          branch: string;
          create?: boolean;
          baseRef?: string;
      }
    | {
          type: "approval.resolve";
          approvalId: string;
          decision: ApprovalDecision;
          reason?: string;
          rulePattern?: string;
          ruleLabel?: string;
      }
    | {
          type: "question.answer";
          questionId: string;
          selectedOptionIds?: readonly string[];
          answer?: string;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
          cancelled?: boolean;
      }
    | {
          type: "memory.upsert";
          id?: string;
          scope: MemoryScope;
          projectId?: string;
          threadId?: string;
          key: string;
          title: string;
          content: string;
          tags?: readonly string[];
          sourceThreadPath?: string;
      }
    | { type: "memory.delete"; memoryId: string }
    | { type: "diff.refresh"; threadId: string }
    | {
          type: "diff.add_comment";
          threadId: string;
          filePath: string;
          line: number;
          body: string;
          sendToAgent?: boolean;
      }
    | { type: "diff.resolve_comment"; threadId: string; commentId: string; resolved: boolean }
    | { type: "diff.edit_comment"; threadId: string; commentId: string; body: string }
    | { type: "diff.delete_comment"; threadId: string; commentId: string }
    | { type: "driver.upsert"; config: DriverInstanceConfig }
    | { type: "driver.delete"; driverInstanceId: string }
    | { type: "driver.probe"; driverInstanceId?: string }
    | { type: "driver.refresh_usage"; driverInstanceId: string }
    | { type: "driver.refresh_models"; driverInstanceId: string }
    | { type: "favorites.toggle"; driverInstanceId: string; model: string }
    | {
          type: "permission.upsert_rule";
          rule: Omit<PermissionRule, "id" | "createdAt"> & { readonly id?: string };
      }
    | { type: "permission.delete_rule"; ruleId: string; projectId?: string; threadId?: string }
    | { type: "settings.update"; patch: GlobalSettingsPatch }
    | { type: "settings.reset" }
    | {
          type: "bot.upsert";
          bot: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string };
      }
    | { type: "bot.delete"; botId: string }
    | { type: "bot.set_enabled"; botId: string; enabled: boolean }
    | { type: "bot.test"; botId: string }
    | {
          type: "trigger.upsert";
          id?: string;
          threadId: string;
          label: string;
          enabled?: boolean;
          once?: boolean;
          match?: EventWaitMatchMode;
          matchers: readonly EventMatcher[];
          deliveryMode?: InteractMode;
          contextMode?: TriggerContextMode;
          prompt?: string;
          callbackId?: string;
          callbackSecret?: string;
      }
    | { type: "trigger.delete"; triggerId: string }
    | { type: "trigger.set_enabled"; triggerId: string; enabled: boolean }
    | { type: "trigger.fire"; triggerId: string; payload?: JsonValue }
    | {
          type: "channel_binding.upsert";
          id?: string;
          threadId: string;
          channelId: string;
          label?: string;
          targetChatId?: string;
          allowedChatIds?: readonly string[];
          inboundEnabled?: boolean;
          outboundEnabled?: boolean;
          replyMode?: ChannelReplyMode;
      }
    | { type: "channel_binding.delete"; bindingId: string };

export type WsClientKind = "web" | "tui" | "bot" | "cli";

export type WsClientMessage =
    | { type: "hello"; protocolVersion: string; clientKind?: WsClientKind; clientId?: string }
    | { type: "subscribe_shell"; cursor?: ReplayCursor }
    | { type: "subscribe_thread"; threadId: string; cursor?: ReplayCursor }
    | { type: "unsubscribe_thread"; threadId: string }
    | { type: "ping"; ts?: number }
    | { type: "command"; requestId: string; command: HarnessCommand };

export type WsServerMessage =
    | {
          type: "hello_ok";
          protocolVersion: string;
          serverVersion: string;
          eventLogId: string;
          latestSeq: number;
      }
    | { type: "shell_snapshot"; snapshot: ShellSnapshot }
    | { type: "thread_snapshot"; snapshot: ThreadDetailSnapshot }
    | { type: "event_delta"; events: StoredEventEnvelope[] }
    | { type: "command_ack"; requestId: string; result?: JsonValue }
    | {
          type: "command_error";
          requestId: string;
          code: string;
          message: string;
          detail?: JsonValue;
      }
    | { type: "pong"; ts?: number; serverTs: number };

export interface AgentSpawnInput {
    name: string;
    task: string;
    profile?: string;
    fork?: boolean;
    driver?: DriverKind;
    driverInstanceId?: string;
    model?: string;
    worktree?: boolean;
    executionMode?: ExecutionMode;
    approvalProfile?: ApprovalProfile;
    reasoningEffort?: ReasoningEffort;
}

export interface AgentSpawnResult {
    agent: string;
    threadId: string;
    self: string;
    status: RunState;
    driver: DriverKind;
}

export interface AgentPollEvent {
    seq: number;
    agent: string;
    threadId: string;
    kind: AgentEventKind;
    state: RunState;
    summary: string;
    timestamp: string;
}

export interface AgentPollAgentState {
    agent: string;
    threadId: string;
    lifecycle: ThreadLifecycle;
    runState: RunState;
    pendingApprovalCount: number;
}

export interface AgentPollResult {
    self: string;
    cursor: number;
    events: AgentPollEvent[];
    agents: AgentPollAgentState[];
}

export interface AgentInteractInput {
    agent: string;
    message: string;
    mode?: InteractMode;
}

export interface AgentInteractResult {
    agent: string;
    threadId: string;
    turnId?: string;
    acceptedMode: InteractMode;
    status: RunState;
    readonly handoffApplied?: boolean;
}

export type AgentManageAction = "interrupt" | "terminate";

export interface AgentManageInput {
    agent: string;
    action: AgentManageAction;
    reason?: string;
}

export interface AgentManageResult {
    agent: string;
    threadId: string;
    action: AgentManageAction;
    lifecycle: ThreadLifecycle;
    runState: RunState;
}

export interface ThreadDiffQueryOptions {
    readonly baseRef?: string;
    readonly ignoreWhitespace?: boolean;
}

export interface EventWaitInput {
    readonly events: readonly EventMatcher[];
    readonly match?: EventWaitMatchMode;
    readonly timeoutMs?: number;
}

export interface EventWaitResult {
    readonly self: string;
    readonly matched: boolean;
    readonly timedOut: boolean;
    readonly aborted: boolean;
    readonly elapsedMs: number;
    readonly events: readonly HarnessEventMatch[];
    readonly pendingCount: number;
}

export interface ChannelSendInput {
    readonly bindingId?: string;
    readonly channelId?: string;
    readonly chatId?: string;
    readonly text: string;
    readonly parseMode?: "plain" | "markdown";
}

export interface ChannelSendResult {
    readonly ok: boolean;
    readonly channelId: string;
    readonly bindingId?: string;
    readonly targetChatId?: string;
    readonly detail: string;
}
