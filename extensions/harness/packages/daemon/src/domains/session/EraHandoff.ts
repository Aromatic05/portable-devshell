import {
    compactObject,
    type CompactionItem,
    type ContextHandoff,
    type ContextHandoffReason,
    type DriverInstanceConfig,
    type Project,
    type Session,
    type Thread,
} from "@portable-devshell/harness-contracts";

import type { ChangeBus } from "../../base/index.js";
import type { ProviderDomain } from "../provider/ProviderDomain.js";
import type { WorkspaceDomain } from "../workspace/WorkspaceDomain.js";
import type { BackgroundPrewarm } from "./BackgroundPrewarm.js";
import { buildContextHandoff, findLastFinalizedSeq } from "./ContextHandoff.js";
import type { LiveRegistry } from "./LiveRegistry.js";
import {
    ev,
    inheritOwnedBacking,
    newId,
    settleElapsedMs,
    type InsertThreadRowInput,
    type SessionStore,
} from "./SessionStore.js";

export interface EraHandoffResult {
    readonly oldThread: Thread;
    readonly newThread: Thread;
    readonly handoff: ContextHandoff;
    readonly reparentedThreadIds: readonly string[];
    readonly reboundTurnIds: readonly string[];
}

export interface EraHandoffDeps {
    readonly s: SessionStore;
    readonly bus: ChangeBus;
    readonly providers: ProviderDomain;
    readonly liveRegistry: LiveRegistry;
    readonly workspace?: WorkspaceDomain;
    readonly prewarm?: BackgroundPrewarm;
    readonly resolveDriverInstance: (preferredId?: string) => DriverInstanceConfig;
    readonly collectHandoffNotes: (
        project: Project,
        session: Session,
        thread: Thread,
    ) => Promise<string[]>;
    readonly abortThread: (threadId: string) => Promise<void>;
    readonly onArchiveThreadTail?: (threadId: string, summaryHint?: string) => void;
    readonly onInvalidateThreadHistory?: (
        threadId: string,
        afterSeq: number,
        nowIso: string,
    ) => void;
    readonly isRollbackBlocked?: (sessionId: string) => string | undefined;
}

export class EraHandoffController {
    constructor(private readonly deps: EraHandoffDeps) {}

    private safeArchiveThreadTail(threadId: string, summaryHint?: string): void {
        try {
            this.deps.onArchiveThreadTail?.(threadId, summaryHint);
        } catch {
            // Passive archive failure must never block chat or handoff
        }
    }

