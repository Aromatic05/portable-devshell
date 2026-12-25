import { deriveRpcUrl, deriveWebSocketUrl } from "@portable-devshell/harness-client-runtime";

export interface HarnessEndpoints {
    baseUrl: string;
    wsUrl: string;
    rpcUrl: string;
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

export function resolveHarnessEndpoints(href?: string): HarnessEndpoints {
    const effectiveHref =
        href ??
        (typeof window !== "undefined" ? window.location.href : DEFAULT_HARNESS_FALLBACK_URL);
    const shouldStripLocation =
        typeof window !== "undefined" && (href === undefined || href === window.location.href);
    const baseUrl = resolveBaseUrlFromHref(effectiveHref);
    const token = readRuntimeToken(effectiveHref, shouldStripLocation);
    const wsUrl = deriveWebSocketUrl(baseUrl);
    const rpcUrl = deriveRpcUrl(baseUrl);
    return {
        baseUrl,
        wsUrl,
        rpcUrl,
        ...(token !== undefined ? { token } : {}),
    };
}
