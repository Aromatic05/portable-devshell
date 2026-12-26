import { randomUUID, timingSafeEqual } from "node:crypto";

import type {
    AgentEventMatcher,
    BoardEventMatcher,
    CallbackEventMatcher,
    ChannelEventMatcher,
    EventMatcher,
    EventMatcherKind,
    EventWaitMatchMode,
    EventWaitResult,
    HarnessEventMatch,
    JsonValue,
    StoredEventEnvelope,
    TaskEventMatcher,
    ThreadRecord,
    TimerEventMatcher,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";

import type { EventStore } from "./EventStore.js";

export const DEFAULT_EVENT_WAIT_HEARTBEAT_MS = 12_000;
export const DEFAULT_TASK_POLL_INITIAL_MS = 400;
export const DEFAULT_TASK_POLL_MAX_MS = 2_000;
const MAX_TIMER_SLEEP_MS = 30_000;
const MAX_CRON_SEARCH_MINUTES = 527_040; // ~1 leap year

export interface TaskInspectObservation {
    readonly status: "running" | "completed" | "failed" | "exited" | "cancelled" | "unknown";
    readonly exitCode?: number;
    readonly output?: string;
    readonly error?: string;
    readonly raw?: JsonValue;
}

export type TaskInspector = (params: {
    readonly threadId: string;
    readonly taskId: string;
    readonly instance?: string;
    readonly signal: AbortSignal;
}) => Promise<TaskInspectObservation | undefined>;

export interface KernelEventInput {
    readonly id?: string;
    readonly kind: EventMatcherKind;
    readonly timestamp?: string;
    readonly summary: string;
    readonly sourceId?: string;
    readonly threadId?: string;
    readonly sid?: string;
    readonly payload?: JsonValue;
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
    readonly events: readonly EventMatcher[];
    readonly match?: EventWaitMatchMode;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (chunk: string) => void;
}

export interface EventKernelOptions {
    readonly store: EventStore;
    readonly onTriggerFire: (
        trigger: TriggerRecord,
        matches: readonly HarnessEventMatch[],
    ) => Promise<void> | void;
    readonly inspectTask?: TaskInspector;
    readonly resolveAgentThread?: (
        callerThreadId: string,
        agentRef: string,
    ) => ThreadRecord | undefined;
    readonly heartbeatIntervalMs?: number;
    readonly taskPollInitialMs?: number;
    readonly taskPollMaxMs?: number;
    readonly now?: () => number;
}

interface ActiveWaiter {
    readonly id: string;
    readonly threadId: string;
    readonly sid: string;
    readonly match: EventWaitMatchMode;
    readonly matchers: readonly EventMatcher[];
    readonly matchedByIndex: Map<number, HarnessEventMatch>;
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

function constantTimeEquals(expected: string, provided: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function toHarnessEventMatch(event: KernelEvent): HarnessEventMatch {
    return {
        id: event.id,
        kind: event.kind,
        timestamp: event.timestamp,
        summary: event.summary,
        ...(event.sourceId !== undefined ? { sourceId: event.sourceId } : {}),
        ...(event.payload !== undefined ? { payload: event.payload } : {}),
    };
}

function matchCronField(expr: string, value: number, isDayOfWeek = false): boolean {
    const trimmed = expr.trim();
    if (trimmed === "*") return true;
    const normalizedVal = isDayOfWeek && value === 7 ? 0 : value;

    for (const rawPart of trimmed.split(",")) {
        const piece = rawPart.trim();
        if (!piece) continue;

        const [rangePart, stepPart] = piece.split("/");
        const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
        if (!Number.isInteger(step) || step <= 0) continue;

        if (rangePart === "*") {
            if (normalizedVal % step === 0) return true;
            continue;
        }

        const rangeMatch = /^(\d+)-(\d+)$/u.exec(rangePart ?? "");
        if (rangeMatch) {
            const start = Number.parseInt(rangeMatch[1]!, 10);
            const end = Number.parseInt(rangeMatch[2]!, 10);
            const checkVal = isDayOfWeek && end === 7 && normalizedVal === 0 ? 7 : normalizedVal;
            if (checkVal >= start && checkVal <= end && (checkVal - start) % step === 0) {
                return true;
            }
            continue;
        }

        const exact = Number.parseInt(rangePart ?? "", 10);
        if (Number.isInteger(exact)) {
            const normalizedExact = isDayOfWeek && exact === 7 ? 0 : exact;
            if (normalizedExact === normalizedVal) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Computes the next firing epoch ms strictly after `afterMs` for a 5-field cron
 * expression (`min hour dom month dow`) or `@every <N>(s|m|h)` shorthand.
 */
export function computeNextCronFireAt(cronExpr: string, afterMs: number): number | undefined {
    const expr = cronExpr.trim();
    if (!expr) return undefined;

    const everyMatch = /^@every\s+(\d+)(ms|s|m|h)$/iu.exec(expr);
    if (everyMatch) {
        const amount = Number.parseInt(everyMatch[1]!, 10);
        if (!Number.isInteger(amount) || amount <= 0) return undefined;
        const unit = everyMatch[2]!.toLowerCase();
        const intervalMs =
            unit === "ms"
                ? amount
                : unit === "s"
                  ? amount * 1_000
                  : unit === "m"
                    ? amount * 60_000
                    : amount * 3_600_000;
        return afterMs + intervalMs;
    }

    const parts = expr.split(/\s+/u);
    if (parts.length !== 5) return undefined;
    const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts as [
        string,
        string,
        string,
        string,
        string,
    ];

    // Advance to the start of the next whole minute strictly after afterMs
    const candidate = new Date(afterMs);
    candidate.setSeconds(0, 0);
    candidate.setMinutes(candidate.getMinutes() + 1);

    let steps = 0;
    while (steps < MAX_CRON_SEARCH_MINUTES) {
        const month = candidate.getMonth() + 1;
        if (!matchCronField(monthExpr, month)) {
            candidate.setMonth(candidate.getMonth() + 1, 1);
            candidate.setHours(0, 0, 0, 0);
            steps += 60 * 24;
            continue;
        }
        const dom = candidate.getDate();
        const dow = candidate.getDay();
        if (!matchCronField(domExpr, dom) || !matchCronField(dowExpr, dow, true)) {
            candidate.setDate(candidate.getDate() + 1);
            candidate.setHours(0, 0, 0, 0);
            steps += 60 * 24;
            continue;
        }
        const hour = candidate.getHours();
        if (!matchCronField(hourExpr, hour)) {
            candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
            steps += 60;
            continue;
        }
        const minute = candidate.getMinutes();
        if (matchCronField(minExpr, minute)) {
            return candidate.getTime();
        }
        candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
        steps += 1;
    }
    return undefined;
}

export function computeTimerMatcherFireAt(
    matcher: TimerEventMatcher,
    nowMs = Date.now(),
): number | undefined {
    if (typeof matcher.afterMs === "number" && Number.isFinite(matcher.afterMs)) {
        return nowMs + Math.max(0, matcher.afterMs);
    }
    if (typeof matcher.at === "string" && matcher.at.trim().length > 0) {
        const parsed = Date.parse(matcher.at);
        if (!Number.isNaN(parsed)) {
            return parsed;
        }
        return undefined;
    }
    if (typeof matcher.cron === "string" && matcher.cron.trim().length > 0) {
        return computeNextCronFireAt(matcher.cron, nowMs);
    }
    return undefined;
}

export function computeTriggerInitialNextFireAt(
    matchers: readonly EventMatcher[],
    nowMs = Date.now(),
): string | undefined {
    let earliest: number | undefined;
    for (const matcher of matchers) {
        if (matcher.kind !== "timer") continue;
        const ts = computeTimerMatcherFireAt(matcher, nowMs);
        if (ts !== undefined && (earliest === undefined || ts < earliest)) {
            earliest = ts;
        }
    }
    return earliest !== undefined ? new Date(earliest).toISOString() : undefined;
}

export function computeTriggerRecurringNextFireAt(
    trigger: TriggerRecord,
    nowMs = Date.now(),
): string | undefined {
    if (trigger.once) return undefined;
    let earliest: number | undefined;
    for (const matcher of trigger.matchers) {
        if (matcher.kind !== "timer") continue;
        let nextMs: number | undefined;
        if (matcher.cron) {
            nextMs = computeNextCronFireAt(matcher.cron, nowMs);
        } else if (
            typeof matcher.afterMs === "number" &&
            Number.isFinite(matcher.afterMs) &&
            matcher.afterMs > 0
        ) {
            nextMs = nowMs + matcher.afterMs;
        }
        if (nextMs !== undefined && (earliest === undefined || nextMs < earliest)) {
            earliest = nextMs;
        }
    }
    return earliest !== undefined ? new Date(earliest).toISOString() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a DevShell `ds_task_inspect` (or `ds_task_input`) result into a normalized
 * `TaskInspectObservation` used by `EventKernel`'s background `TaskWatcher`.
 */
export function parseTaskInspectToolResult(result: {
    readonly text: string;
    readonly structured?: JsonValue;
    readonly isError?: boolean;
}): TaskInspectObservation {
    const structured = isRecord(result.structured) ? result.structured : undefined;
    let parsedTextObj: Record<string, unknown> | undefined;
    if (!structured && result.text.trim().startsWith("{")) {
        try {
            const candidate = JSON.parse(result.text) as unknown;
            if (isRecord(candidate)) parsedTextObj = candidate;
        } catch {
            // plain text output
        }
    }
    const obj = structured ?? parsedTextObj;

    const outputParts: string[] = [];
    if (obj) {
        for (const key of ["stdout", "stderr", "screen", "output", "text"] as const) {
            const val = obj[key];
            if (typeof val === "string" && val.length > 0) {
                outputParts.push(val);
            }
        }
    }
    const output = outputParts.length > 0 ? outputParts.join("\n") : result.text;

    let exitCode: number | undefined;
    if (obj) {
        const rawCode = obj.exitCode ?? obj.exit_code;
        if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
            exitCode = rawCode;
        }
    }
    if (exitCode === undefined) {
        const codeMatch = /\bexit(?:_?code)?\s*[:=]\s*(-?\d+)\b/iu.exec(result.text);
        if (codeMatch) {
            const parsed = Number.parseInt(codeMatch[1]!, 10);
            if (Number.isFinite(parsed)) exitCode = parsed;
        }
    }

    let rawStatus: string | undefined;
    if (obj) {
        const candidate = obj.status ?? obj.state;
        if (typeof candidate === "string") {
            rawStatus = candidate.trim().toLowerCase();
        } else if (obj.running === false || obj.exited === true || obj.done === true) {
            rawStatus = exitCode !== undefined && exitCode !== 0 ? "failed" : "exited";
        } else if (obj.running === true) {
            rawStatus = "running";
        }
    }
    if (!rawStatus) {
        const statusMatch =
            /\b(?:status|state)\s*[:=]\s*(running|completed|exited|done|failed|error|cancelled|canceled|killed)\b/iu.exec(
                result.text,
            );
        if (statusMatch) {
            rawStatus = statusMatch[1]!.toLowerCase();
        } else if (exitCode !== undefined) {
            rawStatus = exitCode === 0 ? "exited" : "failed";
        }
    }

    let status: TaskInspectObservation["status"] = "unknown";
    if (rawStatus === "running" || rawStatus === "alive" || rawStatus === "active") {
        status = "running";
    } else if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "succeeded") {
        status = "completed";
    } else if (rawStatus === "exited") {
        status = exitCode !== undefined && exitCode !== 0 ? "failed" : "exited";
    } else if (rawStatus === "failed" || rawStatus === "error") {
        status = "failed";
    } else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "killed") {
        status = "cancelled";
    }

    return {
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(output.length > 0 ? { output } : {}),
        ...(result.isError ? { error: result.text } : {}),
        ...(result.structured !== undefined ? { raw: result.structured } : {}),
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
    readonly #triggerPartialMatches = new Map<string, Map<number, HarnessEventMatch>>();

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
        this.#unsubscribeStore = this.#store.subscribe((envelope) => {
            this.#onStoreEvent(envelope);
        });

        this.syncTriggers();
    }

    close(): void {
        this.#closed = true;
        this.#running = false;
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        if (this.#timerHandle !== undefined) {
            clearTimeout(this.#timerHandle);
            this.#timerHandle = undefined;
        }
        for (const watcher of this.#taskWatchers.values()) {
            watcher.finished = true;
            if (watcher.timer !== undefined) {
                clearTimeout(watcher.timer);
            }
            watcher.controller.abort();
        }
        this.#taskWatchers.clear();
        this.#triggerWatchKeys.clear();
        this.#triggerPartialMatches.clear();
        this.#waiters.clear();
    }

    /**
     * Synchronizes background timers & TaskWatchers with the persisted triggers in SQLite.
     * Safe to call after any trigger upsert, delete, enable/disable, or daemon restart.
     */
    syncTriggers(): void {
        if (this.#closed) return;
        const enabledTriggers = this.#store.listTriggers({ enabled: true });
        const activeTriggerIds = new Set(enabledTriggers.map((t) => t.id));

        // Release task watchers for removed/disabled triggers
        for (const [triggerId, keys] of [...this.#triggerWatchKeys.entries()]) {
            if (!activeTriggerIds.has(triggerId)) {
                for (const key of keys) {
                    this.#releaseTaskWatch(key);
                }
                this.#triggerWatchKeys.delete(triggerId);
                this.#triggerPartialMatches.delete(triggerId);
            }
        }

        const nowMs = this.#now();
        for (const trigger of enabledTriggers) {
            // Ensure timer triggers have a persisted nextFireAt
            const hasTimer = trigger.matchers.some((m) => m.kind === "timer");
            if (hasTimer && !trigger.nextFireAt) {
                const nextIso = computeTriggerInitialNextFireAt(trigger.matchers, nowMs);
                if (nextIso) {
                    this.#store.updateTriggerNextFireAt(trigger.id, nextIso);
                }
            }

            // Reconcile TaskWatchers for task matchers
            const prevKeys = this.#triggerWatchKeys.get(trigger.id) ?? [];
            const nextKeys: string[] = [];
            for (const matcher of trigger.matchers) {
                if (matcher.kind !== "task") continue;
                const key = this.#acquireTaskWatch(
                    trigger.threadId,
                    matcher.taskId,
                    matcher.instance,
                );
                nextKeys.push(key);
            }
            for (const oldKey of prevKeys) {
                this.#releaseTaskWatch(oldKey);
            }
            if (nextKeys.length > 0) {
                this.#triggerWatchKeys.set(trigger.id, nextKeys);
            } else {
                this.#triggerWatchKeys.delete(trigger.id);
            }
        }

        this.#rescheduleTimerLoop();
    }

    /**
     * Synchronous blocking wait for 1+ EventMatchers (`match: "any" | "all"`).
     * Emits periodic `onProgress` heartbeats while blocked so MCP clients do not falsely time out.
     */
    async waitForEvents(req: EventWaitRequest): Promise<EventWaitResult> {
        const startedAt = this.#now();
        const matchMode: EventWaitMatchMode = req.match ?? "any";
        const matchers = req.events;
        if (matchers.length === 0) {
            return {
                self: req.selfPath,
                matched: true,
                timedOut: false,
                aborted: false,
                elapsedMs: 0,
                events: [],
                pendingCount: 0,
            };
        }

        if (req.signal?.aborted) {
            return {
                self: req.selfPath,
                matched: false,
                timedOut: false,
                aborted: true,
                elapsedMs: 0,
                events: [],
                pendingCount: matchers.length,
            };
        }

        const waiterId = `waiter:${randomUUID()}`;
        const matchedByIndex = new Map<number, HarnessEventMatch>();

        const isSatisfied = (): boolean =>
            matchMode === "all" ? matchedByIndex.size >= matchers.length : matchedByIndex.size > 0;

        // Check immediate conditions before blocking (e.g., agent already idle or timer <= 0)
        for (let i = 0; i < matchers.length; i += 1) {
            const matcher = matchers[i]!;
            if (matcher.kind === "agent" && matcher.on === "idle") {
                const target = this.#resolveMatcherAgentThread(req.threadId, matcher);
                if (
                    target &&
                    (target.runState === "idle" ||
                        target.runState === "completed" ||
                        target.runState === "failed" ||
                        target.runState === "aborted" ||
                        target.runState === "interrupted")
                ) {
                    matchedByIndex.set(i, {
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
            } else if (matcher.kind === "timer") {
                const fireAt = computeTimerMatcherFireAt(matcher, startedAt);
                if (fireAt !== undefined && fireAt <= startedAt) {
                    matchedByIndex.set(i, {
                        id: randomUUID(),
                        kind: "timer",
                        timestamp: new Date(this.#now()).toISOString(),
                        summary: "Timer elapsed",
                        sourceId: waiterId,
                    });
                }
            }
        }

        if (isSatisfied()) {
            const events = [...matchedByIndex.values()];
            return {
                self: req.selfPath,
                matched: true,
                timedOut: false,
                aborted: false,
                elapsedMs: Math.max(0, this.#now() - startedAt),
                events,
                pendingCount: Math.max(0, matchers.length - matchedByIndex.size),
            };
        }

        return await new Promise<EventWaitResult>((resolveWait) => {
            let settled = false;
            const localTimers: ReturnType<typeof setTimeout>[] = [];
            let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
            const acquiredTaskKeys: string[] = [];

            const cleanup = (): void => {
                this.#waiters.delete(waiterId);
                for (const t of localTimers) {
                    clearTimeout(t);
                }
                localTimers.length = 0;
                if (heartbeatTimer !== undefined) {
                    clearInterval(heartbeatTimer);
                    heartbeatTimer = undefined;
                }
                for (const key of acquiredTaskKeys) {
                    this.#releaseTaskWatch(key);
                }
                acquiredTaskKeys.length = 0;
                req.signal?.removeEventListener("abort", onAbort);
            };

            const finish = (outcome: { timedOut: boolean; aborted: boolean }): void => {
                if (settled) return;
                settled = true;
                cleanup();
                const events = [...matchedByIndex.values()];
                const satisfied = isSatisfied();
                resolveWait({
                    self: req.selfPath,
                    matched: satisfied,
                    timedOut: outcome.timedOut && !satisfied,
                    aborted: outcome.aborted && !satisfied,
                    elapsedMs: Math.max(0, this.#now() - startedAt),
                    events,
                    pendingCount: Math.max(0, matchers.length - matchedByIndex.size),
                });
            };

            const onAbort = (): void => {
                finish({ timedOut: false, aborted: true });
            };

            const waiter: ActiveWaiter = {
                id: waiterId,
                threadId: req.threadId,
                sid: req.sid,
                match: matchMode,
                matchers,
                matchedByIndex,
                onEvent: (event: KernelEvent): boolean => {
                    if (settled) return false;
                    let matchedAny = false;
                    for (let i = 0; i < matchers.length; i += 1) {
                        if (matchedByIndex.has(i)) continue;
                        if (
                            this.#doesMatcherMatch(matchers[i]!, event, {
                                ownerId: waiterId,
                                threadId: req.threadId,
                                sid: req.sid,
                                matcherIndex: i,
                            })
                        ) {
                            matchedByIndex.set(i, toHarnessEventMatch(event));
                            matchedAny = true;
                        }
                    }
                    if (matchedAny && isSatisfied()) {
                        finish({ timedOut: false, aborted: false });
                    }
                    return matchedAny;
                },
            };

            this.#waiters.set(waiterId, waiter);
            req.signal?.addEventListener("abort", onAbort, { once: true });

            // Set up per-matcher timers and task watchers
            for (let i = 0; i < matchers.length; i += 1) {
                if (matchedByIndex.has(i)) continue;
                const matcher = matchers[i]!;
                if (matcher.kind === "timer") {
                    const fireAt = computeTimerMatcherFireAt(matcher, this.#now());
                    if (fireAt !== undefined) {
                        const delay = Math.max(0, fireAt - this.#now());
                        const idx = i;
                        const t = setTimeout(() => {
                            if (settled) return;
                            const event: KernelEvent = {
                                id: randomUUID(),
                                kind: "timer",
                                timestamp: new Date(this.#now()).toISOString(),
                                summary: matcher.cron
                                    ? `Cron timer fired (${matcher.cron})`
                                    : matcher.at
                                      ? `Scheduled timer fired (${matcher.at})`
                                      : `Timer elapsed (${matcher.afterMs ?? 0}ms)`,
                                sourceId: waiterId,
                                payload: {
                                    matcherIndex: idx,
                                    ...(matcher.afterMs !== undefined
                                        ? { afterMs: matcher.afterMs }
                                        : {}),
                                    ...(matcher.at !== undefined ? { at: matcher.at } : {}),
                                    ...(matcher.cron !== undefined ? { cron: matcher.cron } : {}),
                                },
                            };
                            waiter.onEvent(event);
                        }, delay);
                        t.unref?.();
                        localTimers.push(t);
                    }
                } else if (matcher.kind === "task") {
                    const key = this.#acquireTaskWatch(
                        req.threadId,
                        matcher.taskId,
                        matcher.instance,
                    );
                    acquiredTaskKeys.push(key);
                }
            }

            // Optional timeoutMs
            if (typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs)) {
                const clampedTimeout = Math.max(0, Math.floor(req.timeoutMs));
                const timeoutTimer = setTimeout(() => {
                    finish({ timedOut: true, aborted: false });
                }, clampedTimeout);
                timeoutTimer.unref?.();
                localTimers.push(timeoutTimer);
            }

            // Periodic MCP progress heartbeat while blocked
            if (req.onProgress && this.#heartbeatIntervalMs > 0) {
                heartbeatTimer = setInterval(() => {
                    if (settled) return;
                    const elapsedSec = Math.round(Math.max(0, this.#now() - startedAt) / 1000);
                    try {
                        req.onProgress?.(
                            `[event_wait] waiting (${elapsedSec}s elapsed, ${matchedByIndex.size}/${matchers.length} matched)...\n`,
                        );
                    } catch {
                        // Never break wait loop if progress callback throws
                    }
                }, this.#heartbeatIntervalMs);
                heartbeatTimer.unref?.();
            }
        });
    }

    /**
     * Publishes an event into the unified EventKernel, notifying both synchronous
     * `event_wait` waiters and persisted asynchronous `TriggerRecord`s.
     */
    publish(input: KernelEventInput): { matchedWaiters: number; matchedTriggers: number } {
        const event: KernelEvent = {
            ...input,
            id: input.id ?? randomUUID(),
            timestamp: input.timestamp ?? new Date(this.#now()).toISOString(),
        };

        let matchedWaiters = 0;
        for (const waiter of [...this.#waiters.values()]) {
            if (waiter.onEvent(event)) {
                matchedWaiters += 1;
            }
        }

        const matchedTriggers = this.#evaluateTriggersForEvent(event);
        return { matchedWaiters, matchedTriggers };
    }

    publishTaskEvent(params: {
        readonly taskId: string;
        readonly instance?: string;
        readonly threadId?: string;
        readonly status: "exited" | "completed" | "failed" | "pattern";
        readonly exitCode?: number;
        readonly output?: string;
        readonly summary?: string;
        readonly payload?: JsonValue;
    }): { matchedWaiters: number; matchedTriggers: number } {
        const summary =
            params.summary ??
            (params.status === "pattern"
                ? `Task ${params.taskId} matched output pattern`
                : `Task ${params.taskId} ${params.status}${params.exitCode !== undefined ? ` (exitCode=${params.exitCode})` : ""}`);
        return this.publish({
            kind: "task",
            summary,
            sourceId: params.taskId,
            ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
            taskId: params.taskId,
            ...(params.instance !== undefined ? { instance: params.instance } : {}),
            taskStatus: params.status,
            ...(params.output !== undefined ? { taskOutput: params.output } : {}),
            payload: params.payload ?? {
                taskId: params.taskId,
                ...(params.instance !== undefined ? { instance: params.instance } : {}),
                status: params.status,
                ...(params.exitCode !== undefined ? { exitCode: params.exitCode } : {}),
                ...(params.output !== undefined ? { output: params.output.slice(-4000) } : {}),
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
        readonly payload?: JsonValue;
    }): { matchedWaiters: number; matchedTriggers: number } {
        const excerpt = params.text.length > 240 ? `${params.text.slice(0, 240)}...` : params.text;
        return this.publish({
            kind: "channel",
            summary: `Inbound message on channel ${params.channelId}${params.from ? ` from ${params.from}` : ""}: ${excerpt}`,
            sourceId: params.bindingId ?? params.channelId,
            ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
            channelId: params.channelId,
            ...(params.bindingId !== undefined ? { bindingId: params.bindingId } : {}),
            ...(params.from !== undefined ? { from: params.from } : {}),
            payload: params.payload ?? {
                channelId: params.channelId,
                ...(params.bindingId !== undefined ? { bindingId: params.bindingId } : {}),
                ...(params.chatId !== undefined ? { chatId: params.chatId } : {}),
                ...(params.from !== undefined ? { from: params.from } : {}),
                text: params.text,
            },
        });
    }

    /**
     * Handles an external HTTP callback ingress (`POST/GET /api/callbacks/:callbackId`).
     * Enforces constant-time secret verification against secret-protected triggers.
     */
    publishCallback(
        callbackId: string,
        payload: JsonValue,
        providedSecret?: string,
    ): CallbackPublishResult {
        const allTriggers = this.#store.findTriggersByCallbackId(callbackId);
        const secretProtected = allTriggers.filter(
            (t) => typeof t.callbackSecret === "string" && t.callbackSecret.length > 0,
        );

        const authorizedTriggerIds = new Set<string>();
        for (const trigger of allTriggers) {
            if (!trigger.callbackSecret) {
                authorizedTriggerIds.add(trigger.id);
            } else if (
                providedSecret !== undefined &&
                constantTimeEquals(trigger.callbackSecret, providedSecret)
            ) {
                authorizedTriggerIds.add(trigger.id);
            }
        }

        // If secret-protected triggers exist for this callbackId and the provided secret
        // failed to authenticate any of them (and no secretless triggers exist), reject 401!
        if (secretProtected.length > 0 && authorizedTriggerIds.size === 0) {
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
        for (const waiter of [...this.#waiters.values()]) {
            if (waiter.onEvent(event)) {
                matchedWaiters += 1;
            }
        }

        const matchedTriggers = this.#evaluateTriggersForEvent(event, authorizedTriggerIds);
        return {
            ok: true,
            callbackId,
            matchedTriggers,
            matchedWaiters,
        };
    }

    /**
     * Manually fires a trigger immediately (`trigger.fire` command).
     */
    async fireTriggerNow(
        triggerId: string,
        payload?: JsonValue,
    ): Promise<{ trigger: TriggerRecord; fired: boolean }> {
        const trigger = this.#store.getTrigger(triggerId);
        if (!trigger) {
            throw new Error(`Trigger "${triggerId}" not found.`);
        }
        const nowIso = new Date(this.#now()).toISOString();
        const nextFireAt = computeTriggerRecurringNextFireAt(trigger, this.#now());
        const updated = this.#store.markTriggerFired(trigger.id, {
            triggeredAt: nowIso,
            nextFireAt: nextFireAt ?? null,
            disableOnce: true,
            forceWhenDisabled: true,
        });
        if (!updated) {
            return { trigger, fired: false };
        }
        this.#emitTriggersUpdated(updated.threadId);
        this.syncTriggers();

        const match: HarnessEventMatch = {
            id: randomUUID(),
            kind: updated.matchers[0]?.kind ?? "callback",
            timestamp: nowIso,
            summary: `Manually fired trigger "${updated.label}"`,
            sourceId: updated.id,
            ...(payload !== undefined ? { payload } : {}),
        };
        await this.#dispatchTriggerCallback(updated, [match]);
        return { trigger: updated, fired: true };
    }

    // ---- Store Event Bridge ----

    #onStoreEvent(envelope: StoredEventEnvelope): void {
        const ev = envelope.event;
        switch (ev.type) {
            case "turn.completed": {
                const thread = this.#store.getThread(ev.turn.threadId);
                const agentEvent = ev.turn.state === "failed" ? "failed" : "completed";
                this.publish({
                    kind: "agent",
                    timestamp: envelope.timestamp,
                    summary:
                        ev.turn.state === "failed"
                            ? `Agent ${thread?.path ?? ev.turn.threadId} failed: ${ev.turn.error ?? "unknown error"}`
                            : `Agent ${thread?.path ?? ev.turn.threadId} completed turn`,
                    sourceId: ev.turn.threadId,
                    threadId: ev.turn.threadId,
                    ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                    ...(thread?.path !== undefined ? { agentPath: thread.path } : {}),
                    agentThreadId: ev.turn.threadId,
                    agentEvent,
                    payload: {
                        threadId: ev.turn.threadId,
                        ...(thread?.path !== undefined ? { agent: thread.path } : {}),
                        turnId: ev.turn.id,
                        state: ev.turn.state,
                        ...(ev.turn.error !== undefined ? { error: ev.turn.error } : {}),
                    },
                });
                return;
            }

            case "approval.requested": {
                const thread = this.#store.getThread(ev.approval.threadId);
                this.publish({
                    kind: "agent",
                    timestamp: envelope.timestamp,
                    summary: `Agent ${ev.approval.threadPath} needs approval for ${ev.approval.toolName}`,
                    sourceId: ev.approval.id,
                    threadId: ev.approval.threadId,
                    ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                    agentPath: ev.approval.threadPath,
                    agentThreadId: ev.approval.threadId,
                    agentEvent: "approval_needed",
                    payload: {
                        approvalId: ev.approval.id,
                        threadId: ev.approval.threadId,
                        agent: ev.approval.threadPath,
                        toolName: ev.approval.toolName,
                        summary: ev.approval.summary,
                    },
                });
                return;
            }

            case "item.appended": {
                const item = ev.item;
                if (item.kind === "user_message" || item.kind === "agent_event") {
                    const thread = this.#store.getThread(item.threadId);
                    this.publish({
                        kind: "agent",
                        timestamp: envelope.timestamp,
                        summary:
                            item.kind === "agent_event" ? item.summary : item.text.slice(0, 240),
                        sourceId: item.id,
                        threadId: item.threadId,
                        ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                        ...(thread?.path !== undefined ? { agentPath: thread.path } : {}),
                        agentThreadId: item.threadId,
                        agentEvent: "message",
                        payload: {
                            threadId: item.threadId,
                            ...(thread?.path !== undefined ? { agent: thread.path } : {}),
                            itemId: item.id,
                            kind: item.kind,
                        },
                    });
                }
                return;
            }

            case "board.posted": {
                const post = ev.post;
                this.publish({
                    kind: "board",
                    timestamp: envelope.timestamp,
                    summary: `[Board] ${post.title} by ${post.authorPath}: ${post.content.slice(0, 240)}`,
                    sourceId: post.id,
                    sid: post.sid,
                    boardTopic: post.title,
                    payload: {
                        postId: post.id,
                        sid: post.sid,
                        authorPath: post.authorPath,
                        title: post.title,
                        content: post.content,
                    },
                });
                return;
            }

            case "thread.deleted":
            case "thread.terminated": {
                this.syncTriggers();
                return;
            }

            default:
                return;
        }
    }

    // ---- Trigger Evaluation & Timer Scheduler ----

    #evaluateTriggersForEvent(
        event: KernelEvent,
        allowedCallbackTriggerIds?: ReadonlySet<string>,
    ): number {
        const enabledTriggers = this.#store.listTriggers({ enabled: true });
        let firedCount = 0;

        for (const trigger of enabledTriggers) {
            if (
                event.kind === "callback" &&
                allowedCallbackTriggerIds !== undefined &&
                !allowedCallbackTriggerIds.has(trigger.id)
            ) {
                continue;
            }
            const thread = this.#store.getThread(trigger.threadId);
            if (!thread || thread.lifecycle !== "alive") {
                continue;
            }

            let partial = this.#triggerPartialMatches.get(trigger.id);
            let matchedNew = false;

            for (let i = 0; i < trigger.matchers.length; i += 1) {
                if (partial?.has(i)) continue;
                const matcher = trigger.matchers[i]!;
                if (
                    this.#doesMatcherMatch(matcher, event, {
                        ownerId: trigger.id,
                        threadId: trigger.threadId,
                        sid: thread.sid,
                        matcherIndex: i,
                    })
                ) {
                    if (!partial) {
                        partial = new Map();
                        this.#triggerPartialMatches.set(trigger.id, partial);
                    }
                    partial.set(i, toHarnessEventMatch(event));
                    matchedNew = true;
                }
            }

            if (!matchedNew || !partial) continue;

            const satisfied =
                trigger.match === "all"
                    ? partial.size >= trigger.matchers.length
                    : partial.size > 0;

            if (!satisfied) continue;

            const matches = [...partial.values()];
            this.#triggerPartialMatches.delete(trigger.id);

            const nowMs = this.#now();
            const nowIso = new Date(nowMs).toISOString();
            const nextFireAt = computeTriggerRecurringNextFireAt(trigger, nowMs);
            const updated = this.#store.markTriggerFired(trigger.id, {
                triggeredAt: nowIso,
                nextFireAt: nextFireAt ?? null,
                disableOnce: true,
            });
            if (!updated) {
                // Already disabled or once-fired concurrently
                continue;
            }

            firedCount += 1;
            this.#emitTriggersUpdated(updated.threadId);
            void this.#dispatchTriggerCallback(updated, matches);
        }

        if (firedCount > 0) {
            this.syncTriggers();
        }

        return firedCount;
    }

    async #dispatchTriggerCallback(
        trigger: TriggerRecord,
        matches: readonly HarnessEventMatch[],
    ): Promise<void> {
        try {
            await this.#onTriggerFire(trigger, matches);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            this.#store.updateTriggerError(trigger.id, message);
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
            {
                ...(thread?.projectId !== undefined ? { projectId: thread.projectId } : {}),
                ...(thread?.sid !== undefined ? { sid: thread.sid } : {}),
                threadId,
            },
        );
    }

    #rescheduleTimerLoop(): void {
        if (this.#timerHandle !== undefined) {
            clearTimeout(this.#timerHandle);
            this.#timerHandle = undefined;
        }
        if (this.#closed || !this.#running) return;

        const enabledTriggers = this.#store.listTriggers({ enabled: true });
        let earliestMs: number | undefined;

        for (const trigger of enabledTriggers) {
            if (!trigger.nextFireAt) continue;
            const ms = Date.parse(trigger.nextFireAt);
            if (Number.isNaN(ms)) continue;
            if (earliestMs === undefined || ms < earliestMs) {
                earliestMs = ms;
            }
        }

        if (earliestMs === undefined) return;
        const delayMs = Math.min(Math.max(0, earliestMs - this.#now()), MAX_TIMER_SLEEP_MS);
        this.#timerHandle = setTimeout(() => {
            this.#timerHandle = undefined;
            this.#fireDueTimerTriggers();
        }, delayMs);
        this.#timerHandle.unref?.();
    }

    #fireDueTimerTriggers(): void {
        if (this.#closed || !this.#running) return;
        const nowMs = this.#now();
        const enabledTriggers = this.#store.listTriggers({ enabled: true });

        for (const trigger of enabledTriggers) {
            if (!trigger.nextFireAt) continue;
            const dueMs = Date.parse(trigger.nextFireAt);
            if (Number.isNaN(dueMs) || dueMs > nowMs) continue;

            const timerMatcher = trigger.matchers.find(
                (m): m is TimerEventMatcher => m.kind === "timer",
            );
            const event: KernelEvent = {
                id: randomUUID(),
                kind: "timer",
                timestamp: new Date(nowMs).toISOString(),
                summary: timerMatcher?.cron
                    ? `Cron trigger "${trigger.label}" (${timerMatcher.cron})`
                    : `Timer trigger "${trigger.label}" due`,
                sourceId: trigger.id,
                threadId: trigger.threadId,
                payload: {
                    triggerId: trigger.id,
                    scheduledFor: trigger.nextFireAt,
                    ...(timerMatcher?.cron !== undefined ? { cron: timerMatcher.cron } : {}),
                },
            };
            this.#evaluateTriggersForEvent(event);
        }

        this.#rescheduleTimerLoop();
    }

    // ---- Background TaskWatcher (Adaptive Backoff 400ms -> 2000ms) ----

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
            ...(instance !== undefined ? { instance } : {}),
            refCount: 1,
            controller: new AbortController(),
            intervalMs: this.#taskPollInitialMs,
            lastOutput: "",
            finished: false,
            inFlight: false,
        };
        this.#taskWatchers.set(key, state);
        if (this.#inspectTask) {
            this.#scheduleTaskPoll(state, 0);
        }
        return key;
    }

    #releaseTaskWatch(key: string): void {
        const state = this.#taskWatchers.get(key);
        if (!state) return;
        state.refCount -= 1;
        if (state.refCount <= 0) {
            state.finished = true;
            if (state.timer !== undefined) {
                clearTimeout(state.timer);
                state.timer = undefined;
            }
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
                ...(state.instance !== undefined ? { instance: state.instance } : {}),
                signal: state.controller.signal,
            });
            if (state.finished || state.controller.signal.aborted) return;

            if (obs) {
                const nextOutput = obs.output ?? "";
                const outputChanged = nextOutput.length > 0 && nextOutput !== state.lastOutput;
                if (outputChanged) {
                    state.lastOutput = nextOutput;
                    state.intervalMs = this.#taskPollInitialMs;
                } else {
                    state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
                }

                const isTerminal =
                    obs.status === "exited" ||
                    obs.status === "completed" ||
                    obs.status === "failed" ||
                    obs.status === "cancelled";

                if (isTerminal) {
                    state.finished = true;
                    const taskStatus =
                        obs.status === "failed"
                            ? "failed"
                            : obs.status === "completed"
                              ? "completed"
                              : "exited";
                    this.publishTaskEvent({
                        taskId: state.taskId,
                        ...(state.instance !== undefined ? { instance: state.instance } : {}),
                        threadId: state.threadId,
                        status: taskStatus,
                        ...(obs.exitCode !== undefined ? { exitCode: obs.exitCode } : {}),
                        ...(nextOutput.length > 0 ? { output: nextOutput } : {}),
                        ...(obs.raw !== undefined ? { payload: obs.raw } : {}),
                    });
                    return;
                }

                if (outputChanged) {
                    this.publishTaskEvent({
                        taskId: state.taskId,
                        ...(state.instance !== undefined ? { instance: state.instance } : {}),
                        threadId: state.threadId,
                        status: "pattern",
                        output: nextOutput,
                        ...(obs.raw !== undefined ? { payload: obs.raw } : {}),
                    });
                }
            } else {
                state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
            }
        } catch {
            state.intervalMs = Math.min(state.intervalMs * 2, this.#taskPollMaxMs);
        } finally {
            state.inFlight = false;
            if (!state.finished && !state.controller.signal.aborted && !this.#closed) {
                this.#scheduleTaskPoll(state, state.intervalMs);
            }
        }
    }

    // ---- Matcher Evaluation ----

    #resolveMatcherAgentThread(
        callerThreadId: string,
        matcher: AgentEventMatcher,
    ): ThreadRecord | undefined {
        if (matcher.threadId) {
            return this.#store.getThread(matcher.threadId);
        }
        if (matcher.agent) {
            if (this.#resolveAgentThread) {
                const resolved = this.#resolveAgentThread(callerThreadId, matcher.agent);
                if (resolved) return resolved;
            }
            const caller = this.#store.getThread(callerThreadId);
            if (caller) {
                const sessionThreads = this.#store.listSessionThreads(caller.sid);
                return sessionThreads.find(
                    (t) =>
                        t.path === matcher.agent ||
                        t.path.endsWith(`/${matcher.agent}`) ||
                        t.id === matcher.agent,
                );
            }
        }
        return undefined;
    }

    #doesMatcherMatch(
        matcher: EventMatcher,
        event: KernelEvent,
        ctx: {
            readonly ownerId: string;
            readonly threadId: string;
            readonly sid: string;
            readonly matcherIndex: number;
        },
    ): boolean {
        if (matcher.kind !== event.kind) return false;

        switch (matcher.kind) {
            case "task":
                return this.#matchTask(matcher, event);
            case "agent":
                return this.#matchAgent(matcher, event, ctx);
            case "timer": {
                if (event.sourceId !== ctx.ownerId) return false;
                if (isRecord(event.payload) && typeof event.payload.matcherIndex === "number") {
                    return event.payload.matcherIndex === ctx.matcherIndex;
                }
                return true;
            }
            case "callback":
                return this.#matchCallback(matcher, event);
            case "channel":
                return this.#matchChannel(matcher, event, ctx);
            case "board":
                return this.#matchBoard(matcher, event, ctx);
        }
    }

    #matchTask(matcher: TaskEventMatcher, event: KernelEvent): boolean {
        if (event.taskId !== matcher.taskId) return false;
        if (
            matcher.instance !== undefined &&
            matcher.instance.trim().length > 0 &&
            event.instance !== undefined &&
            event.instance !== matcher.instance
        ) {
            return false;
        }
        const mode = matcher.on ?? "exit";
        if (mode === "exit") {
            return (
                event.taskStatus === "exited" ||
                event.taskStatus === "completed" ||
                event.taskStatus === "failed"
            );
        }
        // mode === "pattern"
        if (!matcher.pattern) return false;
        const output = event.taskOutput ?? "";
        if (!output) return false;
        try {
            return new RegExp(matcher.pattern, "u").test(output);
        } catch {
            return output.includes(matcher.pattern);
        }
    }

    #matchAgent(
        matcher: AgentEventMatcher,
        event: KernelEvent,
        ctx: { readonly threadId: string; readonly sid: string },
    ): boolean {
        if (matcher.threadId) {
            if (event.agentThreadId !== matcher.threadId) return false;
        } else if (matcher.agent) {
            const target = this.#resolveMatcherAgentThread(ctx.threadId, matcher);
            const pathMatches =
                event.agentPath !== undefined &&
                (event.agentPath === matcher.agent ||
                    event.agentPath.endsWith(`/${matcher.agent}`));
            const idMatches = target !== undefined && event.agentThreadId === target.id;
            if (!idMatches && !pathMatches) return false;
        } else {
            // Wildcard agent matcher: scope to same session and avoid matching self completion
            if (event.sid !== undefined && event.sid !== ctx.sid) return false;
            if (event.agentThreadId === ctx.threadId && event.agentEvent !== "message") {
                return false;
            }
        }

        if (!matcher.on) {
            return (
                event.agentEvent === "completed" ||
                event.agentEvent === "failed" ||
                event.agentEvent === "message" ||
                event.agentEvent === "approval_needed"
            );
        }
        if (matcher.on === "idle") {
            return (
                event.agentEvent === "idle" ||
                event.agentEvent === "completed" ||
                event.agentEvent === "failed"
            );
        }
        return event.agentEvent === matcher.on;
    }

    #matchCallback(matcher: CallbackEventMatcher, event: KernelEvent): boolean {
        return event.callbackId === matcher.callbackId;
    }

    #matchChannel(
        matcher: ChannelEventMatcher,
        event: KernelEvent,
        ctx: { readonly threadId: string },
    ): boolean {
        if (matcher.channelId && event.channelId !== matcher.channelId) return false;
        if (matcher.bindingId && event.bindingId !== matcher.bindingId) return false;
        if (matcher.from && event.from !== matcher.from) return false;
        // Isolate channel events to the owning session if event has a bound threadId
        if (event.threadId !== undefined && event.threadId !== ctx.threadId) {
            return false;
        }
        return true;
    }

    #matchBoard(
        matcher: BoardEventMatcher,
        event: KernelEvent,
        ctx: { readonly sid: string },
    ): boolean {
        if (event.sid !== undefined && event.sid !== ctx.sid) return false;
        if (matcher.topic && matcher.topic.trim().length > 0) {
            const needle = matcher.topic.trim().toLowerCase();
            const haystack = `${event.boardTopic ?? ""} ${event.summary}`.toLowerCase();
            return haystack.includes(needle);
        }
        return true;
    }
}
