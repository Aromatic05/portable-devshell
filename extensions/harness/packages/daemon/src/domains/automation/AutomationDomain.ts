import { randomBytes, randomUUID } from "node:crypto";

import {
    compactObject,
    type ChangeEventEnvelope,
    type InteractMode,
    type JsonValue,
    type TriggerActiveHours,
    type TriggerKind,
    type TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { Cron } from "croner";

import {
    asObj,
    clampLimit,
    colStr,
    commitDomainTx,
    optBool,
    optNum,
    optStr,
    pickNullable,
    rawStr,
    reqStr,
    safeTokenEquals,
    toolError,
    toolJson,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import type {
    ToolCallContext,
    ToolDomainRegistration,
    ToolExecutionResult,
} from "../../gateways/mcp/ToolRegistry.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MIN_INTERVAL_MS = 1_000;
const HARD_MIN_INTERVAL_MS = 10;
const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MAX_WAIT_TIMEOUT_MS = 3_600_000;
const MAX_CHAIN_DEPTH = 3;
const LOOP_WINDOW_MS = 60_000;
const MAX_FIRES_PER_WINDOW = 10;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_TZ_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;
const ANCHOR_KEYS =
    "session,thread,turn,item,interaction,post,comment,pr,trigger,inbox,binding,persona".split(",");

const EVENT_WAIT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["eventKinds"],
    properties: {
        eventKinds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32 },
        threadId: { type: "string" },
        timeoutMs: { type: "integer", minimum: 100, maximum: MAX_WAIT_TIMEOUT_MS },
    },
};

const triggerManageSchema = (minIntervalMs: number): Record<string, unknown> => ({
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
        action: { type: "string", enum: ["list", "get", "create", "update", "delete"] },
        id: { type: "string" },
        name: { type: "string" },
        kind: { type: "string", enum: ["cron", "interval", "event", "callback", "at"] },
        enabled: { type: "boolean" },
        cronExpression: { type: "string" },
        intervalMs: { type: "integer", minimum: minIntervalMs },
        eventType: { type: "string" },
        at: { type: "string" },
        timezone: { type: ["string", "null"] },
        activeHours: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["start", "end"],
            properties: {
                start: { type: "string" },
                end: { type: "string" },
            },
        },
        idleOnly: { type: "boolean" },
        silentWhenOk: { type: "boolean" },
        bindingId: { type: ["string", "null"] },
        staticText: { type: ["string", "null"] },
        once: { type: "boolean" },
        prompt: { type: "string" },
        isolated: { type: "boolean" },
        threadId: { type: ["string", "null"] },
    },
});

const UPSERT_TRIGGER_SQL = `INSERT INTO triggers (
    id, session_id, thread_id, name, kind, enabled, cron_expression, interval_ms, event_type,
    callback_token, callback_secret, task_id, prompt, isolated, once, delivery_mode,
    at_iso, timezone, active_hours_json, idle_only, silent_when_ok, binding_id, static_text,
    last_fired_at, next_fire_at, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    thread_id = excluded.thread_id, name = excluded.name, enabled = excluded.enabled,
    cron_expression = excluded.cron_expression, interval_ms = excluded.interval_ms,
    event_type = excluded.event_type, callback_token = excluded.callback_token,
    callback_secret = excluded.callback_secret, task_id = excluded.task_id,
    prompt = excluded.prompt, isolated = excluded.isolated,
    once = excluded.once, delivery_mode = excluded.delivery_mode,
    at_iso = excluded.at_iso, timezone = excluded.timezone,
    active_hours_json = excluded.active_hours_json, idle_only = excluded.idle_only,
    silent_when_ok = excluded.silent_when_ok, binding_id = excluded.binding_id,
    static_text = excluded.static_text,
    next_fire_at = excluded.next_fire_at, updated_at = excluded.updated_at`;

export interface AutomationDispatchInput {
    readonly triggerId: string;
    readonly triggerName: string;
    readonly runId: string;
    readonly parentRunId?: string;
    readonly chainDepth: number;
    readonly sessionId: string;
    readonly threadId?: string;
    readonly prompt: string;
    readonly isolated: boolean;
    readonly deliveryMode: InteractMode;
    readonly silentWhenOk?: boolean;
    readonly bindingId?: string;
    readonly staticText?: string;
    /** R13 invariant: isolated automation runs NEVER wake/poke the parent thread. */
    readonly wakeParent: false;
    readonly event?: ChangeEventEnvelope;
    readonly callbackPayload?: JsonValue;
}

export type AutomationDispatchPromptFn = (
    input: AutomationDispatchInput,
) => void | Promise<unknown>;

export interface AutomationDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly dispatchPrompt?: AutomationDispatchPromptFn;
    readonly isSessionBusy?: (sessionId: string, threadId?: string) => boolean;
    readonly resolveOriginBindingId?: (sessionId: string, threadId?: string) => string | undefined;
    readonly validateBindingId?: (sessionId: string, bindingId: string) => boolean;
    readonly onError?: (error: unknown, context: string) => void;
    readonly now?: () => number;
    readonly minIntervalMs?: number;
}

export interface ListTriggersFilter {
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly kind?: TriggerKind;
    readonly enabled?: boolean;
    readonly limit?: number;
}

export interface CreateTriggerInput {
    readonly id?: string;
    readonly sessionId: string;
    readonly threadId?: string;
    readonly name: string;
    readonly kind: TriggerKind;
    readonly enabled?: boolean;
    readonly cronExpression?: string;
    readonly intervalMs?: number;
    readonly eventType?: string;
    readonly callbackToken?: string;
    readonly callbackSecret?: string;
    readonly taskId?: string;
    readonly prompt: string;
    readonly isolated?: boolean;
    readonly once?: boolean;
    readonly deliveryMode?: InteractMode;
    readonly at?: string;
    readonly timezone?: string;
    readonly activeHours?: TriggerActiveHours;
    readonly idleOnly?: boolean;
    readonly silentWhenOk?: boolean;
    readonly bindingId?: string;
    readonly staticText?: string;
}

