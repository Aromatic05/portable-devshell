import {
    normalizeBasePath,
    resolveAuthenticatedWsUrl,
    resolveHttpUrl,
} from "@portable-devshell/harness-client-runtime";

export interface EndpointConfig {
    readonly baseUrl: string;
    readonly basePath: string;
    readonly token?: string;
}

/**
 * Detects baseUrl, proxy basePath (e.g. `/web/extensions/harness`), and optional `?token=` from window.location.
 */
export function detectEndpointConfig(): EndpointConfig {
    if (typeof window === "undefined") {
        return { baseUrl: "http://127.0.0.1:4190", basePath: "" };
    }
    const { origin, pathname, search } = window.location;
    // Strip trailing filename like /index.html
    const dir = pathname.replace(/\/[^/]*\.[^/]+$/u, "");
    // Support proxied mount prefixes like /web/extensions/harness
    const extMatch = dir.match(/^(\/.*?\/extensions\/harness)(?:\/|$)/u);
    const basePath = extMatch ? normalizeBasePath(extMatch[1]) : normalizeBasePath(dir);
    const token = new URLSearchParams(search).get("token")?.trim() || undefined;
    return { baseUrl: origin, basePath, ...(token ? { token } : {}) };
}

export function appendTokenToUrl(url: string, token?: string): string {
    if (!token) return url;
    try {
        const parsed = new URL(
            url,
            typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1",
        );
        if (!parsed.searchParams.has("token")) parsed.searchParams.set("token", token);
        return parsed.toString();
    } catch {
        return url;
    }
}

export function buildAttachmentUrl(
    endpoint: EndpointConfig,
    attachmentId: string,
    explicitUrl?: string,
): string {
    if (explicitUrl && /^https?:\/\//u.test(explicitUrl)) return explicitUrl;
    const path = explicitUrl?.startsWith("/")
        ? explicitUrl
        : `/api/attachments/${encodeURIComponent(attachmentId)}`;
    return appendTokenToUrl(
        resolveHttpUrl(endpoint.baseUrl, path, endpoint.basePath),
        endpoint.token,
    );
}

export interface TerminalWsParams {
    readonly sessionId: string;
    readonly instance?: string;
    readonly workspace?: string;
    readonly terminalId?: string;
    readonly generation?: number;
    readonly fromSeq?: number;
}

const resolveEndpointWsUrl = (
    endpoint: EndpointConfig,
    wsPath: string,
    purpose: "terminal" | "auth-terminal",
    signal?: AbortSignal,
): Promise<string> =>
    resolveAuthenticatedWsUrl({
        baseUrl: endpoint.baseUrl,
        basePath: endpoint.basePath,
        wsPath,
        ...(endpoint.token ? { token: endpoint.token } : {}),
        purpose,
        ...(signal ? { signal } : {}),
    });

export function resolveTerminalWsUrl(
    endpoint: EndpointConfig,
    params: TerminalWsParams,
    signal?: AbortSignal,
): Promise<string> {
    const qs = new URLSearchParams({ sessionId: params.sessionId });
    if (params.instance) qs.set("instance", params.instance);
    if (params.workspace) qs.set("workspace", params.workspace);
    if (params.terminalId) qs.set("terminalId", params.terminalId);
    if (params.generation !== undefined) qs.set("generation", String(params.generation));
    if (params.fromSeq !== undefined && params.fromSeq > 0)
        qs.set("fromSeq", String(params.fromSeq));
    return resolveEndpointWsUrl(endpoint, `/ws/terminal?${qs.toString()}`, "terminal", signal);
}

export function resolveAuthTerminalWsUrl(
    endpoint: EndpointConfig,
    flowId: string,
    signal?: AbortSignal,
): Promise<string> {
    const qs = new URLSearchParams({ flowId });
    return resolveEndpointWsUrl(
        endpoint,
        `/ws/auth-terminal?${qs.toString()}`,
        "auth-terminal",
        signal,
    );
}
