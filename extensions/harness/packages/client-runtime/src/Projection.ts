import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalRecord,
    type BoardPostRecord,
    type BotAdapterDescriptor,
    type BotStatusEntry,
    type ChannelAdapterStatus,
    type DiffCommentRecord,
    type DiffFileRecord,
    type FavoriteModelRef,
    type GlobalSettings,
    type HarnessEvent,
    type MemoryRecord,
    type PermissionRule,
    type ProjectRecord,
    type RunState,
    type SessionChannelBinding,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type StoredEventEnvelope,
    type ThreadDetailSnapshot,
    type ThreadPlanStep,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type TriggerRecord,
    type TurnRecord,
    type UserQuestionRecord,
} from "@portable-devshell/harness-contracts";
import { isThreadActiveRunState } from "./SharedViewUtils.js";
import { compactObj, type ConnectionState } from "./Transport.js";

export interface ThreadDetailState {
    seq: number;
    eventLogId: string;
    turns: TurnRecord[];
    queuedTurns: TurnRecord[];
    items: StepItem[];
    diff: DiffFileRecord[];
    diffComments: DiffCommentRecord[];
    permissionRules: PermissionRule[];
    availableCommands: SlashCommandDescriptor[];
    readonly pendingQuestions: readonly UserQuestionRecord[];
    readonly toolSurfaceStats?: ThreadToolSurfaceStats;
    readonly triggers: readonly TriggerRecord[];
    readonly channelBindings: readonly SessionChannelBinding[];
    readonly planSteps: readonly ThreadPlanStep[];
    readonly hasMoreItems?: boolean;
    readonly oldestItemSeq?: number;
    readonly preparedCompactionReady?: boolean;
    unsubscribed?: boolean;
}

export interface HarnessClientState {
    connectionState: ConnectionState;
    connectionError?: string;
    eventLogId?: string;
    shellSeq: number;
    shellHydrated: boolean;
    needsResync: boolean;
    projects: Record<string, ProjectRecord>;
    sessions: Record<string, SessionRecord>;
    threads: Record<string, ThreadRecord>;
    drivers: ShellSnapshot["drivers"];
    instances: ShellSnapshot["instances"];
    channels: ChannelAdapterStatus[];
    favoriteModels: FavoriteModelRef[];
    skills: SlashCommandDescriptor[];
    readonly globalSettings: GlobalSettings;
    readonly bots: readonly BotStatusEntry[];
    readonly botAdapters: readonly BotAdapterDescriptor[];
    readonly triggers: readonly TriggerRecord[];
    readonly channelBindings: readonly SessionChannelBinding[];
    controlConnected: boolean;
    pendingApprovals: Record<string, ApprovalRecord>;
    readonly pendingQuestions: readonly UserQuestionRecord[];
    memories: Record<string, MemoryRecord>;
    boardPosts: Record<string, BoardPostRecord[]>;
    activeThreadId?: string;
    threadDetails: Record<string, ThreadDetailState>;
}

export const MAX_TOOL_OUTPUT_CHARS = 512 * 1024;

export function createInitialHarnessClientState(): HarnessClientState {
    return {
        connectionState: "disconnected",
        shellSeq: 0,
        shellHydrated: false,
        needsResync: false,
        projects: {},
        sessions: {},
        threads: {},
        drivers: [],
        instances: [],
        channels: [],
        favoriteModels: [],
        skills: [],
        globalSettings: DEFAULT_GLOBAL_SETTINGS,
        bots: [],
        botAdapters: [],
        triggers: [],
        channelBindings: [],
        controlConnected: false,
        pendingApprovals: {},
        pendingQuestions: [],
        memories: {},
        boardPosts: {},
        threadDetails: {},
    };
}

export function applyConnectionState(
    state: HarnessClientState,
    connectionState: ConnectionState,
    connectionError?: string,
): HarnessClientState {
    if (state.connectionState === connectionState && state.connectionError === connectionError) {
        return state;
    }
    return { ...state, connectionState, connectionError };
}

function setDetailUnsubscribed(
    detail: ThreadDetailState,
    unsubscribed: boolean,
): ThreadDetailState {
    if (unsubscribed)
        return detail.unsubscribed === true ? detail : { ...detail, unsubscribed: true };
    if (detail.unsubscribed !== true) return detail;
    const { unsubscribed: _removed, ...rest } = detail;
    return rest;
}

