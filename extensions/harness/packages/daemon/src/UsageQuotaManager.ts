import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type {
    DriverInstanceConfig,
    DriverUsageLimits,
    JsonObject,
    JsonValue,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import type { EngineDriver } from "@portable-devshell/harness-driver-core";

export const DEFAULT_USAGE_COOLDOWN_MS = 30 * 60_000;
export const MIN_USAGE_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_USAGE_ERROR_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 15_000;

export const RATE_LIMIT_BACKOFF_SCHEDULE_MS: readonly number[] = [
    30 * 60_000,
    60 * 60_000,
    120 * 60_000,
    240 * 60_000,
    360 * 60_000,
];

export interface PersistedUsageState {
    readonly checkedAt?: string;
    readonly lastSuccessAt?: string;
    readonly nextAllowedAt?: string;
    readonly consecutiveErrors: number;
    readonly backoffUntil?: string;
    readonly limits?: DriverUsageLimits;
    readonly source?: DriverUsageLimits["source"];
}

export interface PassiveUsageUpdateResult {
    readonly changed: boolean;
    readonly limits: DriverUsageLimits;
    readonly quotaSummary?: string;
}

export interface UsageRefreshResult {
    readonly skipped: boolean;
    readonly refreshed: boolean;
    readonly reason?: "cooldown" | "unsupported";
    readonly rateLimited?: boolean;
    readonly nextAllowedAt?: string;
    readonly backoffUntil?: string;
    readonly error?: string;
    readonly limits: DriverUsageLimits;
    readonly quotaSummary?: string;
}

export interface UsageQuotaManagerOptions {
    readonly dataDir: string;
    readonly cooldownMs?: number;
    readonly minCooldownMs?: number;
    readonly errorCooldownMs?: number;
    readonly backoffScheduleMs?: readonly number[];
    readonly probeTimeoutMs?: number;
    readonly now?: () => number;
    readonly env?: NodeJS.ProcessEnv;
}

const RATE_LIMIT_ERROR_PATTERN =
    /\b429\b|too\s+many\s+requests|rate[\s_-]*limit|quota[\s_-]*exceeded|throttl/iu;

const GENERIC_FAILURE_MESSAGE_PATTERN =
    /\bfail(?:ed|ure)?\b|\berror\b|\btimeout\b|\btimed\s+out\b|\bdenied\b|\brefused\b|\bunauth(?:orized|enticated)?\b|\babort(?:ed)?\b|\bunavailable\b/iu;

const RELEVANT_HOME_ENV_KEYS: readonly string[] = [
    "HOME",
    "XDG_CONFIG_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "GEMINI_HOME",
    "ANTHROPIC_BASE_URL",
    "OPENAI_BASE_URL",
    "DEVSHELL_HOME",
];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(iso?: string): number {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
}

function normalizeDefaultCommand(config: DriverInstanceConfig): string {
    const trimmed = config.command?.trim() ?? "";
    if (trimmed.length > 0) {
        return trimmed;
    }
    switch (config.driver) {
        case "claude":
            return "claude";
        case "codex":
            return "codex";
        case "acp":
        case "native":
            return "";
    }
}

/**
 * Derives a deterministic SHA-256 credential key hash from driver kind,
 * config directories / endpoints / extraEnv — intentionally excluding instance
 * `id`, `name`, and display-only `accountTag` so sibling instances sharing the same
 * CLI home or account share the exact same anti-spam cooldown.
 * Never returns or logs raw secrets.
 */
export function computeUsageCredentialHash(
    config: DriverInstanceConfig,
    env: NodeJS.ProcessEnv = process.env,
): string {
    const extraEnv = config.extraEnv ?? {};
    const extraEnvEntries = Object.entries(extraEnv)
        .filter(([, value]) => value.length > 0)
        .sort(([a], [b]) => a.localeCompare(b));

    const envHomeEntries: Array<[string, string]> = [];
    for (const key of RELEVANT_HOME_ENV_KEYS) {
        if (key in extraEnv) continue;
        const val = env[key];
        if (typeof val === "string" && val.length > 0) {
            envHomeEntries.push([key, val]);
        }
    }

    const normalizedApiBaseUrl = config.apiBaseUrl?.trim().replace(/\/+$/u, "").toLowerCase() ?? "";
    const normalizedCommand = config.driver === "acp" ? normalizeDefaultCommand(config) : "";
    const normalizedEnvKeys = config.envKeys ? [...config.envKeys].sort() : [];

    const payload = JSON.stringify({
        driver: config.driver,
        command: normalizedCommand,
        apiBaseUrl: normalizedApiBaseUrl,
        envKeys: normalizedEnvKeys,
        extraEnv: extraEnvEntries,
        homeEnv: envHomeEntries,
    });

    return createHash("sha256").update(payload).digest("hex");
}

export function isRateLimitError(errorOrMessage: unknown): boolean {
    if (errorOrMessage === undefined || errorOrMessage === null) {
        return false;
    }
    if (isRecord(errorOrMessage)) {
        if (errorOrMessage.status === 429 || errorOrMessage.statusCode === 429) {
            return true;
        }
    }
    const text = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage);
    return RATE_LIMIT_ERROR_PATTERN.test(text);
}