    async compactThread(
        threadId: string,
        opts: { readonly signal?: AbortSignal } = {},
    ): Promise<{
        readonly thread: Thread;
        readonly handoff?: ContextHandoff;
        readonly summary: string;
    }> {
        const { s, bus, liveRegistry } = this.deps;

        // P1-3: Serialize against active turns / overlapping compact or rollback under threadMutex
        const { thread, live, compactFn } = await liveRegistry.threadMutex.run(
            threadId,
            async () => {
                const t = s.requireThread(threadId);
                const lt = liveRegistry.get(threadId);
                const busy = liveRegistry.getBusy(threadId);
                if (lt?.activeTurnId !== undefined || busy !== "idle" || t.status === "running") {
                    throw new Error(
                        `Cannot compact thread "${threadId}" while ${busy !== "idle" ? busy : "a turn"} is in progress`,
                    );
                }
                liveRegistry.setBusy(threadId, "compact");
                return { thread: t, live: lt, compactFn: lt?.handle?.compact?.bind(lt.handle) };
            },
        );

        const session = s.requireSession(thread.sessionId);
        const project = s.requireProject(session.projectId);
        const tokensBefore = thread.context?.inputTokens;

        bus.emitTransient({ type: "transient", kind: "compacting", threadId, active: true });
        try {
            if (compactFn) {
                const signal = opts.signal
                    ? AbortSignal.any([opts.signal, new AbortController().signal])
                    : new AbortController().signal;
                const result = await compactFn(signal);
                const summary = result.summary?.trim() || "Context compacted.";
                const updated = this.recordCompactionInTx(thread, summary, tokensBefore, {
                    resetSession: Boolean(result.resetSession),
                    nextContext: thread.context
                        ? {
                              ...(thread.context.window !== undefined
                                  ? { window: thread.context.window }
                                  : {}),
                              inputTokens: 0,
                          }
                        : null,
                });
                if (result.resetSession && live) live.needsHandleReset = true;
                this.safeArchiveThreadTail(thread.id, summary);
                return { thread: updated, summary };
            }

            if (thread.role === "main" && session.activeThreadId === thread.id) {
                const era = await this.handoffThread(thread.id, "compact", opts);
                return {
                    thread: era.newThread,
                    handoff: era.handoff,
                    summary: era.handoff.summary,
                };
            }

            const handoff = await this.resolveHandoff(
                thread,
                session,
                project,
                "compact",
                opts.signal,
            );
            const updated = this.recordCompactionInTx(thread, handoff.summary, tokensBefore, {
                resetSession: true,
                nextContext: null,
                handoff,
            });
            if (live) live.needsHandleReset = true;
            this.safeArchiveThreadTail(thread.id, handoff.summary);
            return { thread: updated, handoff, summary: handoff.summary };
        } finally {
            await liveRegistry.threadMutex.run(threadId, async () => {
                if (liveRegistry.getBusy(threadId) === "compact") {
                    liveRegistry.setBusy(threadId, "idle");
                }
            });
            bus.emitTransient({ type: "transient", kind: "compacting", threadId, active: false });
        }
    }

    async handoffThread(
        threadId: string,
        reason: ContextHandoffReason = "overflow",
        opts: { readonly signal?: AbortSignal } = {},
    ): Promise<EraHandoffResult> {
        const { s, liveRegistry } = this.deps;
        const thread = s.requireThread(threadId);
        const session = s.requireSession(thread.sessionId);
        if (thread.role !== "main" || session.activeThreadId !== thread.id) {
            throw new Error(`Era handoff requires the active main thread (got "${threadId}")`);
        }
        const project = s.requireProject(session.projectId);
        const handoff = await this.resolveHandoff(thread, session, project, reason, opts.signal);

        const result = await this.executeEraHandoffTx({
            sessionId: session.id,
            expectedMainThreadId: thread.id,
            targetDriverInstanceId: thread.driverInstanceId,
            targetModel: thread.model,
            clearPendingSwitch: false,
            requirePendingSwitch: false,
            handoff,
        });
        if (!result)
            throw new Error(
                `Active main thread changed concurrently during handoff of "${threadId}"`,
            );
        await liveRegistry.evictThread(result.oldThread.id, { force: true });
        return result;
    }

    async materializePendingSwitch(sessionId: string): Promise<EraHandoffResult | undefined> {
        const { s, liveRegistry } = this.deps;
        const session = s.getSession(sessionId);
        if (!session?.pendingSwitch || !session.activeThreadId) return undefined;
        const oldMain = s.getThread(session.activeThreadId);
        if (!oldMain) return undefined;
        const project = s.requireProject(session.projectId);

        const handoff = await this.resolveHandoff(oldMain, session, project, "driver_switch");

        const result = await this.executeEraHandoffTx({
            sessionId,
            expectedMainThreadId: oldMain.id,
            targetDriverInstanceId: session.pendingSwitch.targetDriverInstanceId,
            targetModel: session.pendingSwitch.targetModel,
            clearPendingSwitch: true,
            requirePendingSwitch: true,
            handoff,
        });
        if (result) await liveRegistry.evictThread(result.oldThread.id, { force: true });
        return result;
    }

