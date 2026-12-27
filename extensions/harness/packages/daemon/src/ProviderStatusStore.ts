import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    formatErrorMessage,
    isRecord,
    KeyedLockMap,
    SingleFlightMap,
    type DriverHealthStatus,
    type DriverRegistry,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { orderDriverStatuses, type EventStore } from "./EventStore.js";
import {
    formatQuotaSummary,
    writeAtomicJson0600,
    type UsageQuotaManager,
} from "./UsageQuotaManager.js";

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_MODELS_REFRESH_TIMEOUT_MS = 35_000;
export const DEFAULT_BACKGROUND_REFRESH_DELAY_MS = 300;
const MAX_TRANSIENT_FAILURE_RETENTION = 2;
const EMPTY_CAPABILITIES = Object.fromEntries(
    "streaming thinking resume steer followUp fork rollbackConversation approvalInterception mcpInjection disableBuiltinTools modelSelection"
        .split(" ")
        .map((k) => [k, false]),
) as unknown as C.DriverCapabilities;
export interface DiscoveredDriverMetadata {
    readonly models?: readonly C.ModelDescriptor[];
    readonly modes?: readonly C.ApprovalProfile[];
    readonly commands?: readonly C.SlashCommandDescriptor[];
    readonly contextWindow?: number;
    readonly activeModelId?: string;
}
export interface ProviderStatusStoreOptions {
    readonly dataDir: string;
    readonly store: EventStore;
    readonly registry: DriverRegistry;
    readonly usageQuota: UsageQuotaManager;
    readonly probeTimeoutMs?: number;
    readonly modelsRefreshTimeoutMs?: number;
    readonly backgroundRefreshDelayMs?: number;
    readonly onDriversUpdated?: (drivers: readonly C.DriverStatusEntry[]) => void;
}
export function toSafeProviderId(driverInstanceId: string): string {
    if (
        /^[A-Za-z0-9._-]{1,80}$/u.test(driverInstanceId) &&
        driverInstanceId !== "." &&
        driverInstanceId !== ".."
    )
        return driverInstanceId;
    return `${driverInstanceId.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 48) || "provider"}-${createHash("sha256").update(driverInstanceId).digest("hex").slice(0, 12)}`;
}
export const isCorrelated = (
    entry: C.DriverStatusEntry | undefined,
    config: C.DriverInstanceConfig,
): entry is C.DriverStatusEntry =>
    entry !== undefined && entry.config.id === config.id && entry.config.driver === config.driver;
const stripSecrets = ({
    extraEnv: _omitted,
    ...safe
}: C.DriverInstanceConfig): C.DriverInstanceConfig => safe;
const parseCachedEntry = (raw: unknown): C.DriverStatusEntry | undefined =>
    isRecord(raw) &&
    isRecord(raw.config) &&
    isRecord(raw.capabilities) &&
    typeof raw.config.id === "string" &&
    typeof raw.config.name === "string" &&
    typeof raw.config.driver === "string" &&
    typeof raw.config.enabled === "boolean" &&
    typeof raw.available === "boolean"
        ? (raw as unknown as C.DriverStatusEntry)
        : undefined;