function formatWindowShortLabel(window: UsageQuotaWindow): string {
    const raw = window.label.trim();
    if (/^5[\s-]?h(?:our)?s?(?:\s+(?:session|window|limit))?$/iu.test(raw)) {
        return "5h";
    }
    if (/^(?:7[\s-]?d(?:ay)?s?|weekly)(?:\s+(?:window|limit))?$/iu.test(raw)) {
        return "Weekly";
    }
    if (raw.length > 0) {
        return raw;
    }
    switch (window.kind) {
        case "weekly":
            return "Weekly";
        case "session":
            return "5h";
        case "monthly":
            return "Monthly";
        case "other":
            return window.id;
    }
}

export function formatQuotaSummary(limits?: DriverUsageLimits): string | undefined {
    if (!limits || limits.windows.length === 0) {
        return undefined;
    }
    const parts = limits.windows.slice(0, 3).map((window) => {
        const label = formatWindowShortLabel(window);
        const pct = Math.max(0, Math.min(100, Math.round(window.remainingPercent)));
        return `${label} ${pct}% left`;
    });
    return parts.length > 0 ? parts.join(" · ") : undefined;
}

function mergeUsageWindows(
    existing: readonly UsageQuotaWindow[],
    incoming: readonly UsageQuotaWindow[],
): UsageQuotaWindow[] {
    if (incoming.length === 0) {
        return [...existing];
    }
    const merged: UsageQuotaWindow[] = existing.map((item) => ({ ...item }));
    const indexById = new Map<string, number>();
    for (let i = 0; i < merged.length; i += 1) {
        indexById.set(merged[i]!.id, i);
    }
    for (const next of incoming) {
        const idx = indexById.get(next.id);
        if (idx !== undefined) {
            merged[idx] = { ...next };
        } else {
            indexById.set(next.id, merged.length);
            merged.push({ ...next });
        }
    }
    return merged;
}

function areWindowsMeaningfullyEqual(
    a: readonly UsageQuotaWindow[],
    b: readonly UsageQuotaWindow[],
): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
        const left = a[i]!;
        const right = b[i]!;
        if (
            left.id !== right.id ||
            left.kind !== right.kind ||
            left.label !== right.label ||
            Math.round(left.usedPercent * 10) !== Math.round(right.usedPercent * 10) ||
            Math.round(left.remainingPercent * 10) !== Math.round(right.remainingPercent * 10) ||
            left.resetsAt !== right.resetsAt ||
            left.windowDurationMins !== right.windowDurationMins
        ) {
            return false;
        }
    }
    return true;
}

