import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";

import type { ControlHttpLease } from "../../http/Api.js";
type HttpHost = Pick<ControlHttpLease, "registerRawRoute">;
import {
    CONTROL_WEB_BASE_PATH,
    type ControlWebAuthConfig,
} from "@portable-devshell/shared";

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_MOBILE_PAIR_TTL_MS = 5 * 60 * 1_000;
const MAX_MOBILE_PAIR_CODES = 64;
const MAX_MOBILE_PAIR_BODY_BYTES = 4 * 1024;
const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_SESSIONS = 16;
const SESSION_COOKIE_NAME = "devshell_web_session";

export interface ControlWebSessionServiceOptions {
    auth?: ControlWebAuthConfig;
    basePath?: string;
    maxSessions?: number;
    now?: () => number;
    secureCookie?: boolean;
    sessionTtlMs?: number;
    storageFile?: string;
    tokenFactory?: () => string;
}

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

    constructor(options: ControlWebSessionServiceOptions = {}) {
        this.#auth = options.auth ?? { mode: "none" };
        this.#authFingerprint = computeAuthFingerprint(this.#auth);
        this.#basePath = normalizeBasePath(
            options.basePath ?? CONTROL_WEB_BASE_PATH,
        );
        this.#maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
        if (!Number.isSafeInteger(this.#maxSessions) || this.#maxSessions < 1) {
            throw new Error(
                "Control web maxSessions must be a positive safe integer.",
            );
        }
        this.#now = options.now ?? Date.now;
        this.#secureCookie = options.secureCookie ?? false;
        this.#sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
        if (
            !Number.isSafeInteger(this.#sessionTtlMs) ||
            this.#sessionTtlMs < 1
        ) {
            throw new Error(
                "Control web sessionTtlMs must be a positive safe integer.",
            );
        }
        this.#storageFile = options.storageFile;
        this.#tokenFactory =
            options.tokenFactory ??
            (() => randomBytes(32).toString("base64url"));
        this.#loadPersistedSessions();
    }

    get auth(): ControlWebAuthConfig {
        return this.#auth;
    }

    install(http: HttpHost): () => void {
        if (this.#installed) {
            return () => undefined;
        }
        this.#installed = true;
        const sessionPath = `${this.#basePath}/session`;
        const removeCreate = http.registerRawRoute(
            "post",
            sessionPath,
            (request, response) => {
                if (!this.#authorizeBearer(request)) {
                    writeJsonError(response, 401, "Unauthorized");
                    return;
                }
                this.#create(response);
            },
        );
        const removeRead = http.registerRawRoute(
            "get",
            sessionPath,
            (request, response) => {
                if (!this.authorize(request)) {
                    writeJson(response, 200, {
                        auth: this.#auth.mode,
                        authenticated: false,
                    });
                    return;
                }
                writeJson(response, 200, {
                    auth: this.#auth.mode,
                    authenticated: true,
                });
            },
        );
        const removeDelete = http.registerRawRoute(
            "delete",
            sessionPath,
            (request, response) => {
                this.#revoke(request);
                response.setHeader("Set-Cookie", this.#cookie("", 0));
                writeNoContent(response);
            },
        );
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
        return this.#cookie(
            token,
            Math.max(1, Math.floor(this.#sessionTtlMs / 1_000)),
        );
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
        return constantTimeEquals(match[1]!, this.#auth.token);
    }

    authorizeToken(request: IncomingMessage): string | undefined {
        this.#prune();
        const token = readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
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

    async #redeemMobilePair(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        if (this.#auth.mode === "none") {
            this.setSessionCookie(response);
            writeJson(response, 200, { auth: "none", authenticated: true });
            return;
        }
        if (this.#auth.mode === "oauth2") {
            writeJson(response, 200, { auth: "oauth2", authenticated: false });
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
        if (code === undefined || code.length === 0 || !this.#consumePairCode(code)) {
            writeJsonError(response, 401, "Invalid or expired pairing code.");
            return;
        }
        this.setSessionCookie(response);
        writeJson(response, 200, { auth: "token", authenticated: true });
    }

    #consumePairCode(candidate: string): boolean {
        this.#prunePairCodes();
        let matchedKey: string | undefined;
        for (const stored of this.#pairCodes.keys()) {
            if (constantTimeEquals(candidate, stored)) {
                matchedKey = stored;
            }
        }
        if (matchedKey === undefined) return false;
        this.#pairCodes.delete(matchedKey);
        return true;
    }

    #prunePairCodes(): void {
        const now = this.#now();
        for (const [code, expiresAt] of this.#pairCodes) {
            if (expiresAt <= now) {
                this.#pairCodes.delete(code);
            }
        }
    }

    #create(response: ServerResponse): void {
        this.setSessionCookie(response);
        writeJson(response, 200, { authenticated: true });
    }

    #registerSession(): string {
        this.#prune();
        while (this.#sessions.size >= this.#maxSessions) {
            const oldest = this.#sessions.keys().next().value as
                string | undefined;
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

    #revoke(request: IncomingMessage): void {
        const token = readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
        if (token !== undefined) {
            this.#deleteSession(token);
        }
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
                console.warn(
                    error instanceof Error ? error : new Error(String(error)),
                );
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
            (parsed as { authFingerprint?: unknown }).authFingerprint !==
                this.#authFingerprint ||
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

function normalizeBasePath(value: string): string {
    if (!value.startsWith("/") || value === "/") {
        throw new Error(
            "Control web basePath must be an absolute non-root path.",
        );
    }
    return value.replace(/\/+$/u, "");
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

function constantTimeEquals(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left, "utf8");
    const rightBuffer = Buffer.from(right, "utf8");
    if (leftBuffer.length !== rightBuffer.length) {
        return false;
    }
    return timingSafeEqual(leftBuffer, rightBuffer);
}

function readCookie(
    header: string | undefined,
    name: string,
): string | undefined {
    if (header === undefined) {
        return undefined;
    }
    for (const segment of header.split(";")) {
        const separator = segment.indexOf("=");
        if (separator < 0) {
            continue;
        }
        if (segment.slice(0, separator).trim() !== name) {
            continue;
        }
        const value = segment.slice(separator + 1).trim();
        return value.length === 0 ? undefined : value;
    }
    return undefined;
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
    writeJson(response, statusCode, { error: message, ...extra });
}

function writeJson(
    response: ServerResponse,
    statusCode: number,
    value: Record<string, boolean | string>,
): void {
    const body = JSON.stringify(value);
    response.statusCode = statusCode;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Content-Length", Buffer.byteLength(body));
    response.end(body);
}

function readLimitedBody(
    request: IncomingMessage,
    maxBytes: number,
): Promise<string> {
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
