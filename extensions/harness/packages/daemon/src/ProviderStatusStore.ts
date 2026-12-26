import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type {
    ApprovalProfile,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverStatusEntry,
    DriverUsageLimits,
    ModelDescriptor,
    SlashCommandDescriptor,
} from "@portable-devshell/harness-contracts";
import type {
    DriverHealthStatus,
    DriverRegistry,
    EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { orderDriverStatuses, type EventStore } from "./EventStore.js";
import { formatQuotaSummary, type UsageQuotaManager } from "./UsageQuotaManager.js";

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 15_000;
export const DEFAULT_MODELS_REFRESH_TIMEOUT_MS = 35_000;
export const DEFAULT_BACKGROUND_REFRESH_DELAY_MS = 300;
const MAX_TRANSIENT_FAILURE_RETENTION = 2;

const EMPTY_CAPABILITIES: DriverCapabilities = {
    streaming: false,
    thinking: false,
    resume: false,
    steer: false,
    followUp: false,
    fork: false,
    rollbackConversation: false,
    approvalInterception: false,
    mcpInjection: false,
    disableBuiltinTools: false,
    modelSelection: false,
};

export interface DiscoveredDriverMetadata {
    readonly models?: readonly ModelDescriptor[];
    readonly modes?: readonly ApprovalProfile[];
    readonly commands?: readonly SlashCommandDescriptor[];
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
    readonly onDriversUpdated?: (drivers: readonly DriverStatusEntry[]) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Computes a collision-free safe filename stem for a driverInstanceId.
 */
export function toSafeProviderId(driverInstanceId: string): string {
    if (
        /^[A-Za-z0-9._-]{1,80}$/u.test(driverInstanceId) &&
        driverInstanceId !== "." &&
        driverInstanceId !== ".."
    ) {
        return driverInstanceId;
    }
    const prefix = driverInstanceId.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 48) || "provider";
    const suffix = createHash("sha256").update(driverInstanceId).digest("hex").slice(0, 12);
    return `${prefix}-${suffix}`;
}

/**
 * Validates that a cached DriverStatusEntry belongs to the given DriverInstanceConfig.
 */
export function isCorrelated(
    entry: DriverStatusEntry | undefined,
    config: DriverInstanceConfig,
): entry is DriverStatusEntry {
    return (
        entry !== undefined &&
        entry.config.id === config.id &&
        entry.config.driver === config.driver
    );
}

/**
 * Strips extraEnv before writing provider snapshots to disk so raw secrets or API keys
 * never leak into cache files. Live config from EventStore is always re-attached on read.
 */
function sanitizeConfigForDisk(config: DriverInstanceConfig): DriverInstanceConfig {
    const { extraEnv: _omitted, ...safeRest } = config;
    return safeRest;
}

function sanitizeEntryForDisk(entry: DriverStatusEntry): DriverStatusEntry {
    return {
        ...entry,
        config: sanitizeConfigForDisk(entry.config),
    };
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

function parseCachedEntry(raw: unknown): DriverStatusEntry | undefined {
    if (!isRecord(raw) || !isRecord(raw.config) || !isRecord(raw.capabilities)) {
        return undefined;
    }
    if (
        typeof raw.config.id !== "string" ||
        typeof raw.config.name !== "string" ||
        typeof raw.config.driver !== "string" ||
        typeof raw.config.enabled !== "boolean" ||
        typeof raw.available !== "boolean"
    ) {
        return undefined;
    }
    return raw as unknown as DriverStatusEntry;
}

function buildConfigModels(config: DriverInstanceConfig): readonly ModelDescriptor[] | undefined {
    const ids = new Set<string>();
    const models: ModelDescriptor[] = [];
    if (config.model && config.model.trim().length > 0) {
        const id = config.model.trim();
        ids.add(id);
        models.push({ id, isDefault: true });
    }
    if (config.models) {
        for (const rawId of config.models) {
            const id = rawId.trim();
            if (id.length === 0 || ids.has(id)) continue;
            ids.add(id);
            models.push({ id });
        }
    }
    return models.length > 0 ? models : undefined;
}

function mergeModelDescriptors(
    existing: readonly ModelDescriptor[] | undefined,
    incoming: readonly ModelDescriptor[] | undefined,
): readonly ModelDescriptor[] | undefined {
    if ((!existing || existing.length === 0) && (!incoming || incoming.length === 0)) {
        return undefined;
    }
    if (!incoming || incoming.length === 0) {
        return existing;
    }
    if (!existing || existing.length === 0) {
        return [...incoming];
    }

    const byId = new Map<string, ModelDescriptor>();
    const order: string[] = [];

    for (const model of existing) {
        byId.set(model.id, { ...model });
        order.push(model.id);
    }

    for (const model of incoming) {
        const prev = byId.get(model.id);
        if (prev) {
            byId.set(model.id, {
                ...prev,
                ...model,
                ...(model.contextWindow !== undefined
                    ? { contextWindow: model.contextWindow }
                    : prev.contextWindow !== undefined
                      ? { contextWindow: prev.contextWindow }
                      : {}),
                ...(model.reasoningLevels !== undefined
                    ? { reasoningLevels: model.reasoningLevels }
                    : prev.reasoningLevels !== undefined
                      ? { reasoningLevels: prev.reasoningLevels }
                      : {}),
                ...(model.defaultEffort !== undefined
                    ? { defaultEffort: model.defaultEffort }
                    : prev.defaultEffort !== undefined
                      ? { defaultEffort: prev.defaultEffort }
                      : {}),
            });
        } else {
            byId.set(model.id, { ...model });
            order.push(model.id);
        }
    }

    return order.map((id) => byId.get(id)!);
}

function mergeCommands(
    existing: readonly SlashCommandDescriptor[] | undefined,
    incoming: readonly SlashCommandDescriptor[] | undefined,
): readonly SlashCommandDescriptor[] | undefined {
    if ((!existing || existing.length === 0) && (!incoming || incoming.length === 0)) {
        return undefined;
    }
    if (!incoming || incoming.length === 0) {
        return existing;
    }
    if (!existing || existing.length === 0) {
        return [...incoming];
    }
    const byName = new Map<string, SlashCommandDescriptor>();
    const order: string[] = [];
    for (const cmd of existing) {
        byName.set(cmd.name, cmd);
        order.push(cmd.name);
    }
    for (const cmd of incoming) {
        if (!byName.has(cmd.name)) {
            order.push(cmd.name);
        }
        byName.set(cmd.name, cmd);
    }
    return order.map((name) => byName.get(name)!);
}

function mergeModes(
    existing: readonly string[] | undefined,
    incoming: readonly string[] | undefined,
): readonly string[] | undefined {
    if ((!existing || existing.length === 0) && (!incoming || incoming.length === 0)) {
        return undefined;
    }
    const set = new Set<string>([...(existing ?? []), ...(incoming ?? [])]);
    return [...set];
}

function extractModelsFromHealth(
    health: DriverHealthStatus,
): readonly ModelDescriptor[] | undefined {
    if (health.modelDescriptors !== undefined) {
        return [...health.modelDescriptors];
    }
    if (health.models !== undefined) {
        return health.models.map((id) => ({ id }));
    }
    return undefined;
}

/**
 * Computes a stable SHA-256 digest of ordered DriverStatusEntry[], excluding volatile
 * top-level `checkedAt` timestamps so unchanged probes suppress redundant broadcasts.
 */
export function computeDriverStatusesDigest(entries: readonly DriverStatusEntry[]): string {
    const canonical = entries.map((entry) => {
        const { checkedAt: _volatileCheckedAt, ...stableEntry } = entry;
        return {
            ...stableEntry,
            config: sanitizeConfigForDisk(entry.config),
        };
    });
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Persistent per-instance disk cache & non-blocking single-flight provider status store.
 *
 * - Hydrates disk snapshots under `<dataDir>/cache/providers/<safeId>.json` in `<1ms` at startup.
 * - Never blocks `getShellSnapshot()` on CLI subprocess spawns.
 * - Single-flight per-instance probe map prevents stampeding CLIs.
 * - Retains last known good models/version/commands/auth/usageLimits on transient probe failure.
 * - Digest-gated broadcast emits `drivers.updated` only when status meaningfully changes.
 */
export class ProviderStatusStore {
    readonly #cacheDir: string;
    readonly #store: EventStore;
    readonly #registry: DriverRegistry;
    readonly #usageQuota: UsageQuotaManager;
    readonly #probeTimeoutMs: number;
    readonly #modelsRefreshTimeoutMs: number;
    readonly #backgroundRefreshDelayMs: number;
    readonly #onDriversUpdated?: (drivers: readonly DriverStatusEntry[]) => void;

    readonly #entries = new Map<string, DriverStatusEntry>();
    readonly #inFlightProbes = new Map<string, Promise<DriverStatusEntry>>();
    readonly #inFlightModelRefreshes = new Map<string, Promise<DriverStatusEntry>>();
    readonly #consecutiveFailures = new Map<string, number>();
    readonly #persistSeq = new Map<string, number>();
    readonly #persistChains = new Map<string, Promise<void>>();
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

    getCacheFilePath(driverInstanceId: string): string {
        return join(this.#cacheDir, `${toSafeProviderId(driverInstanceId)}.json`);
    }

    /**
     * Hydrates cached snapshots for all configured drivers from disk into memory.
     * NEVER spawns any CLI subprocesses or usage probes.
     */
    async hydrate(): Promise<DriverStatusEntry[]> {
        await this.#usageQuota.hydrate();
        const configs = this.#store.listDriverConfigs();
        await Promise.all(
            configs.map(async (config) => {
                const loaded = await this.#readCachedEntry(config);
                if (loaded) {
                    this.#entries.set(config.id, this.#attachUsage(loaded, config));
                }
            }),
        );
        const ordered = this.getStatuses();
        this.#lastBroadcastDigest = computeDriverStatusesDigest(ordered);
        return ordered;
    }

    /**
     * Returns ordered DriverStatusEntry[] immediately from memory/hydrated cache
     * without blocking on any CLI subprocess spawns.
     */
    getStatuses(): DriverStatusEntry[] {
        const configs = this.#store.listDriverConfigs();
        const entries = configs.map((config) => this.#buildEntryFromCacheOrFallback(config));
        return orderDriverStatuses(entries);
    }

    getStatus(driverInstanceId: string): DriverStatusEntry | undefined {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) return undefined;
        return this.#buildEntryFromCacheOrFallback(config);
    }

    invalidateMemoryCache(): void {
        this.#entries.clear();
        this.#consecutiveFailures.clear();
    }

    /**
     * Schedules a single non-blocking background refresh pass after startup using a `.unref()`
     * timer. Probes ONLY enabled drivers (health + config-first models + commands) and
     * performs ZERO usage probes.
     */
    scheduleBackgroundRefresh(delayMs = this.#backgroundRefreshDelayMs): void {
        if (this.#closed || this.#backgroundRefreshScheduled) {
            return;
        }
        this.#backgroundRefreshScheduled = true;

        const runPass = (): void => {
            this.#backgroundTimer = undefined;
            if (this.#closed) return;
            void this.probeAllEnabled().catch(() => undefined);
        };

        if (delayMs <= 0) {
            const timer = setTimeout(runPass, 0);
            timer.unref?.();
            this.#backgroundTimer = timer;
        } else {
            const timer = setTimeout(runPass, delayMs);
            timer.unref?.();
            this.#backgroundTimer = timer;
        }
    }

    /**
     * Probes a single driver instance with single-flight deduplication,
     * persists atomically to disk, and emits `drivers.updated` if digest changed.
     */
    async probeInstance(
        driverInstanceId: string,
        signal?: AbortSignal,
    ): Promise<DriverStatusEntry> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) {
            throw new Error(`Driver instance "${driverInstanceId}" not found.`);
        }

        if (!config.enabled) {
            const disabledEntry = this.#buildDisabledEntry(config);
            this.#entries.set(config.id, disabledEntry);
            await this.#persistEntry(disabledEntry);
            this.#broadcastIfDigestChanged();
            return disabledEntry;
        }

        const existingFlight = this.#inFlightProbes.get(driverInstanceId);
        if (existingFlight) {
            return await existingFlight;
        }

        const probePromise = this.#executeSingleProbe(config, signal).finally(() => {
            if (this.#inFlightProbes.get(driverInstanceId) === probePromise) {
                this.#inFlightProbes.delete(driverInstanceId);
            }
        });
        this.#inFlightProbes.set(driverInstanceId, probePromise);
        const result = await probePromise;
        this.#broadcastIfDigestChanged();
        return result;
    }

    /**
     * Probes ONLY enabled drivers (using per-instance single-flight locks),
     * updates cache + disk, and broadcasts `drivers.updated` once if digest changed.
     */
    async probeAllEnabled(signal?: AbortSignal): Promise<DriverStatusEntry[]> {
        const configs = this.#store.listDriverConfigs();
        await Promise.all(
            configs.map(async (config) => {
                if (!config.enabled) {
                    const disabledEntry = this.#buildDisabledEntry(config);
                    this.#entries.set(config.id, disabledEntry);
                    return;
                }
                const existingFlight = this.#inFlightProbes.get(config.id);
                if (existingFlight) {
                    await existingFlight;
                    return;
                }
                const probePromise = this.#executeSingleProbe(config, signal).finally(() => {
                    if (this.#inFlightProbes.get(config.id) === probePromise) {
                        this.#inFlightProbes.delete(config.id);
                    }
                });
                this.#inFlightProbes.set(config.id, probePromise);
                await probePromise;
            }),
        );
        const ordered = this.getStatuses();
        this.#broadcastIfDigestChanged(ordered);
        return ordered;
    }

    /**
     * Deletes a driver instance from in-memory cache and removes its disk cache file.
     */
    async deleteInstance(driverInstanceId: string): Promise<void> {
        this.#entries.delete(driverInstanceId);
        this.#consecutiveFailures.delete(driverInstanceId);
        const nextSeq = (this.#persistSeq.get(driverInstanceId) ?? 0) + 1;
        this.#persistSeq.set(driverInstanceId, nextSeq);
        const filePath = this.getCacheFilePath(driverInstanceId);
        await this.#enqueuePersistTask(driverInstanceId, async () => {
            if (this.#persistSeq.get(driverInstanceId) !== nextSeq) {
                return;
            }
            await unlink(filePath).catch(() => undefined);
        });
        this.#broadcastIfDigestChanged();
    }

    /**
     * Calls `driver.refreshModels?.(config, signal)` (falling back to `probeInstance`),
     * merges returned ModelDescriptor[] into the cached snapshot, persists to disk,
     * and emits `drivers.updated` if digest changed.
     */
    async refreshModels(
        driverInstanceId: string,
        signal?: AbortSignal,
    ): Promise<DriverStatusEntry> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) {
            throw new Error(`Driver instance "${driverInstanceId}" not found.`);
        }
        const driver = this.#registry.get(config.driver);
        if (!config.enabled || !driver) {
            return await this.probeInstance(driverInstanceId, signal);
        }
        if (!driver.refreshModels) {
            return await this.probeInstance(driverInstanceId, signal);
        }

        if (this.#closed) {
            return this.#buildEntryFromCacheOrFallback(config);
        }

        const existingRefresh = this.#inFlightModelRefreshes.get(driverInstanceId);
        if (existingRefresh) {
            return await existingRefresh;
        }

        const refreshPromise = (async (): Promise<DriverStatusEntry> => {
            const handle = this.#createLinkedProbeController(signal, this.#modelsRefreshTimeoutMs);
            try {
                const refreshedModels = await driver.refreshModels!(
                    config,
                    handle.controller.signal,
                );
                const latestConfig = this.#store.getDriverConfig(driverInstanceId) ?? config;
                const base = this.#buildEntryFromCacheOrFallback(latestConfig);
                const mergedModels = mergeModelDescriptors(base.models, refreshedModels);
                const updated: DriverStatusEntry = this.#attachUsage(
                    {
                        ...base,
                        config: latestConfig,
                        capabilities: driver.capabilities,
                        checkedAt: new Date().toISOString(),
                        modelsIncomplete: false,
                        ...(mergedModels !== undefined ? { models: mergedModels } : {}),
                    },
                    latestConfig,
                );
                this.#entries.set(latestConfig.id, updated);
                await this.#persistEntry(updated);
                this.#broadcastIfDigestChanged();
                return updated;
            } finally {
                this.#releaseProbeController(handle);
            }
        })().finally(() => {
            if (this.#inFlightModelRefreshes.get(driverInstanceId) === refreshPromise) {
                this.#inFlightModelRefreshes.delete(driverInstanceId);
            }
        });

        this.#inFlightModelRefreshes.set(driverInstanceId, refreshPromise);
        return await refreshPromise;
    }

    /**
     * Merges live runtime-discovered metadata (`driver_metadata_discovered`) into the
     * driver's cached snapshot, persists to disk, and emits `drivers.updated` if changed.
     */
    async mergeDiscoveredMetadata(
        driverInstanceId: string,
        meta: DiscoveredDriverMetadata,
    ): Promise<DriverStatusEntry | undefined> {
        const config = this.#store.getDriverConfig(driverInstanceId);
        if (!config) return undefined;

        const base = this.#buildEntryFromCacheOrFallback(config);
        let nextModels = mergeModelDescriptors(base.models, meta.models);
        if (meta.contextWindow !== undefined && nextModels && nextModels.length > 0) {
            const targetId = meta.activeModelId ?? config.model;
            nextModels = nextModels.map((model) => {
                if (
                    (targetId !== undefined && model.id === targetId) ||
                    (targetId === undefined && model.isDefault)
                ) {
                    return { ...model, contextWindow: meta.contextWindow };
                }
                return model;
            });
        } else if (meta.contextWindow !== undefined && (!nextModels || nextModels.length === 0)) {
            const targetId = meta.activeModelId ?? config.model;
            if (targetId) {
                nextModels = [{ id: targetId, contextWindow: meta.contextWindow }];
            }
        }

        const nextModes = mergeModes(base.modes, meta.modes);
        const nextCommands = mergeCommands(base.commands, meta.commands);

        const updated: DriverStatusEntry = this.#attachUsage(
            {
                ...base,
                config,
                ...(nextModels !== undefined ? { models: nextModels } : {}),
                ...(nextModes !== undefined ? { modes: nextModes } : {}),
                ...(nextCommands !== undefined ? { commands: nextCommands } : {}),
            },
            config,
        );

        this.#entries.set(config.id, updated);
        await this.#persistEntry(updated);
        this.#broadcastIfDigestChanged();
        return updated;
    }

    /**
     * Attaches updated usageLimits & quotaSummary onto the target driver instance AND
     * any sibling instances sharing the same credential hash, persists to disk, and
     * emits `drivers.updated` if digest changed.
     */
    async applyUsageLimits(
        config: DriverInstanceConfig,
        limits: DriverUsageLimits,
        quotaSummary?: string,
    ): Promise<void> {
        const targetHash = this.#usageQuota.getCredentialHash(config);
        const resolvedSummary = quotaSummary ?? formatQuotaSummary(limits);
        const configs = this.#store.listDriverConfigs();

        await Promise.all(
            configs.map(async (candidate) => {
                if (
                    candidate.id !== config.id &&
                    this.#usageQuota.getCredentialHash(candidate) !== targetHash
                ) {
                    return;
                }
                const base = this.#buildEntryFromCacheOrFallback(candidate);
                const updated: DriverStatusEntry = {
                    ...base,
                    config: candidate,
                    usageLimits: limits,
                    ...(resolvedSummary !== undefined ? { quotaSummary: resolvedSummary } : {}),
                };
                this.#entries.set(candidate.id, updated);
                await this.#persistEntry(updated);
            }),
        );
        this.#broadcastIfDigestChanged();
    }

    close(): void {
        this.#closed = true;
        if (this.#backgroundTimer !== undefined) {
            clearTimeout(this.#backgroundTimer);
            this.#backgroundTimer = undefined;
        }
        for (const controller of this.#activeProbeControllers) {
            controller.abort(new Error("ProviderStatusStore closed"));
        }
        this.#activeProbeControllers.clear();
    }

    // ---- Internals ----

    #createLinkedProbeController(
        externalSignal?: AbortSignal,
        timeoutMs = this.#probeTimeoutMs,
    ): {
        controller: AbortController;
        timer: ReturnType<typeof setTimeout>;
        cleanup: () => void;
    } {
        const controller = new AbortController();
        this.#activeProbeControllers.add(controller);

        const timer = setTimeout(() => {
            controller.abort(new Error(`Provider probe timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();

        const onExternalAbort = (): void => {
            controller.abort(externalSignal?.reason);
        };
        if (externalSignal?.aborted) {
            controller.abort(externalSignal.reason);
        } else {
            externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
        }

        return {
            controller,
            timer,
            cleanup: () => {
                clearTimeout(timer);
                externalSignal?.removeEventListener("abort", onExternalAbort);
                this.#activeProbeControllers.delete(controller);
            },
        };
    }

    #releaseProbeController(handle: { cleanup: () => void }): void {
        handle.cleanup();
    }

    async #executeSingleProbe(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverStatusEntry> {
        const driver = this.#registry.get(config.driver);
        const nowIso = new Date().toISOString();

        if (!driver) {
            const missingEntry = this.#attachUsage(
                {
                    config,
                    capabilities: EMPTY_CAPABILITIES,
                    available: false,
                    installed: false,
                    status: "error",
                    checkedAt: nowIso,
                    detail: `Driver "${config.driver}" is not registered.`,
                },
                config,
            );
            this.#entries.set(config.id, missingEntry);
            await this.#persistEntry(missingEntry);
            return missingEntry;
        }

        const prev =
            this.#getCorrelatedMemoryEntry(config) ?? (await this.#readCachedEntry(config));
        const hasPrevReady = prev !== undefined && (prev.available || prev.status === "ready");

        const handle = this.#createLinkedProbeController(signal);
        try {
            const health = await this.#runDriverProbe(driver, config, handle.controller.signal);
            const checkedAt = new Date().toISOString();

            if (!health.available) {
                const failures = (this.#consecutiveFailures.get(config.id) ?? 0) + 1;
                this.#consecutiveFailures.set(config.id, failures);
                if (
                    hasPrevReady &&
                    prev &&
                    health.installed !== false &&
                    failures <= MAX_TRANSIENT_FAILURE_RETENTION
                ) {
                    const retained = this.#buildRetainedWarningEntry(
                        config,
                        driver,
                        prev,
                        health.detail ??
                            "Provider probe returned unavailable (using cached status)",
                        checkedAt,
                        prev.available,
                        health.installed,
                    );
                    this.#entries.set(config.id, retained);
                    await this.#persistEntry(retained);
                    return retained;
                }
            } else {
                this.#consecutiveFailures.delete(config.id);
            }

            const probedModels = extractModelsFromHealth(health);
            const configModels = buildConfigModels(config);
            const mergedModels = mergeModelDescriptors(
                mergeModelDescriptors(configModels, prev?.models),
                probedModels,
            );
            const mergedCommands =
                health.commands !== undefined ? [...health.commands] : prev?.commands;
            const mergedModes = health.modes !== undefined ? [...health.modes] : prev?.modes;
            const mergedReasoning =
                health.reasoningLevels !== undefined
                    ? [...health.reasoningLevels]
                    : prev?.reasoningLevels;

            const status: DriverStatusEntry["status"] =
                health.status ?? (health.available ? "ready" : "error");
            const installed = health.installed ?? (health.available ? true : prev?.installed);
            const detail = health.detail;
            const version = health.version ?? prev?.version;
            const auth = health.auth ?? prev?.auth;
            const accountLabel = health.accountLabel ?? auth?.label ?? prev?.accountLabel;
            const skills = health.skills ?? prev?.skills;

            const nextEntry = this.#attachUsage(
                {
                    config,
                    capabilities: driver.capabilities,
                    available: health.available,
                    ...(installed !== undefined ? { installed } : {}),
                    status,
                    checkedAt,
                    ...(detail !== undefined ? { detail } : {}),
                    ...(version !== undefined ? { version } : {}),
                    ...(mergedModels !== undefined ? { models: mergedModels } : {}),
                    ...(mergedModes !== undefined ? { modes: mergedModes } : {}),
                    ...(mergedReasoning !== undefined ? { reasoningLevels: mergedReasoning } : {}),
                    ...(mergedCommands !== undefined ? { commands: mergedCommands } : {}),
                    ...(skills !== undefined ? { skills } : {}),
                    ...(accountLabel !== undefined ? { accountLabel } : {}),
                    ...(health.quotaSummary !== undefined
                        ? { quotaSummary: health.quotaSummary }
                        : {}),
                    ...(auth !== undefined ? { auth } : {}),
                    ...(health.usageLimits !== undefined
                        ? { usageLimits: health.usageLimits }
                        : {}),
                },
                config,
            );

            this.#entries.set(config.id, nextEntry);
            await this.#persistEntry(nextEntry);

            if (
                !this.#closed &&
                config.enabled &&
                health.available &&
                (!nextEntry.models || nextEntry.models.length === 0) &&
                driver.refreshModels !== undefined
            ) {
                void this.refreshModels(config.id).catch(() => undefined);
            }

            return nextEntry;
        } catch (error: unknown) {
            const checkedAt = new Date().toISOString();
            const message =
                error instanceof Error
                    ? error.message
                    : typeof error === "string"
                      ? error
                      : String(error);

            const failures = (this.#consecutiveFailures.get(config.id) ?? 0) + 1;
            this.#consecutiveFailures.set(config.id, failures);

            if (hasPrevReady && prev && failures <= MAX_TRANSIENT_FAILURE_RETENTION) {
                const retained = this.#buildRetainedWarningEntry(
                    config,
                    driver,
                    prev,
                    message,
                    checkedAt,
                    prev.available,
                    prev.installed,
                );
                this.#entries.set(config.id, retained);
                await this.#persistEntry(retained);
                return retained;
            }

            const configModels = buildConfigModels(config);
            const failedEntry = this.#attachUsage(
                {
                    ...(prev ?? {}),
                    config,
                    capabilities: driver.capabilities,
                    available: false,
                    status: "error",
                    checkedAt,
                    detail: message,
                    ...(prev?.models !== undefined
                        ? { models: prev.models }
                        : configModels !== undefined
                          ? { models: configModels }
                          : {}),
                },
                config,
            );
            this.#entries.set(config.id, failedEntry);
            await this.#persistEntry(failedEntry);
            return failedEntry;
        } finally {
            this.#releaseProbeController(handle);
        }
    }

    async #runDriverProbe(
        driver: EngineDriver,
        config: DriverInstanceConfig,
        signal: AbortSignal,
    ): Promise<DriverHealthStatus> {
        if (signal.aborted) {
            throw signal.reason instanceof Error
                ? signal.reason
                : new Error("Provider probe aborted");
        }
        return await new Promise<DriverHealthStatus>((resolveProbe, rejectProbe) => {
            const onAbort = (): void => {
                rejectProbe(
                    signal.reason instanceof Error
                        ? signal.reason
                        : new Error("Provider probe timed out"),
                );
            };
            signal.addEventListener("abort", onAbort, { once: true });
            driver.probe(config, signal).then(
                (res) => {
                    signal.removeEventListener("abort", onAbort);
                    resolveProbe(res);
                },
                (err: unknown) => {
                    signal.removeEventListener("abort", onAbort);
                    rejectProbe(err);
                },
            );
        });
    }

    #buildRetainedWarningEntry(
        config: DriverInstanceConfig,
        driver: EngineDriver,
        prev: DriverStatusEntry,
        detail: string,
        checkedAt: string,
        available: boolean,
        installed?: boolean,
    ): DriverStatusEntry {
        return this.#attachUsage(
            {
                ...prev,
                config,
                capabilities: driver.capabilities,
                available,
                ...(installed !== undefined
                    ? { installed }
                    : prev.installed !== undefined
                      ? { installed: prev.installed }
                      : {}),
                status: "warning",
                checkedAt,
                detail,
            },
            config,
        );
    }

    #buildDisabledEntry(config: DriverInstanceConfig): DriverStatusEntry {
        const driver = this.#registry.get(config.driver);
        const prev = this.#getCorrelatedMemoryEntry(config);
        return this.#attachUsage(
            {
                config,
                capabilities: driver?.capabilities ?? EMPTY_CAPABILITIES,
                available: false,
                ...(prev?.installed !== undefined ? { installed: prev.installed } : {}),
                status: "disabled",
                detail: "Disabled in configuration",
                ...(prev?.version !== undefined ? { version: prev.version } : {}),
                ...(prev?.models !== undefined ? { models: prev.models } : {}),
            },
            config,
        );
    }

    #buildEntryFromCacheOrFallback(config: DriverInstanceConfig): DriverStatusEntry {
        if (!config.enabled) {
            return this.#buildDisabledEntry(config);
        }
        const driver = this.#registry.get(config.driver);
        const cached = this.#getCorrelatedMemoryEntry(config);
        if (cached) {
            return this.#attachUsage(
                {
                    ...cached,
                    config,
                    capabilities: driver?.capabilities ?? cached.capabilities,
                },
                config,
            );
        }
        if (!driver) {
            return this.#attachUsage(
                {
                    config,
                    capabilities: EMPTY_CAPABILITIES,
                    available: false,
                    installed: false,
                    status: "error",
                    detail: `Driver "${config.driver}" is not registered.`,
                },
                config,
            );
        }
        const configModels = buildConfigModels(config);
        return this.#attachUsage(
            {
                config,
                capabilities: driver.capabilities,
                available: false,
                status: "warning",
                modelsIncomplete: true,
                detail: "Checking provider status...",
                ...(configModels !== undefined ? { models: configModels } : {}),
            },
            config,
        );
    }

    #getCorrelatedMemoryEntry(config: DriverInstanceConfig): DriverStatusEntry | undefined {
        const entry = this.#entries.get(config.id);
        return isCorrelated(entry, config) ? entry : undefined;
    }

    #attachUsage(entry: DriverStatusEntry, config: DriverInstanceConfig): DriverStatusEntry {
        const cachedLimits = this.#usageQuota.getCachedLimits(config);
        const usageLimits = cachedLimits ?? entry.usageLimits;
        const quotaSummary = formatQuotaSummary(usageLimits) ?? entry.quotaSummary;
        return {
            ...entry,
            ...(usageLimits !== undefined ? { usageLimits } : {}),
            ...(quotaSummary !== undefined ? { quotaSummary } : {}),
        };
    }

    async #readCachedEntry(config: DriverInstanceConfig): Promise<DriverStatusEntry | undefined> {
        const filePath = this.getCacheFilePath(config.id);
        try {
            const raw = await readFile(filePath, "utf8");
            const parsed = parseCachedEntry(JSON.parse(raw) as unknown);
            if (!isCorrelated(parsed, config)) {
                return undefined;
            }
            const driver = this.#registry.get(config.driver);
            return {
                ...parsed,
                config,
                capabilities: driver?.capabilities ?? parsed.capabilities,
            };
        } catch {
            return undefined;
        }
    }

    #enqueuePersistTask(driverInstanceId: string, task: () => Promise<void>): Promise<void> {
        const previous = this.#persistChains.get(driverInstanceId) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(task);
        const tracked = next.finally(() => {
            if (this.#persistChains.get(driverInstanceId) === tracked) {
                this.#persistChains.delete(driverInstanceId);
            }
        });
        this.#persistChains.set(driverInstanceId, tracked);
        return tracked;
    }

    async #persistEntry(entry: DriverStatusEntry): Promise<void> {
        if (this.#closed) return;
        const id = entry.config.id;
        const writeSeq = (this.#persistSeq.get(id) ?? 0) + 1;
        this.#persistSeq.set(id, writeSeq);
        const filePath = this.getCacheFilePath(id);
        const sanitized = sanitizeEntryForDisk(entry);
        await this.#enqueuePersistTask(id, async () => {
            if (this.#closed || this.#persistSeq.get(id) !== writeSeq) {
                return;
            }
            await writeAtomicJson0600(filePath, sanitized).catch(() => undefined);
        });
    }

    #broadcastIfDigestChanged(precomputed?: DriverStatusEntry[]): void {
        if (this.#closed) return;
        const ordered = precomputed ?? this.getStatuses();
        const digest = computeDriverStatusesDigest(ordered);
        if (this.#lastBroadcastDigest === digest) {
            return;
        }
        this.#lastBroadcastDigest = digest;
        if (this.#onDriversUpdated) {
            this.#onDriversUpdated(ordered);
        } else {
            this.#store.appendEvent({ type: "drivers.updated", drivers: ordered });
        }
    }
}
