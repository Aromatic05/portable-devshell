import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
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
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { extractThreadActivityFromItems } from "@portable-devshell/harness-contracts";
import { AcpDriver } from "@portable-devshell/harness-driver-acp";
import { ClaudeCodeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import {
    DriverCapabilityError,
    DriverRegistry,
    assertCapabilities,
    buildDevShellContextBlock,
    compactObj,
    composePromptPreviewParts,
    discoverWorkspaceInstructions,
    execShellBounded,
    formatErrorMessage,
    formatWorkspaceInstructionsSection,
    isPathWithinRoot,
    isRecord,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnEvent,
    type DriverUserInputRequest,
    type DriverUserInputResponse,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import {
    DEFAULT_NATIVE_SYSTEM_PROMPT,
    NativeDriver,
} from "@portable-devshell/harness-driver-native";

import { resolveAuthorizedChannelSend } from "./bridge/PolicyGuard.js";
import { ScopedMcpBridge } from "./bridge/ScopedMcpBridge.js";
import type {
    BridgeBoundChannelInfo,
    BridgeMemoryUpsertInput,
    BridgeScopeGrant,
    BridgeTriggerUpsertInput,
    BridgeTriggerUpsertResult,
} from "./bridge/ToolCatalog.js";
import { ChannelManager } from "./channels/ChannelManager.js";
import {
    WebhookChannelAdapter,
    type InboundChannelMessageInput,
    type InboundChannelMessageRouteResult,
} from "./channels/WebhookAdapter.js";
import { normalizeApprovalDecision, validateHarnessCommand } from "./CommandValidation.js";
import {
    BackgroundCompactionCache,
    buildPortableHandoff,
    computeIdleCompactionDelayMs,
    evaluateCacheExpiryHandoff,
} from "./ContextLifecycle.js";
import { EffectWorker } from "./EffectWorker.js";
import { EventKernel } from "./kernel/EventKernel.js";
import { computeTriggerInitialNextFireAt } from "./kernel/ScheduleMath.js";
import {
    parseTaskInspectToolResult,
    type TaskInspectObservation,
    type TaskInspector,
} from "./kernel/TaskWatcher.js";
import {
    KeepAwake,
    generateLightweightText,
    loadRepoConfig,
    type LightweightTextKind,
    type RepoHarnessConfig,
} from "./services/HarnessOps.js";
import { ProviderStatusStore } from "./services/ProviderStatusStore.js";
import { SkillScanner } from "./services/SkillScanner.js";
import { UsageQuotaManager, usageRefreshResultToJson } from "./services/UsageQuotaManager.js";
import type { EventScope } from "./storage/EventLog.js";
import { EventStore } from "./storage/EventStore.js";
import { orderDriverConfigs } from "./storage/Schema.js";
import {
    validateGitCloneUrl,
    validateGitRefName,
    validateVcsRelativePaths,
} from "./vcs/GitParsers.js";
import { VcsService } from "./vcs/VcsService.js";

const execFileAsync = promisify(execFile);
export const DEFAULT_MAX_AGENT_DEPTH = 2;
export const DEFAULT_MAX_AUTO_WAKEUPS = 16;
const MAX_WAKEUP_SUMMARY_CHARS = 4_000;
const INSTANCE_CACHE_TTL_MS = 15_000;
const DIFF_CACHE_TTL_MS = 15_000;
const COLD_SKILLS_WAIT_MS = 150;
const MAX_WORKSPACE_FILE_READ_BYTES = 256 * 1024;
const MAX_WORKSPACE_BFS_ENTRIES = 20_000;
const TERMINAL_EXEC_TIMEOUT_MS = 30_000;
const TERMINAL_EXEC_MAX_BUFFER = 2 * 1024 * 1024;
const TOOL_PROGRESS_THROTTLE_MS = 100;
const MAX_LIMIT_AUTO_RESUME_MS = 24 * 3_600_000;
const ACTIVE_CHECKOUT_STATES = new Set<C.RunState>(
    "starting running waiting_approval settling".split(" ") as C.RunState[],
);
const CONTEXT_OVERFLOW_RE =
    /context[_\s-]*(?:length|window|limit)|prompt is too long|too many tokens|maximum context/iu;
const DEFAULT_THREAD_TITLE_RE =
    /^(?:main|New thread|New session|Scratch Session|Untitled thread|新会话|未命名会话|branch-)/iu;
export function isDefaultThreadTitle(thread: Pick<C.ThreadRecord, "title" | "path">): boolean {
    const title = thread.title.trim();
    if (!title || DEFAULT_THREAD_TITLE_RE.test(title)) return true;
    try {
        return title === parseAgentPath(thread.path).name;
    } catch {
        return false;
    }
}
const IGNORED_WS_DIRS = new Set([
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

export class OrchestratorError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = "OrchestratorError";
        this.code = code;
    }
}
function fail(code: string, message: string): never {
    throw new OrchestratorError(code, message);
}
const shQuote = (v: string): string => `'${v.replace(/'/gu, "'\\''")}'`;
const upsertStamp = (ex?: { readonly id: string; readonly createdAt: string }, id?: string) => {
    const now = new Date().toISOString();
    return { id: ex?.id ?? id ?? randomUUID(), createdAt: ex?.createdAt ?? now, updatedAt: now };
};
const pickNullable = <T>(next: T | null | undefined, cur: T | undefined): T | undefined =>
    next === null ? undefined : (next ?? cur);
const isSafeRepoDir = (n: string): boolean => {
    const t = n.trim();
    return Boolean(t && t !== "." && t !== ".." && !/[\\/\0]/u.test(t));
};
const repoNameFromUrl = (url: string): string => {
    const c = url.trim().replace(/\/+$/u, "");
    const seg = c
        .slice(Math.max(c.lastIndexOf("/"), c.lastIndexOf(":")) + 1)
        .replace(/\.git$/iu, "")
        .trim();
    return isSafeRepoDir(seg) ? seg : "repo";
};
const expandTilde = (raw: string | undefined, home: string, remote: boolean): string => {
    const t = raw?.trim() ?? "";
    return !t || t === "~"
        ? home
        : t.startsWith("~/")
          ? remote
              ? posix.join(home, t.slice(2))
              : join(home, t.slice(2))
          : t;
};
const sanitizeWtName = (v: string): string =>
    v
        .replace(/[^A-Za-z0-9._-]+/gu, "-")
        .replace(/^-+|-+$/gu, "")
        .slice(0, 48) || "agent";
const isMockDriver = (c: C.DriverInstanceConfig): boolean =>
    c.apiProtocol === "mock" || c.model === "native-mock";
const remoteStdout = (res: { text: string; structured?: C.JsonValue }): string =>
    isRecord(res.structured) && typeof res.structured.stdout === "string"
        ? res.structured.stdout
        : res.text;
const threadScope = (t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">): EventScope => ({
    projectId: t.projectId,
    sid: t.sid,
    threadId: t.id,
});
const maybeScope = (t: C.ThreadRecord | undefined, threadId: string): EventScope => ({
    projectId: t?.projectId,
    sid: t?.sid,
    threadId,
});
const normalizeAttachments = (
    atts?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
): C.AttachmentRecord[] | undefined =>
    atts?.length
        ? atts.map(
              (a, i) =>
                  compactObj({
                      id: a.id ?? `att-${i}`,
                      name: a.name,
                      mimeType: a.mimeType ?? "application/octet-stream",
                      size: a.size ?? 0,
                      path: a.path,
                      url: a.url,
                      previewDataUrl: a.previewDataUrl,
                  }) as C.AttachmentRecord,
          )
        : undefined;
class PendingRequestMap<TRec, TRes> {
    readonly #map = new Map<
        string,
        { record: TRec; resolve: (r: TRes) => void; cleanup: () => void }
    >();

    wait(
        id: string,
        record: TRec,
        signal: AbortSignal | undefined,
        onAbort: (rec: TRec) => TRes,
    ): Promise<TRes> {
        return new Promise<TRes>((resolve) => {
            const handleAbort = (): void => {
                const e = this.#map.get(id);
                if (!e) return;
                this.#map.delete(id);
                e.cleanup();
                resolve(onAbort(e.record));
            };
            signal?.addEventListener("abort", handleAbort, { once: true });
            this.#map.set(id, {
                record,
                resolve,
                cleanup: () => signal?.removeEventListener("abort", handleAbort),
            });
        });
    }

    resolve(id: string, result: TRes): void {
        const p = this.#map.get(id);
        if (!p) return;
        this.#map.delete(id);
        p.cleanup();
        p.resolve(result);
    }

    cancelWhere(
        predicate: (rec: TRec) => boolean,
        onCancel: (id: string, rec: TRec) => TRes,
    ): void {
        for (const [id, e] of [...this.#map.entries()]) {
            if (!predicate(e.record)) continue;
            this.#map.delete(id);
            e.cleanup();
            e.resolve(onCancel(id, e.record));
        }
    }

    cancelAll(result: TRes): void {
        for (const e of [...this.#map.values()]) {
            e.cleanup();
            e.resolve(result);
        }
        this.#map.clear();
    }
}
function summarizeItems(
    items: readonly C.StepItem[],
    priorSummary: string | undefined,
    opts: {
        header?: string;
        userLabel: string;
        userCount: number;
        userChars: number;
        asstCount: number;
        asstChars: number;
        priorChars: number;
        joiner: string;
    },
): string {
    const parts: string[] = [];
    if (priorSummary?.trim()) {
        const p = priorSummary.trim();
        parts.push(
            `Prior summary: ${p.slice(0, opts.priorChars)}${p.length > opts.priorChars ? "..." : ""}`,
        );
    }
    if (opts.header) parts.push(opts.header);
    const users = items
        .filter(
            (i): i is Extract<C.StepItem, { kind: "user_message" }> => i.kind === "user_message",
        )
        .slice(-opts.userCount)
        .map((m) => m.text.trim().slice(0, opts.userChars))
        .filter(Boolean);
    if (users.length) parts.push(`${opts.userLabel}:\n- ${users.join("\n- ")}`);
    const tools = [
        ...new Set(
            items
                .filter(
                    (i): i is C.ToolCallStepItem => i.kind === "tool_call" && Boolean(i.toolName),
                )
                .map((t) => t.toolName),
        ),
    ];
    if (tools.length) parts.push(`Tools used: ${tools.slice(0, 12).join(", ")}`);
    const assts = items
        .filter(
            (i): i is Extract<C.StepItem, { kind: "assistant_message" }> =>
                i.kind === "assistant_message" && Boolean(i.text.trim()),
        )
        .slice(-opts.asstCount);
    if (assts.length) {
        parts.push(
            opts.asstCount === 1
                ? `Latest highlight: ${assts[0]!.text.trim().slice(0, opts.asstChars)}${assts[0]!.text.trim().length > opts.asstChars ? "..." : ""}`
                : `Latest assistant responses:\n${assts.map((m) => `- ${m.text.trim().slice(0, opts.asstChars)}`).join("\n")}`,
        );
    }
    return parts.join(opts.joiner).trim();
}
export interface ApprovalRequestInput {
    readonly threadId: string;
    readonly threadPath: string;
    readonly turnId?: string;
    readonly source: C.ApprovalSource;
    readonly toolName: string;
    readonly summary: string;
    readonly input?: C.JsonValue;
    readonly suggestedRule?: C.SuggestedPermissionRule;
    readonly signal?: AbortSignal;
}
export interface ApprovalResolveRuleOptions {
    readonly rulePattern?: string;
    readonly ruleLabel?: string;
}
interface QueuedTurnOverrides {
    readonly executionMode?: C.ExecutionMode;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: C.ReasoningEffort;
    readonly approvalProfile?: C.ApprovalProfile;
}
interface TurnInboundChannelContext {
    readonly channelId: string;
    readonly bindingId: string;
    readonly chatId?: string;
    readonly replyMode: C.ChannelReplyMode;
}
interface TurnHandoffBootstrap {
    readonly packet: string;
    readonly sourceSeq: number;
}
interface QueuedTurnEntry {
    turn: C.TurnRecord;
    readonly abortEpoch: number;
    readonly overrides?: QueuedTurnOverrides;
    readonly attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[];
    readonly suppressUserItem?: boolean;
    readonly inboundChannelContext?: TurnInboundChannelContext;
    readonly handoffBootstrap?: TurnHandoffBootstrap;
}

export class ApprovalQueue {
    readonly #store: EventStore;
    readonly #pending = new PendingRequestMap<C.ApprovalRecord, C.ApprovalDecision>();
    readonly #sessionApproved = new Map<string, Set<string>>();
    constructor(store: EventStore) {
        this.#store = store;
    }
    isSessionApproved = (threadId: string, toolName: string): boolean =>
        this.#sessionApproved.get(threadId)?.has(toolName) === true;
    clearThreadSessionApprovals = (threadId: string): void => {
        this.#sessionApproved.delete(threadId);
    };
    async requestApproval(
        req: ApprovalRequestInput,
        signal?: AbortSignal,
    ): Promise<C.ApprovalDecision> {
        const thread = this.#store.getThread(req.threadId);
        if (thread) {
            const match = evaluatePermissionRules(
                this.#store.listEffectivePermissionRules(thread.projectId, thread.id),
                req.toolName,
                req.input,
            );
            if (match === "deny") return "deny";
            if (match === "allow") return "approve_rule";
        }
        if (this.isSessionApproved(req.threadId, req.toolName)) return "approve_session";
        const sig =
            req.signal && signal ? AbortSignal.any([req.signal, signal]) : (signal ?? req.signal);
        if (sig?.aborted) return "deny";
        const now = new Date().toISOString();
        const id = randomUUID();
        const approval = compactObj({
            id,
            threadId: req.threadId,
            threadPath: req.threadPath,
            turnId: req.turnId,
            source: req.source,
            toolName: req.toolName,
            summary: req.summary,
            input: req.input,
            suggestedRule: req.suggestedRule ?? suggestPermissionRule(req.toolName, req.input),
            status: "pending",
            createdAt: now,
        }) as C.ApprovalRecord;
        const scope = maybeScope(thread, req.threadId);
        this.#store.appendEvent({ type: "approval.requested", approval }, scope);
        if (req.turnId) {
            this.#store.appendEvent(
                {
                    type: "item.appended",
                    item: compactObj({
                        kind: "approval",
                        id: `approval-item:${id}`,
                        threadId: req.threadId,
                        turnId: req.turnId,
                        seq: this.#store.nextItemSeq(req.threadId),
                        approvalId: id,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        status: "pending",
                        createdAt: now,
                    }) as C.StepItem,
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
        return await this.#pending.wait(id, approval, sig, (rec) => {
            this.#store.appendEvent(
                {
                    type: "approval.resolved",
                    approval: {
                        ...rec,
                        status: "expired",
                        reason: "Turn aborted while awaiting approval",
                        resolvedAt: new Date().toISOString(),
                    },
                },
                scope,
            );
            return "deny";
        });
    }
    resolveApproval(
        approvalId: string,
        rawDecision: C.ApprovalDecision,
        reason?: string,
        ruleOptions?: ApprovalResolveRuleOptions,
    ): C.ApprovalRecord {
        const decision = normalizeApprovalDecision(rawDecision);
        const stored = this.#store.getApproval(approvalId);
        if (!stored) fail("approval.not_found", `Approval "${approvalId}" not found.`);
        if (stored.status !== "pending")
            fail(
                "approval.already_resolved",
                `Approval "${approvalId}" is already ${stored.status}.`,
            );
        const resolvedAt = new Date().toISOString();
        const thread = this.#store.getThread(stored.threadId);
        const scope = maybeScope(thread, stored.threadId);
        if (decision === "approve_session") {
            let set = this.#sessionApproved.get(stored.threadId);
            if (!set) this.#sessionApproved.set(stored.threadId, (set = new Set()));
            set.add(stored.toolName);
        } else if (decision === "approve_rule" || decision === "approve_project_rule") {
            const isProj = decision === "approve_project_rule" && thread !== undefined;
            this.#store.upsertPermissionRule(
                compactObj({
                    id: randomUUID(),
                    scope: isProj ? "project" : "session",
                    toolName: stored.toolName,
                    action: "allow",
                    label:
                        ruleOptions?.ruleLabel ??
                        stored.suggestedRule?.label ??
                        `Allow ${stored.toolName}`,
                    createdAt: resolvedAt,
                    projectId: thread?.projectId,
                    threadId: isProj ? undefined : stored.threadId,
                    pattern:
                        (ruleOptions?.rulePattern ?? stored.suggestedRule?.pattern) || undefined,
                }) as C.PermissionRule,
            );
            if (thread)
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
        const updated = compactObj({
            ...stored,
            status: decision === "deny" ? "denied" : "approved",
            decision,
            resolvedAt,
            reason,
        }) as C.ApprovalRecord;
        this.#store.appendEvent({ type: "approval.resolved", approval: updated }, scope);
        if (
            stored.turnId &&
            thread?.runState === "waiting_approval" &&
            !this.#store.listPendingApprovals(stored.threadId).length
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
        this.#pending.resolve(approvalId, decision);
        return updated;
    }
    cancelAll = (): void => this.#pending.cancelAll("deny");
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
    readonly attachments?: readonly C.AttachmentRecord[];
    readonly cancelled?: boolean;
}

export class QuestionQueue {
    readonly #store: EventStore;
    readonly #pending = new PendingRequestMap<C.UserQuestionRecord, DriverUserInputResponse>();
    constructor(store: EventStore) {
        this.#store = store;
    }
    async requestUserInput(input: QuestionRequestInput): Promise<DriverUserInputResponse> {
        if (input.signal?.aborted) return { cancelled: true };
        const id = randomUUID();
        const question = compactObj({
            id,
            threadId: input.threadId,
            turnId: input.turnId,
            source: input.request.source ?? "driver",
            prompt: input.request.prompt,
            header: input.request.header,
            options: input.request.options,
            multiSelect: input.request.multiSelect,
            allowFreeText: input.request.allowFreeText,
            status: "pending",
            createdAt: new Date().toISOString(),
        }) as C.UserQuestionRecord;
        const scope = maybeScope(this.#store.getThread(input.threadId), input.threadId);
        this.#store.appendEvent({ type: "question.requested", question }, scope);
        const child = this.#store.getThread(input.threadId);
        const parent =
            child?.parentThreadId && !child.isSideChat
                ? this.#store.getThread(child.parentThreadId)
                : undefined;
        if (child && parent?.lifecycle === "alive") {
            const now = new Date().toISOString();
            this.#store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "agent_event",
                        id: `agent-q:${question.id}`,
                        threadId: parent.id,
                        seq: this.#store.nextItemSeq(parent.id),
                        turnId: parent.lastTurnId ?? input.turnId,
                        targetPath: child.path,
                        eventKind: "message",
                        summary: `[Question from ${child.path}] ${question.prompt}`,
                        createdAt: now,
                    },
                },
                threadScope(parent),
            );
            if (!parent.unread)
                this.#store.appendEvent(
                    { type: "thread.updated", thread: { ...parent, unread: true, updatedAt: now } },
                    threadScope(parent),
                );
        }
        return await this.#pending.wait(id, question, input.signal, (rec) => {
            this.#store.appendEvent(
                {
                    type: "question.resolved",
                    question: { ...rec, status: "cancelled", resolvedAt: new Date().toISOString() },
                },
                scope,
            );
            return { cancelled: true };
        });
    }
    answerQuestion(input: QuestionAnswerInput): C.UserQuestionRecord {
        const stored = this.#store.getQuestion(input.questionId);
        if (!stored) fail("question.not_found", `Question "${input.questionId}" not found.`);
        if (stored.status !== "pending")
            fail(
                "question.already_resolved",
                `Question "${input.questionId}" is already ${stored.status}.`,
            );
        const cancelled = input.cancelled === true;
        const fields = compactObj({
            selectedOptionIds:
                !cancelled && input.selectedOptionIds ? [...input.selectedOptionIds] : undefined,
            answer: !cancelled ? input.answer : undefined,
        });
        const updated: C.UserQuestionRecord = {
            ...stored,
            status: cancelled ? "cancelled" : "answered",
            resolvedAt: new Date().toISOString(),
            ...fields,
            ...(!cancelled && input.attachments?.length
                ? { answerAttachments: [...input.attachments] }
                : {}),
        };
        this.#store.appendEvent(
            { type: "question.resolved", question: updated },
            maybeScope(this.#store.getThread(stored.threadId), stored.threadId),
        );
        this.#pending.resolve(input.questionId, { cancelled, ...fields });
        return updated;
    }
    cancelThreadQuestions(threadId: string): void {
        const scope = maybeScope(this.#store.getThread(threadId), threadId);
        const resolvedAt = new Date().toISOString();
        this.#pending.cancelWhere(
            (rec) => rec.threadId === threadId,
            (_id, rec) => {
                this.#store.appendEvent(
                    {
                        type: "question.resolved",
                        question: { ...rec, status: "cancelled", resolvedAt },
                    },
                    scope,
                );
                return { cancelled: true };
            },
        );
    }
    cancelAll = (): void => this.#pending.cancelAll({ cancelled: true });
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
interface TurnStreamState {
    readonly thread: C.ThreadRecord;
    readonly turnId: string;
    readonly drvCfg: C.DriverInstanceConfig;
    readonly scope: EventScope;
    readonly created: Set<string>;
    readonly toolItemIds: Map<string, string>;
    readonly streamedToolOut: Map<string, string>;
    readonly progBufs: Map<string, { chunk: string; timer?: ReturnType<typeof setTimeout> }>;
    readonly streamingIds: Set<string>;
    readonly pendingMeta: Promise<void>[];
    lastStepUsage?: {
        inputTokens: number;
        outputTokens: number;
        cachedTokens?: number;
        promptCacheExpiresAt?: string;
        contextWindow?: number;
    };
    nativeTitleUpdated?: boolean;
    readonly flushToolProg: (callId: string) => void;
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
    readonly #autoTitledThreads = new Set<string>();
    readonly #threadAvailableCommands = new Map<string, readonly C.SlashCommandDescriptor[]>();
    readonly #threadToolSurfaceStats = new Map<string, C.ThreadToolSurfaceStats>();
    readonly #diffCache = new Map<string, { diff: C.DiffFileRecord[]; fetchedAt: number }>();
    readonly #diffInFlight = new Map<string, Promise<C.DiffFileRecord[]>>();
    readonly #bgCompaction = new BackgroundCompactionCache();
    readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #keepAwake: KeepAwake;
    #instanceCache?: {
        expiresAt: number;
        entries: ControlInstanceInfo[];
        controlConnected: boolean;
    };
    #instancesInFlight?: Promise<C.InstanceStatusEntry[]>;
    #lastBroadcastInstancesKey?: string;
    #bridgeEndpointUrl?: string;
    #closed = false;
    constructor(opts: HarnessOrchestratorOptions) {
        this.store = opts.store;
        this.effects = opts.effects ?? new EffectWorker();
        this.registry = opts.registry ?? new DriverRegistry();
        this.#controlClient = opts.controlClient;
        this.#dataDir = opts.dataDir ?? join(tmpdir(), "devshell-harness-data");
        this.vcs = opts.vcs ?? new VcsService({ worktreesRoot: join(this.#dataDir, "worktrees") });
        this.#maxAgentDepth = opts.maxAgentDepth ?? DEFAULT_MAX_AGENT_DEPTH;
        this.#maxAutoWakeups = opts.maxAutoWakeups ?? DEFAULT_MAX_AUTO_WAKEUPS;
        this.#autoBackgroundRefresh = opts.autoBackgroundRefresh ?? true;
        this.#bridgeEndpointUrl = opts.bridgeEndpointUrl;
        this.#keepAwake = new KeepAwake({
            enabled: this.store.getGlobalSettings().keepAwakeWhileRunning,
        });
        for (const drv of [
            new NativeDriver(),
            new ClaudeCodeDriver(),
            new CodexDriver(),
            new AcpDriver(),
        ]) {
            if (!this.registry.has(drv.kind)) this.registry.register(drv);
        }
        this.usageQuota = new UsageQuotaManager(
            compactObj({
                dataDir: this.#dataDir,
                cooldownMs: opts.usageCooldownMs,
                minCooldownMs: opts.usageMinCooldownMs,
                now: opts.usageNow,
            }),
        );
        this.providerStatus = new ProviderStatusStore(
            compactObj({
                dataDir: this.#dataDir,
                store: this.store,
                registry: this.registry,
                usageQuota: this.usageQuota,
                probeTimeoutMs: opts.providerProbeTimeoutMs,
                backgroundRefreshDelayMs: opts.backgroundRefreshDelayMs,
            }),
        );
        this.skillScanner = new SkillScanner(compactObj({ homeDir: opts.homeDir }));
        this.approvals = new ApprovalQueue(this.store);
        this.questions = new QuestionQueue(this.store);
        this.eventKernel = new EventKernel(
            compactObj({
                store: this.store,
                onTriggerFire: (
                    trigger: C.TriggerRecord,
                    matches: readonly C.HarnessEventMatch[],
                ) => this.#deliverTriggerEvent(trigger, matches),
                inspectTask:
                    opts.taskInspector ??
                    ((p: Parameters<TaskInspector>[0]) => this.#inspectTaskForThread(p)),
                resolveAgentThread: (callerId: string, ref: string) =>
                    this.#resolveAgentThreadForKernel(callerId, ref),
                heartbeatIntervalMs: opts.eventWaitHeartbeatMs,
                taskPollInitialMs: opts.taskPollInitialMs,
                taskPollMaxMs: opts.taskPollMaxMs,
            }),
        );
        this.bridge = new ScopedMcpBridge({
            store: this.store,
            spawnAgent: (s, i) => this.#bridgeSpawnAgent(s, i),
            interactAgent: (s, t, i) => this.#bridgeInteractAgent(s, t, i),
            manageAgent: (s, t, i) => this.#bridgeManageAgent(s, t, i),
            upsertMemory: async (s, i) => this.#bridgeUpsertMemory(s, i),
            deleteMemory: async (s, id) => this.#bridgeDeleteMemory(s, id),
            listDriverStatuses: () => this.providerStatus.getStatuses(),
            postBoard: async (s, title, content) => this.#bridgePostBoard(s, title, content),
            waitForEvents: (s, i, signal, onProgress) =>
                this.eventKernel.waitForEvents(
                    compactObj({
                        threadId: s.threadId,
                        sid: s.sid,
                        selfPath: s.selfPath,
                        events: i.events,
                        signal,
                        match: i.match,
                        timeoutMs: i.timeoutMs,
                        onProgress,
                    }),
                ),
            upsertTrigger: async (s, i) =>
                this.#upsertTriggerRecord({ ...i, threadId: s.threadId }),
            listTriggers: (s) => this.store.listTriggers({ threadId: s.threadId }),
            deleteTrigger: async (s, id) => {
                const ex = this.store.getTrigger(id);
                if (!ex || ex.threadId !== s.threadId) return { triggerId: id, deleted: false };
                this.#handleTriggerDelete(id);
                return { triggerId: id, deleted: true };
            },
            listBoundChannels: (s) => this.#bridgeListBoundChannels(s),
            sendChannelMessage: (s, i) => this.#bridgeSendChannelMessage(s, i),
            isLocalInstance: async (name) => (await this.resolveInstanceLocality(name)).isLocalHost,
            getEffectivePolicy: (s) => {
                const th = this.store.getThread(s.threadId);
                return th ? this.getEffectivePermissionPolicy(th) : undefined;
            },
            emitUiRender: (s, spec, plainText) => {
                const th = this.store.getThread(s.threadId);
                const itemId = `ui:${randomUUID()}`;
                if (th)
                    this.#emitItem(
                        th,
                        compactObj({
                            kind: "ui_render",
                            id: itemId,
                            turnId: this.#activeTurnIds.get(s.threadId) ?? th.lastTurnId ?? "ui",
                            spec,
                            plainText: plainText || undefined,
                        }),
                    );
                return { itemId };
            },
            requestBridgeApproval: async (s, req) => {
                const ac = this.#activeTurnControllers.get(s.threadId);
                const th = this.store.getThread(s.threadId);
                return await this.approvals.requestApproval(
                    compactObj({
                        threadId: s.threadId,
                        threadPath: s.selfPath,
                        source: "bridge" as const,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        turnId: ac && th?.lastTurnId ? th.lastTurnId : undefined,
                        suggestedRule: req.suggestedRule,
                    }),
                    ac?.signal,
                );
            },
        });
        this.channels = new ChannelManager(
            this.store,
            this.effects,
            (c) => this.handleCommand(c),
            compactObj({
                fetch: opts.channelFetch,
                disableTelegramPolling: opts.disableTelegramPolling,
                onInboundChannelMessage: (input: InboundChannelMessageInput) =>
                    this.#handleInboundChannelMessage(input),
            }),
        );
        if (opts.registerDefaultWebhook && opts.defaultWebhookSecret?.trim()) {
            this.channels.registerAdapter(
                new WebhookChannelAdapter({
                    id: "default-webhook",
                    name: "Inbound Webhook",
                    secret: opts.defaultWebhookSecret.trim(),
                }),
            );
        }
    }
    get dataDir(): string {
        return this.#dataDir;
    }
    isControlConnected = (): boolean => this.#controlClient?.isConnected() ?? false;
    setBridgeEndpointUrl = (url: string): void => {
        this.#bridgeEndpointUrl = url;
    };

    // ---- Concise Store Event Helpers ----

    #emit = (ev: C.HarnessEvent, scope?: EventScope) => this.store.appendEvent(ev, scope);
    #emitThread = (
        thread: C.ThreadRecord,
        type: "thread.created" | "thread.updated" = "thread.updated",
    ) => this.#emit({ type, thread }, threadScope(thread));
    #emitDiff = (
        t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">,
        files: C.DiffFileRecord[],
    ) => {
        this.#diffCache.set(t.id, { diff: files, fetchedAt: Date.now() });
        return this.#emit({ type: "diff.updated", threadId: t.id, files }, threadScope(t));
    };
    #emitItem = (
        t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">,
        item: Record<string, unknown>,
        createdAt = new Date().toISOString(),
    ) =>
        this.#emit(
            {
                type: "item.appended",
                item: {
                    ...item,
                    threadId: t.id,
                    seq: (item.seq as number | undefined) ?? this.store.nextItemSeq(t.id),
                    createdAt,
                } as C.StepItem,
            },
            threadScope(t),
        );
    #emitPerms = (
        t: C.ThreadRecord,
        extra?: {
            approvalProfile?: C.ApprovalProfile;
            boundary?: C.CapabilityBoundary;
            rules?: readonly C.PermissionRule[];
        },
    ) =>
        this.#emit(
            {
                type: "permissions.updated",
                projectId: t.projectId,
                sid: t.sid,
                threadId: t.id,
                rules: [
                    ...(extra?.rules ?? this.store.listEffectivePermissionRules(t.projectId, t.id)),
                ],
                ...compactObj({
                    approvalProfile: extra?.approvalProfile,
                    boundary: extra?.boundary,
                }),
            },
            threadScope(t),
        );
    #emitTurnDone = (
        scope: EventScope,
        threadId: string,
        turnId: string,
        inputText: string,
        mode: C.InteractMode,
        state: C.RunState,
        extra: Partial<C.TurnRecord> = {},
    ) => {
        const ex = this.store.getTurn(turnId);
        const now = new Date().toISOString();
        this.#emit(
            {
                type: "turn.completed",
                turn: compactObj({
                    id: turnId,
                    threadId,
                    state,
                    inputText,
                    mode,
                    startedAt: ex?.startedAt ?? now,
                    finishedAt: now,
                    reasoningEffort: ex?.reasoningEffort,
                    approvalProfile: ex?.approvalProfile,
                    checkpointRef: ex?.checkpointRef,
                    ...extra,
                }) as C.TurnRecord,
            },
            scope,
        );
    };
    #patchThread(
        threadOrId: string | C.ThreadRecord,
        patch: Partial<C.ThreadRecord>,
    ): C.ThreadRecord | undefined {
        const cur = typeof threadOrId === "string" ? this.store.getThread(threadOrId) : threadOrId;
        if (!cur) return undefined;
        const next = compactObj({
            ...cur,
            ...patch,
            updatedAt: patch.updatedAt ?? new Date().toISOString(),
        }) as C.ThreadRecord;
        this.#emitThread(next);
        return next;
    }
    #buildHandoff(
        thread: C.ThreadRecord,
        items: readonly C.StepItem[],
        opts?: { sourceThreadId?: string; sourceLabel?: string; priorSummary?: string },
    ): string {
        return buildPortableHandoff(items, {
            tokenCap: this.store.getGlobalSettings().handoffTokenCap,
            priorSummary: opts?.priorSummary,
            diffComments: this.store.listDiffComments(opts?.sourceThreadId ?? thread.id),
            sourceLabel: opts?.sourceLabel ?? thread.title,
        });
    }
    #setPendingHandoff(
        thread: C.ThreadRecord,
        reason: C.HandoffReason,
        items: readonly C.StepItem[],
        extra: Partial<C.ThreadRecord> = {},
    ): C.ThreadRecord {
        const now = new Date().toISOString();
        const sourceSeq = items.at(-1)?.seq ?? 0;
        const pendingHandoff: C.ThreadPendingHandoff =
            reason === "driver_switch" && thread.pendingHandoff
                ? thread.pendingHandoff
                : (compactObj({
                      reason,
                      fromDriverInstanceId: thread.driverInstanceId,
                      fromDriverKind: thread.driverKind,
                      fromModel: thread.model,
                      sourceSeq,
                      createdAt: now,
                  }) as C.ThreadPendingHandoff);
        this.#bgCompaction.invalidate(thread.id);
        this.#clearTimer(`idle-compact:${thread.id}`);
        return this.#patchThread(thread, {
            ...extra,
            externalSessionId: undefined,
            promptCacheExpiresAt: undefined,
            pendingHandoff,
            updatedAt: extra.updatedAt ?? now,
        })!;
    }
    #consumePendingHandoff(
        thread: C.ThreadRecord,
        targetDrvCfg: C.DriverInstanceConfig,
        targetModel?: string,
    ): { thread: C.ThreadRecord; bootstrap?: TurnHandoffBootstrap } {
        const items = this.store.listItems(thread.id);
        const turns = this.store.listTurns(thread.id);
        const gs = this.store.getGlobalSettings();
        const pending =
            thread.pendingHandoff ??
            evaluateCacheExpiryHandoff(thread, turns, items, gs, Date.now());
        if (!pending) return { thread };
        const handoffPacket = buildPortableHandoff(items, {
            tokenCap: gs.handoffTokenCap,
            priorSummary: thread.compactionSummary,
            diffComments: this.store.listDiffComments(thread.id),
            sourceLabel: thread.title,
        });
        const now = new Date().toISOString();
        const updated = this.#patchThread(thread, {
            externalSessionId: undefined,
            promptCacheExpiresAt: undefined,
            pendingHandoff: undefined,
            updatedAt: now,
        })!;
        if (!handoffPacket) return { thread: updated };
        const toModel = targetModel ?? updated.model ?? targetDrvCfg.model;
        const handoffMeta = compactObj({
            reason: pending.reason,
            fromDriverInstanceId: pending.fromDriverInstanceId,
            fromDriverKind: pending.fromDriverKind,
            fromModel: pending.fromModel,
            toDriverInstanceId: targetDrvCfg.id,
            toDriverKind: targetDrvCfg.driver,
            toModel,
            sourceSeq: pending.sourceSeq,
        }) as C.HandoffNoticeMeta;
        this.#emitItem(
            updated,
            {
                kind: "system_notice",
                id: `notice:handoff:${randomUUID()}`,
                level: "info",
                text: handoffPacket,
                handoff: handoffMeta,
            },
            now,
        );
        return {
            thread: updated,
            bootstrap: { packet: handoffPacket, sourceSeq: pending.sourceSeq },
        };
    }
    #setTimer(key: string, delayMs: number, fn: () => void): void {
        this.#clearTimer(key);
        const t = setTimeout(
            () => {
                this.#timers.delete(key);
                fn();
            },
            Math.min(Math.max(0, Math.floor(delayMs)), 2_147_483_647),
        );
        t.unref?.();
        this.#timers.set(key, t);
    }
    #clearTimer(key: string): void {
        const t = this.#timers.get(key);
        if (t) {
            clearTimeout(t);
            this.#timers.delete(key);
        }
    }
    #clearThreadTimers(threadId: string): void {
        for (const p of ["idle-compact", "limit-resume", "snooze"])
            this.#clearTimer(`${p}:${threadId}`);
    }
    async start(): Promise<void> {
        this.#closed = false;
        this.store.recoverInterruptedRuns();
        await this.providerStatus.hydrate();
        if (this.#autoBackgroundRefresh) {
            this.providerStatus.scheduleBackgroundRefresh();
            this.#refreshInstancesInBackground();
            void this.getDiscoveredSkills().catch(() => undefined);
        }
        await this.channels.start();
        this.eventKernel.start();
        this.#setTimer("step-retention", 500, () => {
            try {
                this.store.runStepRetention();
            } catch {
                /* ignore */
            }
        });
        for (const t of this.store.listThreads())
            if (t.lifecycle === "alive" && t.snoozedUntil) this.#scheduleSnoozeWake(t);
        if (this.#autoBackgroundRefresh && process.env.NODE_ENV !== "test")
            this.#schedulePeriodicVcsPoll();
    }
    #schedulePeriodicVcsPoll(): void {
        this.#setTimer("vcs-pr-poll", 5 * 60_000, () => {
            void this.pollVcsAndPullRequests()
                .catch(() => undefined)
                .finally(() => {
                    if (this.#autoBackgroundRefresh && process.env.NODE_ENV !== "test")
                        this.#schedulePeriodicVcsPoll();
                });
        });
    }
    async pollVcsAndPullRequests(): Promise<{ fetched: number; settledPrs: string[] }> {
        let fetched = 0;
        const settledPrs: string[] = [];
        const seenRoots = new Set<string>();
        for (const t of this.store.listThreads()) {
            const wp =
                t.lifecycle === "alive" ? (t.target.worktree?.path ?? t.target.path) : undefined;
            if (
                !wp ||
                !(
                    await this.resolveInstanceLocality(t.target.instance).catch(() => ({
                        isLocalHost: false,
                    }))
                ).isLocalHost
            )
                continue;
            if (!seenRoots.has(wp)) {
                seenRoots.add(wp);
                if (await this.vcs.fetchQuiet(wp)) fetched += 1;
            }
            if (
                t.linkedPrUrl &&
                (await this.vcs.checkPullRequestMerged(wp, t.linkedPrUrl)).merged
            ) {
                await this.#handleThreadSettle(t.id, false).catch(() => undefined);
                this.#emitItem(t, {
                    kind: "system_notice",
                    id: `notice:pr-merged:${randomUUID()}`,
                    level: "info",
                    text: `Linked PR merged (${t.linkedPrUrl}); thread automatically settled.`,
                });
                settledPrs.push(t.id);
            }
        }
        return { fetched, settledPrs };
    }
    async close(): Promise<void> {
        this.#closed = true;
        this.#instancesInFlight = undefined;
        for (const t of this.#timers.values()) clearTimeout(t);
        this.#timers.clear();
        this.#keepAwake.dispose();
        this.#bgCompaction.clear();
        this.eventKernel.close();
        this.providerStatus.close();
        await this.channels.stop();
        this.approvals.cancelAll();
        this.questions.cancelAll();
        for (const [tid, ac] of this.#activeTurnControllers.entries()) {
            this.#bumpAbortEpoch(tid);
            ac.abort();
        }
        for (const m of [
            this.#activeTurnControllers,
            this.#activeTurnIds,
            this.#activeToolSurfaces,
            this.#turnInboundChannelContext,
            this.#turnOutboundSends,
            this.#busyThreads,
            this.#pendingDriverTurns,
            this.#queuedTurnsByThread,
            this.#threadToolSurfaceStats,
            this.#diffCache,
            this.#diffInFlight,
        ])
            m.clear();
        await this.effects.close();
        await this.registry.disposeAll();
    }

    // ---- Effective Permission Policy & Snapshots ----

    #resolveExposureMode = (
        kind: C.DriverKind,
        mode: C.ToolDiscoveryMode,
    ): C.McpToolExposureMode =>
        mode === "eager" || kind === "claude" ? "eager" : "deferred-proxy";
    #resolveEffectiveAllowedInstances(
        project: C.ProjectRecord | undefined,
        primary: string,
        boundaryAllowed?: readonly string[],
    ): readonly string[] | undefined {
        const projLevel = project?.attachedEnvironments
            ? resolveEffectiveAllowedInstances(
                  project.allowedInstances,
                  project.attachedEnvironments,
                  primary.trim() || "local",
              )
            : project?.allowedInstances
              ? [...project.allowedInstances]
              : undefined;
        if (!boundaryAllowed) return projLevel;
        if (!projLevel) return [...boundaryAllowed];
        const allowed = new Set(projLevel.map((s) => s.trim()).filter(Boolean));
        return [
            ...new Set(boundaryAllowed.map((s) => s.trim()).filter((s) => s && allowed.has(s))),
        ];
    }
    getEffectivePermissionPolicy(thread: C.ThreadRecord): C.EffectivePermissionPolicy {
        const gs = this.store.getGlobalSettings();
        const proj = this.store.getProject(thread.projectId);
        const drv = this.store.getDriverConfig(thread.driverInstanceId);
        const depth = Math.max(0, parseAgentPath(thread.path).segments.length - 1);
        const approvalProfile: C.ApprovalProfile =
            thread.approvalProfile ??
            proj?.defaultApprovalProfile ??
            drv?.defaultApprovalProfile ??
            gs.defaultApprovalProfile;
        const baseExec: C.ExecutionMode =
            thread.executionMode ??
            proj?.defaultExecutionMode ??
            drv?.defaultExecutionMode ??
            gs.defaultExecutionMode;
        const allowedInstances = this.#resolveEffectiveAllowedInstances(
            proj,
            thread.target.instance,
            thread.capabilityBoundary?.allowedInstances,
        );
        const def = compactObj({
            executionMode: baseExec,
            workspaceScope: thread.target.worktree ? "worktree-only" : "project-root",
            canSpawn: depth < this.#maxAgentDepth,
            maxDepth: Math.max(0, this.#maxAgentDepth - depth),
            maxAutoWakeups: this.#maxAutoWakeups,
            allowedInstances,
        }) as C.CapabilityBoundary;
        const cb = thread.capabilityBoundary;
        const boundary: C.CapabilityBoundary = cb
            ? (compactObj({
                  ...def,
                  ...cb,
                  allowedInstances,
                  executionMode:
                      baseExec === "devshell-strict" || cb.executionMode === "devshell-strict"
                          ? "devshell-strict"
                          : baseExec === "devshell-disabled" ||
                              cb.executionMode === "devshell-disabled"
                            ? "devshell-disabled"
                            : cb.executionMode,
              }) as C.CapabilityBoundary)
            : def;
        return {
            approvalProfile,
            boundary,
            rules: this.store.listEffectivePermissionRules(thread.projectId, thread.id),
        };
    }
    #buildScopeGrant(
        thread: C.ThreadRecord,
        policy: C.EffectivePermissionPolicy,
        opts: {
            driverKind?: C.DriverKind;
            primaryInstance?: string;
            isLocalHost?: boolean;
            allowedInstances?: readonly string[];
            toolSurface?: BridgeToolSurface;
        } = {},
    ): BridgeScopeGrant {
        const gs = this.store.getGlobalSettings();
        const kind = opts.driverKind ?? thread.driverKind;
        const depth = Math.max(0, parseAgentPath(thread.path).segments.length - 1);
        return compactObj({
            threadId: thread.id,
            sid: thread.sid,
            selfPath: thread.path,
            projectId: thread.projectId,
            driverKind: kind,
            executionMode: policy.boundary.executionMode,
            exposureMode: this.#resolveExposureMode(kind, gs.toolDiscoveryMode),
            enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
            approvalProfile: policy.approvalProfile,
            policy,
            workspacePath: thread.target.worktree?.path ?? thread.target.path,
            primaryInstance: opts.primaryInstance ?? (thread.target.instance.trim() || "local"),
            maxDepth: depth + policy.boundary.maxDepth,
            currentDepth: depth,
            canSpawn: policy.boundary.canSpawn && policy.boundary.maxDepth > 0,
            parentThreadId: thread.parentThreadId,
            parentPath: thread.parentPath,
            isLocalHost: opts.isLocalHost,
            allowedInstances: opts.allowedInstances ?? policy.boundary.allowedInstances,
            toolSurface: opts.toolSurface,
        }) as BridgeScopeGrant;
    }
    async getShellSnapshot(): Promise<C.ShellSnapshot> {
        const drivers = this.providerStatus.getStatuses();
        const instances = this.#getInstancesForSnapshot();
        const skills = await this.#getSkillsForSnapshot();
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
    async getThreadDetail(threadId: string): Promise<C.ThreadDetailSnapshot | undefined> {
        const thread = this.store.getThread(threadId);
        if (!thread) return undefined;
        const cached = this.#diffCache.get(threadId);
        const diff = cached?.diff ?? [];
        if (!cached || Date.now() - cached.fetchedAt >= DIFF_CACHE_TTL_MS) {
            this.#refreshDiffInBackground(thread);
        }
        const busy =
            this.#busyThreads.has(threadId) ||
            this.#activeTurnControllers.has(threadId) ||
            (this.#pendingDriverTurns.get(threadId) ?? 0) > 0 ||
            ACTIVE_CHECKOUT_STATES.has(thread.runState);
        const effectivePendingHandoff =
            thread.pendingHandoff ??
            (!busy
                ? evaluateCacheExpiryHandoff(
                      thread,
                      this.store.listTurns(threadId),
                      this.store.listItems(threadId),
                      this.store.getGlobalSettings(),
                      Date.now(),
                  )
                : undefined);
        const base = this.store.getThreadDetail(threadId, diff, {
            availableCommands:
                this.#threadAvailableCommands.get(threadId) ??
                this.store.getThreadAvailableCommands(threadId),
            preparedCompactionReady: this.#bgCompaction.hasValid(thread),
            pendingHandoff: effectivePendingHandoff,
        });
        if (!base) return undefined;
        const policy = this.getEffectivePermissionPolicy(thread);
        return {
            ...base,
            toolSurfaceStats: this.#threadToolSurfaceStats.get(threadId) ?? {
                ...this.bridge.getToolSurfaceStats(this.#buildScopeGrant(thread, policy)),
                devshellEnabled:
                    policy.boundary.executionMode !== "devshell-disabled" &&
                    this.isControlConnected(),
            },
        };
    }
    #refreshDiffInBackground(thread: C.ThreadRecord): void {
        if (this.#closed || this.#diffInFlight.has(thread.id)) return;
        const prevJson = JSON.stringify(this.#diffCache.get(thread.id)?.diff ?? []);
        const task = this.getThreadDiff(thread.id)
            .then((files) => {
                if (this.#closed) return files;
                this.#diffCache.set(thread.id, { diff: files, fetchedAt: Date.now() });
                if (JSON.stringify(files) !== prevJson) {
                    const latest = this.store.getThread(thread.id);
                    if (latest) this.#emitDiff(latest, files);
                }
                return files;
            })
            .catch(() => [] as C.DiffFileRecord[])
            .finally(() => {
                if (this.#diffInFlight.get(thread.id) === task)
                    this.#diffInFlight.delete(thread.id);
            });
        this.#diffInFlight.set(thread.id, task);
    }
    async #getSkillsForSnapshot(): Promise<C.SlashCommandDescriptor[]> {
        const roots = this.#listLocalProjectRoots();
        const cached = this.skillScanner.getCached(roots);
        if (cached) {
            if (!cached.fresh && !this.#closed)
                void this.skillScanner.scan(roots, true).catch(() => undefined);
            return cached.skills;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                this.skillScanner.scan(roots).catch(() => [] as C.SlashCommandDescriptor[]),
                new Promise<C.SlashCommandDescriptor[]>((resolve) => {
                    timer = setTimeout(() => resolve([]), COLD_SKILLS_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    }
    invalidateDriverStatusCache = (): void => this.providerStatus.invalidateMemoryCache();
    getDriverStatuses = (force = false): Promise<C.DriverStatusEntry[]> =>
        force
            ? this.providerStatus.probeAllEnabled()
            : Promise.resolve(this.providerStatus.getStatuses());
    getDiscoveredSkills = (roots?: readonly string[]): Promise<C.SlashCommandDescriptor[]> =>
        this.skillScanner.scan(roots ? [...roots] : this.#listLocalProjectRoots());
    async getPromptPreview(input: {
        driverInstanceId: string;
        projectId?: string;
    }): Promise<C.PromptPreviewResponse> {
        const drvCfg = this.store.getDriverConfig(input.driverInstanceId);
        if (!drvCfg)
            fail("driver.not_found", `Driver instance "${input.driverInstanceId}" not found.`);
        const gs = this.store.getGlobalSettings();
        const project = input.projectId ? this.store.getProject(input.projectId) : undefined;
        const target: C.TargetSpec = project?.target ?? { instance: "local", path: process.cwd() };
        const loc = await this.resolveInstanceLocality(target.instance);
        const executionMode: C.ExecutionMode =
            project?.defaultExecutionMode ?? drvCfg.defaultExecutionMode ?? gs.defaultExecutionMode;
        const availableRemoteInstances = await this.#resolveRemoteInstances(
            executionMode,
            loc,
            loc.resolvedName,
            target.instance,
            project?.allowedInstances,
        );
        const workspaceDocs =
            loc.isLocalHost && project?.target.path
                ? await discoverWorkspaceInstructions(project.target.path)
                : [];
        const workspaceFiles = workspaceDocs.map(({ filename, chars, preview }) => ({
            filename,
            chars,
            preview,
        }));
        const workspaceContent = formatWorkspaceInstructionsSection(workspaceDocs);
        const discoveredSkills =
            loc.isLocalHost && project?.target.path
                ? (
                      await this.skillScanner
                          .scan([project.target.path])
                          .catch(() => [] as C.SlashCommandDescriptor[])
                  ).filter((s) => s.scope === "repo" || s.scope === "project")
                : [];
        const skillsContent = discoveredSkills.length
            ? `## Available Workspace Skills\n${discoveredSkills.map((s) => (s.description ? `- \`$${s.name}\`: ${s.description}` : `- \`$${s.name}\``)).join("\n")}`
            : undefined;
        const memorySnippets = [
            ...(project
                ? this.store.searchMemories({
                      scope: "project",
                      projectId: project.id,
                      limit: 10,
                  })
                : []),
            ...this.store.searchMemories({ scope: "global", limit: 5 }),
        ];
        const mode: "full" | "append" = drvCfg.driver === "native" ? "full" : "append";
        const customBase = drvCfg.promptConfig?.basePrompt?.trim();
        const preview = composePromptPreviewParts(
            compactObj({
                executionMode,
                exposureMode:
                    gs.toolDiscoveryMode === "eager"
                        ? ("eager" as const)
                        : ("deferred-proxy" as const),
                target,
                driverKind: drvCfg.driver,
                attachedEnvironments: project?.attachedEnvironments,
                availableRemoteInstances,
                enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
                strictKeepWebSearch: gs.strictKeepWebSearch,
                baseContent:
                    mode === "full" ? customBase || DEFAULT_NATIVE_SYSTEM_PROMPT : undefined,
                baseLabel:
                    mode === "full"
                        ? customBase
                            ? "Base System Prompt (Custom)"
                            : "Base System Prompt (Built-in)"
                        : undefined,
                globalPrompt: gs.globalPrompt,
                driverPromptAppendix: drvCfg.promptConfig?.appendix,
                promptSections: drvCfg.promptConfig?.sections,
                projectInstructions: project?.instructions,
                workspaceContent,
                skillsContent,
                memorySnippets,
            }),
        );
        return {
            driverId: drvCfg.id,
            driverKind: drvCfg.driver,
            mode,
            parts: preview.parts,
            combined: preview.combined,
            totalChars: preview.totalChars,
            totalEstimatedTokens: preview.totalEstimatedTokens,
            workspaceFiles,
        };
    }
    #listLocalProjectRoots(): string[] {
        const localNames = new Set([
            "",
            "local",
            ...(this.#instanceCache?.controlConnected
                ? this.#instanceCache.entries.filter((e) => e.kind === "local").map((e) => e.name)
                : []),
        ]);
        return this.store
            .listProjects()
            .filter((p) => localNames.has(p.target.instance.trim()) && p.target.path.trim())
            .map((p) => p.target.path);
    }

    // ---- Control Instance Discovery & Locality ----

    async #fetchControlInstances(
        force = false,
    ): Promise<{ entries: ControlInstanceInfo[]; controlConnected: boolean }> {
        if (!force && this.#instanceCache && Date.now() < this.#instanceCache.expiresAt)
            return this.#instanceCache;
        const setCache = (entries: ControlInstanceInfo[], controlConnected: boolean) => {
            this.#instanceCache = {
                expiresAt: Date.now() + INSTANCE_CACHE_TTL_MS,
                entries,
                controlConnected,
            };
            return this.#instanceCache;
        };
        if (this.#controlClient) {
            if (!this.#controlClient.isConnected())
                await this.#controlClient.reprobeIfDisconnected?.().catch(() => false);
            if (this.#controlClient.isConnected()) {
                try {
                    return setCache([...(await this.#controlClient.listInstances())], true);
                } catch (err) {
                    if (!isControlOfflineError(err)) throw err;
                }
            }
        }
        return setCache([], false);
    }
    async resolveInstanceLocality(instanceName: string): Promise<ResolvedInstanceLocality> {
        const trimmed = instanceName.trim();
        let snap = await this.#fetchControlInstances(false);
        if (snap.controlConnected) {
            if (!trimmed || trimmed === "local") {
                const local = snap.entries.find((e) => e.kind === "local");
                return {
                    isLocalHost: true,
                    resolvedName: local?.name ?? "local",
                    kind: "local",
                    homeDirectory: local?.homeDirectory ?? homedir(),
                };
            }
            let entry = snap.entries.find((e) => e.name === trimmed);
            if (!entry) {
                snap = await this.#fetchControlInstances(true);
                entry = snap.entries.find((e) => e.name === trimmed);
            }
            const isLocalHost = entry?.kind === "local";
            return compactObj({
                isLocalHost,
                resolvedName: entry?.name ?? trimmed,
                kind: entry?.kind,
                homeDirectory: entry?.homeDirectory ?? (isLocalHost ? homedir() : undefined),
            }) as ResolvedInstanceLocality;
        }
        const isLocalHost = !trimmed || trimmed === "local";
        return isLocalHost
            ? { isLocalHost: true, resolvedName: "local", kind: "local", homeDirectory: homedir() }
            : { isLocalHost: false, resolvedName: trimmed };
    }
    #toInstanceStatuses(
        entries: readonly ControlInstanceInfo[],
        controlConnected: boolean,
    ): C.InstanceStatusEntry[] {
        return controlConnected && entries.length
            ? entries.map(
                  (e) =>
                      compactObj({
                          name: e.name,
                          ready: e.ready,
                          kind: e.kind,
                          homeDirectory: e.homeDirectory,
                          remoteAllowed: e.remoteAllowed,
                      }) as C.InstanceStatusEntry,
              )
            : [{ name: "local", ready: true, kind: "local", homeDirectory: homedir() }];
    }
    #refreshInstancesInBackground(): void {
        if (this.#closed || !this.#controlClient || this.#instancesInFlight) return;
        const task = this.getInstanceStatuses()
            .catch(() => this.#toInstanceStatuses([], false))
            .finally(() => {
                if (this.#instancesInFlight === task) this.#instancesInFlight = undefined;
            });
        this.#instancesInFlight = task;
    }
    #getInstancesForSnapshot(): C.InstanceStatusEntry[] {
        if (!this.#controlClient) return this.#toInstanceStatuses([], false);
        if (this.#instanceCache) {
            if (Date.now() >= this.#instanceCache.expiresAt) this.#refreshInstancesInBackground();
            return this.#toInstanceStatuses(
                this.#instanceCache.entries,
                this.#instanceCache.controlConnected,
            );
        }
        const fallback = this.#toInstanceStatuses([], false);
        if (this.#lastBroadcastInstancesKey === undefined) {
            this.#lastBroadcastInstancesKey = JSON.stringify({
                controlConnected: false,
                statuses: fallback,
            });
        }
        this.#refreshInstancesInBackground();
        return fallback;
    }
    async getInstanceStatuses(): Promise<C.InstanceStatusEntry[]> {
        const { entries, controlConnected } = await this.#fetchControlInstances(true);
        const statuses = this.#toInstanceStatuses(entries, controlConnected);
        const key = JSON.stringify({ controlConnected, statuses });
        if (
            !this.#closed &&
            this.#lastBroadcastInstancesKey !== undefined &&
            this.#lastBroadcastInstancesKey !== key
        ) {
            this.#emit({ type: "instances.updated", instances: statuses, controlConnected });
        }
        this.#lastBroadcastInstancesKey = key;
        return statuses;
    }

    // ---- Unified Local-vs-Remote Workspace Helpers ----

    async #withRemoteSession<T>(
        instance: string,
        workspace: string,
        fn: (s: ControlBridgeSession) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        if (this.#controlClient && !this.#controlClient.isConnected())
            await this.#controlClient.reprobeIfDisconnected?.(signal).catch(() => false);
        if (!this.#controlClient?.isConnected())
            fail(
                "control.offline",
                `DevShell Control is offline; cannot access remote instance "${instance}".`,
            );
        const session = await this.#controlClient.openWorkspaceSession(
            compactObj({ instance, workspace, remoteManagement: false, signal }),
        );
        try {
            return await fn(session);
        } finally {
            await session.close().catch(() => undefined);
        }
    }
    #requireThread = (id: string): C.ThreadRecord =>
        this.store.getThread(id) ?? fail("thread.not_found", `Thread "${id}" not found.`);
    #requireProject = (id: string): C.ProjectRecord =>
        this.store.getProject(id) ?? fail("project.not_found", `Project "${id}" not found.`);
    async #resolveThreadWorkspace(threadId: string) {
        const thread = this.#requireThread(threadId);
        const locality = await this.resolveInstanceLocality(thread.target.instance);
        const wt = thread.target.worktree?.path;
        const workPath =
            locality.isLocalHost && wt
                ? await stat(wt).then(
                      () => wt,
                      () => thread.target.path,
                  )
                : (wt ?? thread.target.path);
        if (!workPath?.trim())
            fail(
                "workspace.unavailable",
                `Thread "${threadId}" does not have a valid workspace path.`,
            );
        return { thread, workPath, locality };
    }
    async #withTargetWorkspace<T>(
        threadId: string,
        localFn: (ctx: {
            thread: C.ThreadRecord;
            workPath: string;
            locality: ResolvedInstanceLocality;
        }) => Promise<T>,
        remoteFn: (
            session: ControlBridgeSession,
            ctx: { thread: C.ThreadRecord; workPath: string; locality: ResolvedInstanceLocality },
        ) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const ctx = await this.#resolveThreadWorkspace(threadId);
        return ctx.locality.isLocalHost
            ? await localFn(ctx)
            : await this.#withRemoteSession(
                  ctx.locality.resolvedName,
                  ctx.workPath,
                  (s) => remoteFn(s, ctx),
                  signal,
              );
    }
    async resolveThreadLocalWorkPath(threadId: string) {
        const ctx = await this.#resolveThreadWorkspace(threadId);
        if (!ctx.locality.isLocalHost)
            fail(
                "workspace.remote_unsupported",
                `Interactive PTY terminal is only available for local host instances (got "${ctx.locality.resolvedName}").`,
            );
        return ctx;
    }
    async listThreadFiles(
        threadId: string,
        query = "",
        limit = 100,
        options?: { includeDirs?: boolean },
    ): Promise<string[]> {
        const clamped = Math.min(Math.max(1, Number.isFinite(limit) ? limit : 100), 500);
        const q = query.trim().toLowerCase();
        const incDirs = options?.includeDirs === true;
        return await this.#withTargetWorkspace(
            threadId,
            ({ workPath }) => this.#listLocalFiles(resolve(workPath), q, clamped, incDirs),
            (s, { workPath }) => this.#listRemoteFiles(s, workPath, q, clamped, incDirs),
        );
    }
    async #listLocalFiles(
        root: string,
        q: string,
        limit: number,
        incDirs: boolean,
    ): Promise<string[]> {
        if (await this.vcs.isGitRepo(root)) {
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
                    { cwd: root, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
                );
                const rawFiles = stdout
                    .split("\0")
                    .map((e) => e.replace(/\\/gu, "/"))
                    .filter(Boolean);
                const set = new Set(rawFiles);
                if (incDirs)
                    for (const f of rawFiles)
                        for (
                            let d = posix.dirname(f);
                            d && d !== "." && !set.has(`${d}/`);
                            d = posix.dirname(d)
                        )
                            set.add(`${d}/`);
                return [...set]
                    .sort((a, b) => a.localeCompare(b))
                    .filter((p) => !q || p.toLowerCase().includes(q))
                    .slice(0, limit);
            } catch {
                /* fallback to BFS */
            }
        }
        const results: string[] = [];
        const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
        let visited = 0;
        while (queue.length && visited < MAX_WORKSPACE_BFS_ENTRIES && results.length < limit) {
            const cur = queue.shift()!;
            if (cur.depth > 12) continue;
            const entries = await readdir(cur.dir, { withFileTypes: true }).catch(() => undefined);
            if (!entries) continue;
            for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                if (visited >= MAX_WORKSPACE_BFS_ENTRIES || results.length >= limit) break;
                visited += 1;
                if (e.isSymbolicLink()) continue;
                const full = join(cur.dir, e.name);
                if (e.isDirectory()) {
                    if (IGNORED_WS_DIRS.has(e.name)) continue;
                    if (incDirs) {
                        const rel = `${relative(root, full).replace(/\\/gu, "/")}/`;
                        if (!q || rel.toLowerCase().includes(q)) results.push(rel);
                    }
                    queue.push({ dir: full, depth: cur.depth + 1 });
                } else if (e.isFile()) {
                    const rel = relative(root, full).replace(/\\/gu, "/");
                    if (!q || rel.toLowerCase().includes(q)) results.push(rel);
                }
            }
        }
        return results;
    }
    async #listRemoteFiles(
        session: ControlBridgeSession,
        workPath: string,
        q: string,
        limit: number,
        incDirs: boolean,
    ): Promise<string[]> {
        const res = await session.callTool({
            toolName: "ds_file_glob",
            input: { patterns: ["**/*"] },
        });
        const rawPaths: string[] = [];
        if (isRecord(res.structured)) {
            if (Array.isArray(res.structured.entries)) {
                for (const e of res.structured.entries) {
                    if (!isRecord(e) || typeof e.path !== "string") continue;
                    const isDir =
                        typeof e.type === "string" && e.type.toLowerCase() === "directory";
                    if (!isDir) rawPaths.push(e.path);
                    else if (incDirs) rawPaths.push(e.path.endsWith("/") ? e.path : `${e.path}/`);
                }
            } else {
                const list = res.structured.files ?? res.structured.matches ?? res.structured.paths;
                if (Array.isArray(list))
                    for (const x of list) if (typeof x === "string") rawPaths.push(x);
            }
        }
        if (!rawPaths.length && res.text.trim() && !res.isError)
            rawPaths.push(
                ...res.text
                    .split(/\r?\n/u)
                    .map((l) => l.trim())
                    .filter(Boolean),
            );
        const prefix = workPath.endsWith("/") ? workPath : `${workPath}/`;
        return rawPaths
            .map((p) => {
                let r = p.replace(/\\/gu, "/");
                if (r.startsWith(prefix)) r = r.slice(prefix.length);
                return r.startsWith("./") ? r.slice(2) : r;
            })
            .filter((r) => r && (!q || r.toLowerCase().includes(q)))
            .slice(0, limit);
    }
    async readThreadFile(
        threadId: string,
        relPath: string,
    ): Promise<{ path: string; content: string; truncated: boolean }> {
        let cleaned = relPath.trim();
        const hasFileScheme = /^file:\/\//iu.test(cleaned);
        if (hasFileScheme) cleaned = cleaned.replace(/^file:\/\/(?:localhost(?=\/))?/iu, "");
        if (hasFileScheme || /%[0-9a-f]{2}/iu.test(cleaned)) {
            try {
                cleaned = decodeURIComponent(cleaned);
            } catch {
                /* keep undecoded */
            }
        }
        cleaned = cleaned
            .replace(/#L?\d+(?:-L?\d+)?$/iu, "")
            .replace(/:\d+(?::\d+)?$/u, "")
            .trim();
        if (!cleaned) fail("invalid_request", "File path must not be empty.");
        const failAmbiguous = (matches: readonly string[]): never => {
            const preview = matches.slice(0, 5).join(", ");
            const extra = matches.length > 5 ? ` (+${matches.length - 5} more)` : "";
            fail(
                "workspace.file_ambiguous",
                `Multiple files match "${relPath}": ${preview}${extra}.`,
            );
        };
        return await this.#withTargetWorkspace(
            threadId,
            async ({ workPath }) => {
                const root = resolve(workPath);
                let cand = resolve(root, cleaned);
                if (!isPathWithinRoot(root, cand))
                    fail(
                        "workspace.path_forbidden",
                        `Path "${relPath}" escapes the thread workspace.`,
                    );
                let lst = await lstat(cand).catch(() => undefined);
                if (!lst) {
                    const rawRel = cleaned.replace(/\\/gu, "/");
                    const norm = posix.normalize(rawRel).replace(/^\.\//u, "").replace(/\/+$/u, "");
                    const isSafeRelative =
                        Boolean(norm) &&
                        norm !== "." &&
                        norm !== ".." &&
                        !rawRel.startsWith("/") &&
                        !posix.isAbsolute(norm) &&
                        !rawRel.split("/").includes("..");
                    if (isSafeRelative) {
                        const candidates = await this.#listLocalFiles(
                            root,
                            norm.toLowerCase(),
                            500,
                            false,
                        );
                        const matches = candidates.filter(
                            (entry) => entry === norm || entry.endsWith(`/${norm}`),
                        );
                        if (matches.length > 1) failAmbiguous(matches);
                        if (matches.length === 1) {
                            cand = resolve(root, matches[0]!);
                            if (!isPathWithinRoot(root, cand))
                                fail(
                                    "workspace.path_forbidden",
                                    `Path "${relPath}" escapes the thread workspace.`,
                                );
                            lst = await lstat(cand).catch(() => undefined);
                        }
                    }
                }
                if (!lst) fail("workspace.file_not_found", `File "${relPath}" not found.`);
                if (lst.isSymbolicLink())
                    fail("workspace.symlink_forbidden", `Symlink "${relPath}" is not permitted.`);
                if (!lst.isFile())
                    fail("workspace.not_a_file", `Path "${relPath}" is not a regular file.`);
                const [rr, rc] = await Promise.all([realpath(root), realpath(cand)]);
                if (!isPathWithinRoot(rr, rc))
                    fail(
                        "workspace.path_forbidden",
                        `Path "${relPath}" escapes the thread workspace.`,
                    );
                const bytes = Math.min(lst.size, MAX_WORKSPACE_FILE_READ_BYTES);
                const handle = await open(rc, "r");
                try {
                    const buf = Buffer.alloc(bytes);
                    const read = bytes > 0 ? (await handle.read(buf, 0, bytes, 0)).bytesRead : 0;
                    return {
                        path: relative(root, cand).replace(/\\/gu, "/"),
                        content: buf.subarray(0, read).toString("utf8"),
                        truncated: lst.size > MAX_WORKSPACE_FILE_READ_BYTES,
                    };
                } finally {
                    await handle.close();
                }
            },
            async (session, { workPath }) => {
                const rawRel = cleaned.replace(/\\/gu, "/");
                const norm = posix.normalize(rawRel);
                let targetPath: string;
                const isAbs = posix.isAbsolute(norm);
                if (isAbs) {
                    const remoteRoot = posix.normalize(workPath).replace(/\/+$/u, "") || "/";
                    const withinRoot =
                        remoteRoot === "/" ||
                        norm === remoteRoot ||
                        norm.startsWith(`${remoteRoot}/`);
                    if (!withinRoot)
                        fail(
                            "workspace.path_forbidden",
                            `Path "${relPath}" escapes the thread workspace.`,
                        );
                    targetPath = posix.relative(remoteRoot, norm);
                    if (!targetPath || targetPath === ".." || targetPath.startsWith("../"))
                        fail(
                            "workspace.path_forbidden",
                            `Path "${relPath}" escapes the thread workspace.`,
                        );
                } else {
                    if (norm === ".." || norm.startsWith("../"))
                        fail(
                            "workspace.path_forbidden",
                            `Path "${relPath}" escapes the thread workspace.`,
                        );
                    targetPath = norm.replace(/^\.\//u, "").replace(/\/+$/u, "");
                }
                const readRemote = async (p: string) => {
                    const res = await session.callTool({
                        toolName: "ds_file_read",
                        input: { files: [{ path: p, view: "raw" }] },
                    });
                    if (res.isError)
                        return {
                            ok: false as const,
                            error: res.text || `Failed to read remote file "${relPath}".`,
                        };
                    let raw = res.text;
                    if (isRecord(res.structured)) {
                        const f0 = Array.isArray(res.structured.files)
                            ? res.structured.files[0]
                            : undefined;
                        if (isRecord(f0)) {
                            if (typeof f0.error === "string" && f0.error)
                                return { ok: false as const, error: f0.error };
                            if (typeof f0.content === "string") raw = f0.content;
                        } else if (typeof res.structured.content === "string")
                            raw = res.structured.content;
                    }
                    const buf = Buffer.from(raw, "utf8");
                    const truncated = buf.byteLength > MAX_WORKSPACE_FILE_READ_BYTES;
                    return {
                        ok: true as const,
                        result: {
                            path: p,
                            content: truncated
                                ? buf.subarray(0, MAX_WORKSPACE_FILE_READ_BYTES).toString("utf8")
                                : raw,
                            truncated,
                        },
                    };
                };
                const first = await readRemote(targetPath);
                if (first.ok) return first.result;
                if (!isAbs && targetPath && !rawRel.split("/").includes("..")) {
                    const candidates = await this.#listRemoteFiles(
                        session,
                        workPath,
                        targetPath.toLowerCase(),
                        500,
                        false,
                    );
                    const matches = candidates.filter(
                        (entry) => entry === targetPath || entry.endsWith(`/${targetPath}`),
                    );
                    if (matches.length > 1) failAmbiguous(matches);
                    if (matches.length === 1) {
                        const matchedNorm = posix.normalize(matches[0]!);
                        if (
                            posix.isAbsolute(matchedNorm) ||
                            matchedNorm === ".." ||
                            matchedNorm.startsWith("../")
                        )
                            fail(
                                "workspace.path_forbidden",
                                `Path "${relPath}" escapes the thread workspace.`,
                            );
                        const retry = await readRemote(matchedNorm);
                        if (retry.ok) return retry.result;
                    }
                }
                fail("workspace.file_not_found", first.error);
            },
        );
    }
    async execThreadCommand(
        threadId: string,
        command: string,
        signal?: AbortSignal,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        if (this.#activeExecThreads.has(threadId))
            fail("exec.busy", `A command is already running on thread "${threadId}".`);
        this.#activeExecThreads.add(threadId);
        try {
            return await this.#withTargetWorkspace(
                threadId,
                ({ workPath }) => this.#execLocalCommand(workPath, command, signal),
                async (session) => {
                    const res = await session.callTool(
                        compactObj({ toolName: "ds_bash_run", input: { command }, signal }),
                    );
                    const s = isRecord(res.structured) ? res.structured : undefined;
                    return {
                        stdout:
                            typeof s?.stdout === "string" ? s.stdout : res.isError ? "" : res.text,
                        stderr:
                            typeof s?.stderr === "string" ? s.stderr : res.isError ? res.text : "",
                        exitCode:
                            typeof s?.exitCode === "number"
                                ? s.exitCode
                                : typeof s?.exit_code === "number"
                                  ? s.exit_code
                                  : res.isError
                                    ? 1
                                    : 0,
                    };
                },
                signal,
            );
        } finally {
            this.#activeExecThreads.delete(threadId);
        }
    }
    #execLocalCommand = (cwd: string, command: string, signal?: AbortSignal) =>
        execShellBounded(cwd, command, {
            timeoutMs: TERMINAL_EXEC_TIMEOUT_MS,
            maxBufferBytes: TERMINAL_EXEC_MAX_BUFFER,
            ...compactObj({ signal }),
        });

    // ---- VCS Operations ----

    #remoteVcs(session: ControlBridgeSession, ensureDir = false): VcsService {
        return this.vcs.withExecutor(async (cwd, args) => {
            const quoted = args
                .map((a) => (/^[A-Za-z0-9._:=/-]+$/u.test(a) ? a : shQuote(a)))
                .join(" ");
            const command = ensureDir
                ? `mkdir -p ${shQuote(cwd)} && git -C ${shQuote(cwd)} ${quoted}`
                : `git ${quoted}`;
            const res = await session.callTool({ toolName: "ds_bash_run", input: { command } });
            if (res.isError) throw new Error(res.text || `Remote git failed: ${args[0] ?? "git"}`);
            return { stdout: remoteStdout(res), stderr: "" };
        });
    }
    #withThreadVcs<T>(
        threadId: string,
        fn: (vcs: VcsService, workPath: string, thread: C.ThreadRecord) => Promise<T>,
    ): Promise<T> {
        return this.#withTargetWorkspace(
            threadId,
            ({ thread, workPath }) => fn(this.vcs, workPath, thread),
            (session, { thread, workPath }) => fn(this.#remoteVcs(session), workPath, thread),
        );
    }
    async getThreadDiff(
        threadId: string,
        baseRef?: string,
        options?: C.ThreadDiffQueryOptions,
    ): Promise<C.DiffFileRecord[]> {
        const effBase = baseRef ?? options?.baseRef;
        const ignoreWhitespace = options?.ignoreWhitespace === true;
        let safeBase: string | undefined;
        if (effBase?.trim()) {
            try {
                safeBase = validateGitRefName("baseRef", effBase);
            } catch (e) {
                fail("invalid_request", formatErrorMessage(e));
            }
        }
        const files = await this.#withThreadVcs(threadId, (vcs, wp) =>
            vcs.getWorkingDiff(wp, safeBase, { ignoreWhitespace }),
        ).catch(() => []);
        if (!safeBase && !ignoreWhitespace && !this.#closed) {
            this.#diffCache.set(threadId, { diff: files, fetchedAt: Date.now() });
        }
        return files;
    }
    async #runVcsMutation(
        threadId: string,
        errCode: string,
        fn: (vcs: VcsService, workPath: string) => Promise<C.VcsMutationResult>,
    ): Promise<C.VcsMutationResult> {
        let threadRef!: C.ThreadRecord;
        const result = await this.#withThreadVcs(threadId, async (vcs, workPath, thread) => {
            threadRef = thread;
            try {
                return await fn(vcs, workPath);
            } catch (e) {
                fail(errCode, formatErrorMessage(e));
            }
        });
        this.#emitDiff(threadRef, await this.getThreadDiff(threadRef.id).catch(() => []));
        return result;
    }
    #safeVcsPaths(paths: readonly string[] | undefined, required: boolean): string[] | undefined {
        if (!required && !paths?.length) return undefined;
        try {
            return validateVcsRelativePaths(paths ?? [], required);
        } catch (e) {
            fail("invalid_request", formatErrorMessage(e));
        }
    }
    stageThreadChanges = (
        threadId: string,
        paths?: readonly string[],
    ): Promise<C.VcsMutationResult> => {
        const safe = this.#safeVcsPaths(paths, false);
        return this.#runVcsMutation(threadId, "vcs.stage_failed", (vcs, wp) =>
            vcs.stageChanges(wp, safe),
        );
    };
    unstageThreadChanges = (
        threadId: string,
        paths?: readonly string[],
    ): Promise<C.VcsMutationResult> => {
        const safe = this.#safeVcsPaths(paths, false);
        return this.#runVcsMutation(threadId, "vcs.unstage_failed", (vcs, wp) =>
            vcs.unstageChanges(wp, safe),
        );
    };
    discardThreadChanges = (
        threadId: string,
        paths: readonly string[],
    ): Promise<C.VcsMutationResult> => {
        const safe = this.#safeVcsPaths(paths, true)!;
        return this.#runVcsMutation(threadId, "vcs.discard_failed", (vcs, wp) =>
            vcs.discardChanges(wp, safe),
        );
    };
    commitThreadChanges = (
        threadId: string,
        message: string,
        stageAll?: boolean,
    ): Promise<C.VcsMutationResult> => {
        const trimmed = typeof message === "string" ? message.trim() : "";
        if (!trimmed) fail("invalid_request", "Commit message must not be empty.");
        return this.#runVcsMutation(threadId, "vcs.commit_failed", (vcs, wp) =>
            vcs.commitChanges(wp, trimmed, stageAll),
        );
    };
    pushThreadChanges = (threadId: string): Promise<C.VcsMutationResult> =>
        this.#runVcsMutation(threadId, "vcs.push_failed", (vcs, wp) => vcs.pushChanges(wp));
    async createThreadPullRequest(
        threadId: string,
        opts: {
            readonly title: string;
            readonly body?: string;
            readonly base?: string;
            readonly draft?: boolean;
        },
    ): Promise<C.VcsMutationResult> {
        const res = await this.#runVcsMutation(threadId, "vcs.pr_failed", (vcs, wp) =>
            vcs.createPullRequest(wp, opts),
        );
        if (res.ok && res.prUrl) this.#patchThread(threadId, { linkedPrUrl: res.prUrl });
        return res;
    }
    async generateThreadCommitMessage(threadId: string): Promise<{ message: string }> {
        const thread = this.#requireThread(threadId);
        const text =
            (await this.getThreadDiff(threadId))
                .map((f) => f.patch || `${f.status} ${f.path}`)
                .join("\n\n") || thread.title;
        return { message: await this.#generateTextForThread(thread, "commit_message", text) };
    }
    getThreadVcsStatus = (threadId: string): Promise<C.VcsStatusResponse> =>
        this.#withThreadVcs(threadId, (vcs, wp) => vcs.getStatus(wp)).catch(() => ({
            isGitRepo: false,
            branches: [],
        }));

    // ---- Directory Browsing ----

    #isLocalBrowsePermitted(candidate: string, homePath: string): boolean {
        const home = resolve(homePath);
        const blocked = [
            resolve(home, ".ssh"),
            resolve(home, ".gnupg"),
            resolve(home, ".aws"),
            resolve(home, ".devshell", "control", "secrets"),
            resolve("/etc"),
            resolve("/proc"),
            resolve("/sys"),
            ...(process.env.PORTABLE_DEVSHELL_HOME?.trim()
                ? [resolve(process.env.PORTABLE_DEVSHELL_HOME.trim(), "control", "secrets")]
                : []),
        ];
        const allowed = [
            home,
            resolve(tmpdir()),
            resolve("/tmp"),
            resolve(this.#dataDir),
            ...this.#listLocalProjectRoots().map((r) => resolve(r)),
        ];
        const rc = resolve(candidate);
        return (
            !blocked.some((b) => isPathWithinRoot(b, rc)) &&
            allowed.some((a) => isPathWithinRoot(a, rc))
        );
    }
    async browseDirectory(
        input: { instance?: string; path?: string; includeHidden?: boolean } = {},
    ): Promise<C.DirectoryBrowseResponse> {
        const loc = await this.resolveInstanceLocality(input.instance ?? "");
        const homePath = loc.isLocalHost ? homedir() : (loc.homeDirectory ?? "/");
        const includeHidden = input.includeHidden === true;
        const makeRes = (
            path: string,
            entries: C.DirectoryEntry[],
            exists: boolean,
            parentPath?: string,
        ): C.DirectoryBrowseResponse => {
            entries.sort((a, b) =>
                a.kind !== b.kind
                    ? a.kind === "directory"
                        ? -1
                        : 1
                    : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
            );
            return compactObj({
                instance: loc.resolvedName,
                path,
                homePath,
                entries,
                exists,
                parentPath,
            }) as C.DirectoryBrowseResponse;
        };
        if (loc.isLocalHost) {
            const targetPath = resolve(expandTilde(input.path, homePath, false));
            if (!this.#isLocalBrowsePermitted(targetPath, homePath))
                fail(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" is outside permitted local browse boundaries.`,
                );
            const parent = dirname(targetPath);
            const parentPath =
                parent !== targetPath && this.#isLocalBrowsePermitted(parent, homePath)
                    ? parent
                    : undefined;
            if (!(await stat(targetPath).catch(() => undefined))?.isDirectory())
                return makeRes(targetPath, [], false, parentPath);
            if (
                !this.#isLocalBrowsePermitted(
                    await realpath(targetPath).catch(() => targetPath),
                    homePath,
                )
            )
                fail(
                    "workspace.path_forbidden",
                    `Directory "${targetPath}" resolves outside permitted local browse boundaries.`,
                );
            const entries: C.DirectoryEntry[] = [];
            for (const e of await readdir(targetPath, { withFileTypes: true }).catch(() => [])) {
                if (!includeHidden && e.name.startsWith(".")) continue;
                const full = join(targetPath, e.name);
                if (!this.#isLocalBrowsePermitted(full, homePath)) continue;
                let kind: "directory" | "file" | undefined = e.isDirectory()
                    ? "directory"
                    : e.isFile()
                      ? "file"
                      : undefined;
                if (!kind && e.isSymbolicLink()) {
                    const realE = await realpath(full).catch(() => undefined);
                    if (!realE || !this.#isLocalBrowsePermitted(realE, homePath)) continue;
                    const ts = await stat(realE).catch(() => undefined);
                    kind = ts?.isDirectory() ? "directory" : ts?.isFile() ? "file" : undefined;
                }
                if (kind) entries.push({ name: e.name, path: full, kind });
            }
            return makeRes(targetPath, entries, true, parentPath);
        }
        const targetPath = posix.resolve(homePath, expandTilde(input.path, homePath, true));
        const parentPath =
            posix.dirname(targetPath) !== targetPath ? posix.dirname(targetPath) : undefined;
        return await this.#withRemoteSession(loc.resolvedName, homePath, async (session) => {
            const script = `TARGET=${shQuote(targetPath)}\nif [ ! -d "$TARGET" ]; then printf "MISSING\\n"; exit 0; fi\nprintf "EXISTS\\n"\nSHOW_HIDDEN=${includeHidden ? "1" : "0"}\nfor entry in "$TARGET"/* "$TARGET"/.[!.]* "$TARGET"/..?*; do\n [ -e "$entry" ] || continue\n base=$(basename "$entry")\n if [ "$SHOW_HIDDEN" = "0" ] && [ "\${base#.}" != "$base" ]; then continue; fi\n if [ -d "$entry" ]; then printf "D\\t%s\\n" "$base"; elif [ -f "$entry" ]; then printf "F\\t%s\\n" "$base"; fi\ndone`;
            const lines = remoteStdout(
                await session.callTool({ toolName: "ds_bash_run", input: { command: script } }),
            )
                .split(/\r?\n/u)
                .filter(Boolean);
            if (lines[0] !== "EXISTS") return makeRes(targetPath, [], false, parentPath);
            const entries: C.DirectoryEntry[] = [];
            for (const line of lines.slice(1)) {
                const tab = line.indexOf("\t");
                const name = line.slice(tab + 1);
                if (tab > 0 && name)
                    entries.push({
                        name,
                        path: posix.join(targetPath, name),
                        kind: line.slice(0, tab) === "D" ? "directory" : "file",
                    });
            }
            return makeRes(targetPath, entries, true, parentPath);
        });
    }

    // ---- Command Processor ----

    async handleCommand(rawCommand: C.HarnessCommand): Promise<C.JsonValue> {
        const cmd = validateHarnessCommand(rawCommand);
        switch (cmd.type) {
            case "project.create":
            case "project.update":
                return this.#handleProjectUpsert(cmd);
            case "project.delete": {
                for (const t of this.store.listThreads({ projectId: cmd.projectId }))
                    await this.#cleanupThreadResources(t);
                this.#emit(
                    { type: "project.deleted", projectId: cmd.projectId },
                    { projectId: cmd.projectId },
                );
                this.skillScanner.invalidateCache();
                return { projectId: cmd.projectId, deleted: true };
            }
            case "project.open_scratch":
                return await this.#handleProjectOpenScratch(cmd.instance);
            case "project.init_git":
                return await this.#createGitProject(cmd.name, cmd.instance, cmd.parentDir);
            case "project.clone_git":
                return await this.#createGitProject(cmd.name, cmd.instance, cmd.parentDir, cmd.url);
            case "thread.create":
                return await this.#handleThreadCreate(cmd);
            case "thread.update":
                return this.#handleThreadUpdate(cmd);
            case "thread.delete":
                return await this.#handleThreadDelete(cmd.threadId);
            case "thread.send":
                return await this.#handleThreadSend(cmd, false);
            case "thread.cancel_queued_turn":
            case "thread.edit_queued_turn": {
                const th = this.#requireThread(cmd.threadId);
                const queue = this.#queuedTurnsByThread.get(cmd.threadId);
                const idx = queue?.findIndex((e) => e.turn.id === cmd.turnId) ?? -1;
                if (!queue || idx === -1)
                    fail(
                        "turn.not_found",
                        `Queued turn "${cmd.turnId}" not found on thread "${cmd.threadId}".`,
                    );
                const isCancel = cmd.type === "thread.cancel_queued_turn";
                if (isCancel) {
                    queue.splice(idx, 1);
                    if (!queue.length) this.#queuedTurnsByThread.delete(cmd.threadId);
                } else {
                    queue[idx]!.turn = { ...queue[idx]!.turn, inputText: cmd.message };
                }
                this.#emit(
                    {
                        type: "turn.dequeued",
                        threadId: cmd.threadId,
                        turnId: cmd.turnId,
                        reason: isCancel ? "cancelled" : "edited",
                        ...(isCancel ? {} : { newInputText: cmd.message }),
                    },
                    threadScope(th),
                );
                return {
                    threadId: cmd.threadId,
                    turnId: cmd.turnId,
                    ...(isCancel ? { cancelled: true } : { edited: true }),
                };
            }
            case "thread.compact":
                return await this.#handleThreadCompact(cmd.threadId);
            case "thread.abort":
                return await this.#handleThreadAbort(cmd.threadId);
            case "thread.terminate":
                return await this.#handleThreadTerminate(cmd.threadId, cmd.reason);
            case "thread.rollback":
                return await this.#handleThreadRollback(cmd.threadId, cmd.turnId, cmd.restoreFiles);
            case "thread.edit_and_resend":
                return await this.#handleThreadEditAndResend(cmd);
            case "thread.switch_driver": {
                const th = this.#requireThread(cmd.threadId);
                const cfg = this.#resolveDriverConfig(cmd.driverInstanceId);
                const kindChanged = cfg.driver !== th.driverKind;
                const items = this.store.listItems(th.id);
                const basePatch: Partial<C.ThreadRecord> = {
                    driverInstanceId: cfg.id,
                    driverKind: cfg.driver,
                    model: cmd.model ?? cfg.model ?? (kindChanged ? undefined : th.model),
                };
                const updated =
                    (kindChanged || cfg.id !== th.driverInstanceId) && items.length
                        ? this.#setPendingHandoff(th, "driver_switch", items, basePatch)
                        : (this.#bgCompaction.invalidate(th.id),
                          this.#clearTimer(`idle-compact:${th.id}`),
                          this.#patchThread(th, {
                              ...basePatch,
                              ...(kindChanged
                                  ? {
                                        externalSessionId: undefined,
                                        promptCacheExpiresAt: undefined,
                                    }
                                  : {}),
                          })!);
                this.#threadAvailableCommands.delete(updated.id);
                this.#threadToolSurfaceStats.delete(updated.id);
                this.#emit(
                    { type: "thread.commands_updated", threadId: updated.id, commands: [] },
                    threadScope(updated),
                );
                return {
                    threadId: updated.id,
                    driverInstanceId: updated.driverInstanceId,
                    driverKind: updated.driverKind,
                };
            }
            case "thread.handoff": {
                const th = this.#requireThread(cmd.threadId);
                if (cmd.cancel === true) {
                    this.#patchThread(th, { pendingHandoff: undefined });
                    return { threadId: th.id, cancelled: true };
                }
                const targetCfg = this.#resolveDriverConfig(
                    cmd.targetDriverInstanceId ?? th.driverInstanceId,
                );
                const switchedInst = targetCfg.id !== th.driverInstanceId;
                const switchedKind = targetCfg.driver !== th.driverKind;
                const targetModel =
                    cmd.targetModel ??
                    (switchedInst ? targetCfg.model : th.model) ??
                    targetCfg.model;
                const items = this.store.listItems(th.id);
                const now = new Date().toISOString();
                const pendingHandoff = compactObj({
                    reason: "manual" as const,
                    fromDriverInstanceId:
                        th.pendingHandoff?.fromDriverInstanceId ?? th.driverInstanceId,
                    fromDriverKind: th.pendingHandoff?.fromDriverKind ?? th.driverKind,
                    fromModel: th.pendingHandoff ? th.pendingHandoff.fromModel : th.model,
                    sourceSeq: th.pendingHandoff?.sourceSeq ?? items.at(-1)?.seq ?? 0,
                    createdAt: now,
                }) as C.ThreadPendingHandoff;
                this.#bgCompaction.invalidate(th.id);
                this.#clearTimer(`idle-compact:${th.id}`);
                const updated = this.#patchThread(th, {
                    driverInstanceId: targetCfg.id,
                    driverKind: targetCfg.driver,
                    model: targetModel,
                    ...(switchedInst || switchedKind
                        ? { externalSessionId: undefined, promptCacheExpiresAt: undefined }
                        : {}),
                    pendingHandoff,
                    updatedAt: now,
                })!;
                if (switchedInst) {
                    this.#threadAvailableCommands.delete(updated.id);
                    this.#threadToolSurfaceStats.delete(updated.id);
                    this.#emit(
                        { type: "thread.commands_updated", threadId: updated.id, commands: [] },
                        threadScope(updated),
                    );
                }
                return compactObj({
                    threadId: updated.id,
                    driverInstanceId: updated.driverInstanceId,
                    driverKind: updated.driverKind,
                    model: updated.model,
                    pendingHandoff: updated.pendingHandoff,
                }) as unknown as C.JsonValue;
            }
            case "thread.move_project": {
                const th = this.#requireThread(cmd.threadId);
                const proj = this.#requireProject(cmd.projectId);
                if (th.projectId !== proj.id)
                    this.#emitThread({
                        ...th,
                        projectId: proj.id,
                        target: { ...proj.target },
                        updatedAt: new Date().toISOString(),
                    });
                return { threadId: th.id, projectId: proj.id };
            }
            case "thread.fork":
                return await this.#handleThreadFork(cmd);
            case "thread.settle":
                return await this.#handleThreadSettle(cmd.threadId, cmd.unsettle === true);
            case "thread.regenerate_title":
                return await this.#handleRegenerateTitle(cmd.threadId);
            case "thread.clear":
                return await this.#handleThreadClear(cmd.threadId);
            case "vcs.switch_branch":
                return await this.#handleVcsSwitchBranch(cmd);
            case "approval.resolve": {
                const r = this.approvals.resolveApproval(
                    cmd.approvalId,
                    cmd.decision,
                    cmd.reason,
                    compactObj({ rulePattern: cmd.rulePattern, ruleLabel: cmd.ruleLabel }),
                );
                return { approvalId: r.id, status: r.status };
            }
            case "question.answer": {
                const r = this.questions.answerQuestion(
                    compactObj({
                        questionId: cmd.questionId,
                        selectedOptionIds: cmd.selectedOptionIds,
                        answer: cmd.answer,
                        attachments: normalizeAttachments(cmd.attachments),
                        cancelled: cmd.cancelled,
                    }),
                );
                return { questionId: r.id, status: r.status };
            }
            case "memory.upsert": {
                const m = this.#upsertMemoryRecord(cmd);
                return { memoryId: m.id, key: m.key, scope: m.scope };
            }
            case "memory.delete":
                this.#emit({ type: "memory.deleted", memoryId: cmd.memoryId });
                return { memoryId: cmd.memoryId, deleted: true };
            case "diff.refresh": {
                const th = this.#requireThread(cmd.threadId);
                const files = await this.getThreadDiff(th.id).catch(() => []);
                this.#emitDiff(th, files);
                return { threadId: th.id, fileCount: files.length };
            }
            case "diff.add_comment": {
                const th = this.#requireThread(cmd.threadId);
                const comment: C.DiffCommentRecord = {
                    id: randomUUID(),
                    threadId: th.id,
                    filePath: cmd.filePath,
                    line: cmd.line,
                    body: cmd.body,
                    resolved: false,
                    createdAt: new Date().toISOString(),
                };
                this.#emit({ type: "diff.comment_added", comment }, threadScope(th));
                if (cmd.sendToAgent)
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: th.id,
                            message: `[Diff Review Comment on ${cmd.filePath}:${cmd.line}]\n${cmd.body}`,
                            mode: "followUp",
                        },
                        false,
                    );
                return { commentId: comment.id };
            }
            case "diff.resolve_comment":
            case "diff.edit_comment":
            case "diff.delete_comment": {
                const th = this.#requireThread(cmd.threadId);
                const base = { threadId: th.id, commentId: cmd.commentId };
                const ev: C.HarnessEvent =
                    cmd.type === "diff.resolve_comment"
                        ? { type: "diff.comment_resolved", ...base, resolved: cmd.resolved }
                        : cmd.type === "diff.edit_comment"
                          ? { type: "diff.comment_updated", ...base, body: cmd.body }
                          : { type: "diff.comment_deleted", ...base };
                this.#emit(ev, threadScope(th));
                return {
                    ...base,
                    ...(cmd.type === "diff.resolve_comment"
                        ? { resolved: cmd.resolved }
                        : cmd.type === "diff.edit_comment"
                          ? { body: cmd.body }
                          : { deleted: true }),
                };
            }
            case "driver.upsert": {
                const saved = this.store.upsertDriverConfig(cmd.config);
                await this.providerStatus.probeInstance(saved.id);
                return { driverInstanceId: saved.id };
            }
            case "driver.delete": {
                const deleted = this.store.deleteDriverConfig(cmd.driverInstanceId);
                await this.providerStatus.deleteInstance(cmd.driverInstanceId);
                return { driverInstanceId: cmd.driverInstanceId, deleted };
            }
            case "driver.probe":
            case "driver.refresh_usage":
            case "driver.refresh_models": {
                const id = cmd.driverInstanceId;
                const cfg = id ? this.store.getDriverConfig(id) : undefined;
                if (id && !cfg) fail("driver.not_found", `Driver instance "${id}" not found.`);
                if (cmd.type === "driver.probe") {
                    if (id)
                        return {
                            probed: 1,
                            available: (await this.providerStatus.probeInstance(id)).available
                                ? 1
                                : 0,
                        };
                    const list = await this.providerStatus.probeAllEnabled();
                    return {
                        probed: list.filter((d) => d.config.enabled).length,
                        available: list.filter((d) => d.available).length,
                    };
                }
                if (cmd.type === "driver.refresh_usage") {
                    const res = await this.usageQuota.refreshUsage(
                        cfg!,
                        this.registry.get(cfg!.driver),
                    );
                    if (!res.skipped)
                        await this.providerStatus.applyUsageLimits(
                            cfg!,
                            res.limits,
                            res.quotaSummary,
                        );
                    return usageRefreshResultToJson(id!, res);
                }
                return {
                    driverInstanceId: id!,
                    modelCount: (await this.providerStatus.refreshModels(id!)).models?.length ?? 0,
                };
            }
            case "favorites.toggle": {
                const r = this.store.toggleFavoriteModel(cmd.driverInstanceId, cmd.model);
                this.#emit({ type: "favorites.updated", favoriteModels: r.favoriteModels });
                return { added: r.added, driverInstanceId: cmd.driverInstanceId, model: cmd.model };
            }
            case "permission.upsert_rule": {
                const ex = cmd.rule.id ? this.store.getPermissionRule(cmd.rule.id) : undefined;
                const rule = compactObj({
                    id: ex?.id ?? cmd.rule.id ?? randomUUID(),
                    scope: cmd.rule.scope,
                    toolName: cmd.rule.toolName,
                    action: cmd.rule.action,
                    createdAt: ex?.createdAt ?? new Date().toISOString(),
                    projectId: cmd.rule.projectId,
                    threadId: cmd.rule.threadId,
                    pattern: cmd.rule.pattern,
                    label: cmd.rule.label,
                }) as C.PermissionRule;
                this.store.upsertPermissionRule(rule);
                this.#emitPermissionsForRule(rule.projectId, rule.threadId);
                return { ruleId: rule.id };
            }
            case "permission.delete_rule": {
                const ex = this.store.getPermissionRule(cmd.ruleId);
                const deleted = this.store.deletePermissionRule(cmd.ruleId);
                this.#emitPermissionsForRule(
                    cmd.projectId ?? ex?.projectId,
                    cmd.threadId ?? ex?.threadId,
                );
                return { ruleId: cmd.ruleId, deleted };
            }
            case "settings.update":
            case "settings.reset": {
                const settings =
                    cmd.type === "settings.update"
                        ? this.store.updateGlobalSettings(cmd.patch)
                        : this.store.resetGlobalSettings();
                this.#keepAwake.setEnabled(settings.keepAwakeWhileRunning);
                this.#threadToolSurfaceStats.clear();
                this.#emit({ type: "settings.updated", settings });
                return { settings } as unknown as C.JsonValue;
            }
            case "bot.upsert":
                return await this.#handleBotUpsert(cmd.bot);
            case "bot.delete":
            case "bot.set_enabled":
            case "bot.test": {
                const ex = this.store.getBotConfig(cmd.botId);
                if (cmd.type !== "bot.delete" && !ex)
                    fail("bot.not_found", `Bot "${cmd.botId}" not found.`);
                let extra: Record<string, unknown>;
                if (cmd.type === "bot.delete") {
                    await this.channels.removeBot(cmd.botId);
                    const deleted = this.store.deleteBotConfig(cmd.botId);
                    if (this.store.deleteChannelBindingsByChannel(cmd.botId) > 0)
                        this.#emit({
                            type: "channel_bindings.updated",
                            bindings: this.store.listChannelBindings(),
                        });
                    extra = { deleted };
                } else if (cmd.type === "bot.set_enabled") {
                    const updated: C.BotConfigRecord = {
                        ...ex!,
                        enabled: cmd.enabled,
                        updatedAt: new Date().toISOString(),
                    };
                    this.store.upsertBotConfig(updated);
                    await this.channels.syncBot(updated);
                    extra = { enabled: cmd.enabled };
                } else {
                    extra = { ...(await this.channels.testBot(cmd.botId)) };
                }
                this.#emit({ type: "bots.updated", bots: this.channels.listBotStatuses() });
                return { botId: cmd.botId, ...extra } as unknown as C.JsonValue;
            }
            case "trigger.upsert": {
                const res = this.#upsertTriggerRecord(cmd);
                return compactObj({
                    triggerId: res.trigger.id,
                    trigger: res.trigger,
                    callbackId: res.callbackId,
                    callbackSecret: res.callbackSecret,
                    callbackPath: res.callbackPath,
                }) as unknown as C.JsonValue;
            }
            case "trigger.delete":
                return this.#handleTriggerDelete(cmd.triggerId);
            case "trigger.set_enabled":
            case "trigger.fire": {
                const ex =
                    this.store.getTrigger(cmd.triggerId) ??
                    fail("trigger.not_found", `Trigger "${cmd.triggerId}" not found.`);
                if (cmd.type === "trigger.fire") {
                    const res = await this.eventKernel.fireTriggerNow(cmd.triggerId, cmd.payload);
                    return {
                        triggerId: res.trigger.id,
                        fired: res.fired,
                        triggerCount: res.trigger.triggerCount,
                    };
                }
                const { nextFireAt: _prev, ...rest } = ex;
                const updated = compactObj({
                    ...rest,
                    enabled: cmd.enabled,
                    updatedAt: new Date().toISOString(),
                    nextFireAt: cmd.enabled
                        ? (ex.nextFireAt ??
                          computeTriggerInitialNextFireAt(ex.matchers, Date.now()))
                        : undefined,
                }) as C.TriggerRecord;
                this.store.upsertTrigger(updated);
                this.#emitTriggersUpdated(updated.threadId);
                this.eventKernel.syncTriggers();
                return { triggerId: updated.id, enabled: updated.enabled };
            }
            case "channel_binding.upsert":
                return this.#handleChannelBindingUpsert(cmd);
            case "channel_binding.delete": {
                const ex = this.store.getChannelBinding(cmd.bindingId);
                const deleted = this.store.deleteChannelBinding(cmd.bindingId);
                if (ex) this.#emitBindingsUpdated(ex.threadId);
                return { bindingId: cmd.bindingId, deleted };
            }
        }
    }

    // ---- Project, Bot & Permission Handlers ----

    async #handleBotUpsert(
        bot: Extract<C.HarnessCommand, { type: "bot.upsert" }>["bot"],
    ): Promise<C.JsonValue> {
        const ex = bot.id ? this.store.getBotConfig(bot.id) : undefined;
        const record: C.BotConfigRecord = compactObj({
            ...bot,
            ...upsertStamp(ex, bot.id),
            name: bot.name.trim(),
            eventSubscriptions: [...bot.eventSubscriptions],
            allowedChatIds: bot.allowedChatIds ? [...bot.allowedChatIds] : undefined,
            config: bot.config ? { ...bot.config } : undefined,
        });
        this.store.upsertBotConfig(record);
        await this.channels.syncBot(record);
        const bots = this.channels.listBotStatuses();
        this.#emit({ type: "bots.updated", bots });
        return { botId: record.id, bots } as unknown as C.JsonValue;
    }
    #emitPermissionsForRule(projectId?: string, threadId?: string): void {
        if (threadId) {
            const th = this.store.getThread(threadId);
            if (th) this.#emitPerms(th);
            return;
        }
        if (projectId) {
            this.#emit(
                {
                    type: "permissions.updated",
                    projectId,
                    rules: this.store.listPermissionRules({ scope: "project", projectId }),
                },
                { projectId },
            );
            for (const t of this.store.listThreads({ projectId })) this.#emitPerms(t);
        }
    }
    #handleProjectUpsert(
        cmd: Extract<C.HarnessCommand, { type: "project.create" | "project.update" }>,
    ): C.JsonValue {
        const ex = cmd.type === "project.update" ? this.#requireProject(cmd.projectId) : undefined;
        const allowedInstances = pickNullable(cmd.allowedInstances, ex?.allowedInstances);
        const attachedEnvironments = pickNullable(
            cmd.attachedEnvironments,
            ex?.attachedEnvironments,
        );
        const approvalRules = pickNullable(cmd.approvalRules, ex?.approvalRules);
        const scripts = pickNullable(cmd.scripts, ex?.scripts);
        const project: C.ProjectRecord = compactObj({
            ...upsertStamp(ex),
            name: cmd.name !== undefined ? cmd.name.trim() : ex!.name,
            target: cmd.target ?? ex!.target,
            defaultDriverInstanceId: pickNullable(
                cmd.defaultDriverInstanceId,
                ex?.defaultDriverInstanceId,
            ),
            gitWorktreeDefault: cmd.gitWorktreeDefault ?? ex?.gitWorktreeDefault,
            instructions: pickNullable(cmd.instructions, ex?.instructions),
            defaultModel: pickNullable(cmd.defaultModel, ex?.defaultModel),
            defaultExecutionMode: pickNullable(cmd.defaultExecutionMode, ex?.defaultExecutionMode),
            defaultApprovalProfile: pickNullable(
                cmd.defaultApprovalProfile,
                ex?.defaultApprovalProfile,
            ),
            defaultReasoningEffort: pickNullable(
                cmd.defaultReasoningEffort,
                ex?.defaultReasoningEffort,
            ),
            allowedInstances: allowedInstances ? [...allowedInstances] : undefined,
            attachedEnvironments: attachedEnvironments?.map((e) => ({ ...e })),
            worktreeBaseRef: pickNullable(cmd.worktreeBaseRef, ex?.worktreeBaseRef),
            worktreeSubmodules: pickNullable(cmd.worktreeSubmodules, ex?.worktreeSubmodules),
            worktreeSparsePatternsPath: pickNullable(
                cmd.worktreeSparsePatternsPath,
                ex?.worktreeSparsePatternsPath,
            ),
            worktreeRetentionLimit: pickNullable(
                cmd.worktreeRetentionLimit,
                ex?.worktreeRetentionLimit,
            ),
            textGenDriverInstanceId: pickNullable(
                cmd.textGenDriverInstanceId,
                ex?.textGenDriverInstanceId,
            ),
            textGenModel: pickNullable(cmd.textGenModel, ex?.textGenModel),
            approvalRules: approvalRules ? [...approvalRules] : undefined,
            scripts: scripts ? [...scripts] : undefined,
        });
        this.#emit({ type: "project.upserted", project }, { projectId: project.id });
        this.skillScanner.invalidateCache();
        return { projectId: project.id };
    }
    async #cleanupThreadResources(thread: C.ThreadRecord): Promise<void> {
        await this.#handleThreadAbort(thread.id).catch(() => undefined);
        this.#clearThreadTimers(thread.id);
        this.#bgCompaction.invalidate(thread.id);
        this.bridge.revokeThreadScopes(thread.id);
        this.approvals.clearThreadSessionApprovals(thread.id);
        this.questions.cancelThreadQuestions(thread.id);
        this.#autoWakeupCounts.delete(thread.id);
        this.#abortEpochs.delete(thread.id);
        this.#threadAvailableCommands.delete(thread.id);
        this.#threadToolSurfaceStats.delete(thread.id);
        this.#diffCache.delete(thread.id);
        if (
            thread.target.worktree &&
            (await this.resolveInstanceLocality(thread.target.instance)).isLocalHost
        ) {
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
    async #handleProjectOpenScratch(instance?: string): Promise<C.JsonValue> {
        const loc = await this.resolveInstanceLocality(instance ?? "");
        const existing = this.store
            .listProjects()
            .find(
                (p) =>
                    p.isScratch &&
                    (p.target.instance === loc.resolvedName ||
                        (loc.isLocalHost && (!p.target.instance || p.target.instance === "local"))),
            );
        if (existing) {
            if (loc.isLocalHost) await mkdir(existing.target.path, { recursive: true });
            return { projectId: existing.id, path: existing.target.path, created: false };
        }
        let scratchPath: string;
        if (loc.isLocalHost) {
            scratchPath = resolve(this.#dataDir, "scratch");
            await mkdir(scratchPath, { recursive: true });
        } else {
            const remoteHome = loc.homeDirectory ?? "/tmp";
            scratchPath = posix.join(remoteHome, ".devshell-harness-scratch");
            await this.#withRemoteSession(loc.resolvedName, remoteHome, (s) =>
                s.callTool({
                    toolName: "ds_bash_run",
                    input: { command: `mkdir -p ${shQuote(scratchPath)}` },
                }),
            ).catch(() => undefined);
        }
        const now = new Date().toISOString();
        const project: C.ProjectRecord = {
            id: randomUUID(),
            name: loc.isLocalHost ? "Scratch" : `Scratch (${loc.resolvedName})`,
            isScratch: true,
            target: { instance: loc.resolvedName, path: scratchPath },
            createdAt: now,
            updatedAt: now,
        };
        this.#emit({ type: "project.upserted", project }, { projectId: project.id });
        return { projectId: project.id, path: scratchPath, created: true };
    }
    async #createGitProject(
        rawName: string | undefined,
        instance: string | undefined,
        parentDir: string | undefined,
        cloneUrl?: string,
    ): Promise<C.JsonValue> {
        let safeUrl: string | undefined;
        if (cloneUrl !== undefined) {
            try {
                safeUrl = validateGitCloneUrl(cloneUrl);
            } catch (e) {
                fail("invalid_command", formatErrorMessage(e));
            }
        }
        const name = rawName?.trim() || (safeUrl ? repoNameFromUrl(safeUrl) : "");
        if (!isSafeRepoDir(name))
            fail("invalid_command", `Invalid repository directory name "${rawName ?? name}".`);
        const loc = await this.resolveInstanceLocality(instance ?? "");
        const home = loc.isLocalHost ? homedir() : (loc.homeDirectory ?? "/");
        const targetDir = loc.isLocalHost
            ? resolve(expandTilde(parentDir, home, false), name)
            : posix.join(posix.resolve(home, expandTilde(parentDir, home, true)), name);
        const runInitOrClone = async (vcs: VcsService): Promise<void> => {
            if (safeUrl) await vcs.cloneRepo(safeUrl, targetDir);
            else await vcs.initRepo(targetDir);
        };
        if (loc.isLocalHost) {
            await runInitOrClone(this.vcs);
        } else {
            await this.#withRemoteSession(loc.resolvedName, home, async (s) => {
                try {
                    await runInitOrClone(this.#remoteVcs(s, true));
                } catch (e) {
                    fail(safeUrl ? "vcs.clone_failed" : "vcs.init_failed", formatErrorMessage(e));
                }
            });
        }
        const created = this.#handleProjectUpsert({
            type: "project.create",
            name,
            target: { instance: loc.resolvedName, path: targetDir },
        }) as { projectId: string };
        return compactObj({ projectId: created.projectId, path: targetDir, url: safeUrl });
    }

    // ---- Thread Lifecycle Handlers ----

    async #handleThreadCreate(
        cmd: Extract<C.HarnessCommand, { type: "thread.create" }>,
    ): Promise<C.JsonValue> {
        const project = this.#requireProject(cmd.projectId);
        const drvCfg = this.#resolveDriverConfig(
            cmd.driverInstanceId ?? project.defaultDriverInstanceId,
        );
        const now = new Date().toISOString();
        let sid: string;
        let path: string;
        let parentThreadId: string | undefined;
        let parentPath: string | undefined;
        if (cmd.parentThreadId) {
            const parent =
                this.store.getThread(cmd.parentThreadId) ??
                fail("thread.parent_not_found", `Parent thread "${cmd.parentThreadId}" not found.`);
            sid = parent.sid;
            parentThreadId = parent.id;
            parentPath = parent.path;
            path = createChildAgentPath(
                parent.path,
                cmd.name?.trim() || `agent-${randomUUID().slice(0, 6)}`,
            );
        } else {
            sid = cmd.sid ?? generateSessionId(8);
            if (!this.store.getSession(sid)) {
                this.#emit(
                    {
                        type: "session.created",
                        session: {
                            sid,
                            projectId: project.id,
                            title: cmd.title?.trim() || `${project.name} session`,
                            createdAt: now,
                            updatedAt: now,
                            archived: false,
                        },
                    },
                    { projectId: project.id, sid },
                );
            }
            const mainPath = createMainAgentPath(sid);
            const main = this.store.resolveActiveThreadByPath(mainPath);
            if (!main) path = mainPath;
            else {
                path = createChildAgentPath(
                    mainPath,
                    cmd.name?.trim() || `branch-${randomUUID().slice(0, 6)}`,
                );
                parentThreadId = main.id;
                parentPath = main.path;
            }
        }
        if (this.store.resolveActiveThreadByPath(path))
            fail("thread.path_exists", `An active thread already exists at "${path}".`);
        let target = { ...(cmd.target ?? project.target) };
        const loc = await this.resolveInstanceLocality(target.instance);
        if (
            cmd.target?.worktree &&
            loc.isLocalHost &&
            !isPathWithinRoot(
                resolve(this.#dataDir, "worktrees"),
                resolve(cmd.target.worktree.path),
            )
        ) {
            fail(
                "workspace.path_forbidden",
                `Caller-supplied worktree path "${cmd.target.worktree.path}" must reside inside managed worktrees directory.`,
            );
        }
        const gs = this.store.getGlobalSettings();
        let createdWorktree = false;
        let repoCfg: RepoHarnessConfig | undefined;
        if (
            (cmd.worktree ?? project.gitWorktreeDefault ?? gs.defaultWorktree) === true &&
            !target.worktree &&
            loc.isLocalHost &&
            (await this.vcs.isGitRepo(target.path))
        ) {
            repoCfg = await loadRepoConfig(target.path);
            const safe = sanitizeWtName(parseAgentPath(path).name);
            const suf = randomUUID().slice(0, 8);
            target = {
                ...target,
                worktree: await this.vcs.createWorktree(
                    target.path,
                    `harness/${sid}/${safe}-${suf}`,
                    join(this.#dataDir, "worktrees", project.id, `${sid}-${safe}-${suf}`),
                    project.worktreeBaseRef,
                    compactObj({
                        submodules: project.worktreeSubmodules ?? repoCfg?.worktreeSubmodules,
                        sparsePatternsPath:
                            project.worktreeSparsePatternsPath ??
                            repoCfg?.worktreeSparsePatternsPath,
                    }),
                ),
            };
            createdWorktree = true;
        }
        const drv = this.registry.get(drvCfg.driver);
        const executionMode: C.ExecutionMode =
            cmd.executionMode ??
            project.defaultExecutionMode ??
            repoCfg?.defaultThreadEnvMode ??
            (!loc.isLocalHost && drv?.capabilities.disableBuiltinTools
                ? "devshell-strict"
                : (drvCfg.defaultExecutionMode ?? gs.defaultExecutionMode));
        const approvalProfile: C.ApprovalProfile =
            cmd.approvalProfile ??
            project.defaultApprovalProfile ??
            drvCfg.defaultApprovalProfile ??
            gs.defaultApprovalProfile;
        const depth = Math.max(0, parseAgentPath(path).segments.length - 1);
        const cb = cmd.capabilityBoundary;
        const capabilityBoundary = cb
            ? (compactObj({
                  executionMode: cb.executionMode ?? executionMode,
                  workspaceScope:
                      cb.workspaceScope ?? (target.worktree ? "worktree-only" : "project-root"),
                  canSpawn: cb.canSpawn ?? depth < this.#maxAgentDepth,
                  maxDepth: cb.maxDepth ?? Math.max(0, this.#maxAgentDepth - depth),
                  maxAutoWakeups: cb.maxAutoWakeups ?? this.#maxAutoWakeups,
                  allowedInstances: this.#resolveEffectiveAllowedInstances(
                      project,
                      target.instance,
                      cb.allowedInstances,
                  ),
                  allowedDrivers: cb.allowedDrivers,
              }) as C.CapabilityBoundary)
            : undefined;
        const thread = compactObj({
            id: randomUUID(),
            sid,
            projectId: project.id,
            path,
            parentThreadId,
            parentPath,
            origin: cmd.origin ?? "user",
            lifecycle: "alive",
            runState: "idle",
            driverInstanceId: drvCfg.id,
            driverKind: drvCfg.driver,
            model:
                cmd.model ??
                (drvCfg.id === project.defaultDriverInstanceId
                    ? project.defaultModel
                    : undefined) ??
                drvCfg.model,
            executionMode,
            approvalProfile,
            reasoningEffort:
                cmd.reasoningEffort ??
                project.defaultReasoningEffort ??
                drvCfg.defaultReasoningEffort,
            capabilityBoundary,
            target,
            title: cmd.title?.trim() || parseAgentPath(path).name,
            pendingApprovalCount: 0,
            isSideChat: cmd.isSideChat === true ? (true as const) : undefined,
            groupId: cmd.groupId,
            groupName: cmd.groupName,
            isBot: cmd.isBot === true ? (true as const) : undefined,
            botPersona: cmd.botPersona,
            createdAt: now,
            updatedAt: now,
        }) as C.ThreadRecord;
        this.#emitThread(thread, "thread.created");
        if (createdWorktree && target.worktree)
            this.#enqueueLifecycleScripts(
                thread,
                target.worktree.path,
                "runOnWorktreeCreate",
                project,
                repoCfg,
            );
        return { threadId: thread.id, sid: thread.sid, path: thread.path };
    }
    #enqueueLifecycleScripts(
        thread: C.ThreadRecord,
        workPath: string,
        flag: "runOnWorktreeCreate" | "runOnSettle",
        project?: C.ProjectRecord,
        repoCfg?: RepoHarnessConfig,
    ): void {
        const seen = new Set<string>();
        const scripts = [...(project?.scripts ?? []), ...(repoCfg?.scripts ?? [])].filter(
            (s) =>
                s[flag] && s.command.trim() && !seen.has(s.command) && (seen.add(s.command), true),
        );
        if (!scripts.length) return;
        void this.effects
            .enqueue("vcs", thread.id, async () => {
                for (const s of scripts)
                    await this.#execLocalCommand(workPath, s.command).catch(() => undefined);
            })
            .catch(() => undefined);
    }
    #scheduleSnoozeWake(thread: C.ThreadRecord): void {
        const key = `snooze:${thread.id}`;
        this.#clearTimer(key);
        const wakeMs = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : NaN;
        if (!Number.isFinite(wakeMs)) return;
        this.#setTimer(key, Math.max(0, wakeMs - Date.now()), () => {
            const cur = this.store.getThread(thread.id);
            if (cur?.snoozedUntil)
                this.#patchThread(cur, { snoozedUntil: undefined, unread: true });
        });
    }
    #handleThreadUpdate(cmd: Extract<C.HarnessCommand, { type: "thread.update" }>): C.JsonValue {
        const ex = this.#requireThread(cmd.threadId);
        const now = new Date().toISOString();
        const curPolicy = this.getEffectivePermissionPolicy(ex);
        const nextBoundary: C.CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined || cmd.executionMode !== undefined
                ? {
                      ...curPolicy.boundary,
                      ...(cmd.capabilityBoundary ?? {}),
                      executionMode:
                          cmd.capabilityBoundary?.executionMode ??
                          cmd.executionMode ??
                          curPolicy.boundary.executionMode,
                  }
                : ex.capabilityBoundary;
        const nextLifecycle: C.ThreadLifecycle =
            cmd.archived !== undefined
                ? cmd.archived
                    ? "archived"
                    : ex.lifecycle === "archived"
                      ? "alive"
                      : ex.lifecycle
                : cmd.settled !== undefined
                  ? cmd.settled
                      ? "settled"
                      : ex.lifecycle === "settled"
                        ? "alive"
                        : ex.lifecycle
                  : ex.lifecycle;
        const updated = this.#patchThread(ex, {
            lifecycle: nextLifecycle,
            executionMode: cmd.executionMode ?? ex.executionMode,
            updatedAt: now,
            title: cmd.title !== undefined ? cmd.title.trim() || ex.title : ex.title,
            pinned: cmd.pinned ?? ex.pinned,
            unread: cmd.unread ?? ex.unread,
            snoozedUntil: pickNullable(cmd.snoozedUntil, ex.snoozedUntil),
            groupId: pickNullable(cmd.groupId, ex.groupId),
            groupName: pickNullable(cmd.groupName, ex.groupName),
            usageLimitAutoResume: cmd.usageLimitAutoResume ?? ex.usageLimitAutoResume,
            approvalProfile: cmd.approvalProfile ?? ex.approvalProfile,
            reasoningEffort: cmd.reasoningEffort ?? ex.reasoningEffort,
            capabilityBoundary: nextBoundary,
            isBot: (cmd.isBot ?? ex.isBot) === true ? (true as const) : undefined,
            botPersona: cmd.botPersona === null ? undefined : (cmd.botPersona ?? ex.botPersona),
        })!;
        if (cmd.title !== undefined && cmd.title.trim() && cmd.title.trim() !== ex.title)
            this.#autoTitledThreads.delete(ex.id);
        if (cmd.snoozedUntil !== undefined) this.#scheduleSnoozeWake(updated);
        if (cmd.usageLimitAutoResume === false) this.#clearTimer(`limit-resume:${updated.id}`);
        if (cmd.archived === true)
            for (const c of this.store.listChildThreads(updated.id))
                if (c.isSideChat && c.lifecycle !== "archived")
                    this.#patchThread(c, { lifecycle: "archived", updatedAt: now });
        const permsChanged =
            cmd.approvalProfile !== undefined ||
            cmd.executionMode !== undefined ||
            cmd.capabilityBoundary !== undefined;
        const updatedPolicy = this.getEffectivePermissionPolicy(updated);
        if (permsChanged) {
            this.#threadToolSurfaceStats.delete(updated.id);
            this.#emitPerms(updated, updatedPolicy);
        }
        const propagatedThreadIds: string[] = [];
        if (cmd.propagateToChildren && permsChanged) {
            for (const c of this.store.listSessionThreads(updated.sid)) {
                if (
                    c.id === updated.id ||
                    c.lifecycle !== "alive" ||
                    !isDescendantPath(c.path, updated.path)
                )
                    continue;
                const cp = this.getEffectivePermissionPolicy(c);
                const att = attenuatePermissionPolicy(updatedPolicy, {
                    approvalProfile: cp.approvalProfile,
                    boundary: cp.boundary,
                });
                const nextChild: C.ThreadRecord = {
                    ...c,
                    executionMode: att.boundary.executionMode,
                    approvalProfile: att.approvalProfile,
                    capabilityBoundary: att.boundary,
                    updatedAt: now,
                };
                this.#emitThread(nextChild);
                this.#emitPerms(nextChild, {
                    approvalProfile: att.approvalProfile,
                    boundary: att.boundary,
                });
                propagatedThreadIds.push(nextChild.id);
                this.#threadToolSurfaceStats.delete(nextChild.id);
            }
        }
        return {
            threadId: updated.id,
            ...(propagatedThreadIds.length ? { propagatedThreadIds } : {}),
        };
    }
    #collectDescendantsDeepestFirst(root: C.ThreadRecord): C.ThreadRecord[] {
        const visited = new Set([root.id]);
        const order: C.ThreadRecord[] = [];
        const queue = [root];
        while (queue.length)
            for (const c of this.store.listChildThreads(queue.shift()!.id))
                if (!visited.has(c.id)) {
                    visited.add(c.id);
                    order.push(c);
                    queue.push(c);
                }
        for (const c of this.store.listSessionThreads(root.sid))
            if (!visited.has(c.id) && isDescendantPath(c.path, root.path)) {
                visited.add(c.id);
                order.push(c);
            }
        return order.reverse();
    }
    async #handleThreadDelete(threadId: string): Promise<C.JsonValue> {
        const thread = this.#requireThread(threadId);
        const descendants = this.#collectDescendantsDeepestFirst(thread);
        for (const t of [...descendants, thread]) {
            await this.#cleanupThreadResources(t);
            this.#emit({ type: "thread.deleted", threadId: t.id }, threadScope(t));
        }
        return {
            threadId: thread.id,
            deleted: true,
            ...(descendants.length ? { deletedDescendantIds: descendants.map((d) => d.id) } : {}),
        };
    }
    async #handleThreadFork(
        cmd: Extract<C.HarnessCommand, { type: "thread.fork" }>,
    ): Promise<C.JsonValue> {
        const src = this.#requireThread(cmd.threadId);
        const now = new Date().toISOString();
        let srcItems = this.store.listItems(src.id);
        if (cmd.fromTurnId) {
            const turns = this.store.listTurns(src.id);
            const idx = turns.findIndex((t) => t.id === cmd.fromTurnId);
            if (idx === -1)
                fail("turn.not_found", `Turn "${cmd.fromTurnId}" not found on thread "${src.id}".`);
            const removed = new Set(turns.slice(idx + 1).map((t) => t.id));
            const kept = new Set(turns.slice(0, idx + 1).map((t) => t.id));
            const cutoff = srcItems.reduce(
                (m, i) => (i.turnId && kept.has(i.turnId) ? Math.max(m, i.seq) : m),
                0,
            );
            srcItems = srcItems.filter(
                (i) => (!i.turnId || !removed.has(i.turnId)) && (cutoff === 0 || i.seq <= cutoff),
            );
        }
        const isSideChat = cmd.sideChat === true;
        const targetDrvCfg = this.#resolveDriverConfig(
            cmd.driverInstanceId ?? src.driverInstanceId,
        );
        const sameDriverInst = targetDrvCfg.id === src.driverInstanceId;
        let groupId = cmd.groupId ?? src.groupId;
        let groupName = cmd.groupName ?? src.groupName;
        if (!isSideChat && !groupId) {
            groupId = randomUUID();
            groupName ??= src.title;
            this.#patchThread(src, { groupId, groupName, updatedAt: now });
        }
        const created = (await this.#handleThreadCreate(
            compactObj({
                type: "thread.create" as const,
                projectId: src.projectId,
                parentThreadId: isSideChat ? src.id : undefined,
                name: isSideChat ? `side-${randomUUID().slice(0, 6)}` : undefined,
                title: cmd.title?.trim() || `${src.title} (${isSideChat ? "side chat" : "fork"})`,
                origin: src.origin,
                driverInstanceId: targetDrvCfg.id,
                executionMode: src.executionMode,
                target:
                    isSideChat && !cmd.worktree && src.target.worktree
                        ? { ...src.target, worktree: { ...src.target.worktree } }
                        : { instance: src.target.instance, path: src.target.path },
                worktree: cmd.worktree === true,
                model: cmd.model ?? (sameDriverInst ? src.model : targetDrvCfg.model),
                reasoningEffort: src.reasoningEffort,
                approvalProfile: src.approvalProfile,
                capabilityBoundary: src.capabilityBoundary,
                isSideChat: isSideChat ? true : undefined,
                groupId: isSideChat ? undefined : groupId,
                groupName: isSideChat ? undefined : groupName,
            }),
        )) as { threadId: string; sid: string; path: string };
        const forked = this.#patchThread(this.#requireThread(created.threadId), {
            forkedFromThreadId: src.id,
            forkedFromTurnId: cmd.fromTurnId,
            updatedAt: now,
        })!;
        const cloned: C.StepItem[] = [];
        for (const item of srcItems) {
            if (item.kind === "approval") continue;
            const next: C.StepItem = {
                ...item,
                id: `fork:${randomUUID()}`,
                threadId: forked.id,
                seq: this.store.nextItemSeq(forked.id),
                createdAt: now,
            };
            cloned.push(next);
            this.#emit({ type: "item.appended", item: next }, threadScope(forked));
        }
        const drv = this.registry.get(targetDrvCfg.driver);
        const nativeRes =
            sameDriverInst && !cmd.fromTurnId && drv?.capabilities.fork && drv.forkSession
                ? await drv.forkSession(targetDrvCfg, src, forked).catch(() => undefined)
                : undefined;
        if (nativeRes?.forked && nativeRes.externalSessionId) {
            this.#patchThread(forked.id, {
                externalSessionId: nativeRes.externalSessionId,
                updatedAt: now,
            });
        } else if (cloned.length || src.compactionSummary?.trim()) {
            const pendingHandoff = compactObj({
                reason: "fork" as const,
                fromDriverInstanceId: src.driverInstanceId,
                fromDriverKind: src.driverKind,
                fromModel: src.model,
                sourceSeq: cloned.at(-1)?.seq ?? 0,
                createdAt: now,
            }) as C.ThreadPendingHandoff;
            this.#patchThread(forked.id, { pendingHandoff, updatedAt: now });
        }
        return compactObj({
            threadId: forked.id,
            sid: forked.sid,
            path: forked.path,
            sourceThreadId: src.id,
            forkedFromTurnId: cmd.fromTurnId,
            isSideChat: isSideChat ? true : undefined,
            groupId: isSideChat ? undefined : groupId,
        });
    }
    async #handleThreadSettle(threadId: string, unsettle: boolean): Promise<C.JsonValue> {
        const th = this.#requireThread(threadId);
        if (unsettle) {
            const next = this.#patchThread(th, {
                lifecycle: th.lifecycle === "settled" ? "alive" : th.lifecycle,
            })!;
            return { threadId: th.id, lifecycle: next.lifecycle };
        }
        await this.#drainActiveForMutation(threadId);
        this.#clearThreadTimers(threadId);
        this.#bgCompaction.invalidate(threadId);
        const updated = this.#patchThread(th, { lifecycle: "settled" })!;
        const project = this.store.getProject(th.projectId);
        if ((await this.resolveInstanceLocality(th.target.instance)).isLocalHost) {
            const repoCfg = await loadRepoConfig(th.target.path);
            const workPath = th.target.worktree?.path ?? th.target.path;
            if (workPath)
                this.#enqueueLifecycleScripts(updated, workPath, "runOnSettle", project, repoCfg);
            const limit = project?.worktreeRetentionLimit ?? repoCfg?.worktreeRetentionLimit;
            if (project && limit && limit > 0) {
                const settledWithWt = this.store
                    .listThreads({ projectId: project.id })
                    .filter((t) => t.lifecycle === "settled" && Boolean(t.target.worktree))
                    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
                for (const old of settledWithWt.slice(0, Math.max(0, settledWithWt.length - limit)))
                    await this.vcs
                        .removeWorktree(
                            old.target.path,
                            old.target.worktree!.path,
                            old.target.worktree!.branch,
                            join(this.#dataDir, "worktrees"),
                        )
                        .catch(() => undefined);
            }
        }
        return { threadId: th.id, lifecycle: "settled" };
    }
    async #generateTextForThread(
        thread: C.ThreadRecord,
        kind: LightweightTextKind,
        text: string,
        instructions?: string,
    ): Promise<string> {
        const gs = this.store.getGlobalSettings();
        const project = this.store.getProject(thread.projectId);
        const explicitId = project?.textGenDriverInstanceId ?? gs.textGenDriverInstanceId;
        const explicitModel = project?.textGenModel ?? gs.textGenModel;
        const rank: Record<C.DriverKind, number> = { native: 0, claude: 1, codex: 2, acp: 3 };
        const seen = new Set<string>();
        const candidates: Array<{
            cfg: C.DriverInstanceConfig;
            gen: NonNullable<EngineDriver["generateText"]>;
            model?: string;
        }> = [];
        const add = (cfg: C.DriverInstanceConfig | undefined, modelOverride?: string) => {
            if (!cfg?.enabled || seen.has(cfg.id)) return;
            const drv = this.registry.get(cfg.driver);
            if (!drv?.generateText) return;
            seen.add(cfg.id);
            candidates.push({
                cfg,
                gen: drv.generateText.bind(drv),
                model: modelOverride ?? cfg.model,
            });
        };
        if (explicitId) add(this.store.getDriverConfig(explicitId), explicitModel);
        add(this.store.getDriverConfig(thread.driverInstanceId));
        const others = this.store
            .listDriverConfigs()
            .filter((c) => c.enabled && !seen.has(c.id))
            .sort(
                (a, b) =>
                    (isMockDriver(a) ? 1 : 0) - (isMockDriver(b) ? 1 : 0) ||
                    (rank[a.driver] ?? 9) - (rank[b.driver] ?? 9),
            );
        for (const c of others) add(c);

        return await generateLightweightText(
            kind,
            compactObj({ text, instructions }) as { text: string; instructions?: string },
            candidates.length
                ? async (p, s) => {
                      for (const { cfg, gen, model } of candidates) {
                          try {
                              const out = await gen(model ? { ...cfg, model } : cfg, p, s);
                              if (out?.trim()) return out;
                          } catch {
                              /* try next candidate */
                          }
                      }
                      return undefined;
                  }
                : undefined,
        );
    }
    async #handleRegenerateTitle(threadId: string): Promise<C.JsonValue> {
        const th = this.#requireThread(threadId);
        const items = this.store.listItems(threadId);
        const firstUser = items.find(
            (i): i is C.UserMessageStepItem => i.kind === "user_message" && Boolean(i.text.trim()),
        );
        const firstAsst = items.find(
            (i): i is C.AssistantMessageStepItem =>
                i.kind === "assistant_message" && Boolean(i.text.trim()),
        );
        const src = [firstUser?.text, firstAsst?.text?.slice(0, 400)].filter(Boolean).join("\n\n");
        const title = await this.#generateTextForThread(
            th,
            "thread_title",
            src || th.title,
            this.store.getGlobalSettings().titleInstructions,
        );
        this.#patchThread(threadId, { title });
        this.#autoTitledThreads.add(threadId);
        return { threadId, title };
    }
    async #drainActiveForMutation(threadId: string): Promise<void> {
        if (
            this.#busyThreads.has(threadId) ||
            this.#activeTurnControllers.has(threadId) ||
            (this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0
        ) {
            await this.#handleThreadAbort(threadId);
            await this.effects.drain("driver", threadId);
        }
    }
    async #handleThreadClear(threadId: string): Promise<C.JsonValue> {
        const thread = this.#requireThread(threadId);
        await this.#drainActiveForMutation(threadId);
        const removedTurnIds = [
            ...this.store.listTurns(threadId).map((t) => t.id),
            ...this.store.listQueuedTurns(threadId).map((t) => t.id),
        ];
        const removedItemIds = this.store.listItems(threadId).map((i) => i.id);
        this.#emit(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: "",
                removedTurnIds,
                removedItemIds,
            },
            threadScope(thread),
        );
        this.approvals.clearThreadSessionApprovals(threadId);
        this.#bgCompaction.invalidate(threadId);
        this.#clearTimer(`idle-compact:${threadId}`);
        this.#clearTimer(`limit-resume:${threadId}`);
        this.#patchThread(this.store.getThread(threadId) ?? thread, {
            externalSessionId: undefined,
            totalTokens: undefined,
            latestInputTokens: undefined,
            latestCachedTokens: undefined,
            latestOutputTokens: undefined,
            lastTurnId: undefined,
            compactionSummary: undefined,
            compactedUpToSeq: undefined,
            pendingHandoff: undefined,
            promptCacheExpiresAt: undefined,
            usageLimitResetAt: undefined,
            restartNote: undefined,
            runState: "idle",
        });
        return { threadId, cleared: true, removedTurnIds, removedItemIds };
    }
    async #findThreadsSharingPath(
        workPath: string,
        excludeId?: string,
        activeOnly = false,
    ): Promise<C.ThreadRecord[]> {
        const targetReal = await realpath(workPath).catch(() => resolve(workPath));
        const matches: C.ThreadRecord[] = [];
        for (const t of this.store.listThreads()) {
            if (t.id === excludeId || t.lifecycle !== "alive") continue;
            if (
                activeOnly &&
                !ACTIVE_CHECKOUT_STATES.has(t.runState) &&
                !this.#activeTurnControllers.has(t.id) &&
                !this.#busyThreads.has(t.id)
            )
                continue;
            const p = t.target.worktree?.path ?? t.target.path;
            if (p && (await realpath(p).catch(() => resolve(p))) === targetReal) matches.push(t);
        }
        return matches;
    }
    async assertCheckoutIdle(workPath: string, excludeThreadId?: string): Promise<void> {
        const conflicts = await this.#findThreadsSharingPath(workPath, excludeThreadId, true);
        if (conflicts.length)
            fail(
                "vcs.checkout_busy",
                `Cannot switch branch while active threads share this checkout: ${conflicts.map((t) => t.title || t.path).join(", ")}`,
            );
    }
    async isCheckpointRestoreIsolated(thread: C.ThreadRecord): Promise<boolean> {
        const wtPath = thread.target.worktree?.path;
        return (
            Boolean(wtPath) &&
            (await this.#findThreadsSharingPath(wtPath!, thread.id, false)).length === 0
        );
    }
    async #handleVcsSwitchBranch(
        cmd: Extract<C.HarnessCommand, { type: "vcs.switch_branch" }>,
    ): Promise<C.JsonValue> {
        let safeBranch: string;
        let safeBase: string | undefined;
        try {
            safeBranch = validateGitRefName("branch", cmd.branch);
            safeBase = cmd.baseRef?.trim() ? validateGitRefName("baseRef", cmd.baseRef) : undefined;
        } catch (e) {
            fail("invalid_command", formatErrorMessage(e));
        }
        let threadRef!: C.ThreadRecord;
        const result = await this.#withThreadVcs(cmd.threadId, async (vcs, workPath, thread) => {
            threadRef = thread;
            if ((await this.resolveInstanceLocality(thread.target.instance)).isLocalHost) {
                await this.assertCheckoutIdle(workPath, thread.id);
            }
            try {
                return await vcs.switchBranch(
                    workPath,
                    safeBranch,
                    compactObj({ create: cmd.create, baseRef: safeBase }),
                );
            } catch (e) {
                fail("vcs.switch_failed", formatErrorMessage(e));
            }
        });
        this.#emitDiff(threadRef, await this.getThreadDiff(threadRef.id).catch(() => []));
        return { threadId: threadRef.id, branch: result.branch, created: result.created };
    }
    async #handleThreadCompact(threadId: string, isIdle = false): Promise<C.JsonValue> {
        const thread = this.#requireThread(threadId);
        const drvCfg = this.#resolveDriverConfig(thread.driverInstanceId);
        const drv = this.registry.get(drvCfg.driver);
        const turns = this.store.listTurns(threadId);
        const allItems = this.store.listItems(threadId);
        const recent = allItems.filter(
            (i) =>
                i.seq > (thread.compactedUpToSeq ?? 0) &&
                !(i.kind === "system_notice" && i.id.startsWith("notice:compact:")),
        );
        const prepared = this.#bgCompaction.takeIfValid(thread);
        let driverCompacted = false;
        let driverSummary: string | undefined;
        if (drv?.compactConversation && (drvCfg.driver !== "native" || !prepared)) {
            const raw = await drv
                .compactConversation(drvCfg, thread, undefined, recent)
                .catch(() => false as const);
            if (typeof raw === "boolean") driverCompacted = raw;
            else if (raw && typeof raw === "object") {
                driverCompacted = raw.compacted;
                driverSummary = raw.summary?.trim() || undefined;
            }
        }
        const summaryText =
            (driverCompacted && driverSummary) ||
            prepared?.summary ||
            summarizeItems(recent, thread.compactionSummary, {
                header: `Context compacted (${turns.length} turns, ${allItems.length} items, ${recent.filter((i) => i.kind === "tool_call").length} recent tool calls)${driverCompacted ? " [driver compacted]" : ""}.`,
                userLabel: "Recent user goals",
                userCount: 3,
                userChars: 160,
                asstCount: 1,
                asstChars: 600,
                priorChars: 600,
                joiner: "\n",
            });
        const seq = this.store.nextItemSeq(thread.id);
        const now = new Date().toISOString();
        const noticeId = `notice:compact:${randomUUID()}`;
        this.#bgCompaction.invalidate(thread.id);
        this.#clearTimer(`idle-compact:${thread.id}`);
        let compactTurnId = thread.lastTurnId;
        if (isIdle) {
            compactTurnId = randomUUID();
            const cTurn: C.TurnRecord = {
                id: compactTurnId,
                threadId: thread.id,
                state: "completed",
                inputText: "[idle compaction]",
                mode: "followUp",
                isCompaction: true,
                startedAt: now,
                finishedAt: now,
            };
            this.#emit({ type: "turn.started", turn: cTurn }, threadScope(thread));
            this.#emit({ type: "turn.completed", turn: cTurn }, threadScope(thread));
        }
        const curThread =
            this.#patchThread(thread.id, {
                compactionSummary: summaryText,
                compactedUpToSeq: seq,
                updatedAt: now,
            }) ?? thread;
        this.#emitItem(
            curThread,
            compactObj({
                kind: "system_notice",
                id: noticeId,
                seq,
                level: "info",
                text: summaryText,
                turnId: compactTurnId,
            }),
            now,
        );
        return {
            threadId: thread.id,
            noticeId,
            summary: summaryText,
            compactedUpToSeq: seq,
            driverCompacted,
            ...(prepared ? { usedPreparedCompaction: true } : {}),
        };
    }

    // ---- Send, Queue, Abort, Terminate, Rollback ----

    #dispatchTurn(
        thread: C.ThreadRecord,
        turn: C.TurnRecord,
        epoch: number,
        attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
        suppressUserItem = false,
        inboundChannelContext?: TurnInboundChannelContext,
        handoffBootstrap?: TurnHandoffBootstrap,
    ): void {
        this.#markDriverTurnScheduled(thread.id);
        if (inboundChannelContext)
            this.#turnInboundChannelContext.set(turn.id, inboundChannelContext);
        this.#emit({ type: "turn.started", turn }, threadScope(thread));
        if (!suppressUserItem)
            this.#emitItem(
                thread,
                compactObj({
                    kind: "user_message",
                    id: `user:${turn.id}`,
                    turnId: turn.id,
                    text: turn.inputText,
                    attachments,
                }),
                turn.startedAt,
            );
        void this.effects
            .enqueue("driver", thread.id, () =>
                this.#executeTurn(
                    thread.id,
                    turn.id,
                    turn.inputText,
                    turn.mode,
                    epoch,
                    attachments,
                    handoffBootstrap,
                ),
            )
            .catch(() => undefined);
    }
    async #handleThreadSend(
        cmd: Extract<C.HarnessCommand, { type: "thread.send" }>,
        isAutoWakeup: boolean,
        suppressUserItem = false,
        inboundChannelContext?: TurnInboundChannelContext,
        preConsumedHandoff?: TurnHandoffBootstrap,
    ): Promise<C.JsonValue> {
        if (cmd.idempotencyKey) {
            const cached = this.store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) return cached;
        }
        let thread = this.#requireThread(cmd.threadId);
        if (thread.lifecycle !== "alive")
            fail(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        if (!isAutoWakeup) this.#autoWakeupCounts.delete(thread.id);
        const mode: C.InteractMode = cmd.mode ?? "followUp";
        const ovObj = compactObj({
            executionMode: cmd.executionMode,
            driverInstanceId: cmd.driverInstanceId,
            model: cmd.model,
            reasoningEffort: cmd.reasoningEffort,
            approvalProfile: cmd.approvalProfile,
        });
        const overrides: QueuedTurnOverrides | undefined = Object.keys(ovObj).length
            ? ovObj
            : undefined;
        const drvCfg = this.#resolveDriverConfig(
            overrides?.driverInstanceId ?? thread.driverInstanceId,
        );
        const driver = this.registry.require(drvCfg.driver);
        const ret = (res: C.JsonValue): C.JsonValue => {
            if (cmd.idempotencyKey) this.store.setIdempotentResult(cmd.idempotencyKey, res);
            return res;
        };
        if (
            this.#activeTurnControllers.has(thread.id) &&
            mode === "steer" &&
            driver.capabilities.steer &&
            driver.steer &&
            (await driver.steer(thread.id, cmd.message))
        ) {
            const steerTurnId = thread.lastTurnId ?? randomUUID();
            if (!suppressUserItem)
                this.#emitItem(
                    thread,
                    compactObj({
                        kind: "user_message",
                        id: `user:${randomUUID()}`,
                        turnId: steerTurnId,
                        text: cmd.message,
                        attachments: cmd.attachments,
                    }),
                );
            return ret({
                threadId: thread.id,
                turnId: steerTurnId,
                acceptedMode: "steer",
                status: "running",
            });
        }
        const stillBusy =
            this.#busyThreads.has(thread.id) ||
            this.#activeTurnControllers.has(thread.id) ||
            (this.#pendingDriverTurns.get(thread.id) ?? 0) > 0;
        const now = new Date().toISOString();
        const turnId = randomUUID();
        if (stillBusy && mode !== "interrupt") {
            const queuedTurn = compactObj({
                id: turnId,
                threadId: thread.id,
                state: "queued",
                inputText: cmd.message,
                mode,
                startedAt: now,
                reasoningEffort: overrides?.reasoningEffort ?? thread.reasoningEffort,
                approvalProfile: overrides?.approvalProfile ?? thread.approvalProfile,
            }) as C.TurnRecord;
            const queue = this.#queuedTurnsByThread.get(thread.id) ?? [];
            queue.push(
                compactObj({
                    turn: queuedTurn,
                    abortEpoch: this.#getAbortEpoch(thread.id),
                    overrides,
                    attachments: cmd.attachments,
                    suppressUserItem: suppressUserItem ? true : undefined,
                    inboundChannelContext,
                    handoffBootstrap: preConsumedHandoff,
                }) as QueuedTurnEntry,
            );
            this.#queuedTurnsByThread.set(thread.id, queue);
            this.#emit({ type: "turn.queued", turn: queuedTurn }, threadScope(thread));
            return ret({ threadId: thread.id, turnId, acceptedMode: mode, status: "queued" });
        }
        if (stillBusy && mode === "interrupt") {
            await this.#handleThreadAbort(thread.id);
            await this.effects.drain("driver", thread.id);
            const refreshed = this.store.getThread(thread.id);
            if (!refreshed || refreshed.lifecycle !== "alive")
                fail("thread.terminated", `Thread "${thread.path}" is no longer active.`);
            thread = refreshed;
        }
        if (overrides) thread = this.#applyThreadSendOverrides(thread, overrides);
        let handoffBootstrap = preConsumedHandoff;
        if (!handoffBootstrap) {
            const effDrvCfg = this.#resolveDriverConfig(thread.driverInstanceId);
            const consumed = this.#consumePendingHandoff(thread, effDrvCfg, thread.model);
            thread = consumed.thread;
            handoffBootstrap = consumed.bootstrap;
        }
        const turn = compactObj({
            id: turnId,
            threadId: thread.id,
            state: "queued",
            inputText: cmd.message,
            mode,
            startedAt: now,
            reasoningEffort: thread.reasoningEffort,
            approvalProfile: thread.approvalProfile,
        }) as C.TurnRecord;
        this.#dispatchTurn(
            thread,
            turn,
            this.#getAbortEpoch(thread.id),
            cmd.attachments,
            suppressUserItem,
            inboundChannelContext,
            handoffBootstrap,
        );
        return ret({ threadId: thread.id, turnId, acceptedMode: mode, status: "queued" });
    }
    async #handleThreadAbort(threadId: string): Promise<C.JsonValue> {
        const th = this.#requireThread(threadId);
        this.#bumpAbortEpoch(threadId);
        const queue = this.#queuedTurnsByThread.get(threadId);
        if (queue?.length) {
            this.#queuedTurnsByThread.delete(threadId);
            for (const e of queue)
                this.#emit(
                    { type: "turn.dequeued", threadId, turnId: e.turn.id, reason: "cancelled" },
                    threadScope(th),
                );
        }
        this.#activeTurnControllers.get(threadId)?.abort();
        await this.registry
            .get(th.driverKind)
            ?.abort?.(threadId)
            .catch(() => undefined);
        return { threadId, aborted: true };
    }
    async #handleThreadTerminate(threadId: string, reason?: string): Promise<C.JsonValue> {
        const th = this.#requireThread(threadId);
        const desc = this.#collectDescendantsDeepestFirst(th).filter(
            (c) => c.lifecycle !== "terminated",
        );
        for (const t of [...desc, th]) {
            await this.#cleanupThreadResources(t);
            this.#emit(
                compactObj({
                    type: "thread.terminated" as const,
                    threadId: t.id,
                    path: t.path,
                    reason,
                }),
                threadScope(t),
            );
        }
        return {
            threadId,
            terminated: true,
            ...(desc.length ? { terminatedDescendantIds: desc.map((d) => d.id) } : {}),
        };
    }
    async #handleThreadRollback(
        threadId: string,
        turnId: string,
        restoreFiles?: boolean,
    ): Promise<C.JsonValue> {
        const th = this.#requireThread(threadId);
        const drvCfg = this.#resolveDriverConfig(th.driverInstanceId);
        const drv = this.registry.require(drvCfg.driver);
        if (restoreFiles === undefined) assertCapabilities(drv, ["rollbackConversation"]);
        const isolated = await this.isCheckpointRestoreIsolated(th);
        if (restoreFiles === true && !isolated)
            fail(
                "vcs.rollback_not_isolated",
                "File restore requires an isolated worktree. Use conversation-only rewind instead.",
            );
        await this.#drainActiveForMutation(threadId);
        await this.effects.drain("vcs", threadId);
        const targetTurn = this.store.getTurn(turnId);
        if (!targetTurn || targetTurn.threadId !== threadId)
            fail("turn.not_found", `Turn "${turnId}" not found on thread "${threadId}".`);
        const isSoftRewind = restoreFiles === false || !drv.capabilities.rollbackConversation;
        if (
            !isSoftRewind &&
            drv.rollbackConversation &&
            !(await drv.rollbackConversation(drvCfg, th, turnId)) &&
            restoreFiles === undefined
        )
            throw new DriverCapabilityError(drv.kind, ["rollbackConversation"]);
        const loc = await this.resolveInstanceLocality(th.target.instance);
        const workPath = th.target.worktree?.path ?? th.target.path;
        let vcsRestored = false;
        if (
            restoreFiles !== false &&
            isolated &&
            targetTurn.checkpointRef &&
            workPath &&
            loc.isLocalHost
        ) {
            if (th.target.worktree)
                await this.vcs.restoreMissingWorktree(th.target.path, th.target.worktree);
            vcsRestored = await this.vcs.restoreCheckpoint(workPath, targetTurn.checkpointRef);
        }
        const { removedTurnIds, removedItemIds } = this.store.computeRollbackDelta(
            threadId,
            turnId,
        );
        this.#emit(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: turnId,
                removedTurnIds,
                removedItemIds,
                restoredFiles: vcsRestored,
            },
            threadScope(th),
        );
        this.approvals.clearThreadSessionApprovals(threadId);
        this.#bgCompaction.invalidate(threadId);
        this.#clearTimer(`idle-compact:${threadId}`);
        const refreshed = this.store.getThread(threadId);
        if (refreshed) {
            if (isSoftRewind) {
                const remaining = this.store.listItems(threadId);
                if (remaining.length) this.#setPendingHandoff(refreshed, "manual", remaining);
                else
                    this.#patchThread(refreshed, {
                        externalSessionId: undefined,
                        promptCacheExpiresAt: undefined,
                        pendingHandoff: undefined,
                    });
            } else this.#emitThread(refreshed);
        }
        if (workPath) this.#emitDiff(th, await this.getThreadDiff(threadId).catch(() => []));
        this.#emitItem(th, {
            kind: "system_notice",
            id: `notice:rollback:${randomUUID()}`,
            turnId,
            level: "info",
            text: `Rolled back thread to turn ${turnId}${vcsRestored ? " (VCS checkpoint restored)" : isSoftRewind ? " (conversation-only rewind)" : ""}.`,
        });
        return { threadId, turnId, vcsRestored, removedTurnIds, removedItemIds };
    }
    async #handleThreadEditAndResend(
        cmd: Extract<C.HarnessCommand, { type: "thread.edit_and_resend" }>,
    ): Promise<C.JsonValue> {
        const th = this.#requireThread(cmd.threadId);
        const turns = this.store.listTurns(cmd.threadId);
        const idx = turns.findIndex((t) => t.id === cmd.turnId);
        if (idx === -1)
            fail("turn.not_found", `Turn "${cmd.turnId}" not found on thread "${cmd.threadId}".`);
        if (idx === 0) {
            if (cmd.restoreFiles === true && !(await this.isCheckpointRestoreIsolated(th)))
                fail(
                    "vcs.rollback_not_isolated",
                    "File restore requires an isolated worktree. Use conversation-only rewind instead.",
                );
            await this.#handleThreadClear(cmd.threadId);
        } else {
            await this.#handleThreadRollback(
                cmd.threadId,
                turns[idx - 1]!.id,
                cmd.restoreFiles ?? false,
            );
        }
        return await this.#handleThreadSend(
            compactObj({
                type: "thread.send" as const,
                threadId: cmd.threadId,
                message: cmd.message,
                attachments: cmd.attachments,
                mode: "followUp" as const,
            }),
            false,
        );
    }

    // ---- Turn Execution Pipeline ----

    #getAbortEpoch = (id: string): number => this.#abortEpochs.get(id) ?? 0;
    #bumpAbortEpoch = (id: string): number => {
        const n = this.#getAbortEpoch(id) + 1;
        this.#abortEpochs.set(id, n);
        return n;
    };
    #markDriverTurnScheduled(id: string): void {
        this.#busyThreads.add(id);
        this.#pendingDriverTurns.set(id, (this.#pendingDriverTurns.get(id) ?? 0) + 1);
    }
    #markDriverTurnFinished(id: string): number {
        const n = Math.max(0, (this.#pendingDriverTurns.get(id) ?? 1) - 1);
        if (n === 0) this.#pendingDriverTurns.delete(id);
        else this.#pendingDriverTurns.set(id, n);
        return n;
    }
    #applyThreadSendOverrides(thread: C.ThreadRecord, ov: QueuedTurnOverrides): C.ThreadRecord {
        const nextDrv = this.#resolveDriverConfig(ov.driverInstanceId ?? thread.driverInstanceId);
        const switchedKind = nextDrv.driver !== thread.driverKind;
        const switchedInst = nextDrv.id !== thread.driverInstanceId;
        const items = switchedInst ? this.store.listItems(thread.id) : [];
        const basePatch: Partial<C.ThreadRecord> = {
            driverInstanceId: nextDrv.id,
            driverKind: nextDrv.driver,
            model: ov.model ?? (switchedKind ? nextDrv.model : thread.model),
            executionMode: ov.executionMode ?? thread.executionMode,
            reasoningEffort: ov.reasoningEffort ?? thread.reasoningEffort,
            approvalProfile: ov.approvalProfile ?? thread.approvalProfile,
        };
        if (switchedInst && items.length) {
            return this.#setPendingHandoff(thread, "driver_switch", items, basePatch);
        }
        return this.#patchThread(thread, {
            ...basePatch,
            ...(switchedKind
                ? { externalSessionId: undefined, promptCacheExpiresAt: undefined }
                : {}),
        })!;
    }
    #resolveModelContextWindow(thread: C.ThreadRecord): number | undefined {
        if (thread.contextWindow !== undefined) return thread.contextWindow;
        const models = this.providerStatus.getStatus(thread.driverInstanceId)?.models;
        return models?.length
            ? (
                  (thread.model ? models.find((m) => m.id === thread.model) : undefined) ??
                  models.find((m) => m.isDefault) ??
                  models[0]
              )?.contextWindow
            : undefined;
    }
    async #resolveRemoteInstances(
        execMode: C.ExecutionMode,
        loc: ResolvedInstanceLocality,
        primaryInstance: string,
        rawInstance: string,
        allowedInst?: readonly string[],
    ): Promise<string[] | undefined> {
        if (execMode === "devshell-disabled") return undefined;
        const snap = await this.#fetchControlInstances(false);
        if (!snap.controlConnected || !snap.entries.length) return undefined;
        const allowedSet = allowedInst
            ? new Set(allowedInst.map((s) => s.trim()).filter(Boolean))
            : undefined;
        const primaryNames = new Set([
            primaryInstance,
            rawInstance.trim(),
            ...(loc.isLocalHost ? ["local"] : []),
        ]);
        const remotes = [
            ...new Set(
                snap.entries
                    .filter(
                        (e) =>
                            e.name.trim() &&
                            e.ready &&
                            !primaryNames.has(e.name.trim()) &&
                            !(loc.isLocalHost && e.kind === "local") &&
                            (!allowedSet || allowedSet.has(e.name.trim())),
                    )
                    .map((e) => e.name.trim()),
            ),
        ];
        return remotes.length ? remotes : undefined;
    }
    #emitUsageUpdated(
        threadId: string,
        scope: EventScope,
        usage?: {
            inputTokens?: number;
            outputTokens?: number;
            cachedTokens?: number;
            promptCacheExpiresAt?: string;
        },
        contextWindow?: number,
    ): void {
        this.#emit(
            compactObj({
                type: "thread.usage_updated" as const,
                threadId,
                latestInputTokens: usage?.inputTokens,
                latestOutputTokens: usage?.outputTokens,
                latestCachedTokens: usage?.cachedTokens,
                promptCacheExpiresAt: usage?.promptCacheExpiresAt,
                contextWindow,
            }),
            scope,
        );
    }
    #projectDriverEvent(st: TurnStreamState, ev: DriverTurnEvent): void {
        const { thread, turnId, drvCfg, scope } = st;
        const threadId = thread.id;
        const now = new Date().toISOString();
        switch (ev.type) {
            case "startup_phase":
                return;
            case "available_commands": {
                const next = [...ev.commands];
                if (
                    JSON.stringify(
                        this.#threadAvailableCommands.get(threadId) ??
                            this.store.getThreadAvailableCommands(threadId),
                    ) !== JSON.stringify(next)
                ) {
                    this.#threadAvailableCommands.set(threadId, next);
                    this.#emit(
                        { type: "thread.commands_updated", threadId, commands: next },
                        scope,
                    );
                }
                return;
            }
            case "thinking_delta":
            case "assistant_delta":
                for (const prevId of st.streamingIds) {
                    if (prevId === ev.itemId) continue;
                    this.#emit(
                        {
                            type: "item.delta",
                            threadId,
                            turnId,
                            itemId: prevId,
                            field: "status",
                            streaming: false,
                        },
                        scope,
                    );
                    st.streamingIds.delete(prevId);
                }
                st.streamingIds.add(ev.itemId);
                if (!st.created.has(ev.itemId)) {
                    st.created.add(ev.itemId);
                    this.#emitItem(
                        thread,
                        {
                            kind: ev.type === "thinking_delta" ? "thinking" : "assistant_message",
                            id: ev.itemId,
                            turnId,
                            text: ev.delta,
                            streaming: true,
                        },
                        now,
                    );
                } else
                    this.#emit(
                        {
                            type: "item.delta",
                            threadId,
                            turnId,
                            itemId: ev.itemId,
                            field: "text",
                            delta: ev.delta,
                            streaming: true,
                        },
                        scope,
                    );
                return;
            case "tool_start": {
                for (const prevId of st.streamingIds) {
                    this.#emit(
                        {
                            type: "item.delta",
                            threadId,
                            turnId,
                            itemId: prevId,
                            field: "status",
                            streaming: false,
                        },
                        scope,
                    );
                }
                st.streamingIds.clear();
                const itemId = `tool:${turnId}:${ev.callId}`;
                st.toolItemIds.set(ev.callId, itemId);
                st.created.add(itemId);
                this.#emitItem(
                    thread,
                    {
                        kind: "tool_call",
                        id: itemId,
                        turnId,
                        callId: ev.callId,
                        toolName: ev.toolName,
                        source: ev.source,
                        input: ev.input,
                        status: "running",
                    },
                    now,
                );
                return;
            }
            case "tool_progress": {
                if (!st.toolItemIds.has(ev.callId) || !ev.chunk) return;
                let e = st.progBufs.get(ev.callId);
                if (!e) st.progBufs.set(ev.callId, (e = { chunk: ev.chunk }));
                else e.chunk += ev.chunk;
                if (!e.timer) {
                    const cid = ev.callId;
                    e.timer = setTimeout(() => st.flushToolProg(cid), TOOL_PROGRESS_THROTTLE_MS);
                    e.timer.unref?.();
                }
                return;
            }
            case "tool_end": {
                st.flushToolProg(ev.callId);
                const itemId = st.toolItemIds.get(ev.callId);
                if (!itemId) return;
                const prior = st.streamedToolOut.get(ev.callId) ?? "";
                st.streamedToolOut.delete(ev.callId);
                let delta = ev.output;
                let replace = false;
                if (delta !== undefined && prior) {
                    if (delta === prior) delta = undefined;
                    else if (delta.startsWith(prior))
                        delta = delta.slice(prior.length) || undefined;
                    else replace = true;
                }
                this.#emit(
                    compactObj({
                        type: "item.delta" as const,
                        threadId,
                        turnId,
                        itemId,
                        field: ev.error ? ("error" as const) : ("output" as const),
                        status: ev.error ? ("failed" as const) : ("completed" as const),
                        delta,
                        replace: replace ? (true as const) : undefined,
                        error: ev.error,
                        durationMs: ev.durationMs,
                    }),
                    scope,
                );
                return;
            }
            case "external_session": {
                const latest = this.store.getThread(threadId);
                if (latest && latest.externalSessionId !== ev.externalSessionId)
                    this.#emitThread({
                        ...latest,
                        externalSessionId: ev.externalSessionId,
                        updatedAt: now,
                    });
                return;
            }
            case "token_usage": {
                const latest = this.store.getThread(threadId) ?? thread;
                const contextWindow =
                    ("contextWindow" in ev && typeof ev.contextWindow === "number"
                        ? ev.contextWindow
                        : undefined) ?? this.#resolveModelContextWindow(latest);
                st.lastStepUsage = compactObj({
                    inputTokens: ev.inputTokens,
                    outputTokens: ev.outputTokens,
                    cachedTokens: ev.cachedTokens,
                    promptCacheExpiresAt: ev.promptCacheExpiresAt,
                    contextWindow,
                });
                this.#emitUsageUpdated(threadId, scope, ev, contextWindow);
                return;
            }
            case "notice":
                this.#emitItem(
                    thread,
                    {
                        kind: "system_notice",
                        id: `notice:${randomUUID()}`,
                        turnId,
                        level: ev.level,
                        text: ev.text,
                    },
                    now,
                );
                return;
            case "rate_limit_update":
                st.pendingMeta.push(
                    this.usageQuota
                        .recordPassiveUpdate(drvCfg, ev.limits)
                        .then((r) =>
                            r.changed
                                ? this.providerStatus.applyUsageLimits(
                                      drvCfg,
                                      r.limits,
                                      r.quotaSummary,
                                  )
                                : undefined,
                        )
                        .catch(() => undefined),
                );
                return;
            case "driver_metadata_discovered": {
                const latest = this.store.getThread(threadId) ?? thread;
                if (ev.contextWindow !== undefined && latest.contextWindow !== ev.contextWindow)
                    this.#emitUsageUpdated(threadId, scope, undefined, ev.contextWindow);
                st.pendingMeta.push(
                    this.providerStatus
                        .mergeDiscoveredMetadata(
                            drvCfg.id,
                            compactObj({
                                models: ev.models,
                                modes: ev.modes,
                                commands: ev.commands,
                                contextWindow: ev.contextWindow,
                                activeModelId: latest.model,
                            }),
                        )
                        .then(() => undefined)
                        .catch(() => undefined),
                );
                return;
            }
            case "compaction_applied": {
                const latest = this.store.getThread(threadId);
                if (latest)
                    this.#emitThread(
                        compactObj({
                            ...latest,
                            compactionSummary: ev.summary,
                            updatedAt: now,
                            compactedUpToSeq: ev.compactedUpToSeq ?? latest.compactedUpToSeq,
                        }) as C.ThreadRecord,
                    );
                return;
            }
            case "plan_updated":
                this.#emit(
                    {
                        type: "thread.plan_updated",
                        threadId,
                        steps: ev.steps.map((s) => ({ ...s })),
                    },
                    scope,
                );
                return;
            case "thread_title_updated": {
                if (!this.store.getGlobalSettings().autoTitleEnabled) return;
                const title =
                    ev.title
                        .split(/\r?\n/u)
                        .map((l) => l.trim())
                        .find(Boolean)
                        ?.replace(/\s+/gu, " ")
                        .slice(0, 80)
                        .trim() ?? "";
                if (!title) return;
                const latest = this.store.getThread(threadId);
                if (
                    !latest ||
                    (!isDefaultThreadTitle(latest) && !this.#autoTitledThreads.has(threadId))
                )
                    return;
                if (latest.title !== title) this.#patchThread(latest, { title });
                this.#autoTitledThreads.add(threadId);
                st.nativeTitleUpdated = true;
                return;
            }
        }
    }
    async #maybeSendChannelFallback(
        threadId: string,
        turnId: string,
        assistantText?: string,
    ): Promise<void> {
        const ctx = this.#turnInboundChannelContext.get(turnId);
        if (ctx?.replyMode !== "fallback") return;
        const sent = this.#turnOutboundSends.get(turnId);
        if (sent?.has(`${ctx.channelId}:${ctx.chatId ?? ""}`) || sent?.has(ctx.channelId)) return;
        const binding = this.store.getChannelBinding(ctx.bindingId);
        if (binding && !binding.outboundEnabled) return;
        const lastAsst = [...this.store.listItems(threadId)]
            .reverse()
            .find((i) => i.kind === "assistant_message" && i.turnId === turnId && i.text.trim());
        const text =
            assistantText?.trim() ||
            (lastAsst?.kind === "assistant_message" ? lastAsst.text.trim() : "");
        if (text)
            await this.channels
                .sendOutboundMessage(ctx.channelId, ctx.chatId ?? binding?.targetChatId, text)
                .catch(() => undefined);
    }
    #schedulePostTurnVcs(
        thread: C.ThreadRecord,
        turnId: string,
        workPath: string,
        isLocalHost: boolean,
    ): void {
        void this.effects
            .enqueue("vcs", thread.id, async () => {
                let checkpointRef: string | undefined;
                let diff: C.DiffFileRecord[];
                if (isLocalHost) {
                    checkpointRef = await this.vcs.captureCheckpoint(workPath, thread.id, turnId);
                    if (checkpointRef)
                        this.#emit(
                            {
                                type: "checkpoint.recorded",
                                threadId: thread.id,
                                turnId,
                                checkpointRef,
                            },
                            threadScope(thread),
                        );
                    diff = await this.vcs.getWorkingDiff(workPath);
                } else diff = await this.getThreadDiff(thread.id).catch(() => []);
                this.#emitDiff(thread, diff);
                if (diff.length) {
                    this.#emitItem(
                        thread,
                        compactObj({
                            kind: "diff_summary",
                            id: `diff:${turnId}`,
                            turnId,
                            files: diff.map(({ path, additions, deletions }) => ({
                                path,
                                additions,
                                deletions,
                            })),
                            checkpointRef,
                        }),
                    );
                }
            })
            .catch(() => undefined);
    }
    #maybeWakeParent(
        threadId: string,
        parentId: string | undefined,
        childPath: string,
        epoch: number,
        kind: "completed" | "failed",
        summary: string,
    ): void {
        if (
            parentId &&
            this.#getAbortEpoch(threadId) === epoch &&
            this.store.getThread(threadId)?.lifecycle === "alive"
        ) {
            this.#scheduleParentWakeup(parentId, childPath, kind, summary);
        }
    }
    async #executeTurn(
        threadId: string,
        turnId: string,
        inputText: string,
        mode: C.InteractMode,
        epoch: number,
        attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
        handoffBootstrap?: TurnHandoffBootstrap,
    ): Promise<void> {
        if (this.#getAbortEpoch(threadId) !== epoch)
            return this.#drainNextQueuedTurnOrIdle(
                threadId,
                epoch,
                this.#markDriverTurnFinished(threadId),
            );
        const thread = this.store.getThread(threadId);
        if (!thread || thread.lifecycle !== "alive") {
            if (this.#markDriverTurnFinished(threadId) === 0) this.#busyThreads.delete(threadId);
            return;
        }
        const project = this.store.getProject(thread.projectId);
        const drvCfg = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.require(drvCfg.driver);
        const scope = threadScope(thread);
        const ac = new AbortController();
        this.#activeTurnControllers.set(threadId, ac);
        this.#activeTurnIds.set(threadId, turnId);
        this.#bgCompaction.invalidate(threadId);
        this.#clearTimer(`idle-compact:${threadId}`);
        this.#clearTimer(`limit-resume:${threadId}`);
        this.#keepAwake.acquire(turnId);
        let controlSession: ControlBridgeSession | undefined;
        let issuedToken: string | undefined;
        let flushAllProgress: (() => void) | undefined;
        try {
            const gs = this.store.getGlobalSettings();
            const policy = this.getEffectivePermissionPolicy(thread);
            const execMode = policy.boundary.executionMode;
            const attachedEnvs = project?.attachedEnvironments;
            if (execMode === "devshell-strict" && !driver.capabilities.disableBuiltinTools)
                throw new DriverCapabilityError(driver.kind, ["disableBuiltinTools"]);
            this.#emit({ type: "turn.state_changed", threadId, turnId, state: "starting" }, scope);
            const loc = await this.resolveInstanceLocality(thread.target.instance);
            const workPath = thread.target.worktree?.path ?? thread.target.path;
            const primaryInstance = loc.resolvedName;
            let allowedInst = policy.boundary.allowedInstances;
            if (loc.isLocalHost && allowedInst && !allowedInst.includes(primaryInstance)) {
                const ti = thread.target.instance.trim() || "local";
                if (allowedInst.includes(ti) || allowedInst.includes("local"))
                    allowedInst = [
                        primaryInstance,
                        ...allowedInst.filter((n) => n !== ti && n !== "local"),
                    ];
            }
            const availableRemoteInstances = await this.#resolveRemoteInstances(
                execMode,
                loc,
                primaryInstance,
                thread.target.instance,
                allowedInst,
            );
            let toolSurface: BridgeToolSurface | undefined;
            if (execMode !== "devshell-disabled" && this.#controlClient?.isConnected()) {
                try {
                    controlSession = await this.#controlClient.openWorkspaceSession(
                        compactObj({
                            instance: primaryInstance,
                            workspace: workPath,
                            signal: ac.signal,
                            allowedInstances: allowedInst,
                            attachedEnvironments: attachedEnvs,
                        }),
                    );
                    toolSurface = new BridgeToolSurface(
                        compactObj({
                            client: this.#controlClient,
                            session: controlSession,
                            executionMode: execMode,
                            excludeLocalBuiltins:
                                loc.isLocalHost &&
                                execMode === "local-hybrid" &&
                                driver.kind !== "native",
                            allowedInstances: allowedInst,
                            attachedEnvironments: attachedEnvs,
                        }),
                    );
                    this.#activeToolSurfaces.set(threadId, toolSurface);
                } catch (err) {
                    if (!isControlOfflineError(err)) controlSession = undefined;
                }
            }
            const grant = this.#buildScopeGrant(
                thread,
                policy,
                compactObj({
                    driverKind: driver.kind,
                    primaryInstance,
                    isLocalHost: loc.isLocalHost,
                    allowedInstances: allowedInst,
                    toolSurface,
                }),
            );
            const issued = this.bridge.issueScope(grant);
            issuedToken = issued.token;
            this.#threadToolSurfaceStats.set(threadId, this.bridge.getToolSurfaceStats(grant));
            const mcpBridge: DriverMcpInjection | undefined =
                execMode === "devshell-disabled" && driver.kind !== "native"
                    ? undefined
                    : driver.capabilities.mcpInjection && this.#bridgeEndpointUrl
                      ? {
                            endpointUrl: this.#bridgeEndpointUrl,
                            bearerToken: issued.token,
                            serverName: "devshell-harness",
                            exposureMode: grant.exposureMode!,
                        }
                      : undefined;
            const rawHist = this.store.listItems(threadId);
            const cut = thread.compactedUpToSeq ?? 0;
            const isMetaNotice = (i: C.StepItem): boolean =>
                i.kind === "system_notice" &&
                (i.id.startsWith("notice:compact:") || i.id.startsWith("notice:handoff:"));
            const latestHandoffItem =
                driver.kind === "native" && !handoffBootstrap
                    ? [...rawHist]
                          .reverse()
                          .find(
                              (i): i is C.SystemNoticeStepItem =>
                                  i.kind === "system_notice" &&
                                  (i.handoff !== undefined || i.id.startsWith("notice:handoff:")),
                          )
                    : undefined;
            let history: C.StepItem[];
            if (handoffBootstrap) {
                history = [
                    {
                        kind: "system_notice" as const,
                        id: `handoff-ctx:${thread.id}:${handoffBootstrap.sourceSeq}`,
                        threadId: thread.id,
                        seq: handoffBootstrap.sourceSeq,
                        level: "info" as const,
                        text: `[Context Handoff]\n${handoffBootstrap.packet.trim()}`,
                        createdAt: thread.updatedAt,
                    },
                    ...rawHist.filter(
                        (i) => i.seq > handoffBootstrap.sourceSeq && !isMetaNotice(i),
                    ),
                ];
            } else if (latestHandoffItem && latestHandoffItem.seq > cut) {
                history = [
                    {
                        kind: "system_notice" as const,
                        id: `handoff-ctx:${thread.id}:${latestHandoffItem.seq}`,
                        threadId: thread.id,
                        seq: latestHandoffItem.seq,
                        level: "info" as const,
                        text: `[Context Handoff]\n${latestHandoffItem.text.trim()}`,
                        createdAt: latestHandoffItem.createdAt,
                    },
                    ...rawHist.filter((i) => i.seq > latestHandoffItem.seq && !isMetaNotice(i)),
                ];
            } else if (cut > 0) {
                history = [
                    ...(thread.compactionSummary
                        ? [
                              {
                                  kind: "system_notice" as const,
                                  id: `compacted:${thread.id}:${cut}`,
                                  threadId: thread.id,
                                  seq: cut,
                                  level: "info" as const,
                                  text: `[Compacted Conversation Summary]\n${thread.compactionSummary}`,
                                  createdAt: thread.updatedAt,
                              },
                          ]
                        : []),
                    ...rawHist.filter((i) => i.seq > cut && !isMetaNotice(i)),
                ];
            } else {
                history = rawHist;
            }
            this.#emit({ type: "turn.state_changed", threadId, turnId, state: "running" }, scope);
            const st: TurnStreamState = {
                thread,
                turnId,
                drvCfg,
                scope,
                created: new Set(),
                toolItemIds: new Map(),
                streamedToolOut: new Map(),
                progBufs: new Map(),
                streamingIds: new Set(),
                pendingMeta: [],
                flushToolProg: (callId: string) => {
                    const e = st.progBufs.get(callId);
                    if (!e) return;
                    if (e.timer) clearTimeout(e.timer);
                    st.progBufs.delete(callId);
                    const itemId = st.toolItemIds.get(callId);
                    if (!e.chunk || !itemId) return;
                    st.streamedToolOut.set(
                        callId,
                        `${st.streamedToolOut.get(callId) ?? ""}${e.chunk}`,
                    );
                    this.#emit(
                        {
                            type: "item.delta",
                            threadId,
                            turnId,
                            itemId,
                            field: "output",
                            delta: e.chunk,
                        },
                        scope,
                    );
                },
            };
            flushAllProgress = () => {
                for (const id of [...st.progBufs.keys()]) st.flushToolProg(id);
            };
            const latestThread = this.store.getThread(threadId) ?? thread;
            let effectiveInput = inputText;
            if (latestThread.restartNote?.trim()) {
                effectiveInput = `${latestThread.restartNote.trim()}\n\n${effectiveInput}`;
            }
            if (driver.kind === "native") {
                const roots = loc.isLocalHost
                    ? [...new Set([workPath, latestThread.target.path].filter(Boolean))]
                    : [];
                effectiveInput = (
                    await this.skillScanner.expandSkillsForPrompt(effectiveInput, roots)
                ).expandedPrompt;
            } else if (handoffBootstrap?.packet.trim()) {
                effectiveInput = `[Context Handoff]\n${handoffBootstrap.packet.trim()}\n\n---\n\n${effectiveInput}`;
            } else if (!latestThread.externalSessionId && latestThread.compactionSummary?.trim()) {
                effectiveInput = `[Prior Conversation Context]\n${latestThread.compactionSummary.trim()}\n\n---\n\n${effectiveInput}`;
            }
            const botSystemPrompt =
                latestThread.botPersona?.enabled !== false
                    ? latestThread.botPersona?.systemPrompt?.trim() || undefined
                    : undefined;
            const boundChannelSummary = this.#buildBoundChannelSummary(threadId);
            const botCtx =
                botSystemPrompt || boundChannelSummary
                    ? buildDevShellContextBlock(
                          compactObj({
                              executionMode: "devshell-disabled" as const,
                              target: latestThread.target,
                              botSystemPrompt,
                              boundChannelSummary,
                          }),
                      )
                    : undefined;
            const projectInstructions =
                [project?.instructions?.trim(), botCtx?.trim()].filter(Boolean).join("\n\n") ||
                undefined;
            const turnContext = compactObj({
                thread: latestThread,
                turnId,
                inputText: effectiveInput,
                mode,
                approvalProfile: policy.approvalProfile,
                capabilityBoundary: policy.boundary,
                toolDiscoveryMode: gs.toolDiscoveryMode,
                strictKeepWebSearch: gs.strictKeepWebSearch,
                enableProgrammaticToolCalling: gs.enableProgrammaticToolCalling === true,
                refreshPromptCacheTtlOnRead: gs.promptCacheRefreshOnRead,
                history,
                memorySnippets: [
                    ...this.store.searchMemories({
                        scope: "project",
                        projectId: thread.projectId,
                        limit: 10,
                    }),
                    ...this.store.searchMemories({ scope: "global", limit: 5 }),
                ],
                toolExecutor: this.bridge.createDirectToolExecutor(grant),
                requestApproval: (req: {
                    source: C.ApprovalSource;
                    toolName: string;
                    summary: string;
                    input?: C.JsonValue;
                }) =>
                    this.approvals.requestApproval({
                        threadId,
                        threadPath: latestThread.path,
                        turnId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        signal: ac.signal,
                    }),
                requestUserInput: (req: DriverUserInputRequest) =>
                    this.questions.requestUserInput({
                        threadId,
                        turnId,
                        request: req,
                        signal: ac.signal,
                    }),
                emit: (ev: DriverTurnEvent) => this.#projectDriverEvent(st, ev),
                signal: ac.signal,
                reasoningEffort: latestThread.reasoningEffort,
                attachedEnvironments: attachedEnvs,
                availableRemoteInstances,
                attachments: normalizeAttachments(attachments),
                projectInstructions,
                globalPrompt: gs.globalPrompt,
                driverPromptConfig: drvCfg.promptConfig,
                mcpBridge,
            }) as DriverTurnContext;
            const result = await driver.runTurn(drvCfg, turnContext);
            flushAllProgress?.();
            if (st.pendingMeta.length) await Promise.allSettled(st.pendingMeta);
            for (const itemId of st.streamingIds)
                this.#emit(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "status",
                        streaming: false,
                    },
                    scope,
                );
            if (result.externalSessionId) {
                const cur = this.store.getThread(threadId);
                if (cur && cur.externalSessionId !== result.externalSessionId)
                    this.#emitThread({
                        ...cur,
                        externalSessionId: result.externalSessionId,
                        updatedAt: new Date().toISOString(),
                    });
            }
            const finalState: C.RunState =
                ac.signal.aborted || result.status === "aborted"
                    ? "aborted"
                    : result.status === "completed"
                      ? "completed"
                      : "failed";
            this.#emitTurnDone(
                scope,
                threadId,
                turnId,
                inputText,
                mode,
                finalState,
                compactObj({ error: result.error, tokenUsage: result.tokenUsage }),
            );
            if (finalState === "completed") {
                if (this.store.getThread(threadId)?.restartNote)
                    this.#patchThread(threadId, { restartNote: undefined });
                await this.#maybeSendChannelFallback(threadId, turnId, result.assistantText);
            } else if (
                finalState === "failed" &&
                driver.kind !== "native" &&
                result.error &&
                CONTEXT_OVERFLOW_RE.test(result.error)
            ) {
                this.#recoverExternalContextOverflow(threadId, turnId);
            }
            if (result.rateLimitResetAt)
                this.#recordUsageLimitReset(threadId, result.rateLimitResetAt);
            const curUsage = this.store.getThread(threadId) ?? latestThread;
            const finalUsage = st.lastStepUsage ?? result.tokenUsage;
            const cw = st.lastStepUsage?.contextWindow ?? this.#resolveModelContextWindow(curUsage);
            if (
                finalUsage &&
                (st.lastStepUsage || (cw !== undefined && curUsage.contextWindow !== cw))
            ) {
                this.#emitUsageUpdated(threadId, scope, finalUsage, cw);
            }
            if (finalState === "completed") {
                if (workPath)
                    this.#schedulePostTurnVcs(latestThread, turnId, workPath, loc.isLocalHost);
                this.#schedulePostTurnLifecycle(threadId, cw, st.nativeTitleUpdated);
            }
            if (finalState === "completed" || finalState === "failed") {
                this.#maybeWakeParent(
                    threadId,
                    latestThread.parentThreadId,
                    latestThread.path,
                    epoch,
                    finalState,
                    finalState === "completed"
                        ? result.assistantText?.slice(0, MAX_WAKEUP_SUMMARY_CHARS) ||
                              "Child turn completed."
                        : `Child failed: ${result.error ?? "unknown error"}`,
                );
            }
        } catch (error) {
            const wasAborted = ac.signal.aborted;
            const message = formatErrorMessage(error);
            this.#emitTurnDone(
                scope,
                threadId,
                turnId,
                inputText,
                mode,
                wasAborted ? "aborted" : "failed",
                wasAborted ? {} : { error: message },
            );
            if (!wasAborted && driver.kind !== "native" && CONTEXT_OVERFLOW_RE.test(message)) {
                this.#recoverExternalContextOverflow(threadId, turnId);
            }
            if (!wasAborted) {
                const latest = this.store.getThread(threadId);
                this.#maybeWakeParent(
                    threadId,
                    latest?.parentThreadId,
                    latest?.path ?? thread.path,
                    epoch,
                    "failed",
                    `Child failed: ${message}`,
                );
            }
        } finally {
            this.#keepAwake.release(turnId);
            flushAllProgress?.();
            if (!ac.signal.aborted) ac.abort();
            if (this.#activeTurnControllers.get(threadId) === ac)
                this.#activeTurnControllers.delete(threadId);
            if (this.#activeTurnIds.get(threadId) === turnId) this.#activeTurnIds.delete(threadId);
            this.#activeToolSurfaces.delete(threadId);
            this.#turnInboundChannelContext.delete(turnId);
            this.#turnOutboundSends.delete(turnId);
            if (issuedToken) this.bridge.revokeScope(issuedToken);
            if (controlSession) await controlSession.close().catch(() => undefined);
            this.#drainNextQueuedTurnOrIdle(
                threadId,
                epoch,
                this.#markDriverTurnFinished(threadId),
            );
        }
    }
    #recoverExternalContextOverflow(threadId: string, turnId: string): void {
        const cur = this.store.getThread(threadId);
        if (!cur) return;
        this.#setPendingHandoff(cur, "overflow", this.store.listItems(threadId));
        this.#emitItem(cur, {
            kind: "system_notice",
            id: `notice:overflow:${randomUUID()}`,
            turnId,
            level: "warning",
            text: "Context window overflow detected; external session reset with Portable Handoff. Send or retry your prompt to continue.",
        });
    }
    #recordUsageLimitReset(threadId: string, resetAt: string): void {
        const updated = this.#patchThread(threadId, { usageLimitResetAt: resetAt });
        const delayMs =
            updated?.usageLimitAutoResume && updated.lifecycle === "alive"
                ? Date.parse(resetAt) - Date.now()
                : NaN;
        if (!Number.isFinite(delayMs) || delayMs <= 0 || delayMs > MAX_LIMIT_AUTO_RESUME_MS) return;
        this.#setTimer(`limit-resume:${threadId}`, delayMs + 1_000, () => {
            const latest = this.store.getThread(threadId);
            if (latest?.lifecycle === "alive" && latest.usageLimitAutoResume)
                void this.#handleThreadSend(
                    {
                        type: "thread.send",
                        threadId,
                        message: "[Auto-Resume] Rate limit window has reset. Please continue.",
                        mode: "followUp",
                    },
                    true,
                    true,
                ).catch(() => undefined);
        });
    }
    #hasPendingThreadWork = (threadId: string): boolean =>
        this.#activeTurnControllers.has(threadId) ||
        (this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0 ||
        this.store.listPendingApprovals(threadId).length > 0 ||
        this.store.listPendingQuestions(threadId).length > 0 ||
        this.store
            .listChildThreads(threadId)
            .some((c) => c.lifecycle === "alive" && ACTIVE_CHECKOUT_STATES.has(c.runState));
    #schedulePostTurnLifecycle(
        threadId: string,
        contextWindow?: number,
        nativeTitleUpdated?: boolean,
    ): void {
        const cur = this.store.getThread(threadId);
        if (cur?.lifecycle !== "alive") return;
        const gs = this.store.getGlobalSettings();
        const turns = this.store.listTurns(threadId);
        const enqueueWakeup = (key: string, fn: () => Promise<void>) =>
            void this.effects.enqueue("wakeup", `${key}:${threadId}`, fn).catch(() => undefined);
        const idleDelay = computeIdleCompactionDelayMs(
            cur,
            turns,
            gs,
            this.#hasPendingThreadWork(threadId),
            Date.now(),
        );
        if (idleDelay !== undefined) {
            this.#setTimer(`idle-compact:${threadId}`, idleDelay, () => {
                const latest = this.store.getThread(threadId);
                if (
                    latest &&
                    computeIdleCompactionDelayMs(
                        latest,
                        this.store.listTurns(threadId),
                        this.store.getGlobalSettings(),
                        this.#hasPendingThreadWork(threadId) || this.#busyThreads.has(threadId),
                        Date.now(),
                    ) !== undefined
                )
                    void this.#handleThreadCompact(threadId, true).catch(() => undefined);
            });
        }
        if (
            this.#bgCompaction.shouldPrepare(cur, gs, contextWindow) &&
            !this.#bgCompaction.hasValid(cur)
        ) {
            const items = this.store.listItems(threadId);
            const sourceSeq = items.at(-1)?.seq ?? 0;
            if (sourceSeq > (cur.compactedUpToSeq ?? 0))
                enqueueWakeup("bg-compact", async () => {
                    const latest = this.store.getThread(threadId);
                    const summary =
                        latest?.lifecycle === "alive"
                            ? this.#buildHandoff(latest, items, {
                                  priorSummary: latest.compactionSummary,
                              })
                            : "";
                    if (latest && summary)
                        this.#bgCompaction.set(threadId, {
                            sourceSeq,
                            driverInstanceId: latest.driverInstanceId,
                            ...compactObj({ model: latest.model }),
                            summary,
                            compactedUpToSeq: sourceSeq,
                            createdAt: new Date().toISOString(),
                        });
                });
        }
        if (
            gs.autoTitleEnabled &&
            !nativeTitleUpdated &&
            turns.length === 1 &&
            isDefaultThreadTitle(cur)
        )
            enqueueWakeup("title", async () => {
                const latest = this.store.getThread(threadId);
                if (latest && isDefaultThreadTitle(latest))
                    await this.#handleRegenerateTitle(threadId);
            });
        if (gs.suggestedNextPromptEnabled !== false && !cur.isSideChat)
            enqueueWakeup("suggest", async () => {
                const latest = this.store.getThread(threadId);
                if (latest?.lifecycle !== "alive" || this.#busyThreads.has(threadId)) return;
                const recent = this.store
                    .listItems(threadId)
                    .filter(
                        (i): i is C.UserMessageStepItem | C.AssistantMessageStepItem =>
                            i.kind === "assistant_message" || i.kind === "user_message",
                    )
                    .slice(-4)
                    .map((i) => i.text)
                    .join("\n");
                if (!recent.trim()) return;
                const suggestion = await this.#generateTextForThread(latest, "next_prompt", recent);
                const fresh = this.store.getThread(threadId);
                if (fresh && suggestion && fresh.suggestedPrompt !== suggestion)
                    this.#patchThread(fresh, { suggestedPrompt: suggestion });
            });
    }
    #drainNextQueuedTurnOrIdle(
        threadId: string,
        _finishedEpoch: number,
        remaining = this.#pendingDriverTurns.get(threadId) ?? 0,
    ): void {
        if (remaining > 0) return;
        const thread = this.store.getThread(threadId);
        const queue = this.#queuedTurnsByThread.get(threadId);
        if (!thread || thread.lifecycle !== "alive" || !queue?.length) {
            this.#busyThreads.delete(threadId);
            return;
        }
        const curEpoch = this.#getAbortEpoch(threadId);
        let next: QueuedTurnEntry | undefined;
        while (queue.length) {
            const c = queue.shift()!;
            if (c.abortEpoch === curEpoch) {
                next = c;
                break;
            }
        }
        if (!queue.length) this.#queuedTurnsByThread.delete(threadId);
        if (!next) {
            this.#busyThreads.delete(threadId);
            return;
        }
        const scope = threadScope(thread);
        try {
            let updated = next.overrides
                ? this.#applyThreadSendOverrides(thread, next.overrides)
                : thread;
            let handoffBootstrap = next.handoffBootstrap;
            if (!handoffBootstrap) {
                const consumed = this.#consumePendingHandoff(
                    updated,
                    this.#resolveDriverConfig(updated.driverInstanceId),
                    updated.model,
                );
                updated = consumed.thread;
                handoffBootstrap = consumed.bootstrap;
            }
            const startedTurn = compactObj({
                ...next.turn,
                state: "queued",
                startedAt: new Date().toISOString(),
                reasoningEffort: updated.reasoningEffort,
                approvalProfile: updated.approvalProfile,
            }) as C.TurnRecord;
            this.#dispatchTurn(
                updated,
                startedTurn,
                next.abortEpoch,
                next.attachments,
                next.suppressUserItem,
                next.inboundChannelContext,
                handoffBootstrap,
            );
        } catch (err) {
            this.#emit({ type: "turn.started", turn: { ...next.turn, state: "queued" } }, scope);
            this.#emitTurnDone(
                scope,
                threadId,
                next.turn.id,
                next.turn.inputText,
                next.turn.mode,
                "failed",
                { error: formatErrorMessage(err) },
            );
            if (this.#queuedTurnsByThread.get(threadId)?.length)
                this.#drainNextQueuedTurnOrIdle(
                    threadId,
                    curEpoch,
                    this.#pendingDriverTurns.get(threadId) ?? 0,
                );
            else if ((this.#pendingDriverTurns.get(threadId) ?? 0) === 0)
                this.#busyThreads.delete(threadId);
        }
    }

    // ---- Reactive Wakeup & Bridge Callbacks ----

    #scheduleParentWakeup(
        parentId: string,
        childPath: string,
        eventKind: "completed" | "failed" | "message",
        summary: string,
        preConsumedHandoff?: TurnHandoffBootstrap,
    ): void {
        const parent = this.store.getThread(parentId);
        if (!parent || parent.lifecycle !== "alive") return;
        this.#emitItem(parent, {
            kind: "agent_event",
            id: `agent-event:${randomUUID()}`,
            turnId: parent.lastTurnId ?? "wakeup",
            targetPath: childPath,
            eventKind,
            summary,
        });
        const maxW =
            this.getEffectivePermissionPolicy(parent).boundary.maxAutoWakeups ??
            this.#maxAutoWakeups;
        const count = this.#autoWakeupCounts.get(parentId) ?? 0;
        if (count >= maxW) {
            this.#emitItem(parent, {
                kind: "system_notice",
                id: `notice:wakeup-limit:${randomUUID()}`,
                level: "warning",
                text: `Auto-wakeup limit (${maxW}) reached for ${parent.path}; manual intervention required.`,
            });
            return;
        }
        this.#autoWakeupCounts.set(parentId, count + 1);
        const msg = `[Reactive Wakeup from ${childPath} (${eventKind})]\n${summary}`;
        void this.effects
            .enqueue("wakeup", parentId, async () => {
                const cur = this.store.getThread(parentId);
                if (!cur || cur.lifecycle !== "alive") return;
                const mode: C.InteractMode =
                    this.#activeTurnControllers.has(parentId) &&
                    this.registry.get(cur.driverKind)?.capabilities.steer
                        ? "steer"
                        : "followUp";
                await this.#handleThreadSend(
                    { type: "thread.send", threadId: parentId, message: msg, mode },
                    true,
                    true,
                    undefined,
                    preConsumedHandoff,
                );
            })
            .catch(() => undefined);
    }
    #pickBestDriver(
        candidates: readonly C.DriverInstanceConfig[],
    ): C.DriverInstanceConfig | undefined {
        const nonMock = candidates.filter((c) => !isMockDriver(c));
        const byId = new Map(this.providerStatus.getStatuses().map((e) => [e.config.id, e]));
        return (
            nonMock.find((c) => byId.get(c.id)?.available && byId.get(c.id)?.status === "ready") ??
            nonMock.find((c) => byId.get(c.id)?.available) ??
            candidates.find((c) => byId.get(c.id)?.available) ??
            candidates[0]
        );
    }
    async #bridgeSpawnAgent(
        scope: BridgeScopeGrant,
        input: C.AgentSpawnInput,
    ): Promise<C.AgentSpawnResult> {
        const parent = this.#requireThread(scope.threadId);
        const parentPolicy = this.getEffectivePermissionPolicy(parent);
        if (!parentPolicy.boundary.canSpawn || parentPolicy.boundary.maxDepth <= 0)
            fail("agent.spawn_forbidden", "Agent spawning is disabled or maxDepth reached.");
        let resolvedDrv: C.DriverInstanceConfig;
        if (input.driverInstanceId) {
            resolvedDrv = this.#resolveDriverConfig(input.driverInstanceId);
            if (input.driver && resolvedDrv.driver !== input.driver)
                fail(
                    "driver.mismatch",
                    `Driver instance "${resolvedDrv.id}" uses driver "${resolvedDrv.driver}", not "${input.driver}".`,
                );
        } else if (input.driver) {
            const picked = this.#pickBestDriver(
                orderDriverConfigs(this.store.listDriverConfigs()).filter(
                    (c) => c.driver === input.driver && c.enabled,
                ),
            );
            if (!picked)
                fail(
                    "driver.unavailable",
                    `No enabled "${input.driver}" driver instance is configured. Call agent_inspect(view="drivers") to inspect available drivers.`,
                );
            resolvedDrv = picked;
        } else {
            resolvedDrv = this.#resolveDriverConfig(parent.driverInstanceId);
        }
        const drvStatus = this.providerStatus
            .getStatuses()
            .find((e) => e.config.id === resolvedDrv.id);
        if (
            !this.registry.get(resolvedDrv.driver) ||
            (drvStatus?.checkedAt !== undefined && !drvStatus.available)
        )
            fail(
                "driver.unavailable",
                `Driver instance "${resolvedDrv.id}" (${resolvedDrv.driver}) is unavailable${drvStatus?.detail ? `: ${drvStatus.detail}` : ""}. Call agent_inspect(view="drivers") to inspect available drivers.`,
            );
        if (
            parentPolicy.boundary.allowedDrivers &&
            !parentPolicy.boundary.allowedDrivers.includes(resolvedDrv.driver)
        )
            fail(
                "agent.driver_forbidden",
                `Driver "${resolvedDrv.driver}" is not permitted by parent capability boundary.`,
            );
        const childPolicy = attenuatePermissionPolicy(parentPolicy, {
            ...compactObj({ approvalProfile: input.approvalProfile }),
            boundary: compactObj({ executionMode: input.executionMode }),
        });
        const created = (await this.#handleThreadCreate(
            compactObj({
                type: "thread.create" as const,
                projectId: scope.projectId,
                parentThreadId: scope.threadId,
                name: input.name,
                title: input.name,
                origin: "agent" as const,
                driverInstanceId: resolvedDrv.id,
                executionMode: childPolicy.boundary.executionMode,
                approvalProfile: childPolicy.approvalProfile,
                capabilityBoundary: childPolicy.boundary,
                model: input.model,
                worktree: input.worktree,
                reasoningEffort: input.reasoningEffort,
            }),
        )) as { threadId: string; path: string };
        try {
            const child = this.#requireThread(created.threadId);
            if (input.fork) {
                const now = new Date().toISOString();
                for (const pItem of this.store.listItems(scope.threadId).slice(-20)) {
                    if (pItem.kind === "user_message" || pItem.kind === "assistant_message")
                        this.#emitItem(child, { ...pItem, id: `fork:${randomUUID()}` }, now);
                }
            }
            const caller = this.store.getThread(scope.threadId);
            if (caller)
                this.#emitItem(caller, {
                    kind: "agent_event",
                    id: `agent-spawn:${randomUUID()}`,
                    turnId: caller.lastTurnId ?? "spawn",
                    targetPath: child.path,
                    eventKind: "spawned",
                    summary: `Spawned ${child.path} (${child.driverKind})`,
                });
            await this.#handleThreadSend(
                { type: "thread.send", threadId: child.id, message: input.task, mode: "followUp" },
                true,
            );
            return {
                agent: child.path,
                threadId: child.id,
                self: scope.selfPath,
                status: "starting",
                driver: child.driverKind,
            };
        } catch (err) {
            await this.#handleThreadDelete(created.threadId).catch(() => undefined);
            throw err;
        }
    }
    async #bridgeInteractAgent(
        scope: BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentInteractInput,
    ): Promise<C.AgentInteractResult> {
        const mode: C.InteractMode = input.mode ?? "followUp";
        const latest = this.store.getThread(target.id) ?? target;
        const isActive =
            this.#busyThreads.has(latest.id) ||
            this.#activeTurnControllers.has(latest.id) ||
            (this.#pendingDriverTurns.get(latest.id) ?? 0) > 0 ||
            ACTIVE_CHECKOUT_STATES.has(latest.runState);
        let preConsumedHandoff: TurnHandoffBootstrap | undefined;
        let handoffApplied = false;
        if (!isActive) {
            const consumed = this.#consumePendingHandoff(
                latest,
                this.#resolveDriverConfig(latest.driverInstanceId),
                latest.model,
            );
            preConsumedHandoff = consumed.bootstrap;
            handoffApplied = Boolean(preConsumedHandoff);
        }
        if (scope.parentThreadId && latest.id === scope.parentThreadId) {
            this.#scheduleParentWakeup(
                latest.id,
                scope.selfPath,
                "message",
                input.message,
                preConsumedHandoff,
            );
            return compactObj({
                agent: latest.path,
                threadId: latest.id,
                acceptedMode: mode,
                status: (this.store.getThread(latest.id) ?? latest).runState,
                handoffApplied: handoffApplied ? true : undefined,
            }) as C.AgentInteractResult;
        }
        const res = (await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: latest.id,
                message: `[Message from ${scope.selfPath}]\n${input.message}`,
                mode,
            },
            true,
            false,
            undefined,
            preConsumedHandoff,
        )) as { turnId?: string; acceptedMode: C.InteractMode; status: C.RunState };
        return compactObj({
            agent: latest.path,
            threadId: latest.id,
            acceptedMode: res.acceptedMode,
            status: res.status,
            turnId: res.turnId,
            handoffApplied: handoffApplied ? true : undefined,
        }) as C.AgentInteractResult;
    }
    async #bridgeManageAgent(
        _scope: BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentManageInput,
    ): Promise<C.AgentManageResult> {
        if (input.action === "interrupt") await this.#handleThreadAbort(target.id);
        else await this.#handleThreadTerminate(target.id, input.reason);
        const r = this.store.getThread(target.id) ?? target;
        return {
            agent: r.path,
            threadId: r.id,
            action: input.action,
            lifecycle: r.lifecycle,
            runState: r.runState,
        };
    }
    #bridgeUpsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): C.MemoryRecord {
        if (input.id) {
            const ex = this.store.getMemory(input.id);
            if (
                ex &&
                ex.scope !== "global" &&
                !(ex.scope === "project"
                    ? ex.projectId === scope.projectId
                    : ex.threadId === scope.threadId)
            )
                fail("memory.forbidden", "Memory not found.");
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
    #bridgeDeleteMemory(
        scope: BridgeScopeGrant,
        memoryId: string,
    ): { readonly memoryId: string; readonly deleted: boolean } {
        const ex = this.store.getMemory(memoryId);
        if (
            !ex ||
            (ex.scope !== "global" &&
                !(ex.scope === "project"
                    ? ex.projectId === scope.projectId
                    : ex.threadId === scope.threadId))
        ) {
            fail("memory.forbidden", "Memory not found.");
        }
        this.#emit(
            { type: "memory.deleted", memoryId: ex.id },
            { projectId: ex.projectId, threadId: ex.threadId },
        );
        return { memoryId: ex.id, deleted: true };
    }
    #bridgePostBoard(scope: BridgeScopeGrant, title: string, content: string): C.BoardPostRecord {
        const post: C.BoardPostRecord = {
            id: randomUUID(),
            sid: scope.sid,
            authorPath: scope.selfPath,
            title,
            content,
            createdAt: new Date().toISOString(),
        };
        this.#emit(
            { type: "board.posted", post },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
        return post;
    }

    // ---- Triggers & Channel Bindings ----

    #emitTriggersUpdated = (threadId: string) =>
        this.#emit(
            { type: "triggers.updated", threadId, triggers: this.store.listTriggers({ threadId }) },
            maybeScope(this.store.getThread(threadId), threadId),
        );
    #emitBindingsUpdated = (threadId: string) =>
        this.#emit(
            {
                type: "channel_bindings.updated",
                threadId,
                bindings: this.store.listChannelBindings({ threadId }),
            },
            maybeScope(this.store.getThread(threadId), threadId),
        );
    #upsertTriggerRecord(
        input: BridgeTriggerUpsertInput & { readonly threadId: string },
    ): BridgeTriggerUpsertResult {
        const thread = this.#requireThread(input.threadId);
        const ex = input.id ? this.store.getTrigger(input.id) : undefined;
        const hasCb = input.matchers.some((m) => m.kind === "callback");
        const existingCb = input.matchers.find(
            (m): m is Extract<C.EventMatcher, { kind: "callback" }> =>
                m.kind === "callback" && Boolean(m.callbackId.trim()),
        );
        const callbackId =
            input.callbackId?.trim() ||
            existingCb?.callbackId.trim() ||
            ex?.callbackId ||
            (hasCb ? `cb_${randomBytes(12).toString("hex")}` : undefined);
        const rawSec =
            input.callbackSecret !== undefined
                ? input.callbackSecret.trim() || undefined
                : ex?.callbackSecret;
        const callbackSecret =
            rawSec ?? (hasCb ? randomBytes(18).toString("base64url") : undefined);
        const matchers: C.EventMatcher[] = input.matchers.map((m) =>
            m.kind === "callback" && callbackId
                ? { kind: "callback", callbackId: m.callbackId.trim() || callbackId }
                : m,
        );
        const enabled = input.enabled ?? ex?.enabled ?? true;
        const record: C.TriggerRecord = compactObj({
            ...upsertStamp(ex, input.id),
            threadId: thread.id,
            label: input.label.trim(),
            enabled,
            once: input.once ?? ex?.once ?? false,
            match: input.match ?? ex?.match ?? "any",
            matchers,
            deliveryMode: input.deliveryMode ?? ex?.deliveryMode ?? "followUp",
            contextMode: input.contextMode ?? ex?.contextMode ?? "shared",
            triggerCount: ex?.triggerCount ?? 0,
            prompt: input.prompt ?? ex?.prompt,
            callbackId,
            callbackSecret,
            nextFireAt: enabled ? computeTriggerInitialNextFireAt(matchers, Date.now()) : undefined,
            lastTriggeredAt: ex?.lastTriggeredAt,
            lastError: ex?.lastError,
        });
        this.store.upsertTrigger(record);
        this.#emitTriggersUpdated(thread.id);
        this.eventKernel.syncTriggers();
        return compactObj({
            trigger: record,
            callbackId,
            callbackSecret,
            callbackPath: callbackId
                ? `/api/callbacks/${encodeURIComponent(callbackId)}`
                : undefined,
        }) as BridgeTriggerUpsertResult;
    }
    #handleTriggerDelete(triggerId: string): C.JsonValue {
        const ex = this.store.getTrigger(triggerId);
        const deleted = this.store.deleteTrigger(triggerId);
        if (ex) this.#emitTriggersUpdated(ex.threadId);
        this.eventKernel.syncTriggers();
        return { triggerId, deleted };
    }
    #handleChannelBindingUpsert(
        cmd: Extract<C.HarnessCommand, { type: "channel_binding.upsert" }>,
    ): C.JsonValue {
        const thread = this.#requireThread(cmd.threadId);
        const ex = cmd.id ? this.store.getChannelBinding(cmd.id) : undefined;
        const record: C.SessionChannelBinding = compactObj({
            ...upsertStamp(ex, cmd.id),
            threadId: thread.id,
            channelId: cmd.channelId.trim(),
            inboundEnabled: cmd.inboundEnabled ?? ex?.inboundEnabled ?? true,
            outboundEnabled: cmd.outboundEnabled ?? ex?.outboundEnabled ?? true,
            replyMode: cmd.replyMode ?? ex?.replyMode ?? "fallback",
            label: cmd.label ?? ex?.label,
            targetChatId:
                cmd.targetChatId !== undefined
                    ? cmd.targetChatId.trim() || undefined
                    : ex?.targetChatId,
            allowedChatIds: cmd.allowedChatIds
                ? [...cmd.allowedChatIds]
                : ex?.allowedChatIds
                  ? [...ex.allowedChatIds]
                  : undefined,
        });
        this.store.upsertChannelBinding(record);
        this.#emitBindingsUpdated(thread.id);
        return { bindingId: record.id, binding: record } as unknown as C.JsonValue;
    }
    #bridgeListBoundChannels(scope: BridgeScopeGrant): readonly BridgeBoundChannelInfo[] {
        const statuses = new Map(this.channels.listStatuses().map((s) => [s.id, s]));
        return this.store.listChannelBindings({ threadId: scope.threadId }).map((binding) => {
            const bot = this.store.getBotConfig(binding.channelId);
            const st = statuses.get(binding.channelId);
            return {
                binding,
                channelName: bot?.name ?? st?.name ?? binding.channelId,
                channelKind: bot?.kind ?? st?.kind ?? "custom",
                connected: st?.connected ?? false,
            };
        });
    }
    async #bridgeSendChannelMessage(
        scope: BridgeScopeGrant,
        input: C.ChannelSendInput & { readonly isReply?: boolean },
    ): Promise<C.ChannelSendResult> {
        const activeTurnId = this.#activeTurnIds.get(scope.threadId);
        const inboundCtx = activeTurnId
            ? this.#turnInboundChannelContext.get(activeTurnId)
            : undefined;
        const resolved = resolveAuthorizedChannelSend(
            this.store,
            scope.threadId,
            input,
            inboundCtx,
        );
        if (!resolved.ok) {
            return compactObj({
                ok: false,
                channelId: resolved.channelId,
                bindingId: resolved.bindingId,
                detail: resolved.detail,
            }) as C.ChannelSendResult;
        }
        const { binding, chatId } = resolved;
        const result = await this.channels.sendOutboundMessage(
            binding.channelId,
            chatId,
            input.text,
            input.parseMode,
        );
        if (result.ok && activeTurnId) {
            let set = this.#turnOutboundSends.get(activeTurnId);
            if (!set) this.#turnOutboundSends.set(activeTurnId, (set = new Set()));
            set.add(binding.channelId);
            set.add(`${binding.channelId}:${result.targetChatId ?? chatId ?? ""}`);
        }
        return { ...result, bindingId: binding.id };
    }
    async #handleInboundChannelMessage(
        input: InboundChannelMessageInput,
    ): Promise<InboundChannelMessageRouteResult> {
        const candidates = this.store
            .listChannelBindings({ channelId: input.channelId })
            .filter((b) => {
                if (!b.inboundEnabled || this.store.getThread(b.threadId)?.lifecycle !== "alive")
                    return false;
                if (b.allowedChatIds?.length)
                    return Boolean(
                        input.chatId &&
                        (b.allowedChatIds.includes(input.chatId) ||
                            b.targetChatId === input.chatId),
                    );
                return (
                    !b.targetChatId?.trim() ||
                    Boolean(input.chatId && b.targetChatId.trim() === input.chatId)
                );
            });
        if (!candidates.length) return { handled: false };
        const matched =
            candidates.find(
                (b) =>
                    input.chatId !== undefined &&
                    (b.targetChatId === input.chatId || b.allowedChatIds?.includes(input.chatId)),
            ) ?? candidates[0]!;
        this.eventKernel.publishChannelEvent(
            compactObj({
                channelId: input.channelId,
                bindingId: matched.id,
                threadId: matched.threadId,
                text: input.text,
                chatId: input.chatId,
                from: input.sender,
                payload: input.rawPayload,
            }),
        );
        const label =
            matched.label ?? this.store.getBotConfig(input.channelId)?.name ?? input.channelId;
        const tag = [
            label,
            ...(input.chatId ? [`chat=${input.chatId}`] : []),
            ...(input.sender && input.sender !== input.chatId ? [`from=${input.sender}`] : []),
        ].join(" | ");
        const result = await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: matched.threadId,
                message: `[Channel: ${tag}]\n${input.text}`,
                mode: input.mode ?? "followUp",
            },
            false,
            false,
            compactObj({
                channelId: input.channelId,
                bindingId: matched.id,
                replyMode: matched.replyMode,
                chatId: input.chatId,
            }),
        );
        return { handled: true, threadId: matched.threadId, bindingId: matched.id, result };
    }
    async #deliverTriggerEvent(
        trigger: C.TriggerRecord,
        matches: readonly C.HarnessEventMatch[],
    ): Promise<void> {
        const thread = this.store.getThread(trigger.threadId);
        if (!thread || thread.lifecycle !== "alive") return;
        const msg = [
            `[Async Trigger Fired: ${trigger.label} (id=${trigger.id})]`,
            ...(trigger.prompt?.trim() ? [`Instruction: ${trigger.prompt.trim()}`] : []),
            "Matched events:",
            ...matches.map(
                (m) =>
                    `- [${m.kind}] ${m.summary}${m.payload !== undefined ? `\n  payload: ${JSON.stringify(m.payload).slice(0, 1000)}` : ""}`,
            ),
        ].join("\n");
        if (trigger.contextMode === "isolated") {
            const created = (await this.#handleThreadCreate(
                compactObj({
                    type: "thread.create" as const,
                    projectId: thread.projectId,
                    parentThreadId: thread.id,
                    name: `trigger-${trigger.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`,
                    title: `[Trigger] ${trigger.label}`,
                    origin: "schedule" as const,
                    driverInstanceId: thread.driverInstanceId,
                    executionMode: thread.executionMode,
                    model: thread.model,
                    approvalProfile: thread.approvalProfile,
                    reasoningEffort: thread.reasoningEffort,
                }),
            )) as { threadId: string };
            await this.#handleThreadSend(
                { type: "thread.send", threadId: created.threadId, message: msg, mode: "followUp" },
                true,
            );
            return;
        }
        await this.#handleThreadSend(
            { type: "thread.send", threadId: thread.id, message: msg, mode: trigger.deliveryMode },
            true,
        );
    }
    async getThreadActivity(
        threadId: string,
        ports: readonly C.ListeningPortEntry[] = [],
        hasTerminal = false,
    ): Promise<C.ThreadActivitySnapshot> {
        const thread = this.store.getThread(threadId);
        if (!thread) fail("thread.not_found", `Thread "${threadId}" not found.`);
        const items = this.store.listItems(threadId);
        const turns = this.store.listTurns(threadId);
        const extracted = extractThreadActivityFromItems(items, {
            turns,
            threadRunState: thread.runState,
        });
        const bgMap = new Map<string, C.ThreadBackgroundItem>();
        const liveWaits = this.eventKernel.listThreadWaits(threadId);
        const hasLiveWaits = liveWaits.length > 0;
        for (const b of extracted.backgroundTasks) {
            if (hasLiveWaits && b.kind === "wait" && b.detail === "event_wait") continue;
            bgMap.set(b.id, b);
        }
        for (const w of liveWaits) bgMap.set(w.id, w);

        // Include live DevShell running tasks when Control bridge is connected (non-blocking 2.5s timeout).
        if (this.#controlClient?.isConnected() && thread.executionMode !== "devshell-disabled") {
            const devTasks = await this.#listRunningDevShellTasks(thread);
            for (const t of devTasks) bgMap.set(t.id, t);
        }
        if (this.#activeExecThreads.has(threadId)) {
            bgMap.set(`exec:${threadId}`, {
                id: `exec:${threadId}`,
                kind: "task",
                status: "running",
                label: "Terminal command",
                detail: "exec",
            });
        }
        if (hasTerminal) {
            bgMap.set(`terminal:${threadId}`, {
                id: `terminal:${threadId}`,
                kind: "terminal",
                status: "running",
                label: "Interactive terminal",
                detail: "pty",
            });
        }
        return {
            subagents: extracted.subagents,
            backgroundTasks: [...bgMap.values()],
            ports,
            totalToolCalls: extracted.totalToolCalls,
        };
    }
    async #listRunningDevShellTasks(thread: C.ThreadRecord): Promise<C.ThreadBackgroundItem[]> {
        try {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 2_500);
            timer.unref?.();
            try {
                const active = this.#activeToolSurfaces.get(thread.id);
                const call = active
                    ? () =>
                          active.callTool({
                              toolName: "ds_task_manage",
                              input: { command: "list", state: "running" },
                              signal: ac.signal,
                          })
                    : () =>
                          this.#withRemoteSession(
                              thread.target.instance.trim() || "local",
                              thread.target.worktree?.path ?? thread.target.path,
                              (s) =>
                                  s.callTool({
                                      toolName: "ds_task_manage",
                                      input: { command: "list", state: "running" },
                                      signal: ac.signal,
                                  }),
                              ac.signal,
                          );
                const res = await call();
                const structured = isRecord(res.structured) ? res.structured : undefined;
                const rawTasks = Array.isArray(structured?.tasks) ? structured.tasks : [];
                const out: C.ThreadBackgroundItem[] = [];
                for (const raw of rawTasks) {
                    if (!isRecord(raw)) continue;
                    const id = typeof raw.id === "string" ? raw.id.trim() : "";
                    if (!id) continue;
                    const cmd =
                        typeof raw.command === "string" && raw.command.trim()
                            ? raw.command.trim()
                            : id;
                    out.push({
                        id,
                        kind: "task",
                        status: "running",
                        label: cmd.length > 56 ? `${cmd.slice(0, 55)}…` : cmd,
                        detail: raw.pty === true ? "pty" : "devshell",
                        ...(typeof raw.createdAtMs === "number"
                            ? { startedAt: new Date(raw.createdAtMs).toISOString() }
                            : {}),
                    });
                }
                return out;
            } finally {
                clearTimeout(timer);
            }
        } catch {
            return [];
        }
    }
    async #inspectTaskForThread(params: {
        readonly threadId: string;
        readonly taskId: string;
        readonly instance?: string;
        readonly signal: AbortSignal;
    }): Promise<TaskInspectObservation | undefined> {
        const input: C.JsonValue = compactObj({ task: params.taskId, instance: params.instance });
        const callWithFallback = async (
            call: (
                toolName: string,
            ) => Promise<{ text: string; structured?: C.JsonValue; isError?: boolean }>,
            canPipe: boolean,
        ) => {
            const res = await call("ds_task_inspect");
            return parseTaskInspectToolResult(
                res.isError && /\bpipe|not a pty|task_input\b/iu.test(res.text) && canPipe
                    ? await call("ds_task_input")
                    : res,
            );
        };
        const active = this.#activeToolSurfaces.get(params.threadId);
        if (active)
            return await callWithFallback(
                (t) => active.callTool({ toolName: t, input, signal: params.signal }),
                active.tools.some((t) => t.name === "ds_task_input"),
            );
        if (!this.#controlClient?.isConnected()) return undefined;
        const thread = this.store.getThread(params.threadId);
        return thread
            ? await this.#withRemoteSession(
                  params.instance?.trim() || thread.target.instance.trim() || "local",
                  thread.target.worktree?.path ?? thread.target.path,
                  (s) =>
                      callWithFallback(
                          (t) => s.callTool({ toolName: t, input, signal: params.signal }),
                          true,
                      ),
                  params.signal,
              ).catch(() => undefined)
            : undefined;
    }
    #resolveAgentThreadForKernel(callerId: string, ref: string): C.ThreadRecord | undefined {
        const caller = this.store.getThread(callerId);
        if (!caller) return undefined;
        try {
            const resolved = resolveAgentReference(ref, caller.path);
            return parseAgentPath(resolved).sid === caller.sid
                ? this.store.resolveActiveThreadByPath(resolved)
                : undefined;
        } catch {
            return undefined;
        }
    }
    #buildBoundChannelSummary(threadId: string): string | undefined {
        const bindings = this.store.listChannelBindings({ threadId });
        return bindings.length
            ? bindings
                  .map((b) => {
                      const bot = this.store.getBotConfig(b.channelId);
                      return `- ${b.label ?? bot?.name ?? b.channelId} (${bot?.kind ?? "channel"}, bindingId=${b.id}, channelId=${b.channelId}${b.targetChatId ? ` chat=${b.targetChatId}` : ""}; inbound=${b.inboundEnabled ? "on" : "off"}, outbound=${b.outboundEnabled ? "on" : "off"}, replyMode=${b.replyMode})`;
                  })
                  .join("\n")
            : undefined;
    }
    #upsertMemoryRecord(input: {
        id?: string;
        scope: C.MemoryRecord["scope"];
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags?: readonly string[];
        sourceThreadPath?: string;
    }): C.MemoryRecord {
        const ex =
            (input.id ? this.store.getMemory(input.id) : undefined) ??
            this.store.findMemoryByKey(input.scope, input.key, input.projectId, input.threadId);
        const memory: C.MemoryRecord = compactObj({
            ...upsertStamp(ex, input.id),
            scope: input.scope,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags ? [...input.tags] : (ex?.tags ?? []),
            projectId: input.projectId,
            threadId: input.threadId,
            sourceThreadPath: input.sourceThreadPath ?? ex?.sourceThreadPath,
        });
        this.#emit(
            { type: "memory.upserted", memory },
            { projectId: memory.projectId, threadId: memory.threadId },
        );
        return memory;
    }
    #resolveDriverConfig(driverInstanceId?: string): C.DriverInstanceConfig {
        if (driverInstanceId) {
            const explicit =
                this.store.getDriverConfig(driverInstanceId) ??
                fail("driver.not_found", `Driver instance "${driverInstanceId}" not found.`);
            if (!explicit.enabled)
                fail("driver.disabled", `Driver instance "${explicit.id}" is disabled.`);
            return explicit;
        }
        const enabled = orderDriverConfigs(this.store.listDriverConfigs()).filter((c) => c.enabled);
        if (!enabled.length)
            fail("driver.none_configured", "No enabled driver instances configured.");
        return this.#pickBestDriver(enabled)!;
    }
}
