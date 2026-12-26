import { randomUUID } from "node:crypto";

import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    constantTimeEqual,
    formatErrorMessage,
    isRecord,
} from "@portable-devshell/harness-driver-core";

import type { EventStore } from "./EventStore.js";

export const DEFAULT_EVENT_WAIT_HEARTBEAT_MS = 12_000;
export const DEFAULT_TASK_POLL_INITIAL_MS = 400;
export const DEFAULT_TASK_POLL_MAX_MS = 2_000;
const MAX_TIMER_SLEEP_MS = 30_000;
const MAX_CRON_SEARCH_MINUTES = 527_040;
const IDLE_STATES = new Set(["idle", "completed", "failed", "aborted", "interrupted"]);
const DONE_TASK_STATUSES = new Set(["exited", "completed", "failed", "cancelled"]);
export interface TaskInspectObservation {
    readonly status: "running" | "completed" | "failed" | "exited" | "cancelled" | "unknown";
    readonly exitCode?: number;
    readonly output?: string;
    readonly error?: string;
    readonly raw?: C.JsonValue;
}
export type TaskInspector = (params: {
    readonly threadId: string;
    readonly taskId: string;
    readonly instance?: string;
    readonly signal: AbortSignal;
}) => Promise<TaskInspectObservation | undefined>;
export interface KernelEventInput {
    readonly id?: string;
    readonly kind: C.EventMatcherKind;
    readonly timestamp?: string;
    readonly summary: string;
    readonly sourceId?: string;
    readonly threadId?: string;
    readonly sid?: string;
    readonly payload?: C.JsonValue;
    readonly taskId?: string;
    readonly instance?: string;
    readonly taskStatus?: "exited" | "completed" | "failed" | "pattern";
    readonly taskOutput?: string;
    readonly agentPath?: string;
    readonly agentThreadId?: string;
    readonly agentEvent?: "idle" | "completed" | "failed" | "message" | "approval_needed";
    readonly callbackId?: string;
    readonly channelId?: string;
    readonly bindingId?: string;
    readonly from?: string;
    readonly boardTopic?: string;
}
export interface KernelEvent extends KernelEventInput {
    readonly id: string;
    readonly timestamp: string;
}
export interface CallbackPublishResult {
    readonly ok: boolean;
    readonly unauthorized?: boolean;
    readonly callbackId: string;
    readonly matchedTriggers: number;
    readonly matchedWaiters: number;
}
export interface EventWaitRequest {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly events: readonly C.EventMatcher[];
    readonly match?: C.EventWaitMatchMode;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (chunk: string) => void;
}
export interface EventKernelOptions {
    readonly store: EventStore;
    readonly onTriggerFire: (
        trigger: C.TriggerRecord,
        matches: readonly C.HarnessEventMatch[],
    ) => Promise<void> | void;
    readonly inspectTask?: TaskInspector;
    readonly resolveAgentThread?: (
        callerThreadId: string,
        agentRef: string,
    ) => C.ThreadRecord | undefined;
    readonly heartbeatIntervalMs?: number;
    readonly taskPollInitialMs?: number;
    readonly taskPollMaxMs?: number;
    readonly now?: () => number;
}
interface ActiveWaiter {
    readonly id: string;
    readonly threadId: string;
    readonly label: string;
    readonly startedAt: string;
    readonly onEvent: (event: KernelEvent) => boolean;
}
interface TaskWatchState {
    readonly key: string;
    readonly threadId: string;
    readonly taskId: string;
    readonly instance?: string;
    refCount: number;
    readonly controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    intervalMs: number;
    lastOutput: string;
    finished: boolean;
    inFlight: boolean;
}
const constEq = constantTimeEqual;
const toMatch = (e: KernelEvent): C.HarnessEventMatch => ({
    id: e.id,
    kind: e.kind,
    timestamp: e.timestamp,
    summary: e.summary,
    ...compactObj({ sourceId: e.sourceId, payload: e.payload }),
});
function matchCronField(expr: string, value: number, isDow = false): boolean {
    const t = expr.trim();
    if (t === "*") return true;
    const norm = isDow && value === 7 ? 0 : value;
    for (const raw of t.split(",")) {
        const piece = raw.trim();
        if (!piece) continue;
        const [rangePart, stepPart] = piece.split("/");
        const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
        if (!Number.isInteger(step) || step <= 0) continue;
        if (rangePart === "*") {
            if (norm % step === 0) return true;
            continue;
        }
        const rm = /^(\d+)-(\d+)$/u.exec(rangePart ?? "");
        if (rm) {
            const start = Number.parseInt(rm[1]!, 10);
            const end = Number.parseInt(rm[2]!, 10);
            const check = isDow && end === 7 && norm === 0 ? 7 : norm;
            if (check >= start && check <= end && (check - start) % step === 0) return true;
            continue;
        }
        const exact = Number.parseInt(rangePart ?? "", 10);
        if (Number.isInteger(exact) && (isDow && exact === 7 ? 0 : exact) === norm) return true;
    }
    return false;
}
export function computeNextCronFireAt(cronExpr: string, afterMs: number): number | undefined {
    const expr = cronExpr.trim();
    if (!expr) return undefined;
    const every = /^@every\s+(\d+)(ms|s|m|h)$/iu.exec(expr);
    if (every) {
        const amount = Number.parseInt(every[1]!, 10);
        return Number.isInteger(amount) && amount > 0
            ? afterMs +
                  amount * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[every[2]!.toLowerCase()]!
            : undefined;
    }
    const parts = expr.split(/\s+/u);
    if (parts.length !== 5) return undefined;
    const [minE, hourE, domE, monthE, dowE] = parts as [string, string, string, string, string];
    const c = new Date(afterMs);
    c.setSeconds(0, 0);
    c.setMinutes(c.getMinutes() + 1);
    for (let steps = 0; steps < MAX_CRON_SEARCH_MINUTES;) {
        if (!matchCronField(monthE, c.getMonth() + 1)) {
            c.setMonth(c.getMonth() + 1, 1);
            c.setHours(0, 0, 0, 0);
            steps += 1440;
            continue;
        }
        if (!matchCronField(domE, c.getDate()) || !matchCronField(dowE, c.getDay(), true)) {
            c.setDate(c.getDate() + 1);
            c.setHours(0, 0, 0, 0);
            steps += 1440;
            continue;
        }
        if (!matchCronField(hourE, c.getHours())) {
            c.setHours(c.getHours() + 1, 0, 0, 0);
            steps += 60;
            continue;
        }
        if (matchCronField(minE, c.getMinutes())) return c.getTime();
        c.setMinutes(c.getMinutes() + 1, 0, 0);
        steps += 1;
    }
    return undefined;
}
export function computeTimerMatcherFireAt(
    m: C.TimerEventMatcher,
    nowMs = Date.now(),
): number | undefined {
    if (typeof m.afterMs === "number" && Number.isFinite(m.afterMs))
        return nowMs + Math.max(0, m.afterMs);
    if (typeof m.at === "string" && m.at.trim()) {
        const ts = Date.parse(m.at);
        return Number.isNaN(ts) ? undefined : ts;
    }
    return typeof m.cron === "string" && m.cron.trim()
        ? computeNextCronFireAt(m.cron, nowMs)
        : undefined;
}
function earliestTimerIso(
    matchers: readonly C.EventMatcher[],
    calc: (m: C.TimerEventMatcher) => number | undefined,
): string | undefined {
    let earliest: number | undefined;
    for (const m of matchers) {
        if (m.kind !== "timer") continue;
        const ts = calc(m);
        if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
    }
    return earliest !== undefined ? new Date(earliest).toISOString() : undefined;
}
export const computeTriggerInitialNextFireAt = (
    matchers: readonly C.EventMatcher[],
    nowMs = Date.now(),
): string | undefined => earliestTimerIso(matchers, (m) => computeTimerMatcherFireAt(m, nowMs));
export const computeTriggerRecurringNextFireAt = (
    trigger: C.TriggerRecord,
    nowMs = Date.now(),
): string | undefined =>
    trigger.once
        ? undefined
        : earliestTimerIso(trigger.matchers, (m) =>
              m.cron
                  ? computeNextCronFireAt(m.cron, nowMs)
                  : typeof m.afterMs === "number" && Number.isFinite(m.afterMs) && m.afterMs > 0
                    ? nowMs + m.afterMs
                    : undefined,
          );
