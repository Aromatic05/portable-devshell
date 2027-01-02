import { randomUUID } from "node:crypto";

import {
    compactObject,
    parseThreadPath,
    type AttachedEnvironment,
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

import { clampLimit, colStr, parseJsonCol } from "./DomainHelpers.js";
import {
    DRIVERS_COLUMNS,
    ITEMS_FTS_TRIGGERS_SQL,
    SCHEMA_VERSION,
    THREADS_COLUMNS,
    THREADS_INDEXES_SQL,
    TRIGGERS_COLUMNS,
    V2_SCHEMA_SQL,
    driversTableSql,
    threadsTableSql,
    triggersTableSql,
} from "./Schema.js";
import { escapeLike, sanitizeFtsTokens, SqliteBaseStore, toFtsQuery } from "./SqliteBaseStore.js";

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

export class Store extends SqliteBaseStore {
    private readonly txAfterCommit: (() => void)[][] = [];
    private writeCount = 0;
    private revision = 0;
    private revisionDirty = false;
    private eventLogIdCache?: string;

    constructor(options: StoreOptions) {
        super(options.dbPath, "sp");
        const hadTrigram = Boolean(
            this.db
                .prepare(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'items_fts_trigram'",
                )
                .get(),
        );
        this.db.exec(V2_SCHEMA_SQL);
        this.ensureColumns();
        this.migrateToV3();
        this.db.exec("DROP INDEX IF EXISTS idx_items_thread_seq");
        this.ensureItemFtsTriggers(hadTrigram);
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
${driversTableSql("drivers_v3")}
INSERT INTO drivers_v3 (${DRIVERS_COLUMNS})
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
${threadsTableSql("threads_v3")}
INSERT INTO threads_v3 (${THREADS_COLUMNS})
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
    elapsed_ms, revision, history_version, created_at, updated_at
FROM threads;
DROP TABLE threads;
ALTER TABLE threads_v3 RENAME TO threads;
${THREADS_INDEXES_SQL}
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
            ["triggers", "once", "ALTER TABLE triggers ADD COLUMN once INTEGER NOT NULL DEFAULT 0"],
            [
                "triggers",
                "delivery_mode",
                "ALTER TABLE triggers ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'followUp'",
            ],
            ["triggers", "callback_secret", "ALTER TABLE triggers ADD COLUMN callback_secret TEXT"],
            ["triggers", "task_id", "ALTER TABLE triggers ADD COLUMN task_id TEXT"],
            ["sessions", "memory_scope_id", "ALTER TABLE sessions ADD COLUMN memory_scope_id TEXT"],
            ["sessions", "profile_id", "ALTER TABLE sessions ADD COLUMN profile_id TEXT"],
            ["turns", "origin_json", "ALTER TABLE turns ADD COLUMN origin_json TEXT"],
            ["triggers", "at_iso", "ALTER TABLE triggers ADD COLUMN at_iso TEXT"],
            ["triggers", "timezone", "ALTER TABLE triggers ADD COLUMN timezone TEXT"],
            [
                "triggers",
                "active_hours_json",
                "ALTER TABLE triggers ADD COLUMN active_hours_json TEXT",
            ],
            [
                "triggers",
                "idle_only",
                "ALTER TABLE triggers ADD COLUMN idle_only INTEGER NOT NULL DEFAULT 0",
            ],
            [
                "triggers",
                "silent_when_ok",
                "ALTER TABLE triggers ADD COLUMN silent_when_ok INTEGER NOT NULL DEFAULT 0",
            ],
            ["triggers", "binding_id", "ALTER TABLE triggers ADD COLUMN binding_id TEXT"],
            ["triggers", "static_text", "ALTER TABLE triggers ADD COLUMN static_text TEXT"],
            [
                "threads",
                "history_version",
                "ALTER TABLE threads ADD COLUMN history_version INTEGER NOT NULL DEFAULT 1",
            ],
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

    private getTableSql(table: string): string {
        const row = this.db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(table) as { sql?: string } | undefined;
        return row?.sql ?? "";
    }

    private migrateToV3(): void {
        const triggersSql = this.getTableSql("triggers");
        const needTriggers = triggersSql.length > 0 && !triggersSql.includes("'at'");

        if (!needTriggers) {
            this.stmt(
                "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run(String(SCHEMA_VERSION));
            return;
        }

        this.db.exec("PRAGMA foreign_keys = OFF");
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (needTriggers) {
                this.db.exec(`
${triggersTableSql("triggers_v3")}
INSERT INTO triggers_v3 (${TRIGGERS_COLUMNS})
SELECT ${TRIGGERS_COLUMNS}
FROM triggers;
DROP TABLE triggers;
ALTER TABLE triggers_v3 RENAME TO triggers;
`);
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        } finally {
            this.db.exec("PRAGMA foreign_keys = ON");
        }
        const fkErrors = this.db.prepare("PRAGMA foreign_key_check").all();
        if (fkErrors.length > 0) {
            throw new Error(
                `SQLite foreign_key_check failed after v3 migration: ${JSON.stringify(fkErrors)}`,
            );
        }
        this.stmt(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(String(SCHEMA_VERSION));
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
        opts: {
            beforeSeq?: number;
            fromSeq?: number;
            toSeq?: number;
            kinds?: readonly string[];
            limit?: number;
        } = {},
    ): { items: StepItem[]; hasMore: boolean; oldestSeq?: number } {
        const limit = clampLimit(opts.limit, 200, 1000);
        const clauses = ["thread_id = ?"];
        const params: (string | number)[] = [threadId];
        if (opts.fromSeq !== undefined) {
            clauses.push("seq >= ?");
            params.push(opts.fromSeq);
        }
        if (opts.toSeq !== undefined) {
            clauses.push("seq <= ?");
            params.push(opts.toSeq);
        }
        if (opts.beforeSeq !== undefined) {
            clauses.push("seq < ?");
            params.push(opts.beforeSeq);
        }
        if (opts.kinds && opts.kinds.length > 0) {
            clauses.push(`kind IN (${opts.kinds.map(() => "?").join(", ")})`);
            params.push(...opts.kinds);
        }
        const ascending = opts.fromSeq !== undefined;
        const rows = this.stmt(
            `SELECT payload_json FROM items
             WHERE ${clauses.join(" AND ")}
             ORDER BY seq ${ascending ? "ASC" : "DESC"} LIMIT ?`,
        ).all(...params, limit + 1) as { payload_json: string }[];
        const hasMore = rows.length > limit;
        const slice = hasMore ? rows.slice(0, limit) : rows;
        if (!ascending) slice.reverse();
        const items = slice.map((r) => JSON.parse(r.payload_json) as StepItem);
        const oldestSeq = items[0]?.seq;
        return { items, hasMore, ...(oldestSeq !== undefined ? { oldestSeq } : {}) };
    }

    searchItems(query: string, opts: SearchItemsOptions = {}): SearchItemHit[] {
        const tokens = sanitizeFtsTokens(query);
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