    async executeEraHandoffTx(params: {
        readonly sessionId: string;
        readonly expectedMainThreadId: string;
        readonly targetDriverInstanceId: string;
        readonly targetModel?: string;
        readonly clearPendingSwitch: boolean;
        readonly requirePendingSwitch: boolean;
        readonly handoff: ContextHandoff;
    }): Promise<EraHandoffResult | undefined> {
        const { s, liveRegistry, resolveDriverInstance } = this.deps;
        const targetDriver = resolveDriverInstance(params.targetDriverInstanceId);

        return liveRegistry.sessionMutex.run(params.sessionId, async () => {
            const session = s.requireSession(params.sessionId);
            if (session.activeThreadId !== params.expectedMainThreadId) return undefined;
            if (
                params.requirePendingSwitch &&
                (!session.pendingSwitch ||
                    session.pendingSwitch.targetDriverInstanceId !== params.targetDriverInstanceId)
            ) {
                return undefined;
            }
            const oldMain = s.requireThread(params.expectedMainThreadId);
            if (oldMain.status === "frozen") return undefined;

            const now = s.nowIso();
            const eraSegment = s.nextHiddenRootSegment(params.sessionId, "era");
            const newThreadId = newId("thr");
            const model =
                params.targetModel ??
                (targetDriver.id === oldMain.driverInstanceId
                    ? oldMain.model
                    : targetDriver.models[0]?.id);

            return s.commitEvents(() => {
                s.patchThread(
                    oldMain.id,
                    {
                        segment: eraSegment,
                        status: "frozen",
                        activeSince: null,
                        activeTool: null,
                        elapsedMs: settleElapsedMs(
                            oldMain.elapsedMs,
                            oldMain.activeSince,
                            Date.parse(now),
                        ),
                    },
                    { now },
                );

                s.insertThreadRow(
                    compactObject({
                        id: newThreadId,
                        sessionId: params.sessionId,
                        segment: "main",
                        role: "main" as const,
                        status: "idle" as const,
                        backing: inheritOwnedBacking(oldMain),
                        handoff: params.handoff,
                        handoffPending: true,
                        driverInstanceId: targetDriver.id,
                        driverKind: targetDriver.kind,
                        model,
                        reasoningEffort: oldMain.reasoningEffort,
                        workspaceOverride: oldMain.workspaceOverride,
                        boundary: oldMain.boundary,
                        usageLimitAutoResume: oldMain.usageLimitAutoResume,
                        createdAt: now,
                    }) as InsertThreadRowInput,
                );

                s.run(
                    `UPDATE sessions
                     SET active_thread_id = ?,
                         pending_switch_json = CASE WHEN ? = 1 THEN NULL ELSE pending_switch_json END,
                         revision = ?, updated_at = ?
                     WHERE id = ?`,
                    newThreadId,
                    params.clearPendingSwitch ? 1 : 0,
                    session.revision + 1,
                    now,
                    params.sessionId,
                );

                const reparentedThreadIds = s
                    .all<{ id: string }>(
                        `SELECT id FROM threads
                         WHERE session_id = ? AND parent_thread_id = ?
                           AND backing_kind = 'owned' AND status NOT IN ('frozen', 'terminated')`,
                        params.sessionId,
                        oldMain.id,
                    )
                    .map((r) => r.id);
                if (reparentedThreadIds.length > 0) {
                    s.run(
                        `UPDATE threads SET parent_thread_id = ?, updated_at = ?
                         WHERE session_id = ? AND parent_thread_id = ?
                           AND backing_kind = 'owned' AND status NOT IN ('frozen', 'terminated')`,
                        newThreadId,
                        now,
                        params.sessionId,
                        oldMain.id,
                    );
                }

                const reboundTurnIds = s
                    .all<{ id: string }>(
                        "SELECT id FROM turns WHERE thread_id = ? AND state = 'queued'",
                        oldMain.id,
                    )
                    .map((r) => r.id);
                if (reboundTurnIds.length > 0) {
                    s.run(
                        "UPDATE turns SET thread_id = ? WHERE thread_id = ? AND state = 'queued'",
                        newThreadId,
                        oldMain.id,
                    );
                }

                const handoffItemEv = s.appendHandoffItemInTx(newThreadId, params.handoff, now);
                const oldThread = s.getThread(oldMain.id)!;
                const newThread = s.getThread(newThreadId)!;
                const freshSession = s.getSession(params.sessionId)!;
                this.safeArchiveThreadTail(oldMain.id, params.handoff.summary);
                this.deps.prewarm?.invalidate(oldMain.id);

                return {
                    result: {
                        oldThread,
                        newThread,
                        handoff: params.handoff,
                        reparentedThreadIds,
                        reboundTurnIds,
                    },
                    events: [
                        ev("session.era_handoff", {
                            session: freshSession,
                            oldThread,
                            newThread,
                            reparentedThreadIds,
                            reboundTurnIds,
                        }),
                        handoffItemEv,
                    ],
                };
            });
        });
    }