function buildConfigModels(
    config: C.DriverInstanceConfig,
): readonly C.ModelDescriptor[] | undefined {
    const ids = new Set<string>();
    const models: C.ModelDescriptor[] = [];
    for (const [raw, isDefault] of [
        [config.model, true],
        ...(config.models ?? []).map((m) => [m, false] as const),
    ] as const) {
        const id = raw?.trim();
        if (id && !ids.has(id)) {
            ids.add(id);
            models.push(isDefault ? { id, isDefault: true } : { id });
        }
    }
    return models.length ? models : undefined;
}
function mergeModels(
    existing?: readonly C.ModelDescriptor[],
    incoming?: readonly C.ModelDescriptor[],
    preserveExistingContextWindow = false,
): readonly C.ModelDescriptor[] | undefined {
    if (!incoming?.length) return existing?.length ? existing : undefined;
    if (!existing?.length) return [...incoming];
    const map = new Map(existing.map((m) => [m.id, { ...m }]));
    for (const m of incoming) {
        const prev = map.get(m.id);
        if (!prev) {
            map.set(m.id, { ...m });
            continue;
        }
        const contextWindow = preserveExistingContextWindow
            ? (prev.contextWindow ?? m.contextWindow)
            : (m.contextWindow ?? prev.contextWindow);
        const merged = {
            ...prev,
            ...m,
            ...compactObj({
                reasoningLevels: m.reasoningLevels ?? prev.reasoningLevels,
                defaultEffort: m.defaultEffort ?? prev.defaultEffort,
            }),
        };
        if (contextWindow !== undefined) merged.contextWindow = contextWindow;
        else delete (merged as { contextWindow?: number }).contextWindow;
        map.set(m.id, merged);
    }
    return [...map.values()];
}
export const computeDriverStatusesDigest = (entries: readonly C.DriverStatusEntry[]): string =>
    createHash("sha256")
        .update(
            JSON.stringify(
                entries.map(({ checkedAt: _c, ...rest }) => ({
                    ...rest,
                    config: stripSecrets(rest.config),
                })),
            ),
        )
        .digest("hex");

