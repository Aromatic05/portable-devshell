import type {
    ApprovalProfile,
    CapabilityBoundary,
    PermissionRule,
    SuggestedPermissionRule,
} from "./Permissions.js";

export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];

export type DriverKind = "native" | "claude" | "codex" | "acp";
export type ApiProtocol = "openai-responses" | "anthropic-messages" | "openai-chat" | "mock";
export type ExecutionMode = "local-hybrid" | "devshell-strict" | "devshell-disabled";
export type ToolDiscoveryMode = "progressive" | "eager";
export type McpToolExposureMode = "eager" | "deferred" | "deferred-proxy";
export type SendShortcutMode = "enter" | "mod-enter-multiline" | "mod-enter";
export type FollowUpBehavior = "steer" | "queue";
export type IdleCompactionMode = "off" | "before_cache_expiry";
export type HandoffReason = "cache_expired" | "driver_switch" | "overflow" | "fork" | "manual";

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
export type WorktreeSubmodulesMode = "recursive" | "top-level" | "none";
export type ToolCallVisibility = "showAll" | "hideSuccessful" | "hideAll" | "zen";
export type NotificationMode = "off" | "notifications" | "sound" | "notifications-and-sound";
export type ChatWidthMode = "comfortable" | "wide" | "full";
export type DiffLayoutMode = "stacked" | "split";
export type TimestampFormatMode = "locale" | "12-hour" | "24-hour";
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThreadOrigin = "user" | "agent" | "bot" | "schedule";
export type ThreadLifecycle = "alive" | "terminated" | "settled" | "archived";
export type RunState =
    | "idle"
    | "queued"
    | "starting"
    | "running"
    | "waiting_approval"
    | "settling"
    | "completed"
    | "failed"
    | "aborted"
    | "interrupted";
export type InteractMode = "followUp" | "steer" | "interrupt";
export type ApprovalSource = "driver" | "bridge";
export type ApprovalDecision =
    "approve" | "approve_session" | "approve_rule" | "approve_project_rule" | "deny";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type MemoryScope = "global" | "project" | "thread";
export type ToolCallSource = "builtin" | "bridge" | "mcp";
export type ToolCallStatus = "running" | "completed" | "failed" | "cancelled";
export type AgentEventKind = "spawned" | "completed" | "failed" | "interrupted" | "message";
export type SystemNoticeLevel = "info" | "warning" | "error";
export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";
export type ChannelKind = "telegram" | "feishu" | "discord" | "qq" | "webhook" | "custom";

export interface ModelDescriptor {
    readonly id: string;
    readonly label?: string;
    readonly description?: string;
    readonly isCustom?: boolean;
    readonly isDefault?: boolean;
    readonly contextWindow?: number;
    readonly reasoningLevels?: readonly ReasoningEffort[];
    readonly defaultEffort?: ReasoningEffort;
    readonly supportsVision?: boolean;
}

export interface SlashCommandDescriptor {
    readonly name: string;
    readonly description: string;
    readonly source: "harness" | "provider" | "skill";
    readonly argumentHint?: string;
    readonly scope?: "harness" | "provider" | "repo" | "project" | "personal" | "system" | "plugin";
    readonly skillPath?: string;
}

export interface UsageQuotaWindow {
    readonly id: string;
    readonly kind: "session" | "weekly" | "monthly" | "other";
    readonly label: string;
    readonly usedPercent: number;
    readonly remainingPercent: number;
    readonly resetsAt?: string;
    readonly windowDurationMins?: number;
}

export interface DriverUsageLimits {
    readonly checkedAt: string;
    readonly nextAllowedAt?: string;
    readonly backoffUntil?: string;
    readonly windows: readonly UsageQuotaWindow[];
    readonly source: "passive_stream" | "active_probe";
    readonly unsupported?: boolean;
    readonly message?: string;
    readonly accountEmail?: string;
}

export interface DriverAuthStatus {
    readonly status: "authenticated" | "unauthenticated" | "unknown";
    readonly label?: string;
    readonly email?: string;
    readonly endpoint?: string;
}

