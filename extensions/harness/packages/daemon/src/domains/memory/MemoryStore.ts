import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { compactObject, type MemoryEntry } from "@portable-devshell/harness-contracts";

import {
    buildMemoryVisibilitySql,
    clampLimit,
    colStr,
    parseJsonCol,
    type ScopeAnchors,
    type Store,
} from "../../base/index.js";

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const MEMORY_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS memory_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'thread')),
    memory_scope_id TEXT,
    project_id TEXT,
    session_id TEXT,
    thread_id TEXT,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_key
    ON memories (memory_scope_id, scope, key);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    title,
    content,
    content='memories',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content)
    VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content)
    VALUES ('delete', old.rowid, old.title, old.content);
    INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TABLE IF NOT EXISTS passive_topics (
    topic_id TEXT PRIMARY KEY,
    memory_scope_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ongoing' CHECK (status IN ('ongoing', 'resolved', 'archived', 'merged')),
    merged_into_topic_id TEXT REFERENCES passive_topics(topic_id) ON DELETE SET NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    manual_edited INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passive_topics_scope_status_updated
    ON passive_topics (memory_scope_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS passive_events (
    event_id TEXT PRIMARY KEY,
    memory_scope_id TEXT NOT NULL,
    topic_id TEXT NOT NULL REFERENCES passive_topics(topic_id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    event_time TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    from_seq INTEGER NOT NULL,
    to_seq INTEGER NOT NULL,
    first_item_id TEXT NOT NULL,
    last_item_id TEXT NOT NULL,
    history_version INTEGER NOT NULL,
    valid INTEGER NOT NULL DEFAULT 1,
    forgotten INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passive_events_scope_valid_time
    ON passive_events (memory_scope_id, valid, event_time DESC);

CREATE INDEX IF NOT EXISTS idx_passive_events_topic_time
    ON passive_events (topic_id, event_time ASC);

CREATE INDEX IF NOT EXISTS idx_passive_events_thread_hist_seq
    ON passive_events (thread_id, history_version, from_seq, to_seq);

CREATE TABLE IF NOT EXISTS passive_archive_batches (
    batch_id TEXT PRIMARY KEY,
    memory_scope_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    from_seq INTEGER NOT NULL,
    to_seq INTEGER NOT NULL,
    first_item_id TEXT NOT NULL,
    last_item_id TEXT NOT NULL,
    history_version INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'committed', 'invalidated')),
    created_at TEXT NOT NULL,
    committed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_passive_batches_status_created
    ON passive_archive_batches (status, created_at ASC);
`;

export interface MemoryStoreOptions {
    readonly dbPath: string;
    /** Optional legacy harness.db handle used once to import pre-split memory rows if memory.db is empty. */
    readonly legacyCoreStore?: Store;
}

export interface SearchMemoriesOptions {
    readonly scope?: MemoryEntry["scope"];
    readonly memoryScopeId?: string | null;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly limit?: number;
    readonly visibleTo?: ScopeAnchors;
}

function escapeFtsPhrase(query: string): string {
    const tokens = query
        .trim()
        .split(/\s+/u)
        .filter((t) => t.length > 0)
        .map((t) => `"${t.replace(/"/gu, '""')}"`);
    return tokens.join(" ");
}

function escapeLike(query: string): string {
    return query.replace(/[\\%_]/gu, (m) => `\\${m}`);
}

export function rowToMemoryEntry(row: Record<string, unknown>): MemoryEntry {
    return compactObject({
        id: String(row.id),
        scope: row.scope as MemoryEntry["scope"],
        memoryScopeId: colStr(row.memory_scope_id),
        projectId: colStr(row.project_id),
        sessionId: colStr(row.session_id),
        threadId: colStr(row.thread_id),
        key: String(row.key),
        title: String(row.title),
        content: String(row.content),
        tags: parseJsonCol<string[]>(row.tags_json),
        pinned: Boolean(row.pinned),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    }) as MemoryEntry;
}

export class MemoryStore {
    readonly dbPath: string;
    readonly db: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private txDepth = 0;

