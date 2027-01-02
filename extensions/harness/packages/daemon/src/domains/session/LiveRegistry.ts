import type { HarnessHandle, NativeSubagentSnapshot } from "@portable-devshell/harness-driver-core";
import { KeyedMutex } from "@portable-devshell/shared";

import type { AllocateMcpScopeInput, McpGateway } from "../../gateways/mcp/McpGateway.js";
import { KeepAwake, type KeepAwakeOptions } from "./KeepAwake.js";
import { LiveThread } from "./LiveThread.js";

export type LiveThreadBusyState = "idle" | "turn" | "compact" | "rollback";

export interface LiveRegistryOptions {
    readonly mcpGateway: McpGateway;
    readonly countQueuedTurns: (threadId: string) => number;
    readonly countRunningProjectedChildren: (hostThreadId: string) => number;
    readonly countAllRunningProjected: () => number;
    readonly hasActiveListeningPorts?: (live: LiveThread) => Promise<boolean>;
    readonly onProjectedSnapshot?: (
        hostThreadId: string,
        nodes: readonly NativeSubagentSnapshot[],
    ) => void;
    readonly maxLiveThreads?: number;
    readonly idleTimeoutMs?: number;
    readonly sweepIntervalMs?: number;
    readonly keepAwake?: KeepAwake | KeepAwakeOptions;
}

/**
 * Single owner of `Map<threadId, LiveThread>`.
 * Global lock order: ALWAYS `sessionMutex(sessionId)` -> `threadMutex(threadId)`.
 * NEVER hold any mutex across async driver I/O (`open`, `send`, `compact`, `steer`, `close`).
 */
export class LiveRegistry {
    readonly sessionMutex = new KeyedMutex();
    readonly threadMutex = new KeyedMutex();
    readonly keepAwake: KeepAwake;

    private readonly mcpGateway: McpGateway;
    private readonly countQueuedTurns: (threadId: string) => number;
    private readonly countRunningProjectedChildren: (hostThreadId: string) => number;
    private readonly countAllRunningProjected: () => number;
    private readonly hasActiveListeningPorts?: (live: LiveThread) => Promise<boolean>;
    private onProjectedSnapshot?: LiveRegistryOptions["onProjectedSnapshot"];
    private readonly maxLiveThreads: number;
    private readonly idleTimeoutMs: number;
    private readonly threads = new Map<string, LiveThread>();
    private readonly busyByThread = new Map<string, Exclude<LiveThreadBusyState, "idle">>();
    private sweepTimer?: NodeJS.Timeout;
    private closed = false;

    constructor(options: LiveRegistryOptions) {
        this.mcpGateway = options.mcpGateway;
        this.countQueuedTurns = options.countQueuedTurns;
        this.countRunningProjectedChildren = options.countRunningProjectedChildren;
        this.countAllRunningProjected = options.countAllRunningProjected;
        this.hasActiveListeningPorts = options.hasActiveListeningPorts;
        this.onProjectedSnapshot = options.onProjectedSnapshot;
        this.maxLiveThreads = Math.max(1, options.maxLiveThreads ?? 16);
        this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 15 * 60_000);
        this.keepAwake =
            options.keepAwake instanceof KeepAwake
                ? options.keepAwake
                : new KeepAwake(options.keepAwake);

