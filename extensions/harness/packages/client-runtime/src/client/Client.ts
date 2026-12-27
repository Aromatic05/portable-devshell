import type {
    ApprovalDecision,
    HarnessCommand,
    JsonValue,
    MemoryRecord,
    ReplayCursor,
    StepItem,
    WsServerMessage,
} from "@portable-devshell/harness-contracts";

import {
    applyConnectionState,
    applyEventEnvelopes,
    applyMemoriesSnapshot,
    applyShellSnapshot,
    markNeedsResync,
    markThreadSubscribed,
    setActiveThread,
} from "../state/ShellReducer.js";
import {
    applyThreadSnapshot,
    prependOlderThreadItems,
    removeThreadDetail,
    resolveEventThreadId,
} from "../state/ThreadReducer.js";
import {
    createInitialHarnessClientState,
    setDetailUnsubscribed,
    type HarnessClientState,
} from "../state/Types.js";
import { DevShellTransport, type RpcWebSocketFactory } from "../transport/DevShellTransport.js";
import {
    ConnectionSupervisor,
    compactObj,
    isRecord,
    type ActiveThreadSubscription,
    type BaseTransportOptions,
    type ConnectionState,
    type HarnessTransportLike,
    type SendCommandOptions,
    type WebSocketFactory,
} from "../transport/Transport.js";
import {
    appendTokenToWsUrl,
    buildQueryPath,
    deriveRpcUrl,
    deriveWebSocketUrl,
    HarnessRestClient,
    type ListMemoriesQuery,
    type RestClientConfig,
} from "./RestApi.js";

export type HarnessTransportMode = "devshell-rpc" | "ws";
export const DEFAULT_THREAD_CACHE_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_CACHED_THREADS = 24;

export type StateListener = (state: HarnessClientState) => void;

export interface ResolveApprovalOptions extends SendCommandOptions {
    rulePattern?: string;
    ruleLabel?: string;
}

export interface SwitchBranchOptions extends SendCommandOptions {
    create?: boolean;
    baseRef?: string;
}

export interface HarnessClientOptions
    extends
        RestClientConfig,
        Pick<
            BaseTransportOptions,
            | "clientKind"
            | "clientId"
            | "backoffBaseMs"
            | "backoffMaxMs"
            | "healthyResetMs"
            | "handshakeTimeoutMs"
            | "probeTimeoutMs"
            | "commandTimeoutMs"
            | "random"
            | "now"
        > {
    wsUrl?: string;
    rpcUrl?: string;
    transportMode?: HarnessTransportMode;
    webSocketFactory?: WebSocketFactory;
    rpcWebSocketFactory?: RpcWebSocketFactory;
    threadCacheTtlMs?: number;
    maxCachedThreads?: number;
}

type CommandPayload<T extends HarnessCommand["type"]> = Omit<
    Extract<HarnessCommand, { type: T }>,
    "type"
>;
type TailArg<V> = undefined extends V
    ? [v?: V, options?: SendCommandOptions]
    : [v: V, options?: SendCommandOptions];

export class HarnessClient extends HarnessRestClient {
    private readonly options: HarnessClientOptions;
    private readonly transportMode: HarnessTransportMode;
    private readonly threadCacheTtlMs: number;
    private readonly maxCachedThreads: number;
    private readonly supervisor: HarnessTransportLike;

    private state: HarnessClientState = createInitialHarnessClientState();
    private readonly listeners = new Set<StateListener>();
    private readonly threadCache = new Map<string, ReturnType<typeof setTimeout> | undefined>();
    private readonly prefetchInFlight = new Map<string, Promise<void>>();
    private resyncRequested = false;
    private refreshMemoriesSeq = 0;

