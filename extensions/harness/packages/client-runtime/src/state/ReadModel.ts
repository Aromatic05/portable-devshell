import {
    resolveThreadPath,
    type AssistantMessageItem,
    type ContextHandoff,
    type DriverModelInfo,
    type Interaction,
    type PendingSteerPreview,
    type PlanUpdateItem,
    type Project,
    type ReasoningItem,
    type Session,
    type SessionInboxState,
    type StepItem,
    type Thread,
    type ThreadContextState,
    type ThreadStatus,
    type ToolCallItem,
    type ToolResultItem,
    type Turn,
    type UserMessageItem,
} from "@portable-devshell/harness-contracts";

import {
    EMPTY_SESSION_DIFF_UI,
    EMPTY_SESSION_FILES_UI,
    EMPTY_THREAD_DRAFT,
    createDefaultSheetState,
    type ClientState,
    type OptimisticMessage,
    type SessionDiffUiState,
    type SessionFilesUiState,
    type StreamingItemBuffer,
    type ThreadDraft,
    type WorkspaceSheetState,
} from "./ClientStore.js";

const EMPTY_OPTIMISTIC: readonly OptimisticMessage[] = [];
const EMPTY_PENDING_STEERS: readonly PendingSteerPreview[] = [];

const ERA_SEGMENT_RE = /^\.era-([1-9]\d*)$/u;
const TERMINAL_THREAD_STATUSES: ReadonlySet<ThreadStatus> = new Set([
    "frozen",
    "failed",
    "terminated",
]);
const STANDALONE_MILESTONE_KINDS: ReadonlySet<StepItem["kind"]> = new Set([
    "compaction",
    "handoff",
    "ui_render",
    "diff_summary",
    "status_note",
    "error",
]);
const PROCESS_SIGNAL_KINDS: ReadonlySet<StepItem["kind"]> = new Set([
    "reasoning",
    "tool_call",
    "tool_result",
    "plan_update",
]);
const LIFECYCLE_RANK: Readonly<Record<Session["lifecycle"], number>> = {
    alive: 0,
    settled: 1,
    archived: 2,
};

export type ProcessStep =
    | { readonly kind: "tool"; readonly call: ToolCallItem; readonly result?: ToolResultItem }
    | {
          readonly kind: "item";
          readonly item: ReasoningItem | AssistantMessageItem | PlanUpdateItem | ToolResultItem;
      };

export type TimelineBlock =
    | { readonly kind: "item"; readonly item: StepItem; readonly isStreaming?: boolean }
    | {
          readonly kind: "single_tool";
          readonly call: ToolCallItem;
          readonly result?: ToolResultItem;
          readonly isStreaming?: boolean;
      }
    | {
          readonly kind: "process_group";
          readonly id: string;
          readonly steps: readonly ProcessStep[];
          readonly toolCount: number;
          readonly isRunning: boolean;
      };

export interface TimelineTurnSegment {
    readonly id: string;
    readonly threadId: string;
    readonly eraSegment: string;
    readonly turnId?: string;
    readonly userMessage?: UserMessageItem;
    readonly blocks: readonly TimelineBlock[];
    readonly turn?: Turn;
}

export interface TimelineEraInfo {
    readonly threadId: string;
    readonly segment: string;
    readonly handoff?: ContextHandoff;
    readonly itemCount: number;
}

export interface SessionTimeline {
    readonly sessionId: string;
    readonly eras: readonly TimelineEraInfo[];
    readonly segments: readonly TimelineTurnSegment[];
    readonly items: readonly StepItem[];
    readonly streamingItemIds: ReadonlySet<string>;
    readonly startupPhase?: {
        readonly threadId: string;
        readonly turnId: string;
        readonly phase: string;
    };
    readonly isCompacting: boolean;
    readonly hasMore: boolean;
    readonly unloadedEraThreadIds: readonly string[];
    readonly oldestThreadId?: string;
    readonly oldestSeq?: number;
}

export interface SubagentNode {
    readonly thread: Thread;
    readonly path: string;
    readonly backingKind: "owned" | "projected";
    readonly elapsedMs: number;
    readonly depth: number;
    readonly children: readonly SubagentNode[];
}

export interface VisibleModelEntry {
    readonly driverInstanceId: string;
    readonly model: DriverModelInfo;
    readonly isFavorite: boolean;
    readonly favoriteOrder?: number;
}