    async rollbackThread(
        threadId: string,
        target: { readonly turnId?: string; readonly seq?: number },
        opts: { readonly restoreFiles?: boolean } = {},
    ): Promise<Thread> {
        const { s, providers, liveRegistry, workspace, abortThread } = this.deps;
        const initialThread = s.requireThread(threadId);
        const blockedReason = this.deps.isRollbackBlocked?.(initialThread.sessionId);
        if (blockedReason) {
            throw new Error(blockedReason);
        }
        if (liveRegistry.get(threadId)?.activeTurnId) await abortThread(threadId);

        const live = await liveRegistry.threadMutex.run(threadId, async () => {
            const busy = liveRegistry.getBusy(threadId);
            if (busy !== "idle") {
                throw new Error(
                    `Cannot rollback thread "${threadId}" while ${busy} is in progress`,
                );
            }
            liveRegistry.setBusy(threadId, "rollback");
            return liveRegistry.get(threadId);
        });

        try {
            const thread = s.requireThread(threadId);
            const session = s.requireSession(thread.sessionId);
            const project = s.requireProject(session.projectId);

            let cutoffSeq: number;
            let checkpointRef: string | undefined;
            let deleteFromRowid: number | undefined;

            if (target.turnId) {
                const targetTurn = s.requireTurn(target.turnId);
                if (targetTurn.threadId !== threadId) {
                    throw new Error(
                        `Turn "${target.turnId}" does not belong to thread "${threadId}"`,
                    );
                }
                checkpointRef = targetTurn.checkpointRef;
                const rowidRow = s.one<{ rowid: number }>(
                    "SELECT rowid FROM turns WHERE id = ?",
                    target.turnId,
                );
                deleteFromRowid = rowidRow ? Number(rowidRow.rowid) : undefined;
                const firstItem = s.one<{ min_seq: number | null }>(
                    "SELECT MIN(seq) AS min_seq FROM items WHERE thread_id = ? AND turn_id = ?",
                    threadId,
                    target.turnId,
                );
                cutoffSeq =
                    firstItem?.min_seq !== null && firstItem?.min_seq !== undefined
                        ? Number(firstItem.min_seq) - 1
                        : deleteFromRowid !== undefined
                          ? Number(
                                s.one<{ max_seq: number }>(
                                    `SELECT COALESCE(MAX(i.seq), 0) AS max_seq FROM items i
                                     JOIN turns t ON t.id = i.turn_id WHERE i.thread_id = ? AND t.rowid < ?`,
                                    threadId,
                                    deleteFromRowid,
                                )?.max_seq ?? 0,
                            )
                          : 0;
            } else if (target.seq !== undefined) {
                cutoffSeq = Math.max(0, Math.trunc(target.seq));
                const firstDropped = s.one<{
                    id: string;
                    rowid: number;
                    checkpoint_ref: string | null;
                }>(
                    `SELECT t.id, t.rowid, t.checkpoint_ref FROM items i
                     JOIN turns t ON t.id = i.turn_id WHERE i.thread_id = ? AND i.seq > ?
                     ORDER BY i.seq ASC LIMIT 1`,
                    threadId,
                    cutoffSeq,
                );
                if (firstDropped) {
                    checkpointRef = firstDropped.checkpoint_ref ?? undefined;
                    deleteFromRowid = Number(firstDropped.rowid);
                    const turnStart = s.one<{ min_seq: number | null }>(
                        "SELECT MIN(seq) AS min_seq FROM items WHERE thread_id = ? AND turn_id = ?",
                        threadId,
                        firstDropped.id,
                    );
                    if (
                        turnStart?.min_seq !== null &&
                        turnStart?.min_seq !== undefined &&
                        Number(turnStart.min_seq) <= cutoffSeq
                    ) {
                        cutoffSeq = Number(turnStart.min_seq) - 1;
                    }
                }
            } else {
                throw new Error("rollbackThread requires target.turnId or target.seq");
            }

            // Shared-workspace safety check: never overwrite files on a shared non-worktree project
            // path while another non-frozen thread shares the exact same workspace directory.
            if (opts.restoreFiles && checkpointRef && workspace) {
                if (!thread.workspaceOverride) {
                    const otherShared = s.one<{ id: string }>(
                        `SELECT t.id FROM threads t
                         JOIN sessions sess ON sess.id = t.session_id
                         JOIN projects p ON p.id = sess.project_id
                         WHERE t.id != ?
                           AND t.status NOT IN ('frozen', 'terminated')
                           AND p.instance = ?
                           AND p.path = ?
                           AND t.workspace_override_json IS NULL
                         LIMIT 1`,
                        threadId,
                        project.instance,
                        project.path,
                    );
                    if (otherShared) {
                        throw new Error(
                            `Cannot restore workspace files on shared path "${project.path}" while another active thread (${otherShared.id}) uses the same non-worktree workspace. Roll back conversation only (restoreFiles: false) or run this session in an isolated worktree.`,
                        );
                    }
                }
                await workspace.restoreCheckpoint(
                    {
                        instance: project.instance,
                        path: thread.workspaceOverride?.path ?? project.path,
                    },
                    checkpointRef,
                );
            }

            const numTurnsToRollback =
                deleteFromRowid !== undefined
                    ? Number(
                          s.one<{ c: number }>(
                              "SELECT COUNT(*) AS c FROM turns WHERE thread_id = ? AND rowid >= ? AND state != 'queued'",
                              threadId,
                              deleteFromRowid,
                          )?.c ?? 0,
                      )
                    : 0;

            let nativeRolledBack = false;
            if (live?.handle?.rollback && numTurnsToRollback > 0) {
                nativeRolledBack = await live.handle
                    .rollback(numTurnsToRollback)
                    .catch(() => false);
            }

            // If driver does not support native rollback, preserve prior context via ContextHandoff
            // so the next turn never suffers amnesia about items <= cutoffSeq.
            let rollbackHandoff: ContextHandoff | undefined;
            if (!nativeRolledBack && cutoffSeq > 0) {
                rollbackHandoff = await buildContextHandoff({
                    store: s.store,
                    providers,
                    project,
                    session,
                    fromThread: thread,
                    fromPath: s.resolveThreadPath(thread.id),
                    reason: "compact",
                    explicitFromSeq: cutoffSeq,
                    handoffNotes: await this.deps.collectHandoffNotes(project, session, thread),
                    now: s.nowIso(),
                });
            }

            const now = s.nowIso();
            const updated = s.commitTx("thread.rolled_back", () => {
                const deletedTurnIds =
                    deleteFromRowid !== undefined
                        ? s
                              .all<{ id: string }>(
                                  "SELECT id FROM turns WHERE thread_id = ? AND rowid >= ?",
                                  threadId,
                                  deleteFromRowid,
                              )
                              .map((r) => r.id)
                        : [];

                s.run("DELETE FROM items WHERE thread_id = ? AND seq > ?", threadId, cutoffSeq);
                if (deleteFromRowid !== undefined) {
                    s.run(
                        "DELETE FROM turns WHERE thread_id = ? AND rowid >= ?",
                        threadId,
                        deleteFromRowid,
                    );
                }

                const nextBacking =
                    !nativeRolledBack && thread.backing.kind === "owned"
                        ? inheritOwnedBacking(thread)
                        : thread.backing;
                s.run(
                    "UPDATE threads SET history_version = history_version + 1 WHERE id = ?",
                    threadId,
                );
                const fresh = s.patchThread(
                    threadId,
                    {
                        context: null,
                        planSteps: null,
                        suggestedPrompt: null,
                        backing: nextBacking,
                        ...(!nativeRolledBack
                            ? rollbackHandoff
                                ? { handoff: rollbackHandoff, handoffPending: true }
                                : { handoff: null, handoffPending: false }
                            : {}),
                    },
                    { now },
                )!;
                return {
                    result: fresh,
                    payload: compactObject({
                        thread: fresh,
                        cutoffSeq,
                        deletedTurnIds,
                        restoredCheckpoint: opts.restoreFiles ? checkpointRef : undefined,
                    }),
                };
            });

            this.deps.onInvalidateThreadHistory?.(threadId, cutoffSeq, now);
            if (live && !nativeRolledBack) live.needsHandleReset = true;
            this.deps.prewarm?.invalidate(threadId);
            return updated;
        } finally {
            await liveRegistry.threadMutex.run(threadId, async () => {
                if (liveRegistry.getBusy(threadId) === "rollback") {
                    liveRegistry.setBusy(threadId, "idle");
                }
            });
        }
    }