    constructor(options: HarnessClientOptions) {
        super(options);
        this.options = options;
        this.transportMode = options.transportMode ?? "ws";
        this.threadCacheTtlMs = options.threadCacheTtlMs ?? DEFAULT_THREAD_CACHE_TTL_MS;
        this.maxCachedThreads = options.maxCachedThreads ?? DEFAULT_MAX_CACHED_THREADS;

        const shared = {
            ...options,
            getShellCursor: () => this.getShellCursor(),
            getActiveThreadSubscription: () => this.getActiveThreadSubscription(),
            onStateChange: (nextState: ConnectionState, error?: string) => {
                if (nextState !== "connected") this.resyncRequested = false;
                this.updateState(applyConnectionState(this.state, nextState, error));
            },
            onHelloOk: (message: Extract<WsServerMessage, { type: "hello_ok" }>) => {
                if (
                    this.state.eventLogId !== undefined &&
                    message.eventLogId !== this.state.eventLogId
                ) {
                    this.updateState(markNeedsResync(this.state));
                }
            },
            onMessage: (message: WsServerMessage) => this.handleServerMessage(message),
            onThreadSubscribed: (threadId: string) => {
                this.updateState(markThreadSubscribed(this.state, threadId));
            },
        };

        this.supervisor =
            this.transportMode === "devshell-rpc"
                ? new DevShellTransport({
                      ...shared,
                      url: () => this.resolveEndpointUrl(this.options.rpcUrl, deriveRpcUrl),
                      webSocketFactory: options.rpcWebSocketFactory,
                  })
                : new ConnectionSupervisor({
                      ...shared,
                      url: () => this.resolveEndpointUrl(this.options.wsUrl, deriveWebSocketUrl),
                      webSocketFactory: options.webSocketFactory,
                  });
    }

    readonly getSnapshot = (): HarnessClientState => this.state;

    readonly subscribe = (listener: StateListener): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    connect = (): void => this.supervisor.connect();
    probeConnection = (): Promise<boolean> => this.supervisor.probe();
    sendCommand = (command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> =>
        this.supervisor.sendCommand(command, options);

    disconnect(): void {
        for (const timer of this.threadCache.values()) if (timer) clearTimeout(timer);
        this.threadCache.clear();
        this.prefetchInFlight.clear();
        this.resyncRequested = false;
        this.supervisor.disconnect();
    }

    resync(): void {
        if (this.state.connectionState !== "connected") return;
        this.resyncRequested = true;
        this.updateState(markNeedsResync(this.state));
        this.supervisor.resubscribeShell(undefined);
        if (this.state.activeThreadId !== undefined) {
            this.supervisor.subscribeThread(this.state.activeThreadId, undefined);
        }
    }

    selectThread(threadId: string | undefined): void {
        const previousThreadId = this.state.activeThreadId;
        if (previousThreadId === threadId) return;
        if (previousThreadId !== undefined) {
            this.supervisor.unsubscribeThread(previousThreadId);
            if (previousThreadId in this.state.threadDetails) {
                this.scheduleThreadCacheEviction(previousThreadId);
            } else {
                this.dropThreadCache(previousThreadId);
            }
        }
        if (threadId !== undefined) {
            if (threadId in this.state.threadDetails) {
                this.touchThreadCache(threadId, true);
            } else {
                this.clearThreadCacheTimer(threadId);
            }
        }
        this.updateState(setActiveThread(this.state, threadId));
        if (threadId !== undefined && this.state.connectionState === "connected") {
            const sub = this.getActiveThreadSubscription();
            if (sub?.threadId === threadId)
                this.supervisor.subscribeThread(sub.threadId, sub.cursor);
        }
    }

    prefetchThread(threadId: string): Promise<void> {
        if (!threadId || threadId === this.state.activeThreadId) return Promise.resolve();
        if (threadId in this.state.threadDetails) {
            if (this.threadCache.has(threadId)) this.touchThreadCache(threadId, false);
            return Promise.resolve();
        }
        const inFlight = this.prefetchInFlight.get(threadId);
        if (inFlight) return inFlight;

        const promise = this.getThreadDetail(threadId)
            .then((snapshot) => {
                if (
                    !snapshot ||
                    typeof snapshot !== "object" ||
                    typeof snapshot.thread?.id !== "string"
                ) {
                    return;
                }
                const targetId = snapshot.thread.id;
                if (
                    this.state.eventLogId !== undefined &&
                    snapshot.eventLogId !== this.state.eventLogId
                ) {
                    return;
                }
                if (
                    this.state.shellHydrated &&
                    !(targetId in this.state.threads) &&
                    targetId !== this.state.activeThreadId
                ) {
                    return;
                }
                let next = applyThreadSnapshot(this.state, snapshot);
                if (next === this.state) return;
                const isActive = targetId === next.activeThreadId;
                if (!isActive) {
                    const detail = next.threadDetails[targetId];
                    if (detail) {
                        const marked = setDetailUnsubscribed(detail, true);
                        if (marked !== detail) {
                            next = {
                                ...next,
                                threadDetails: { ...next.threadDetails, [targetId]: marked },
                            };
                        }
                    }
                }
                this.touchThreadCache(targetId, isActive);
                if (!isActive) {
                    if (this.threadCacheTtlMs <= 0) {
                        this.dropThreadCache(targetId);
                        next = removeThreadDetail(next, targetId);
                    } else {
                        this.scheduleThreadCacheEviction(targetId);
                    }
                }
                next = this.pruneThreadCacheOverflow(next, targetId);
                this.updateState(next);
            })
            .catch(() => {
                /* best-effort prefetch */
            })
            .finally(() => {
                if (this.prefetchInFlight.get(threadId) === promise) {
                    this.prefetchInFlight.delete(threadId);
                }
            });
        this.prefetchInFlight.set(threadId, promise);
        return promise;
    }

    hydrateMemories(memories: readonly MemoryRecord[]): void {
        this.updateState(applyMemoriesSnapshot(this.state, memories));
    }

    async refreshMemories(query?: ListMemoriesQuery): Promise<MemoryRecord[]> {
        const seq = ++this.refreshMemoriesSeq;
        const memories = await this.listMemories(query);
        if (seq === this.refreshMemoriesSeq) this.hydrateMemories(memories);
        return memories;
    }

    async loadOlderItems(
        threadId: string,
        beforeSeq: number,
        limit = 80,
    ): Promise<{ items: StepItem[]; hasMore: boolean; oldestSeq?: number }> {
        const data = (await this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/items"), { beforeSeq, limit }),
        )) as { items?: StepItem[]; hasMore?: boolean; oldestSeq?: number };
        const [items, hasMore] = [
            Array.isArray(data.items) ? data.items : [],
            Boolean(data.hasMore),
        ];
        if (items.length || !hasMore) {
            this.updateState(
                prependOlderThreadItems(this.state, threadId, items, hasMore, data.oldestSeq),
            );
        }
        return { items, hasMore, ...compactObj({ oldestSeq: data.oldestSeq }) };
    }

