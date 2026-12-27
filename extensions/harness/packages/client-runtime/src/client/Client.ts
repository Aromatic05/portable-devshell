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
    setActiveThread,
} from "../state/ShellReducer.js";
import {
    applyThreadSnapshot,
    prependOlderThreadItems,
    removeThreadDetail,
} from "../state/ThreadReducer.js";
import { createInitialHarnessClientState, type HarnessClientState } from "../state/Types.js";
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
export const DEFAULT_THREAD_CACHE_TTL_MS = 60_000;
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

export class HarnessClient extends HarnessRestClient {
    private readonly options: HarnessClientOptions;
    private readonly threadCacheTtlMs: number;
    private readonly maxCachedThreads: number;
    private readonly supervisor: HarnessTransportLike;

    private state: HarnessClientState = createInitialHarnessClientState();
    private readonly listeners = new Set<StateListener>();
    private readonly threadCache = new Map<string, ReturnType<typeof setTimeout> | undefined>();
    private resyncRequested = false;
    private refreshMemoriesSeq = 0;

    constructor(options: HarnessClientOptions) {
        super(options);
        this.options = options;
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
        };

        this.supervisor =
            (options.transportMode ?? "ws") === "devshell-rpc"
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
            this.scheduleThreadCacheEviction(previousThreadId);
        }
        if (threadId !== undefined) {
            this.touchThreadCache(threadId, true);
        }
        this.updateState(setActiveThread(this.state, threadId));
        if (threadId !== undefined && this.state.connectionState === "connected") {
            const sub = this.getActiveThreadSubscription();
            if (sub?.threadId === threadId)
                this.supervisor.subscribeThread(sub.threadId, sub.cursor);
        }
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

    private cmd<T extends HarnessCommand["type"]>(
        type: T,
    ): (input: CommandPayload<T>, options?: SendCommandOptions) => Promise<JsonValue> {
        return (input, options) => this.sendCommand({ type, ...input } as HarnessCommand, options);
    }

    private cmdId<T extends HarnessCommand["type"], K extends keyof CommandPayload<T>>(
        type: T,
        key: K,
    ): (id: CommandPayload<T>[K], options?: SendCommandOptions) => Promise<JsonValue> {
        return (id, options) =>
            this.sendCommand({ type, [key]: id } as unknown as HarnessCommand, options);
    }

    createProject = this.cmd("project.create");
    updateProject = this.cmd("project.update");
    deleteProject = this.cmdId("project.delete", "projectId");
    openScratchProject = (instance?: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "project.open_scratch", ...compactObj({ instance }) }, o);
    initGitProject = this.cmd("project.init_git");
    cloneGitProject = this.cmd("project.clone_git");

    createThread = this.cmd("thread.create");
    updateThread = this.cmd("thread.update");
    deleteThread = this.cmdId("thread.delete", "threadId");
    sendMessage = this.cmd("thread.send");
    cancelQueuedTurn = (threadId: string, turnId: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "thread.cancel_queued_turn", threadId, turnId }, o);
    editQueuedTurn = (threadId: string, turnId: string, message: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "thread.edit_queued_turn", threadId, turnId, message }, o);
    compactThread = this.cmdId("thread.compact", "threadId");
    abortThread = this.cmdId("thread.abort", "threadId");
    terminateThread = (threadId: string, reason?: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "thread.terminate", threadId, ...compactObj({ reason }) }, o);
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
    settleThread = (threadId: string, unsettle?: boolean, o?: SendCommandOptions) =>
        this.sendCommand({ type: "thread.settle", threadId, ...compactObj({ unsettle }) }, o);
    regenerateTitle = this.cmdId("thread.regenerate_title", "threadId");
    switchDriver = (
        threadId: string,
        driverInstanceId: string,
        model?: string,
        o?: SendCommandOptions,
    ) =>
        this.sendCommand(
            { type: "thread.switch_driver", threadId, driverInstanceId, ...compactObj({ model }) },
            o,
        );
    moveThreadProject = (threadId: string, projectId: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "thread.move_project", threadId, projectId }, o);
    forkThread = (
        threadId: string,
        opts?: string | Omit<Extract<HarnessCommand, { type: "thread.fork" }>, "type" | "threadId">,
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
    resolveDiffComment = (
        threadId: string,
        commentId: string,
        resolved: boolean,
        o?: SendCommandOptions,
    ) => this.sendCommand({ type: "diff.resolve_comment", threadId, commentId, resolved }, o);
    editDiffComment = (threadId: string, commentId: string, body: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "diff.edit_comment", threadId, commentId, body }, o);
    deleteDiffComment = (threadId: string, commentId: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "diff.delete_comment", threadId, commentId }, o);

    upsertDriver = this.cmdId("driver.upsert", "config");
    deleteDriver = this.cmdId("driver.delete", "driverInstanceId");
    probeDrivers = (driverInstanceId?: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "driver.probe", ...compactObj({ driverInstanceId }) }, o);
    refreshDriverUsage = this.cmdId("driver.refresh_usage", "driverInstanceId");
    refreshDriverModels = this.cmdId("driver.refresh_models", "driverInstanceId");
    toggleFavoriteModel = (driverInstanceId: string, model: string, o?: SendCommandOptions) =>
        this.sendCommand({ type: "favorites.toggle", driverInstanceId, model }, o);

    upsertPermissionRule = this.cmdId("permission.upsert_rule", "rule");
    deletePermissionRule = this.cmd("permission.delete_rule");

    updateGlobalSettings = this.cmdId("settings.update", "patch");
    resetGlobalSettings = (o?: SendCommandOptions) =>
        this.sendCommand({ type: "settings.reset" }, o);

    upsertBot = this.cmdId("bot.upsert", "bot");
    deleteBot = this.cmdId("bot.delete", "botId");
    setBotEnabled = (botId: string, enabled: boolean, o?: SendCommandOptions) =>
        this.sendCommand({ type: "bot.set_enabled", botId, enabled }, o);
    testBot = this.cmdId("bot.test", "botId");

    upsertTrigger = this.cmd("trigger.upsert");
    deleteTrigger = this.cmdId("trigger.delete", "triggerId");
    setTriggerEnabled = (triggerId: string, enabled: boolean, o?: SendCommandOptions) =>
        this.sendCommand({ type: "trigger.set_enabled", triggerId, enabled }, o);
    fireTrigger = (triggerId: string, payload?: JsonValue, o?: SendCommandOptions) =>
        this.sendCommand({ type: "trigger.fire", triggerId, ...compactObj({ payload }) }, o);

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
            this.resyncRequested = false;
            this.updateState(applyShellSnapshot(this.state, message.snapshot));
        } else if (message.type === "thread_snapshot") {
            const next = applyThreadSnapshot(this.state, message.snapshot);
            this.touchThreadCache(message.snapshot.thread.id, false);
            while (this.threadCache.size > this.maxCachedThreads) {
                const candidate = [...this.threadCache.keys()].find(
                    (id) => id !== this.state.activeThreadId,
                );
                if (candidate === undefined) break;
                this.evictThreadDetail(candidate);
            }
            this.updateState(next);
            if (this.state.needsResync && !this.resyncRequested) this.resync();
        } else if (message.type === "event_delta" && message.events.length > 0) {
            for (const envelope of message.events) {
                if (envelope.event.type === "thread.deleted") {
                    this.dropThreadCache(envelope.event.threadId);
                }
            }
            this.updateState(applyEventEnvelopes(this.state, message.events));
            if (this.state.needsResync && !this.resyncRequested) this.resync();
        }
    }

    private scheduleThreadCacheEviction(threadId: string): void {
        if (this.threadCacheTtlMs <= 0) return this.evictThreadDetail(threadId);
        this.clearThreadCacheTimer(threadId);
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
