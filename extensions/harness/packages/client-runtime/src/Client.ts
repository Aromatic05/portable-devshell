import type {
    ApprovalDecision,
    AttachmentRecord,
    DiffFileRecord,
    DirectoryBrowseResponse,
    HarnessCommand,
    JsonValue,
    ListeningPortEntry,
    MemoryRecord,
    MemoryScope,
    PromptPreviewResponse,
    ReplayCursor,
    StepItem,
    ThreadActivitySnapshot,
    ThreadDetailSnapshot,
    ThreadDiffQueryOptions,
    ThreadSearchHit,
    VcsMutationResult,
    VcsStatusResponse,
    WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { DevShellTransport, type RpcWebSocketFactory } from "./DevShellTransport.js";
import {
    applyConnectionState,
    applyEventEnvelopes,
    applyMemoriesSnapshot,
    applyShellSnapshot,
    applyThreadSnapshot,
    createInitialHarnessClientState,
    markNeedsResync,
    prependOlderThreadItems,
    removeThreadDetail,
    setActiveThread,
    type HarnessClientState,
} from "./Projection.js";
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
} from "./Transport.js";

export type HarnessTransportMode = "devshell-rpc" | "ws";
export const DEFAULT_THREAD_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_CACHED_THREADS = 24;

export type StateListener = (state: HarnessClientState) => void;

export type FetchLike = (
    input: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    json(): Promise<unknown>;
    text(): Promise<string>;
}>;

export class HarnessHttpError extends Error {
    constructor(
        readonly status: number,
        readonly url: string,
        message: string,
        readonly body?: string,
    ) {
        super(message);
        this.name = "HarnessHttpError";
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

export interface ThreadTranscriptExportResponse {
    path: string;
    format: "jsonl" | "md";
    turnCount: number;
    itemCount: number;
    bytes: number;
}

export type UploadAttachmentInput =
    | {
          name: string;
          mimeType: string;
          dataBase64: string;
      }
    | {
          file: Blob;
          name?: string;
          mimeType?: string;
      };

export interface TerminalExecResponse {
    stdout: string;
    stderr: string;
    exitCode: number;
}

export interface HarnessClientOptions extends Pick<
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
    baseUrl: string;
    getBaseUrl?: () => string;
    wsUrl?: string;
    rpcUrl?: string;
    transportMode?: HarnessTransportMode;
    token?: string;
    getToken?: () => string | undefined;
    headers?: Record<string, string>;
    webSocketFactory?: WebSocketFactory;
    rpcWebSocketFactory?: RpcWebSocketFactory;
    fetch?: FetchLike;
    threadCacheTtlMs?: number;
    maxCachedThreads?: number;
}

type CommandPayload<T extends HarnessCommand["type"]> = Omit<
    Extract<HarnessCommand, { type: T }>,
    "type"
>;

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/u, "");

function deriveEndpointWsUrl(baseUrl: string, suffix: string, token?: string): string {
    const parsed = new URL(stripTrailingSlash(baseUrl));
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
    parsed.pathname = `${parsed.pathname.replace(/\/+$/u, "")}${suffix}`;
    return appendTokenToWsUrl(parsed.toString(), token);
}

export const deriveWebSocketUrl = (baseUrl: string, token?: string): string =>
    deriveEndpointWsUrl(baseUrl, "/ws", token);

export const deriveRpcUrl = (baseUrl: string, token?: string): string =>
    deriveEndpointWsUrl(baseUrl, "/rpc", token);

export function deriveTerminalUrl(baseUrl: string, threadId?: string, token?: string): string {
    const parsed = new URL(deriveEndpointWsUrl(baseUrl, "/terminal", token));
    if (threadId) parsed.searchParams.set("threadId", threadId);
    return parsed.toString();
}

function appendTokenToWsUrl(wsUrl: string, token?: string): string {
    if (!token) return wsUrl;
    const parsed = new URL(wsUrl);
    if (!parsed.searchParams.has("token")) parsed.searchParams.set("token", token);
    return parsed.toString();
}

