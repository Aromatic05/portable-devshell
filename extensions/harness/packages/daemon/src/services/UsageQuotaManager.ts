import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
const { asBoolean, asNumber, asString, compactObj, formatErrorMessage, isRecord } = Core;
export const DEFAULT_USAGE_COOLDOWN_MS = 30 * 60_000;
export const MIN_USAGE_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_USAGE_ERROR_COOLDOWN_MS = 15 * 60_000;
export const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 15_000;
export const RATE_LIMIT_BACKOFF_SCHEDULE_MS: readonly number[] = [30, 60, 120, 240, 360].map(
    (m) => m * 60_000,
);
export interface PersistedUsageState {
    readonly checkedAt?: string;
    readonly lastSuccessAt?: string;
    readonly nextAllowedAt?: string;
    readonly consecutiveErrors: number;
    readonly backoffUntil?: string;
    readonly limits?: C.DriverUsageLimits;
    readonly source?: C.DriverUsageLimits["source"];
}
export interface PassiveUsageUpdateResult {
    readonly changed: boolean;
    readonly limits: C.DriverUsageLimits;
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
    readonly limits: C.DriverUsageLimits;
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
const RATE_LIMIT_RE =
    /\b429\b|too\s+many\s+requests|rate[\s_-]*limit|quota[\s_-]*exceeded|throttl/iu;
const FAILURE_RE =
    /\bfail(?:ed|ure)?\b|\berror\b|\btimeout\b|\btimed\s+out\b|\bdenied\b|\brefused\b|\bunauth(?:orized|enticated)?\b|\babort(?:ed)?\b|\bunavailable\b/iu;
const HOME_ENV_KEYS =
    "HOME XDG_CONFIG_HOME CLAUDE_CONFIG_DIR CODEX_HOME GEMINI_HOME ANTHROPIC_BASE_URL OPENAI_BASE_URL DEVSHELL_HOME".split(
        " ",
    );
const VALID_KINDS = new Set(["session", "weekly", "monthly", "other"]);
const parseTs = (iso?: string) => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) ? ms : 0;
};
export const writeAtomicJson0600 = (filePath: string, payload: unknown): Promise<void> =>
    Core.writeAtomicFile0600(filePath, `${JSON.stringify(payload, null, 2)}\n`);
export function computeUsageCredentialHash(
    config: C.DriverInstanceConfig,
    env: NodeJS.ProcessEnv = process.env,
): string {
    const extraEnv = config.extraEnv ?? {};
    const payload = JSON.stringify({
        driver: config.driver,
        command: config.driver === "acp" ? (config.command?.trim() ?? "") : "",
        apiBaseUrl: config.apiBaseUrl?.trim().replace(/\/+$/u, "").toLowerCase() ?? "",
        envKeys: config.envKeys ? [...config.envKeys].sort() : [],
        extraEnv: Object.entries(extraEnv)
            .filter(([, v]) => v.length > 0)
            .sort(([a], [b]) => a.localeCompare(b)),
        homeEnv: HOME_ENV_KEYS.filter((k) => !(k in extraEnv) && env[k]).map((k) => [k, env[k]!]),
    });
    return createHash("sha256").update(payload).digest("hex");
}
export const isRateLimitError = (err: unknown): boolean =>
    err != null &&
    ((isRecord(err) && (err.status === 429 || err.statusCode === 429)) ||
        RATE_LIMIT_RE.test(formatErrorMessage(err)));
function shortWindowLabel(w: C.UsageQuotaWindow): string {
    const raw = w.label.trim();
    if (/^5[\s-]?h(?:our)?s?(?:\s+(?:session|window|limit))?$/iu.test(raw)) return "5h";
    if (/^(?:7[\s-]?d(?:ay)?s?|weekly)(?:\s+(?:window|limit))?$/iu.test(raw)) return "Weekly";
    return raw || { weekly: "Weekly", session: "5h", monthly: "Monthly", other: w.id }[w.kind];
}
export const formatQuotaSummary = (limits?: C.DriverUsageLimits): string | undefined =>
    limits?.windows.length
        ? limits.windows
              .slice(0, 3)
              .map(
                  (w) =>
                      `${shortWindowLabel(w)} ${Math.max(0, Math.min(100, Math.round(w.remainingPercent)))}% left`,
              )
              .join(" · ")
        : undefined;