export interface AttachmentRecord {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
    readonly path?: string;
    readonly url?: string;
    readonly previewDataUrl?: string;
}

export interface AttachmentRef {
    id?: string;
    name: string;
    mimeType?: string;
    path?: string;
    url?: string;
    size?: number;
    previewDataUrl?: string;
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

export interface FavoriteModelRef {
    readonly driverInstanceId: string;
    readonly model: string;
}

export interface WorktreeSpec {
    branch: string;
    path: string;
    baseRef?: string;
}

export interface TargetSpec {
    instance: string;
    path: string;
    worktree?: WorktreeSpec;
}

export interface DriverCapabilities {
    streaming: boolean;
    thinking: boolean;
    resume: boolean;
    steer: boolean;
    followUp: boolean;
    fork: boolean;
    rollbackConversation: boolean;
    approvalInterception: boolean;
    mcpInjection: boolean;
    disableBuiltinTools: boolean;
    modelSelection: boolean;
    readonly reasoningEffort?: boolean;
    readonly planMode?: boolean;
    readonly availableCommands?: boolean;
    readonly nativeSessions?: boolean;
    readonly vision?: boolean;
}

export interface PromptSectionToggles {
    readonly globalPrompt?: boolean;
    readonly projectInstructions?: boolean;
    readonly workspaceFiles?: boolean;
    readonly devshellContext?: boolean;
    readonly memory?: boolean;
    readonly skills?: boolean;
}

export interface DriverPromptConfig {
    readonly basePrompt?: string;
    readonly appendix?: string;
    readonly sections?: PromptSectionToggles;
}

export interface PromptPreviewPart {
    readonly id: string;
    readonly source:
        | "base"
        | "global"
        | "agent"
        | "project"
        | "workspace"
        | "devshell"
        | "memory"
        | "skills"
        | "bot";
    readonly label: string;
    readonly content: string;
    readonly enabled: boolean;
    readonly chars: number;
    readonly estimatedTokens: number;
}

export interface PromptPreviewResponse {
    readonly driverId: string;
    readonly driverKind: DriverKind;
    readonly mode: "full" | "append";
    readonly parts: readonly PromptPreviewPart[];
    readonly combined: string;
    readonly totalChars: number;
    readonly totalEstimatedTokens: number;
    readonly workspaceFiles?: readonly {
        readonly filename: string;
        readonly chars: number;
        readonly preview: string;
    }[];
}

export interface DriverInstanceConfig {
    id: string;
    name: string;
    driver: DriverKind;
    enabled: boolean;
    model?: string;
    models?: string[];
    apiBaseUrl?: string;
    apiProtocol?: ApiProtocol;
    command?: string;
    args?: string[];
    envKeys?: string[];
    defaultExecutionMode?: ExecutionMode;
    readonly accountTag?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly promptConfig?: DriverPromptConfig;
}

export interface DriverStatusEntry {
    config: DriverInstanceConfig;
    capabilities: DriverCapabilities;
    available: boolean;
    readonly installed?: boolean;
    readonly status?: "ready" | "warning" | "error" | "disabled";
    readonly checkedAt?: string;
    readonly modelsIncomplete?: boolean;
    detail?: string;
    readonly version?: string;
    readonly models?: readonly ModelDescriptor[];
    readonly modes?: readonly string[];
    readonly reasoningLevels?: readonly ReasoningEffort[];
    readonly commands?: readonly SlashCommandDescriptor[];
    readonly skills?: readonly SlashCommandDescriptor[];
    readonly accountLabel?: string;
    readonly quotaSummary?: string;
    readonly auth?: DriverAuthStatus;
    readonly usageLimits?: DriverUsageLimits;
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

export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    readonly cacheCreationTokens?: number;
    readonly totalTokens?: number;
    readonly promptCacheExpiresAt?: string;
}

export interface TurnRecord {
    id: string;
    threadId: string;
    state: RunState;
    inputText: string;
    mode: InteractMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    readonly isCompaction?: boolean;
    checkpointRef?: string;
    error?: string;
    tokenUsage?: TokenUsage;
    startedAt: string;
    finishedAt?: string;
}

interface StepItemBase {
    id: string;
    threadId: string;
    seq: number;
    createdAt: string;
}

export interface UserMessageStepItem extends StepItemBase {
    kind: "user_message";
    turnId: string;
    text: string;
    attachments?: readonly (AttachmentRecord | AttachmentRef)[];
}

export interface AssistantMessageStepItem extends StepItemBase {
    kind: "assistant_message";
    turnId: string;
    text: string;
    streaming?: boolean;
}

export interface ThinkingStepItem extends StepItemBase {
    kind: "thinking";
    turnId: string;
    text: string;
    streaming?: boolean;
    readonly replayMeta?: Record<string, JsonValue>;
}

export interface ToolCallStepItem extends StepItemBase {
    kind: "tool_call";
    turnId: string;
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
    status: ToolCallStatus;
    output?: string;
    error?: string;
    durationMs?: number;
    readonly exitCode?: number;
    readonly replayMeta?: Record<string, JsonValue>;
}

export interface DiffSummaryStepItem extends StepItemBase {
    kind: "diff_summary";
    turnId: string;
    files: Array<{ path: string; additions: number; deletions: number; patch?: string }>;
    checkpointRef?: string;
}

export interface AgentEventStepItem extends StepItemBase {
    kind: "agent_event";
    turnId: string;
    targetPath: string;
    eventKind: AgentEventKind;
    summary: string;
}

export interface ApprovalStepItem extends StepItemBase {
    kind: "approval";
    turnId: string;
    approvalId: string;
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    status: ApprovalStatus;
    decision?: ApprovalDecision;
    resolvedAt?: string;
}

export interface SystemNoticeStepItem extends StepItemBase {
    kind: "system_notice";
    turnId?: string;
    level: SystemNoticeLevel;
    text: string;
    readonly handoff?: HandoffNoticeMeta;
}

export type UiTone = "default" | "muted" | "info" | "accent" | "success" | "warn" | "danger";
export type UiStateValue = string | number | boolean;
export type UiStateMap = Record<string, UiStateValue>;
type UiSpace = "none" | "sm" | "md" | "lg";
type UiEdge = "start" | "center" | "end";
type UiOpt = Readonly<{ value: string; label: string }>;
type UiTab = Readonly<{ id: string; label: string; children: readonly UiNode[] }>;
type UiCol = Readonly<{
    key: string;
    label: string;
    align?: "left" | "right" | "center";
    badge?: boolean;
}>;
type UiSeries = Readonly<{ name: string; values: readonly number[]; color?: string }>;
type UiSeg = Readonly<{ label: string; value: number; tone?: UiTone }>;

export type UiAction = Readonly<
    | { type: "set"; key: string; value?: UiStateValue; expr?: string }
    | { type: "reset" }
    | { type: "send"; prompt: string }
>;

export interface UiNodeBase {
    readonly id?: string;
    readonly visible?: string;
    readonly repeat?: { readonly items: readonly JsonValue[]; readonly as?: string };
}

export type UiNode = UiNodeBase &
    Readonly<
        | {
              type: "box";
              direction?: "row" | "col";
              gap?: UiSpace;
              pad?: UiSpace;
              align?: UiEdge | "stretch";
              justify?: UiEdge | "between";
              wrap?: boolean;
              tone?: UiTone;
              border?: boolean;
              children?: readonly UiNode[];
          }
        | {
              type: "grid";
              cols?: 1 | 2 | 3 | 4 | "auto";
              gap?: Exclude<UiSpace, "none">;
              children?: readonly UiNode[];
          }
        | { type: "tabs"; defaultTab?: string; tabs: readonly UiTab[] }
        | { type: "collapsible"; title: string; defaultOpen?: boolean; children: readonly UiNode[] }
        | { type: "heading"; text: string; level?: 1 | 2 | 3; subtitle?: string }
        | {
              type: "text";
              text: string;
              tone?: UiTone;
              size?: "xs" | "sm" | "md" | "lg";
              mono?: boolean;
          }
        | { type: "badge"; text: string; tone?: UiTone }
        | { type: "callout"; title?: string; text: string; tone?: UiTone }
        | { type: "code"; code: string; language?: string; diff?: boolean }
        | { type: "image"; src: string; alt?: string; caption?: string }
        | { type: "divider" }
        | {
              type: "metric";
              label: string;
              value: string | number;
              delta?: string;
              trend?: "up" | "down" | "flat";
              sparkline?: readonly number[];
              tone?: UiTone;
          }
        | {
              type: "table";
              columns: readonly UiCol[];
              rows: readonly Record<string, string | number | boolean | null>[];
              searchable?: boolean;
              sortable?: boolean;
          }
        | {
              type: "chart";
              chartType: "bar" | "line" | "area" | "pie" | "donut" | "scatter";
              title?: string;
              labels?: readonly string[];
              series: readonly UiSeries[];
              unit?: string;
          }
        | {
              type: "progress";
              label?: string;
              value: number | string;
              max?: number;
              segments?: readonly UiSeg[];
              tone?: UiTone;
          }
        | {
              type: "slider";
              label: string;
              bind: string;
              min: number;
              max: number;
              step?: number;
              unit?: string;
          }
        | {
              type: "input";
              label?: string;
              bind: string;
              inputType?: "text" | "number";
              placeholder?: string;
              multiline?: boolean;
          }
        | {
              type: "select";
              label?: string;
              bind: string;
              variant?: "dropdown" | "segmented";
              options: readonly UiOpt[];
          }
        | { type: "checkbox"; label: string; bind: string; variant?: "checkbox" | "toggle" }
        | {
              type: "button";
              label: string;
              variant?: "primary" | "secondary" | "ghost" | "danger";
              action: UiAction;
          }
        | { type: "html" | "svg"; content: string; title?: string; height?: number }
    >;

export interface UiRenderSpec {
    readonly title?: string;
    readonly summary?: string;
    readonly state?: UiStateMap;
    readonly root: UiNode;
}

export interface UiRenderStepItem extends StepItemBase {
    kind: "ui_render";
    turnId: string;
    spec: UiRenderSpec;
    plainText?: string;
}

export type StepItem =
    | UserMessageStepItem
    | AssistantMessageStepItem
    | ThinkingStepItem
    | ToolCallStepItem
    | DiffSummaryStepItem
    | AgentEventStepItem
    | ApprovalStepItem
    | SystemNoticeStepItem
    | UiRenderStepItem;

export interface ApprovalRecord {
    id: string;
    threadId: string;
    threadPath: string;
    turnId?: string;
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    readonly suggestedRule?: SuggestedPermissionRule;
    status: ApprovalStatus;
    decision?: ApprovalDecision;
    reason?: string;
    createdAt: string;
    resolvedAt?: string;
}

export type UserQuestionStatus = "pending" | "answered" | "cancelled";

export interface UserQuestionOption {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
}

export interface UserQuestionRecord {
    readonly id: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly source: ApprovalSource;
    readonly prompt: string;
    readonly header?: string;
    readonly options?: readonly UserQuestionOption[];
    readonly multiSelect?: boolean;
    readonly allowFreeText?: boolean;
    readonly status: UserQuestionStatus;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
    readonly answerAttachments?: readonly AttachmentRecord[];
    readonly createdAt: string;
    readonly resolvedAt?: string;
}

export interface MemoryRecord {
    id: string;
    scope: MemoryScope;
    projectId?: string;
    threadId?: string;
    key: string;
    title: string;
    content: string;
    tags: readonly string[];
    sourceThreadPath?: string;
    createdAt: string;
    updatedAt: string;
}

export interface BoardPostRecord {
    id: string;
    sid: string;
    authorPath: string;
    title: string;
    content: string;
    createdAt: string;
}

export interface DiffFileRecord {
    path: string;
    status: DiffFileStatus;
    additions: number;
    deletions: number;
    patch: string;
    readonly staged?: boolean;
}

export interface DiffCommentRecord {
    id: string;
    threadId: string;
    filePath: string;
    line: number;
    body: string;
    resolved: boolean;
    createdAt: string;
}

export interface ChannelAdapterStatus {
    id: string;
    kind: ChannelKind;
    name: string;
    connected: boolean;
    detail?: string;
}

export interface ThreadSearchHit extends ThreadRecord {
    readonly matchExcerpt?: string;
    readonly matchSource?: "title" | "path" | "message";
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

export interface GlobalSettings {
    readonly defaultApprovalProfile: ApprovalProfile;
    readonly defaultExecutionMode: ExecutionMode;
    readonly toolDiscoveryMode: ToolDiscoveryMode;
    readonly strictKeepWebSearch: boolean;
    readonly enableProgrammaticToolCalling?: boolean;
    readonly defaultWorktree: boolean;
    readonly autoCompactThresholdPct: number;
    readonly idleCompactionMode: IdleCompactionMode;
    readonly idleCompactionMinTokens: number;
    readonly backgroundCompactionEnabled: boolean;
    readonly promptCacheRefreshOnRead: boolean;
    readonly autoHandoffOnCacheExpiry: boolean;
    readonly handoffMinTokens: number;
    readonly handoffTokenCap: number;
    readonly keepAwakeWhileRunning: boolean;
    readonly autoTitleEnabled: boolean;
    readonly suggestedNextPromptEnabled?: boolean;
    readonly titleInstructions?: string;
    readonly globalPrompt?: string;
    readonly textGenDriverInstanceId?: string;
    readonly textGenModel?: string;
    readonly sendShortcut: SendShortcutMode;
    readonly followUpBehavior: FollowUpBehavior;
    readonly toolCallVisibility: ToolCallVisibility;
    readonly notificationMode: NotificationMode;
    readonly notificationsOnlyWhenNeeded: boolean;
    readonly confirmThreadDelete: boolean;
    readonly confirmTerminalClose: boolean;
    readonly chatWidth: ChatWidthMode;
    readonly diffLayout: DiffLayoutMode;
    readonly diffIgnoreWhitespace: boolean;
    readonly wordWrap: boolean;
    readonly timestampFormat: TimestampFormatMode;
    readonly updatedAt?: string;
}

export type GlobalSettingsPatch = Partial<Omit<GlobalSettings, "updatedAt">>;

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
    defaultApprovalProfile: "workspace-auto",
    defaultExecutionMode: "local-hybrid",
    toolDiscoveryMode: "progressive",
    strictKeepWebSearch: true,
    enableProgrammaticToolCalling: false,
    defaultWorktree: false,
    autoCompactThresholdPct: 75,
    idleCompactionMode: "before_cache_expiry",
    idleCompactionMinTokens: 100_000,
    backgroundCompactionEnabled: true,
    promptCacheRefreshOnRead: false,
    autoHandoffOnCacheExpiry: true,
    handoffMinTokens: 100_000,
    handoffTokenCap: 16_000,
    keepAwakeWhileRunning: true,
    autoTitleEnabled: true,
    suggestedNextPromptEnabled: true,
    sendShortcut: "enter",
    followUpBehavior: "steer",
    toolCallVisibility: "showAll",
    notificationMode: "off",
    notificationsOnlyWhenNeeded: false,
    confirmThreadDelete: true,
    confirmTerminalClose: false,
    chatWidth: "comfortable",
    diffLayout: "stacked",
    diffIgnoreWhitespace: true,
    wordWrap: true,
    timestampFormat: "locale",
};

export type BotEventSubscription = "turn.completed" | "approval.requested" | "turn.failed";
export type BotRuntimeStatus = "running" | "stopped" | "error" | "unconfigured";

export interface BotAdapterConfigField {
    readonly key: string;
    readonly label: string;
    readonly placeholder?: string;
    readonly secret?: boolean;
    readonly required?: boolean;
}

export interface BotAdapterDescriptor {
    readonly kind: ChannelKind;
    readonly label: string;
    readonly description: string;
    readonly implemented: boolean;
    readonly supportsInbound: boolean;
    readonly supportsOutbound: boolean;
    readonly supportsApprovals: boolean;
    readonly configFields?: readonly BotAdapterConfigField[];
}

export interface BotConfigRecord {
    readonly id: string;
    readonly name: string;
    readonly kind: ChannelKind;
    readonly enabled: boolean;
    readonly defaultProjectId?: string;
    readonly defaultDriverInstanceId?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly outboundUrl?: string;
    readonly secretRef?: string;
    readonly allowedChatIds?: readonly string[];
    readonly eventSubscriptions: readonly BotEventSubscription[];
    readonly config?: Readonly<Record<string, string>>;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotDeliveryRecord {
    readonly timestamp: string;
    readonly direction: "in" | "out";
    readonly ok: boolean;
    readonly summary: string;
    readonly statusCode?: number;
}

export interface BotStatusEntry {
    readonly config: BotConfigRecord;
    readonly status: BotRuntimeStatus;
    readonly connected: boolean;
    readonly detail?: string;
    readonly lastError?: string;
    readonly lastActivityAt?: string;
    readonly messagesIn?: number;
    readonly messagesOut?: number;
    readonly recentDeliveries?: readonly BotDeliveryRecord[];
}

export type EventMatcherKind = "task" | "agent" | "timer" | "callback" | "channel" | "board";
export type EventWaitMatchMode = "any" | "all";
export type TriggerContextMode = "shared" | "isolated";
export type ChannelReplyMode = "fallback" | "explicit_only";

export interface TaskEventMatcher {
    readonly kind: "task";
    readonly taskId: string;
    readonly instance?: string;
    readonly on?: "exit" | "pattern";
    readonly pattern?: string;
}

export interface AgentEventMatcher {
    readonly kind: "agent";
    readonly agent?: string;
    readonly threadId?: string;
    readonly on?: "idle" | "completed" | "failed" | "message" | "approval_needed";
}

export interface TimerEventMatcher {
    readonly kind: "timer";
    readonly afterMs?: number;
    readonly at?: string;
    readonly cron?: string;
}

export interface CallbackEventMatcher {
    readonly kind: "callback";
    readonly callbackId: string;
}

export interface ChannelEventMatcher {
    readonly kind: "channel";
    readonly channelId?: string;
    readonly bindingId?: string;
    readonly from?: string;
}

export interface BoardEventMatcher {
    readonly kind: "board";
    readonly topic?: string;
}

export type EventMatcher =
    | TaskEventMatcher
    | AgentEventMatcher
    | TimerEventMatcher
    | CallbackEventMatcher
    | ChannelEventMatcher
    | BoardEventMatcher;

export interface HarnessEventMatch {
    readonly id: string;
    readonly kind: EventMatcherKind;
    readonly timestamp: string;
    readonly summary: string;
    readonly sourceId?: string;
    readonly payload?: JsonValue;
}

export interface TriggerRecord {
    readonly id: string;
    readonly threadId: string;
    readonly label: string;
    readonly enabled: boolean;
    readonly once: boolean;
    readonly match: EventWaitMatchMode;
    readonly matchers: readonly EventMatcher[];
    readonly deliveryMode: InteractMode;
    readonly contextMode: TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
    readonly nextFireAt?: string;
    readonly lastTriggeredAt?: string;
    readonly triggerCount: number;
    readonly lastError?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface SessionChannelBinding {
    readonly id: string;
    readonly threadId: string;
    readonly channelId: string;
    readonly label?: string;
    readonly targetChatId?: string;
    readonly allowedChatIds?: readonly string[];
    readonly inboundEnabled: boolean;
    readonly outboundEnabled: boolean;
    readonly replyMode: ChannelReplyMode;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotPersona {
    readonly name?: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly enabled: boolean;
}
