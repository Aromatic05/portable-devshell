import { createHash, randomUUID } from "node:crypto";

import { compactObject } from "@portable-devshell/harness-contracts";

import { clampLimit, colStr, type Store } from "../../base/index.js";
import type { MemoryStore } from "./MemoryStore.js";

export type PassiveTopicStatus = "ongoing" | "resolved" | "archived" | "merged";
export type PassiveBatchStatus = "prepared" | "committed" | "invalidated";

export interface PassiveTopicRecord {
    readonly topicId: string;
    readonly memoryScopeId: string;
    readonly title: string;
    readonly summary: string;
    readonly status: PassiveTopicStatus;
    readonly mergedIntoTopicId?: string;
    readonly startedAt: string;
    readonly endedAt: string;
    readonly version: number;
    readonly manualEdited: boolean;
    readonly updatedAt: string;
}

export interface PassiveEventRecord {
    readonly eventId: string;
    readonly memoryScopeId: string;
    readonly topicId: string;
    readonly batchId: string;
    readonly eventTime: string;
    readonly title: string;
    readonly summary: string;
    readonly sessionId: string;
    readonly threadId: string;
    readonly fromSeq: number;
    readonly toSeq: number;
    readonly firstItemId: string;
    readonly lastItemId: string;
    readonly historyVersion: number;
    readonly valid: boolean;
    readonly forgotten: boolean;
    readonly updatedAt: string;
}

interface ArchivePayloadTopic {
    readonly topicId?: string;
    readonly title: string;
    readonly summary: string;
    readonly status?: "ongoing" | "resolved" | "archived";
}

interface ArchivePayloadEvent {
    readonly eventId?: string;
    readonly topicIndex: number;
    readonly eventTime: string;
    readonly title: string;
    readonly summary: string;
    readonly fromSeq: number;
    readonly toSeq: number;
    readonly firstItemId: string;
    readonly lastItemId: string;
}

interface ArchiveBatchPayload {
    readonly topics: readonly ArchivePayloadTopic[];
    readonly events: readonly ArchivePayloadEvent[];
}

type Row = Record<string, unknown>;

const MAX_TOPICS_PER_BATCH = 8;
const MAX_EVENTS_PER_BATCH = 20;
const DIALOGUE_KINDS = new Set(["user_message", "assistant_message", "compaction", "handoff"]);

function rowToTopic(r: Row): PassiveTopicRecord {
    return compactObject({
        topicId: String(r.topic_id),
        memoryScopeId: String(r.memory_scope_id),
        title: String(r.title),
        summary: String(r.summary),
        status: String(r.status) as PassiveTopicStatus,
        mergedIntoTopicId: colStr(r.merged_into_topic_id),
        startedAt: String(r.started_at),
        endedAt: String(r.ended_at),
        version: Number(r.version ?? 1),
        manualEdited: Boolean(r.manual_edited),
        updatedAt: String(r.updated_at),
    }) as PassiveTopicRecord;
}

function rowToEvent(r: Row): PassiveEventRecord {
    return {
        eventId: String(r.event_id),
        memoryScopeId: String(r.memory_scope_id),
        topicId: String(r.topic_id),
        batchId: String(r.batch_id),
        eventTime: String(r.event_time),
        title: String(r.title),
        summary: String(r.summary),
        sessionId: String(r.session_id),
        threadId: String(r.thread_id),
        fromSeq: Number(r.from_seq),
        toSeq: Number(r.to_seq),
        firstItemId: String(r.first_item_id),
        lastItemId: String(r.last_item_id),
        historyVersion: Number(r.history_version),
        valid: Boolean(r.valid),
        forgotten: Boolean(r.forgotten),
        updatedAt: String(r.updated_at),
    };
}

function extractItemText(payloadJson: string): string {
    try {
        const obj = JSON.parse(payloadJson) as Record<string, unknown>;
        const handoff =
            obj.handoff && typeof obj.handoff === "object"
                ? (obj.handoff as Record<string, unknown>)
                : undefined;
        const raw =
            (typeof obj.text === "string" && obj.text) ||
            (typeof obj.summary === "string" && obj.summary) ||
            (typeof handoff?.summary === "string" && handoff.summary) ||
            (typeof obj.prompt === "string" && obj.prompt) ||
            "";
        return raw.replace(/\s+/gu, " ").trim();
    } catch {
        return "";
    }
}