    // ---- Commands ----

    private cmd<T extends HarnessCommand["type"]>(type: T) {
        return (input: CommandPayload<T>, o?: SendCommandOptions) =>
            this.sendCommand({ type, ...input } as HarnessCommand, o);
    }

    private cmdId<T extends HarnessCommand["type"], K extends keyof CommandPayload<T>>(
        type: T,
        key: K,
    ) {
        return (id: CommandPayload<T>[K], o?: SendCommandOptions) =>
            this.sendCommand({ type, [key]: id } as unknown as HarnessCommand, o);
    }

    private cmdOpt<T extends HarnessCommand["type"], K extends keyof CommandPayload<T>>(
        type: T,
        key: K,
    ) {
        return (v?: CommandPayload<T>[K], o?: SendCommandOptions) =>
            this.sendCommand({ type, ...compactObj({ [key]: v }) } as unknown as HarnessCommand, o);
    }

    private cmd2<
        T extends HarnessCommand["type"],
        K1 extends keyof CommandPayload<T>,
        K2 extends keyof CommandPayload<T>,
    >(type: T, k1: K1, k2: K2) {
        return (a: CommandPayload<T>[K1], ...[b, o]: TailArg<CommandPayload<T>[K2]>) =>
            this.sendCommand(
                { type, [k1]: a, ...compactObj({ [k2]: b }) } as unknown as HarnessCommand,
                o,
            );
    }

    private cmd3<
        T extends HarnessCommand["type"],
        K1 extends keyof CommandPayload<T>,
        K2 extends keyof CommandPayload<T>,
        K3 extends keyof CommandPayload<T>,
    >(type: T, k1: K1, k2: K2, k3: K3) {
        return (
            a: CommandPayload<T>[K1],
            b: CommandPayload<T>[K2],
            ...[c, o]: TailArg<CommandPayload<T>[K3]>
        ) =>
            this.sendCommand(
                { type, [k1]: a, [k2]: b, ...compactObj({ [k3]: c }) } as unknown as HarnessCommand,
                o,
            );
    }