    private async resolveHandoff(
        thread: Thread,
        session: Session,
        project: Project,
        reason: ContextHandoffReason,
        signal?: AbortSignal,
    ): Promise<ContextHandoff> {
        const { s, providers, prewarm } = this.deps;
        if (prewarm) {
            const seq = findLastFinalizedSeq(s.store, thread.id);
            const hit = await prewarm.consume(thread.id, seq, reason, signal);
            if (hit) return hit;
        }
        return buildContextHandoff({
            store: s.store,
            providers,
            project,
            session,
            fromThread: thread,
            fromPath: s.resolveThreadPath(thread.id),
            reason,
            handoffNotes: await this.deps.collectHandoffNotes(project, session, thread),
            ...(signal ? { signal } : {}),
            now: s.nowIso(),
        });
    }

    private recordCompactionInTx(
        thread: Thread,
        summary: string,
        tokensBefore: number | undefined,
        opts: {
            readonly resetSession: boolean;
            readonly nextContext: Thread["context"] | null;
            readonly handoff?: ContextHandoff;
        },
    ): Thread {
        const { s } = this.deps;
        this.deps.prewarm?.invalidate(thread.id);
        const now = s.nowIso();
        return s.commitEvents(() => {
            const compItem: CompactionItem = {
                id: newId("itm"),
                threadId: thread.id,
                seq: s.store.nextItemSeq(thread.id),
                kind: "compaction",
                summary,
                ...(tokensBefore !== undefined ? { tokensBefore } : {}),
                createdAt: now,
            };
            const { event: itemEv } = s.appendItemInTx(compItem);
            const nextBacking =
                opts.resetSession && thread.backing.kind === "owned"
                    ? inheritOwnedBacking(thread)
                    : thread.backing;
            const fresh = s.patchThread(
                thread.id,
                {
                    ...(opts.handoff ? { handoff: opts.handoff, handoffPending: true } : {}),
                    context: opts.nextContext,
                    backing: nextBacking,
                },
                { now },
            )!;
            return { result: fresh, events: [itemEv, ev("thread.updated", { thread: fresh })] };
        });
    }
}