export function setActiveThread(
    state: HarnessClientState,
    threadId: string | undefined,
): HarnessClientState {
    if (state.activeThreadId === threadId) return state;
    let nextThreadDetails = state.threadDetails;
    const prevId = state.activeThreadId;
    if (prevId !== undefined && prevId in nextThreadDetails) {
        const updated = setDetailUnsubscribed(nextThreadDetails[prevId], true);
        if (updated !== nextThreadDetails[prevId]) {
            nextThreadDetails = { ...nextThreadDetails, [prevId]: updated };
        }
    }
    if (threadId !== undefined && threadId in nextThreadDetails) {
        const updated = setDetailUnsubscribed(nextThreadDetails[threadId], false);
        if (updated !== nextThreadDetails[threadId]) {
            nextThreadDetails = { ...nextThreadDetails, [threadId]: updated };
        }
    }
    return { ...state, activeThreadId: threadId, threadDetails: nextThreadDetails };
}

export function applyMemoriesSnapshot(
    state: HarnessClientState,
    memories: readonly MemoryRecord[],
): HarnessClientState {
    return { ...state, memories: indexBy(memories, (m) => m.id) };
}

export function markNeedsResync(state: HarnessClientState): HarnessClientState {
    return state.needsResync ? state : { ...state, needsResync: true };
}

export function removeThreadDetail(
    state: HarnessClientState,
    threadId: string,
): HarnessClientState {
    if (!(threadId in state.threadDetails)) return state;
    const nextDetails = { ...state.threadDetails };
    delete nextDetails[threadId];
    return { ...state, threadDetails: nextDetails };
}

export function prependOlderThreadItems(
    state: HarnessClientState,
    threadId: string,
    olderItems: readonly StepItem[],
    hasMoreItems: boolean,
    oldestItemSeq?: number,
): HarnessClientState {
    const detail = state.threadDetails[threadId];
    if (!detail) return state;
    const seen = new Set(detail.items.map((i) => i.id));
    const unique = olderItems.filter((i) => !seen.has(i.id));
    const items = unique.length ? [...unique, ...detail.items] : detail.items;
    const next = {
        ...detail,
        items,
        hasMoreItems,
        ...compactObj({ oldestItemSeq: oldestItemSeq ?? items[0]?.seq }),
    };
    return { ...state, threadDetails: { ...state.threadDetails, [threadId]: next } };
}

export function getTurnState(
    detail: ThreadDetailState | undefined,
    turnId: string,
): RunState | undefined {
    return (
        detail?.turns.find((t) => t.id === turnId)?.state ??
        detail?.queuedTurns.find((t) => t.id === turnId)?.state
    );
}

function indexBy<T>(items: readonly T[], keyOf: (item: T) => string): Record<string, T> {
    const record: Record<string, T> = {};
    for (const item of items) record[keyOf(item)] = item;
    return record;
}

function filterRecord<T>(
    record: Record<string, T>,
    keep: (value: T, key: string) => boolean,
): { next: Record<string, T>; changed: boolean } {
    let changed = false;
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
        if (keep(value, key)) next[key] = value;
        else changed = true;
    }
    return { next: changed ? next : record, changed };
}

function upsertById<T extends { id: string }>(list: readonly T[], item: T): T[] {
    const idx = list.findIndex((existing) => existing.id === item.id);
    if (idx === -1) return [...list, item];
    const next = [...list];
    next[idx] = item;
    return next;
}

function mapIfChanged<T>(list: readonly T[], mapFn: (item: T) => T): T[] {
    let changed = false;
    const next = list.map((item) => {
        const mapped = mapFn(item);
        if (mapped !== item) changed = true;
        return mapped;
    });
    return changed ? next : (list as T[]);
}

function countPendingApprovalsForThread(
    pendingApprovals: Readonly<Record<string, ApprovalRecord>>,
    threadId: string,
): number {
    let count = 0;
    for (const approval of Object.values(pendingApprovals)) {
        if (approval.threadId === threadId && approval.status === "pending") count += 1;
    }
    return count;
}

function upsertPendingQuestion(
    questions: readonly UserQuestionRecord[],
    question: UserQuestionRecord,
): readonly UserQuestionRecord[] {
    return question.status === "pending"
        ? upsertById(questions, question)
        : removePendingQuestion(questions, question.id);
}

function removePendingQuestion(
    questions: readonly UserQuestionRecord[],
    questionId: string,
): readonly UserQuestionRecord[] {
    const next = questions.filter((q) => q.id !== questionId);
    return next.length === questions.length ? questions : next;
}

function patchThread(
    state: HarnessClientState,
    threadId: string,
    patch: Partial<ThreadRecord>,
): HarnessClientState {
    const existing = state.threads[threadId];
    if (!existing) return state;
    return {
        ...state,
        threads: { ...state.threads, [threadId]: { ...existing, ...patch } },
    };
}