export interface SessionListItem {
    readonly session: Session;
    readonly activeThread?: Thread;
    readonly inbox?: SessionInboxState;
    readonly pinned: boolean;
    readonly unread: boolean;
    readonly snoozed: boolean;
    readonly snoozedUntil?: string;
    readonly groupId?: string;
    readonly groupName?: string;
    readonly pendingInteractionCount: number;
    readonly isRunning: boolean;
}

export interface ProjectSessionGroup {
    readonly project: Project;
    readonly sessions: readonly SessionListItem[];
    readonly unreadCount: number;
    readonly pinnedCount: number;
}

interface RawTimelineEntry {
    readonly threadId: string;
    readonly eraSegment: string;
    readonly item: StepItem;
    readonly isStreaming: boolean;
}

function getEraOrder(segment: string): number | undefined {
    if (segment === "main") return Number.POSITIVE_INFINITY;
    const match = ERA_SEGMENT_RE.exec(segment);
    return match ? Number.parseInt(match[1]!, 10) : undefined;
}

export const isMainEraThread = (thread: Pick<Thread, "parentThreadId" | "segment">): boolean =>
    thread.parentThreadId === undefined && getEraOrder(thread.segment) !== undefined;

function bufferToSyntheticItem(threadId: string, buf: StreamingItemBuffer, seq: number): StepItem {
    const base = { id: buf.itemId, threadId, turnId: buf.turnId, seq, createdAt: "" };
    if (buf.itemKind === "assistant_message") {
        return {
            ...base,
            kind: "assistant_message",
            text: buf.text,
            ...(buf.segmentIndex !== undefined ? { segmentIndex: buf.segmentIndex } : {}),
        };
    }
    if (buf.itemKind === "reasoning") return { ...base, kind: "reasoning", text: buf.text };
    return { ...base, kind: "tool_result", callId: buf.itemId, toolName: "", output: buf.text };
}

function flushProcessRun(
    run: readonly { readonly step: ProcessStep; readonly isStreaming: boolean }[],
    blocks: TimelineBlock[],
    segmentId: string,
): void {
    if (run.length === 0) return;
    // Single tool call MUST NOT wrap in a redundant extra collapse shell (R37).
    if (run.length === 1) {
        const only = run[0]!;
        if (only.step.kind === "tool") {
            blocks.push({
                kind: "single_tool",
                call: only.step.call,
                ...(only.step.result ? { result: only.step.result } : {}),
                ...(only.isStreaming ? { isStreaming: true } : {}),
            });
            return;
        }
        blocks.push({
            kind: "item",
            item: only.step.item,
            ...(only.isStreaming ? { isStreaming: true } : {}),
        });
        return;
    }

    const steps = run.map((e) => e.step);
    let toolCount = 0;
    let isRunning = false;
    for (const entry of run) {
        if (entry.isStreaming) isRunning = true;
        if (entry.step.kind === "tool") {
            toolCount += 1;
            if (entry.step.call.status === "running") isRunning = true;
        }
    }
    const first = steps[0]!;
    blocks.push({
        kind: "process_group",
        id: `${segmentId}:pg:${first.kind === "tool" ? first.call.id : first.item.id}`,
        steps,
        toolCount,
        isRunning,
    });
}

function hasProcessSignalBeforeMilestone(
    entries: readonly RawTimelineEntry[],
    index: number,
): boolean {
    for (let j = index + 1; j < entries.length; j++) {
        const kind = entries[j]!.item.kind;
        if (STANDALONE_MILESTONE_KINDS.has(kind)) return false;
        if (PROCESS_SIGNAL_KINDS.has(kind)) return true;
    }
    return false;
}

