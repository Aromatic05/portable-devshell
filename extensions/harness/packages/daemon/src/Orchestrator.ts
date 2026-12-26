import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";

import {
    BridgeToolSurface,
    isControlOfflineError,
    resolveEffectiveAllowedInstances,
    type ControlBridgeSession,
    type ControlClientLike,
    type ControlInstanceInfo,
} from "@portable-devshell/harness-bridge-devshell";
import {
    attenuatePermissionPolicy,
    createChildAgentPath,
    createMainAgentPath,
    evaluatePermissionRules,
    generateSessionId,
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
    suggestPermissionRule,
    type AgentInteractInput,
    type AgentInteractResult,
    type AgentManageInput,
    type AgentManageResult,
    type AgentSpawnInput,
    type AgentSpawnResult,
    type ApprovalDecision,
    type ApprovalProfile,
    type ApprovalRecord,
    type ApprovalSource,
    type AttachmentRecord,
    type AttachmentRef,
    type BoardPostRecord,
    type BotConfigRecord,
    type BotPersona,
    type CapabilityBoundary,
    type ChannelReplyMode,
    type ChannelSendInput,
    type ChannelSendResult,
    type DiffCommentRecord,
    type DiffFileRecord,
    type DirectoryBrowseResponse,
    type DirectoryEntry,
    type DriverInstanceConfig,
    type DriverKind,
    type DriverStatusEntry,
    type EffectivePermissionPolicy,
    type EventMatcher,
    type ExecutionMode,
    type HarnessCommand,
    type HarnessEventMatch,
    type InstanceStatusEntry,
    type InteractMode,
    type JsonValue,
    type McpToolExposureMode,
    type MemoryRecord,
    type PermissionRule,
    type ProjectRecord,
    type ReasoningEffort,
    type RunState,
    type ScheduleRecord,
    type SessionChannelBinding,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type SuggestedPermissionRule,
    type ThreadDetailSnapshot,
    type ThreadDiffQueryOptions,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type ToolCallStepItem,
    type ToolDiscoveryMode,
    type TriggerRecord,
    type TurnRecord,
    type UserQuestionRecord,
    type VcsBranchInfo,
    type VcsMutationResult,
    type VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import { AcpDriver } from "@portable-devshell/harness-driver-acp";
import { ClaudeCodeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import {
    DriverCapabilityError,
    DriverRegistry,
    assertCapabilities,
    buildDevShellContextBlock,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnEvent,
    type DriverUserInputRequest,
    type DriverUserInputResponse,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";

import {
    ChannelManager,
    WebhookChannelAdapter,
    type InboundChannelMessageInput,
    type InboundChannelMessageRouteResult,
} from "./ChannelManager.js";
import { normalizeApprovalDecision, validateHarnessCommand } from "./CommandValidation.js";
import { EffectWorker } from "./EffectWorker.js";
import {
    EventKernel,
    computeTriggerInitialNextFireAt,
    parseTaskInspectToolResult,
    type TaskInspectObservation,
    type TaskInspector,
} from "./EventKernel.js";
import { EventStore, orderDriverConfigs } from "./EventStore.js";
import { ProviderStatusStore } from "./ProviderStatusStore.js";
import {
    ScopedMcpBridge,
    type BridgeBoundChannelInfo,
    type BridgeMemoryUpsertInput,
    type BridgeScopeGrant,
    type BridgeTriggerUpsertInput,
    type BridgeTriggerUpsertResult,
} from "./ScopedMcpBridge.js";
import { SkillScanner } from "./SkillScanner.js";
import { UsageQuotaManager, usageRefreshResultToJson } from "./UsageQuotaManager.js";
import {
    VcsService,
    parseGitDiffPatches,
    validateGitCloneUrl,
    validateGitRefName,
    validateVcsRelativePaths,
} from "./VcsService.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_AGENT_DEPTH = 2;
export const DEFAULT_MAX_AUTO_WAKEUPS = 16;
const MAX_WAKEUP_SUMMARY_CHARS = 4_000;
const INSTANCE_CACHE_TTL_MS = 15_000;
const MAX_WORKSPACE_FILE_READ_BYTES = 256 * 1024;
const MAX_WORKSPACE_BFS_ENTRIES = 20_000;
const TERMINAL_EXEC_TIMEOUT_MS = 30_000;
const TERMINAL_EXEC_MAX_BUFFER = 2 * 1024 * 1024;

const IGNORED_WORKSPACE_DIRS: ReadonlySet<string> = new Set([
    ".git",
    "node_modules",
    "dist",
    ".next",
    "target",
    ".harness-worktrees",
]);

export interface ResolvedInstanceLocality {
    readonly isLocalHost: boolean;
    readonly resolvedName: string;
    readonly kind?: string;
    readonly homeDirectory?: string;
}

function shellSingleQuote(value: string): string {
    return `'${value.replace(/'/gu, "'\\''")}'`;
}

function isPathInsideDirectory(rootDir: string, candidatePath: string): boolean {
    const rel = relative(rootDir, candidatePath);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isSafeRepoDirName(name: string): boolean {
    const trimmed = name.trim();
    return (
        trimmed.length > 0 &&
        trimmed !== "." &&
        trimmed !== ".." &&
        !trimmed.includes("/") &&
        !trimmed.includes("\\") &&
        !trimmed.includes("\0")
    );
}

function deriveRepoNameFromUrl(url: string): string {
    const cleaned = url.trim().replace(/\/+$/u, "");
    const slashIdx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf(":"));
    const lastSeg = slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
    const stripped = lastSeg.replace(/\.git$/iu, "").trim();
    return isSafeRepoDirName(stripped) ? stripped : "repo";
}

function expandTildePath(
    rawPath: string | undefined,
    homePath: string,
    isPosixRemote: boolean,
): string {
    const trimmed = rawPath?.trim() ?? "";
    if (trimmed === "" || trimmed === "~") {
        return homePath;
    }
    if (trimmed.startsWith("~/")) {
        const rest = trimmed.slice(2);
        return isPosixRemote ? posix.join(homePath, rest) : join(homePath, rest);
    }
    return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class OrchestratorError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "OrchestratorError";
        this.code = code;
    }
}

export interface ApprovalRequestInput {
    readonly threadId: string;
    readonly threadPath: string;
    readonly turnId?: string;
    readonly source: ApprovalSource;
    readonly toolName: string;
    readonly summary: string;
    readonly input?: JsonValue;
    readonly suggestedRule?: SuggestedPermissionRule;
    readonly signal?: AbortSignal;
}

export interface ApprovalResolveRuleOptions {
    readonly rulePattern?: string;
    readonly ruleLabel?: string;
}

interface PendingApprovalEntry {
    readonly approval: ApprovalRecord;
    readonly resolve: (decision: ApprovalDecision) => void;
    readonly cleanup: () => void;
}

interface QueuedTurnOverrides {
    readonly executionMode?: ExecutionMode;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
}

interface TurnInboundChannelContext {
    readonly channelId: string;
    readonly bindingId: string;
    readonly chatId?: string;
    readonly replyMode: ChannelReplyMode;
}

interface QueuedTurnEntry {
    turn: TurnRecord;
    readonly abortEpoch: number;
    readonly overrides?: QueuedTurnOverrides;
    readonly attachments?: readonly (AttachmentRecord | AttachmentRef)[];
    readonly suppressUserItem?: boolean;
    readonly inboundChannelContext?: TurnInboundChannelContext;
}

function sanitizeWorktreeName(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
    return cleaned.length > 0 ? cleaned.slice(0, 48) : "agent";
}

function isMockDriverConfig(cfg: DriverInstanceConfig): boolean {
    return cfg.apiProtocol === "mock" || cfg.model === "native-mock";
}

function normalizeAttachments(
    attachments?: readonly (AttachmentRecord | AttachmentRef)[],
): AttachmentRecord[] | undefined {
    if (!attachments || attachments.length === 0) return undefined;
    return attachments.map((att, idx) => ({
        id: att.id ?? `att-${idx}`,
        name: att.name,
        mimeType: att.mimeType ?? "application/octet-stream",
        size: att.size ?? 0,
        ...(att.path !== undefined ? { path: att.path } : {}),
        ...(att.url !== undefined ? { url: att.url } : {}),
        ...(att.previewDataUrl !== undefined ? { previewDataUrl: att.previewDataUrl } : {}),
    }));
}

/**
 * Unified Approval Queue normalizing driver-native and DevShell Bridge
 * permission requests into a single persisted ApprovalRecord flow (INV-8).
 */
export class ApprovalQueue {
    readonly #store: EventStore;
    readonly #pending = new Map<string, PendingApprovalEntry>();
    readonly #sessionApproved = new Map<string, Set<string>>();

    constructor(store: EventStore) {
        this.#store = store;
    }

    isSessionApproved(threadId: string, toolName: string): boolean {
        return this.#sessionApproved.get(threadId)?.has(toolName) === true;
    }

    clearThreadSessionApprovals(threadId: string): void {
        this.#sessionApproved.delete(threadId);
    }

    async requestApproval(
        req: ApprovalRequestInput,
        signal?: AbortSignal,
    ): Promise<ApprovalDecision> {
        const thread = this.#store.getThread(req.threadId);
        if (thread) {
            const effectiveRules = this.#store.listEffectivePermissionRules(
                thread.projectId,
                thread.id,
            );
            const ruleMatch = evaluatePermissionRules(effectiveRules, req.toolName, req.input);
            if (ruleMatch === "deny") {
                return "deny";
            }
            if (ruleMatch === "allow") {
                return "approve_rule";
            }
        }

        if (this.isSessionApproved(req.threadId, req.toolName)) {
            return "approve_session";
        }

        const effectiveSignal =
            req.signal !== undefined && signal !== undefined
                ? AbortSignal.any([req.signal, signal])
                : (signal ?? req.signal);
        if (effectiveSignal?.aborted) {
            return "deny";
        }

        const now = new Date().toISOString();
        const approvalId = randomUUID();
        const suggestedRule = req.suggestedRule ?? suggestPermissionRule(req.toolName, req.input);
        const approval: ApprovalRecord = {
            id: approvalId,
            threadId: req.threadId,
            threadPath: req.threadPath,
            ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
            source: req.source,
            toolName: req.toolName,
            summary: req.summary,
            ...(req.input !== undefined ? { input: req.input } : {}),
            suggestedRule,
            status: "pending",
            createdAt: now,
        };

        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: req.threadId,
        };

        this.#store.appendEvent({ type: "approval.requested", approval }, scope);

        if (req.turnId) {
            this.#store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "approval",
                        id: `approval-item:${approvalId}`,
                        threadId: req.threadId,
                        turnId: req.turnId,
                        seq: this.#store.nextItemSeq(req.threadId),
                        approvalId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        ...(req.input !== undefined ? { input: req.input } : {}),
                        status: "pending",
                        createdAt: now,
                    },
                },
                scope,
            );
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: req.threadId,
                    turnId: req.turnId,
                    state: "waiting_approval",
                },
                scope,
            );
        }

        return await new Promise<ApprovalDecision>((resolveDecision) => {
            const onAbort = () => {
                const entry = this.#pending.get(approvalId);
                if (!entry) return;
                this.#pending.delete(approvalId);
                entry.cleanup();
                const expired: ApprovalRecord = {
                    ...entry.approval,
                    status: "expired",
                    reason: "Turn aborted while awaiting approval",
                    resolvedAt: new Date().toISOString(),
                };
                this.#store.appendEvent({ type: "approval.resolved", approval: expired }, scope);
                resolveDecision("deny");
            };

            effectiveSignal?.addEventListener("abort", onAbort, { once: true });

            this.#pending.set(approvalId, {
                approval,
                resolve: resolveDecision,
                cleanup: () => {
                    effectiveSignal?.removeEventListener("abort", onAbort);
                },
            });
        });
    }

    resolveApproval(
        approvalId: string,
        rawDecision: ApprovalDecision,
        reason?: string,
        ruleOptions?: ApprovalResolveRuleOptions,
    ): ApprovalRecord {
        const decision = normalizeApprovalDecision(rawDecision);
        const stored = this.#store.getApproval(approvalId);
        if (!stored) {
            throw new OrchestratorError(
                "approval.not_found",
                `Approval "${approvalId}" not found.`,
            );
        }
        if (stored.status !== "pending") {
            throw new OrchestratorError(
                "approval.already_resolved",
                `Approval "${approvalId}" is already ${stored.status}.`,
            );
        }

        const resolvedAt = new Date().toISOString();
        const thread = this.#store.getThread(stored.threadId);
        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: stored.threadId,
        };

        if (decision === "approve_session") {
            let set = this.#sessionApproved.get(stored.threadId);
            if (!set) {
                set = new Set();
                this.#sessionApproved.set(stored.threadId, set);
            }
            set.add(stored.toolName);
        } else if (decision === "approve_rule" || decision === "approve_project_rule") {
            const isProjectScope = decision === "approve_project_rule" && thread !== undefined;
            const pattern = ruleOptions?.rulePattern ?? stored.suggestedRule?.pattern;
            const label =
                ruleOptions?.ruleLabel ?? stored.suggestedRule?.label ?? `Allow ${stored.toolName}`;
            const rule: PermissionRule = {
                id: randomUUID(),
                scope: isProjectScope ? "project" : "session",
                ...(thread !== undefined ? { projectId: thread.projectId } : {}),
                ...(!isProjectScope ? { threadId: stored.threadId } : {}),
                toolName: stored.toolName,
                ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
                action: "allow",
                label,
                createdAt: resolvedAt,
            };
            this.#store.upsertPermissionRule(rule);
            if (thread) {
                this.#store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.#store.listEffectivePermissionRules(
                            thread.projectId,
                            thread.id,
                        ),
                    },
                    scope,
                );
            }
        }

        const updated: ApprovalRecord = {
            ...stored,
            status: decision === "deny" ? "denied" : "approved",
            decision,
            ...(reason !== undefined ? { reason } : {}),
            resolvedAt,
        };

        this.#store.appendEvent({ type: "approval.resolved", approval: updated }, scope);

        if (
            stored.turnId &&
            thread?.runState === "waiting_approval" &&
            this.#store.listPendingApprovals(stored.threadId).length === 0
        ) {
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: stored.threadId,
                    turnId: stored.turnId,
                    state: "running",
                },
                scope,
            );
        }

        const pending = this.#pending.get(approvalId);
        if (pending) {
            this.#pending.delete(approvalId);
            pending.cleanup();
            pending.resolve(decision);
        }

        return updated;
    }

    cancelAll(): void {
        const entries = [...this.#pending.values()];
        this.#pending.clear();
        for (const entry of entries) {
            entry.cleanup();
            entry.resolve("deny");
        }
    }
}

export interface QuestionRequestInput {
    readonly threadId: string;
    readonly turnId: string;
    readonly request: DriverUserInputRequest;
    readonly signal?: AbortSignal;
}

export interface QuestionAnswerInput {
    readonly questionId: string;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
    readonly cancelled?: boolean;
}

interface PendingQuestionEntry {
    readonly question: UserQuestionRecord;
    readonly resolve: (response: DriverUserInputResponse) => void;
    readonly cleanup: () => void;
}

export class QuestionQueue {
    readonly #store: EventStore;
    readonly #pending = new Map<string, PendingQuestionEntry>();

    constructor(store: EventStore) {
        this.#store = store;
    }

    async requestUserInput(input: QuestionRequestInput): Promise<DriverUserInputResponse> {
        if (input.signal?.aborted) {
            return { cancelled: true };
        }

        const thread = this.#store.getThread(input.threadId);
        const now = new Date().toISOString();
        const questionId = randomUUID();
        const question: UserQuestionRecord = {
            id: questionId,
            threadId: input.threadId,
            turnId: input.turnId,
            source: input.request.source ?? "driver",
            prompt: input.request.prompt,
            ...(input.request.header !== undefined ? { header: input.request.header } : {}),
            ...(input.request.options !== undefined ? { options: input.request.options } : {}),
            ...(input.request.multiSelect !== undefined
                ? { multiSelect: input.request.multiSelect }
                : {}),
            ...(input.request.allowFreeText !== undefined
                ? { allowFreeText: input.request.allowFreeText }
                : {}),
            status: "pending",
            createdAt: now,
        };

        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: input.threadId,
        };

        this.#store.appendEvent({ type: "question.requested", question }, scope);

        return await new Promise<DriverUserInputResponse>((resolveResponse) => {
            const onAbort = () => {
                const entry = this.#pending.get(questionId);
                if (!entry) return;
                this.#pending.delete(questionId);
                entry.cleanup();
                const cancelled: UserQuestionRecord = {
                    ...entry.question,
                    status: "cancelled",
                    resolvedAt: new Date().toISOString(),
                };
                this.#store.appendEvent({ type: "question.resolved", question: cancelled }, scope);
                resolveResponse({ cancelled: true });
            };

            input.signal?.addEventListener("abort", onAbort, { once: true });

            this.#pending.set(questionId, {
                question,
                resolve: resolveResponse,
                cleanup: () => {
                    input.signal?.removeEventListener("abort", onAbort);
                },
            });
        });
    }

    answerQuestion(input: QuestionAnswerInput): UserQuestionRecord {
        const stored = this.#store.getQuestion(input.questionId);
        if (!stored) {
            throw new OrchestratorError(
                "question.not_found",
                `Question "${input.questionId}" not found.`,
            );
        }
        if (stored.status !== "pending") {
            throw new OrchestratorError(
                "question.already_resolved",
                `Question "${input.questionId}" is already ${stored.status}.`,
            );
        }

        const isCancelled = input.cancelled === true;
        const resolvedAt = new Date().toISOString();
        const thread = this.#store.getThread(stored.threadId);
        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: stored.threadId,
        };

        const updated: UserQuestionRecord = {
            ...stored,
            status: isCancelled ? "cancelled" : "answered",
            ...(!isCancelled && input.selectedOptionIds !== undefined
                ? { selectedOptionIds: [...input.selectedOptionIds] }
                : {}),
            ...(!isCancelled && input.answer !== undefined ? { answer: input.answer } : {}),
            resolvedAt,
        };

        this.#store.appendEvent({ type: "question.resolved", question: updated }, scope);

        const pending = this.#pending.get(input.questionId);
        if (pending) {
            this.#pending.delete(input.questionId);
            pending.cleanup();
            pending.resolve({
                cancelled: isCancelled,
                ...(!isCancelled && input.selectedOptionIds !== undefined
                    ? { selectedOptionIds: [...input.selectedOptionIds] }
                    : {}),
                ...(!isCancelled && input.answer !== undefined ? { answer: input.answer } : {}),
            });
        }

        return updated;
    }

    cancelThreadQuestions(threadId: string): void {
        const matching: PendingQuestionEntry[] = [];
        for (const [id, entry] of this.#pending.entries()) {
            if (entry.question.threadId === threadId) {
                this.#pending.delete(id);
                matching.push(entry);
            }
        }
        if (matching.length === 0) return;
        const thread = this.#store.getThread(threadId);
        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId,
        };
        const resolvedAt = new Date().toISOString();
        for (const entry of matching) {
            entry.cleanup();
            const cancelled: UserQuestionRecord = {
                ...entry.question,
                status: "cancelled",
                resolvedAt,
            };
            this.#store.appendEvent({ type: "question.resolved", question: cancelled }, scope);
            entry.resolve({ cancelled: true });
        }
    }

    cancelAll(): void {
        const entries = [...this.#pending.values()];
        this.#pending.clear();
        for (const entry of entries) {
            entry.cleanup();
            entry.resolve({ cancelled: true });
        }
    }
}

export interface HarnessOrchestratorOptions {
    readonly store: EventStore;
    readonly effects?: EffectWorker;
    readonly registry?: DriverRegistry;
    readonly vcs?: VcsService;
    readonly controlClient?: ControlClientLike;
    readonly dataDir?: string;
    readonly maxAgentDepth?: number;
    readonly maxAutoWakeups?: number;
    readonly bridgeEndpointUrl?: string;
    readonly scheduleTickIntervalMs?: number;
    readonly autoStartSchedules?: boolean;
    readonly registerDefaultWebhook?: boolean;
    readonly defaultWebhookSecret?: string;
    readonly homeDir?: string;
    readonly providerProbeTimeoutMs?: number;
    readonly backgroundRefreshDelayMs?: number;
    readonly autoBackgroundRefresh?: boolean;
    readonly usageCooldownMs?: number;
    readonly usageMinCooldownMs?: number;
    readonly usageNow?: () => number;
    readonly eventWaitHeartbeatMs?: number;
    readonly taskPollInitialMs?: number;
    readonly taskPollMaxMs?: number;
    readonly taskInspector?: TaskInspector;
    readonly channelFetch?: typeof fetch;
    readonly disableTelegramPolling?: boolean;
}

export class HarnessOrchestrator {
    readonly store: EventStore;
    readonly effects: EffectWorker;
    readonly registry: DriverRegistry;
    readonly vcs: VcsService;
    readonly approvals: ApprovalQueue;
    readonly questions: QuestionQueue;
    readonly bridge: ScopedMcpBridge;
    readonly channels: ChannelManager;
    readonly eventKernel: EventKernel;
    readonly usageQuota: UsageQuotaManager;
    readonly providerStatus: ProviderStatusStore;
    readonly skillScanner: SkillScanner;