function stableId(prefix: string, seed: string): string {
    return `${prefix}_${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

function escapeLike(input: string): string {
    return input.replace(/[%_\\]/gu, (m) => `\\${m}`);
}

export class PassiveMemoryStore {
    private readonly nowFn: () => Date;

    constructor(
        private readonly store: MemoryStore,
        private readonly coreStore: Store,
        now?: () => Date,
    ) {
        this.nowFn = now ?? (() => new Date());
    }

    private nowIso(): string {
        return this.nowFn().toISOString();
    }

    /**
     * Two-phase idempotent archive (`prepared` -> `committed`) of finalized dialogue items
     * in a thread that have not yet been archived for the current `history_version`.
     */
    archiveThreadTail(
        threadId: string,
        summaryHint?: string,
    ): { readonly batchId?: string; readonly archivedEvents: number } {
        const meta = this.coreStore
            .stmt(
                `SELECT t.id, t.session_id, t.history_version, s.memory_scope_id, s.title AS session_title
                 FROM threads t
                 JOIN sessions s ON s.id = t.session_id
                 WHERE t.id = ?`,
            )
            .get(threadId) as
            | {
                  id: string;
                  session_id: string;
                  history_version: number;
                  memory_scope_id: string | null;
                  session_title: string;
              }
            | undefined;
        if (!meta) return { archivedEvents: 0 };

        let resolvedScope = meta.memory_scope_id?.trim() || "";
        if (!resolvedScope) {
            const originRow = this.coreStore
                .stmt(
                    `SELECT origin_json FROM turns
                     WHERE thread_id = ? AND origin_json IS NOT NULL
                     ORDER BY created_at DESC LIMIT 1`,
                )
                .get(threadId) as { origin_json?: string } | undefined;
            if (originRow?.origin_json) {
                try {
                    const parsed = JSON.parse(originRow.origin_json) as { memoryScopeId?: string };
                    if (typeof parsed.memoryScopeId === "string" && parsed.memoryScopeId.trim()) {
                        resolvedScope = parsed.memoryScopeId.trim();
                    }
                } catch {
                    // ignore
                }
            }
        }
        const memoryScopeId = resolvedScope || `session:${meta.session_id}`;
        const historyVersion = Number(meta.history_version ?? 1);

        // Exclude items belonging to an active/running turn (findLastFinalizedSeq).
        const runningTurn = this.coreStore
            .stmt(
                `SELECT MIN(i.seq) AS first_active_seq
                 FROM turns tu
                 JOIN items i ON i.turn_id = tu.id
                 WHERE tu.thread_id = ? AND tu.state IN ('running', 'queued')`,
            )
            .get(threadId) as { first_active_seq: number | null } | undefined;
        const maxFinalizedSeq =
            runningTurn?.first_active_seq != null
                ? Number(runningTurn.first_active_seq) - 1
                : Number.MAX_SAFE_INTEGER;

        const cursorRow = this.store
            .stmt(
                `SELECT MAX(to_seq) AS last_seq FROM passive_archive_batches
                 WHERE thread_id = ? AND status IN ('prepared', 'committed')`,
            )
            .get(threadId) as { last_seq: number | null } | undefined;
        const afterSeq = Number(cursorRow?.last_seq ?? 0);

        const rawItems = this.coreStore
            .stmt(
                `SELECT id, seq, kind, payload_json, created_at
                 FROM items
                 WHERE thread_id = ? AND seq > ? AND seq <= ?
                 ORDER BY seq ASC`,
            )
            .all(threadId, afterSeq, maxFinalizedSeq) as {
            id: string;
            seq: number;
            kind: string;
            payload_json: string;
            created_at: string;
        }[];

        const forgottenRanges = this.store
            .stmt(
                `SELECT from_seq, to_seq FROM passive_events
                 WHERE thread_id = ? AND history_version = ? AND forgotten = 1`,
            )
            .all(threadId, historyVersion) as { from_seq: number; to_seq: number }[];

        const dialogue = rawItems.filter(
            (it) =>
                DIALOGUE_KINDS.has(it.kind) &&
                !forgottenRanges.some(
                    (r) => it.seq >= Number(r.from_seq) && it.seq <= Number(r.to_seq),
                ),
        );
        if (dialogue.length === 0) return { archivedEvents: 0 };

        const first = dialogue[0]!;
        const last = dialogue[dialogue.length - 1]!;

        const existingTopic = this.store
            .stmt(
                `SELECT topic_id, title, summary FROM passive_topics
                 WHERE memory_scope_id = ? AND status = 'ongoing'
                 ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(memoryScopeId) as { topic_id: string; title: string; summary: string } | undefined;

        const firstUser = dialogue.find(
            (d) => d.kind === "user_message" && extractItemText(d.payload_json).length > 0,
        );
        const firstUserText = firstUser
            ? extractItemText(firstUser.payload_json)
            : extractItemText(first.payload_json);
        const derivedTitle = (firstUserText || meta.session_title || "Conversation segment").slice(
            0,
            80,
        );
        const derivedSummary = (
            summaryHint?.trim() ||
            dialogue
                .slice(-3)
                .map((d) => extractItemText(d.payload_json))
                .filter(Boolean)
                .join(" · ") ||
            derivedTitle
        ).slice(0, 320);

        const batchId = stableId(
            "pbat",
            `${threadId}:${historyVersion}:${first.seq}:${last.seq}:${first.id}:${last.id}`,
        );
        const topicId =
            existingTopic?.topic_id ??
            stableId("top", `${memoryScopeId}:${meta.session_id}:${derivedTitle}`);
        const eventId = stableId("evt", `${batchId}:${first.seq}:${last.seq}`);

        const payload: ArchiveBatchPayload = {
            topics: [
                {
                    topicId,
                    title: existingTopic?.title ?? derivedTitle,
                    summary: existingTopic?.summary ?? derivedSummary,
                    status: "ongoing",
                },
            ],
            events: [
                {
                    eventId,
                    topicIndex: 0,
                    eventTime: last.created_at || this.nowIso(),
                    title: derivedTitle,
                    summary: derivedSummary,
                    fromSeq: first.seq,
                    toSeq: last.seq,
                    firstItemId: first.id,
                    lastItemId: last.id,
                },
            ],
        };

        const now = this.nowIso();
        // Phase 1: Durable `prepared` batch write.
        this.store
            .stmt(
                `INSERT OR IGNORE INTO passive_archive_batches
                 (batch_id, memory_scope_id, session_id, thread_id, from_seq, to_seq, first_item_id, last_item_id, history_version, payload_json, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?)`,
            )
            .run(
                batchId,
                memoryScopeId,
                meta.session_id,
                threadId,
                first.seq,
                last.seq,
                first.id,
                last.id,
                historyVersion,
                JSON.stringify(payload),
                now,
            );

        // Phase 2: Atomic idempotent commit.
        const committed = this.commitPreparedBatch(batchId);
        return { batchId, archivedEvents: committed };
    }

    /** Commit a `prepared` batch idempotently in a single SQLite transaction. */
    commitPreparedBatch(batchId: string): number {
        const batch = this.store
            .stmt("SELECT * FROM passive_archive_batches WHERE batch_id = ?")
            .get(batchId) as Row | undefined;
        if (!batch || batch.status !== "prepared") return 0;

        const memoryScopeId = String(batch.memory_scope_id);
        const sessionId = String(batch.session_id);
        const threadId = String(batch.thread_id);
        const historyVersion = Number(batch.history_version);
        const now = this.nowIso();

        let payload: ArchiveBatchPayload;
        try {
            payload = JSON.parse(String(batch.payload_json)) as ArchiveBatchPayload;
        } catch {
            this.store
                .stmt(
                    "UPDATE passive_archive_batches SET status = 'invalidated' WHERE batch_id = ?",
                )
                .run(batchId);
            return 0;
        }

        const topics = (payload.topics ?? []).slice(0, MAX_TOPICS_PER_BATCH);
        const events = (payload.events ?? []).slice(0, MAX_EVENTS_PER_BATCH);
        if (topics.length === 0 || events.length === 0) {
            this.store
                .stmt(
                    "UPDATE passive_archive_batches SET status = 'committed', committed_at = ? WHERE batch_id = ?",
                )
                .run(now, batchId);
            return 0;
        }

        return this.store.transaction(() => {
            const resolvedTopicIds: string[] = [];
            for (const t of topics) {
                const rawId = t.topicId?.trim() || `top_${randomUUID().slice(0, 12)}`;
                const targetId = this.resolveRedirectTopicId(memoryScopeId, rawId);
                const existing = this.store
                    .stmt(
                        "SELECT topic_id, manual_edited, started_at, ended_at FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?",
                    )
                    .get(targetId, memoryScopeId) as
                    | {
                          topic_id: string;
                          manual_edited: number;
                          started_at: string;
                          ended_at: string;
                      }
                    | undefined;

                const eventTimes = events
                    .map((e) => e.eventTime)
                    .filter(Boolean)
                    .sort();
                const minTime = eventTimes[0] ?? now;
                const maxTime = eventTimes[eventTimes.length - 1] ?? now;

                if (!existing) {
                    this.store
                        .stmt(
                            `INSERT INTO passive_topics
                             (topic_id, memory_scope_id, title, summary, status, started_at, ended_at, version, manual_edited, updated_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
                        )
                        .run(
                            targetId,
                            memoryScopeId,
                            t.title.slice(0, 120),
                            t.summary.slice(0, 500),
                            t.status ?? "ongoing",
                            minTime,
                            maxTime,
                            now,
                        );
                } else if (existing.manual_edited) {
                    // Never overwrite manually edited title/summary/status; only advance time bounds.
                    const nextStart = minTime < existing.started_at ? minTime : existing.started_at;
                    const nextEnd = maxTime > existing.ended_at ? maxTime : existing.ended_at;
                    this.store
                        .stmt(
                            "UPDATE passive_topics SET started_at = ?, ended_at = ?, updated_at = ? WHERE topic_id = ?",
                        )
                        .run(nextStart, nextEnd, now, targetId);
                } else {
                    const nextStart = minTime < existing.started_at ? minTime : existing.started_at;
                    const nextEnd = maxTime > existing.ended_at ? maxTime : existing.ended_at;
                    this.store
                        .stmt(
                            `UPDATE passive_topics
                             SET summary = ?, started_at = ?, ended_at = ?, updated_at = ?
                             WHERE topic_id = ?`,
                        )
                        .run(t.summary.slice(0, 500), nextStart, nextEnd, now, targetId);
                }
                resolvedTopicIds.push(targetId);
            }

            let inserted = 0;
            for (const ev of events) {
                const topicId = resolvedTopicIds[ev.topicIndex] ?? resolvedTopicIds[0]!;
                const eventId =
                    ev.eventId?.trim() || stableId("evt", `${batchId}:${ev.fromSeq}:${ev.toSeq}`);
                const existingEv = this.store
                    .stmt("SELECT event_id, forgotten FROM passive_events WHERE event_id = ?")
                    .get(eventId) as { event_id: string; forgotten: number } | undefined;
                if (existingEv) continue; // Idempotent replay; never resurrect forgotten events.
                const overlapsForgotten = this.store
                    .stmt(
                        `SELECT 1 FROM passive_events
                         WHERE thread_id = ? AND history_version = ? AND forgotten = 1
                           AND from_seq <= ? AND to_seq >= ?
                         LIMIT 1`,
                    )
                    .get(threadId, historyVersion, ev.toSeq, ev.fromSeq);
                if (overlapsForgotten) continue;

                this.store
                    .stmt(
                        `INSERT INTO passive_events
                         (event_id, memory_scope_id, topic_id, batch_id, event_time, title, summary,
                          session_id, thread_id, from_seq, to_seq, first_item_id, last_item_id,
                          history_version, valid, forgotten, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
                    )
                    .run(
                        eventId,
                        memoryScopeId,
                        topicId,
                        batchId,
                        ev.eventTime || now,
                        ev.title.slice(0, 120),
                        ev.summary.slice(0, 500),
                        sessionId,
                        threadId,
                        ev.fromSeq,
                        ev.toSeq,
                        ev.firstItemId,
                        ev.lastItemId,
                        historyVersion,
                        now,
                    );
                inserted += 1;
            }

            this.store
                .stmt(
                    "UPDATE passive_archive_batches SET status = 'committed', committed_at = ? WHERE batch_id = ?",
                )
                .run(now, batchId);

            return inserted;
        });
    }

    /** Crash recovery on startup: replay `prepared` batches or invalidate stale ones. */
    replayPreparedBatches(): { readonly replayed: number; readonly invalidated: number } {
        const rows = this.store
            .stmt(
                `SELECT batch_id, thread_id, history_version, first_item_id, last_item_id
                 FROM passive_archive_batches
                 WHERE status = 'prepared'
                 ORDER BY created_at ASC`,
            )
            .all() as {
            batch_id: string;
            thread_id: string;
            history_version: number;
            first_item_id: string;
            last_item_id: string;
        }[];

        let replayed = 0;
        let invalidated = 0;
        for (const r of rows) {
            const thread = this.coreStore
                .stmt("SELECT history_version FROM threads WHERE id = ?")
                .get(r.thread_id) as { history_version: number } | undefined;
            const firstOk = this.coreStore
                .stmt("SELECT 1 FROM items WHERE id = ? AND thread_id = ?")
                .get(r.first_item_id, r.thread_id);
            const lastOk = this.coreStore
                .stmt("SELECT 1 FROM items WHERE id = ? AND thread_id = ?")
                .get(r.last_item_id, r.thread_id);
            if (
                !thread ||
                Number(thread.history_version) !== Number(r.history_version) ||
                !firstOk ||
                !lastOk
            ) {
                this.store
                    .stmt(
                        "UPDATE passive_archive_batches SET status = 'invalidated' WHERE batch_id = ?",
                    )
                    .run(r.batch_id);
                invalidated += 1;
                continue;
            }
            this.commitPreparedBatch(r.batch_id);
            replayed += 1;
        }
        invalidated += this.reconcileStaleCommittedHistory();
        return { replayed, invalidated };
    }

    /**
     * Crash-recovery reconciliation across split DBs (harness.db vs memory.db):
     * invalidates any valid passive events / committed batches whose backing thread or items
     * were rolled back or cleared in harness.db before memory.db could be updated.
     */
    private reconcileStaleCommittedHistory(): number {
        const now = this.nowIso();
        const threads = this.store
            .stmt(
                `SELECT DISTINCT thread_id FROM passive_events WHERE valid = 1
                 UNION
                 SELECT DISTINCT thread_id FROM passive_archive_batches WHERE status = 'committed'`,
            )
            .all() as { thread_id: string }[];
        let invalidated = 0;
        for (const { thread_id: threadId } of threads) {
            const thread = this.coreStore
                .stmt("SELECT history_version FROM threads WHERE id = ?")
                .get(threadId) as { history_version: number } | undefined;
            if (!thread) {
                this.invalidateThreadHistory(threadId, 0, now);
                invalidated += 1;
                continue;
            }
            const maxSeqRow = this.coreStore
                .stmt("SELECT MAX(seq) AS max_seq FROM items WHERE thread_id = ?")
                .get(threadId) as { max_seq: number | null } | undefined;
            const maxSeq = Number(maxSeqRow?.max_seq ?? 0);
            const oldEvents = this.store
                .stmt(
                    `SELECT event_id, topic_id, batch_id, to_seq, first_item_id, last_item_id, history_version
                     FROM passive_events
                     WHERE thread_id = ? AND valid = 1`,
                )
                .all(threadId) as {
                event_id: string;
                topic_id: string;
                batch_id: string;
                to_seq: number;
                first_item_id: string;
                last_item_id: string;
                history_version: number;
            }[];
            const staleEvents = oldEvents.filter((ev) => {
                if (ev.to_seq > maxSeq) return true;
                if (Number(ev.history_version) === Number(thread.history_version)) return false;
                const firstOk = this.coreStore
                    .stmt("SELECT 1 FROM items WHERE id = ? AND thread_id = ?")
                    .get(ev.first_item_id, threadId);
                const lastOk = this.coreStore
                    .stmt("SELECT 1 FROM items WHERE id = ? AND thread_id = ?")
                    .get(ev.last_item_id, threadId);
                return !firstOk || !lastOk;
            });
            if (staleEvents.length > 0) {
                this.store.transaction(() => {
                    const affectedTopics = new Set<string>();
                    const affectedBatches = new Set<string>();
                    for (const ev of staleEvents) {
                        this.store
                            .stmt(
                                "UPDATE passive_events SET valid = 0, updated_at = ? WHERE event_id = ?",
                            )
                            .run(now, ev.event_id);
                        affectedTopics.add(ev.topic_id);
                        affectedBatches.add(ev.batch_id);
                    }
                    for (const batchId of affectedBatches) {
                        this.store
                            .stmt(
                                "UPDATE passive_archive_batches SET status = 'invalidated' WHERE batch_id = ?",
                            )
                            .run(batchId);
                    }
                    for (const topicId of affectedTopics) {
                        this.recomputeTopicBoundsInTx(topicId, now);
                    }
                });
                invalidated += staleEvents.length;
            }
            const staleBatch = this.store
                .stmt(
                    `UPDATE passive_archive_batches
                     SET status = 'invalidated'
                     WHERE thread_id = ? AND status = 'committed' AND to_seq > ?`,
                )
                .run(threadId, maxSeq);
            if (Number(staleBatch.changes) > 0) {
                invalidated += 1;
            }
        }
        return invalidated;
    }

    /**
     * Called after `rollbackThread` (afterSeq = cutoffSeq) or `clearThread` (afterSeq = 0)
     * commits in harness.db. Idempotently invalidates affected passive events & batches in
     * memory.db and shrinks/archives empty topics.
     */
    invalidateThreadHistory(threadId: string, afterSeq: number, nowIso: string): void {
        this.store.transaction(() => {
            const affectedTopics = this.store
                .stmt(
                    `SELECT DISTINCT topic_id FROM passive_events
                     WHERE thread_id = ? AND valid = 1 AND to_seq > ?`,
                )
                .all(threadId, afterSeq) as { topic_id: string }[];

            this.store
                .stmt(
                    `UPDATE passive_events
                     SET valid = 0, updated_at = ?
                     WHERE thread_id = ? AND valid = 1 AND to_seq > ?`,
                )
                .run(nowIso, threadId, afterSeq);

            this.store
                .stmt(
                    `UPDATE passive_archive_batches
                     SET status = 'invalidated'
                     WHERE thread_id = ? AND status IN ('prepared', 'committed') AND to_seq > ?`,
                )
                .run(threadId, afterSeq);

            for (const { topic_id } of affectedTopics) {
                this.recomputeTopicBoundsInTx(topic_id, nowIso);
            }
        });
    }

    listTopics(
        memoryScopeId: string,
        opts: { readonly status?: PassiveTopicStatus; readonly limit?: number } = {},
    ): PassiveTopicRecord[] {
        const limit = clampLimit(opts.limit, 20, 100);
        const rows = opts.status
            ? (this.store
                  .stmt(
                      `SELECT * FROM passive_topics
                       WHERE memory_scope_id = ? AND status = ?
                       ORDER BY updated_at DESC LIMIT ?`,
                  )
                  .all(memoryScopeId, opts.status, limit) as Row[])
            : (this.store
                  .stmt(
                      `SELECT * FROM passive_topics
                       WHERE memory_scope_id = ? AND status != 'merged'
                       ORDER BY updated_at DESC LIMIT ?`,
                  )
                  .all(memoryScopeId, limit) as Row[]);
        return rows.map(rowToTopic);
    }

    listRecentEvents(memoryScopeId: string, limit = 20): PassiveEventRecord[] {
        const capped = clampLimit(limit, 20, 100);
        const rows = this.store
            .stmt(
                `SELECT * FROM passive_events
                 WHERE memory_scope_id = ? AND valid = 1
                 ORDER BY event_time DESC LIMIT ?`,
            )
            .all(memoryScopeId, capped) as Row[];
        return rows.map(rowToEvent);
    }

    search(
        memoryScopeId: string,
        query: string,
        limit = 20,
    ): { readonly topics: PassiveTopicRecord[]; readonly events: PassiveEventRecord[] } {
        const q = query.trim();
        if (!q) {
            return {
                topics: this.listTopics(memoryScopeId, { limit }),
                events: this.listRecentEvents(memoryScopeId, limit),
            };
        }
        const capped = clampLimit(limit, 20, 100);
        const pat = `%${escapeLike(q)}%`;
        const topics = (
            this.store
                .stmt(
                    `SELECT * FROM passive_topics
                     WHERE memory_scope_id = ? AND status != 'merged'
                       AND (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')
                     ORDER BY updated_at DESC LIMIT ?`,
                )
                .all(memoryScopeId, pat, pat, capped) as Row[]
        ).map(rowToTopic);
        const events = (
            this.store
                .stmt(
                    `SELECT * FROM passive_events
                     WHERE memory_scope_id = ? AND valid = 1
                       AND (title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')
                     ORDER BY event_time DESC LIMIT ?`,
                )
                .all(memoryScopeId, pat, pat, capped) as Row[]
        ).map(rowToEvent);
        return { topics, events };
    }

    getTopicTimeline(
        memoryScopeId: string,
        topicId: string,
    ): { readonly topic: PassiveTopicRecord; readonly events: PassiveEventRecord[] } | null {
        const resolvedId = this.resolveRedirectTopicId(memoryScopeId, topicId);
        const row = this.store
            .stmt("SELECT * FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?")
            .get(resolvedId, memoryScopeId) as Row | undefined;
        if (!row) return null;
        const events = (
            this.store
                .stmt(
                    `SELECT * FROM passive_events
                     WHERE memory_scope_id = ? AND topic_id = ? AND valid = 1
                     ORDER BY event_time ASC`,
                )
                .all(memoryScopeId, resolvedId) as Row[]
        ).map(rowToEvent);
        return { topic: rowToTopic(row), events };
    }

    /**
     * Active maintenance of passive topics/events (`memory(action: "upsert", layer: "passive")`).
     * System anchors are strictly read-only and anchor-less event creation is forbidden.
     */
    maintain(
        memoryScopeId: string,
        input: {
            readonly id: string;
            readonly title?: string;
            readonly summary?: string;
            readonly status?: PassiveTopicStatus;
            readonly topicId?: string;
            readonly mergeIntoTopicId?: string;
        },
    ): { readonly topic?: PassiveTopicRecord; readonly event?: PassiveEventRecord } {
        const id = input.id.trim();
        if (!id) {
            throw new Error(
                "Passive memory upsert requires an existing topic_id (top_...) or event_id (evt_...). Anchor-less creation belongs in layer='active'.",
            );
        }
        const now = this.nowIso();

        if (id.startsWith("top_")) {
            return this.store.transaction(() => {
                const row = this.store
                    .stmt("SELECT * FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?")
                    .get(id, memoryScopeId) as Row | undefined;
                if (!row) throw new Error(`Passive topic "${id}" not found in current scope`);
                if (row.status === "merged" && !input.mergeIntoTopicId) {
                    throw new Error(
                        `Passive topic "${id}" has already been merged into "${String(row.merged_into_topic_id ?? "")}" and cannot be edited directly`,
                    );
                }

                if (input.mergeIntoTopicId) {
                    const targetId = this.resolveRedirectTopicId(
                        memoryScopeId,
                        input.mergeIntoTopicId.trim(),
                    );
                    if (targetId === id) throw new Error("Cannot merge a topic into itself");
                    const target = this.store
                        .stmt(
                            "SELECT * FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?",
                        )
                        .get(targetId, memoryScopeId) as Row | undefined;
                    if (!target) {
                        throw new Error(
                            `Target merge topic "${targetId}" not found in current scope`,
                        );
                    }
                    this.store
                        .stmt(
                            "UPDATE passive_events SET topic_id = ?, updated_at = ? WHERE memory_scope_id = ? AND topic_id = ?",
                        )
                        .run(targetId, now, memoryScopeId, id);
                    this.store
                        .stmt(
                            `UPDATE passive_topics
                             SET status = 'merged', merged_into_topic_id = ?, manual_edited = 1,
                                 version = version + 1, updated_at = ?
                             WHERE topic_id = ?`,
                        )
                        .run(targetId, now, id);
                    this.recomputeTopicBoundsInTx(targetId, now);
                    const updatedTarget = this.store
                        .stmt("SELECT * FROM passive_topics WHERE topic_id = ?")
                        .get(targetId) as Row;
                    return { topic: rowToTopic(updatedTarget) };
                }

                const nextTitle = input.title?.trim() || String(row.title);
                const nextSummary = input.summary?.trim() ?? String(row.summary);
                const nextStatus =
                    input.status && input.status !== "merged"
                        ? input.status
                        : (String(row.status) as PassiveTopicStatus);
                this.store
                    .stmt(
                        `UPDATE passive_topics
                         SET title = ?, summary = ?, status = ?, manual_edited = 1,
                             version = version + 1, updated_at = ?
                         WHERE topic_id = ?`,
                    )
                    .run(nextTitle.slice(0, 120), nextSummary.slice(0, 500), nextStatus, now, id);
                const updated = this.store
                    .stmt("SELECT * FROM passive_topics WHERE topic_id = ?")
                    .get(id) as Row;
                return { topic: rowToTopic(updated) };
            });
        }

        if (id.startsWith("evt_")) {
            return this.store.transaction(() => {
                const row = this.store
                    .stmt("SELECT * FROM passive_events WHERE event_id = ? AND memory_scope_id = ?")
                    .get(id, memoryScopeId) as Row | undefined;
                if (!row) throw new Error(`Passive event "${id}" not found in current scope`);
                if (row.forgotten) throw new Error(`Passive event "${id}" has been forgotten`);

                const oldTopicId = String(row.topic_id);
                let nextTopicId = oldTopicId;
                if (input.topicId && input.topicId.trim() !== oldTopicId) {
                    nextTopicId = this.resolveRedirectTopicId(memoryScopeId, input.topicId.trim());
                    const target = this.store
                        .stmt(
                            "SELECT 1 FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?",
                        )
                        .get(nextTopicId, memoryScopeId);
                    if (!target) {
                        throw new Error(`Target topic "${nextTopicId}" not found in current scope`);
                    }
                }
                const nextTitle = input.title?.trim() || String(row.title);
                const nextSummary = input.summary?.trim() ?? String(row.summary);
                // Strictly lock source anchors (session_id, thread_id, seq, item_ids, history_version).
                this.store
                    .stmt(
                        `UPDATE passive_events
                         SET topic_id = ?, title = ?, summary = ?, updated_at = ?
                         WHERE event_id = ?`,
                    )
                    .run(nextTopicId, nextTitle.slice(0, 120), nextSummary.slice(0, 500), now, id);
                if (nextTopicId !== oldTopicId) {
                    this.recomputeTopicBoundsInTx(oldTopicId, now);
                    this.recomputeTopicBoundsInTx(nextTopicId, now);
                }
                const updated = this.store
                    .stmt("SELECT * FROM passive_events WHERE event_id = ?")
                    .get(id) as Row;
                return { event: rowToEvent(updated) };
            });
        }

        throw new Error(
            `Unsupported passive memory id "${id}". Expected top_... or evt_...; use layer='active' to create new memories.`,
        );
    }

    /** Forget (delete) an event or topic permanently so it is never auto-rearchived. */
    forget(memoryScopeId: string, id: string): boolean {
        const clean = id.trim();
        const now = this.nowIso();
        return this.store.transaction(() => {
            if (clean.startsWith("evt_")) {
                const ev = this.store
                    .stmt(
                        "SELECT topic_id, batch_id FROM passive_events WHERE event_id = ? AND memory_scope_id = ?",
                    )
                    .get(clean, memoryScopeId) as
                    { topic_id: string; batch_id: string } | undefined;
                if (!ev) return false;
                this.store
                    .stmt(
                        "UPDATE passive_events SET valid = 0, forgotten = 1, updated_at = ? WHERE event_id = ?",
                    )
                    .run(now, clean);
                this.recomputeTopicBoundsInTx(ev.topic_id, now);
                return true;
            }
            if (clean.startsWith("top_")) {
                const top = this.store
                    .stmt(
                        "SELECT topic_id FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?",
                    )
                    .get(clean, memoryScopeId);
                if (!top) return false;
                this.store
                    .stmt(
                        "UPDATE passive_events SET valid = 0, forgotten = 1, updated_at = ? WHERE memory_scope_id = ? AND topic_id = ?",
                    )
                    .run(now, memoryScopeId, clean);
                this.store
                    .stmt(
                        "UPDATE passive_topics SET status = 'archived', manual_edited = 1, version = version + 1, updated_at = ? WHERE topic_id = ?",
                    )
                    .run(now, clean);
                return true;
            }
            return false;
        });
    }

    private resolveRedirectTopicId(memoryScopeId: string, topicId: string): string {
        let cur = topicId;
        const visited = new Set<string>();
        while (!visited.has(cur)) {
            visited.add(cur);
            const row = this.store
                .stmt(
                    "SELECT status, merged_into_topic_id FROM passive_topics WHERE topic_id = ? AND memory_scope_id = ?",
                )
                .get(cur, memoryScopeId) as
                { status: string; merged_into_topic_id: string | null } | undefined;
            if (!row || row.status !== "merged" || !row.merged_into_topic_id) break;
            cur = row.merged_into_topic_id;
        }
        return cur;
    }

    private recomputeTopicBoundsInTx(topicId: string, nowIso: string): void {
        const bounds = this.store
            .stmt(
                `SELECT COUNT(*) AS cnt, MIN(event_time) AS min_t, MAX(event_time) AS max_t
                 FROM passive_events
                 WHERE topic_id = ? AND valid = 1`,
            )
            .get(topicId) as
            { cnt: number; min_t: string | null; max_t: string | null } | undefined;
        if (!bounds || Number(bounds.cnt) === 0) {
            this.store
                .stmt(
                    `UPDATE passive_topics
                     SET status = CASE WHEN status = 'merged' THEN 'merged' ELSE 'archived' END,
                         updated_at = ?
                     WHERE topic_id = ?`,
                )
                .run(nowIso, topicId);
            return;
        }
        this.store
            .stmt(
                "UPDATE passive_topics SET started_at = ?, ended_at = ?, updated_at = ? WHERE topic_id = ?",
            )
            .run(bounds.min_t ?? nowIso, bounds.max_t ?? nowIso, nowIso, topicId);
    }
}
