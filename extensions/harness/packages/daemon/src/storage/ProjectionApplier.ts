import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import { formatRestartNote } from "../ContextLifecycle.js";
import type { EventScope } from "./EventLog.js";
import {
    ACTIVE_RUN_STATES,
    capToolCallOutput,
    decodeEntity,
    json,
    num,
    SCHEMAS,
    str,
    toJsonCol,
    type SqlDb,
} from "./Schema.js";

export function applyItemDelta(
    item: C.StepItem,
    ev: Extract<C.HarnessEvent, { type: "item.delta" }>,
): C.StepItem {
    if (item.kind === "assistant_message" || item.kind === "thinking")
        return {
            ...item,
            text:
                ev.field === "text" && ev.delta !== undefined
                    ? `${item.text}${ev.delta}`
                    : item.text,
            ...compactObj({ streaming: ev.streaming }),
        };
    if (item.kind === "user_message" || item.kind === "system_notice")
        return ev.field === "text" && ev.delta !== undefined
            ? { ...item, text: `${item.text}${ev.delta}` }
            : item;
    if (item.kind === "tool_call")
        return {
            ...item,
            output:
                (ev.field === "output" || ev.field === "text") && ev.delta !== undefined
                    ? capToolCallOutput(ev.replace ? ev.delta : `${item.output ?? ""}${ev.delta}`)
                    : item.output,
            status: ev.status ?? item.status,
            error:
                ev.error !== undefined
                    ? ev.error
                    : ev.field === "error" && ev.delta !== undefined
                      ? `${item.error ?? ""}${ev.delta}`
                      : item.error,
            durationMs: ev.durationMs ?? item.durationMs,
        };
    return item;
}

function syncPendingApprovalCount(db: SqlDb, threadId: string, ts: string): void {
    const cnt = num(
        db.get(
            "SELECT COUNT(*) AS cnt FROM approvals WHERE thread_id = ? AND status = 'pending'",
            threadId,
        )?.cnt,
    );
    db.run(
        "UPDATE threads SET pending_approval_count = ?, updated_at = ? WHERE id = ?",
        cnt,
        ts,
        threadId,
    );
}

function deleteThreadCascade(db: SqlDb, threadId: string): void {
    if (db.ftsAvailable) {
        for (const r of db.all("SELECT id FROM memories WHERE thread_id = ?", threadId))
            db.run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
        db.run("DELETE FROM items_fts WHERE thread_id = ?", threadId);
    }
    for (const table of [
        "items",
        "turns",
        "queued_turns",
        "approvals",
        "questions",
        "diff_comments",
        "permission_rules",
        "memories",
        "triggers",
        "channel_bindings",
    ])
        db.run(`DELETE FROM ${table} WHERE thread_id = ?`, threadId);
    db.run("DELETE FROM threads WHERE id = ?", threadId);
}

