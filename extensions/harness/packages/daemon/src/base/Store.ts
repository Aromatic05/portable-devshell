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
import { SCHEMA_VERSION, V2_SCHEMA_SQL } from "./Schema.js";

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export interface StoreOptions {
    readonly dbPath: string;
}

export interface SearchItemsOptions {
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

function escapeFtsPhrase(query: string): string {
    const tokens = query
        .trim()
        .split(/\s+/u)
        .filter((t) => t.length > 0)
        .map((t) => `"${t.replace(/"/gu, '""')}"`);
    return tokens.join(" AND ");
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

export class Store {
    readonly db: DatabaseSync;
    readonly dbPath: string;
    private readonly statements = new Map<string, StatementSync>();
    private txDepth = 0;
    private writeCount = 0;

    constructor(options: StoreOptions) {
        this.dbPath = options.dbPath;
        if (options.dbPath !== ":memory:") {
            mkdirSync(dirname(options.dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(options.dbPath);
        this.db.exec(V2_SCHEMA_SQL);
        this.ensureColumns();
        this.initMeta();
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
        const row = this.stmt("SELECT value FROM meta WHERE key = 'revision'").get() as
            { value: string } | undefined;
        return row ? Number(row.value) : 0;
    }

    bumpRevision(): number {
        const next = this.getRevision() + 1;
        this.stmt("UPDATE meta SET value = ? WHERE key = 'revision'").run(String(next));
        this.noteWrite();
        return next;
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        const sp = `sp_${depth}`;
        if (depth === 0) {
            this.db.exec("BEGIN IMMEDIATE");
        } else {
            this.db.exec(`SAVEPOINT ${sp}`);
        }
        this.txDepth = depth + 1;
        try {
            const result = fn();
            if (depth === 0) {
                this.db.exec("COMMIT");
            } else {
                this.db.exec(`RELEASE SAVEPOINT ${sp}`);
            }
            return result;
        } catch (error) {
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
            throw error;
        } finally {
            this.txDepth = depth;
        }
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
        const trimmed = query.trim();
        if (!trimmed) return [];
        const limit = clampLimit(opts.limit, 50, 200);
        const useLike = CJK_RE.test(trimmed);
        const matchParam = useLike ? `%${escapeLike(trimmed)}%` : escapeFtsPhrase(trimmed);
        if (!matchParam) return [];

        const conditions = [useLike ? "i.text LIKE ? ESCAPE '\\'" : "items_fts MATCH ?"];
        const params: (string | number)[] = [matchParam];
        if (opts.threadId) {
            conditions.push("i.thread_id = ?");
            params.push(opts.threadId);
        }
        if (opts.sessionId) {
            conditions.push("t.session_id = ?");
            params.push(opts.sessionId);
        }
        params.push(limit);

        const fromClause = useLike
            ? "FROM items i"
            : "FROM items_fts JOIN items i ON i.rowid = items_fts.rowid";
        const sql = `SELECT i.id, i.thread_id, t.session_id, i.seq, i.kind, i.text, i.created_at
            ${fromClause}
            JOIN threads t ON t.id = i.thread_id
            WHERE ${conditions.join(" AND ")}
            ORDER BY i.created_at DESC
            LIMIT ?`;
        const rows = this.stmt(sql).all(...params) as {
            id: string;
            thread_id: string;
            session_id: string;
            seq: number;
            kind: string;
            text: string;
            created_at: string;
        }[];
        return rows.map((r) => ({
            id: r.id,
            threadId: r.thread_id,
            sessionId: r.session_id,
            seq: r.seq,
            kind: r.kind,
            text: r.text,
            createdAt: r.created_at,
        }));
    }

    searchMemories(query: string, opts: SearchMemoriesOptions = {}): MemoryEntry[] {
        const trimmed = query.trim();
        if (!trimmed) return [];
        const limit = clampLimit(opts.limit, 50, 200);
        const useLike = CJK_RE.test(trimmed);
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