export function applyShellSnapshot(
    state: HarnessClientState,
    snapshot: ShellSnapshot,
): HarnessClientState {
    const logChanged = state.eventLogId !== undefined && state.eventLogId !== snapshot.eventLogId;
    if (!logChanged && !state.needsResync && state.shellHydrated && state.shellSeq > snapshot.seq) {
        return state;
    }

    const nextThreadDetails = filterRecord(
        state.threadDetails,
        (detail) => detail.eventLogId === snapshot.eventLogId,
    ).next;

    const nextThreads: Record<string, ThreadRecord> = {};
    if (
        !logChanged &&
        state.activeThreadId !== undefined &&
        state.activeThreadId in nextThreadDetails
    ) {
        for (const [threadId, existing] of Object.entries(state.threads)) {
            if (
                threadId === state.activeThreadId ||
                existing.parentThreadId === state.activeThreadId
            ) {
                nextThreads[threadId] = existing;
            }
        }
    }
    for (const thread of snapshot.threads) nextThreads[thread.id] = thread;

    const takeList = <T>(incoming: readonly T[] | undefined, prev: readonly T[]): T[] =>
        incoming ? [...incoming] : logChanged ? [] : (prev as T[]);

    return {
        ...state,
        eventLogId: snapshot.eventLogId,
        shellSeq:
            logChanged || state.needsResync || !state.shellHydrated
                ? snapshot.seq
                : Math.max(state.shellSeq, snapshot.seq),
        shellHydrated: true,
        needsResync: false,
        projects: indexBy(snapshot.projects, (p) => p.id),
        sessions: indexBy(snapshot.sessions, (s) => s.sid),
        threads: nextThreads,
        drivers: [...snapshot.drivers],
        instances: [...snapshot.instances],
        channels: [...snapshot.channels],
        favoriteModels: takeList(snapshot.favoriteModels, state.favoriteModels),
        skills: takeList(snapshot.skills, state.skills),
        globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, ...(snapshot.globalSettings ?? {}) },
        bots: [...(snapshot.bots ?? [])],
        botAdapters: [...(snapshot.botAdapters ?? [])],
        triggers: takeList(snapshot.triggers, state.triggers),
        channelBindings: takeList(snapshot.channelBindings, state.channelBindings),
        controlConnected: snapshot.controlConnected,
        pendingApprovals: indexBy(snapshot.pendingApprovals, (a) => a.id),
        pendingQuestions: takeList(
            snapshot.pendingQuestions?.filter((q) => q.status === "pending"),
            state.pendingQuestions,
        ),
        memories: logChanged ? {} : state.memories,
        boardPosts: logChanged ? {} : state.boardPosts,
        threadDetails: nextThreadDetails,
    };
}

function mergeScoped<T extends { threadId: string }>(
    prev: readonly T[],
    incoming: readonly T[] | undefined,
    threadId: string,
): readonly T[] {
    return incoming ? [...prev.filter((x) => x.threadId !== threadId), ...incoming] : prev;
}

