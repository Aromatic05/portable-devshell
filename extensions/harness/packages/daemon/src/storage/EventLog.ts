import type { SQLInputValue } from "node:sqlite";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import { json, num, optStr, str, type DbRow, type SqlDb } from "./Schema.js";

export interface EventStoreOptions {
    dbPath?: string;
    maxEvents?: number;
    env?: Readonly<Record<string, string | undefined>>;
}
export interface EventScope {
    projectId?: string;
    sid?: string;
    threadId?: string;
}
export interface ListEventsFilter {
    threadId?: string;
    sid?: string;
    projectId?: string;
    limit?: number;
}
export interface ListEventsResult {
    valid: boolean;
    events: C.StoredEventEnvelope[];
}
export interface ListPollEventsResult {
    valid: boolean;
    events: C.StoredEventEnvelope[];
    highestScannedSeq: number;
}
export type EventStoreListener = (envelope: C.StoredEventEnvelope) => void;

const POLL_RELEVANT_TYPES = ["thread.created", "turn.completed", "item.appended"] as const;

export const rowToEnvelope = (r: DbRow): C.StoredEventEnvelope => ({
    seq: num(r.seq),
    eventLogId: str(r.event_log_id),
    timestamp: str(r.timestamp),
    event: json<C.HarnessEvent>(r.payload),
    ...compactObj({
        projectId: optStr(r.project_id),
        sid: optStr(r.sid),
        threadId: optStr(r.thread_id),
    }),
});

export function deriveEventScope(ev: C.HarnessEvent, explicit: EventScope): EventScope {
    let { projectId, sid, threadId } = explicit;
    const r = ev as unknown as Record<
        string,
        Record<string, string | undefined> | string | undefined
    >;
    const nested = (k: string) =>
        typeof r[k] === "object" && r[k] !== null
            ? (r[k] as Record<string, string | undefined>)
            : undefined;
    const obj =
        nested("session") ??
        nested("thread") ??
        nested("memory") ??
        nested("turn") ??
        nested("item") ??
        nested("approval") ??
        nested("question") ??
        nested("post") ??
        nested("comment");
    if (ev.type === "project.upserted") projectId ??= ev.project.id;
    else if (ev.type === "project.deleted") projectId ??= ev.projectId;
    else if (ev.type === "permissions.updated") {
        projectId ??= ev.projectId;
        sid ??= ev.sid;
        threadId ??= ev.threadId;
    } else if (obj) {
        projectId ??= obj.projectId;
        sid ??= obj.sid;
        threadId ??=
            ev.type === "thread.created" || ev.type === "thread.updated" ? obj.id : obj.threadId;
    } else if (typeof r.threadId === "string") threadId ??= r.threadId;
    return { projectId, sid, threadId };
}

export function validateCursor(
    db: SqlDb,
    curLogId: string,
    curSeq: number,
    eventLogId: string,
    seq: number,
): boolean {
    if (eventLogId !== curLogId || !Number.isInteger(seq) || seq < 0 || seq > curSeq) return false;
    if (seq < curSeq) {
        const row = db.get("SELECT MIN(seq) AS min_seq FROM events");
        const oldest =
            row?.min_seq !== null && row?.min_seq !== undefined ? num(row.min_seq) : undefined;
        if (oldest !== undefined && seq < oldest - 1) return false;
    }
    return true;
}

export function queryEventsAfter(
    db: SqlDb,
    seq: number,
    filter: ListEventsFilter = {},
): C.StoredEventEnvelope[] {
    const clauses = ["seq > ?"];
    const params: SQLInputValue[] = [seq];
    for (const [col, val] of [
        ["thread_id", filter.threadId],
        ["sid", filter.sid],
        ["project_id", filter.projectId],
    ] as const) {
        if (val !== undefined) {
            clauses.push(`${col} = ?`);
            params.push(val);
        }
    }
    let sql = `SELECT seq, event_log_id, timestamp, project_id, sid, thread_id, payload FROM events WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`;
    if (filter.limit && filter.limit > 0) {
        sql += " LIMIT ?";
        params.push(filter.limit);
    }
    return db.all(sql, ...params).map(rowToEnvelope);
}

export function queryPollEventsAfter(
    db: SqlDb,
    afterSeq: number,
    latestSeq: number,
    targetThreadIds: readonly string[],
    limit = 200,
): ListPollEventsResult {
    const clamped = Math.min(Math.max(1, limit), 1000);
    if (targetThreadIds.length === 0)
        return { valid: true, events: [], highestScannedSeq: Math.max(afterSeq, latestSeq) };
    const rows = db.all(
        `SELECT seq, event_log_id, timestamp, project_id, sid, thread_id, payload FROM events
         WHERE seq > ? AND thread_id IN (${targetThreadIds.map(() => "?").join(", ")})
           AND event_type IN (${POLL_RELEVANT_TYPES.map(() => "?").join(", ")})
         ORDER BY seq ASC LIMIT ?`,
        afterSeq,
        ...targetThreadIds,
        ...POLL_RELEVANT_TYPES,
        clamped + 1,
    );
    const hasMore = rows.length > clamped;
    const events = (hasMore ? rows.slice(0, clamped) : rows).map(rowToEnvelope);
    return {
        valid: true,
        events,
        highestScannedSeq: hasMore ? events[events.length - 1]!.seq : Math.max(afterSeq, latestSeq),
    };
}
