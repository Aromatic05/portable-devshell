import type {
    ApprovalDecision,
    AttachmentRecord,
    DiffFileRecord,
    DirectoryBrowseResponse,
    DriverInstanceConfig,
    GlobalSettingsPatch,
    HarnessCommand,
    JsonValue,
    MemoryRecord,
    MemoryScope,
    ReplayCursor,
    ThreadDetailSnapshot,
    ThreadDiffQueryOptions,
    ThreadSearchHit,
    VcsMutationResult,
    VcsStatusResponse,
    WsClientKind,
    WsServerMessage,
} from "@portable-devshell/harness-contracts";
import {
    applyConnectionState,
    applyEventEnvelopes,
    applyMemoriesSnapshot,
    applyShellSnapshot,
    applyThreadSnapshot,
    createInitialHarnessClientState,
    markNeedsResync,
    removeThreadDetail,
    setActiveThread,
    type HarnessClientState,
} from "./Projection.js";
import { DevShellTransport, type RpcWebSocketFactory } from "./DevShellTransport.js";
import {
    ConnectionSupervisor,
    type ActiveThreadSubscription,
    type ConnectionState,
    type HarnessTransportLike,
    type SendCommandOptions,
    type WebSocketFactory,
} from "./Transport.js";

export type HarnessTransportMode = "devshell-rpc" | "ws";

export const DEFAULT_THREAD_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_CACHED_THREADS = 12;

export type StateListener = (state: HarnessClientState) => void;

export interface FetchResponseLike {
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    json(): Promise<unknown>;
    text(): Promise<string>;
}

export interface FetchRequestInitLike {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
}

export type FetchLike = (input: string, init?: FetchRequestInitLike) => Promise<FetchResponseLike>;

export class HarnessHttpError extends Error {
    readonly status: number;
    readonly url: string;
    readonly body?: string;

    constructor(status: number, url: string, message: string, body?: string) {
        super(message);
        this.name = "HarnessHttpError";
        this.status = status;
        this.url = url;
        this.body = body;
    }
}

export interface HarnessHealthResponse {
    ok: boolean;
    version?: string;
    protocolVersion?: string;
    eventLogId?: string;
    latestSeq?: number;
    controlConnected?: boolean;
    uptimeMs?: number;
}

export interface ListMemoriesQuery {
    scope?: MemoryScope;
    projectId?: string;
    threadId?: string;
    query?: string;
    limit?: number;
}

export interface SearchThreadsQuery {
    query: string;
    projectId?: string;
    sid?: string;
    limit?: number;
}

export interface ResolveApprovalOptions extends SendCommandOptions {
    rulePattern?: string;
    ruleLabel?: string;
}

export interface SwitchBranchOptions extends SendCommandOptions {
    create?: boolean;
    baseRef?: string;
}

export interface BrowseDirectoryQuery {
    instance?: string;
    path?: string;
    includeHidden?: boolean;
}

export interface WorkspaceFileListResponse {
    files: string[];
}

export interface WorkspaceFileContentResponse {
    path: string;
    content: string;
    truncated?: boolean;
}

export interface UploadAttachmentInput {
    name: string;
    mimeType: string;
    dataBase64: string;
}

export interface TerminalExecResponse {
    stdout: string;
    stderr: string;
    exitCode: number;
}

export interface HarnessClientOptions {
    baseUrl: string;
    getBaseUrl?: () => string;
    wsUrl?: string;
    rpcUrl?: string;
    transportMode?: HarnessTransportMode;
    token?: string;
    getToken?: () => string | undefined;
    headers?: Record<string, string>;
    clientKind?: WsClientKind;
    clientId?: string;
    webSocketFactory?: WebSocketFactory;
    rpcWebSocketFactory?: RpcWebSocketFactory;
    fetch?: FetchLike;
    backoffBaseMs?: number;
    backoffMaxMs?: number;
    healthyResetMs?: number;
    handshakeTimeoutMs?: number;
    probeTimeoutMs?: number;
    commandTimeoutMs?: number;
    threadCacheTtlMs?: number;
    maxCachedThreads?: number;
    random?: () => number;
    now?: () => number;
}

type CommandPayload<T extends HarnessCommand["type"]> = Omit<
    Extract<HarnessCommand, { type: T }>,
    "type"
>;