export function applyThreadSnapshot(
    state: HarnessClientState,
    snapshot: ThreadDetailSnapshot,
): HarnessClientState {
    const threadId = snapshot.thread.id;
    const logChanged = state.eventLogId !== undefined && state.eventLogId !== snapshot.eventLogId;
    const existing = state.threadDetails[threadId];
    const isStaleDetail =
        existing !== undefined &&
        !logChanged &&
        !state.needsResync &&
        existing.eventLogId === snapshot.eventLogId &&
        existing.seq > snapshot.seq;

    if (isStaleDetail) {
        const nextDetail = setDetailUnsubscribed(
            existing,
            state.activeThreadId !== undefined && state.activeThreadId !== threadId,
        );
        let nextThreads = state.threads;
        for (const t of [snapshot.thread, ...snapshot.children]) {
            if (!(t.id in nextThreads)) {
                if (nextThreads === state.threads) nextThreads = { ...state.threads };
                nextThreads[t.id] = t;
            }
        }
        if (nextDetail === existing && nextThreads === state.threads) return state;
        return {
            ...state,
            threads: nextThreads,
            threadDetails:
                nextDetail === existing
                    ? state.threadDetails
                    : { ...state.threadDetails, [threadId]: nextDetail },
        };
    }

    const nextThreads: Record<string, ThreadRecord> = {
        ...state.threads,
        [threadId]: snapshot.thread,
    };
    for (const child of snapshot.children) nextThreads[child.id] = child;

    const nextApprovals = {
        ...filterRecord(state.pendingApprovals, (a) => a.threadId !== threadId).next,
    };
    for (const approval of snapshot.pendingApprovals) {
        if (approval.status === "pending") nextApprovals[approval.id] = approval;
    }

    const threadPendingQuestions = snapshot.pendingQuestions?.filter((q) => q.status === "pending");
    const detail: ThreadDetailState = {
        seq: snapshot.seq,
        eventLogId: snapshot.eventLogId,
        turns: [...snapshot.turns],
        queuedTurns: [...(snapshot.queuedTurns ?? [])],
        items: [...snapshot.items],
        diff: [...snapshot.diff],
        diffComments: [...snapshot.diffComments],
        permissionRules: [...(snapshot.permissionRules ?? [])],
        availableCommands: [...(snapshot.availableCommands ?? [])],
        pendingQuestions:
            threadPendingQuestions ??
            state.pendingQuestions.filter((q) => q.threadId === threadId && q.status === "pending"),
        triggers: snapshot.triggers
            ? [...snapshot.triggers]
            : state.triggers.filter((t) => t.threadId === threadId),
        channelBindings: snapshot.channelBindings
            ? [...snapshot.channelBindings]
            : state.channelBindings.filter((b) => b.threadId === threadId),
        planSteps: [...(snapshot.planSteps ?? snapshot.thread.planSteps ?? [])],
        ...compactObj({
            toolSurfaceStats: snapshot.toolSurfaceStats,
            hasMoreItems: snapshot.hasMoreItems,
            oldestItemSeq: snapshot.oldestItemSeq,
            preparedCompactionReady: snapshot.preparedCompactionReady,
            unsubscribed:
                state.activeThreadId !== undefined && state.activeThreadId !== threadId
                    ? true
                    : undefined,
        }),
    };

    return {
        ...state,
        eventLogId: state.eventLogId ?? snapshot.eventLogId,
        needsResync: state.needsResync || logChanged,
        threads: nextThreads,
        pendingApprovals: nextApprovals,
        pendingQuestions: mergeScoped(state.pendingQuestions, threadPendingQuestions, threadId),
        triggers: mergeScoped(state.triggers, snapshot.triggers, threadId),
        channelBindings: mergeScoped(state.channelBindings, snapshot.channelBindings, threadId),
        threadDetails: { ...state.threadDetails, [threadId]: detail },
    };
}

function resolveEventThreadId(envelope: StoredEventEnvelope): string | undefined {
    const event = envelope.event;
    switch (event.type) {
        case "thread.created":
        case "thread.updated":
            return event.thread.id;
        case "turn.started":
        case "turn.queued":
        case "turn.completed":
            return event.turn.threadId;
        case "item.appended":
            return event.item.threadId;
        case "approval.requested":
        case "approval.resolved":
            return event.approval.threadId;
        case "question.requested":
        case "question.resolved":
            return event.question.threadId;
        case "diff.comment_added":
            return event.comment.threadId;
        case "triggers.updated":
        case "channel_bindings.updated":
            return event.threadId ?? envelope.threadId;
        default:
            return "threadId" in event && typeof event.threadId === "string"
                ? event.threadId
                : envelope.threadId;
    }
}

function appendCappedToolOutput(existing: string | undefined, delta: string): string {
    const combined = `${existing ?? ""}${delta}`;
    if (combined.length <= MAX_TOOL_OUTPUT_CHARS) return combined;
    const prefix = "[…earlier output truncated]\n";
    return `${prefix}${combined.slice(combined.length - Math.max(0, MAX_TOOL_OUTPUT_CHARS - prefix.length))}`;
}

function applyItemDeltaToItem(
    item: StepItem,
    event: Extract<HarnessEvent, { type: "item.delta" }>,
): StepItem {
    switch (item.kind) {
        case "assistant_message":
        case "thinking": {
            const text =
                event.field === "text" && event.delta !== undefined
                    ? `${item.text}${event.delta}`
                    : item.text;
            const streaming = event.streaming ?? item.streaming;
            return text === item.text && streaming === item.streaming
                ? item
                : { ...item, text, streaming };
        }
        case "user_message":
        case "system_notice":
            return event.field === "text" && event.delta !== undefined
                ? { ...item, text: `${item.text}${event.delta}` }
                : item;
        case "tool_call": {
            const output =
                (event.field === "output" || event.field === "text") && event.delta !== undefined
                    ? appendCappedToolOutput(event.replace ? undefined : item.output, event.delta)
                    : item.output;
            const status = event.status ?? item.status;
            const error =
                event.error !== undefined
                    ? event.error
                    : event.field === "error" && event.delta !== undefined
                      ? `${item.error ?? ""}${event.delta}`
                      : item.error;
            const durationMs = event.durationMs ?? item.durationMs;
            if (
                output === item.output &&
                status === item.status &&
                error === item.error &&
                durationMs === item.durationMs
            ) {
                return item;
            }
            return { ...item, output, status, error, durationMs };
        }
        default:
            return item;
    }
}

