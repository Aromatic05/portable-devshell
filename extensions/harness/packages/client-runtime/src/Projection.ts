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
    type ScheduleRecord,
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
import type { ConnectionState } from "./Transport.js";

export type TurnState = RunState;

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
    schedules: Record<string, ScheduleRecord>;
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
        schedules: {},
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
    return {
        ...state,
        connectionState,
        connectionError,
    };
}

export function setActiveThread(
    state: HarnessClientState,
    threadId: string | undefined,
): HarnessClientState {
    if (state.activeThreadId === threadId) {
        return state;
    }

    let nextThreadDetails = state.threadDetails;
    const prevId = state.activeThreadId;
    if (prevId !== undefined && prevId in nextThreadDetails) {
        const prevDetail = nextThreadDetails[prevId];
        if (prevDetail.unsubscribed !== true) {
            nextThreadDetails = {
                ...nextThreadDetails,
                [prevId]: {
                    ...prevDetail,
                    unsubscribed: true,
                },
            };
        }
    }
    if (threadId !== undefined && threadId in nextThreadDetails) {
        const nextDetail = nextThreadDetails[threadId];
        if (nextDetail.unsubscribed === true) {
            const { unsubscribed: _removed, ...rest } = nextDetail;
            nextThreadDetails = {
                ...nextThreadDetails,
                [threadId]: rest,
            };
        }
    }

    return {
        ...state,
        activeThreadId: threadId,
        threadDetails: nextThreadDetails,
    };
}

export function applyMemoriesSnapshot(
    state: HarnessClientState,
    memories: readonly MemoryRecord[],
): HarnessClientState {
    return {
        ...state,
        memories: indexById(memories),
    };
}

export function markNeedsResync(state: HarnessClientState): HarnessClientState {
    if (state.needsResync) {
        return state;
    }
    return {
        ...state,
        needsResync: true,
    };
}

export function removeThreadDetail(
    state: HarnessClientState,
    threadId: string,
): HarnessClientState {
    if (!(threadId in state.threadDetails)) {
        return state;
    }
    const nextDetails: Record<string, ThreadDetailState> = { ...state.threadDetails };
    delete nextDetails[threadId];
    return {
        ...state,
        threadDetails: nextDetails,
    };
}

function indexById<T extends { id: string }>(items: readonly T[]): Record<string, T> {
    const record: Record<string, T> = {};
    for (const item of items) {
        record[item.id] = item;
    }
    return record;
}

function indexSessions(sessions: readonly SessionRecord[]): Record<string, SessionRecord> {
    const record: Record<string, SessionRecord> = {};
    for (const session of sessions) {
        record[session.sid] = session;
    }
    return record;
}

function countPendingApprovalsForThread(
    pendingApprovals: Readonly<Record<string, ApprovalRecord>>,
    threadId: string,
): number {
    let count = 0;
    for (const approval of Object.values(pendingApprovals)) {
        if (approval.threadId === threadId && approval.status === "pending") {
            count += 1;
        }
    }
    return count;
}

function upsertPendingQuestion(
    questions: readonly UserQuestionRecord[],
    question: UserQuestionRecord,
): readonly UserQuestionRecord[] {
    if (question.status !== "pending") {
        return removePendingQuestion(questions, question.id);
    }
    const index = questions.findIndex((existing) => existing.id === question.id);
    if (index === -1) {
        return [...questions, question];
    }
    const next = [...questions];
    next[index] = question;
    return next;
}

function removePendingQuestion(
    questions: readonly UserQuestionRecord[],
    questionId: string,
): readonly UserQuestionRecord[] {
    const next = questions.filter((existing) => existing.id !== questionId);
    return next.length === questions.length ? questions : next;
}

export function getTurnState(
    detail: ThreadDetailState | undefined,
    turnId: string,
): TurnState | undefined {
    if (detail === undefined) {
        return undefined;
    }
    const turn = detail.turns.find((candidate) => candidate.id === turnId);
    if (turn !== undefined) {
        return turn.state;
    }
    const queued = detail.queuedTurns.find((candidate) => candidate.id === turnId);
    if (queued !== undefined) {
        return queued.state;
    }
    return undefined;
}

function isActiveRunState(runState: RunState): boolean {
    return (
        runState === "queued" ||
        runState === "starting" ||
        runState === "running" ||
        runState === "waiting_approval" ||
        runState === "settling"
    );
}