type TimerHandle = ReturnType<typeof setTimeout>;

function unrefTimer(timer: TimerHandle): void {
    if (
        typeof timer === "object" &&
        timer !== null &&
        "unref" in timer &&
        typeof (timer as { unref?: unknown }).unref === "function"
    ) {
        (timer as { unref: () => void }).unref();
    }
}

function stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/u, "");
}

function deriveEndpointWsUrl(baseUrl: string, suffix: string, token?: string): string {
    const parsed = new URL(stripTrailingSlash(baseUrl));
    if (parsed.protocol === "http:") {
        parsed.protocol = "ws:";
    } else if (parsed.protocol === "https:") {
        parsed.protocol = "wss:";
    }
    const basePath = parsed.pathname.replace(/\/+$/u, "");
    parsed.pathname = `${basePath}${suffix}`;
    if (token !== undefined && token.length > 0 && !parsed.searchParams.has("token")) {
        parsed.searchParams.set("token", token);
    }
    return parsed.toString();
}

export function deriveWebSocketUrl(baseUrl: string, token?: string): string {
    return deriveEndpointWsUrl(baseUrl, "/ws", token);
}

export function deriveRpcUrl(baseUrl: string, token?: string): string {
    return deriveEndpointWsUrl(baseUrl, "/rpc", token);
}

export function deriveTerminalUrl(baseUrl: string, threadId?: string, token?: string): string {
    const parsed = new URL(deriveEndpointWsUrl(baseUrl, "/terminal", token));
    if (threadId !== undefined && threadId.length > 0) {
        parsed.searchParams.set("threadId", threadId);
    }
    return parsed.toString();
}