function applyEventToThreadDetail(
    detail: ThreadDetailState,
    envelope: StoredEventEnvelope,
): ThreadDetailState {
    const event = envelope.event;
    const seq = envelope.seq;
    const next = (patch?: Partial<ThreadDetailState>): ThreadDetailState => ({
        ...detail,
        seq,
        ...patch,
    });
    const mapById = <T extends { id: string }>(
        list: readonly T[],
        id: string,
        fn: (item: T) => T,
    ) => mapIfChanged(list, (item) => (item.id === id ? fn(item) : item));
    const dropById = <T extends { id: string }>(list: readonly T[], id: string) => {
        const filtered = list.filter((x) => x.id !== id);
        return filtered.length === list.length ? (list as T[]) : filtered;
    };
    switch (event.type) {
        case "turn.started":
            return next({
                turns: upsertById(detail.turns, event.turn),
                queuedTurns: dropById(detail.queuedTurns, event.turn.id),
            });
        case "turn.completed":
            return next({ turns: upsertById(detail.turns, event.turn) });
        case "turn.queued":
            return next({ queuedTurns: upsertById(detail.queuedTurns, event.turn) });
        case "turn.dequeued":
            return next({
                queuedTurns:
                    event.reason === "edited" && event.newInputText !== undefined
                        ? mapById(detail.queuedTurns, event.turnId, (t) => ({
                              ...t,
                              inputText: event.newInputText!,
                          }))
                        : dropById(detail.queuedTurns, event.turnId),
            });
        case "thread.rolled_back": {
            const rmTurns = new Set(event.removedTurnIds);
            const rmItems = new Set(event.removedItemIds);
            return next({
                turns: rmTurns.size ? detail.turns.filter((t) => !rmTurns.has(t.id)) : detail.turns,
                queuedTurns: rmTurns.size
                    ? detail.queuedTurns.filter((t) => !rmTurns.has(t.id))
                    : detail.queuedTurns,
                items: rmItems.size ? detail.items.filter((i) => !rmItems.has(i.id)) : detail.items,
            });
        }
        case "turn.state_changed":
            return next({
                turns: mapById(detail.turns, event.turnId, (t) => ({
                    ...t,
                    state: event.state,
                    ...compactObj({ error: event.error }),
                })),
            });
        case "item.appended":
            return next({ items: upsertById(detail.items, event.item) });
        case "item.delta": {
            const idx = detail.items.findIndex((i) => i.id === event.itemId);
            if (idx === -1) return next();
            const updated = applyItemDeltaToItem(detail.items[idx], event);
            if (updated === detail.items[idx]) return next();
            const items = [...detail.items];
            items[idx] = updated;
            return next({ items });
        }
        case "approval.resolved":
            return next({
                items: mapIfChanged(detail.items, (item) =>
                    item.kind === "approval" && item.approvalId === event.approval.id
                        ? {
                              ...item,
                              status: event.approval.status,
                              decision: event.approval.decision,
                              resolvedAt: event.approval.resolvedAt,
                          }
                        : item,
                ),
            });
        case "question.requested":
            return next({
                pendingQuestions: upsertPendingQuestion(detail.pendingQuestions, event.question),
            });
        case "question.resolved":
            return next({
                pendingQuestions: removePendingQuestion(detail.pendingQuestions, event.question.id),
            });
        case "checkpoint.recorded":
            return next({
                turns: mapById(detail.turns, event.turnId, (t) => ({
                    ...t,
                    checkpointRef: event.checkpointRef,
                })),
            });
        case "diff.updated":
            return next({ diff: [...event.files] });
        case "diff.comment_added":
            return next({ diffComments: upsertById(detail.diffComments, event.comment) });
        case "diff.comment_resolved":
            return next({
                diffComments: mapById(detail.diffComments, event.commentId, (c) => ({
                    ...c,
                    resolved: event.resolved,
                })),
            });
        case "diff.comment_updated":
            return next({
                diffComments: mapById(detail.diffComments, event.commentId, (c) => ({
                    ...c,
                    body: event.body,
                })),
            });
        case "diff.comment_deleted":
            return next({ diffComments: dropById(detail.diffComments, event.commentId) });
        case "thread.terminated":
            return next({
                queuedTurns: detail.queuedTurns.length === 0 ? detail.queuedTurns : [],
            });
        case "permissions.updated":
            return next(
                event.rules === undefined ? undefined : { permissionRules: [...event.rules] },
            );
        case "thread.commands_updated":
            return next({ availableCommands: [...event.commands] });
        case "triggers.updated":
            return next({ triggers: [...event.triggers] });
        case "channel_bindings.updated":
            return next({ channelBindings: [...event.bindings] });
        case "thread.plan_updated":
            return next({ planSteps: [...event.steps] });
        default:
            return next();
    }
}

