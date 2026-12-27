import type { SQLInputValue } from "node:sqlite";

import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import * as S from "./Schema.js";
const { decodeEntity, escapeLike, json, num, optStr, SCHEMAS, str } = S;
export interface SearchMemoriesQuery {
    scope?: C.MemoryScope;
    projectId?: string;
    threadId?: string;
    query?: string;
    limit?: number;
    includeInherited?: boolean;
}
export interface SearchThreadsFilter {
    projectId?: string;
    sid?: string;
    lifecycle?: C.ThreadLifecycle | "all";
    activeOnly?: boolean;
    limit?: number;
}
export interface ShellRuntimeInfo {
    drivers: C.DriverStatusEntry[];
    instances: C.InstanceStatusEntry[];
    channels: C.ChannelAdapterStatus[];
    controlConnected: boolean;
    skills?: readonly C.SlashCommandDescriptor[];
    bots?: readonly C.BotStatusEntry[];
    botAdapters?: readonly C.BotAdapterDescriptor[];
}
export interface ThreadDetailExtras {
    availableCommands?: readonly C.SlashCommandDescriptor[];
    itemLimit?: number;
    preparedCompactionReady?: boolean;
    pendingHandoff?: C.ThreadPendingHandoff;
}
export function searchThreadsRepo(
    db: S.SqlDb,
    query: string,
    filter: SearchThreadsFilter = {},
): C.ThreadRecord[] {
    const trimmed = query.trim();
    const limit = Math.min(Math.max(1, filter.limit ?? 50), 200);
    const baseClauses: string[] = [];
    const baseParams: SQLInputValue[] = [];
    if (filter.projectId !== undefined) {
        baseClauses.push("t.project_id = ?");
        baseParams.push(filter.projectId);
    }
    if (filter.sid !== undefined) {
        baseClauses.push("t.sid = ?");
        baseParams.push(filter.sid);
    }
    if (filter.lifecycle !== undefined && filter.lifecycle !== "all") {
        baseClauses.push("t.lifecycle = ?");
        baseParams.push(filter.lifecycle);
    }
    if (filter.activeOnly === true) {
        baseClauses.push(`t.run_state IN (${S.ACTIVE_RUN_STATES.map(() => "?").join(", ")})`);
        baseParams.push(...S.ACTIVE_RUN_STATES);
    }
    const run = (extra?: string, extraParams: SQLInputValue[] = []) => {
        const all = extra ? [...baseClauses, extra] : baseClauses;
        const where = all.length ? `WHERE ${all.join(" AND ")}` : "";
        return db
            .all(
                `SELECT t.* FROM threads t ${where} ORDER BY t.updated_at DESC LIMIT ?`,
                ...baseParams,
                ...extraParams,
                limit,
            )
            .map((r) => decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads));
    };
    if (!trimmed || trimmed === "*") return run();
    const like = `%${escapeLike(trimmed)}%`;
    const ftsExpr = db.ftsAvailable ? S.toFtsQuery(trimmed) : "";
    if (ftsExpr) {
        try {
            const hits = run(
                "(t.title LIKE ? ESCAPE '\\' OR t.path LIKE ? ESCAPE '\\' OR t.id LIKE ? ESCAPE '\\' OR t.sid LIKE ? ESCAPE '\\' OR t.id IN (SELECT thread_id FROM items_fts WHERE items_fts MATCH ?))",
                [like, like, like, like, ftsExpr],
            );
            if (hits.length) return hits;
        } catch {
            /* fall back to LIKE */
        }
    }
    return run(
        "(t.title LIKE ? ESCAPE '\\' OR t.path LIKE ? ESCAPE '\\' OR t.id LIKE ? ESCAPE '\\' OR t.sid LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM items i WHERE i.thread_id = t.id AND i.payload_json LIKE ? ESCAPE '\\'))",
        [like, like, like, like, like],
    );
}
export function listItemsPageRepo(
    db: S.SqlDb,
    threadId: string,
    opts: { beforeSeq?: number; limit?: number } = {},
): { items: C.StepItem[]; hasMore: boolean; oldestSeq?: number } {
    const limit = Math.min(Math.max(1, opts.limit ?? 200), 500);
    const before = opts.beforeSeq !== undefined;
    const rows = db.all(
        `SELECT payload_json FROM items WHERE thread_id = ?${before ? " AND seq < ?" : ""} ORDER BY seq DESC, rowid DESC LIMIT ?`,
        ...(before ? [threadId, opts.beforeSeq!, limit + 1] : [threadId, limit + 1]),
    );
    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows)
        .reverse()
        .map((r) => S.stripDiffSummaryPatch(json<C.StepItem>(r.payload_json)));
    return { items, hasMore, ...compactObj({ oldestSeq: items[0]?.seq }) };
}
export function getLatestItemRepo(db: S.SqlDb, threadId: string): C.StepItem | undefined {
    const row = db.get(
        "SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq DESC, rowid DESC LIMIT 1",
        threadId,
    );
    return row ? S.stripDiffSummaryPatch(json<C.StepItem>(row.payload_json)) : undefined;
}
export function listActivityItemsRepo(db: S.SqlDb, threadId: string): C.StepItem[] {
    return db
        .all(
            "SELECT payload_json FROM items WHERE thread_id = ? AND kind IN ('tool_call', 'user_message', 'system_notice', 'agent_event') ORDER BY seq ASC, rowid ASC",
            threadId,
        )
        .map((r) => json<C.StepItem>(r.payload_json));
}
export function runStepRetentionRepo(db: S.SqlDb, nowMs = Date.now()): { prunedItems: number } {
    const TWO_DAYS = 2 * 86_400_000;
    const THIRTY_DAYS = 30 * 86_400_000;
    const MAX_BYTES = 8 * 1024;
    let prunedItems = 0;
    db.tx(() => {
        for (const t of db.listEntities<C.ThreadRecord>("threads", [], "created_at ASC")) {
            const age = nowMs - Date.parse(t.lastActivity ?? t.updatedAt);
            const pruneAll = (Boolean(t.parentThreadId) && age > TWO_DAYS) || age > THIRTY_DAYS;
            const compactedUpTo = t.compactedUpToSeq ?? 0;
            if (!pruneAll && compactedUpTo <= 0) continue;
            for (const row of db.all(
                "SELECT seq, created_at, payload_json FROM items WHERE thread_id = ? AND kind = 'tool_call' AND LENGTH(payload_json) > ?",
                t.id,
                MAX_BYTES,
            )) {
                const item = json<C.StepItem>(row.payload_json);
                if (
                    item.kind !== "tool_call" ||
                    !item.output ||
                    Buffer.byteLength(item.output, "utf8") <= MAX_BYTES
                )
                    continue;
                if (
                    !pruneAll &&
                    !(
                        num(row.seq) <= compactedUpTo &&
                        nowMs - Date.parse(str(row.created_at)) > TWO_DAYS
                    )
                )
                    continue;
                const updated: C.ToolCallStepItem = {
                    ...item,
                    output: "[Output pruned by retention policy]",
                };
                db.run(
                    "UPDATE items SET payload_json = ? WHERE id = ?",
                    JSON.stringify(updated),
                    item.id,
                );
                db.syncItemFts(updated);
                prunedItems += 1;
            }
        }
    });
    return { prunedItems };
}
export function searchMemoriesRepo(db: S.SqlDb, query: SearchMemoriesQuery = {}): C.MemoryRecord[] {
    if (query.includeInherited && !query.scope && (query.projectId || query.threadId)) {
        const base = compactObj({ query: query.query, limit: query.limit });
        const byId = new Map<string, C.MemoryRecord>();
        const add = (items: readonly C.MemoryRecord[]) => {
            for (const item of items) byId.set(item.id, item);
        };
        add(searchMemoriesRepo(db, { scope: "global", ...base }));
        if (query.projectId) {
            add(searchMemoriesRepo(db, { scope: "project", projectId: query.projectId, ...base }));
            if (!query.threadId)
                for (const t of db.listEntities<C.ThreadRecord>(
                    "threads",
                    [["project_id", query.projectId]],
                    "created_at ASC",
                ))
                    add(searchMemoriesRepo(db, { scope: "thread", threadId: t.id, ...base }));
        }
        if (query.threadId)
            add(searchMemoriesRepo(db, { scope: "thread", threadId: query.threadId, ...base }));
        const sorted = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return query.limit !== undefined ? sorted.slice(0, query.limit) : sorted;
    }
    const limit = Math.min(Math.max(1, query.limit ?? 50), 200);
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [col, val] of [
        ["m.scope", query.scope],
        ["m.project_id", query.projectId],
        ["m.thread_id", query.threadId],
    ] as const)
        if (val !== undefined) {
            clauses.push(`${col} = ?`);
            params.push(val);
        }
    const searchText = query.query?.trim() ?? "";
    if (searchText) {
        const ftsExpr = S.toFtsQuery(searchText);
        if (db.ftsAvailable && ftsExpr) {
            try {
                const rows = db.all(
                    `SELECT m.* FROM memories m INNER JOIN memories_fts ON memories_fts.memory_id = m.id
                     WHERE ${["memories_fts MATCH ?", ...clauses].join(" AND ")}
                     ORDER BY bm25(memories_fts), m.updated_at DESC LIMIT ?`,
                    ftsExpr,
                    ...params,
                    limit,
                );
                if (rows.length > 0)
                    return rows.map((r) => decodeEntity<C.MemoryRecord>(r, SCHEMAS.memories));
            } catch {
                // fall back to LIKE
            }
        }
        const like = `%${escapeLike(searchText)}%`;
        clauses.push(
            "(m.mem_key LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags_json LIKE ? ESCAPE '\\')",
        );
        params.push(like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return db
        .all(
            `SELECT m.* FROM memories m ${where} ORDER BY m.updated_at DESC LIMIT ?`,
            ...params,
            limit,
        )
        .map((r) => decodeEntity<C.MemoryRecord>(r, SCHEMAS.memories));
}
export function getGlobalSettingsRepo(db: S.SqlDb): C.GlobalSettings {
    const row = db.get(
        "SELECT settings_json, updated_at FROM global_settings WHERE id = ?",
        S.GLOBAL_SETTINGS_ROW_ID,
    );
    if (!row) return { ...DEFAULT_GLOBAL_SETTINGS };
    try {
        const parsed = JSON.parse(str(row.settings_json)) as Partial<C.GlobalSettings>;
        return S.mergeGlobalSettings(
            parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined,
            optStr(row.updated_at),
        );
    } catch {
        return S.mergeGlobalSettings(undefined, optStr(row.updated_at));
    }
}
export function saveGlobalSettingsRepo(
    db: S.SqlDb,
    raw: Partial<C.GlobalSettings>,
): C.GlobalSettings {
    const updatedAt = new Date().toISOString();
    const next = S.mergeGlobalSettings(raw, updatedAt);
    db.upsert("global_settings", "id", {
        id: S.GLOBAL_SETTINGS_ROW_ID,
        settings_json: JSON.stringify(next),
        updated_at: updatedAt,
    });
    return next;
}
