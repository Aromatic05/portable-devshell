export type MobilePairAuthMode = "none" | "oauth2" | "token";

export interface MobilePairUriPayload {
    readonly authMode: MobilePairAuthMode;
    readonly code?: string;
    readonly url: string;
}

export const MOBILE_PAIR_URI_PREFIX = "devshell://pair";

export function buildMobilePairUri(payload: MobilePairUriPayload): string {
    const params = new URLSearchParams();
    params.set("v", "1");
    params.set("url", payload.url);
    params.set("auth", payload.authMode);
    if (payload.code !== undefined && payload.code.length > 0) {
        params.set("code", payload.code);
    }
    return `${MOBILE_PAIR_URI_PREFIX}?${params.toString()}`;
}

export function parseMobilePairUri(raw: string): MobilePairUriPayload | undefined {
    const trimmed = raw.trim();
    if (!trimmed.startsWith(MOBILE_PAIR_URI_PREFIX)) return undefined;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }
    if (parsed.protocol !== "devshell:" || parsed.hostname !== "pair") {
        return undefined;
    }
    const url = parsed.searchParams.get("url")?.trim();
    if (url === undefined || url.length === 0) return undefined;
    try {
        const target = new URL(url);
        if (target.protocol !== "http:" && target.protocol !== "https:") {
            return undefined;
        }
    } catch {
        return undefined;
    }
    const rawAuth = parsed.searchParams.get("auth");
    const authMode: MobilePairAuthMode =
        rawAuth === "none" || rawAuth === "oauth2" || rawAuth === "token"
            ? rawAuth
            : "token";
    const code = parsed.searchParams.get("code")?.trim();
    return {
        authMode,
        ...(code === undefined || code.length === 0 ? {} : { code }),
        url,
    };
}