function pruneThreads(
    state: HarnessClientState,
    deletedThreadIds: ReadonlySet<string>,
    opts?: { projectId?: string; deletedSids?: ReadonlySet<string> },
): HarnessClientState {
    const projectId = opts?.projectId;
    const deletedSids = opts?.deletedSids;
    const hasProject = projectId !== undefined && projectId in state.projects;
    const threads = filterRecord(state.threads, (_, id) => !deletedThreadIds.has(id));
    const details = filterRecord(state.threadDetails, (_, id) => !deletedThreadIds.has(id));
    const sessions = deletedSids
        ? filterRecord(state.sessions, (_, sid) => !deletedSids.has(sid))
        : { next: state.sessions, changed: false };
    const boardPosts = deletedSids
        ? filterRecord(state.boardPosts, (_, sid) => !deletedSids.has(sid))
        : { next: state.boardPosts, changed: false };
    const approvals = filterRecord(
        state.pendingApprovals,
        (a) => !deletedThreadIds.has(a.threadId),
    );
    const memories = filterRecord(
        state.memories,
        (m) =>
            (projectId === undefined || m.projectId !== projectId) &&
            (m.threadId === undefined || !deletedThreadIds.has(m.threadId)),
    );
    const keep = <T extends { threadId: string }>(arr: readonly T[]) => {
        const next = arr.filter((item) => !deletedThreadIds.has(item.threadId));
        return next.length === arr.length ? arr : next;
    };
    const pendingQuestions = keep(state.pendingQuestions);
    const triggers = keep(state.triggers);
    const channelBindings = keep(state.channelBindings);
    const clearActive =
        state.activeThreadId !== undefined && deletedThreadIds.has(state.activeThreadId);

    if (
        !hasProject &&
        !threads.changed &&
        !details.changed &&
        !sessions.changed &&
        !boardPosts.changed &&
        !approvals.changed &&
        !memories.changed &&
        pendingQuestions === state.pendingQuestions &&
        triggers === state.triggers &&
        channelBindings === state.channelBindings &&
        !clearActive
    ) {
        return state;
    }
    const nextProjects = hasProject ? { ...state.projects } : state.projects;
    if (hasProject && projectId !== undefined) delete nextProjects[projectId];
    return {
        ...state,
        projects: nextProjects,
        threads: threads.next,
        threadDetails: details.next,
        sessions: sessions.next,
        boardPosts: boardPosts.next,
        pendingApprovals: approvals.next,
        pendingQuestions,
        memories: memories.next,
        triggers,
        channelBindings,
        ...(clearActive ? { activeThreadId: undefined } : {}),
    };
}

function updateThreadScopedList<K extends "triggers" | "channelBindings">(
    state: HarnessClientState,
    key: K,
    threadId: string | undefined,
    incoming: HarnessClientState[K],
): HarnessClientState {
    const merged = (
        threadId !== undefined
            ? [...state[key].filter((item) => item.threadId !== threadId), ...incoming]
            : [...incoming]
    ) as HarnessClientState[K];
    let threadDetails = state.threadDetails;
    if (threadId === undefined && Object.keys(state.threadDetails).length > 0) {
        threadDetails = {};
        for (const [tid, detail] of Object.entries(state.threadDetails)) {
            threadDetails[tid] = {
                ...detail,
                [key]: incoming.filter((item) => item.threadId === tid),
            };
        }
    }
    return { ...state, [key]: merged, threadDetails };
}

