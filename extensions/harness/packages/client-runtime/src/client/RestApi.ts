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
    private postThread = <T>(threadId: string, suffix: string, body?: unknown) =>
        this.fetchJson(this.threadPath(threadId, suffix), { method: "POST", body }) as Promise<T>;

    getHealth = () => this.fetchJson("/api/health") as Promise<HarnessHealthResponse>;
    getThreadDetail = (threadId: string) =>
        this.fetchJson(this.threadPath(threadId)) as Promise<C.ThreadDetailSnapshot>;
    getPromptPreview = (driverId: string, projectId?: string) =>
        this.fetchJson(
            buildQueryPath("/api/prompts/preview", { driverId, projectId }),
        ) as Promise<C.PromptPreviewResponse>;
    listMemories = async (q?: ListMemoriesQuery) =>
        unwrapList<C.MemoryRecord>(
            await this.fetchJson(
                buildQueryPath("/api/memories", {
                    scope: q?.scope,
                    projectId: q?.projectId,
                    threadId: q?.threadId,
                    q: q?.query,
                    limit: q?.limit,
                }),
            ),
            "memories",
        );
    searchThreads = async (q: SearchThreadsQuery) =>
        unwrapList<C.ThreadSearchHit>(
            await this.fetchJson(
                buildQueryPath("/api/threads/search", {
                    q: q.query,
                    projectId: q.projectId,
                    sid: q.sid,
                    limit: q.limit,
                }),
            ),
            "threads",
        );
    listWorkspaceFiles = async (
        threadId: string,
        query?: string,
        limit?: number,
        opts?: { includeDirs?: boolean },
    ): Promise<WorkspaceFileListResponse> => ({
        files: unwrapList<string>(
            await this.fetchJson(
                buildQueryPath(this.threadPath(threadId, "/files"), {
                    q: query,
                    limit,
                    includeDirs: opts?.includeDirs === true ? "true" : undefined,
                }),
            ),
            "files",
        ),
    });
    readWorkspaceFile = (threadId: string, path: string) =>
        this.fetchJson(
            buildQueryPath(this.threadPath(threadId, "/file"), { path }),
        ) as Promise<WorkspaceFileContentResponse>;
    exportThreadTranscript = (threadId: string, format: "jsonl" | "md" = "jsonl") =>
        this.postThread<ThreadTranscriptExportResponse>(threadId, "/transcript-export", { format });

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

    runTerminalCommand = (threadId: string, command: string) =>
        this.postThread<TerminalExecResponse>(threadId, "/exec", { command });
    browseDirectory = (i: BrowseDirectoryQuery = {}) =>
        this.fetchJson(
            buildQueryPath("/api/fs/dirs", {
                instance: i.instance,
                path: i.path,
                includeHidden: i.includeHidden,
            }),
        ) as Promise<C.DirectoryBrowseResponse>;
    getVcsStatus = (threadId: string) =>
        this.fetchJson(this.threadPath(threadId, "/vcs")) as Promise<C.VcsStatusResponse>;
    stageThreadChanges = (threadId: string, paths?: readonly string[]) =>
        this.postThread<C.VcsMutationResult>(threadId, "/vcs/stage", compactObj({ paths }));
    unstageThreadChanges = (threadId: string, paths?: readonly string[]) =>
        this.postThread<C.VcsMutationResult>(threadId, "/vcs/unstage", compactObj({ paths }));
    discardThreadChanges = (threadId: string, paths: readonly string[]) =>
        this.postThread<C.VcsMutationResult>(threadId, "/vcs/discard", { paths });
    commitThreadChanges = (threadId: string, message: string, stageAll?: boolean) =>
        this.postThread<C.VcsMutationResult>(threadId, "/vcs/commit", {
            message,
            ...compactObj({ stageAll }),
        });
    pushThreadChanges = (threadId: string) =>
        this.postThread<C.VcsMutationResult>(threadId, "/vcs/push", {});
    createPullRequest = (
        threadId: string,
        input?: { title?: string; body?: string; base?: string; draft?: boolean },
    ) => this.postThread<C.VcsMutationResult>(threadId, "/vcs/pr", compactObj(input ?? {}));
    generateCommitMessage = (threadId: string) =>
        this.postThread<{ message: string }>(threadId, "/vcs/commit-message", {});
    getThreadPorts = async (threadId: string) =>
        unwrapList<C.ListeningPortEntry>(
            await this.fetchJson(this.threadPath(threadId, "/ports")),
            "ports",
        );
    getThreadActivity = (threadId: string) =>
        this.fetchJson(this.threadPath(threadId, "/activity")) as Promise<C.ThreadActivitySnapshot>;
    getThreadDiff = async (
        threadId: string,
        opts?: string | C.ThreadDiffQueryOptions,
    ): Promise<{ files: C.DiffFileRecord[] }> => ({
        files: unwrapList<C.DiffFileRecord>(
            await this.fetchJson(
                buildQueryPath(this.threadPath(threadId, "/diff"), {
                    baseRef: typeof opts === "string" ? opts : opts?.baseRef,
                    ignoreWhitespace:
                        typeof opts === "object" && opts?.ignoreWhitespace === true
                            ? "1"
                            : undefined,
                }),
            ),
            "files",
        ),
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
