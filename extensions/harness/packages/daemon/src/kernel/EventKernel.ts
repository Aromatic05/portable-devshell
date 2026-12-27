import { randomUUID } from "node:crypto";

import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    constantTimeEqual,
    formatErrorMessage,
} from "@portable-devshell/harness-driver-core";

import type { EventStore } from "../storage/EventStore.js";
import {
    formatWaitLabel,
    IDLE_STATES,
    matchesEventMatcher,
    toKernelMatch,
    type CallbackPublishResult,
    type EventWaitRequest,
    type KernelEvent,
    type KernelEventInput,
} from "./Matcher.js";
import {
    computeTimerMatcherFireAt,
    computeTriggerInitialNextFireAt,
    computeTriggerRecurringNextFireAt,
} from "./ScheduleMath.js";
import {
    DEFAULT_TASK_POLL_INITIAL_MS,
    DEFAULT_TASK_POLL_MAX_MS,
    TaskWatcherPool,
    type TaskInspector,
} from "./TaskWatcher.js";

export const DEFAULT_EVENT_WAIT_HEARTBEAT_MS = 12_000;
const MAX_TIMER_SLEEP_MS = 30_000;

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

export class EventKernel {
    readonly #store: EventStore;
    readonly #onTriggerFire: EventKernelOptions["onTriggerFire"];
    readonly #resolveAgentThread?: EventKernelOptions["resolveAgentThread"];
    readonly #heartbeatIntervalMs: number;
    readonly #now: () => number;
    readonly #waiters = new Map<string, ActiveWaiter>();
    readonly #taskPool: TaskWatcherPool;
    readonly #triggerWatchKeys = new Map<string, string[]>();
    readonly #triggerPartialMatches = new Map<string, Map<number, C.HarnessEventMatch>>();
    #unsubscribeStore?: () => void;
    #timerHandle?: ReturnType<typeof setTimeout>;
    #running = false;
    #closed = false;

    constructor(options: EventKernelOptions) {
        this.#store = options.store;
        this.#onTriggerFire = options.onTriggerFire;
        this.#resolveAgentThread = options.resolveAgentThread;
        this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_EVENT_WAIT_HEARTBEAT_MS;
        this.#now = options.now ?? (() => Date.now());
        this.#taskPool = new TaskWatcherPool({
            inspectTask: options.inspectTask,
            initialMs: options.taskPollInitialMs ?? DEFAULT_TASK_POLL_INITIAL_MS,
            maxMs: options.taskPollMaxMs ?? DEFAULT_TASK_POLL_MAX_MS,
            onTaskEvent: (params) => void this.publishTaskEvent(params),
        });
    }

    start(): void {
        if (this.#running) return;
        this.#closed = false;
        this.#running = true;
        this.#taskPool.reopen();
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
        this.#taskPool.close();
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
                for (const k of keys) this.#taskPool.release(k);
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
                .map((m) => this.#taskPool.acquire(trigger.threadId, m.taskId, m.instance));
            for (const oldKey of prevKeys) this.#taskPool.release(oldKey);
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
        if (matchers.length === 0 || req.signal?.aborted)
            return {
                self: req.selfPath,
                matched: matchers.length === 0,
                timedOut: false,
                aborted: Boolean(req.signal?.aborted),
                elapsedMs: 0,
                events: [],
                pendingCount: matchers.length,
            };
        const waiterId = `waiter:${randomUUID()}`;
        const matched = new Map<number, C.HarnessEventMatch>();
        const satisfied = () =>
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
                if (target && IDLE_STATES.has(target.runState))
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
            } else if (m.kind === "timer") {
                const fireAt = computeTimerMatcherFireAt(m, startedAt);
                if (fireAt !== undefined && fireAt <= startedAt)
                    matched.set(i, {
                        id: randomUUID(),
                        kind: "timer",
                        timestamp: new Date(this.#now()).toISOString(),
                        summary: "Timer elapsed",
                        sourceId: waiterId,
                    });
            }
        }
        if (satisfied()) return makeRes(false, false);
        return await new Promise<C.EventWaitResult>((resolveWait) => {
            let settled = false;
            const timers: ReturnType<typeof setTimeout>[] = [];
            let hb: ReturnType<typeof setInterval> | undefined;
            const taskKeys: string[] = [];
            const finish = (timedOut: boolean, aborted: boolean) => {
                if (settled) return;
                settled = true;
                this.#waiters.delete(waiterId);
                for (const t of timers) clearTimeout(t);
                if (hb) clearInterval(hb);
                for (const k of taskKeys) this.#taskPool.release(k);
                req.signal?.removeEventListener("abort", onAbort);
                resolveWait(makeRes(timedOut, aborted));
            };
            const onAbort = () => finish(false, true);
            const waiter: ActiveWaiter = {
                id: waiterId,
                threadId: req.threadId,
                label: formatWaitLabel(matchers),
                startedAt: new Date(startedAt).toISOString(),
                onEvent: (event): boolean => {
                    if (settled) return false;
                    let hit = false;
                    for (let i = 0; i < matchers.length; i += 1) {
                        if (matched.has(i)) continue;
                        if (
                            matchesEventMatcher(matchers[i]!, event, {
                                ownerId: waiterId,
                                threadId: req.threadId,
                                sid: req.sid,
                                matcherIndex: i,
                                resolveAgent: (tid, m) => this.#resolveMatcherAgent(tid, m),
                            })
                        ) {
                            matched.set(i, toKernelMatch(event));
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
                } else if (m.kind === "task")
                    taskKeys.push(this.#taskPool.acquire(req.threadId, m.taskId, m.instance));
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
    }) {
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
    }) {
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
                        (providedSecret !== undefined &&
                            constantTimeEqual(t.callbackSecret, providedSecret)),
                )
                .map((t) => t.id),
        );
        if (secretProtected.length > 0 && authorized.size === 0)
            return {
                ok: false,
                unauthorized: true,
                callbackId,
                matchedTriggers: 0,
                matchedWaiters: 0,
            };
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
                    matchesEventMatcher(trigger.matchers[i]!, event, {
                        ownerId: trigger.id,
                        threadId: trigger.threadId,
                        sid: thread.sid,
                        matcherIndex: i,
                        resolveAgent: (tid, m) => this.#resolveMatcherAgent(tid, m),
                    })
                ) {
                    if (!partial)
                        this.#triggerPartialMatches.set(trigger.id, (partial = new Map()));
                    partial.set(i, toKernelMatch(event));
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
}
