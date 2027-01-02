import type {
    BoardPost,
    BotEndpointInfo,
    BotInboxRecord,
    BotInboxStatus,
    BotOutboxRecord,
    BotOutboxStatus,
    BotPairingChallenge,
    BotPrincipalRecord,
    BotPrincipalRole,
    BotProfile,
    BotQuotaUsage,
    BotRecord,
    BotTestResult,
    ChannelBinding,
    CheckpointInfo,
    CleanableWorktreeReport,
    DiffComment,
    DirectoryBrowseResponse,
    DiscoveredChat,
    DriverInstanceConfig,
    DriverModelInfo,
    DriverQuotaSnapshot,
    FailedCheckLogsResult,
    FavoriteModel,
    GitConflictOperation,
    GitDiffFile,
    GitStatusSnapshot,
    GlobalSettings,
    LinkedPr,
    ListeningPortEntry,
    MatrixE2eeStatus,
    MemoryEntry,
    MemoryScope,
    PermissionRule,
    PrCheckItem,
    ProviderAuthFlowSnapshot,
    ProviderAuthConnectionsResult,
    ProviderAuthMethod,
    ProviderProbeResult,
    PruneWorktreesResult,
    SessionInboxState,
    SessionPersona,
    SkillInfo,
    StackedGitActionKind,
    StackedGitActionResult,
    ThreadActivitySnapshot,
    TriggerRecord,
    WorkspaceFileEntry,
    WorkspaceTaskRecord,
    WorktreeInfo,
} from "../domain/Domains.js";
import type { Interaction, Project, Session, StepItem, Thread, Turn } from "../domain/Core.js";
import type {
    ApprovalProfile,
    AttachmentRef,
    ExecutionMode,
    InteractMode,
    JsonObject,
    JsonValue,
    ReasoningEffort,
    TokenUsage,
} from "../domain/Primitives.js";

export const HARNESS_PROTOCOL_VERSION = "2.0.0";
export const HARNESS_WS_SUBPROTOCOL = "devshell-harness-rpc.v1";
export const STREAM_GAP_CODE = "stream.gap";

export interface RpcErrorShape {
    readonly code: string;
    readonly message: string;
    readonly details?: JsonValue;
}

export interface RpcRequestEnvelope {
    readonly type: "req";
    readonly id: string;
    readonly method: string;
    readonly params?: JsonValue;
}

export interface RpcResponseEnvelope {
    readonly type: "res";
    readonly id: string;
    readonly ok: boolean;
    readonly result?: JsonValue;
    readonly error?: RpcErrorShape;
}

export interface ChangeEventEnvelope {
    readonly type: "event";
    readonly revision: number;
    readonly topic: string;
    readonly kind: string;
    readonly payload: JsonValue;
    readonly ts: string;
}

export interface PendingSteerPreview {
    readonly id: string;
    readonly prompt: string;
    readonly createdAt: string;
    readonly attachments?: readonly AttachmentRef[];
}

export type TransientFrame =
    | {
          readonly type: "transient";
          readonly kind: "item.delta";
          readonly threadId: string;
          readonly turnId: string;
          readonly itemId: string;
          readonly itemKind: "assistant_message" | "reasoning" | "tool_result";
          readonly delta: string;
          readonly segmentIndex?: number;
      }
    | {
          readonly type: "transient";
          readonly kind: "startup_phase";
          readonly threadId: string;
          readonly turnId: string;
          readonly phase: string;
      }
    | {
          readonly type: "transient";
          readonly kind: "compacting";
          readonly threadId: string;
          readonly active: boolean;
      }
    | {
          readonly type: "transient";
          readonly kind: "usage.updated";
          readonly threadId: string;
          readonly usage: TokenUsage;
          readonly cacheExpiresAt?: string;
      }
    | {
          readonly type: "transient";
          readonly kind: "steer.pending";
          readonly threadId: string;
          readonly turnId: string;
          readonly steers: readonly PendingSteerPreview[];
      };

export type ServerWsEnvelope = RpcResponseEnvelope | ChangeEventEnvelope | TransientFrame;