function mergeWindows(
    existing: readonly C.UsageQuotaWindow[],
    incoming: readonly C.UsageQuotaWindow[],
): C.UsageQuotaWindow[] {
    if (!incoming.length) return [...existing];
    const map = new Map(existing.map((w) => [w.id, { ...w }]));
    for (const w of incoming) map.set(w.id, { ...w });
    return [...map.values()];
}
const sameWindows = (a: readonly C.UsageQuotaWindow[], b: readonly C.UsageQuotaWindow[]): boolean =>
    a.length === b.length &&
    a.every((l, i) => {
        const r = b[i]!;
        return (
            l.id === r.id &&
            l.kind === r.kind &&
            l.label === r.label &&
            Math.round(l.usedPercent * 10) === Math.round(r.usedPercent * 10) &&
            Math.round(l.remainingPercent * 10) === Math.round(r.remainingPercent * 10) &&
            l.resetsAt === r.resetsAt &&
            l.windowDurationMins === r.windowDurationMins
        );
    });
function parseLimits(raw: unknown): C.DriverUsageLimits | undefined {
    if (!isRecord(raw) || typeof raw.checkedAt !== "string") return undefined;
    const windows: C.UsageQuotaWindow[] = [];
    for (const it of Array.isArray(raw.windows) ? raw.windows : []) {
        if (
            !isRecord(it) ||
            typeof it.id !== "string" ||
            typeof it.label !== "string" ||
            typeof it.usedPercent !== "number" ||
            typeof it.remainingPercent !== "number"
        )
            continue;
        windows.push({
            id: it.id,
            kind:
                typeof it.kind === "string" && VALID_KINDS.has(it.kind)
                    ? (it.kind as C.UsageQuotaWindow["kind"])
                    : "other",
            label: it.label,
            usedPercent: it.usedPercent,
            remainingPercent: it.remainingPercent,
            ...compactObj({
                resetsAt: asString(it.resetsAt),
                windowDurationMins: asNumber(it.windowDurationMins),
            }),
        });
    }
    return {
        checkedAt: raw.checkedAt,
        windows,
        source: raw.source === "passive_stream" ? "passive_stream" : "active_probe",
        ...compactObj({
            nextAllowedAt: asString(raw.nextAllowedAt),
            backoffUntil: asString(raw.backoffUntil),
            unsupported: asBoolean(raw.unsupported),
            message: asString(raw.message),
            accountEmail: asString(raw.accountEmail),
        }),
    };
}
function parseState(raw: unknown): PersistedUsageState | undefined {
    if (!isRecord(raw)) return undefined;
    const ce =
        typeof raw.consecutiveErrors === "number" &&
        Number.isInteger(raw.consecutiveErrors) &&
        raw.consecutiveErrors >= 0
            ? raw.consecutiveErrors
            : 0;
    return {
        consecutiveErrors: ce,
        ...compactObj({
            checkedAt: asString(raw.checkedAt),
            lastSuccessAt: asString(raw.lastSuccessAt),
            nextAllowedAt: asString(raw.nextAllowedAt),
            backoffUntil: asString(raw.backoffUntil),
            limits: parseLimits(raw.limits),
            source:
                raw.source === "passive_stream"
                    ? ("passive_stream" as const)
                    : raw.source === "active_probe"
                      ? ("active_probe" as const)
                      : undefined,
        }),
    };
}
export const usageLimitsToJson = (limits: C.DriverUsageLimits): C.JsonObject =>
    JSON.parse(JSON.stringify(limits)) as C.JsonObject;