function applyShellEvent(
    state: HarnessClientState,
    envelope: StoredEventEnvelope,
): HarnessClientState {
    const event = envelope.event;
    switch (event.type) {
        case "project.upserted":
            return { ...state, projects: { ...state.projects, [event.project.id]: event.project } };
        case "project.deleted":
            return pruneThreads(
                state,
                new Set(
                    Object.values(state.threads)
                        .filter((t) => t.projectId === event.projectId)
                        .map((t) => t.id),
                ),
                {
                    projectId: event.projectId,
                    deletedSids: new Set(
                        Object.values(state.sessions)
                            .filter((s) => s.projectId === event.projectId)
                            .map((s) => s.sid),
                    ),
                },
            );
        case "session.created":
        case "session.updated":
            return {
                ...state,
                sessions: { ...state.sessions, [event.session.sid]: event.session },
            };
        case "thread.created":
        case "thread.updated":
            return { ...state, threads: { ...state.threads, [event.thread.id]: event.thread } };
        case "thread.terminated": {
            const existing = state.threads[event.threadId];
            if (!existing) return state;
            return patchThread(state, event.threadId, {
                lifecycle: "terminated",
                runState: isThreadActiveRunState(existing.runState) ? "aborted" : existing.runState,
                updatedAt: envelope.timestamp,
            });
        }
        case "thread.deleted":
            return pruneThreads(state, new Set([event.threadId]));
        case "thread.rolled_back":
            return patchThread(state, event.threadId, {
                lastTurnId: event.targetTurnId.length > 0 ? event.targetTurnId : undefined,
                updatedAt: envelope.timestamp,
            });
        case "turn.started":
            return patchThread(state, event.turn.threadId, {
                runState: event.turn.state,
                lastTurnId: event.turn.id,
                lastActivity: event.turn.startedAt,
                updatedAt: envelope.timestamp,
            });
        case "turn.state_changed":
            return patchThread(state, event.threadId, {
                runState: event.state,
                lastTurnId: event.turnId,
                updatedAt: envelope.timestamp,
            });
        case "turn.completed": {
            const existing = state.threads[event.turn.threadId];
            if (!existing) return state;
            const usage = event.turn.tokenUsage;
            let tokenPatch: Partial<ThreadRecord> = {};
            if (usage !== undefined) {
                const driverEntry = state.drivers.find(
                    (e) => e.config.id === existing.driverInstanceId,
                );
                const cachedExcluded =
                    existing.driverKind === "claude" ||
                    (existing.driverKind === "native" &&
                        driverEntry?.config.apiProtocol === "anthropic-messages");
                const delta =
                    usage.inputTokens +
                    usage.outputTokens +
                    (cachedExcluded ? (usage.cachedTokens ?? 0) : 0);
                tokenPatch = {
                    ...(delta > 0 ? { totalTokens: (existing.totalTokens ?? 0) + delta } : {}),
                    latestInputTokens: usage.inputTokens,
                    ...compactObj({ latestCachedTokens: usage.cachedTokens }),
                    latestOutputTokens: usage.outputTokens,
                };
            }
            return patchThread(state, event.turn.threadId, {
                ...tokenPatch,
                runState: event.turn.state,
                lastTurnId: event.turn.id,
                lastActivity: event.turn.finishedAt ?? envelope.timestamp,
                updatedAt: envelope.timestamp,
            });
        }
        case "item.appended":
            return patchThread(state, event.item.threadId, {
                lastActivity: event.item.createdAt,
                updatedAt: envelope.timestamp,
            });
        case "approval.requested":
        case "approval.resolved": {
            const pendingApprovals = { ...state.pendingApprovals };
            if (event.type === "approval.requested" && event.approval.status === "pending") {
                pendingApprovals[event.approval.id] = event.approval;
            } else if (event.type === "approval.resolved") {
                delete pendingApprovals[event.approval.id];
            }
            const nextState = { ...state, pendingApprovals };
            return patchThread(nextState, event.approval.threadId, {
                pendingApprovalCount: countPendingApprovalsForThread(
                    pendingApprovals,
                    event.approval.threadId,
                ),
                updatedAt: envelope.timestamp,
            });
        }
        case "question.requested":
            return {
                ...state,
                pendingQuestions: upsertPendingQuestion(state.pendingQuestions, event.question),
            };
        case "question.resolved": {
            const next = removePendingQuestion(state.pendingQuestions, event.question.id);
            return next === state.pendingQuestions ? state : { ...state, pendingQuestions: next };
        }
        case "memory.upserted":
            return { ...state, memories: { ...state.memories, [event.memory.id]: event.memory } };
        case "memory.deleted": {
            if (!(event.memoryId in state.memories)) return state;
            const memories = { ...state.memories };
            delete memories[event.memoryId];
            return { ...state, memories };
        }
        case "board.posted": {
            const existing = state.boardPosts[event.post.sid] ?? [];
            if (existing.some((p) => p.id === event.post.id)) return state;
            return {
                ...state,
                boardPosts: { ...state.boardPosts, [event.post.sid]: [...existing, event.post] },
            };
        }
        case "drivers.updated":
            return { ...state, drivers: [...event.drivers] };
        case "permissions.updated": {
            let nextState = state;
            if (
                event.threadId !== undefined &&
                (event.approvalProfile !== undefined || event.boundary !== undefined)
            ) {
                nextState = patchThread(nextState, event.threadId, {
                    ...compactObj({
                        approvalProfile: event.approvalProfile,
                        capabilityBoundary: event.boundary,
                    }),
                    updatedAt: envelope.timestamp,
                });
            }
            if (event.projectId !== undefined && event.rules !== undefined) {
                const existingProject = nextState.projects[event.projectId];
                if (existingProject) {
                    const rules =
                        event.threadId === undefined
                            ? [...event.rules]
                            : event.rules.some((r) => r.scope === "project")
                              ? event.rules.filter((r) => r.scope === "project")
                              : undefined;
                    if (rules !== undefined) {
                        nextState = {
                            ...nextState,
                            projects: {
                                ...nextState.projects,
                                [event.projectId]: {
                                    ...existingProject,
                                    approvalRules: rules,
                                    updatedAt: envelope.timestamp,
                                },
                            },
                        };
                    }
                }
            }
            return nextState;
        }
        case "favorites.updated":
            return { ...state, favoriteModels: [...event.favoriteModels] };
        case "instances.updated":
            return {
                ...state,
                instances: [...event.instances],
                controlConnected: event.controlConnected,
            };
        case "thread.usage_updated":
            return patchThread(state, event.threadId, {
                ...compactObj({
                    contextWindow: event.contextWindow,
                    totalTokens: event.totalTokens,
                    latestInputTokens: event.latestInputTokens,
                    latestCachedTokens: event.latestCachedTokens,
                    latestOutputTokens: event.latestOutputTokens,
                    promptCacheExpiresAt: event.promptCacheExpiresAt,
                }),
                updatedAt: envelope.timestamp,
            });
        case "settings.updated":
            return { ...state, globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, ...event.settings } };
        case "bots.updated":
            return { ...state, bots: [...event.bots] };
        case "triggers.updated":
            return updateThreadScopedList(state, "triggers", event.threadId, event.triggers);
        case "channel_bindings.updated":
            return updateThreadScopedList(state, "channelBindings", event.threadId, event.bindings);
        case "thread.plan_updated":
            return patchThread(state, event.threadId, {
                planSteps: [...event.steps],
                updatedAt: envelope.timestamp,
            });
        default:
            return state;
    }
}

