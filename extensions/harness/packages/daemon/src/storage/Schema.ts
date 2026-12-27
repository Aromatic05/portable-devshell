import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { DEFAULT_GLOBAL_SETTINGS, extractUiPlainText } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

export type DbRow = Record<string, unknown>;
type ColKind = "s" | "s?" | "sr?" | "n" | "n?" | "b" | "b1" | "b?" | "bt" | "j" | "j?";
type ParsedField = readonly [string, ColKind, string, string | undefined];

export interface EntitySchema {
    readonly pk: string;
    readonly skip: readonly string[];
    readonly custom?: Readonly<Record<string, string>>;
    readonly fields: readonly ParsedField[];
}

export const ACTIVE_RUN_STATES: readonly C.RunState[] = [
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
];
export const BUILTIN_DRIVER_IDS = new Set([
    "native-default",
    "claude-cli",
    "codex-cli",
    "agy-acp",
    "acp-generic",
]);
export const GLOBAL_SETTINGS_ROW_ID = "default";
export const DEFAULT_THREAD_DETAIL_ITEM_LIMIT = 60;
export const MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1 = "migrated_driver_global_defaults_v1";
export const MAX_TOOL_CALL_OUTPUT_BYTES = 512 * 1024;
const TOOL_OUTPUT_HEAD_BYTES = 64 * 1024;
const TOOL_OUTPUT_TRUNCATION_MARKER =
    "\n... [tool output truncated to stay within 512KB cap] ...\n";

export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
export const num = (v: unknown, fb = 0): number =>
    typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : fb;
export const optNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : undefined;
export const json = <T>(v: unknown): T => JSON.parse(str(v)) as T;
export const optJson = <T>(v: unknown): T | undefined =>
    typeof v === "string" && v.length > 0 ? (JSON.parse(v) as T) : undefined;
export const toJsonCol = (v: unknown): string | null =>
    v !== undefined ? JSON.stringify(v) : null;
export const escapeLike = (v: string): string => v.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
const snake = (k: string): string => k.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);

