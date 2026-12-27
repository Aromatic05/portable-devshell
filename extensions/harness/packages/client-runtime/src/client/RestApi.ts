import type * as C from "@portable-devshell/harness-contracts";

import { compactObj, isRecord } from "../transport/Transport.js";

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
    scope?: C.MemoryScope;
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
    | { name: string; mimeType: string; dataBase64: string }
    | { file: Blob; name?: string; mimeType?: string };
export interface TerminalExecResponse {
    stdout: string;
    stderr: string;
    exitCode: number;
}

export const stripTrailingSlash = (url: string): string => url.replace(/\/+$/u, "");

export function appendTokenToWsUrl(wsUrl: string, token?: string): string {
    if (!token) return wsUrl;
    const parsed = new URL(wsUrl);
    if (!parsed.searchParams.has("token")) parsed.searchParams.set("token", token);
    return parsed.toString();
}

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

export function buildQueryPath(
    basePath: string,
    entries: Record<string, string | number | boolean | undefined>,
): string {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(entries))
        if (v !== undefined && v !== "") params.set(k, String(v));
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
}

export const unwrapList = <T>(data: unknown, key: string): T[] =>
    Array.isArray(data)
        ? (data as T[])
        : isRecord(data) && Array.isArray(data[key])
          ? (data[key] as T[])
          : [];

function createDefaultFetch(): FetchLike {
    const fn = globalThis.fetch;
    if (typeof fn !== "function")
        throw new Error("Global fetch is not available in this runtime; provide options.fetch.");
    return (input, init) => fn(input, init);
}

export interface RestClientConfig {
    baseUrl: string;
    getBaseUrl?: () => string;
    token?: string;
    getToken?: () => string | undefined;
    headers?: Record<string, string>;
    fetch?: FetchLike;
}

export class HarnessRestClient {
    protected readonly baseUrl: string;
    private readonly fetchFn: FetchLike;
    private readonly restConfig: RestClientConfig;

    constructor(config: RestClientConfig) {
        this.restConfig = config;
        this.baseUrl = stripTrailingSlash(config.baseUrl);
        this.fetchFn = config.fetch ?? createDefaultFetch();
    }

    protected resolveBaseUrl = (): string => {
        const dynamic = this.restConfig.getBaseUrl?.()?.trim();
        return dynamic ? stripTrailingSlash(dynamic) : this.baseUrl;
    };
    protected resolveToken = () => this.restConfig.getToken?.() ?? this.restConfig.token;
    protected threadPath = (threadId: string, suffix = "") =>
        `/api/threads/${encodeURIComponent(threadId)}${suffix}`;
    private getJson = <T>(
        path: string,
        query?: Record<string, string | number | boolean | undefined>,
    ) => this.fetchJson(query ? buildQueryPath(path, query) : path) as Promise<T>;
    private getList = async <T>(
        path: string,
        key: string,
        query?: Record<string, string | number | boolean | undefined>,
    ) => unwrapList<T>(await this.getJson(path, query), key);
    private postThread = <T>(threadId: string, suffix: string, body?: unknown) =>
        this.fetchJson(this.threadPath(threadId, suffix), { method: "POST", body }) as Promise<T>;
    private postVcs = <T = C.VcsMutationResult>(
        threadId: string,
        op: string,
        body: Record<string, unknown> = {},
    ) => this.postThread<T>(threadId, `/vcs/${op}`, body);

    getHealth = () => this.getJson<HarnessHealthResponse>("/api/health");
    getThreadDetail = (id: string) => this.getJson<C.ThreadDetailSnapshot>(this.threadPath(id));
    getThreadItem = async (threadId: string, itemId: string): Promise<C.StepItem> => {
        const data = await this.fetchJson(
            this.threadPath(threadId, `/items/${encodeURIComponent(itemId)}`),
        );
        return (isRecord(data) && "item" in data ? data.item : data) as C.StepItem;
    };
    getPromptPreview = (driverId: string, projectId?: string) =>
        this.getJson<C.PromptPreviewResponse>("/api/prompts/preview", { driverId, projectId });
    listMemories = (q?: ListMemoriesQuery) =>
        this.getList<C.MemoryRecord>("/api/memories", "memories", {
            scope: q?.scope,
            projectId: q?.projectId,
            threadId: q?.threadId,
            q: q?.query,
            limit: q?.limit,
        });
    searchThreads = (q: SearchThreadsQuery) =>
        this.getList<C.ThreadSearchHit>("/api/threads/search", "threads", {
            q: q.query,
            projectId: q.projectId,
            sid: q.sid,
            limit: q.limit,
        });
    listWorkspaceFiles = async (
        id: string,
        q?: string,
        limit?: number,
        o?: { includeDirs?: boolean },
    ): Promise<WorkspaceFileListResponse> => ({
        files: await this.getList<string>(this.threadPath(id, "/files"), "files", {
            q,
            limit,
            includeDirs: o?.includeDirs === true ? "true" : undefined,
        }),
    });
    readWorkspaceFile = (id: string, path: string) =>
        this.getJson<WorkspaceFileContentResponse>(this.threadPath(id, "/file"), { path });
    exportThreadTranscript = (id: string, format: "jsonl" | "md" = "jsonl") =>
        this.postThread<ThreadTranscriptExportResponse>(id, "/transcript-export", { format });

