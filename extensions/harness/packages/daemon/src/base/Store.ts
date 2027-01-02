import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import {
    compactObject,
    parseThreadPath,
    type AttachedEnvironment,
    type MemoryEntry,
    type PermissionDecision,
    type PermissionRule,
    type PermissionScope,
    type Project,
    type ProjectDefaults,
    type ProjectScript,
    type ProjectWorktreePolicy,
    type StepItem,
    type Thread,
} from "@portable-devshell/harness-contracts";

import {
    buildScopeVisibilitySql,
    clampLimit,
    colStr,
    parseJsonCol,
    type ScopeAnchors,
} from "./DomainHelpers.js";
import { ITEMS_FTS_TRIGGERS_SQL, SCHEMA_VERSION, V2_SCHEMA_SQL } from "./Schema.js";

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

export interface StoreOptions {
    readonly dbPath: string;
}

export interface SearchItemsOptions {
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly limit?: number;
}

export interface SearchItemHit {
    readonly id: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly seq: number;
    readonly kind: string;
    readonly text: string;
    readonly payloadJson: string;
    readonly createdAt: string;
}

export interface SearchMemoriesOptions {
    readonly scope?: MemoryEntry["scope"];
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly limit?: number;
    readonly visibleTo?: ScopeAnchors;
}

function extractItemSearchText(item: StepItem): string {
    switch (item.kind) {
        case "user_message":
        case "assistant_message":
        case "reasoning":
        case "status_note":
            return item.text;
        case "tool_call":
            return `${item.toolName} ${item.input !== undefined ? JSON.stringify(item.input) : ""}`.trim();
        case "tool_result":
            return `${item.toolName} ${item.output ?? ""}`.trim();
        case "plan_update":
            return item.steps.map((s) => s.title).join("\n");
        case "compaction":
            return item.summary;
        case "handoff":
            return item.handoff.summary;
        case "ui_render":
            return `${item.title ?? ""} ${JSON.stringify(item.spec)}`.trim();
        case "diff_summary":
            return item.files.map((f) => f.path).join("\n");
        case "error":
            return `${item.code ?? ""} ${item.message}`.trim();
    }
}

function sanitizeQueryTokens(query: string): string[] {
    // Strip NUL and ASCII control chars so FTS5 never throws `unterminated string`
    return query
        .replace(/\p{Cc}+/gu, " ")
        .trim()
        .split(/\s+/u)
        .filter((t) => t.length > 0);
}