export const toFtsQuery = (q: string): string =>
    [...q.matchAll(/"([^"]+)"|([^\s"]+)/gu)]
        .flatMap(([, phrase, word]) =>
            phrase
                ? phrase.replace(/"+/gu, " ").trim()
                    ? [`"${phrase.replace(/"+/gu, " ").trim()}"`]
                    : []
                : (word ?? "")
                      .replace(/[^\p{L}\p{N}_]+/gu, " ")
                      .trim()
                      .split(/\s+/u)
                      .filter(Boolean)
                      .map((t) => `"${t}"*`),
        )
        .join(" AND ");

export function stripDiffSummaryPatch(item: C.StepItem): C.StepItem {
    if (item.kind !== "diff_summary" || !item.files.some((f) => f.patch !== undefined)) return item;
    return {
        ...item,
        files: item.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    };
}

export function extractItemIndexText(item: C.StepItem): string {
    if (item.kind === "tool_call")
        return `${item.toolName} ${item.output ?? ""} ${item.error ?? ""}`.slice(0, 8_000);
    if (item.kind === "agent_event") return `${item.targetPath} ${item.summary}`;
    if (item.kind === "approval") return `${item.toolName} ${item.summary}`;
    if (item.kind === "ui_render") return item.plainText ?? extractUiPlainText(item.spec);
    if (item.kind === "diff_summary") return item.files.map((f) => f.path).join(" ");
    return item.text;
}

function buildSchema(
    pk: string,
    skipCsv: string,
    spec: string,
    custom?: Readonly<Record<string, string>>,
): EntitySchema {
    const fields: ParsedField[] = spec.split(/\s+/u).map((tok) => {
        const [k, kind, colOverride, fb] = tok.split(":") as [string, ColKind, string?, string?];
        const base = snake(k);
        return [
            k,
            kind,
            colOverride || (kind === "j" || kind === "j?" ? `${base}_json` : base),
            fb,
        ];
    });
    return { pk, skip: skipCsv ? skipCsv.split(",") : [], fields, ...(custom ? { custom } : {}) };
}

export function encodeEntity(obj: object, schema: EntitySchema): Record<string, SQLInputValue> {
    const src = obj as Record<string, unknown>;
    const cols: Record<string, SQLInputValue> = {};
    for (const [k, kind, col] of schema.fields) {
        const v = src[k];
        if (kind === "j" || kind === "j?") cols[col] = v !== undefined ? JSON.stringify(v) : null;
        else if (kind === "b" || kind === "b1" || kind === "bt") cols[col] = v ? 1 : 0;
        else if (kind === "b?") cols[col] = v === undefined ? null : v ? 1 : 0;
        else cols[col] = (v as SQLInputValue | undefined) ?? null;
    }
    return cols;
}

const DECODERS: Record<ColKind, (v: unknown, fb?: string) => unknown> = {
    s: (v, fb) => (fb !== undefined ? (optStr(v) ?? fb) : str(v)),
    "s?": optStr,
    "sr?": (v) => (typeof v === "string" ? v : undefined),
    n: (v) => num(v, 0),
    "n?": optNum,
    b: (v) => num(v, 0) !== 0,
    b1: (v) => num(v, 1) !== 0,
    "b?": (v) => (v !== null && v !== undefined ? num(v) !== 0 : undefined),
    bt: (v) => (num(v, 0) !== 0 ? true : undefined),
    j: json,
    "j?": optJson,
};

export function decodeEntity<T>(row: DbRow, schema: EntitySchema): T {
    const out: Record<string, unknown> = {};
    for (const [k, kind, col, fb] of schema.fields) {
        const val = DECODERS[kind](row[col], fb);
        if (val !== undefined) out[k] = val;
    }
    return out as T;
}

export const SCHEMAS = {
    projects: buildSchema(
        "id",
        "created_at",
        "id:s name:s target:j defaultDriverInstanceId:s? gitWorktreeDefault:b? instructions:s? isScratch:bt defaultModel:s? defaultExecutionMode:s? defaultApprovalProfile:s? defaultReasoningEffort:s? allowedInstances:j? attachedEnvironments:j? worktreeBaseRef:s? worktreeSubmodules:s? worktreeSparsePatternsPath:s? worktreeRetentionLimit:n? textGenDriverInstanceId:s? textGenModel:s? approvalRules:j? scripts:j? createdAt:s updatedAt:s",
    ),
    sessions: buildSchema(
        "sid",
        "project_id,created_at",
        "sid:s projectId:s title:s createdAt:s updatedAt:s archived:b",
    ),
    threads: buildSchema(
        "id",
        "sid,path,parent_thread_id,parent_path,origin,created_at",
        "id:s sid:s projectId:s path:s parentThreadId:s? parentPath:s? origin:s lifecycle:s runState:s driverInstanceId:s driverKind:s model:s? executionMode:s target:j title:s externalSessionId:s? lastTurnId:s? pendingApprovalCount:n lastActivity:s? pinned:bt unread:bt isSideChat:bt forkedFromThreadId:s? forkedFromTurnId:s? groupId:s? groupName:s? snoozedUntil:s? reasoningEffort:s? approvalProfile:s? capabilityBoundary:j? contextWindow:n? totalTokens:n? latestInputTokens:n? latestCachedTokens:n? latestOutputTokens:n? promptCacheExpiresAt:s? usageLimitResetAt:s? usageLimitAutoResume:b? restartNote:s? linkedPrUrl:s? suggestedPrompt:s? compactionSummary:s? compactedUpToSeq:n? pendingHandoff:j? isBot:bt botPersona:j? planSteps:j? createdAt:s updatedAt:s",
        { plan_steps_json: "COALESCE(excluded.plan_steps_json, threads.plan_steps_json)" },
    ),
    turns: buildSchema(
        "id",
        "thread_id,input_text,mode,started_at",
        "id:s threadId:s state:s inputText:s mode:s reasoningEffort:s? approvalProfile:s? isCompaction:bt checkpointRef:s? error:s? tokenUsage:j? startedAt:s finishedAt:s?",
    ),
    queued_turns: buildSchema(
        "id",
        "thread_id,started_at",
        "id:s threadId:s state:s inputText:s mode:s reasoningEffort:s? approvalProfile:s? startedAt:s",
    ),
    approvals: buildSchema(
        "id",
        "thread_id,thread_path,turn_id,source,tool_name,summary,input_json,suggested_rule_json,created_at",
        "id:s threadId:s threadPath:s turnId:s? source:s toolName:s summary:s input:j? suggestedRule:j? status:s decision:s? reason:s? createdAt:s resolvedAt:s?",
    ),
    questions: buildSchema(
        "id",
        "thread_id,turn_id,source,prompt,header,options_json,multi_select,allow_free_text,created_at",
        "id:s threadId:s turnId:s source:s prompt:s header:s? options:j? multiSelect:b? allowFreeText:b? status:s selectedOptionIds:j? answer:sr? answerAttachments:j? createdAt:s resolvedAt:s?",
    ),
    permission_rules: buildSchema(
        "id",
        "created_at",
        "id:s scope:s projectId:s? threadId:s? toolName:s pattern:s? action:s label:s? createdAt:s",
    ),
    memories: buildSchema(
        "id",
        "created_at",
        "id:s scope:s projectId:s? threadId:s? key:s:mem_key title:s content:s tags:j sourceThreadPath:s? createdAt:s updatedAt:s",
    ),
    diff_comments: buildSchema(
        "id",
        "thread_id,file_path,line,created_at",
        "id:s threadId:s filePath:s line:n body:s resolved:b createdAt:s",
    ),
    board_posts: buildSchema("id", "", "id:s sid:s authorPath:s title:s content:s createdAt:s"),
    triggers: buildSchema(
        "id",
        "created_at",
        "id:s threadId:s label:s enabled:b1 once:b match:s:match_mode:any matchers:j deliveryMode:s:delivery_mode:followUp contextMode:s:context_mode:shared prompt:s? callbackId:s? callbackSecret:s? nextFireAt:s? lastTriggeredAt:s? triggerCount:n lastError:s? createdAt:s updatedAt:s",
    ),
    channel_bindings: buildSchema(
        "id",
        "created_at",
        "id:s threadId:s channelId:s label:s? targetChatId:s? allowedChatIds:j? inboundEnabled:b1 outboundEnabled:b1 replyMode:s:reply_mode:fallback createdAt:s updatedAt:s",
    ),
} as const satisfies Record<string, EntitySchema>;

export type SchemaTable = keyof typeof SCHEMAS;

function sliceUtf8(buf: Buffer, maxBytes: number, fromEnd: boolean): string {
    if (buf.byteLength <= maxBytes) return buf.toString("utf8");
    if (!fromEnd) {
        let end = maxBytes;
        while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
        return buf.subarray(0, end).toString("utf8");
    }
    let start = buf.byteLength - maxBytes;
    while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start += 1;
    return buf.subarray(start).toString("utf8");
}

export function capToolCallOutput(text: string): string {
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= MAX_TOOL_CALL_OUTPUT_BYTES) return text;
    const markerBytes = Buffer.byteLength(TOOL_OUTPUT_TRUNCATION_MARKER, "utf8");
    const head = Math.min(TOOL_OUTPUT_HEAD_BYTES, MAX_TOOL_CALL_OUTPUT_BYTES - markerBytes);
    const tail = Math.max(0, MAX_TOOL_CALL_OUTPUT_BYTES - head - markerBytes);
    return `${sliceUtf8(buf, head, false)}${TOOL_OUTPUT_TRUNCATION_MARKER}${sliceUtf8(buf, tail, true)}`;
}

