import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalRecord,
    type MemoryRecord,
    type ShellSnapshot,
    type StoredEventEnvelope,
    type ThreadRecord,
} from "@portable-devshell/harness-contracts";

import { isThreadActiveRunState } from "../SharedViewUtils.js";
import {
    applyEventToThreadDetail,
    removeThreadDetail,
    resolveEventThreadId,
} from "./ThreadReducer.js";
import {
    compactObj,
    filterRecord,
    indexBy,
    patchThread,
    removePendingQuestion,
    setDetailUnsubscribed,
    upsertPendingQuestion,
    type ConnectionState,
    type HarnessClientState,
} from "./Types.js";

export function applyConnectionState(
    state: HarnessClientState,
    connectionState: ConnectionState,
    connectionError?: string,
): HarnessClientState {
    return state.connectionState === connectionState && state.connectionError === connectionError
        ? state
        : { ...state, connectionState, connectionError };
}

export function setActiveThread(
    state: HarnessClientState,
    threadId: string | undefined,
): HarnessClientState {
    if (state.activeThreadId === threadId) return state;
    let nextDetails = state.threadDetails;
    if (state.activeThreadId !== undefined && state.activeThreadId in nextDetails) {
        const updated = setDetailUnsubscribed(nextDetails[state.activeThreadId], true);
        if (updated !== nextDetails[state.activeThreadId]) {
            nextDetails = { ...nextDetails, [state.activeThreadId]: updated };
        }
    }
    return { ...state, activeThreadId: threadId, threadDetails: nextDetails };
}

export function markThreadSubscribed(
    state: HarnessClientState,
    threadId: string,
): HarnessClientState {
    if (state.activeThreadId !== threadId) return state;
    const detail = state.threadDetails[threadId];
    if (!detail || detail.unsubscribed !== true) return state;
    return {
        ...state,
        threadDetails: {
            ...state.threadDetails,
            [threadId]: setDetailUnsubscribed(detail, false),
        },
    };
}

export const applyMemoriesSnapshot = (
    state: HarnessClientState,
    memories: readonly MemoryRecord[],
): HarnessClientState => ({ ...state, memories: indexBy(memories, (m) => m.id) });

export const markNeedsResync = (state: HarnessClientState): HarnessClientState =>
    state.needsResync ? state : { ...state, needsResync: true };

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

function countPendingApprovalsForThread(
    pendingApprovals: Readonly<Record<string, ApprovalRecord>>,
    threadId: string,
): number {
    let count = 0;
    for (const a of Object.values(pendingApprovals)) {
        if (a.threadId === threadId && a.status === "pending") count += 1;
    }
    return count;
}

function pruneThreads(
    state: HarnessClientState,
    deletedThreadIds: ReadonlySet<string>,
    opts?: { projectId?: string; deletedSids?: ReadonlySet<string> },
): HarnessClientState {
    const { projectId, deletedSids } = opts ?? {};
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
            return existing
                ? patchThread(state, event.threadId, {
                      lifecycle: "terminated",
                      runState: isThreadActiveRunState(existing.runState)
                          ? "aborted"
                          : existing.runState,
                      updatedAt: envelope.timestamp,
                  })
                : state;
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
            const delta = usage ? (usage.totalTokens ?? usage.inputTokens + usage.outputTokens) : 0;
            const tokenPatch: Partial<ThreadRecord> = usage
                ? {
                      ...(delta > 0 ? { totalTokens: (existing.totalTokens ?? 0) + delta } : {}),
                      latestInputTokens: usage.inputTokens,
                      ...compactObj({ latestCachedTokens: usage.cachedTokens }),
                      latestOutputTokens: usage.outputTokens,
                  }
                : {};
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
            return patchThread({ ...state, pendingApprovals }, event.approval.threadId, {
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
            return existing.some((p) => p.id === event.post.id)
                ? state
                : {
                      ...state,
                      boardPosts: {
                          ...state.boardPosts,
                          [event.post.sid]: [...existing, event.post],
                      },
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
                const rules =
                    event.threadId === undefined
                        ? [...event.rules]
                        : event.rules.some((r) => r.scope === "project")
                          ? event.rules.filter((r) => r.scope === "project")
                          : undefined;
                if (existingProject && rules !== undefined) {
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
        nextState = {
            ...applyShellEvent(nextState, envelope),
            eventLogId: nextState.eventLogId ?? envelope.eventLogId,
            shellSeq: envelope.seq,
        };
    }

    if (shouldApplyDetail && threadId !== undefined && existingDetail !== undefined) {
        if (envelope.event.type === "thread.deleted") {
            return removeThreadDetail(nextState, threadId);
        }
        if (
            (state.activeThreadId !== undefined && threadId !== state.activeThreadId) ||
            existingDetail.unsubscribed === true
        ) {
            return nextState;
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