export function applyProjection(
    db: SqlDb,
    event: C.HarnessEvent,
    env: C.StoredEventEnvelope,
): void {
    switch (event.type) {
        case "project.upserted":
            return db.upsertEntity("projects", event.project);
        case "project.deleted":
            for (const r of db.all("SELECT id FROM threads WHERE project_id = ?", event.projectId))
                deleteThreadCascade(db, str(r.id));
            for (const r of db.all(
                "SELECT sid FROM sessions WHERE project_id = ?",
                event.projectId,
            ))
                db.run("DELETE FROM board_posts WHERE sid = ?", str(r.sid));
            if (db.ftsAvailable)
                for (const r of db.all(
                    "SELECT id FROM memories WHERE project_id = ?",
                    event.projectId,
                ))
                    db.run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
            for (const t of ["sessions", "memories", "permission_rules"])
                db.run(`DELETE FROM ${t} WHERE project_id = ?`, event.projectId);
            db.run("DELETE FROM projects WHERE id = ?", event.projectId);
            return;
        case "session.created":
        case "session.updated":
            return db.upsertEntity("sessions", event.session);
        case "thread.created":
        case "thread.updated":
            return db.upsertEntity("threads", event.thread);
        case "thread.terminated":
            db.run(
                "UPDATE threads SET lifecycle = 'terminated', run_state = CASE WHEN run_state IN ('queued','starting','running','waiting_approval','settling') THEN 'aborted' ELSE run_state END, updated_at = ? WHERE id = ?",
                env.timestamp,
                event.threadId,
            );
            db.run("DELETE FROM queued_turns WHERE thread_id = ?", event.threadId);
            return;
        case "thread.deleted":
            return deleteThreadCascade(db, event.threadId);
        case "thread.rolled_back":
            for (const id of event.removedItemIds) {
                db.run("DELETE FROM items WHERE thread_id = ? AND id = ?", event.threadId, id);
                if (db.ftsAvailable) db.run("DELETE FROM items_fts WHERE item_id = ?", id);
            }
            for (const tid of event.removedTurnIds) {
                if (db.ftsAvailable)
                    db.run(
                        "DELETE FROM items_fts WHERE item_id IN (SELECT id FROM items WHERE thread_id = ? AND turn_id = ?)",
                        event.threadId,
                        tid,
                    );
                db.run(
                    "DELETE FROM items WHERE thread_id = ? AND turn_id = ?",
                    event.threadId,
                    tid,
                );
                db.run("DELETE FROM turns WHERE thread_id = ? AND id = ?", event.threadId, tid);
                db.run(
                    "DELETE FROM queued_turns WHERE thread_id = ? AND id = ?",
                    event.threadId,
                    tid,
                );
            }
            db.run(
                "UPDATE threads SET last_turn_id = ?, run_state = 'idle', updated_at = ? WHERE id = ?",
                event.targetTurnId || null,
                env.timestamp,
                event.threadId,
            );
            return;
        case "turn.queued":
            return db.upsertEntity("queued_turns", event.turn);
        case "turn.dequeued":
            if (event.reason === "edited" && event.newInputText !== undefined)
                db.run(
                    "UPDATE queued_turns SET input_text = ? WHERE id = ? AND thread_id = ?",
                    event.newInputText,
                    event.turnId,
                    event.threadId,
                );
            else
                db.run(
                    "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                    event.turnId,
                    event.threadId,
                );
            return;
        case "turn.started":
            db.run(
                "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                event.turn.id,
                event.turn.threadId,
            );
            db.upsertEntity("turns", event.turn);
            db.run(
                "UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?, updated_at = ? WHERE id = ?",
                event.turn.state,
                event.turn.id,
                event.turn.startedAt,
                env.timestamp,
                event.turn.threadId,
            );
            return;
        case "turn.state_changed": {
            const done = ["completed", "failed", "aborted", "interrupted"].includes(event.state);
            db.run(
                "UPDATE turns SET state = ?, error = COALESCE(?, error), finished_at = COALESCE(?, finished_at) WHERE id = ?",
                event.state,
                event.error ?? null,
                done ? env.timestamp : null,
                event.turnId,
            );
            db.run(
                "UPDATE threads SET run_state = ?, last_turn_id = ?, updated_at = ? WHERE id = ?",
                event.state,
                event.turnId,
                env.timestamp,
                event.threadId,
            );
            return;
        }
        case "turn.completed": {
            const t = event.turn;
            db.run(
                "UPDATE turns SET state = ?, checkpoint_ref = COALESCE(?, checkpoint_ref), error = ?, token_usage_json = COALESCE(?, token_usage_json), finished_at = ? WHERE id = ?",
                t.state,
                t.checkpointRef ?? null,
                t.error ?? null,
                toJsonCol(t.tokenUsage),
                t.finishedAt ?? env.timestamp,
                t.id,
            );
            const delta = t.tokenUsage
                ? (t.tokenUsage.totalTokens ?? t.tokenUsage.inputTokens + t.tokenUsage.outputTokens)
                : 0;
            db.run(
                `UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?,
                 total_tokens = CASE WHEN ? > 0 THEN COALESCE(total_tokens, 0) + ? ELSE total_tokens END,
                 latest_input_tokens = COALESCE(?, latest_input_tokens),
                 latest_cached_tokens = COALESCE(?, latest_cached_tokens),
                 latest_output_tokens = COALESCE(?, latest_output_tokens),
                 prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at),
                 updated_at = ? WHERE id = ?`,
                t.state,
                t.id,
                t.finishedAt ?? env.timestamp,
                delta,
                delta,
                t.tokenUsage?.inputTokens ?? null,
                t.tokenUsage?.cachedTokens ?? null,
                t.tokenUsage?.outputTokens ?? null,
                t.tokenUsage?.promptCacheExpiresAt ?? null,
                env.timestamp,
                t.threadId,
            );
            return;
        }
        case "item.appended":
            db.run(
                "INSERT INTO items (id, thread_id, turn_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json",
                event.item.id,
                event.item.threadId,
                event.item.turnId ?? null,
                event.item.seq,
                event.item.kind,
                JSON.stringify(event.item),
                event.item.createdAt,
            );
            db.syncItemFts(event.item);
            db.run(
                "UPDATE threads SET last_activity = ?, updated_at = ? WHERE id = ?",
                env.timestamp,
                env.timestamp,
                event.item.threadId,
            );
            return;
        case "item.delta": {
            const row = db.get("SELECT payload_json FROM items WHERE id = ?", event.itemId);
            if (row) {
                const updated = applyItemDelta(json<C.StepItem>(row.payload_json), event);
                db.run(
                    "UPDATE items SET payload_json = ? WHERE id = ?",
                    JSON.stringify(updated),
                    event.itemId,
                );
                if (
                    event.streaming === false ||
                    event.status !== undefined ||
                    event.field === "text" ||
                    event.field === "output"
                )
                    db.syncItemFts(updated);
            }
            return;
        }
        case "approval.requested":
            db.upsertEntity("approvals", event.approval);
            return syncPendingApprovalCount(db, event.approval.threadId, env.timestamp);
        case "approval.resolved": {
            const a = event.approval;
            const resolvedAt = a.resolvedAt ?? env.timestamp;
            db.run(
                "UPDATE approvals SET status = ?, decision = ?, reason = ?, resolved_at = ? WHERE id = ?",
                a.status,
                a.decision ?? null,
                a.reason ?? null,
                resolvedAt,
                a.id,
            );
            syncPendingApprovalCount(db, a.threadId, env.timestamp);
            for (const r of db.all(
                "SELECT id, payload_json FROM items WHERE thread_id = ? AND kind = 'approval'",
                a.threadId,
            )) {
                const item = json<C.StepItem>(r.payload_json);
                if (item.kind === "approval" && item.approvalId === a.id)
                    db.run(
                        "UPDATE items SET payload_json = ? WHERE id = ?",
                        JSON.stringify({
                            ...item,
                            status: a.status,
                            ...compactObj({ decision: a.decision }),
                            resolvedAt,
                        }),
                        item.id,
                    );
            }
            return;
        }
        case "question.requested":
            return db.upsertEntity("questions", event.question);
        case "question.resolved":
            db.run(
                "UPDATE questions SET status = ?, selected_option_ids_json = ?, answer = ?, answer_attachments_json = ?, resolved_at = ? WHERE id = ?",
                event.question.status,
                toJsonCol(event.question.selectedOptionIds),
                event.question.answer ?? null,
                toJsonCol(event.question.answerAttachments),
                event.question.resolvedAt ?? env.timestamp,
                event.question.id,
            );
            return;
        case "memory.upserted":
            db.upsertEntity("memories", event.memory);
            if (db.ftsAvailable) {
                db.run("DELETE FROM memories_fts WHERE memory_id = ?", event.memory.id);
                db.run(
                    "INSERT INTO memories_fts (memory_id, mem_key, title, content, tags) VALUES (?, ?, ?, ?, ?)",
                    event.memory.id,
                    event.memory.key,
                    event.memory.title,
                    event.memory.content,
                    event.memory.tags.join(" "),
                );
            }
            return;
        case "memory.deleted":
            db.run("DELETE FROM memories WHERE id = ?", event.memoryId);
            if (db.ftsAvailable)
                db.run("DELETE FROM memories_fts WHERE memory_id = ?", event.memoryId);
            return;
        case "board.posted":
            return db.upsertEntity("board_posts", event.post);
        case "checkpoint.recorded":
            db.run(
                "UPDATE turns SET checkpoint_ref = ? WHERE id = ?",
                event.checkpointRef,
                event.turnId,
            );
            return;
        case "diff.comment_added":
            return db.upsertEntity("diff_comments", event.comment);
        case "diff.comment_resolved":
        case "diff.comment_updated":
            db.run(
                `UPDATE diff_comments SET ${event.type === "diff.comment_resolved" ? "resolved" : "body"} = ? WHERE id = ? AND thread_id = ?`,
                event.type === "diff.comment_resolved" ? (event.resolved ? 1 : 0) : event.body,
                event.commentId,
                event.threadId,
            );
            return;
        case "diff.comment_deleted":
            db.run(
                "DELETE FROM diff_comments WHERE id = ? AND thread_id = ?",
                event.commentId,
                event.threadId,
            );
            return;
        case "permissions.updated":
            if (
                event.threadId &&
                (event.approvalProfile !== undefined || event.boundary !== undefined)
            )
                db.run(
                    "UPDATE threads SET approval_profile = COALESCE(?, approval_profile), capability_boundary_json = COALESCE(?, capability_boundary_json), updated_at = ? WHERE id = ?",
                    event.approvalProfile ?? null,
                    toJsonCol(event.boundary),
                    env.timestamp,
                    event.threadId,
                );
            return;
        case "thread.commands_updated":
        case "thread.plan_updated":
            db.run(
                `UPDATE threads SET ${event.type === "thread.commands_updated" ? "available_commands_json" : "plan_steps_json"} = ?, updated_at = ? WHERE id = ?`,
                JSON.stringify(
                    event.type === "thread.commands_updated" ? event.commands : event.steps,
                ),
                env.timestamp,
                event.threadId,
            );
            return;
        case "thread.usage_updated":
            db.run(
                "UPDATE threads SET context_window = COALESCE(?, context_window), total_tokens = COALESCE(?, total_tokens), latest_input_tokens = COALESCE(?, latest_input_tokens), latest_cached_tokens = COALESCE(?, latest_cached_tokens), latest_output_tokens = COALESCE(?, latest_output_tokens), prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at), updated_at = ? WHERE id = ?",
                event.contextWindow ?? null,
                event.totalTokens ?? null,
                event.latestInputTokens ?? null,
                event.latestCachedTokens ?? null,
                event.latestOutputTokens ?? null,
                event.promptCacheExpiresAt ?? null,
                env.timestamp,
                event.threadId,
            );
            return;
        default:
            return;
    }
}