function buildSegmentBlocks(
    entries: readonly RawTimelineEntry[],
    segmentId: string,
): readonly TimelineBlock[] {
    if (entries.length === 0) return [];
    const callIds = new Set<string>();
    for (const e of entries) if (e.item.kind === "tool_call") callIds.add(e.item.callId);

    const resultByCallId = new Map<string, RawTimelineEntry>();
    const consumedResultIds = new Set<string>();
    for (const e of entries) {
        if (e.item.kind === "tool_result" && callIds.has(e.item.callId)) {
            resultByCallId.set(e.item.callId, e);
            consumedResultIds.add(e.item.id);
        }
    }

    const blocks: TimelineBlock[] = [];
    let pendingRun: { readonly step: ProcessStep; readonly isStreaming: boolean }[] = [];
    const flush = () => {
        flushProcessRun(pendingRun, blocks, segmentId);
        pendingRun = [];
    };

    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const { item } = entry;
        if (item.kind === "tool_result" && consumedResultIds.has(item.id)) continue;

        if (item.kind === "tool_call") {
            const matched = resultByCallId.get(item.callId);
            pendingRun.push({
                step: {
                    kind: "tool",
                    call: item,
                    ...(matched ? { result: matched.item as ToolResultItem } : {}),
                },
                isStreaming: entry.isStreaming || Boolean(matched?.isStreaming),
            });
            continue;
        }
        if (
            item.kind === "reasoning" ||
            item.kind === "plan_update" ||
            item.kind === "tool_result" ||
            (item.kind === "assistant_message" &&
                pendingRun.length > 0 &&
                hasProcessSignalBeforeMilestone(entries, i))
        ) {
            pendingRun.push({ step: { kind: "item", item }, isStreaming: entry.isStreaming });
            continue;
        }
        flush();
        blocks.push({ kind: "item", item, ...(entry.isStreaming ? { isStreaming: true } : {}) });
    }
    flush();
    return blocks;
}

function buildTimeline(
    state: ClientState,
    sessionId: string,
    threads: readonly Thread[],
): SessionTimeline {
    const eras: TimelineEraInfo[] = [];
    const unloadedEraThreadIds: string[] = [];
    const rawEntries: RawTimelineEntry[] = [];
    const streamingItemIds = new Set<string>();
    const turnsById = new Map<string, Turn>();
    let startupPhase: SessionTimeline["startupPhase"];
    let isCompacting = false;
    let hasMore = false;
    let oldestThreadId: string | undefined;
    let oldestSeq: number | undefined;

    for (const thread of threads) {
        const win = state.server.itemsByThread[thread.id];
        if (win === undefined && ERA_SEGMENT_RE.test(thread.segment)) {
            unloadedEraThreadIds.push(thread.id);
        }
        const items = win?.items ?? [];
        const finalizedIds = new Set<string>();
        for (const turn of state.server.turnsByThread[thread.id] ?? [])
            turnsById.set(turn.id, turn);

        if (win?.hasMore && !hasMore) {
            hasMore = true;
            oldestThreadId = thread.id;
            oldestSeq = win.oldestSeq;
        }
        for (const item of items) {
            finalizedIds.add(item.id);
            rawEntries.push({
                threadId: thread.id,
                eraSegment: thread.segment,
                item,
                isStreaming: false,
            });
        }

        let syntheticSeq = (win?.newestSeq ?? items.length) + 1;
        const streaming = state.server.streamingByThread[thread.id];
        if (streaming) {
            if (streaming.compacting) isCompacting = true;
            if (streaming.startupPhase)
                startupPhase = { threadId: thread.id, ...streaming.startupPhase };
            for (const buf of Object.values(streaming.items)) {
                if (finalizedIds.has(buf.itemId)) continue;
                streamingItemIds.add(buf.itemId);
                rawEntries.push({
                    threadId: thread.id,
                    eraSegment: thread.segment,
                    item: bufferToSyntheticItem(thread.id, buf, syntheticSeq++),
                    isStreaming: true,
                });
            }
        }
        eras.push({
            threadId: thread.id,
            segment: thread.segment,
            ...(thread.handoff ? { handoff: thread.handoff } : {}),
            itemCount: items.length,
        });
    }

    const segments: TimelineTurnSegment[] = [];
    let currentUser: UserMessageItem | undefined;
    let currentThreadId: string | undefined;
    let currentEraSegment: string | undefined;
    let currentEntries: RawTimelineEntry[] = [];

    const flushSegment = () => {
        if (!currentUser && currentEntries.length === 0) return;
        const threadId = currentThreadId ?? currentEntries[0]!.threadId;
        const eraSegment = currentEraSegment ?? currentEntries[0]!.eraSegment;
        const turnId =
            currentUser?.turnId ?? currentEntries.find((e) => e.item.turnId)?.item.turnId;
        const id = currentUser
            ? `seg:${currentUser.id}`
            : `seg:preamble:${threadId}:${segments.length}`;
        const turn = turnId ? turnsById.get(turnId) : undefined;
        segments.push({
            id,
            threadId,
            eraSegment,
            ...(turnId ? { turnId } : {}),
            ...(currentUser ? { userMessage: currentUser } : {}),
            blocks: buildSegmentBlocks(currentEntries, id),
            ...(turn ? { turn } : {}),
        });
    };

    for (const entry of rawEntries) {
        if (entry.item.kind === "user_message") {
            flushSegment();
            currentUser = entry.item;
            currentThreadId = entry.threadId;
            currentEraSegment = entry.eraSegment;
            currentEntries = [];
        } else {
            currentThreadId ??= entry.threadId;
            currentEraSegment ??= entry.eraSegment;
            currentEntries.push(entry);
        }
    }
    flushSegment();

    if (unloadedEraThreadIds.length > 0 && !hasMore) {
        hasMore = true;
        oldestThreadId = unloadedEraThreadIds.at(-1);
    }

    return {
        sessionId,
        eras,
        segments,
        items: rawEntries.map((e) => e.item),
        streamingItemIds,
        ...(startupPhase ? { startupPhase } : {}),
        isCompacting,
        hasMore,
        unloadedEraThreadIds,
        ...(oldestThreadId ? { oldestThreadId } : {}),
        ...(oldestSeq !== undefined ? { oldestSeq } : {}),
    };
}