function toFtsQuery(tokens: readonly string[]): string {
    return tokens.map((t) => `"${t.replace(/"/gu, '""')}"`).join(" AND ");
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

export class Store {
    readonly db: DatabaseSync;
    readonly dbPath: string;
    private readonly statements = new Map<string, StatementSync>();
    private readonly txAfterCommit: (() => void)[][] = [];
    private txDepth = 0;
    private writeCount = 0;
    private revision = 0;
    private revisionDirty = false;
    private eventLogIdCache?: string;

    constructor(options: StoreOptions) {
        this.dbPath = options.dbPath;
        if (options.dbPath !== ":memory:") {
            mkdirSync(dirname(options.dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(options.dbPath);
        const hadTrigram = Boolean(
            this.db
                .prepare(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items_fts_trigram'",
                )
                .get(),
        );
        this.db.exec(V2_SCHEMA_SQL);
        this.db.exec("DROP INDEX IF EXISTS idx_items_thread_seq");
        this.ensureItemFtsTriggers(hadTrigram);
        this.ensureColumns();
        this.migrateLegacyAcpDriverKinds();
        this.initMeta();
        this.pruneExpiredIdempotencyKeys();
    }

    private ensureItemFtsTriggers(hadTrigram: boolean): void {
        const rows = this.db
            .prepare(
                "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_items_ai', 'trg_items_ad', 'trg_items_au')",
            )
            .all() as { name: string; sql: string | null }[];
        const byName = new Map(rows.map((r) => [r.name, r.sql ?? ""] as const));
        const needsUpgrade =
            !byName.get("trg_items_ai")?.includes("items_fts_trigram") ||
            !byName.get("trg_items_ad")?.includes("items_fts_trigram") ||
            !byName.get("trg_items_au")?.includes("items_fts_trigram") ||
            !/AFTER\s+UPDATE\s+OF\s+text\s+ON\s+items/iu.test(byName.get("trg_items_au") ?? "");
        if (needsUpgrade) {
            this.db.exec(`
DROP TRIGGER IF EXISTS trg_items_ai;
DROP TRIGGER IF EXISTS trg_items_ad;
DROP TRIGGER IF EXISTS trg_items_au;
${ITEMS_FTS_TRIGGERS_SQL}
`);
        }
        if (!hadTrigram && this.db.prepare("SELECT 1 FROM items LIMIT 1").get()) {
            this.db.exec("INSERT INTO items_fts_trigram(items_fts_trigram) VALUES ('rebuild')");
        }
    }

    private migrateLegacyAcpDriverKinds(): void {
        const ddlRows = this.db
            .prepare(
                "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('drivers', 'threads')",
            )
            .all() as { name: string; sql: string | null }[];
        const driversNeedsMigration = ddlRows.some(
            (r) => r.name === "drivers" && typeof r.sql === "string" && r.sql.includes("'acp'"),
        );
        const threadsNeedsMigration = ddlRows.some(
            (r) => r.name === "threads" && typeof r.sql === "string" && r.sql.includes("'acp'"),
        );
        if (!driversNeedsMigration && !threadsNeedsMigration) return;

        this.db.exec("PRAGMA foreign_keys = OFF;");
        try {
            this.db.exec("BEGIN IMMEDIATE;");
            if (driversNeedsMigration) {
                this.db.exec(`
CREATE TABLE drivers_v3 (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('agy', 'opencode', 'pi', 'codex', 'claude', 'native')),
    enabled INTEGER NOT NULL DEFAULT 1,
    command TEXT,
    args_json TEXT,
    env_json TEXT,
    api_base_url TEXT,
    api_key TEXT,
    protocol TEXT,
    metadata_json TEXT,
    models_json TEXT NOT NULL DEFAULT '[]',
    models_updated_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
INSERT INTO drivers_v3 (
    id, name, kind, enabled, command, args_json, env_json, api_base_url, api_key,
    protocol, metadata_json, models_json, models_updated_at, created_at, updated_at
)
SELECT
    id,
    CASE WHEN name = 'ACP Generic (OpenCode)' THEN 'OpenCode CLI' ELSE name END,
    CASE
        WHEN kind = 'acp' AND (id = 'acp-generic' OR lower(coalesce(command, '')) LIKE '%opencode%') THEN 'opencode'
        WHEN kind = 'acp' THEN 'agy'
        ELSE kind
    END,
    enabled, command, args_json, env_json, api_base_url, api_key,
    protocol, metadata_json, models_json, models_updated_at, created_at, updated_at
FROM drivers;
DROP TABLE drivers;
ALTER TABLE drivers_v3 RENAME TO drivers;
`);
            }
            if (threadsNeedsMigration) {
                this.db.exec(`
CREATE TABLE threads_v3 (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    segment TEXT NOT NULL,
    display_name TEXT,
    agent_type TEXT,
    spawned_by_json TEXT,
    role TEXT NOT NULL CHECK (role IN ('main', 'sidechat', 'subagent', 'automation')),
    status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'waiting', 'frozen', 'failed', 'terminated')),
    backing_kind TEXT NOT NULL CHECK (backing_kind IN ('owned', 'projected')),
    backing_json TEXT NOT NULL,
    external_id TEXT,
    handoff_json TEXT,
    handoff_pending INTEGER NOT NULL DEFAULT 0,
    driver_instance_id TEXT NOT NULL,
    driver_kind TEXT NOT NULL CHECK (driver_kind IN ('agy', 'opencode', 'pi', 'codex', 'claude', 'native')),
    model TEXT,
    reasoning_effort TEXT,
    workspace_override_json TEXT,
    boundary_json TEXT,
    context_json TEXT,
    plan_steps_json TEXT,
    suggested_prompt TEXT,
    active_tool TEXT,
    usage_limit_auto_resume INTEGER NOT NULL DEFAULT 0,
    usage_limit_reset_at TEXT,
    restart_note TEXT,
    active_since TEXT,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
INSERT INTO threads_v3 (
    id, session_id, parent_thread_id, segment, display_name, agent_type, spawned_by_json,
    role, status, backing_kind, backing_json, external_id, handoff_json, handoff_pending,
    driver_instance_id, driver_kind, model, reasoning_effort, workspace_override_json,
    boundary_json, context_json, plan_steps_json, suggested_prompt, active_tool,
    usage_limit_auto_resume, usage_limit_reset_at, restart_note, active_since,
    elapsed_ms, revision, created_at, updated_at
)
SELECT
    id, session_id, parent_thread_id, segment, display_name, agent_type, spawned_by_json,
    role, status, backing_kind, backing_json, external_id, handoff_json, handoff_pending,
    driver_instance_id,
    CASE
        WHEN driver_kind = 'acp' THEN COALESCE(
            (SELECT d.kind FROM drivers d WHERE d.id = threads.driver_instance_id),
            'agy'
        )
        ELSE driver_kind
    END,
    model, reasoning_effort, workspace_override_json,
    boundary_json, context_json, plan_steps_json, suggested_prompt, active_tool,
    usage_limit_auto_resume, usage_limit_reset_at, restart_note, active_since,
    elapsed_ms, revision, created_at, updated_at
FROM threads;
DROP TABLE threads;
ALTER TABLE threads_v3 RENAME TO threads;
CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_unique_segment
    ON threads (session_id, COALESCE(parent_thread_id, ''), segment);
CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_projected_ext
    ON threads (session_id, driver_instance_id, external_id)
    WHERE backing_kind = 'projected' AND external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_threads_session_created
    ON threads (session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_threads_parent
    ON threads (parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_threads_projected_status
    ON threads (backing_kind, status)
    WHERE backing_kind = 'projected';
`);
            }
            this.db
                .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)")
                .run(String(SCHEMA_VERSION));
            this.db.exec("COMMIT;");
        } catch (err) {
            this.db.exec("ROLLBACK;");
            throw err;
        } finally {
            this.db.exec("PRAGMA foreign_keys = ON;");
        }
    }

    private ensureColumns(): void {
        const required: readonly [table: string, column: string, ddl: string][] = [
            ["projects", "scripts_json", "ALTER TABLE projects ADD COLUMN scripts_json TEXT"],
            ["drivers", "metadata_json", "ALTER TABLE drivers ADD COLUMN metadata_json TEXT"],
            [
                "session_personas",
                "description",
                "ALTER TABLE session_personas ADD COLUMN description TEXT",
            ],
            [
                "session_personas",
                "enabled",
                "ALTER TABLE session_personas ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1",
            ],
            [
                "channel_bindings",
                "reply_mode",
                "ALTER TABLE channel_bindings ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'fallback'",
            ],
            [
                "channel_bindings",
                "inbound_enabled",
                "ALTER TABLE channel_bindings ADD COLUMN inbound_enabled INTEGER NOT NULL DEFAULT 1",
            ],
            [
                "channel_bindings",
                "outbound_enabled",
                "ALTER TABLE channel_bindings ADD COLUMN outbound_enabled INTEGER NOT NULL DEFAULT 1",
            ],
            ["triggers", "once", "ALTER TABLE triggers ADD COLUMN once INTEGER NOT NULL DEFAULT 0"],
            [
                "triggers",
                "delivery_mode",
                "ALTER TABLE triggers ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'followUp'",
            ],
            ["triggers", "callback_secret", "ALTER TABLE triggers ADD COLUMN callback_secret TEXT"],
            ["triggers", "task_id", "ALTER TABLE triggers ADD COLUMN task_id TEXT"],
            [
                "threads",
                "handoff_pending",
                "ALTER TABLE threads ADD COLUMN handoff_pending INTEGER NOT NULL DEFAULT 0",
            ],
            ["diff_comments", "excerpt", "ALTER TABLE diff_comments ADD COLUMN excerpt TEXT"],
        ];
        for (const [table, column, ddl] of required) {
            const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
            if (!cols.some((c) => c.name === column)) {
                this.db.exec(ddl);
            }
        }
    }

    private initMeta(): void {
        this.stmt("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(
            String(SCHEMA_VERSION),
        );
        this.stmt("INSERT OR IGNORE INTO meta (key, value) VALUES ('revision', '0')").run();
        this.stmt("INSERT OR IGNORE INTO meta (key, value) VALUES ('event_log_id', ?)").run(
            randomUUID(),
        );
        const revRow = this.stmt("SELECT value FROM meta WHERE key = 'revision'").get() as
            { value: string } | undefined;
        this.revision = revRow ? Number(revRow.value) : 0;
        this.revisionDirty = false;
    }

    pruneExpiredIdempotencyKeys(maxAgeMs = IDEMPOTENCY_KEY_TTL_MS, nowMs = Date.now()): number {
        const cutoff = new Date(nowMs - Math.max(0, maxAgeMs)).toISOString();
        const info = this.stmt("DELETE FROM idempotency_keys WHERE created_at < ?").run(cutoff);
        const deleted = Number(info.changes);
        if (deleted > 0) this.noteWrite();
        return deleted;
    }

    getEventLogId(): string {
        if (!this.eventLogIdCache) {
            const row = this.stmt("SELECT value FROM meta WHERE key = 'event_log_id'").get() as
                { value: string } | undefined;
            this.eventLogIdCache = row?.value || randomUUID();
            if (!row?.value) {
                this.stmt(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('event_log_id', ?)",
                ).run(this.eventLogIdCache);
            }
        }
        return this.eventLogIdCache;
    }

    onAfterCommit(fn: () => void): void {
        if (this.txDepth === 0) {
            fn();
            return;
        }
        this.txAfterCommit[this.txAfterCommit.length - 1]!.push(fn);
    }

    stmt(sql: string): StatementSync {
        let cached = this.statements.get(sql);
        if (!cached) {
            cached = this.db.prepare(sql);
            this.statements.set(sql, cached);
        }
        return cached;
    }

    noteWrite(): void {
        this.writeCount += 1;
    }

    getWriteCount(): number {
        return this.writeCount;
    }

    getRevision(): number {
        return this.revision;
    }

    bumpRevision(): number {
        const next = this.revision + 1;
        if (this.txDepth > 0) {
            this.revision = next;
            this.revisionDirty = true;
        } else {
            this.stmt("UPDATE meta SET value = ? WHERE key = 'revision'").run(String(next));
            this.revision = next;
        }
        this.noteWrite();
        return next;
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        const sp = `sp_${depth}`;
        const savedRevision = this.revision;
        const savedRevisionDirty = this.revisionDirty;
        if (depth === 0) {
            this.db.exec("BEGIN IMMEDIATE");
        } else {
            this.db.exec(`SAVEPOINT ${sp}`);
        }
        this.txDepth = depth + 1;
        this.txAfterCommit.push([]);
        let result!: T;
        let committedCallbacks: (() => void)[] | undefined;
        try {
            result = fn();
            if (depth === 0) {
                if (this.revisionDirty) {
                    this.stmt("UPDATE meta SET value = ? WHERE key = 'revision'").run(
                        String(this.revision),
                    );
                    this.revisionDirty = false;
                }
                this.db.exec("COMMIT");
                committedCallbacks = this.txAfterCommit.pop();
            } else {
                this.db.exec(`RELEASE SAVEPOINT ${sp}`);
                const merged = this.txAfterCommit.pop() ?? [];
                this.txAfterCommit[this.txAfterCommit.length - 1]!.push(...merged);
            }
        } catch (error) {
            this.revision = savedRevision;
            this.revisionDirty = savedRevisionDirty;
            this.txAfterCommit.pop();
            try {
                if (depth === 0) {
                    this.db.exec("ROLLBACK");
                } else {
                    this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
                    this.db.exec(`RELEASE SAVEPOINT ${sp}`);
                }
            } catch {
                // SQLite may have auto-rolled-back on constraint/commit failure
            }
            this.txDepth = depth;
            throw error;
        }
        this.txDepth = depth;
        if (committedCallbacks) {
            for (const cb of committedCallbacks) cb();
        }
        return result;
    }

    resolvePathToThreadId(path: string): string | undefined {
        const parsed = parseThreadPath(path);
        if (!parsed) return undefined;
        const rootRow = this.stmt(
            `SELECT id FROM threads
             WHERE session_id = ? AND parent_thread_id IS NULL AND segment = ?`,
        ).get(parsed.sid, parsed.rootSegment) as { id: string } | undefined;
        if (!rootRow) return undefined;
        let currentId = rootRow.id;
        for (const seg of parsed.childSegments) {
            const childRow = this.stmt(
                `SELECT id FROM threads
                 WHERE session_id = ? AND parent_thread_id = ? AND segment = ?`,
            ).get(parsed.sid, currentId, seg) as { id: string } | undefined;
            if (!childRow) return undefined;
            currentId = childRow.id;
        }
        return currentId;
    }

    insertItem(item: StepItem): void {
        const text = extractItemSearchText(item);
        this.stmt(
            `INSERT INTO items (id, thread_id, turn_id, seq, kind, text, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            item.id,
            item.threadId,
            item.turnId ?? null,
            item.seq,
            item.kind,
            text,
            JSON.stringify(item),
            item.createdAt,
        );
        this.noteWrite();
    }

    nextItemSeq(threadId: string): number {
        const row = this.stmt(
            "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM items WHERE thread_id = ?",
        ).get(threadId) as { max_seq: number };
        return Number(row.max_seq) + 1;
    }

    listItems(
        threadId: string,
        opts: { beforeSeq?: number; limit?: number } = {},
    ): { items: StepItem[]; hasMore: boolean; oldestSeq?: number } {
        const limit = clampLimit(opts.limit, 200, 1000);
        const rows = (
            opts.beforeSeq !== undefined
                ? this.stmt(
                      `SELECT payload_json FROM items
                       WHERE thread_id = ? AND seq < ?
                       ORDER BY seq DESC LIMIT ?`,
                  ).all(threadId, opts.beforeSeq, limit + 1)
                : this.stmt(
                      `SELECT payload_json FROM items
                       WHERE thread_id = ?
                       ORDER BY seq DESC LIMIT ?`,
                  ).all(threadId, limit + 1)
        ) as { payload_json: string }[];
        const hasMore = rows.length > limit;
        const slice = hasMore ? rows.slice(0, limit) : rows;
        slice.reverse();
        const items = slice.map((r) => JSON.parse(r.payload_json) as StepItem);
        const oldestSeq = items[0]?.seq;
        return { items, hasMore, ...(oldestSeq !== undefined ? { oldestSeq } : {}) };
    }

    searchItems(query: string, opts: SearchItemsOptions = {}): SearchItemHit[] {
        const tokens = sanitizeQueryTokens(query);
        if (tokens.length === 0) return [];
        const limit = clampLimit(opts.limit, 50, 200);
        const hasCjk = tokens.some((tok) => CJK_RE.test(tok));
        const trigramTokens = hasCjk ? tokens.filter((tok) => [...tok].length >= 3) : [];
        const useTrigram = hasCjk && trigramTokens.length > 0;
        const useLikeOnly = hasCjk && !useTrigram;

        const conditions: string[] = [];
        const params: (string | number)[] = [];
        if (useTrigram) {
            conditions.push("items_fts_trigram MATCH ?");
            params.push(toFtsQuery(trigramTokens));
            for (const tok of tokens) {
                if ([...tok].length < 3) {
                    conditions.push("i.text LIKE ? ESCAPE '\\'");
                    params.push(`%${escapeLike(tok)}%`);
                }
            }
        } else if (useLikeOnly) {
            for (const tok of tokens) {
                conditions.push("i.text LIKE ? ESCAPE '\\'");
                params.push(`%${escapeLike(tok)}%`);
            }
        } else {
            conditions.push("items_fts MATCH ?");
            params.push(toFtsQuery(tokens));
        }
        if (opts.threadId) {
            conditions.push("i.thread_id = ?");
            params.push(opts.threadId);
        }
        if (opts.sessionId) {
            conditions.push("t.session_id = ?");
            params.push(opts.sessionId);
        }
        if (opts.projectId) {
            conditions.push("s.project_id = ?");
            params.push(opts.projectId);
        }
        params.push(limit);

        const fromClause = useTrigram
            ? "FROM items_fts_trigram JOIN items i ON i.rowid = items_fts_trigram.rowid"
            : useLikeOnly
              ? "FROM items i"
              : "FROM items_fts JOIN items i ON i.rowid = items_fts.rowid";
        const projectJoin = opts.projectId ? "JOIN sessions s ON s.id = t.session_id" : "";
        const sql = `SELECT i.id, i.thread_id, t.session_id, i.seq, i.kind, i.text, i.payload_json, i.created_at
            ${fromClause}
            JOIN threads t ON t.id = i.thread_id
            ${projectJoin}
            WHERE ${conditions.join(" AND ")}
            ORDER BY i.created_at DESC
            LIMIT ?`;
        const rows = this.db.prepare(sql).all(...params) as {
            id: string;
            thread_id: string;
            session_id: string;
            seq: number;
            kind: string;
            text: string;
            payload_json: string;
            created_at: string;
        }[];
        return rows.map((r) => ({
            id: r.id,
            threadId: r.thread_id,
            sessionId: r.session_id,
            seq: r.seq,
            kind: r.kind,
            text: r.text,
            payloadJson: r.payload_json,
            createdAt: r.created_at,
        }));
    }

    searchMemories(query: string, opts: SearchMemoriesOptions = {}): MemoryEntry[] {
        const tokens = sanitizeQueryTokens(query);
        if (tokens.length === 0) return [];
        const limit = clampLimit(opts.limit, 50, 200);
        const useLike = tokens.some((tok) => CJK_RE.test(tok));
        const scopeFilters: string[] = [];
        const scopeParams: (string | number)[] = [];
        if (opts.scope) {
            scopeFilters.push("m.scope = ?");
            scopeParams.push(opts.scope);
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
            const vis = buildScopeVisibilitySql("m", opts.visibleTo);
            scopeFilters.push(vis.clause);
            scopeParams.push(...vis.params);
        }

        const extraWhere = scopeFilters.length > 0 ? ` AND ${scopeFilters.join(" AND ")}` : "";
        let rows: Record<string, unknown>[];
        if (useLike) {
            const tokenClauses: string[] = [];
            const likeParams: string[] = [];
            for (const tok of tokens) {
                const pat = `%${escapeLike(tok)}%`;
                tokenClauses.push(
                    "(m.key LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR COALESCE(m.tags_json, '') LIKE ? ESCAPE '\\')",
                );
                likeParams.push(pat, pat, pat, pat);
            }
            const sql = `SELECT m.* FROM memories m
                WHERE (${tokenClauses.join(" AND ")})${extraWhere}
                ORDER BY m.pinned DESC, m.updated_at DESC
                LIMIT ?`;
            rows = this.db.prepare(sql).all(...likeParams, ...scopeParams, limit) as Record<
                string,
                unknown
            >[];
        } else {
            const ftsExpr = toFtsQuery(tokens);
            const metaClauses: string[] = [];
            const metaParams: string[] = [];
            for (const tok of tokens) {
                const pat = `%${escapeLike(tok)}%`;
                metaClauses.push(
                    "(m.key LIKE ? ESCAPE '\\' OR COALESCE(m.tags_json, '') LIKE ? ESCAPE '\\')",
                );
                metaParams.push(pat, pat);
            }
            const sql = `SELECT m.* FROM memories m
                WHERE (
                    m.rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)
                    OR (${metaClauses.join(" AND ")})
                )${extraWhere}
                ORDER BY m.pinned DESC, m.updated_at DESC
                LIMIT ?`;
            rows = this.db
                .prepare(sql)
                .all(ftsExpr, ...metaParams, ...scopeParams, limit) as Record<string, unknown>[];
        }
        return rows.map(rowToMemoryEntry);
    }

    close(): void {
        this.statements.clear();
        this.db.close();
    }
}

export function rowToProject(row: Record<string, unknown>): Project {
    return compactObject({
        id: String(row.id),
        name: String(row.name),
        instance: String(row.instance),
        path: String(row.path),
        isScratch: row.is_scratch ? true : undefined,
        instructions:
            row.instructions !== null && row.instructions !== undefined
                ? String(row.instructions)
                : undefined,
        defaults: parseJsonCol<ProjectDefaults>(row.defaults_json),
        worktreePolicy: parseJsonCol<ProjectWorktreePolicy>(row.worktree_policy_json),
        attachedEnvironments: parseJsonCol<AttachedEnvironment[]>(row.attached_environments_json),
        scripts: parseJsonCol<ProjectScript[]>(row.scripts_json),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    }) as Project;
}

export function rowToPermissionRule(row: Record<string, unknown>): PermissionRule {
    return compactObject({
        id: String(row.id),
        scope: row.scope as PermissionScope,
        projectId: colStr(row.project_id),
        sessionId: colStr(row.session_id),
        threadId: colStr(row.thread_id),
        toolPattern: String(row.tool_pattern),
        commandPattern: colStr(row.command_pattern),
        decision: row.decision as PermissionDecision,
        note: colStr(row.note),
        createdAt: String(row.created_at),
    }) as PermissionRule;
}

export function rowToMemoryEntry(row: Record<string, unknown>): MemoryEntry {
    return compactObject({
        id: String(row.id),
        scope: row.scope as MemoryEntry["scope"],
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

export function rowToThread(row: Record<string, unknown>): Thread {
    return compactObject({
        id: String(row.id),
        sessionId: String(row.session_id),
        parentThreadId: colStr(row.parent_thread_id),
        segment: String(row.segment),
        displayName: colStr(row.display_name),
        agentType: colStr(row.agent_type),
        spawnedBy: parseJsonCol<Thread["spawnedBy"]>(row.spawned_by_json),
        role: row.role as Thread["role"],
        status: row.status as Thread["status"],
        backing: JSON.parse(String(row.backing_json)) as Thread["backing"],
        handoff: parseJsonCol<Thread["handoff"]>(row.handoff_json),
        handoffPending: row.handoff_pending ? true : undefined,
        driverInstanceId: String(row.driver_instance_id),
        driverKind: row.driver_kind as Thread["driverKind"],
        model: colStr(row.model),
        reasoningEffort: colStr(row.reasoning_effort) as Thread["reasoningEffort"],
        workspaceOverride: parseJsonCol<Thread["workspaceOverride"]>(row.workspace_override_json),
        boundary: parseJsonCol<Thread["boundary"]>(row.boundary_json),
        context: parseJsonCol<Thread["context"]>(row.context_json),
        planSteps: parseJsonCol<Thread["planSteps"]>(row.plan_steps_json),
        suggestedPrompt: colStr(row.suggested_prompt),
        activeTool: colStr(row.active_tool),
        usageLimitAutoResume: row.usage_limit_auto_resume ? true : undefined,
        usageLimitResetAt: colStr(row.usage_limit_reset_at),
        restartNote: colStr(row.restart_note),
        activeSince: colStr(row.active_since),
        elapsedMs: Number(row.elapsed_ms ?? 0),
        revision: Number(row.revision ?? 1),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    }) as Thread;
}
