import type {
    HarnessEvent,
    RunState,
    StepItem,
    StoredEventEnvelope,
    ThreadDetailSnapshot,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";

import { compactObj } from "../transport/Transport.js";
import {
    filterRecord,
    mapIfChanged,
    MAX_TOOL_OUTPUT_CHARS,
    mergeScoped,
    removePendingQuestion,
    setDetailUnsubscribed,
    upsertById,
    upsertPendingQuestion,
    type HarnessClientState,
    type ThreadDetailState,
} from "./Types.js";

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
    return {
        ...state,
        threadDetails: {
            ...state.threadDetails,
            [threadId]: {
                ...detail,
                items,
                hasMoreItems,
                ...compactObj({ oldestItemSeq: oldestItemSeq ?? items[0]?.seq }),
            },
        },
    };
}

export const getTurnState = (
    detail: ThreadDetailState | undefined,
    turnId: string,
): RunState | undefined =>
    detail?.turns.find((t) => t.id === turnId)?.state ??
    detail?.queuedTurns.find((t) => t.id === turnId)?.state;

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
        return nextDetail === existing && nextThreads === state.threads
            ? state
            : {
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

export function resolveEventThreadId(envelope: StoredEventEnvelope): string | undefined {
    const e = envelope.event;
    switch (e.type) {
        case "thread.created":
        case "thread.updated":
            return e.thread.id;
        case "turn.started":
        case "turn.queued":
        case "turn.completed":
            return e.turn.threadId;
        case "item.appended":
            return e.item.threadId;
        case "approval.requested":
        case "approval.resolved":
            return e.approval.threadId;
        case "question.requested":
        case "question.resolved":
            return e.question.threadId;
        case "diff.comment_added":
            return e.comment.threadId;
        case "triggers.updated":
        case "channel_bindings.updated":
            return e.threadId ?? envelope.threadId;
        default:
            return "threadId" in e && typeof e.threadId === "string"
                ? e.threadId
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
            return output === item.output &&
                status === item.status &&
                error === item.error &&
                durationMs === item.durationMs
                ? item
                : { ...item, output, status, error, durationMs };
        }
        default:
            return item;
    }
}

export function applyEventToThreadDetail(
    detail: ThreadDetailState,
    envelope: StoredEventEnvelope,
): ThreadDetailState {
    const event = envelope.event;
    const next = (patch?: Partial<ThreadDetailState>): ThreadDetailState => ({
        ...detail,
        seq: envelope.seq,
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
            return next({ queuedTurns: detail.queuedTurns.length === 0 ? detail.queuedTurns : [] });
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
