import type {
    ContextHandoff,
    ContextHandoffReason,
    Project,
    Session,
    Thread,
} from "@portable-devshell/harness-contracts";

import type { ProviderDomain } from "../provider/ProviderDomain.js";
import { buildContextHandoff, findLastFinalizedSeq } from "./ContextHandoff.js";
import type { SessionStore } from "./SessionStore.js";

export const DEFAULT_PREWARM_THRESHOLD_RATIO = 0.7;
export const DEFAULT_PREWARM_DEBOUNCE_MS = 1_500;
export const DEFAULT_PREWARM_TTL_MS = 15 * 60_000;
export const DEFAULT_PREWARM_MAX_ENTRIES = 64;
const MAX_CONCURRENT_PREWARMS = 2;

export interface BackgroundPrewarmOptions {
    readonly thresholdRatio?: number;
    readonly debounceMs?: number;
    readonly ttlMs?: number;
    readonly maxEntries?: number;
    readonly nowMs?: () => number;
}

export interface BackgroundPrewarmDeps {
    readonly s: SessionStore;
    readonly providers: Pick<ProviderDomain, "completeText">;
    readonly collectHandoffNotes: (p: Project, s: Session, t: Thread) => Promise<string[]>;
    readonly resolveModelContextWindow?: (driverId: string, modelId?: string) => number | undefined;
    readonly buildHandoff?: typeof buildContextHandoff;
}

interface CachedPrewarm {
    readonly seq: number;
    readonly handoff: ContextHandoff;
    readonly createdAtMs: number;
}

interface InFlightPrewarm {
    readonly seq: number;
    readonly controller: AbortController;
    promise: Promise<ContextHandoff | undefined>;
}

/**
 * Debounced, single-flight, bounded background `ContextHandoff` precomputer triggered once an idle
 * thread's context utilization reaches `thresholdRatio` (default 70%). Consumed for zero-wait
 * compaction or Era handoff and auto-invalidated on mutations, new turns, or daemon shutdown.
 */
export class BackgroundPrewarm {
    private readonly opts: Required<BackgroundPrewarmOptions>;
    private readonly buildHandoffFn: typeof buildContextHandoff;
    private readonly cache = new Map<string, CachedPrewarm>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly inFlight = new Map<string, InFlightPrewarm>();
    private closed = false;

    constructor(
        private readonly deps: BackgroundPrewarmDeps,
        options: BackgroundPrewarmOptions = {},
    ) {
        this.opts = {
            thresholdRatio: options.thresholdRatio ?? DEFAULT_PREWARM_THRESHOLD_RATIO,
            debounceMs: options.debounceMs ?? DEFAULT_PREWARM_DEBOUNCE_MS,
            ttlMs: options.ttlMs ?? DEFAULT_PREWARM_TTL_MS,
            maxEntries: Math.max(1, options.maxEntries ?? DEFAULT_PREWARM_MAX_ENTRIES),
            nowMs: options.nowMs ?? (() => Date.now()),
        };
        this.buildHandoffFn = deps.buildHandoff ?? buildContextHandoff;
    }

    shouldPrewarm(
        thread: Pick<Thread, "status" | "context" | "driverInstanceId" | "model">,
    ): boolean {
        if (this.closed || thread.status !== "idle") return false;
        const win =
            thread.context?.window ??
            this.deps.resolveModelContextWindow?.(thread.driverInstanceId, thread.model);
        const tokens = thread.context?.inputTokens ?? 0;
        return Boolean(win && win > 0 && tokens > 0 && tokens / win >= this.opts.thresholdRatio);
    }

    maybeSchedule(thread: Thread): boolean {
        if (!this.shouldPrewarm(thread)) return false;
        const seq = findLastFinalizedSeq(this.deps.s.store, thread.id);
        if (seq <= 0 || this.freshEntry(thread.id)?.seq === seq) return false;
        if (this.inFlight.get(thread.id)?.seq === seq) return false;

        this.invalidate(thread.id);
        const timer = setTimeout(() => {
            this.timers.delete(thread.id);
            this.startBuild(thread.id, seq);
        }, this.opts.debounceMs);
        timer.unref();
        this.timers.set(thread.id, timer);
        return true;
    }