    createProject = this.cmd("project.create");
    updateProject = this.cmd("project.update");
    deleteProject = this.cmdId("project.delete", "projectId");
    openScratchProject = this.cmdOpt("project.open_scratch", "instance");
    initGitProject = this.cmd("project.init_git");
    cloneGitProject = this.cmd("project.clone_git");

    createThread = this.cmd("thread.create");
    updateThread = this.cmd("thread.update");
    deleteThread = this.cmdId("thread.delete", "threadId");
    sendMessage = this.cmd("thread.send");
    cancelQueuedTurn = this.cmd2("thread.cancel_queued_turn", "threadId", "turnId");
    editQueuedTurn = this.cmd3("thread.edit_queued_turn", "threadId", "turnId", "message");
    compactThread = this.cmdId("thread.compact", "threadId");
    abortThread = this.cmdId("thread.abort", "threadId");
    terminateThread = this.cmd2("thread.terminate", "threadId", "reason");
    rollbackThread = (
        threadId: string,
        turnId: string,
        o?: SendCommandOptions & { restoreFiles?: boolean },
    ) =>
        this.sendCommand(
            {
                type: "thread.rollback",
                threadId,
                turnId,
                ...compactObj({ restoreFiles: o?.restoreFiles }),
            },
            o,
        );
    editAndResend = this.cmd("thread.edit_and_resend");
    settleThread = this.cmd2("thread.settle", "threadId", "unsettle");
    regenerateTitle = this.cmdId("thread.regenerate_title", "threadId");
    switchDriver = this.cmd3("thread.switch_driver", "threadId", "driverInstanceId", "model");
    moveThreadProject = this.cmd2("thread.move_project", "threadId", "projectId");
    forkThread = (
        threadId: string,
        opts?: string | Omit<CommandPayload<"thread.fork">, "threadId">,
        o?: SendCommandOptions,
    ) =>
        this.sendCommand(
            {
                type: "thread.fork",
                threadId,
                ...compactObj(typeof opts === "string" ? { title: opts } : (opts ?? {})),
            },
            o,
        );
    clearThread = this.cmdId("thread.clear", "threadId");

    switchBranch = (threadId: string, branch: string, options?: SwitchBranchOptions) =>
        this.sendCommand(
            {
                type: "vcs.switch_branch",
                threadId,
                branch,
                ...compactObj({ create: options?.create, baseRef: options?.baseRef }),
            },
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );

    resolveApproval(
        input: CommandPayload<"approval.resolve">,
        options?: SendCommandOptions,
    ): Promise<JsonValue>;
    resolveApproval(
        approvalId: string,
        decision: ApprovalDecision,
        reason?: string,
        options?: ResolveApprovalOptions,
    ): Promise<JsonValue>;
    resolveApproval(
        approvalIdOrInput: string | CommandPayload<"approval.resolve">,
        decisionOrOptions?: ApprovalDecision | SendCommandOptions,
        reason?: string,
        options?: ResolveApprovalOptions,
    ): Promise<JsonValue> {
        if (typeof approvalIdOrInput !== "string") {
            return this.sendCommand(
                { type: "approval.resolve", ...approvalIdOrInput },
                decisionOrOptions as SendCommandOptions | undefined,
            );
        }
        return this.sendCommand(
            {
                type: "approval.resolve",
                approvalId: approvalIdOrInput,
                decision: decisionOrOptions as ApprovalDecision,
                ...compactObj({
                    reason,
                    rulePattern: options?.rulePattern,
                    ruleLabel: options?.ruleLabel,
                }),
            },
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );
    }

    answerQuestion = (
        questionId: string,
        response: { selectedOptionIds?: readonly string[]; answer?: string; cancelled?: boolean },
        options?: SendCommandOptions,
    ) =>
        this.sendCommand({ type: "question.answer", questionId, ...compactObj(response) }, options);

    upsertMemory = this.cmd("memory.upsert");
    deleteMemory = this.cmdId("memory.delete", "memoryId");

