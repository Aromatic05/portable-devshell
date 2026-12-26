import { deriveRpcUrl, deriveWebSocketUrl } from "@portable-devshell/harness-client-runtime";

export interface HarnessEndpoints {
    baseUrl: string;
    wsUrl: string;
    rpcUrl: string;
    terminalUrl: string;
    token?: string;
}

export const TOKEN_STORAGE_KEY = "devshell.harness.token";
export const DEFAULT_HARNESS_FALLBACK_URL = "http://127.0.0.1:17920/";

function stripIndexHtmlAndTrailingSlash(pathname: string): string {
    let cleaned = pathname;
    if (cleaned.endsWith("/index.html")) {
        cleaned = cleaned.slice(0, -"/index.html".length);
    } else if (cleaned === "index.html") {
        cleaned = "";
    }
    while (cleaned.endsWith("/") && cleaned.length > 1) {
        cleaned = cleaned.slice(0, -1);
    }
    return cleaned === "/" ? "" : cleaned;
}

export function resolveBaseUrlFromHref(href: string): string {
    const parsed = new URL(href);
    const normalizedPath = stripIndexHtmlAndTrailingSlash(parsed.pathname);
    return `${parsed.origin}${normalizedPath}`;
}

export function getStoredToken(): string | undefined {
    try {
        const sessionToken = globalThis.sessionStorage?.getItem(TOKEN_STORAGE_KEY);
        if (sessionToken !== null && sessionToken.length > 0) {
            return sessionToken;
        }
        const localToken = globalThis.localStorage?.getItem(TOKEN_STORAGE_KEY);
        if (localToken !== null && localToken.length > 0) {
            return localToken;
        }
    } catch {
        // Ignore restricted storage environments
    }
    return undefined;
}

export function setStoredToken(token: string | undefined): void {
    const normalized = token?.trim();
    try {
        if (normalized !== undefined && normalized.length > 0) {
            globalThis.sessionStorage?.setItem(TOKEN_STORAGE_KEY, normalized);
        } else {
            globalThis.sessionStorage?.removeItem(TOKEN_STORAGE_KEY);
            globalThis.localStorage?.removeItem(TOKEN_STORAGE_KEY);
        }
    } catch {
        // Ignore restricted storage environments
    }
}

function stripTokenFromBrowserLocation(): void {
    if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") {
        return;
    }
    try {
        const current = new URL(window.location.href);
        if (!current.searchParams.has("token")) {
            return;
        }
        current.searchParams.delete("token");
        const nextUrl = `${current.pathname}${current.search}${current.hash}`;
        window.history.replaceState(window.history.state, "", nextUrl);
    } catch {
        // Ignore history API restrictions
    }
}

function readRuntimeToken(href: string, shouldStripLocation: boolean): string | undefined {
    try {
        const parsed = new URL(href);
        const queryToken = parsed.searchParams.get("token");
        if (queryToken !== null && queryToken.length > 0) {
            setStoredToken(queryToken);
            if (shouldStripLocation) {
                stripTokenFromBrowserLocation();
            }
            return queryToken;
        }
    } catch {
        // Ignore malformed URLs
    }

    return getStoredToken();
}

function resolveBrowserBaseHref(fallbackHref: string): string {
    if (typeof document === "undefined") {
        return fallbackHref;
    }
    try {
        const baseElHref = document.querySelector("base")?.getAttribute("href")?.trim();
        if (baseElHref !== undefined && baseElHref.length > 0) {
            return new URL(baseElHref, fallbackHref).toString();
        }
        if (typeof document.baseURI === "string" && document.baseURI.length > 0) {
            const parsedBase = new URL(document.baseURI, fallbackHref);
            if (parsedBase.protocol === "http:" || parsedBase.protocol === "https:") {
                return parsedBase.toString();
            }
        }
    } catch {
        // Ignore invalid base element or document.baseURI values
    }
    return fallbackHref;
}

export function deriveTerminalUrl(baseUrl: string): string {
    const parsed = new URL(baseUrl);
    parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    const normalizedPath = stripIndexHtmlAndTrailingSlash(parsed.pathname);
    parsed.pathname = `${normalizedPath}/terminal`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
}

