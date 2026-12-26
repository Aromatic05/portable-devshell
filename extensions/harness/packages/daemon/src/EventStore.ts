import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalProfile,
    type ApprovalRecord,
    type ApprovalStatus,
    type BoardPostRecord,
    type BotAdapterDescriptor,
    type BotConfigRecord,
    type BotPersona,
    type BotStatusEntry,
    type CapabilityBoundary,
    type ChannelAdapterStatus,
    type ChannelReplyMode,
    type DiffCommentRecord,
    type DiffFileRecord,
    type DriverInstanceConfig,
    type DriverKind,
    type DriverStatusEntry,
    type EventMatcher,
    type EventWaitMatchMode,
    type ExecutionMode,
    type FavoriteModelRef,
    type GlobalSettings,
    type GlobalSettingsPatch,
    type HarnessEvent,
    type InstanceStatusEntry,
    type InteractMode,
    type JsonValue,
    type MemoryRecord,
    type MemoryScope,
    type PermissionRule,
    type PermissionRuleScope,
    type ProjectAttachedEnvironment,
    type ProjectRecord,
    type ProjectScriptRecord,
    type ReasoningEffort,
    type RunState,
    type ScheduleRecord,
    type SessionChannelBinding,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type StoredEventEnvelope,
    type SuggestedPermissionRule,
    type TargetSpec,
    type ThreadDetailSnapshot,
    type ThreadLifecycle,
    type ThreadOrigin,
    type ThreadPlanStep,
    type ThreadRecord,
    type TokenUsage,
    type TriggerContextMode,
    type TriggerRecord,
    type TurnRecord,
    type UserQuestionOption,
    type UserQuestionRecord,
    type UserQuestionStatus,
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

export interface ListPollEventsResult {
    valid: boolean;
    events: StoredEventEnvelope[];
    highestScannedSeq: number;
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
    skills?: readonly SlashCommandDescriptor[];
    bots?: readonly BotStatusEntry[];
    botAdapters?: readonly BotAdapterDescriptor[];
}

export interface ThreadDetailExtras {
    availableCommands?: readonly SlashCommandDescriptor[];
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

const POLL_RELEVANT_EVENT_TYPES = ["thread.created", "turn.completed", "item.appended"] as const;

const BUILTIN_DRIVER_IDS: ReadonlySet<string> = new Set([
    "native-default",
    "claude-cli",
    "codex-cli",
    "agy-acp",
    "acp-generic",
]);

const GLOBAL_SETTINGS_ROW_ID = "default";
const MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1 = "migrated_driver_global_defaults_v1";
export const MAX_TOOL_CALL_OUTPUT_BYTES = 512 * 1024;
const TOOL_OUTPUT_HEAD_BYTES = 64 * 1024;
const TOOL_OUTPUT_TRUNCATION_MARKER =
    "\n... [tool output truncated to stay within 512KB cap] ...\n";

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
    if (buf.byteLength <= maxBytes) return buf.toString("utf8");
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
    }
    return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8End(buf: Buffer, maxBytes: number): string {
    if (buf.byteLength <= maxBytes) return buf.toString("utf8");
    let start = buf.byteLength - maxBytes;
    while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
        start += 1;
    }
    return buf.subarray(start).toString("utf8");
}

function capToolCallOutput(text: string): string {
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= MAX_TOOL_CALL_OUTPUT_BYTES) {
        return text;
    }
    const markerBytes = Buffer.byteLength(TOOL_OUTPUT_TRUNCATION_MARKER, "utf8");
    const headBudget = Math.min(TOOL_OUTPUT_HEAD_BYTES, MAX_TOOL_CALL_OUTPUT_BYTES - markerBytes);
    const tailBudget = Math.max(0, MAX_TOOL_CALL_OUTPUT_BYTES - headBudget - markerBytes);
    const head = sliceUtf8Start(buf, headBudget);
    const tail = sliceUtf8End(buf, tailBudget);
    return `${head}${TOOL_OUTPUT_TRUNCATION_MARKER}${tail}`;
}

function mergeGlobalSettings(
    raw: Partial<GlobalSettings> | undefined,
    updatedAt?: string,
): GlobalSettings {
    const merged: GlobalSettings = {
        ...DEFAULT_GLOBAL_SETTINGS,
        ...(raw?.defaultApprovalProfile !== undefined
            ? { defaultApprovalProfile: raw.defaultApprovalProfile }
            : {}),
        ...(raw?.defaultExecutionMode !== undefined
            ? { defaultExecutionMode: raw.defaultExecutionMode }
            : {}),
        ...(raw?.toolDiscoveryMode !== undefined
            ? { toolDiscoveryMode: raw.toolDiscoveryMode }
            : {}),
        ...(raw?.strictKeepWebSearch !== undefined
            ? { strictKeepWebSearch: raw.strictKeepWebSearch }
            : {}),
        ...(raw?.enableProgrammaticToolCalling !== undefined
            ? { enableProgrammaticToolCalling: raw.enableProgrammaticToolCalling }
            : {}),
        ...(raw?.defaultWorktree !== undefined ? { defaultWorktree: raw.defaultWorktree } : {}),
        ...(raw?.autoCompactThresholdPct !== undefined
            ? { autoCompactThresholdPct: raw.autoCompactThresholdPct }
            : {}),
        ...(raw?.sendShortcut !== undefined ? { sendShortcut: raw.sendShortcut } : {}),
        ...(raw?.followUpBehavior !== undefined ? { followUpBehavior: raw.followUpBehavior } : {}),
        ...(raw?.toolCallVisibility !== undefined
            ? { toolCallVisibility: raw.toolCallVisibility }
            : {}),
        ...(raw?.notificationMode !== undefined ? { notificationMode: raw.notificationMode } : {}),
        ...(raw?.notificationsOnlyWhenNeeded !== undefined
            ? { notificationsOnlyWhenNeeded: raw.notificationsOnlyWhenNeeded }
            : {}),
        ...(raw?.confirmThreadDelete !== undefined
            ? { confirmThreadDelete: raw.confirmThreadDelete }
            : {}),
        ...(raw?.confirmTerminalClose !== undefined
            ? { confirmTerminalClose: raw.confirmTerminalClose }
            : {}),
        ...(raw?.chatWidth !== undefined ? { chatWidth: raw.chatWidth } : {}),
        ...(raw?.diffLayout !== undefined ? { diffLayout: raw.diffLayout } : {}),
        ...(raw?.diffIgnoreWhitespace !== undefined
            ? { diffIgnoreWhitespace: raw.diffIgnoreWhitespace }
            : {}),
        ...(raw?.wordWrap !== undefined ? { wordWrap: raw.wordWrap } : {}),
        ...(raw?.timestampFormat !== undefined ? { timestampFormat: raw.timestampFormat } : {}),
        ...(updatedAt !== undefined
            ? { updatedAt }
            : raw?.updatedAt !== undefined
              ? { updatedAt: raw.updatedAt }
              : {}),
    };
    return merged;
}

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

function escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

function toFtsQuery(query: string): string {
    const normalized = query.replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
    if (normalized.length === 0) return "";
    const tokens = normalized.split(/\s+/u).filter((token) => token.length > 0);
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
                        ? capToolCallOutput(
                              event.replace === true
                                  ? event.delta
                                  : `${item.output ?? ""}${event.delta}`,
                          )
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

function getDriverCanonicalRank(config: DriverInstanceConfig): number {
    switch (config.driver) {
        case "native":
            return 0;
        case "codex":
            return 1;
        case "claude":
            return 2;
        case "acp": {
            const lowerId = config.id.toLowerCase();
            const lowerName = config.name.toLowerCase();
            const lowerCmd = (config.command ?? "").toLowerCase();
            if (
                lowerId.includes("agy") ||
                lowerCmd === "agy" ||
                lowerName.includes("agy") ||
                lowerName.includes("antigravity")
            ) {
                return 3;
            }
            return 4;
        }
        default:
            return 5;
    }
}

export function compareDriverConfigs(a: DriverInstanceConfig, b: DriverInstanceConfig): number {
    if (a.enabled !== b.enabled) {
        return a.enabled ? -1 : 1;
    }
    const rankDiff = getDriverCanonicalRank(a) - getDriverCanonicalRank(b);
    if (rankDiff !== 0) {
        return rankDiff;
    }
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) {
        return nameDiff;
    }
    return a.id.localeCompare(b.id);
}

export function orderDriverConfigs(
    configs: readonly DriverInstanceConfig[],
): DriverInstanceConfig[] {
    return [...configs].sort(compareDriverConfigs);
}

export function orderDriverStatuses(entries: readonly DriverStatusEntry[]): DriverStatusEntry[] {
    return [...entries].sort((a, b) => compareDriverConfigs(a.config, b.config));
}

