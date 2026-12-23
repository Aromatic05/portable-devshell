import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";

import type { ControlHttpLease } from "../../http/Api.js";
import {
    CONTROL_WEB_BASE_PATH,
    type ControlWebAuthConfig,
    Protocol,
    Http,
} from "@portable-devshell/shared";

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_MOBILE_PAIR_TTL_MS = 5 * 60 * 1_000;
const MAX_MOBILE_PAIR_CODES = 64;
const MAX_MOBILE_PAIR_BODY_BYTES = 4 * 1024;
const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_SESSIONS = 16;
const SESSION_COOKIE_NAME = "devshell_web_session";

export class ControlWebSessionService {
    readonly #auth: ControlWebAuthConfig;
    readonly #authFingerprint: string;
    readonly #basePath: string;
    readonly #expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #maxSessions: number;
    readonly #now: () => number;
    readonly #revocationListeners = new Set<(token: string) => void>();
    readonly #secureCookie: boolean;
    readonly #sessionTtlMs: number;
    readonly #storageFile?: string;
    readonly #tokenFactory: () => string;
    readonly #sessions = new Map<string, number>();
    readonly #pairCodes = new Map<string, number>();
    #installed = false;

    constructor(
        options: {
            auth?: ControlWebAuthConfig;
            basePath?: string;
            maxSessions?: number;
            now?: () => number;
            secureCookie?: boolean;
            sessionTtlMs?: number;
            storageFile?: string;
            tokenFactory?: () => string;
        } = {},
    ) {
        this.#auth = options.auth ?? { mode: "none" };
        this.#authFingerprint = computeAuthFingerprint(this.#auth);
        this.#basePath = Protocol.normalizeBasePath(options.basePath ?? CONTROL_WEB_BASE_PATH);
        this.#maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
        if (!Number.isSafeInteger(this.#maxSessions) || this.#maxSessions < 1) {
            throw new Error("Control web maxSessions must be a positive safe integer.");
        }
        this.#now = options.now ?? Date.now;
        this.#secureCookie = options.secureCookie ?? false;
        this.#sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
        if (!Number.isSafeInteger(this.#sessionTtlMs) || this.#sessionTtlMs < 1) {
            throw new Error("Control web sessionTtlMs must be a positive safe integer.");
        }
        this.#storageFile = options.storageFile;
        this.#tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("base64url"));
        this.#loadPersistedSessions();
    }

    get auth(): ControlWebAuthConfig {
        return this.#auth;
    }

    install(http: Pick<ControlHttpLease, "registerRawRoute">): () => void {
        if (this.#installed) {
            return () => undefined;
        }
        this.#installed = true;
        const sessionPath = `${this.#basePath}/session`;
        const removeCreate = http.registerRawRoute("post", sessionPath, (request, response) => {
            if (!this.#authorizeBearer(request)) {
                writeJsonError(response, 401, "Unauthorized");
                return;
            }
            this.setSessionCookie(response);
            Http.writeJson(response, 200, { authenticated: true });
        });
        const removeRead = http.registerRawRoute("get", sessionPath, (request, response) => {
            Http.writeJson(response, 200, {
                auth: this.#auth.mode,
                authenticated: this.authorize(request),
            });
        });
        const removeDelete = http.registerRawRoute("delete", sessionPath, (request, response) => {
            const token = Http.readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
            if (token !== undefined) this.#deleteSession(token);
            response.setHeader("Set-Cookie", this.#cookie("", 0));
            writeNoContent(response);
        });
        const mobilePairRedeemPath = `${this.#basePath}/mobile-pair/redeem`;
        const removeMobileRedeem = http.registerRawRoute(
            "post",
            mobilePairRedeemPath,
            async (request, response) => {
                await this.#redeemMobilePair(request, response);
            },
        );
        return () => {
            removeCreate();
            removeRead();
            removeDelete();
            removeMobileRedeem();
            this.#installed = false;
        };
    }

    issueMobilePairCode(ttlMs = DEFAULT_MOBILE_PAIR_TTL_MS): {
        code: string;
        expiresAt: string;
    } {
        this.#prunePairCodes();
        while (this.#pairCodes.size >= MAX_MOBILE_PAIR_CODES) {
            const oldest = this.#pairCodes.keys().next().value as string | undefined;
            if (oldest === undefined) break;
            this.#pairCodes.delete(oldest);
        }
        const code = randomBytes(18).toString("base64url");
        const expiresAtMs = this.#now() + Math.max(1_000, ttlMs);
        this.#pairCodes.set(code, expiresAtMs);
        return {
            code,
            expiresAt: new Date(expiresAtMs).toISOString(),
        };
    }

    authorize(request: IncomingMessage): boolean {
        return this.authorizeToken(request) !== undefined;
    }

    setSessionCookie(response: ServerResponse): void {
        response.setHeader("Set-Cookie", this.createSessionCookie());
    }

    createSessionCookie(): string {
        const token = this.#registerSession();
        return this.#cookie(token, Math.max(1, Math.floor(this.#sessionTtlMs / 1_000)));
    }

    #authorizeBearer(request: IncomingMessage): boolean {
        if (this.#auth.mode === "none") {
            return true;
        }
        if (this.#auth.mode === "oauth2") {
            return false;
        }
        const header = request.headers.authorization;
        if (typeof header !== "string") {
            return false;
        }
        const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
        if (match === null) {
            return false;
        }
        return Http.constantTimeEquals(match[1]!, this.#auth.token);
    }

    authorizeToken(request: IncomingMessage): string | undefined {
        this.#prune();
        const token = Http.readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
        if (token === undefined) {
            return undefined;
        }
        const expiresAt = this.#sessions.get(token);
        if (expiresAt === undefined || expiresAt <= this.#now()) {
            this.#deleteSession(token);
            return undefined;
        }
        return token;
    }

    onRevoked(listener: (token: string) => void): () => void {
        this.#revocationListeners.add(listener);
        return () => this.#revocationListeners.delete(listener);
    }

    listSessions(): readonly { readonly expiresAt: string; readonly id: string }[] {
        this.#prune();
        return [...this.#sessions.entries()]
            .map(([token, expiresAt]) => ({
                expiresAt: new Date(expiresAt).toISOString(),
                id: sessionFingerprint(token),
            }))
            .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id));
    }

    revokeSession(sessionId: string): boolean {
        this.#prune();
        const trimmed = sessionId.trim();
        if (trimmed.length === 0) return false;
        for (const token of [...this.#sessions.keys()]) {
            if (sessionFingerprint(token) === trimmed) {
                this.#deleteSession(token);
                return true;
            }
        }
        return false;
    }

    listPairCodes(): readonly { readonly expiresAt: string; readonly id: string }[] {
        this.#prunePairCodes();
        return [...this.#pairCodes.entries()]
            .map(([code, expiresAt]) => ({
                expiresAt: new Date(expiresAt).toISOString(),
                id: sessionFingerprint(code),
            }))
            .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id));
    }

    revokePairCode(codeId: string): boolean {
        this.#prunePairCodes();
        const trimmed = codeId.trim();
        if (trimmed.length === 0) return false;
        for (const code of [...this.#pairCodes.keys()]) {
            if (sessionFingerprint(code) === trimmed) {
                this.#pairCodes.delete(code);
                return true;
            }
        }
        return false;
    }

    clear(): void {
        for (const token of [...this.#sessions.keys()]) {
            this.#deleteSession(token);
        }
    }

    /** Stops in-memory expiry timers during server shutdown without deleting persisted sessions. */
    stop(): void {
        for (const timer of this.#expiryTimers.values()) {
            clearTimeout(timer);
        }
        this.#expiryTimers.clear();
        this.#sessions.clear();
        this.#pairCodes.clear();
    }

    async #redeemMobilePair(request: IncomingMessage, response: ServerResponse): Promise<void> {
        if (this.#auth.mode === "none") {
            this.setSessionCookie(response);
            Http.writeJson(response, 200, { auth: "none", authenticated: true });
            return;
        }
        let body: string;
        try {
            body = await readLimitedBody(request, MAX_MOBILE_PAIR_BODY_BYTES);
        } catch {
            writeJsonError(response, 413, "Pairing request body is too large.");
            return;
        }
        let code: string | undefined;
        try {
            const parsed = JSON.parse(body) as { code?: unknown };
            if (typeof parsed.code === "string") {
                code = parsed.code.trim();
            }
        } catch {
            writeJsonError(response, 400, "Invalid JSON body.");
            return;
        }
        let matchedKey: string | undefined;
        if (code !== undefined && code.length > 0) {
            this.#prunePairCodes();
            for (const stored of this.#pairCodes.keys()) {
                if (Http.constantTimeEquals(code, stored)) matchedKey = stored;
            }
        }
        if (matchedKey === undefined) {
            writeJsonError(response, 401, "Invalid or expired pairing code.");
            return;
        }
        this.#pairCodes.delete(matchedKey);
        this.setSessionCookie(response);
        Http.writeJson(response, 200, { auth: this.#auth.mode, authenticated: true });
    }

    #prunePairCodes(): void {
        const now = this.#now();
        for (const [code, expiresAt] of this.#pairCodes) {
            if (expiresAt <= now) {
                this.#pairCodes.delete(code);
            }
        }
    }

    #registerSession(): string {
        this.#prune();
        while (this.#sessions.size >= this.#maxSessions) {
            const oldest = this.#sessions.keys().next().value as string | undefined;
            if (oldest === undefined) {
                break;
            }
            this.#deleteSession(oldest);
        }
        const token = this.#tokenFactory();
        this.#deleteSession(token);
        const expiresAt = this.#now() + this.#sessionTtlMs;
        this.#sessions.set(token, expiresAt);
        this.#scheduleExpiry(token, expiresAt);
        this.#persistSessions();
        return token;
    }

    #scheduleExpiry(token: string, expiresAt: number): void {
        const existing = this.#expiryTimers.get(token);
        if (existing !== undefined) {
            clearTimeout(existing);
            this.#expiryTimers.delete(token);
        }
        const remaining = expiresAt - this.#now();
        if (remaining <= 0) {
            this.#deleteSession(token);
            return;
        }
        // Clamp timer delay below Node's 32-bit signed int cap (2^31 - 1 ms ~ 24.8 days)
        // so 30-day sessions never overflow into an immediate 1ms expiration.
        const delay = Math.min(remaining, MAX_TIMER_DELAY_MS);
        const timer = setTimeout(() => {
            if (this.#sessions.get(token) !== expiresAt) return;
            if (this.#now() >= expiresAt) {
                this.#deleteSession(token);
            } else {
                this.#scheduleExpiry(token, expiresAt);
            }
        }, delay);
        timer.unref?.();
        this.#expiryTimers.set(token, timer);
    }

    #prune(): void {
        const now = this.#now();
        for (const [token, expiresAt] of this.#sessions) {
            if (expiresAt <= now) {
                this.#deleteSession(token);
            }
        }
    }

    #deleteSession(token: string): void {
        if (!this.#sessions.delete(token)) {
            return;
        }
        const expiryTimer = this.#expiryTimers.get(token);
        if (expiryTimer !== undefined) {
            clearTimeout(expiryTimer);
            this.#expiryTimers.delete(token);
        }
        this.#persistSessions();
        for (const listener of [...this.#revocationListeners]) {
            try {
                listener(token);
            } catch (error) {
                console.warn(error instanceof Error ? error : new Error(String(error)));
            }
        }
    }

    #loadPersistedSessions(): void {
        if (this.#storageFile === undefined) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(readFileSync(this.#storageFile, "utf8"));
        } catch {
            return;
        }
        if (
            typeof parsed !== "object" ||
            parsed === null ||
            (parsed as { version?: unknown }).version !== 1 ||
            (parsed as { authMode?: unknown }).authMode !== this.#auth.mode ||
            (parsed as { authFingerprint?: unknown }).authFingerprint !== this.#authFingerprint ||
            !Array.isArray((parsed as { sessions?: unknown }).sessions)
        ) {
            return;
        }
        const now = this.#now();
        const entries = (parsed as { sessions: unknown[] }).sessions;
        for (const entry of entries) {
            if (this.#sessions.size >= this.#maxSessions) break;
            if (typeof entry !== "object" || entry === null) continue;
            const token = (entry as { token?: unknown }).token;
            const expiresAt = (entry as { expiresAt?: unknown }).expiresAt;
            if (
                typeof token !== "string" ||
                token.length === 0 ||
                typeof expiresAt !== "number" ||
                !Number.isFinite(expiresAt) ||
                expiresAt <= now
            ) {
                continue;
            }
            this.#sessions.set(token, expiresAt);
            this.#scheduleExpiry(token, expiresAt);
        }
    }

    #persistSessions(): void {
        if (this.#storageFile === undefined) return;
        try {
            mkdirSync(dirname(this.#storageFile), { mode: 0o700, recursive: true });
            const now = this.#now();
            const sessions: Array<{ expiresAt: number; token: string }> = [];
            for (const [token, expiresAt] of this.#sessions) {
                if (expiresAt > now) {
                    sessions.push({ expiresAt, token });
                }
            }
            const payload = JSON.stringify({
                authFingerprint: this.#authFingerprint,
                authMode: this.#auth.mode,
                sessions,
                version: 1,
            });
            const tmpFile = `${this.#storageFile}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmpFile, payload, { mode: 0o600 });
            renameSync(tmpFile, this.#storageFile);
        } catch (error) {
            console.warn(
                "Failed to persist web sessions:",
                error instanceof Error ? error.message : String(error),
            );
        }
    }

    #cookie(value: string, maxAgeSeconds: number): string {
        return [
            `${SESSION_COOKIE_NAME}=${value}`,
            `Path=${this.#basePath}`,
            "HttpOnly",
            "SameSite=Lax",
            `Max-Age=${maxAgeSeconds}`,
            ...(this.#secureCookie ? ["Secure"] : []),
        ].join("; ");
    }
}

function sessionFingerprint(secret: string): string {
    return createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

function computeAuthFingerprint(auth: ControlWebAuthConfig): string {
    if (auth.mode === "none") return "none";
    const hash = createHash("sha256");
    if (auth.mode === "token") {
        hash.update("token:");
        hash.update(auth.token);
        return hash.digest("hex");
    }
    hash.update("oauth2:");
    hash.update(
        JSON.stringify({
            requiredScopes: [...auth.oauth2.requiredScopes].sort(),
            resourceName: auth.oauth2.resourceName,
        }),
    );
    return hash.digest("hex");
}

function writeNoContent(response: ServerResponse): void {
    response.statusCode = 204;
    response.setHeader("Cache-Control", "no-store");
    response.end();
}

function writeJsonError(
    response: ServerResponse,
    statusCode: number,
    message: string,
    extra: Record<string, string> = {},
): void {
    Http.writeJson(response, statusCode, { error: message, ...extra });
}

function readLimitedBody(request: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        request.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            size += buf.length;
            if (size > maxBytes) {
                settled = true;
                request.pause();
                reject(new Error("Body limit exceeded."));
                return;
            }
            chunks.push(buf);
        });
        request.on("end", () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString("utf8"));
        });
        request.on("aborted", () => {
            if (settled) return;
            settled = true;
            reject(new Error("Request aborted."));
        });
        request.on("error", (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
    });
}