const STATUS_MAP: Readonly<Record<string, TaskInspectObservation["status"]>> = {
    running: "running",
    alive: "running",
    active: "running",
    completed: "completed",
    done: "completed",
    succeeded: "completed",
    failed: "failed",
    error: "failed",
    cancelled: "cancelled",
    canceled: "cancelled",
    killed: "cancelled",
};
export function parseTaskInspectToolResult(result: {
    readonly text: string;
    readonly structured?: C.JsonValue;
    readonly isError?: boolean;
}): TaskInspectObservation {
    let obj: Record<string, unknown> | undefined = isRecord(result.structured)
        ? result.structured
        : undefined;
    if (!obj && result.text.trim().startsWith("{")) {
        try {
            const parsed = JSON.parse(result.text) as unknown;
            if (isRecord(parsed)) obj = parsed;
        } catch {
            /* plain text */
        }
    }
    const output =
        (obj
            ? (["stdout", "stderr", "screen", "output", "text"] as const)
                  .map((k) => obj[k])
                  .filter((v): v is string => typeof v === "string" && v.length > 0)
                  .join("\n")
            : "") || result.text;
    const rawCode = obj?.exitCode ?? obj?.exit_code;
    let exitCode = typeof rawCode === "number" && Number.isFinite(rawCode) ? rawCode : undefined;
    if (exitCode === undefined) {
        const n = Number.parseInt(
            /\bexit(?:_?code)?\s*[:=]\s*(-?\d+)\b/iu.exec(result.text)?.[1] ?? "",
            10,
        );
        if (Number.isFinite(n)) exitCode = n;
    }
    const cand = obj?.status ?? obj?.state;
    const rawStatus =
        typeof cand === "string"
            ? cand.trim().toLowerCase()
            : obj?.running === false || obj?.exited === true || obj?.done === true
              ? exitCode !== undefined && exitCode !== 0
                  ? "failed"
                  : "exited"
              : obj?.running === true
                ? "running"
                : (/\b(?:status|state)\s*[:=]\s*(running|completed|exited|done|failed|error|cancelled|canceled|killed)\b/iu
                      .exec(result.text)?.[1]
                      ?.toLowerCase() ??
                  (exitCode !== undefined ? (exitCode === 0 ? "exited" : "failed") : undefined));
    const status: TaskInspectObservation["status"] =
        rawStatus === "exited"
            ? exitCode !== undefined && exitCode !== 0
                ? "failed"
                : "exited"
            : (STATUS_MAP[rawStatus ?? ""] ?? "unknown");
    return {
        status,
        ...compactObj({
            exitCode,
            output: output || undefined,
            error: result.isError ? result.text : undefined,
            raw: result.structured,
        }),
    };
}

