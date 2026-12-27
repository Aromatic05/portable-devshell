import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import * as Log from "./EventLog.js";
import { applyProjection, recoverInterruptedRuns } from "./ProjectionApplier.js";
import * as Repo from "./Repositories.js";
import * as S from "./Schema.js";
const { decodeEntity, json, num, optJson, optStr, SCHEMAS, str } = S;
const VALID_API_PROTOCOLS: ReadonlySet<string> = new Set<C.ApiProtocol>([
    "openai-responses",
    "anthropic-messages",
    "openai-chat",
    "google-gemini",
]);
const LEGACY_REMOVED_MODEL_RE = /^native[-_]mock$/iu;
function sanitizeDriverConfig(raw: C.DriverInstanceConfig): {
    config: C.DriverInstanceConfig;
    changed: boolean;
} {
    let changed = false;
    let apiProtocol = raw.apiProtocol;
    if (apiProtocol !== undefined && !VALID_API_PROTOCOLS.has(apiProtocol)) {
        apiProtocol = "openai-responses";
        changed = true;
    }
    let model = raw.model;
    if (model !== undefined && LEGACY_REMOVED_MODEL_RE.test(model.trim())) {
        model = undefined;
        changed = true;
    }
    let models = raw.models;
    if (models?.some((m) => LEGACY_REMOVED_MODEL_RE.test(m.trim()))) {
        const filtered = models.filter((m) => !LEGACY_REMOVED_MODEL_RE.test(m.trim()));
        models = filtered.length ? filtered : undefined;
        changed = true;
    }
    if (!changed) return { config: raw, changed: false };
    const { apiProtocol: _p, model: _m, models: _ms, ...rest } = raw;
    return {
        config: {
            ...rest,
            ...compactObj({ apiProtocol, model, models }),
        },
        changed: true,
    };
}
export class EventStore {
    readonly #db: S.SqlDb;
    readonly #maxEvents: number;
    readonly #listeners = new Set<Log.EventStoreListener>();
    #eventLogId = "";
    #seq = 0;
    #closed = false;
    constructor(options: Log.EventStoreOptions = {}) {
        const dbPath = options.dbPath ?? ":memory:";
        if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
        this.#maxEvents = options.maxEvents ?? 50_000;
        const raw = new DatabaseSync(dbPath);
        raw.exec(
            "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;",
        );
        this.#db = new S.SqlDb(raw);
        this.#db.initSchema();
        this.#loadMeta();
        this.#sanitizeLegacyDrivers();
        this.#seedDefaultDrivers(options.env ?? process.env);
        this.#migrateBuiltinDriverGlobalDefaults();
    }
    get eventLogId(): string {
        return this.#eventLogId;
    }
    get latestSeq(): number {
        return this.#seq;
    }
    subscribe(listener: Log.EventStoreListener): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
    getOldestAvailableSeq(): number | undefined {
        const row = this.#db.get("SELECT MIN(seq) AS min_seq FROM events");
        return row?.min_seq != null ? num(row.min_seq) : undefined;
    }
    appendEvent(event: C.HarnessEvent, scope: Log.EventScope = {}): C.StoredEventEnvelope {
        const ts = new Date().toISOString();
        const normalizedEvent: C.HarnessEvent =
            event.type === "item.appended" && event.item.kind === "diff_summary"
                ? { ...event, item: S.stripDiffSummaryPatch(event.item) }
                : event;
        const derived = Log.deriveEventScope(normalizedEvent, scope);
        let env!: C.StoredEventEnvelope;
        this.#db.tx(() => {
            const seq = this.#seq + 1;
            env = {
                seq,
                eventLogId: this.#eventLogId,
                timestamp: ts,
                ...compactObj({ ...derived }),
                event: normalizedEvent,
            };
            this.#db.run(
                "INSERT INTO events (seq, event_log_id, timestamp, project_id, sid, thread_id, event_type, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                seq,
                this.#eventLogId,
                ts,
                env.projectId ?? null,
                env.sid ?? null,
                env.threadId ?? null,
                normalizedEvent.type,
                JSON.stringify(normalizedEvent),
            );
            this.#db.setMeta("last_seq", String(seq));
            applyProjection(this.#db, normalizedEvent, env);
            this.#seq = seq;
        });
        if (this.#maxEvents > 0 && this.#seq % 1000 === 0) {
            this.pruneOldEvents(this.#maxEvents);
            this.pruneOldIdempotencyKeys(2_000);
        }
        for (const fn of this.#listeners) {
            try {
                fn(env);
            } catch {
                /* isolate listener errors */
            }
        }
        return env;
    }
    pruneOldEvents = (maxKeep: number): number => {
        const cut = this.#seq - maxKeep;
        return maxKeep < 0 || cut <= 0
            ? 0
            : num(this.#db.run("DELETE FROM events WHERE seq <= ?", cut).changes);
    };
    pruneOldIdempotencyKeys = (maxKeep = 2_000): number =>
        maxKeep < 0
            ? 0
            : num(
                  this.#db.run(
                      "DELETE FROM idempotency_keys WHERE key NOT IN (SELECT key FROM idempotency_keys ORDER BY created_at DESC, rowid DESC LIMIT ?)",
                      maxKeep,
                  ).changes,
              );
    listEventsAfter(
        eventLogId: string,
        seq: number,
        filter: Log.ListEventsFilter = {},
    ): Log.ListEventsResult {
        return Log.validateCursor(this.#db, this.#eventLogId, this.#seq, eventLogId, seq)
            ? { valid: true, events: Log.queryEventsAfter(this.#db, seq, filter) }
            : { valid: false, events: [] };
    }
    listPollEventsAfter(
        eventLogId: string,
        afterSeq: number,
        targetThreadIds: readonly string[],
        limit = 200,
    ): Log.ListPollEventsResult {
        return Log.validateCursor(this.#db, this.#eventLogId, this.#seq, eventLogId, afterSeq)
            ? Log.queryPollEventsAfter(this.#db, afterSeq, this.#seq, targetThreadIds, limit)
            : { valid: false, events: [], highestScannedSeq: afterSeq };
    }
    getShellSnapshot(rt: Repo.ShellRuntimeInfo): C.ShellSnapshot {
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            projects: this.listProjects(),
            sessions: this.listSessions(),
            threads: this.listThreads(),
            pendingApprovals: this.listPendingApprovals(),
            pendingQuestions: this.listPendingQuestions(),
            drivers: rt.drivers,
            instances: rt.instances,
            channels: rt.channels,
            controlConnected: rt.controlConnected,
            favoriteModels: this.listFavoriteModels(),
            skills: rt.skills ?? [],
            globalSettings: this.getGlobalSettings(),
            triggers: this.listTriggers(),
            channelBindings: this.listChannelBindings(),
            ...compactObj({ bots: rt.bots, botAdapters: rt.botAdapters }),
        };
    }
    getThreadDetail(
        threadId: string,
        diff: C.DiffFileRecord[] = [],
        extras: Repo.ThreadDetailExtras = {},
    ): C.ThreadDetailSnapshot | undefined {
        const thread = this.getThread(threadId);
        if (!thread) return undefined;
        const page = this.listItemsPage(threadId, {
            limit: extras.itemLimit ?? S.DEFAULT_THREAD_DETAIL_ITEM_LIMIT,
        });
        const pendingHandoff = extras.pendingHandoff ?? thread.pendingHandoff;
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            thread:
                pendingHandoff && !thread.pendingHandoff ? { ...thread, pendingHandoff } : thread,
            turns: this.listTurns(threadId),
            queuedTurns: this.listQueuedTurns(threadId),
            items: page.items.map(S.slimSnapshotToolCallOutput),
            children: this.listChildThreads(threadId),
            pendingApprovals: this.listPendingApprovals(threadId),
            pendingQuestions: this.listPendingQuestions(threadId),
            diff,
            diffComments: this.listDiffComments(threadId),
            permissionRules: this.listEffectivePermissionRules(thread.projectId, thread.id),
            availableCommands:
                extras.availableCommands ?? this.getThreadAvailableCommands(threadId),
            triggers: this.listTriggers({ threadId }),
            channelBindings: this.listChannelBindings({ threadId }),
            ...compactObj({
                planSteps: thread.planSteps,
                hasMoreItems: page.hasMore ? true : undefined,
                oldestItemSeq: page.hasMore ? page.oldestSeq : undefined,
                preparedCompactionReady: extras.preparedCompactionReady ? true : undefined,
                pendingHandoff,
            }),
        };
    }
    #jsonRow<T>(sql: string, col: string, ...p: SQLInputValue[]): T | undefined {
        const r = this.#db.get(sql, ...p);
        return r ? json<T>(r[col]) : undefined;
    }
    getThreadAvailableCommands = (id: string): C.SlashCommandDescriptor[] =>
        optJson(
            this.#db.get("SELECT available_commands_json FROM threads WHERE id = ?", id)
                ?.available_commands_json,
        ) ?? [];
    getProject = (id: string) => this.#db.getEntity<C.ProjectRecord>("projects", id);
    listProjects = () => this.#db.listEntities<C.ProjectRecord>("projects", [], "created_at ASC");
    getSession = (sid: string) => this.#db.getEntity<C.SessionRecord>("sessions", sid);
    listSessions = () => this.#db.listEntities<C.SessionRecord>("sessions", [], "updated_at DESC");
    getThread = (id: string) => this.#db.getEntity<C.ThreadRecord>("threads", id);
    listThreads = (f?: { projectId?: string; sid?: string }) =>
        this.#db.listEntities<C.ThreadRecord>(
            "threads",
            [
                ["project_id", f?.projectId],
                ["sid", f?.sid],
            ],
            "created_at ASC",
        );
    listChildThreads = (pid: string) =>
        this.#db.listEntities<C.ThreadRecord>(
            "threads",
            [["parent_thread_id", pid]],
            "created_at ASC",
        );
    listSessionThreads = (sid: string) => this.listThreads({ sid });
    resolveActiveThreadByPath(path: string): C.ThreadRecord | undefined {
        const r = this.#db.get(
            "SELECT * FROM threads WHERE path = ? AND lifecycle = 'alive' ORDER BY created_at DESC LIMIT 1",
            path,
        );
        return r ? decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads) : undefined;
    }
    resolveThreadByPath(
        path: string,
        opts?: { readonly allowInactive?: boolean },
    ): C.ThreadRecord | undefined {
        if (!opts?.allowInactive) return this.resolveActiveThreadByPath(path);
        const r = this.#db.get(
            "SELECT * FROM threads WHERE path = ? ORDER BY CASE WHEN lifecycle = 'alive' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC LIMIT 1",
            path,
        );
        return r ? decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads) : undefined;
    }
    searchThreads = (q: string, f?: Repo.SearchThreadsFilter) =>
        Repo.searchThreadsRepo(this.#db, q, f);
    getTurn = (id: string) => this.#db.getEntity<C.TurnRecord>("turns", id);
    listTurns = (tid: string) =>
        this.#db.listEntities<C.TurnRecord>(
            "turns",
            [["thread_id", tid]],
            "started_at ASC, rowid ASC",
        );
    listQueuedTurns = (tid: string) =>
        this.#db.listEntities<C.TurnRecord>(
            "queued_turns",
            [["thread_id", tid]],
            "started_at ASC, rowid ASC",
        );
    getItem = (id: string): C.StepItem | undefined => {
        const item = this.#jsonRow<C.StepItem>(
            "SELECT payload_json FROM items WHERE id = ?",
            "payload_json",
            id,
        );
        return item ? S.stripDiffSummaryPatch(item) : undefined;
    };
    getLatestItem = (tid: string): C.StepItem | undefined => Repo.getLatestItemRepo(this.#db, tid);
    listActivityItems = (tid: string): C.StepItem[] => Repo.listActivityItemsRepo(this.#db, tid);
    listItems = (tid: string): C.StepItem[] =>
        this.#db
            .all(
                "SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC, rowid ASC",
                tid,
            )
            .map((r) => json<C.StepItem>(r.payload_json));
    listItemsPage = (tid: string, opts?: { beforeSeq?: number; limit?: number }) =>
        Repo.listItemsPageRepo(this.#db, tid, opts);
    runStepRetention = (nowMs?: number) => Repo.runStepRetentionRepo(this.#db, nowMs);
    nextItemSeq = (tid: string): number =>
        num(
            this.#db.get("SELECT COALESCE(MAX(seq), 0) AS m FROM items WHERE thread_id = ?", tid)
                ?.m,
        ) + 1;
    computeRollbackDelta(threadId: string, targetTurnId: string) {
        const turns = this.listTurns(threadId);
        const idx = turns.findIndex((t) => t.id === targetTurnId);
        if (idx === -1)
            throw new Error(`Turn "${targetTurnId}" not found on thread "${threadId}".`);
        const keptTurnIds = new Set(turns.slice(0, idx + 1).map((t) => t.id));
        const removedTurnIds = [
            ...turns.slice(idx + 1).map((t) => t.id),
            ...this.listQueuedTurns(threadId).map((t) => t.id),
        ];
        const removedTurnSet = new Set(removedTurnIds);
        const items = this.listItems(threadId);
        let maxKeptSeq = 0;
        let minRemovedSeq = Number.POSITIVE_INFINITY;
        for (const item of items) {
            if (item.turnId && keptTurnIds.has(item.turnId)) {
                if (item.seq > maxKeptSeq) maxKeptSeq = item.seq;
            } else if (item.turnId && removedTurnSet.has(item.turnId)) {
                if (item.seq < minRemovedSeq) minRemovedSeq = item.seq;
            }
        }
        const removedItemIds = items
            .filter((item) => {
                if (item.turnId && removedTurnSet.has(item.turnId)) return true;
                if (maxKeptSeq > 0 && item.seq > maxKeptSeq) return true;
                if (maxKeptSeq === 0 && Number.isFinite(minRemovedSeq) && item.seq >= minRemovedSeq)
                    return true;
                return false;
            })
            .map((item) => item.id);
        return { removedTurnIds, removedItemIds };
    }
    getApproval = (id: string) => this.#db.getEntity<C.ApprovalRecord>("approvals", id);
    listPendingApprovals = (tid?: string) =>
        this.#db.listEntities<C.ApprovalRecord>(
            "approvals",
            [
                ["status", "pending"],
                ["thread_id", tid],
            ],
            "created_at ASC",
        );
    getQuestion = (id: string) => this.#db.getEntity<C.UserQuestionRecord>("questions", id);
    listPendingQuestions = (tid?: string) =>
        this.#db.listEntities<C.UserQuestionRecord>(
            "questions",
            [
                ["status", "pending"],
                ["thread_id", tid],
            ],
            "created_at ASC",
        );
    getPermissionRule = (id: string) =>
        this.#db.getEntity<C.PermissionRule>("permission_rules", id);
    listPermissionRules = (f?: {
        scope?: C.PermissionRuleScope;
        projectId?: string;
        threadId?: string;
    }) =>
        this.#db.listEntities<C.PermissionRule>(
            "permission_rules",
            [
                ["scope", f?.scope],
                ["project_id", f?.projectId],
                ["thread_id", f?.threadId],
            ],
            "created_at ASC, rowid ASC",
        );
    listEffectivePermissionRules(projectId: string, threadId: string): C.PermissionRule[] {
        const merged = new Map(
            (this.getProject(projectId)?.approvalRules ?? []).map((r) => [r.id, r]),
        );
        for (const row of this.#db.all(
            "SELECT * FROM permission_rules WHERE (scope = 'project' AND project_id = ?) OR (scope = 'session' AND thread_id = ?) ORDER BY created_at ASC, rowid ASC",
            projectId,
            threadId,
        )) {
            const rule = decodeEntity<C.PermissionRule>(row, SCHEMAS.permission_rules);
            merged.set(rule.id, rule);
        }
        return [...merged.values()];
    }
    upsertPermissionRule = (rule: C.PermissionRule): C.PermissionRule => (
        this.#db.upsertEntity("permission_rules", rule),
        rule
    );
    deletePermissionRule = (id: string) => this.#db.deleteBy("permission_rules", "id", id);
    listFavoriteModels = (): C.FavoriteModelRef[] =>
        this.#db
            .all(
                "SELECT driver_instance_id, model FROM favorite_models ORDER BY created_at ASC, rowid ASC",
            )
            .map((r) => ({ driverInstanceId: str(r.driver_instance_id), model: str(r.model) }));
    toggleFavoriteModel(driverInstanceId: string, model: string) {
        const exists = this.#db.get(
            "SELECT 1 FROM favorite_models WHERE driver_instance_id = ? AND model = ? LIMIT 1",
            driverInstanceId,
            model,
        );
        if (exists)
            this.#db.run(
                "DELETE FROM favorite_models WHERE driver_instance_id = ? AND model = ?",
                driverInstanceId,
                model,
            );
        else
            this.#db.run(
                "INSERT INTO favorite_models (driver_instance_id, model, created_at) VALUES (?, ?, ?)",
                driverInstanceId,
                model,
                new Date().toISOString(),
            );
        return { added: !exists, favoriteModels: this.listFavoriteModels() };
    }
    getMemory = (id: string) => this.#db.getEntity<C.MemoryRecord>("memories", id);
    findMemoryByKey(
        scope: C.MemoryScope,
        key: string,
        projectId?: string,
        threadId?: string,
    ): C.MemoryRecord | undefined {
        const clauses = ["scope = ?", "mem_key = ?"];
        const params: SQLInputValue[] = [scope, key];
        for (const [col, val] of [
            ["project_id", projectId],
            ["thread_id", threadId],
        ] as const) {
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            } else clauses.push(`${col} IS NULL`);
        }
        const r = this.#db.get(
            `SELECT * FROM memories WHERE ${clauses.join(" AND ")} LIMIT 1`,
            ...params,
        );
        return r ? decodeEntity<C.MemoryRecord>(r, SCHEMAS.memories) : undefined;
    }
    searchMemories = (q?: Repo.SearchMemoriesQuery) => Repo.searchMemoriesRepo(this.#db, q);
    listBoardPosts = (sid: string, limit = 50): C.BoardPostRecord[] =>
        this.#db
            .all(
                "SELECT * FROM board_posts WHERE sid = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                sid,
                Math.min(Math.max(1, limit), 200),
            )
            .map((r) => decodeEntity<C.BoardPostRecord>(r, SCHEMAS.board_posts));
    listDiffComments = (tid: string) =>
        this.#db.listEntities<C.DiffCommentRecord>(
            "diff_comments",
            [["thread_id", tid]],
            "created_at ASC, rowid ASC",
        );
    listDriverConfigs = (): C.DriverInstanceConfig[] =>
        S.orderDriverConfigs(
            this.#db
                .all("SELECT config_json FROM drivers ORDER BY id ASC")
                .map(
                    (r) => sanitizeDriverConfig(json<C.DriverInstanceConfig>(r.config_json)).config,
                ),
        );
    getDriverConfig = (id: string) => {
        const cfg = this.#jsonRow<C.DriverInstanceConfig>(
            "SELECT config_json FROM drivers WHERE id = ?",
            "config_json",
            id,
        );
        return cfg ? sanitizeDriverConfig(cfg).config : undefined;
    };
    upsertDriverConfig(config: C.DriverInstanceConfig): C.DriverInstanceConfig {
        this.#db.upsert("drivers", "id", {
            id: config.id,
            config_json: JSON.stringify(config),
            updated_at: new Date().toISOString(),
        });
        if (S.BUILTIN_DRIVER_IDS.has(config.id)) {
            const del = this.#getMetaIdSet("deleted_builtin_drivers");
            if (del.delete(config.id))
                this.#db.setMeta("deleted_builtin_drivers", JSON.stringify([...del]));
            const custom = this.#getMetaIdSet("customized_builtin_drivers");
            if (!custom.has(config.id)) {
                custom.add(config.id);
                this.#db.setMeta("customized_builtin_drivers", JSON.stringify([...custom]));
            }
        }
        return config;
    }
    deleteDriverConfig(id: string): boolean {
        const deleted = this.#db.deleteBy("drivers", "id", id);
        if (deleted && S.BUILTIN_DRIVER_IDS.has(id)) {
            const del = this.#getMetaIdSet("deleted_builtin_drivers");
            del.add(id);
            this.#db.setMeta("deleted_builtin_drivers", JSON.stringify([...del]));
            const custom = this.#getMetaIdSet("customized_builtin_drivers");
            if (custom.delete(id))
                this.#db.setMeta("customized_builtin_drivers", JSON.stringify([...custom]));
        }
        return deleted;
    }
    getGlobalSettings = (): C.GlobalSettings => Repo.getGlobalSettingsRepo(this.#db);
    updateGlobalSettings = (patch: C.GlobalSettingsPatch): C.GlobalSettings =>
        Repo.saveGlobalSettingsRepo(this.#db, { ...this.getGlobalSettings(), ...patch });
    resetGlobalSettings = (): C.GlobalSettings =>
        Repo.saveGlobalSettingsRepo(this.#db, DEFAULT_GLOBAL_SETTINGS);
    listBotConfigs = (): C.BotConfigRecord[] =>
        this.#db
            .all("SELECT config_json FROM bots ORDER BY created_at ASC, id ASC")
            .map((r) => json<C.BotConfigRecord>(r.config_json));
    getBotConfig = (id: string) =>
        this.#jsonRow<C.BotConfigRecord>(
            "SELECT config_json FROM bots WHERE id = ?",
            "config_json",
            id,
        );
    upsertBotConfig = (c: C.BotConfigRecord): C.BotConfigRecord => (
        this.#db.upsert(
            "bots",
            "id",
            {
                id: c.id,
                config_json: JSON.stringify(c),
                created_at: c.createdAt,
                updated_at: c.updatedAt,
            },
            ["created_at"],
        ),
        c
    );
    deleteBotConfig = (id: string) => this.#db.deleteBy("bots", "id", id);
    listTriggers = (f?: { threadId?: string; enabled?: boolean; callbackId?: string }) =>
        this.#db.listEntities<C.TriggerRecord>(
            "triggers",
            [
                ["thread_id", f?.threadId],
                ["enabled", f?.enabled !== undefined ? (f.enabled ? 1 : 0) : undefined],
                ["callback_id", f?.callbackId],
            ],
            "created_at ASC, id ASC",
        );
    getTrigger = (id: string) => this.#db.getEntity<C.TriggerRecord>("triggers", id);
    findTriggersByCallbackId = (cid: string) =>
        this.listTriggers({ callbackId: cid, enabled: true });
    upsertTrigger = (r: C.TriggerRecord): C.TriggerRecord => (
        this.#db.upsertEntity("triggers", r),
        r
    );
    deleteTrigger = (id: string) => this.#db.deleteBy("triggers", "id", id);
    markTriggerFired(
        id: string,
        opts: {
            readonly triggeredAt: string;
            readonly nextFireAt?: string | null;
            readonly disableOnce?: boolean;
            readonly forceWhenDisabled?: boolean;
        },
    ): C.TriggerRecord | undefined {
        const res = this.#db.run(
            `UPDATE triggers SET enabled = CASE WHEN once = 1 AND ? = 1 THEN 0 ELSE enabled END, last_triggered_at = ?, next_fire_at = ?, trigger_count = trigger_count + 1, last_error = NULL, updated_at = ? WHERE id = ?${opts.forceWhenDisabled ? "" : " AND enabled = 1"}`,
            opts.disableOnce === false ? 0 : 1,
            opts.triggeredAt,
            opts.nextFireAt ?? null,
            opts.triggeredAt,
            id,
        );
        return num(res.changes) > 0 ? this.getTrigger(id) : undefined;
    }
    #updateTriggerCol = (id: string, col: string, val: string | null) =>
        num(
            this.#db.run(
                `UPDATE triggers SET ${col} = ?, updated_at = ? WHERE id = ?`,
                val,
                new Date().toISOString(),
                id,
            ).changes,
        ) > 0
            ? this.getTrigger(id)
            : undefined;
    updateTriggerNextFireAt = (id: string, nextFireAt: string | null) =>
        this.#updateTriggerCol(id, "next_fire_at", nextFireAt);
    updateTriggerError = (id: string, lastError: string | null) =>
        this.#updateTriggerCol(id, "last_error", lastError);
    listChannelBindings = (f?: { threadId?: string; channelId?: string }) =>
        this.#db.listEntities<C.SessionChannelBinding>(
            "channel_bindings",
            [
                ["thread_id", f?.threadId],
                ["channel_id", f?.channelId],
            ],
            "created_at ASC, id ASC",
        );
    getChannelBinding = (id: string) =>
        this.#db.getEntity<C.SessionChannelBinding>("channel_bindings", id);
    upsertChannelBinding = (r: C.SessionChannelBinding): C.SessionChannelBinding => (
        this.#db.upsertEntity("channel_bindings", r),
        r
    );
    deleteChannelBinding = (id: string) => this.#db.deleteBy("channel_bindings", "id", id);
    deleteChannelBindingsByChannel = (cid: string) =>
        num(this.#db.run("DELETE FROM channel_bindings WHERE channel_id = ?", cid).changes);
    getIdempotentResult = (key: string) =>
        this.#jsonRow<C.JsonValue>(
            "SELECT result_json FROM idempotency_keys WHERE key = ?",
            "result_json",
            key,
        );
    setIdempotentResult(key: string, result: C.JsonValue): void {
        this.#db.run(
            "INSERT INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
            key,
            JSON.stringify(result),
            new Date().toISOString(),
        );
    }
    recoverInterruptedRuns = () =>
        recoverInterruptedRuns(this.#db, (ev, scope) => this.appendEvent(ev, scope));
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#listeners.clear();
        this.#db.raw.close();
    }
    #loadMeta(): void {
        const logVal = optStr(
            this.#db.get("SELECT value FROM meta WHERE key = 'event_log_id'")?.value,
        );
        this.#eventLogId = logVal ?? randomUUID();
        if (!logVal) this.#db.setMeta("event_log_id", this.#eventLogId);
        const metaSeq =
            Number.parseInt(
                str(this.#db.get("SELECT value FROM meta WHERE key = 'last_seq'")?.value),
                10,
            ) || 0;
        this.#seq = Math.max(
            metaSeq,
            num(this.#db.get("SELECT COALESCE(MAX(seq), 0) AS m FROM events")?.m),
        );
    }
    #getMetaIdSet(key: string): Set<string> {
        const parsed = optJson<unknown>(
            this.#db.get("SELECT value FROM meta WHERE key = ?", key)?.value,
        );
        return new Set(
            Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [],
        );
    }
    #isPristineDefaultNativeConfig(s: C.DriverInstanceConfig): boolean {
        return (
            s.id === "native-default" &&
            s.driver === "native" &&
            s.enabled === true &&
            s.name === "Native Agent (Default)" &&
            !s.apiBaseUrl &&
            !s.model &&
            !s.models?.length &&
            !s.envKeys?.length &&
            !s.extraEnv &&
            !s.promptConfig &&
            !s.defaultApprovalProfile &&
            !s.defaultExecutionMode &&
            !s.defaultReasoningEffort &&
            !s.accountTag &&
            !s.command &&
            !s.args?.length
        );
    }
    #sanitizeLegacyDrivers(): void {
        const rows = this.#db.all("SELECT id, config_json FROM drivers");
        const now = new Date().toISOString();
        for (const r of rows) {
            const id = str(r.id);
            const raw = json<C.DriverInstanceConfig>(r.config_json);
            const { config, changed } = sanitizeDriverConfig(raw);
            if (changed) {
                this.#db.run(
                    "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                    JSON.stringify(config),
                    now,
                    id,
                );
            }
        }
    }
    #seedDefaultDrivers(env: Readonly<Record<string, string | undefined>>): void {
        const existing = new Set(this.#db.all("SELECT id FROM drivers").map((r) => str(r.id)));
        const deleted = this.#getMetaIdSet("deleted_builtin_drivers");
        const customized = this.#getMetaIdSet("customized_builtin_drivers");
        const now = new Date().toISOString();
        for (const cfg of S.buildDefaultDriverConfigs(env)) {
            if (deleted.has(cfg.id)) continue;
            if (existing.has(cfg.id)) {
                if (cfg.id === "native-default" && !customized.has(cfg.id)) {
                    const s = this.getDriverConfig("native-default");
                    if (
                        s &&
                        this.#isPristineDefaultNativeConfig(s) &&
                        (s.apiProtocol !== cfg.apiProtocol || cfg.apiBaseUrl !== undefined)
                    ) {
                        const next: C.DriverInstanceConfig = {
                            ...s,
                            apiProtocol: cfg.apiProtocol,
                            ...compactObj({ apiBaseUrl: cfg.apiBaseUrl }),
                        };
                        this.#db.run(
                            "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                            JSON.stringify(next),
                            now,
                            cfg.id,
                        );
                    }
                }
                continue;
            }
            this.#db.run(
                "INSERT INTO drivers (id, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
                cfg.id,
                JSON.stringify(cfg),
                now,
            );
        }
    }
    #migrateBuiltinDriverGlobalDefaults(): void {
        if (
            this.#db.get(
                "SELECT value FROM meta WHERE key = ?",
                S.MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1,
            )
        )
            return;
        const now = new Date().toISOString();
        this.#db.tx(() => {
            for (const id of S.BUILTIN_DRIVER_IDS) {
                const s = this.getDriverConfig(id);
                if (!s) continue;
                const stripA = s.defaultApprovalProfile === "workspace-auto";
                const stripE = s.defaultExecutionMode === "local-hybrid";
                if (!stripA && !stripE) continue;
                const { defaultApprovalProfile: _a, defaultExecutionMode: _e, ...rest } = s;
                const next: C.DriverInstanceConfig = {
                    ...rest,
                    ...compactObj({
                        defaultApprovalProfile: stripA ? undefined : s.defaultApprovalProfile,
                        defaultExecutionMode: stripE ? undefined : s.defaultExecutionMode,
                    }),
                };
                this.#db.run(
                    "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                    JSON.stringify(next),
                    now,
                    id,
                );
            }
            this.#db.setMeta(S.MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1, "1");
        });
    }
}
