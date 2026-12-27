import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";

import type * as BS from "@portable-devshell/harness-bridge-devshell";
import * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import type { ScopedMcpBridge } from "../bridge/ScopedMcpBridge.js";
import type { ChannelManager } from "../channels/ChannelManager.js";
import type { EventKernel } from "../kernel/EventKernel.js";
import type { KeepAwake } from "../services/HarnessOps.js";
import type { ProviderStatusStore } from "../services/ProviderStatusStore.js";
import type { SkillScanner } from "../services/SkillScanner.js";
import type { UsageQuotaManager } from "../services/UsageQuotaManager.js";
import type { EventScope } from "../storage/EventLog.js";
import type { EventStore } from "../storage/EventStore.js";
import type { VcsService } from "../vcs/VcsService.js";
import { normalizeApprovalDecision } from "./CommandValidation.js";
import { BackgroundCompactionCache } from "./ContextLifecycle.js";
import type { EffectWorker } from "./EffectWorker.js";
const { compactObj, isRecord } = Core;
export const DEFAULT_MAX_AGENT_DEPTH = 2;
export const DEFAULT_MAX_AUTO_WAKEUPS = 16;
export const ACTIVE_CHECKOUT_STATES = new Set<C.RunState>(
    "starting running waiting_approval settling".split(" ") as C.RunState[],
);
export const CONTEXT_OVERFLOW_RE =
    /context[_\s-]*(?:length|window|limit)|prompt is too long|too many tokens|maximum context/iu;
const DEFAULT_THREAD_TITLE_RE =
    /^(?:main|New thread|New session|Scratch Session|Untitled thread|新会话|未命名会话|branch-)/iu;
export function isDefaultThreadTitle(thread: Pick<C.ThreadRecord, "title" | "path">): boolean {
    const title = thread.title.trim();
    if (!title || DEFAULT_THREAD_TITLE_RE.test(title)) return true;
    try {
        return title === C.parseAgentPath(thread.path).name;
    } catch {
        return false;
    }
}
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
export function fail(code: string, message: string): never {
    throw new OrchestratorError(code, message);
}
export function guardVcs<T>(code: string, fn: () => T): T {
    try {
        return fn();
    } catch (e) {
        fail(code, Core.formatErrorMessage(e));
    }
}
export async function guardVcsAsync<T>(code: string, fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (e) {
        fail(code, Core.formatErrorMessage(e));
    }
}
export const shQuote = (v: string): string => `'${v.replace(/'/gu, "'\\''")}'`;
export const upsertStamp = (
    ex?: { readonly id: string; readonly createdAt: string },
    id?: string,
) => {
    const now = new Date().toISOString();
    return { id: ex?.id ?? id ?? randomUUID(), createdAt: ex?.createdAt ?? now, updatedAt: now };
};
export const pickNullable = <T>(next: T | null | undefined, cur: T | undefined): T | undefined =>
    next === null ? undefined : (next ?? cur);
export const isSafeRepoDir = (n: string): boolean => {
    const t = n.trim();
    return Boolean(t && t !== "." && t !== ".." && !/[\\/\0]/u.test(t));
};
export const repoNameFromUrl = (url: string): string => {
    const c = url.trim().replace(/\/+$/u, "");
    const seg = c
        .slice(Math.max(c.lastIndexOf("/"), c.lastIndexOf(":")) + 1)
        .replace(/\.git$/iu, "")
        .trim();
    return isSafeRepoDir(seg) ? seg : "repo";
};
export const expandTilde = (raw: string | undefined, home: string, remote: boolean): string => {
    const t = raw?.trim() ?? "";
    return !t || t === "~"
        ? home
        : t.startsWith("~/")
          ? remote
              ? posix.join(home, t.slice(2))
              : join(home, t.slice(2))
          : t;
};
export const sanitizeWtName = (v: string): string =>
    v
        .replace(/[^A-Za-z0-9._-]+/gu, "-")
        .replace(/^-+|-+$/gu, "")
        .slice(0, 48) || "agent";
export const remoteStdout = (res: { text: string; structured?: C.JsonValue }): string =>
    isRecord(res.structured) && typeof res.structured.stdout === "string"
        ? res.structured.stdout
        : res.text;