    async consume(
        threadId: string,
        expectedSeq: number,
        reason: ContextHandoffReason,
        signal?: AbortSignal,
    ): Promise<ContextHandoff | undefined> {
        if (this.closed || expectedSeq <= 0) return undefined;
        clearTimeout(this.timers.get(threadId));
        this.timers.delete(threadId);

        const cached = this.freshEntry(threadId);
        this.cache.delete(threadId);
        if (cached?.seq === expectedSeq) return { ...cached.handoff, reason };

        const running = this.inFlight.get(threadId);
        if (running?.seq === expectedSeq) {
            const handoff = await awaitWithSignal(running.promise, signal);
            this.cache.delete(threadId);
            if (handoff?.fromSeq === expectedSeq) return { ...handoff, reason };
        }
        return undefined;
    }

    invalidate(threadId: string): void {
        this.cache.delete(threadId);
        clearTimeout(this.timers.get(threadId));
        this.timers.delete(threadId);
        const running = this.inFlight.get(threadId);
        if (running) {
            running.controller.abort();
            this.inFlight.delete(threadId);
        }
    }

    hasCached = (threadId: string): boolean => this.freshEntry(threadId) !== undefined;

    close(): void {
        this.closed = true;
        for (const t of this.timers.values()) clearTimeout(t);
        for (const e of this.inFlight.values()) e.controller.abort();
        this.timers.clear();
        this.inFlight.clear();
        this.cache.clear();
    }

    private freshEntry(threadId: string): CachedPrewarm | undefined {
        const entry = this.cache.get(threadId);
        if (!entry) return undefined;
        if (this.opts.nowMs() - entry.createdAtMs > this.opts.ttlMs) {
            this.cache.delete(threadId);
            return undefined;
        }
        return entry;
    }

    private putCache(threadId: string, entry: CachedPrewarm): void {
        this.cache.delete(threadId);
        const now = this.opts.nowMs();
        for (const [k, v] of this.cache) {
            if (now - v.createdAtMs > this.opts.ttlMs) this.cache.delete(k);
        }
        while (this.cache.size >= this.opts.maxEntries) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cache.delete(oldest);
        }
        this.cache.set(threadId, entry);
    }

    private startBuild(threadId: string, seq: number): void {
        if (this.closed || this.inFlight.size >= MAX_CONCURRENT_PREWARMS) return;
        const { s, providers, collectHandoffNotes } = this.deps;
        const thread = s.getThread(threadId);
        if (!thread || !this.shouldPrewarm(thread)) return;
        if (findLastFinalizedSeq(s.store, threadId) !== seq) return;
        const session = s.getSession(thread.sessionId);
        const project = session ? s.getProject(session.projectId) : undefined;
        if (!session || !project) return;

        const controller = new AbortController();
        const entry: InFlightPrewarm = { seq, controller, promise: Promise.resolve(undefined) };
        this.inFlight.set(threadId, entry);
        const isCurrent = () =>
            !controller.signal.aborted && !this.closed && this.inFlight.get(threadId) === entry;

        entry.promise = (async () => {
            try {
                const handoffNotes = await collectHandoffNotes(project, session, thread);
                if (!isCurrent()) return undefined;
                const handoff = await this.buildHandoffFn({
                    store: s.store,
                    providers,
                    project,
                    session,
                    fromThread: thread,
                    fromPath: s.resolveThreadPath(thread.id),
                    reason: "compact",
                    explicitFromSeq: seq,
                    handoffNotes,
                    signal: controller.signal,
                    now: s.nowIso(),
                });
                if (!isCurrent() || findLastFinalizedSeq(s.store, threadId) !== seq) {
                    return undefined;
                }
                this.putCache(threadId, { seq, handoff, createdAtMs: this.opts.nowMs() });
                return handoff;
            } catch {
                return undefined;
            } finally {
                if (this.inFlight.get(threadId) === entry) this.inFlight.delete(threadId);
            }
        })();
    }
}

function awaitWithSignal<T>(
    promise: Promise<T | undefined>,
    signal?: AbortSignal,
): Promise<T | undefined> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
        const done = (val?: T) => {
            signal.removeEventListener("abort", onAbort);
            resolve(val);
        };
        const onAbort = () => done(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
        void promise.then(done, () => done(undefined));
    });
}