    refreshDiff = this.cmdId("diff.refresh", "threadId");
    addDiffComment = this.cmd("diff.add_comment");
    resolveDiffComment = this.cmd3("diff.resolve_comment", "threadId", "commentId", "resolved");
    editDiffComment = this.cmd3("diff.edit_comment", "threadId", "commentId", "body");
    deleteDiffComment = this.cmd2("diff.delete_comment", "threadId", "commentId");

    upsertDriver = this.cmdId("driver.upsert", "config");
    deleteDriver = this.cmdId("driver.delete", "driverInstanceId");
    probeDrivers = this.cmdOpt("driver.probe", "driverInstanceId");
    refreshDriverUsage = this.cmdId("driver.refresh_usage", "driverInstanceId");
    refreshDriverModels = this.cmdId("driver.refresh_models", "driverInstanceId");
    toggleFavoriteModel = this.cmd2("favorites.toggle", "driverInstanceId", "model");

    upsertPermissionRule = this.cmdId("permission.upsert_rule", "rule");
    deletePermissionRule = this.cmd("permission.delete_rule");

    updateGlobalSettings = this.cmdId("settings.update", "patch");
    resetGlobalSettings = (o?: SendCommandOptions) =>
        this.sendCommand({ type: "settings.reset" }, o);

    upsertBot = this.cmdId("bot.upsert", "bot");
    deleteBot = this.cmdId("bot.delete", "botId");
    setBotEnabled = this.cmd2("bot.set_enabled", "botId", "enabled");
    testBot = this.cmdId("bot.test", "botId");

    upsertTrigger = this.cmd("trigger.upsert");
    deleteTrigger = this.cmdId("trigger.delete", "triggerId");
    setTriggerEnabled = this.cmd2("trigger.set_enabled", "triggerId", "enabled");
    fireTrigger = this.cmd2("trigger.fire", "triggerId", "payload");

    upsertChannelBinding = this.cmd("channel_binding.upsert");
    deleteChannelBinding = this.cmdId("channel_binding.delete", "bindingId");

    // ---- Internal Wiring ----

    private resolveEndpointUrl(
        override: string | undefined,
        derive: (b: string, t?: string) => string,
    ): string {
        const token = this.resolveToken();
        return override
            ? appendTokenToWsUrl(override, token)
            : derive(this.resolveBaseUrl(), token);
    }

    private getShellCursor(): ReplayCursor | undefined {
        return this.state.shellHydrated && !this.state.needsResync && this.state.eventLogId
            ? { eventLogId: this.state.eventLogId, seq: this.state.shellSeq }
            : undefined;
    }

    private getActiveThreadSubscription(): ActiveThreadSubscription | undefined {
        const threadId = this.state.activeThreadId;
        if (threadId === undefined) return undefined;
        const cached = this.state.threadDetails[threadId];
        return !cached ||
            this.state.needsResync ||
            !this.state.eventLogId ||
            cached.eventLogId !== this.state.eventLogId
            ? { threadId }
            : { threadId, cursor: { eventLogId: cached.eventLogId, seq: cached.seq } };
    }