export interface DaemonHealth {
    readonly ok: boolean;
    readonly protocolVersion: string;
    readonly revision: number;
    readonly draining: boolean;
    readonly activeTurnCount: number;
    readonly controlConnected: boolean;
}

export interface BootstrapSnapshot {
    readonly revision: number;
    readonly eventLogId?: string;
    readonly projects: readonly Project[];
    readonly sessions: readonly Session[];
    readonly threads: readonly Thread[];
    readonly inbox: readonly SessionInboxState[];
    readonly drivers: readonly DriverInstanceConfig[];
    readonly favoriteModels: readonly FavoriteModel[];
    readonly quotas: readonly DriverQuotaSnapshot[];
    readonly settings: GlobalSettings;
    readonly permissionRules: readonly PermissionRule[];
    readonly skills: readonly SkillInfo[];
    readonly pendingInteractions: readonly Interaction[];
}

export interface ThreadTranscriptPage {
    readonly threadId: string;
    readonly items: readonly StepItem[];
    readonly turns: readonly Turn[];
    readonly hasMore: boolean;
    readonly oldestSeq?: number;
}

export type SyncSinceResponse =
    | {
          readonly gap: false;
          readonly events: readonly ChangeEventEnvelope[];
          readonly latestRevision: number;
          readonly eventLogId?: string;
      }
    | {
          readonly gap: true;
          readonly code: typeof STREAM_GAP_CODE;
          readonly earliestRevision?: number;
          readonly latestRevision?: number;
          readonly eventLogId?: string;
      };

export interface SearchQueryResult {
    readonly items: readonly {
        readonly item: StepItem;
        readonly sessionId: string;
        readonly snippet?: string;
    }[];
    readonly memories?: readonly MemoryEntry[];
}

export interface ExportTranscriptResult {
    readonly format: "jsonl" | "md";
    readonly filename: string;
    readonly content: string;
}

// ─── End-to-End Typed RPC Contract ───────────────────────────────────────────

type RpcReq<P, R> = { readonly params: P; readonly optional?: false; readonly result: R };
type RpcOpt<P, R> = { readonly params: P; readonly optional: true; readonly result: R };
type RpcNoArg<R> = { readonly params: undefined; readonly result: R };

type MetaFields = "id" | "createdAt" | "updatedAt";
type NullPatch<T> = { readonly [K in keyof T]?: T[K] | null };
type PickPatch<T, K extends keyof T> = NullPatch<Pick<T, K>>;
type CreateOf<T, Opt extends keyof T = never> = Omit<T, MetaFields | Opt> & Partial<Pick<T, Opt>>;
type Pid = { readonly projectId: string };
type Sid = { readonly sessionId: string };
type Tid = { readonly threadId: string };
type Did = { readonly driverInstanceId: string };
type WsTarget = {
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
};
type PromptIn = { readonly prompt: string; readonly attachments?: readonly AttachmentRef[] };
type SessionRes = { readonly session: Session; readonly thread: Thread };
type DelRes = { readonly deleted: boolean };
type OkRes = { readonly ok: boolean };