/** Returns threads belonging to `sessionId` via the O(1) `threadsBySession` index (with fallback for partial test states). */
export function selectSessionThreads(state: ClientState, sessionId: string): readonly Thread[] {
    const indexed = state.server.threadsBySession?.[sessionId];
    if (indexed) {
        const out: Thread[] = [];
        for (const tid of indexed) {
            const th = state.server.threads[tid];
            if (th) out.push(th);
        }
        return out;
    }
    return Object.values(state.server.threads).filter((t) => t.sessionId === sessionId);
}

/** Merges live streaming context usage over committed `thread.context` without mutating `state.server.threads`. */
export function selectThreadContext(
    state: ClientState,
    threadId: string | undefined,
): ThreadContextState | undefined {
    if (!threadId) return undefined;
    return (
        state.server.streamingUsageByThread?.[threadId] ?? state.server.threads[threadId]?.context
    );
}

/** Stitches `.era-1 -> .era-2 -> main` chronologically, appends streaming deltas, segments by `user_message` (R09, R37). */
export function selectSessionTimeline(state: ClientState, sessionId: string): SessionTimeline {
    const lineage = selectSessionThreads(state, sessionId)
        .filter((t) => isMainEraThread(t))
        .sort(
            (a, b) =>
                getEraOrder(a.segment)! - getEraOrder(b.segment)! ||
                a.createdAt.localeCompare(b.createdAt),
        );
    return buildTimeline(state, sessionId, lineage);
}

/** Unified single-thread timeline (SideChat & Subagents) sharing identical streaming/grouping logic with Main Chat. */
export function selectThreadTimeline(state: ClientState, threadId: string): SessionTimeline {
    const thread = state.server.threads[threadId];
    return buildTimeline(state, thread?.sessionId ?? "", thread ? [thread] : []);
}

/** Monotonic live elapsed time (R18, R38): running threads add `max(0, nowMs - activeSince)`; terminal stays locked. */
export function computeThreadElapsedMs(
    thread: Pick<Thread, "status" | "elapsedMs" | "activeSince">,
    nowMs = Date.now(),
): number {
    const base = Number.isFinite(thread.elapsedMs) ? Math.max(0, thread.elapsedMs) : 0;
    if (
        TERMINAL_THREAD_STATUSES.has(thread.status) ||
        thread.status !== "running" ||
        !thread.activeSince
    )
        return base;
    const startedMs = Date.parse(thread.activeSince);
    return Number.isFinite(startedMs) ? base + Math.max(0, nowMs - startedMs) : base;
}