export function applyShellSnapshot(
    state: HarnessClientState,
    snapshot: ShellSnapshot,
): HarnessClientState {
    const logChanged = state.eventLogId !== undefined && state.eventLogId !== snapshot.eventLogId;
    if (!logChanged && !state.needsResync && state.shellHydrated && state.shellSeq > snapshot.seq) {
        return state;
    }

    const nextThreadDetails: Record<string, ThreadDetailState> = {};
    for (const [threadId, detail] of Object.entries(state.threadDetails)) {
        if (detail.eventLogId === snapshot.eventLogId) {
            nextThreadDetails[threadId] = detail;
        }
    }

    const nextThreads: Record<string, ThreadRecord> = {};
    if (!logChanged && state.activeThreadId !== undefined) {
        // Keep only the actively subscribed thread (if its detail cache is active)
        // and its direct children; never blindly preserve stale non-active child threads.
        const activeHasDetail = state.activeThreadId in nextThreadDetails;
        for (const [threadId, existing] of Object.entries(state.threads)) {
            if (
                activeHasDetail &&
                (threadId === state.activeThreadId ||
                    existing.parentThreadId === state.activeThreadId)
            ) {
                nextThreads[threadId] = existing;
            }
        }
    }
    for (const thread of snapshot.threads) {
        nextThreads[thread.id] = thread;
    }

    return {
        ...state,
        eventLogId: snapshot.eventLogId,
        shellSeq:
            logChanged || state.needsResync || !state.shellHydrated
                ? snapshot.seq
                : Math.max(state.shellSeq, snapshot.seq),
        shellHydrated: true,
        needsResync: false,
        projects: indexById(snapshot.projects),
        sessions: indexSessions(snapshot.sessions),
        threads: nextThreads,
        drivers: [...snapshot.drivers],
        instances: [...snapshot.instances],
        channels: [...snapshot.channels],
        schedules:
            snapshot.schedules !== undefined
                ? indexById(snapshot.schedules)
                : logChanged
                  ? {}
                  : state.schedules,
        favoriteModels:
            snapshot.favoriteModels !== undefined
                ? [...snapshot.favoriteModels]
                : logChanged
                  ? []
                  : state.favoriteModels,
        skills:
            snapshot.skills !== undefined ? [...snapshot.skills] : logChanged ? [] : state.skills,
        globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, ...(snapshot.globalSettings ?? {}) },
        bots: [...(snapshot.bots ?? [])],
        botAdapters: [...(snapshot.botAdapters ?? [])],
        triggers:
            snapshot.triggers !== undefined
                ? [...snapshot.triggers]
                : logChanged
                  ? []
                  : state.triggers,
        channelBindings:
            snapshot.channelBindings !== undefined
                ? [...snapshot.channelBindings]
                : logChanged
                  ? []
                  : state.channelBindings,
        controlConnected: snapshot.controlConnected,
        pendingApprovals: indexById(snapshot.pendingApprovals),
        pendingQuestions:
            snapshot.pendingQuestions !== undefined
                ? snapshot.pendingQuestions.filter((question) => question.status === "pending")
                : logChanged
                  ? []
                  : state.pendingQuestions,
        memories: logChanged ? {} : state.memories,
        boardPosts: logChanged ? {} : state.boardPosts,
        threadDetails: nextThreadDetails,
    };
}

export function applyThreadSnapshot(
    state: HarnessClientState,
    snapshot: ThreadDetailSnapshot,
): HarnessClientState {
    const logChanged = state.eventLogId !== undefined && state.eventLogId !== snapshot.eventLogId;
    const existing = state.threadDetails[snapshot.thread.id];
    const isStaleDetail =
        existing !== undefined &&
        !logChanged &&
        !state.needsResync &&
        existing.eventLogId === snapshot.eventLogId &&
        existing.seq > snapshot.seq;

    if (isStaleDetail) {
        const shouldBeUnsubscribed =
            state.activeThreadId !== undefined && state.activeThreadId !== snapshot.thread.id;
        let nextDetail = existing;
        if (shouldBeUnsubscribed && existing.unsubscribed !== true) {
            nextDetail = { ...existing, unsubscribed: true };
        } else if (!shouldBeUnsubscribed && existing.unsubscribed === true) {
            const { unsubscribed: _removed, ...rest } = existing;
            nextDetail = rest;
        }

        let nextThreads = state.threads;
        if (!(snapshot.thread.id in nextThreads)) {
            nextThreads = {
                ...nextThreads,
                [snapshot.thread.id]: snapshot.thread,
            };
        }
        for (const child of snapshot.children) {
            if (!(child.id in nextThreads)) {
                if (nextThreads === state.threads) {
                    nextThreads = { ...state.threads };
                }
                nextThreads[child.id] = child;
            }
        }

        if (nextDetail === existing && nextThreads === state.threads) {
            return state;
        }
        return {
            ...state,
            threads: nextThreads,
            threadDetails:
                nextDetail === existing
                    ? state.threadDetails
                    : {
                          ...state.threadDetails,
                          [snapshot.thread.id]: nextDetail,
                      },
        };
    }

    const nextThreads: Record<string, ThreadRecord> = {
        ...state.threads,
        [snapshot.thread.id]: snapshot.thread,
    };
    for (const child of snapshot.children) {
        nextThreads[child.id] = child;
    }

    const nextApprovals: Record<string, ApprovalRecord> = {};
    for (const [id, approval] of Object.entries(state.pendingApprovals)) {
        if (approval.threadId !== snapshot.thread.id) {
            nextApprovals[id] = approval;
        }
    }
    for (const approval of snapshot.pendingApprovals) {
        if (approval.status === "pending") {
            nextApprovals[approval.id] = approval;
        }
    }

    const threadPendingQuestions =
        snapshot.pendingQuestions !== undefined
            ? snapshot.pendingQuestions.filter((question) => question.status === "pending")
            : undefined;
    const nextPendingQuestions =
        threadPendingQuestions !== undefined
            ? [
                  ...state.pendingQuestions.filter(
                      (question) => question.threadId !== snapshot.thread.id,
                  ),
                  ...threadPendingQuestions,
              ]
            : state.pendingQuestions;

    const nextTriggers =
        snapshot.triggers !== undefined
            ? [
                  ...state.triggers.filter((trigger) => trigger.threadId !== snapshot.thread.id),
                  ...snapshot.triggers,
              ]
            : state.triggers;
    const nextChannelBindings =
        snapshot.channelBindings !== undefined
            ? [
                  ...state.channelBindings.filter(
                      (binding) => binding.threadId !== snapshot.thread.id,
                  ),
                  ...snapshot.channelBindings,
              ]
            : state.channelBindings;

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
            state.pendingQuestions.filter(
                (question) =>
                    question.threadId === snapshot.thread.id && question.status === "pending",
            ),
        triggers:
            snapshot.triggers !== undefined
                ? [...snapshot.triggers]
                : state.triggers.filter((trigger) => trigger.threadId === snapshot.thread.id),
        channelBindings:
            snapshot.channelBindings !== undefined
                ? [...snapshot.channelBindings]
                : state.channelBindings.filter(
                      (binding) => binding.threadId === snapshot.thread.id,
                  ),
        planSteps:
            snapshot.planSteps !== undefined
                ? [...snapshot.planSteps]
                : [...(snapshot.thread.planSteps ?? [])],
        ...(snapshot.toolSurfaceStats !== undefined
            ? { toolSurfaceStats: snapshot.toolSurfaceStats }
            : {}),
        ...(state.activeThreadId !== undefined && state.activeThreadId !== snapshot.thread.id
            ? { unsubscribed: true }
            : {}),
    };

    return {
        ...state,
        eventLogId: state.eventLogId ?? snapshot.eventLogId,
        needsResync: state.needsResync || logChanged,
        threads: nextThreads,
        pendingApprovals: nextApprovals,
        pendingQuestions: nextPendingQuestions,
        triggers: nextTriggers,
        channelBindings: nextChannelBindings,
        threadDetails: {
            ...state.threadDetails,
            [snapshot.thread.id]: detail,
        },
    };
}

