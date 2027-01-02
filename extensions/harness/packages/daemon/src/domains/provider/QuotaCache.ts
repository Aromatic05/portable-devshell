import {
    quotaKey,
    type DriverInstanceConfig,
    type DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import type { HarnessDriver } from "@portable-devshell/harness-driver-core";

export interface QuotaCacheOptions {
    readonly minRefreshIntervalMs?: number;
    readonly now?: () => number;
}

export interface QuotaRefreshOptions {
    readonly force?: boolean;
    readonly signal?: AbortSignal;
}

interface CacheEntry {
    readonly snapshot: DriverQuotaSnapshot;
    readonly fetchedAt: number;
}

const DEFAULT_MIN_REFRESH_INTERVAL_MS = 60_000;

/**
 * In-memory quota cache keyed by `(driverInstanceId, accountKey)`.
 * - Async background refresh with per-driver rate throttling (never spams upstream).
 * - Clears windows when `authenticated === false` (R22).
 * - Immediately aborts in-flight probes and clears cached entries on driver deletion (R16).
 */
export class QuotaCache {
    private readonly entries = new Map<string, CacheEntry>();
    private readonly lastAttemptAt = new Map<string, number>();
    private readonly inFlight = new Map<string, AbortController>();
    private readonly generations = new Map<string, number>();
    private readonly minRefreshIntervalMs: number;
    private readonly now: () => number;

    constructor(options: QuotaCacheOptions = {}) {
        this.minRefreshIntervalMs = Math.max(
            0,
            options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS,
        );
        this.now = options.now ?? (() => Date.now());
    }

    listSnapshots(): DriverQuotaSnapshot[] {
        return Array.from(this.entries.values())
            .sort(
                (a, b) =>
                    b.fetchedAt - a.fetchedAt ||
                    b.snapshot.updatedAt.localeCompare(a.snapshot.updatedAt),
            )
            .map((e) => e.snapshot);
    }

    getByDriver(driverInstanceId: string): DriverQuotaSnapshot[] {
        const prefix = `${driverInstanceId}\0`;
        const matches: CacheEntry[] = [];
        for (const [key, entry] of this.entries.entries()) {
            if (key.startsWith(prefix)) matches.push(entry);
        }
        matches.sort(
            (a, b) =>
                b.fetchedAt - a.fetchedAt ||
                b.snapshot.updatedAt.localeCompare(a.snapshot.updatedAt),
        );
        return matches.map((e) => e.snapshot);
    }

    /**
     * Immediately aborts any in-flight quota probe for `driverInstanceId` and clears all cached
     * entries for it so a deleted provider can never resurrect stale quota state (R16).
     */
    abortAndClear(driverInstanceId: string): void {
        this.bumpGeneration(driverInstanceId);
        const active = this.inFlight.get(driverInstanceId);
        if (active) {
            this.inFlight.delete(driverInstanceId);
            active.abort();
        }
        this.lastAttemptAt.delete(driverInstanceId);
        this.deleteDriverEntries(driverInstanceId);
    }

    scheduleRefresh(
        instanceConfig: DriverInstanceConfig,
        driver: HarnessDriver,
        opts: QuotaRefreshOptions = {},
    ): void {
        void this.refresh(instanceConfig, driver, opts).catch(() => {});
    }

    async refresh(
        instanceConfig: DriverInstanceConfig,
        driver: HarnessDriver,
        opts: QuotaRefreshOptions = {},
    ): Promise<DriverQuotaSnapshot | undefined> {
        if (!driver.readQuota) return undefined;
        const driverId = instanceConfig.id;
        const currentMs = this.now();

        if (!opts.force) {
            const lastMs = this.lastAttemptAt.get(driverId);
            if (
                (lastMs !== undefined && currentMs - lastMs < this.minRefreshIntervalMs) ||
                this.inFlight.has(driverId)
            ) {
                return this.getByDriver(driverId)[0];
            }
        } else {
            const prev = this.inFlight.get(driverId);
            if (prev) {
                this.inFlight.delete(driverId);
                prev.abort();
            }
        }

        const gen = this.bumpGeneration(driverId);
        const controller = new AbortController();
        this.inFlight.set(driverId, controller);
        this.lastAttemptAt.set(driverId, currentMs);

        const signal = opts.signal
            ? AbortSignal.any([opts.signal, controller.signal])
            : controller.signal;

        try {
            const raw = await driver.readQuota(instanceConfig, signal);
            if (
                controller.signal.aborted ||
                signal.aborted ||
                this.generations.get(driverId) !== gen ||
                !raw
            ) {
                return undefined;
            }

            const normalized: DriverQuotaSnapshot = raw.authenticated
                ? { ...raw, driverInstanceId: driverId }
                : { ...raw, driverInstanceId: driverId, windows: [] };

            // Evict any prior accountKey entries for this driver on unauth or account switch
            this.deleteDriverEntries(driverId);

            this.entries.set(quotaKey(driverId, normalized.accountKey), {
                snapshot: normalized,
                fetchedAt: this.now(),
            });
            return normalized;
        } catch {
            // Preserve previously cached quota on transient/timeout/abort errors
            return undefined;
        } finally {
            if (this.inFlight.get(driverId) === controller) {
                this.inFlight.delete(driverId);
            }
        }
    }

    dispose(): void {
        for (const [driverId, controller] of this.inFlight.entries()) {
            this.bumpGeneration(driverId);
            controller.abort();
        }
        this.inFlight.clear();
        this.entries.clear();
        this.lastAttemptAt.clear();
    }

    private bumpGeneration(driverId: string): number {
        const next = (this.generations.get(driverId) ?? 0) + 1;
        this.generations.set(driverId, next);
        return next;
    }

    private deleteDriverEntries(driverId: string): void {
        const prefix = `${driverId}\0`;
        for (const key of Array.from(this.entries.keys())) {
            if (key.startsWith(prefix)) this.entries.delete(key);
        }
    }
}
