import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type {
    ApprovalRecord,
    ApprovalStatus,
    BoardPostRecord,
    ChannelAdapterStatus,
    DiffCommentRecord,
    DiffFileRecord,
    DriverInstanceConfig,
    DriverKind,
    DriverStatusEntry,
    ExecutionMode,
    HarnessEvent,
    InstanceStatusEntry,
    InteractMode,
    JsonValue,
    MemoryRecord,
    MemoryScope,
    ProjectRecord,
    RunState,
    ScheduleRecord,
    SessionRecord,
    ShellSnapshot,
    StepItem,
    StoredEventEnvelope,
    TargetSpec,
    ThreadDetailSnapshot,
    ThreadLifecycle,
    ThreadOrigin,
    ThreadRecord,
    TokenUsage,
    TurnRecord,
} from "@portable-devshell/harness-contracts";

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
    events: StoredEventEnvelope[];
}

export interface SearchMemoriesQuery {
    scope?: MemoryScope;
    projectId?: string;
    threadId?: string;
    query?: string;
    limit?: number;
}

export interface SearchThreadsFilter {
    projectId?: string;
    sid?: string;
    limit?: number;
}

export interface ShellRuntimeInfo {
    drivers: DriverStatusEntry[];
    instances: InstanceStatusEntry[];
    channels: ChannelAdapterStatus[];
    controlConnected: boolean;
}

export type EventStoreListener = (envelope: StoredEventEnvelope) => void;

type DbRow = Record<string, unknown>;

const ACTIVE_RUN_STATES: readonly RunState[] = [
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
];

function asString(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function asOptionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown, fallback = 0): number {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "bigint") return Number(value);
    return fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "bigint") return Number(value);
    return undefined;
}

function parseJson<T>(raw: unknown): T {
    return JSON.parse(asString(raw)) as T;
}

function parseOptionalJson<T>(raw: unknown): T | undefined {
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    return JSON.parse(raw) as T;
}

