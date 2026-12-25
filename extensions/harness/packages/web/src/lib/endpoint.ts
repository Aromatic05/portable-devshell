import { deriveWebSocketUrl } from "@portable-devshell/harness-client-runtime";

export interface HarnessEndpoints {
    baseUrl: string;
    wsUrl: string;
    token?: string;
}

const TOKEN_STORAGE_KEY = "devshell.harness.token";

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

function readRuntimeToken(href: string): string | undefined {
    try {
        const parsed = new URL(href);
        const queryToken = parsed.searchParams.get("token");
        if (queryToken !== null && queryToken.length > 0) {
            try {
                globalThis.sessionStorage?.setItem(TOKEN_STORAGE_KEY, queryToken);
            } catch {
                // Ignore restricted storage environments
            }
            return queryToken;
        }
    } catch {
        // Ignore malformed URLs
    }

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

export function resolveHarnessEndpoints(
    href: string = typeof window !== "undefined" ? window.location.href : "http://127.0.0.1:4200/",
): HarnessEndpoints {
    const baseUrl = resolveBaseUrlFromHref(href);
    const token = readRuntimeToken(href);
    const wsUrl = deriveWebSocketUrl(baseUrl, token);
    return {
        baseUrl,
        wsUrl,
        ...(token !== undefined ? { token } : {}),
    };
}