export interface RpcMethods {
    // sync
    "sync.bootstrap": RpcNoArg<BootstrapSnapshot>;
    "sync.since": RpcReq<
        { readonly lastRevision: number; readonly eventLogId?: string },
        SyncSinceResponse
    >;
    // projects
    "projects.create": RpcReq<CreateOf<Project>, Project>;
    "projects.update": RpcReq<
        Pid & NullPatch<Omit<Project, MetaFields | "instance" | "path">>,
        Project
    >;
    "projects.delete": RpcReq<Pid, DelRes>;
    "projects.openScratch": RpcOpt<{ readonly instance?: string }, Project>;
    // sessions
    "sessions.create": RpcReq<
        Pid & {
            readonly title?: string;
            readonly driverInstanceId?: string;
            readonly model?: string;
            readonly executionMode?: ExecutionMode;
            readonly approvalProfile?: ApprovalProfile;
            readonly reasoningEffort?: ReasoningEffort;
            readonly memoryScopeId?: string;
            readonly profileId?: string;
            readonly useWorktree?: boolean;
            readonly baseRef?: string;
            readonly groupId?: string;
            readonly groupName?: string;
        },
        SessionRes
    >;
    "sessions.update": RpcReq<Sid & Partial<Pick<Session, "title" | "titleLocked">>, Session>;
    "sessions.moveProject": RpcReq<Sid & Pid, Session>;
    "sessions.regenerateTitle": RpcReq<Sid, Session>;
    "sessions.delete": RpcReq<Sid, DelRes>;
    "sessions.settle": RpcReq<Sid, Session>;
    "sessions.archive": RpcReq<Sid, Session>;
    "sessions.fork": RpcReq<
        Sid & { readonly threadId?: string; readonly seq?: number; readonly title?: string },
        SessionRes
    >;
    "sessions.switchDriver": RpcReq<
        Sid & { readonly targetDriverInstanceId: string; readonly targetModel?: string },
        Session
    >;
    "sessions.cancelPendingSwitch": RpcReq<Sid, Session>;
    "sessions.createSideChat": RpcReq<
        Sid & { readonly driverInstanceId?: string; readonly model?: string },
        Thread
    >;
    "sessions.deleteSideChat": RpcReq<Tid, DelRes>;
    // threads
    "threads.transcript": RpcReq<
        Tid & { readonly beforeSeq?: number; readonly limit?: number },
        ThreadTranscriptPage
    >;
    "threads.send": RpcReq<
        Tid & PromptIn & { readonly mode?: InteractMode; readonly idempotencyKey?: string },
        Turn
    >;
    "threads.abort": RpcReq<Tid, { readonly aborted: boolean }>;
    "threads.setConfig": RpcReq<
        Tid & {
            readonly model?: string;
            readonly reasoningEffort?: ReasoningEffort;
            readonly approvalProfile?: ApprovalProfile;
            readonly executionMode?: ExecutionMode;
        },
        Thread
    >;
    "threads.compact": RpcReq<Tid, { readonly compacted: boolean; readonly summary?: string }>;
    "threads.rollback": RpcReq<
        Tid & { readonly turnId: string; readonly restoreFiles?: boolean },
        { readonly rolledBack: boolean }
    >;
    "threads.editAndResend": RpcReq<
        Tid & PromptIn & { readonly turnId: string; readonly restoreFiles?: boolean },
        Turn
    >;
    "threads.updateQueuedTurn": RpcReq<Tid & PromptIn & { readonly turnId: string }, Turn>;
    "threads.cancelQueuedTurn": RpcReq<
        Tid & { readonly turnId: string },
        { readonly cancelled: boolean }
    >;
    "threads.sendQueuedNow": RpcReq<Tid & { readonly turnId: string }, Turn>;
    "threads.resolveInteraction": RpcReq<
        {
            readonly interactionId: string;
            readonly decision?: "allow" | "deny" | "allow_session" | "allow_project";
            readonly answers?: Record<string, string | readonly string[]>;
            readonly text?: string;
            readonly attachments?: readonly AttachmentRef[];
        },
        { readonly resolved: boolean }
    >;
    "threads.clear": RpcReq<Tid, { readonly cleared: boolean; readonly thread?: Thread }>;
    "threads.getItem": RpcReq<Tid & { readonly itemId: string }, StepItem>;
    "threads.activity": RpcReq<
        { readonly sessionId?: string; readonly threadId?: string },
        ThreadActivitySnapshot
    >;
    // providers
    "providers.create": RpcReq<
        Pick<DriverInstanceConfig, "name" | "kind"> &
            Partial<Omit<DriverInstanceConfig, "name" | "kind" | "createdAt" | "updatedAt">>,
        DriverInstanceConfig
    >;
    "providers.update": RpcReq<
        Did &
            NullPatch<
                Omit<DriverInstanceConfig, MetaFields | "kind" | "models" | "modelsUpdatedAt">
            > & {
                readonly models?: readonly DriverModelInfo[];
                readonly preserveSecretEnvKeys?: readonly string[];
            },
        DriverInstanceConfig
    >;
    "providers.delete": RpcReq<Did, DelRes>;
    "providers.refreshModels": RpcReq<
        Did,
        {
            readonly driverInstanceId: string;
            readonly models: readonly DriverModelInfo[];
            readonly prunedFavorites: readonly string[];
        }
    >;
    "providers.toggleFavorite": RpcReq<
        Did & { readonly modelId: string },
        { readonly favorited: boolean }
    >;
    "providers.listQuotas": RpcNoArg<readonly DriverQuotaSnapshot[]>;
    "providers.refreshQuota": RpcReq<
        Did & { readonly force?: boolean },
        DriverQuotaSnapshot | null
    >;
    "providers.probe": RpcOpt<Partial<Did>, readonly ProviderProbeResult[]>;
    "providers.authConnections": RpcReq<Did, ProviderAuthConnectionsResult>;
    "providers.authStart": RpcReq<
        Did & {
            readonly method?: ProviderAuthMethod;
            readonly apiKey?: string;
            readonly targetProvider?: string;
            readonly label?: string;
        },
        ProviderAuthFlowSnapshot
    >;
    "providers.authStatus": RpcReq<{ readonly flowId: string }, ProviderAuthFlowSnapshot>;
    "providers.authSubmit": RpcReq<
        { readonly flowId: string; readonly input: string },
        ProviderAuthFlowSnapshot
    >;
    "providers.authCancel": RpcReq<{ readonly flowId: string }, { readonly cancelled: boolean }>;
    "providers.authLogout": RpcReq<
        Did & { readonly targetProvider?: string; readonly credentialId?: string },
        { readonly ok: boolean; readonly detail?: string }
    >;
    "providers.authSwitch": RpcReq<
        Did & { readonly targetProvider: string; readonly credentialId?: string },
        { readonly ok: boolean; readonly detail?: string }
    >;
    // workspace
    "workspace.listDirs": RpcOpt<
        { readonly instance?: string; readonly path?: string; readonly includeHidden?: boolean },
        DirectoryBrowseResponse
    >;
    "workspace.listPorts": RpcOpt<WsTarget, readonly ListeningPortEntry[]>;
    "workspace.listFiles": RpcReq<
        WsTarget & { readonly path?: string },
        readonly WorkspaceFileEntry[]
    >;
    "workspace.readFile": RpcReq<
        WsTarget & { readonly path: string },
        { readonly content: string }
    >;
    "workspace.writeFile": RpcReq<
        WsTarget & { readonly path: string; readonly content: string },
        { readonly written: boolean }
    >;
    "workspace.searchFiles": RpcReq<
        WsTarget & {
            readonly query: string;
            readonly mode?: "filename" | "content" | "all";
            readonly limit?: number;
        },
        readonly WorkspaceFileEntry[]
    >;
    "workspace.gitStatus": RpcReq<WsTarget, GitStatusSnapshot>;
    "workspace.gitDiff": RpcReq<
        WsTarget & {
            readonly mode?: "working" | "staged" | "unstaged";
            readonly staged?: boolean;
            readonly path?: string;
            readonly baseRef?: string;
            readonly ignoreWhitespace?: boolean;
        },
        readonly GitDiffFile[]
    >;
    "workspace.gitStage": RpcReq<WsTarget & { readonly paths?: readonly string[] }, OkRes>;
    "workspace.gitUnstage": RpcReq<WsTarget & { readonly paths?: readonly string[] }, OkRes>;
    "workspace.gitStageHunk": RpcReq<
        WsTarget & { readonly patch: string; readonly unstage?: boolean },
        OkRes
    >;
    "workspace.gitDiscardHunk": RpcReq<WsTarget & { readonly patch: string }, OkRes>;
    "workspace.gitConflictAction": RpcReq<
        WsTarget & { readonly action: "continue" | "abort" },
        OkRes & { readonly operation?: GitConflictOperation }
    >;
    "workspace.runStackedGitAction": RpcReq<
        WsTarget & {
            readonly action: StackedGitActionKind;
            readonly message?: string;
            readonly stageAll?: boolean;
            readonly baseBranch?: string;
            readonly prTitle?: string;
            readonly prBody?: string;
            readonly draft?: boolean;
            readonly driverInstanceId?: string;
            readonly model?: string;
        },
        StackedGitActionResult
    >;
    "workspace.gitSwitchBranch": RpcReq<
        WsTarget & {
            readonly branch: string;
            readonly create?: boolean;
            readonly baseRef?: string;
        },
        OkRes & { readonly branch?: string }
    >;
    "workspace.gitDiscard": RpcReq<
        WsTarget & { readonly paths: readonly string[] },
        { readonly ok: true; readonly discarded: readonly string[] }
    >;
    "workspace.generateCommitMessage": RpcReq<
        WsTarget & {
            readonly staged?: boolean;
            readonly driverInstanceId?: string;
            readonly model?: string;
        },
        { readonly message: string }
    >;
    "workspace.execScript": RpcReq<
        WsTarget & { readonly command: string; readonly timeoutMs?: number },
        { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }
    >;
    "workspace.listTasks": RpcReq<WsTarget, readonly WorkspaceTaskRecord[]>;
    "workspace.startTask": RpcReq<
        WsTarget & { readonly name?: string; readonly command: string },
        WorkspaceTaskRecord
    >;
    "workspace.readTaskOutput": RpcReq<
        { readonly taskId: string; readonly tailBytes?: number },
        { readonly task: WorkspaceTaskRecord; readonly output: string }
    >;
    "workspace.stopTask": RpcReq<
        { readonly taskId: string },
        { readonly stopped: boolean; readonly task?: WorkspaceTaskRecord }
    >;
    "workspace.gitCommit": RpcReq<
        WsTarget & { readonly message: string },
        { readonly sha: string }
    >;
    "workspace.gitPush": RpcReq<WsTarget, OkRes>;
    "workspace.gitBranches": RpcReq<WsTarget, readonly string[]>;
    "workspace.initGit": RpcReq<Pick<WsTarget, "projectId" | "sessionId">, OkRes>;
    "workspace.cloneGit": RpcReq<
        { readonly projectId?: string; readonly repoUrl: string; readonly destPath: string },
        { readonly path: string }
    >;
    "workspace.createPr": RpcReq<
        Sid & {
            readonly title: string;
            readonly body?: string;
            readonly base?: string;
            readonly draft?: boolean;
        },
        LinkedPr
    >;
    "workspace.getPrStatus": RpcReq<Sid & { readonly prRef?: string | number }, LinkedPr>;
    "workspace.getPrChecks": RpcReq<
        WsTarget & { readonly prRef?: string | number },
        {
            readonly prNumber?: number;
            readonly prUrl?: string;
            readonly checks: readonly PrCheckItem[];
        }
    >;
    "workspace.getFailedCheckLogs": RpcReq<
        WsTarget & { readonly runId?: string; readonly prNumber?: number },
        FailedCheckLogsResult
    >;
    "workspace.listWorktrees": RpcOpt<Partial<Pid>, readonly WorktreeInfo[]>;
    "workspace.createWorktree": RpcReq<
        Pid & { readonly sessionId?: string; readonly branch?: string; readonly baseRef?: string },
        WorktreeInfo
    >;
    "workspace.removeWorktree": RpcReq<
        { readonly worktreeId: string; readonly force?: boolean },
        { readonly removed: boolean }
    >;
    "workspace.scanCleanableWorktrees": RpcOpt<Partial<Pid>, readonly CleanableWorktreeReport[]>;
    "workspace.pruneCleanableWorktrees": RpcOpt<
        { readonly worktreeIds?: readonly string[]; readonly projectId?: string },
        PruneWorktreesResult
    >;
    "workspace.listCheckpoints": RpcReq<Sid, readonly CheckpointInfo[]>;
    "workspace.createCheckpoint": RpcReq<Sid & { readonly message?: string }, CheckpointInfo>;
    "workspace.restoreCheckpoint": RpcReq<
        Sid & { readonly ref: string },
        { readonly restored: boolean }
    >;
    "workspace.diffCheckpoints": RpcReq<
        WsTarget & {
            readonly fromRef: string;
            readonly toRef?: string;
            readonly ignoreWhitespace?: boolean;
        },
        readonly GitDiffFile[]
    >;
    "workspace.listInstances": RpcNoArg<readonly JsonObject[]>;
    // memory
    "memory.list": RpcOpt<
        WsTarget & {
            readonly scope?: MemoryScope;
            readonly memoryScopeId?: string;
            readonly limit?: number;
        },
        readonly MemoryEntry[]
    >;
    "memory.upsert": RpcReq<CreateOf<MemoryEntry> & { readonly id?: string }, MemoryEntry>;
    "memory.delete": RpcReq<{ readonly memoryId: string }, DelRes>;
    "memory.search": RpcReq<
        Pick<WsTarget, "projectId" | "sessionId"> & {
            readonly query: string;
            readonly memoryScopeId?: string;
            readonly limit?: number;
        },
        readonly MemoryEntry[]
    >;
    "memory.listScopes": RpcNoArg<readonly string[]>;
    "memory.listPassiveTopics": RpcReq<
        { readonly memoryScopeId: string; readonly limit?: number },
        readonly JsonObject[]
    >;
    "memory.listPassiveEvents": RpcReq<
        { readonly memoryScopeId: string; readonly topicId?: string; readonly limit?: number },
        readonly JsonObject[]
    >;
    "memory.deletePassiveTopic": RpcReq<
        { readonly memoryScopeId: string; readonly topicId: string },
        DelRes
    >;
    // board
    "board.list": RpcReq<Sid & { readonly topic?: string }, readonly BoardPost[]>;
    "board.post": RpcReq<
        Pick<BoardPost, "sessionId" | "topic" | "body" | "authorThreadId">,
        BoardPost
    >;
    "board.delete": RpcReq<{ readonly postId: string }, DelRes>;
    // review
    "review.listComments": RpcReq<Sid, readonly DiffComment[]>;
    "review.addComment": RpcReq<
        Omit<DiffComment, MetaFields | "resolved"> & { readonly sendToAgent?: boolean },
        DiffComment
    >;
    "review.updateComment": RpcReq<
        { readonly commentId: string } & Partial<Pick<DiffComment, "body" | "resolved">>,
        DiffComment
    >;
    "review.deleteComment": RpcReq<{ readonly commentId: string }, DelRes>;
    "review.listPrs": RpcReq<Sid, readonly LinkedPr[]>;
    "review.linkPr": RpcReq<Omit<LinkedPr, MetaFields | "state">, LinkedPr>;
    "review.unlinkPr": RpcReq<{ readonly prId: string }, DelRes>;
    // inbox
    "inbox.update": RpcReq<
        Sid & NullPatch<Omit<SessionInboxState, "sessionId" | "updatedAt">>,
        SessionInboxState
    >;
    // skills
    "skills.list": RpcOpt<Partial<Pid>, readonly SkillInfo[]>;
    "skills.refresh": RpcOpt<Partial<Pid>, readonly SkillInfo[]>;
    "skills.get": RpcReq<
        { readonly name: string; readonly projectId?: string },
        { readonly skill: SkillInfo; readonly content: string }
    >;
    // settings & permissions & prompts
    "settings.get": RpcNoArg<GlobalSettings>;
    "settings.update": RpcReq<Partial<GlobalSettings>, GlobalSettings>;
    "settings.reset": RpcNoArg<GlobalSettings>;
    "permissions.addRule": RpcReq<Omit<PermissionRule, "id" | "createdAt">, PermissionRule>;
    "permissions.updateRule": RpcReq<
        { readonly ruleId: string } & PickPatch<
            PermissionRule,
            "toolPattern" | "commandPattern" | "decision" | "note"
        >,
        PermissionRule
    >;
    "permissions.deleteRule": RpcReq<{ readonly ruleId: string }, DelRes>;
    "prompts.preview": RpcReq<
        Tid & { readonly prompt?: string; readonly driverInstanceId?: string },
        { readonly systemPrompt: string; readonly contextParts: readonly JsonObject[] }
    >;
    // automation
    "automation.listTriggers": RpcOpt<Partial<Sid>, readonly TriggerRecord[]>;
    "automation.createTrigger": RpcReq<
        Omit<CreateOf<TriggerRecord, "enabled" | "isolated">, "lastFiredAt" | "nextFireAt">,
        TriggerRecord
    >;
    "automation.updateTrigger": RpcReq<
        { readonly triggerId: string } & PickPatch<
            TriggerRecord,
            | "name"
            | "enabled"
            | "cronExpression"
            | "intervalMs"
            | "eventType"
            | "callbackSecret"
            | "taskId"
            | "prompt"
            | "isolated"
            | "once"
            | "deliveryMode"
            | "at"
            | "timezone"
            | "activeHours"
            | "idleOnly"
            | "silentWhenOk"
            | "bindingId"
            | "staticText"
        >,
        TriggerRecord
    >;
    "automation.deleteTrigger": RpcReq<{ readonly triggerId: string }, DelRes>;
    "automation.fireTrigger": RpcReq<{ readonly triggerId: string }, { readonly fired: boolean }>;
    // channels
    "channels.listBots": RpcNoArg<readonly BotRecord[]>;
    "channels.createBot": RpcReq<CreateOf<BotRecord, "enabled">, BotRecord>;
    "channels.updateBot": RpcReq<
        { readonly botId: string } & Partial<Pick<BotRecord, "name" | "enabled" | "config">> & {
                readonly profileId?: string | null;
            },
        BotRecord
    >;
    "channels.deleteBot": RpcReq<{ readonly botId: string }, DelRes>;
    "channels.testBot": RpcReq<{ readonly botId: string }, BotTestResult>;
    "channels.getPersona": RpcReq<Sid, SessionPersona | null>;
    "channels.setPersona": RpcReq<
        Sid & { readonly name: string } & PickPatch<
                SessionPersona,
                "description" | "systemPrompt" | "avatar" | "policy" | "enabled"
            >,
        SessionPersona
    >;
    "channels.listBindings": RpcOpt<
        { readonly botId?: string; readonly sessionId?: string },
        readonly ChannelBinding[]
    >;
    "channels.createBinding": RpcReq<
        Omit<ChannelBinding, "id" | "enabled" | "createdAt" | "bindingVersion"> & {
            readonly enabled?: boolean;
        },
        ChannelBinding
    >;
    "channels.updateBinding": RpcReq<
        { readonly bindingId: string } & PickPatch<
            ChannelBinding,
            | "sessionId"
            | "chatType"
            | "label"
            | "replyMode"
            | "inboundEnabled"
            | "outboundEnabled"
            | "policy"
            | "enabled"
            | "memoryScopeId"
            | "profileId"
        >,
        ChannelBinding
    >;
    "channels.deleteBinding": RpcReq<{ readonly bindingId: string }, DelRes>;
    "channels.listProfiles": RpcNoArg<readonly BotProfile[]>;
    "channels.upsertProfile": RpcReq<
        { readonly id?: string; readonly name: string } & PickPatch<
            BotProfile,
            "description" | "systemPrompt" | "avatar" | "defaultMemoryScopeId" | "enabled"
        >,
        BotProfile
    >;
    "channels.deleteProfile": RpcReq<{ readonly profileId: string }, DelRes>;
    "channels.listPrincipals": RpcOpt<
        { readonly botId?: string; readonly role?: BotPrincipalRole },
        readonly BotPrincipalRecord[]
    >;
    "channels.upsertPrincipal": RpcReq<
        {
            readonly id?: string;
            readonly botId: string;
            readonly platformUserId: string;
            readonly role: BotPrincipalRole;
        } & PickPatch<BotPrincipalRecord, "displayName" | "capabilities" | "enabled">,
        BotPrincipalRecord
    >;
    "channels.deletePrincipal": RpcReq<{ readonly principalId: string }, DelRes>;
    "channels.endpointInfo": RpcNoArg<BotEndpointInfo>;
    "channels.listPairings": RpcOpt<{ readonly botId?: string }, readonly BotPairingChallenge[]>;
    "channels.approvePairing": RpcReq<
        {
            readonly code: string;
            readonly role?: BotPrincipalRole;
            readonly displayName?: string;
            readonly sessionId?: string;
        },
        {
            readonly ok: boolean;
            readonly principal?: BotPrincipalRecord;
            readonly binding?: ChannelBinding;
            readonly error?: string;
        }
    >;
    "channels.revokePairing": RpcReq<{ readonly code: string }, { readonly revoked: boolean }>;
    "channels.listOutbox": RpcOpt<
        {
            readonly botId?: string;
            readonly status?: BotOutboxStatus;
            readonly turnId?: string;
            readonly limit?: number;
        },
        readonly BotOutboxRecord[]
    >;
    "channels.redeliverOutbox": RpcReq<
        { readonly outboxId: string },
        {
            readonly ok: boolean;
            readonly status: BotOutboxStatus | "not_found";
            readonly error?: string;
        }
    >;
    "channels.discoverChats": RpcReq<{ readonly botId: string }, readonly DiscoveredChat[]>;
    "channels.listInbox": RpcOpt<
        {
            readonly botId?: string;
            readonly status?: BotInboxStatus;
            readonly limit?: number;
        },
        readonly BotInboxRecord[]
    >;
    "channels.getQuotaUsage": RpcReq<{ readonly botId: string }, BotQuotaUsage>;
    "channels.getE2eeStatus": RpcReq<{ readonly botId: string }, MatrixE2eeStatus>;
    "channels.resolveVerification": RpcReq<
        { readonly botId: string; readonly transactionId: string; readonly accept: boolean },
        { readonly ok: boolean; readonly detail: string }
    >;
    // search & export
    "search.query": RpcReq<
        Pick<WsTarget, "projectId" | "sessionId"> & {
            readonly query: string;
            readonly includeMemories?: boolean;
            readonly limit?: number;
        },
        SearchQueryResult
    >;
    "export.transcript": RpcReq<
        Sid & { readonly threadId?: string; readonly format: "jsonl" | "md" },
        ExportTranscriptResult
    >;
}

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]["result"];