function toFtsQuery(query: string): string {
    const tokens = query
        .trim()
        .split(/\s+/u)
        .map((token) => token.replace(/["*^():]/gu, "").trim())
        .filter((token) => token.length > 0);
    if (tokens.length === 0) return "";
    return tokens.map((token) => `"${token}"*`).join(" AND ");
}

function applyItemDelta(
    item: StepItem,
    event: Extract<HarnessEvent, { type: "item.delta" }>,
): StepItem {
    switch (item.kind) {
        case "assistant_message":
        case "thinking":
            return {
                ...item,
                text:
                    event.field === "text" && event.delta !== undefined
                        ? `${item.text}${event.delta}`
                        : item.text,
                ...(event.streaming !== undefined ? { streaming: event.streaming } : {}),
            };
        case "user_message":
        case "system_notice":
            return event.field === "text" && event.delta !== undefined
                ? { ...item, text: `${item.text}${event.delta}` }
                : item;
        case "tool_call":
            return {
                ...item,
                output:
                    (event.field === "output" || event.field === "text") &&
                    event.delta !== undefined
                        ? `${item.output ?? ""}${event.delta}`
                        : item.output,
                status: event.status ?? item.status,
                error:
                    event.error !== undefined
                        ? event.error
                        : event.field === "error" && event.delta !== undefined
                          ? `${item.error ?? ""}${event.delta}`
                          : item.error,
                durationMs: event.durationMs ?? item.durationMs,
            };
        default:
            return item;
    }
}

function buildDefaultDriverConfigs(
    env: Readonly<Record<string, string | undefined>>,
): DriverInstanceConfig[] {
    const hasOpenAiKey = Boolean(env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim().length > 0);
    return [
        {
            id: "native-default",
            name: "Native Agent (Default)",
            driver: "native",
            enabled: true,
            apiProtocol: hasOpenAiKey ? "openai-responses" : "mock",
            model: hasOpenAiKey ? "gpt-5.4" : "native-mock",
            models: ["native-mock", "gpt-5.4", "claude-sonnet-4-6"],
            defaultExecutionMode: "local-hybrid",
        },
        {
            id: "claude-cli",
            name: "Claude Code CLI",
            driver: "claude",
            enabled: true,
            command: "claude",
            defaultExecutionMode: "local-hybrid",
        },
        {
            id: "codex-cli",
            name: "Codex CLI",
            driver: "codex",
            enabled: true,
            command: "codex",
            defaultExecutionMode: "local-hybrid",
        },
        {
            id: "acp-generic",
            name: "ACP Generic (OpenCode)",
            driver: "acp",
            enabled: false,
            command: "opencode",
            args: ["acp"],
            defaultExecutionMode: "local-hybrid",
        },
    ];
}

export class EventStore {
    readonly #db: DatabaseSync;
    readonly #maxEvents: number;
    readonly #listeners = new Set<EventStoreListener>();
    #eventLogId = "";
    #seq = 0;
    #ftsAvailable = false;
    #closed = false;

    constructor(options: EventStoreOptions = {}) {
        const dbPath = options.dbPath ?? ":memory:";
        if (dbPath !== ":memory:") {
            mkdirSync(dirname(dbPath), { recursive: true });
        }
        this.#maxEvents = options.maxEvents ?? 50_000;
        this.#db = new DatabaseSync(dbPath);
        this.#db.exec("PRAGMA journal_mode = WAL;");
        this.#db.exec("PRAGMA synchronous = NORMAL;");
        this.#db.exec("PRAGMA foreign_keys = ON;");
        this.#initSchema();
        this.#loadMeta();
        this.#seedDefaultDrivers(options.env ?? process.env);
    }

    get eventLogId(): string {
        return this.#eventLogId;
    }

    get latestSeq(): number {
        return this.#seq;
    }

    subscribe(listener: EventStoreListener): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    getOldestAvailableSeq(): number | undefined {
        const row = this.#db.prepare("SELECT MIN(seq) AS min_seq FROM events").get() as
            DbRow | undefined;
        if (!row || row.min_seq === null || row.min_seq === undefined) {
            return undefined;
        }
        return asNumber(row.min_seq);
    }

    appendEvent(event: HarnessEvent, scope: EventScope = {}): StoredEventEnvelope {
        const timestamp = new Date().toISOString();
        const derivedScope = this.#deriveScope(event, scope);

        this.#db.exec("BEGIN IMMEDIATE");
        let envelope: StoredEventEnvelope;
        try {
            const nextSeq = this.#seq + 1;
            envelope = {
                seq: nextSeq,
                eventLogId: this.#eventLogId,
                timestamp,
                ...(derivedScope.projectId !== undefined
                    ? { projectId: derivedScope.projectId }
                    : {}),
                ...(derivedScope.sid !== undefined ? { sid: derivedScope.sid } : {}),
                ...(derivedScope.threadId !== undefined ? { threadId: derivedScope.threadId } : {}),
                event,
            };

            this.#db
                .prepare(
                    `INSERT INTO events (seq, event_log_id, timestamp, project_id, sid, thread_id, event_type, payload)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    envelope.seq,
                    envelope.eventLogId,
                    envelope.timestamp,
                    envelope.projectId ?? null,
                    envelope.sid ?? null,
                    envelope.threadId ?? null,
                    event.type,
                    JSON.stringify(event),
                );

            this.#db
                .prepare(
                    `INSERT INTO meta (key, value) VALUES ('last_seq', ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                )
                .run(String(nextSeq));

            this.#applyProjection(event, envelope);

            this.#db.exec("COMMIT");
            this.#seq = nextSeq;
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Ignore rollback failure when transaction already aborted.
            }
            throw error;
        }

        if (this.#maxEvents > 0 && this.#seq % 1000 === 0) {
            this.pruneOldEvents(this.#maxEvents);
        }

        for (const listener of this.#listeners) {
            try {
                listener(envelope);
            } catch {
                // Listener exceptions must never break committed store notifications.
            }
        }

        return envelope;
    }

    pruneOldEvents(maxKeep: number): number {
        if (maxKeep < 0) return 0;
        const cutoffSeq = this.#seq - maxKeep;
        if (cutoffSeq <= 0) return 0;
        const result = this.#db.prepare("DELETE FROM events WHERE seq <= ?").run(cutoffSeq);
        return asNumber(result.changes);
    }

    listEventsAfter(
        eventLogId: string,
        seq: number,
        filter: ListEventsFilter = {},
    ): ListEventsResult {
        if (eventLogId !== this.#eventLogId) {
            return { valid: false, events: [] };
        }
        if (!Number.isInteger(seq) || seq < 0 || seq > this.#seq) {
            return { valid: false, events: [] };
        }
        if (seq < this.#seq) {
            const oldest = this.getOldestAvailableSeq();
            if (oldest !== undefined && seq < oldest - 1) {
                return { valid: false, events: [] };
            }
        }

        const clauses: string[] = ["seq > ?"];
        const params: SQLInputValue[] = [seq];

        if (filter.threadId !== undefined) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        if (filter.sid !== undefined) {
            clauses.push("sid = ?");
            params.push(filter.sid);
        }
        if (filter.projectId !== undefined) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }

        let sql = `SELECT seq, event_log_id, timestamp, project_id, sid, thread_id, payload
                   FROM events
                   WHERE ${clauses.join(" AND ")}
                   ORDER BY seq ASC`;
        if (filter.limit !== undefined && filter.limit > 0) {
            sql += " LIMIT ?";
            params.push(filter.limit);
        }

        const rows = this.#db.prepare(sql).all(...params) as DbRow[];
        return {
            valid: true,
            events: rows.map((row) => this.#rowToEnvelope(row)),
        };
    }

    getShellSnapshot(runtime: ShellRuntimeInfo): ShellSnapshot {
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            projects: this.listProjects(),
            sessions: this.listSessions(),
            threads: this.listThreads(),
            pendingApprovals: this.listPendingApprovals(),
            drivers: runtime.drivers,
            instances: runtime.instances,
            channels: runtime.channels,
            controlConnected: runtime.controlConnected,
        };
    }

    getThreadDetail(
        threadId: string,
        diff: DiffFileRecord[] = [],
    ): ThreadDetailSnapshot | undefined {
        const thread = this.getThread(threadId);
        if (!thread) return undefined;
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            thread,
            turns: this.listTurns(threadId),
            items: this.listItems(threadId),
            children: this.listChildThreads(threadId),
            pendingApprovals: this.listPendingApprovals(threadId),
            diff,
            diffComments: this.listDiffComments(threadId),
        };
    }

    // ---- Projects ----

    getProject(projectId: string): ProjectRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
            DbRow | undefined;
        return row ? this.#rowToProject(row) : undefined;
    }

    listProjects(): ProjectRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM projects ORDER BY created_at ASC")
            .all() as DbRow[];
        return rows.map((row) => this.#rowToProject(row));
    }

    // ---- Sessions ----

    getSession(sid: string): SessionRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM sessions WHERE sid = ?").get(sid) as
            DbRow | undefined;
        return row ? this.#rowToSession(row) : undefined;
    }

    listSessions(): SessionRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM sessions ORDER BY updated_at DESC")
            .all() as DbRow[];
        return rows.map((row) => this.#rowToSession(row));
    }

    // ---- Threads ----

    getThread(threadId: string): ThreadRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as
            DbRow | undefined;
        return row ? this.#rowToThread(row) : undefined;
    }

    listThreads(filter?: { projectId?: string; sid?: string }): ThreadRecord[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter?.projectId !== undefined) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }
        if (filter?.sid !== undefined) {
            clauses.push("sid = ?");
            params.push(filter.sid);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
            .prepare(`SELECT * FROM threads ${where} ORDER BY created_at ASC`)
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToThread(row));
    }

    listChildThreads(parentThreadId: string): ThreadRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM threads WHERE parent_thread_id = ? ORDER BY created_at ASC")
            .all(parentThreadId) as DbRow[];
        return rows.map((row) => this.#rowToThread(row));
    }

    listSessionThreads(sid: string): ThreadRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM threads WHERE sid = ? ORDER BY created_at ASC")
            .all(sid) as DbRow[];
        return rows.map((row) => this.#rowToThread(row));
    }

    resolveActiveThreadByPath(path: string): ThreadRecord | undefined {
        const row = this.#db
            .prepare(
                `SELECT * FROM threads
                 WHERE path = ? AND lifecycle = 'alive'
                 ORDER BY created_at DESC
                 LIMIT 1`,
            )
            .get(path) as DbRow | undefined;
        return row ? this.#rowToThread(row) : undefined;
    }

    searchThreads(query: string, filter: SearchThreadsFilter = {}): ThreadRecord[] {
        const trimmed = query.trim();
        const limit = Math.min(Math.max(1, filter.limit ?? 50), 200);
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];

        if (filter.projectId !== undefined) {
            clauses.push("t.project_id = ?");
            params.push(filter.projectId);
        }
        if (filter.sid !== undefined) {
            clauses.push("t.sid = ?");
            params.push(filter.sid);
        }
        if (trimmed.length > 0) {
            const like = `%${trimmed}%`;
            clauses.push(
                `(t.title LIKE ? OR t.path LIKE ? OR EXISTS (
                    SELECT 1 FROM items i WHERE i.thread_id = t.id AND i.payload_json LIKE ?
                ))`,
            );
            params.push(like, like, like);
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        params.push(limit);
        const rows = this.#db
            .prepare(
                `SELECT t.* FROM threads t
                 ${where}
                 ORDER BY t.updated_at DESC
                 LIMIT ?`,
            )
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToThread(row));
    }

    // ---- Turns & Items ----

    getTurn(turnId: string): TurnRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM turns WHERE id = ?").get(turnId) as
            DbRow | undefined;
        return row ? this.#rowToTurn(row) : undefined;
    }

    listTurns(threadId: string): TurnRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC, rowid ASC")
            .all(threadId) as DbRow[];
        return rows.map((row) => this.#rowToTurn(row));
    }

    getItem(itemId: string): StepItem | undefined {
        const row = this.#db.prepare("SELECT payload_json FROM items WHERE id = ?").get(itemId) as
            DbRow | undefined;
        return row ? parseJson<StepItem>(row.payload_json) : undefined;
    }

    listItems(threadId: string): StepItem[] {
        const rows = this.#db
            .prepare(
                "SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC, rowid ASC",
            )
            .all(threadId) as DbRow[];
        return rows.map((row) => parseJson<StepItem>(row.payload_json));
    }

    nextItemSeq(threadId: string): number {
        const row = this.#db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM items WHERE thread_id = ?")
            .get(threadId) as DbRow | undefined;
        return asNumber(row?.max_seq, 0) + 1;
    }

    rollbackThreadProjection(threadId: string, targetTurnId: string): void {
        const turns = this.listTurns(threadId);
        const targetIndex = turns.findIndex((turn) => turn.id === targetTurnId);
        if (targetIndex === -1) {
            throw new Error(`Turn "${targetTurnId}" not found on thread "${threadId}".`);
        }
        const turnsToDrop = turns.slice(targetIndex + 1).map((turn) => turn.id);
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            for (const dropTurnId of turnsToDrop) {
                this.#db
                    .prepare("DELETE FROM items WHERE thread_id = ? AND turn_id = ?")
                    .run(threadId, dropTurnId);
                this.#db
                    .prepare("DELETE FROM turns WHERE thread_id = ? AND id = ?")
                    .run(threadId, dropTurnId);
            }
            this.#db
                .prepare(
                    "UPDATE threads SET last_turn_id = ?, run_state = 'idle', updated_at = ? WHERE id = ?",
                )
                .run(targetTurnId, new Date().toISOString(), threadId);
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // ignore
            }
            throw error;
        }
    }

    // ---- Approvals ----

    getApproval(approvalId: string): ApprovalRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as
            DbRow | undefined;
        return row ? this.#rowToApproval(row) : undefined;
    }

    listPendingApprovals(threadId?: string): ApprovalRecord[] {
        const rows =
            threadId !== undefined
                ? (this.#db
                      .prepare(
                          "SELECT * FROM approvals WHERE status = 'pending' AND thread_id = ? ORDER BY created_at ASC",
                      )
                      .all(threadId) as DbRow[])
                : (this.#db
                      .prepare(
                          "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
                      )
                      .all() as DbRow[]);
        return rows.map((row) => this.#rowToApproval(row));
    }

    // ---- Memories (FTS5 + LIKE fallback) ----

    getMemory(memoryId: string): MemoryRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM memories WHERE id = ?").get(memoryId) as
            DbRow | undefined;
        return row ? this.#rowToMemory(row) : undefined;
    }

    findMemoryByKey(
        scope: MemoryScope,
        key: string,
        projectId?: string,
        threadId?: string,
    ): MemoryRecord | undefined {
        const clauses = ["scope = ?", "mem_key = ?"];
        const params: SQLInputValue[] = [scope, key];
        if (projectId !== undefined) {
            clauses.push("project_id = ?");
            params.push(projectId);
        } else {
            clauses.push("project_id IS NULL");
        }
        if (threadId !== undefined) {
            clauses.push("thread_id = ?");
            params.push(threadId);
        } else {
            clauses.push("thread_id IS NULL");
        }
        const row = this.#db
            .prepare(`SELECT * FROM memories WHERE ${clauses.join(" AND ")} LIMIT 1`)
            .get(...params) as DbRow | undefined;
        return row ? this.#rowToMemory(row) : undefined;
    }

    searchMemories(query: SearchMemoriesQuery = {}): MemoryRecord[] {
        const limit = Math.min(Math.max(1, query.limit ?? 50), 200);
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];

        if (query.scope !== undefined) {
            clauses.push("m.scope = ?");
            params.push(query.scope);
        }
        if (query.projectId !== undefined) {
            clauses.push("m.project_id = ?");
            params.push(query.projectId);
        }
        if (query.threadId !== undefined) {
            clauses.push("m.thread_id = ?");
            params.push(query.threadId);
        }

        const searchText = query.query?.trim() ?? "";
        if (searchText.length > 0) {
            const ftsExpr = toFtsQuery(searchText);
            if (this.#ftsAvailable && ftsExpr.length > 0) {
                try {
                    const ftsClauses = ["memories_fts MATCH ?", ...clauses];
                    const ftsParams: SQLInputValue[] = [ftsExpr, ...params, limit];
                    const rows = this.#db
                        .prepare(
                            `SELECT m.* FROM memories m
                             INNER JOIN memories_fts ON memories_fts.memory_id = m.id
                             WHERE ${ftsClauses.join(" AND ")}
                             ORDER BY bm25(memories_fts), m.updated_at DESC
                             LIMIT ?`,
                        )
                        .all(...ftsParams) as DbRow[];
                    return rows.map((row) => this.#rowToMemory(row));
                } catch {
                    // Fall through to LIKE search if FTS query expression fails.
                }
            }

            const like = `%${searchText}%`;
            clauses.push(
                "(m.mem_key LIKE ? OR m.title LIKE ? OR m.content LIKE ? OR m.tags_json LIKE ?)",
            );
            params.push(like, like, like, like);
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        params.push(limit);
        const rows = this.#db
            .prepare(
                `SELECT m.* FROM memories m
                 ${where}
                 ORDER BY m.updated_at DESC
                 LIMIT ?`,
            )
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToMemory(row));
    }

    // ---- Board Posts & Diff Comments ----

    listBoardPosts(sid: string, limit = 50): BoardPostRecord[] {
        const clamped = Math.min(Math.max(1, limit), 200);
        const rows = this.#db
            .prepare(
                `SELECT * FROM board_posts
                 WHERE sid = ?
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT ?`,
            )
            .all(sid, clamped) as DbRow[];
        return rows.map((row) => ({
            id: asString(row.id),
            sid: asString(row.sid),
            authorPath: asString(row.author_path),
            title: asString(row.title),
            content: asString(row.content),
            createdAt: asString(row.created_at),
        }));
    }

    listDiffComments(threadId: string): DiffCommentRecord[] {
        const rows = this.#db
            .prepare(
                `SELECT * FROM diff_comments
                 WHERE thread_id = ?
                 ORDER BY created_at ASC, rowid ASC`,
            )
            .all(threadId) as DbRow[];
        return rows.map((row) => ({
            id: asString(row.id),
            threadId: asString(row.thread_id),
            filePath: asString(row.file_path),
            line: asNumber(row.line),
            body: asString(row.body),
            resolved: asNumber(row.resolved) !== 0,
            createdAt: asString(row.created_at),
        }));
    }

    // ---- Drivers ----

    listDriverConfigs(): DriverInstanceConfig[] {
        const rows = this.#db
            .prepare("SELECT config_json FROM drivers ORDER BY id ASC")
            .all() as DbRow[];
        return rows.map((row) => parseJson<DriverInstanceConfig>(row.config_json));
    }

    getDriverConfig(driverInstanceId: string): DriverInstanceConfig | undefined {
        const row = this.#db
            .prepare("SELECT config_json FROM drivers WHERE id = ?")
            .get(driverInstanceId) as DbRow | undefined;
        return row ? parseJson<DriverInstanceConfig>(row.config_json) : undefined;
    }

    upsertDriverConfig(config: DriverInstanceConfig): DriverInstanceConfig {
        const now = new Date().toISOString();
        this.#db
            .prepare(
                `INSERT INTO drivers (id, config_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
            )
            .run(config.id, JSON.stringify(config), now);
        return config;
    }

    deleteDriverConfig(driverInstanceId: string): boolean {
        const result = this.#db.prepare("DELETE FROM drivers WHERE id = ?").run(driverInstanceId);
        return asNumber(result.changes) > 0;
    }

    // ---- Schedules ----

    listSchedules(): ScheduleRecord[] {
        const rows = this.#db
            .prepare("SELECT * FROM schedules ORDER BY created_at ASC")
            .all() as DbRow[];
        return rows.map((row) => this.#rowToSchedule(row));
    }

    getSchedule(scheduleId: string): ScheduleRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM schedules WHERE id = ?").get(scheduleId) as
            DbRow | undefined;
        return row ? this.#rowToSchedule(row) : undefined;
    }

    upsertSchedule(record: ScheduleRecord): ScheduleRecord {
        this.#db
            .prepare(
                `INSERT INTO schedules (
                    id, project_id, name, cron_expr, prompt,
                    driver_instance_id, reuse_thread_id, enabled, max_steps, last_run_at, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    project_id = excluded.project_id,
                    name = excluded.name,
                    cron_expr = excluded.cron_expr,
                    prompt = excluded.prompt,
                    driver_instance_id = excluded.driver_instance_id,
                    reuse_thread_id = excluded.reuse_thread_id,
                    enabled = excluded.enabled,
                    max_steps = excluded.max_steps,
                    last_run_at = excluded.last_run_at`,
            )
            .run(
                record.id,
                record.projectId,
                record.name,
                record.cronExpr,
                record.prompt,
                record.driverInstanceId ?? null,
                record.reuseThreadId ?? null,
                record.enabled ? 1 : 0,
                record.maxSteps ?? null,
                record.lastRunAt ?? null,
                record.createdAt,
            );
        return record;
    }

    deleteSchedule(scheduleId: string): boolean {
        const result = this.#db.prepare("DELETE FROM schedules WHERE id = ?").run(scheduleId);
        return asNumber(result.changes) > 0;
    }

    updateScheduleLastRun(scheduleId: string, lastRunAt: string): void {
        this.#db
            .prepare("UPDATE schedules SET last_run_at = ? WHERE id = ?")
            .run(lastRunAt, scheduleId);
    }

    // ---- Idempotency ----

    getIdempotentResult(key: string): JsonValue | undefined {
        const row = this.#db
            .prepare("SELECT result_json FROM idempotency_keys WHERE key = ?")
            .get(key) as DbRow | undefined;
        return row ? parseJson<JsonValue>(row.result_json) : undefined;
    }

    setIdempotentResult(key: string, result: JsonValue): void {
        this.#db
            .prepare(
                `INSERT INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?)
                 ON CONFLICT(key) DO NOTHING`,
            )
            .run(key, JSON.stringify(result), new Date().toISOString());
    }

    // ---- Crash / Restart Recovery (Section 6.4) ----

    /**
     * Marks any orphaned active turns/threads left in queued/starting/running/waiting_approval/settling
     * as `interrupted` and expires orphaned pending approvals on daemon startup.
     */
    recoverInterruptedRuns(): { recoveredTurns: number; recoveredThreads: number } {
        const placeholders = ACTIVE_RUN_STATES.map(() => "?").join(", ");
        const orphanTurns = this.#db
            .prepare(`SELECT * FROM turns WHERE state IN (${placeholders})`)
            .all(...ACTIVE_RUN_STATES) as DbRow[];

        const orphanApprovals = this.#db
            .prepare("SELECT * FROM approvals WHERE status = 'pending'")
            .all() as DbRow[];

        const recoveredTurnIds = new Set<string>();
        const touchedThreadIds = new Set<string>();
        const now = new Date().toISOString();

        for (const row of orphanApprovals) {
            const approval = this.#rowToApproval(row);
            const expired: ApprovalRecord = {
                ...approval,
                status: "expired",
                reason: "Daemon restarted before approval was resolved",
                resolvedAt: now,
            };
            const thread = this.getThread(approval.threadId);
            this.appendEvent(
                { type: "approval.resolved", approval: expired },
                {
                    projectId: thread?.projectId,
                    sid: thread?.sid,
                    threadId: approval.threadId,
                },
            );
        }

        for (const row of orphanTurns) {
            const turn = this.#rowToTurn(row);
            recoveredTurnIds.add(turn.id);
            touchedThreadIds.add(turn.threadId);
            const thread = this.getThread(turn.threadId);
            this.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: turn.threadId,
                    turnId: turn.id,
                    state: "interrupted",
                    error: "Daemon restarted while turn was active",
                },
                {
                    projectId: thread?.projectId,
                    sid: thread?.sid,
                    threadId: turn.threadId,
                },
            );
        }

        const orphanThreads = this.#db
            .prepare(`SELECT * FROM threads WHERE run_state IN (${placeholders})`)
            .all(...ACTIVE_RUN_STATES) as DbRow[];

        let recoveredThreads = 0;
        for (const row of orphanThreads) {
            const thread = this.#rowToThread(row);
            touchedThreadIds.add(thread.id);
            const updated: ThreadRecord = {
                ...thread,
                runState: "interrupted",
                pendingApprovalCount: 0,
                updatedAt: now,
            };
            this.appendEvent(
                { type: "thread.updated", thread: updated },
                {
                    projectId: updated.projectId,
                    sid: updated.sid,
                    threadId: updated.id,
                },
            );
            recoveredThreads += 1;
        }

        return {
            recoveredTurns: recoveredTurnIds.size,
            recoveredThreads: Math.max(recoveredThreads, touchedThreadIds.size),
        };
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#listeners.clear();
        this.#db.close();
    }

    // ---- Internal Schema & Projection Helpers ----

    #initSchema(): void {
        this.#db.exec(`
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS events (
                seq INTEGER PRIMARY KEY,
                event_log_id TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                project_id TEXT,
                sid TEXT,
                thread_id TEXT,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_thread_seq ON events(thread_id, seq);
            CREATE INDEX IF NOT EXISTS idx_events_sid_seq ON events(sid, seq);

            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                target_json TEXT NOT NULL,
                default_driver_instance_id TEXT,
                git_worktree_default INTEGER,
                instructions TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS threads (
                id TEXT PRIMARY KEY,
                sid TEXT NOT NULL,
                project_id TEXT NOT NULL,
                path TEXT NOT NULL,
                parent_thread_id TEXT,
                parent_path TEXT,
                origin TEXT NOT NULL,
                lifecycle TEXT NOT NULL,
                run_state TEXT NOT NULL,
                driver_instance_id TEXT NOT NULL,
                driver_kind TEXT NOT NULL,
                model TEXT,
                execution_mode TEXT NOT NULL,
                target_json TEXT NOT NULL,
                title TEXT NOT NULL,
                external_session_id TEXT,
                last_turn_id TEXT,
                pending_approval_count INTEGER NOT NULL DEFAULT 0,
                last_activity TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_threads_sid_path ON threads(sid, path);
            CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
            CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);

            CREATE TABLE IF NOT EXISTS turns (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                state TEXT NOT NULL,
                input_text TEXT NOT NULL,
                mode TEXT NOT NULL,
                checkpoint_ref TEXT,
                error TEXT,
                token_usage_json TEXT,
                started_at TEXT NOT NULL,
                finished_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_turns_thread ON turns(thread_id, started_at);

            CREATE TABLE IF NOT EXISTS items (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                turn_id TEXT,
                seq INTEGER NOT NULL,
                kind TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_items_thread_seq ON items(thread_id, seq);

            CREATE TABLE IF NOT EXISTS approvals (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                thread_path TEXT NOT NULL,
                turn_id TEXT,
                source TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                summary TEXT NOT NULL,
                input_json TEXT,
                status TEXT NOT NULL,
                decision TEXT,
                reason TEXT,
                created_at TEXT NOT NULL,
                resolved_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
            CREATE INDEX IF NOT EXISTS idx_approvals_thread ON approvals(thread_id, status);

            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL,
                project_id TEXT,
                thread_id TEXT,
                mem_key TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                tags_json TEXT NOT NULL,
                source_thread_path TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, project_id, thread_id);
            CREATE INDEX IF NOT EXISTS idx_memories_key ON memories(scope, mem_key);

            CREATE TABLE IF NOT EXISTS board_posts (
                id TEXT PRIMARY KEY,
                sid TEXT NOT NULL,
                author_path TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_board_posts_sid ON board_posts(sid, created_at);

            CREATE TABLE IF NOT EXISTS diff_comments (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                file_path TEXT NOT NULL,
                line INTEGER NOT NULL,
                body TEXT NOT NULL,
                resolved INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_diff_comments_thread ON diff_comments(thread_id, created_at);

            CREATE TABLE IF NOT EXISTS drivers (
                id TEXT PRIMARY KEY,
                config_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS schedules (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                name TEXT NOT NULL,
                cron_expr TEXT NOT NULL,
                prompt TEXT NOT NULL,
                driver_instance_id TEXT,
                reuse_thread_id TEXT,
                enabled INTEGER NOT NULL DEFAULT 1,
                max_steps INTEGER,
                last_run_at TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS idempotency_keys (
                key TEXT PRIMARY KEY,
                result_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
        `);

        try {
            this.#db.exec(`
                CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                    memory_id UNINDEXED,
                    mem_key,
                    title,
                    content,
                    tags
                );
            `);
            this.#ftsAvailable = true;
        } catch {
            this.#ftsAvailable = false;
        }
    }

    #loadMeta(): void {
        const logIdRow = this.#db
            .prepare("SELECT value FROM meta WHERE key = 'event_log_id'")
            .get() as DbRow | undefined;
        if (logIdRow && typeof logIdRow.value === "string" && logIdRow.value.length > 0) {
            this.#eventLogId = logIdRow.value;
        } else {
            this.#eventLogId = randomUUID();
            this.#db
                .prepare("INSERT INTO meta (key, value) VALUES ('event_log_id', ?)")
                .run(this.#eventLogId);
        }

        const seqMetaRow = this.#db
            .prepare("SELECT value FROM meta WHERE key = 'last_seq'")
            .get() as DbRow | undefined;
        const maxEventRow = this.#db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
            .get() as DbRow | undefined;

        const metaSeq = seqMetaRow ? Number.parseInt(asString(seqMetaRow.value), 10) || 0 : 0;
        const maxSeq = asNumber(maxEventRow?.max_seq, 0);
        this.#seq = Math.max(metaSeq, maxSeq);
    }

    #seedDefaultDrivers(env: Readonly<Record<string, string | undefined>>): void {
        const countRow = this.#db.prepare("SELECT COUNT(*) AS cnt FROM drivers").get() as
            DbRow | undefined;
        if (asNumber(countRow?.cnt, 0) > 0) {
            return;
        }
        const defaults = buildDefaultDriverConfigs(env);
        for (const config of defaults) {
            this.upsertDriverConfig(config);
        }
    }

    #deriveScope(event: HarnessEvent, explicit: EventScope): EventScope {
        let { projectId, sid, threadId } = explicit;
        switch (event.type) {
            case "project.upserted":
                projectId ??= event.project.id;
                break;
            case "project.deleted":
                projectId ??= event.projectId;
                break;
            case "session.created":
            case "session.updated":
                projectId ??= event.session.projectId;
                sid ??= event.session.sid;
                break;
            case "thread.created":
            case "thread.updated":
                projectId ??= event.thread.projectId;
                sid ??= event.thread.sid;
                threadId ??= event.thread.id;
                break;
            case "thread.terminated":
                threadId ??= event.threadId;
                break;
            case "turn.started":
            case "turn.completed":
                threadId ??= event.turn.threadId;
                break;
            case "turn.state_changed":
            case "item.delta":
            case "checkpoint.recorded":
                threadId ??= event.threadId;
                break;
            case "item.appended":
                threadId ??= event.item.threadId;
                break;
            case "approval.requested":
            case "approval.resolved":
                threadId ??= event.approval.threadId;
                break;
            case "memory.upserted":
                projectId ??= event.memory.projectId;
                threadId ??= event.memory.threadId;
                break;
            case "board.posted":
                sid ??= event.post.sid;
                break;
            case "diff.comment_added":
                threadId ??= event.comment.threadId;
                break;
            case "memory.deleted":
                break;
        }
        return { projectId, sid, threadId };
    }

    #applyProjection(event: HarnessEvent, envelope: StoredEventEnvelope): void {
        switch (event.type) {
            case "project.upserted": {
                const p = event.project;
                this.#db
                    .prepare(
                        `INSERT INTO projects (
                            id, name, target_json, default_driver_instance_id,
                            git_worktree_default, instructions, created_at, updated_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            name = excluded.name,
                            target_json = excluded.target_json,
                            default_driver_instance_id = excluded.default_driver_instance_id,
                            git_worktree_default = excluded.git_worktree_default,
                            instructions = excluded.instructions,
                            updated_at = excluded.updated_at`,
                    )
                    .run(
                        p.id,
                        p.name,
                        JSON.stringify(p.target),
                        p.defaultDriverInstanceId ?? null,
                        p.gitWorktreeDefault === undefined ? null : p.gitWorktreeDefault ? 1 : 0,
                        p.instructions ?? null,
                        p.createdAt,
                        p.updatedAt,
                    );
                return;
            }

            case "project.deleted": {
                this.#db.prepare("DELETE FROM projects WHERE id = ?").run(event.projectId);
                return;
            }

            case "session.created":
            case "session.updated": {
                const s = event.session;
                this.#db
                    .prepare(
                        `INSERT INTO sessions (sid, project_id, title, created_at, updated_at, archived)
                         VALUES (?, ?, ?, ?, ?, ?)
                         ON CONFLICT(sid) DO UPDATE SET
                            title = excluded.title,
                            updated_at = excluded.updated_at,
                            archived = excluded.archived`,
                    )
                    .run(s.sid, s.projectId, s.title, s.createdAt, s.updatedAt, s.archived ? 1 : 0);
                return;
            }

            case "thread.created":
            case "thread.updated": {
                const t = event.thread;
                this.#db
                    .prepare(
                        `INSERT INTO threads (
                            id, sid, project_id, path, parent_thread_id, parent_path,
                            origin, lifecycle, run_state, driver_instance_id, driver_kind,
                            model, execution_mode, target_json, title, external_session_id,
                            last_turn_id, pending_approval_count, last_activity, created_at, updated_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            lifecycle = excluded.lifecycle,
                            run_state = excluded.run_state,
                            driver_instance_id = excluded.driver_instance_id,
                            driver_kind = excluded.driver_kind,
                            model = excluded.model,
                            execution_mode = excluded.execution_mode,
                            target_json = excluded.target_json,
                            title = excluded.title,
                            external_session_id = excluded.external_session_id,
                            last_turn_id = excluded.last_turn_id,
                            pending_approval_count = excluded.pending_approval_count,
                            last_activity = excluded.last_activity,
                            updated_at = excluded.updated_at`,
                    )
                    .run(
                        t.id,
                        t.sid,
                        t.projectId,
                        t.path,
                        t.parentThreadId ?? null,
                        t.parentPath ?? null,
                        t.origin,
                        t.lifecycle,
                        t.runState,
                        t.driverInstanceId,
                        t.driverKind,
                        t.model ?? null,
                        t.executionMode,
                        JSON.stringify(t.target),
                        t.title,
                        t.externalSessionId ?? null,
                        t.lastTurnId ?? null,
                        t.pendingApprovalCount,
                        t.lastActivity ?? null,
                        t.createdAt,
                        t.updatedAt,
                    );
                return;
            }

            case "thread.terminated": {
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET lifecycle = 'terminated',
                             run_state = CASE
                                WHEN run_state IN ('queued', 'starting', 'running', 'waiting_approval', 'settling')
                                THEN 'aborted'
                                ELSE run_state
                             END,
                             updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(envelope.timestamp, event.threadId);
                return;
            }

            case "turn.started": {
                const turn = event.turn;
                this.#db
                    .prepare(
                        `INSERT INTO turns (
                            id, thread_id, state, input_text, mode,
                            checkpoint_ref, error, token_usage_json, started_at, finished_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            state = excluded.state,
                            checkpoint_ref = excluded.checkpoint_ref,
                            error = excluded.error,
                            token_usage_json = excluded.token_usage_json,
                            finished_at = excluded.finished_at`,
                    )
                    .run(
                        turn.id,
                        turn.threadId,
                        turn.state,
                        turn.inputText,
                        turn.mode,
                        turn.checkpointRef ?? null,
                        turn.error ?? null,
                        turn.tokenUsage ? JSON.stringify(turn.tokenUsage) : null,
                        turn.startedAt,
                        turn.finishedAt ?? null,
                    );
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET run_state = ?, last_turn_id = ?, last_activity = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(turn.state, turn.id, turn.startedAt, envelope.timestamp, turn.threadId);
                return;
            }

            case "turn.state_changed": {
                const finishedAt =
                    event.state === "completed" ||
                    event.state === "failed" ||
                    event.state === "aborted" ||
                    event.state === "interrupted"
                        ? envelope.timestamp
                        : null;
                this.#db
                    .prepare(
                        `UPDATE turns
                         SET state = ?,
                             error = COALESCE(?, error),
                             finished_at = COALESCE(?, finished_at)
                         WHERE id = ?`,
                    )
                    .run(event.state, event.error ?? null, finishedAt, event.turnId);
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET run_state = ?, last_turn_id = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(event.state, event.turnId, envelope.timestamp, event.threadId);
                return;
            }

            case "turn.completed": {
                const turn = event.turn;
                this.#db
                    .prepare(
                        `UPDATE turns
                         SET state = ?,
                             checkpoint_ref = COALESCE(?, checkpoint_ref),
                             error = ?,
                             token_usage_json = COALESCE(?, token_usage_json),
                             finished_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        turn.state,
                        turn.checkpointRef ?? null,
                        turn.error ?? null,
                        turn.tokenUsage ? JSON.stringify(turn.tokenUsage) : null,
                        turn.finishedAt ?? envelope.timestamp,
                        turn.id,
                    );
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET run_state = ?, last_turn_id = ?, last_activity = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        turn.state,
                        turn.id,
                        turn.finishedAt ?? envelope.timestamp,
                        envelope.timestamp,
                        turn.threadId,
                    );
                return;
            }

            case "item.appended": {
                const item = event.item;
                this.#db
                    .prepare(
                        `INSERT INTO items (id, thread_id, turn_id, seq, kind, payload_json, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
                    )
                    .run(
                        item.id,
                        item.threadId,
                        item.turnId ?? null,
                        item.seq,
                        item.kind,
                        JSON.stringify(item),
                        item.createdAt,
                    );
                this.#db
                    .prepare("UPDATE threads SET last_activity = ?, updated_at = ? WHERE id = ?")
                    .run(envelope.timestamp, envelope.timestamp, item.threadId);
                return;
            }

            case "item.delta": {
                const row = this.#db
                    .prepare("SELECT payload_json FROM items WHERE id = ?")
                    .get(event.itemId) as DbRow | undefined;
                if (!row) return;
                const current = parseJson<StepItem>(row.payload_json);
                const updated = applyItemDelta(current, event);
                this.#db
                    .prepare("UPDATE items SET payload_json = ? WHERE id = ?")
                    .run(JSON.stringify(updated), event.itemId);
                return;
            }

            case "approval.requested": {
                const a = event.approval;
                this.#db
                    .prepare(
                        `INSERT INTO approvals (
                            id, thread_id, thread_path, turn_id, source, tool_name,
                            summary, input_json, status, decision, reason, created_at, resolved_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            status = excluded.status,
                            decision = excluded.decision,
                            reason = excluded.reason,
                            resolved_at = excluded.resolved_at`,
                    )
                    .run(
                        a.id,
                        a.threadId,
                        a.threadPath,
                        a.turnId ?? null,
                        a.source,
                        a.toolName,
                        a.summary,
                        a.input !== undefined ? JSON.stringify(a.input) : null,
                        a.status,
                        a.decision ?? null,
                        a.reason ?? null,
                        a.createdAt,
                        a.resolvedAt ?? null,
                    );
                this.#syncPendingApprovalCount(a.threadId, envelope.timestamp);
                return;
            }

            case "approval.resolved": {
                const a = event.approval;
                this.#db
                    .prepare(
                        `UPDATE approvals
                         SET status = ?, decision = ?, reason = ?, resolved_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        a.status,
                        a.decision ?? null,
                        a.reason ?? null,
                        a.resolvedAt ?? envelope.timestamp,
                        a.id,
                    );
                this.#syncPendingApprovalCount(a.threadId, envelope.timestamp);
                // Also update matching approval StepItem if present
                const itemRows = this.#db
                    .prepare(
                        "SELECT id, payload_json FROM items WHERE thread_id = ? AND kind = 'approval'",
                    )
                    .all(a.threadId) as DbRow[];
                for (const itemRow of itemRows) {
                    const stepItem = parseJson<StepItem>(itemRow.payload_json);
                    if (stepItem.kind === "approval" && stepItem.approvalId === a.id) {
                        const nextItem: StepItem = {
                            ...stepItem,
                            status: a.status,
                            ...(a.decision !== undefined ? { decision: a.decision } : {}),
                            resolvedAt: a.resolvedAt ?? envelope.timestamp,
                        };
                        this.#db
                            .prepare("UPDATE items SET payload_json = ? WHERE id = ?")
                            .run(JSON.stringify(nextItem), stepItem.id);
                    }
                }
                return;
            }

            case "memory.upserted": {
                const m = event.memory;
                this.#db
                    .prepare(
                        `INSERT INTO memories (
                            id, scope, project_id, thread_id, mem_key, title, content,
                            tags_json, source_thread_path, created_at, updated_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            scope = excluded.scope,
                            project_id = excluded.project_id,
                            thread_id = excluded.thread_id,
                            mem_key = excluded.mem_key,
                            title = excluded.title,
                            content = excluded.content,
                            tags_json = excluded.tags_json,
                            source_thread_path = excluded.source_thread_path,
                            updated_at = excluded.updated_at`,
                    )
                    .run(
                        m.id,
                        m.scope,
                        m.projectId ?? null,
                        m.threadId ?? null,
                        m.key,
                        m.title,
                        m.content,
                        JSON.stringify(m.tags),
                        m.sourceThreadPath ?? null,
                        m.createdAt,
                        m.updatedAt,
                    );
                if (this.#ftsAvailable) {
                    this.#db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(m.id);
                    this.#db
                        .prepare(
                            `INSERT INTO memories_fts (memory_id, mem_key, title, content, tags)
                             VALUES (?, ?, ?, ?, ?)`,
                        )
                        .run(m.id, m.key, m.title, m.content, m.tags.join(" "));
                }
                return;
            }

            case "memory.deleted": {
                this.#db.prepare("DELETE FROM memories WHERE id = ?").run(event.memoryId);
                if (this.#ftsAvailable) {
                    this.#db
                        .prepare("DELETE FROM memories_fts WHERE memory_id = ?")
                        .run(event.memoryId);
                }
                return;
            }

            case "board.posted": {
                const p = event.post;
                this.#db
                    .prepare(
                        `INSERT INTO board_posts (id, sid, author_path, title, content, created_at)
                         VALUES (?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO NOTHING`,
                    )
                    .run(p.id, p.sid, p.authorPath, p.title, p.content, p.createdAt);
                return;
            }

            case "checkpoint.recorded": {
                this.#db
                    .prepare("UPDATE turns SET checkpoint_ref = ? WHERE id = ?")
                    .run(event.checkpointRef, event.turnId);
                return;
            }

            case "diff.comment_added": {
                const c = event.comment;
                this.#db
                    .prepare(
                        `INSERT INTO diff_comments (id, thread_id, file_path, line, body, resolved, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            body = excluded.body,
                            resolved = excluded.resolved`,
                    )
                    .run(
                        c.id,
                        c.threadId,
                        c.filePath,
                        c.line,
                        c.body,
                        c.resolved ? 1 : 0,
                        c.createdAt,
                    );
                return;
            }
        }
    }

    #syncPendingApprovalCount(threadId: string, timestamp: string): void {
        const countRow = this.#db
            .prepare(
                "SELECT COUNT(*) AS cnt FROM approvals WHERE thread_id = ? AND status = 'pending'",
            )
            .get(threadId) as DbRow | undefined;
        const count = asNumber(countRow?.cnt, 0);
        this.#db
            .prepare("UPDATE threads SET pending_approval_count = ?, updated_at = ? WHERE id = ?")
            .run(count, timestamp, threadId);
    }

    #rowToEnvelope(row: DbRow): StoredEventEnvelope {
        const projectId = asOptionalString(row.project_id);
        const sid = asOptionalString(row.sid);
        const threadId = asOptionalString(row.thread_id);
        return {
            seq: asNumber(row.seq),
            eventLogId: asString(row.event_log_id),
            timestamp: asString(row.timestamp),
            ...(projectId !== undefined ? { projectId } : {}),
            ...(sid !== undefined ? { sid } : {}),
            ...(threadId !== undefined ? { threadId } : {}),
            event: parseJson<HarnessEvent>(row.payload),
        };
    }

    #rowToProject(row: DbRow): ProjectRecord {
        const defaultDriverInstanceId = asOptionalString(row.default_driver_instance_id);
        const instructions = asOptionalString(row.instructions);
        const gitWorktreeRaw = row.git_worktree_default;
        return {
            id: asString(row.id),
            name: asString(row.name),
            target: parseJson<TargetSpec>(row.target_json),
            ...(defaultDriverInstanceId !== undefined ? { defaultDriverInstanceId } : {}),
            ...(gitWorktreeRaw !== null && gitWorktreeRaw !== undefined
                ? { gitWorktreeDefault: asNumber(gitWorktreeRaw) !== 0 }
                : {}),
            ...(instructions !== undefined ? { instructions } : {}),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }

    #rowToSession(row: DbRow): SessionRecord {
        return {
            sid: asString(row.sid),
            projectId: asString(row.project_id),
            title: asString(row.title),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
            archived: asNumber(row.archived) !== 0,
        };
    }

    #rowToThread(row: DbRow): ThreadRecord {
        const parentThreadId = asOptionalString(row.parent_thread_id);
        const parentPath = asOptionalString(row.parent_path);
        const model = asOptionalString(row.model);
        const externalSessionId = asOptionalString(row.external_session_id);
        const lastTurnId = asOptionalString(row.last_turn_id);
        const lastActivity = asOptionalString(row.last_activity);
        return {
            id: asString(row.id),
            sid: asString(row.sid),
            projectId: asString(row.project_id),
            path: asString(row.path),
            ...(parentThreadId !== undefined ? { parentThreadId } : {}),
            ...(parentPath !== undefined ? { parentPath } : {}),
            origin: asString(row.origin) as ThreadOrigin,
            lifecycle: asString(row.lifecycle) as ThreadLifecycle,
            runState: asString(row.run_state) as RunState,
            driverInstanceId: asString(row.driver_instance_id),
            driverKind: asString(row.driver_kind) as DriverKind,
            ...(model !== undefined ? { model } : {}),
            executionMode: asString(row.execution_mode) as ExecutionMode,
            target: parseJson<TargetSpec>(row.target_json),
            title: asString(row.title),
            ...(externalSessionId !== undefined ? { externalSessionId } : {}),
            ...(lastTurnId !== undefined ? { lastTurnId } : {}),
            pendingApprovalCount: asNumber(row.pending_approval_count),
            ...(lastActivity !== undefined ? { lastActivity } : {}),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }

    #rowToTurn(row: DbRow): TurnRecord {
        const checkpointRef = asOptionalString(row.checkpoint_ref);
        const error = asOptionalString(row.error);
        const tokenUsage = parseOptionalJson<TokenUsage>(row.token_usage_json);
        const finishedAt = asOptionalString(row.finished_at);
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            state: asString(row.state) as RunState,
            inputText: asString(row.input_text),
            mode: asString(row.mode) as InteractMode,
            ...(checkpointRef !== undefined ? { checkpointRef } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(tokenUsage !== undefined ? { tokenUsage } : {}),
            startedAt: asString(row.started_at),
            ...(finishedAt !== undefined ? { finishedAt } : {}),
        };
    }

    #rowToApproval(row: DbRow): ApprovalRecord {
        const turnId = asOptionalString(row.turn_id);
        const input = parseOptionalJson<JsonValue>(row.input_json);
        const decision = asOptionalString(row.decision) as ApprovalRecord["decision"];
        const reason = asOptionalString(row.reason);
        const resolvedAt = asOptionalString(row.resolved_at);
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            threadPath: asString(row.thread_path),
            ...(turnId !== undefined ? { turnId } : {}),
            source: asString(row.source) as ApprovalRecord["source"],
            toolName: asString(row.tool_name),
            summary: asString(row.summary),
            ...(input !== undefined ? { input } : {}),
            status: asString(row.status) as ApprovalStatus,
            ...(decision !== undefined ? { decision } : {}),
            ...(reason !== undefined ? { reason } : {}),
            createdAt: asString(row.created_at),
            ...(resolvedAt !== undefined ? { resolvedAt } : {}),
        };
    }

    #rowToMemory(row: DbRow): MemoryRecord {
        const projectId = asOptionalString(row.project_id);
        const threadId = asOptionalString(row.thread_id);
        const sourceThreadPath = asOptionalString(row.source_thread_path);
        return {
            id: asString(row.id),
            scope: asString(row.scope) as MemoryScope,
            ...(projectId !== undefined ? { projectId } : {}),
            ...(threadId !== undefined ? { threadId } : {}),
            key: asString(row.mem_key),
            title: asString(row.title),
            content: asString(row.content),
            tags: parseJson<string[]>(row.tags_json),
            ...(sourceThreadPath !== undefined ? { sourceThreadPath } : {}),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }

    #rowToSchedule(row: DbRow): ScheduleRecord {
        const driverInstanceId = asOptionalString(row.driver_instance_id);
        const reuseThreadId = asOptionalString(row.reuse_thread_id);
        const maxSteps = asOptionalNumber(row.max_steps);
        const lastRunAt = asOptionalString(row.last_run_at);
        return {
            id: asString(row.id),
            projectId: asString(row.project_id),
            name: asString(row.name),
            cronExpr: asString(row.cron_expr),
            prompt: asString(row.prompt),
            ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
            ...(reuseThreadId !== undefined ? { reuseThreadId } : {}),
            enabled: asNumber(row.enabled) !== 0,
            ...(maxSteps !== undefined ? { maxSteps } : {}),
            ...(lastRunAt !== undefined ? { lastRunAt } : {}),
            createdAt: asString(row.created_at),
        };
    }
}