    private handleServerMessage(message: WsServerMessage): void {
        if (message.type === "shell_snapshot") {
            const logChanged =
                this.state.eventLogId !== undefined &&
                this.state.eventLogId !== message.snapshot.eventLogId;
            this.resyncRequested = false;
            const next = applyShellSnapshot(this.state, message.snapshot);
            if (logChanged) this.prefetchInFlight.clear();
            this.syncThreadCacheWithState(next);
            this.updateState(next);
        } else if (message.type === "thread_snapshot") {
            const tid = message.snapshot.thread.id;
            let next = applyThreadSnapshot(this.state, message.snapshot);
            const isActive = tid === next.activeThreadId;
            if (tid in next.threadDetails) {
                if (!isActive) {
                    const detail = next.threadDetails[tid];
                    if (detail) {
                        const marked = setDetailUnsubscribed(detail, true);
                        if (marked !== detail) {
                            next = {
                                ...next,
                                threadDetails: { ...next.threadDetails, [tid]: marked },
                            };
                        }
                    }
                }
                this.touchThreadCache(tid, isActive);
                if (!isActive) {
                    if (this.threadCacheTtlMs <= 0) {
                        this.dropThreadCache(tid);
                        next = removeThreadDetail(next, tid);
                    } else {
                        this.scheduleThreadCacheEviction(tid);
                    }
                }
                next = this.pruneThreadCacheOverflow(next, tid);
            }
            this.updateState(next);
            if (this.state.needsResync && !this.resyncRequested) this.resync();
        } else if (message.type === "event_delta" && message.events.length > 0) {
            let baseState = this.state;
            if (this.transportMode !== "devshell-rpc") {
                const activeId = baseState.activeThreadId;
                const activeDetail =
                    activeId !== undefined ? baseState.threadDetails[activeId] : undefined;
                if (activeId !== undefined && activeDetail?.unsubscribed === true) {
                    const isThreadReplay = message.events.some((e) => {
                        if (resolveEventThreadId(e) !== activeId) return false;
                        return (
                            e.event.type === "item.appended" ||
                            e.event.type === "item.delta" ||
                            (baseState.shellHydrated && e.seq <= baseState.shellSeq)
                        );
                    });
                    if (isThreadReplay) {
                        baseState = markThreadSubscribed(baseState, activeId);
                    }
                }
            }
            const next = applyEventEnvelopes(baseState, message.events);
            for (const envelope of message.events) {
                if (envelope.event.type === "thread.deleted") {
                    this.dropThreadCache(envelope.event.threadId);
                } else if (envelope.event.type === "project.deleted") {
                    this.syncThreadCacheWithState(next);
                }
            }
            this.updateState(next);
            if (this.state.needsResync && !this.resyncRequested) this.resync();
        }
    }

    private syncThreadCacheWithState(state: HarnessClientState): void {
        for (const id of [...this.threadCache.keys()]) {
            if (!(id in state.threadDetails)) this.dropThreadCache(id);
        }
    }

    private pruneThreadCacheOverflow(
        state: HarnessClientState,
        keepThreadId?: string,
    ): HarnessClientState {
        let next = state;
        const limit = Math.max(1, this.maxCachedThreads);
        while (this.threadCache.size > limit) {
            let candidate: string | undefined;
            for (const id of this.threadCache.keys()) {
                if (id !== next.activeThreadId && id !== keepThreadId) {
                    candidate = id;
                    break;
                }
            }
            if (candidate === undefined) break;
            this.dropThreadCache(candidate);
            next = removeThreadDetail(next, candidate);
        }
        return next;
    }

    private scheduleThreadCacheEviction(threadId: string): void {
        if (this.threadCacheTtlMs <= 0) return this.evictThreadDetail(threadId);
        this.clearThreadCacheTimer(threadId);
        if (!Number.isFinite(this.threadCacheTtlMs)) {
            this.threadCache.set(threadId, undefined);
            return;
        }
        const timer = setTimeout(() => {
            if (this.threadCache.get(threadId) === timer) this.threadCache.set(threadId, undefined);
            if (this.state.activeThreadId !== threadId) this.evictThreadDetail(threadId);
        }, this.threadCacheTtlMs);
        if (isRecord(timer) && typeof timer.unref === "function") (timer.unref as () => void)();
        this.threadCache.set(threadId, timer);
    }

    private clearThreadCacheTimer(threadId: string): void {
        const timer = this.threadCache.get(threadId);
        if (timer !== undefined) clearTimeout(timer);
    }

    private touchThreadCache(threadId: string, cancelTimer: boolean): void {
        const timer = this.threadCache.get(threadId);
        if (cancelTimer && timer !== undefined) clearTimeout(timer);
        this.threadCache.delete(threadId);
        this.threadCache.set(threadId, cancelTimer ? undefined : timer);
    }

    private dropThreadCache(threadId: string): void {
        this.clearThreadCacheTimer(threadId);
        this.threadCache.delete(threadId);
    }

    private evictThreadDetail(threadId: string): void {
        this.dropThreadCache(threadId);
        this.updateState(removeThreadDetail(this.state, threadId));
    }

    private updateState(nextState: HarnessClientState): void {
        if (nextState === this.state) return;
        this.state = nextState;
        for (const listener of this.listeners) listener(this.state);
    }
}
