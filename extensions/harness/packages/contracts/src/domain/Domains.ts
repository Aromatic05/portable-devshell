import type {
    ApprovalProfile,
    DriverKind,
    ExecutionMode,
    InteractMode,
    JsonObject,
    ReasoningEffort,
} from "./Primitives.js";

export interface CapabilityBoundary {
    readonly allowedTools?: readonly string[];
    readonly deniedTools?: readonly string[];
    readonly allowedPaths?: readonly string[];
    readonly readOnly?: boolean;
    readonly maxDepth?: number;
    readonly propagateToChildren?: boolean;
}

export interface DriverModelInfo {
    readonly id: string;
    readonly name?: string;
    readonly contextWindow?: number;
    readonly supportsSearchTool?: boolean;
    readonly reasoningLevels?: readonly ReasoningEffort[];
}

export interface DriverPromptConfig {
    readonly basePrompt?: string;
    readonly appendix?: string;
    readonly disabledSections?: readonly string[];
}

export type ProfileIsolationMode = "default" | "managed" | "custom";

export type ProviderAuthMethod = "oauth_browser" | "device_code" | "api_key" | "terminal";

export type ProviderAuthFlowStatus =
    "starting" | "awaiting_user" | "completing" | "completed" | "failed" | "cancelled";

export interface DriverAuthIdentity {
    readonly authenticated: boolean;
    readonly accountKey?: string;
    readonly authMethod?: string;
    readonly plan?: string;
    readonly credentialStore?: "file" | "keyring" | "env" | "unknown";
    readonly verifiedAt: string;
}

export interface ProviderAuthFlowSnapshot {
    readonly flowId: string;
    readonly driverInstanceId: string;
    readonly method: ProviderAuthMethod;
    readonly status: ProviderAuthFlowStatus;
    readonly authUrl?: string;
    readonly verificationUri?: string;
    readonly userCode?: string;
    readonly instructions?: string;
    readonly needsCodeInput?: boolean;
    readonly supportsRedirectPaste?: boolean;
    readonly terminalAvailable?: boolean;
    readonly outputTail?: string;
    readonly error?: string;
    readonly startedAt: string;
    readonly updatedAt: string;
}

export interface ProviderUpstreamConnection {
    readonly id: string;
    readonly providerId: string;
    readonly providerName: string;
    readonly source: "credential" | "env" | "auth_file";
    readonly method: "api_key" | "oauth" | "env" | "other";
    readonly label?: string;
    readonly credentialId?: string;
    readonly active?: boolean;
}

export interface ProviderUpstreamCatalogEntry {
    readonly id: string;
    readonly name: string;
    readonly envVar?: string;
}

export interface ProviderAuthConnectionsResult {
    readonly connections: readonly ProviderUpstreamConnection[];
    readonly supportedProviders: readonly ProviderUpstreamCatalogEntry[];
    readonly supportsSwitch?: boolean;
    readonly supportsTerminalLogin?: boolean;
}