function buildQueryPath(
    basePath: string,
    entries: Record<string, string | number | boolean | undefined>,
): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(entries)) {
        if (v !== undefined && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
}

function unwrapList<T>(data: unknown, key: string): T[] {
    if (Array.isArray(data)) return data as T[];
    if (isRecord(data) && Array.isArray(data[key])) return data[key] as T[];
    return [];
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
    private readonly options: HarnessClientOptions;
    private readonly fetchFn: FetchLike;
    private readonly threadCacheTtlMs: number;
    private readonly maxCachedThreads: number;
    private readonly supervisor: HarnessTransportLike;

    private state: HarnessClientState = createInitialHarnessClientState();
    private readonly listeners = new Set<StateListener>();
    private readonly threadCacheEvictionTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly threadCacheOrder: string[] = [];
    private resyncRequested = false;
    private refreshMemoriesSeq = 0;

    constructor(options: HarnessClientOptions) {
        this.options = options;
        this.baseUrl = stripTrailingSlash(options.baseUrl);
        this.fetchFn = options.fetch ?? createDefaultFetch();
        this.threadCacheTtlMs = options.threadCacheTtlMs ?? DEFAULT_THREAD_CACHE_TTL_MS;
        this.maxCachedThreads = options.maxCachedThreads ?? DEFAULT_MAX_CACHED_THREADS;

        const sharedTransportOptions = {
            ...options,
            getShellCursor: () => this.getShellCursor(),
            getActiveThreadSubscription: () => this.getActiveThreadSubscription(),
            onStateChange: (nextState: ConnectionState, error?: string) =>
                this.handleConnectionStateChange(nextState, error),
            onHelloOk: (message: Extract<WsServerMessage, { type: "hello_ok" }>) =>
                this.handleHelloOk(message),
            onMessage: (message: WsServerMessage) => this.handleServerMessage(message),
        };

        this.supervisor =
            (options.transportMode ?? "ws") === "devshell-rpc"
                ? new DevShellTransport({
                      ...sharedTransportOptions,
                      url: () => this.resolveEndpointUrl(this.options.rpcUrl, deriveRpcUrl),
                      webSocketFactory: options.rpcWebSocketFactory,
                  })
                : new ConnectionSupervisor({
                      ...sharedTransportOptions,
                      url: () => this.resolveEndpointUrl(this.options.wsUrl, deriveWebSocketUrl),
                      webSocketFactory: options.webSocketFactory,
                  });
    }

    readonly getSnapshot = (): HarnessClientState => this.state;

    readonly subscribe = (listener: StateListener): (() => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    connect = (): void => this.supervisor.connect();
    probeConnection = (): Promise<boolean> => this.supervisor.probe();
    sendCommand = (command: HarnessCommand, options?: SendCommandOptions): Promise<JsonValue> =>
        this.supervisor.sendCommand(command, options);

    disconnect(): void {
        this.clearAllThreadCacheTimers();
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
            this.cancelThreadCacheEviction(threadId);
            this.touchThreadCacheOrder(threadId);
        }
        this.updateState(setActiveThread(this.state, threadId));
        if (threadId !== undefined && this.state.connectionState === "connected") {
            const sub = this.getActiveThreadSubscription();
            if (sub?.threadId === threadId)
                this.supervisor.subscribeThread(sub.threadId, sub.cursor);
        }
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

    switchBranch(
        threadId: string,
        branch: string,
        options?: SwitchBranchOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            {
                type: "vcs.switch_branch",
                threadId,
                branch,
                ...compactObj({ create: options?.create, baseRef: options?.baseRef }),
            },
            options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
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

    answerQuestion(
        questionId: string,
        response: { selectedOptionIds?: readonly string[]; answer?: string; cancelled?: boolean },
        options?: SendCommandOptions,
    ): Promise<JsonValue> {
        return this.sendCommand(
            { type: "question.answer", questionId, ...compactObj(response) },
            options,
        );
    }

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

    // ---- HTTP Helpers ----

    private threadPath = (threadId: string, suffix = ""): string =>
        `/api/threads/${encodeURIComponent(threadId)}${suffix}`;

    private postThread = <T>(threadId: string, suffix: string, body?: unknown): Promise<T> =>
        this.fetchJson(this.threadPath(threadId, suffix), { method: "POST", body }) as Promise<T>;

    getHealth = (): Promise<HarnessHealthResponse> =>
        this.fetchJson("/api/health") as Promise<HarnessHealthResponse>;

    getThreadDetail = (threadId: string): Promise<ThreadDetailSnapshot> =>
        this.fetchJson(this.threadPath(threadId)) as Promise<ThreadDetailSnapshot>;

    getPromptPreview = (driverId: string, projectId?: string): Promise<PromptPreviewResponse> =>
        this.fetchJson(
            buildQueryPath("/api/prompts/preview", { driverId, projectId }),
        ) as Promise<PromptPreviewResponse>;

    hydrateMemories(memories: readonly MemoryRecord[]): void {
        this.updateState(applyMemoriesSnapshot(this.state, memories));
    }

    async refreshMemories(query?: ListMemoriesQuery): Promise<MemoryRecord[]> {
        const seq = ++this.refreshMemoriesSeq;
        const memories = await this.listMemories(query);
        if (seq === this.refreshMemoriesSeq) this.hydrateMemories(memories);
        return memories;
    }

    async listMemories(query?: ListMemoriesQuery): Promise<MemoryRecord[]> {
        return unwrapList<MemoryRecord>(
            await this.fetchJson(
                buildQueryPath("/api/memories", {
                    scope: query?.scope,
                    projectId: query?.projectId,
                    threadId: query?.threadId,
                    q: query?.query,
                    limit: query?.limit,
                }),
            ),
            "memories",
        );
    }

    async searchThreads(query: SearchThreadsQuery): Promise<ThreadSearchHit[]> {
        return unwrapList<ThreadSearchHit>(
            await this.fetchJson(
                buildQueryPath("/api/threads/search", {
                    q: query.query,
                    projectId: query.projectId,
                    sid: query.sid,
                    limit: query.limit,
                }),
            ),
            "threads",
        );
    }

    async listWorkspaceFiles(
        threadId: string,
        query?: string,
        limit?: number,
        options?: { includeDirs?: boolean },
    ): Promise<WorkspaceFileListResponse> {
        const data = await this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/files"), {
                q: query,
                limit,
                includeDirs: options?.includeDirs === true ? "true" : undefined,
            }),
        );
        return { files: unwrapList<string>(data, "files") };
    }

    readWorkspaceFile = (threadId: string, path: string): Promise<WorkspaceFileContentResponse> =>
        this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/file"), { path }),
        ) as Promise<WorkspaceFileContentResponse>;

    exportThreadTranscript = (
        threadId: string,
        format: "jsonl" | "md" = "jsonl",
    ): Promise<ThreadTranscriptExportResponse> =>
        this.postThread(threadId, "/transcript-export", { format });

    async uploadAttachment(input: UploadAttachmentInput): Promise<AttachmentRecord> {
        let data: unknown;
        if ("file" in input) {
            const rawName =
                input.name?.trim() ||
                ("name" in input.file && typeof (input.file as { name?: unknown }).name === "string"
                    ? (input.file as { name: string }).name.trim() || "attachment"
                    : "attachment");
            const mimeType =
                input.mimeType?.trim() || input.file.type?.trim() || "application/octet-stream";
            data = await this.fetchJson(
                buildQueryPath("/api/attachments", { name: rawName, mimeType }),
                { method: "POST", rawBody: input.file, contentType: "application/octet-stream" },
            );
        } else {
            data = await this.fetchJson("/api/attachments", { method: "POST", body: input });
        }
        return (
            isRecord(data) && "attachment" in data ? data.attachment : data
        ) as AttachmentRecord;
    }

    runTerminalCommand = (threadId: string, command: string): Promise<TerminalExecResponse> =>
        this.postThread(threadId, "/exec", { command });

    browseDirectory = (input: BrowseDirectoryQuery = {}): Promise<DirectoryBrowseResponse> =>
        this.fetchJson(
            buildQueryPath("/api/fs/dirs", {
                instance: input.instance,
                path: input.path,
                includeHidden: input.includeHidden,
            }),
        ) as Promise<DirectoryBrowseResponse>;

    getVcsStatus = (threadId: string): Promise<VcsStatusResponse> =>
        this.fetchJson(this.threadPath(threadId, "/vcs")) as Promise<VcsStatusResponse>;

    stageThreadChanges = (
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> => this.postThread(threadId, "/vcs/stage", compactObj({ paths }));

    unstageThreadChanges = (
        threadId: string,
        paths?: readonly string[],
    ): Promise<VcsMutationResult> =>
        this.postThread(threadId, "/vcs/unstage", compactObj({ paths }));

    discardThreadChanges = (
        threadId: string,
        paths: readonly string[],
    ): Promise<VcsMutationResult> => this.postThread(threadId, "/vcs/discard", { paths });

    commitThreadChanges = (
        threadId: string,
        message: string,
        stageAll?: boolean,
    ): Promise<VcsMutationResult> =>
        this.postThread(threadId, "/vcs/commit", { message, ...compactObj({ stageAll }) });

    pushThreadChanges = (threadId: string): Promise<VcsMutationResult> =>
        this.postThread(threadId, "/vcs/push", {});
    createPullRequest = (
        threadId: string,
        input?: { title?: string; body?: string; base?: string; draft?: boolean },
    ): Promise<VcsMutationResult> => this.postThread(threadId, "/vcs/pr", compactObj(input ?? {}));
    generateCommitMessage = (threadId: string): Promise<{ message: string }> =>
        this.postThread(threadId, "/vcs/commit-message", {});

    async loadOlderItems(
        threadId: string,
        beforeSeq: number,
        limit = 80,
    ): Promise<{ items: StepItem[]; hasMore: boolean; oldestSeq?: number }> {
        const data = (await this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/items"), { beforeSeq, limit }),
        )) as {
            items?: StepItem[];
            hasMore?: boolean;
            oldestSeq?: number;
        };
        const [items, hasMore] = [
            Array.isArray(data.items) ? data.items : [],
            Boolean(data.hasMore),
        ];
        if (items.length || !hasMore)
            this.updateState(
                prependOlderThreadItems(this.state, threadId, items, hasMore, data.oldestSeq),
            );
        return { items, hasMore, ...compactObj({ oldestSeq: data.oldestSeq }) };
    }

    getThreadPorts = async (threadId: string): Promise<ListeningPortEntry[]> =>
        unwrapList<ListeningPortEntry>(
            await this.fetchJson(this.threadPath(threadId, "/ports")),
            "ports",
        );

    getThreadActivity = (threadId: string): Promise<ThreadActivitySnapshot> =>
        this.fetchJson(this.threadPath(threadId, "/activity")) as Promise<ThreadActivitySnapshot>;

    async getThreadDiff(
        threadId: string,
        baseRefOrOptions?: string | ThreadDiffQueryOptions,
    ): Promise<{ files: DiffFileRecord[] }> {
        const baseRef =
            typeof baseRefOrOptions === "string" ? baseRefOrOptions : baseRefOrOptions?.baseRef;
        const ignoreWhitespace =
            typeof baseRefOrOptions === "object" && baseRefOrOptions?.ignoreWhitespace === true
                ? "1"
                : undefined;
        const data = await this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/diff"), { baseRef, ignoreWhitespace }),
        );
        return { files: unwrapList<DiffFileRecord>(data, "files") };
    }

    deriveTerminalUrl = (threadId?: string): string =>
        deriveTerminalUrl(this.resolveBaseUrl(), threadId, this.resolveToken());

    // ---- Internal Wiring ----

    private resolveBaseUrl = (): string => {
        const dynamic = this.options.getBaseUrl?.()?.trim();
        return dynamic ? stripTrailingSlash(dynamic) : this.baseUrl;
    };

    private resolveToken = (): string | undefined =>
        this.options.getToken?.() ?? this.options.token;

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
        if (!this.state.shellHydrated || this.state.needsResync || !this.state.eventLogId)
            return undefined;
        return { eventLogId: this.state.eventLogId, seq: this.state.shellSeq };
    }

    private getActiveThreadSubscription(): ActiveThreadSubscription | undefined {
        const threadId = this.state.activeThreadId;
        if (threadId === undefined) return undefined;
        const cached = this.state.threadDetails[threadId];
        if (
            !cached ||
            this.state.needsResync ||
            !this.state.eventLogId ||
            cached.eventLogId !== this.state.eventLogId
        ) {
            return { threadId };
        }
        return { threadId, cursor: { eventLogId: cached.eventLogId, seq: cached.seq } };
    }

    private handleConnectionStateChange(nextState: ConnectionState, error?: string): void {
        if (nextState !== "connected") this.resyncRequested = false;
        this.updateState(applyConnectionState(this.state, nextState, error));
    }

    private handleHelloOk(message: Extract<WsServerMessage, { type: "hello_ok" }>): void {
        if (this.state.eventLogId !== undefined && message.eventLogId !== this.state.eventLogId)
            this.updateState(markNeedsResync(this.state));
    }

    private handleServerMessage(message: WsServerMessage): void {
        if (message.type === "shell_snapshot") {
            this.resyncRequested = false;
            this.updateState(applyShellSnapshot(this.state, message.snapshot));
        } else if (message.type === "thread_snapshot") {
            const next = applyThreadSnapshot(this.state, message.snapshot);
            this.touchThreadCacheOrder(message.snapshot.thread.id);
            this.enforceThreadCacheBound();
            this.updateState(next);
            this.maybeTriggerResync();
        } else if (message.type === "event_delta" && message.events.length > 0) {
            for (const envelope of message.events) {
                if (envelope.event.type === "thread.deleted") {
                    this.cancelThreadCacheEviction(envelope.event.threadId);
                    this.removeThreadCacheOrder(envelope.event.threadId);
                }
            }
            this.updateState(applyEventEnvelopes(this.state, message.events));
            this.maybeTriggerResync();
        }
    }

    private maybeTriggerResync(): void {
        if (this.state.needsResync && !this.resyncRequested) this.resync();
    }

    private async fetchJson(
        path: string,
        init?: { method?: string; body?: unknown; rawBody?: Blob; contentType?: string },
    ): Promise<unknown> {
        const url = `${this.resolveBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
        const headers: Record<string, string> = {
            accept: "application/json",
            ...this.options.headers,
        };
        const hasHdr = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
        const token = this.resolveToken();
        if (token && !hasHdr("authorization")) headers.authorization = `Bearer ${token}`;
        let body: string | Blob | undefined;
        if (init?.rawBody !== undefined) {
            for (const k of Object.keys(headers)) {
                if (k.toLowerCase() === "content-type") delete headers[k];
            }
            headers["content-type"] = init.contentType || "application/octet-stream";
            body = init.rawBody;
        } else if (init?.body !== undefined) {
            if (!hasHdr("content-type")) headers["content-type"] = "application/json";
            body = JSON.stringify(init.body);
        }
        const fetchRaw = this.fetchFn as (
            input: string,
            init?: { method?: string; headers?: Record<string, string>; body?: string | Blob },
        ) => ReturnType<FetchLike>;
        const response = await fetchRaw(url, {
            method: init?.method ?? "GET",
            headers,
            ...compactObj({ body }),
        });
        if (!response.ok) {
            const responseBody = await response.text().catch(() => undefined);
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
            if (this.state.activeThreadId !== threadId) this.evictThreadDetail(threadId);
        }, this.threadCacheTtlMs);
        if (isRecord(timer) && typeof timer.unref === "function") (timer.unref as () => void)();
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
        for (const timer of this.threadCacheEvictionTimers.values()) clearTimeout(timer);
        this.threadCacheEvictionTimers.clear();
    }

    private removeThreadCacheOrder(threadId: string): void {
        const idx = this.threadCacheOrder.indexOf(threadId);
        if (idx !== -1) this.threadCacheOrder.splice(idx, 1);
    }

    private touchThreadCacheOrder(threadId: string): void {
        this.removeThreadCacheOrder(threadId);
        this.threadCacheOrder.push(threadId);
    }

    private enforceThreadCacheBound(): void {
        while (this.threadCacheOrder.length > this.maxCachedThreads) {
            const candidate = this.threadCacheOrder.find((id) => id !== this.state.activeThreadId);
            if (candidate === undefined) break;
            this.evictThreadDetail(candidate);
        }
    }

    private evictThreadDetail(threadId: string): void {
        this.cancelThreadCacheEviction(threadId);
        this.removeThreadCacheOrder(threadId);
        this.updateState(removeThreadDetail(this.state, threadId));
    }

    private updateState(nextState: HarnessClientState): void {
        if (nextState === this.state) return;
        this.state = nextState;
        for (const listener of this.listeners) listener(this.state);
    }
}