export class EventKernel {
    readonly #store: EventStore;
    readonly #onTriggerFire: EventKernelOptions["onTriggerFire"];
    readonly #inspectTask?: TaskInspector;
    readonly #resolveAgentThread?: EventKernelOptions["resolveAgentThread"];
    readonly #heartbeatIntervalMs: number;
    readonly #taskPollInitialMs: number;
    readonly #taskPollMaxMs: number;
    readonly #now: () => number;
    readonly #waiters = new Map<string, ActiveWaiter>();
    readonly #taskWatchers = new Map<string, TaskWatchState>();
    readonly #triggerWatchKeys = new Map<string, string[]>();
    readonly #triggerPartialMatches = new Map<string, Map<number, C.HarnessEventMatch>>();
    #unsubscribeStore?: () => void;
    #timerHandle?: ReturnType<typeof setTimeout>;
    #running = false;
    #closed = false;
    constructor(options: EventKernelOptions) {
        this.#store = options.store;
        this.#onTriggerFire = options.onTriggerFire;
        this.#inspectTask = options.inspectTask;
        this.#resolveAgentThread = options.resolveAgentThread;
        this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_EVENT_WAIT_HEARTBEAT_MS;
        this.#taskPollInitialMs = options.taskPollInitialMs ?? DEFAULT_TASK_POLL_INITIAL_MS;
        this.#taskPollMaxMs = options.taskPollMaxMs ?? DEFAULT_TASK_POLL_MAX_MS;
        this.#now = options.now ?? (() => Date.now());
    }
    start(): void {
        if (this.#running) return;
        this.#closed = false;
        this.#running = true;
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = this.#store.subscribe((env) => this.#onStoreEvent(env));
        this.syncTriggers();
    }
    close(): void {
        this.#closed = true;
        this.#running = false;
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        if (this.#timerHandle) {
            clearTimeout(this.#timerHandle);
            this.#timerHandle = undefined;
        }
        for (const w of this.#taskWatchers.values()) {
            w.finished = true;
            if (w.timer) clearTimeout(w.timer);
            w.controller.abort();
        }
        this.#taskWatchers.clear();
        this.#triggerWatchKeys.clear();
        this.#triggerPartialMatches.clear();
        this.#waiters.clear();
    }
    syncTriggers(): void {
        if (this.#closed) return;
        const enabled = this.#store.listTriggers({ enabled: true });
        const activeIds = new Set(enabled.map((t) => t.id));
        for (const [id, keys] of [...this.#triggerWatchKeys.entries()]) {
            if (!activeIds.has(id)) {
                for (const k of keys) this.#releaseTaskWatch(k);
                this.#triggerWatchKeys.delete(id);
                this.#triggerPartialMatches.delete(id);
            }
        }
        const nowMs = this.#now();
        for (const trigger of enabled) {
            if (!trigger.nextFireAt && trigger.matchers.some((m) => m.kind === "timer")) {
                const nextIso = computeTriggerInitialNextFireAt(trigger.matchers, nowMs);
                if (nextIso) this.#store.updateTriggerNextFireAt(trigger.id, nextIso);
            }
            const prevKeys = this.#triggerWatchKeys.get(trigger.id) ?? [];
            const nextKeys = trigger.matchers
                .filter((m): m is Extract<C.EventMatcher, { kind: "task" }> => m.kind === "task")
                .map((m) => this.#acquireTaskWatch(trigger.threadId, m.taskId, m.instance));
            for (const oldKey of prevKeys) this.#releaseTaskWatch(oldKey);
            if (nextKeys.length) this.#triggerWatchKeys.set(trigger.id, nextKeys);
            else this.#triggerWatchKeys.delete(trigger.id);
        }
        this.#rescheduleTimerLoop();
    }
    listThreadWaits(threadId: string): C.ThreadBackgroundItem[] {
        const out: C.ThreadBackgroundItem[] = [];
        for (const w of this.#waiters.values()) {
            if (w.threadId !== threadId) continue;
            out.push({
                id: `wait:${w.id}`,
                kind: "wait",
                status: "waiting",
                label: w.label,
                detail: "event_wait",
                startedAt: w.startedAt,
            });
        }
        return out;
    }
    async waitForEvents(req: EventWaitRequest): Promise<C.EventWaitResult> {
        const startedAt = this.#now();
        const matchMode: C.EventWaitMatchMode = req.match ?? "any";
        const matchers = req.events;
        if (matchers.length === 0 || req.signal?.aborted) {
            return {
                self: req.selfPath,
                matched: matchers.length === 0,
                timedOut: false,
                aborted: Boolean(req.signal?.aborted),
                elapsedMs: 0,
                events: [],
                pendingCount: matchers.length,
            };
        }
        const waiterId = `waiter:${randomUUID()}`;
        const matched = new Map<number, C.HarnessEventMatch>();
        const satisfied = (): boolean =>
            matchMode === "all" ? matched.size >= matchers.length : matched.size > 0;
        const makeRes = (timedOut: boolean, aborted: boolean): C.EventWaitResult => {
            const ok = satisfied();
            return {
                self: req.selfPath,
                matched: ok,
                timedOut: timedOut && !ok,
                aborted: aborted && !ok,
                elapsedMs: Math.max(0, this.#now() - startedAt),
                events: [...matched.values()],
                pendingCount: Math.max(0, matchers.length - matched.size),
            };
        };
        for (let i = 0; i < matchers.length; i += 1) {
            const m = matchers[i]!;
            if (m.kind === "agent" && m.on === "idle") {
                const target = this.#resolveMatcherAgent(req.threadId, m);
                if (target && IDLE_STATES.has(target.runState)) {
                    matched.set(i, {
                        id: randomUUID(),
                        kind: "agent",
                        timestamp: new Date(this.#now()).toISOString(),
                        summary: `Agent ${target.path} is already ${target.runState}`,
                        sourceId: target.id,
                        payload: {
                            threadId: target.id,
                            agent: target.path,
                            runState: target.runState,
                        },
                    });
                }
            } else if (m.kind === "timer") {
                const fireAt = computeTimerMatcherFireAt(m, startedAt);
                if (fireAt !== undefined && fireAt <= startedAt) {
                    matched.set(i, {
                        id: randomUUID(),
                        kind: "timer",
                        timestamp: new Date(this.#now()).toISOString(),
                        summary: "Timer elapsed",
                        sourceId: waiterId,
                    });
                }
            }
        }
        if (satisfied()) return makeRes(false, false);
        return await new Promise<C.EventWaitResult>((resolveWait) => {
            let settled = false;
            const timers: ReturnType<typeof setTimeout>[] = [];
            let hb: ReturnType<typeof setInterval> | undefined;
            const taskKeys: string[] = [];
            const finish = (timedOut: boolean, aborted: boolean): void => {
                if (settled) return;
                settled = true;
                this.#waiters.delete(waiterId);
                for (const t of timers) clearTimeout(t);
                if (hb) clearInterval(hb);
                for (const k of taskKeys) this.#releaseTaskWatch(k);
                req.signal?.removeEventListener("abort", onAbort);
                resolveWait(makeRes(timedOut, aborted));
            };
            const onAbort = (): void => finish(false, true);
            const waitLabel =
                matchers
                    .slice(0, 2)
                    .map((m) =>
                        m.kind === "task"
                            ? `task ${m.taskId}`
                            : m.kind === "agent"
                              ? `agent ${m.agent ?? m.threadId ?? ""}`.trim()
                              : m.kind === "timer"
                                ? m.cron
                                    ? `cron ${m.cron}`
                                    : m.afterMs !== undefined
                                      ? `timer ${Math.round(m.afterMs / 1000)}s`
                                      : "timer"
                                : m.kind,
                    )
                    .join(", ") + (matchers.length > 2 ? ` +${matchers.length - 2}` : "");
            const waiter: ActiveWaiter = {
                id: waiterId,
                threadId: req.threadId,
                label: waitLabel || "event_wait",
                startedAt: new Date(startedAt).toISOString(),
                onEvent: (event): boolean => {
                    if (settled) return false;
                    let hit = false;
                    for (let i = 0; i < matchers.length; i += 1) {
                        if (matched.has(i)) continue;
                        if (
                            this.#matches(matchers[i]!, event, {
                                ownerId: waiterId,
                                threadId: req.threadId,
                                sid: req.sid,
                                matcherIndex: i,
                            })
                        ) {
                            matched.set(i, toMatch(event));
                            hit = true;
                        }
                    }
                    if (hit && satisfied()) finish(false, false);
                    return hit;
                },
            };
            this.#waiters.set(waiterId, waiter);
            req.signal?.addEventListener("abort", onAbort, { once: true });
            for (let i = 0; i < matchers.length; i += 1) {
                if (matched.has(i)) continue;
                const m = matchers[i]!;
                if (m.kind === "timer") {
                    const fireAt = computeTimerMatcherFireAt(m, this.#now());
                    if (fireAt !== undefined) {
                        const idx = i;
                        const t = setTimeout(
                            () => {
                                if (settled) return;
                                waiter.onEvent({
                                    id: randomUUID(),
                                    kind: "timer",
                                    timestamp: new Date(this.#now()).toISOString(),
                                    summary: m.cron
                                        ? `Cron timer fired (${m.cron})`
                                        : m.at
                                          ? `Scheduled timer fired (${m.at})`
                                          : `Timer elapsed (${m.afterMs ?? 0}ms)`,
                                    sourceId: waiterId,
                                    payload: {
                                        matcherIndex: idx,
                                        ...compactObj({
                                            afterMs: m.afterMs,
                                            at: m.at,
                                            cron: m.cron,
                                        }),
                                    },
                                });
                            },
                            Math.max(0, fireAt - this.#now()),
                        );
                        t.unref?.();
                        timers.push(t);
                    }
                } else if (m.kind === "task") {
                    taskKeys.push(this.#acquireTaskWatch(req.threadId, m.taskId, m.instance));
                }
            }
            if (typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs)) {
                const t = setTimeout(
                    () => finish(true, false),
                    Math.max(0, Math.floor(req.timeoutMs)),
                );
                t.unref?.();
                timers.push(t);
            }
            if (req.onProgress && this.#heartbeatIntervalMs > 0) {
                hb = setInterval(() => {
                    if (settled) return;
                    const sec = Math.round(Math.max(0, this.#now() - startedAt) / 1000);
                    try {
                        req.onProgress?.(
                            `[event_wait] waiting (${sec}s elapsed, ${matched.size}/${matchers.length} matched)...\n`,
                        );
                    } catch {
                        /* ignore */
                    }
                }, this.#heartbeatIntervalMs);
                hb.unref?.();
            }
        });
    }
    publish(input: KernelEventInput): { matchedWaiters: number; matchedTriggers: number } {
        const event: KernelEvent = {
            ...input,
            id: input.id ?? randomUUID(),
            timestamp: input.timestamp ?? new Date(this.#now()).toISOString(),
        };
        let matchedWaiters = 0;
        for (const w of [...this.#waiters.values()]) if (w.onEvent(event)) matchedWaiters += 1;
        return { matchedWaiters, matchedTriggers: this.#evaluateTriggers(event) };
    }
    publishTaskEvent(params: {
        readonly taskId: string;
        readonly instance?: string;
        readonly threadId?: string;
        readonly status: "exited" | "completed" | "failed" | "pattern";
        readonly exitCode?: number;
        readonly output?: string;
        readonly summary?: string;
        readonly payload?: C.JsonValue;
    }): { matchedWaiters: number; matchedTriggers: number } {
        return this.publish({
            kind: "task",
            summary:
                params.summary ??
                (params.status === "pattern"
                    ? `Task ${params.taskId} matched output pattern`
                    : `Task ${params.taskId} ${params.status}${params.exitCode !== undefined ? ` (exitCode=${params.exitCode})` : ""}`),
            sourceId: params.taskId,
            taskId: params.taskId,
            taskStatus: params.status,
            ...compactObj({
                threadId: params.threadId,
                instance: params.instance,
                taskOutput: params.output,
            }),
            payload: params.payload ?? {
                taskId: params.taskId,
                status: params.status,
                ...compactObj({
                    instance: params.instance,
                    exitCode: params.exitCode,
                    output: params.output?.slice(-4000),
                }),
            },
        });
    }
    publishChannelEvent(params: {
        readonly channelId: string;
        readonly bindingId?: string;
        readonly threadId?: string;
        readonly chatId?: string;
        readonly from?: string;
        readonly text: string;
        readonly payload?: C.JsonValue;
    }): { matchedWaiters: number; matchedTriggers: number } {
        const excerpt = params.text.length > 240 ? `${params.text.slice(0, 240)}...` : params.text;
        return this.publish({
            kind: "channel",
            summary: `Inbound message on channel ${params.channelId}${params.from ? ` from ${params.from}` : ""}: ${excerpt}`,
            sourceId: params.bindingId ?? params.channelId,
            channelId: params.channelId,
            ...compactObj({
                threadId: params.threadId,
                bindingId: params.bindingId,
                from: params.from,
            }),
            payload: params.payload ?? {
                channelId: params.channelId,
                text: params.text,
                ...compactObj({
                    bindingId: params.bindingId,
                    chatId: params.chatId,
                    from: params.from,
                }),
            },
        });
    }
    publishCallback(
        callbackId: string,
        payload: C.JsonValue,
        providedSecret?: string,
    ): CallbackPublishResult {
        const all = this.#store.findTriggersByCallbackId(callbackId);
        const secretProtected = all.filter((t) => Boolean(t.callbackSecret));
        const authorized = new Set(
            all
                .filter(
                    (t) =>
                        !t.callbackSecret ||
                        (providedSecret !== undefined && constEq(t.callbackSecret, providedSecret)),
                )
                .map((t) => t.id),
        );
        if (secretProtected.length > 0 && authorized.size === 0) {
            return {
                ok: false,
                unauthorized: true,
                callbackId,
                matchedTriggers: 0,
                matchedWaiters: 0,
            };
        }
        const event: KernelEvent = {
            id: randomUUID(),
            kind: "callback",
            timestamp: new Date(this.#now()).toISOString(),
            summary: `Callback received (${callbackId})`,
            sourceId: callbackId,
            callbackId,
            payload,
        };
        let matchedWaiters = 0;
        for (const w of [...this.#waiters.values()]) if (w.onEvent(event)) matchedWaiters += 1;
        return {
            ok: true,
            callbackId,
            matchedTriggers: this.#evaluateTriggers(event, authorized),
            matchedWaiters,
        };
    }
    async fireTriggerNow(
        triggerId: string,
        payload?: C.JsonValue,
    ): Promise<{ trigger: C.TriggerRecord; fired: boolean }> {
        const trigger = this.#store.getTrigger(triggerId);
        if (!trigger) throw new Error(`Trigger "${triggerId}" not found.`);
        const nowIso = new Date(this.#now()).toISOString();
        const updated = this.#store.markTriggerFired(trigger.id, {
            triggeredAt: nowIso,
            nextFireAt: computeTriggerRecurringNextFireAt(trigger, this.#now()) ?? null,
            disableOnce: true,
            forceWhenDisabled: true,
        });
        if (!updated) return { trigger, fired: false };
        this.#emitTriggersUpdated(updated.threadId);
        this.syncTriggers();
        await this.#dispatchTrigger(updated, [
            {
                id: randomUUID(),
                kind: updated.matchers[0]?.kind ?? "callback",
                timestamp: nowIso,
                summary: `Manually fired trigger "${updated.label}"`,
                sourceId: updated.id,
                ...compactObj({ payload }),
            },
        ]);
        return { trigger: updated, fired: true };
    }
    #onStoreEvent(env: C.StoredEventEnvelope): void {
        const ev = env.event;
        if (ev.type === "turn.completed") {
            const thread = this.#store.getThread(ev.turn.threadId);
            this.publish({
                kind: "agent",
                timestamp: env.timestamp,
                summary:
                    ev.turn.state === "failed"
                        ? `Agent ${thread?.path ?? ev.turn.threadId} failed: ${ev.turn.error ?? "unknown error"}`
                        : `Agent ${thread?.path ?? ev.turn.threadId} completed turn`,
                sourceId: ev.turn.threadId,
                threadId: ev.turn.threadId,
                agentThreadId: ev.turn.threadId,
                agentEvent: ev.turn.state === "failed" ? "failed" : "completed",
                ...compactObj({ sid: thread?.sid, agentPath: thread?.path }),
                payload: {
                    threadId: ev.turn.threadId,
                    turnId: ev.turn.id,
                    state: ev.turn.state,
                    ...compactObj({ agent: thread?.path, error: ev.turn.error }),
                },
            });
        } else if (ev.type === "approval.requested") {
            const thread = this.#store.getThread(ev.approval.threadId);
            this.publish({
                kind: "agent",
                timestamp: env.timestamp,
                summary: `Agent ${ev.approval.threadPath} needs approval for ${ev.approval.toolName}`,
                sourceId: ev.approval.id,
                threadId: ev.approval.threadId,
                agentPath: ev.approval.threadPath,
                agentThreadId: ev.approval.threadId,
                agentEvent: "approval_needed",
                ...compactObj({ sid: thread?.sid }),
                payload: {
                    approvalId: ev.approval.id,
                    threadId: ev.approval.threadId,
                    agent: ev.approval.threadPath,
                    toolName: ev.approval.toolName,
                    summary: ev.approval.summary,
                },
            });
        } else if (
            ev.type === "item.appended" &&
            (ev.item.kind === "user_message" || ev.item.kind === "agent_event")
        ) {
            const item = ev.item;
            const thread = this.#store.getThread(item.threadId);
            this.publish({
                kind: "agent",
                timestamp: env.timestamp,
                summary: item.kind === "agent_event" ? item.summary : item.text.slice(0, 240),
                sourceId: item.id,
                threadId: item.threadId,
                agentThreadId: item.threadId,
                agentEvent: "message",
                ...compactObj({ sid: thread?.sid, agentPath: thread?.path }),
                payload: {
                    threadId: item.threadId,
                    itemId: item.id,
                    kind: item.kind,
                    ...compactObj({ agent: thread?.path }),
                },
            });
        } else if (ev.type === "board.posted") {
            const p = ev.post;
            this.publish({
                kind: "board",
                timestamp: env.timestamp,
                summary: `[Board] ${p.title} by ${p.authorPath}: ${p.content.slice(0, 240)}`,
                sourceId: p.id,
                sid: p.sid,
                boardTopic: p.title,
                payload: {
                    postId: p.id,
                    sid: p.sid,
                    authorPath: p.authorPath,
                    title: p.title,
                    content: p.content,
                },
            });
        } else if (ev.type === "thread.deleted" || ev.type === "thread.terminated") {
            this.syncTriggers();
        }
    }
    #evaluateTriggers(event: KernelEvent, allowedCallbackIds?: ReadonlySet<string>): number {
        let fired = 0;
        for (const trigger of this.#store.listTriggers({ enabled: true })) {
            if (
                event.kind === "callback" &&
                allowedCallbackIds &&
                !allowedCallbackIds.has(trigger.id)
            )
                continue;
            const thread = this.#store.getThread(trigger.threadId);
            if (!thread || thread.lifecycle !== "alive") continue;
            let partial = this.#triggerPartialMatches.get(trigger.id);
            let hit = false;
            for (let i = 0; i < trigger.matchers.length; i += 1) {
                if (partial?.has(i)) continue;
                if (
                    this.#matches(trigger.matchers[i]!, event, {
                        ownerId: trigger.id,
                        threadId: trigger.threadId,
                        sid: thread.sid,
                        matcherIndex: i,
                    })
                ) {
                    if (!partial)
                        this.#triggerPartialMatches.set(trigger.id, (partial = new Map()));
                    partial.set(i, toMatch(event));
                    hit = true;
                }
            }
            if (
                !hit ||
                !partial ||
                (trigger.match === "all" && partial.size < trigger.matchers.length)
            )
                continue;
            const matches = [...partial.values()];
            this.#triggerPartialMatches.delete(trigger.id);
            const nowMs = this.#now();
            const updated = this.#store.markTriggerFired(trigger.id, {
                triggeredAt: new Date(nowMs).toISOString(),
                nextFireAt: computeTriggerRecurringNextFireAt(trigger, nowMs) ?? null,
                disableOnce: true,
            });
            if (!updated) continue;
            fired += 1;
            this.#emitTriggersUpdated(updated.threadId);
            void this.#dispatchTrigger(updated, matches);
        }
        if (fired > 0) this.syncTriggers();
        return fired;
    }
    async #dispatchTrigger(
        trigger: C.TriggerRecord,
        matches: readonly C.HarnessEventMatch[],
    ): Promise<void> {
        try {
            await this.#onTriggerFire(trigger, matches);
        } catch (err) {
            this.#store.updateTriggerError(trigger.id, formatErrorMessage(err));
            this.#emitTriggersUpdated(trigger.threadId);
        }
    }
    #emitTriggersUpdated(threadId: string): void {
        const thread = this.#store.getThread(threadId);
        this.#store.appendEvent(
            {
                type: "triggers.updated",
                threadId,
                triggers: this.#store.listTriggers({ threadId }),
            },
            { threadId, ...compactObj({ projectId: thread?.projectId, sid: thread?.sid }) },
        );
    }
    #rescheduleTimerLoop(): void {
        if (this.#timerHandle) {
            clearTimeout(this.#timerHandle);
            this.#timerHandle = undefined;
        }
        if (this.#closed || !this.#running) return;
        let earliest: number | undefined;
        for (const t of this.#store.listTriggers({ enabled: true })) {
            if (!t.nextFireAt) continue;
            const ms = Date.parse(t.nextFireAt);
            if (!Number.isNaN(ms) && (earliest === undefined || ms < earliest)) earliest = ms;
        }
        if (earliest === undefined) return;
        this.#timerHandle = setTimeout(
            () => {
                this.#timerHandle = undefined;
                this.#fireDueTimers();
            },
            Math.min(Math.max(0, earliest - this.#now()), MAX_TIMER_SLEEP_MS),
        );
        this.#timerHandle.unref?.();
    }
    #fireDueTimers(): void {
        if (this.#closed || !this.#running) return;
        const nowMs = this.#now();
        for (const t of this.#store.listTriggers({ enabled: true })) {
            if (!t.nextFireAt) continue;
            const due = Date.parse(t.nextFireAt);
            if (Number.isNaN(due) || due > nowMs) continue;
            const tm = t.matchers.find((m): m is C.TimerEventMatcher => m.kind === "timer");
            this.#evaluateTriggers({
                id: randomUUID(),
                kind: "timer",
                timestamp: new Date(nowMs).toISOString(),
                summary: tm?.cron
                    ? `Cron trigger "${t.label}" (${tm.cron})`
                    : `Timer trigger "${t.label}" due`,
                sourceId: t.id,
                threadId: t.threadId,
                payload: {
                    triggerId: t.id,
                    scheduledFor: t.nextFireAt,
                    ...compactObj({ cron: tm?.cron }),
                },
            });
        }
        this.#rescheduleTimerLoop();
    }
    #acquireTaskWatch(threadId: string, taskId: string, instance?: string): string {
        const key = `${threadId}::${instance ?? ""}::${taskId}`;
        const existing = this.#taskWatchers.get(key);
        if (existing && !existing.finished) {
            existing.refCount += 1;
            return key;
        }
        const state: TaskWatchState = {
            key,
            threadId,
            taskId,
            refCount: 1,
            controller: new AbortController(),
            intervalMs: this.#taskPollInitialMs,
            lastOutput: "",
            finished: false,
            inFlight: false,
            ...compactObj({ instance }),
        };
        this.#taskWatchers.set(key, state);
        if (this.#inspectTask) this.#scheduleTaskPoll(state, 0);
        return key;
    }
    #releaseTaskWatch(key: string): void {
        const state = this.#taskWatchers.get(key);
        if (!state) return;
        if ((state.refCount -= 1) <= 0) {
            state.finished = true;
            if (state.timer) clearTimeout(state.timer);
            state.controller.abort();
            this.#taskWatchers.delete(key);
        }
    }
    #scheduleTaskPoll(state: TaskWatchState, delayMs: number): void {
        if (state.finished || this.#closed) return;
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.#pollTaskOnce(state);
        }, delayMs);
        state.timer.unref?.();
    }
    async #pollTaskOnce(state: TaskWatchState): Promise<void> {
        if (state.finished || state.inFlight || this.#closed || !this.#inspectTask) return;
        state.inFlight = true;
        try {
            const obs = await this.#inspectTask({
                threadId: state.threadId,
                taskId: state.taskId,
                signal: state.controller.signal,
                ...compactObj({ instance: state.instance }),
            });
            if (state.finished || state.controller.signal.aborted) return;
            if (!obs) {
                state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
                return;
            }
            const nextOut = obs.output ?? "";
            const changed = nextOut.length > 0 && nextOut !== state.lastOutput;
            if (changed) {
                state.lastOutput = nextOut;
                state.intervalMs = this.#taskPollInitialMs;
            } else {
                state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
            }
            if (DONE_TASK_STATUSES.has(obs.status)) {
                state.finished = true;
                this.publishTaskEvent({
                    taskId: state.taskId,
                    threadId: state.threadId,
                    status:
                        obs.status === "failed"
                            ? "failed"
                            : obs.status === "completed"
                              ? "completed"
                              : "exited",
                    ...compactObj({
                        instance: state.instance,
                        exitCode: obs.exitCode,
                        output: nextOut || undefined,
                        payload: obs.raw,
                    }),
                });
                return;
            }
            if (changed) {
                this.publishTaskEvent({
                    taskId: state.taskId,
                    threadId: state.threadId,
                    status: "pattern",
                    output: nextOut,
                    ...compactObj({ instance: state.instance, payload: obs.raw }),
                });
            }
        } catch {
            state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
        } finally {
            state.inFlight = false;
            if (!state.finished && !state.controller.signal.aborted && !this.#closed)
                this.#scheduleTaskPoll(state, state.intervalMs);
        }
    }
    #resolveMatcherAgent(
        callerThreadId: string,
        m: C.AgentEventMatcher,
    ): C.ThreadRecord | undefined {
        if (m.threadId) return this.#store.getThread(m.threadId);
        if (!m.agent) return undefined;
        const resolved = this.#resolveAgentThread?.(callerThreadId, m.agent);
        if (resolved) return resolved;
        const caller = this.#store.getThread(callerThreadId);
        return caller?.sid
            ? this.#store
                  .listSessionThreads(caller.sid)
                  .find(
                      (t) =>
                          t.path === m.agent || t.path.endsWith(`/${m.agent}`) || t.id === m.agent,
                  )
            : undefined;
    }
    #matches(
        m: C.EventMatcher,
        e: KernelEvent,
        ctx: {
            readonly ownerId: string;
            readonly threadId: string;
            readonly sid: string;
            readonly matcherIndex: number;
        },
    ): boolean {
        if (m.kind !== e.kind) return false;
        switch (m.kind) {
            case "task": {
                if (
                    e.taskId !== m.taskId ||
                    (m.instance?.trim() && e.instance && e.instance !== m.instance)
                )
                    return false;
                if ((m.on ?? "exit") === "exit")
                    return (
                        e.taskStatus === "exited" ||
                        e.taskStatus === "completed" ||
                        e.taskStatus === "failed"
                    );
                if (!m.pattern || !e.taskOutput) return false;
                try {
                    return new RegExp(m.pattern, "u").test(e.taskOutput);
                } catch {
                    return e.taskOutput.includes(m.pattern);
                }
            }
            case "agent": {
                if (m.threadId) {
                    if (e.agentThreadId !== m.threadId) return false;
                } else if (m.agent) {
                    const target = this.#resolveMatcherAgent(ctx.threadId, m);
                    const pathHit = Boolean(
                        e.agentPath &&
                        (e.agentPath === m.agent || e.agentPath.endsWith(`/${m.agent}`)),
                    );
                    if (!(target && e.agentThreadId === target.id) && !pathHit) return false;
                } else if (
                    (e.sid && e.sid !== ctx.sid) ||
                    (e.agentThreadId === ctx.threadId && e.agentEvent !== "message")
                )
                    return false;
                if (!m.on)
                    return (
                        e.agentEvent === "completed" ||
                        e.agentEvent === "failed" ||
                        e.agentEvent === "message" ||
                        e.agentEvent === "approval_needed"
                    );
                return m.on === "idle"
                    ? e.agentEvent === "idle" ||
                          e.agentEvent === "completed" ||
                          e.agentEvent === "failed"
                    : e.agentEvent === m.on;
            }
            case "timer":
                return (
                    e.sourceId === ctx.ownerId &&
                    (!isRecord(e.payload) ||
                        typeof e.payload.matcherIndex !== "number" ||
                        e.payload.matcherIndex === ctx.matcherIndex)
                );
            case "callback":
                return e.callbackId === m.callbackId;
            case "channel":
                return (
                    (!m.channelId || e.channelId === m.channelId) &&
                    (!m.bindingId || e.bindingId === m.bindingId) &&
                    (!m.from || e.from === m.from) &&
                    (e.threadId === undefined || e.threadId === ctx.threadId)
                );
            case "board":
                return (
                    (!e.sid || e.sid === ctx.sid) &&
                    (!m.topic?.trim() ||
                        `${e.boardTopic ?? ""} ${e.summary}`
                            .toLowerCase()
                            .includes(m.topic.trim().toLowerCase()))
                );
        }
    }
}