const OPTIONAL_GLOBAL_SETTING_KEYS = [
    "titleInstructions",
    "globalPrompt",
    "textGenDriverInstanceId",
    "textGenModel",
] as const;

export function mergeGlobalSettings(
    raw: Partial<C.GlobalSettings> | undefined,
    updatedAt?: string,
): C.GlobalSettings {
    const out: Record<string, unknown> = { ...DEFAULT_GLOBAL_SETTINGS };
    if (raw) {
        for (const key of Object.keys(DEFAULT_GLOBAL_SETTINGS) as Array<keyof C.GlobalSettings>)
            if (raw[key] !== undefined) out[key] = raw[key];
        for (const key of OPTIONAL_GLOBAL_SETTING_KEYS) {
            const val = raw[key];
            if (typeof val === "string" && val.trim()) out[key] = val.trim();
        }
    }
    if (out.idleCompactionMode === "on_return") out.idleCompactionMode = "off";
    const ts = updatedAt ?? raw?.updatedAt;
    if (ts !== undefined) out.updatedAt = ts;
    return out as unknown as C.GlobalSettings;
}

function driverRank(c: C.DriverInstanceConfig): number {
    if (c.driver === "native") return 0;
    if (c.driver === "codex") return 1;
    if (c.driver === "claude") return 2;
    if (c.driver === "acp") {
        const s = `${c.id} ${c.name} ${c.command ?? ""}`.toLowerCase();
        return s.includes("agy") || s.includes("antigravity") ? 3 : 4;
    }
    return 5;
}