function resolveEventThreadId(envelope: StoredEventEnvelope): string | undefined {
    const event = envelope.event;
    switch (event.type) {
        case "thread.created":
        case "thread.updated":
            return event.thread.id;
        case "thread.terminated":
        case "thread.deleted":
        case "thread.rolled_back":
        case "thread.commands_updated":
        case "thread.usage_updated":
        case "thread.plan_updated":
            return event.threadId;
        case "triggers.updated":
        case "channel_bindings.updated":
            return event.threadId ?? envelope.threadId;
        case "turn.started":
        case "turn.queued":
        case "turn.completed":
            return event.turn.threadId;
        case "turn.dequeued":
        case "turn.state_changed":
        case "item.delta":
        case "checkpoint.recorded":
        case "diff.updated":
        case "diff.comment_resolved":
        case "diff.comment_updated":
        case "diff.comment_deleted":
            return event.threadId;
        case "permissions.updated":
            return event.threadId;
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
        default:
            return envelope.threadId;
    }
}

function upsertTurn(turns: readonly TurnRecord[], turn: TurnRecord): TurnRecord[] {
    const index = turns.findIndex((existing) => existing.id === turn.id);
    if (index === -1) {
        return [...turns, turn];
    }
    const next = [...turns];
    next[index] = turn;
    return next;
}

function upsertStepItem(items: readonly StepItem[], item: StepItem): StepItem[] {
    const index = items.findIndex((existing) => existing.id === item.id);
    if (index === -1) {
        return [...items, item];
    }
    const next = [...items];
    next[index] = item;
    return next;
}

export const MAX_TOOL_OUTPUT_CHARS = 512 * 1024;

function appendCappedToolOutput(existing: string | undefined, delta: string): string {
    const combined = `${existing ?? ""}${delta}`;
    if (combined.length <= MAX_TOOL_OUTPUT_CHARS) {
        return combined;
    }
    const prefix = "[…earlier output truncated]\n";
    const keepLen = Math.max(0, MAX_TOOL_OUTPUT_CHARS - prefix.length);
    return `${prefix}${combined.slice(combined.length - keepLen)}`;
}

