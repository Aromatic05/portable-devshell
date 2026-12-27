import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { DEFAULT_GLOBAL_SETTINGS, extractUiPlainText } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import { formatRestartNote } from "./ContextLifecycle.js";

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
export type EventStoreListener = (envelope: C.StoredEventEnvelope) => void;
type DbRow = Record<string, unknown>;
type ColKind = "s" | "s?" | "sr?" | "n" | "n?" | "b" | "b1" | "b?" | "bt" | "j" | "j?";
type ParsedField = readonly [string, ColKind, string, string | undefined];
interface EntitySchema {
    readonly pk: string;
    readonly skip: readonly string[];
    readonly custom?: Readonly<Record<string, string>>;
    readonly fields: readonly ParsedField[];
}
const ACTIVE_RUN_STATES: readonly C.RunState[] = [
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
];
const POLL_RELEVANT_TYPES = ["thread.created", "turn.completed", "item.appended"] as const;
const BUILTIN_DRIVER_IDS = new Set([
    "native-default",
    "claude-cli",
    "codex-cli",
    "agy-acp",
    "acp-generic",
]);
const GLOBAL_SETTINGS_ROW_ID = "default";
const DEFAULT_THREAD_DETAIL_ITEM_LIMIT = 60;
const MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1 = "migrated_driver_global_defaults_v1";
export const MAX_TOOL_CALL_OUTPUT_BYTES = 512 * 1024;
const TOOL_OUTPUT_HEAD_BYTES = 64 * 1024;
const TOOL_OUTPUT_TRUNCATION_MARKER =
    "\n... [tool output truncated to stay within 512KB cap] ...\n";
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
const num = (v: unknown, fb = 0): number =>
    typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : fb;
const optNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : undefined;
const json = <T>(v: unknown): T => JSON.parse(str(v)) as T;
const optJson = <T>(v: unknown): T | undefined =>
    typeof v === "string" && v.length > 0 ? (JSON.parse(v) as T) : undefined;