export const threadScope = (t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">): EventScope => ({
    projectId: t.projectId,
    sid: t.sid,
    threadId: t.id,
});
export const maybeScope = (t: C.ThreadRecord | undefined, threadId: string): EventScope => ({
    projectId: t?.projectId,
    sid: t?.sid,
    threadId,
});
export const normalizeAttachments = (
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
export function summarizeItems(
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
        .filter((i): i is C.UserMessageStepItem => i.kind === "user_message")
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
            (i): i is C.AssistantMessageStepItem =>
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
export interface QueuedTurnOverrides {
    readonly executionMode?: C.ExecutionMode;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: C.ReasoningEffort;
    readonly approvalProfile?: C.ApprovalProfile;
}
export interface TurnInboundChannelContext {
    readonly channelId: string;
    readonly bindingId: string;
    readonly chatId?: string;
    readonly replyMode: C.ChannelReplyMode;
}
export interface TurnHandoffBootstrap {
    readonly packet: string;
    readonly sourceSeq: number;
}
export interface QueuedTurnEntry {
    turn: C.TurnRecord;
    readonly abortEpoch: number;
    readonly overrides?: QueuedTurnOverrides;
    readonly attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[];
    readonly suppressUserItem?: boolean;
    readonly inboundChannelContext?: TurnInboundChannelContext;
    readonly handoffBootstrap?: TurnHandoffBootstrap;
}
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
            const onA = (): void => {
                const e = this.#map.get(id);
                if (!e) return;
                this.#map.delete(id);
                e.cleanup();
                resolve(onAbort(e.record));
            };
            signal?.addEventListener("abort", onA, { once: true });
            this.#map.set(id, {
                record,
                resolve,
                cleanup: () => signal?.removeEventListener("abort", onA),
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
export class ApprovalQueue {
    readonly #store: EventStore;
    readonly #pending = new PendingRequestMap<C.ApprovalRecord, C.ApprovalDecision>();
    readonly #sessionApproved = new Map<string, Set<string>>();
    constructor(store: EventStore) {
        this.#store = store;
    }
    isSessionApproved = (tid: string, tool: string): boolean =>
        this.#sessionApproved.get(tid)?.has(tool) === true;
    clearThreadSessionApprovals = (tid: string): void => {
        this.#sessionApproved.delete(tid);
    };
    async requestApproval(
        req: ApprovalRequestInput,
        signal?: AbortSignal,
    ): Promise<C.ApprovalDecision> {
        const thread = this.#store.getThread(req.threadId);
        if (thread) {
            const match = C.evaluatePermissionRules(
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
            suggestedRule: req.suggestedRule ?? C.suggestPermissionRule(req.toolName, req.input),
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
            (
                this.#sessionApproved.get(stored.threadId) ??
                this.#sessionApproved.set(stored.threadId, new Set()).get(stored.threadId)!
            ).add(stored.toolName);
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
        )
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: stored.threadId,
                    turnId: stored.turnId,
                    state: "running",
                },
                scope,
            );
        this.#pending.resolve(approvalId, decision);
        return updated;
    }
    cancelAll = (): void => this.#pending.cancelAll("deny");
}
export interface QuestionRequestInput {
    readonly threadId: string;
    readonly turnId: string;
    readonly request: Core.DriverUserInputRequest;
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
    readonly #pending = new PendingRequestMap<C.UserQuestionRecord, Core.DriverUserInputResponse>();
    constructor(store: EventStore) {
        this.#store = store;
    }
    async requestUserInput(input: QuestionRequestInput): Promise<Core.DriverUserInputResponse> {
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
        const child = this.#store.getThread(input.threadId);
        const scope = maybeScope(child, input.threadId);
        this.#store.appendEvent({ type: "question.requested", question }, scope);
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
export type OrchestratorRuntimeInit = Pick<
    OrchestratorRuntime,
    | "store"
    | "effects"
    | "registry"
    | "vcs"
    | "approvals"
    | "questions"
    | "usageQuota"
    | "providerStatus"
    | "skillScanner"
    | "keepAwake"
    | "controlClient"
    | "dataDir"
    | "maxAgentDepth"
    | "maxAutoWakeups"
    | "autoBackgroundRefresh"
    | "bridgeEndpointUrl"
>;
export class OrchestratorRuntime {
    readonly store!: EventStore;
    readonly effects!: EffectWorker;
    readonly registry!: Core.DriverRegistry;
    readonly vcs!: VcsService;
    readonly approvals!: ApprovalQueue;
    readonly questions!: QuestionQueue;
    readonly usageQuota!: UsageQuotaManager;
    readonly providerStatus!: ProviderStatusStore;
    readonly skillScanner!: SkillScanner;
    readonly keepAwake!: KeepAwake;
    readonly bgCompaction = new BackgroundCompactionCache();
    readonly controlClient?: BS.ControlClientLike;
    readonly dataDir!: string;
    readonly maxAgentDepth!: number;
    readonly maxAutoWakeups!: number;
    readonly autoBackgroundRefresh!: boolean;
    bridge!: ScopedMcpBridge;
    channels!: ChannelManager;
    eventKernel!: EventKernel;
    bridgeEndpointUrl?: string;
    closed = false;
    readonly activeTurnControllers = new Map<string, AbortController>();
    readonly activeTurnIds = new Map<string, string>();
    readonly activeToolSurfaces = new Map<string, BS.BridgeToolSurface>();
    readonly turnInboundChannelContext = new Map<string, TurnInboundChannelContext>();
    readonly turnOutboundSends = new Map<string, Set<string>>();
    readonly busyThreads = new Set<string>();
    readonly pendingDriverTurns = new Map<string, number>();
    readonly activeExecThreads = new Set<string>();
    readonly abortEpochs = new Map<string, number>();
    readonly queuedTurnsByThread = new Map<string, QueuedTurnEntry[]>();
    readonly autoWakeupCounts = new Map<string, number>();
    readonly autoTitledThreads = new Set<string>();
    readonly threadAvailableCommands = new Map<string, readonly C.SlashCommandDescriptor[]>();
    readonly threadToolSurfaceStats = new Map<string, C.ThreadToolSurfaceStats>();
    readonly diffCache = new Map<string, { diff: C.DiffFileRecord[]; fetchedAt: number }>();
    readonly diffInFlight = new Map<string, Promise<C.DiffFileRecord[]>>();
    readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    instanceCache?: {
        expiresAt: number;
        entries: BS.ControlInstanceInfo[];
        controlConnected: boolean;
    };
    instancesInFlight?: Promise<C.InstanceStatusEntry[]>;
    lastBroadcastInstancesKey?: string;
    constructor(init: OrchestratorRuntimeInit) {
        Object.assign(this, init);
    }
    requireThread = (id: string): C.ThreadRecord =>
        this.store.getThread(id) ?? fail("thread.not_found", `Thread "${id}" not found.`);
    requireProject = (id: string): C.ProjectRecord =>
        this.store.getProject(id) ?? fail("project.not_found", `Project "${id}" not found.`);
    emit = (ev: C.HarnessEvent, scope?: EventScope) => this.store.appendEvent(ev, scope);
    emitThread = (
        thread: C.ThreadRecord,
        type: "thread.created" | "thread.updated" = "thread.updated",
    ) => this.emit({ type, thread }, threadScope(thread));
    emitDiff = (t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">, files: C.DiffFileRecord[]) => {
        this.diffCache.set(t.id, { diff: files, fetchedAt: Date.now() });
        return this.emit({ type: "diff.updated", threadId: t.id, files }, threadScope(t));
    };
    emitItem = (
        t: Pick<C.ThreadRecord, "projectId" | "sid" | "id">,
        item: Record<string, unknown>,
        createdAt = new Date().toISOString(),
    ) =>
        this.emit(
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
    emitTurnDone = (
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
        this.emit(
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
    patchThread(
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
        this.emitThread(next);
        return next;
    }
    setTimer(key: string, delayMs: number, fn: () => void): void {
        this.clearTimer(key);
        const t = setTimeout(
            () => {
                this.timers.delete(key);
                fn();
            },
            Math.min(Math.max(0, Math.floor(delayMs)), 2_147_483_647),
        );
        t.unref?.();
        this.timers.set(key, t);
    }
    clearTimer(key: string): void {
        const t = this.timers.get(key);
        if (t) {
            clearTimeout(t);
            this.timers.delete(key);
        }
    }
    clearThreadTimers(threadId: string): void {
        for (const p of ["idle-compact", "limit-resume", "snooze"])
            this.clearTimer(`${p}:${threadId}`);
    }
    getAbortEpoch = (id: string): number => this.abortEpochs.get(id) ?? 0;
    bumpAbortEpoch = (id: string): number => {
        const n = this.getAbortEpoch(id) + 1;
        this.abortEpochs.set(id, n);
        return n;
    };
    markDriverTurnScheduled(id: string): void {
        this.busyThreads.add(id);
        this.pendingDriverTurns.set(id, (this.pendingDriverTurns.get(id) ?? 0) + 1);
    }
    markDriverTurnFinished(id: string): number {
        const n = Math.max(0, (this.pendingDriverTurns.get(id) ?? 1) - 1);
        if (n === 0) this.pendingDriverTurns.delete(id);
        else this.pendingDriverTurns.set(id, n);
        return n;
    }
    isThreadActive = (thread: Pick<C.ThreadRecord, "id" | "runState">): boolean =>
        this.busyThreads.has(thread.id) ||
        this.activeTurnControllers.has(thread.id) ||
        (this.pendingDriverTurns.get(thread.id) ?? 0) > 0 ||
        ACTIVE_CHECKOUT_STATES.has(thread.runState);
}