export function resolveHarnessEndpoints(href?: string): HarnessEndpoints {
    const effectiveHref =
        href ??
        (typeof window !== "undefined" ? window.location.href : DEFAULT_HARNESS_FALLBACK_URL);
    const shouldStripLocation =
        typeof window !== "undefined" && (href === undefined || href === window.location.href);
    const baseHref =
        href === undefined && typeof document !== "undefined"
            ? resolveBrowserBaseHref(effectiveHref)
            : effectiveHref;
    const baseUrl = resolveBaseUrlFromHref(baseHref);
    const token = readRuntimeToken(effectiveHref, shouldStripLocation);
    const wsUrl = deriveWebSocketUrl(baseUrl);
    const rpcUrl = deriveRpcUrl(baseUrl);
    const terminalUrl = deriveTerminalUrl(baseUrl);
    return {
        baseUrl,
        wsUrl,
        rpcUrl,
        terminalUrl,
        ...(token !== undefined ? { token } : {}),
    };
}

export interface ProjectSlugLike {
    readonly id: string;
    readonly name: string;
    readonly slug?: string;
}

export interface ParsedRouteLocation {
    readonly projectRef?: string;
    readonly threadId?: string;
}

const RESERVED_ROOT_SEGMENTS = new Set(["api", "assets", "ws", "rpc", "terminal", "index.html"]);

const rawSlug = (p: ProjectSlugLike): string =>
    (p.slug?.trim() || p.name)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-+|-+$/gu, "") || p.id.slice(0, 8);

export function slugifyProject(
    project: ProjectSlugLike,
    allProjects?: readonly ProjectSlugLike[],
): string {
    const base = rawSlug(project);
    if (!allProjects || allProjects.length < 2) return base;
    let collisions = 0;
    for (const p of allProjects) {
        if (rawSlug(p) === base) collisions += 1;
        if (collisions > 1) return `${base}-${project.id.slice(0, 6)}`;
    }
    return base;
}

export function resolveAppBasePath(): string {
    if (typeof document !== "undefined") {
        const baseElHref = document.querySelector("base")?.getAttribute("href")?.trim();
        if (baseElHref) {
            try {
                const parsed = new URL(baseElHref, window.location.href);
                return stripIndexHtmlAndTrailingSlash(parsed.pathname);
            } catch {
                // fall through
            }
        }
    }
    if (typeof window !== "undefined") {
        const p = window.location.pathname;
        if (p === "/web/extensions/harness" || p.startsWith("/web/extensions/harness/")) {
            return "/web/extensions/harness";
        }
    }
    return "";
}

const safeDecode = (s: string): string => {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
};

export function parseRouteLocation(
    loc: { pathname: string; hash: string },
    basePath = "",
): ParsedRouteLocation {
    const cleanBase = stripIndexHtmlAndTrailingSlash(basePath);
    let rel = loc.pathname;
    if (cleanBase && (rel === cleanBase || rel.startsWith(`${cleanBase}/`))) {
        rel = rel.slice(cleanBase.length);
    }
    const segs = rel.split("/").filter(Boolean).map(safeDecode);
    if (segs.length >= 2 && !RESERVED_ROOT_SEGMENTS.has(segs[0]!)) {
        return { projectRef: segs[0], threadId: segs[1] };
    }
    if (segs.length === 1 && !RESERVED_ROOT_SEGMENTS.has(segs[0]!)) {
        return { projectRef: segs[0] };
    }
    const cleanHash = loc.hash.replace(/^#/u, "");
    if (cleanHash.startsWith("thread=")) {
        const tid = safeDecode(cleanHash.slice(7));
        if (tid) return { threadId: tid };
    }
    return {};
}

export function buildThreadRoutePath(
    basePath: string,
    projectSlug: string | undefined,
    threadId: string,
): string {
    const cleanBase = stripIndexHtmlAndTrailingSlash(basePath);
    return `${cleanBase}/${encodeURIComponent(projectSlug || "p")}/${encodeURIComponent(threadId)}`;
}

export function buildThreadShareUrl(projectSlug: string | undefined, threadId: string): string {
    const path = buildThreadRoutePath(resolveAppBasePath(), projectSlug, threadId);
    return typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
}