export interface UpdateTriggerInput {
    readonly name?: string;
    readonly enabled?: boolean;
    readonly threadId?: string | null;
    readonly cronExpression?: string | null;
    readonly intervalMs?: number | null;
    readonly eventType?: string | null;
    readonly callbackToken?: string | null;
    readonly callbackSecret?: string | null;
    readonly taskId?: string | null;
    readonly prompt?: string;
    readonly isolated?: boolean;
    readonly once?: boolean;
    readonly deliveryMode?: InteractMode;
    readonly at?: string | null;
    readonly timezone?: string | null;
    readonly activeHours?: TriggerActiveHours | null;
    readonly idleOnly?: boolean;
    readonly silentWhenOk?: boolean;
    readonly bindingId?: string | null;
    readonly staticText?: string | null;
}

export interface EventWaitOptions {
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly eventKinds?: readonly string[];
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export interface EventWaitResult {
    readonly matched: boolean;
    readonly timedOut: boolean;
    readonly aborted: boolean;
    readonly event?: ChangeEventEnvelope;
}

export interface CallbackResult {
    readonly ok: boolean;
    readonly status: number;
    readonly triggerId?: string;
    readonly sessionId?: string;
    readonly firedAt?: string;
    readonly error?: string;
}

type TriggerCfg = Pick<
    CreateTriggerInput,
    | "cronExpression"
    | "intervalMs"
    | "eventType"
    | "callbackToken"
    | "callbackSecret"
    | "taskId"
    | "at"
>;

interface TriggerWrite extends TriggerCfg {
    readonly id: string;
    readonly sessionId: string;
    readonly threadId: string | null;
    readonly name: string;
    readonly kind: TriggerKind;
    readonly enabled: boolean;
    readonly prompt: string;
    readonly isolated: boolean;
    readonly once: boolean;
    readonly deliveryMode: InteractMode;
    readonly timezone?: string;
    readonly activeHours?: TriggerActiveHours;
    readonly idleOnly: boolean;
    readonly silentWhenOk: boolean;
    readonly bindingId?: string;
    readonly staticText?: string;
    readonly createdAt?: string;
}

function parseAtIso(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed || !ISO_TZ_RE.test(trimmed)) {
        throw new Error(
            `At trigger requires an ISO-8601 timestamp with explicit timezone (Z or ±HH:MM), got "${raw}"`,
        );
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) throw new Error(`Invalid at timestamp "${raw}"`);
    return new Date(ms).toISOString();
}

function validateTimezone(tz: string): string {
    const clean = tz.trim();
    if (!clean) throw new Error("Timezone cannot be empty");
    try {
        new Intl.DateTimeFormat(undefined, { timeZone: clean });
    } catch {
        throw new Error(`Invalid IANA timezone "${tz}"`);
    }
    return clean;
}

function validateActiveHours(raw: TriggerActiveHours): TriggerActiveHours {
    const start = raw.start.trim();
    const end = raw.end.trim();
    if (!HHMM_RE.test(start) || !HHMM_RE.test(end)) {
        throw new Error(`Invalid activeHours "${start}".."${end}" (expected HH:MM)`);
    }
    return { start, end };
}

