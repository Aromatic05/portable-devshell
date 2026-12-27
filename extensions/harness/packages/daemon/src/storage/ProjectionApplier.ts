import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import type { EventScope } from "./EventLog.js";
import * as S from "./Schema.js";
const { ACTIVE_RUN_STATES, decodeEntity, json, num, SCHEMAS, str, toJsonCol } = S;
const THREAD_CHILD_TABLES =
    "items turns queued_turns approvals questions diff_comments permission_rules memories triggers channel_bindings".split(
        " ",
    );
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
                    ? S.capToolCallOutput(ev.replace ? ev.delta : `${item.output ?? ""}${ev.delta}`)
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
function syncPendingApprovalCount(db: S.SqlDb, threadId: string, ts: string): void {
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
function deleteThreadCascade(db: S.SqlDb, threadId: string): void {
    if (db.ftsAvailable) {
        for (const r of db.all("SELECT id FROM memories WHERE thread_id = ?", threadId))
            db.run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
        db.run("DELETE FROM items_fts WHERE thread_id = ?", threadId);
    }
    for (const t of THREAD_CHILD_TABLES) db.run(`DELETE FROM ${t} WHERE thread_id = ?`, threadId);
    db.run("DELETE FROM threads WHERE id = ?", threadId);
}
export function applyProjection(db: S.SqlDb, ev: C.HarnessEvent, env: C.StoredEventEnvelope): void {
    const ts = env.timestamp;
    switch (ev.type) {
        case "project.upserted":
            return db.upsertEntity("projects", ev.project);
        case "project.deleted":
            for (const r of db.all("SELECT id FROM threads WHERE project_id = ?", ev.projectId))
                deleteThreadCascade(db, str(r.id));
            for (const r of db.all("SELECT sid FROM sessions WHERE project_id = ?", ev.projectId))
                db.run("DELETE FROM board_posts WHERE sid = ?", str(r.sid));
            if (db.ftsAvailable)
                for (const r of db.all(
                    "SELECT id FROM memories WHERE project_id = ?",
                    ev.projectId,
                ))
                    db.run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
            for (const t of ["sessions", "memories", "permission_rules"])
                db.run(`DELETE FROM ${t} WHERE project_id = ?`, ev.projectId);
            db.run("DELETE FROM projects WHERE id = ?", ev.projectId);
            return;
        case "session.created":
        case "session.updated":
            return db.upsertEntity("sessions", ev.session);
        case "thread.created":
        case "thread.updated":
            return db.upsertEntity("threads", ev.thread);
        case "thread.terminated":
            db.run(
                "UPDATE threads SET lifecycle = 'terminated', run_state = CASE WHEN run_state IN ('queued','starting','running','waiting_approval','settling') THEN 'aborted' ELSE run_state END, updated_at = ? WHERE id = ?",
                ts,
                ev.threadId,
            );
            db.run("DELETE FROM queued_turns WHERE thread_id = ?", ev.threadId);
            return;
        case "thread.deleted":
            return deleteThreadCascade(db, ev.threadId);
        case "thread.rolled_back":
            for (const id of ev.removedItemIds) {
                db.run("DELETE FROM items WHERE thread_id = ? AND id = ?", ev.threadId, id);
                if (db.ftsAvailable) db.run("DELETE FROM items_fts WHERE item_id = ?", id);
            }
            for (const tid of ev.removedTurnIds) {
                if (db.ftsAvailable)
                    db.run(
                        "DELETE FROM items_fts WHERE item_id IN (SELECT id FROM items WHERE thread_id = ? AND turn_id = ?)",
                        ev.threadId,
                        tid,
                    );
                db.run("DELETE FROM items WHERE thread_id = ? AND turn_id = ?", ev.threadId, tid);
                db.run("DELETE FROM turns WHERE thread_id = ? AND id = ?", ev.threadId, tid);
                db.run("DELETE FROM queued_turns WHERE thread_id = ? AND id = ?", ev.threadId, tid);
            }
            db.run(
                "UPDATE threads SET last_turn_id = ?, run_state = 'idle', updated_at = ? WHERE id = ?",
                ev.targetTurnId || null,
                ts,
                ev.threadId,
            );
            return;
        case "turn.queued":
            return db.upsertEntity("queued_turns", ev.turn);
        case "turn.dequeued":
            if (ev.reason === "edited" && ev.newInputText !== undefined)
                db.run(
                    "UPDATE queued_turns SET input_text = ? WHERE id = ? AND thread_id = ?",
                    ev.newInputText,
                    ev.turnId,
                    ev.threadId,
                );
            else
                db.run(
                    "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                    ev.turnId,
                    ev.threadId,
                );
            return;
        case "turn.started":
            db.run(
                "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                ev.turn.id,
                ev.turn.threadId,
            );
            db.upsertEntity("turns", ev.turn);
            db.run(
                "UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?, updated_at = ? WHERE id = ?",
                ev.turn.state,
                ev.turn.id,
                ev.turn.startedAt,
                ts,
                ev.turn.threadId,
            );
            return;
        case "turn.state_changed": {
            const done = ["completed", "failed", "aborted", "interrupted"].includes(ev.state);
            db.run(
                "UPDATE turns SET state = ?, error = COALESCE(?, error), finished_at = COALESCE(?, finished_at) WHERE id = ?",
                ev.state,
                ev.error ?? null,
                done ? ts : null,
                ev.turnId,
            );
            db.run(
                "UPDATE threads SET run_state = ?, last_turn_id = ?, updated_at = ? WHERE id = ?",
                ev.state,
                ev.turnId,
                ts,
                ev.threadId,
            );
            return;
        }
        case "turn.completed": {
            const t = ev.turn;
            const u = t.tokenUsage;
            db.run(
                "UPDATE turns SET state = ?, checkpoint_ref = COALESCE(?, checkpoint_ref), error = ?, token_usage_json = COALESCE(?, token_usage_json), finished_at = ? WHERE id = ?",
                t.state,
                t.checkpointRef ?? null,
                t.error ?? null,
                toJsonCol(u),
                t.finishedAt ?? ts,
                t.id,
            );
            const delta = u ? (u.totalTokens ?? u.inputTokens + u.outputTokens) : 0;
            db.run(
                "UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?, total_tokens = CASE WHEN ? > 0 THEN COALESCE(total_tokens, 0) + ? ELSE total_tokens END, latest_input_tokens = COALESCE(?, latest_input_tokens), latest_cached_tokens = COALESCE(?, latest_cached_tokens), latest_output_tokens = COALESCE(?, latest_output_tokens), prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at), updated_at = ? WHERE id = ?",
                t.state,
                t.id,
                t.finishedAt ?? ts,
                delta,
                delta,
                u?.inputTokens ?? null,
                u?.cachedTokens ?? null,
                u?.outputTokens ?? null,
                u?.promptCacheExpiresAt ?? null,
                ts,
                t.threadId,
            );
            return;
        }
        case "item.appended":
            db.run(
                "INSERT INTO items (id, thread_id, turn_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json",
                ev.item.id,
                ev.item.threadId,
                ev.item.turnId ?? null,
                ev.item.seq,
                ev.item.kind,
                JSON.stringify(ev.item),
                ev.item.createdAt,
            );
            db.syncItemFts(ev.item);
            db.run(
                "UPDATE threads SET last_activity = ?, updated_at = ? WHERE id = ?",
                ts,
                ts,
                ev.item.threadId,
            );
            return;
        case "item.delta": {
            const row = db.get("SELECT payload_json FROM items WHERE id = ?", ev.itemId);
            if (!row) return;
            const updated = applyItemDelta(json<C.StepItem>(row.payload_json), ev);
            db.run(
                "UPDATE items SET payload_json = ? WHERE id = ?",
                JSON.stringify(updated),
                ev.itemId,
            );
            if (
                ev.streaming === false ||
                ev.status !== undefined ||
                ev.field === "text" ||
                ev.field === "output"
            )
                db.syncItemFts(updated);
            return;
        }
        case "approval.requested":
            db.upsertEntity("approvals", ev.approval);
            return syncPendingApprovalCount(db, ev.approval.threadId, ts);
        case "approval.resolved": {
            const a = ev.approval;
            const resolvedAt = a.resolvedAt ?? ts;
            db.run(
                "UPDATE approvals SET status = ?, decision = ?, reason = ?, resolved_at = ? WHERE id = ?",
                a.status,
                a.decision ?? null,
                a.reason ?? null,
                resolvedAt,
                a.id,
            );
            syncPendingApprovalCount(db, a.threadId, ts);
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
            return db.upsertEntity("questions", ev.question);
        case "question.resolved":
            db.run(
                "UPDATE questions SET status = ?, selected_option_ids_json = ?, answer = ?, answer_attachments_json = ?, resolved_at = ? WHERE id = ?",
                ev.question.status,
                toJsonCol(ev.question.selectedOptionIds),
                ev.question.answer ?? null,
                toJsonCol(ev.question.answerAttachments),
                ev.question.resolvedAt ?? ts,
                ev.question.id,
            );
            return;
        case "memory.upserted":
            db.upsertEntity("memories", ev.memory);
            if (db.ftsAvailable) {
                db.run("DELETE FROM memories_fts WHERE memory_id = ?", ev.memory.id);
                db.run(
                    "INSERT INTO memories_fts (memory_id, mem_key, title, content, tags) VALUES (?, ?, ?, ?, ?)",
                    ev.memory.id,
                    ev.memory.key,
                    ev.memory.title,
                    ev.memory.content,
                    ev.memory.tags.join(" "),
                );
            }
            return;
        case "memory.deleted":
            db.run("DELETE FROM memories WHERE id = ?", ev.memoryId);
            if (db.ftsAvailable)
                db.run("DELETE FROM memories_fts WHERE memory_id = ?", ev.memoryId);
            return;
        case "board.posted":
            return db.upsertEntity("board_posts", ev.post);
        case "checkpoint.recorded":
            db.run("UPDATE turns SET checkpoint_ref = ? WHERE id = ?", ev.checkpointRef, ev.turnId);
            return;
        case "diff.comment_added":
            return db.upsertEntity("diff_comments", ev.comment);
        case "diff.comment_resolved":
        case "diff.comment_updated":
            db.run(
                `UPDATE diff_comments SET ${ev.type === "diff.comment_resolved" ? "resolved" : "body"} = ? WHERE id = ? AND thread_id = ?`,
                ev.type === "diff.comment_resolved" ? (ev.resolved ? 1 : 0) : ev.body,
                ev.commentId,
                ev.threadId,
            );
            return;
        case "diff.comment_deleted":
            db.run(
                "DELETE FROM diff_comments WHERE id = ? AND thread_id = ?",
                ev.commentId,
                ev.threadId,
            );
            return;
        case "permissions.updated":
            if (ev.threadId && (ev.approvalProfile !== undefined || ev.boundary !== undefined))
                db.run(
                    "UPDATE threads SET approval_profile = COALESCE(?, approval_profile), capability_boundary_json = COALESCE(?, capability_boundary_json), updated_at = ? WHERE id = ?",
                    ev.approvalProfile ?? null,
                    toJsonCol(ev.boundary),
                    ts,
                    ev.threadId,
                );
            return;
        case "thread.commands_updated":
        case "thread.plan_updated":
            db.run(
                `UPDATE threads SET ${ev.type === "thread.commands_updated" ? "available_commands_json" : "plan_steps_json"} = ?, updated_at = ? WHERE id = ?`,
                JSON.stringify(ev.type === "thread.commands_updated" ? ev.commands : ev.steps),
                ts,
                ev.threadId,
            );
            return;
        case "thread.usage_updated":
            db.run(
                "UPDATE threads SET context_window = COALESCE(?, context_window), total_tokens = COALESCE(?, total_tokens), latest_input_tokens = COALESCE(?, latest_input_tokens), latest_cached_tokens = COALESCE(?, latest_cached_tokens), latest_output_tokens = COALESCE(?, latest_output_tokens), prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at), updated_at = ? WHERE id = ?",
                ev.contextWindow ?? null,
                ev.totalTokens ?? null,
                ev.latestInputTokens ?? null,
                ev.latestCachedTokens ?? null,
                ev.latestOutputTokens ?? null,
                ev.promptCacheExpiresAt ?? null,
                ts,
                ev.threadId,
            );
            return;
    }
}
export function recoverInterruptedRuns(
    db: S.SqlDb,
    appendEvent: (event: C.HarnessEvent, scope?: EventScope) => C.StoredEventEnvelope,
): { recoveredTurns: number; recoveredThreads: number } {
    const ph = ACTIVE_RUN_STATES.map(() => "?").join(", ");
    const now = new Date().toISOString();
    const getTh = (id: string) => db.getEntity<C.ThreadRecord>("threads", id);
    const emitFor = (tid: string, ev: C.HarnessEvent) => {
        const t = getTh(tid);
        appendEvent(ev, { projectId: t?.projectId, sid: t?.sid, threadId: tid });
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
    const lost = new Map<string, string[]>();
    const recLost = (tid: string, line: string) =>
        (lost.get(tid) ?? lost.set(tid, []).get(tid)!).push(line);
    for (const r of db.all(`SELECT * FROM turns WHERE state IN (${ph})`, ...ACTIVE_RUN_STATES)) {
        const t = decodeEntity<C.TurnRecord>(r, SCHEMAS.turns);
        recoveredTurns.add(t.id);
        touched.add(t.threadId);
        recLost(t.threadId, `Active turn interrupted: "${t.inputText.trim().slice(0, 80)}"`);
        const th = getTh(t.threadId);
        if (th?.parentThreadId) recLost(th.parentThreadId, `Running child agent ${th.path}`);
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
        const turnId = item.turnId ?? getTh(item.threadId)?.lastTurnId ?? "recovery";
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
    const orphanRows = db.all(
        `SELECT * FROM threads WHERE run_state IN (${ph})`,
        ...ACTIVE_RUN_STATES,
    );
    const orphanSet = new Set<string>();
    for (const r of orphanRows) {
        const t = decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads);
        orphanSet.add(t.id);
        touched.add(t.id);
        if (!lost.has(t.id)) recLost(t.id, `Thread "${t.path}" was ${t.runState}`);
        if (t.parentThreadId) recLost(t.parentThreadId, `Running child agent ${t.path}`);
    }
    for (const tid of new Set([...orphanSet, ...lost.keys()])) {
        const t = getTh(tid);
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
                        restartNote: formatRestartNote(lost.get(tid) ?? []) ?? t.restartNote,
                    }),
                    updatedAt: now,
                },
            },
            { projectId: t.projectId, sid: t.sid, threadId: t.id },
        );
    }
    return {
        recoveredTurns: recoveredTurns.size,
        recoveredThreads: Math.max(orphanRows.length, touched.size),
    };
}

export function formatRestartNote(lostRunsOrChildren: readonly string[]): string | undefined {
    const items = lostRunsOrChildren.map((s) => s.trim()).filter(Boolean);
    return items.length
        ? [
              "[Daemon Restart Notice] The daemon restarted while active work was in progress:",
              ...items.map((i) => `- ${i}`),
              "Inspect workspace state before continuing.",
          ].join("\n")
        : undefined;
}