export function applyEventEnvelope(
    state: HarnessClientState,
    envelope: StoredEventEnvelope,
): HarnessClientState {
    if (state.eventLogId !== undefined && envelope.eventLogId !== state.eventLogId) {
        return markNeedsResync(state);
    }
    const threadId = resolveEventThreadId(envelope);
    const existingDetail = threadId !== undefined ? state.threadDetails[threadId] : undefined;
    if (existingDetail !== undefined && existingDetail.eventLogId !== envelope.eventLogId) {
        return markNeedsResync(state);
    }

    const shouldApplyShell = state.shellHydrated && envelope.seq > state.shellSeq;
    const shouldApplyDetail = existingDetail !== undefined && envelope.seq > existingDetail.seq;
    if (!shouldApplyShell && !shouldApplyDetail) return state;

    let nextState = state;
    if (shouldApplyShell) {
        nextState = applyShellEvent(nextState, envelope);
        nextState = {
            ...nextState,
            eventLogId: nextState.eventLogId ?? envelope.eventLogId,
            shellSeq: envelope.seq,
        };
    }

    if (shouldApplyDetail && threadId !== undefined && existingDetail !== undefined) {
        if (envelope.event.type === "thread.deleted") {
            return removeThreadDetail(nextState, threadId);
        }
        const isUnsubscribed =
            (state.activeThreadId !== undefined && threadId !== state.activeThreadId) ||
            existingDetail.unsubscribed === true;
        if (isUnsubscribed) {
            return removeThreadDetail(nextState, threadId);
        }
        nextState = {
            ...nextState,
            threadDetails: {
                ...nextState.threadDetails,
                [threadId]: applyEventToThreadDetail(existingDetail, envelope),
            },
        };
    }

    return nextState;
}

export function applyEventEnvelopes(
    state: HarnessClientState,
    envelopes: readonly StoredEventEnvelope[],
): HarnessClientState {
    let current = state;
    for (const envelope of envelopes) current = applyEventEnvelope(current, envelope);
    return current;
}