export function buildDefaultDriverConfigs(
    env: Readonly<Record<string, string | undefined>>,
): DriverInstanceConfig[] {
    const hasAromaticKey = Boolean(env.AROMATIC_API_KEY && env.AROMATIC_API_KEY.trim().length > 0);
    const hasOpenAiKey = Boolean(env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim().length > 0);
    const hasAnthropicKey = Boolean(
        env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim().length > 0,
    );
    const aromaticBaseUrl = env.AROMATIC_BASE_URL?.trim() || undefined;
    const openAiBaseUrl = env.OPENAI_BASE_URL?.trim() || undefined;
    const anthropicBaseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
    const nativeDefault: DriverInstanceConfig = hasAromaticKey
        ? {
              id: "native-default",
              name: "Native (Aromatic)",
              driver: "native",
              enabled: true,
              ...(aromaticBaseUrl !== undefined ? { apiBaseUrl: aromaticBaseUrl } : {}),
              apiProtocol: "openai-responses",
              envKeys: ["AROMATIC_API_KEY", "OPENAI_API_KEY"],
              accountTag: "AR",
              model: "deepseek-v4.1-flash",
              models: [
                  "deepseek-v4.1-flash",
                  "gpt-5.6-luna",
                  "gpt-6.2-sol",
                  "gpt-6.3-astra",
                  "k3.1-pro",
                  "qwen4-max-preview",
              ],
          }
        : hasOpenAiKey
          ? {
                id: "native-default",
                name: "Native Agent (Default)",
                driver: "native",
                enabled: true,
                ...(openAiBaseUrl !== undefined ? { apiBaseUrl: openAiBaseUrl } : {}),
                apiProtocol: "openai-responses",
                model: "gpt-5.4",
                models: ["gpt-5.4", "claude-sonnet-4-6", "native-mock"],
            }
          : hasAnthropicKey
            ? {
                  id: "native-default",
                  name: "Native Agent (Default)",
                  driver: "native",
                  enabled: true,
                  ...(anthropicBaseUrl !== undefined ? { apiBaseUrl: anthropicBaseUrl } : {}),
                  apiProtocol: "anthropic-messages",
                  model: "claude-sonnet-4-6",
                  models: ["claude-sonnet-4-6", "gpt-5.4", "native-mock"],
              }
            : {
                  id: "native-default",
                  name: "Native Agent (Default)",
                  driver: "native",
                  enabled: true,
                  apiProtocol: "mock",
                  model: "native-mock",
                  models: ["native-mock", "gpt-5.4", "claude-sonnet-4-6"],
              };
    return [
        nativeDefault,
        {
            id: "claude-cli",
            name: "Claude Code CLI",
            driver: "claude",
            enabled: true,
            command: "claude",
        },
        {
            id: "codex-cli",
            name: "Codex CLI",
            driver: "codex",
            enabled: true,
            command: "codex",
        },
        {
            id: "agy-acp",
            name: "Antigravity (agy)",
            driver: "acp",
            enabled: true,
            command: "agy",
            args: ["acp"],
            accountTag: "AG",
        },
        {
            id: "acp-generic",
            name: "ACP Generic (OpenCode)",
            driver: "acp",
            enabled: false,
            command: "opencode",
            args: ["acp"],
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
        this.#db.exec("PRAGMA busy_timeout = 5000;");
        this.#db.exec("PRAGMA journal_mode = WAL;");
        this.#db.exec("PRAGMA synchronous = NORMAL;");
        this.#db.exec("PRAGMA foreign_keys = ON;");
        this.#initSchema();
        this.#loadMeta();
        this.#seedDefaultDrivers(options.env ?? process.env);
        this.#migrateBuiltinDriverGlobalDefaults();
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
            this.pruneOldIdempotencyKeys(2_000);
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

    pruneOldIdempotencyKeys(maxKeep = 2_000): number {
        if (maxKeep < 0) return 0;
        const result = this.#db
            .prepare(
                `DELETE FROM idempotency_keys
                 WHERE key NOT IN (
                     SELECT key FROM idempotency_keys
                     ORDER BY created_at DESC, rowid DESC
                     LIMIT ?
                 )`,
            )
            .run(maxKeep);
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

    /**
     * Targeted SQL query for `agent_poll` (B-6): filters directly by `thread_id IN (...)`
     * and non-delta poll-relevant event types so high-frequency `item.delta` bursts never
     * crowd out child completions or caller messages, and `highestScannedSeq` never skips
     * over unreturned matching events when `limit` is reached.
     */
    listPollEventsAfter(
        eventLogId: string,
        afterSeq: number,
        targetThreadIds: readonly string[],
        limit = 200,
    ): ListPollEventsResult {
        if (eventLogId !== this.#eventLogId) {
            return { valid: false, events: [], highestScannedSeq: afterSeq };
        }
        if (!Number.isInteger(afterSeq) || afterSeq < 0 || afterSeq > this.#seq) {
            return { valid: false, events: [], highestScannedSeq: afterSeq };
        }
        if (afterSeq < this.#seq) {
            const oldest = this.getOldestAvailableSeq();
            if (oldest !== undefined && afterSeq < oldest - 1) {
                return { valid: false, events: [], highestScannedSeq: afterSeq };
            }
        }

        const clampedLimit = Math.min(Math.max(1, limit), 1000);
        const currentLatestSeq = this.#seq;
        if (targetThreadIds.length === 0) {
            return {
                valid: true,
                events: [],
                highestScannedSeq: Math.max(afterSeq, currentLatestSeq),
            };
        }

        const threadPlaceholders = targetThreadIds.map(() => "?").join(", ");
        const typePlaceholders = POLL_RELEVANT_EVENT_TYPES.map(() => "?").join(", ");
        const params: SQLInputValue[] = [
            afterSeq,
            ...targetThreadIds,
            ...POLL_RELEVANT_EVENT_TYPES,
            clampedLimit + 1,
        ];

        const rows = this.#db
            .prepare(
                `SELECT seq, event_log_id, timestamp, project_id, sid, thread_id, payload
                 FROM events
                 WHERE seq > ?
                   AND thread_id IN (${threadPlaceholders})
                   AND event_type IN (${typePlaceholders})
                 ORDER BY seq ASC
                 LIMIT ?`,
            )
            .all(...params) as DbRow[];

        const hasMore = rows.length > clampedLimit;
        const pageRows = hasMore ? rows.slice(0, clampedLimit) : rows;
        const events = pageRows.map((row) => this.#rowToEnvelope(row));
        const highestScannedSeq = hasMore
            ? events[events.length - 1]!.seq
            : Math.max(afterSeq, currentLatestSeq);

        return {
            valid: true,
            events,
            highestScannedSeq,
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
            pendingQuestions: this.listPendingQuestions(),
            drivers: runtime.drivers,
            instances: runtime.instances,
            channels: runtime.channels,
            controlConnected: runtime.controlConnected,
            schedules: this.listSchedules(),
            favoriteModels: this.listFavoriteModels(),
            skills: runtime.skills ?? [],
            globalSettings: this.getGlobalSettings(),
            ...(runtime.bots !== undefined ? { bots: runtime.bots } : {}),
            ...(runtime.botAdapters !== undefined ? { botAdapters: runtime.botAdapters } : {}),
            triggers: this.listTriggers(),
            channelBindings: this.listChannelBindings(),
        };
    }

    getThreadDetail(
        threadId: string,
        diff: DiffFileRecord[] = [],
        extras: ThreadDetailExtras = {},
    ): ThreadDetailSnapshot | undefined {
        const thread = this.getThread(threadId);
        if (!thread) return undefined;
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            thread,
            turns: this.listTurns(threadId),
            queuedTurns: this.listQueuedTurns(threadId),
            items: this.listItems(threadId),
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
            ...(thread.planSteps !== undefined ? { planSteps: thread.planSteps } : {}),
        };
    }

    getThreadAvailableCommands(threadId: string): SlashCommandDescriptor[] {
        const row = this.#db
            .prepare("SELECT available_commands_json FROM threads WHERE id = ?")
            .get(threadId) as DbRow | undefined;
        return parseOptionalJson<SlashCommandDescriptor[]>(row?.available_commands_json) ?? [];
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
            const like = `%${escapeLikePattern(trimmed)}%`;
            clauses.push(
                `(t.title LIKE ? ESCAPE '\\' OR t.path LIKE ? ESCAPE '\\' OR EXISTS (
                    SELECT 1 FROM items i WHERE i.thread_id = t.id AND i.payload_json LIKE ? ESCAPE '\\'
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

    // ---- Turns, Queued Turns & Items ----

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

    listQueuedTurns(threadId: string): TurnRecord[] {
        const rows = this.#db
            .prepare(
                "SELECT * FROM queued_turns WHERE thread_id = ? ORDER BY started_at ASC, rowid ASC",
            )
            .all(threadId) as DbRow[];
        return rows.map((row) => this.#rowToQueuedTurn(row));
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

    computeRollbackDelta(
        threadId: string,
        targetTurnId: string,
    ): { removedTurnIds: string[]; removedItemIds: string[] } {
        const turns = this.listTurns(threadId);
        const targetIndex = turns.findIndex((turn) => turn.id === targetTurnId);
        if (targetIndex === -1) {
            throw new Error(`Turn "${targetTurnId}" not found on thread "${threadId}".`);
        }
        const removedTurnIds = [
            ...turns.slice(targetIndex + 1).map((turn) => turn.id),
            ...this.listQueuedTurns(threadId).map((turn) => turn.id),
        ];
        const removedItemIds: string[] = [];
        if (removedTurnIds.length > 0) {
            const placeholders = removedTurnIds.map(() => "?").join(", ");
            const itemRows = this.#db
                .prepare(
                    `SELECT id FROM items WHERE thread_id = ? AND turn_id IN (${placeholders})`,
                )
                .all(threadId, ...removedTurnIds) as DbRow[];
            for (const row of itemRows) {
                removedItemIds.push(asString(row.id));
            }
        }
        return { removedTurnIds, removedItemIds };
    }

    rollbackThreadProjection(
        threadId: string,
        targetTurnId: string,
    ): { removedTurnIds: string[]; removedItemIds: string[] } {
        const delta = this.computeRollbackDelta(threadId, targetTurnId);
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            this.#applyRollbackDeletion(
                threadId,
                targetTurnId,
                delta.removedTurnIds,
                delta.removedItemIds,
                new Date().toISOString(),
            );
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // ignore
            }
            throw error;
        }
        return delta;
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

    // ---- Questions ----

    getQuestion(questionId: string): UserQuestionRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM questions WHERE id = ?").get(questionId) as
            DbRow | undefined;
        return row ? this.#rowToQuestion(row) : undefined;
    }

    listPendingQuestions(threadId?: string): UserQuestionRecord[] {
        const rows =
            threadId !== undefined
                ? (this.#db
                      .prepare(
                          "SELECT * FROM questions WHERE status = 'pending' AND thread_id = ? ORDER BY created_at ASC",
                      )
                      .all(threadId) as DbRow[])
                : (this.#db
                      .prepare(
                          "SELECT * FROM questions WHERE status = 'pending' ORDER BY created_at ASC",
                      )
                      .all() as DbRow[]);
        return rows.map((row) => this.#rowToQuestion(row));
    }

    // ---- Permission Rules ----

    getPermissionRule(ruleId: string): PermissionRule | undefined {
        const row = this.#db.prepare("SELECT * FROM permission_rules WHERE id = ?").get(ruleId) as
            DbRow | undefined;
        return row ? this.#rowToPermissionRule(row) : undefined;
    }

    listPermissionRules(filter?: {
        scope?: PermissionRuleScope;
        projectId?: string;
        threadId?: string;
    }): PermissionRule[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter?.scope !== undefined) {
            clauses.push("scope = ?");
            params.push(filter.scope);
        }
        if (filter?.projectId !== undefined) {
            clauses.push("project_id = ?");
            params.push(filter.projectId);
        }
        if (filter?.threadId !== undefined) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
            .prepare(`SELECT * FROM permission_rules ${where} ORDER BY created_at ASC, rowid ASC`)
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToPermissionRule(row));
    }

    listEffectivePermissionRules(projectId: string, threadId: string): PermissionRule[] {
        const project = this.getProject(projectId);
        const projectEmbedded = project?.approvalRules ?? [];
        const dbRules = this.#db
            .prepare(
                `SELECT * FROM permission_rules
                 WHERE (scope = 'project' AND project_id = ?)
                    OR (scope = 'session' AND thread_id = ?)
                 ORDER BY created_at ASC, rowid ASC`,
            )
            .all(projectId, threadId) as DbRow[];

        const merged = new Map<string, PermissionRule>();
        for (const rule of projectEmbedded) {
            merged.set(rule.id, rule);
        }
        for (const row of dbRules) {
            const rule = this.#rowToPermissionRule(row);
            merged.set(rule.id, rule);
        }
        return [...merged.values()];
    }

    upsertPermissionRule(rule: PermissionRule): PermissionRule {
        this.#db
            .prepare(
                `INSERT INTO permission_rules (
                    id, scope, project_id, thread_id, tool_name, pattern, action, label, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    scope = excluded.scope,
                    project_id = excluded.project_id,
                    thread_id = excluded.thread_id,
                    tool_name = excluded.tool_name,
                    pattern = excluded.pattern,
                    action = excluded.action,
                    label = excluded.label`,
            )
            .run(
                rule.id,
                rule.scope,
                rule.projectId ?? null,
                rule.threadId ?? null,
                rule.toolName,
                rule.pattern ?? null,
                rule.action,
                rule.label ?? null,
                rule.createdAt,
            );
        return rule;
    }

    deletePermissionRule(ruleId: string): boolean {
        const result = this.#db.prepare("DELETE FROM permission_rules WHERE id = ?").run(ruleId);
        return asNumber(result.changes) > 0;
    }

    clearThreadPermissionRules(threadId: string): void {
        this.#db
            .prepare("DELETE FROM permission_rules WHERE scope = 'session' AND thread_id = ?")
            .run(threadId);
    }

    // ---- Favorite Models ----

    listFavoriteModels(): FavoriteModelRef[] {
        const rows = this.#db
            .prepare(
                "SELECT driver_instance_id, model FROM favorite_models ORDER BY created_at ASC, rowid ASC",
            )
            .all() as DbRow[];
        return rows.map((row) => ({
            driverInstanceId: asString(row.driver_instance_id),
            model: asString(row.model),
        }));
    }

    toggleFavoriteModel(
        driverInstanceId: string,
        model: string,
    ): { added: boolean; favoriteModels: FavoriteModelRef[] } {
        const existing = this.#db
            .prepare(
                "SELECT 1 FROM favorite_models WHERE driver_instance_id = ? AND model = ? LIMIT 1",
            )
            .get(driverInstanceId, model) as DbRow | undefined;
        let added: boolean;
        if (existing) {
            this.#db
                .prepare("DELETE FROM favorite_models WHERE driver_instance_id = ? AND model = ?")
                .run(driverInstanceId, model);
            added = false;
        } else {
            this.#db
                .prepare(
                    "INSERT INTO favorite_models (driver_instance_id, model, created_at) VALUES (?, ?, ?)",
                )
                .run(driverInstanceId, model, new Date().toISOString());
            added = true;
        }
        return { added, favoriteModels: this.listFavoriteModels() };
    }

    // ---- Memories (FTS5 + escaped LIKE fallback) ----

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
                    if (rows.length > 0) {
                        return rows.map((row) => this.#rowToMemory(row));
                    }
                } catch {
                    // Fall through to escaped LIKE search if FTS query expression fails.
                }
            }

            // Escaped LIKE fallback handles symbol queries such as `node:sqlite` or `c++`
            const like = `%${escapeLikePattern(searchText)}%`;
            clauses.push(
                `(m.mem_key LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags_json LIKE ? ESCAPE '\\')`,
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
        return orderDriverConfigs(
            rows.map((row) => parseJson<DriverInstanceConfig>(row.config_json)),
        );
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
        if (BUILTIN_DRIVER_IDS.has(config.id)) {
            const deleted = this.#getDeletedBuiltinDrivers();
            if (deleted.has(config.id)) {
                deleted.delete(config.id);
                this.#saveDeletedBuiltinDrivers(deleted);
            }
        }
        return config;
    }

    deleteDriverConfig(driverInstanceId: string): boolean {
        const result = this.#db.prepare("DELETE FROM drivers WHERE id = ?").run(driverInstanceId);
        const deleted = asNumber(result.changes) > 0;
        if (deleted && BUILTIN_DRIVER_IDS.has(driverInstanceId)) {
            const deletedSet = this.#getDeletedBuiltinDrivers();
            deletedSet.add(driverInstanceId);
            this.#saveDeletedBuiltinDrivers(deletedSet);
        }
        return deleted;
    }

    // ---- Global Settings ----

    getGlobalSettings(): GlobalSettings {
        const row = this.#db
            .prepare("SELECT settings_json, updated_at FROM global_settings WHERE id = ?")
            .get(GLOBAL_SETTINGS_ROW_ID) as DbRow | undefined;
        if (!row) {
            return { ...DEFAULT_GLOBAL_SETTINGS };
        }
        try {
            const parsed = JSON.parse(asString(row.settings_json)) as Partial<GlobalSettings>;
            return mergeGlobalSettings(
                parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined,
                asOptionalString(row.updated_at),
            );
        } catch {
            return {
                ...DEFAULT_GLOBAL_SETTINGS,
                ...(asOptionalString(row.updated_at) !== undefined
                    ? { updatedAt: asOptionalString(row.updated_at) }
                    : {}),
            };
        }
    }

    updateGlobalSettings(patch: GlobalSettingsPatch): GlobalSettings {
        const current = this.getGlobalSettings();
        const updatedAt = new Date().toISOString();
        const next = mergeGlobalSettings(
            {
                ...current,
                ...patch,
            },
            updatedAt,
        );
        this.#db
            .prepare(
                `INSERT INTO global_settings (id, settings_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at`,
            )
            .run(GLOBAL_SETTINGS_ROW_ID, JSON.stringify(next), updatedAt);
        return next;
    }

    resetGlobalSettings(): GlobalSettings {
        const updatedAt = new Date().toISOString();
        const reset: GlobalSettings = {
            ...DEFAULT_GLOBAL_SETTINGS,
            updatedAt,
        };
        this.#db
            .prepare(
                `INSERT INTO global_settings (id, settings_json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    updated_at = excluded.updated_at`,
            )
            .run(GLOBAL_SETTINGS_ROW_ID, JSON.stringify(reset), updatedAt);
        return reset;
    }

    // ---- Bot Configs ----

    listBotConfigs(): BotConfigRecord[] {
        const rows = this.#db
            .prepare("SELECT config_json FROM bots ORDER BY created_at ASC, id ASC")
            .all() as DbRow[];
        return rows.map((row) => parseJson<BotConfigRecord>(row.config_json));
    }

    getBotConfig(id: string): BotConfigRecord | undefined {
        const row = this.#db.prepare("SELECT config_json FROM bots WHERE id = ?").get(id) as
            DbRow | undefined;
        return row ? parseJson<BotConfigRecord>(row.config_json) : undefined;
    }

    upsertBotConfig(config: BotConfigRecord): BotConfigRecord {
        this.#db
            .prepare(
                `INSERT INTO bots (id, config_json, created_at, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    config_json = excluded.config_json,
                    updated_at = excluded.updated_at`,
            )
            .run(config.id, JSON.stringify(config), config.createdAt, config.updatedAt);
        return config;
    }

    deleteBotConfig(id: string): boolean {
        const result = this.#db.prepare("DELETE FROM bots WHERE id = ?").run(id);
        return asNumber(result.changes) > 0;
    }

    // ---- Persistent Async Triggers ----

    listTriggers(filter?: {
        threadId?: string;
        enabled?: boolean;
        callbackId?: string;
    }): TriggerRecord[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter?.threadId !== undefined) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        if (filter?.enabled !== undefined) {
            clauses.push("enabled = ?");
            params.push(filter.enabled ? 1 : 0);
        }
        if (filter?.callbackId !== undefined) {
            clauses.push("callback_id = ?");
            params.push(filter.callbackId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
            .prepare(`SELECT * FROM triggers ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToTrigger(row));
    }

    getTrigger(id: string): TriggerRecord | undefined {
        const row = this.#db.prepare("SELECT * FROM triggers WHERE id = ?").get(id) as
            DbRow | undefined;
        return row ? this.#rowToTrigger(row) : undefined;
    }

    findTriggersByCallbackId(callbackId: string): TriggerRecord[] {
        const rows = this.#db
            .prepare(
                "SELECT * FROM triggers WHERE callback_id = ? AND enabled = 1 ORDER BY created_at ASC, id ASC",
            )
            .all(callbackId) as DbRow[];
        return rows.map((row) => this.#rowToTrigger(row));
    }

    upsertTrigger(record: TriggerRecord): TriggerRecord {
        this.#db
            .prepare(
                `INSERT INTO triggers (
                    id, thread_id, label, enabled, once, match_mode, matchers_json,
                    delivery_mode, context_mode, prompt, callback_id, callback_secret,
                    next_fire_at, last_triggered_at, trigger_count, last_error,
                    created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    thread_id = excluded.thread_id,
                    label = excluded.label,
                    enabled = excluded.enabled,
                    once = excluded.once,
                    match_mode = excluded.match_mode,
                    matchers_json = excluded.matchers_json,
                    delivery_mode = excluded.delivery_mode,
                    context_mode = excluded.context_mode,
                    prompt = excluded.prompt,
                    callback_id = excluded.callback_id,
                    callback_secret = excluded.callback_secret,
                    next_fire_at = excluded.next_fire_at,
                    last_triggered_at = excluded.last_triggered_at,
                    trigger_count = excluded.trigger_count,
                    last_error = excluded.last_error,
                    updated_at = excluded.updated_at`,
            )
            .run(
                record.id,
                record.threadId,
                record.label,
                record.enabled ? 1 : 0,
                record.once ? 1 : 0,
                record.match,
                JSON.stringify(record.matchers),
                record.deliveryMode,
                record.contextMode,
                record.prompt ?? null,
                record.callbackId ?? null,
                record.callbackSecret ?? null,
                record.nextFireAt ?? null,
                record.lastTriggeredAt ?? null,
                record.triggerCount,
                record.lastError ?? null,
                record.createdAt,
                record.updatedAt,
            );
        return record;
    }

    deleteTrigger(id: string): boolean {
        const result = this.#db.prepare("DELETE FROM triggers WHERE id = ?").run(id);
        return asNumber(result.changes) > 0;
    }

    /**
     * Atomically marks a trigger as fired, increments `trigger_count`, updates `next_fire_at`,
     * and atomically disables `once=1` triggers so concurrent events can never double-fire them.
     */
    markTriggerFired(
        id: string,
        opts: {
            readonly triggeredAt: string;
            readonly nextFireAt?: string | null;
            readonly disableOnce?: boolean;
            readonly forceWhenDisabled?: boolean;
        },
    ): TriggerRecord | undefined {
        const now = opts.triggeredAt;
        const result = opts.forceWhenDisabled
            ? this.#db
                  .prepare(
                      `UPDATE triggers
                       SET enabled = CASE WHEN once = 1 AND ? = 1 THEN 0 ELSE enabled END,
                           last_triggered_at = ?,
                           next_fire_at = ?,
                           trigger_count = trigger_count + 1,
                           last_error = NULL,
                           updated_at = ?
                       WHERE id = ?`,
                  )
                  .run(opts.disableOnce === false ? 0 : 1, now, opts.nextFireAt ?? null, now, id)
            : this.#db
                  .prepare(
                      `UPDATE triggers
                       SET enabled = CASE WHEN once = 1 AND ? = 1 THEN 0 ELSE enabled END,
                           last_triggered_at = ?,
                           next_fire_at = ?,
                           trigger_count = trigger_count + 1,
                           last_error = NULL,
                           updated_at = ?
                       WHERE id = ? AND enabled = 1`,
                  )
                  .run(opts.disableOnce === false ? 0 : 1, now, opts.nextFireAt ?? null, now, id);
        if (asNumber(result.changes) === 0) {
            return undefined;
        }
        return this.getTrigger(id);
    }

    updateTriggerNextFireAt(id: string, nextFireAt: string | null): TriggerRecord | undefined {
        const now = new Date().toISOString();
        const result = this.#db
            .prepare("UPDATE triggers SET next_fire_at = ?, updated_at = ? WHERE id = ?")
            .run(nextFireAt, now, id);
        return asNumber(result.changes) > 0 ? this.getTrigger(id) : undefined;
    }

    updateTriggerError(id: string, lastError: string | null): TriggerRecord | undefined {
        const now = new Date().toISOString();
        const result = this.#db
            .prepare("UPDATE triggers SET last_error = ?, updated_at = ? WHERE id = ?")
            .run(lastError, now, id);
        return asNumber(result.changes) > 0 ? this.getTrigger(id) : undefined;
    }

    // ---- Session Channel Bindings ----

    listChannelBindings(filter?: {
        threadId?: string;
        channelId?: string;
    }): SessionChannelBinding[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        if (filter?.threadId !== undefined) {
            clauses.push("thread_id = ?");
            params.push(filter.threadId);
        }
        if (filter?.channelId !== undefined) {
            clauses.push("channel_id = ?");
            params.push(filter.channelId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
            .prepare(`SELECT * FROM channel_bindings ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as DbRow[];
        return rows.map((row) => this.#rowToChannelBinding(row));
    }

    getChannelBinding(id: string): SessionChannelBinding | undefined {
        const row = this.#db.prepare("SELECT * FROM channel_bindings WHERE id = ?").get(id) as
            DbRow | undefined;
        return row ? this.#rowToChannelBinding(row) : undefined;
    }

    upsertChannelBinding(record: SessionChannelBinding): SessionChannelBinding {
        this.#db
            .prepare(
                `INSERT INTO channel_bindings (
                    id, thread_id, channel_id, label, target_chat_id, allowed_chat_ids_json,
                    inbound_enabled, outbound_enabled, reply_mode, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    thread_id = excluded.thread_id,
                    channel_id = excluded.channel_id,
                    label = excluded.label,
                    target_chat_id = excluded.target_chat_id,
                    allowed_chat_ids_json = excluded.allowed_chat_ids_json,
                    inbound_enabled = excluded.inbound_enabled,
                    outbound_enabled = excluded.outbound_enabled,
                    reply_mode = excluded.reply_mode,
                    updated_at = excluded.updated_at`,
            )
            .run(
                record.id,
                record.threadId,
                record.channelId,
                record.label ?? null,
                record.targetChatId ?? null,
                record.allowedChatIds !== undefined ? JSON.stringify(record.allowedChatIds) : null,
                record.inboundEnabled ? 1 : 0,
                record.outboundEnabled ? 1 : 0,
                record.replyMode,
                record.createdAt,
                record.updatedAt,
            );
        return record;
    }

    deleteChannelBinding(id: string): boolean {
        const result = this.#db.prepare("DELETE FROM channel_bindings WHERE id = ?").run(id);
        return asNumber(result.changes) > 0;
    }

    deleteChannelBindingsByChannel(channelId: string): number {
        const result = this.#db
            .prepare("DELETE FROM channel_bindings WHERE channel_id = ?")
            .run(channelId);
        return asNumber(result.changes);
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

    // ---- Crash / Restart Recovery ----

    recoverInterruptedRuns(): { recoveredTurns: number; recoveredThreads: number } {
        const placeholders = ACTIVE_RUN_STATES.map(() => "?").join(", ");
        const orphanTurns = this.#db
            .prepare(`SELECT * FROM turns WHERE state IN (${placeholders})`)
            .all(...ACTIVE_RUN_STATES) as DbRow[];

        const orphanQueued = this.#db
            .prepare("SELECT * FROM queued_turns ORDER BY rowid ASC")
            .all() as DbRow[];

        const orphanApprovals = this.#db
            .prepare("SELECT * FROM approvals WHERE status = 'pending'")
            .all() as DbRow[];

        const orphanQuestions = this.#db
            .prepare("SELECT * FROM questions WHERE status = 'pending'")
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

        for (const row of orphanQuestions) {
            const question = this.#rowToQuestion(row);
            const cancelled: UserQuestionRecord = {
                ...question,
                status: "cancelled",
                resolvedAt: now,
            };
            const thread = this.getThread(question.threadId);
            this.appendEvent(
                { type: "question.resolved", question: cancelled },
                {
                    projectId: thread?.projectId,
                    sid: thread?.sid,
                    threadId: question.threadId,
                },
            );
        }

        for (const row of orphanQueued) {
            const qTurn = this.#rowToQueuedTurn(row);
            const thread = this.getThread(qTurn.threadId);
            this.appendEvent(
                {
                    type: "turn.dequeued",
                    threadId: qTurn.threadId,
                    turnId: qTurn.id,
                    reason: "cancelled",
                },
                {
                    projectId: thread?.projectId,
                    sid: thread?.sid,
                    threadId: qTurn.threadId,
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

        const candidateItems = this.#db
            .prepare(
                `SELECT payload_json FROM items
                 WHERE kind IN ('assistant_message', 'thinking', 'tool_call')
                   AND (payload_json LIKE '%"streaming":true%' OR payload_json LIKE '%"status":"running"%')`,
            )
            .all() as DbRow[];

        for (const row of candidateItems) {
            const item = parseJson<StepItem>(row.payload_json);
            const thread = this.getThread(item.threadId);
            if (
                (item.kind === "assistant_message" || item.kind === "thinking") &&
                item.streaming === true
            ) {
                touchedThreadIds.add(item.threadId);
                this.appendEvent(
                    {
                        type: "item.delta",
                        threadId: item.threadId,
                        turnId: item.turnId ?? thread?.lastTurnId ?? "recovery",
                        itemId: item.id,
                        field: "text",
                        streaming: false,
                    },
                    {
                        projectId: thread?.projectId,
                        sid: thread?.sid,
                        threadId: item.threadId,
                    },
                );
            } else if (item.kind === "tool_call" && item.status === "running") {
                touchedThreadIds.add(item.threadId);
                this.appendEvent(
                    {
                        type: "item.delta",
                        threadId: item.threadId,
                        turnId: item.turnId ?? thread?.lastTurnId ?? "recovery",
                        itemId: item.id,
                        field: "output",
                        status: "cancelled",
                        error: "Daemon restarted while tool was running",
                    },
                    {
                        projectId: thread?.projectId,
                        sid: thread?.sid,
                        threadId: item.threadId,
                    },
                );
            }
        }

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

    #ensureColumn(table: string, column: string, definition: string): void {
        const rows = this.#db.prepare(`PRAGMA table_info(${table})`).all() as DbRow[];
        if (rows.some((row) => asString(row.name) === column)) {
            return;
        }
        this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }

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
            CREATE INDEX IF NOT EXISTS idx_events_thread_type_seq ON events(thread_id, event_type, seq);

            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                target_json TEXT NOT NULL,
                default_driver_instance_id TEXT,
                git_worktree_default INTEGER,
                instructions TEXT,
                is_scratch INTEGER NOT NULL DEFAULT 0,
                default_model TEXT,
                default_execution_mode TEXT,
                default_approval_profile TEXT,
                default_reasoning_effort TEXT,
                allowed_instances_json TEXT,
                attached_environments_json TEXT,
                worktree_base_ref TEXT,
                approval_rules_json TEXT,
                scripts_json TEXT,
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
                pinned INTEGER NOT NULL DEFAULT 0,
                unread INTEGER NOT NULL DEFAULT 0,
                reasoning_effort TEXT,
                approval_profile TEXT,
                capability_boundary_json TEXT,
                context_window INTEGER,
                total_tokens INTEGER,
                latest_input_tokens INTEGER,
                latest_cached_tokens INTEGER,
                latest_output_tokens INTEGER,
                available_commands_json TEXT,
                compaction_summary TEXT,
                compacted_up_to_seq INTEGER,
                is_bot INTEGER NOT NULL DEFAULT 0,
                bot_persona_json TEXT,
                plan_steps_json TEXT,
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
                reasoning_effort TEXT,
                approval_profile TEXT,
                checkpoint_ref TEXT,
                error TEXT,
                token_usage_json TEXT,
                started_at TEXT NOT NULL,
                finished_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_turns_thread ON turns(thread_id, started_at);

            CREATE TABLE IF NOT EXISTS queued_turns (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                state TEXT NOT NULL,
                input_text TEXT NOT NULL,
                mode TEXT NOT NULL,
                reasoning_effort TEXT,
                approval_profile TEXT,
                started_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_queued_turns_thread ON queued_turns(thread_id, started_at);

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
                suggested_rule_json TEXT,
                status TEXT NOT NULL,
                decision TEXT,
                reason TEXT,
                created_at TEXT NOT NULL,
                resolved_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
            CREATE INDEX IF NOT EXISTS idx_approvals_thread ON approvals(thread_id, status);

            CREATE TABLE IF NOT EXISTS questions (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                turn_id TEXT NOT NULL,
                source TEXT NOT NULL,
                prompt TEXT NOT NULL,
                header TEXT,
                options_json TEXT,
                multi_select INTEGER,
                allow_free_text INTEGER,
                status TEXT NOT NULL,
                selected_option_ids_json TEXT,
                answer TEXT,
                created_at TEXT NOT NULL,
                resolved_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status);
            CREATE INDEX IF NOT EXISTS idx_questions_thread ON questions(thread_id, status);

            CREATE TABLE IF NOT EXISTS permission_rules (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL,
                project_id TEXT,
                thread_id TEXT,
                tool_name TEXT NOT NULL,
                pattern TEXT,
                action TEXT NOT NULL,
                label TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_permission_rules_scope ON permission_rules(scope, project_id, thread_id);

            CREATE TABLE IF NOT EXISTS favorite_models (
                driver_instance_id TEXT NOT NULL,
                model TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (driver_instance_id, model)
            );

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

            CREATE TABLE IF NOT EXISTS global_settings (
                id TEXT PRIMARY KEY,
                settings_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS bots (
                id TEXT PRIMARY KEY,
                config_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS triggers (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                label TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                once INTEGER NOT NULL DEFAULT 0,
                match_mode TEXT NOT NULL DEFAULT 'any',
                matchers_json TEXT NOT NULL,
                delivery_mode TEXT NOT NULL DEFAULT 'followUp',
                context_mode TEXT NOT NULL DEFAULT 'shared',
                prompt TEXT,
                callback_id TEXT,
                callback_secret TEXT,
                next_fire_at TEXT,
                last_triggered_at TEXT,
                trigger_count INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_triggers_thread ON triggers(thread_id);
            CREATE INDEX IF NOT EXISTS idx_triggers_callback ON triggers(callback_id);
            CREATE INDEX IF NOT EXISTS idx_triggers_enabled ON triggers(enabled, next_fire_at);

            CREATE TABLE IF NOT EXISTS channel_bindings (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                label TEXT,
                target_chat_id TEXT,
                allowed_chat_ids_json TEXT,
                inbound_enabled INTEGER NOT NULL DEFAULT 1,
                outbound_enabled INTEGER NOT NULL DEFAULT 1,
                reply_mode TEXT NOT NULL DEFAULT 'fallback',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_channel_bindings_thread ON channel_bindings(thread_id);
            CREATE INDEX IF NOT EXISTS idx_channel_bindings_channel ON channel_bindings(channel_id);
        `);

        // Additive migrations for databases created by earlier versions
        this.#ensureColumn("projects", "is_scratch", "INTEGER NOT NULL DEFAULT 0");
        this.#ensureColumn("projects", "default_model", "TEXT");
        this.#ensureColumn("projects", "default_execution_mode", "TEXT");
        this.#ensureColumn("projects", "default_approval_profile", "TEXT");
        this.#ensureColumn("projects", "default_reasoning_effort", "TEXT");
        this.#ensureColumn("projects", "allowed_instances_json", "TEXT");
        this.#ensureColumn("projects", "attached_environments_json", "TEXT");
        this.#ensureColumn("projects", "worktree_base_ref", "TEXT");
        this.#ensureColumn("projects", "approval_rules_json", "TEXT");
        this.#ensureColumn("projects", "scripts_json", "TEXT");

        this.#ensureColumn("threads", "pinned", "INTEGER NOT NULL DEFAULT 0");
        this.#ensureColumn("threads", "unread", "INTEGER NOT NULL DEFAULT 0");
        this.#ensureColumn("threads", "reasoning_effort", "TEXT");
        this.#ensureColumn("threads", "approval_profile", "TEXT");
        this.#ensureColumn("threads", "capability_boundary_json", "TEXT");
        this.#ensureColumn("threads", "context_window", "INTEGER");
        this.#ensureColumn("threads", "total_tokens", "INTEGER");
        this.#ensureColumn("threads", "latest_input_tokens", "INTEGER");
        this.#ensureColumn("threads", "latest_cached_tokens", "INTEGER");
        this.#ensureColumn("threads", "latest_output_tokens", "INTEGER");
        this.#ensureColumn("threads", "available_commands_json", "TEXT");
        this.#ensureColumn("threads", "compaction_summary", "TEXT");
        this.#ensureColumn("threads", "compacted_up_to_seq", "INTEGER");
        this.#ensureColumn("threads", "is_bot", "INTEGER NOT NULL DEFAULT 0");
        this.#ensureColumn("threads", "bot_persona_json", "TEXT");
        this.#ensureColumn("threads", "plan_steps_json", "TEXT");

        this.#ensureColumn("turns", "reasoning_effort", "TEXT");
        this.#ensureColumn("turns", "approval_profile", "TEXT");

        this.#ensureColumn("approvals", "suggested_rule_json", "TEXT");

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

    #getDeletedBuiltinDrivers(): Set<string> {
        const row = this.#db
            .prepare("SELECT value FROM meta WHERE key = 'deleted_builtin_drivers'")
            .get() as DbRow | undefined;
        if (!row || typeof row.value !== "string") {
            return new Set();
        }
        try {
            const parsed = JSON.parse(row.value) as unknown;
            if (Array.isArray(parsed)) {
                return new Set(parsed.filter((item): item is string => typeof item === "string"));
            }
        } catch {
            // ignore corrupt meta
        }
        return new Set();
    }

    #saveDeletedBuiltinDrivers(deleted: ReadonlySet<string>): void {
        this.#db
            .prepare(
                `INSERT INTO meta (key, value) VALUES ('deleted_builtin_drivers', ?)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            )
            .run(JSON.stringify([...deleted]));
    }

    #seedDefaultDrivers(env: Readonly<Record<string, string | undefined>>): void {
        const defaults = buildDefaultDriverConfigs(env);
        const existingIds = new Set(
            (this.#db.prepare("SELECT id FROM drivers").all() as DbRow[]).map((row) =>
                asString(row.id),
            ),
        );
        const deletedBuiltins = this.#getDeletedBuiltinDrivers();
        const now = new Date().toISOString();

        for (const config of defaults) {
            if (deletedBuiltins.has(config.id)) {
                continue;
            }
            if (existingIds.has(config.id)) {
                if (config.id === "native-default" && config.apiProtocol !== "mock") {
                    const stored = this.getDriverConfig("native-default");
                    if (
                        stored !== undefined &&
                        stored.apiProtocol === "mock" &&
                        !stored.apiBaseUrl &&
                        (stored.model === "native-mock" || !stored.model) &&
                        stored.name === "Native Agent (Default)"
                    ) {
                        this.#db
                            .prepare(
                                "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                            )
                            .run(JSON.stringify(config), now, config.id);
                    }
                }
                continue;
            }
            this.#db
                .prepare(
                    `INSERT INTO drivers (id, config_json, updated_at) VALUES (?, ?, ?)
                     ON CONFLICT(id) DO NOTHING`,
                )
                .run(config.id, JSON.stringify(config), now);
        }
    }

    #migrateBuiltinDriverGlobalDefaults(): void {
        const marker = this.#db
            .prepare("SELECT value FROM meta WHERE key = ?")
            .get(MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1) as DbRow | undefined;
        if (marker) {
            return;
        }

        const now = new Date().toISOString();
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            for (const driverId of BUILTIN_DRIVER_IDS) {
                const stored = this.getDriverConfig(driverId);
                if (!stored) continue;
                const stripApproval = stored.defaultApprovalProfile === "workspace-auto";
                const stripExecMode = stored.defaultExecutionMode === "local-hybrid";
                if (!stripApproval && !stripExecMode) {
                    continue;
                }
                const {
                    defaultApprovalProfile: _prevApproval,
                    defaultExecutionMode: _prevExecMode,
                    ...rest
                } = stored;
                const updated: DriverInstanceConfig = {
                    ...rest,
                    ...(!stripApproval && stored.defaultApprovalProfile !== undefined
                        ? { defaultApprovalProfile: stored.defaultApprovalProfile }
                        : {}),
                    ...(!stripExecMode && stored.defaultExecutionMode !== undefined
                        ? { defaultExecutionMode: stored.defaultExecutionMode }
                        : {}),
                };
                this.#db
                    .prepare("UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?")
                    .run(JSON.stringify(updated), now, driverId);
            }
            this.#db
                .prepare(
                    `INSERT INTO meta (key, value) VALUES (?, '1')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                )
                .run(MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1);
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Ignore rollback failure when transaction already aborted.
            }
            throw error;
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
            case "thread.deleted":
            case "thread.rolled_back":
            case "thread.commands_updated":
            case "thread.usage_updated":
            case "thread.plan_updated":
                threadId ??= event.threadId;
                break;
            case "triggers.updated":
            case "channel_bindings.updated":
                threadId ??= event.threadId;
                break;
            case "turn.started":
            case "turn.queued":
            case "turn.completed":
                threadId ??= event.turn.threadId;
                break;
            case "turn.dequeued":
            case "turn.state_changed":
            case "item.delta":
            case "checkpoint.recorded":
            case "diff.updated":
            case "diff.comment_resolved":
            case "diff.comment_updated":
            case "diff.comment_deleted":
                threadId ??= event.threadId;
                break;
            case "item.appended":
                threadId ??= event.item.threadId;
                break;
            case "approval.requested":
            case "approval.resolved":
                threadId ??= event.approval.threadId;
                break;
            case "question.requested":
            case "question.resolved":
                threadId ??= event.question.threadId;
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
            case "permissions.updated":
                projectId ??= event.projectId;
                sid ??= event.sid;
                threadId ??= event.threadId;
                break;
            case "memory.deleted":
            case "drivers.updated":
            case "schedules.updated":
            case "favorites.updated":
            case "instances.updated":
            case "settings.updated":
            case "bots.updated":
                break;
        }
        return { projectId, sid, threadId };
    }

    #applyRollbackDeletion(
        threadId: string,
        targetTurnId: string,
        removedTurnIds: readonly string[],
        removedItemIds: readonly string[],
        timestamp: string,
    ): void {
        for (const dropItemId of removedItemIds) {
            this.#db
                .prepare("DELETE FROM items WHERE thread_id = ? AND id = ?")
                .run(threadId, dropItemId);
        }
        for (const dropTurnId of removedTurnIds) {
            this.#db
                .prepare("DELETE FROM items WHERE thread_id = ? AND turn_id = ?")
                .run(threadId, dropTurnId);
            this.#db
                .prepare("DELETE FROM turns WHERE thread_id = ? AND id = ?")
                .run(threadId, dropTurnId);
            this.#db
                .prepare("DELETE FROM queued_turns WHERE thread_id = ? AND id = ?")
                .run(threadId, dropTurnId);
        }
        this.#db
            .prepare(
                "UPDATE threads SET last_turn_id = ?, run_state = 'idle', updated_at = ? WHERE id = ?",
            )
            .run(targetTurnId.length > 0 ? targetTurnId : null, timestamp, threadId);
    }

    #deleteThreadCascade(threadId: string): void {
        if (this.#ftsAvailable) {
            const memRows = this.#db
                .prepare("SELECT id FROM memories WHERE thread_id = ?")
                .all(threadId) as DbRow[];
            for (const row of memRows) {
                this.#db
                    .prepare("DELETE FROM memories_fts WHERE memory_id = ?")
                    .run(asString(row.id));
            }
        }
        this.#db.prepare("DELETE FROM items WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM turns WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM queued_turns WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM approvals WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM questions WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM diff_comments WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM permission_rules WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM memories WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM triggers WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM channel_bindings WHERE thread_id = ?").run(threadId);
        this.#db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
    }

    #applyProjection(event: HarnessEvent, envelope: StoredEventEnvelope): void {
        switch (event.type) {
            case "project.upserted": {
                const p = event.project;
                this.#db
                    .prepare(
                        `INSERT INTO projects (
                            id, name, target_json, default_driver_instance_id,
                            git_worktree_default, instructions, is_scratch,
                            default_model, default_execution_mode, default_approval_profile,
                            default_reasoning_effort, allowed_instances_json,
                            attached_environments_json, worktree_base_ref,
                            approval_rules_json, scripts_json,
                            created_at, updated_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            name = excluded.name,
                            target_json = excluded.target_json,
                            default_driver_instance_id = excluded.default_driver_instance_id,
                            git_worktree_default = excluded.git_worktree_default,
                            instructions = excluded.instructions,
                            is_scratch = excluded.is_scratch,
                            default_model = excluded.default_model,
                            default_execution_mode = excluded.default_execution_mode,
                            default_approval_profile = excluded.default_approval_profile,
                            default_reasoning_effort = excluded.default_reasoning_effort,
                            allowed_instances_json = excluded.allowed_instances_json,
                            attached_environments_json = excluded.attached_environments_json,
                            worktree_base_ref = excluded.worktree_base_ref,
                            approval_rules_json = excluded.approval_rules_json,
                            scripts_json = excluded.scripts_json,
                            updated_at = excluded.updated_at`,
                    )
                    .run(
                        p.id,
                        p.name,
                        JSON.stringify(p.target),
                        p.defaultDriverInstanceId ?? null,
                        p.gitWorktreeDefault === undefined ? null : p.gitWorktreeDefault ? 1 : 0,
                        p.instructions ?? null,
                        p.isScratch ? 1 : 0,
                        p.defaultModel ?? null,
                        p.defaultExecutionMode ?? null,
                        p.defaultApprovalProfile ?? null,
                        p.defaultReasoningEffort ?? null,
                        p.allowedInstances !== undefined
                            ? JSON.stringify(p.allowedInstances)
                            : null,
                        p.attachedEnvironments !== undefined
                            ? JSON.stringify(p.attachedEnvironments)
                            : null,
                        p.worktreeBaseRef ?? null,
                        p.approvalRules !== undefined ? JSON.stringify(p.approvalRules) : null,
                        p.scripts !== undefined ? JSON.stringify(p.scripts) : null,
                        p.createdAt,
                        p.updatedAt,
                    );
                return;
            }

            case "project.deleted": {
                const threadRows = this.#db
                    .prepare("SELECT id FROM threads WHERE project_id = ?")
                    .all(event.projectId) as DbRow[];
                for (const row of threadRows) {
                    this.#deleteThreadCascade(asString(row.id));
                }

                const sessionRows = this.#db
                    .prepare("SELECT sid FROM sessions WHERE project_id = ?")
                    .all(event.projectId) as DbRow[];
                for (const row of sessionRows) {
                    this.#db
                        .prepare("DELETE FROM board_posts WHERE sid = ?")
                        .run(asString(row.sid));
                }
                this.#db.prepare("DELETE FROM sessions WHERE project_id = ?").run(event.projectId);

                if (this.#ftsAvailable) {
                    const memRows = this.#db
                        .prepare("SELECT id FROM memories WHERE project_id = ?")
                        .all(event.projectId) as DbRow[];
                    for (const row of memRows) {
                        this.#db
                            .prepare("DELETE FROM memories_fts WHERE memory_id = ?")
                            .run(asString(row.id));
                    }
                }
                this.#db.prepare("DELETE FROM memories WHERE project_id = ?").run(event.projectId);
                this.#db
                    .prepare("DELETE FROM permission_rules WHERE project_id = ?")
                    .run(event.projectId);
                this.#db.prepare("DELETE FROM schedules WHERE project_id = ?").run(event.projectId);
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
                            last_turn_id, pending_approval_count, last_activity,
                            pinned, unread, reasoning_effort, approval_profile,
                            capability_boundary_json, context_window, total_tokens,
                            latest_input_tokens, latest_cached_tokens, latest_output_tokens,
                            compaction_summary, compacted_up_to_seq,
                            is_bot, bot_persona_json, plan_steps_json,
                            created_at, updated_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            project_id = excluded.project_id,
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
                            pinned = excluded.pinned,
                            unread = excluded.unread,
                            reasoning_effort = excluded.reasoning_effort,
                            approval_profile = excluded.approval_profile,
                            capability_boundary_json = excluded.capability_boundary_json,
                            context_window = excluded.context_window,
                            total_tokens = excluded.total_tokens,
                            latest_input_tokens = excluded.latest_input_tokens,
                            latest_cached_tokens = excluded.latest_cached_tokens,
                            latest_output_tokens = excluded.latest_output_tokens,
                            compaction_summary = excluded.compaction_summary,
                            compacted_up_to_seq = excluded.compacted_up_to_seq,
                            is_bot = excluded.is_bot,
                            bot_persona_json = excluded.bot_persona_json,
                            plan_steps_json = COALESCE(excluded.plan_steps_json, threads.plan_steps_json),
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
                        t.pinned ? 1 : 0,
                        t.unread ? 1 : 0,
                        t.reasoningEffort ?? null,
                        t.approvalProfile ?? null,
                        t.capabilityBoundary !== undefined
                            ? JSON.stringify(t.capabilityBoundary)
                            : null,
                        t.contextWindow ?? null,
                        t.totalTokens ?? null,
                        t.latestInputTokens ?? null,
                        t.latestCachedTokens ?? null,
                        t.latestOutputTokens ?? null,
                        t.compactionSummary ?? null,
                        t.compactedUpToSeq ?? null,
                        t.isBot ? 1 : 0,
                        t.botPersona !== undefined ? JSON.stringify(t.botPersona) : null,
                        t.planSteps !== undefined ? JSON.stringify(t.planSteps) : null,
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
                this.#db
                    .prepare("DELETE FROM queued_turns WHERE thread_id = ?")
                    .run(event.threadId);
                return;
            }

            case "thread.deleted": {
                this.#deleteThreadCascade(event.threadId);
                return;
            }

            case "thread.rolled_back": {
                this.#applyRollbackDeletion(
                    event.threadId,
                    event.targetTurnId,
                    event.removedTurnIds,
                    event.removedItemIds,
                    envelope.timestamp,
                );
                return;
            }

            case "turn.queued": {
                // Deliberately does NOT overwrite threads.run_state or threads.last_turn_id (B-4)
                const turn = event.turn;
                this.#db
                    .prepare(
                        `INSERT INTO queued_turns (
                            id, thread_id, state, input_text, mode,
                            reasoning_effort, approval_profile, started_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            state = excluded.state,
                            input_text = excluded.input_text,
                            mode = excluded.mode,
                            reasoning_effort = excluded.reasoning_effort,
                            approval_profile = excluded.approval_profile`,
                    )
                    .run(
                        turn.id,
                        turn.threadId,
                        turn.state,
                        turn.inputText,
                        turn.mode,
                        turn.reasoningEffort ?? null,
                        turn.approvalProfile ?? null,
                        turn.startedAt,
                    );
                return;
            }

            case "turn.dequeued": {
                if (event.reason === "edited" && event.newInputText !== undefined) {
                    this.#db
                        .prepare(
                            "UPDATE queued_turns SET input_text = ? WHERE id = ? AND thread_id = ?",
                        )
                        .run(event.newInputText, event.turnId, event.threadId);
                } else {
                    this.#db
                        .prepare("DELETE FROM queued_turns WHERE id = ? AND thread_id = ?")
                        .run(event.turnId, event.threadId);
                }
                return;
            }

            case "turn.started": {
                const turn = event.turn;
                this.#db
                    .prepare("DELETE FROM queued_turns WHERE id = ? AND thread_id = ?")
                    .run(turn.id, turn.threadId);
                this.#db
                    .prepare(
                        `INSERT INTO turns (
                            id, thread_id, state, input_text, mode,
                            reasoning_effort, approval_profile,
                            checkpoint_ref, error, token_usage_json, started_at, finished_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            state = excluded.state,
                            reasoning_effort = excluded.reasoning_effort,
                            approval_profile = excluded.approval_profile,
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
                        turn.reasoningEffort ?? null,
                        turn.approvalProfile ?? null,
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
                const threadForUsage = this.getThread(turn.threadId);
                const driverCfgForUsage =
                    threadForUsage?.driverKind === "native"
                        ? this.getDriverConfig(threadForUsage.driverInstanceId)
                        : undefined;
                const cachedTokensSeparate =
                    threadForUsage?.driverKind === "claude" ||
                    (threadForUsage?.driverKind === "native" &&
                        driverCfgForUsage?.apiProtocol === "anthropic-messages");
                const turnTokenDelta = turn.tokenUsage
                    ? turn.tokenUsage.inputTokens +
                      turn.tokenUsage.outputTokens +
                      (cachedTokensSeparate ? (turn.tokenUsage.cachedTokens ?? 0) : 0)
                    : 0;
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET run_state = ?,
                             last_turn_id = ?,
                             last_activity = ?,
                             total_tokens = CASE
                                 WHEN ? > 0 THEN COALESCE(total_tokens, 0) + ?
                                 ELSE total_tokens
                             END,
                             latest_input_tokens = COALESCE(?, latest_input_tokens),
                             latest_cached_tokens = COALESCE(?, latest_cached_tokens),
                             latest_output_tokens = COALESCE(?, latest_output_tokens),
                             updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        turn.state,
                        turn.id,
                        turn.finishedAt ?? envelope.timestamp,
                        turnTokenDelta,
                        turnTokenDelta,
                        turn.tokenUsage?.inputTokens ?? null,
                        turn.tokenUsage?.cachedTokens ?? null,
                        turn.tokenUsage?.outputTokens ?? null,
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
                            summary, input_json, suggested_rule_json, status, decision, reason,
                            created_at, resolved_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                        a.suggestedRule !== undefined ? JSON.stringify(a.suggestedRule) : null,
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

            case "question.requested": {
                const q = event.question;
                this.#db
                    .prepare(
                        `INSERT INTO questions (
                            id, thread_id, turn_id, source, prompt, header,
                            options_json, multi_select, allow_free_text,
                            status, selected_option_ids_json, answer, created_at, resolved_at
                         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT(id) DO UPDATE SET
                            status = excluded.status,
                            selected_option_ids_json = excluded.selected_option_ids_json,
                            answer = excluded.answer,
                            resolved_at = excluded.resolved_at`,
                    )
                    .run(
                        q.id,
                        q.threadId,
                        q.turnId,
                        q.source,
                        q.prompt,
                        q.header ?? null,
                        q.options !== undefined ? JSON.stringify(q.options) : null,
                        q.multiSelect !== undefined ? (q.multiSelect ? 1 : 0) : null,
                        q.allowFreeText !== undefined ? (q.allowFreeText ? 1 : 0) : null,
                        q.status,
                        q.selectedOptionIds !== undefined
                            ? JSON.stringify(q.selectedOptionIds)
                            : null,
                        q.answer ?? null,
                        q.createdAt,
                        q.resolvedAt ?? null,
                    );
                return;
            }

            case "question.resolved": {
                const q = event.question;
                this.#db
                    .prepare(
                        `UPDATE questions
                         SET status = ?, selected_option_ids_json = ?, answer = ?, resolved_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        q.status,
                        q.selectedOptionIds !== undefined
                            ? JSON.stringify(q.selectedOptionIds)
                            : null,
                        q.answer ?? null,
                        q.resolvedAt ?? envelope.timestamp,
                        q.id,
                    );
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

            case "diff.comment_resolved": {
                this.#db
                    .prepare("UPDATE diff_comments SET resolved = ? WHERE id = ? AND thread_id = ?")
                    .run(event.resolved ? 1 : 0, event.commentId, event.threadId);
                return;
            }

            case "diff.comment_updated": {
                this.#db
                    .prepare("UPDATE diff_comments SET body = ? WHERE id = ? AND thread_id = ?")
                    .run(event.body, event.commentId, event.threadId);
                return;
            }

            case "diff.comment_deleted": {
                this.#db
                    .prepare("DELETE FROM diff_comments WHERE id = ? AND thread_id = ?")
                    .run(event.commentId, event.threadId);
                return;
            }

            case "permissions.updated": {
                if (
                    event.threadId !== undefined &&
                    (event.approvalProfile !== undefined || event.boundary !== undefined)
                ) {
                    const current = this.getThread(event.threadId);
                    if (current) {
                        this.#db
                            .prepare(
                                `UPDATE threads
                                 SET approval_profile = COALESCE(?, approval_profile),
                                     capability_boundary_json = COALESCE(?, capability_boundary_json),
                                     updated_at = ?
                                 WHERE id = ?`,
                            )
                            .run(
                                event.approvalProfile ?? null,
                                event.boundary !== undefined
                                    ? JSON.stringify(event.boundary)
                                    : null,
                                envelope.timestamp,
                                event.threadId,
                            );
                    }
                }
                return;
            }

            case "thread.commands_updated": {
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET available_commands_json = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(JSON.stringify(event.commands), envelope.timestamp, event.threadId);
                return;
            }

            case "thread.usage_updated": {
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET context_window = COALESCE(?, context_window),
                             total_tokens = COALESCE(?, total_tokens),
                             latest_input_tokens = COALESCE(?, latest_input_tokens),
                             latest_cached_tokens = COALESCE(?, latest_cached_tokens),
                             latest_output_tokens = COALESCE(?, latest_output_tokens),
                             updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        event.contextWindow ?? null,
                        event.totalTokens ?? null,
                        event.latestInputTokens ?? null,
                        event.latestCachedTokens ?? null,
                        event.latestOutputTokens ?? null,
                        envelope.timestamp,
                        event.threadId,
                    );
                return;
            }

            case "thread.plan_updated": {
                this.#db
                    .prepare(
                        `UPDATE threads
                         SET plan_steps_json = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(JSON.stringify(event.steps), envelope.timestamp, event.threadId);
                return;
            }

            case "diff.updated":
            case "drivers.updated":
            case "schedules.updated":
            case "favorites.updated":
            case "instances.updated":
            case "settings.updated":
            case "bots.updated":
            case "triggers.updated":
            case "channel_bindings.updated":
                return;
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
        const defaultModel = asOptionalString(row.default_model);
        const defaultExecutionMode = asOptionalString(row.default_execution_mode) as
            ExecutionMode | undefined;
        const defaultApprovalProfile = asOptionalString(row.default_approval_profile) as
            ApprovalProfile | undefined;
        const defaultReasoningEffort = asOptionalString(row.default_reasoning_effort) as
            ReasoningEffort | undefined;
        const allowedInstances = parseOptionalJson<string[]>(row.allowed_instances_json);
        const attachedEnvironments = parseOptionalJson<ProjectAttachedEnvironment[]>(
            row.attached_environments_json,
        );
        const worktreeBaseRef = asOptionalString(row.worktree_base_ref);
        const approvalRules = parseOptionalJson<PermissionRule[]>(row.approval_rules_json);
        const scripts = parseOptionalJson<ProjectScriptRecord[]>(row.scripts_json);

        const isScratch = asNumber(row.is_scratch, 0) !== 0;

        return {
            id: asString(row.id),
            name: asString(row.name),
            target: parseJson<TargetSpec>(row.target_json),
            ...(defaultDriverInstanceId !== undefined ? { defaultDriverInstanceId } : {}),
            ...(gitWorktreeRaw !== null && gitWorktreeRaw !== undefined
                ? { gitWorktreeDefault: asNumber(gitWorktreeRaw) !== 0 }
                : {}),
            ...(instructions !== undefined ? { instructions } : {}),
            ...(isScratch ? { isScratch: true } : {}),
            ...(defaultModel !== undefined ? { defaultModel } : {}),
            ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
            ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
            ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
            ...(allowedInstances !== undefined ? { allowedInstances } : {}),
            ...(attachedEnvironments !== undefined ? { attachedEnvironments } : {}),
            ...(worktreeBaseRef !== undefined ? { worktreeBaseRef } : {}),
            ...(approvalRules !== undefined ? { approvalRules } : {}),
            ...(scripts !== undefined ? { scripts } : {}),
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
        const pinned = asNumber(row.pinned, 0) !== 0;
        const unread = asNumber(row.unread, 0) !== 0;
        const reasoningEffort = asOptionalString(row.reasoning_effort) as
            ReasoningEffort | undefined;
        const approvalProfile = asOptionalString(row.approval_profile) as
            ApprovalProfile | undefined;
        const capabilityBoundary = parseOptionalJson<CapabilityBoundary>(
            row.capability_boundary_json,
        );
        const contextWindow = asOptionalNumber(row.context_window);
        const totalTokens = asOptionalNumber(row.total_tokens);
        const latestInputTokens = asOptionalNumber(row.latest_input_tokens);
        const latestCachedTokens = asOptionalNumber(row.latest_cached_tokens);
        const latestOutputTokens = asOptionalNumber(row.latest_output_tokens);
        const compactionSummary = asOptionalString(row.compaction_summary);
        const compactedUpToSeq = asOptionalNumber(row.compacted_up_to_seq);
        const isBot = asNumber(row.is_bot, 0) !== 0;
        const botPersona = parseOptionalJson<BotPersona>(row.bot_persona_json);
        const planSteps = parseOptionalJson<ThreadPlanStep[]>(row.plan_steps_json);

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
            ...(pinned ? { pinned: true } : {}),
            ...(unread ? { unread: true } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(approvalProfile !== undefined ? { approvalProfile } : {}),
            ...(capabilityBoundary !== undefined ? { capabilityBoundary } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(latestInputTokens !== undefined ? { latestInputTokens } : {}),
            ...(latestCachedTokens !== undefined ? { latestCachedTokens } : {}),
            ...(latestOutputTokens !== undefined ? { latestOutputTokens } : {}),
            ...(compactionSummary !== undefined ? { compactionSummary } : {}),
            ...(compactedUpToSeq !== undefined ? { compactedUpToSeq } : {}),
            ...(isBot ? { isBot: true } : {}),
            ...(botPersona !== undefined ? { botPersona } : {}),
            ...(planSteps !== undefined ? { planSteps } : {}),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }

    #rowToTurn(row: DbRow): TurnRecord {
        const reasoningEffort = asOptionalString(row.reasoning_effort) as
            ReasoningEffort | undefined;
        const approvalProfile = asOptionalString(row.approval_profile) as
            ApprovalProfile | undefined;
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
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(approvalProfile !== undefined ? { approvalProfile } : {}),
            ...(checkpointRef !== undefined ? { checkpointRef } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(tokenUsage !== undefined ? { tokenUsage } : {}),
            startedAt: asString(row.started_at),
            ...(finishedAt !== undefined ? { finishedAt } : {}),
        };
    }

    #rowToQueuedTurn(row: DbRow): TurnRecord {
        const reasoningEffort = asOptionalString(row.reasoning_effort) as
            ReasoningEffort | undefined;
        const approvalProfile = asOptionalString(row.approval_profile) as
            ApprovalProfile | undefined;
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            state: asString(row.state) as RunState,
            inputText: asString(row.input_text),
            mode: asString(row.mode) as InteractMode,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(approvalProfile !== undefined ? { approvalProfile } : {}),
            startedAt: asString(row.started_at),
        };
    }

    #rowToApproval(row: DbRow): ApprovalRecord {
        const turnId = asOptionalString(row.turn_id);
        const input = parseOptionalJson<JsonValue>(row.input_json);
        const suggestedRule = parseOptionalJson<SuggestedPermissionRule>(row.suggested_rule_json);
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
            ...(suggestedRule !== undefined ? { suggestedRule } : {}),
            status: asString(row.status) as ApprovalStatus,
            ...(decision !== undefined ? { decision } : {}),
            ...(reason !== undefined ? { reason } : {}),
            createdAt: asString(row.created_at),
            ...(resolvedAt !== undefined ? { resolvedAt } : {}),
        };
    }

    #rowToQuestion(row: DbRow): UserQuestionRecord {
        const header = asOptionalString(row.header);
        const options = parseOptionalJson<UserQuestionOption[]>(row.options_json);
        const multiSelect =
            row.multi_select !== null && row.multi_select !== undefined
                ? asNumber(row.multi_select) !== 0
                : undefined;
        const allowFreeText =
            row.allow_free_text !== null && row.allow_free_text !== undefined
                ? asNumber(row.allow_free_text) !== 0
                : undefined;
        const selectedOptionIds = parseOptionalJson<string[]>(row.selected_option_ids_json);
        const answer = typeof row.answer === "string" ? row.answer : undefined;
        const resolvedAt = asOptionalString(row.resolved_at);
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            turnId: asString(row.turn_id),
            source: asString(row.source) as UserQuestionRecord["source"],
            prompt: asString(row.prompt),
            ...(header !== undefined ? { header } : {}),
            ...(options !== undefined ? { options } : {}),
            ...(multiSelect !== undefined ? { multiSelect } : {}),
            ...(allowFreeText !== undefined ? { allowFreeText } : {}),
            status: asString(row.status) as UserQuestionStatus,
            ...(selectedOptionIds !== undefined ? { selectedOptionIds } : {}),
            ...(answer !== undefined ? { answer } : {}),
            createdAt: asString(row.created_at),
            ...(resolvedAt !== undefined ? { resolvedAt } : {}),
        };
    }

    #rowToPermissionRule(row: DbRow): PermissionRule {
        const projectId = asOptionalString(row.project_id);
        const threadId = asOptionalString(row.thread_id);
        const pattern = asOptionalString(row.pattern);
        const label = asOptionalString(row.label);
        return {
            id: asString(row.id),
            scope: asString(row.scope) as PermissionRuleScope,
            ...(projectId !== undefined ? { projectId } : {}),
            ...(threadId !== undefined ? { threadId } : {}),
            toolName: asString(row.tool_name),
            ...(pattern !== undefined ? { pattern } : {}),
            action: asString(row.action) as "allow" | "deny",
            ...(label !== undefined ? { label } : {}),
            createdAt: asString(row.created_at),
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

    #rowToTrigger(row: DbRow): TriggerRecord {
        const prompt = asOptionalString(row.prompt);
        const callbackId = asOptionalString(row.callback_id);
        const callbackSecret = asOptionalString(row.callback_secret);
        const nextFireAt = asOptionalString(row.next_fire_at);
        const lastTriggeredAt = asOptionalString(row.last_triggered_at);
        const lastError = asOptionalString(row.last_error);
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            label: asString(row.label),
            enabled: asNumber(row.enabled, 1) !== 0,
            once: asNumber(row.once, 0) !== 0,
            match: (asOptionalString(row.match_mode) ?? "any") as EventWaitMatchMode,
            matchers: parseJson<EventMatcher[]>(row.matchers_json),
            deliveryMode: (asOptionalString(row.delivery_mode) ?? "followUp") as InteractMode,
            contextMode: (asOptionalString(row.context_mode) ?? "shared") as TriggerContextMode,
            ...(prompt !== undefined ? { prompt } : {}),
            ...(callbackId !== undefined ? { callbackId } : {}),
            ...(callbackSecret !== undefined ? { callbackSecret } : {}),
            ...(nextFireAt !== undefined ? { nextFireAt } : {}),
            ...(lastTriggeredAt !== undefined ? { lastTriggeredAt } : {}),
            triggerCount: asNumber(row.trigger_count, 0),
            ...(lastError !== undefined ? { lastError } : {}),
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }

    #rowToChannelBinding(row: DbRow): SessionChannelBinding {
        const label = asOptionalString(row.label);
        const targetChatId = asOptionalString(row.target_chat_id);
        const allowedChatIds = parseOptionalJson<string[]>(row.allowed_chat_ids_json);
        return {
            id: asString(row.id),
            threadId: asString(row.thread_id),
            channelId: asString(row.channel_id),
            ...(label !== undefined ? { label } : {}),
            ...(targetChatId !== undefined ? { targetChatId } : {}),
            ...(allowedChatIds !== undefined ? { allowedChatIds } : {}),
            inboundEnabled: asNumber(row.inbound_enabled, 1) !== 0,
            outboundEnabled: asNumber(row.outbound_enabled, 1) !== 0,
            replyMode: (asOptionalString(row.reply_mode) ?? "fallback") as ChannelReplyMode,
            createdAt: asString(row.created_at),
            updatedAt: asString(row.updated_at),
        };
    }
}