const toJsonCol = (v: unknown): string | null => (v !== undefined ? JSON.stringify(v) : null);
const escapeLike = (v: string): string => v.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
const snake = (k: string): string => k.replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);
const toFtsQuery = (q: string): string =>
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
function stripDiffSummaryPatch(item: C.StepItem): C.StepItem {
    if (item.kind !== "diff_summary" || !item.files.some((f) => f.patch !== undefined)) return item;
    return {
        ...item,
        files: item.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    };
}
function extractItemIndexText(item: C.StepItem): string {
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
        const col = colOverride || (kind === "j" || kind === "j?" ? `${base}_json` : base);
        return [k, kind, col, fb];
    });
    return { pk, skip: skipCsv ? skipCsv.split(",") : [], fields, ...(custom ? { custom } : {}) };
}
function encodeEntity(obj: object, schema: EntitySchema): Record<string, SQLInputValue> {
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
function decodeEntity<T>(row: DbRow, schema: EntitySchema): T {
    const out: Record<string, unknown> = {};
    for (const [k, kind, col, fb] of schema.fields) {
        const val = DECODERS[kind](row[col], fb);
        if (val !== undefined) out[k] = val;
    }
    return out as T;
}
// Entity schema DSL (`field:kind[:colOverride[:fallback]]`):
//   s   = required string (optional `:fallback`)    n  = number (default 0)
//   s?  = optional non-empty string                 n? = optional finite number
//   sr? = optional raw string (preserves "")        b  = boolean (default false)
//   b1  = boolean (default true)                    b? = optional nullable boolean
//   bt  = boolean omitted unless true               j  = required JSON column (`*_json`)
//   j?  = optional JSON column (`*_json`)
const SCHEMAS = {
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
type SchemaTable = keyof typeof SCHEMAS;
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
function capToolCallOutput(text: string): string {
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
function mergeGlobalSettings(
    raw: Partial<C.GlobalSettings> | undefined,
    updatedAt?: string,
): C.GlobalSettings {
    const out: Record<string, unknown> = { ...DEFAULT_GLOBAL_SETTINGS };
    if (raw) {
        for (const key of Object.keys(DEFAULT_GLOBAL_SETTINGS) as Array<keyof C.GlobalSettings>) {
            if (raw[key] !== undefined) out[key] = raw[key];
        }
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
function applyItemDelta(
    item: C.StepItem,
    ev: Extract<C.HarnessEvent, { type: "item.delta" }>,
): C.StepItem {
    if (item.kind === "assistant_message" || item.kind === "thinking") {
        return {
            ...item,
            text:
                ev.field === "text" && ev.delta !== undefined
                    ? `${item.text}${ev.delta}`
                    : item.text,
            ...compactObj({ streaming: ev.streaming }),
        };
    }
    if (item.kind === "user_message" || item.kind === "system_notice") {
        return ev.field === "text" && ev.delta !== undefined
            ? { ...item, text: `${item.text}${ev.delta}` }
            : item;
    }
    if (item.kind === "tool_call") {
        return {
            ...item,
            output:
                (ev.field === "output" || ev.field === "text") && ev.delta !== undefined
                    ? capToolCallOutput(ev.replace ? ev.delta : `${item.output ?? ""}${ev.delta}`)
                    : item.output,
            status: ev.status ?? item.status,
            error:
                ev.error !== undefined
                    ? ev.error
                    : ev.field === "error" && ev.delta !== undefined
                      ? `${item.error ?? ""}${ev.delta}`
                      : item.error,
            durationMs: ev.durationMs ?? item.durationMs,
        };
    }
    return item;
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
const COLUMN_MIGRATIONS =
    "projects:is_scratch:INTEGER NOT NULL DEFAULT 0|projects:default_model:TEXT|projects:default_execution_mode:TEXT|projects:default_approval_profile:TEXT|projects:default_reasoning_effort:TEXT|projects:allowed_instances_json:TEXT|projects:attached_environments_json:TEXT|projects:worktree_base_ref:TEXT|projects:worktree_submodules:TEXT|projects:worktree_sparse_patterns_path:TEXT|projects:worktree_retention_limit:INTEGER|projects:text_gen_driver_instance_id:TEXT|projects:text_gen_model:TEXT|projects:approval_rules_json:TEXT|projects:scripts_json:TEXT|threads:pinned:INTEGER NOT NULL DEFAULT 0|threads:unread:INTEGER NOT NULL DEFAULT 0|threads:is_side_chat:INTEGER NOT NULL DEFAULT 0|threads:forked_from_thread_id:TEXT|threads:forked_from_turn_id:TEXT|threads:group_id:TEXT|threads:group_name:TEXT|threads:snoozed_until:TEXT|threads:reasoning_effort:TEXT|threads:approval_profile:TEXT|threads:capability_boundary_json:TEXT|threads:context_window:INTEGER|threads:total_tokens:INTEGER|threads:latest_input_tokens:INTEGER|threads:latest_cached_tokens:INTEGER|threads:latest_output_tokens:INTEGER|threads:prompt_cache_expires_at:TEXT|threads:usage_limit_reset_at:TEXT|threads:usage_limit_auto_resume:INTEGER|threads:restart_note:TEXT|threads:linked_pr_url:TEXT|threads:suggested_prompt:TEXT|threads:available_commands_json:TEXT|threads:compaction_summary:TEXT|threads:compacted_up_to_seq:INTEGER|threads:pending_handoff_json:TEXT|threads:is_bot:INTEGER NOT NULL DEFAULT 0|threads:bot_persona_json:TEXT|threads:plan_steps_json:TEXT|turns:reasoning_effort:TEXT|turns:approval_profile:TEXT|turns:is_compaction:INTEGER NOT NULL DEFAULT 0|approvals:suggested_rule_json:TEXT|questions:answer_attachments_json:TEXT"
        .split("|")
        .map((s) => s.split(":") as [string, string, string]);
const SCHEMA_DDL = `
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
        if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
        this.#maxEvents = options.maxEvents ?? 50_000;
        this.#db = new DatabaseSync(dbPath);
        this.#db.exec(
            "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;",
        );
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
        return () => this.#listeners.delete(listener);
    }
    getOldestAvailableSeq(): number | undefined {
        const row = this.#get("SELECT MIN(seq) AS min_seq FROM events");
        return row?.min_seq !== null && row?.min_seq !== undefined ? num(row.min_seq) : undefined;
    }
    appendEvent(event: C.HarnessEvent, scope: EventScope = {}): C.StoredEventEnvelope {
        const timestamp = new Date().toISOString();
        const derived = this.#deriveScope(event, scope);
        let envelope!: C.StoredEventEnvelope;
        this.#tx(() => {
            const nextSeq = this.#seq + 1;
            envelope = {
                seq: nextSeq,
                eventLogId: this.#eventLogId,
                timestamp,
                ...compactObj({
                    projectId: derived.projectId,
                    sid: derived.sid,
                    threadId: derived.threadId,
                }),
                event,
            };
            this.#run(
                "INSERT INTO events (seq, event_log_id, timestamp, project_id, sid, thread_id, event_type, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                envelope.seq,
                envelope.eventLogId,
                envelope.timestamp,
                envelope.projectId ?? null,
                envelope.sid ?? null,
                envelope.threadId ?? null,
                event.type,
                JSON.stringify(event),
            );
            this.#setMeta("last_seq", String(nextSeq));
            this.#applyProjection(event, envelope);
            this.#seq = nextSeq;
        });
        if (this.#maxEvents > 0 && this.#seq % 1000 === 0) {
            this.pruneOldEvents(this.#maxEvents);
            this.pruneOldIdempotencyKeys(2_000);
        }
        for (const listener of this.#listeners) {
            try {
                listener(envelope);
            } catch {
                // isolate listener errors
            }
        }
        return envelope;
    }
    pruneOldEvents(maxKeep: number): number {
        const cutoff = this.#seq - maxKeep;
        return maxKeep < 0 || cutoff <= 0
            ? 0
            : num(this.#run("DELETE FROM events WHERE seq <= ?", cutoff).changes);
    }
    pruneOldIdempotencyKeys(maxKeep = 2_000): number {
        return maxKeep < 0
            ? 0
            : num(
                  this.#run(
                      "DELETE FROM idempotency_keys WHERE key NOT IN (SELECT key FROM idempotency_keys ORDER BY created_at DESC, rowid DESC LIMIT ?)",
                      maxKeep,
                  ).changes,
              );
    }
    #validateCursor(eventLogId: string, seq: number): boolean {
        if (eventLogId !== this.#eventLogId || !Number.isInteger(seq) || seq < 0 || seq > this.#seq)
            return false;
        if (seq < this.#seq) {
            const oldest = this.getOldestAvailableSeq();
            if (oldest !== undefined && seq < oldest - 1) return false;
        }
        return true;
    }
    listEventsAfter(
        eventLogId: string,
        seq: number,
        filter: ListEventsFilter = {},
    ): ListEventsResult {
        if (!this.#validateCursor(eventLogId, seq)) return { valid: false, events: [] };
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
        return {
            valid: true,
            events: this.#all(sql, ...params).map((r) => this.#rowToEnvelope(r)),
        };
    }
    listPollEventsAfter(
        eventLogId: string,
        afterSeq: number,
        targetThreadIds: readonly string[],
        limit = 200,
    ): ListPollEventsResult {
        if (!this.#validateCursor(eventLogId, afterSeq)) {
            return { valid: false, events: [], highestScannedSeq: afterSeq };
        }
        const clamped = Math.min(Math.max(1, limit), 1000);
        const latest = this.#seq;
        if (targetThreadIds.length === 0) {
            return { valid: true, events: [], highestScannedSeq: Math.max(afterSeq, latest) };
        }
        const rows = this.#all(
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
        const events = (hasMore ? rows.slice(0, clamped) : rows).map((r) => this.#rowToEnvelope(r));
        return {
            valid: true,
            events,
            highestScannedSeq: hasMore
                ? events[events.length - 1]!.seq
                : Math.max(afterSeq, latest),
        };
    }
    getShellSnapshot(runtime: ShellRuntimeInfo): C.ShellSnapshot {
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
            favoriteModels: this.listFavoriteModels(),
            skills: runtime.skills ?? [],
            globalSettings: this.getGlobalSettings(),
            triggers: this.listTriggers(),
            channelBindings: this.listChannelBindings(),
            ...compactObj({ bots: runtime.bots, botAdapters: runtime.botAdapters }),
        };
    }
    getThreadDetail(
        threadId: string,
        diff: C.DiffFileRecord[] = [],
        extras: ThreadDetailExtras = {},
    ): C.ThreadDetailSnapshot | undefined {
        const thread = this.getThread(threadId);
        if (!thread) return undefined;
        const page = this.listItemsPage(threadId, {
            limit: extras.itemLimit ?? DEFAULT_THREAD_DETAIL_ITEM_LIMIT,
        });
        const pendingHandoff = extras.pendingHandoff ?? thread.pendingHandoff;
        const effectiveThread =
            pendingHandoff && !thread.pendingHandoff ? { ...thread, pendingHandoff } : thread;
        return {
            eventLogId: this.#eventLogId,
            seq: this.#seq,
            thread: effectiveThread,
            turns: this.listTurns(threadId),
            queuedTurns: this.listQueuedTurns(threadId),
            items: page.items,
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
    getThreadAvailableCommands(threadId: string): C.SlashCommandDescriptor[] {
        const row = this.#get("SELECT available_commands_json FROM threads WHERE id = ?", threadId);
        return optJson<C.SlashCommandDescriptor[]>(row?.available_commands_json) ?? [];
    }

    // ---- Entity CRUD Accessors ----

    getProject = (id: string) => this.#getEntity<C.ProjectRecord>("projects", id);
    listProjects = () => this.#listEntities<C.ProjectRecord>("projects", [], "created_at ASC");
    getSession = (sid: string) => this.#getEntity<C.SessionRecord>("sessions", sid);
    listSessions = () => this.#listEntities<C.SessionRecord>("sessions", [], "updated_at DESC");
    getThread = (id: string) => this.#getEntity<C.ThreadRecord>("threads", id);
    listThreads = (filter?: { projectId?: string; sid?: string }) =>
        this.#listEntities<C.ThreadRecord>(
            "threads",
            [
                ["project_id", filter?.projectId],
                ["sid", filter?.sid],
            ],
            "created_at ASC",
        );
    listChildThreads = (parentThreadId: string) =>
        this.#listEntities<C.ThreadRecord>(
            "threads",
            [["parent_thread_id", parentThreadId]],
            "created_at ASC",
        );
    listSessionThreads = (sid: string) => this.listThreads({ sid });
    resolveActiveThreadByPath(path: string): C.ThreadRecord | undefined {
        const r = this.#get(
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
        const r = this.#get(
            "SELECT * FROM threads WHERE path = ? ORDER BY CASE WHEN lifecycle = 'alive' THEN 0 ELSE 1 END, updated_at DESC, created_at DESC LIMIT 1",
            path,
        );
        return r ? decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads) : undefined;
    }
    searchThreads(query: string, filter: SearchThreadsFilter = {}): C.ThreadRecord[] {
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
            baseClauses.push(`t.run_state IN (${ACTIVE_RUN_STATES.map(() => "?").join(", ")})`);
            baseParams.push(...ACTIVE_RUN_STATES);
        }
        const run = (extra?: string, extraParams: SQLInputValue[] = []) => {
            const all = extra ? [...baseClauses, extra] : baseClauses;
            const where = all.length ? `WHERE ${all.join(" AND ")}` : "";
            return this.#all(
                `SELECT t.* FROM threads t ${where} ORDER BY t.updated_at DESC LIMIT ?`,
                ...baseParams,
                ...extraParams,
                limit,
            ).map((r) => decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads));
        };
        if (!trimmed || trimmed === "*") return run();
        const like = `%${escapeLike(trimmed)}%`;
        const ftsExpr = this.#ftsAvailable ? toFtsQuery(trimmed) : "";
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
    getTurn = (id: string) => this.#getEntity<C.TurnRecord>("turns", id);
    listTurns = (threadId: string) =>
        this.#listEntities<C.TurnRecord>(
            "turns",
            [["thread_id", threadId]],
            "started_at ASC, rowid ASC",
        );
    listQueuedTurns = (threadId: string) =>
        this.#listEntities<C.TurnRecord>(
            "queued_turns",
            [["thread_id", threadId]],
            "started_at ASC, rowid ASC",
        );
    getItem = (id: string): C.StepItem | undefined => {
        const r = this.#get("SELECT payload_json FROM items WHERE id = ?", id);
        return r ? json<C.StepItem>(r.payload_json) : undefined;
    };
    listItems = (threadId: string): C.StepItem[] =>
        this.#all(
            "SELECT payload_json FROM items WHERE thread_id = ? ORDER BY seq ASC, rowid ASC",
            threadId,
        ).map((r) => json<C.StepItem>(r.payload_json));
    listItemsPage(
        threadId: string,
        opts: { beforeSeq?: number; limit?: number } = {},
    ): { items: C.StepItem[]; hasMore: boolean; oldestSeq?: number } {
        const limit = Math.min(Math.max(1, opts.limit ?? 200), 500);
        const before = opts.beforeSeq !== undefined;
        const rows = this.#all(
            `SELECT payload_json FROM items WHERE thread_id = ?${before ? " AND seq < ?" : ""} ORDER BY seq DESC, rowid DESC LIMIT ?`,
            ...(before ? [threadId, opts.beforeSeq!, limit + 1] : [threadId, limit + 1]),
        );
        const hasMore = rows.length > limit;
        const items = (hasMore ? rows.slice(0, limit) : rows)
            .reverse()
            .map((r) => stripDiffSummaryPatch(json<C.StepItem>(r.payload_json)));
        return { items, hasMore, ...compactObj({ oldestSeq: items[0]?.seq }) };
    }
    runStepRetention(nowMs = Date.now()): { prunedItems: number } {
        const TWO_DAYS = 2 * 86_400_000,
            THIRTY_DAYS = 30 * 86_400_000,
            MAX_BYTES = 8 * 1024;
        let prunedItems = 0;
        this.#tx(() => {
            for (const t of this.listThreads()) {
                const age = nowMs - Date.parse(t.lastActivity ?? t.updatedAt);
                const pruneAll = (Boolean(t.parentThreadId) && age > TWO_DAYS) || age > THIRTY_DAYS;
                const compactedUpTo = t.compactedUpToSeq ?? 0;
                if (!pruneAll && compactedUpTo <= 0) continue;
                for (const row of this.#all(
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
                    this.#run(
                        "UPDATE items SET payload_json = ? WHERE id = ?",
                        JSON.stringify(updated),
                        item.id,
                    );
                    this.#syncItemFts(updated);
                    prunedItems += 1;
                }
            }
        });
        return { prunedItems };
    }
    nextItemSeq = (threadId: string): number =>
        num(
            this.#get(
                "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM items WHERE thread_id = ?",
                threadId,
            )?.max_seq,
        ) + 1;
    computeRollbackDelta(
        threadId: string,
        targetTurnId: string,
    ): { removedTurnIds: string[]; removedItemIds: string[] } {
        const turns = this.listTurns(threadId);
        const idx = turns.findIndex((t) => t.id === targetTurnId);
        if (idx === -1)
            throw new Error(`Turn "${targetTurnId}" not found on thread "${threadId}".`);
        const removedTurnIds = [
            ...turns.slice(idx + 1).map((t) => t.id),
            ...this.listQueuedTurns(threadId).map((t) => t.id),
        ];
        const removedItemIds = removedTurnIds.length
            ? this.#all(
                  `SELECT id FROM items WHERE thread_id = ? AND turn_id IN (${removedTurnIds.map(() => "?").join(", ")})`,
                  threadId,
                  ...removedTurnIds,
              ).map((r) => str(r.id))
            : [];
        return { removedTurnIds, removedItemIds };
    }
    getApproval = (id: string) => this.#getEntity<C.ApprovalRecord>("approvals", id);
    listPendingApprovals = (threadId?: string) =>
        this.#listEntities<C.ApprovalRecord>(
            "approvals",
            [
                ["status", "pending"],
                ["thread_id", threadId],
            ],
            "created_at ASC",
        );
    getQuestion = (id: string) => this.#getEntity<C.UserQuestionRecord>("questions", id);
    listPendingQuestions = (threadId?: string) =>
        this.#listEntities<C.UserQuestionRecord>(
            "questions",
            [
                ["status", "pending"],
                ["thread_id", threadId],
            ],
            "created_at ASC",
        );
    getPermissionRule = (id: string) => this.#getEntity<C.PermissionRule>("permission_rules", id);
    listPermissionRules = (filter?: {
        scope?: C.PermissionRuleScope;
        projectId?: string;
        threadId?: string;
    }) =>
        this.#listEntities<C.PermissionRule>(
            "permission_rules",
            [
                ["scope", filter?.scope],
                ["project_id", filter?.projectId],
                ["thread_id", filter?.threadId],
            ],
            "created_at ASC, rowid ASC",
        );
    listEffectivePermissionRules(projectId: string, threadId: string): C.PermissionRule[] {
        const merged = new Map<string, C.PermissionRule>();
        for (const r of this.getProject(projectId)?.approvalRules ?? []) merged.set(r.id, r);
        for (const row of this.#all(
            "SELECT * FROM permission_rules WHERE (scope = 'project' AND project_id = ?) OR (scope = 'session' AND thread_id = ?) ORDER BY created_at ASC, rowid ASC",
            projectId,
            threadId,
        )) {
            const rule = decodeEntity<C.PermissionRule>(row, SCHEMAS.permission_rules);
            merged.set(rule.id, rule);
        }
        return [...merged.values()];
    }
    upsertPermissionRule(rule: C.PermissionRule): C.PermissionRule {
        this.#upsertEntity("permission_rules", rule);
        return rule;
    }
    deletePermissionRule = (id: string) => this.#deleteBy("permission_rules", "id", id);
    listFavoriteModels = (): C.FavoriteModelRef[] =>
        this.#all(
            "SELECT driver_instance_id, model FROM favorite_models ORDER BY created_at ASC, rowid ASC",
        ).map((r) => ({ driverInstanceId: str(r.driver_instance_id), model: str(r.model) }));
    toggleFavoriteModel(
        driverInstanceId: string,
        model: string,
    ): { added: boolean; favoriteModels: C.FavoriteModelRef[] } {
        const exists = this.#get(
            "SELECT 1 FROM favorite_models WHERE driver_instance_id = ? AND model = ? LIMIT 1",
            driverInstanceId,
            model,
        );
        if (exists) {
            this.#run(
                "DELETE FROM favorite_models WHERE driver_instance_id = ? AND model = ?",
                driverInstanceId,
                model,
            );
        } else {
            this.#run(
                "INSERT INTO favorite_models (driver_instance_id, model, created_at) VALUES (?, ?, ?)",
                driverInstanceId,
                model,
                new Date().toISOString(),
            );
        }
        return { added: !exists, favoriteModels: this.listFavoriteModels() };
    }
    getMemory = (id: string) => this.#getEntity<C.MemoryRecord>("memories", id);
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
        const r = this.#get(
            `SELECT * FROM memories WHERE ${clauses.join(" AND ")} LIMIT 1`,
            ...params,
        );
        return r ? decodeEntity<C.MemoryRecord>(r, SCHEMAS.memories) : undefined;
    }
    searchMemories(query: SearchMemoriesQuery = {}): C.MemoryRecord[] {
        if (query.includeInherited && !query.scope && (query.projectId || query.threadId)) {
            const base = compactObj({ query: query.query, limit: query.limit });
            const byId = new Map<string, C.MemoryRecord>();
            const add = (items: readonly C.MemoryRecord[]) => {
                for (const item of items) byId.set(item.id, item);
            };
            add(this.searchMemories({ scope: "global", ...base }));
            if (query.projectId) {
                add(this.searchMemories({ scope: "project", projectId: query.projectId, ...base }));
                if (!query.threadId) {
                    for (const t of this.listThreads({ projectId: query.projectId })) {
                        add(this.searchMemories({ scope: "thread", threadId: t.id, ...base }));
                    }
                }
            }
            if (query.threadId) {
                add(this.searchMemories({ scope: "thread", threadId: query.threadId, ...base }));
            }
            const sorted = [...byId.values()].sort((a, b) =>
                b.updatedAt.localeCompare(a.updatedAt),
            );
            return query.limit !== undefined ? sorted.slice(0, query.limit) : sorted;
        }
        const limit = Math.min(Math.max(1, query.limit ?? 50), 200);
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        for (const [col, val] of [
            ["m.scope", query.scope],
            ["m.project_id", query.projectId],
            ["m.thread_id", query.threadId],
        ] as const) {
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            }
        }
        const searchText = query.query?.trim() ?? "";
        if (searchText) {
            const ftsExpr = toFtsQuery(searchText);
            if (this.#ftsAvailable && ftsExpr) {
                try {
                    const rows = this.#all(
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
        return this.#all(
            `SELECT m.* FROM memories m ${where} ORDER BY m.updated_at DESC LIMIT ?`,
            ...params,
            limit,
        ).map((r) => decodeEntity<C.MemoryRecord>(r, SCHEMAS.memories));
    }
    listBoardPosts = (sid: string, limit = 50): C.BoardPostRecord[] =>
        this.#all(
            "SELECT * FROM board_posts WHERE sid = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
            sid,
            Math.min(Math.max(1, limit), 200),
        ).map((r) => decodeEntity<C.BoardPostRecord>(r, SCHEMAS.board_posts));
    listDiffComments = (threadId: string) =>
        this.#listEntities<C.DiffCommentRecord>(
            "diff_comments",
            [["thread_id", threadId]],
            "created_at ASC, rowid ASC",
        );
    listDriverConfigs = (): C.DriverInstanceConfig[] =>
        orderDriverConfigs(
            this.#all("SELECT config_json FROM drivers ORDER BY id ASC").map((r) =>
                json<C.DriverInstanceConfig>(r.config_json),
            ),
        );
    getDriverConfig = (id: string): C.DriverInstanceConfig | undefined => {
        const r = this.#get("SELECT config_json FROM drivers WHERE id = ?", id);
        return r ? json<C.DriverInstanceConfig>(r.config_json) : undefined;
    };
    upsertDriverConfig(config: C.DriverInstanceConfig): C.DriverInstanceConfig {
        this.#upsert("drivers", "id", {
            id: config.id,
            config_json: JSON.stringify(config),
            updated_at: new Date().toISOString(),
        });
        if (BUILTIN_DRIVER_IDS.has(config.id)) {
            const del = this.#getDeletedBuiltins();
            if (del.delete(config.id))
                this.#setMeta("deleted_builtin_drivers", JSON.stringify([...del]));
        }
        return config;
    }
    deleteDriverConfig(id: string): boolean {
        const deleted = this.#deleteBy("drivers", "id", id);
        if (deleted && BUILTIN_DRIVER_IDS.has(id)) {
            const del = this.#getDeletedBuiltins();
            del.add(id);
            this.#setMeta("deleted_builtin_drivers", JSON.stringify([...del]));
        }
        return deleted;
    }
    getGlobalSettings(): C.GlobalSettings {
        const row = this.#get(
            "SELECT settings_json, updated_at FROM global_settings WHERE id = ?",
            GLOBAL_SETTINGS_ROW_ID,
        );
        if (!row) return { ...DEFAULT_GLOBAL_SETTINGS };
        try {
            const parsed = JSON.parse(str(row.settings_json)) as Partial<C.GlobalSettings>;
            return mergeGlobalSettings(
                parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined,
                optStr(row.updated_at),
            );
        } catch {
            return mergeGlobalSettings(undefined, optStr(row.updated_at));
        }
    }
    #saveGlobalSettings(raw: Partial<C.GlobalSettings>): C.GlobalSettings {
        const updatedAt = new Date().toISOString();
        const next = mergeGlobalSettings(raw, updatedAt);
        this.#upsert("global_settings", "id", {
            id: GLOBAL_SETTINGS_ROW_ID,
            settings_json: JSON.stringify(next),
            updated_at: updatedAt,
        });
        return next;
    }
    updateGlobalSettings = (patch: C.GlobalSettingsPatch): C.GlobalSettings =>
        this.#saveGlobalSettings({ ...this.getGlobalSettings(), ...patch });
    resetGlobalSettings = (): C.GlobalSettings => this.#saveGlobalSettings(DEFAULT_GLOBAL_SETTINGS);
    listBotConfigs = (): C.BotConfigRecord[] =>
        this.#all("SELECT config_json FROM bots ORDER BY created_at ASC, id ASC").map((r) =>
            json<C.BotConfigRecord>(r.config_json),
        );
    getBotConfig = (id: string): C.BotConfigRecord | undefined => {
        const r = this.#get("SELECT config_json FROM bots WHERE id = ?", id);
        return r ? json<C.BotConfigRecord>(r.config_json) : undefined;
    };
    upsertBotConfig(config: C.BotConfigRecord): C.BotConfigRecord {
        this.#upsert(
            "bots",
            "id",
            {
                id: config.id,
                config_json: JSON.stringify(config),
                created_at: config.createdAt,
                updated_at: config.updatedAt,
            },
            ["created_at"],
        );
        return config;
    }
    deleteBotConfig = (id: string) => this.#deleteBy("bots", "id", id);
    listTriggers = (filter?: { threadId?: string; enabled?: boolean; callbackId?: string }) =>
        this.#listEntities<C.TriggerRecord>(
            "triggers",
            [
                ["thread_id", filter?.threadId],
                ["enabled", filter?.enabled !== undefined ? (filter.enabled ? 1 : 0) : undefined],
                ["callback_id", filter?.callbackId],
            ],
            "created_at ASC, id ASC",
        );
    getTrigger = (id: string) => this.#getEntity<C.TriggerRecord>("triggers", id);
    findTriggersByCallbackId = (callbackId: string) =>
        this.listTriggers({ callbackId, enabled: true });
    upsertTrigger(r: C.TriggerRecord): C.TriggerRecord {
        this.#upsertEntity("triggers", r);
        return r;
    }
    deleteTrigger = (id: string) => this.#deleteBy("triggers", "id", id);
    markTriggerFired(
        id: string,
        opts: {
            readonly triggeredAt: string;
            readonly nextFireAt?: string | null;
            readonly disableOnce?: boolean;
            readonly forceWhenDisabled?: boolean;
        },
    ): C.TriggerRecord | undefined {
        const where = opts.forceWhenDisabled ? "id = ?" : "id = ? AND enabled = 1";
        const res = this.#run(
            `UPDATE triggers SET enabled = CASE WHEN once = 1 AND ? = 1 THEN 0 ELSE enabled END,
             last_triggered_at = ?, next_fire_at = ?, trigger_count = trigger_count + 1,
             last_error = NULL, updated_at = ? WHERE ${where}`,
            opts.disableOnce === false ? 0 : 1,
            opts.triggeredAt,
            opts.nextFireAt ?? null,
            opts.triggeredAt,
            id,
        );
        return num(res.changes) > 0 ? this.getTrigger(id) : undefined;
    }
    #updateTriggerCol(id: string, col: string, val: string | null): C.TriggerRecord | undefined {
        const res = this.#run(
            `UPDATE triggers SET ${col} = ?, updated_at = ? WHERE id = ?`,
            val,
            new Date().toISOString(),
            id,
        );
        return num(res.changes) > 0 ? this.getTrigger(id) : undefined;
    }
    updateTriggerNextFireAt = (id: string, nextFireAt: string | null) =>
        this.#updateTriggerCol(id, "next_fire_at", nextFireAt);
    updateTriggerError = (id: string, lastError: string | null) =>
        this.#updateTriggerCol(id, "last_error", lastError);
    listChannelBindings = (filter?: { threadId?: string; channelId?: string }) =>
        this.#listEntities<C.SessionChannelBinding>(
            "channel_bindings",
            [
                ["thread_id", filter?.threadId],
                ["channel_id", filter?.channelId],
            ],
            "created_at ASC, id ASC",
        );
    getChannelBinding = (id: string) =>
        this.#getEntity<C.SessionChannelBinding>("channel_bindings", id);
    upsertChannelBinding(r: C.SessionChannelBinding): C.SessionChannelBinding {
        this.#upsertEntity("channel_bindings", r);
        return r;
    }
    deleteChannelBinding = (id: string) => this.#deleteBy("channel_bindings", "id", id);
    deleteChannelBindingsByChannel = (channelId: string) =>
        num(this.#run("DELETE FROM channel_bindings WHERE channel_id = ?", channelId).changes);
    getIdempotentResult = (key: string): C.JsonValue | undefined => {
        const r = this.#get("SELECT result_json FROM idempotency_keys WHERE key = ?", key);
        return r ? json<C.JsonValue>(r.result_json) : undefined;
    };
    setIdempotentResult(key: string, result: C.JsonValue): void {
        this.#run(
            "INSERT INTO idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
            key,
            JSON.stringify(result),
            new Date().toISOString(),
        );
    }
    recoverInterruptedRuns(): { recoveredTurns: number; recoveredThreads: number } {
        const ph = ACTIVE_RUN_STATES.map(() => "?").join(", ");
        const now = new Date().toISOString();
        const emitFor = (threadId: string, ev: C.HarnessEvent) => {
            const t = this.getThread(threadId);
            this.appendEvent(ev, { projectId: t?.projectId, sid: t?.sid, threadId });
        };
        for (const a of this.listPendingApprovals())
            emitFor(a.threadId, {
                type: "approval.resolved",
                approval: {
                    ...a,
                    status: "expired",
                    reason: "Daemon restarted before approval was resolved",
                    resolvedAt: now,
                },
            });
        for (const q of this.listPendingQuestions())
            emitFor(q.threadId, {
                type: "question.resolved",
                question: { ...q, status: "cancelled", resolvedAt: now },
            });
        for (const r of this.#all("SELECT * FROM queued_turns ORDER BY rowid ASC")) {
            const qt = decodeEntity<C.TurnRecord>(r, SCHEMAS.queued_turns);
            emitFor(qt.threadId, {
                type: "turn.dequeued",
                threadId: qt.threadId,
                turnId: qt.id,
                reason: "cancelled",
            });
        }
        const recoveredTurns = new Set<string>();
        const touched = new Set<string>();
        const lostByThread = new Map<string, string[]>();
        const recordLost = (tid: string, line: string) =>
            (lostByThread.get(tid) ?? lostByThread.set(tid, []).get(tid)!).push(line);
        for (const r of this.#all(
            `SELECT * FROM turns WHERE state IN (${ph})`,
            ...ACTIVE_RUN_STATES,
        )) {
            const t = decodeEntity<C.TurnRecord>(r, SCHEMAS.turns);
            recoveredTurns.add(t.id);
            touched.add(t.threadId);
            recordLost(t.threadId, `Active turn interrupted: "${t.inputText.trim().slice(0, 80)}"`);
            const th = this.getThread(t.threadId);
            if (th?.parentThreadId) recordLost(th.parentThreadId, `Running child agent ${th.path}`);
            emitFor(t.threadId, {
                type: "turn.state_changed",
                threadId: t.threadId,
                turnId: t.id,
                state: "interrupted",
                error: "Daemon restarted while turn was active",
            });
        }
        for (const r of this.#all(
            "SELECT payload_json FROM items WHERE kind IN ('assistant_message', 'thinking', 'tool_call') AND (payload_json LIKE '%\"streaming\":true%' OR payload_json LIKE '%\"status\":\"running\"%')",
        )) {
            const item = json<C.StepItem>(r.payload_json);
            const turnId = item.turnId ?? this.getThread(item.threadId)?.lastTurnId ?? "recovery";
            if ((item.kind === "assistant_message" || item.kind === "thinking") && item.streaming) {
                touched.add(item.threadId);
                emitFor(item.threadId, {
                    type: "item.delta",
                    threadId: item.threadId,
                    turnId,
                    itemId: item.id,
                    field: "text",
                    streaming: false,
                });
            } else if (item.kind === "tool_call" && item.status === "running") {
                touched.add(item.threadId);
                emitFor(item.threadId, {
                    type: "item.delta",
                    threadId: item.threadId,
                    turnId,
                    itemId: item.id,
                    field: "output",
                    status: "cancelled",
                    error: "Daemon restarted while tool was running",
                });
            }
        }
        const orphanThreads = this.#all(
            `SELECT * FROM threads WHERE run_state IN (${ph})`,
            ...ACTIVE_RUN_STATES,
        );
        const orphanSet = new Set<string>();
        for (const r of orphanThreads) {
            const t = decodeEntity<C.ThreadRecord>(r, SCHEMAS.threads);
            orphanSet.add(t.id);
            touched.add(t.id);
            if (!lostByThread.has(t.id)) recordLost(t.id, `Thread "${t.path}" was ${t.runState}`);
            if (t.parentThreadId) recordLost(t.parentThreadId, `Running child agent ${t.path}`);
        }
        for (const tid of new Set([...orphanSet, ...lostByThread.keys()])) {
            const t = this.getThread(tid);
            if (!t) continue;
            const isOrphan = orphanSet.has(tid);
            this.appendEvent(
                {
                    type: "thread.updated",
                    thread: {
                        ...t,
                        runState: isOrphan ? "interrupted" : t.runState,
                        pendingApprovalCount: isOrphan ? 0 : t.pendingApprovalCount,
                        ...compactObj({
                            restartNote:
                                formatRestartNote(lostByThread.get(tid) ?? []) ?? t.restartNote,
                        }),
                        updatedAt: now,
                    },
                },
                { projectId: t.projectId, sid: t.sid, threadId: t.id },
            );
        }
        return {
            recoveredTurns: recoveredTurns.size,
            recoveredThreads: Math.max(orphanThreads.length, touched.size),
        };
    }
    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#listeners.clear();
        this.#db.close();
    }

    // ---- Low-level SQLite Helpers ----

    #run(sql: string, ...params: SQLInputValue[]) {
        return this.#db.prepare(sql).run(...params);
    }
    #get(sql: string, ...params: SQLInputValue[]): DbRow | undefined {
        return this.#db.prepare(sql).get(...params) as DbRow | undefined;
    }
    #all(sql: string, ...params: SQLInputValue[]): DbRow[] {
        return this.#db.prepare(sql).all(...params) as DbRow[];
    }
    #deleteBy(table: string, col: string, val: SQLInputValue): boolean {
        return num(this.#run(`DELETE FROM ${table} WHERE ${col} = ?`, val).changes) > 0;
    }
    #setMeta(key: string, value: string): void {
        this.#run(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            key,
            value,
        );
    }
    #tx(fn: () => void): void {
        this.#db.exec("BEGIN IMMEDIATE");
        try {
            fn();
            this.#db.exec("COMMIT");
        } catch (err) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // ignore
            }
            throw err;
        }
    }
    #upsert(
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
        this.#run(
            `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) ON CONFLICT(${pk}) DO UPDATE SET ${updates.join(", ")}`,
            ...names.map((n) => cols[n]!),
        );
    }
    #upsertEntity(table: SchemaTable, entity: object): void {
        const schema: EntitySchema = SCHEMAS[table];
        this.#upsert(table, schema.pk, encodeEntity(entity, schema), schema.skip, schema.custom);
    }
    #getEntity<T>(table: SchemaTable, id: string): T | undefined {
        const schema: EntitySchema = SCHEMAS[table];
        const r = this.#get(`SELECT * FROM ${table} WHERE ${schema.pk} = ?`, id);
        return r ? decodeEntity<T>(r, schema) : undefined;
    }
    #listEntities<T>(
        table: SchemaTable,
        filters: ReadonlyArray<[string, SQLInputValue | undefined]>,
        orderBy: string,
    ): T[] {
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        for (const [col, val] of filters) {
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            }
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const schema: EntitySchema = SCHEMAS[table];
        return this.#all(`SELECT * FROM ${table} ${where} ORDER BY ${orderBy}`, ...params).map(
            (r) => decodeEntity<T>(r, schema),
        );
    }

    // ---- Schema, Meta & Migrations ----

    #initSchema(): void {
        this.#db.exec(SCHEMA_DDL);
        const colsByTable = new Map<string, Set<string>>();
        for (const [table, col, def] of COLUMN_MIGRATIONS) {
            let cols = colsByTable.get(table);
            if (!cols) {
                cols = new Set(this.#all(`PRAGMA table_info(${table})`).map((r) => str(r.name)));
                colsByTable.set(table, cols);
            }
            if (!cols.has(col)) {
                this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
                cols.add(col);
            }
        }
        try {
            this.#db.exec(
                "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, mem_key, title, content, tags); CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(item_id UNINDEXED, thread_id UNINDEXED, text);",
            );
            this.#ftsAvailable = true;
            this.#backfillItemsFts();
        } catch {
            this.#ftsAvailable = false;
        }
    }
    #syncItemFts(item: C.StepItem): void {
        if (!this.#ftsAvailable) return;
        this.#run("DELETE FROM items_fts WHERE item_id = ?", item.id);
        const text = extractItemIndexText(item).trim();
        if (text)
            this.#run(
                "INSERT INTO items_fts (item_id, thread_id, text) VALUES (?, ?, ?)",
                item.id,
                item.threadId,
                text,
            );
    }
    #backfillItemsFts(): void {
        if (!this.#ftsAvailable || this.#get("SELECT 1 FROM items_fts LIMIT 1")) return;
        const rows = this.#all("SELECT payload_json FROM items");
        if (rows.length)
            this.#tx(() => {
                for (const r of rows) this.#syncItemFts(json<C.StepItem>(r.payload_json));
            });
    }
    #loadMeta(): void {
        const logRow = this.#get("SELECT value FROM meta WHERE key = 'event_log_id'");
        this.#eventLogId = optStr(logRow?.value) ?? randomUUID();
        if (!optStr(logRow?.value)) this.#setMeta("event_log_id", this.#eventLogId);
        const metaSeq =
            Number.parseInt(
                str(this.#get("SELECT value FROM meta WHERE key = 'last_seq'")?.value),
                10,
            ) || 0;
        const maxSeq = num(
            this.#get("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")?.max_seq,
        );
        this.#seq = Math.max(metaSeq, maxSeq);
    }
    #getDeletedBuiltins(): Set<string> {
        const parsed = optJson<unknown>(
            this.#get("SELECT value FROM meta WHERE key = 'deleted_builtin_drivers'")?.value,
        );
        return new Set(
            Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [],
        );
    }
    #seedDefaultDrivers(env: Readonly<Record<string, string | undefined>>): void {
        const existing = new Set(this.#all("SELECT id FROM drivers").map((r) => str(r.id)));
        const deleted = this.#getDeletedBuiltins();
        const now = new Date().toISOString();
        for (const cfg of buildDefaultDriverConfigs(env)) {
            if (deleted.has(cfg.id)) continue;
            if (existing.has(cfg.id)) {
                if (cfg.id === "native-default" && cfg.apiProtocol !== "mock") {
                    const stored = this.getDriverConfig("native-default");
                    if (
                        stored?.apiProtocol === "mock" &&
                        !stored.apiBaseUrl &&
                        (stored.model === "native-mock" || !stored.model) &&
                        stored.name === "Native Agent (Default)"
                    ) {
                        this.#run(
                            "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                            JSON.stringify(cfg),
                            now,
                            cfg.id,
                        );
                    }
                }
                continue;
            }
            this.#run(
                "INSERT INTO drivers (id, config_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING",
                cfg.id,
                JSON.stringify(cfg),
                now,
            );
        }
    }
    #migrateBuiltinDriverGlobalDefaults(): void {
        if (this.#get("SELECT value FROM meta WHERE key = ?", MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1))
            return;
        const now = new Date().toISOString();
        this.#tx(() => {
            for (const id of BUILTIN_DRIVER_IDS) {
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
                this.#run(
                    "UPDATE drivers SET config_json = ?, updated_at = ? WHERE id = ?",
                    JSON.stringify(next),
                    now,
                    id,
                );
            }
            this.#setMeta(MIGRATION_DRIVER_GLOBAL_DEFAULTS_V1, "1");
        });
    }
    #deriveScope(ev: C.HarnessEvent, explicit: EventScope): EventScope {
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
                ev.type === "thread.created" || ev.type === "thread.updated"
                    ? obj.id
                    : obj.threadId;
        } else if (typeof r.threadId === "string") threadId ??= r.threadId;
        return { projectId, sid, threadId };
    }
    #applyRollbackDeletion(
        threadId: string,
        targetTurnId: string,
        removedTurnIds: readonly string[],
        removedItemIds: readonly string[],
        ts: string,
    ): void {
        for (const id of removedItemIds) {
            this.#run("DELETE FROM items WHERE thread_id = ? AND id = ?", threadId, id);
            if (this.#ftsAvailable) this.#run("DELETE FROM items_fts WHERE item_id = ?", id);
        }
        for (const tid of removedTurnIds) {
            if (this.#ftsAvailable)
                this.#run(
                    "DELETE FROM items_fts WHERE item_id IN (SELECT id FROM items WHERE thread_id = ? AND turn_id = ?)",
                    threadId,
                    tid,
                );
            this.#run("DELETE FROM items WHERE thread_id = ? AND turn_id = ?", threadId, tid);
            this.#run("DELETE FROM turns WHERE thread_id = ? AND id = ?", threadId, tid);
            this.#run("DELETE FROM queued_turns WHERE thread_id = ? AND id = ?", threadId, tid);
        }
        this.#run(
            "UPDATE threads SET last_turn_id = ?, run_state = 'idle', updated_at = ? WHERE id = ?",
            targetTurnId || null,
            ts,
            threadId,
        );
    }
    #deleteThreadCascade(threadId: string): void {
        if (this.#ftsAvailable) {
            for (const r of this.#all("SELECT id FROM memories WHERE thread_id = ?", threadId)) {
                this.#run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
            }
            this.#run("DELETE FROM items_fts WHERE thread_id = ?", threadId);
        }
        for (const table of [
            "items",
            "turns",
            "queued_turns",
            "approvals",
            "questions",
            "diff_comments",
            "permission_rules",
            "memories",
            "triggers",
            "channel_bindings",
        ]) {
            this.#run(`DELETE FROM ${table} WHERE thread_id = ?`, threadId);
        }
        this.#run("DELETE FROM threads WHERE id = ?", threadId);
    }
    #applyProjection(event: C.HarnessEvent, env: C.StoredEventEnvelope): void {
        switch (event.type) {
            case "project.upserted":
                this.#upsertEntity("projects", event.project);
                return;
            case "project.deleted":
                for (const r of this.#all(
                    "SELECT id FROM threads WHERE project_id = ?",
                    event.projectId,
                ))
                    this.#deleteThreadCascade(str(r.id));
                for (const r of this.#all(
                    "SELECT sid FROM sessions WHERE project_id = ?",
                    event.projectId,
                ))
                    this.#run("DELETE FROM board_posts WHERE sid = ?", str(r.sid));
                if (this.#ftsAvailable) {
                    for (const r of this.#all(
                        "SELECT id FROM memories WHERE project_id = ?",
                        event.projectId,
                    ))
                        this.#run("DELETE FROM memories_fts WHERE memory_id = ?", str(r.id));
                }
                for (const t of ["sessions", "memories", "permission_rules"]) {
                    this.#run(`DELETE FROM ${t} WHERE project_id = ?`, event.projectId);
                }
                this.#run("DELETE FROM projects WHERE id = ?", event.projectId);
                return;
            case "session.created":
            case "session.updated":
                this.#upsertEntity("sessions", event.session);
                return;
            case "thread.created":
            case "thread.updated":
                this.#upsertEntity("threads", event.thread);
                return;
            case "thread.terminated":
                this.#run(
                    "UPDATE threads SET lifecycle = 'terminated', run_state = CASE WHEN run_state IN ('queued','starting','running','waiting_approval','settling') THEN 'aborted' ELSE run_state END, updated_at = ? WHERE id = ?",
                    env.timestamp,
                    event.threadId,
                );
                this.#run("DELETE FROM queued_turns WHERE thread_id = ?", event.threadId);
                return;
            case "thread.deleted":
                this.#deleteThreadCascade(event.threadId);
                return;
            case "thread.rolled_back":
                this.#applyRollbackDeletion(
                    event.threadId,
                    event.targetTurnId,
                    event.removedTurnIds,
                    event.removedItemIds,
                    env.timestamp,
                );
                return;
            case "turn.queued":
                this.#upsertEntity("queued_turns", event.turn);
                return;
            case "turn.dequeued":
                if (event.reason === "edited" && event.newInputText !== undefined) {
                    this.#run(
                        "UPDATE queued_turns SET input_text = ? WHERE id = ? AND thread_id = ?",
                        event.newInputText,
                        event.turnId,
                        event.threadId,
                    );
                } else {
                    this.#run(
                        "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                        event.turnId,
                        event.threadId,
                    );
                }
                return;
            case "turn.started":
                this.#run(
                    "DELETE FROM queued_turns WHERE id = ? AND thread_id = ?",
                    event.turn.id,
                    event.turn.threadId,
                );
                this.#upsertEntity("turns", event.turn);
                this.#run(
                    "UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?, updated_at = ? WHERE id = ?",
                    event.turn.state,
                    event.turn.id,
                    event.turn.startedAt,
                    env.timestamp,
                    event.turn.threadId,
                );
                return;
            case "turn.state_changed": {
                const done = ["completed", "failed", "aborted", "interrupted"].includes(
                    event.state,
                );
                this.#run(
                    "UPDATE turns SET state = ?, error = COALESCE(?, error), finished_at = COALESCE(?, finished_at) WHERE id = ?",
                    event.state,
                    event.error ?? null,
                    done ? env.timestamp : null,
                    event.turnId,
                );
                this.#run(
                    "UPDATE threads SET run_state = ?, last_turn_id = ?, updated_at = ? WHERE id = ?",
                    event.state,
                    event.turnId,
                    env.timestamp,
                    event.threadId,
                );
                return;
            }
            case "turn.completed": {
                const t = event.turn;
                this.#run(
                    "UPDATE turns SET state = ?, checkpoint_ref = COALESCE(?, checkpoint_ref), error = ?, token_usage_json = COALESCE(?, token_usage_json), finished_at = ? WHERE id = ?",
                    t.state,
                    t.checkpointRef ?? null,
                    t.error ?? null,
                    toJsonCol(t.tokenUsage),
                    t.finishedAt ?? env.timestamp,
                    t.id,
                );
                // All drivers (including Claude StreamJson & Anthropic ModelChannel) already
                // include cached tokens inside `inputTokens`, so do not add `cachedTokens` twice.
                const delta = t.tokenUsage
                    ? (t.tokenUsage.totalTokens ??
                      t.tokenUsage.inputTokens + t.tokenUsage.outputTokens)
                    : 0;
                this.#run(
                    `UPDATE threads SET run_state = ?, last_turn_id = ?, last_activity = ?,
                     total_tokens = CASE WHEN ? > 0 THEN COALESCE(total_tokens, 0) + ? ELSE total_tokens END,
                     latest_input_tokens = COALESCE(?, latest_input_tokens),
                     latest_cached_tokens = COALESCE(?, latest_cached_tokens),
                     latest_output_tokens = COALESCE(?, latest_output_tokens),
                     prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at),
                     updated_at = ? WHERE id = ?`,
                    t.state,
                    t.id,
                    t.finishedAt ?? env.timestamp,
                    delta,
                    delta,
                    t.tokenUsage?.inputTokens ?? null,
                    t.tokenUsage?.cachedTokens ?? null,
                    t.tokenUsage?.outputTokens ?? null,
                    t.tokenUsage?.promptCacheExpiresAt ?? null,
                    env.timestamp,
                    t.threadId,
                );
                return;
            }
            case "item.appended":
                this.#run(
                    "INSERT INTO items (id, thread_id, turn_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json",
                    event.item.id,
                    event.item.threadId,
                    event.item.turnId ?? null,
                    event.item.seq,
                    event.item.kind,
                    JSON.stringify(event.item),
                    event.item.createdAt,
                );
                this.#syncItemFts(event.item);
                this.#run(
                    "UPDATE threads SET last_activity = ?, updated_at = ? WHERE id = ?",
                    env.timestamp,
                    env.timestamp,
                    event.item.threadId,
                );
                return;
            case "item.delta": {
                const row = this.#get("SELECT payload_json FROM items WHERE id = ?", event.itemId);
                if (row) {
                    const updated = applyItemDelta(json<C.StepItem>(row.payload_json), event);
                    this.#run(
                        "UPDATE items SET payload_json = ? WHERE id = ?",
                        JSON.stringify(updated),
                        event.itemId,
                    );
                    if (
                        event.streaming === false ||
                        event.status !== undefined ||
                        event.field === "text" ||
                        event.field === "output"
                    )
                        this.#syncItemFts(updated);
                }
                return;
            }
            case "approval.requested":
                this.#upsertEntity("approvals", event.approval);
                this.#syncPendingApprovalCount(event.approval.threadId, env.timestamp);
                return;
            case "approval.resolved": {
                const a = event.approval;
                const resolvedAt = a.resolvedAt ?? env.timestamp;
                this.#run(
                    "UPDATE approvals SET status = ?, decision = ?, reason = ?, resolved_at = ? WHERE id = ?",
                    a.status,
                    a.decision ?? null,
                    a.reason ?? null,
                    resolvedAt,
                    a.id,
                );
                this.#syncPendingApprovalCount(a.threadId, env.timestamp);
                for (const r of this.#all(
                    "SELECT id, payload_json FROM items WHERE thread_id = ? AND kind = 'approval'",
                    a.threadId,
                )) {
                    const item = json<C.StepItem>(r.payload_json);
                    if (item.kind === "approval" && item.approvalId === a.id) {
                        this.#run(
                            "UPDATE items SET payload_json = ? WHERE id = ?",
                            JSON.stringify({
                                ...item,
                                status: a.status,
                                ...compactObj({ decision: a.decision }),
                                resolvedAt,
                            }),
                            item.id,
                        );
                    }
                }
                return;
            }
            case "question.requested":
                return this.#upsertEntity("questions", event.question);
            case "question.resolved":
                this.#run(
                    "UPDATE questions SET status = ?, selected_option_ids_json = ?, answer = ?, answer_attachments_json = ?, resolved_at = ? WHERE id = ?",
                    event.question.status,
                    toJsonCol(event.question.selectedOptionIds),
                    event.question.answer ?? null,
                    toJsonCol(event.question.answerAttachments),
                    event.question.resolvedAt ?? env.timestamp,
                    event.question.id,
                );
                return;
            case "memory.upserted":
                this.#upsertEntity("memories", event.memory);
                if (this.#ftsAvailable) {
                    this.#run("DELETE FROM memories_fts WHERE memory_id = ?", event.memory.id);
                    this.#run(
                        "INSERT INTO memories_fts (memory_id, mem_key, title, content, tags) VALUES (?, ?, ?, ?, ?)",
                        event.memory.id,
                        event.memory.key,
                        event.memory.title,
                        event.memory.content,
                        event.memory.tags.join(" "),
                    );
                }
                return;
            case "memory.deleted":
                this.#run("DELETE FROM memories WHERE id = ?", event.memoryId);
                if (this.#ftsAvailable)
                    this.#run("DELETE FROM memories_fts WHERE memory_id = ?", event.memoryId);
                return;
            case "board.posted":
                return this.#upsertEntity("board_posts", event.post);
            case "checkpoint.recorded":
                this.#run(
                    "UPDATE turns SET checkpoint_ref = ? WHERE id = ?",
                    event.checkpointRef,
                    event.turnId,
                );
                return;
            case "diff.comment_added":
                return this.#upsertEntity("diff_comments", event.comment);
            case "diff.comment_resolved":
            case "diff.comment_updated":
                this.#run(
                    `UPDATE diff_comments SET ${event.type === "diff.comment_resolved" ? "resolved" : "body"} = ? WHERE id = ? AND thread_id = ?`,
                    event.type === "diff.comment_resolved" ? (event.resolved ? 1 : 0) : event.body,
                    event.commentId,
                    event.threadId,
                );
                return;
            case "diff.comment_deleted":
                this.#run(
                    "DELETE FROM diff_comments WHERE id = ? AND thread_id = ?",
                    event.commentId,
                    event.threadId,
                );
                return;
            case "permissions.updated":
                if (
                    event.threadId &&
                    (event.approvalProfile !== undefined || event.boundary !== undefined)
                ) {
                    this.#run(
                        "UPDATE threads SET approval_profile = COALESCE(?, approval_profile), capability_boundary_json = COALESCE(?, capability_boundary_json), updated_at = ? WHERE id = ?",
                        event.approvalProfile ?? null,
                        toJsonCol(event.boundary),
                        env.timestamp,
                        event.threadId,
                    );
                }
                return;
            case "thread.commands_updated":
            case "thread.plan_updated":
                this.#run(
                    `UPDATE threads SET ${event.type === "thread.commands_updated" ? "available_commands_json" : "plan_steps_json"} = ?, updated_at = ? WHERE id = ?`,
                    JSON.stringify(
                        event.type === "thread.commands_updated" ? event.commands : event.steps,
                    ),
                    env.timestamp,
                    event.threadId,
                );
                return;
            case "thread.usage_updated":
                this.#run(
                    "UPDATE threads SET context_window = COALESCE(?, context_window), total_tokens = COALESCE(?, total_tokens), latest_input_tokens = COALESCE(?, latest_input_tokens), latest_cached_tokens = COALESCE(?, latest_cached_tokens), latest_output_tokens = COALESCE(?, latest_output_tokens), prompt_cache_expires_at = COALESCE(?, prompt_cache_expires_at), updated_at = ? WHERE id = ?",
                    event.contextWindow ?? null,
                    event.totalTokens ?? null,
                    event.latestInputTokens ?? null,
                    event.latestCachedTokens ?? null,
                    event.latestOutputTokens ?? null,
                    event.promptCacheExpiresAt ?? null,
                    env.timestamp,
                    event.threadId,
                );
                return;
            default:
                return;
        }
    }
    #syncPendingApprovalCount(threadId: string, ts: string): void {
        const cnt = num(
            this.#get(
                "SELECT COUNT(*) AS cnt FROM approvals WHERE thread_id = ? AND status = 'pending'",
                threadId,
            )?.cnt,
        );
        this.#run(
            "UPDATE threads SET pending_approval_count = ?, updated_at = ? WHERE id = ?",
            cnt,
            ts,
            threadId,
        );
    }
    #rowToEnvelope = (r: DbRow): C.StoredEventEnvelope => ({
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
}