function compareCreatedAtAsc(a: Thread, b: Thread): number {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function safeResolvePath(thread: Thread, byId: ReadonlyMap<string, Thread>): string {
    try {
        return resolveThreadPath(thread, byId);
    } catch {
        return `/${thread.sessionId}/${thread.segment}`;
    }
}

/** Unifies `owned` & `projected` child threads sorted strictly by `createdAt ASC` (R08), with monotonic elapsedMs (R18/R38). */
export function selectSessionSubagents(
    state: ClientState,
    sessionId: string,
    nowMs = Date.now(),
): readonly SubagentNode[] {
    const sessionThreads = new Map<string, Thread>();
    const subagents: Thread[] = [];
    for (const thread of selectSessionThreads(state, sessionId)) {
        sessionThreads.set(thread.id, thread);
        if (thread.role === "subagent" || thread.parentThreadId !== undefined)
            subagents.push(thread);
    }

    const subagentIds = new Set(subagents.map((t) => t.id));
    const childrenByParent = new Map<string, Thread[]>();
    const roots: Thread[] = [];
    for (const thread of subagents) {
        if (thread.parentThreadId && subagentIds.has(thread.parentThreadId)) {
            const list = childrenByParent.get(thread.parentThreadId) ?? [];
            list.push(thread);
            childrenByParent.set(thread.parentThreadId, list);
        } else {
            roots.push(thread);
        }
    }

    const buildNode = (thread: Thread, depth: number): SubagentNode => ({
        thread,
        path: safeResolvePath(thread, sessionThreads),
        backingKind: thread.backing.kind,
        elapsedMs: computeThreadElapsedMs(thread, nowMs),
        depth,
        children: (childrenByParent.get(thread.id) ?? [])
            .sort(compareCreatedAtAsc)
            .map((c) => buildNode(c, depth + 1)),
    });
    return roots.sort(compareCreatedAtAsc).map((root) => buildNode(root, 0));
}

/** Accurate TPS using ONLY `generationMs` (excluding startupMs, ttftMs, toolMs — R33). */
export function selectTurnTps(
    turn: Pick<Turn, "usage" | "timing"> | undefined,
): number | undefined {
    const out = turn?.usage?.outputTokens;
    const gen = turn?.timing?.generationMs;
    return typeof out === "number" &&
        typeof gen === "number" &&
        Number.isFinite(out) &&
        Number.isFinite(gen) &&
        out > 0 &&
        gen > 0
        ? (out * 1000) / gen
        : undefined;
}

/** Filters `hiddenModels` and places favorites first in `favoriteModels` order. */
export function selectVisibleModels(
    state: ClientState,
    driverInstanceId: string,
): readonly VisibleModelEntry[] {
    const driver = state.server.drivers[driverInstanceId];
    if (!driver) return [];
    const hidden = new Set(state.ui.hiddenModels);
    const favOrder = new Map<string, number>();
    for (const fav of state.server.favoriteModels) {
        if (fav.driverInstanceId === driverInstanceId && !favOrder.has(fav.modelId))
            favOrder.set(fav.modelId, favOrder.size);
    }

    const favorites: VisibleModelEntry[] = [];
    const regular: VisibleModelEntry[] = [];
    for (const model of driver.models) {
        if (hidden.has(model.id) || hidden.has(`${driverInstanceId}:${model.id}`)) continue;
        const order = favOrder.get(model.id);
        if (order !== undefined)
            favorites.push({ driverInstanceId, model, isFavorite: true, favoriteOrder: order });
        else regular.push({ driverInstanceId, model, isFavorite: false });
    }
    return [
        ...favorites.sort((a, b) => (a.favoriteOrder ?? 0) - (b.favoriteOrder ?? 0)),
        ...regular,
    ];
}

/** Blocks send ONLY while an attachment is `"uploading"` (R07). */
export const selectDraftCanSend = (draft: ThreadDraft | undefined): boolean =>
    Boolean(draft) &&
    !draft!.attachments.some((a) => a.uploadStatus === "uploading") &&
    (draft!.text.trim().length > 0 ||
        Boolean(draft!.quote?.text.trim()) ||
        draft!.attachments.some((a) => a.uploadStatus === "ready"));

/** Groups sessions by project with pinned / unread / snoozed inbox metadata. */
export function selectGroupedSessions(
    state: ClientState,
    nowMs = Date.now(),
): readonly ProjectSessionGroup[] {
    const runningBySession = new Set<string>();
    const threadSession = new Map<string, string>();
    for (const thread of Object.values(state.server.threads)) {
        threadSession.set(thread.id, thread.sessionId);
        if (thread.status === "running") runningBySession.add(thread.sessionId);
    }
    const pendingCount = new Map<string, number>();
    for (const i of Object.values(state.server.pendingInteractions)) {
        if (i.status !== "pending") continue;
        const sid = threadSession.get(i.threadId);
        if (sid) pendingCount.set(sid, (pendingCount.get(sid) ?? 0) + 1);
    }

    const sessionsByProject = new Map<string, SessionListItem[]>();
    for (const session of Object.values(state.server.sessions)) {
        const inbox = state.server.inbox[session.id];
        const snoozedMs = inbox?.snoozedUntil ? Date.parse(inbox.snoozedUntil) : Number.NaN;
        const activeThread = session.activeThreadId
            ? state.server.threads[session.activeThreadId]
            : undefined;
        const list = sessionsByProject.get(session.projectId) ?? [];
        list.push({
            session,
            ...(activeThread ? { activeThread } : {}),
            ...(inbox ? { inbox } : {}),
            pinned: inbox?.pinned ?? false,
            unread: inbox?.unread ?? false,
            snoozed: Number.isFinite(snoozedMs) && snoozedMs > nowMs,
            ...(inbox?.snoozedUntil ? { snoozedUntil: inbox.snoozedUntil } : {}),
            ...(inbox?.groupId ? { groupId: inbox.groupId } : {}),
            ...(inbox?.groupName ? { groupName: inbox.groupName } : {}),
            pendingInteractionCount: pendingCount.get(session.id) ?? 0,
            isRunning: runningBySession.has(session.id),
        });
        sessionsByProject.set(session.projectId, list);
    }

    return Object.values(state.server.projects)
        .sort(
            (a, b) =>
                Number(Boolean(a.isScratch)) - Number(Boolean(b.isScratch)) ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.name.localeCompare(b.name),
        )
        .map((project) => {
            const sessions = (sessionsByProject.get(project.id) ?? []).sort(
                (a, b) =>
                    Number(b.pinned) - Number(a.pinned) ||
                    LIFECYCLE_RANK[a.session.lifecycle] - LIFECYCLE_RANK[b.session.lifecycle] ||
                    b.session.updatedAt.localeCompare(a.session.updatedAt) ||
                    a.session.id.localeCompare(b.session.id),
            );
            return {
                project,
                sessions,
                unreadCount: sessions.filter((s) => s.unread).length,
                pinnedCount: sessions.filter((s) => s.pinned).length,
            };
        });
}

export const selectActiveSession = (state: ClientState): Session | undefined =>
    state.ui.route.sessionId ? state.server.sessions[state.ui.route.sessionId] : undefined;

export function selectActiveThread(state: ClientState): Thread | undefined {
    if (state.ui.route.threadId) return state.server.threads[state.ui.route.threadId];
    const session = selectActiveSession(state);
    return session?.activeThreadId ? state.server.threads[session.activeThreadId] : undefined;
}

export const selectThreadDraft = (state: ClientState, threadId: string): ThreadDraft =>
    state.ui.draftsByThread[threadId] ?? EMPTY_THREAD_DRAFT;

export const selectOptimisticMessages = (
    state: ClientState,
    threadId: string,
): readonly OptimisticMessage[] => state.ui.optimisticByThread[threadId] ?? EMPTY_OPTIMISTIC;

export const selectPendingSteers = (
    state: ClientState,
    threadId: string,
): readonly PendingSteerPreview[] =>
    state.server.streamingByThread[threadId]?.pendingSteers ?? EMPTY_PENDING_STEERS;

export const selectFindQuery = (state: ClientState, paneId = "main"): string | undefined =>
    state.ui.findQueryByPane[paneId];

export const selectSessionSheet = (state: ClientState, sessionId: string): WorkspaceSheetState =>
    state.ui.sheetBySession[sessionId] ?? createDefaultSheetState();

export function selectSessionWorkspace(
    state: ClientState,
    sessionId: string,
): { readonly diff: SessionDiffUiState; readonly files: SessionFilesUiState } {
    const ws = state.ui.workspaceBySession[sessionId];
    return { diff: ws?.diff ?? EMPTY_SESSION_DIFF_UI, files: ws?.files ?? EMPTY_SESSION_FILES_UI };
}

export const selectPendingInteractionsForSession = (
    state: ClientState,
    sessionId: string,
): readonly Interaction[] =>
    Object.values(state.server.pendingInteractions)
        .filter(
            (i) =>
                i.status === "pending" && state.server.threads[i.threadId]?.sessionId === sessionId,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

export const selectPendingInteractionsForThread = (
    state: ClientState,
    threadId: string,
): readonly Interaction[] =>
    Object.values(state.server.pendingInteractions)
        .filter((i) => i.status === "pending" && i.threadId === threadId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

export function selectThreadPath(state: ClientState, threadId: string): string | undefined {
    const thread = state.server.threads[threadId];
    if (!thread) return undefined;
    const byId = new Map<string, Thread>();
    for (const c of selectSessionThreads(state, thread.sessionId)) byId.set(c.id, c);
    return safeResolvePath(thread, byId);
}