function parseActiveHoursJson(raw: unknown): TriggerActiveHours | undefined {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed.start === "string" && typeof parsed.end === "string") {
            return { start: parsed.start, end: parsed.end };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

function isWithinActiveHours(hours: TriggerActiveHours, nowMs: number, timezone?: string): boolean {
    const fmt = new Intl.DateTimeFormat("en-GB", {
        ...(timezone ? { timeZone: timezone } : {}),
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const hh = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
    const mm = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
    const cur = (hh % 24) * 60 + mm;
    const [sh, sm] = hours.start.split(":").map(Number);
    const [eh, em] = hours.end.split(":").map(Number);
    const start = (sh ?? 0) * 60 + (sm ?? 0);
    const end = (eh ?? 0) * 60 + (em ?? 0);
    if (start === end) return true;
    return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

const rowToTrigger = (r: Record<string, unknown>): TriggerRecord =>
    compactObject({
        id: String(r.id),
        sessionId: String(r.session_id),
        threadId: colStr(r.thread_id),
        name: String(r.name),
        kind: r.kind as TriggerKind,
        enabled: Boolean(r.enabled),
        cronExpression: colStr(r.cron_expression),
        intervalMs: r.interval_ms != null ? Number(r.interval_ms) : undefined,
        eventType: colStr(r.event_type),
        callbackToken: colStr(r.callback_token),
        callbackSecret: colStr(r.callback_secret),
        taskId: colStr(r.task_id),
        prompt: String(r.prompt),
        isolated: Boolean(r.isolated),
        once: Boolean(r.once),
        deliveryMode: (colStr(r.delivery_mode) as InteractMode | undefined) ?? "followUp",
        at: colStr(r.at_iso),
        timezone: colStr(r.timezone),
        activeHours: parseActiveHoursJson(r.active_hours_json),
        idleOnly: Boolean(r.idle_only),
        silentWhenOk: Boolean(r.silent_when_ok),
        bindingId: colStr(r.binding_id),
        staticText: colStr(r.static_text),
        lastFiredAt: colStr(r.last_fired_at),
        nextFireAt: colStr(r.next_fire_at),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as TriggerRecord;

export function sanitizeTrigger(trigger: TriggerRecord): TriggerRecord {
    if (!trigger.callbackSecret) return trigger;
    const { callbackSecret: _, ...rest } = trigger;
    return rest;
}

function matchesEventPattern(pattern: string, ev: ChangeEventEnvelope): boolean {
    const p = pattern.trim();
    if (!p || p === "*" || p === ev.kind || p === `${ev.topic}.${ev.kind}`) return true;
    return p.endsWith(".*") && (ev.kind.startsWith(p.slice(0, -1)) || ev.topic === p.slice(0, -2));
}

function extractEventAnchors(
    event: ChangeEventEnvelope,
    store: Store,
): { readonly sessionId?: string; readonly threadId?: string } {
    const payload = asObj(event.payload);
    if (!payload) return {};
    let sessionId = optStr(payload.sessionId);
    let threadId = optStr(payload.threadId);
    for (const key of ANCHOR_KEYS) {
        const n = asObj(payload[key]);
        if (!n) continue;
        sessionId ??= optStr(key === "session" ? n.id : n.sessionId);
        threadId ??= optStr(key === "thread" ? n.id : (n.threadId ?? n.authorThreadId));
    }
    if (!sessionId && threadId) {
        const row = store.stmt("SELECT session_id FROM threads WHERE id = ?").get(threadId) as
            { session_id: string } | undefined;
        sessionId = row?.session_id;
    }
    return compactObject({ sessionId, threadId });
}

function computeNextCronIso(expr: string, timezone?: string): string | undefined {
    const probe = new Cron(expr, { paused: true, ...(timezone ? { timezone } : {}) });
    try {
        return probe.nextRun()?.toISOString();
    } finally {
        probe.stop();
    }
}

export class AutomationDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly dispatchPrompt?: AutomationDispatchPromptFn;
    private readonly isSessionBusy?: (sessionId: string, threadId?: string) => boolean;
    private readonly resolveOriginBindingId?: (
        sessionId: string,
        threadId?: string,
    ) => string | undefined;
    private readonly validateBindingId?: (sessionId: string, bindingId: string) => boolean;
    private readonly onError?: (error: unknown, context: string) => void;
    private readonly nowFn: () => number;
    private readonly minIntervalMs: number;
    private readonly cronJobs = new Map<
        string,
        { readonly sessionId: string; readonly job: Cron }
    >();
    private readonly intervalTimers = new Map<
        string,
        { readonly sessionId: string; readonly timer: ReturnType<typeof setTimeout> }
    >();
    private readonly recentFires = new Map<string, number[]>();
    private readonly inFlightTriggers = new Set<string>();
    private readonly activeWaits = new Set<{
        readonly sessionId?: string;
        readonly threadId?: string;
        readonly eventKinds: readonly string[];
        readonly resolve: (result: EventWaitResult) => void;
    }>();
    private readonly unsubscribeBus: () => void;
    private eventTriggerCacheDirty = true;
    private readonly eventTriggerSessions = new Set<string>();
    private closed = false;

    constructor(options: AutomationDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.dispatchPrompt = options.dispatchPrompt;
        this.isSessionBusy = options.isSessionBusy;
        this.resolveOriginBindingId = options.resolveOriginBindingId;
        this.validateBindingId = options.validateBindingId;
        this.onError = options.onError;
        this.nowFn = options.now ?? (() => Date.now());
        const rawMin = options.minIntervalMs;
        this.minIntervalMs = Math.max(
            HARD_MIN_INTERVAL_MS,
            rawMin !== undefined && Number.isFinite(rawMin)
                ? Math.trunc(rawMin)
                : DEFAULT_MIN_INTERVAL_MS,
        );
        // Pure async ChangeBus subscription (ChangeBus dispatches via microtask, R29).
        this.unsubscribeBus = this.bus.subscribeChanges((event) => this.onBusEvent(event));
    }

    start(): void {
        if (this.closed) return;
        this.invalidateEventTriggerCache();
        this.stopSchedules();
        const rows = this.store
            .stmt(
                "SELECT * FROM triggers WHERE enabled = 1 AND kind IN ('cron', 'interval', 'at') ORDER BY created_at ASC, id ASC",
            )
            .all() as Record<string, unknown>[];
        for (const row of rows) this.armTrigger(rowToTrigger(row));
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.unsubscribeBus();
        this.stopSchedules();
        this.recentFires.clear();
        this.abortWaits();
    }

    activeTimerCount(): number {
        return this.cronJobs.size + this.intervalTimers.size;
    }

    listTriggers(filter: ListTriggersFilter = {}): TriggerRecord[] {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        const add = (col: string, val: string | number | undefined): void => {
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            }
        };
        add("session_id", filter.sessionId);
        add("thread_id", filter.threadId);
        add("kind", filter.kind);
        add("enabled", filter.enabled === undefined ? undefined : filter.enabled ? 1 : 0);
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.store
            .stmt(`SELECT * FROM triggers ${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
            .all(...params, clampLimit(filter.limit, 100, 500)) as Record<string, unknown>[];
        return rows.map(rowToTrigger);
    }

    getTrigger(id: string): TriggerRecord | undefined {
        const row = this.store.stmt("SELECT * FROM triggers WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToTrigger(row) : undefined;
    }

    getTriggerByCallbackToken(token: string): TriggerRecord | undefined {
        const clean = token.trim();
        if (!clean) return undefined;
        const row = this.store
            .stmt("SELECT * FROM triggers WHERE kind = 'callback' AND callback_token = ? LIMIT 1")
            .get(clean) as Record<string, unknown> | undefined;
        const rec = row ? rowToTrigger(row) : undefined;
        return rec?.callbackToken && safeTokenEquals(rec.callbackToken, clean) ? rec : undefined;
    }

    createTrigger(input: CreateTriggerInput): TriggerRecord {
        const id = input.id?.trim() || `trg_${randomUUID().slice(0, 12)}`;
        const sessionId = reqStr(input.sessionId, "Trigger sessionId");
        const threadId = optStr(input.threadId) ?? null;
        const staticText = optStr(input.staticText);
        const prompt = staticText
            ? (input.prompt?.trim() ?? "")
            : reqStr(input.prompt, "Trigger prompt");
        const timezone =
            input.timezone !== undefined ? validateTimezone(input.timezone) : undefined;
        const activeHours = input.activeHours ? validateActiveHours(input.activeHours) : undefined;
        const bindingId =
            optStr(input.bindingId) ??
            this.resolveOriginBindingId?.(sessionId, threadId ?? undefined);
        if (bindingId && this.validateBindingId && !this.validateBindingId(sessionId, bindingId)) {
            throw new Error(`Binding "${bindingId}" does not belong to session "${sessionId}"`);
        }
        if (staticText && !bindingId) {
            throw new Error("staticText trigger requires a valid bindingId");
        }
        const rawCfg: TriggerCfg = {
            cronExpression: input.cronExpression,
            intervalMs: input.intervalMs,
            eventType: input.eventType,
            callbackToken:
                input.kind === "callback"
                    ? input.callbackToken?.trim() || `cb_${randomBytes(18).toString("hex")}`
                    : input.callbackToken,
            callbackSecret: input.callbackSecret?.trim() || undefined,
            taskId: input.taskId?.trim() || undefined,
            at: input.at,
        };
        const created = this.tx("trigger.created", () =>
            this.saveRow({
                id,
                sessionId,
                threadId,
                name: reqStr(input.name, "Trigger name"),
                kind: input.kind,
                enabled: input.enabled ?? true,
                prompt,
                isolated: input.isolated ?? true,
                once: input.kind === "at" ? true : (input.once ?? false),
                deliveryMode: input.deliveryMode ?? "followUp",
                timezone,
                activeHours,
                idleOnly: input.idleOnly ?? false,
                silentWhenOk: input.silentWhenOk ?? false,
                bindingId,
                staticText,
                ...this.validateConfig(input.kind, rawCfg),
            }),
        );
        this.invalidateEventTriggerCache();
        if (!this.closed && created.enabled) this.armTrigger(created);
        return created;
    }

    updateTrigger(id: string, patch: UpdateTriggerInput): TriggerRecord {
        const updated = this.tx("trigger.updated", () => {
            const ex = this.getTrigger(id);
            if (!ex) throw new Error(`Trigger "${id}" not found`);
            const normThread =
                patch.threadId === undefined
                    ? undefined
                    : patch.threadId === null || !patch.threadId.trim()
                      ? null
                      : patch.threadId.trim();
            const cfg = this.validateConfig(
                ex.kind,
                {
                    cronExpression:
                        pickNullable(patch.cronExpression, ex.cronExpression) ?? undefined,
                    intervalMs: pickNullable(patch.intervalMs, ex.intervalMs) ?? undefined,
                    eventType: pickNullable(patch.eventType, ex.eventType) ?? undefined,
                    callbackToken: pickNullable(patch.callbackToken, ex.callbackToken) ?? undefined,
                    callbackSecret:
                        pickNullable(patch.callbackSecret, ex.callbackSecret) ?? undefined,
                    taskId: pickNullable(patch.taskId, ex.taskId) ?? undefined,
                    at: pickNullable(patch.at, ex.at) ?? undefined,
                },
                id,
            );
            const nextTzRaw = pickNullable(patch.timezone, ex.timezone);
            const timezone = nextTzRaw ? validateTimezone(nextTzRaw) : undefined;
            const nextHoursRaw =
                patch.activeHours === undefined
                    ? ex.activeHours
                    : patch.activeHours === null
                      ? undefined
                      : validateActiveHours(patch.activeHours);
            const staticText =
                patch.staticText === undefined
                    ? ex.staticText
                    : (optStr(patch.staticText) ?? undefined);
            const bindingId =
                patch.bindingId === undefined
                    ? ex.bindingId
                    : (optStr(patch.bindingId) ?? undefined);
            if (
                bindingId &&
                this.validateBindingId &&
                !this.validateBindingId(ex.sessionId, bindingId)
            ) {
                throw new Error(
                    `Binding "${bindingId}" does not belong to session "${ex.sessionId}"`,
                );
            }
            if (staticText && !bindingId) {
                throw new Error("staticText trigger requires a valid bindingId");
            }
            const nextPrompt =
                patch.prompt !== undefined
                    ? staticText
                        ? patch.prompt.trim()
                        : reqStr(patch.prompt, "Trigger prompt")
                    : staticText
                      ? ex.prompt
                      : reqStr(ex.prompt, "Trigger prompt");
            return this.saveRow({
                id,
                sessionId: ex.sessionId,
                threadId: pickNullable(normThread, ex.threadId),
                name: patch.name !== undefined ? reqStr(patch.name, "Trigger name") : ex.name,
                kind: ex.kind,
                enabled: patch.enabled ?? ex.enabled,
                prompt: nextPrompt,
                isolated: patch.isolated ?? ex.isolated,
                once: ex.kind === "at" ? true : (patch.once ?? ex.once ?? false),
                deliveryMode: patch.deliveryMode ?? ex.deliveryMode ?? "followUp",
                timezone,
                activeHours: nextHoursRaw,
                idleOnly: patch.idleOnly ?? ex.idleOnly ?? false,
                silentWhenOk: patch.silentWhenOk ?? ex.silentWhenOk ?? false,
                bindingId,
                staticText,
                createdAt: ex.createdAt,
                ...cfg,
            });
        });
        this.invalidateEventTriggerCache();
        this.stopSchedules({ id });
        if (!this.closed && updated.enabled) this.armTrigger(updated);
        return updated;
    }

    deleteTrigger(id: string, expectedSessionId?: string): boolean {
        this.stopSchedules({ id });
        this.recentFires.delete(id);
        this.inFlightTriggers.delete(id);
        const deleted = this.tx("trigger.deleted", () => {
            const del = this.store
                .stmt(
                    "DELETE FROM triggers WHERE id = ? AND (? IS NULL OR session_id = ?) RETURNING session_id",
                )
                .get(id, expectedSessionId ?? null, expectedSessionId ?? null) as
                { session_id: string } | undefined;
            return del
                ? { result: true, payload: { id, sessionId: del.session_id } }
                : { result: false, payload: null, skipPublish: true };
        });
        if (deleted) this.invalidateEventTriggerCache();
        return deleted;
    }

    handleCallback(
        callbackToken: string,
        payload?: JsonValue,
        options?: { readonly secret?: string; readonly skipSecretCheck?: boolean },
    ): CallbackResult {
        if (this.closed) return { ok: false, status: 503, error: "Automation domain is closed" };
        const trg = this.getTriggerByCallbackToken(callbackToken);
        if (!trg) return { ok: false, status: 404, error: "Callback trigger not found" };
        if (trg.callbackSecret && !options?.skipSecretCheck) {
            const provided = options?.secret?.trim();
            if (!provided || !safeTokenEquals(trg.callbackSecret, provided)) {
                return { ok: false, status: 401, error: "Invalid callback secret" };
            }
        }
        if (!trg.enabled) {
            return {
                ok: false,
                status: 409,
                triggerId: trg.id,
                sessionId: trg.sessionId,
                error: "Callback trigger is disabled",
            };
        }
        const firedAt = this.fireTrigger(trg.id, { source: "callback", callbackPayload: payload });
        return firedAt
            ? { ok: true, status: 202, triggerId: trg.id, sessionId: trg.sessionId, firedAt }
            : { ok: false, status: 409, error: "Callback trigger is already running or inactive" };
    }

    fireTriggerNow(triggerId: string): { readonly fired: boolean } {
        if (this.closed) return { fired: false };
        const trg = this.getTrigger(triggerId);
        if (!trg) throw new Error(`Trigger "${triggerId}" not found`);
        const firedAt = this.fireTrigger(trg.id, { source: trg.kind, allowDisabled: true });
        return { fired: Boolean(firedAt) };
    }

    waitForEvent(options: EventWaitOptions): Promise<EventWaitResult> {
        if (this.closed || options.signal?.aborted) {
            return Promise.resolve({ matched: false, timedOut: false, aborted: true });
        }
        const timeoutMs = clampLimit(
            options.timeoutMs,
            DEFAULT_WAIT_TIMEOUT_MS,
            MAX_WAIT_TIMEOUT_MS,
        );
        const eventKinds = (options.eventKinds ?? []).map((k) => k.trim()).filter(Boolean);
        return new Promise<EventWaitResult>((resolve) => {
            let settled = false;
            const onAbort = (): void => finish({ matched: false, timedOut: false, aborted: true });
            const finish = (res: EventWaitResult): void => {
                if (settled) return;
                settled = true;
                this.activeWaits.delete(entry);
                clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                resolve(res);
            };
            const entry = {
                ...compactObject({ sessionId: options.sessionId, threadId: options.threadId }),
                eventKinds,
                resolve: finish,
            };
            this.activeWaits.add(entry);
            options.signal?.addEventListener("abort", onAbort, { once: true });
            const timer = setTimeout(
                () => finish({ matched: false, timedOut: true, aborted: false }),
                timeoutMs,
            );
            timer.unref?.();
        });
    }

    getToolRegistration(): ToolDomainRegistration {
        return {
            domain: "automation",
            capabilityHint:
                "Use `trigger_manage` to configure cron, interval, at, event, or callback automations, and `event_wait` to pause until a matching session event occurs.",
            tools: [
                {
                    name: "event_wait",
                    description:
                        "Wait until a matching ChangeBus event occurs in the current session, or return on timeout/abort.",
                    tier: "deferred",
                    readOnly: true,
                    inputSchema: EVENT_WAIT_SCHEMA,
                    execute: (input, ctx) => this.handleEventWaitTool(input, ctx),
                },
                {
                    name: "trigger_manage",
                    description:
                        "List, inspect, create, update, or delete automation triggers (cron, interval, at, event, callback) for the current session.",
                    tier: "deferred",
                    inputSchema: triggerManageSchema(this.minIntervalMs),
                    execute: (input, ctx) => this.handleTriggerManageTool(input, ctx),
                },
            ],
        };
    }

    private async handleEventWaitTool(
        input: JsonValue,
        ctx: ToolCallContext,
    ): Promise<ToolExecutionResult> {
        const args = asObj(input);
        if (!args || !ctx.scope.sessionId) {
            return toolError(!args ? "event_wait input must be an object" : "sessionId required");
        }
        const eventKinds = Array.isArray(args.eventKinds)
            ? args.eventKinds.map(optStr).filter((v): v is string => Boolean(v))
            : [];
        if (!eventKinds.length) return toolError("eventKinds must contain at least one event kind");
        return toolJson(
            await this.waitForEvent({
                sessionId: ctx.scope.sessionId,
                eventKinds,
                signal: ctx.signal,
                ...compactObject({
                    threadId: optStr(args.threadId),
                    timeoutMs: optNum(args.timeoutMs),
                }),
            }),
        );
    }

    private handleTriggerManageTool(input: JsonValue, ctx: ToolCallContext): ToolExecutionResult {
        const args = asObj(input);
        const sessionId = ctx.scope.sessionId;
        if (!args || !sessionId) {
            return toolError(
                !args ? "trigger_manage input must be an object" : "sessionId context is required",
            );
        }
        const action = String(args.action ?? "");
        const id = optStr(args.id);
        const activeHoursObj = asObj(args.activeHours);
        const activeHours: TriggerActiveHours | null | undefined =
            args.activeHours === null
                ? null
                : activeHoursObj &&
                    typeof activeHoursObj.start === "string" &&
                    typeof activeHoursObj.end === "string"
                  ? { start: activeHoursObj.start, end: activeHoursObj.end }
                  : undefined;
        const shared = compactObject({
            enabled: optBool(args.enabled),
            cronExpression: rawStr(args.cronExpression),
            intervalMs: optNum(args.intervalMs),
            eventType: rawStr(args.eventType),
            at: rawStr(args.at),
            timezone: args.timezone === null ? null : rawStr(args.timezone),
            activeHours: activeHours === null ? null : activeHours,
            idleOnly: optBool(args.idleOnly),
            silentWhenOk: optBool(args.silentWhenOk),
            bindingId: args.bindingId === null ? null : rawStr(args.bindingId),
            staticText: args.staticText === null ? null : rawStr(args.staticText),
            once: optBool(args.once),
            isolated: optBool(args.isolated),
        });
        try {
            if (action === "list") {
                return toolJson({
                    triggers: this.listTriggers({
                        sessionId,
                        ...compactObject({
                            kind: optStr(args.kind) as TriggerKind | undefined,
                            enabled: optBool(args.enabled),
                        }),
                    }).map(sanitizeTrigger),
                });
            }
            if (action === "create") {
                return toolJson({
                    trigger: sanitizeTrigger(
                        this.createTrigger({
                            sessionId,
                            name: rawStr(args.name) ?? "",
                            kind: args.kind as TriggerKind,
                            prompt: rawStr(args.prompt) ?? "",
                            ...compactObject({
                                enabled: shared.enabled,
                                cronExpression: shared.cronExpression,
                                intervalMs: shared.intervalMs,
                                eventType: shared.eventType,
                                at: shared.at,
                                timezone: shared.timezone ?? undefined,
                                activeHours: shared.activeHours ?? undefined,
                                idleOnly: shared.idleOnly,
                                silentWhenOk: shared.silentWhenOk,
                                bindingId: shared.bindingId ?? undefined,
                                staticText: shared.staticText ?? undefined,
                                once: shared.once,
                                isolated: shared.isolated,
                            }),
                            ...compactObject({ threadId: optStr(args.threadId) }),
                        }),
                    ),
                });
            }
            if (!id) throw new Error(`id is required for trigger_manage ${action}`);
            if (action === "get") {
                const found = this.getTrigger(id);
                return toolJson({
                    trigger: found?.sessionId === sessionId ? sanitizeTrigger(found) : null,
                });
            }
            if (action === "update") {
                if (this.getTrigger(id)?.sessionId !== sessionId) {
                    throw new Error(`Trigger "${id}" not found in current session`);
                }
                return toolJson({
                    trigger: sanitizeTrigger(
                        this.updateTrigger(id, {
                            ...shared,
                            ...compactObject({
                                name: rawStr(args.name),
                                prompt: rawStr(args.prompt),
                                threadId: args.threadId === null ? null : rawStr(args.threadId),
                            }),
                        }),
                    ),
                });
            }
            if (action === "delete") {
                return toolJson({ deleted: this.deleteTrigger(id, sessionId), id });
            }
            return toolError(`Unsupported trigger_manage action "${action}"`);
        } catch (error) {
            return toolError(error);
        }
    }

    private invalidateEventTriggerCache(): void {
        this.eventTriggerCacheDirty = true;
    }

    private ensureEventTriggerCache(): void {
        if (!this.eventTriggerCacheDirty) return;
        this.eventTriggerSessions.clear();
        const rows = this.store
            .stmt("SELECT DISTINCT session_id FROM triggers WHERE kind = 'event' AND enabled = 1")
            .all() as { session_id: string }[];
        for (const row of rows) this.eventTriggerSessions.add(row.session_id);
        this.eventTriggerCacheDirty = false;
    }

    private onBusEvent(event: ChangeEventEnvelope): void {
        if (this.closed) return;
        try {
            if (event.kind === "project.deleted") {
                this.invalidateEventTriggerCache();
            }
            const isSessionDeleted = event.kind === "session.deleted";
            const hasWaits = this.activeWaits.size > 0;
            if (!isSessionDeleted && !hasWaits) {
                if (event.topic === "automation") return;
                this.ensureEventTriggerCache();
                if (this.eventTriggerSessions.size === 0) return;
            }

            const anchors = extractEventAnchors(event, this.store);
            if (hasWaits) {
                for (const wait of Array.from(this.activeWaits)) {
                    if (wait.sessionId && anchors.sessionId !== wait.sessionId) continue;
                    if (wait.threadId && anchors.threadId !== wait.threadId) continue;
                    if (
                        !wait.eventKinds.length ||
                        wait.eventKinds.some((p) => matchesEventPattern(p, event))
                    ) {
                        wait.resolve({ matched: true, timedOut: false, aborted: false, event });
                    }
                }
            }
            if (isSessionDeleted && anchors.sessionId) {
                this.invalidateEventTriggerCache();
                this.stopSchedules({ sessionId: anchors.sessionId });
                this.abortWaits(anchors.sessionId);
                return;
            }
            if (event.topic === "automation" || !anchors.sessionId) return;
            this.ensureEventTriggerCache();
            if (!this.eventTriggerSessions.has(anchors.sessionId)) return;
            const rows = this.store
                .stmt(
                    "SELECT * FROM triggers WHERE kind = 'event' AND enabled = 1 AND session_id = ?",
                )
                .all(anchors.sessionId) as Record<string, unknown>[];
            for (const row of rows) {
                const trigger = rowToTrigger(row);
                if (trigger.eventType && matchesEventPattern(trigger.eventType, event)) {
                    this.fireTrigger(trigger.id, { source: "event", event });
                }
            }
        } catch (error) {
            this.reportError(error, `bus:${event.kind}`);
        }
    }

    private armTrigger(trigger: TriggerRecord): void {
        if (this.closed || !trigger.enabled) return;
        this.stopSchedules({ id: trigger.id });
        if (trigger.kind === "cron" && trigger.cronExpression) {
            const job = new Cron(
                trigger.cronExpression,
                {
                    unref: true,
                    protect: true,
                    ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
                    catch: (err) => this.reportError(err, `cron:${trigger.id}`),
                },
                () => {
                    if (!this.closed) this.fireTrigger(trigger.id, { source: "cron" });
                },
            );
            this.cronJobs.set(trigger.id, { sessionId: trigger.sessionId, job });
        } else if (trigger.kind === "interval" && trigger.intervalMs !== undefined) {
            const step = Math.max(this.minIntervalMs, Math.trunc(trigger.intervalMs));
            this.scheduleIntervalTick(trigger.id, trigger.sessionId, step, this.nowFn() + step);
        } else if (trigger.kind === "at" && trigger.at) {
            const targetMs = Date.parse(trigger.at);
            if (Number.isFinite(targetMs)) {
                this.scheduleAtTimer(trigger.id, trigger.sessionId, targetMs);
            }
        }
    }

    private scheduleAtTimer(triggerId: string, sessionId: string, targetMs: number): void {
        if (this.closed) return;
        const prev = this.intervalTimers.get(triggerId);
        if (prev) clearTimeout(prev.timer);
        const delay = Math.min(Math.max(0, targetMs - this.nowFn()), MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            if (this.closed || this.intervalTimers.get(triggerId)?.timer !== timer) return;
            if (this.nowFn() < targetMs) {
                this.scheduleAtTimer(triggerId, sessionId, targetMs);
                return;
            }
            this.intervalTimers.delete(triggerId);
            this.fireTrigger(triggerId, { source: "at" });
        }, delay);
        timer.unref?.();
        this.intervalTimers.set(triggerId, { sessionId, timer });
    }

    private scheduleIntervalTick(
        triggerId: string,
        sessionId: string,
        intervalMs: number,
        targetMs: number,
    ): void {
        if (this.closed) return;
        const prev = this.intervalTimers.get(triggerId);
        if (prev) clearTimeout(prev.timer);
        const delay = Math.min(Math.max(0, targetMs - this.nowFn()), MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            if (this.closed || this.intervalTimers.get(triggerId)?.timer !== timer) return;
            if (this.nowFn() < targetMs) {
                this.scheduleIntervalTick(triggerId, sessionId, intervalMs, targetMs);
                return;
            }
            this.intervalTimers.delete(triggerId);
            if (!this.fireTrigger(triggerId, { source: "interval" }) || this.closed) return;
            const latest = this.getTrigger(triggerId);
            if (latest?.enabled && latest.kind === "interval" && latest.intervalMs) {
                const step = Math.max(this.minIntervalMs, Math.trunc(latest.intervalMs));
                this.scheduleIntervalTick(triggerId, latest.sessionId, step, this.nowFn() + step);
            }
        }, delay);
        timer.unref?.();
        this.intervalTimers.set(triggerId, { sessionId, timer });
    }

    private fireTrigger(
        triggerId: string,
        ctx: {
            readonly source: TriggerKind;
            readonly event?: ChangeEventEnvelope;
            readonly callbackPayload?: JsonValue;
            readonly allowDisabled?: boolean;
        },
    ): string | undefined {
        if (this.closed || this.inFlightTriggers.has(triggerId)) return undefined;
        const nowMs = this.nowFn();
        const firedAt = new Date(nowMs).toISOString();
        const evPayload = ctx.event ? asObj(ctx.event.payload) : undefined;
        const parentTriggerId = optStr(evPayload?.triggerId);
        const parentRunId = optStr(evPayload?.runId);
        const parentDepth = optNum(evPayload?.chainDepth) ?? 0;
        const nextDepth = parentRunId ? parentDepth + 1 : 0;
        const runId = `trun_${randomUUID().slice(0, 12)}`;

        const recent = (this.recentFires.get(triggerId) ?? []).filter(
            (ts) => nowMs - ts < LOOP_WINDOW_MS,
        );
        if (
            parentTriggerId === triggerId ||
            nextDepth > MAX_CHAIN_DEPTH ||
            recent.length >= MAX_FIRES_PER_WINDOW
        ) {
            this.recordTriggerRun(triggerId, `${firedAt}:${runId}`, "skipped_loop", {
                runId,
                parentRunId,
                chainDepth: nextDepth,
                createdAt: firedAt,
            });
            return undefined;
        }

        const fired = this.tx(
            "trigger.fired",
            () => {
                const trg = this.getTrigger(triggerId);
                if (!trg || (!trg.enabled && !ctx.allowDisabled)) {
                    return { result: undefined, payload: null, skipPublish: true };
                }
                const scheduledAt = trg.kind === "at" ? (trg.at ?? firedAt) : `${firedAt}:${runId}`;
                const nextEnabled = trg.once ? false : trg.enabled;
                const next = nextEnabled
                    ? this.nextFireAt(
                          trg.kind,
                          trg,
                          nowMs,
                          this.cronJobs.get(trg.id)?.job,
                          trg.timezone,
                      )
                    : null;
                const skipRun = (status: "skipped_quiet_hours" | "skipped_busy") => {
                    this.recordTriggerRun(trg.id, `${firedAt}:${runId}`, status, {
                        runId,
                        parentRunId,
                        chainDepth: nextDepth,
                        createdAt: firedAt,
                    });
                    if (next) {
                        this.store
                            .stmt(
                                "UPDATE triggers SET next_fire_at = ?, updated_at = ? WHERE id = ?",
                            )
                            .run(next, firedAt, trg.id);
                    }
                    return { result: undefined, payload: null, skipPublish: true };
                };
                if (trg.activeHours && !isWithinActiveHours(trg.activeHours, nowMs, trg.timezone)) {
                    return skipRun("skipped_quiet_hours");
                }
                if (
                    trg.idleOnly &&
                    !trg.staticText &&
                    trg.kind !== "at" &&
                    this.isSessionBusy?.(trg.sessionId, trg.threadId)
                ) {
                    return skipRun("skipped_busy");
                }
                const inserted = this.recordTriggerRun(trg.id, scheduledAt, "fired", {
                    runId,
                    parentRunId,
                    chainDepth: nextDepth,
                    createdAt: firedAt,
                });
                if (!inserted) {
                    if (trg.kind === "at") {
                        this.store
                            .stmt(
                                "UPDATE triggers SET enabled = 0, next_fire_at = NULL, updated_at = ? WHERE id = ?",
                            )
                            .run(firedAt, trg.id);
                    }
                    return { result: undefined, payload: null, skipPublish: true };
                }
                this.store
                    .stmt(
                        "UPDATE triggers SET enabled = ?, last_fired_at = ?, next_fire_at = ?, updated_at = ? WHERE id = ?",
                    )
                    .run(nextEnabled ? 1 : 0, firedAt, next, firedAt, trg.id);
                const updated = this.getTrigger(trg.id)!;
                return {
                    result: updated,
                    payload: {
                        trigger: updated,
                        triggerId: updated.id,
                        runId,
                        ...(parentRunId ? { parentRunId } : {}),
                        chainDepth: nextDepth,
                        source: ctx.source,
                        firedAt,
                    },
                };
            },
            () => firedAt,
        );
        if (!fired) return undefined;
        recent.push(nowMs);
        this.recentFires.set(triggerId, recent);
        if (fired.once) {
            this.invalidateEventTriggerCache();
            this.stopSchedules({ id: fired.id });
        }
        if (this.dispatchPrompt) {
            const input = compactObject({
                triggerId: fired.id,
                triggerName: fired.name,
                runId,
                parentRunId,
                chainDepth: nextDepth,
                sessionId: fired.sessionId,
                threadId: fired.threadId,
                prompt: fired.prompt,
                isolated: fired.isolated,
                deliveryMode: fired.deliveryMode ?? "followUp",
                silentWhenOk: fired.silentWhenOk,
                bindingId: fired.bindingId,
                staticText: fired.staticText,
                wakeParent: false as const,
                event: ctx.event,
                callbackPayload: ctx.callbackPayload,
            }) as AutomationDispatchInput;
            this.inFlightTriggers.add(fired.id);
            this.fireAsync(
                () =>
                    Promise.resolve()
                        .then(() => this.dispatchPrompt!(input))
                        .finally(() => {
                            this.inFlightTriggers.delete(fired.id);
                        }),
                `dispatch:${fired.id}`,
            );
        }
        return firedAt;
    }

    private recordTriggerRun(
        triggerId: string,
        scheduledAt: string,
        status: "fired" | "skipped_busy" | "skipped_quiet_hours" | "skipped_loop" | "failed",
        meta: {
            readonly runId: string;
            readonly parentRunId?: string;
            readonly chainDepth: number;
            readonly createdAt: string;
        },
    ): boolean {
        const res = this.store
            .stmt(
                `INSERT OR IGNORE INTO trigger_runs
                 (id, trigger_id, scheduled_at, status, run_id, parent_run_id, chain_depth, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                `tr_${randomUUID().slice(0, 12)}`,
                triggerId,
                scheduledAt,
                status,
                meta.runId,
                meta.parentRunId ?? null,
                meta.chainDepth,
                meta.createdAt,
            );
        return res.changes > 0;
    }

    private saveRow(w: TriggerWrite): {
        readonly result: TriggerRecord;
        readonly payload: { readonly trigger: TriggerRecord };
    } {
        const nowMs = this.nowFn();
        const now = new Date(nowMs).toISOString();
        const next = w.enabled ? this.nextFireAt(w.kind, w, nowMs, undefined, w.timezone) : null;
        this.store
            .stmt(UPSERT_TRIGGER_SQL)
            .run(
                w.id,
                w.sessionId,
                w.threadId,
                w.name,
                w.kind,
                w.enabled ? 1 : 0,
                w.cronExpression ?? null,
                w.intervalMs ?? null,
                w.eventType ?? null,
                w.callbackToken ?? null,
                w.callbackSecret ?? null,
                w.taskId ?? null,
                w.prompt,
                w.isolated ? 1 : 0,
                w.once ? 1 : 0,
                w.deliveryMode,
                w.at ?? null,
                w.timezone ?? null,
                w.activeHours ? JSON.stringify(w.activeHours) : null,
                w.idleOnly ? 1 : 0,
                w.silentWhenOk ? 1 : 0,
                w.bindingId ?? null,
                w.staticText ?? null,
                next,
                w.createdAt ?? now,
                now,
            );
        const record = this.getTrigger(w.id)!;
        return { result: record, payload: { trigger: record } };
    }

    private nextFireAt(
        kind: TriggerKind,
        cfg: TriggerCfg,
        nowMs: number,
        activeCron?: Cron,
        timezone?: string,
    ): string | null {
        if (kind === "cron" && cfg.cronExpression) {
            return (
                activeCron?.nextRun()?.toISOString() ??
                computeNextCronIso(cfg.cronExpression, timezone) ??
                null
            );
        }
        if (kind === "interval" && cfg.intervalMs !== undefined) {
            return new Date(
                nowMs + Math.max(this.minIntervalMs, Math.trunc(cfg.intervalMs)),
            ).toISOString();
        }
        if (kind === "at" && cfg.at) {
            return cfg.at;
        }
        return null;
    }

    private stopSchedules(filter?: { readonly id?: string; readonly sessionId?: string }): void {
        const stop = <T extends { readonly sessionId: string }>(
            map: Map<string, T>,
            fn: (entry: T) => void,
        ): void => {
            for (const [id, entry] of map.entries()) {
                if (
                    (filter?.id && id !== filter.id) ||
                    (filter?.sessionId && entry.sessionId !== filter.sessionId)
                ) {
                    continue;
                }
                fn(entry);
                map.delete(id);
            }
        };
        stop(this.cronJobs, (e) => e.job.stop());
        stop(this.intervalTimers, (e) => clearTimeout(e.timer));
        if (filter?.id) this.recentFires.delete(filter.id);
    }

    private abortWaits(sessionId?: string): void {
        for (const wait of Array.from(this.activeWaits)) {
            if (sessionId && wait.sessionId !== sessionId) continue;
            wait.resolve({ matched: false, timedOut: false, aborted: true });
        }
    }

    private validateConfig(kind: TriggerKind, raw: TriggerCfg, excludeId?: string): TriggerCfg {
        if (kind === "cron") {
            const expr = reqStr(raw.cronExpression ?? "", "Cron trigger cronExpression");
            const v = Cron.validate(expr);
            if (!v.valid) {
                throw new Error(`Invalid cronExpression "${expr}": ${v.message ?? "invalid"}`);
            }
            return { cronExpression: expr };
        }
        if (kind === "interval") {
            if (
                raw.intervalMs === undefined ||
                !Number.isFinite(raw.intervalMs) ||
                raw.intervalMs < this.minIntervalMs
            ) {
                throw new Error(`Interval trigger requires intervalMs >= ${this.minIntervalMs}`);
            }
            return { intervalMs: Math.trunc(raw.intervalMs) };
        }
        if (kind === "event") {
            const taskId = raw.taskId?.trim() || undefined;
            const eventType = raw.eventType?.trim() || (taskId ? `task:${taskId}` : "");
            return {
                eventType: reqStr(eventType, "Event trigger eventType"),
                ...(taskId ? { taskId } : {}),
            };
        }
        if (kind === "at") {
            return { at: parseAtIso(raw.at ?? "") };
        }
        if (kind === "callback") {
            const token = reqStr(raw.callbackToken ?? "", "Callback trigger callbackToken");
            const dup = this.store
                .stmt(
                    "SELECT id FROM triggers WHERE kind = 'callback' AND callback_token = ? AND (? IS NULL OR id != ?) LIMIT 1",
                )
                .get(token, excludeId ?? null, excludeId ?? null) as { id: string } | undefined;
            if (dup) throw new Error("Callback token is already assigned to another trigger");
            return {
                callbackToken: token,
                ...(raw.callbackSecret?.trim()
                    ? { callbackSecret: raw.callbackSecret.trim() }
                    : {}),
            };
        }
        throw new Error(`Unsupported trigger kind: "${String(kind)}"`);
    }

    private nowIso = (): string => new Date(this.nowFn()).toISOString();

    private tx<T>(
        eventKind: string,
        fn: () => {
            readonly result: T;
            readonly payload: JsonValue | object;
            readonly skipPublish?: boolean;
        },
        tsFn = this.nowIso,
    ): T {
        return commitDomainTx(this.store, this.bus, "automation", eventKind, fn, tsFn);
    }

    private fireAsync(fn: () => unknown, context: string): void {
        try {
            void Promise.resolve(fn()).catch((err) => this.reportError(err, context));
        } catch (err) {
            this.reportError(err, context);
        }
    }

    private reportError(error: unknown, context: string): void {
        try {
            this.onError?.(error, context);
        } catch {
            // Isolate error-reporter failures
        }
    }
}