function parseUsageWindow(raw: unknown): UsageQuotaWindow | undefined {
    if (!isRecord(raw)) return undefined;
    if (
        typeof raw.id !== "string" ||
        typeof raw.label !== "string" ||
        typeof raw.usedPercent !== "number" ||
        typeof raw.remainingPercent !== "number"
    ) {
        return undefined;
    }
    const kind =
        raw.kind === "session" ||
        raw.kind === "weekly" ||
        raw.kind === "monthly" ||
        raw.kind === "other"
            ? raw.kind
            : "other";
    return {
        id: raw.id,
        kind,
        label: raw.label,
        usedPercent: raw.usedPercent,
        remainingPercent: raw.remainingPercent,
        ...(typeof raw.resetsAt === "string" ? { resetsAt: raw.resetsAt } : {}),
        ...(typeof raw.windowDurationMins === "number"
            ? { windowDurationMins: raw.windowDurationMins }
            : {}),
    };
}

function parseDriverUsageLimits(raw: unknown): DriverUsageLimits | undefined {
    if (!isRecord(raw) || typeof raw.checkedAt !== "string") return undefined;
    const source = raw.source === "passive_stream" ? "passive_stream" : "active_probe";
    const windows: UsageQuotaWindow[] = [];
    if (Array.isArray(raw.windows)) {
        for (const item of raw.windows) {
            const parsed = parseUsageWindow(item);
            if (parsed) windows.push(parsed);
        }
    }
    return {
        checkedAt: raw.checkedAt,
        ...(typeof raw.nextAllowedAt === "string" ? { nextAllowedAt: raw.nextAllowedAt } : {}),
        ...(typeof raw.backoffUntil === "string" ? { backoffUntil: raw.backoffUntil } : {}),
        windows,
        source,
        ...(typeof raw.unsupported === "boolean" ? { unsupported: raw.unsupported } : {}),
        ...(typeof raw.message === "string" ? { message: raw.message } : {}),
        ...(typeof raw.accountEmail === "string" ? { accountEmail: raw.accountEmail } : {}),
    };
}

function parsePersistedUsageState(raw: unknown): PersistedUsageState | undefined {
    if (!isRecord(raw)) return undefined;
    const limits = parseDriverUsageLimits(raw.limits);
    const consecutiveErrors =
        typeof raw.consecutiveErrors === "number" &&
        Number.isInteger(raw.consecutiveErrors) &&
        raw.consecutiveErrors >= 0
            ? raw.consecutiveErrors
            : 0;
    const source =
        raw.source === "passive_stream" || raw.source === "active_probe" ? raw.source : undefined;
    return {
        ...(typeof raw.checkedAt === "string" ? { checkedAt: raw.checkedAt } : {}),
        ...(typeof raw.lastSuccessAt === "string" ? { lastSuccessAt: raw.lastSuccessAt } : {}),
        ...(typeof raw.nextAllowedAt === "string" ? { nextAllowedAt: raw.nextAllowedAt } : {}),
        consecutiveErrors,
        ...(typeof raw.backoffUntil === "string" ? { backoffUntil: raw.backoffUntil } : {}),
        ...(limits !== undefined ? { limits } : {}),
        ...(source !== undefined ? { source } : {}),
    };
}

function toJsonWindow(w: UsageQuotaWindow): JsonObject {
    return {
        id: w.id,
        kind: w.kind,
        label: w.label,
        usedPercent: w.usedPercent,
        remainingPercent: w.remainingPercent,
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
        ...(w.windowDurationMins !== undefined ? { windowDurationMins: w.windowDurationMins } : {}),
    };
}

export function usageLimitsToJson(limits: DriverUsageLimits): JsonObject {
    return {
        checkedAt: limits.checkedAt,
        ...(limits.nextAllowedAt !== undefined ? { nextAllowedAt: limits.nextAllowedAt } : {}),
        ...(limits.backoffUntil !== undefined ? { backoffUntil: limits.backoffUntil } : {}),
        windows: limits.windows.map(toJsonWindow),
        source: limits.source,
        ...(limits.unsupported !== undefined ? { unsupported: limits.unsupported } : {}),
        ...(limits.message !== undefined ? { message: limits.message } : {}),
        ...(limits.accountEmail !== undefined ? { accountEmail: limits.accountEmail } : {}),
    };
}