export const compareDriverConfigs = (
    a: C.DriverInstanceConfig,
    b: C.DriverInstanceConfig,
): number =>
    a.enabled !== b.enabled
        ? a.enabled
            ? -1
            : 1
        : driverRank(a) - driverRank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

export const orderDriverConfigs = (
    configs: readonly C.DriverInstanceConfig[],
): C.DriverInstanceConfig[] => [...configs].sort(compareDriverConfigs);

export const orderDriverStatuses = (
    entries: readonly C.DriverStatusEntry[],
): C.DriverStatusEntry[] => [...entries].sort((a, b) => compareDriverConfigs(a.config, b.config));

export function buildDefaultDriverConfigs(
    env: Readonly<Record<string, string | undefined>>,
): C.DriverInstanceConfig[] {
    const base = { id: "native-default", driver: "native" as const, enabled: true };
    const native: C.DriverInstanceConfig = env.AROMATIC_API_KEY?.trim()
        ? {
              ...base,
              name: "Native (Aromatic)",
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
              ...compactObj({ apiBaseUrl: env.AROMATIC_BASE_URL?.trim() || undefined }),
          }
        : env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim()
          ? (() => {
                const oa = Boolean(env.OPENAI_API_KEY?.trim());
                return {
                    ...base,
                    name: "Native Agent (Default)",
                    apiProtocol: oa
                        ? ("openai-responses" as const)
                        : ("anthropic-messages" as const),
                    model: oa ? "gpt-5.4" : "claude-sonnet-4-6",
                    models: oa
                        ? ["gpt-5.4", "claude-sonnet-4-6", "native-mock"]
                        : ["claude-sonnet-4-6", "gpt-5.4", "native-mock"],
                    ...compactObj({
                        apiBaseUrl:
                            (oa ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL)?.trim() ||
                            undefined,
                    }),
                };
            })()
          : {
                ...base,
                name: "Native Agent (Default)",
                apiProtocol: "mock",
                model: "native-mock",
                models: ["native-mock", "gpt-5.4", "claude-sonnet-4-6"],
            };
    return [
        native,
        {
            id: "claude-cli",
            name: "Claude Code CLI",
            driver: "claude",
            enabled: true,
            command: "claude",
        },
        { id: "codex-cli", name: "Codex CLI", driver: "codex", enabled: true, command: "codex" },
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

export const COLUMN_MIGRATIONS =
    "projects:is_scratch:INTEGER NOT NULL DEFAULT 0|projects:default_model:TEXT|projects:default_execution_mode:TEXT|projects:default_approval_profile:TEXT|projects:default_reasoning_effort:TEXT|projects:allowed_instances_json:TEXT|projects:attached_environments_json:TEXT|projects:worktree_base_ref:TEXT|projects:worktree_submodules:TEXT|projects:worktree_sparse_patterns_path:TEXT|projects:worktree_retention_limit:INTEGER|projects:text_gen_driver_instance_id:TEXT|projects:text_gen_model:TEXT|projects:approval_rules_json:TEXT|projects:scripts_json:TEXT|threads:pinned:INTEGER NOT NULL DEFAULT 0|threads:unread:INTEGER NOT NULL DEFAULT 0|threads:is_side_chat:INTEGER NOT NULL DEFAULT 0|threads:forked_from_thread_id:TEXT|threads:forked_from_turn_id:TEXT|threads:group_id:TEXT|threads:group_name:TEXT|threads:snoozed_until:TEXT|threads:reasoning_effort:TEXT|threads:approval_profile:TEXT|threads:capability_boundary_json:TEXT|threads:context_window:INTEGER|threads:total_tokens:INTEGER|threads:latest_input_tokens:INTEGER|threads:latest_cached_tokens:INTEGER|threads:latest_output_tokens:INTEGER|threads:prompt_cache_expires_at:TEXT|threads:usage_limit_reset_at:TEXT|threads:usage_limit_auto_resume:INTEGER|threads:restart_note:TEXT|threads:linked_pr_url:TEXT|threads:suggested_prompt:TEXT|threads:available_commands_json:TEXT|threads:compaction_summary:TEXT|threads:compacted_up_to_seq:INTEGER|threads:pending_handoff_json:TEXT|threads:is_bot:INTEGER NOT NULL DEFAULT 0|threads:bot_persona_json:TEXT|threads:plan_steps_json:TEXT|turns:reasoning_effort:TEXT|turns:approval_profile:TEXT|turns:is_compaction:INTEGER NOT NULL DEFAULT 0|approvals:suggested_rule_json:TEXT|questions:answer_attachments_json:TEXT"
        .split("|")
        .map((s) => s.split(":") as [string, string, string]);

export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, event_log_id TEXT NOT NULL, timestamp TEXT NOT NULL, project_id TEXT, sid TEXT, thread_id TEXT, event_type TEXT NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_thread_seq ON events(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_sid_seq ON events(sid, seq);
CREATE INDEX IF NOT EXISTS idx_events_thread_type_seq ON events(thread_id, event_type, seq);
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, target_json TEXT NOT NULL, default_driver_instance_id TEXT, git_worktree_default INTEGER, instructions TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, default_model TEXT, default_execution_mode TEXT, default_approval_profile TEXT, default_reasoning_effort TEXT, allowed_instances_json TEXT, attached_environments_json TEXT, worktree_base_ref TEXT, approval_rules_json TEXT, scripts_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, sid TEXT NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL, parent_thread_id TEXT, parent_path TEXT, origin TEXT NOT NULL, lifecycle TEXT NOT NULL, run_state TEXT NOT NULL, driver_instance_id TEXT NOT NULL, driver_kind TEXT NOT NULL, model TEXT, execution_mode TEXT NOT NULL, target_json TEXT NOT NULL, title TEXT NOT NULL, external_session_id TEXT, last_turn_id TEXT, pending_approval_count INTEGER NOT NULL DEFAULT 0, last_activity TEXT, pinned INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, reasoning_effort TEXT, approval_profile TEXT, capability_boundary_json TEXT, context_window INTEGER, total_tokens INTEGER, latest_input_tokens INTEGER, latest_cached_tokens INTEGER, latest_output_tokens INTEGER, available_commands_json TEXT, compaction_summary TEXT, compacted_up_to_seq INTEGER, is_bot INTEGER NOT NULL DEFAULT 0, bot_persona_json TEXT, plan_steps_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_threads_sid_path ON threads(sid, path);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
CREATE INDEX IF NOT EXISTS idx_threads_lifecycle_updated ON threads(lifecycle, updated_at);
CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, state TEXT NOT NULL, input_text TEXT NOT NULL, mode TEXT NOT NULL, reasoning_effort TEXT, approval_profile TEXT, checkpoint_ref TEXT, error TEXT, token_usage_json TEXT, started_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX IF NOT EXISTS idx_turns_thread ON turns(thread_id, started_at);
CREATE TABLE IF NOT EXISTS queued_turns (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, state TEXT NOT NULL, input_text TEXT NOT NULL, mode TEXT NOT NULL, reasoning_effort TEXT, approval_profile TEXT, started_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_queued_turns_thread ON queued_turns(thread_id, started_at);
CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, seq INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_items_thread_seq ON items(thread_id, seq);
CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, thread_path TEXT NOT NULL, turn_id TEXT, source TEXT NOT NULL, tool_name TEXT NOT NULL, summary TEXT NOT NULL, input_json TEXT, suggested_rule_json TEXT, status TEXT NOT NULL, decision TEXT, reason TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
CREATE INDEX IF NOT EXISTS idx_approvals_thread ON approvals(thread_id, status);
CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, source TEXT NOT NULL, prompt TEXT NOT NULL, header TEXT, options_json TEXT, multi_select INTEGER, allow_free_text INTEGER, status TEXT NOT NULL, selected_option_ids_json TEXT, answer TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status);
CREATE INDEX IF NOT EXISTS idx_questions_thread ON questions(thread_id, status);
CREATE TABLE IF NOT EXISTS permission_rules (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, thread_id TEXT, tool_name TEXT NOT NULL, pattern TEXT, action TEXT NOT NULL, label TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_permission_rules_scope ON permission_rules(scope, project_id, thread_id);
CREATE TABLE IF NOT EXISTS favorite_models (driver_instance_id TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (driver_instance_id, model));
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, thread_id TEXT, mem_key TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, tags_json TEXT NOT NULL, source_thread_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, project_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_memories_key ON memories(scope, mem_key);
CREATE TABLE IF NOT EXISTS board_posts (id TEXT PRIMARY KEY, sid TEXT NOT NULL, author_path TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_board_posts_sid ON board_posts(sid, created_at);
CREATE TABLE IF NOT EXISTS diff_comments (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, file_path TEXT NOT NULL, line INTEGER NOT NULL, body TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_diff_comments_thread ON diff_comments(thread_id, created_at);
CREATE TABLE IF NOT EXISTS drivers (id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency_keys (key TEXT PRIMARY KEY, result_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS global_settings (id TEXT PRIMARY KEY, settings_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, config_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS triggers (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, label TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, once INTEGER NOT NULL DEFAULT 0, match_mode TEXT NOT NULL DEFAULT 'any', matchers_json TEXT NOT NULL, delivery_mode TEXT NOT NULL DEFAULT 'followUp', context_mode TEXT NOT NULL DEFAULT 'shared', prompt TEXT, callback_id TEXT, callback_secret TEXT, next_fire_at TEXT, last_triggered_at TEXT, trigger_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_triggers_thread ON triggers(thread_id);
CREATE INDEX IF NOT EXISTS idx_triggers_callback ON triggers(callback_id);
CREATE INDEX IF NOT EXISTS idx_triggers_enabled ON triggers(enabled, next_fire_at);
CREATE TABLE IF NOT EXISTS channel_bindings (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, channel_id TEXT NOT NULL, label TEXT, target_chat_id TEXT, allowed_chat_ids_json TEXT, inbound_enabled INTEGER NOT NULL DEFAULT 1, outbound_enabled INTEGER NOT NULL DEFAULT 1, reply_mode TEXT NOT NULL DEFAULT 'fallback', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_channel_bindings_thread ON channel_bindings(thread_id);
CREATE INDEX IF NOT EXISTS idx_channel_bindings_channel ON channel_bindings(channel_id);
`;

export class SqlDb {
    ftsAvailable = false;
    constructor(readonly raw: DatabaseSync) {}
    run = (sql: string, ...params: SQLInputValue[]) => this.raw.prepare(sql).run(...params);
    get = (sql: string, ...params: SQLInputValue[]): DbRow | undefined =>
        this.raw.prepare(sql).get(...params) as DbRow | undefined;
    all = (sql: string, ...params: SQLInputValue[]): DbRow[] =>
        this.raw.prepare(sql).all(...params) as DbRow[];
    deleteBy = (table: string, col: string, val: SQLInputValue): boolean =>
        num(this.run(`DELETE FROM ${table} WHERE ${col} = ?`, val).changes) > 0;
    setMeta(key: string, value: string): void {
        this.run(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            key,
            value,
        );
    }
    tx(fn: () => void): void {
        this.raw.exec("BEGIN IMMEDIATE");
        try {
            fn();
            this.raw.exec("COMMIT");
        } catch (err) {
            try {
                this.raw.exec("ROLLBACK");
            } catch {
                // ignore
            }
            throw err;
        }
    }
    upsert(
        table: string,
        pk: string,
        cols: Record<string, SQLInputValue>,
        skipUpdate: readonly string[] = [],
        customUpdate: Readonly<Record<string, string>> = {},
    ): void {
        const names = Object.keys(cols);
        const skip = new Set([pk, ...skipUpdate]);
        const updates = names
            .filter((n) => !skip.has(n))
            .map((n) => `${n} = ${customUpdate[n] ?? `excluded.${n}`}`);
        this.run(
            `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) ON CONFLICT(${pk}) DO UPDATE SET ${updates.join(", ")}`,
            ...names.map((n) => cols[n]!),
        );
    }
    upsertEntity(table: SchemaTable, entity: object): void {
        const s: EntitySchema = SCHEMAS[table];
        this.upsert(table, s.pk, encodeEntity(entity, s), s.skip, s.custom);
    }
    getEntity<T>(table: SchemaTable, id: string): T | undefined {
        const s: EntitySchema = SCHEMAS[table];
        const r = this.get(`SELECT * FROM ${table} WHERE ${s.pk} = ?`, id);
        return r ? decodeEntity<T>(r, s) : undefined;
    }
    listEntities<T>(
        table: SchemaTable,
        filters: ReadonlyArray<[string, SQLInputValue | undefined]>,
        orderBy: string,
    ): T[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        for (const [col, val] of filters)
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const s: EntitySchema = SCHEMAS[table];
        return this.all(`SELECT * FROM ${table} ${where} ORDER BY ${orderBy}`, ...params).map((r) =>
            decodeEntity<T>(r, s),
        );
    }
    syncItemFts(item: C.StepItem): void {
        if (!this.ftsAvailable) return;
        this.run("DELETE FROM items_fts WHERE item_id = ?", item.id);
        const text = extractItemIndexText(item).trim();
        if (text)
            this.run(
                "INSERT INTO items_fts (item_id, thread_id, text) VALUES (?, ?, ?)",
                item.id,
                item.threadId,
                text,
            );
    }
    initSchema(): void {
        this.raw.exec(SCHEMA_DDL);
        const colsByTable = new Map<string, Set<string>>();
        for (const [table, col, def] of COLUMN_MIGRATIONS) {
            let cols = colsByTable.get(table);
            if (!cols) {
                cols = new Set(this.all(`PRAGMA table_info(${table})`).map((r) => str(r.name)));
                colsByTable.set(table, cols);
            }
            if (!cols.has(col)) {
                this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
                cols.add(col);
            }
        }
        try {
            this.raw.exec(
                "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, mem_key, title, content, tags); CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(item_id UNINDEXED, thread_id UNINDEXED, text);",
            );
            this.ftsAvailable = true;
            if (!this.get("SELECT 1 FROM items_fts LIMIT 1")) {
                const rows = this.all("SELECT payload_json FROM items");
                if (rows.length)
                    this.tx(() => {
                        for (const r of rows) this.syncItemFts(json<C.StepItem>(r.payload_json));
                    });
            }
        } catch {
            this.ftsAvailable = false;
        }
    }
}