    readonly #controlClient?: ControlClientLike;
    readonly #dataDir: string;
    readonly #maxAgentDepth: number;
    readonly #maxAutoWakeups: number;
    readonly #autoBackgroundRefresh: boolean;
    readonly #activeTurnControllers = new Map<string, AbortController>();
    readonly #activeTurnIds = new Map<string, string>();
    readonly #activeToolSurfaces = new Map<string, BridgeToolSurface>();
    readonly #turnInboundChannelContext = new Map<string, TurnInboundChannelContext>();
    readonly #turnOutboundSends = new Map<string, Set<string>>();
    readonly #busyThreads = new Set<string>();
    readonly #pendingDriverTurns = new Map<string, number>();
    readonly #activeExecThreads = new Set<string>();
    readonly #abortEpochs = new Map<string, number>();
    readonly #queuedTurnsByThread = new Map<string, QueuedTurnEntry[]>();
    readonly #autoWakeupCounts = new Map<string, number>();
    readonly #threadAvailableCommands = new Map<string, readonly SlashCommandDescriptor[]>();
    readonly #threadToolSurfaceStats = new Map<string, ThreadToolSurfaceStats>();
    #instanceCache?: {
        expiresAt: number;
        entries: ControlInstanceInfo[];
        controlConnected: boolean;
    };
    #lastBroadcastInstancesKey?: string;
    #bridgeEndpointUrl?: string;

    constructor(options: HarnessOrchestratorOptions) {
        this.store = options.store;
        this.effects = options.effects ?? new EffectWorker();
        this.registry = options.registry ?? new DriverRegistry();
        this.#controlClient = options.controlClient;
        this.#dataDir = options.dataDir ?? join(tmpdir(), "devshell-harness-data");
        this.vcs =
            options.vcs ?? new VcsService({ worktreesRoot: join(this.#dataDir, "worktrees") });
        this.#maxAgentDepth = options.maxAgentDepth ?? DEFAULT_MAX_AGENT_DEPTH;
        this.#maxAutoWakeups = options.maxAutoWakeups ?? DEFAULT_MAX_AUTO_WAKEUPS;
        this.#autoBackgroundRefresh = options.autoBackgroundRefresh ?? true;
        this.#bridgeEndpointUrl = options.bridgeEndpointUrl;

        // Register first-party drivers if caller did not supply overrides
        if (!this.registry.has("native")) {
            this.registry.register(new NativeDriver());
        }
        if (!this.registry.has("claude")) {
            this.registry.register(new ClaudeCodeDriver());
        }
        if (!this.registry.has("codex")) {
            this.registry.register(new CodexDriver());
        }
        if (!this.registry.has("acp")) {
            this.registry.register(new AcpDriver());
        }

        this.usageQuota = new UsageQuotaManager({
            dataDir: this.#dataDir,
            ...(options.usageCooldownMs !== undefined
                ? { cooldownMs: options.usageCooldownMs }
                : {}),
            ...(options.usageMinCooldownMs !== undefined
                ? { minCooldownMs: options.usageMinCooldownMs }
                : {}),
            ...(options.usageNow !== undefined ? { now: options.usageNow } : {}),
        });

        this.providerStatus = new ProviderStatusStore({
            dataDir: this.#dataDir,
            store: this.store,
            registry: this.registry,
            usageQuota: this.usageQuota,
            ...(options.providerProbeTimeoutMs !== undefined
                ? { probeTimeoutMs: options.providerProbeTimeoutMs }
                : {}),
            ...(options.backgroundRefreshDelayMs !== undefined
                ? { backgroundRefreshDelayMs: options.backgroundRefreshDelayMs }
                : {}),
        });

        this.skillScanner = new SkillScanner({
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        });

        this.approvals = new ApprovalQueue(this.store);
        this.questions = new QuestionQueue(this.store);

        this.eventKernel = new EventKernel({
            store: this.store,
            onTriggerFire: async (trigger, matches) => {
                await this.#deliverTriggerEvent(trigger, matches);
            },
            inspectTask:
                options.taskInspector ??
                (async (params) => await this.#inspectTaskForThread(params)),
            resolveAgentThread: (callerThreadId, agentRef) =>
                this.#resolveAgentThreadForKernel(callerThreadId, agentRef),
            ...(options.eventWaitHeartbeatMs !== undefined
                ? { heartbeatIntervalMs: options.eventWaitHeartbeatMs }
                : {}),
            ...(options.taskPollInitialMs !== undefined
                ? { taskPollInitialMs: options.taskPollInitialMs }
                : {}),
            ...(options.taskPollMaxMs !== undefined
                ? { taskPollMaxMs: options.taskPollMaxMs }
                : {}),
        });

        this.bridge = new ScopedMcpBridge({
            store: this.store,
            spawnAgent: async (scope, input) => await this.#bridgeSpawnAgent(scope, input),
            interactAgent: async (scope, target, input) =>
                await this.#bridgeInteractAgent(scope, target, input),
            manageAgent: async (scope, target, input) =>
                await this.#bridgeManageAgent(scope, target, input),
            upsertMemory: async (scope, input) => this.#bridgeUpsertMemory(scope, input),
            postBoard: async (scope, title, content) =>
                this.#bridgePostBoard(scope, title, content),
            waitForEvents: async (scope, input, signal, onProgress) =>
                await this.eventKernel.waitForEvents({
                    threadId: scope.threadId,
                    sid: scope.sid,
                    selfPath: scope.selfPath,
                    events: input.events,
                    ...(input.match !== undefined ? { match: input.match } : {}),
                    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
                    signal,
                    ...(onProgress !== undefined ? { onProgress } : {}),
                }),
            upsertTrigger: async (scope, input) => this.#bridgeUpsertTrigger(scope, input),
            listTriggers: (scope) => this.store.listTriggers({ threadId: scope.threadId }),
            deleteTrigger: async (scope, triggerId) => this.#bridgeDeleteTrigger(scope, triggerId),
            listBoundChannels: (scope) => this.#bridgeListBoundChannels(scope),
            sendChannelMessage: async (scope, input) =>
                await this.#bridgeSendChannelMessage(scope, input),
            isLocalInstance: async (instanceName) =>
                (await this.resolveInstanceLocality(instanceName)).isLocalHost,
            getEffectivePolicy: (scope) => {
                const thread = this.store.getThread(scope.threadId);
                if (thread) {
                    return this.getEffectivePermissionPolicy(thread);
                }
                const globalSettings = this.store.getGlobalSettings();
                return (
                    scope.policy ?? {
                        approvalProfile:
                            scope.approvalProfile ?? globalSettings.defaultApprovalProfile,
                        boundary: {
                            executionMode: scope.executionMode,
                            ...(scope.allowedInstances !== undefined
                                ? { allowedInstances: scope.allowedInstances }
                                : {}),
                            workspaceScope: "project-root",
                            canSpawn: scope.canSpawn,
                            maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
                        },
                        rules: this.store.listEffectivePermissionRules(
                            scope.projectId,
                            scope.threadId,
                        ),
                    }
                );
            },
            requestBridgeApproval: async (scope, req) => {
                const activeController = this.#activeTurnControllers.get(scope.threadId);
                const activeThread = this.store.getThread(scope.threadId);
                return await this.approvals.requestApproval(
                    {
                        threadId: scope.threadId,
                        threadPath: scope.selfPath,
                        ...(activeController !== undefined && activeThread?.lastTurnId !== undefined
                            ? { turnId: activeThread.lastTurnId }
                            : {}),
                        source: "bridge",
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        ...(req.suggestedRule !== undefined
                            ? { suggestedRule: req.suggestedRule }
                            : {}),
                    },
                    activeController?.signal,
                );
            },
        });

        this.channels = new ChannelManager(
            this.store,
            this.effects,
            async (command) => await this.handleCommand(command),
            {
                tickIntervalMs: options.scheduleTickIntervalMs,
                autoStartTimer: options.autoStartSchedules ?? false,
                ...(options.channelFetch !== undefined ? { fetch: options.channelFetch } : {}),
                ...(options.disableTelegramPolling !== undefined
                    ? { disableTelegramPolling: options.disableTelegramPolling }
                    : {}),
                onInboundChannelMessage: async (input) =>
                    await this.#handleInboundChannelMessage(input),
            },
        );

        // B-1: NEVER auto-register an unauthenticated default webhook.
        const webhookSecret = options.defaultWebhookSecret?.trim();
        if (options.registerDefaultWebhook === true && webhookSecret && webhookSecret.length > 0) {
            this.channels.registerAdapter(
                new WebhookChannelAdapter({
                    id: "default-webhook",
                    name: "Inbound Webhook",
                    secret: webhookSecret,
                }),
            );
        }
    }

    get dataDir(): string {
        return this.#dataDir;
    }

    isControlConnected(): boolean {
        return this.#controlClient?.isConnected() ?? false;
    }

    setBridgeEndpointUrl(url: string): void {
        this.#bridgeEndpointUrl = url;
    }

    async start(): Promise<void> {
        this.store.recoverInterruptedRuns();
        await this.providerStatus.hydrate();
        if (this.#autoBackgroundRefresh) {
            this.providerStatus.scheduleBackgroundRefresh();
        }
        await this.channels.start();
        this.eventKernel.start();
    }

    async close(): Promise<void> {
        this.eventKernel.close();
        this.providerStatus.close();
        await this.channels.stop();
        this.approvals.cancelAll();
        this.questions.cancelAll();
        for (const [threadId, controller] of this.#activeTurnControllers.entries()) {
            this.#bumpAbortEpoch(threadId);
            controller.abort();
        }
        this.#activeTurnControllers.clear();
        this.#activeTurnIds.clear();
        this.#activeToolSurfaces.clear();
        this.#turnInboundChannelContext.clear();
        this.#turnOutboundSends.clear();
        this.#busyThreads.clear();
        this.#pendingDriverTurns.clear();
        this.#queuedTurnsByThread.clear();
        this.#threadToolSurfaceStats.clear();
        await this.effects.close();
        await this.registry.disposeAll();
    }

    // ---- Effective Permission Policy ----

    #resolveExposureMode(
        driverKind: DriverKind,
        toolDiscoveryMode: ToolDiscoveryMode,
    ): McpToolExposureMode {
        if (toolDiscoveryMode === "eager" || driverKind === "claude") {
            return "eager";
        }
        return "deferred-proxy";
    }

    #resolveEffectiveAllowedInstances(
        project: ProjectRecord | undefined,
        primaryInstance: string,
        boundaryAllowedInstances?: readonly string[],
    ): readonly string[] | undefined {
        const normalizedPrimary = primaryInstance.trim() || "local";
        const projectLevel =
            project?.attachedEnvironments !== undefined
                ? resolveEffectiveAllowedInstances(
                      project.allowedInstances,
                      project.attachedEnvironments,
                      normalizedPrimary,
                  )
                : project?.allowedInstances !== undefined
                  ? [...project.allowedInstances]
                  : undefined;

        if (boundaryAllowedInstances === undefined) {
            return projectLevel;
        }
        if (projectLevel === undefined) {
            return [...boundaryAllowedInstances];
        }
        const projectSet = new Set(projectLevel.map((name) => name.trim()).filter(Boolean));
        const filtered: string[] = [];
        const seen = new Set<string>();
        for (const candidate of boundaryAllowedInstances) {
            const trimmed = candidate.trim();
            if (trimmed.length > 0 && projectSet.has(trimmed) && !seen.has(trimmed)) {
                seen.add(trimmed);
                filtered.push(trimmed);
            }
        }
        return filtered;
    }

    getEffectivePermissionPolicy(thread: ThreadRecord): EffectivePermissionPolicy {
        const globalSettings = this.store.getGlobalSettings();
        const project = this.store.getProject(thread.projectId);
        const driverConfig = this.store.getDriverConfig(thread.driverInstanceId);
        const parsedPath = parseAgentPath(thread.path);
        const currentDepth = Math.max(0, parsedPath.segments.length - 1);

        const approvalProfile: ApprovalProfile =
            thread.approvalProfile ??
            project?.defaultApprovalProfile ??
            driverConfig?.defaultApprovalProfile ??
            globalSettings.defaultApprovalProfile;

        const baseExecutionMode: ExecutionMode =
            thread.executionMode ??
            project?.defaultExecutionMode ??
            driverConfig?.defaultExecutionMode ??
            globalSettings.defaultExecutionMode;

        const effectiveAllowedInstances = this.#resolveEffectiveAllowedInstances(
            project,
            thread.target.instance,
            thread.capabilityBoundary?.allowedInstances,
        );

        const defaultBoundary: CapabilityBoundary = {
            executionMode: baseExecutionMode,
            ...(effectiveAllowedInstances !== undefined
                ? { allowedInstances: effectiveAllowedInstances }
                : {}),
            workspaceScope: thread.target.worktree ? "worktree-only" : "project-root",
            canSpawn: currentDepth < this.#maxAgentDepth,
            maxDepth: Math.max(0, this.#maxAgentDepth - currentDepth),
            maxAutoWakeups: this.#maxAutoWakeups,
        };

        const boundary: CapabilityBoundary = thread.capabilityBoundary
            ? {
                  ...defaultBoundary,
                  ...thread.capabilityBoundary,
                  ...(effectiveAllowedInstances !== undefined
                      ? { allowedInstances: effectiveAllowedInstances }
                      : {}),
                  executionMode:
                      baseExecutionMode === "devshell-strict" ||
                      thread.capabilityBoundary.executionMode === "devshell-strict"
                          ? "devshell-strict"
                          : baseExecutionMode === "devshell-disabled" ||
                              thread.capabilityBoundary.executionMode === "devshell-disabled"
                            ? "devshell-disabled"
                            : thread.capabilityBoundary.executionMode,
              }
            : defaultBoundary;

        const rules = this.store.listEffectivePermissionRules(thread.projectId, thread.id);
        return {
            approvalProfile,
            boundary,
            rules,
        };
    }

    #estimateThreadToolSurfaceStats(thread: ThreadRecord): ThreadToolSurfaceStats {
        const globalSettings = this.store.getGlobalSettings();
        const effectivePolicy = this.getEffectivePermissionPolicy(thread);
        const effectiveExecutionMode = effectivePolicy.boundary.executionMode;
        const exposureMode = this.#resolveExposureMode(
            thread.driverKind,
            globalSettings.toolDiscoveryMode,
        );
        const parsedPath = parseAgentPath(thread.path);
        const currentDepth = Math.max(0, parsedPath.segments.length - 1);
        const estimatedScope: BridgeScopeGrant = {
            threadId: thread.id,
            sid: thread.sid,
            selfPath: thread.path,
            ...(thread.parentThreadId !== undefined
                ? { parentThreadId: thread.parentThreadId }
                : {}),
            ...(thread.parentPath !== undefined ? { parentPath: thread.parentPath } : {}),
            projectId: thread.projectId,
            driverKind: thread.driverKind,
            executionMode: effectiveExecutionMode,
            exposureMode,
            enableProgrammaticToolCalling: globalSettings.enableProgrammaticToolCalling === true,
            approvalProfile: effectivePolicy.approvalProfile,
            policy: effectivePolicy,
            workspacePath: thread.target.worktree?.path ?? thread.target.path,
            primaryInstance: thread.target.instance.trim() || "local",
            ...(effectivePolicy.boundary.allowedInstances !== undefined
                ? { allowedInstances: effectivePolicy.boundary.allowedInstances }
                : {}),
            allowedSessions: [],
            maxDepth: currentDepth + effectivePolicy.boundary.maxDepth,
            currentDepth,
            canSpawn: effectivePolicy.boundary.canSpawn && effectivePolicy.boundary.maxDepth > 0,
        };
        const stats = this.bridge.getToolSurfaceStats(estimatedScope);
        const devshellEnabled =
            effectiveExecutionMode !== "devshell-disabled" && this.isControlConnected();
        return {
            ...stats,
            devshellEnabled,
        };
    }

    // ---- Snapshot & Query Helpers ----

    async getShellSnapshot(): Promise<ShellSnapshot> {
        const [drivers, instances, skills] = await Promise.all([
            this.getDriverStatuses(),
            this.getInstanceStatuses(),
            this.getDiscoveredSkills(),
        ]);
        return this.store.getShellSnapshot({
            drivers,
            instances,
            channels: this.channels.listStatuses(),
            controlConnected: this.isControlConnected(),
            skills,
            bots: this.channels.listBotStatuses(),
            botAdapters: this.channels.listAdapterDescriptors(),
        });
    }

    async getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot | undefined> {
        const thread = this.store.getThread(threadId);
        if (!thread) return undefined;
        const diff = await this.getThreadDiff(threadId).catch(() => []);
        const availableCommands =
            this.#threadAvailableCommands.get(threadId) ??
            this.store.getThreadAvailableCommands(threadId);
        const base = this.store.getThreadDetail(threadId, diff, { availableCommands });
        if (!base) return undefined;
        const toolSurfaceStats =
            this.#threadToolSurfaceStats.get(threadId) ??
            this.#estimateThreadToolSurfaceStats(thread);
        return {
            ...base,
            toolSurfaceStats,
        };
    }

    invalidateDriverStatusCache(): void {
        this.providerStatus.invalidateMemoryCache();
    }

    async getDriverStatuses(forceRefresh = false): Promise<DriverStatusEntry[]> {
        if (forceRefresh) {
            return await this.providerStatus.probeAllEnabled();
        }
        return this.providerStatus.getStatuses();
    }

    #listLocalProjectWorkspaceRoots(): string[] {
        const localInstanceNames = new Set<string>(["", "local"]);
        if (this.#instanceCache?.controlConnected) {
            for (const entry of this.#instanceCache.entries) {
                if (entry.kind === "local") {
                    localInstanceNames.add(entry.name);
                }
            }
        }
        const roots: string[] = [];
        for (const project of this.store.listProjects()) {
            const inst = project.target.instance.trim();
            if (localInstanceNames.has(inst) && project.target.path.trim().length > 0) {
                roots.push(project.target.path);
            }
        }
        return roots;
    }

    async getDiscoveredSkills(
        workspaceRoots?: readonly string[],
    ): Promise<SlashCommandDescriptor[]> {
        const roots =
            workspaceRoots !== undefined
                ? [...workspaceRoots]
                : this.#listLocalProjectWorkspaceRoots();
        return await this.skillScanner.scan(roots);
    }

    async #fetchControlInstances(
        forceRefresh = false,
    ): Promise<{ entries: ControlInstanceInfo[]; controlConnected: boolean }> {
        const now = Date.now();
        if (!forceRefresh && this.#instanceCache && now < this.#instanceCache.expiresAt) {
            return {
                entries: this.#instanceCache.entries,
                controlConnected: this.#instanceCache.controlConnected,
            };
        }

        if (this.#controlClient) {
            if (!this.#controlClient.isConnected()) {
                await this.#controlClient.reprobeIfDisconnected?.().catch(() => false);
            }
            if (this.#controlClient.isConnected()) {
                try {
                    const list = await this.#controlClient.listInstances();
                    const entries = [...list];
                    this.#instanceCache = {
                        expiresAt: Date.now() + INSTANCE_CACHE_TTL_MS,
                        entries,
                        controlConnected: true,
                    };
                    return { entries, controlConnected: true };
                } catch (error) {
                    if (!isControlOfflineError(error)) {
                        throw error;
                    }
                }
            }
        }

        this.#instanceCache = {
            expiresAt: Date.now() + INSTANCE_CACHE_TTL_MS,
            entries: [],
            controlConnected: false,
        };
        return { entries: [], controlConnected: false };
    }

    async resolveInstanceLocality(instanceName: string): Promise<ResolvedInstanceLocality> {
        const trimmed = instanceName.trim();
        let snapshot = await this.#fetchControlInstances(false);

        if (snapshot.controlConnected) {
            if (trimmed === "" || trimmed === "local") {
                const localEntry = snapshot.entries.find((entry) => entry.kind === "local");
                if (localEntry) {
                    return {
                        isLocalHost: true,
                        resolvedName: localEntry.name,
                        kind: localEntry.kind,
                        ...(localEntry.homeDirectory !== undefined
                            ? { homeDirectory: localEntry.homeDirectory }
                            : { homeDirectory: homedir() }),
                    };
                }
                return {
                    isLocalHost: true,
                    resolvedName: "local",
                    kind: "local",
                    homeDirectory: homedir(),
                };
            }

            let entry = snapshot.entries.find((item) => item.name === trimmed);
            if (!entry) {
                snapshot = await this.#fetchControlInstances(true);
                entry = snapshot.entries.find((item) => item.name === trimmed);
            }
            const isLocalHost = entry?.kind === "local";
            return {
                isLocalHost,
                resolvedName: entry?.name ?? trimmed,
                ...(entry?.kind !== undefined ? { kind: entry.kind } : {}),
                ...(entry?.homeDirectory !== undefined
                    ? { homeDirectory: entry.homeDirectory }
                    : isLocalHost
                      ? { homeDirectory: homedir() }
                      : {}),
            };
        }

        const isLocalHost = trimmed === "" || trimmed === "local";
        return {
            isLocalHost,
            resolvedName: isLocalHost ? "local" : trimmed,
            ...(isLocalHost ? { kind: "local", homeDirectory: homedir() } : {}),
        };
    }

    async getInstanceStatuses(): Promise<InstanceStatusEntry[]> {
        const { entries, controlConnected } = await this.#fetchControlInstances(true);
        const statuses: InstanceStatusEntry[] =
            controlConnected && entries.length > 0
                ? entries.map((item) => ({
                      name: item.name,
                      ready: item.ready,
                      ...(item.kind !== undefined ? { kind: item.kind } : {}),
                      ...(item.homeDirectory !== undefined
                          ? { homeDirectory: item.homeDirectory }
                          : {}),
                      ...(item.remoteAllowed !== undefined
                          ? { remoteAllowed: item.remoteAllowed }
                          : {}),
                  }))
                : [{ name: "local", ready: true, kind: "local", homeDirectory: homedir() }];

        const nextKey = JSON.stringify({ controlConnected, statuses });
        if (
            this.#lastBroadcastInstancesKey !== undefined &&
            this.#lastBroadcastInstancesKey !== nextKey
        ) {
            this.#lastBroadcastInstancesKey = nextKey;
            this.store.appendEvent({
                type: "instances.updated",
                instances: statuses,
                controlConnected,
            });
        } else {
            this.#lastBroadcastInstancesKey = nextKey;
        }
        return statuses;
    }

    // ---- Workspace & Remote DevShell IPC Helpers ----

    async #withRemoteSession<T>(
        instanceName: string,
        workspace: string,
        fn: (session: ControlBridgeSession) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        if (this.#controlClient && !this.#controlClient.isConnected()) {
            await this.#controlClient.reprobeIfDisconnected?.(signal).catch(() => false);
        }
        if (!this.#controlClient || !this.#controlClient.isConnected()) {
            throw new OrchestratorError(
                "control.offline",
                `DevShell Control is offline; cannot access remote instance "${instanceName}".`,
            );
        }
        const session = await this.#controlClient.openWorkspaceSession({
            instance: instanceName,
            workspace,
            remoteManagement: false,
            ...(signal !== undefined ? { signal } : {}),
        });
        try {
            return await fn(session);
        } finally {
            await session.close().catch(() => undefined);
        }
    }

    async #resolveThreadWorkspace(
        threadId: string,
    ): Promise<{ thread: ThreadRecord; workPath: string; locality: ResolvedInstanceLocality }> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const locality = await this.resolveInstanceLocality(thread.target.instance);
        const worktreePath = thread.target.worktree?.path;
        let workPath: string;
        if (locality.isLocalHost && worktreePath !== undefined) {
            workPath = await stat(worktreePath).then(
                () => worktreePath,
                () => thread.target.path,
            );
        } else {
            workPath = worktreePath ?? thread.target.path;
        }
        if (!workPath || workPath.trim().length === 0) {
            throw new OrchestratorError(
                "workspace.unavailable",
                `Thread "${threadId}" does not have a valid workspace path.`,
            );
        }
        return { thread, workPath, locality };
    }

    async resolveThreadLocalWorkPath(
        threadId: string,
    ): Promise<{ thread: ThreadRecord; workPath: string; locality: ResolvedInstanceLocality }> {
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        if (!locality.isLocalHost) {
            throw new OrchestratorError(
                "workspace.remote_unsupported",
                `Interactive PTY terminal is only available for local host instances (got "${locality.resolvedName}").`,
            );
        }
        return { thread, workPath, locality };
    }

    async listThreadFiles(
        threadId: string,
        query = "",
        limit = 100,
        options?: { includeDirs?: boolean },
    ): Promise<string[]> {
        const { workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        const clampedLimit = Math.min(Math.max(1, Number.isFinite(limit) ? limit : 100), 500);
        const normalizedQuery = query.trim().toLowerCase();
        const includeDirs = options?.includeDirs === true;

        if (locality.isLocalHost) {
            const resolvedRoot = resolve(workPath);
            // Fast path: git ls-files when inside a Git repository
            if (await this.vcs.isGitRepo(resolvedRoot)) {
                try {
                    const { stdout } = await execFileAsync(
                        "git",
                        [
                            "-c",
                            "core.quotepath=false",
                            "ls-files",
                            "--cached",
                            "--others",
                            "--exclude-standard",
                            "-z",
                        ],
                        {
                            cwd: resolvedRoot,
                            timeout: 10_000,
                            maxBuffer: 8 * 1024 * 1024,
                        },
                    );
                    const rawFiles = stdout
                        .split("\0")
                        .map((entry) => entry.replace(/\\/gu, "/"))
                        .filter((entry) => entry.length > 0);
                    const candidates = includeDirs
                        ? (() => {
                              const set = new Set<string>(rawFiles);
                              for (const file of rawFiles) {
                                  let dir = posix.dirname(file);
                                  while (dir && dir !== "." && !set.has(`${dir}/`)) {
                                      set.add(`${dir}/`);
                                      dir = posix.dirname(dir);
                                  }
                              }
                              return [...set].sort((a, b) => a.localeCompare(b));
                          })()
                        : rawFiles.sort((a, b) => a.localeCompare(b));
                    const matched: string[] = [];
                    for (const relPath of candidates) {
                        if (
                            normalizedQuery.length === 0 ||
                            relPath.toLowerCase().includes(normalizedQuery)
                        ) {
                            matched.push(relPath);
                            if (matched.length >= clampedLimit) break;
                        }
                    }
                    return matched;
                } catch {
                    // Fall through to BFS fallback
                }
            }

            // Fallback BFS up to MAX_WORKSPACE_BFS_ENTRIES (20_000)
            const results: string[] = [];
            const queue: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }];
            const maxDepth = 12;
            let visited = 0;

            while (
                queue.length > 0 &&
                visited < MAX_WORKSPACE_BFS_ENTRIES &&
                results.length < clampedLimit
            ) {
                const current = queue.shift()!;
                if (current.depth > maxDepth) continue;
                let entries;
                try {
                    entries = await readdir(current.dir, { withFileTypes: true });
                } catch {
                    continue;
                }
                entries.sort((a, b) => a.name.localeCompare(b.name));
                for (const entry of entries) {
                    if (visited >= MAX_WORKSPACE_BFS_ENTRIES || results.length >= clampedLimit) {
                        break;
                    }
                    visited += 1;
                    if (entry.isSymbolicLink()) continue;
                    const fullPath = join(current.dir, entry.name);
                    if (entry.isDirectory()) {
                        if (IGNORED_WORKSPACE_DIRS.has(entry.name)) continue;
                        if (includeDirs) {
                            const relDir = `${relative(resolvedRoot, fullPath).replace(/\\/gu, "/")}/`;
                            if (
                                normalizedQuery.length === 0 ||
                                relDir.toLowerCase().includes(normalizedQuery)
                            ) {
                                results.push(relDir);
                                if (results.length >= clampedLimit) break;
                            }
                        }
                        queue.push({ dir: fullPath, depth: current.depth + 1 });
                    } else if (entry.isFile()) {
                        const relPath = relative(resolvedRoot, fullPath).replace(/\\/gu, "/");
                        if (
                            normalizedQuery.length === 0 ||
                            relPath.toLowerCase().includes(normalizedQuery)
                        ) {
                            results.push(relPath);
                        }
                    }
                }
            }
            return results;
        }

        // Remote DevShell IPC via ds_file_glob (matches Control schema: { patterns: [...] } -> { entries: [{ path, type }] })
        return await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
            const res = await session.callTool({
                toolName: "ds_file_glob",
                input: { patterns: ["**/*"] },
            });
            const rawPaths: string[] = [];
            if (isRecord(res.structured)) {
                if (Array.isArray(res.structured.entries)) {
                    for (const entry of res.structured.entries) {
                        if (!isRecord(entry) || typeof entry.path !== "string") continue;
                        const entryType =
                            typeof entry.type === "string" ? entry.type.toLowerCase() : "file";
                        if (entryType === "directory") {
                            if (includeDirs) {
                                const dirPath = entry.path.endsWith("/")
                                    ? entry.path
                                    : `${entry.path}/`;
                                rawPaths.push(dirPath);
                            }
                        } else {
                            rawPaths.push(entry.path);
                        }
                    }
                } else {
                    const list =
                        (Array.isArray(res.structured.files) && res.structured.files) ||
                        (Array.isArray(res.structured.matches) && res.structured.matches) ||
                        (Array.isArray(res.structured.paths) && res.structured.paths);
                    if (list) {
                        for (const item of list) {
                            if (typeof item === "string") rawPaths.push(item);
                        }
                    }
                }
            }
            if (rawPaths.length === 0 && res.text.trim().length > 0 && !res.isError) {
                for (const line of res.text.split(/\r?\n/u)) {
                    const cleaned = line.trim();
                    if (cleaned.length > 0) rawPaths.push(cleaned);
                }
            }
            const prefix = workPath.endsWith("/") ? workPath : `${workPath}/`;
            const results: string[] = [];
            for (const item of rawPaths) {
                let rel = item.replace(/\\/gu, "/");
                if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
                if (rel.startsWith("./")) rel = rel.slice(2);
                if (!rel) continue;
                if (normalizedQuery.length === 0 || rel.toLowerCase().includes(normalizedQuery)) {
                    results.push(rel);
                    if (results.length >= clampedLimit) break;
                }
            }
            return results;
        });
    }

    async readThreadFile(
        threadId: string,
        relPath: string,
    ): Promise<{ path: string; content: string; truncated: boolean }> {
        const { workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        const trimmedPath = relPath.trim();
        if (trimmedPath.length === 0) {
            throw new OrchestratorError("invalid_request", "File path must not be empty.");
        }

        if (locality.isLocalHost) {
            const resolvedRoot = resolve(workPath);
            const candidate = resolve(resolvedRoot, trimmedPath);
            if (!isPathInsideDirectory(resolvedRoot, candidate)) {
                throw new OrchestratorError(
                    "workspace.path_forbidden",
                    `Path "${relPath}" escapes the thread workspace.`,
                );
            }

            const linkStat = await lstat(candidate).catch(() => undefined);
            if (!linkStat) {
                throw new OrchestratorError(
                    "workspace.file_not_found",
                    `File "${relPath}" not found.`,
                );
            }
            if (linkStat.isSymbolicLink()) {
                throw new OrchestratorError(
                    "workspace.symlink_forbidden",
                    `Symlink "${relPath}" is not permitted.`,
                );
            }
            if (!linkStat.isFile()) {
                throw new OrchestratorError(
                    "workspace.not_a_file",
                    `Path "${relPath}" is not a regular file.`,
                );
            }

            const [realRoot, realCandidate] = await Promise.all([
                realpath(resolvedRoot),
                realpath(candidate),
            ]);
            if (!isPathInsideDirectory(realRoot, realCandidate)) {
                throw new OrchestratorError(
                    "workspace.path_forbidden",
                    `Path "${relPath}" escapes the thread workspace.`,
                );
            }

            const truncated = linkStat.size > MAX_WORKSPACE_FILE_READ_BYTES;
            const bytesToRead = Math.min(linkStat.size, MAX_WORKSPACE_FILE_READ_BYTES);
            const handle = await open(realCandidate, "r");
            try {
                const buffer = Buffer.alloc(bytesToRead);
                if (bytesToRead > 0) {
                    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
                    return {
                        path: relative(resolvedRoot, candidate).replace(/\\/gu, "/"),
                        content: buffer.subarray(0, bytesRead).toString("utf8"),
                        truncated,
                    };
                }
                return {
                    path: relative(resolvedRoot, candidate).replace(/\\/gu, "/"),
                    content: "",
                    truncated: false,
                };
            } finally {
                await handle.close();
            }
        }

        // Remote path confinement check before forwarding to ds_file_read
        const normalizedRemote = posix.normalize(trimmedPath);
        if (
            posix.isAbsolute(normalizedRemote) ||
            normalizedRemote === ".." ||
            normalizedRemote.startsWith("../")
        ) {
            throw new OrchestratorError(
                "workspace.path_forbidden",
                `Path "${relPath}" escapes the thread workspace.`,
            );
        }

        return await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
            const res = await session.callTool({
                toolName: "ds_file_read",
                input: { files: [{ path: normalizedRemote, view: "raw" }] },
            });
            if (res.isError) {
                throw new OrchestratorError(
                    "workspace.file_not_found",
                    res.text || `Failed to read remote file "${relPath}".`,
                );
            }
            let rawContent = res.text;
            if (isRecord(res.structured)) {
                if (Array.isArray(res.structured.files) && res.structured.files.length > 0) {
                    const firstFile = res.structured.files[0];
                    if (isRecord(firstFile)) {
                        if (typeof firstFile.error === "string" && firstFile.error.length > 0) {
                            throw new OrchestratorError(
                                "workspace.file_not_found",
                                firstFile.error,
                            );
                        }
                        if (typeof firstFile.content === "string") {
                            rawContent = firstFile.content;
                        }
                    }
                } else if (typeof res.structured.content === "string") {
                    rawContent = res.structured.content;
                }
            }
            const buf = Buffer.from(rawContent, "utf8");
            const truncated = buf.byteLength > MAX_WORKSPACE_FILE_READ_BYTES;
            const content = truncated
                ? buf.subarray(0, MAX_WORKSPACE_FILE_READ_BYTES).toString("utf8")
                : rawContent;
            return {
                path: normalizedRemote,
                content,
                truncated,
            };
        });
    }

    async execThreadCommand(
        threadId: string,
        command: string,
        signal?: AbortSignal,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        if (this.#activeExecThreads.has(threadId)) {
            throw new OrchestratorError(
                "exec.busy",
                `A command is already running on thread "${threadId}".`,
            );
        }
        const { workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        this.#activeExecThreads.add(threadId);
        try {
            if (locality.isLocalHost) {
                return await this.#execLocalCommand(workPath, command, signal);
            }
            return await this.#withRemoteSession(
                locality.resolvedName,
                workPath,
                async (session) => {
                    const res = await session.callTool({
                        toolName: "ds_bash_run",
                        input: { command },
                        ...(signal !== undefined ? { signal } : {}),
                    });
                    if (isRecord(res.structured)) {
                        const stdout =
                            typeof res.structured.stdout === "string"
                                ? res.structured.stdout
                                : !res.isError
                                  ? res.text
                                  : "";
                        const stderr =
                            typeof res.structured.stderr === "string"
                                ? res.structured.stderr
                                : res.isError
                                  ? res.text
                                  : "";
                        const exitCode =
                            typeof res.structured.exitCode === "number"
                                ? res.structured.exitCode
                                : typeof res.structured.exit_code === "number"
                                  ? res.structured.exit_code
                                  : res.isError
                                    ? 1
                                    : 0;
                        return { stdout, stderr, exitCode };
                    }
                    return {
                        stdout: res.isError ? "" : res.text,
                        stderr: res.isError ? res.text : "",
                        exitCode: res.isError ? 1 : 0,
                    };
                },
                signal,
            );
        } finally {
            this.#activeExecThreads.delete(threadId);
        }
    }

    async #execLocalCommand(
        cwd: string,
        command: string,
        signal?: AbortSignal,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        const shell = process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh";
        const shellArgs = process.platform === "win32" ? ["/c", command] : ["-lc", command];

        return await new Promise((resolveExec) => {
            const child = spawn(shell, shellArgs, {
                cwd,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
                env: process.env,
            });

            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let settled = false;
            let terminatedReason: string | undefined;

            const killGroup = (sig: NodeJS.Signals): void => {
                const pid = child.pid;
                if (pid !== undefined && pid > 0 && process.platform !== "win32") {
                    try {
                        process.kill(-pid, sig);
                        return;
                    } catch {
                        // Fallback to child.kill
                    }
                }
                try {
                    child.kill(sig);
                } catch {
                    // Already exited
                }
            };

            const triggerTermination = (reason: string): void => {
                if (terminatedReason !== undefined) return;
                terminatedReason = reason;
                killGroup("SIGTERM");
                const forceTimer = setTimeout(() => {
                    if (!settled) {
                        killGroup("SIGKILL");
                    }
                }, 250);
                forceTimer.unref();
            };

            const timeoutTimer = setTimeout(() => {
                triggerTermination(`Command timed out after ${TERMINAL_EXEC_TIMEOUT_MS}ms.`);
            }, TERMINAL_EXEC_TIMEOUT_MS);
            timeoutTimer.unref();

            const onAbort = (): void => {
                triggerTermination("Command aborted.");
            };
            if (signal?.aborted) {
                onAbort();
            } else {
                signal?.addEventListener("abort", onAbort, { once: true });
            }

            child.stdout?.on("data", (chunk: Buffer) => {
                stdoutBytes += chunk.byteLength;
                if (stdoutBytes <= TERMINAL_EXEC_MAX_BUFFER) {
                    stdoutChunks.push(chunk);
                } else {
                    triggerTermination("Command stdout exceeded maximum buffer size.");
                }
            });

            child.stderr?.on("data", (chunk: Buffer) => {
                stderrBytes += chunk.byteLength;
                if (stderrBytes <= TERMINAL_EXEC_MAX_BUFFER) {
                    stderrChunks.push(chunk);
                } else {
                    triggerTermination("Command stderr exceeded maximum buffer size.");
                }
            });

            const finish = (exitCode: number, extraError?: string): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutTimer);
                signal?.removeEventListener("abort", onAbort);
                const stdout = Buffer.concat(stdoutChunks).toString("utf8");
                const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
                const suffix = extraError ?? terminatedReason;
                const stderr =
                    suffix && !rawStderr.includes(suffix)
                        ? rawStderr.length > 0
                            ? `${rawStderr}\n${suffix}`
                            : suffix
                        : rawStderr;
                resolveExec({ stdout, stderr, exitCode });
            };

            child.on("error", (error) => {
                finish(1, error.message);
            });

            child.on("close", (code) => {
                finish(terminatedReason !== undefined ? 124 : (code ?? 1));
            });
        });
    }

    async getThreadDiff(
        threadId: string,
        baseRef?: string,
        options?: ThreadDiffQueryOptions,
    ): Promise<DiffFileRecord[]> {
        const effectiveBaseRef = baseRef ?? options?.baseRef;
        const ignoreWhitespace = options?.ignoreWhitespace === true;
        let safeBaseRef: string | undefined;
        if (effectiveBaseRef !== undefined && effectiveBaseRef.trim().length > 0) {
            try {
                safeBaseRef = validateGitRefName("baseRef", effectiveBaseRef);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "invalid_request",
                    error instanceof Error ? error.message : String(error),
                );
            }
        }

        const { workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        if (locality.isLocalHost) {
            return await this.vcs
                .getWorkingDiff(workPath, safeBaseRef, { ignoreWhitespace })
                .catch(() => []);
        }

        try {
            return await this.#withRemoteSession(
                locality.resolvedName,
                workPath,
                async (session) => {
                    const targetArg =
                        safeBaseRef !== undefined ? shellSingleQuote(safeBaseRef) : "HEAD";
                    const wsFlag = ignoreWhitespace ? "-w " : "";
                    const res = await session.callTool({
                        toolName: "ds_bash_run",
                        input: {
                            command: `git -c core.quotepath=false diff --no-color ${wsFlag}${targetArg}`,
                        },
                    });
                    if (res.isError) {
                        return [];
                    }
                    const stdout =
                        isRecord(res.structured) && typeof res.structured.stdout === "string"
                            ? res.structured.stdout
                            : res.text;
                    return parseGitDiffPatches(stdout);
                },
            );
        } catch {
            return [];
        }
    }

    async stageThreadChanges(
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> {
        let safePaths: string[] | undefined;
        if (paths !== undefined && paths.length > 0) {
            try {
                safePaths = validateVcsRelativePaths(paths, false);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "invalid_request",
                    error instanceof Error ? error.message : String(error),
                );
            }
        }
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        let result: VcsMutationResult;
        if (locality.isLocalHost) {
            try {
                result = await this.vcs.stageChanges(workPath, safePaths);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "vcs.stage_failed",
                    error instanceof Error ? error.message : String(error),
                );
            }
        } else {
            const gitCmd =
                safePaths && safePaths.length > 0
                    ? `git add -- ${safePaths.map((p) => shellSingleQuote(p)).join(" ")}`
                    : "git add -A";
            await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: { command: gitCmd },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.stage_failed",
                        res.text || "Failed to stage changes.",
                    );
                }
            });
            result = {
                ok: true,
                summary:
                    safePaths && safePaths.length > 0
                        ? `Staged ${safePaths.length} file(s).`
                        : "Staged all changes.",
            };
        }

        const files = await this.getThreadDiff(thread.id).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return result;
    }

    async unstageThreadChanges(
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> {
        let safePaths: string[] | undefined;
        if (paths !== undefined && paths.length > 0) {
            try {
                safePaths = validateVcsRelativePaths(paths, false);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "invalid_request",
                    error instanceof Error ? error.message : String(error),
                );
            }
        }
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        let result: VcsMutationResult;
        if (locality.isLocalHost) {
            try {
                result = await this.vcs.unstageChanges(workPath, safePaths);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "vcs.unstage_failed",
                    error instanceof Error ? error.message : String(error),
                );
            }
        } else {
            const gitCmd =
                safePaths && safePaths.length > 0
                    ? `git reset HEAD -- ${safePaths.map((p) => shellSingleQuote(p)).join(" ")}`
                    : "git reset HEAD";
            await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: { command: gitCmd },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.unstage_failed",
                        res.text || "Failed to unstage changes.",
                    );
                }
            });
            result = {
                ok: true,
                summary:
                    safePaths && safePaths.length > 0
                        ? `Unstaged ${safePaths.length} file(s).`
                        : "Unstaged all changes.",
            };
        }

        const files = await this.getThreadDiff(thread.id).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return result;
    }

    async discardThreadChanges(
        threadId: string,
        paths: readonly string[],
    ): Promise<VcsMutationResult> {
        let safePaths: string[];
        try {
            safePaths = validateVcsRelativePaths(paths, true);
        } catch (error: unknown) {
            throw new OrchestratorError(
                "invalid_request",
                error instanceof Error ? error.message : String(error),
            );
        }
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        let result: VcsMutationResult;
        if (locality.isLocalHost) {
            try {
                result = await this.vcs.discardChanges(workPath, safePaths);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "vcs.discard_failed",
                    error instanceof Error ? error.message : String(error),
                );
            }
        } else {
            const quotedPaths = safePaths.map((p) => shellSingleQuote(p)).join(" ");
            const gitCmd = `git checkout -- ${quotedPaths} 2>/dev/null || true; git clean -fd -- ${quotedPaths}`;
            await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: { command: gitCmd },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.discard_failed",
                        res.text || "Failed to discard changes.",
                    );
                }
            });
            result = {
                ok: true,
                summary: `Discarded changes for ${safePaths.length} path(s).`,
            };
        }

        const files = await this.getThreadDiff(thread.id).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return result;
    }

    async commitThreadChanges(
        threadId: string,
        message: string,
        stageAll?: boolean,
    ): Promise<VcsMutationResult> {
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (trimmed.length === 0) {
            throw new OrchestratorError("invalid_request", "Commit message must not be empty.");
        }
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        let result: VcsMutationResult;
        if (locality.isLocalHost) {
            try {
                result = await this.vcs.commitChanges(workPath, trimmed, stageAll);
            } catch (error: unknown) {
                throw new OrchestratorError(
                    "vcs.commit_failed",
                    error instanceof Error ? error.message : String(error),
                );
            }
        } else {
            const stagePrefix = stageAll === true ? "git add -A && " : "";
            const gitCmd = `${stagePrefix}git commit -m ${shellSingleQuote(trimmed)} && git rev-parse --short HEAD`;
            const commitHash = await this.#withRemoteSession(
                locality.resolvedName,
                workPath,
                async (session) => {
                    const res = await session.callTool({
                        toolName: "ds_bash_run",
                        input: { command: gitCmd },
                    });
                    if (res.isError) {
                        throw new OrchestratorError(
                            "vcs.commit_failed",
                            res.text || "Failed to commit changes.",
                        );
                    }
                    const stdout =
                        isRecord(res.structured) && typeof res.structured.stdout === "string"
                            ? res.structured.stdout
                            : res.text;
                    const lines = stdout
                        .split(/\r?\n/u)
                        .map((l) => l.trim())
                        .filter(Boolean);
                    return lines[lines.length - 1];
                },
            );
            const firstLine = trimmed.split(/\r?\n/u)[0] ?? trimmed;
            result = {
                ok: true,
                ...(commitHash ? { commitHash } : {}),
                summary: commitHash
                    ? `Committed ${commitHash}: ${firstLine}`
                    : `Committed: ${firstLine}`,
            };
        }

        const files = await this.getThreadDiff(thread.id).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return result;
    }

    async getThreadVcsStatus(threadId: string): Promise<VcsStatusResponse> {
        const { workPath, locality } = await this.#resolveThreadWorkspace(threadId);
        if (locality.isLocalHost) {
            return await this.vcs.getStatus(workPath);
        }

        try {
            return await this.#withRemoteSession(
                locality.resolvedName,
                workPath,
                async (session) => {
                    const cmd = [
                        "git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 2",
                        'printf "CURRENT\\t%s\\n" "$(git symbolic-ref --short HEAD 2>/dev/null || git rev-parse --short HEAD 2>/dev/null || true)"',
                        'git for-each-ref --format="LOCAL\t%(refname:short)\t%(HEAD)" refs/heads 2>/dev/null || true',
                        'git for-each-ref --format="REMOTE\t%(refname:short)" refs/remotes 2>/dev/null || true',
                    ].join("; ");
                    const res = await session.callTool({
                        toolName: "ds_bash_run",
                        input: { command: cmd },
                    });
                    if (res.isError) {
                        return { isGitRepo: false, branches: [] };
                    }
                    const stdout =
                        isRecord(res.structured) && typeof res.structured.stdout === "string"
                            ? res.structured.stdout
                            : res.text;
                    let currentBranch: string | undefined;
                    const branches: VcsBranchInfo[] = [];
                    for (const line of stdout.split(/\r?\n/u)) {
                        const parts = line.split("\t");
                        if (parts[0] === "CURRENT" && parts[1]?.trim()) {
                            currentBranch = parts[1].trim();
                        } else if (parts[0] === "LOCAL" && parts[1]?.trim()) {
                            branches.push({
                                name: parts[1].trim(),
                                current: parts[2]?.trim() === "*",
                                remote: false,
                            });
                        } else if (
                            parts[0] === "REMOTE" &&
                            parts[1]?.trim() &&
                            !parts[1].trim().endsWith("/HEAD")
                        ) {
                            branches.push({
                                name: parts[1].trim(),
                                current: false,
                                remote: true,
                            });
                        }
                    }
                    return {
                        isGitRepo: true,
                        ...(currentBranch !== undefined ? { currentBranch } : {}),
                        branches,
                    };
                },
            );
        } catch {
            return { isGitRepo: false, branches: [] };
        }
    }

    #getLocalBrowseConfinement(homePath: string): {
        allowedRoots: string[];
        blockedRoots: string[];
    } {
        const resolvedHome = resolve(homePath);
        const allowedSet = new Set<string>([
            resolvedHome,
            resolve(tmpdir()),
            resolve("/tmp"),
            resolve(this.#dataDir),
        ]);
        for (const projectRoot of this.#listLocalProjectWorkspaceRoots()) {
            allowedSet.add(resolve(projectRoot));
        }

        const blockedSet = new Set<string>([
            resolve(resolvedHome, ".ssh"),
            resolve(resolvedHome, ".gnupg"),
            resolve(resolvedHome, ".aws"),
            resolve(resolvedHome, ".devshell", "control", "secrets"),
            resolve("/etc"),
            resolve("/proc"),
            resolve("/sys"),
        ]);
        const devshellHome = process.env.PORTABLE_DEVSHELL_HOME?.trim();
        if (devshellHome) {
            blockedSet.add(resolve(devshellHome, "control", "secrets"));
        }

        return {
            allowedRoots: [...allowedSet],
            blockedRoots: [...blockedSet],
        };
    }

    #isLocalBrowsePathPermitted(
        candidatePath: string,
        confinement: { allowedRoots: readonly string[]; blockedRoots: readonly string[] },
    ): boolean {
        const resolvedCandidate = resolve(candidatePath);
        for (const blocked of confinement.blockedRoots) {
            if (isPathInsideDirectory(blocked, resolvedCandidate)) {
                return false;
            }
        }
        return confinement.allowedRoots.some((root) =>
            isPathInsideDirectory(root, resolvedCandidate),
        );
    }

    async browseDirectory(
        input: { instance?: string; path?: string; includeHidden?: boolean } = {},
    ): Promise<DirectoryBrowseResponse> {
        const locality = await this.resolveInstanceLocality(input.instance ?? "");
        const homePath = locality.isLocalHost ? homedir() : (locality.homeDirectory ?? "/");
        const includeHidden = input.includeHidden === true;

        if (locality.isLocalHost) {
            const expanded = expandTildePath(input.path, homePath, false);
            const targetPath = resolve(expanded);
            const confinement = this.#getLocalBrowseConfinement(homePath);
            if (!this.#isLocalBrowsePathPermitted(targetPath, confinement)) {
                throw new OrchestratorError(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" is outside permitted local browse boundaries.`,
                );
            }

            const parent = dirname(targetPath);
            const parentPath =
                parent !== targetPath && this.#isLocalBrowsePathPermitted(parent, confinement)
                    ? parent
                    : undefined;

            const dirStat = await stat(targetPath).catch(() => undefined);
            if (!dirStat || !dirStat.isDirectory()) {
                return {
                    instance: locality.resolvedName,
                    path: targetPath,
                    ...(parentPath !== undefined ? { parentPath } : {}),
                    homePath,
                    entries: [],
                    exists: false,
                };
            }

            const realTarget = await realpath(targetPath).catch(() => targetPath);
            if (!this.#isLocalBrowsePathPermitted(realTarget, confinement)) {
                throw new OrchestratorError(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" resolves outside permitted local browse boundaries.`,
                );
            }

            const dirents = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
            const entries: DirectoryEntry[] = [];
            for (const entry of dirents) {
                if (!includeHidden && entry.name.startsWith(".")) continue;
                const fullPath = join(targetPath, entry.name);
                if (!this.#isLocalBrowsePathPermitted(fullPath, confinement)) {
                    continue;
                }
                let kind: "directory" | "file" | undefined;
                if (entry.isDirectory()) {
                    kind = "directory";
                } else if (entry.isFile()) {
                    kind = "file";
                } else if (entry.isSymbolicLink()) {
                    const realEntry = await realpath(fullPath).catch(() => undefined);
                    if (!realEntry || !this.#isLocalBrowsePathPermitted(realEntry, confinement)) {
                        continue;
                    }
                    const targetStat = await stat(realEntry).catch(() => undefined);
                    if (targetStat?.isDirectory()) kind = "directory";
                    else if (targetStat?.isFile()) kind = "file";
                }
                if (kind) {
                    entries.push({ name: entry.name, path: fullPath, kind });
                }
            }
            entries.sort((a, b) => {
                if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
                return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
            });
            return {
                instance: locality.resolvedName,
                path: targetPath,
                ...(parentPath !== undefined ? { parentPath } : {}),
                homePath,
                entries,
                exists: true,
            };
        }

        // Remote DevShell instance browse via Control IPC
        const expandedRemote = expandTildePath(input.path, homePath, true);
        const targetPath = posix.resolve(homePath, expandedRemote);
        const parent = posix.dirname(targetPath);
        const parentPath = parent !== targetPath ? parent : undefined;
        const quotedTarget = shellSingleQuote(targetPath);
        const showHiddenFlag = includeHidden ? "1" : "0";

        return await this.#withRemoteSession(locality.resolvedName, homePath, async (session) => {
            const script = [
                `TARGET=${quotedTarget}`,
                'if [ ! -d "$TARGET" ]; then printf "MISSING\\n"; exit 0; fi',
                'printf "EXISTS\\n"',
                `SHOW_HIDDEN=${showHiddenFlag}`,
                'for entry in "$TARGET"/* "$TARGET"/.[!.]* "$TARGET"/..?*; do',
                '  [ -e "$entry" ] || continue',
                '  base=$(basename "$entry")',
                '  if [ "$SHOW_HIDDEN" = "0" ] && [ "${base#.}" != "$base" ]; then continue; fi',
                '  if [ -d "$entry" ]; then printf "D\\t%s\\n" "$base"; elif [ -f "$entry" ]; then printf "F\\t%s\\n" "$base"; fi',
                "done",
            ].join("\n");

            const res = await session.callTool({
                toolName: "ds_bash_run",
                input: { command: script },
            });
            const stdout =
                isRecord(res.structured) && typeof res.structured.stdout === "string"
                    ? res.structured.stdout
                    : res.text;
            const lines = stdout.split(/\r?\n/u).filter((line) => line.length > 0);
            if (lines[0] !== "EXISTS") {
                return {
                    instance: locality.resolvedName,
                    path: targetPath,
                    ...(parentPath !== undefined ? { parentPath } : {}),
                    homePath,
                    entries: [],
                    exists: false,
                };
            }
            const entries: DirectoryEntry[] = [];
            for (const line of lines.slice(1)) {
                const tab = line.indexOf("\t");
                if (tab === -1) continue;
                const tag = line.slice(0, tab);
                const name = line.slice(tab + 1);
                if (!name) continue;
                const kind: "directory" | "file" = tag === "D" ? "directory" : "file";
                entries.push({
                    name,
                    path: posix.join(targetPath, name),
                    kind,
                });
            }
            entries.sort((a, b) => {
                if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
                return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
            });
            return {
                instance: locality.resolvedName,
                path: targetPath,
                ...(parentPath !== undefined ? { parentPath } : {}),
                homePath,
                entries,
                exists: true,
            };
        });
    }

    // ---- Command Processor ----

    async handleCommand(rawCommand: HarnessCommand): Promise<JsonValue> {
        const command = validateHarnessCommand(rawCommand);
        switch (command.type) {
            case "project.create":
                return this.#handleProjectCreate(command);
            case "project.update":
                return this.#handleProjectUpdate(command);
            case "project.delete":
                return await this.#handleProjectDelete(command.projectId);
            case "project.open_scratch":
                return await this.#handleProjectOpenScratch(command.instance);
            case "project.init_git":
                return await this.#handleProjectInitGit(command);
            case "project.clone_git":
                return await this.#handleProjectCloneGit(command);
            case "thread.create":
                return await this.#handleThreadCreate(command);
            case "thread.update":
                return this.#handleThreadUpdate(command);
            case "thread.delete":
                return await this.#handleThreadDelete(command.threadId);
            case "thread.send":
                return await this.#handleThreadSend(command, false);
            case "thread.cancel_queued_turn":
                return this.#handleCancelQueuedTurn(command.threadId, command.turnId);
            case "thread.edit_queued_turn":
                return this.#handleEditQueuedTurn(
                    command.threadId,
                    command.turnId,
                    command.message,
                );
            case "thread.compact":
                return await this.#handleThreadCompact(command.threadId);
            case "thread.abort":
                return await this.#handleThreadAbort(command.threadId);
            case "thread.terminate":
                return await this.#handleThreadTerminate(command.threadId, command.reason);
            case "thread.rollback":
                return await this.#handleThreadRollback(command.threadId, command.turnId);
            case "thread.switch_driver":
                return this.#handleThreadSwitchDriver(
                    command.threadId,
                    command.driverInstanceId,
                    command.model,
                );
            case "thread.move_project":
                return this.#handleThreadMoveProject(command.threadId, command.projectId);
            case "thread.fork":
                return await this.#handleThreadFork(command.threadId, command.title);
            case "thread.clear":
                return await this.#handleThreadClear(command.threadId);
            case "vcs.switch_branch":
                return await this.#handleVcsSwitchBranch(command);
            case "approval.resolve": {
                const resolved = this.approvals.resolveApproval(
                    command.approvalId,
                    command.decision,
                    command.reason,
                    {
                        ...(command.rulePattern !== undefined
                            ? { rulePattern: command.rulePattern }
                            : {}),
                        ...(command.ruleLabel !== undefined
                            ? { ruleLabel: command.ruleLabel }
                            : {}),
                    },
                );
                return { approvalId: resolved.id, status: resolved.status };
            }
            case "question.answer": {
                const resolved = this.questions.answerQuestion({
                    questionId: command.questionId,
                    ...(command.selectedOptionIds !== undefined
                        ? { selectedOptionIds: command.selectedOptionIds }
                        : {}),
                    ...(command.answer !== undefined ? { answer: command.answer } : {}),
                    ...(command.cancelled !== undefined ? { cancelled: command.cancelled } : {}),
                });
                return { questionId: resolved.id, status: resolved.status };
            }
            case "memory.upsert": {
                const mem = this.#upsertMemoryRecord(command);
                return { memoryId: mem.id, key: mem.key, scope: mem.scope };
            }
            case "memory.delete": {
                this.store.appendEvent({ type: "memory.deleted", memoryId: command.memoryId });
                return { memoryId: command.memoryId, deleted: true };
            }
            case "diff.refresh":
                return await this.#handleDiffRefresh(command.threadId);
            case "diff.add_comment":
                return await this.#handleDiffAddComment(command);
            case "diff.resolve_comment":
                return this.#handleDiffResolveComment(command);
            case "diff.edit_comment":
                return this.#handleDiffEditComment(command);
            case "diff.delete_comment":
                return this.#handleDiffDeleteComment(command);
            case "driver.upsert": {
                const saved = this.store.upsertDriverConfig(command.config);
                await this.providerStatus.probeInstance(saved.id);
                return { driverInstanceId: saved.id };
            }
            case "driver.delete": {
                const deleted = this.store.deleteDriverConfig(command.driverInstanceId);
                await this.providerStatus.deleteInstance(command.driverInstanceId);
                return { driverInstanceId: command.driverInstanceId, deleted };
            }
            case "driver.probe": {
                if (command.driverInstanceId) {
                    const existing = this.store.getDriverConfig(command.driverInstanceId);
                    if (!existing) {
                        throw new OrchestratorError(
                            "driver.not_found",
                            `Driver instance "${command.driverInstanceId}" not found.`,
                        );
                    }
                    const entry = await this.providerStatus.probeInstance(command.driverInstanceId);
                    return {
                        probed: 1,
                        available: entry.available ? 1 : 0,
                    };
                }
                const drivers = await this.providerStatus.probeAllEnabled();
                return {
                    probed: drivers.filter((d) => d.config.enabled).length,
                    available: drivers.filter((d) => d.available).length,
                };
            }
            case "driver.refresh_usage": {
                const existing = this.store.getDriverConfig(command.driverInstanceId);
                if (!existing) {
                    throw new OrchestratorError(
                        "driver.not_found",
                        `Driver instance "${command.driverInstanceId}" not found.`,
                    );
                }
                const driver = this.registry.get(existing.driver);
                const result = await this.usageQuota.refreshUsage(existing, driver);
                if (!result.skipped) {
                    await this.providerStatus.applyUsageLimits(
                        existing,
                        result.limits,
                        result.quotaSummary,
                    );
                }
                return usageRefreshResultToJson(command.driverInstanceId, result);
            }
            case "driver.refresh_models": {
                const existing = this.store.getDriverConfig(command.driverInstanceId);
                if (!existing) {
                    throw new OrchestratorError(
                        "driver.not_found",
                        `Driver instance "${command.driverInstanceId}" not found.`,
                    );
                }
                const updated = await this.providerStatus.refreshModels(command.driverInstanceId);
                return {
                    driverInstanceId: command.driverInstanceId,
                    modelCount: updated.models?.length ?? 0,
                };
            }
            case "favorites.toggle": {
                const result = this.store.toggleFavoriteModel(
                    command.driverInstanceId,
                    command.model,
                );
                this.store.appendEvent({
                    type: "favorites.updated",
                    favoriteModels: result.favoriteModels,
                });
                return {
                    added: result.added,
                    driverInstanceId: command.driverInstanceId,
                    model: command.model,
                };
            }
            case "permission.upsert_rule": {
                const existing = command.rule.id
                    ? this.store.getPermissionRule(command.rule.id)
                    : undefined;
                const rule: PermissionRule = {
                    id: existing?.id ?? command.rule.id ?? randomUUID(),
                    scope: command.rule.scope,
                    ...(command.rule.projectId !== undefined
                        ? { projectId: command.rule.projectId }
                        : {}),
                    ...(command.rule.threadId !== undefined
                        ? { threadId: command.rule.threadId }
                        : {}),
                    toolName: command.rule.toolName,
                    ...(command.rule.pattern !== undefined
                        ? { pattern: command.rule.pattern }
                        : {}),
                    action: command.rule.action,
                    ...(command.rule.label !== undefined ? { label: command.rule.label } : {}),
                    createdAt: existing?.createdAt ?? new Date().toISOString(),
                };
                this.store.upsertPermissionRule(rule);
                this.#emitPermissionsUpdatedForRule(rule.projectId, rule.threadId);
                return { ruleId: rule.id };
            }
            case "permission.delete_rule": {
                const existing = this.store.getPermissionRule(command.ruleId);
                const deleted = this.store.deletePermissionRule(command.ruleId);
                this.#emitPermissionsUpdatedForRule(
                    command.projectId ?? existing?.projectId,
                    command.threadId ?? existing?.threadId,
                );
                return { ruleId: command.ruleId, deleted };
            }
            case "schedule.upsert": {
                const existing = command.id ? this.store.getSchedule(command.id) : undefined;
                const record: ScheduleRecord = {
                    id: existing?.id ?? command.id ?? randomUUID(),
                    projectId: command.projectId,
                    name: command.name,
                    cronExpr: command.cronExpr,
                    prompt: command.prompt,
                    ...(command.driverInstanceId !== undefined
                        ? { driverInstanceId: command.driverInstanceId }
                        : {}),
                    ...(command.reuseThreadId !== undefined
                        ? { reuseThreadId: command.reuseThreadId }
                        : {}),
                    enabled: command.enabled,
                    ...(command.maxSteps !== undefined ? { maxSteps: command.maxSteps } : {}),
                    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
                    createdAt: existing?.createdAt ?? new Date().toISOString(),
                };
                this.store.upsertSchedule(record);
                this.store.appendEvent({
                    type: "schedules.updated",
                    schedules: this.store.listSchedules(),
                });
                return { scheduleId: record.id };
            }
            case "schedule.delete": {
                const deleted = this.store.deleteSchedule(command.scheduleId);
                this.store.appendEvent({
                    type: "schedules.updated",
                    schedules: this.store.listSchedules(),
                });
                return { scheduleId: command.scheduleId, deleted };
            }
            case "schedule.trigger":
                return await this.channels.triggerSchedule(command.scheduleId);
            case "settings.update": {
                const settings = this.store.updateGlobalSettings(command.patch);
                this.#threadToolSurfaceStats.clear();
                this.store.appendEvent({ type: "settings.updated", settings });
                return { settings } as unknown as JsonValue;
            }
            case "settings.reset": {
                const settings = this.store.resetGlobalSettings();
                this.#threadToolSurfaceStats.clear();
                this.store.appendEvent({ type: "settings.updated", settings });
                return { settings } as unknown as JsonValue;
            }
            case "bot.upsert": {
                const now = new Date().toISOString();
                const existing = command.bot.id
                    ? this.store.getBotConfig(command.bot.id)
                    : undefined;
                const record: BotConfigRecord = {
                    id: existing?.id ?? command.bot.id ?? randomUUID(),
                    name: command.bot.name.trim(),
                    kind: command.bot.kind,
                    enabled: command.bot.enabled,
                    ...(command.bot.defaultProjectId !== undefined
                        ? { defaultProjectId: command.bot.defaultProjectId }
                        : {}),
                    ...(command.bot.defaultDriverInstanceId !== undefined
                        ? { defaultDriverInstanceId: command.bot.defaultDriverInstanceId }
                        : {}),
                    ...(command.bot.defaultApprovalProfile !== undefined
                        ? { defaultApprovalProfile: command.bot.defaultApprovalProfile }
                        : {}),
                    ...(command.bot.defaultExecutionMode !== undefined
                        ? { defaultExecutionMode: command.bot.defaultExecutionMode }
                        : {}),
                    ...(command.bot.outboundUrl !== undefined
                        ? { outboundUrl: command.bot.outboundUrl }
                        : {}),
                    ...(command.bot.secretRef !== undefined
                        ? { secretRef: command.bot.secretRef }
                        : {}),
                    ...(command.bot.allowedChatIds !== undefined
                        ? { allowedChatIds: [...command.bot.allowedChatIds] }
                        : {}),
                    eventSubscriptions: [...command.bot.eventSubscriptions],
                    ...(command.bot.config !== undefined
                        ? { config: { ...command.bot.config } }
                        : {}),
                    createdAt: existing?.createdAt ?? now,
                    updatedAt: now,
                };
                this.store.upsertBotConfig(record);
                await this.channels.syncBot(record);
                const bots = this.channels.listBotStatuses();
                this.store.appendEvent({ type: "bots.updated", bots });
                return { botId: record.id, bots } as unknown as JsonValue;
            }
            case "bot.delete": {
                await this.channels.removeBot(command.botId);
                const deleted = this.store.deleteBotConfig(command.botId);
                const removedBindings = this.store.deleteChannelBindingsByChannel(command.botId);
                if (removedBindings > 0) {
                    this.store.appendEvent({
                        type: "channel_bindings.updated",
                        bindings: this.store.listChannelBindings(),
                    });
                }
                this.store.appendEvent({
                    type: "bots.updated",
                    bots: this.channels.listBotStatuses(),
                });
                return { botId: command.botId, deleted };
            }
            case "bot.set_enabled": {
                const existing = this.store.getBotConfig(command.botId);
                if (!existing) {
                    throw new OrchestratorError(
                        "bot.not_found",
                        `Bot "${command.botId}" not found.`,
                    );
                }
                const updated: BotConfigRecord = {
                    ...existing,
                    enabled: command.enabled,
                    updatedAt: new Date().toISOString(),
                };
                this.store.upsertBotConfig(updated);
                await this.channels.syncBot(updated);
                this.store.appendEvent({
                    type: "bots.updated",
                    bots: this.channels.listBotStatuses(),
                });
                return { botId: command.botId, enabled: command.enabled };
            }
            case "bot.test": {
                const existing = this.store.getBotConfig(command.botId);
                if (!existing) {
                    throw new OrchestratorError(
                        "bot.not_found",
                        `Bot "${command.botId}" not found.`,
                    );
                }
                const result = await this.channels.testBot(command.botId);
                this.store.appendEvent({
                    type: "bots.updated",
                    bots: this.channels.listBotStatuses(),
                });
                return { botId: command.botId, ...result } as unknown as JsonValue;
            }
            case "trigger.upsert":
                return this.#handleTriggerUpsert(command);
            case "trigger.delete":
                return this.#handleTriggerDelete(command.triggerId);
            case "trigger.set_enabled":
                return this.#handleTriggerSetEnabled(command.triggerId, command.enabled);
            case "trigger.fire":
                return await this.#handleTriggerFire(command.triggerId, command.payload);
            case "channel_binding.upsert":
                return this.#handleChannelBindingUpsert(command);
            case "channel_binding.delete":
                return this.#handleChannelBindingDelete(command.bindingId);
            default: {
                const exhaustiveCheck: never = command;
                throw new OrchestratorError(
                    "invalid_command",
                    `Unknown command type: ${String((exhaustiveCheck as { type?: unknown })?.type)}`,
                );
            }
        }
    }

    // ---- Command Handlers ----

    #emitPermissionsUpdatedForRule(projectId?: string, threadId?: string): void {
        if (threadId !== undefined) {
            const thread = this.store.getThread(threadId);
            if (thread) {
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.store.listEffectivePermissionRules(thread.projectId, thread.id),
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
                return;
            }
        }
        if (projectId !== undefined) {
            const projectRules = this.store.listPermissionRules({ scope: "project", projectId });
            this.store.appendEvent(
                {
                    type: "permissions.updated",
                    projectId,
                    rules: projectRules,
                },
                { projectId },
            );
            for (const thread of this.store.listThreads({ projectId })) {
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.store.listEffectivePermissionRules(thread.projectId, thread.id),
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
            }
        }
    }

    #handleProjectCreate(cmd: Extract<HarnessCommand, { type: "project.create" }>): JsonValue {
        const now = new Date().toISOString();
        const project: ProjectRecord = {
            id: randomUUID(),
            name: cmd.name.trim(),
            target: cmd.target,
            ...(cmd.defaultDriverInstanceId !== undefined
                ? { defaultDriverInstanceId: cmd.defaultDriverInstanceId }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : {}),
            ...(cmd.instructions !== undefined ? { instructions: cmd.instructions } : {}),
            ...(cmd.defaultModel !== undefined ? { defaultModel: cmd.defaultModel } : {}),
            ...(cmd.defaultExecutionMode !== undefined
                ? { defaultExecutionMode: cmd.defaultExecutionMode }
                : {}),
            ...(cmd.defaultApprovalProfile !== undefined
                ? { defaultApprovalProfile: cmd.defaultApprovalProfile }
                : {}),
            ...(cmd.defaultReasoningEffort !== undefined
                ? { defaultReasoningEffort: cmd.defaultReasoningEffort }
                : {}),
            ...(cmd.allowedInstances !== undefined
                ? { allowedInstances: [...cmd.allowedInstances] }
                : {}),
            ...(cmd.attachedEnvironments !== undefined
                ? { attachedEnvironments: cmd.attachedEnvironments.map((env) => ({ ...env })) }
                : {}),
            ...(cmd.worktreeBaseRef !== undefined ? { worktreeBaseRef: cmd.worktreeBaseRef } : {}),
            ...(cmd.approvalRules !== undefined ? { approvalRules: [...cmd.approvalRules] } : {}),
            ...(cmd.scripts !== undefined ? { scripts: [...cmd.scripts] } : {}),
            createdAt: now,
            updatedAt: now,
        };
        this.store.appendEvent({ type: "project.upserted", project }, { projectId: project.id });
        this.skillScanner.invalidateCache();
        return { projectId: project.id };
    }

    #handleProjectUpdate(cmd: Extract<HarnessCommand, { type: "project.update" }>): JsonValue {
        const existing = this.store.getProject(cmd.projectId);
        if (!existing) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }

        const nextDefaultDriver =
            cmd.defaultDriverInstanceId === null
                ? undefined
                : (cmd.defaultDriverInstanceId ?? existing.defaultDriverInstanceId);
        const nextInstructions =
            cmd.instructions === null ? undefined : (cmd.instructions ?? existing.instructions);
        const nextDefaultModel =
            cmd.defaultModel === null ? undefined : (cmd.defaultModel ?? existing.defaultModel);
        const nextDefaultExec =
            cmd.defaultExecutionMode === null
                ? undefined
                : (cmd.defaultExecutionMode ?? existing.defaultExecutionMode);
        const nextDefaultApproval =
            cmd.defaultApprovalProfile === null
                ? undefined
                : (cmd.defaultApprovalProfile ?? existing.defaultApprovalProfile);
        const nextDefaultReasoning =
            cmd.defaultReasoningEffort === null
                ? undefined
                : (cmd.defaultReasoningEffort ?? existing.defaultReasoningEffort);
        const nextAllowedInstances =
            cmd.allowedInstances === null
                ? undefined
                : (cmd.allowedInstances ?? existing.allowedInstances);
        const nextAttachedEnvironments =
            cmd.attachedEnvironments === null
                ? undefined
                : (cmd.attachedEnvironments ?? existing.attachedEnvironments);
        const nextWorktreeBaseRef =
            cmd.worktreeBaseRef === null
                ? undefined
                : (cmd.worktreeBaseRef ?? existing.worktreeBaseRef);
        const nextApprovalRules =
            cmd.approvalRules === null ? undefined : (cmd.approvalRules ?? existing.approvalRules);
        const nextScripts = cmd.scripts === null ? undefined : (cmd.scripts ?? existing.scripts);

        const updated: ProjectRecord = {
            id: existing.id,
            name: cmd.name !== undefined ? cmd.name.trim() : existing.name,
            target: cmd.target ?? existing.target,
            ...(nextDefaultDriver !== undefined
                ? { defaultDriverInstanceId: nextDefaultDriver }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : existing.gitWorktreeDefault !== undefined
                  ? { gitWorktreeDefault: existing.gitWorktreeDefault }
                  : {}),
            ...(nextInstructions !== undefined ? { instructions: nextInstructions } : {}),
            ...(nextDefaultModel !== undefined ? { defaultModel: nextDefaultModel } : {}),
            ...(nextDefaultExec !== undefined ? { defaultExecutionMode: nextDefaultExec } : {}),
            ...(nextDefaultApproval !== undefined
                ? { defaultApprovalProfile: nextDefaultApproval }
                : {}),
            ...(nextDefaultReasoning !== undefined
                ? { defaultReasoningEffort: nextDefaultReasoning }
                : {}),
            ...(nextAllowedInstances !== undefined
                ? { allowedInstances: [...nextAllowedInstances] }
                : {}),
            ...(nextAttachedEnvironments !== undefined
                ? { attachedEnvironments: nextAttachedEnvironments.map((env) => ({ ...env })) }
                : {}),
            ...(nextWorktreeBaseRef !== undefined ? { worktreeBaseRef: nextWorktreeBaseRef } : {}),
            ...(nextApprovalRules !== undefined ? { approvalRules: [...nextApprovalRules] } : {}),
            ...(nextScripts !== undefined ? { scripts: [...nextScripts] } : {}),
            createdAt: existing.createdAt,
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "project.upserted", project: updated },
            { projectId: updated.id },
        );
        this.skillScanner.invalidateCache();
        return { projectId: updated.id };
    }

    async #handleProjectDelete(projectId: string): Promise<JsonValue> {
        const projectThreads = this.store.listThreads({ projectId });
        for (const thread of projectThreads) {
            await this.#handleThreadAbort(thread.id).catch(() => undefined);
            this.bridge.revokeThreadScopes(thread.id);
            this.approvals.clearThreadSessionApprovals(thread.id);
            this.#autoWakeupCounts.delete(thread.id);
            this.#abortEpochs.delete(thread.id);
            this.#threadAvailableCommands.delete(thread.id);
            this.#threadToolSurfaceStats.delete(thread.id);
            await this.#cleanupThreadWorktree(thread);
        }
        this.store.appendEvent({ type: "project.deleted", projectId }, { projectId });
        this.skillScanner.invalidateCache();
        return { projectId, deleted: true };
    }

    async #handleProjectOpenScratch(instance?: string): Promise<JsonValue> {
        const locality = await this.resolveInstanceLocality(instance ?? "");
        const existing = this.store.listProjects().find((project) => {
            if (!project.isScratch) return false;
            if (project.target.instance === locality.resolvedName) return true;
            if (
                locality.isLocalHost &&
                (project.target.instance === "local" || project.target.instance === "")
            ) {
                return true;
            }
            return false;
        });

        if (existing) {
            if (locality.isLocalHost) {
                await mkdir(existing.target.path, { recursive: true });
            }
            return { projectId: existing.id, path: existing.target.path, created: false };
        }

        let scratchPath: string;
        if (locality.isLocalHost) {
            scratchPath = resolve(this.#dataDir, "scratch");
            await mkdir(scratchPath, { recursive: true });
        } else {
            const remoteHome = locality.homeDirectory ?? "/tmp";
            scratchPath = posix.join(remoteHome, ".devshell-harness-scratch");
            await this.#withRemoteSession(locality.resolvedName, remoteHome, async (session) => {
                await session.callTool({
                    toolName: "ds_bash_run",
                    input: { command: `mkdir -p ${shellSingleQuote(scratchPath)}` },
                });
            }).catch(() => undefined);
        }

        const now = new Date().toISOString();
        const project: ProjectRecord = {
            id: randomUUID(),
            name: locality.isLocalHost ? "Scratch" : `Scratch (${locality.resolvedName})`,
            isScratch: true,
            target: {
                instance: locality.resolvedName,
                path: scratchPath,
            },
            createdAt: now,
            updatedAt: now,
        };
        this.store.appendEvent({ type: "project.upserted", project }, { projectId: project.id });
        return { projectId: project.id, path: scratchPath, created: true };
    }

    async #handleProjectInitGit(
        cmd: Extract<HarnessCommand, { type: "project.init_git" }>,
    ): Promise<JsonValue> {
        const repoName = cmd.name.trim();
        if (!isSafeRepoDirName(repoName)) {
            throw new OrchestratorError(
                "invalid_command",
                `Invalid repository name "${cmd.name}".`,
            );
        }
        const locality = await this.resolveInstanceLocality(cmd.instance ?? "");
        const homePath = locality.isLocalHost ? homedir() : (locality.homeDirectory ?? "/");

        let targetDir: string;
        if (locality.isLocalHost) {
            const parentDir = resolve(expandTildePath(cmd.parentDir, homePath, false));
            targetDir = resolve(parentDir, repoName);
            await this.vcs.initRepo(targetDir);
        } else {
            const parentDir = posix.resolve(
                homePath,
                expandTildePath(cmd.parentDir, homePath, true),
            );
            targetDir = posix.join(parentDir, repoName);
            await this.#withRemoteSession(locality.resolvedName, homePath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: {
                        command: `mkdir -p ${shellSingleQuote(targetDir)} && git -C ${shellSingleQuote(targetDir)} init`,
                    },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.init_failed",
                        res.text || `Failed to initialize remote repository at ${targetDir}.`,
                    );
                }
            });
        }

        const created = this.#handleProjectCreate({
            type: "project.create",
            name: repoName,
            target: {
                instance: locality.resolvedName,
                path: targetDir,
            },
        }) as { projectId: string };
        return { projectId: created.projectId, path: targetDir };
    }

    async #handleProjectCloneGit(
        cmd: Extract<HarnessCommand, { type: "project.clone_git" }>,
    ): Promise<JsonValue> {
        let safeUrl: string;
        try {
            safeUrl = validateGitCloneUrl(cmd.url);
        } catch (error: unknown) {
            throw new OrchestratorError(
                "invalid_command",
                error instanceof Error ? error.message : String(error),
            );
        }
        const repoName = cmd.name?.trim() || deriveRepoNameFromUrl(safeUrl);
        if (!isSafeRepoDirName(repoName)) {
            throw new OrchestratorError(
                "invalid_command",
                `Invalid repository directory name "${repoName}".`,
            );
        }

        const locality = await this.resolveInstanceLocality(cmd.instance ?? "");
        const homePath = locality.isLocalHost ? homedir() : (locality.homeDirectory ?? "/");

        let targetDir: string;
        if (locality.isLocalHost) {
            const parentDir = resolve(expandTildePath(cmd.parentDir, homePath, false));
            targetDir = resolve(parentDir, repoName);
            await this.vcs.cloneRepo(safeUrl, targetDir);
        } else {
            const parentDir = posix.resolve(
                homePath,
                expandTildePath(cmd.parentDir, homePath, true),
            );
            targetDir = posix.join(parentDir, repoName);
            await this.#withRemoteSession(locality.resolvedName, homePath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: {
                        command: `mkdir -p ${shellSingleQuote(parentDir)} && git clone -- ${shellSingleQuote(safeUrl)} ${shellSingleQuote(targetDir)}`,
                    },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.clone_failed",
                        res.text || `Failed to clone ${safeUrl} into ${targetDir}.`,
                    );
                }
            });
        }

        const created = this.#handleProjectCreate({
            type: "project.create",
            name: repoName,
            target: {
                instance: locality.resolvedName,
                path: targetDir,
            },
        }) as { projectId: string };
        return { projectId: created.projectId, path: targetDir, url: safeUrl };
    }

    async #handleThreadCreate(
        cmd: Extract<HarnessCommand, { type: "thread.create" }>,
    ): Promise<JsonValue> {
        const project = this.store.getProject(cmd.projectId);
        if (!project) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }

        const driverConfig = this.#resolveDriverConfig(
            cmd.driverInstanceId ?? project.defaultDriverInstanceId,
        );

        const now = new Date().toISOString();
        let sid: string;
        let path: string;
        let parentThreadId: string | undefined;
        let parentPath: string | undefined;

        if (cmd.parentThreadId) {
            const parent = this.store.getThread(cmd.parentThreadId);
            if (!parent) {
                throw new OrchestratorError(
                    "thread.parent_not_found",
                    `Parent thread "${cmd.parentThreadId}" not found.`,
                );
            }
            sid = parent.sid;
            parentThreadId = parent.id;
            parentPath = parent.path;
            const childName = cmd.name?.trim() || `agent-${randomUUID().slice(0, 6)}`;
            path = createChildAgentPath(parent.path, childName);
        } else {
            sid = cmd.sid ?? generateSessionId(8);
            const existingSession = this.store.getSession(sid);
            if (!existingSession) {
                const session: SessionRecord = {
                    sid,
                    projectId: project.id,
                    title: cmd.title?.trim() || `${project.name} session`,
                    createdAt: now,
                    updatedAt: now,
                    archived: false,
                };
                this.store.appendEvent(
                    { type: "session.created", session },
                    { projectId: project.id, sid },
                );
            }
            const mainPath = createMainAgentPath(sid);
            const existingMain = this.store.resolveActiveThreadByPath(mainPath);
            if (!existingMain) {
                path = mainPath;
            } else {
                const childName = cmd.name?.trim() || `branch-${randomUUID().slice(0, 6)}`;
                path = createChildAgentPath(mainPath, childName);
                parentThreadId = existingMain.id;
                parentPath = existingMain.path;
            }
        }

        const existingActive = this.store.resolveActiveThreadByPath(path);
        if (existingActive) {
            throw new OrchestratorError(
                "thread.path_exists",
                `An active thread already exists at "${path}".`,
            );
        }

        const baseTarget = cmd.target ?? project.target;
        let target = { ...baseTarget };
        const locality = await this.resolveInstanceLocality(target.instance);
        if (cmd.target?.worktree !== undefined && locality.isLocalHost) {
            const worktreesRoot = resolve(this.#dataDir, "worktrees");
            const suppliedPath = resolve(cmd.target.worktree.path);
            if (!isPathInsideDirectory(worktreesRoot, suppliedPath)) {
                throw new OrchestratorError(
                    "workspace.path_forbidden",
                    `Caller-supplied worktree path "${cmd.target.worktree.path}" must reside inside managed worktrees directory.`,
                );
            }
        }
        const globalSettings = this.store.getGlobalSettings();
        const shouldCreateWorktree =
            (cmd.worktree ?? project.gitWorktreeDefault ?? globalSettings.defaultWorktree) === true;

        if (
            shouldCreateWorktree &&
            !target.worktree &&
            locality.isLocalHost &&
            (await this.vcs.isGitRepo(target.path))
        ) {
            const parsed = parseAgentPath(path);
            const safeName = sanitizeWorktreeName(parsed.name);
            const suffix = randomUUID().slice(0, 8);
            const branchName = `harness/${sid}/${safeName}-${suffix}`;
            // B-7: store worktrees strictly OUTSIDE the repo under dataDir/worktrees/<projectId>/
            const worktreePath = join(
                this.#dataDir,
                "worktrees",
                project.id,
                `${sid}-${safeName}-${suffix}`,
            );
            const worktree = await this.vcs.createWorktree(
                target.path,
                branchName,
                worktreePath,
                project.worktreeBaseRef,
            );
            target = {
                ...target,
                worktree,
            };
        }

        const driver = this.registry.get(driverConfig.driver);
        const remoteDefaultStrict =
            !locality.isLocalHost && driver?.capabilities.disableBuiltinTools === true;
        const executionMode: ExecutionMode =
            cmd.executionMode ??
            project.defaultExecutionMode ??
            (remoteDefaultStrict
                ? "devshell-strict"
                : (driverConfig.defaultExecutionMode ?? globalSettings.defaultExecutionMode));
        const approvalProfile: ApprovalProfile =
            cmd.approvalProfile ??
            project.defaultApprovalProfile ??
            driverConfig.defaultApprovalProfile ??
            globalSettings.defaultApprovalProfile;
        const reasoningEffort: ReasoningEffort | undefined =
            cmd.reasoningEffort ??
            project.defaultReasoningEffort ??
            driverConfig.defaultReasoningEffort;
        const model =
            cmd.model ??
            (driverConfig.id === project.defaultDriverInstanceId
                ? project.defaultModel
                : undefined) ??
            driverConfig.model;

        const parsedPath = parseAgentPath(path);
        const currentDepth = Math.max(0, parsedPath.segments.length - 1);
        const boundaryAllowedInstances =
            cmd.capabilityBoundary !== undefined
                ? this.#resolveEffectiveAllowedInstances(
                      project,
                      target.instance,
                      cmd.capabilityBoundary.allowedInstances,
                  )
                : undefined;
        const capabilityBoundary: CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined
                ? {
                      executionMode: cmd.capabilityBoundary.executionMode ?? executionMode,
                      ...(boundaryAllowedInstances !== undefined
                          ? { allowedInstances: boundaryAllowedInstances }
                          : {}),
                      workspaceScope:
                          cmd.capabilityBoundary.workspaceScope ??
                          (target.worktree ? "worktree-only" : "project-root"),
                      canSpawn:
                          cmd.capabilityBoundary.canSpawn ?? currentDepth < this.#maxAgentDepth,
                      ...(cmd.capabilityBoundary.allowedDrivers !== undefined
                          ? { allowedDrivers: cmd.capabilityBoundary.allowedDrivers }
                          : {}),
                      maxDepth:
                          cmd.capabilityBoundary.maxDepth ??
                          Math.max(0, this.#maxAgentDepth - currentDepth),
                      ...(cmd.capabilityBoundary.maxAutoWakeups !== undefined
                          ? { maxAutoWakeups: cmd.capabilityBoundary.maxAutoWakeups }
                          : { maxAutoWakeups: this.#maxAutoWakeups }),
                  }
                : undefined;

        const thread: ThreadRecord = {
            id: randomUUID(),
            sid,
            projectId: project.id,
            path,
            ...(parentThreadId !== undefined ? { parentThreadId } : {}),
            ...(parentPath !== undefined ? { parentPath } : {}),
            origin: cmd.origin ?? "user",
            lifecycle: "alive",
            runState: "idle",
            driverInstanceId: driverConfig.id,
            driverKind: driverConfig.driver,
            ...(model !== undefined ? { model } : {}),
            executionMode,
            approvalProfile,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(capabilityBoundary !== undefined ? { capabilityBoundary } : {}),
            ...(cmd.isBot === true ? { isBot: true } : {}),
            ...(cmd.botPersona !== undefined ? { botPersona: cmd.botPersona } : {}),
            target,
            title: cmd.title?.trim() || parseAgentPath(path).name,
            pendingApprovalCount: 0,
            createdAt: now,
            updatedAt: now,
        };

        this.store.appendEvent(
            { type: "thread.created", thread },
            { projectId: project.id, sid, threadId: thread.id },
        );

        return {
            threadId: thread.id,
            sid: thread.sid,
            path: thread.path,
        };
    }

    #handleThreadUpdate(cmd: Extract<HarnessCommand, { type: "thread.update" }>): JsonValue {
        const existing = this.store.getThread(cmd.threadId);
        if (!existing) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }

        const now = new Date().toISOString();
        const currentPolicy = this.getEffectivePermissionPolicy(existing);
        const nextExecutionMode = cmd.executionMode ?? existing.executionMode;
        const nextApprovalProfile = cmd.approvalProfile ?? existing.approvalProfile;
        const nextBoundary: CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined || cmd.executionMode !== undefined
                ? {
                      ...currentPolicy.boundary,
                      ...(cmd.capabilityBoundary ?? {}),
                      executionMode:
                          cmd.capabilityBoundary?.executionMode ??
                          cmd.executionMode ??
                          currentPolicy.boundary.executionMode,
                  }
                : existing.capabilityBoundary;

        const nextLifecycle =
            cmd.archived === undefined
                ? existing.lifecycle
                : cmd.archived
                  ? "archived"
                  : existing.lifecycle === "archived"
                    ? "alive"
                    : existing.lifecycle;

        const nextBotPersona: BotPersona | undefined =
            cmd.botPersona === null ? undefined : (cmd.botPersona ?? existing.botPersona);
        const { botPersona: _prevPersona, isBot: _prevIsBot, ...existingWithoutBot } = existing;
        const nextIsBot = cmd.isBot ?? existing.isBot;

        const updated: ThreadRecord = {
            ...existingWithoutBot,
            ...(cmd.title !== undefined ? { title: cmd.title.trim() || existing.title } : {}),
            ...(cmd.pinned !== undefined ? { pinned: cmd.pinned } : {}),
            ...(cmd.unread !== undefined ? { unread: cmd.unread } : {}),
            lifecycle: nextLifecycle,
            executionMode: nextExecutionMode,
            ...(nextApprovalProfile !== undefined ? { approvalProfile: nextApprovalProfile } : {}),
            ...(cmd.reasoningEffort !== undefined ? { reasoningEffort: cmd.reasoningEffort } : {}),
            ...(nextBoundary !== undefined ? { capabilityBoundary: nextBoundary } : {}),
            ...(nextIsBot === true ? { isBot: true } : {}),
            ...(nextBotPersona !== undefined ? { botPersona: nextBotPersona } : {}),
            updatedAt: now,
        };

        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );

        const permissionsChanged =
            cmd.approvalProfile !== undefined ||
            cmd.executionMode !== undefined ||
            cmd.capabilityBoundary !== undefined;

        const updatedPolicy = this.getEffectivePermissionPolicy(updated);
        if (permissionsChanged) {
            this.#threadToolSurfaceStats.delete(updated.id);
            this.store.appendEvent(
                {
                    type: "permissions.updated",
                    projectId: updated.projectId,
                    sid: updated.sid,
                    threadId: updated.id,
                    approvalProfile: updatedPolicy.approvalProfile,
                    boundary: updatedPolicy.boundary,
                    rules: updatedPolicy.rules,
                },
                { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
            );
        }

        const propagatedThreadIds: string[] = [];
        if (cmd.propagateToChildren === true && permissionsChanged) {
            const sessionThreads = this.store.listSessionThreads(updated.sid);
            for (const candidate of sessionThreads) {
                if (
                    candidate.id === updated.id ||
                    candidate.lifecycle !== "alive" ||
                    !isDescendantPath(candidate.path, updated.path)
                ) {
                    continue;
                }
                const candidatePolicy = this.getEffectivePermissionPolicy(candidate);
                const attenuated = attenuatePermissionPolicy(updatedPolicy, {
                    approvalProfile: candidatePolicy.approvalProfile,
                    boundary: candidatePolicy.boundary,
                });
                const updatedChild: ThreadRecord = {
                    ...candidate,
                    executionMode: attenuated.boundary.executionMode,
                    approvalProfile: attenuated.approvalProfile,
                    capabilityBoundary: attenuated.boundary,
                    updatedAt: now,
                };
                this.store.appendEvent(
                    { type: "thread.updated", thread: updatedChild },
                    {
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                    },
                );
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                        approvalProfile: attenuated.approvalProfile,
                        boundary: attenuated.boundary,
                        rules: this.store.listEffectivePermissionRules(
                            updatedChild.projectId,
                            updatedChild.id,
                        ),
                    },
                    {
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                    },
                );
                propagatedThreadIds.push(updatedChild.id);
                this.#threadToolSurfaceStats.delete(updatedChild.id);
            }
        }

        return {
            threadId: updated.id,
            ...(propagatedThreadIds.length > 0 ? { propagatedThreadIds } : {}),
        };
    }

    #collectDescendantThreadsDeepestFirst(rootThread: ThreadRecord): ThreadRecord[] {
        const visited = new Set<string>([rootThread.id]);
        const bfsOrder: ThreadRecord[] = [];
        const queue: ThreadRecord[] = [rootThread];
        const sessionThreads = this.store.listSessionThreads(rootThread.sid);

        while (queue.length > 0) {
            const current = queue.shift()!;
            const children = this.store.listChildThreads(current.id);
            for (const child of children) {
                if (visited.has(child.id)) continue;
                visited.add(child.id);
                bfsOrder.push(child);
                queue.push(child);
            }
        }
        // Also capture any same-session path descendants whose parentThreadId may be missing
        for (const candidate of sessionThreads) {
            if (visited.has(candidate.id)) continue;
            if (isDescendantPath(candidate.path, rootThread.path)) {
                visited.add(candidate.id);
                bfsOrder.push(candidate);
            }
        }
        return bfsOrder.reverse();
    }

    async #handleThreadDelete(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const descendants = this.#collectDescendantThreadsDeepestFirst(thread);
        const targets = [...descendants, thread];
        for (const target of targets) {
            await this.#handleThreadAbort(target.id).catch(() => undefined);
            this.bridge.revokeThreadScopes(target.id);
            this.approvals.clearThreadSessionApprovals(target.id);
            this.questions.cancelThreadQuestions(target.id);
            this.#autoWakeupCounts.delete(target.id);
            this.#abortEpochs.delete(target.id);
            this.#threadAvailableCommands.delete(target.id);
            this.#threadToolSurfaceStats.delete(target.id);
            await this.#cleanupThreadWorktree(target);
            this.store.appendEvent(
                { type: "thread.deleted", threadId: target.id },
                { projectId: target.projectId, sid: target.sid, threadId: target.id },
            );
        }
        return {
            threadId: thread.id,
            deleted: true,
            ...(descendants.length > 0
                ? { deletedDescendantIds: descendants.map((d) => d.id) }
                : {}),
        };
    }

    #handleThreadMoveProject(threadId: string, projectId: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const project = this.store.getProject(projectId);
        if (!project) {
            throw new OrchestratorError("project.not_found", `Project "${projectId}" not found.`);
        }
        if (thread.projectId === project.id) {
            return { threadId: thread.id, projectId: project.id };
        }
        const updated: ThreadRecord = {
            ...thread,
            projectId: project.id,
            target: { ...project.target },
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );
        return { threadId: updated.id, projectId: project.id };
    }

    async #handleThreadFork(threadId: string, title?: string): Promise<JsonValue> {
        const source = this.store.getThread(threadId);
        if (!source) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const createdRaw = await this.#handleThreadCreate({
            type: "thread.create",
            projectId: source.projectId,
            title: title?.trim() || `${source.title} (fork)`,
            origin: source.origin,
            driverInstanceId: source.driverInstanceId,
            ...(source.model !== undefined ? { model: source.model } : {}),
            executionMode: source.executionMode,
            ...(source.reasoningEffort !== undefined
                ? { reasoningEffort: source.reasoningEffort }
                : {}),
            ...(source.approvalProfile !== undefined
                ? { approvalProfile: source.approvalProfile }
                : {}),
            ...(source.capabilityBoundary !== undefined
                ? { capabilityBoundary: source.capabilityBoundary }
                : {}),
            target: {
                instance: source.target.instance,
                path: source.target.path,
            },
        });
        const created = createdRaw as { threadId: string; sid: string; path: string };
        const forked = this.store.getThread(created.threadId);
        if (!forked) {
            throw new OrchestratorError(
                "thread.not_found",
                `Forked thread "${created.threadId}" could not be loaded.`,
            );
        }

        const sourceItems = this.store.listItems(source.id);
        const now = new Date().toISOString();
        const scope = { projectId: forked.projectId, sid: forked.sid, threadId: forked.id };
        let lastClonedSeq = 0;
        const clonedItems: StepItem[] = [];
        for (const item of sourceItems) {
            if (item.kind === "approval") continue;
            const seq = this.store.nextItemSeq(forked.id);
            lastClonedSeq = seq;
            const cloned: StepItem = {
                ...item,
                id: `fork:${randomUUID()}`,
                threadId: forked.id,
                seq,
                createdAt: now,
            };
            clonedItems.push(cloned);
            this.store.appendEvent({ type: "item.appended", item: cloned }, scope);
        }

        const driverConfig = this.#resolveDriverConfig(source.driverInstanceId);
        const driver = this.registry.get(driverConfig.driver);
        if (
            driver &&
            !driver.capabilities.fork &&
            (clonedItems.length > 0 || source.compactionSummary?.trim())
        ) {
            const handoffLines: string[] = [];
            if (source.compactionSummary?.trim()) {
                handoffLines.push(
                    `Prior summary: ${source.compactionSummary.trim().slice(0, 1_200)}`,
                );
            }
            const userMsgs = clonedItems
                .filter(
                    (item): item is Extract<StepItem, { kind: "user_message" }> =>
                        item.kind === "user_message",
                )
                .slice(-5);
            if (userMsgs.length > 0) {
                handoffLines.push(
                    `Recent user messages from forked thread "${source.title}":\n${userMsgs
                        .map((m) => `- ${m.text.trim().slice(0, 300)}`)
                        .join("\n")}`,
                );
            }
            const toolNames = [
                ...new Set(
                    clonedItems
                        .filter(
                            (item): item is ToolCallStepItem =>
                                item.kind === "tool_call" && item.toolName.length > 0,
                        )
                        .map((t) => t.toolName),
                ),
            ];
            if (toolNames.length > 0) {
                handoffLines.push(`Tools used: ${toolNames.slice(0, 12).join(", ")}`);
            }
            const assistantMsgs = clonedItems
                .filter(
                    (item): item is Extract<StepItem, { kind: "assistant_message" }> =>
                        item.kind === "assistant_message" && item.text.trim().length > 0,
                )
                .slice(-2);
            if (assistantMsgs.length > 0) {
                handoffLines.push(
                    `Latest assistant responses:\n${assistantMsgs
                        .map((m) => `- ${m.text.trim().slice(0, 800)}`)
                        .join("\n")}`,
                );
            }
            const handoffSummary = handoffLines.join("\n\n").trim();
            if (handoffSummary.length > 0) {
                const latestForked = this.store.getThread(forked.id) ?? forked;
                this.store.appendEvent(
                    {
                        type: "thread.updated",
                        thread: {
                            ...latestForked,
                            compactionSummary: handoffSummary,
                            ...(lastClonedSeq > 0 ? { compactedUpToSeq: lastClonedSeq } : {}),
                            updatedAt: now,
                        },
                    },
                    scope,
                );
            }
        }

        return {
            threadId: forked.id,
            sid: forked.sid,
            path: forked.path,
            sourceThreadId: source.id,
        };
    }

    async #handleThreadClear(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        if (
            this.#busyThreads.has(threadId) ||
            this.#activeTurnControllers.has(threadId) ||
            (this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0
        ) {
            await this.#handleThreadAbort(threadId);
            await this.effects.drain("driver", threadId);
        }

        const removedTurnIds = [
            ...this.store.listTurns(threadId).map((t) => t.id),
            ...this.store.listQueuedTurns(threadId).map((t) => t.id),
        ];
        const removedItemIds = this.store.listItems(threadId).map((item) => item.id);
        const scope = { projectId: thread.projectId, sid: thread.sid, threadId };

        this.store.appendEvent(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: "",
                removedTurnIds,
                removedItemIds,
            },
            scope,
        );

        this.approvals.clearThreadSessionApprovals(threadId);
        const refreshed = this.store.getThread(threadId) ?? thread;
        const {
            externalSessionId: _ext,
            totalTokens: _total,
            latestInputTokens: _in,
            latestCachedTokens: _cached,
            latestOutputTokens: _out,
            lastTurnId: _lastTurn,
            ...rest
        } = refreshed;
        const clearedThread: ThreadRecord = {
            ...rest,
            runState: "idle",
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent({ type: "thread.updated", thread: clearedThread }, scope);

        return {
            threadId,
            cleared: true,
            removedTurnIds,
            removedItemIds,
        };
    }

    async #handleVcsSwitchBranch(
        cmd: Extract<HarnessCommand, { type: "vcs.switch_branch" }>,
    ): Promise<JsonValue> {
        const { thread, workPath, locality } = await this.#resolveThreadWorkspace(cmd.threadId);
        let safeBranch: string;
        let safeBaseRef: string | undefined;
        try {
            safeBranch = validateGitRefName("branch", cmd.branch);
            safeBaseRef =
                cmd.baseRef !== undefined && cmd.baseRef.trim().length > 0
                    ? validateGitRefName("baseRef", cmd.baseRef)
                    : undefined;
        } catch (error: unknown) {
            throw new OrchestratorError(
                "invalid_command",
                error instanceof Error ? error.message : String(error),
            );
        }

        let result: { branch: string; created: boolean };
        if (locality.isLocalHost) {
            result = await this.vcs.switchBranch(workPath, safeBranch, {
                ...(cmd.create !== undefined ? { create: cmd.create } : {}),
                ...(safeBaseRef !== undefined ? { baseRef: safeBaseRef } : {}),
            });
        } else {
            const gitCmd =
                cmd.create === true
                    ? safeBaseRef !== undefined
                        ? `git checkout -b ${shellSingleQuote(safeBranch)} ${shellSingleQuote(safeBaseRef)}`
                        : `git checkout -b ${shellSingleQuote(safeBranch)}`
                    : `git checkout ${shellSingleQuote(safeBranch)}`;
            await this.#withRemoteSession(locality.resolvedName, workPath, async (session) => {
                const res = await session.callTool({
                    toolName: "ds_bash_run",
                    input: { command: gitCmd },
                });
                if (res.isError) {
                    throw new OrchestratorError(
                        "vcs.switch_failed",
                        res.text || `Failed to switch branch to "${safeBranch}".`,
                    );
                }
            });
            result = { branch: safeBranch, created: cmd.create === true };
        }

        const files = await this.getThreadDiff(thread.id).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return {
            threadId: thread.id,
            branch: result.branch,
            created: result.created,
        };
    }

    async #handleThreadCompact(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.get(driverConfig.driver);

        const turns = this.store.listTurns(threadId);
        const allItems = this.store.listItems(threadId);
        const prevCutoff = thread.compactedUpToSeq ?? 0;
        const recentItems = allItems.filter(
            (item) =>
                item.seq > prevCutoff &&
                !(item.kind === "system_notice" && item.id.startsWith("notice:compact:")),
        );

        let driverCompacted = false;
        let driverSummary: string | undefined;
        if (driver?.compactConversation) {
            const rawCompactResult = await driver
                .compactConversation(driverConfig, thread, undefined, recentItems)
                .catch(() => false as const);
            if (typeof rawCompactResult === "boolean") {
                driverCompacted = rawCompactResult;
            } else if (rawCompactResult && typeof rawCompactResult === "object") {
                driverCompacted = rawCompactResult.compacted;
                const trimmedSummary = rawCompactResult.summary?.trim();
                if (trimmedSummary && trimmedSummary.length > 0) {
                    driverSummary = trimmedSummary;
                }
            }
        }

        let summaryText: string;
        if (driverCompacted && driverSummary !== undefined) {
            summaryText = driverSummary;
        } else {
            const toolCalls = recentItems.filter((item) => item.kind === "tool_call");
            const userMessages = recentItems.filter((item) => item.kind === "user_message");
            const assistantMessages = recentItems.filter(
                (item) => item.kind === "assistant_message",
            );
            const lastAssistant = assistantMessages[assistantMessages.length - 1];

            const summarySections: string[] = [];
            if (thread.compactionSummary) {
                summarySections.push(
                    `Prior summary: ${thread.compactionSummary.slice(0, 600)}${thread.compactionSummary.length > 600 ? "..." : ""}`,
                );
            }
            summarySections.push(
                `Context compacted (${turns.length} turns, ${allItems.length} items, ${toolCalls.length} recent tool calls)${driverCompacted ? " [driver compacted]" : ""}.`,
            );
            if (userMessages.length > 0) {
                const recentGoals = userMessages
                    .slice(-3)
                    .map((m) => (m.kind === "user_message" ? m.text.trim().slice(0, 160) : ""))
                    .filter((text) => text.length > 0);
                if (recentGoals.length > 0) {
                    summarySections.push(`Recent user goals:\n- ${recentGoals.join("\n- ")}`);
                }
            }
            if (toolCalls.length > 0) {
                const toolNames = [
                    ...new Set(toolCalls.map((t) => (t.kind === "tool_call" ? t.toolName : ""))),
                ].filter((name) => name.length > 0);
                if (toolNames.length > 0) {
                    summarySections.push(`Tools used: ${toolNames.slice(0, 12).join(", ")}`);
                }
            }
            if (lastAssistant && lastAssistant.kind === "assistant_message") {
                const clipped = lastAssistant.text.trim().slice(0, 600);
                summarySections.push(
                    `Latest highlight: ${clipped}${lastAssistant.text.trim().length > 600 ? "..." : ""}`,
                );
            }

            summaryText = summarySections.join("\n");
        }

        const noticeSeq = this.store.nextItemSeq(thread.id);
        const compactedUpToSeq = noticeSeq;
        const now = new Date().toISOString();
        const scope = { projectId: thread.projectId, sid: thread.sid, threadId: thread.id };

        const updatedThread: ThreadRecord = {
            ...thread,
            compactionSummary: summaryText,
            compactedUpToSeq,
            updatedAt: now,
        };
        this.store.appendEvent({ type: "thread.updated", thread: updatedThread }, scope);

        const noticeId = `notice:compact:${randomUUID()}`;
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "system_notice",
                    id: noticeId,
                    threadId: thread.id,
                    ...(thread.lastTurnId !== undefined ? { turnId: thread.lastTurnId } : {}),
                    seq: noticeSeq,
                    level: "info",
                    text: summaryText,
                    createdAt: now,
                },
            },
            scope,
        );
        return {
            threadId: thread.id,
            noticeId,
            summary: summaryText,
            compactedUpToSeq,
            driverCompacted,
        };
    }

    async #handleThreadSend(
        cmd: Extract<HarnessCommand, { type: "thread.send" }>,
        isAutoWakeup: boolean,
        suppressUserItem = false,
        inboundChannelContext?: TurnInboundChannelContext,
    ): Promise<JsonValue> {
        if (cmd.idempotencyKey) {
            const cached = this.store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) {
                return cached;
            }
        }

        let thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        if (thread.lifecycle !== "alive") {
            throw new OrchestratorError(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        }

        if (!isAutoWakeup) {
            this.#autoWakeupCounts.delete(thread.id);
        }

        const mode: InteractMode = cmd.mode ?? "followUp";
        const overrides: QueuedTurnOverrides | undefined =
            cmd.executionMode !== undefined ||
            cmd.driverInstanceId !== undefined ||
            cmd.model !== undefined ||
            cmd.reasoningEffort !== undefined ||
            cmd.approvalProfile !== undefined
                ? {
                      ...(cmd.executionMode !== undefined
                          ? { executionMode: cmd.executionMode }
                          : {}),
                      ...(cmd.driverInstanceId !== undefined
                          ? { driverInstanceId: cmd.driverInstanceId }
                          : {}),
                      ...(cmd.model !== undefined ? { model: cmd.model } : {}),
                      ...(cmd.reasoningEffort !== undefined
                          ? { reasoningEffort: cmd.reasoningEffort }
                          : {}),
                      ...(cmd.approvalProfile !== undefined
                          ? { approvalProfile: cmd.approvalProfile }
                          : {}),
                  }
                : undefined;

        const driverConfig = this.#resolveDriverConfig(
            overrides?.driverInstanceId ?? thread.driverInstanceId,
        );
        const driver = this.registry.require(driverConfig.driver);

        // Live steering when thread is currently running
        if (
            this.#activeTurnControllers.has(thread.id) &&
            mode === "steer" &&
            driver.capabilities.steer &&
            driver.steer
        ) {
            const steered = await driver.steer(thread.id, cmd.message);
            if (steered) {
                const steerTurnId = thread.lastTurnId ?? randomUUID();
                if (!suppressUserItem) {
                    this.store.appendEvent(
                        {
                            type: "item.appended",
                            item: {
                                kind: "user_message",
                                id: `user:${randomUUID()}`,
                                threadId: thread.id,
                                turnId: steerTurnId,
                                seq: this.store.nextItemSeq(thread.id),
                                text: cmd.message,
                                ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                                createdAt: new Date().toISOString(),
                            },
                        },
                        { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                    );
                }
                const result: JsonValue = {
                    threadId: thread.id,
                    turnId: steerTurnId,
                    acceptedMode: "steer",
                    status: "running",
                };
                if (cmd.idempotencyKey) {
                    this.store.setIdempotentResult(cmd.idempotencyKey, result);
                }
                return result;
            }
        }

        // P0-2: Recompute busy state AFTER awaiting driver.steer() so Turn 2 is never orphaned
        // if Turn 1 finished while steer() was in flight.
        const stillBusy =
            this.#busyThreads.has(thread.id) ||
            this.#activeTurnControllers.has(thread.id) ||
            (this.#pendingDriverTurns.get(thread.id) ?? 0) > 0;

        const now = new Date().toISOString();
        const turnId = randomUUID();
        const scope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        // B-4: If busy and NOT interrupting, enqueue into queuedTurns WITHOUT overwriting active runState/lastTurnId
        if (stillBusy && mode !== "interrupt") {
            const queuedTurn: TurnRecord = {
                id: turnId,
                threadId: thread.id,
                state: "queued",
                inputText: cmd.message,
                mode,
                ...(overrides?.reasoningEffort !== undefined
                    ? { reasoningEffort: overrides.reasoningEffort }
                    : thread.reasoningEffort !== undefined
                      ? { reasoningEffort: thread.reasoningEffort }
                      : {}),
                ...(overrides?.approvalProfile !== undefined
                    ? { approvalProfile: overrides.approvalProfile }
                    : thread.approvalProfile !== undefined
                      ? { approvalProfile: thread.approvalProfile }
                      : {}),
                startedAt: now,
            };
            const queue = this.#queuedTurnsByThread.get(thread.id) ?? [];
            queue.push({
                turn: queuedTurn,
                abortEpoch: this.#getAbortEpoch(thread.id),
                ...(overrides !== undefined ? { overrides } : {}),
                ...(cmd.attachments !== undefined ? { attachments: cmd.attachments } : {}),
                ...(suppressUserItem ? { suppressUserItem: true } : {}),
                ...(inboundChannelContext !== undefined ? { inboundChannelContext } : {}),
            });
            this.#queuedTurnsByThread.set(thread.id, queue);
            this.store.appendEvent({ type: "turn.queued", turn: queuedTurn }, scope);

            const result: JsonValue = {
                threadId: thread.id,
                turnId,
                acceptedMode: mode,
                status: "queued",
            };
            if (cmd.idempotencyKey) {
                this.store.setIdempotentResult(cmd.idempotencyKey, result);
            }
            return result;
        }

        if (stillBusy && mode === "interrupt") {
            await this.#handleThreadAbort(thread.id);
            await this.effects.drain("driver", thread.id);
            const refreshed = this.store.getThread(thread.id);
            if (!refreshed || refreshed.lifecycle !== "alive") {
                throw new OrchestratorError(
                    "thread.terminated",
                    `Thread "${thread.path}" is no longer active.`,
                );
            }
            thread = refreshed;
        }

        // Apply optional per-send overrides immediately for a turn starting now
        if (overrides !== undefined) {
            thread = this.#applyThreadSendOverrides(thread, overrides);
        }

        const epoch = this.#getAbortEpoch(thread.id);
        this.#markDriverTurnScheduled(thread.id);
        if (inboundChannelContext !== undefined) {
            this.#turnInboundChannelContext.set(turnId, inboundChannelContext);
        }

        const turn: TurnRecord = {
            id: turnId,
            threadId: thread.id,
            state: "queued",
            inputText: cmd.message,
            mode,
            ...(thread.reasoningEffort !== undefined
                ? { reasoningEffort: thread.reasoningEffort }
                : {}),
            ...(thread.approvalProfile !== undefined
                ? { approvalProfile: thread.approvalProfile }
                : {}),
            startedAt: now,
        };

        this.store.appendEvent({ type: "turn.started", turn }, scope);
        if (!suppressUserItem) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "user_message",
                        id: `user:${turnId}`,
                        threadId: thread.id,
                        turnId,
                        seq: this.store.nextItemSeq(thread.id),
                        text: cmd.message,
                        ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                        createdAt: now,
                    },
                },
                scope,
            );
        }

        // Schedule asynchronous execution on the per-thread "driver" lane (INV-4)
        void this.effects
            .enqueue("driver", thread.id, async () => {
                await this.#executeTurn(
                    thread.id,
                    turnId,
                    cmd.message,
                    mode,
                    epoch,
                    cmd.attachments,
                );
            })
            .catch(() => undefined);

        const result: JsonValue = {
            threadId: thread.id,
            turnId,
            acceptedMode: mode,
            status: "queued",
        };
        if (cmd.idempotencyKey) {
            this.store.setIdempotentResult(cmd.idempotencyKey, result);
        }
        return result;
    }

    #handleCancelQueuedTurn(threadId: string, turnId: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const queue = this.#queuedTurnsByThread.get(threadId);
        const index = queue?.findIndex((entry) => entry.turn.id === turnId) ?? -1;
        if (!queue || index === -1) {
            throw new OrchestratorError(
                "turn.not_found",
                `Queued turn "${turnId}" not found on thread "${threadId}".`,
            );
        }
        queue.splice(index, 1);
        if (queue.length === 0) {
            this.#queuedTurnsByThread.delete(threadId);
        }
        this.store.appendEvent(
            {
                type: "turn.dequeued",
                threadId,
                turnId,
                reason: "cancelled",
            },
            { projectId: thread.projectId, sid: thread.sid, threadId },
        );
        return { threadId, turnId, cancelled: true };
    }

    #handleEditQueuedTurn(threadId: string, turnId: string, message: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const queue = this.#queuedTurnsByThread.get(threadId);
        const entry = queue?.find((item) => item.turn.id === turnId);
        if (!entry) {
            throw new OrchestratorError(
                "turn.not_found",
                `Queued turn "${turnId}" not found on thread "${threadId}".`,
            );
        }
        entry.turn = {
            ...entry.turn,
            inputText: message,
        };
        this.store.appendEvent(
            {
                type: "turn.dequeued",
                threadId,
                turnId,
                reason: "edited",
                newInputText: message,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId },
        );
        return { threadId, turnId, edited: true };
    }

    async #handleThreadAbort(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        // B-4: increment abortEpoch and cancel all queued turns BEFORE aborting active controller
        this.#bumpAbortEpoch(threadId);
        this.#cancelQueuedTurnsForThread(thread);

        const controller = this.#activeTurnControllers.get(threadId);
        if (controller) {
            controller.abort();
        }
        const driver = this.registry.get(thread.driverKind);
        if (driver?.abort) {
            await driver.abort(threadId).catch(() => undefined);
        }
        return { threadId, aborted: true };
    }

    async #handleThreadTerminate(threadId: string, reason?: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const descendants = this.#collectDescendantThreadsDeepestFirst(thread).filter(
            (child) => child.lifecycle !== "terminated",
        );
        const targets = [...descendants, thread];
        for (const target of targets) {
            await this.#handleThreadAbort(target.id).catch(() => undefined);
            this.bridge.revokeThreadScopes(target.id);
            this.approvals.clearThreadSessionApprovals(target.id);
            this.questions.cancelThreadQuestions(target.id);
            this.#autoWakeupCounts.delete(target.id);
            this.#abortEpochs.delete(target.id);
            this.#threadAvailableCommands.delete(target.id);
            this.#threadToolSurfaceStats.delete(target.id);
            await this.#cleanupThreadWorktree(target);
            this.store.appendEvent(
                {
                    type: "thread.terminated",
                    threadId: target.id,
                    path: target.path,
                    ...(reason !== undefined ? { reason } : {}),
                },
                { projectId: target.projectId, sid: target.sid, threadId: target.id },
            );
        }
        return {
            threadId,
            terminated: true,
            ...(descendants.length > 0
                ? { terminatedDescendantIds: descendants.map((d) => d.id) }
                : {}),
        };
    }

    async #handleThreadRollback(threadId: string, turnId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }

        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.require(driverConfig.driver);

        // Honest capability invariant (INV-5): check BEFORE touching VCS or state!
        assertCapabilities(driver, ["rollbackConversation"]);

        // B-4: ensure no active or queued turns race with rollback
        if (
            this.#busyThreads.has(threadId) ||
            this.#activeTurnControllers.has(threadId) ||
            (this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0
        ) {
            await this.#handleThreadAbort(threadId);
            await this.effects.drain("driver", threadId);
        }

        // Wait for any in-flight VCS checkpoints on this thread before restoring
        await this.effects.drain("vcs", threadId);

        const targetTurn = this.store.getTurn(turnId);
        if (!targetTurn || targetTurn.threadId !== threadId) {
            throw new OrchestratorError(
                "turn.not_found",
                `Turn "${turnId}" not found on thread "${threadId}".`,
            );
        }

        if (driver.rollbackConversation) {
            const ok = await driver.rollbackConversation(driverConfig, thread, turnId);
            if (!ok) {
                throw new DriverCapabilityError(driver.kind, ["rollbackConversation"]);
            }
        }

        let vcsRestored = false;
        const locality = await this.resolveInstanceLocality(thread.target.instance);
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        if (targetTurn.checkpointRef) {
            if (workPath && locality.isLocalHost) {
                vcsRestored = await this.vcs.restoreCheckpoint(workPath, targetTurn.checkpointRef);
            }
        }

        const scope = { projectId: thread.projectId, sid: thread.sid, threadId };
        const { removedTurnIds, removedItemIds } = this.store.computeRollbackDelta(
            threadId,
            turnId,
        );

        // Emit authoritative thread.rolled_back event (which also projects the SQLite rollback)
        this.store.appendEvent(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: turnId,
                removedTurnIds,
                removedItemIds,
            },
            scope,
        );

        // Clear session approval cache for rolled-back thread (B-4)
        this.approvals.clearThreadSessionApprovals(threadId);

        const refreshed = this.store.getThread(threadId);
        if (refreshed) {
            this.store.appendEvent({ type: "thread.updated", thread: refreshed }, scope);
        }

        if (workPath) {
            const files = await this.getThreadDiff(threadId).catch(() => []);
            this.store.appendEvent({ type: "diff.updated", threadId, files }, scope);
        }

        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "system_notice",
                    id: `notice:rollback:${randomUUID()}`,
                    threadId,
                    turnId,
                    seq: this.store.nextItemSeq(threadId),
                    level: "info",
                    text: `Rolled back thread to turn ${turnId}${vcsRestored ? " (VCS checkpoint restored)" : ""}.`,
                    createdAt: new Date().toISOString(),
                },
            },
            scope,
        );

        return { threadId, turnId, vcsRestored, removedTurnIds, removedItemIds };
    }

    #handleThreadSwitchDriver(
        threadId: string,
        driverInstanceId: string,
        model?: string,
    ): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const config = this.#resolveDriverConfig(driverInstanceId);
        const kindChanged = config.driver !== thread.driverKind;
        const updated: ThreadRecord = {
            ...thread,
            driverInstanceId: config.id,
            driverKind: config.driver,
            model: model ?? config.model ?? (kindChanged ? undefined : thread.model),
            ...(kindChanged ? { externalSessionId: undefined } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.#threadAvailableCommands.delete(updated.id);
        this.#threadToolSurfaceStats.delete(updated.id);
        const scope = { projectId: updated.projectId, sid: updated.sid, threadId: updated.id };
        this.store.appendEvent({ type: "thread.updated", thread: updated }, scope);
        this.store.appendEvent(
            { type: "thread.commands_updated", threadId: updated.id, commands: [] },
            scope,
        );
        return {
            threadId: updated.id,
            driverInstanceId: updated.driverInstanceId,
            driverKind: updated.driverKind,
        };
    }

    async #handleDiffRefresh(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const files = await this.getThreadDiff(threadId).catch(() => []);
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, fileCount: files.length };
    }

    async #handleDiffAddComment(
        cmd: Extract<HarnessCommand, { type: "diff.add_comment" }>,
    ): Promise<JsonValue> {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        const comment: DiffCommentRecord = {
            id: randomUUID(),
            threadId: thread.id,
            filePath: cmd.filePath,
            line: cmd.line,
            body: cmd.body,
            resolved: false,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "diff.comment_added", comment },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );

        if (cmd.sendToAgent) {
            await this.#handleThreadSend(
                {
                    type: "thread.send",
                    threadId: thread.id,
                    message: `[Diff Review Comment on ${cmd.filePath}:${cmd.line}]\n${cmd.body}`,
                    mode: "followUp",
                },
                false,
            );
        }

        return { commentId: comment.id };
    }

    #handleDiffResolveComment(
        cmd: Extract<HarnessCommand, { type: "diff.resolve_comment" }>,
    ): JsonValue {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        this.store.appendEvent(
            {
                type: "diff.comment_resolved",
                threadId: thread.id,
                commentId: cmd.commentId,
                resolved: cmd.resolved,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, commentId: cmd.commentId, resolved: cmd.resolved };
    }

    #handleDiffEditComment(cmd: Extract<HarnessCommand, { type: "diff.edit_comment" }>): JsonValue {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        this.store.appendEvent(
            {
                type: "diff.comment_updated",
                threadId: thread.id,
                commentId: cmd.commentId,
                body: cmd.body,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, commentId: cmd.commentId, body: cmd.body };
    }

    #handleDiffDeleteComment(
        cmd: Extract<HarnessCommand, { type: "diff.delete_comment" }>,
    ): JsonValue {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        this.store.appendEvent(
            {
                type: "diff.comment_deleted",
                threadId: thread.id,
                commentId: cmd.commentId,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, commentId: cmd.commentId, deleted: true };
    }

    // ---- Turn Execution Pipeline (Driver Lane) ----

    #getAbortEpoch(threadId: string): number {
        return this.#abortEpochs.get(threadId) ?? 0;
    }

    #bumpAbortEpoch(threadId: string): number {
        const next = this.#getAbortEpoch(threadId) + 1;
        this.#abortEpochs.set(threadId, next);
        return next;
    }

    #cancelQueuedTurnsForThread(thread: ThreadRecord): void {
        const queue = this.#queuedTurnsByThread.get(thread.id);
        if (!queue || queue.length === 0) return;
        this.#queuedTurnsByThread.delete(thread.id);
        const scope = { projectId: thread.projectId, sid: thread.sid, threadId: thread.id };
        for (const entry of queue) {
            this.store.appendEvent(
                {
                    type: "turn.dequeued",
                    threadId: thread.id,
                    turnId: entry.turn.id,
                    reason: "cancelled",
                },
                scope,
            );
        }
    }

    #applyThreadSendOverrides(thread: ThreadRecord, overrides: QueuedTurnOverrides): ThreadRecord {
        const nextDriver =
            overrides.driverInstanceId !== undefined
                ? this.#resolveDriverConfig(overrides.driverInstanceId)
                : this.#resolveDriverConfig(thread.driverInstanceId);
        const switchedDriverKind = nextDriver.driver !== thread.driverKind;
        const updated: ThreadRecord = {
            ...thread,
            driverInstanceId: nextDriver.id,
            driverKind: nextDriver.driver,
            model: overrides.model ?? (switchedDriverKind ? nextDriver.model : thread.model),
            executionMode: overrides.executionMode ?? thread.executionMode,
            ...(overrides.reasoningEffort !== undefined
                ? { reasoningEffort: overrides.reasoningEffort }
                : {}),
            ...(overrides.approvalProfile !== undefined
                ? { approvalProfile: overrides.approvalProfile }
                : {}),
            ...(switchedDriverKind ? { externalSessionId: undefined } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );
        return updated;
    }

    #markDriverTurnScheduled(threadId: string): void {
        this.#busyThreads.add(threadId);
        this.#pendingDriverTurns.set(threadId, (this.#pendingDriverTurns.get(threadId) ?? 0) + 1);
    }

    #markDriverTurnFinished(threadId: string): number {
        const next = Math.max(0, (this.#pendingDriverTurns.get(threadId) ?? 1) - 1);
        if (next === 0) {
            this.#pendingDriverTurns.delete(threadId);
        } else {
            this.#pendingDriverTurns.set(threadId, next);
        }
        return next;
    }

    #resolveModelContextWindow(thread: ThreadRecord): number | undefined {
        if (thread.contextWindow !== undefined) {
            return thread.contextWindow;
        }
        const driverStatus = this.providerStatus.getStatus(thread.driverInstanceId);
        const models = driverStatus?.models;
        if (!models || models.length === 0) return undefined;
        if (thread.model) {
            const matched = models.find((m) => m.id === thread.model);
            if (matched?.contextWindow !== undefined) return matched.contextWindow;
        }
        const fallback = models.find((m) => m.isDefault) ?? models[0];
        return fallback?.contextWindow;
    }

    async #cleanupThreadWorktree(thread: ThreadRecord): Promise<void> {
        if (!thread.target.worktree) return;
        const locality = await this.resolveInstanceLocality(thread.target.instance);
        if (locality.isLocalHost) {
            await this.vcs
                .removeWorktree(
                    thread.target.path,
                    thread.target.worktree.path,
                    thread.target.worktree.branch,
                    join(this.#dataDir, "worktrees"),
                )
                .catch(() => undefined);
        }
    }

    async #executeTurn(
        threadId: string,
        turnId: string,
        inputText: string,
        mode: InteractMode,
        epoch: number,
        attachments?: readonly (AttachmentRecord | AttachmentRef)[],
    ): Promise<void> {
        // B-4: abortEpoch guard before starting
        if (this.#getAbortEpoch(threadId) !== epoch) {
            const remaining = this.#markDriverTurnFinished(threadId);
            this.#drainNextQueuedTurnOrIdle(threadId, epoch, remaining);
            return;
        }

        const thread = this.store.getThread(threadId);
        if (!thread || thread.lifecycle !== "alive") {
            const remaining = this.#markDriverTurnFinished(threadId);
            if (remaining === 0) {
                this.#busyThreads.delete(threadId);
            }
            return;
        }

        const project = this.store.getProject(thread.projectId);
        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver: EngineDriver = this.registry.require(driverConfig.driver);
        const eventScope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        const abortController = new AbortController();
        this.#activeTurnControllers.set(threadId, abortController);
        this.#activeTurnIds.set(threadId, turnId);

        let controlSession: ControlBridgeSession | undefined;
        let issuedScopeToken: string | undefined;
        let flushAllToolProgress: (() => void) | undefined;

        try {
            const globalSettings = this.store.getGlobalSettings();
            const effectivePolicy = this.getEffectivePermissionPolicy(thread);
            const effectiveExecutionMode = effectivePolicy.boundary.executionMode;
            const attachedEnvs = project?.attachedEnvironments;

            // Honest executionMode check: devshell-strict requires disableBuiltinTools
            if (
                effectiveExecutionMode === "devshell-strict" &&
                !driver.capabilities.disableBuiltinTools
            ) {
                throw new DriverCapabilityError(driver.kind, ["disableBuiltinTools"]);
            }

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "starting",
                },
                eventScope,
            );

            const locality = await this.resolveInstanceLocality(thread.target.instance);
            const workPath = thread.target.worktree?.path ?? thread.target.path;
            const primaryInstance = locality.resolvedName;

            let effectiveAllowedInstances = effectivePolicy.boundary.allowedInstances;
            if (
                locality.isLocalHost &&
                effectiveAllowedInstances !== undefined &&
                !effectiveAllowedInstances.includes(primaryInstance)
            ) {
                const threadInst = thread.target.instance.trim() || "local";
                if (
                    effectiveAllowedInstances.includes(threadInst) ||
                    effectiveAllowedInstances.includes("local")
                ) {
                    effectiveAllowedInstances = [
                        primaryInstance,
                        ...effectiveAllowedInstances.filter(
                            (name) => name !== threadInst && name !== "local",
                        ),
                    ];
                }
            }

            let availableRemoteInstances: string[] | undefined;
            if (effectiveExecutionMode !== "devshell-disabled") {
                const instanceSnapshot = await this.#fetchControlInstances(false);
                if (instanceSnapshot.controlConnected && instanceSnapshot.entries.length > 0) {
                    const allowedSet =
                        effectiveAllowedInstances !== undefined
                            ? new Set(
                                  effectiveAllowedInstances
                                      .map((name) => name.trim())
                                      .filter((name) => name.length > 0),
                              )
                            : undefined;
                    const primaryNames = new Set<string>([
                        primaryInstance,
                        thread.target.instance.trim(),
                        ...(locality.isLocalHost ? ["local"] : []),
                    ]);
                    const remotes: string[] = [];
                    const seenRemotes = new Set<string>();
                    for (const entry of instanceSnapshot.entries) {
                        const name = entry.name.trim();
                        if (
                            !name ||
                            !entry.ready ||
                            seenRemotes.has(name) ||
                            primaryNames.has(name)
                        ) {
                            continue;
                        }
                        if (locality.isLocalHost && entry.kind === "local") {
                            continue;
                        }
                        if (allowedSet !== undefined && !allowedSet.has(name)) {
                            continue;
                        }
                        seenRemotes.add(name);
                        remotes.push(name);
                    }
                    if (remotes.length > 0) {
                        availableRemoteInstances = remotes;
                    }
                }
            }

            // Optional Control IPC workspace session for DevShell Bridge tools (skipped in devshell-disabled)
            let toolSurface: BridgeToolSurface | undefined;
            if (
                effectiveExecutionMode !== "devshell-disabled" &&
                this.#controlClient &&
                this.#controlClient.isConnected()
            ) {
                try {
                    controlSession = await this.#controlClient.openWorkspaceSession({
                        instance: locality.resolvedName,
                        workspace: workPath,
                        ...(effectiveAllowedInstances !== undefined
                            ? { allowedInstances: effectiveAllowedInstances }
                            : {}),
                        ...(attachedEnvs !== undefined
                            ? { attachedEnvironments: attachedEnvs }
                            : {}),
                        signal: abortController.signal,
                    });
                    toolSurface = new BridgeToolSurface({
                        client: this.#controlClient,
                        session: controlSession,
                        executionMode: effectiveExecutionMode,
                        excludeLocalBuiltins:
                            locality.isLocalHost &&
                            effectiveExecutionMode === "local-hybrid" &&
                            driver.kind !== "native",
                        // B-5: forward effective CapabilityBoundary allowedInstances
                        ...(effectiveAllowedInstances !== undefined
                            ? { allowedInstances: effectiveAllowedInstances }
                            : {}),
                        ...(attachedEnvs !== undefined
                            ? { attachedEnvironments: attachedEnvs }
                            : {}),
                    });
                    this.#activeToolSurfaces.set(threadId, toolSurface);
                } catch (error) {
                    if (!isControlOfflineError(error)) {
                        // Degrade gracefully if session fails while standalone
                        controlSession = undefined;
                    }
                }
            }

            const exposureMode = this.#resolveExposureMode(
                driver.kind,
                globalSettings.toolDiscoveryMode,
            );

            const parsedPath = parseAgentPath(thread.path);
            const currentDepth = Math.max(0, parsedPath.segments.length - 1);
            const scopeGrant: BridgeScopeGrant = {
                threadId: thread.id,
                sid: thread.sid,
                selfPath: thread.path,
                ...(thread.parentThreadId !== undefined
                    ? { parentThreadId: thread.parentThreadId }
                    : {}),
                ...(thread.parentPath !== undefined ? { parentPath: thread.parentPath } : {}),
                projectId: thread.projectId,
                driverKind: driver.kind,
                executionMode: effectiveExecutionMode,
                exposureMode,
                enableProgrammaticToolCalling:
                    globalSettings.enableProgrammaticToolCalling === true,
                approvalProfile: effectivePolicy.approvalProfile,
                policy: effectivePolicy,
                workspacePath: workPath,
                primaryInstance,
                isLocalHost: locality.isLocalHost,
                ...(effectiveAllowedInstances !== undefined
                    ? { allowedInstances: effectiveAllowedInstances }
                    : {}),
                allowedSessions: [],
                maxDepth: currentDepth + effectivePolicy.boundary.maxDepth,
                currentDepth,
                canSpawn:
                    effectivePolicy.boundary.canSpawn && effectivePolicy.boundary.maxDepth > 0,
                ...(toolSurface !== undefined ? { toolSurface } : {}),
            };
            const issued = this.bridge.issueScope(scopeGrant);
            issuedScopeToken = issued.token;
            this.#threadToolSurfaceStats.set(threadId, this.bridge.getToolSurfaceStats(scopeGrant));

            const directToolExecutor = this.bridge.createDirectToolExecutor(scopeGrant);
            const mcpBridge: DriverMcpInjection | undefined =
                effectiveExecutionMode === "devshell-disabled" && driver.kind !== "native"
                    ? undefined
                    : driver.capabilities.mcpInjection && this.#bridgeEndpointUrl
                      ? {
                            endpointUrl: this.#bridgeEndpointUrl,
                            bearerToken: issued.token,
                            serverName: "devshell-harness",
                            exposureMode,
                        }
                      : undefined;

            const rawHistory = this.store.listItems(threadId);
            const compactedCutoff = thread.compactedUpToSeq;
            const history: StepItem[] =
                compactedCutoff !== undefined && compactedCutoff > 0
                    ? [
                          ...(thread.compactionSummary
                              ? [
                                    {
                                        kind: "system_notice" as const,
                                        id: `compacted:${thread.id}:${compactedCutoff}`,
                                        threadId: thread.id,
                                        seq: compactedCutoff,
                                        level: "info" as const,
                                        text: `[Compacted Conversation Summary]\n${thread.compactionSummary}`,
                                        createdAt: thread.updatedAt,
                                    },
                                ]
                              : []),
                          ...rawHistory.filter(
                              (item) =>
                                  item.seq > compactedCutoff &&
                                  !(
                                      item.kind === "system_notice" &&
                                      item.id.startsWith("notice:compact:")
                                  ),
                          ),
                      ]
                    : rawHistory;
            const memorySnippets = [
                ...this.store.searchMemories({
                    scope: "project",
                    projectId: thread.projectId,
                    limit: 10,
                }),
                ...this.store.searchMemories({ scope: "global", limit: 5 }),
            ];

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "running",
                },
                eventScope,
            );

            const createdItems = new Set<string>();
            const toolCallItemIds = new Map<string, string>();
            const streamedToolOutput = new Map<string, string>();
            const toolProgressBuffers = new Map<
                string,
                { chunk: string; timer?: ReturnType<typeof setTimeout> }
            >();
            const TOOL_PROGRESS_THROTTLE_MS = 100;

            const flushToolProgressForCall = (callId: string): void => {
                const entry = toolProgressBuffers.get(callId);
                if (!entry) return;
                if (entry.timer !== undefined) {
                    clearTimeout(entry.timer);
                    entry.timer = undefined;
                }
                const delta = entry.chunk;
                entry.chunk = "";
                toolProgressBuffers.delete(callId);
                if (delta.length === 0) return;
                const itemId = toolCallItemIds.get(callId);
                if (!itemId) return;
                streamedToolOutput.set(callId, `${streamedToolOutput.get(callId) ?? ""}${delta}`);
                this.store.appendEvent(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "output",
                        delta,
                    },
                    eventScope,
                );
            };

            flushAllToolProgress = (): void => {
                for (const callId of [...toolProgressBuffers.keys()]) {
                    flushToolProgressForCall(callId);
                }
            };

            const streamingItemIds = new Set<string>();
            const pendingMetadataOps: Promise<void>[] = [];
            let lastStepUsage:
                | {
                      inputTokens: number;
                      outputTokens: number;
                      cachedTokens?: number;
                      contextWindow?: number;
                  }
                | undefined;

            const emitDriverEvent = (ev: DriverTurnEvent): void => {
                const now = new Date().toISOString();
                switch (ev.type) {
                    case "startup_phase":
                        return;

                    case "available_commands": {
                        const nextCommands = [...ev.commands];
                        const prevCommands =
                            this.#threadAvailableCommands.get(threadId) ??
                            this.store.getThreadAvailableCommands(threadId);
                        if (JSON.stringify(prevCommands) !== JSON.stringify(nextCommands)) {
                            this.#threadAvailableCommands.set(threadId, nextCommands);
                            this.store.appendEvent(
                                {
                                    type: "thread.commands_updated",
                                    threadId,
                                    commands: nextCommands,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "thinking_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "thinking",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "assistant_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "assistant_message",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "tool_start": {
                        const itemId = `tool:${turnId}:${ev.callId}`;
                        toolCallItemIds.set(ev.callId, itemId);
                        createdItems.add(itemId);
                        const item: ToolCallStepItem = {
                            kind: "tool_call",
                            id: itemId,
                            threadId,
                            turnId,
                            seq: this.store.nextItemSeq(threadId),
                            callId: ev.callId,
                            toolName: ev.toolName,
                            source: ev.source,
                            input: ev.input,
                            status: "running",
                            createdAt: now,
                        };
                        this.store.appendEvent({ type: "item.appended", item }, eventScope);
                        return;
                    }

                    case "tool_progress": {
                        if (!toolCallItemIds.has(ev.callId) || ev.chunk.length === 0) return;
                        let entry = toolProgressBuffers.get(ev.callId);
                        if (!entry) {
                            entry = { chunk: ev.chunk };
                            toolProgressBuffers.set(ev.callId, entry);
                        } else {
                            entry.chunk += ev.chunk;
                        }
                        if (entry.timer === undefined) {
                            const callId = ev.callId;
                            entry.timer = setTimeout(() => {
                                flushToolProgressForCall(callId);
                            }, TOOL_PROGRESS_THROTTLE_MS);
                            entry.timer.unref?.();
                        }
                        return;
                    }

                    case "tool_end": {
                        flushToolProgressForCall(ev.callId);
                        const itemId = toolCallItemIds.get(ev.callId);
                        if (!itemId) return;
                        const priorStreamed = streamedToolOutput.get(ev.callId) ?? "";
                        streamedToolOutput.delete(ev.callId);
                        let finalDelta: string | undefined = ev.output;
                        let replaceOutput = false;
                        if (finalDelta !== undefined && priorStreamed.length > 0) {
                            if (finalDelta === priorStreamed) {
                                finalDelta = undefined;
                            } else if (finalDelta.startsWith(priorStreamed)) {
                                const remainder = finalDelta.slice(priorStreamed.length);
                                finalDelta = remainder.length > 0 ? remainder : undefined;
                            } else {
                                // Authoritative final output differs from partial streamed chunks;
                                // replace rather than duplicating streamed lines.
                                replaceOutput = true;
                            }
                        }
                        this.store.appendEvent(
                            {
                                type: "item.delta",
                                threadId,
                                turnId,
                                itemId,
                                field: ev.error ? "error" : "output",
                                ...(finalDelta !== undefined ? { delta: finalDelta } : {}),
                                ...(replaceOutput ? { replace: true } : {}),
                                status: ev.error ? "failed" : "completed",
                                ...(ev.error !== undefined ? { error: ev.error } : {}),
                                ...(ev.durationMs !== undefined
                                    ? { durationMs: ev.durationMs }
                                    : {}),
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "external_session": {
                        const latest = this.store.getThread(threadId);
                        if (latest && latest.externalSessionId !== ev.externalSessionId) {
                            this.store.appendEvent(
                                {
                                    type: "thread.updated",
                                    thread: {
                                        ...latest,
                                        externalSessionId: ev.externalSessionId,
                                        updatedAt: now,
                                    },
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "token_usage": {
                        const latest = this.store.getThread(threadId) ?? thread;
                        const eventContextWindow =
                            "contextWindow" in ev && typeof ev.contextWindow === "number"
                                ? ev.contextWindow
                                : undefined;
                        const contextWindow =
                            eventContextWindow ?? this.#resolveModelContextWindow(latest);
                        lastStepUsage = {
                            inputTokens: ev.inputTokens,
                            outputTokens: ev.outputTokens,
                            ...(ev.cachedTokens !== undefined
                                ? { cachedTokens: ev.cachedTokens }
                                : {}),
                            ...(contextWindow !== undefined ? { contextWindow } : {}),
                        };
                        this.store.appendEvent(
                            {
                                type: "thread.usage_updated",
                                threadId,
                                latestInputTokens: ev.inputTokens,
                                ...(ev.cachedTokens !== undefined
                                    ? { latestCachedTokens: ev.cachedTokens }
                                    : {}),
                                latestOutputTokens: ev.outputTokens,
                                ...(contextWindow !== undefined ? { contextWindow } : {}),
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "notice": {
                        this.store.appendEvent(
                            {
                                type: "item.appended",
                                item: {
                                    kind: "system_notice",
                                    id: `notice:${randomUUID()}`,
                                    threadId,
                                    turnId,
                                    seq: this.store.nextItemSeq(threadId),
                                    level: ev.level,
                                    text: ev.text,
                                    createdAt: now,
                                },
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "rate_limit_update": {
                        const op = this.usageQuota
                            .recordPassiveUpdate(driverConfig, ev.limits)
                            .then(async (res) => {
                                if (res.changed) {
                                    await this.providerStatus.applyUsageLimits(
                                        driverConfig,
                                        res.limits,
                                        res.quotaSummary,
                                    );
                                }
                            })
                            .catch(() => undefined);
                        pendingMetadataOps.push(op);
                        return;
                    }

                    case "driver_metadata_discovered": {
                        const latest = this.store.getThread(threadId) ?? thread;
                        if (
                            ev.contextWindow !== undefined &&
                            latest.contextWindow !== ev.contextWindow
                        ) {
                            this.store.appendEvent(
                                {
                                    type: "thread.usage_updated",
                                    threadId,
                                    contextWindow: ev.contextWindow,
                                },
                                eventScope,
                            );
                        }
                        const op = this.providerStatus
                            .mergeDiscoveredMetadata(driverConfig.id, {
                                ...(ev.models !== undefined ? { models: ev.models } : {}),
                                ...(ev.modes !== undefined ? { modes: ev.modes } : {}),
                                ...(ev.commands !== undefined ? { commands: ev.commands } : {}),
                                ...(ev.contextWindow !== undefined
                                    ? { contextWindow: ev.contextWindow }
                                    : {}),
                                ...(latest.model !== undefined
                                    ? { activeModelId: latest.model }
                                    : {}),
                            })
                            .then(() => undefined)
                            .catch(() => undefined);
                        pendingMetadataOps.push(op);
                        return;
                    }

                    case "compaction_applied": {
                        const latest = this.store.getThread(threadId);
                        if (latest) {
                            const nextCutoff = ev.compactedUpToSeq ?? latest.compactedUpToSeq;
                            this.store.appendEvent(
                                {
                                    type: "thread.updated",
                                    thread: {
                                        ...latest,
                                        compactionSummary: ev.summary,
                                        ...(nextCutoff !== undefined
                                            ? { compactedUpToSeq: nextCutoff }
                                            : {}),
                                        updatedAt: now,
                                    },
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "plan_updated": {
                        this.store.appendEvent(
                            {
                                type: "thread.plan_updated",
                                threadId,
                                steps: ev.steps.map((step) => ({ ...step })),
                            },
                            eventScope,
                        );
                        return;
                    }
                }
            };

            const latestThread = this.store.getThread(threadId) ?? thread;
            const normalizedAttachments = normalizeAttachments(attachments);

            // Only expand local SKILL.md into prompt for driver-native; Claude/Codex/ACP have native skill systems
            let effectiveInputText = inputText;
            if (driver.kind === "native") {
                const skillWorkspaceRoots: string[] = [];
                if (locality.isLocalHost) {
                    if (workPath) skillWorkspaceRoots.push(workPath);
                    if (latestThread.target.path && latestThread.target.path !== workPath) {
                        skillWorkspaceRoots.push(latestThread.target.path);
                    }
                }
                const skillExpansion = await this.skillScanner.expandSkillsForPrompt(
                    inputText,
                    skillWorkspaceRoots,
                );
                effectiveInputText = skillExpansion.expandedPrompt;
            } else if (
                !latestThread.externalSessionId &&
                latestThread.compactionSummary?.trim() &&
                this.store.listTurns(threadId).length <= 1
            ) {
                effectiveInputText = `[Prior Conversation Context]\n${latestThread.compactionSummary.trim()}\n\n---\n\n${effectiveInputText}`;
            }

            const botSystemPrompt =
                latestThread.botPersona?.enabled !== false
                    ? latestThread.botPersona?.systemPrompt?.trim() || undefined
                    : undefined;
            const boundChannelSummary = this.#buildBoundChannelSummary(threadId);
            const botContextBlock =
                botSystemPrompt !== undefined || boundChannelSummary !== undefined
                    ? buildDevShellContextBlock({
                          executionMode: "devshell-disabled",
                          target: latestThread.target,
                          ...(botSystemPrompt !== undefined ? { botSystemPrompt } : {}),
                          ...(boundChannelSummary !== undefined ? { boundChannelSummary } : {}),
                      })
                    : undefined;
            const combinedProjectInstructions = [
                project?.instructions?.trim(),
                botContextBlock?.trim(),
            ]
                .filter((part): part is string => Boolean(part && part.length > 0))
                .join("\n\n");

            const turnContext: DriverTurnContext = {
                thread: latestThread,
                turnId,
                inputText: effectiveInputText,
                mode,
                approvalProfile: effectivePolicy.approvalProfile,
                ...(latestThread.reasoningEffort !== undefined
                    ? { reasoningEffort: latestThread.reasoningEffort }
                    : {}),
                capabilityBoundary: effectivePolicy.boundary,
                toolDiscoveryMode: globalSettings.toolDiscoveryMode,
                strictKeepWebSearch: globalSettings.strictKeepWebSearch,
                enableProgrammaticToolCalling:
                    globalSettings.enableProgrammaticToolCalling === true,
                ...(attachedEnvs !== undefined ? { attachedEnvironments: attachedEnvs } : {}),
                ...(availableRemoteInstances !== undefined ? { availableRemoteInstances } : {}),
                ...(normalizedAttachments !== undefined
                    ? { attachments: normalizedAttachments }
                    : {}),
                history,
                memorySnippets,
                ...(combinedProjectInstructions.length > 0
                    ? { projectInstructions: combinedProjectInstructions }
                    : {}),
                ...(mcpBridge !== undefined ? { mcpBridge } : {}),
                toolExecutor: directToolExecutor,
                requestApproval: async (req) =>
                    await this.approvals.requestApproval({
                        threadId,
                        threadPath: latestThread.path,
                        turnId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        signal: abortController.signal,
                    }),
                requestUserInput: async (req) =>
                    await this.questions.requestUserInput({
                        threadId,
                        turnId,
                        request: req,
                        signal: abortController.signal,
                    }),
                emit: emitDriverEvent,
                signal: abortController.signal,
            };
            const result = await driver.runTurn(driverConfig, turnContext);
            flushAllToolProgress?.();

            if (pendingMetadataOps.length > 0) {
                await Promise.allSettled(pendingMetadataOps);
            }

            // Close streaming flags on any streamed assistant/thinking items
            for (const itemId of streamingItemIds) {
                this.store.appendEvent(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "status",
                        streaming: false,
                    },
                    eventScope,
                );
            }

            if (result.externalSessionId) {
                const current = this.store.getThread(threadId);
                if (current && current.externalSessionId !== result.externalSessionId) {
                    this.store.appendEvent(
                        {
                            type: "thread.updated",
                            thread: {
                                ...current,
                                externalSessionId: result.externalSessionId,
                                updatedAt: new Date().toISOString(),
                            },
                        },
                        eventScope,
                    );
                }
            }

            const existingTurn = this.store.getTurn(turnId);
            const finalState: RunState =
                abortController.signal.aborted || result.status === "aborted"
                    ? "aborted"
                    : result.status === "completed"
                      ? "completed"
                      : "failed";
            const finishedAt = new Date().toISOString();
            const completedTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: finalState,
                inputText,
                mode,
                ...(existingTurn?.reasoningEffort !== undefined
                    ? { reasoningEffort: existingTurn.reasoningEffort }
                    : {}),
                ...(existingTurn?.approvalProfile !== undefined
                    ? { approvalProfile: existingTurn.approvalProfile }
                    : {}),
                ...(existingTurn?.checkpointRef !== undefined
                    ? { checkpointRef: existingTurn.checkpointRef }
                    : {}),
                ...(result.error !== undefined ? { error: result.error } : {}),
                ...(result.tokenUsage !== undefined ? { tokenUsage: result.tokenUsage } : {}),
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: completedTurn }, eventScope);

            // Session-first channel fallback auto-reply (ONLY for inbound IM turns with replyMode="fallback"
            // where the model did NOT explicitly call channel_reply / channel_send for that source channel/chat).
            const inboundCtx = this.#turnInboundChannelContext.get(turnId);
            if (
                inboundCtx !== undefined &&
                inboundCtx.replyMode === "fallback" &&
                finalState === "completed"
            ) {
                const sentSet = this.#turnOutboundSends.get(turnId);
                const alreadySentExplicitly =
                    sentSet !== undefined &&
                    (sentSet.has(`${inboundCtx.channelId}:${inboundCtx.chatId ?? ""}`) ||
                        sentSet.has(inboundCtx.channelId));
                if (!alreadySentExplicitly) {
                    const binding = this.store.getChannelBinding(inboundCtx.bindingId);
                    if (!binding || binding.outboundEnabled) {
                        let replyText = result.assistantText?.trim();
                        if (!replyText) {
                            const items = this.store.listItems(threadId);
                            for (let i = items.length - 1; i >= 0; i -= 1) {
                                const item = items[i]!;
                                if (
                                    item.kind === "assistant_message" &&
                                    item.turnId === turnId &&
                                    item.text.trim().length > 0
                                ) {
                                    replyText = item.text.trim();
                                    break;
                                }
                            }
                        }
                        if (replyText && replyText.length > 0) {
                            const targetChat = inboundCtx.chatId ?? binding?.targetChatId;
                            await this.channels
                                .sendOutboundMessage(inboundCtx.channelId, targetChat, replyText)
                                .catch(() => undefined);
                        }
                    }
                }
            }

            if (lastStepUsage !== undefined) {
                const currentForUsage = this.store.getThread(threadId) ?? latestThread;
                const contextWindow =
                    lastStepUsage.contextWindow ?? this.#resolveModelContextWindow(currentForUsage);
                // Preserve final step's per-call input/cached/output context usage (do NOT overwrite with summed multi-step totals)
                this.store.appendEvent(
                    {
                        type: "thread.usage_updated",
                        threadId,
                        ...(contextWindow !== undefined ? { contextWindow } : {}),
                        latestInputTokens: lastStepUsage.inputTokens,
                        ...(lastStepUsage.cachedTokens !== undefined
                            ? { latestCachedTokens: lastStepUsage.cachedTokens }
                            : {}),
                        latestOutputTokens: lastStepUsage.outputTokens,
                    },
                    eventScope,
                );
            } else if (result.tokenUsage !== undefined) {
                const currentForUsage = this.store.getThread(threadId) ?? latestThread;
                const contextWindow = this.#resolveModelContextWindow(currentForUsage);
                if (
                    contextWindow !== undefined &&
                    currentForUsage.contextWindow !== contextWindow
                ) {
                    this.store.appendEvent(
                        {
                            type: "thread.usage_updated",
                            threadId,
                            contextWindow,
                            latestInputTokens: result.tokenUsage.inputTokens,
                            ...(result.tokenUsage.cachedTokens !== undefined
                                ? { latestCachedTokens: result.tokenUsage.cachedTokens }
                                : {}),
                            latestOutputTokens: result.tokenUsage.outputTokens,
                        },
                        eventScope,
                    );
                }
            }

            // Enqueue VCS hidden ref checkpoint + diff.updated asynchronously (INV-4)
            if (finalState === "completed" && workPath) {
                void this.effects
                    .enqueue("vcs", threadId, async () => {
                        let checkpointRef: string | undefined;
                        let diff: DiffFileRecord[];
                        if (locality.isLocalHost) {
                            checkpointRef = await this.vcs.captureCheckpoint(
                                workPath,
                                threadId,
                                turnId,
                            );
                            if (checkpointRef) {
                                this.store.appendEvent(
                                    {
                                        type: "checkpoint.recorded",
                                        threadId,
                                        turnId,
                                        checkpointRef,
                                    },
                                    eventScope,
                                );
                            }
                            diff = await this.vcs.getWorkingDiff(workPath);
                        } else {
                            diff = await this.getThreadDiff(threadId).catch(() => []);
                        }
                        this.store.appendEvent(
                            { type: "diff.updated", threadId, files: diff },
                            eventScope,
                        );
                        if (diff.length > 0) {
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "diff_summary",
                                        id: `diff:${turnId}`,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        files: diff.map((f) => ({
                                            path: f.path,
                                            additions: f.additions,
                                            deletions: f.deletions,
                                            patch: f.patch,
                                        })),
                                        ...(checkpointRef !== undefined ? { checkpointRef } : {}),
                                        createdAt: new Date().toISOString(),
                                    },
                                },
                                eventScope,
                            );
                        }
                    })
                    .catch(() => undefined);
            }

            // Reactive Wakeup to parent thread when child finishes or fails (only if not aborted/terminated)
            const currentThreadAfter = this.store.getThread(threadId);
            if (
                this.#getAbortEpoch(threadId) === epoch &&
                currentThreadAfter?.lifecycle === "alive" &&
                latestThread.parentThreadId &&
                (finalState === "completed" || finalState === "failed")
            ) {
                const summary =
                    finalState === "completed"
                        ? result.assistantText?.slice(0, MAX_WAKEUP_SUMMARY_CHARS) ||
                          "Child turn completed."
                        : `Child failed: ${result.error ?? "unknown error"}`;
                this.#scheduleParentWakeup(
                    latestThread.parentThreadId,
                    latestThread.path,
                    finalState === "completed" ? "completed" : "failed",
                    summary,
                );
            }
        } catch (error: unknown) {
            const wasAborted = abortController.signal.aborted;
            const message = error instanceof Error ? error.message : String(error);
            const existingTurn = this.store.getTurn(turnId);
            const finishedAt = new Date().toISOString();
            const terminalTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: wasAborted ? "aborted" : "failed",
                inputText,
                mode,
                ...(existingTurn?.reasoningEffort !== undefined
                    ? { reasoningEffort: existingTurn.reasoningEffort }
                    : {}),
                ...(existingTurn?.approvalProfile !== undefined
                    ? { approvalProfile: existingTurn.approvalProfile }
                    : {}),
                ...(!wasAborted ? { error: message } : {}),
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: terminalTurn }, eventScope);

            // B-4 / B-10: do not trigger failure wakeup when turn was intentionally aborted or terminated
            const latest = this.store.getThread(threadId);
            if (
                !wasAborted &&
                this.#getAbortEpoch(threadId) === epoch &&
                latest?.lifecycle === "alive" &&
                latest.parentThreadId
            ) {
                this.#scheduleParentWakeup(
                    latest.parentThreadId,
                    latest.path,
                    "failed",
                    `Child failed: ${message}`,
                );
            }
        } finally {
            flushAllToolProgress?.();
            if (!abortController.signal.aborted) {
                abortController.abort();
            }
            if (this.#activeTurnControllers.get(threadId) === abortController) {
                this.#activeTurnControllers.delete(threadId);
            }
            if (this.#activeTurnIds.get(threadId) === turnId) {
                this.#activeTurnIds.delete(threadId);
            }
            this.#activeToolSurfaces.delete(threadId);
            this.#turnInboundChannelContext.delete(turnId);
            this.#turnOutboundSends.delete(turnId);
            if (issuedScopeToken) {
                this.bridge.revokeScope(issuedScopeToken);
            }
            if (controlSession) {
                await controlSession.close().catch(() => undefined);
            }
            const remaining = this.#markDriverTurnFinished(threadId);
            this.#drainNextQueuedTurnOrIdle(threadId, epoch, remaining);
        }
    }

    #drainNextQueuedTurnOrIdle(
        threadId: string,
        _finishedEpoch: number,
        remainingPendingTurns = this.#pendingDriverTurns.get(threadId) ?? 0,
    ): void {
        if (remainingPendingTurns > 0) {
            return;
        }

        const thread = this.store.getThread(threadId);
        const queue = this.#queuedTurnsByThread.get(threadId);
        if (!thread || thread.lifecycle !== "alive" || !queue || queue.length === 0) {
            this.#busyThreads.delete(threadId);
            return;
        }

        // Drop any stale queued entries from older abort epochs, while preserving entries queued
        // at the current epoch (fixes queued-turn stranding during async controlSession.close()).
        const currentEpoch = this.#getAbortEpoch(threadId);
        let next: QueuedTurnEntry | undefined;
        while (queue.length > 0) {
            const candidate = queue.shift()!;
            if (candidate.abortEpoch === currentEpoch) {
                next = candidate;
                break;
            }
        }
        if (queue.length === 0) {
            this.#queuedTurnsByThread.delete(threadId);
        }
        if (!next) {
            this.#busyThreads.delete(threadId);
            return;
        }

        const scope = { projectId: thread.projectId, sid: thread.sid, threadId: thread.id };

        try {
            let updatedThread = thread;
            if (next.overrides !== undefined) {
                updatedThread = this.#applyThreadSendOverrides(thread, next.overrides);
            }

            const now = new Date().toISOString();
            const startedTurn: TurnRecord = {
                ...next.turn,
                state: "queued",
                ...(updatedThread.reasoningEffort !== undefined
                    ? { reasoningEffort: updatedThread.reasoningEffort }
                    : {}),
                ...(updatedThread.approvalProfile !== undefined
                    ? { approvalProfile: updatedThread.approvalProfile }
                    : {}),
                startedAt: now,
            };

            this.#markDriverTurnScheduled(updatedThread.id);
            if (next.inboundChannelContext !== undefined) {
                this.#turnInboundChannelContext.set(startedTurn.id, next.inboundChannelContext);
            }

            // P0-2: Emit turn.started directly (atomically deletes matching row from queued_turns)
            this.store.appendEvent({ type: "turn.started", turn: startedTurn }, scope);
            if (!next.suppressUserItem) {
                this.store.appendEvent(
                    {
                        type: "item.appended",
                        item: {
                            kind: "user_message",
                            id: `user:${startedTurn.id}`,
                            threadId: updatedThread.id,
                            turnId: startedTurn.id,
                            seq: this.store.nextItemSeq(updatedThread.id),
                            text: startedTurn.inputText,
                            ...(next.attachments ? { attachments: next.attachments } : {}),
                            createdAt: now,
                        },
                    },
                    scope,
                );
            }

            void this.effects
                .enqueue("driver", updatedThread.id, async () => {
                    await this.#executeTurn(
                        updatedThread.id,
                        startedTurn.id,
                        startedTurn.inputText,
                        startedTurn.mode,
                        next.abortEpoch,
                        next.attachments,
                    );
                })
                .catch(() => undefined);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            const now = new Date().toISOString();
            const failedTurn: TurnRecord = {
                ...next.turn,
                state: "failed",
                error: message,
                startedAt: next.turn.startedAt || now,
                finishedAt: now,
            };
            this.store.appendEvent(
                { type: "turn.started", turn: { ...next.turn, state: "queued" } },
                scope,
            );
            this.store.appendEvent({ type: "turn.completed", turn: failedTurn }, scope);
            if ((this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0) {
                this.#drainNextQueuedTurnOrIdle(
                    threadId,
                    currentEpoch,
                    this.#pendingDriverTurns.get(threadId) ?? 0,
                );
            } else if ((this.#pendingDriverTurns.get(threadId) ?? 0) === 0) {
                this.#busyThreads.delete(threadId);
            }
        }
    }

    // ---- Reactive Wakeup ----

    #scheduleParentWakeup(
        parentThreadId: string,
        childPath: string,
        eventKind: "completed" | "failed" | "message",
        summary: string,
    ): void {
        const parent = this.store.getThread(parentThreadId);
        if (!parent || parent.lifecycle !== "alive") {
            return;
        }

        const now = new Date().toISOString();
        const eventScope = {
            projectId: parent.projectId,
            sid: parent.sid,
            threadId: parent.id,
        };

        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "agent_event",
                    id: `agent-event:${randomUUID()}`,
                    threadId: parent.id,
                    turnId: parent.lastTurnId ?? "wakeup",
                    seq: this.store.nextItemSeq(parent.id),
                    targetPath: childPath,
                    eventKind,
                    summary,
                    createdAt: now,
                },
            },
            eventScope,
        );

        const parentPolicy = this.getEffectivePermissionPolicy(parent);
        const maxWakeups = parentPolicy.boundary.maxAutoWakeups ?? this.#maxAutoWakeups;
        const count = this.#autoWakeupCounts.get(parentThreadId) ?? 0;
        if (count >= maxWakeups) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "system_notice",
                        id: `notice:wakeup-limit:${randomUUID()}`,
                        threadId: parent.id,
                        seq: this.store.nextItemSeq(parent.id),
                        level: "warning",
                        text: `Auto-wakeup limit (${maxWakeups}) reached for ${parent.path}; manual intervention required.`,
                        createdAt: now,
                    },
                },
                eventScope,
            );
            return;
        }
        this.#autoWakeupCounts.set(parentThreadId, count + 1);

        const wakeupMessage = `[Reactive Wakeup from ${childPath} (${eventKind})]\n${summary}`;

        void this.effects
            .enqueue("wakeup", parentThreadId, async () => {
                const currentParent = this.store.getThread(parentThreadId);
                if (!currentParent || currentParent.lifecycle !== "alive") {
                    return;
                }
                const driver = this.registry.get(currentParent.driverKind);
                const parentActive = this.#activeTurnControllers.has(parentThreadId);
                if (parentActive && driver?.capabilities.steer) {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "steer",
                        },
                        true,
                        true,
                    );
                } else {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "followUp",
                        },
                        true,
                        true,
                    );
                }
            })
            .catch(() => undefined);
    }

    // ---- Scoped Bridge Callbacks ----

    async #bridgeSpawnAgent(
        scope: BridgeScopeGrant,
        input: AgentSpawnInput,
    ): Promise<AgentSpawnResult> {
        const parentThread = this.store.getThread(scope.threadId);
        if (!parentThread) {
            throw new OrchestratorError(
                "thread.not_found",
                `Parent thread "${scope.threadId}" not found.`,
            );
        }

        // B-5: Monotonic child capability & permission attenuation (zero privilege escalation!)
        const parentPolicy = this.getEffectivePermissionPolicy(parentThread);
        if (!parentPolicy.boundary.canSpawn || parentPolicy.boundary.maxDepth <= 0) {
            throw new OrchestratorError(
                "agent.spawn_forbidden",
                "Agent spawning is disabled or maxDepth reached.",
            );
        }

        let driverInstanceId = input.driverInstanceId;
        if (!driverInstanceId && input.driver) {
            const matchingEnabled = orderDriverConfigs(this.store.listDriverConfigs()).filter(
                (cfg) => cfg.driver === input.driver && cfg.enabled,
            );
            const cached = this.providerStatus.getStatuses();
            const statusById = new Map(cached.map((entry) => [entry.config.id, entry]));
            const matching =
                matchingEnabled.find(
                    (cfg) =>
                        !isMockDriverConfig(cfg) &&
                        statusById.get(cfg.id)?.available === true &&
                        statusById.get(cfg.id)?.status === "ready",
                ) ??
                matchingEnabled.find(
                    (cfg) => !isMockDriverConfig(cfg) && statusById.get(cfg.id)?.available === true,
                ) ??
                matchingEnabled.find((cfg) => statusById.get(cfg.id)?.available === true) ??
                matchingEnabled[0];
            driverInstanceId = matching?.id;
        }

        const resolvedDriver = this.#resolveDriverConfig(
            driverInstanceId ?? parentThread.driverInstanceId,
        );
        if (
            parentPolicy.boundary.allowedDrivers !== undefined &&
            !parentPolicy.boundary.allowedDrivers.includes(resolvedDriver.driver)
        ) {
            throw new OrchestratorError(
                "agent.driver_forbidden",
                `Driver "${resolvedDriver.driver}" is not permitted by parent capability boundary.`,
            );
        }

        const childPolicy = attenuatePermissionPolicy(parentPolicy, {
            ...(input.approvalProfile !== undefined
                ? { approvalProfile: input.approvalProfile }
                : {}),
            boundary: {
                ...(input.executionMode !== undefined
                    ? { executionMode: input.executionMode }
                    : {}),
            },
        });

        const createdRaw = await this.#handleThreadCreate({
            type: "thread.create",
            projectId: scope.projectId,
            parentThreadId: scope.threadId,
            name: input.name,
            title: input.name,
            origin: "agent",
            driverInstanceId: resolvedDriver.id,
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
            executionMode: childPolicy.boundary.executionMode,
            approvalProfile: childPolicy.approvalProfile,
            ...(input.reasoningEffort !== undefined
                ? { reasoningEffort: input.reasoningEffort }
                : {}),
            capabilityBoundary: childPolicy.boundary,
        });

        const created = createdRaw as { threadId: string; path: string };
        try {
            const child = this.store.getThread(created.threadId);
            if (!child) {
                throw new Error(`Spawned child thread "${created.threadId}" could not be loaded.`);
            }

            // Optional fork: copy compact summary of parent items as initial context
            if (input.fork) {
                const parentItems = this.store.listItems(scope.threadId);
                const now = new Date().toISOString();
                for (const parentItem of parentItems.slice(-20)) {
                    if (
                        parentItem.kind === "user_message" ||
                        parentItem.kind === "assistant_message"
                    ) {
                        const cloned: StepItem = {
                            ...parentItem,
                            id: `fork:${randomUUID()}`,
                            threadId: child.id,
                            seq: this.store.nextItemSeq(child.id),
                            createdAt: now,
                        };
                        this.store.appendEvent(
                            { type: "item.appended", item: cloned },
                            { projectId: child.projectId, sid: child.sid, threadId: child.id },
                        );
                    }
                }
            }

            // Record spawn agent_event on caller thread
            const caller = this.store.getThread(scope.threadId);
            if (caller) {
                this.store.appendEvent(
                    {
                        type: "item.appended",
                        item: {
                            kind: "agent_event",
                            id: `agent-spawn:${randomUUID()}`,
                            threadId: caller.id,
                            turnId: caller.lastTurnId ?? "spawn",
                            seq: this.store.nextItemSeq(caller.id),
                            targetPath: child.path,
                            eventKind: "spawned",
                            summary: `Spawned ${child.path} (${child.driverKind})`,
                            createdAt: new Date().toISOString(),
                        },
                    },
                    { projectId: caller.projectId, sid: caller.sid, threadId: caller.id },
                );
            }

            // Immediately kick off the child's task asynchronously (non-blocking spawn!)
            await this.#handleThreadSend(
                {
                    type: "thread.send",
                    threadId: child.id,
                    message: input.task,
                    mode: "followUp",
                },
                true,
            );

            return {
                agent: child.path,
                threadId: child.id,
                self: scope.selfPath,
                status: "starting",
                driver: child.driverKind,
            };
        } catch (error) {
            await this.#handleThreadDelete(created.threadId).catch(() => undefined);
            throw error;
        }
    }

    async #bridgeInteractAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentInteractInput,
    ): Promise<AgentInteractResult> {
        const mode: InteractMode = input.mode ?? "followUp";

        // Messaging direct parent triggers Reactive Wakeup
        if (scope.parentThreadId && target.id === scope.parentThreadId) {
            this.#scheduleParentWakeup(target.id, scope.selfPath, "message", input.message);
            const refreshed = this.store.getThread(target.id) ?? target;
            return {
                agent: target.path,
                threadId: target.id,
                acceptedMode: mode,
                status: refreshed.runState,
            };
        }

        // B-10: pass isAutoWakeup = true so inter-agent traffic never resets #autoWakeupCounts
        const res = (await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: target.id,
                message: `[Message from ${scope.selfPath}]\n${input.message}`,
                mode,
            },
            true,
        )) as { turnId?: string; acceptedMode: InteractMode; status: RunState };

        return {
            agent: target.path,
            threadId: target.id,
            ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
            acceptedMode: res.acceptedMode,
            status: res.status,
        };
    }

    async #bridgeManageAgent(
        _scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentManageInput,
    ): Promise<AgentManageResult> {
        if (input.action === "interrupt") {
            await this.#handleThreadAbort(target.id);
        } else {
            await this.#handleThreadTerminate(target.id, input.reason);
        }
        const refreshed = this.store.getThread(target.id) ?? target;
        return {
            agent: refreshed.path,
            threadId: refreshed.id,
            action: input.action,
            lifecycle: refreshed.lifecycle,
            runState: refreshed.runState,
        };
    }

    #canScopeAccessMemory(scope: BridgeScopeGrant, memory: MemoryRecord): boolean {
        if (memory.scope === "global") return true;
        if (memory.scope === "project") return memory.projectId === scope.projectId;
        return memory.threadId === scope.threadId;
    }

    #bridgeUpsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): MemoryRecord {
        // B-5: Defense-in-depth IDOR check before overwriting existing memory by id
        if (input.id) {
            const existing = this.store.getMemory(input.id);
            if (existing && !this.#canScopeAccessMemory(scope, existing)) {
                throw new OrchestratorError("memory.forbidden", "Memory not found.");
            }
        }
        return this.#upsertMemoryRecord({
            id: input.id,
            scope: input.scope,
            projectId: input.scope === "project" ? scope.projectId : undefined,
            threadId: input.scope === "thread" ? scope.threadId : undefined,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags,
            sourceThreadPath: scope.selfPath,
        });
    }

    #bridgePostBoard(scope: BridgeScopeGrant, title: string, content: string): BoardPostRecord {
        const post: BoardPostRecord = {
            id: randomUUID(),
            sid: scope.sid,
            authorPath: scope.selfPath,
            title,
            content,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "board.posted", post },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
        return post;
    }

    // ---- Trigger & Channel Binding Handlers ----

    #upsertTriggerRecord(input: {
        readonly id?: string;
        readonly threadId: string;
        readonly label: string;
        readonly enabled?: boolean;
        readonly once?: boolean;
        readonly match?: TriggerRecord["match"];
        readonly matchers: readonly EventMatcher[];
        readonly deliveryMode?: InteractMode;
        readonly contextMode?: TriggerRecord["contextMode"];
        readonly prompt?: string;
        readonly callbackId?: string;
        readonly callbackSecret?: string;
    }): BridgeTriggerUpsertResult {
        const thread = this.store.getThread(input.threadId);
        if (!thread) {
            throw new OrchestratorError(
                "thread.not_found",
                `Thread "${input.threadId}" not found.`,
            );
        }

        const existing = input.id ? this.store.getTrigger(input.id) : undefined;
        const hasCallbackMatcher = input.matchers.some((m) => m.kind === "callback");

        const existingCallbackMatcher = input.matchers.find(
            (m): m is Extract<EventMatcher, { kind: "callback" }> =>
                m.kind === "callback" && m.callbackId.trim().length > 0,
        );
        let resolvedCallbackId =
            input.callbackId?.trim() ||
            existingCallbackMatcher?.callbackId.trim() ||
            existing?.callbackId;
        if (hasCallbackMatcher && (!resolvedCallbackId || resolvedCallbackId.trim().length === 0)) {
            resolvedCallbackId = `cb_${randomBytes(12).toString("hex")}`;
        }

        let resolvedCallbackSecret =
            input.callbackSecret !== undefined
                ? input.callbackSecret.trim() || undefined
                : existing?.callbackSecret;
        if (hasCallbackMatcher && resolvedCallbackSecret === undefined) {
            resolvedCallbackSecret = randomBytes(18).toString("base64url");
        }

        const normalizedMatchers: EventMatcher[] = input.matchers.map((matcher) => {
            if (matcher.kind === "callback" && resolvedCallbackId) {
                return {
                    kind: "callback",
                    callbackId: matcher.callbackId.trim() || resolvedCallbackId,
                };
            }
            return matcher;
        });

        const now = new Date().toISOString();
        const enabled = input.enabled ?? existing?.enabled ?? true;
        const nextFireAt = enabled
            ? computeTriggerInitialNextFireAt(normalizedMatchers, Date.now())
            : undefined;

        const record: TriggerRecord = {
            id: existing?.id ?? input.id ?? randomUUID(),
            threadId: thread.id,
            label: input.label.trim(),
            enabled,
            once: input.once ?? existing?.once ?? false,
            match: input.match ?? existing?.match ?? "any",
            matchers: normalizedMatchers,
            deliveryMode: input.deliveryMode ?? existing?.deliveryMode ?? "followUp",
            contextMode: input.contextMode ?? existing?.contextMode ?? "shared",
            ...(input.prompt !== undefined
                ? { prompt: input.prompt }
                : existing?.prompt !== undefined
                  ? { prompt: existing.prompt }
                  : {}),
            ...(resolvedCallbackId !== undefined ? { callbackId: resolvedCallbackId } : {}),
            ...(resolvedCallbackSecret !== undefined
                ? { callbackSecret: resolvedCallbackSecret }
                : {}),
            ...(nextFireAt !== undefined ? { nextFireAt } : {}),
            ...(existing?.lastTriggeredAt !== undefined
                ? { lastTriggeredAt: existing.lastTriggeredAt }
                : {}),
            triggerCount: existing?.triggerCount ?? 0,
            ...(existing?.lastError !== undefined ? { lastError: existing.lastError } : {}),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };

        this.store.upsertTrigger(record);
        this.store.appendEvent(
            {
                type: "triggers.updated",
                threadId: thread.id,
                triggers: this.store.listTriggers({ threadId: thread.id }),
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        this.eventKernel.syncTriggers();

        const callbackPath =
            resolvedCallbackId !== undefined
                ? `/api/callbacks/${encodeURIComponent(resolvedCallbackId)}`
                : undefined;

        return {
            trigger: record,
            ...(resolvedCallbackId !== undefined ? { callbackId: resolvedCallbackId } : {}),
            ...(resolvedCallbackSecret !== undefined
                ? { callbackSecret: resolvedCallbackSecret }
                : {}),
            ...(callbackPath !== undefined ? { callbackPath } : {}),
        };
    }

    #handleTriggerUpsert(cmd: Extract<HarnessCommand, { type: "trigger.upsert" }>): JsonValue {
        const res = this.#upsertTriggerRecord(cmd);
        return {
            triggerId: res.trigger.id,
            trigger: res.trigger,
            ...(res.callbackId !== undefined ? { callbackId: res.callbackId } : {}),
            ...(res.callbackSecret !== undefined ? { callbackSecret: res.callbackSecret } : {}),
            ...(res.callbackPath !== undefined ? { callbackPath: res.callbackPath } : {}),
        } as unknown as JsonValue;
    }

    #handleTriggerDelete(triggerId: string): JsonValue {
        const existing = this.store.getTrigger(triggerId);
        const deleted = this.store.deleteTrigger(triggerId);
        if (existing) {
            const thread = this.store.getThread(existing.threadId);
            this.store.appendEvent(
                {
                    type: "triggers.updated",
                    threadId: existing.threadId,
                    triggers: this.store.listTriggers({ threadId: existing.threadId }),
                },
                {
                    ...(thread?.projectId !== undefined ? { projectId: thread.projectId } : {}),
                    ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                    threadId: existing.threadId,
                },
            );
        }
        this.eventKernel.syncTriggers();
        return { triggerId, deleted };
    }

    #handleTriggerSetEnabled(triggerId: string, enabled: boolean): JsonValue {
        const existing = this.store.getTrigger(triggerId);
        if (!existing) {
            throw new OrchestratorError("trigger.not_found", `Trigger "${triggerId}" not found.`);
        }
        const nextFireAt = enabled
            ? (existing.nextFireAt ??
              computeTriggerInitialNextFireAt(existing.matchers, Date.now()))
            : undefined;
        const { nextFireAt: _prevNext, ...rest } = existing;
        const updated: TriggerRecord = {
            ...rest,
            enabled,
            ...(nextFireAt !== undefined ? { nextFireAt } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.upsertTrigger(updated);
        const thread = this.store.getThread(updated.threadId);
        this.store.appendEvent(
            {
                type: "triggers.updated",
                threadId: updated.threadId,
                triggers: this.store.listTriggers({ threadId: updated.threadId }),
            },
            {
                ...(thread?.projectId !== undefined ? { projectId: thread.projectId } : {}),
                ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                threadId: updated.threadId,
            },
        );
        this.eventKernel.syncTriggers();
        return { triggerId: updated.id, enabled: updated.enabled };
    }

    async #handleTriggerFire(triggerId: string, payload?: JsonValue): Promise<JsonValue> {
        const existing = this.store.getTrigger(triggerId);
        if (!existing) {
            throw new OrchestratorError("trigger.not_found", `Trigger "${triggerId}" not found.`);
        }
        const res = await this.eventKernel.fireTriggerNow(triggerId, payload);
        return {
            triggerId: res.trigger.id,
            fired: res.fired,
            triggerCount: res.trigger.triggerCount,
        };
    }

    #handleChannelBindingUpsert(
        cmd: Extract<HarnessCommand, { type: "channel_binding.upsert" }>,
    ): JsonValue {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        const now = new Date().toISOString();
        const existing = cmd.id ? this.store.getChannelBinding(cmd.id) : undefined;
        const record: SessionChannelBinding = {
            id: existing?.id ?? cmd.id ?? randomUUID(),
            threadId: thread.id,
            channelId: cmd.channelId.trim(),
            ...(cmd.label !== undefined
                ? { label: cmd.label }
                : existing?.label !== undefined
                  ? { label: existing.label }
                  : {}),
            ...(cmd.targetChatId !== undefined
                ? { targetChatId: cmd.targetChatId.trim() || undefined }
                : existing?.targetChatId !== undefined
                  ? { targetChatId: existing.targetChatId }
                  : {}),
            ...(cmd.allowedChatIds !== undefined
                ? { allowedChatIds: [...cmd.allowedChatIds] }
                : existing?.allowedChatIds !== undefined
                  ? { allowedChatIds: [...existing.allowedChatIds] }
                  : {}),
            inboundEnabled: cmd.inboundEnabled ?? existing?.inboundEnabled ?? true,
            outboundEnabled: cmd.outboundEnabled ?? existing?.outboundEnabled ?? true,
            replyMode: cmd.replyMode ?? existing?.replyMode ?? "fallback",
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
        this.store.upsertChannelBinding(record);
        this.store.appendEvent(
            {
                type: "channel_bindings.updated",
                threadId: thread.id,
                bindings: this.store.listChannelBindings({ threadId: thread.id }),
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { bindingId: record.id, binding: record } as unknown as JsonValue;
    }

    #handleChannelBindingDelete(bindingId: string): JsonValue {
        const existing = this.store.getChannelBinding(bindingId);
        const deleted = this.store.deleteChannelBinding(bindingId);
        if (existing) {
            const thread = this.store.getThread(existing.threadId);
            this.store.appendEvent(
                {
                    type: "channel_bindings.updated",
                    threadId: existing.threadId,
                    bindings: this.store.listChannelBindings({ threadId: existing.threadId }),
                },
                {
                    ...(thread?.projectId !== undefined ? { projectId: thread.projectId } : {}),
                    ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                    threadId: existing.threadId,
                },
            );
        }
        return { bindingId, deleted };
    }

    #bridgeUpsertTrigger(
        scope: BridgeScopeGrant,
        input: BridgeTriggerUpsertInput,
    ): BridgeTriggerUpsertResult {
        return this.#upsertTriggerRecord({
            ...input,
            threadId: scope.threadId,
        });
    }

    #bridgeDeleteTrigger(
        scope: BridgeScopeGrant,
        triggerId: string,
    ): { readonly triggerId: string; readonly deleted: boolean } {
        const existing = this.store.getTrigger(triggerId);
        if (!existing || existing.threadId !== scope.threadId) {
            return { triggerId, deleted: false };
        }
        this.#handleTriggerDelete(triggerId);
        return { triggerId, deleted: true };
    }

    #bridgeListBoundChannels(scope: BridgeScopeGrant): readonly BridgeBoundChannelInfo[] {
        const bindings = this.store.listChannelBindings({ threadId: scope.threadId });
        const statuses = new Map(this.channels.listStatuses().map((s) => [s.id, s]));
        return bindings.map((binding) => {
            const bot = this.store.getBotConfig(binding.channelId);
            const status = statuses.get(binding.channelId);
            return {
                binding,
                channelName: bot?.name ?? status?.name ?? binding.channelId,
                channelKind: bot?.kind ?? status?.kind ?? "custom",
                connected: status?.connected ?? false,
            };
        });
    }

    async #bridgeSendChannelMessage(
        scope: BridgeScopeGrant,
        input: ChannelSendInput & { readonly isReply?: boolean },
    ): Promise<ChannelSendResult> {
        const activeTurnId = this.#activeTurnIds.get(scope.threadId);
        const threadBindings = this.store.listChannelBindings({ threadId: scope.threadId });

        let binding: SessionChannelBinding | undefined;
        let targetChatId = input.chatId?.trim() || undefined;

        if (input.isReply) {
            const inboundCtx = activeTurnId
                ? this.#turnInboundChannelContext.get(activeTurnId)
                : undefined;
            if (!inboundCtx) {
                return {
                    ok: false,
                    channelId: input.channelId ?? "",
                    detail: "No active inbound IM/webhook channel context for this turn; use channel_send with an explicit bindingId or channelId.",
                };
            }
            binding = threadBindings.find((b) => b.id === inboundCtx.bindingId);
            if (!binding) {
                return {
                    ok: false,
                    channelId: inboundCtx.channelId,
                    detail: `Permission denied: inbound binding "${inboundCtx.bindingId}" is no longer bound to this session.`,
                };
            }
            if (!binding.outboundEnabled) {
                return {
                    ok: false,
                    channelId: binding.channelId,
                    bindingId: binding.id,
                    detail: `Permission denied: outbound messaging is disabled for binding "${binding.id}".`,
                };
            }
            targetChatId = inboundCtx.chatId ?? binding.targetChatId;
        } else {
            if (input.bindingId) {
                binding = threadBindings.find((b) => b.id === input.bindingId);
            } else if (input.channelId) {
                binding = threadBindings.find(
                    (b) => b.channelId === input.channelId && b.outboundEnabled,
                );
            } else {
                const outbound = threadBindings.filter((b) => b.outboundEnabled);
                if (outbound.length === 1) {
                    binding = outbound[0];
                }
            }
            if (!binding || !binding.outboundEnabled) {
                return {
                    ok: false,
                    channelId: input.channelId ?? "",
                    ...(input.bindingId !== undefined ? { bindingId: input.bindingId } : {}),
                    detail: "Permission denied: target channel is not bound or outbound messaging is disabled.",
                };
            }
            targetChatId = targetChatId ?? binding.targetChatId;
        }

        const result = await this.channels.sendOutboundMessage(
            binding.channelId,
            targetChatId,
            input.text,
            input.parseMode,
        );

        if (result.ok && activeTurnId) {
            let sentSet = this.#turnOutboundSends.get(activeTurnId);
            if (!sentSet) {
                sentSet = new Set();
                this.#turnOutboundSends.set(activeTurnId, sentSet);
            }
            sentSet.add(binding.channelId);
            sentSet.add(`${binding.channelId}:${result.targetChatId ?? targetChatId ?? ""}`);
        }

        return {
            ...result,
            bindingId: binding.id,
        };
    }

    async #handleInboundChannelMessage(
        input: InboundChannelMessageInput,
    ): Promise<InboundChannelMessageRouteResult> {
        const candidates = this.store
            .listChannelBindings({ channelId: input.channelId })
            .filter((binding) => {
                if (!binding.inboundEnabled) return false;
                const thread = this.store.getThread(binding.threadId);
                if (!thread || thread.lifecycle !== "alive") return false;
                if (binding.allowedChatIds && binding.allowedChatIds.length > 0) {
                    if (!input.chatId) return false;
                    return (
                        binding.allowedChatIds.includes(input.chatId) ||
                        binding.targetChatId === input.chatId
                    );
                }
                if (binding.targetChatId && binding.targetChatId.trim().length > 0) {
                    if (!input.chatId) return false;
                    return binding.targetChatId.trim() === input.chatId;
                }
                return true;
            });

        if (candidates.length === 0) {
            return { handled: false };
        }

        // Prefer exact chat match over wildcard binding
        const matchedBinding =
            candidates.find(
                (b) =>
                    input.chatId !== undefined &&
                    (b.targetChatId === input.chatId ||
                        b.allowedChatIds?.includes(input.chatId) === true),
            ) ?? candidates[0]!;

        this.eventKernel.publishChannelEvent({
            channelId: input.channelId,
            bindingId: matchedBinding.id,
            threadId: matchedBinding.threadId,
            ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
            ...(input.sender !== undefined ? { from: input.sender } : {}),
            text: input.text,
            ...(input.rawPayload !== undefined ? { payload: input.rawPayload } : {}),
        });

        const bot = this.store.getBotConfig(input.channelId);
        const channelLabel = matchedBinding.label ?? bot?.name ?? input.channelId;
        const sourceTag = [
            channelLabel,
            ...(input.chatId ? [`chat=${input.chatId}`] : []),
            ...(input.sender && input.sender !== input.chatId ? [`from=${input.sender}`] : []),
        ].join(" | ");
        const messageText = `[Channel: ${sourceTag}]\n${input.text}`;

        const sendResult = await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: matchedBinding.threadId,
                message: messageText,
                mode: input.mode ?? "followUp",
            },
            false,
            false,
            {
                channelId: input.channelId,
                bindingId: matchedBinding.id,
                ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
                replyMode: matchedBinding.replyMode,
            },
        );

        return {
            handled: true,
            threadId: matchedBinding.threadId,
            bindingId: matchedBinding.id,
            result: sendResult,
        };
    }

    async #deliverTriggerEvent(
        trigger: TriggerRecord,
        matches: readonly HarnessEventMatch[],
    ): Promise<void> {
        const thread = this.store.getThread(trigger.threadId);
        if (!thread || thread.lifecycle !== "alive") {
            return;
        }

        const matchLines = matches.map((m) => {
            const payloadText =
                m.payload !== undefined
                    ? `\n  payload: ${JSON.stringify(m.payload).slice(0, 1000)}`
                    : "";
            return `- [${m.kind}] ${m.summary}${payloadText}`;
        });
        const wakeupMessage = [
            `[Async Trigger Fired: ${trigger.label} (id=${trigger.id})]`,
            ...(trigger.prompt?.trim() ? [`Instruction: ${trigger.prompt.trim()}`] : []),
            "Matched events:",
            ...matchLines,
        ].join("\n");

        if (trigger.contextMode === "isolated") {
            const childName = `trigger-${trigger.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`;
            const createdRaw = await this.#handleThreadCreate({
                type: "thread.create",
                projectId: thread.projectId,
                parentThreadId: thread.id,
                name: childName,
                title: `[Trigger] ${trigger.label}`,
                origin: "schedule",
                driverInstanceId: thread.driverInstanceId,
                ...(thread.model !== undefined ? { model: thread.model } : {}),
                executionMode: thread.executionMode,
                ...(thread.approvalProfile !== undefined
                    ? { approvalProfile: thread.approvalProfile }
                    : {}),
                ...(thread.reasoningEffort !== undefined
                    ? { reasoningEffort: thread.reasoningEffort }
                    : {}),
            });
            const created = createdRaw as { threadId: string };
            await this.#handleThreadSend(
                {
                    type: "thread.send",
                    threadId: created.threadId,
                    message: wakeupMessage,
                    mode: "followUp",
                },
                true,
            );
            return;
        }

        await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: thread.id,
                message: wakeupMessage,
                mode: trigger.deliveryMode,
            },
            true,
        );
    }

    async #inspectTaskForThread(params: {
        readonly threadId: string;
        readonly taskId: string;
        readonly instance?: string;
        readonly signal: AbortSignal;
    }): Promise<TaskInspectObservation | undefined> {
        const input: JsonValue = {
            task: params.taskId,
            ...(params.instance !== undefined ? { instance: params.instance } : {}),
        };

        const activeSurface = this.#activeToolSurfaces.get(params.threadId);
        if (activeSurface) {
            const res = await activeSurface.callTool({
                toolName: "ds_task_inspect",
                input,
                signal: params.signal,
            });
            if (
                res.isError &&
                /\bpipe|not a pty|task_input\b/iu.test(res.text) &&
                activeSurface.tools.some((t) => t.name === "ds_task_input")
            ) {
                const pipeRes = await activeSurface.callTool({
                    toolName: "ds_task_input",
                    input,
                    signal: params.signal,
                });
                return parseTaskInspectToolResult(pipeRes);
            }
            return parseTaskInspectToolResult(res);
        }

        if (!this.#controlClient || !this.#controlClient.isConnected()) {
            return undefined;
        }
        const thread = this.store.getThread(params.threadId);
        if (!thread) return undefined;

        const targetInstance = params.instance?.trim() || thread.target.instance.trim() || "local";
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        return await this.#withRemoteSession(
            targetInstance,
            workPath,
            async (session) => {
                const res = await session.callTool({
                    toolName: "ds_task_inspect",
                    input,
                    signal: params.signal,
                });
                if (res.isError && /\bpipe|not a pty|task_input\b/iu.test(res.text)) {
                    const pipeRes = await session.callTool({
                        toolName: "ds_task_input",
                        input,
                        signal: params.signal,
                    });
                    return parseTaskInspectToolResult(pipeRes);
                }
                return parseTaskInspectToolResult(res);
            },
            params.signal,
        ).catch(() => undefined);
    }

    #resolveAgentThreadForKernel(
        callerThreadId: string,
        agentRef: string,
    ): ThreadRecord | undefined {
        const caller = this.store.getThread(callerThreadId);
        if (!caller) return undefined;
        try {
            const resolvedPath = resolveAgentReference(agentRef, caller.path);
            const parsed = parseAgentPath(resolvedPath);
            if (parsed.sid !== caller.sid) {
                return undefined;
            }
            return this.store.resolveActiveThreadByPath(resolvedPath);
        } catch {
            return undefined;
        }
    }

    #buildBoundChannelSummary(threadId: string): string | undefined {
        const bindings = this.store.listChannelBindings({ threadId });
        if (bindings.length === 0) return undefined;
        const lines = bindings.map((binding) => {
            const bot = this.store.getBotConfig(binding.channelId);
            const name = binding.label ?? bot?.name ?? binding.channelId;
            const kind = bot?.kind ?? "channel";
            const chatPart = binding.targetChatId ? ` chat=${binding.targetChatId}` : "";
            const perms = `inbound=${binding.inboundEnabled ? "on" : "off"}, outbound=${binding.outboundEnabled ? "on" : "off"}, replyMode=${binding.replyMode}`;
            return `- ${name} (${kind}, bindingId=${binding.id}, channelId=${binding.channelId}${chatPart}; ${perms})`;
        });
        return lines.join("\n");
    }

    #upsertMemoryRecord(input: {
        id?: string;
        scope: MemoryRecord["scope"];
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags?: readonly string[];
        sourceThreadPath?: string;
    }): MemoryRecord {
        const now = new Date().toISOString();
        const existing =
            (input.id ? this.store.getMemory(input.id) : undefined) ??
            this.store.findMemoryByKey(input.scope, input.key, input.projectId, input.threadId);

        const memory: MemoryRecord = {
            id: existing?.id ?? input.id ?? randomUUID(),
            scope: input.scope,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags ? [...input.tags] : (existing?.tags ?? []),
            ...(input.sourceThreadPath !== undefined
                ? { sourceThreadPath: input.sourceThreadPath }
                : existing?.sourceThreadPath !== undefined
                  ? { sourceThreadPath: existing.sourceThreadPath }
                  : {}),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
        this.store.appendEvent(
            { type: "memory.upserted", memory },
            { projectId: memory.projectId, threadId: memory.threadId },
        );
        return memory;
    }

    #resolveDriverConfig(driverInstanceId?: string): DriverInstanceConfig {
        if (driverInstanceId) {
            const explicit = this.store.getDriverConfig(driverInstanceId);
            if (!explicit) {
                throw new OrchestratorError(
                    "driver.not_found",
                    `Driver instance "${driverInstanceId}" not found.`,
                );
            }
            if (!explicit.enabled) {
                throw new OrchestratorError(
                    "driver.disabled",
                    `Driver instance "${explicit.id}" is disabled.`,
                );
            }
            return explicit;
        }
        const ordered = orderDriverConfigs(this.store.listDriverConfigs());
        const enabledConfigs = ordered.filter((cfg) => cfg.enabled);
        if (enabledConfigs.length === 0) {
            throw new OrchestratorError(
                "driver.none_configured",
                "No enabled driver instances configured.",
            );
        }
        const nonMockEnabled = enabledConfigs.filter((cfg) => !isMockDriverConfig(cfg));
        const cached = this.providerStatus.getStatuses();
        if (cached.length > 0) {
            const statusById = new Map(cached.map((entry) => [entry.config.id, entry]));
            const readyNonMock = nonMockEnabled.find((cfg) => {
                const entry = statusById.get(cfg.id);
                return entry?.available === true && entry.status === "ready";
            });
            if (readyNonMock) {
                return readyNonMock;
            }
            const availableNonMock = nonMockEnabled.find(
                (cfg) => statusById.get(cfg.id)?.available === true,
            );
            if (availableNonMock) {
                return availableNonMock;
            }
            const availableAny = enabledConfigs.find(
                (cfg) => statusById.get(cfg.id)?.available === true,
            );
            if (availableAny) {
                return availableAny;
            }
        }
        return enabledConfigs[0]!;
    }
}