export function usageRefreshResultToJson(
    driverInstanceId: string,
    result: UsageRefreshResult,
): JsonValue {
    const obj: JsonObject = {
        driverInstanceId,
        skipped: result.skipped,
        refreshed: result.refreshed,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.rateLimited !== undefined ? { rateLimited: result.rateLimited } : {}),
        ...(result.nextAllowedAt !== undefined ? { nextAllowedAt: result.nextAllowedAt } : {}),
        ...(result.backoffUntil !== undefined ? { backoffUntil: result.backoffUntil } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        limits: usageLimitsToJson(result.limits),
        ...(result.quotaSummary !== undefined ? { quotaSummary: result.quotaSummary } : {}),
    };
    return obj;
}

async function writeAtomicJson0600(filePath: string, payload: unknown): Promise<void> {
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`);
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    try {
        await writeFile(tmpPath, text, { encoding: "utf8", mode: 0o600 });
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, filePath);
    } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
    }
}

function attachCooldownMetadata(
    limits: DriverUsageLimits,
    state: PersistedUsageState,
): DriverUsageLimits {
    const nextAllowedAt = state.nextAllowedAt ?? limits.nextAllowedAt;
    const backoffUntil = state.backoffUntil ?? limits.backoffUntil;
    return {
        ...limits,
        ...(nextAllowedAt !== undefined ? { nextAllowedAt } : {}),
        ...(backoffUntil !== undefined ? { backoffUntil } : {}),
    };
}

/**
 * Strictly rate-limit-safe usage & quota engine.
 *
 * Anti-spam invariants:
 * 1. NEVER triggered from startup, getShellSnapshot, driver.probe, driver.upsert, or timers.
 * 2. Layer A (recordPassiveUpdate): zero-request ingestion from turn stream events.
 * 3. Layer B (refreshUsage): manual-only active probe guarded by disk-persisted cooldown,
 *    per-credential single-flight lock, and exponential 429 backoff (30m->60m->120m->240m->360m).
 */
export class UsageQuotaManager {
    readonly #cacheDir: string;
    readonly #cooldownMs: number;
    readonly #errorCooldownMs: number;
    readonly #backoffScheduleMs: readonly number[];
    readonly #probeTimeoutMs: number;
    readonly #now: () => number;
    readonly #env: NodeJS.ProcessEnv;

    readonly #memoryCache = new Map<string, PersistedUsageState>();
    readonly #inFlight = new Map<string, Promise<UsageRefreshResult>>();
    readonly #hashLocks = new Map<string, Promise<void>>();

    constructor(options: UsageQuotaManagerOptions) {
        this.#cacheDir = join(options.dataDir, "cache", "usage");
        const minCooldownMs = Math.max(0, options.minCooldownMs ?? MIN_USAGE_COOLDOWN_MS);
        const requestedCooldownMs = options.cooldownMs ?? DEFAULT_USAGE_COOLDOWN_MS;
        this.#cooldownMs = Math.max(requestedCooldownMs, minCooldownMs);
        this.#errorCooldownMs = Math.max(
            options.errorCooldownMs ?? DEFAULT_USAGE_ERROR_COOLDOWN_MS,
            minCooldownMs,
        );
        this.#backoffScheduleMs =
            options.backoffScheduleMs && options.backoffScheduleMs.length > 0
                ? options.backoffScheduleMs
                : RATE_LIMIT_BACKOFF_SCHEDULE_MS;
        this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_USAGE_PROBE_TIMEOUT_MS;
        this.#now = options.now ?? (() => Date.now());
        this.#env = options.env ?? process.env;
    }

    get cacheDir(): string {
        return this.#cacheDir;
    }

    getCredentialHash(config: DriverInstanceConfig): string {
        return computeUsageCredentialHash(config, this.#env);
    }

    getCacheFilePath(config: DriverInstanceConfig): string {
        return join(this.#cacheDir, `${this.getCredentialHash(config)}.json`);
    }

    /**
     * Hydrates cached usage state files from disk into memory without triggering any probes.
     */
    async hydrate(): Promise<void> {
        let entries: string[];
        try {
            entries = await readdir(this.#cacheDir);
        } catch {
            return;
        }
        await Promise.all(
            entries
                .filter((name) => name.endsWith(".json"))
                .map(async (name) => {
                    const hash = name.slice(0, -5);
                    try {
                        const raw = await readFile(join(this.#cacheDir, name), "utf8");
                        const parsed = parsePersistedUsageState(JSON.parse(raw) as unknown);
                        if (parsed) {
                            this.#memoryCache.set(hash, parsed);
                        }
                    } catch {
                        // Ignore corrupt or unreadable cache file
                    }
                }),
        );
    }

    /**
     * Synchronously returns cached usage limits (reading from disk on memory miss)
     * with ZERO subprocess or network calls.
     */
    getCachedLimits(config: DriverInstanceConfig): DriverUsageLimits | undefined {
        const hash = this.getCredentialHash(config);
        let state = this.#memoryCache.get(hash);
        if (!state) {
            state = this.#readStateSync(hash);
            if (state) {
                this.#memoryCache.set(hash, state);
            }
        }
        if (!state?.limits) {
            return undefined;
        }
        return attachCooldownMetadata(state.limits, state);
    }

    getCachedQuotaSummary(config: DriverInstanceConfig): string | undefined {
        return formatQuotaSummary(this.getCachedLimits(config));
    }

    /**
     * Layer A: Passive zero-request ingestion from turn stream `rate_limit_update` events.
     */
    async recordPassiveUpdate(
        config: DriverInstanceConfig,
        incoming: DriverUsageLimits,
    ): Promise<PassiveUsageUpdateResult> {
        const hash = this.getCredentialHash(config);
        return await this.#withHashLock(hash, async () => {
            const existing = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            const nowIso = new Date(this.#now()).toISOString();

            const prevLimits = existing?.limits;
            const mergedWindows = mergeUsageWindows(prevLimits?.windows ?? [], incoming.windows);
            const nextAccountEmail = incoming.accountEmail ?? prevLimits?.accountEmail;
            const nextMessage = incoming.message ?? prevLimits?.message;
            const nextUnsupported =
                mergedWindows.length > 0
                    ? false
                    : (incoming.unsupported ?? prevLimits?.unsupported);

            const unchanged =
                prevLimits !== undefined &&
                areWindowsMeaningfullyEqual(prevLimits.windows, mergedWindows) &&
                prevLimits.accountEmail === nextAccountEmail &&
                prevLimits.message === nextMessage &&
                prevLimits.unsupported === nextUnsupported;

            if (unchanged && prevLimits !== undefined) {
                const attached = attachCooldownMetadata(prevLimits, existing!);
                return {
                    changed: false,
                    limits: attached,
                    ...(formatQuotaSummary(attached) !== undefined
                        ? { quotaSummary: formatQuotaSummary(attached) }
                        : {}),
                };
            }

            const checkedAt = incoming.checkedAt || nowIso;
            const nextLimits: DriverUsageLimits = {
                checkedAt,
                ...(existing?.nextAllowedAt !== undefined
                    ? { nextAllowedAt: existing.nextAllowedAt }
                    : {}),
                ...(existing?.backoffUntil !== undefined
                    ? { backoffUntil: existing.backoffUntil }
                    : {}),
                windows: mergedWindows,
                source: "passive_stream",
                ...(nextUnsupported !== undefined ? { unsupported: nextUnsupported } : {}),
                ...(nextMessage !== undefined ? { message: nextMessage } : {}),
                ...(nextAccountEmail !== undefined ? { accountEmail: nextAccountEmail } : {}),
            };

            const nextState: PersistedUsageState = {
                checkedAt,
                lastSuccessAt: checkedAt,
                ...(existing?.nextAllowedAt !== undefined
                    ? { nextAllowedAt: existing.nextAllowedAt }
                    : {}),
                consecutiveErrors: existing?.consecutiveErrors ?? 0,
                ...(existing?.backoffUntil !== undefined
                    ? { backoffUntil: existing.backoffUntil }
                    : {}),
                limits: nextLimits,
                source: "passive_stream",
            };

            this.#memoryCache.set(hash, nextState);
            await writeAtomicJson0600(join(this.#cacheDir, `${hash}.json`), nextState);

            const quotaSummary = formatQuotaSummary(nextLimits);
            return {
                changed: true,
                limits: nextLimits,
                ...(quotaSummary !== undefined ? { quotaSummary } : {}),
            };
        });
    }

    /**
     * Layer B: Manual-only active usage refresh triggered strictly by `driver.refresh_usage`.
     */
    async refreshUsage(
        config: DriverInstanceConfig,
        driver?: EngineDriver,
        signal?: AbortSignal,
    ): Promise<UsageRefreshResult> {
        const hash = this.getCredentialHash(config);

        if (!config.enabled || !driver?.probeUsage) {
            const existing = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            const nowIso = new Date(this.#now()).toISOString();
            const limits: DriverUsageLimits = {
                checkedAt: nowIso,
                ...(existing?.nextAllowedAt !== undefined
                    ? { nextAllowedAt: existing.nextAllowedAt }
                    : {}),
                ...(existing?.backoffUntil !== undefined
                    ? { backoffUntil: existing.backoffUntil }
                    : {}),
                windows: existing?.limits?.windows ?? [],
                source: "active_probe",
                unsupported: true,
                message: !config.enabled
                    ? "Driver is disabled."
                    : "Driver does not support active usage probing.",
                ...(existing?.limits?.accountEmail !== undefined
                    ? { accountEmail: existing.limits.accountEmail }
                    : {}),
            };
            const quotaSummary = formatQuotaSummary(limits);
            return {
                skipped: true,
                refreshed: false,
                reason: "unsupported",
                limits,
                ...(quotaSummary !== undefined ? { quotaSummary } : {}),
            };
        }

        const existingFlight = this.#inFlight.get(hash);
        if (existingFlight) {
            return await existingFlight;
        }

        const promise = this.#executeRefreshUsage(hash, config, driver, signal).finally(() => {
            if (this.#inFlight.get(hash) === promise) {
                this.#inFlight.delete(hash);
            }
        });
        this.#inFlight.set(hash, promise);
        return await promise;
    }

    async #executeRefreshUsage(
        hash: string,
        config: DriverInstanceConfig,
        driver: EngineDriver,
        signal?: AbortSignal,
    ): Promise<UsageRefreshResult> {
        // Always check disk-persisted state under the per-hash lock BEFORE any probe so cooldown
        // survives restarts and never races with concurrent passive stream updates.
        const gate = await this.#withHashLock(hash, async () => {
            const persisted = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            if (persisted) {
                this.#memoryCache.set(hash, persisted);
            }

            const nowMs = this.#now();
            const nowIso = new Date(nowMs).toISOString();
            const blockedUntilMs = Math.max(
                parseTimestampMs(persisted?.nextAllowedAt),
                parseTimestampMs(persisted?.backoffUntil),
            );

            if (blockedUntilMs > nowMs) {
                const nextAllowedAt = new Date(blockedUntilMs).toISOString();
                const baseLimits: DriverUsageLimits = persisted?.limits ?? {
                    checkedAt: persisted?.checkedAt ?? nowIso,
                    windows: [],
                    source: "active_probe",
                };
                const limits: DriverUsageLimits = {
                    ...baseLimits,
                    nextAllowedAt,
                    ...(persisted?.backoffUntil !== undefined
                        ? { backoffUntil: persisted.backoffUntil }
                        : {}),
                };
                const quotaSummary = formatQuotaSummary(limits);
                const skippedResult: UsageRefreshResult = {
                    skipped: true,
                    refreshed: false,
                    reason: "cooldown",
                    nextAllowedAt,
                    ...(persisted?.backoffUntil !== undefined
                        ? { backoffUntil: persisted.backoffUntil }
                        : {}),
                    limits,
                    ...(quotaSummary !== undefined ? { quotaSummary } : {}),
                };
                return { blocked: true as const, result: skippedResult, probeStartedAtMs: nowMs };
            }

            return { blocked: false as const, probeStartedAtMs: nowMs };
        });

        if (gate.blocked) {
            return gate.result;
        }

        const timeoutController = new AbortController();
        const timer = setTimeout(() => {
            timeoutController.abort(new Error("Usage probe timed out"));
        }, this.#probeTimeoutMs);
        timer.unref?.();

        const onExternalAbort = (): void => {
            timeoutController.abort(signal?.reason);
        };
        signal?.addEventListener("abort", onExternalAbort, { once: true });

        try {
            const probed = await driver.probeUsage!(config, timeoutController.signal);
            return await this.#withHashLock(hash, async () => {
                const latest = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
                const postMs = this.#now();
                const postIso = new Date(postMs).toISOString();

                // Check whether driver returned a soft rate-limit or error payload instead of throwing
                if (probed.windows.length === 0 && !probed.unsupported && probed.message) {
                    if (isRateLimitError(probed.message)) {
                        return await this.#recordErrorStateLocked(
                            hash,
                            latest,
                            probed.message,
                            true,
                        );
                    }
                    if (GENERIC_FAILURE_MESSAGE_PATTERN.test(probed.message)) {
                        return await this.#recordErrorStateLocked(
                            hash,
                            latest,
                            probed.message,
                            false,
                        );
                    }
                }

                const nextAllowedAt = new Date(postMs + this.#cooldownMs).toISOString();
                const probedCheckedAt = probed.checkedAt || postIso;
                const probedCheckedMs = parseTimestampMs(probedCheckedAt);
                const passiveCheckedMs =
                    latest?.limits?.source === "passive_stream"
                        ? parseTimestampMs(latest.limits.checkedAt)
                        : 0;
                const passiveIsNewer =
                    latest?.limits?.source === "passive_stream" &&
                    latest.limits.windows.length > 0 &&
                    passiveCheckedMs > Math.max(gate.probeStartedAtMs, probedCheckedMs);

                const windows = passiveIsNewer
                    ? [...latest.limits!.windows]
                    : probed.windows.length > 0
                      ? [...probed.windows]
                      : [...(latest?.limits?.windows ?? [])];
                const accountEmail = passiveIsNewer
                    ? (latest.limits?.accountEmail ?? probed.accountEmail)
                    : (probed.accountEmail ?? latest?.limits?.accountEmail);
                const checkedAt = passiveIsNewer ? latest.limits!.checkedAt : probedCheckedAt;
                const source: DriverUsageLimits["source"] = passiveIsNewer
                    ? "passive_stream"
                    : "active_probe";

                const limits: DriverUsageLimits = {
                    checkedAt,
                    nextAllowedAt,
                    windows,
                    source,
                    ...(!passiveIsNewer && probed.unsupported !== undefined
                        ? { unsupported: probed.unsupported }
                        : {}),
                    ...(!passiveIsNewer && probed.message !== undefined
                        ? { message: probed.message }
                        : passiveIsNewer && latest.limits?.message !== undefined
                          ? { message: latest.limits.message }
                          : {}),
                    ...(accountEmail !== undefined ? { accountEmail } : {}),
                };

                const nextState: PersistedUsageState = {
                    checkedAt,
                    lastSuccessAt: postIso,
                    nextAllowedAt,
                    consecutiveErrors: 0,
                    limits,
                    source,
                };

                this.#memoryCache.set(hash, nextState);
                await writeAtomicJson0600(join(this.#cacheDir, `${hash}.json`), nextState);

                const quotaSummary = formatQuotaSummary(limits);
                return {
                    skipped: false,
                    refreshed: true,
                    nextAllowedAt,
                    limits,
                    ...(quotaSummary !== undefined ? { quotaSummary } : {}),
                };
            });
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return await this.#withHashLock(hash, async () => {
                const latest = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
                return await this.#recordErrorStateLocked(
                    hash,
                    latest,
                    message,
                    isRateLimitError(error),
                );
            });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onExternalAbort);
        }
    }

    async #withHashLock<T>(hash: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.#hashLocks.get(hash) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tail = previous.catch(() => undefined).then(() => gate);
        this.#hashLocks.set(hash, tail);
        await previous.catch(() => undefined);
        try {
            return await fn();
        } finally {
            release();
            if (this.#hashLocks.get(hash) === tail) {
                this.#hashLocks.delete(hash);
            }
        }
    }

    async #recordErrorStateLocked(
        hash: string,
        persisted: PersistedUsageState | undefined,
        errorMessage: string,
        rateLimited: boolean,
    ): Promise<UsageRefreshResult> {
        const nowMs = this.#now();
        const nowIso = new Date(nowMs).toISOString();
        const consecutiveErrors = (persisted?.consecutiveErrors ?? 0) + 1;

        let nextAllowedAt: string;
        let backoffUntil: string | undefined;

        if (rateLimited) {
            const idx = Math.min(consecutiveErrors - 1, this.#backoffScheduleMs.length - 1);
            const backoffMs = this.#backoffScheduleMs[idx] ?? RATE_LIMIT_BACKOFF_SCHEDULE_MS[0]!;
            backoffUntil = new Date(nowMs + backoffMs).toISOString();
            nextAllowedAt = new Date(
                Math.max(nowMs + this.#errorCooldownMs, nowMs + backoffMs),
            ).toISOString();
        } else {
            nextAllowedAt = new Date(nowMs + this.#errorCooldownMs).toISOString();
            backoffUntil = persisted?.backoffUntil;
        }

        // Preserve last good limits.windows on any error!
        const preservedWindows = persisted?.limits?.windows ?? [];
        const limits: DriverUsageLimits = {
            checkedAt: nowIso,
            nextAllowedAt,
            ...(backoffUntil !== undefined ? { backoffUntil } : {}),
            windows: preservedWindows,
            source: persisted?.limits?.source ?? "active_probe",
            message: errorMessage,
            ...(persisted?.limits?.accountEmail !== undefined
                ? { accountEmail: persisted.limits.accountEmail }
                : {}),
        };

        const nextState: PersistedUsageState = {
            checkedAt: nowIso,
            ...(persisted?.lastSuccessAt !== undefined
                ? { lastSuccessAt: persisted.lastSuccessAt }
                : {}),
            nextAllowedAt,
            consecutiveErrors,
            ...(backoffUntil !== undefined ? { backoffUntil } : {}),
            limits,
            source: limits.source,
        };

        this.#memoryCache.set(hash, nextState);
        await writeAtomicJson0600(join(this.#cacheDir, `${hash}.json`), nextState);

        const quotaSummary = formatQuotaSummary(limits);
        return {
            skipped: false,
            refreshed: false,
            rateLimited,
            nextAllowedAt,
            ...(backoffUntil !== undefined ? { backoffUntil } : {}),
            error: errorMessage,
            limits,
            ...(quotaSummary !== undefined ? { quotaSummary } : {}),
        };
    }

    #readStateSync(hash: string): PersistedUsageState | undefined {
        try {
            const raw = readFileSync(join(this.#cacheDir, `${hash}.json`), "utf8");
            return parsePersistedUsageState(JSON.parse(raw) as unknown);
        } catch {
            return undefined;
        }
    }

    async #readStateAsync(hash: string): Promise<PersistedUsageState | undefined> {
        try {
            const raw = await readFile(join(this.#cacheDir, `${hash}.json`), "utf8");
            return parsePersistedUsageState(JSON.parse(raw) as unknown);
        } catch {
            return undefined;
        }
    }
}