export class ProviderStatusStore {
    readonly #cacheDir: string;
    readonly #store: EventStore;
    readonly #registry: DriverRegistry;
    readonly #usageQuota: UsageQuotaManager;
    readonly #probeTimeoutMs: number;
    readonly #modelsRefreshTimeoutMs: number;
    readonly #backgroundRefreshDelayMs: number;
    readonly #onDriversUpdated?: (drivers: readonly C.DriverStatusEntry[]) => void;
    readonly #entries = new Map<string, C.DriverStatusEntry>();
    readonly #inFlightProbes = new SingleFlightMap<string, C.DriverStatusEntry>();
    readonly #inFlightModelRefreshes = new SingleFlightMap<string, C.DriverStatusEntry>();
    readonly #consecutiveFailures = new Map<string, number>();
    readonly #persistSeq = new Map<string, number>();
    readonly #persistLocks = new KeyedLockMap<string>();
    readonly #activeProbeControllers = new Set<AbortController>();
    #backgroundRefreshScheduled = false;
    #backgroundTimer?: ReturnType<typeof setTimeout>;
    #closed = false;
    #lastBroadcastDigest?: string;
    constructor(options: ProviderStatusStoreOptions) {
        this.#cacheDir = join(options.dataDir, "cache", "providers");
        this.#store = options.store;
        this.#registry = options.registry;
        this.#usageQuota = options.usageQuota;
        this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROVIDER_PROBE_TIMEOUT_MS;
        this.#modelsRefreshTimeoutMs =
            options.modelsRefreshTimeoutMs ?? DEFAULT_MODELS_REFRESH_TIMEOUT_MS;
        this.#backgroundRefreshDelayMs =
            options.backgroundRefreshDelayMs ?? DEFAULT_BACKGROUND_REFRESH_DELAY_MS;
        this.#onDriversUpdated = options.onDriversUpdated;
    }
    get cacheDir(): string {
        return this.#cacheDir;
    }
    getCacheFilePath = (driverInstanceId: string): string =>
        join(this.#cacheDir, `${toSafeProviderId(driverInstanceId)}.json`);
    async hydrate(): Promise<C.DriverStatusEntry[]> {
        await this.#usageQuota.hydrate();
        await Promise.all(
            this.#store.listDriverConfigs().map(async (c) => {
                const loaded = await this.#readCachedEntry(c);
                if (loaded) this.#entries.set(c.id, this.#attachUsage(loaded, c));
            }),
        );
        const ordered = this.getStatuses();
        this.#lastBroadcastDigest = computeDriverStatusesDigest(ordered);
        return ordered;
    }
    getStatuses = (): C.DriverStatusEntry[] =>
        orderDriverStatuses(
            this.#store.listDriverConfigs().map((c) => this.#fromCacheOrFallback(c)),
        );
    getStatus = (id: string): C.DriverStatusEntry | undefined => {
        const c = this.#store.getDriverConfig(id);
        return c ? this.#fromCacheOrFallback(c) : undefined;
    };
    invalidateMemoryCache(): void {
        this.#entries.clear();
        this.#consecutiveFailures.clear();
    }
    scheduleBackgroundRefresh(delayMs = this.#backgroundRefreshDelayMs): void {
        if (this.#closed || this.#backgroundRefreshScheduled) return;
        this.#backgroundRefreshScheduled = true;
        this.#backgroundTimer = setTimeout(
            () => {
                this.#backgroundTimer = undefined;
                if (!this.#closed) void this.probeAllEnabled().catch(() => undefined);
            },
            Math.max(0, delayMs),
        );
        this.#backgroundTimer.unref?.();
    }
    async probeInstance(
        driverInstanceId: string,
        signal?: AbortSignal,
    ): Promise<C.DriverStatusEntry> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) throw new Error(`Driver instance "${driverInstanceId}" not found.`);
        if (!config.enabled) {
            const disabled = this.#buildDisabled(config);
            await this.#saveEntry(disabled);
            this.#broadcastIfChanged();
            return disabled;
        }
        const result = await this.#inFlightProbes.run(config.id, () =>
            this.#executeProbe(config, signal),
        );
        this.#broadcastIfChanged();
        return result;
    }
    async probeAllEnabled(signal?: AbortSignal): Promise<C.DriverStatusEntry[]> {
        await Promise.all(
            this.#store.listDriverConfigs().map(async (config) => {
                if (!config.enabled) this.#entries.set(config.id, this.#buildDisabled(config));
                else
                    await this.#inFlightProbes.run(config.id, () =>
                        this.#executeProbe(config, signal),
                    );
            }),
        );
        const ordered = this.getStatuses();
        this.#broadcastIfChanged(ordered);
        return ordered;
    }
    async deleteInstance(driverInstanceId: string): Promise<void> {
        this.#entries.delete(driverInstanceId);
        this.#consecutiveFailures.delete(driverInstanceId);
        const seq = (this.#persistSeq.get(driverInstanceId) ?? 0) + 1;
        this.#persistSeq.set(driverInstanceId, seq);
        const filePath = this.getCacheFilePath(driverInstanceId);
        await this.#enqueuePersist(driverInstanceId, async () => {
            if (this.#persistSeq.get(driverInstanceId) === seq)
                await unlink(filePath).catch(() => undefined);
        });
        this.#broadcastIfChanged();
    }
    async refreshModels(
        driverInstanceId: string,
        signal?: AbortSignal,
    ): Promise<C.DriverStatusEntry> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) throw new Error(`Driver instance "${driverInstanceId}" not found.`);
        const driver = this.#registry.get(config.driver);
        if (!config.enabled || !driver?.refreshModels)
            return await this.probeInstance(driverInstanceId, signal);
        if (this.#closed) return this.#fromCacheOrFallback(config);
        return await this.#inFlightModelRefreshes.run(driverInstanceId, async () => {
            const handle = this.#linkController(signal, this.#modelsRefreshTimeoutMs);
            try {
                const refreshed = await driver.refreshModels!(config, handle.controller.signal);
                const latest = this.#store.getDriverConfig(driverInstanceId) ?? config;
                const base = this.#fromCacheOrFallback(latest);
                const updated = this.#attachUsage(
                    {
                        ...base,
                        config: latest,
                        capabilities: driver.capabilities,
                        checkedAt: new Date().toISOString(),
                        modelsIncomplete: false,
                        ...compactObj({ models: mergeModels(base.models, refreshed, true) }),
                    },
                    latest,
                );
                await this.#saveEntry(updated);
                this.#broadcastIfChanged();
                return updated;
            } finally {
                handle.cleanup();
            }
        });
    }
    async mergeDiscoveredMetadata(
        driverInstanceId: string,
        meta: DiscoveredDriverMetadata,
    ): Promise<C.DriverStatusEntry | undefined> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) return undefined;
        const base = this.#fromCacheOrFallback(config);
        let models = mergeModels(base.models, meta.models);
        if (meta.contextWindow !== undefined) {
            const targetId = meta.activeModelId ?? config.model;
            models = models?.length
                ? models.map((m) =>
                      (targetId ? m.id === targetId : m.isDefault)
                          ? { ...m, contextWindow: meta.contextWindow }
                          : m,
                  )
                : targetId
                  ? [{ id: targetId, contextWindow: meta.contextWindow }]
                  : models;
        }
        const modes =
            base.modes?.length || meta.modes?.length
                ? [...new Set([...(base.modes ?? []), ...(meta.modes ?? [])])]
                : undefined;
        const commands = meta.commands?.length
            ? [
                  ...new Map(
                      [...(base.commands ?? []), ...meta.commands].map((c) => [c.name, c]),
                  ).values(),
              ]
            : base.commands;
        const updated = this.#attachUsage(
            { ...base, config, ...compactObj({ models, modes, commands }) },
            config,
        );
        await this.#saveEntry(updated);
        this.#broadcastIfChanged();
        return updated;
    }
    async applyUsageLimits(
        config: C.DriverInstanceConfig,
        limits: C.DriverUsageLimits,
        quotaSummary?: string,
    ): Promise<void> {
        const hash = this.#usageQuota.getCredentialHash(config);
        const summary = quotaSummary ?? formatQuotaSummary(limits);
        await Promise.all(
            this.#store.listDriverConfigs().map(async (c) => {
                if (c.id !== config.id && this.#usageQuota.getCredentialHash(c) !== hash) return;
                await this.#saveEntry({
                    ...this.#fromCacheOrFallback(c),
                    config: c,
                    usageLimits: limits,
                    ...compactObj({ quotaSummary: summary }),
                });
            }),
        );
        this.#broadcastIfChanged();
    }
    close(): void {
        this.#closed = true;
        if (this.#backgroundTimer !== undefined) {
            clearTimeout(this.#backgroundTimer);
            this.#backgroundTimer = undefined;
        }
        for (const c of this.#activeProbeControllers)
            c.abort(new Error("ProviderStatusStore closed"));
        this.#activeProbeControllers.clear();
    }
    #linkController(external?: AbortSignal, timeoutMs = this.#probeTimeoutMs) {
        const controller = new AbortController();
        this.#activeProbeControllers.add(controller);
        const timer = setTimeout(
            () => controller.abort(new Error(`Provider probe timed out after ${timeoutMs}ms`)),
            timeoutMs,
        );
        timer.unref?.();
        const onAbort = (): void => controller.abort(external?.reason);
        if (external?.aborted) controller.abort(external.reason);
        else external?.addEventListener("abort", onAbort, { once: true });
        return {
            controller,
            cleanup: () => {
                clearTimeout(timer);
                external?.removeEventListener("abort", onAbort);
                this.#activeProbeControllers.delete(controller);
            },
        };
    }
    async #executeProbe(
        config: C.DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<C.DriverStatusEntry> {
        const driver = this.#registry.get(config.driver);
        if (!driver) {
            const missing = this.#buildMissing(config, new Date().toISOString());
            await this.#saveEntry(missing);
            return missing;
        }
        const prev = this.#getCorrelated(config) ?? (await this.#readCachedEntry(config));
        const hasPrevReady = prev !== undefined && (prev.available || prev.status === "ready");
        const handle = this.#linkController(signal);
        const retainWarning = async (
            detail: string,
            installed?: boolean,
        ): Promise<C.DriverStatusEntry> => {
            const retained = this.#attachUsage(
                {
                    ...prev!,
                    config,
                    capabilities: driver.capabilities,
                    available: prev!.available,
                    status: "warning",
                    checkedAt: new Date().toISOString(),
                    detail,
                    ...compactObj({ installed: installed ?? prev!.installed }),
                },
                config,
            );
            await this.#saveEntry(retained);
            return retained;
        };
        try {
            const health = await this.#runDriverProbe(driver, config, handle.controller.signal);
            if (!health.available) {
                const failures = (this.#consecutiveFailures.get(config.id) ?? 0) + 1;
                this.#consecutiveFailures.set(config.id, failures);
                if (
                    hasPrevReady &&
                    health.installed !== false &&
                    failures <= MAX_TRANSIENT_FAILURE_RETENTION
                ) {
                    return await retainWarning(
                        health.detail ??
                            "Provider probe returned unavailable (using cached status)",
                        health.installed,
                    );
                }
            } else this.#consecutiveFailures.delete(config.id);
            const probedModels =
                health.modelDescriptors !== undefined
                    ? [...health.modelDescriptors]
                    : health.models?.map((id) => ({ id }));
            const models = mergeModels(
                mergeModels(buildConfigModels(config), prev?.models),
                probedModels,
                true,
            );
            const auth = health.auth ?? prev?.auth;
            const entry = this.#attachUsage(
                {
                    config,
                    capabilities: driver.capabilities,
                    available: health.available,
                    status: health.status ?? (health.available ? "ready" : "error"),
                    checkedAt: new Date().toISOString(),
                    ...compactObj({
                        installed: health.installed ?? (health.available ? true : prev?.installed),
                        detail: health.detail,
                        version: health.version ?? prev?.version,
                        models,
                        modes: health.modes ? [...health.modes] : prev?.modes,
                        reasoningLevels: health.reasoningLevels
                            ? [...health.reasoningLevels]
                            : prev?.reasoningLevels,
                        commands: health.commands ? [...health.commands] : prev?.commands,
                        skills: health.skills ?? prev?.skills,
                        accountLabel: health.accountLabel ?? auth?.label ?? prev?.accountLabel,
                        quotaSummary: health.quotaSummary,
                        auth,
                        usageLimits: health.usageLimits,
                    }),
                },
                config,
            );
            await this.#saveEntry(entry);
            if (
                !this.#closed &&
                config.enabled &&
                health.available &&
                !entry.models?.length &&
                driver.refreshModels
            ) {
                void this.refreshModels(config.id).catch(() => undefined);
            }
            return entry;
        } catch (error) {
            const message = formatErrorMessage(error);
            const failures = (this.#consecutiveFailures.get(config.id) ?? 0) + 1;
            this.#consecutiveFailures.set(config.id, failures);
            if (hasPrevReady && failures <= MAX_TRANSIENT_FAILURE_RETENTION)
                return await retainWarning(message, prev!.installed);
            const failed = this.#attachUsage(
                {
                    ...(prev ?? {}),
                    config,
                    capabilities: driver.capabilities,
                    available: false,
                    status: "error",
                    checkedAt: new Date().toISOString(),
                    detail: message,
                    ...compactObj({ models: prev?.models ?? buildConfigModels(config) }),
                },
                config,
            );
            await this.#saveEntry(failed);
            return failed;
        } finally {
            handle.cleanup();
        }
    }
    async #runDriverProbe(
        driver: EngineDriver,
        config: C.DriverInstanceConfig,
        signal: AbortSignal,
    ): Promise<DriverHealthStatus> {
        if (signal.aborted)
            throw signal.reason instanceof Error
                ? signal.reason
                : new Error("Provider probe aborted");
        return await new Promise<DriverHealthStatus>((res, rej) => {
            const onAbort = (): void =>
                rej(
                    signal.reason instanceof Error
                        ? signal.reason
                        : new Error("Provider probe timed out"),
                );
            signal.addEventListener("abort", onAbort, { once: true });
            driver.probe(config, signal).then(
                (v) => {
                    signal.removeEventListener("abort", onAbort);
                    res(v);
                },
                (e: unknown) => {
                    signal.removeEventListener("abort", onAbort);
                    rej(e);
                },
            );
        });
    }
    #buildDisabled(config: C.DriverInstanceConfig): C.DriverStatusEntry {
        const prev = this.#getCorrelated(config);
        return this.#attachUsage(
            {
                config,
                capabilities: this.#registry.get(config.driver)?.capabilities ?? EMPTY_CAPABILITIES,
                available: false,
                status: "disabled",
                detail: "Disabled in configuration",
                ...compactObj({
                    installed: prev?.installed,
                    version: prev?.version,
                    models: prev?.models,
                }),
            },
            config,
        );
    }
    #buildMissing(config: C.DriverInstanceConfig, checkedAt?: string): C.DriverStatusEntry {
        return this.#attachUsage(
            {
                config,
                capabilities: EMPTY_CAPABILITIES,
                available: false,
                installed: false,
                status: "error",
                detail: `Driver "${config.driver}" is not registered.`,
                ...compactObj({ checkedAt }),
            },
            config,
        );
    }
    #fromCacheOrFallback(config: C.DriverInstanceConfig): C.DriverStatusEntry {
        if (!config.enabled) return this.#buildDisabled(config);
        const driver = this.#registry.get(config.driver);
        const cached = this.#getCorrelated(config);
        if (cached)
            return this.#attachUsage(
                { ...cached, config, capabilities: driver?.capabilities ?? cached.capabilities },
                config,
            );
        if (!driver) return this.#buildMissing(config);
        return this.#attachUsage(
            {
                config,
                capabilities: driver.capabilities,
                available: false,
                status: "warning",
                modelsIncomplete: true,
                detail: "Checking provider status...",
                ...compactObj({ models: buildConfigModels(config) }),
            },
            config,
        );
    }
    #getCorrelated(config: C.DriverInstanceConfig): C.DriverStatusEntry | undefined {
        const entry = this.#entries.get(config.id);
        return isCorrelated(entry, config) ? entry : undefined;
    }
    #attachUsage(entry: C.DriverStatusEntry, config: C.DriverInstanceConfig): C.DriverStatusEntry {
        const usageLimits = this.#usageQuota.getCachedLimits(config) ?? entry.usageLimits;
        return {
            ...entry,
            ...compactObj({
                usageLimits,
                quotaSummary: formatQuotaSummary(usageLimits) ?? entry.quotaSummary,
            }),
        };
    }
    async #readCachedEntry(
        config: C.DriverInstanceConfig,
    ): Promise<C.DriverStatusEntry | undefined> {
        try {
            const parsed = parseCachedEntry(
                JSON.parse(await readFile(this.getCacheFilePath(config.id), "utf8")) as unknown,
            );
            return isCorrelated(parsed, config)
                ? {
                      ...parsed,
                      config,
                      capabilities:
                          this.#registry.get(config.driver)?.capabilities ?? parsed.capabilities,
                  }
                : undefined;
        } catch {
            return undefined;
        }
    }
    #enqueuePersist(id: string, task: () => Promise<void>): Promise<void> {
        return this.#persistLocks.run(id, task);
    }
    async #saveEntry(entry: C.DriverStatusEntry): Promise<void> {
        this.#entries.set(entry.config.id, entry);
        if (this.#closed) return;
        const id = entry.config.id;
        const seq = (this.#persistSeq.get(id) ?? 0) + 1;
        this.#persistSeq.set(id, seq);
        const sanitized = { ...entry, config: stripSecrets(entry.config) };
        await this.#enqueuePersist(id, async () => {
            if (!this.#closed && this.#persistSeq.get(id) === seq)
                await writeAtomicJson0600(this.getCacheFilePath(id), sanitized).catch(
                    () => undefined,
                );
        });
    }
    #broadcastIfChanged(precomputed?: C.DriverStatusEntry[]): void {
        if (this.#closed) return;
        const ordered = precomputed ?? this.getStatuses();
        const digest = computeDriverStatusesDigest(ordered);
        if (this.#lastBroadcastDigest === digest) return;
        this.#lastBroadcastDigest = digest;
        if (this.#onDriversUpdated) this.#onDriversUpdated(ordered);
        else this.#store.appendEvent({ type: "drivers.updated", drivers: ordered });
    }
}