export interface DriverInstanceConfig {
    readonly id: string;
    readonly name: string;
    readonly kind: DriverKind;
    readonly enabled: boolean;
    readonly accountTag?: string;
    readonly profileMode?: ProfileIsolationMode;
    readonly profilePath?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    readonly secretEnvKeys?: readonly string[];
    readonly apiBaseUrl?: string;
    readonly apiKey?: string;
    readonly hasApiKey?: boolean;
    readonly protocol?: "openai-responses" | "openai-chat" | "anthropic" | "google-gemini";
    readonly defaultModel?: string;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly promptConfig?: DriverPromptConfig;
    readonly models: readonly DriverModelInfo[];
    readonly customModels?: readonly DriverModelInfo[];
    readonly modelsUpdatedAt?: string;
    readonly version?: string;
    readonly available?: boolean;
    readonly authStatus?: string;
    readonly authIdentity?: DriverAuthIdentity;
    readonly capabilities?: readonly string[];
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface ProviderProbeResult {
    readonly driverInstanceId: string;
    readonly available: boolean;
    readonly version?: string;
    readonly authStatus?: string;
    readonly detail?: string;
    readonly capabilities?: readonly string[];
}

export interface DriverQuotaWindow {
    readonly label: string;
    readonly usedPct: number;
    readonly resetsAt?: string;
}

export interface DriverQuotaSnapshot {
    readonly driverInstanceId: string;
    readonly accountKey: string;
    readonly authenticated: boolean;
    readonly plan?: string;
    readonly windows: readonly DriverQuotaWindow[];
    readonly updatedAt: string;
}

export function quotaKey(driverInstanceId: string, accountKey: string): string {
    return `${driverInstanceId}\0${accountKey}`;
}

export function isAgyCommand(command: string | undefined): boolean {
    const trimmed = command?.trim();
    if (!trimmed) return false;
    const base = trimmed
        .split(/[/\\]/u)
        .pop()!
        .replace(/\.(?:exe|cmd|bat)$/iu, "")
        .toLowerCase();
    return base === "agy" || base === "antigravity";
}

export interface FavoriteModel {
    readonly driverInstanceId: string;
    readonly modelId: string;
    readonly createdAt: string;
}

export type TextGenTaskKind =
    | "thread_title"
    | "next_prompt"
    | "commit_message"
    | "branch_name"
    | "pr_description"
    | "handoff_summary";

export interface WorktreeInfo {
    readonly id: string;
    readonly projectId: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly path: string;
    readonly branch: string;
    readonly baseRef?: string;
    readonly ownedByHarness?: boolean;
    readonly createdAt: string;
}

export interface CleanableWorktreeReport {
    readonly id: string;
    readonly projectId: string;
    readonly path: string;
    readonly branch: string;
    readonly sessionId?: string;
    readonly cleanWorkingTree: boolean;
    readonly mergedIntoBase: boolean;
    readonly hasUnpushedCommits: boolean;
    readonly hasActiveThread: boolean;
    readonly safeToRemove: boolean;
    readonly reasons: readonly string[];
}

export interface PruneWorktreesResult {
    readonly removedIds: readonly string[];
    readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

export interface WorkspaceFileEntry {
    readonly path: string;
    readonly name: string;
    readonly isDirectory: boolean;
    readonly size?: number;
    readonly line?: number;
    readonly snippet?: string;
}

export interface WorkspaceTaskRecord {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly cwd: string;
    readonly sessionId?: string;
    readonly status: "running" | "exited" | "stopped";
    readonly pid?: number;
    readonly processCount?: number;
    readonly memoryBytes?: number;
    readonly exitCode?: number | null;
    readonly startedAt: number;
    readonly endedAt?: number;
}

export interface DirectoryBrowseEntry {
    readonly name: string;
    readonly path: string;
    readonly isDirectory: boolean;
}

export interface DirectoryBrowseResponse {
    readonly instance: string;
    readonly path: string;
    readonly homePath?: string;
    readonly parentPath?: string;
    readonly exists: boolean;
    readonly entries: readonly DirectoryBrowseEntry[];
}

export interface ListeningPortEntry {
    readonly port: number;
    readonly address?: string;
    readonly pid?: number;
    readonly process?: string;
    readonly url: string;
}

export interface ThreadActivitySnapshot {
    readonly sessionId: string;
    readonly threadId: string;
    readonly runningSubagents: number;
    readonly activeTools: readonly string[];
    readonly ports: readonly ListeningPortEntry[];
    readonly backgroundTasks: readonly {
        readonly id: string;
        readonly label: string;
        readonly status: string;
    }[];
}

export interface GitDiffFile {
    readonly path: string;
    readonly oldPath?: string;
    readonly status: "added" | "modified" | "deleted" | "renamed" | "untracked";
    readonly staged: boolean;
    readonly conflicted?: boolean;
    readonly truncated?: boolean;
    readonly additions: number;
    readonly deletions: number;
    readonly patch?: string;
}

export type GitConflictOperation = "merge" | "rebase" | "cherry-pick";

export interface GitStatusSnapshot {
    readonly isRepo: boolean;
    readonly branch?: string;
    readonly upstream?: string;
    readonly ahead?: number;
    readonly behind?: number;
    readonly conflictOperation?: GitConflictOperation;
    readonly files: readonly GitDiffFile[];
}

export type StackedGitActionKind = "commit" | "commit_push" | "commit_push_pr";

export interface StackedGitActionResult {
    readonly commitSha: string;
    readonly message: string;
    readonly pushed: boolean;
    readonly prUrl?: string;
    readonly pr?: LinkedPr;
}

export interface PrCheckItem {
    readonly name: string;
    readonly status: "pass" | "fail" | "pending";
    readonly conclusion?: string;
    readonly detailsUrl?: string;
    readonly runId?: string;
}

export interface FailedCheckLogsResult {
    readonly runId: string;
    readonly logs: string;
    readonly truncated: boolean;
}

export interface CheckpointInfo {
    readonly ref: string;
    readonly turnId?: string;
    readonly message?: string;
    readonly createdAt: string;
}

export type MemoryScope = "global" | "project" | "session" | "thread";

export interface MemoryEntry {
    readonly id: string;
    readonly scope: MemoryScope;
    readonly memoryScopeId?: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly key: string;
    readonly title: string;
    readonly content: string;
    readonly tags?: readonly string[];
    readonly pinned?: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BoardPost {
    readonly id: string;
    readonly sessionId: string;
    readonly authorThreadId?: string;
    readonly authorPath?: string;
    readonly topic: string;
    readonly body: string;
    readonly createdAt: string;
}

export interface DiffComment {
    readonly id: string;
    readonly sessionId: string;
    readonly filePath: string;
    readonly lineStart: number;
    readonly lineEnd?: number;
    readonly side?: "old" | "new";
    readonly excerpt?: string;
    readonly body: string;
    readonly resolved: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface LinkedPr {
    readonly id: string;
    readonly sessionId: string;
    readonly url: string;
    readonly number?: number;
    readonly title?: string;
    readonly state: "open" | "merged" | "closed";
    readonly headBranch?: string;
    readonly baseBranch?: string;
    readonly checks?: readonly PrCheckItem[];
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface SessionInboxState {
    readonly sessionId: string;
    readonly pinned: boolean;
    readonly unread: boolean;
    readonly groupId?: string;
    readonly groupName?: string;
    readonly snoozedUntil?: string;
    readonly updatedAt: string;
}

export interface SkillInfo {
    readonly name: string;
    readonly description: string;
    readonly path: string;
    readonly source: "project" | "user" | "builtin";
    readonly allowedTools?: readonly string[];
    readonly userInvocable?: boolean;
    readonly argumentHint?: string;
    readonly tags?: readonly string[];
    readonly disableModelInvocation?: boolean;
}

export type PermissionScope = "global" | "project" | "session" | "thread";
export type PermissionDecision = "allow" | "deny" | "ask";

export interface PermissionRule {
    readonly id: string;
    readonly scope: PermissionScope;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly toolPattern: string;
    readonly commandPattern?: string;
    readonly decision: PermissionDecision;
    readonly note?: string;
    readonly createdAt: string;
}

export interface GlobalSettings {
    readonly defaultDriverInstanceId?: string;
    readonly defaultModel?: string;
    readonly defaultExecutionMode: ExecutionMode;
    readonly defaultApprovalProfile: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly textGenDriverInstanceId?: string;
    readonly textGenModel?: string;
    readonly autoCompactThresholdPct: number;
    readonly autoHandoffOnCacheExpiry: boolean;
    readonly handoffMinTokens: number;
    readonly defaultCacheTtlMinutes: number;
    readonly locale: "zh" | "en";
    readonly theme: "dark" | "light" | "system";
    readonly desktopNotifications: boolean;
    readonly customInstructions?: string;
    readonly toolDiscoveryMode?: "progressive" | "eager";
    readonly strictKeepWebSearch?: boolean;
    readonly enableProgrammaticToolCalling?: boolean;
    readonly defaultWorktree?: boolean;
    readonly keepAwake?: boolean;
    readonly autoTitle?: boolean;
    readonly titleInstructions?: string;
    readonly suggestedNextPrompt?: boolean;
    readonly sendShortcut?: "enter" | "mod-enter";
    readonly followUpBehavior?: "steer" | "queue";
    readonly toolCallVisibility?: "compact" | "expanded" | "minimal";
    readonly chatWidth?: "comfortable" | "wide" | "full";
    readonly diffLayout?: "stacked" | "split";
    readonly diffIgnoreWhitespace?: boolean;
    readonly wordWrap?: boolean;
    readonly timestampFormat?: "relative" | "absolute";
    readonly confirmDestructive?: boolean;
    readonly idleCompactionMinutes?: number;
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = Object.freeze({
    defaultExecutionMode: "local-hybrid",
    defaultApprovalProfile: "workspace-auto",
    autoCompactThresholdPct: 80,
    autoHandoffOnCacheExpiry: true,
    handoffMinTokens: 40_000,
    defaultCacheTtlMinutes: 60,
    locale: "zh",
    theme: "dark",
    desktopNotifications: true,
    toolDiscoveryMode: "progressive",
    strictKeepWebSearch: true,
    enableProgrammaticToolCalling: false,
    defaultWorktree: false,
    keepAwake: true,
    autoTitle: true,
    suggestedNextPrompt: true,
    sendShortcut: "enter",
    followUpBehavior: "steer",
    toolCallVisibility: "compact",
    chatWidth: "comfortable",
    diffLayout: "stacked",
    diffIgnoreWhitespace: false,
    wordWrap: true,
    timestampFormat: "relative",
    confirmDestructive: true,
    idleCompactionMinutes: 0,
});

export type TriggerKind = "cron" | "interval" | "event" | "callback" | "at";

export interface TriggerActiveHours {
    readonly start: string;
    readonly end: string;
}

export interface TriggerRecord {
    readonly id: string;
    readonly sessionId: string;
    readonly threadId?: string;
    readonly name: string;
    readonly kind: TriggerKind;
    readonly enabled: boolean;
    readonly cronExpression?: string;
    readonly intervalMs?: number;
    readonly eventType?: string;
    readonly callbackToken?: string;
    readonly callbackSecret?: string;
    readonly taskId?: string;
    readonly prompt: string;
    readonly isolated: boolean;
    readonly once?: boolean;
    readonly deliveryMode?: InteractMode;
    readonly at?: string;
    readonly timezone?: string;
    readonly activeHours?: TriggerActiveHours;
    readonly idleOnly?: boolean;
    readonly silentWhenOk?: boolean;
    readonly bindingId?: string;
    readonly staticText?: string;
    readonly lastFiredAt?: string;
    readonly nextFireAt?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export type BotPlatform = "telegram" | "matrix" | "onebot" | "webhook";
export type BotRuntimeStatus = "running" | "error" | "unconfigured" | "stopped";
export type BotEventSubscription = "turn.completed" | "approval.requested" | "turn.failed";
export type ChannelReplyMode = "fallback" | "auto" | "explicit_only";
export type ChannelChatType = "dm" | "group" | "supergroup" | "channel" | "room" | "unknown";
export type BotPrincipalRole = "owner" | "trusted" | "member";
export type BotToolProfile = "none" | "readonly" | "workspace" | "full";
export type BotLongMessageMode = "auto" | "forward" | "card" | "text";

export interface BindingPolicy {
    readonly toolProfile?: BotToolProfile;
    readonly approvalProfile?: ApprovalProfile;
    readonly requireMention?: boolean;
    readonly triggerKeywords?: readonly string[];
    readonly maxTurnsPerDay?: number;
    readonly maxTurnsPerSenderPerDay?: number;
    readonly maxTokensPerDay?: number;
    readonly maxTokensPerSenderPerDay?: number;
    readonly longMessageMode?: BotLongMessageMode;
    readonly enableGroupContext?: boolean;
    readonly streamingEdit?: boolean;
    readonly enableNoticeEvents?: boolean;
}

export interface SessionBotPolicy {
    readonly toolProfile?: BotToolProfile;
    readonly allowProjectMemory?: boolean;
    readonly allowCrossChannelSend?: boolean;
    readonly queueMode?: "followup" | "steer" | "interrupt" | "collect";
    readonly maxPendingQueue?: number;
    readonly queueDropPolicy?: "drop_oldest" | "drop_newest";
}

export interface DiscoveredChat {
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly title: string;
    readonly memberCount?: number;
    readonly encrypted?: boolean;
}

export interface BotQuotaUsage {
    readonly botId: string;
    readonly windowStartUtc: string;
    readonly botUsed: number;
    readonly botLimit?: number;
    readonly senderLimit?: number;
    readonly botTokensUsed?: number;
    readonly botInputTokens?: number;
    readonly botOutputTokens?: number;
    readonly botCachedTokens?: number;
    readonly botTokenLimit?: number;
    readonly senderTokenLimit?: number;
    readonly byChat: readonly {
        readonly externalChatId: string;
        readonly used: number;
        readonly limit?: number;
        readonly tokensUsed?: number;
        readonly tokenLimit?: number;
    }[];
    readonly bySender: readonly {
        readonly senderId: string;
        readonly used: number;
        readonly limit?: number;
        readonly tokensUsed?: number;
        readonly tokenLimit?: number;
    }[];
}

export interface MatrixPendingVerification {
    readonly transactionId: string;
    readonly otherUserId: string;
    readonly otherDeviceId?: string;
    readonly roomId?: string;
    readonly emojis: readonly { readonly symbol: string; readonly description: string }[];
    readonly createdAt: string;
}

export interface MatrixE2eeStatus {
    readonly botId: string;
    readonly enabled: boolean;
    readonly ready: boolean;
    readonly userId?: string;
    readonly deviceId?: string;
    readonly encryptedRoomCount: number;
    readonly pendingVerifications: readonly MatrixPendingVerification[];
    readonly lastError?: string;
}

export interface BotPrincipalCapabilities {
    readonly workspace?: boolean;
    readonly remoteInstances?: boolean;
    readonly approvals?: boolean;
    readonly stopOthers?: boolean;
    readonly switchModel?: boolean;
    readonly automations?: boolean;
    readonly crossChannelSend?: boolean;
    readonly writeLongTermMemory?: boolean;
}

export interface BotPrincipalRecord {
    readonly id: string;
    readonly botId: string;
    readonly platformUserId: string;
    readonly displayName?: string;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
    readonly enabled: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotPairingChallenge {
    readonly code: string;
    readonly botId: string;
    readonly platformUserId: string;
    readonly displayName?: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId: string;
    readonly lastText?: string;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly status: "pending" | "approved" | "revoked" | "expired";
}

export interface BotEndpointInfo {
    readonly directBaseUrl: string;
    readonly directWsBaseUrl: string;
}

export interface BotProfile {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly avatar?: string;
    readonly defaultMemoryScopeId?: string;
    readonly enabled: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotRecord {
    readonly id: string;
    readonly name: string;
    readonly platform: BotPlatform;
    readonly profileId?: string;
    readonly enabled: boolean;
    readonly config: JsonObject;
    readonly status?: BotRuntimeStatus;
    readonly messagesIn?: number;
    readonly messagesOut?: number;
    readonly lastError?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface SessionPersona {
    readonly sessionId: string;
    readonly name: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly avatar?: string;
    readonly policy?: SessionBotPolicy;
    readonly enabled?: boolean;
    readonly updatedAt: string;
}

export interface BotTestResult {
    readonly botId: string;
    readonly ok: boolean;
    readonly detail: string;
    readonly status?: string;
}

export interface ChannelBinding {
    readonly id: string;
    readonly botId: string;
    readonly sessionId: string;
    readonly chatType?: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId?: string;
    readonly bindingVersion?: number;
    readonly memoryScopeId?: string;
    readonly profileId?: string;
    readonly label?: string;
    readonly replyMode?: ChannelReplyMode;
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly policy?: BindingPolicy;
    readonly enabled: boolean;
    readonly createdAt: string;
}

export type BotInboxStatus = "pending" | "processing" | "completed" | "failed";

export interface BotInboxRecord {
    readonly id: string;
    readonly platform: BotPlatform;
    readonly botId: string;
    readonly platformEventId: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId: string;
    readonly senderId?: string;
    readonly messageId?: string;
    readonly mediaGroupId?: string;
    readonly payloadJson: string;
    readonly status: BotInboxStatus;
    readonly attempts: number;
    readonly turnId?: string;
    readonly rejectReason?: string;
    readonly lastError?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotSyncCursorRecord {
    readonly botId: string;
    readonly cursorKey: string;
    readonly cursorValue: string;
    readonly updatedAt: string;
}

export type BotOutboxStatus =
    "pending" | "sending" | "delivered" | "retryable" | "uncertain" | "failed";

export interface BotOutboxRecord {
    readonly id: string;
    readonly operationId: string;
    readonly botId: string;
    readonly bindingId: string;
    readonly bindingVersion: number;
    readonly topicId: string;
    readonly chunkIndex: number;
    readonly turnId?: string;
    readonly payloadJson: string;
    readonly status: BotOutboxStatus;
    readonly attempts: number;
    readonly nextAttemptAt?: string;
    readonly platformMessageId?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}