    async uploadAttachment(input: UploadAttachmentInput): Promise<C.AttachmentRecord> {
        let data: unknown;
        if ("file" in input) {
            const fileName =
                "name" in input.file && typeof (input.file as { name?: unknown }).name === "string"
                    ? (input.file as { name: string }).name.trim()
                    : "";
            const name = input.name?.trim() || fileName || "attachment";
            const mimeType =
                input.mimeType?.trim() || input.file.type?.trim() || "application/octet-stream";
            data = await this.fetchJson(buildQueryPath("/api/attachments", { name, mimeType }), {
                method: "POST",
                rawBody: input.file,
                contentType: "application/octet-stream",
            });
        } else data = await this.fetchJson("/api/attachments", { method: "POST", body: input });
        return (
            isRecord(data) && "attachment" in data ? data.attachment : data
        ) as C.AttachmentRecord;
    }

    runTerminalCommand = (id: string, command: string) =>
        this.postThread<TerminalExecResponse>(id, "/exec", { command });
    browseDirectory = (i: BrowseDirectoryQuery = {}) =>
        this.getJson<C.DirectoryBrowseResponse>("/api/fs/dirs", { ...i });
    getVcsStatus = (id: string) => this.getJson<C.VcsStatusResponse>(this.threadPath(id, "/vcs"));
    stageThreadChanges = (id: string, paths?: readonly string[]) =>
        this.postVcs(id, "stage", compactObj({ paths }));
    unstageThreadChanges = (id: string, paths?: readonly string[]) =>
        this.postVcs(id, "unstage", compactObj({ paths }));
    discardThreadChanges = (id: string, paths: readonly string[]) =>
        this.postVcs(id, "discard", { paths });
    commitThreadChanges = (id: string, message: string, stageAll?: boolean) =>
        this.postVcs(id, "commit", { message, ...compactObj({ stageAll }) });
    pushThreadChanges = (id: string) => this.postVcs(id, "push");
    createPullRequest = (
        id: string,
        input?: { title?: string; body?: string; base?: string; draft?: boolean },
    ) => this.postVcs(id, "pr", compactObj(input ?? {}));
    generateCommitMessage = (id: string) => this.postVcs<{ message: string }>(id, "commit-message");
    getThreadPorts = (id: string) =>
        this.getList<C.ListeningPortEntry>(this.threadPath(id, "/ports"), "ports");
    getThreadActivity = (id: string) =>
        this.getJson<C.ThreadActivitySnapshot>(this.threadPath(id, "/activity"));
    getThreadDiff = async (
        id: string,
        o?: string | C.ThreadDiffQueryOptions,
    ): Promise<{ files: C.DiffFileRecord[] }> => ({
        files: await this.getList<C.DiffFileRecord>(this.threadPath(id, "/diff"), "files", {
            baseRef: typeof o === "string" ? o : o?.baseRef,
            ignoreWhitespace:
                typeof o === "object" && o?.ignoreWhitespace === true ? "1" : undefined,
        }),
    });
    deriveTerminalUrl = (threadId?: string) =>
        deriveTerminalUrl(this.resolveBaseUrl(), threadId, this.resolveToken());

    protected async fetchJson(
        path: string,
        init?: { method?: string; body?: unknown; rawBody?: Blob; contentType?: string },
    ): Promise<unknown> {
        const url = `${this.resolveBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
        const headers: Record<string, string> = {
            accept: "application/json",
            ...this.restConfig.headers,
        };
        const hasHdr = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name);
        const token = this.resolveToken();
        if (token && !hasHdr("authorization")) headers.authorization = `Bearer ${token}`;
        let body: string | Blob | undefined;
        if (init?.rawBody !== undefined) {
            for (const k of Object.keys(headers))
                if (k.toLowerCase() === "content-type") delete headers[k];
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
}