export const usageRefreshResultToJson = (
    driverInstanceId: string,
    r: UsageRefreshResult,
): C.JsonValue => JSON.parse(JSON.stringify({ driverInstanceId, ...r })) as C.JsonValue;
const attachCooldown = (
    limits: C.DriverUsageLimits,
    st: PersistedUsageState,
): C.DriverUsageLimits => ({
    ...limits,
    ...compactObj({
        nextAllowedAt: st.nextAllowedAt ?? limits.nextAllowedAt,
        backoffUntil: st.backoffUntil ?? limits.backoffUntil,
    }),
});
export class UsageQuotaManager {
    readonly #cacheDir: string;
    readonly #cooldownMs: number;
    readonly #errorCooldownMs: number;
    readonly #backoffScheduleMs: readonly number[];
    readonly #probeTimeoutMs: number;
    readonly #now: () => number;
    readonly #env: NodeJS.ProcessEnv;
    readonly #memoryCache = new Map<string, PersistedUsageState>();
    readonly #inFlight = new Core.SingleFlightMap<string, UsageRefreshResult>();
    readonly #hashLocks = new Core.KeyedLockMap<string>();
    constructor(opts: UsageQuotaManagerOptions) {
        this.#cacheDir = join(opts.dataDir, "cache", "usage");
        const minCd = Math.max(0, opts.minCooldownMs ?? MIN_USAGE_COOLDOWN_MS);
        this.#cooldownMs = Math.max(opts.cooldownMs ?? DEFAULT_USAGE_COOLDOWN_MS, minCd);
        this.#errorCooldownMs = Math.max(
            opts.errorCooldownMs ?? DEFAULT_USAGE_ERROR_COOLDOWN_MS,
            minCd,
        );
        this.#backoffScheduleMs = opts.backoffScheduleMs?.length
            ? opts.backoffScheduleMs
            : RATE_LIMIT_BACKOFF_SCHEDULE_MS;
        this.#probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_USAGE_PROBE_TIMEOUT_MS;
        this.#now = opts.now ?? (() => Date.now());
        this.#env = opts.env ?? process.env;
    }
    get cacheDir(): string {
        return this.#cacheDir;
    }
    getCredentialHash = (c: C.DriverInstanceConfig): string =>
        computeUsageCredentialHash(c, this.#env);
    getCacheFilePath = (c: C.DriverInstanceConfig): string =>
        join(this.#cacheDir, `${this.getCredentialHash(c)}.json`);
    async hydrate(): Promise<void> {
        const entries = await readdir(this.#cacheDir).catch(() => [] as string[]);
        await Promise.all(
            entries
                .filter((n) => n.endsWith(".json"))
                .map(async (n) => {
                    const parsed = await this.#readStateAsync(n.slice(0, -5));
                    if (parsed) this.#memoryCache.set(n.slice(0, -5), parsed);
                }),
        );
    }
    getCachedLimits(config: C.DriverInstanceConfig): C.DriverUsageLimits | undefined {
        const hash = this.getCredentialHash(config);
        let state = this.#memoryCache.get(hash);
        if (!state) {
            try {
                state = parseState(
                    JSON.parse(
                        readFileSync(join(this.#cacheDir, `${hash}.json`), "utf8"),
                    ) as unknown,
                );
                if (state) this.#memoryCache.set(hash, state);
            } catch {
                /* ignore */
            }
        }
        return state?.limits ? attachCooldown(state.limits, state) : undefined;
    }
    getCachedQuotaSummary = (c: C.DriverInstanceConfig): string | undefined =>
        formatQuotaSummary(this.getCachedLimits(c));
    async recordPassiveUpdate(
        config: C.DriverInstanceConfig,
        incoming: C.DriverUsageLimits,
    ): Promise<PassiveUsageUpdateResult> {
        const hash = this.getCredentialHash(config);
        return this.#hashLocks.run(hash, async () => {
            const ex = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            const prev = ex?.limits;
            const merged = mergeWindows(prev?.windows ?? [], incoming.windows);
            const nextEmail = incoming.accountEmail ?? prev?.accountEmail;
            const nextMsg = incoming.message ?? prev?.message;
            const nextUnsup =
                merged.length > 0 ? false : (incoming.unsupported ?? prev?.unsupported);
            if (
                prev &&
                sameWindows(prev.windows, merged) &&
                prev.accountEmail === nextEmail &&
                prev.message === nextMsg &&
                prev.unsupported === nextUnsup
            ) {
                const attached = attachCooldown(prev, ex!);
                return {
                    changed: false,
                    limits: attached,
                    ...compactObj({ quotaSummary: formatQuotaSummary(attached) }),
                };
            }
            const checkedAt = incoming.checkedAt || new Date(this.#now()).toISOString();
            const limits: C.DriverUsageLimits = {
                checkedAt,
                windows: merged,
                source: "passive_stream",
                ...compactObj({
                    nextAllowedAt: ex?.nextAllowedAt,
                    backoffUntil: ex?.backoffUntil,
                    unsupported: nextUnsup,
                    message: nextMsg,
                    accountEmail: nextEmail,
                }),
            };
            await this.#persist(hash, {
                checkedAt,
                lastSuccessAt: checkedAt,
                consecutiveErrors: ex?.consecutiveErrors ?? 0,
                limits,
                source: "passive_stream",
                ...compactObj({ nextAllowedAt: ex?.nextAllowedAt, backoffUntil: ex?.backoffUntil }),
            });
            return {
                changed: true,
                limits,
                ...compactObj({ quotaSummary: formatQuotaSummary(limits) }),
            };
        });
    }
    async refreshUsage(
        config: C.DriverInstanceConfig,
        driver?: Core.EngineDriver,
        signal?: AbortSignal,
    ): Promise<UsageRefreshResult> {
        const hash = this.getCredentialHash(config);
        if (!config.enabled || !driver?.probeUsage) {
            const ex = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            const limits: C.DriverUsageLimits = {
                checkedAt: new Date(this.#now()).toISOString(),
                windows: ex?.limits?.windows ?? [],
                source: "active_probe",
                unsupported: true,
                message: !config.enabled
                    ? "Driver is disabled."
                    : "Driver does not support active usage probing.",
                ...compactObj({
                    nextAllowedAt: ex?.nextAllowedAt,
                    backoffUntil: ex?.backoffUntil,
                    accountEmail: ex?.limits?.accountEmail,
                }),
            };
            return {
                skipped: true,
                refreshed: false,
                reason: "unsupported",
                limits,
                ...compactObj({ quotaSummary: formatQuotaSummary(limits) }),
            };
        }
        return this.#inFlight.run(hash, () => this.#executeRefresh(hash, config, driver, signal));
    }
    async #executeRefresh(
        hash: string,
        config: C.DriverInstanceConfig,
        driver: Core.EngineDriver,
        signal?: AbortSignal,
    ): Promise<UsageRefreshResult> {
        const gate = await this.#hashLocks.run(hash, async () => {
            const p = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
            if (p) this.#memoryCache.set(hash, p);
            const nowMs = this.#now();
            const until = Math.max(parseTs(p?.nextAllowedAt), parseTs(p?.backoffUntil));
            if (until > nowMs) {
                const nextAllowedAt = new Date(until).toISOString();
                const limits: C.DriverUsageLimits = {
                    ...(p?.limits ?? {
                        checkedAt: p?.checkedAt ?? new Date(nowMs).toISOString(),
                        windows: [],
                        source: "active_probe" as const,
                    }),
                    nextAllowedAt,
                    ...compactObj({ backoffUntil: p?.backoffUntil }),
                };
                return {
                    blocked: true as const,
                    result: {
                        skipped: true,
                        refreshed: false,
                        reason: "cooldown" as const,
                        nextAllowedAt,
                        limits,
                        ...compactObj({
                            backoffUntil: p?.backoffUntil,
                            quotaSummary: formatQuotaSummary(limits),
                        }),
                    },
                    startedAtMs: nowMs,
                };
            }
            return { blocked: false as const, startedAtMs: nowMs };
        });
        if (gate.blocked) return gate.result;
        const ctrl = new AbortController();
        const timer = setTimeout(
            () => ctrl.abort(new Error("Usage probe timed out")),
            this.#probeTimeoutMs,
        );
        timer.unref?.();
        const onAbort = () => ctrl.abort(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
            const probed = await driver.probeUsage!(config, ctrl.signal);
            return await this.#hashLocks.run(hash, async () => {
                const latest = (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash);
                const postMs = this.#now();
                const postIso = new Date(postMs).toISOString();
                if (!probed.windows.length && !probed.unsupported && probed.message) {
                    if (isRateLimitError(probed.message))
                        return this.#recordErrorLocked(hash, latest, probed.message, true);
                    if (FAILURE_RE.test(probed.message))
                        return this.#recordErrorLocked(hash, latest, probed.message, false);
                }
                const nextAllowedAt = new Date(postMs + this.#cooldownMs).toISOString();
                const probedAt = probed.checkedAt || postIso;
                const passiveNewer =
                    latest?.limits?.source === "passive_stream" &&
                    latest.limits.windows.length > 0 &&
                    parseTs(latest.limits.checkedAt) >
                        Math.max(gate.startedAtMs, parseTs(probedAt));
                const windows = passiveNewer
                    ? [...latest.limits!.windows]
                    : probed.windows.length
                      ? [...probed.windows]
                      : [...(latest?.limits?.windows ?? [])];
                const accountEmail = passiveNewer
                    ? (latest.limits?.accountEmail ?? probed.accountEmail)
                    : (probed.accountEmail ?? latest?.limits?.accountEmail);
                const checkedAt = passiveNewer ? latest.limits!.checkedAt : probedAt;
                const source: C.DriverUsageLimits["source"] = passiveNewer
                    ? "passive_stream"
                    : "active_probe";
                const limits: C.DriverUsageLimits = {
                    checkedAt,
                    nextAllowedAt,
                    windows,
                    source,
                    ...compactObj({
                        unsupported: passiveNewer ? undefined : probed.unsupported,
                        message: passiveNewer ? latest.limits?.message : probed.message,
                        accountEmail,
                    }),
                };
                await this.#persist(hash, {
                    checkedAt,
                    lastSuccessAt: postIso,
                    nextAllowedAt,
                    consecutiveErrors: 0,
                    limits,
                    source,
                });
                return {
                    skipped: false,
                    refreshed: true,
                    nextAllowedAt,
                    limits,
                    ...compactObj({ quotaSummary: formatQuotaSummary(limits) }),
                };
            });
        } catch (error) {
            return await this.#hashLocks.run(hash, async () =>
                this.#recordErrorLocked(
                    hash,
                    (await this.#readStateAsync(hash)) ?? this.#memoryCache.get(hash),
                    formatErrorMessage(error),
                    isRateLimitError(error),
                ),
            );
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        }
    }
    async #persist(hash: string, state: PersistedUsageState): Promise<void> {
        this.#memoryCache.set(hash, state);
        await writeAtomicJson0600(join(this.#cacheDir, `${hash}.json`), state);
    }
    async #recordErrorLocked(
        hash: string,
        p: PersistedUsageState | undefined,
        message: string,
        rateLimited: boolean,
    ): Promise<UsageRefreshResult> {
        const nowMs = this.#now();
        const nowIso = new Date(nowMs).toISOString();
        const consecutiveErrors = (p?.consecutiveErrors ?? 0) + 1;
        const backoffMs = rateLimited
            ? (this.#backoffScheduleMs[
                  Math.min(consecutiveErrors - 1, this.#backoffScheduleMs.length - 1)
              ] ?? RATE_LIMIT_BACKOFF_SCHEDULE_MS[0]!)
            : 0;
        const backoffUntil = rateLimited
            ? new Date(nowMs + backoffMs).toISOString()
            : p?.backoffUntil;
        const nextAllowedAt = new Date(
            nowMs + Math.max(this.#errorCooldownMs, backoffMs),
        ).toISOString();
        const limits: C.DriverUsageLimits = {
            checkedAt: nowIso,
            nextAllowedAt,
            windows: p?.limits?.windows ?? [],
            source: p?.limits?.source ?? "active_probe",
            message,
            ...compactObj({ backoffUntil, accountEmail: p?.limits?.accountEmail }),
        };
        await this.#persist(hash, {
            checkedAt: nowIso,
            nextAllowedAt,
            consecutiveErrors,
            limits,
            source: limits.source,
            ...compactObj({ lastSuccessAt: p?.lastSuccessAt, backoffUntil }),
        });
        return {
            skipped: false,
            refreshed: false,
            rateLimited,
            nextAllowedAt,
            error: message,
            limits,
            ...compactObj({ backoffUntil, quotaSummary: formatQuotaSummary(limits) }),
        };
    }
    async #readStateAsync(hash: string): Promise<PersistedUsageState | undefined> {
        try {
            return parseState(
                JSON.parse(await readFile(join(this.#cacheDir, `${hash}.json`), "utf8")) as unknown,
            );
        } catch {
            return undefined;
        }
    }
}