        const sweepMs = options.sweepIntervalMs ?? 30_000;
        if (sweepMs > 0) {
            this.sweepTimer = setInterval(() => void this.evictIdle(), sweepMs);
            this.sweepTimer.unref();
        }
    }

    setProjectedSnapshotHandler(handler: LiveRegistryOptions["onProjectedSnapshot"]): void {
        this.onProjectedSnapshot = handler;
    }

    get(threadId: string): LiveThread | undefined {
        const live = this.threads.get(threadId);
        return live && !live.evicted ? live : undefined;
    }

    getBusy(threadId: string): LiveThreadBusyState {
        return this.busyByThread.get(threadId) ?? "idle";
    }

    setBusy(threadId: string, state: LiveThreadBusyState): void {
        if (state === "idle") this.busyByThread.delete(threadId);
        else this.busyByThread.set(threadId, state);
    }

    has(threadId: string): boolean {
        return this.get(threadId) !== undefined;
    }

    size(): number {
        return this.threads.size;
    }

    listLiveThreadIds(): string[] {
        return Array.from(this.threads.keys());
    }

    getActiveTurnCount(): number {
        let count = 0;
        for (const live of this.threads.values()) {
            if (!live.evicted && live.activeTurnId !== undefined) count += 1;
        }
        return count;
    }

    syncKeepAwake(): void {
        if (!this.closed) {
            this.keepAwake.updateCounts(this.getActiveTurnCount(), this.countAllRunningProjected());
        }
    }

    async getOrCreate(scopeInput: AllocateMcpScopeInput): Promise<LiveThread> {
        if (this.closed) throw new Error("LiveRegistry is closed");
        const live = await this.threadMutex.run(scopeInput.threadId, async () => {
            const existing = this.threads.get(scopeInput.threadId);
            if (existing && !existing.evicted) {
                existing.touch();
                return existing;
            }
            const created = new LiveThread({
                threadId: scopeInput.threadId,
                sessionId: scopeInput.sessionId,
                projectId: scopeInput.projectId,
                mcpScope: this.mcpGateway.allocateScope(scopeInput),
            });
            this.threads.set(scopeInput.threadId, created);
            return created;
        });
        if (this.threads.size > this.maxLiveThreads)
            void this.evictLruOverflow(scopeInput.threadId);
        return live;
    }

    async ensureHandle(
        live: LiveThread,
        openHandle: (live: LiveThread) => Promise<HarnessHandle>,
    ): Promise<HarnessHandle> {
        let oldHandle: HarnessHandle | undefined;
        let oldWatch: { stop(): void } | undefined;

        const step = await this.threadMutex.run(live.threadId, async () => {
            if (live.evicted) throw new Error(`LiveThread "${live.threadId}" was evicted`);
            if (live.needsHandleReset) {
                oldHandle = live.handle;
                oldWatch = live.projectedWatch;
                live.handle = undefined;
                live.projectedWatch = undefined;
                live.openingPromise = undefined;
                live.needsHandleReset = false;
            }
            if (live.handle) {
                live.touch();
                return { kind: "ready" as const, handle: live.handle };
            }
            if (live.openingPromise)
                return { kind: "opening" as const, promise: live.openingPromise };
            const promise = openHandle(live);
            live.openingPromise = promise;
            return { kind: "owner" as const, promise };
        });

        try {
            oldWatch?.stop();
        } catch {
            // ignore
        }
        await oldHandle?.close().catch(() => {});

        if (step.kind === "ready") return step.handle;

        let opened: HarnessHandle;
        try {
            opened = await step.promise;
        } catch (err) {
            if (step.kind === "owner") {
                await this.threadMutex.run(live.threadId, async () => {
                    if (live.openingPromise === step.promise) live.openingPromise = undefined;
                });
            }
            throw err;
        }

        if (step.kind === "owner") {
            const shouldCloseOrphan = await this.threadMutex.run(live.threadId, async () => {
                if (live.openingPromise !== step.promise) return true;
                live.openingPromise = undefined;
                if (live.evicted || live.needsHandleReset) return true;
                live.handle = opened;
                live.touch();
                if (!live.projectedWatch && opened.watchNativeSubagents) {
                    live.projectedWatch = opened.watchNativeSubagents((nodes) => {
                        if (!live.evicted) this.onProjectedSnapshot?.(live.threadId, nodes);
                    });
                }
                return false;
            });
            if (shouldCloseOrphan) {
                await opened.close().catch(() => {});
                throw new Error(
                    `LiveThread "${live.threadId}" handle open was superseded or evicted`,
                );
            }
        } else if (live.evicted) {
            throw new Error(`LiveThread "${live.threadId}" was evicted`);
        }
        return opened;
    }

    async evictThread(threadId: string, opts: { readonly force?: boolean } = {}): Promise<boolean> {
        const force = opts.force === true;
        const detached = await this.threadMutex.run(threadId, async () => {
            const live = this.threads.get(threadId);
            if (!live) return undefined;
            if (
                !force &&
                (this.getBusy(threadId) !== "idle" ||
                    !live.canEvict(
                        this.countQueuedTurns(threadId),
                        this.countRunningProjectedChildren(threadId),
                    ))
            ) {
                return undefined;
            }
            live.evicted = true;
            this.threads.delete(threadId);
            live.clearAllProjectedBindTimers();
            if (force) {
                live.activeAbort?.abort();
                live.cancelAllPendingInteractions();
            }
            const out = {
                scopeId: live.mcpScope.scopeId,
                handle: live.handle,
                opening: live.openingPromise,
                watch: live.projectedWatch,
            };
            live.handle = undefined;
            live.openingPromise = undefined;
            live.projectedWatch = undefined;
            return out;
        });

        if (!detached) return false;
        try {
            detached.watch?.stop();
        } catch {
            // ignore
        }
        this.mcpGateway.revokeScope(detached.scopeId);
        await detached.handle?.close().catch(() => {});
        if (detached.opening) {
            void detached.opening.then((h) => h.close().catch(() => {})).catch(() => {});
        }
        this.syncKeepAwake();
        return true;
    }

    async evictIdle(nowMs = Date.now()): Promise<string[]> {
        const idleCandidates = Array.from(this.threads.entries()).filter(
            ([, live]) => nowMs - live.lastActivityAt >= this.idleTimeoutMs,
        );
        if (idleCandidates.length === 0) return [];
        const activePorts = this.hasActiveListeningPorts
            ? await Promise.all(
                  idleCandidates.map(([, live]) =>
                      this.hasActiveListeningPorts!(live).catch(() => false),
                  ),
              )
            : undefined;
        const evicted: string[] = [];
        for (let i = 0; i < idleCandidates.length; i += 1) {
            if (activePorts?.[i]) continue;
            const threadId = idleCandidates[i]![0];
            if (await this.evictThread(threadId)) {
                evicted.push(threadId);
            }
        }
        return evicted;
    }

    async evictSessionThreads(sessionId: string): Promise<void> {
        const targets = Array.from(this.threads.values())
            .filter((l) => l.sessionId === sessionId)
            .map((l) => l.threadId);
        await Promise.all(targets.map((id) => this.evictThread(id, { force: true })));
    }

    async closeAll(): Promise<void> {
        this.closed = true;
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
        await Promise.all(
            Array.from(this.threads.keys()).map((id) => this.evictThread(id, { force: true })),
        );
        this.keepAwake.close();
    }

    private async evictLruOverflow(preserveThreadId: string): Promise<void> {
        const candidates = Array.from(this.threads.values())
            .filter((l) => l.threadId !== preserveThreadId && !l.evicted)
            .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        for (const candidate of candidates) {
            if (this.threads.size <= this.maxLiveThreads) break;
            await this.evictThread(candidate.threadId);
        }
    }
}