function applyItemDeltaToItem(
    item: StepItem,
    event: Extract<HarnessEvent, { type: "item.delta" }>,
): StepItem {
    switch (item.kind) {
        case "assistant_message":
        case "thinking": {
            const nextText =
                event.field === "text" && event.delta !== undefined
                    ? `${item.text}${event.delta}`
                    : item.text;
            const nextStreaming = event.streaming !== undefined ? event.streaming : item.streaming;
            if (nextText === item.text && nextStreaming === item.streaming) {
                return item;
            }
            return {
                ...item,
                text: nextText,
                streaming: nextStreaming,
            };
        }
        case "user_message":
        case "system_notice": {
            if (event.field === "text" && event.delta !== undefined) {
                return {
                    ...item,
                    text: `${item.text}${event.delta}`,
                };
            }
            return item;
        }
        case "tool_call": {
            const nextOutput =
                (event.field === "output" || event.field === "text") && event.delta !== undefined
                    ? appendCappedToolOutput(
                          event.replace === true ? undefined : item.output,
                          event.delta,
                      )
                    : item.output;
            const nextStatus = event.status !== undefined ? event.status : item.status;
            const nextError =
                event.error !== undefined
                    ? event.error
                    : event.field === "error" && event.delta !== undefined
                      ? `${item.error ?? ""}${event.delta}`
                      : item.error;
            const nextDurationMs =
                event.durationMs !== undefined ? event.durationMs : item.durationMs;

            if (
                nextOutput === item.output &&
                nextStatus === item.status &&
                nextError === item.error &&
                nextDurationMs === item.durationMs
            ) {
                return item;
            }
            return {
                ...item,
                output: nextOutput,
                status: nextStatus,
                error: nextError,
                durationMs: nextDurationMs,
            };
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
    switch (event.type) {
        case "turn.started": {
            const queuedTurns = detail.queuedTurns.some((turn) => turn.id === event.turn.id)
                ? detail.queuedTurns.filter((turn) => turn.id !== event.turn.id)
                : detail.queuedTurns;
            return {
                ...detail,
                seq: envelope.seq,
                turns: upsertTurn(detail.turns, event.turn),
                queuedTurns,
            };
        }
        case "turn.completed": {
            return {
                ...detail,
                seq: envelope.seq,
                turns: upsertTurn(detail.turns, event.turn),
            };
        }
        case "turn.queued": {
            return {
                ...detail,
                seq: envelope.seq,
                queuedTurns: upsertTurn(detail.queuedTurns, event.turn),
            };
        }
        case "turn.dequeued": {
            if (event.reason === "edited" && event.newInputText !== undefined) {
                const nextInputText = event.newInputText;
                let changed = false;
                const queuedTurns = detail.queuedTurns.map((turn) => {
                    if (turn.id !== event.turnId) {
                        return turn;
                    }
                    changed = true;
                    return {
                        ...turn,
                        inputText: nextInputText,
                    };
                });
                return {
                    ...detail,
                    seq: envelope.seq,
                    queuedTurns: changed ? queuedTurns : detail.queuedTurns,
                };
            }
            const queuedTurns = detail.queuedTurns.filter((turn) => turn.id !== event.turnId);
            return {
                ...detail,
                seq: envelope.seq,
                queuedTurns:
                    queuedTurns.length === detail.queuedTurns.length
                        ? detail.queuedTurns
                        : queuedTurns,
            };
        }
        case "thread.rolled_back": {
            const removedTurns = new Set(event.removedTurnIds);
            const removedItems = new Set(event.removedItemIds);
            const turns =
                removedTurns.size > 0
                    ? detail.turns.filter((turn) => !removedTurns.has(turn.id))
                    : detail.turns;
            const queuedTurns =
                removedTurns.size > 0
                    ? detail.queuedTurns.filter((turn) => !removedTurns.has(turn.id))
                    : detail.queuedTurns;
            const items =
                removedItems.size > 0
                    ? detail.items.filter((item) => !removedItems.has(item.id))
                    : detail.items;
            return {
                ...detail,
                seq: envelope.seq,
                turns,
                queuedTurns,
                items,
            };
        }
        case "turn.state_changed": {
            let changed = false;
            const turns = detail.turns.map((turn) => {
                if (turn.id !== event.turnId) {
                    return turn;
                }
                changed = true;
                return {
                    ...turn,
                    state: event.state,
                    ...(event.error !== undefined ? { error: event.error } : {}),
                };
            });
            return {
                ...detail,
                seq: envelope.seq,
                turns: changed ? turns : detail.turns,
            };
        }
        case "item.appended": {
            return {
                ...detail,
                seq: envelope.seq,
                items: upsertStepItem(detail.items, event.item),
            };
        }
        case "item.delta": {
            const index = detail.items.findIndex((item) => item.id === event.itemId);
            if (index === -1) {
                return {
                    ...detail,
                    seq: envelope.seq,
                };
            }
            const existing = detail.items[index];
            const updated = applyItemDeltaToItem(existing, event);
            if (updated === existing) {
                return {
                    ...detail,
                    seq: envelope.seq,
                };
            }
            const items = [...detail.items];
            items[index] = updated;
            return {
                ...detail,
                seq: envelope.seq,
                items,
            };
        }
        case "approval.resolved": {
            let changed = false;
            const items = detail.items.map((item) => {
                if (item.kind !== "approval" || item.approvalId !== event.approval.id) {
                    return item;
                }
                changed = true;
                return {
                    ...item,
                    status: event.approval.status,
                    decision: event.approval.decision,
                    resolvedAt: event.approval.resolvedAt,
                };
            });
            return {
                ...detail,
                seq: envelope.seq,
                items: changed ? items : detail.items,
            };
        }
        case "question.requested": {
            return {
                ...detail,
                seq: envelope.seq,
                pendingQuestions: upsertPendingQuestion(detail.pendingQuestions, event.question),
            };
        }
        case "question.resolved": {
            return {
                ...detail,
                seq: envelope.seq,
                pendingQuestions: removePendingQuestion(detail.pendingQuestions, event.question.id),
            };
        }
        case "checkpoint.recorded": {
            let changed = false;
            const turns = detail.turns.map((turn) => {
                if (turn.id !== event.turnId) {
                    return turn;
                }
                changed = true;
                return {
                    ...turn,
                    checkpointRef: event.checkpointRef,
                };
            });
            return {
                ...detail,
                seq: envelope.seq,
                turns: changed ? turns : detail.turns,
            };
        }
        case "diff.updated": {
            return {
                ...detail,
                seq: envelope.seq,
                diff: [...event.files],
            };
        }
        case "diff.comment_added": {
            const index = detail.diffComments.findIndex(
                (comment) => comment.id === event.comment.id,
            );
            const diffComments =
                index === -1
                    ? [...detail.diffComments, event.comment]
                    : detail.diffComments.map((comment, idx) =>
                          idx === index ? event.comment : comment,
                      );
            return {
                ...detail,
                seq: envelope.seq,
                diffComments,
            };
        }
        case "diff.comment_resolved": {
            let changed = false;
            const diffComments = detail.diffComments.map((comment) => {
                if (comment.id !== event.commentId) {
                    return comment;
                }
                changed = true;
                return {
                    ...comment,
                    resolved: event.resolved,
                };
            });
            return {
                ...detail,
                seq: envelope.seq,
                diffComments: changed ? diffComments : detail.diffComments,
            };
        }
        case "diff.comment_updated": {
            let changed = false;
            const diffComments = detail.diffComments.map((comment) => {
                if (comment.id !== event.commentId) {
                    return comment;
                }
                changed = true;
                return {
                    ...comment,
                    body: event.body,
                };
            });
            return {
                ...detail,
                seq: envelope.seq,
                diffComments: changed ? diffComments : detail.diffComments,
            };
        }
        case "diff.comment_deleted": {
            const diffComments = detail.diffComments.filter(
                (comment) => comment.id !== event.commentId,
            );
            return {
                ...detail,
                seq: envelope.seq,
                diffComments:
                    diffComments.length === detail.diffComments.length
                        ? detail.diffComments
                        : diffComments,
            };
        }
        case "thread.terminated": {
            return {
                ...detail,
                seq: envelope.seq,
                queuedTurns: detail.queuedTurns.length === 0 ? detail.queuedTurns : [],
            };
        }
        case "permissions.updated": {
            if (event.rules === undefined) {
                return {
                    ...detail,
                    seq: envelope.seq,
                };
            }
            return {
                ...detail,
                seq: envelope.seq,
                permissionRules: [...event.rules],
            };
        }
        case "thread.commands_updated": {
            return {
                ...detail,
                seq: envelope.seq,
                availableCommands: [...event.commands],
            };
        }
        case "triggers.updated": {
            return {
                ...detail,
                seq: envelope.seq,
                triggers: [...event.triggers],
            };
        }
        case "channel_bindings.updated": {
            return {
                ...detail,
                seq: envelope.seq,
                channelBindings: [...event.bindings],
            };
        }
        case "thread.plan_updated": {
            return {
                ...detail,
                seq: envelope.seq,
                planSteps: [...event.steps],
            };
        }
        default: {
            return {
                ...detail,
                seq: envelope.seq,
            };
        }
    }
}

function applyShellEvent(
    state: HarnessClientState,
    envelope: StoredEventEnvelope,
): HarnessClientState {
    const event = envelope.event;
    switch (event.type) {
        case "project.upserted": {
            return {
                ...state,
                projects: {
                    ...state.projects,
                    [event.project.id]: event.project,
                },
            };
        }
        case "project.deleted": {
            const hasProject = event.projectId in state.projects;
            const deletedThreadIds = new Set<string>();
            for (const [id, thread] of Object.entries(state.threads)) {
                if (thread.projectId === event.projectId) {
                    deletedThreadIds.add(id);
                }
            }
            const deletedSids = new Set<string>();
            for (const [sid, session] of Object.entries(state.sessions)) {
                if (session.projectId === event.projectId) {
                    deletedSids.add(sid);
                }
            }

            let threadsChanged = false;
            const nextThreads: Record<string, ThreadRecord> = {};
            for (const [id, thread] of Object.entries(state.threads)) {
                if (deletedThreadIds.has(id)) {
                    threadsChanged = true;
                } else {
                    nextThreads[id] = thread;
                }
            }

            let detailsChanged = false;
            const nextDetails: Record<string, ThreadDetailState> = {};
            for (const [id, detail] of Object.entries(state.threadDetails)) {
                if (deletedThreadIds.has(id)) {
                    detailsChanged = true;
                } else {
                    nextDetails[id] = detail;
                }
            }

            let sessionsChanged = false;
            const nextSessions: Record<string, SessionRecord> = {};
            for (const [sid, session] of Object.entries(state.sessions)) {
                if (deletedSids.has(sid)) {
                    sessionsChanged = true;
                } else {
                    nextSessions[sid] = session;
                }
            }

            let approvalsChanged = false;
            const nextApprovals: Record<string, ApprovalRecord> = {};
            for (const [id, approval] of Object.entries(state.pendingApprovals)) {
                if (deletedThreadIds.has(approval.threadId)) {
                    approvalsChanged = true;
                } else {
                    nextApprovals[id] = approval;
                }
            }

            const nextPendingQuestions = state.pendingQuestions.filter(
                (question) => !deletedThreadIds.has(question.threadId),
            );
            const questionsChanged = nextPendingQuestions.length !== state.pendingQuestions.length;

            let schedulesChanged = false;
            const nextSchedules: Record<string, ScheduleRecord> = {};
            for (const [id, schedule] of Object.entries(state.schedules)) {
                if (schedule.projectId === event.projectId) {
                    schedulesChanged = true;
                } else {
                    nextSchedules[id] = schedule;
                }
            }

            let memoriesChanged = false;
            const nextMemories: Record<string, MemoryRecord> = {};
            for (const [id, memory] of Object.entries(state.memories)) {
                if (
                    memory.projectId === event.projectId ||
                    (memory.threadId !== undefined && deletedThreadIds.has(memory.threadId))
                ) {
                    memoriesChanged = true;
                } else {
                    nextMemories[id] = memory;
                }
            }

            let boardPostsChanged = false;
            const nextBoardPosts: Record<string, BoardPostRecord[]> = {};
            for (const [sid, posts] of Object.entries(state.boardPosts)) {
                if (deletedSids.has(sid)) {
                    boardPostsChanged = true;
                } else {
                    nextBoardPosts[sid] = posts;
                }
            }

            const nextTriggers = state.triggers.filter(
                (trigger) => !deletedThreadIds.has(trigger.threadId),
            );
            const triggersChanged = nextTriggers.length !== state.triggers.length;

            const nextChannelBindings = state.channelBindings.filter(
                (binding) => !deletedThreadIds.has(binding.threadId),
            );
            const bindingsChanged = nextChannelBindings.length !== state.channelBindings.length;

            const clearActive =
                state.activeThreadId !== undefined && deletedThreadIds.has(state.activeThreadId);

            if (
                !hasProject &&
                !threadsChanged &&
                !detailsChanged &&
                !sessionsChanged &&
                !approvalsChanged &&
                !questionsChanged &&
                !schedulesChanged &&
                !memoriesChanged &&
                !boardPostsChanged &&
                !triggersChanged &&
                !bindingsChanged &&
                !clearActive
            ) {
                return state;
            }

            let nextProjects = state.projects;
            if (hasProject) {
                nextProjects = { ...state.projects };
                delete nextProjects[event.projectId];
            }

            return {
                ...state,
                projects: nextProjects,
                threads: threadsChanged ? nextThreads : state.threads,
                threadDetails: detailsChanged ? nextDetails : state.threadDetails,
                sessions: sessionsChanged ? nextSessions : state.sessions,
                pendingApprovals: approvalsChanged ? nextApprovals : state.pendingApprovals,
                pendingQuestions: questionsChanged ? nextPendingQuestions : state.pendingQuestions,
                schedules: schedulesChanged ? nextSchedules : state.schedules,
                memories: memoriesChanged ? nextMemories : state.memories,
                boardPosts: boardPostsChanged ? nextBoardPosts : state.boardPosts,
                triggers: triggersChanged ? nextTriggers : state.triggers,
                channelBindings: bindingsChanged ? nextChannelBindings : state.channelBindings,
                ...(clearActive ? { activeThreadId: undefined } : {}),
            };
        }
        case "session.created":
        case "session.updated": {
            return {
                ...state,
                sessions: {
                    ...state.sessions,
                    [event.session.sid]: event.session,
                },
            };
        }
        case "thread.created":
        case "thread.updated": {
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.thread.id]: event.thread,
                },
            };
        }
        case "thread.terminated": {
            const existing = state.threads[event.threadId];
            if (existing === undefined) {
                return state;
            }
            const nextRunState: RunState = isActiveRunState(existing.runState)
                ? "aborted"
                : existing.runState;
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.threadId]: {
                        ...existing,
                        lifecycle: "terminated",
                        runState: nextRunState,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "thread.deleted": {
            const hasThread = event.threadId in state.threads;
            const hasDetail = event.threadId in state.threadDetails;
            const isActive = state.activeThreadId === event.threadId;

            let approvalsChanged = false;
            const pendingApprovals: Record<string, ApprovalRecord> = {};
            for (const [id, approval] of Object.entries(state.pendingApprovals)) {
                if (approval.threadId === event.threadId) {
                    approvalsChanged = true;
                } else {
                    pendingApprovals[id] = approval;
                }
            }

            const nextPendingQuestions = state.pendingQuestions.filter(
                (question) => question.threadId !== event.threadId,
            );
            const questionsChanged = nextPendingQuestions.length !== state.pendingQuestions.length;

            let memoriesChanged = false;
            const nextMemories: Record<string, MemoryRecord> = {};
            for (const [id, memory] of Object.entries(state.memories)) {
                if (memory.threadId === event.threadId) {
                    memoriesChanged = true;
                } else {
                    nextMemories[id] = memory;
                }
            }

            const nextTriggers = state.triggers.filter(
                (trigger) => trigger.threadId !== event.threadId,
            );
            const triggersChanged = nextTriggers.length !== state.triggers.length;

            const nextChannelBindings = state.channelBindings.filter(
                (binding) => binding.threadId !== event.threadId,
            );
            const bindingsChanged = nextChannelBindings.length !== state.channelBindings.length;

            if (
                !hasThread &&
                !hasDetail &&
                !isActive &&
                !approvalsChanged &&
                !questionsChanged &&
                !memoriesChanged &&
                !triggersChanged &&
                !bindingsChanged
            ) {
                return state;
            }

            let nextThreads = state.threads;
            if (hasThread) {
                nextThreads = { ...state.threads };
                delete nextThreads[event.threadId];
            }

            let nextDetails = state.threadDetails;
            if (hasDetail) {
                nextDetails = { ...state.threadDetails };
                delete nextDetails[event.threadId];
            }

            return {
                ...state,
                threads: nextThreads,
                threadDetails: nextDetails,
                pendingApprovals: approvalsChanged ? pendingApprovals : state.pendingApprovals,
                pendingQuestions: questionsChanged ? nextPendingQuestions : state.pendingQuestions,
                memories: memoriesChanged ? nextMemories : state.memories,
                triggers: triggersChanged ? nextTriggers : state.triggers,
                channelBindings: bindingsChanged ? nextChannelBindings : state.channelBindings,
                ...(isActive ? { activeThreadId: undefined } : {}),
            };
        }
        case "thread.rolled_back": {
            const existing = state.threads[event.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.threadId]: {
                        ...existing,
                        lastTurnId: event.targetTurnId.length > 0 ? event.targetTurnId : undefined,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "turn.started": {
            const existing = state.threads[event.turn.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.turn.threadId]: {
                        ...existing,
                        runState: event.turn.state,
                        lastTurnId: event.turn.id,
                        lastActivity: event.turn.startedAt,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "turn.state_changed": {
            const existing = state.threads[event.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.threadId]: {
                        ...existing,
                        runState: event.state,
                        lastTurnId: event.turnId,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "turn.completed": {
            const existing = state.threads[event.turn.threadId];
            if (existing === undefined) {
                return state;
            }
            const usage = event.turn.tokenUsage;
            let tokenPatch: Partial<ThreadRecord> = {};
            if (usage !== undefined) {
                const driverEntry = state.drivers.find(
                    (entry) => entry.config.id === existing.driverInstanceId,
                );
                const cachedExcludedFromInput =
                    existing.driverKind === "claude" ||
                    (existing.driverKind === "native" &&
                        driverEntry?.config.apiProtocol === "anthropic-messages");
                const turnTokenDelta =
                    usage.inputTokens +
                    usage.outputTokens +
                    (cachedExcludedFromInput ? (usage.cachedTokens ?? 0) : 0);
                tokenPatch = {
                    ...(turnTokenDelta > 0
                        ? { totalTokens: (existing.totalTokens ?? 0) + turnTokenDelta }
                        : {}),
                    latestInputTokens: usage.inputTokens,
                    ...(usage.cachedTokens !== undefined
                        ? { latestCachedTokens: usage.cachedTokens }
                        : {}),
                    latestOutputTokens: usage.outputTokens,
                };
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.turn.threadId]: {
                        ...existing,
                        ...tokenPatch,
                        runState: event.turn.state,
                        lastTurnId: event.turn.id,
                        lastActivity: event.turn.finishedAt ?? envelope.timestamp,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "item.appended": {
            const existing = state.threads[event.item.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.item.threadId]: {
                        ...existing,
                        lastActivity: event.item.createdAt,
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "approval.requested": {
            const pendingApprovals: Record<string, ApprovalRecord> = {
                ...state.pendingApprovals,
            };
            if (event.approval.status === "pending") {
                pendingApprovals[event.approval.id] = event.approval;
            }
            const existingThread = state.threads[event.approval.threadId];
            const threads =
                existingThread === undefined
                    ? state.threads
                    : {
                          ...state.threads,
                          [event.approval.threadId]: {
                              ...existingThread,
                              pendingApprovalCount: countPendingApprovalsForThread(
                                  pendingApprovals,
                                  event.approval.threadId,
                              ),
                              updatedAt: envelope.timestamp,
                          },
                      };
            return {
                ...state,
                pendingApprovals,
                threads,
            };
        }
        case "approval.resolved": {
            const pendingApprovals: Record<string, ApprovalRecord> = {
                ...state.pendingApprovals,
            };
            delete pendingApprovals[event.approval.id];
            const existingThread = state.threads[event.approval.threadId];
            const threads =
                existingThread === undefined
                    ? state.threads
                    : {
                          ...state.threads,
                          [event.approval.threadId]: {
                              ...existingThread,
                              pendingApprovalCount: countPendingApprovalsForThread(
                                  pendingApprovals,
                                  event.approval.threadId,
                              ),
                              updatedAt: envelope.timestamp,
                          },
                      };
            return {
                ...state,
                pendingApprovals,
                threads,
            };
        }
        case "question.requested": {
            return {
                ...state,
                pendingQuestions: upsertPendingQuestion(state.pendingQuestions, event.question),
            };
        }
        case "question.resolved": {
            const nextPendingQuestions = removePendingQuestion(
                state.pendingQuestions,
                event.question.id,
            );
            if (nextPendingQuestions === state.pendingQuestions) {
                return state;
            }
            return {
                ...state,
                pendingQuestions: nextPendingQuestions,
            };
        }
        case "memory.upserted": {
            return {
                ...state,
                memories: {
                    ...state.memories,
                    [event.memory.id]: event.memory,
                },
            };
        }
        case "memory.deleted": {
            if (!(event.memoryId in state.memories)) {
                return state;
            }
            const memories = { ...state.memories };
            delete memories[event.memoryId];
            return {
                ...state,
                memories,
            };
        }
        case "board.posted": {
            const existing = state.boardPosts[event.post.sid] ?? [];
            if (existing.some((post) => post.id === event.post.id)) {
                return state;
            }
            return {
                ...state,
                boardPosts: {
                    ...state.boardPosts,
                    [event.post.sid]: [...existing, event.post],
                },
            };
        }
        case "drivers.updated": {
            return {
                ...state,
                drivers: [...event.drivers],
            };
        }
        case "schedules.updated": {
            return {
                ...state,
                schedules: indexById(event.schedules),
            };
        }
        case "permissions.updated": {
            let nextThreads = state.threads;
            if (
                event.threadId !== undefined &&
                (event.approvalProfile !== undefined || event.boundary !== undefined)
            ) {
                const existingThread = state.threads[event.threadId];
                if (existingThread !== undefined) {
                    nextThreads = {
                        ...state.threads,
                        [event.threadId]: {
                            ...existingThread,
                            ...(event.approvalProfile !== undefined
                                ? { approvalProfile: event.approvalProfile }
                                : {}),
                            ...(event.boundary !== undefined
                                ? { capabilityBoundary: event.boundary }
                                : {}),
                            updatedAt: envelope.timestamp,
                        },
                    };
                }
            }

            let nextProjects = state.projects;
            if (event.projectId !== undefined && event.rules !== undefined) {
                const existingProject = state.projects[event.projectId];
                if (existingProject !== undefined) {
                    if (event.threadId === undefined) {
                        nextProjects = {
                            ...state.projects,
                            [event.projectId]: {
                                ...existingProject,
                                approvalRules: [...event.rules],
                                updatedAt: envelope.timestamp,
                            },
                        };
                    } else if (event.rules.some((rule) => rule.scope === "project")) {
                        nextProjects = {
                            ...state.projects,
                            [event.projectId]: {
                                ...existingProject,
                                approvalRules: event.rules.filter(
                                    (rule) => rule.scope === "project",
                                ),
                                updatedAt: envelope.timestamp,
                            },
                        };
                    }
                }
            }

            if (nextThreads === state.threads && nextProjects === state.projects) {
                return state;
            }
            return {
                ...state,
                threads: nextThreads,
                projects: nextProjects,
            };
        }
        case "favorites.updated": {
            return {
                ...state,
                favoriteModels: [...event.favoriteModels],
            };
        }
        case "instances.updated": {
            return {
                ...state,
                instances: [...event.instances],
                controlConnected: event.controlConnected,
            };
        }
        case "thread.usage_updated": {
            const existing = state.threads[event.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.threadId]: {
                        ...existing,
                        ...(event.contextWindow !== undefined
                            ? { contextWindow: event.contextWindow }
                            : {}),
                        ...(event.totalTokens !== undefined
                            ? { totalTokens: event.totalTokens }
                            : {}),
                        ...(event.latestInputTokens !== undefined
                            ? { latestInputTokens: event.latestInputTokens }
                            : {}),
                        ...(event.latestCachedTokens !== undefined
                            ? { latestCachedTokens: event.latestCachedTokens }
                            : {}),
                        ...(event.latestOutputTokens !== undefined
                            ? { latestOutputTokens: event.latestOutputTokens }
                            : {}),
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "settings.updated": {
            return {
                ...state,
                globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, ...event.settings },
            };
        }
        case "bots.updated": {
            return {
                ...state,
                bots: [...event.bots],
            };
        }
        case "triggers.updated": {
            const nextTriggers =
                event.threadId !== undefined
                    ? [
                          ...state.triggers.filter(
                              (trigger) => trigger.threadId !== event.threadId,
                          ),
                          ...event.triggers,
                      ]
                    : [...event.triggers];
            let nextThreadDetails = state.threadDetails;
            if (event.threadId === undefined) {
                const updated: Record<string, ThreadDetailState> = {};
                let changed = false;
                for (const [tid, detail] of Object.entries(state.threadDetails)) {
                    const threadTriggers = event.triggers.filter((t) => t.threadId === tid);
                    updated[tid] = { ...detail, triggers: threadTriggers };
                    changed = true;
                }
                if (changed) {
                    nextThreadDetails = updated;
                }
            }
            return {
                ...state,
                triggers: nextTriggers,
                threadDetails: nextThreadDetails,
            };
        }
        case "channel_bindings.updated": {
            const nextBindings =
                event.threadId !== undefined
                    ? [
                          ...state.channelBindings.filter(
                              (binding) => binding.threadId !== event.threadId,
                          ),
                          ...event.bindings,
                      ]
                    : [...event.bindings];
            let nextThreadDetails = state.threadDetails;
            if (event.threadId === undefined) {
                const updated: Record<string, ThreadDetailState> = {};
                let changed = false;
                for (const [tid, detail] of Object.entries(state.threadDetails)) {
                    const threadBindings = event.bindings.filter((b) => b.threadId === tid);
                    updated[tid] = { ...detail, channelBindings: threadBindings };
                    changed = true;
                }
                if (changed) {
                    nextThreadDetails = updated;
                }
            }
            return {
                ...state,
                channelBindings: nextBindings,
                threadDetails: nextThreadDetails,
            };
        }
        case "thread.plan_updated": {
            const existing = state.threads[event.threadId];
            if (existing === undefined) {
                return state;
            }
            return {
                ...state,
                threads: {
                    ...state.threads,
                    [event.threadId]: {
                        ...existing,
                        planSteps: [...event.steps],
                        updatedAt: envelope.timestamp,
                    },
                },
            };
        }
        case "thread.commands_updated":
        case "turn.queued":
        case "turn.dequeued":
        case "item.delta":
        case "checkpoint.recorded":
        case "diff.updated":
        case "diff.comment_added":
        case "diff.comment_resolved":
        case "diff.comment_updated":
        case "diff.comment_deleted":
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

    // Do NOT advance shellSeq before shellHydrated is true so pre-snapshot event_deltas
    // can never race with or suppress the initial shell_snapshot.
    const shouldApplyShell = state.shellHydrated && envelope.seq > state.shellSeq;
    const shouldApplyDetail = existingDetail !== undefined && envelope.seq > existingDetail.seq;

    if (!shouldApplyShell && !shouldApplyDetail) {
        return state;
    }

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
            if (threadId in nextState.threadDetails) {
                const nextDetails: Record<string, ThreadDetailState> = {
                    ...nextState.threadDetails,
                };
                delete nextDetails[threadId];
                nextState = {
                    ...nextState,
                    threadDetails: nextDetails,
                };
            }
            return nextState;
        }
        const isUnsubscribedThread =
            (state.activeThreadId !== undefined && threadId !== state.activeThreadId) ||
            existingDetail.unsubscribed === true;
        if (isUnsubscribedThread) {
            // Do NOT advance cached detail seq on shell-only events for an unsubscribed thread,
            // or thread-only events (item.appended / item.delta) between old seq and this seq
            // would be permanently skipped upon re-selecting the thread. Evict so re-selection
            // fetches a clean authoritative snapshot.
            const nextDetails: Record<string, ThreadDetailState> = { ...nextState.threadDetails };
            delete nextDetails[threadId];
            nextState = {
                ...nextState,
                threadDetails: nextDetails,
            };
        } else {
            const updatedDetail = applyEventToThreadDetail(existingDetail, envelope);
            nextState = {
                ...nextState,
                threadDetails: {
                    ...nextState.threadDetails,
                    [threadId]: updatedDetail,
                },
            };
        }
    }

    return nextState;
}

export function applyEventEnvelopes(
    state: HarnessClientState,
    envelopes: readonly StoredEventEnvelope[],
): HarnessClientState {
    let current = state;
    for (const envelope of envelopes) {
        current = applyEventEnvelope(current, envelope);
    }
    return current;
}