export type RpcNamespace<Prefix extends string, Opts = unknown> = {
    readonly [
        K in RpcMethodName as K extends `${Prefix}.${infer M}` ? M : never
    ]: RpcMethods[K] extends {
        readonly params: undefined;
        readonly result: infer R;
    }
        ? (opts?: Opts) => Promise<R>
        : RpcMethods[K] extends {
                readonly params: infer P;
                readonly optional: true;
                readonly result: infer R;
            }
          ? (params?: P, opts?: Opts) => Promise<R>
          : RpcMethods[K] extends { readonly params: infer P; readonly result: infer R }
            ? (params: P, opts?: Opts) => Promise<R>
            : never;
};

export type ZeroArgRpcMethod = {
    [K in RpcMethodName]: RpcMethods[K] extends RpcNoArg<unknown> ? K : never;
}[RpcMethodName];

const ZERO_ARG_RPC_METHOD_MAP: Record<ZeroArgRpcMethod, true> = {
    "sync.bootstrap": true,
    "providers.listQuotas": true,
    "workspace.listInstances": true,
    "memory.listScopes": true,
    "settings.get": true,
    "settings.reset": true,
    "channels.listBots": true,
    "channels.listProfiles": true,
    "channels.endpointInfo": true,
};

export const ZERO_ARG_RPC_METHODS: ReadonlySet<RpcMethodName> = new Set(
    Object.keys(ZERO_ARG_RPC_METHOD_MAP) as ZeroArgRpcMethod[],
);