export function recoverInterruptedRuns(
    db: SqlDb,
    appendEvent: (event: C.HarnessEvent, scope?: EventScope) => C.StoredEventEnvelope,
): { recoveredTurns: number; recoveredThreads: number } {
    const ph = ACTIVE_RUN_STATES.map(() => "?").join(", ");
    const now = new Date().toISOString();
    const getThread = (id: string) => db.getEntity<C.ThreadRecord>("threads", id);
    const emitFor = (threadId: string, ev: C.HarnessEvent) => {
        const t = getThread(threadId);
        appendEvent(ev, { projectId: t?.projectId, sid: t?.sid, threadId });
    };
    for (const a of db.listEntities<C.ApprovalRecord>(
        "approvals",
        [["status", "pending"]],
        "created_at ASC",
    ))
        emitFor(a.threadId, {
            type: "approval.resolved",
            approval: {
                ...a,
                status: "expired",
                reason: "Daemon restarted before approval was resolved",
                resolvedAt: now,
            },
        });
    for (const q of db.listEntities<C.UserQuestionRecord>(
        "questions",
        [["status", "pending"]],
        "created_at ASC",
    ))
        emitFor(q.threadId, {
            type: "question.resolved",
            question: { ...q, status: "cancelled", resolvedAt: now },
        });
    for (const r of db.all("SELECT * FROM queued_turns ORDER BY rowid ASC")) {
        const qt = decodeEntity<C.TurnRecord>(r, SCHEMAS.queued_turns);
        emitFor(qt.threadId, {
            type: "turn.dequeued",
            threadId: qt.threadId,
            turnId: qt.id,
            reason: "cancelled",
        });
    }
    const recoveredTurns = new Set<string>();
    const touched = new Set<string>();
    const lostByThread = new Map<string, string[]>();
    const recordLost = (tid: string, line: string) =>
        (lostByThread.get(tid) ?? lostByThread.set(tid, []).get(tid)!).push(line);
    for (const r of db.all(`SELECT * FROM turns WHERE state IN (${ph})`, ...ACTIVE_RUN_STATES)) {
        const t = decodeEntity<C.TurnRecord>(r, SCHEMAS.turns);
        recoveredTurns.add(t.id);
        touched.add(t.threadId);
        recordLost(t.threadId, `Active turn interrupted: "${t.inputText.trim().slice(0, 80)}"`);
        const th = getThread(t.threadId);
        if (th?.parentThreadId) recordLost(th.parentThreadId, `Running child agent ${th.path}`);
        emitFor(t.threadId, {
            type: "turn.state_changed",
            threadId: t.threadId,
            turnId: t.id,
            state: "interrupted",
            error: "Daemon restarted while turn was active",
        });
    }
    for (const r of db.all(
        "SELECT payload_json FROM items WHERE kind IN ('assistant_message', 'thinking', 'tool_call') AND (payload_json LIKE '%\"streaming\":true%' OR payload_json LIKE '%\"status\":\"running\"%')",
    )) {
        const item = json<C.StepItem>(r.payload_json);
        const turnId = item.turnId ?? getThread(item.threadId)?.lastTurnId ?? "recovery";
        if ((item.kind === "assistant_message" || item.kind === "thinking") && item.streaming) {
            touched.add(item.threadId);
            emitFor(item.threadId, {
                type: "item.delta",
                threadId: item.threadId,
                turnId,
                itemId: item.id,
                field: "text",
                streaming: false,
            });
        } else if (item.kind === "tool_call" && item.status === "running") {
            touched.add(item.threadId);
            emitFor(item.threadId, {
                type: "item.delta",
                threadId: item.threadId,
                turnId,
                itemId: item.id,
                field: "output",
                status: "cancelled",
                error: "Daemon restarted while tool was running",
            });
        }
    }
    const orphanThreads = db.all(
        `SELECT * FROM threads WHERE run_state IN (${ph})`,
        ...ACTIVE_RUN_STATES,
    );
    const orphanSet = new Set<string>();
    for (const r of orphanThreads) {
        const t = decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads);
        orphanSet.add(t.id);
        touched.add(t.id);
        if (!lostByThread.has(t.id)) recordLost(t.id, `Thread "${t.path}" was ${t.runState}`);
        if (t.parentThreadId) recordLost(t.parentThreadId, `Running child agent ${t.path}`);
    }
    for (const tid of new Set([...orphanSet, ...lostByThread.keys()])) {
        const t = getThread(tid);
        if (!t) continue;
        const isOrphan = orphanSet.has(tid);
        appendEvent(
            {
                type: "thread.updated",
                thread: {
                    ...t,
                    runState: isOrphan ? "interrupted" : t.runState,
                    pendingApprovalCount: isOrphan ? 0 : t.pendingApprovalCount,
                    ...compactObj({
                        restartNote:
                            formatRestartNote(lostByThread.get(tid) ?? []) ?? t.restartNote,
                    }),
                    updatedAt: now,
                },
            },
            { projectId: t.projectId, sid: t.sid, threadId: t.id },
        );
    }
    return {
        recoveredTurns: recoveredTurns.size,
        recoveredThreads: Math.max(orphanThreads.length, touched.size),
    };
}