    constructor(options: MemoryStoreOptions) {
        this.dbPath = options.dbPath;
        if (options.dbPath !== ":memory:") {
            mkdirSync(dirname(options.dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(options.dbPath);
        this.db.exec(MEMORY_SCHEMA_SQL);
        if (options.legacyCoreStore) {
            this.importLegacyDataIfEmpty(options.legacyCoreStore);
        }
    }

    stmt(sql: string): StatementSync {
        let s = this.statements.get(sql);
        if (!s) {
            s = this.db.prepare(sql);
            this.statements.set(sql, s);
        }
        return s;
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        this.txDepth += 1;
        if (depth === 0) {
            this.db.exec("BEGIN IMMEDIATE");
        } else {
            this.db.exec(`SAVEPOINT mem_sp_${depth}`);
        }
        try {
            const result = fn();
            if (depth === 0) {
                this.db.exec("COMMIT");
            } else {
                this.db.exec(`RELEASE SAVEPOINT mem_sp_${depth}`);
            }
            return result;
        } catch (error) {
            try {
                if (depth === 0) {
                    this.db.exec("ROLLBACK");
                } else {
                    this.db.exec(`ROLLBACK TO SAVEPOINT mem_sp_${depth}`);
                    this.db.exec(`RELEASE SAVEPOINT mem_sp_${depth}`);
                }
            } catch {
                // ignore rollback failure
            }
            throw error;
        } finally {
            this.txDepth -= 1;
        }
    }

    searchMemories(query: string, opts: SearchMemoriesOptions = {}): MemoryEntry[] {
        const trimmed = query.trim();
        if (!trimmed) return [];
        const limit = clampLimit(opts.limit, 50, 200);
        const useLike = CJK_RE.test(trimmed) || trimmed.length <= 2;

        const scopeFilters: string[] = [];
        const scopeParams: (string | number)[] = [];
        if (opts.scope) {
            scopeFilters.push("m.scope = ?");
            scopeParams.push(opts.scope);
        }
        if (opts.memoryScopeId === null) {
            scopeFilters.push("m.memory_scope_id IS NULL");
        } else if (opts.memoryScopeId) {
            scopeFilters.push("m.memory_scope_id = ?");
            scopeParams.push(opts.memoryScopeId);
        }
        if (opts.projectId) {
            scopeFilters.push("m.project_id = ?");
            scopeParams.push(opts.projectId);
        }
        if (opts.sessionId) {
            scopeFilters.push("m.session_id = ?");
            scopeParams.push(opts.sessionId);
        }
        if (opts.threadId) {
            scopeFilters.push("m.thread_id = ?");
            scopeParams.push(opts.threadId);
        }
        if (opts.visibleTo) {
            const vis = buildMemoryVisibilitySql("m", opts.visibleTo);
            scopeFilters.push(vis.clause);
            scopeParams.push(...vis.params);
        }

        const extraWhere = scopeFilters.length > 0 ? ` AND ${scopeFilters.join(" AND ")}` : "";
        let rows: Record<string, unknown>[];
        if (useLike) {
            const pat = `%${escapeLike(trimmed)}%`;
            const sql = `SELECT m.* FROM memories m
                WHERE (m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\')${extraWhere}
                ORDER BY m.pinned DESC, m.updated_at DESC
                LIMIT ?`;
            rows = this.stmt(sql).all(pat, pat, ...scopeParams, limit) as Record<string, unknown>[];
        } else {
            const ftsExpr = escapeFtsPhrase(trimmed);
            if (!ftsExpr) return [];
            const sql = `SELECT m.* FROM memories_fts
                JOIN memories m ON m.rowid = memories_fts.rowid
                WHERE memories_fts MATCH ?${extraWhere}
                ORDER BY m.pinned DESC, m.updated_at DESC
                LIMIT ?`;
            rows = this.stmt(sql).all(ftsExpr, ...scopeParams, limit) as Record<string, unknown>[];
        }
        return rows.map(rowToMemoryEntry);
    }

    close(): void {
        this.statements.clear();
        this.db.close();
    }

    private importLegacyDataIfEmpty(legacyCoreStore: Store): void {
        const done = this.stmt(
            "SELECT value FROM memory_meta WHERE key = 'legacy_imported'",
        ).get() as { value?: string } | undefined;
        if (done?.value === "1") return;

        const hasTable = (name: string): boolean =>
            Boolean(
                legacyCoreStore.db
                    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
                    .get(name),
            );

        const memCount = (
            this.stmt("SELECT COUNT(*) AS cnt FROM memories").get() as { cnt: number }
        ).cnt;
        if (memCount === 0 && hasTable("memories")) {
            const rows = legacyCoreStore.db.prepare("SELECT * FROM memories").all() as Record<
                string,
                unknown
            >[];
            if (rows.length > 0) {
                this.transaction(() => {
                    const ins = this.stmt(
                        `INSERT OR IGNORE INTO memories (
                            id, scope, memory_scope_id, project_id, session_id, thread_id,
                            key, title, content, tags_json, pinned, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    );
                    for (const r of rows) {
                        ins.run(
                            String(r.id),
                            String(r.scope),
                            r.memory_scope_id != null ? String(r.memory_scope_id) : null,
                            r.project_id != null ? String(r.project_id) : null,
                            r.session_id != null ? String(r.session_id) : null,
                            r.thread_id != null ? String(r.thread_id) : null,
                            String(r.key),
                            String(r.title),
                            String(r.content),
                            r.tags_json != null ? String(r.tags_json) : null,
                            Number(r.pinned ?? 0),
                            String(r.created_at),
                            String(r.updated_at),
                        );
                    }
                });
            }
        }

        const topicCount = (
            this.stmt("SELECT COUNT(*) AS cnt FROM passive_topics").get() as { cnt: number }
        ).cnt;
        if (topicCount === 0 && hasTable("passive_topics")) {
            const topics = legacyCoreStore.db
                .prepare("SELECT * FROM passive_topics")
                .all() as Record<string, unknown>[];
            const events = hasTable("passive_events")
                ? (legacyCoreStore.db.prepare("SELECT * FROM passive_events").all() as Record<
                      string,
                      unknown
                  >[])
                : [];
            const batches = hasTable("passive_archive_batches")
                ? (legacyCoreStore.db
                      .prepare("SELECT * FROM passive_archive_batches")
                      .all() as Record<string, unknown>[])
                : [];
            if (topics.length > 0 || events.length > 0 || batches.length > 0) {
                this.transaction(() => {
                    const insTopic = this.stmt(
                        `INSERT OR IGNORE INTO passive_topics (
                            topic_id, memory_scope_id, title, summary, status, merged_into_topic_id,
                            started_at, ended_at, version, manual_edited, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    );
                    for (const t of topics) {
                        insTopic.run(
                            String(t.topic_id),
                            String(t.memory_scope_id),
                            String(t.title),
                            String(t.summary),
                            String(t.status),
                            null,
                            String(t.started_at),
                            String(t.ended_at),
                            Number(t.version ?? 1),
                            Number(t.manual_edited ?? 0),
                            String(t.updated_at),
                        );
                    }
                    const updMerged = this.stmt(
                        "UPDATE passive_topics SET merged_into_topic_id = ? WHERE topic_id = ?",
                    );
                    for (const t of topics) {
                        if (t.merged_into_topic_id != null) {
                            updMerged.run(String(t.merged_into_topic_id), String(t.topic_id));
                        }
                    }
                    const insEvent = this.stmt(
                        `INSERT OR IGNORE INTO passive_events (
                            event_id, memory_scope_id, topic_id, batch_id, event_time, title, summary,
                            session_id, thread_id, from_seq, to_seq, first_item_id, last_item_id,
                            history_version, valid, forgotten, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    );
                    for (const e of events) {
                        insEvent.run(
                            String(e.event_id),
                            String(e.memory_scope_id),
                            String(e.topic_id),
                            String(e.batch_id),
                            String(e.event_time),
                            String(e.title),
                            String(e.summary),
                            String(e.session_id),
                            String(e.thread_id),
                            Number(e.from_seq),
                            Number(e.to_seq),
                            String(e.first_item_id),
                            String(e.last_item_id),
                            Number(e.history_version),
                            Number(e.valid ?? 1),
                            Number(e.forgotten ?? 0),
                            String(e.updated_at),
                        );
                    }
                    const insBatch = this.stmt(
                        `INSERT OR IGNORE INTO passive_archive_batches (
                            batch_id, memory_scope_id, session_id, thread_id, from_seq, to_seq,
                            first_item_id, last_item_id, history_version, payload_json, status,
                            created_at, committed_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    );
                    for (const b of batches) {
                        insBatch.run(
                            String(b.batch_id),
                            String(b.memory_scope_id),
                            String(b.session_id),
                            String(b.thread_id),
                            Number(b.from_seq),
                            Number(b.to_seq),
                            String(b.first_item_id),
                            String(b.last_item_id),
                            Number(b.history_version),
                            String(b.payload_json),
                            String(b.status),
                            String(b.created_at),
                            b.committed_at != null ? String(b.committed_at) : null,
                        );
                    }
                });
            }
        }
        this.stmt(
            "INSERT OR REPLACE INTO memory_meta (key, value) VALUES ('legacy_imported', '1')",
        ).run();
    }
}
