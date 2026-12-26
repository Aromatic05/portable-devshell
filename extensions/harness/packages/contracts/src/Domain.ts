import type {
    ApprovalProfile,
    CapabilityBoundary,
    PermissionRule,
    SuggestedPermissionRule,
} from "./Permissions.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export type DriverKind = "native" | "claude" | "codex" | "acp";

export type ApiProtocol = "openai-responses" | "anthropic-messages" | "openai-chat" | "mock";

export type ExecutionMode = "local-hybrid" | "devshell-strict" | "devshell-disabled";

export type ToolDiscoveryMode = "progressive" | "eager";

export type McpToolExposureMode = "eager" | "deferred" | "deferred-proxy";

export type SendShortcutMode = "enter" | "mod-enter-multiline" | "mod-enter";

export type FollowUpBehavior = "steer" | "queue";

export type ToolCallVisibility = "showAll" | "hideSuccessful" | "hideAll" | "zen";

export type NotificationMode = "off" | "notifications" | "sound" | "notifications-and-sound";

export type ChatWidthMode = "comfortable" | "wide" | "full";

export type DiffLayoutMode = "stacked" | "split";

export type TimestampFormatMode = "locale" | "12-hour" | "24-hour";

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThreadOrigin = "user" | "agent" | "bot" | "schedule";

export type ThreadLifecycle = "alive" | "terminated" | "archived";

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

export interface ProjectScriptRecord {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly description?: string;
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
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    readonly capabilityBoundary?: CapabilityBoundary;
    readonly contextWindow?: number;
    readonly totalTokens?: number;
    readonly latestInputTokens?: number;
    readonly latestCachedTokens?: number;
    readonly latestOutputTokens?: number;
    readonly compactionSummary?: string;
    readonly compactedUpToSeq?: number;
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
}

export interface TurnRecord {
    id: string;
    threadId: string;
    state: RunState;
    inputText: string;
    mode: InteractMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    checkpointRef?: string;
    error?: string;
    tokenUsage?: TokenUsage;
    startedAt: string;
    finishedAt?: string;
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

export interface DiffSummaryFile {
    path: string;
    additions: number;
    deletions: number;
    patch?: string;
}

export interface UserMessageStepItem {
    kind: "user_message";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    text: string;
    attachments?: readonly (AttachmentRecord | AttachmentRef)[];
    createdAt: string;
}

export interface AssistantMessageStepItem {
    kind: "assistant_message";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    text: string;
    streaming?: boolean;
    createdAt: string;
}

export interface ThinkingStepItem {
    kind: "thinking";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    text: string;
    streaming?: boolean;
    createdAt: string;
}

export interface ToolCallStepItem {
    kind: "tool_call";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
    status: ToolCallStatus;
    output?: string;
    error?: string;
    durationMs?: number;
    readonly exitCode?: number;
    createdAt: string;
}

export interface DiffSummaryStepItem {
    kind: "diff_summary";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    files: DiffSummaryFile[];
    checkpointRef?: string;
    createdAt: string;
}

export interface AgentEventStepItem {
    kind: "agent_event";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    targetPath: string;
    eventKind: AgentEventKind;
    summary: string;
    createdAt: string;
}

export interface ApprovalStepItem {
    kind: "approval";
    id: string;
    threadId: string;
    turnId: string;
    seq: number;
    approvalId: string;
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    status: ApprovalStatus;
    decision?: ApprovalDecision;
    createdAt: string;
    resolvedAt?: string;
}

export interface SystemNoticeStepItem {
    kind: "system_notice";
    id: string;
    threadId: string;
    turnId?: string;
    seq: number;
    level: SystemNoticeLevel;
    text: string;
    createdAt: string;
}

export type StepItem =
    | UserMessageStepItem
    | AssistantMessageStepItem
    | ThinkingStepItem
    | ToolCallStepItem
    | DiffSummaryStepItem
    | AgentEventStepItem
    | ApprovalStepItem
    | SystemNoticeStepItem;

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

export interface ScheduleRecord {
    id: string;
    projectId: string;
    name: string;
    cronExpr: string;
    prompt: string;
    driverInstanceId?: string;
    reuseThreadId?: string;
    enabled: boolean;
    maxSteps?: number;
    lastRunAt?: string;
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

export type BotEventSubscription =
    "turn.completed" | "approval.requested" | "schedule.triggered" | "turn.failed";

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