function appendTokenToWsUrl(wsUrl: string, token?: string): string {
    if (token === undefined || token.length === 0) {
        return wsUrl;
    }
    const parsed = new URL(wsUrl);
    if (!parsed.searchParams.has("token")) {
        parsed.searchParams.set("token", token);
    }
    return parsed.toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function createDefaultFetch(): FetchLike {
    const fn = globalThis.fetch;
    if (typeof fn !== "function") {
        throw new Error("Global fetch is not available in this runtime; provide options.fetch.");
    }
    return (input, init) => fn(input, init);
}

export class HarnessClient {
    private readonly baseUrl: string;
    private readonly explicitWsUrl?: string;
    private readonly explicitRpcUrl?: string;
    private readonly options: HarnessClientOptions;
    private readonly fetchFn: FetchLike;
    private readonly threadCacheTtlMs: number;
    private readonly maxCachedThreads: number;
    private readonly supervisor: HarnessTransportLike;

    private state: HarnessClientState = createInitialHarnessClientState();
    private readonly listeners = new Set<StateListener>();
    private readonly threadCacheEvictionTimers = new Map<string, TimerHandle>();
    private readonly threadCacheOrder: string[] = [];
    private resyncRequested = false;
    private refreshMemoriesSeq = 0;

    constructor(options: HarnessClientOptions) {
        this.options = options;
        this.baseUrl = stripTrailingSlash(options.baseUrl);
        this.explicitWsUrl = options.wsUrl;
        this.explicitRpcUrl = options.rpcUrl;
        this.fetchFn = options.fetch ?? createDefaultFetch();
        this.threadCacheTtlMs = options.threadCacheTtlMs ?? DEFAULT_THREAD_CACHE_TTL_MS;
        this.maxCachedThreads = options.maxCachedThreads ?? DEFAULT_MAX_CACHED_THREADS;

        const transportMode: HarnessTransportMode = options.transportMode ?? "ws";
        this.supervisor =
            transportMode === "devshell-rpc"
                ? new DevShellTransport({
                      url: () => this.resolveRpcUrl(),
                      clientKind: options.clientKind,
                      clientId: options.clientId,
                      webSocketFactory: options.rpcWebSocketFactory,
                      backoffBaseMs: options.backoffBaseMs,
                      backoffMaxMs: options.backoffMaxMs,
                      healthyResetMs: options.healthyResetMs,
                      handshakeTimeoutMs: options.handshakeTimeoutMs,
                      probeTimeoutMs: options.probeTimeoutMs,
                      commandTimeoutMs: options.commandTimeoutMs,
                      random: options.random,
                      now: options.now,
                      getShellCursor: () => this.getShellCursor(),
                      getActiveThreadSubscription: () => this.getActiveThreadSubscription(),
                      onStateChange: (nextState, error) =>
                          this.handleConnectionStateChange(nextState, error),
                      onHelloOk: (message) => this.handleHelloOk(message),
                      onMessage: (message) => this.handleServerMessage(message),
                  })
                : new ConnectionSupervisor({
                      url: () => this.resolveWebSocketUrl(),
                      clientKind: options.clientKind,
                      clientId: options.clientId,
                      webSocketFactory: options.webSocketFactory,
                      backoffBaseMs: options.backoffBaseMs,
                      backoffMaxMs: options.backoffMaxMs,
                      healthyResetMs: options.healthyResetMs,
                      handshakeTimeoutMs: options.handshakeTimeoutMs,
                      probeTimeoutMs: options.probeTimeoutMs,
                      commandTimeoutMs: options.commandTimeoutMs,
                      random: options.random,
                      now: options.now,
                      getShellCursor: () => this.getShellCursor(),
                      getActiveThreadSubscription: () => this.getActiveThreadSubscription(),
                      onStateChange: (nextState, error) =>
                          this.handleConnectionStateChange(nextState, error),
                      onHelloOk: (message) => this.handleHelloOk(message),
                      onMessage: (message) => this.handleServerMessage(message),
                  });
    }

    /**
     * React `useSyncExternalStore`-compatible snapshot getter (bound arrow property).
     */
    readonly getSnapshot = (): HarnessClientState => {
        return this.state;
    };

    /**
     * React `useSyncExternalStore`-compatible subscription function (bound arrow property).
     */
    readonly subscribe = (listener: StateListener): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    connect(): void {
        this.supervisor.connect();
    }

    disconnect(): void {
        this.clearAllThreadCacheTimers();
        this.resyncRequested = false;
        this.supervisor.disconnect();
    }

    probeConnection(): Promise<boolean> {
        return this.supervisor.probe();
    }

    resync(): void {
        if (this.state.connectionState !== "connected") {
            return;
        }
        this.resyncRequested = true;
        this.updateState(markNeedsResync(this.state));
        this.supervisor.resubscribeShell(undefined);
        if (this.state.activeThreadId !== undefined) {
            this.supervisor.subscribeThread(this.state.activeThreadId, undefined);
        }
    }

    selectThread(threadId: string | undefined): void {
        const previousThreadId = this.state.activeThreadId;
        if (previousThreadId === threadId) {
            return;
        }

        if (previousThreadId !== undefined) {
            this.supervisor.unsubscribeThread(previousThreadId);
            this.scheduleThreadCacheEviction(previousThreadId);
        }

        if (threadId !== undefined) {
            this.cancelThreadCacheEviction(threadId);
            this.touchThreadCacheOrder(threadId);
        }

        this.updateState(setActiveThread(this.state, threadId));

        if (threadId !== undefined && this.state.connectionState === "connected") {
            const sub = this.getActiveThreadSubscription();
            if (sub !== undefined && sub.threadId === threadId) {
                this.supervisor.subscribeThread(sub.threadId, sub.cursor);
            }
        }
    }

    // ---- Generic & Convenience Commands ----

    sendCommand(command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> {
        return this.supervisor.sendCommand(command, options);
    }

    createProject(
        input: CommandPayload<"project.create">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "project.create", ...input }, options);
    }

    updateProject(
        input: CommandPayload<"project.update">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "project.update", ...input }, options);
    }

    deleteProject(projectId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "project.delete", projectId }, options);
    }

    openScratchProject(instance?: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand(
            instance === undefined
                ? { type: "project.open_scratch" }
                : { type: "project.open_scratch", instance },
            options,
        );
    }

    initGitProject(
        input: CommandPayload<"project.init_git">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "project.init_git", ...input }, options);
    }

    cloneGitProject(
        input: CommandPayload<"project.clone_git">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "project.clone_git", ...input }, options);
    }

    createThread(
        input: CommandPayload<"thread.create">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.create", ...input }, options);
    }

    updateThread(
        input: CommandPayload<"thread.update">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.update", ...input }, options);
    }

    deleteThread(threadId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.delete", threadId }, options);
    }

    sendMessage(
        input: CommandPayload<"thread.send">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.send", ...input }, options);
    }

    cancelQueuedTurn(
        threadId: string,
        turnId: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.cancel_queued_turn", threadId, turnId }, options);
    }

    editQueuedTurn(
        threadId: string,
        turnId: string,
        message: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            { type: "thread.edit_queued_turn", threadId, turnId, message },
            options,
        );
    }

    compactThread(threadId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.compact", threadId }, options);
    }

    abortThread(threadId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.abort", threadId }, options);
    }

    terminateThread(
        threadId: string,
        reason?: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            reason === undefined
                ? { type: "thread.terminate", threadId }
                : { type: "thread.terminate", threadId, reason },
            options,
        );
    }

    rollbackThread(
        threadId: string,
        turnId: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.rollback", threadId, turnId }, options);
    }

    switchDriver(
        threadId: string,
        driverInstanceId: string,
        model?: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            model === undefined
                ? { type: "thread.switch_driver", threadId, driverInstanceId }
                : { type: "thread.switch_driver", threadId, driverInstanceId, model },
            options,
        );
    }

    moveThreadProject(
        threadId: string,
        projectId: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.move_project", threadId, projectId }, options);
    }

    forkThread(threadId: string, title?: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand(
            title === undefined
                ? { type: "thread.fork", threadId }
                : { type: "thread.fork", threadId, title },
            options,
        );
    }

    clearThread(threadId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "thread.clear", threadId }, options);
    }

    switchBranch(
        threadId: string,
        branch: string,
        options?: SwitchBranchOptions,
    ): Promise<JsonValue> {
        const commandOptions: SendCommandOptions | undefined =
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
        return this.sendCommand(
            {
                type: "vcs.switch_branch",
                threadId,
                branch,
                ...(options?.create !== undefined ? { create: options.create } : {}),
                ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
            },
            commandOptions,
        );
    }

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
        const decision = decisionOrOptions as ApprovalDecision;
        const commandOptions: SendCommandOptions | undefined =
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
        return this.sendCommand(
            {
                type: "approval.resolve",
                approvalId: approvalIdOrInput,
                decision,
                ...(reason !== undefined ? { reason } : {}),
                ...(options?.rulePattern !== undefined ? { rulePattern: options.rulePattern } : {}),
                ...(options?.ruleLabel !== undefined ? { ruleLabel: options.ruleLabel } : {}),
            },
            commandOptions,
        );
    }

    answerQuestion(
        questionId: string,
        response: {
            selectedOptionIds?: readonly string[];
            answer?: string;
            cancelled?: boolean;
        },
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            {
                type: "question.answer",
                questionId,
                ...(response.selectedOptionIds !== undefined
                    ? { selectedOptionIds: response.selectedOptionIds }
                    : {}),
                ...(response.answer !== undefined ? { answer: response.answer } : {}),
                ...(response.cancelled !== undefined ? { cancelled: response.cancelled } : {}),
            },
            options,
        );
    }

    upsertMemory(
        input: CommandPayload<"memory.upsert">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "memory.upsert", ...input }, options);
    }

    deleteMemory(memoryId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "memory.delete", memoryId }, options);
    }

    refreshDiff(threadId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "diff.refresh", threadId }, options);
    }

    addDiffComment(
        input: CommandPayload<"diff.add_comment">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "diff.add_comment", ...input }, options);
    }

    resolveDiffComment(
        threadId: string,
        commentId: string,
        resolved: boolean,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            { type: "diff.resolve_comment", threadId, commentId, resolved },
            options,
        );
    }

    editDiffComment(
        threadId: string,
        commentId: string,
        body: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "diff.edit_comment", threadId, commentId, body }, options);
    }

    deleteDiffComment(
        threadId: string,
        commentId: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "diff.delete_comment", threadId, commentId }, options);
    }

    upsertDriver(config: DriverInstanceConfig, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "driver.upsert", config }, options);
    }

    deleteDriver(driverInstanceId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "driver.delete", driverInstanceId }, options);
    }

    probeDrivers(driverInstanceId?: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand(
            driverInstanceId === undefined
                ? { type: "driver.probe" }
                : { type: "driver.probe", driverInstanceId },
            options,
        );
    }

    refreshDriverUsage(driverInstanceId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "driver.refresh_usage", driverInstanceId }, options);
    }

    refreshDriverModels(
        driverInstanceId: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "driver.refresh_models", driverInstanceId }, options);
    }

    toggleFavoriteModel(
        driverInstanceId: string,
        model: string,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "favorites.toggle", driverInstanceId, model }, options);
    }

    upsertPermissionRule(
        rule: Extract<HarnessCommand, { type: "permission.upsert_rule" }>["rule"],
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "permission.upsert_rule", rule }, options);
    }

    deletePermissionRule(
        input: CommandPayload<"permission.delete_rule">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "permission.delete_rule", ...input }, options);
    }

    upsertSchedule(
        input: CommandPayload<"schedule.upsert">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "schedule.upsert", ...input }, options);
    }

    deleteSchedule(scheduleId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "schedule.delete", scheduleId }, options);
    }

    triggerSchedule(scheduleId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "schedule.trigger", scheduleId }, options);
    }

    updateGlobalSettings(
        patch: GlobalSettingsPatch,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "settings.update", patch }, options);
    }

    resetGlobalSettings(options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "settings.reset" }, options);
    }

    upsertBot(
        bot: Extract<HarnessCommand, { type: "bot.upsert" }>["bot"],
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "bot.upsert", bot }, options);
    }

    deleteBot(botId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "bot.delete", botId }, options);
    }

    setBotEnabled(
        botId: string,
        enabled: boolean,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "bot.set_enabled", botId, enabled }, options);
    }

    testBot(botId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "bot.test", botId }, options);
    }

    upsertTrigger(
        input: CommandPayload<"trigger.upsert">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "trigger.upsert", ...input }, options);
    }

    deleteTrigger(triggerId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "trigger.delete", triggerId }, options);
    }

    setTriggerEnabled(
        triggerId: string,
        enabled: boolean,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "trigger.set_enabled", triggerId, enabled }, options);
    }

    fireTrigger(
        triggerId: string,
        payload?: JsonValue,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            payload === undefined
                ? { type: "trigger.fire", triggerId }
                : { type: "trigger.fire", triggerId, payload },
            options,
        );
    }

    upsertChannelBinding(
        input: CommandPayload<"channel_binding.upsert">,
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand({ type: "channel_binding.upsert", ...input }, options);
    }

    deleteChannelBinding(bindingId: string, options?: SendCommandOptions): Promise<JsonValue> {
        return this.sendCommand({ type: "channel_binding.delete", bindingId }, options);
    }

    // ---- HTTP Helpers ----

    async getHealth(): Promise<HarnessHealthResponse> {
        return (await this.fetchJson("/api/health")) as HarnessHealthResponse;
    }

    async getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot> {
        return (await this.fetchJson(
            `/api/threads/${encodeURIComponent(threadId)}`,
        )) as ThreadDetailSnapshot;
    }

    hydrateMemories(memories: readonly MemoryRecord[]): void {
        this.updateState(applyMemoriesSnapshot(this.state, memories));
    }

    async refreshMemories(query?: ListMemoriesQuery): Promise<MemoryRecord[]> {
        const seq = ++this.refreshMemoriesSeq;
        const memories = await this.listMemories(query);
        if (seq === this.refreshMemoriesSeq) {
            this.hydrateMemories(memories);
        }
        return memories;
    }

    async listMemories(query?: ListMemoriesQuery): Promise<MemoryRecord[]> {
        const params = new URLSearchParams();
        if (query?.scope !== undefined) {
            params.set("scope", query.scope);
        }
        if (query?.projectId !== undefined) {
            params.set("projectId", query.projectId);
        }
        if (query?.threadId !== undefined) {
            params.set("threadId", query.threadId);
        }
        if (query?.query !== undefined && query.query.length > 0) {
            params.set("q", query.query);
        }
        if (query?.limit !== undefined) {
            params.set("limit", String(query.limit));
        }
        const qs = params.toString();
        const data = await this.fetchJson(qs.length > 0 ? `/api/memories?${qs}` : "/api/memories");
        if (Array.isArray(data)) {
            return data as MemoryRecord[];
        }
        if (isRecord(data) && Array.isArray(data.memories)) {
            return data.memories as MemoryRecord[];
        }
        return [];
    }

    async searchThreads(query: SearchThreadsQuery): Promise<ThreadSearchHit[]> {
        const params = new URLSearchParams();
        params.set("q", query.query);
        if (query.projectId !== undefined) {
            params.set("projectId", query.projectId);
        }
        if (query.sid !== undefined) {
            params.set("sid", query.sid);
        }
        if (query.limit !== undefined) {
            params.set("limit", String(query.limit));
        }
        const data = await this.fetchJson(`/api/threads/search?${params.toString()}`);
        if (Array.isArray(data)) {
            return data as ThreadSearchHit[];
        }
        if (isRecord(data) && Array.isArray(data.threads)) {
            return data.threads as ThreadSearchHit[];
        }
        return [];
    }

    async listWorkspaceFiles(
        threadId: string,
        query?: string,
        limit?: number,
        options?: { includeDirs?: boolean },
    ): Promise<WorkspaceFileListResponse> {
        const params = new URLSearchParams();
        if (query !== undefined && query.length > 0) {
            params.set("q", query);
        }
        if (limit !== undefined) {
            params.set("limit", String(limit));
        }
        if (options?.includeDirs === true) {
            params.set("includeDirs", "true");
        }
        const qs = params.toString();
        const basePath = `/api/threads/${encodeURIComponent(threadId)}/files`;
        const data = await this.fetchJson(qs.length > 0 ? `${basePath}?${qs}` : basePath);
        if (isRecord(data) && Array.isArray(data.files)) {
            return { files: data.files as string[] };
        }
        if (Array.isArray(data)) {
            return { files: data as string[] };
        }
        return { files: [] };
    }

    async readWorkspaceFile(threadId: string, path: string): Promise<WorkspaceFileContentResponse> {
        const params = new URLSearchParams();
        params.set("path", path);
        return (await this.fetchJson(
            `/api/threads/${encodeURIComponent(threadId)}/file?${params.toString()}`,
        )) as WorkspaceFileContentResponse;
    }

    async uploadAttachment(input: UploadAttachmentInput): Promise<AttachmentRecord> {
        const data = await this.fetchJson("/api/attachments", {
            method: "POST",
            body: input,
        });
        const record: unknown = isRecord(data) && "attachment" in data ? data.attachment : data;
        return record as AttachmentRecord;
    }

    async runTerminalCommand(threadId: string, command: string): Promise<TerminalExecResponse> {
        return (await this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/exec`, {
            method: "POST",
            body: { command },
        })) as TerminalExecResponse;
    }

    async browseDirectory(input: BrowseDirectoryQuery = {}): Promise<DirectoryBrowseResponse> {
        const params = new URLSearchParams();
        if (input.instance !== undefined && input.instance.length > 0) {
            params.set("instance", input.instance);
        }
        if (input.path !== undefined && input.path.length > 0) {
            params.set("path", input.path);
        }
        if (input.includeHidden !== undefined) {
            params.set("includeHidden", String(input.includeHidden));
        }
        const qs = params.toString();
        return (await this.fetchJson(
            qs.length > 0 ? `/api/fs/dirs?${qs}` : "/api/fs/dirs",
        )) as DirectoryBrowseResponse;
    }

    async getVcsStatus(threadId: string): Promise<VcsStatusResponse> {
        return (await this.fetchJson(
            `/api/threads/${encodeURIComponent(threadId)}/vcs`,
        )) as VcsStatusResponse;
    }

    async stageThreadChanges(
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> {
        return (await this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/vcs/stage`, {
            method: "POST",
            body: paths !== undefined ? { paths } : {},
        })) as VcsMutationResult;
    }

    async unstageThreadChanges(
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> {
        return (await this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/vcs/unstage`, {
            method: "POST",
            body: paths !== undefined ? { paths } : {},
        })) as VcsMutationResult;
    }

    async discardThreadChanges(
        threadId: string,
        paths: readonly string[],
    ): Promise<VcsMutationResult> {
        return (await this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/vcs/discard`, {
            method: "POST",
            body: { paths },
        })) as VcsMutationResult;
    }

    async commitThreadChanges(
        threadId: string,
        message: string,
        stageAll?: boolean,
    ): Promise<VcsMutationResult> {
        return (await this.fetchJson(`/api/threads/${encodeURIComponent(threadId)}/vcs/commit`, {
            method: "POST",
            body: {
                message,
                ...(stageAll !== undefined ? { stageAll } : {}),
            },
        })) as VcsMutationResult;
    }

    async getThreadDiff(
        threadId: string,
        baseRefOrOptions?: string | ThreadDiffQueryOptions,
    ): Promise<{ files: DiffFileRecord[] }> {
        const params = new URLSearchParams();
        const baseRef =
            typeof baseRefOrOptions === "string" ? baseRefOrOptions : baseRefOrOptions?.baseRef;
        const ignoreWhitespace =
            typeof baseRefOrOptions === "object" && baseRefOrOptions !== null
                ? baseRefOrOptions.ignoreWhitespace === true
                : false;
        if (baseRef !== undefined && baseRef.length > 0) {
            params.set("baseRef", baseRef);
        }
        if (ignoreWhitespace) {
            params.set("ignoreWhitespace", "1");
        }
        const qs = params.toString();
        const basePath = `/api/threads/${encodeURIComponent(threadId)}/diff`;
        const data = await this.fetchJson(qs.length > 0 ? `${basePath}?${qs}` : basePath);
        if (isRecord(data) && Array.isArray(data.files)) {
            return { files: data.files as DiffFileRecord[] };
        }
        if (Array.isArray(data)) {
            return { files: data as DiffFileRecord[] };
        }
        return { files: [] };
    }

    deriveTerminalUrl(threadId?: string): string {
        return deriveTerminalUrl(this.resolveBaseUrl(), threadId, this.resolveToken());
    }

    // ---- Internal Transport & Projection Wiring ----

    private resolveBaseUrl(): string {
        const dynamic = this.options.getBaseUrl?.();
        if (dynamic !== undefined && dynamic.trim().length > 0) {
            return stripTrailingSlash(dynamic.trim());
        }
        return this.baseUrl;
    }

    private resolveToken(): string | undefined {
        return this.options.getToken?.() ?? this.options.token;
    }

    private resolveWebSocketUrl(): string {
        const token = this.resolveToken();
        if (this.explicitWsUrl !== undefined) {
            return appendTokenToWsUrl(this.explicitWsUrl, token);
        }
        return deriveWebSocketUrl(this.resolveBaseUrl(), token);
    }

    private resolveRpcUrl(): string {
        const token = this.resolveToken();
        if (this.explicitRpcUrl !== undefined) {
            return appendTokenToWsUrl(this.explicitRpcUrl, token);
        }
        return deriveRpcUrl(this.resolveBaseUrl(), token);
    }

    private getShellCursor(): ReplayCursor | undefined {
        if (
            !this.state.shellHydrated ||
            this.state.needsResync ||
            this.state.eventLogId === undefined
        ) {
            return undefined;
        }
        return {
            eventLogId: this.state.eventLogId,
            seq: this.state.shellSeq,
        };
    }

    private getActiveThreadSubscription(): ActiveThreadSubscription | undefined {
        const threadId = this.state.activeThreadId;
        if (threadId === undefined) {
            return undefined;
        }
        const cached = this.state.threadDetails[threadId];
        if (
            cached === undefined ||
            this.state.needsResync ||
            this.state.eventLogId === undefined ||
            cached.eventLogId !== this.state.eventLogId
        ) {
            return { threadId };
        }
        return {
            threadId,
            cursor: {
                eventLogId: cached.eventLogId,
                seq: cached.seq,
            },
        };
    }

    private handleConnectionStateChange(nextState: ConnectionState, error?: string): void {
        if (nextState !== "connected") {
            this.resyncRequested = false;
        }
        this.updateState(applyConnectionState(this.state, nextState, error));
    }

    private handleHelloOk(message: Extract<WsServerMessage, { type: "hello_ok" }>): void {
        if (this.state.eventLogId !== undefined && message.eventLogId !== this.state.eventLogId) {
            // Event log rotated/reset while disconnected: mark needsResync BEFORE
            // ConnectionSupervisor sends subscribe_shell so it requests fresh snapshots.
            this.updateState(markNeedsResync(this.state));
        }
    }

    private handleServerMessage(message: WsServerMessage): void {
        switch (message.type) {
            case "shell_snapshot": {
                this.resyncRequested = false;
                this.updateState(applyShellSnapshot(this.state, message.snapshot));
                return;
            }
            case "thread_snapshot": {
                const next = applyThreadSnapshot(this.state, message.snapshot);
                this.touchThreadCacheOrder(message.snapshot.thread.id);
                this.enforceThreadCacheBound();
                this.updateState(next);
                this.maybeTriggerResync();
                return;
            }
            case "event_delta": {
                if (message.events.length === 0) {
                    return;
                }
                for (const envelope of message.events) {
                    if (envelope.event.type === "thread.deleted") {
                        this.cancelThreadCacheEviction(envelope.event.threadId);
                        const idx = this.threadCacheOrder.indexOf(envelope.event.threadId);
                        if (idx !== -1) {
                            this.threadCacheOrder.splice(idx, 1);
                        }
                    }
                }
                const next = applyEventEnvelopes(this.state, message.events);
                this.updateState(next);
                this.maybeTriggerResync();
                return;
            }
            default:
                return;
        }
    }

    private maybeTriggerResync(): void {
        if (!this.state.needsResync || this.resyncRequested) {
            return;
        }
        this.resync();
    }

    private async fetchJson(
        path: string,
        init?: { method?: string; body?: unknown },
    ): Promise<unknown> {
        const url = `${this.resolveBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
        const headers: Record<string, string> = {
            accept: "application/json",
            ...this.options.headers,
        };
        const token = this.resolveToken();
        const hasAuthorizationHeader = Object.keys(headers).some(
            (key) => key.toLowerCase() === "authorization",
        );
        if (token !== undefined && token.length > 0 && !hasAuthorizationHeader) {
            headers.authorization = `Bearer ${token}`;
        }

        const method = init?.method ?? "GET";
        let body: string | undefined;
        if (init?.body !== undefined) {
            const hasContentType = Object.keys(headers).some(
                (key) => key.toLowerCase() === "content-type",
            );
            if (!hasContentType) {
                headers["content-type"] = "application/json";
            }
            body = JSON.stringify(init.body);
        }

        const response = await this.fetchFn(url, {
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
        });
        if (!response.ok) {
            let responseBody: string | undefined;
            try {
                responseBody = await response.text();
            } catch {
                responseBody = undefined;
            }
            throw new HarnessHttpError(
                response.status,
                url,
                `HTTP ${response.status} ${response.statusText} for ${url}`,
                responseBody,
            );
        }
        return response.json();
    }

    private scheduleThreadCacheEviction(threadId: string): void {
        this.cancelThreadCacheEviction(threadId);
        if (this.threadCacheTtlMs <= 0) {
            this.evictThreadDetail(threadId);
            return;
        }
        const timer = setTimeout(() => {
            this.threadCacheEvictionTimers.delete(threadId);
            if (this.state.activeThreadId !== threadId) {
                this.evictThreadDetail(threadId);
            }
        }, this.threadCacheTtlMs);
        unrefTimer(timer);
        this.threadCacheEvictionTimers.set(threadId, timer);
    }

    private cancelThreadCacheEviction(threadId: string): void {
        const timer = this.threadCacheEvictionTimers.get(threadId);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.threadCacheEvictionTimers.delete(threadId);
        }
    }

    private clearAllThreadCacheTimers(): void {
        for (const timer of this.threadCacheEvictionTimers.values()) {
            clearTimeout(timer);
        }
        this.threadCacheEvictionTimers.clear();
    }

    private touchThreadCacheOrder(threadId: string): void {
        const existingIndex = this.threadCacheOrder.indexOf(threadId);
        if (existingIndex !== -1) {
            this.threadCacheOrder.splice(existingIndex, 1);
        }
        this.threadCacheOrder.push(threadId);
    }

    private enforceThreadCacheBound(): void {
        while (this.threadCacheOrder.length > this.maxCachedThreads) {
            const candidate = this.threadCacheOrder.find((id) => id !== this.state.activeThreadId);
            if (candidate === undefined) {
                break;
            }
            this.evictThreadDetail(candidate);
        }
    }

    private evictThreadDetail(threadId: string): void {
        this.cancelThreadCacheEviction(threadId);
        const index = this.threadCacheOrder.indexOf(threadId);
        if (index !== -1) {
            this.threadCacheOrder.splice(index, 1);
        }
        this.updateState(removeThreadDetail(this.state, threadId));
    }

    private updateState(nextState: HarnessClientState): void {
        if (nextState === this.state) {
            return;
        }
        this.state = nextState;
        for (const listener of this.listeners) {
            listener(this.state);
        }
    }
}
