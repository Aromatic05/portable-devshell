import { randomUUID } from "node:crypto";

import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";

export type RevocationLeaseState = "active" | "committed" | "notified" | "confirmed-stopped";

export interface RevocationLeaseDependency {
    readonly ctxId?: string;
    readonly extensionIds?: readonly string[];
    readonly instanceIds?: readonly string[];
    readonly policyScope?: boolean;
}

export interface RevocationLeaseOptions {
    readonly dependencies: RevocationLeaseDependency;
    readonly id?: string;
    readonly onRevoke?: (reason: string) => Promise<void> | void;
    readonly revalidate: () => boolean;
    readonly ttlMs?: number;
}

export interface RevocationLeaseRenewal {
    readonly allowed: boolean;
    readonly expiresAtMs?: number;
    readonly reason?: string;
}

export interface RevocationLease {
    readonly id: string;
    readonly revocationReason?: string;
    readonly signal: AbortSignal;
    readonly state: RevocationLeaseState;
    confirmStopped(): void;
    dispose(): void;
    renew(ttlMs?: number): RevocationLeaseRenewal;
    revoke(reason: string): Promise<void>;
}

export interface RevocationLeaseManagerOptions {
    readonly defaultTtlMs?: number;
    readonly now?: () => number;
}

const DEFAULT_LEASE_TTL_MS = 30_000;

class ManagedRevocationLease implements RevocationLease {
    readonly id: string;
    readonly dependencies: RevocationLeaseDependency;
    readonly instanceIds: ReadonlySet<string>;
    readonly #controller = new AbortController();
    readonly #defaultTtlMs: number;
    readonly #now: () => number;
    readonly #onDispose: (id: string, lease: ManagedRevocationLease) => void;
    readonly #onRevoke?: (reason: string) => Promise<void> | void;
    readonly #revalidate: () => boolean;
    #expiresAtMs: number;
    #revocationReason?: string;
    #revokePromise?: Promise<void>;
    #state: RevocationLeaseState = "active";

    constructor(
        id: string,
        options: RevocationLeaseOptions,
        defaultTtlMs: number,
        now: () => number,
        onDispose: (id: string, lease: ManagedRevocationLease) => void,
    ) {
        this.id = id;
        this.dependencies = options.dependencies;
        this.instanceIds = new Set((options.dependencies.instanceIds ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean));
        this.#defaultTtlMs = validateTtlMs(options.ttlMs ?? defaultTtlMs);
        this.#now = now;
        this.#expiresAtMs = now() + this.#defaultTtlMs;
        this.#onDispose = onDispose;
        this.#onRevoke = options.onRevoke;
        this.#revalidate = options.revalidate;
    }

    get signal(): AbortSignal { return this.#controller.signal; }
    get state(): RevocationLeaseState { return this.#state; }
    get revocationReason(): string | undefined { return this.#revocationReason; }

    safeRevalidate(): boolean {
        try { return this.#revalidate(); } catch { return false; }
    }

    renew(ttlMs?: number): RevocationLeaseRenewal {
        if (this.#state !== "active") {
            return { allowed: false, reason: this.#revocationReason ?? `Lease is ${this.#state}.` };
        }
        const effectiveTtlMs = ttlMs ?? this.#defaultTtlMs;
        if (!Number.isFinite(effectiveTtlMs) || effectiveTtlMs <= 0) {
            return { allowed: false, reason: "Lease ttlMs must be a positive finite number." };
        }
        const now = this.#now();
        if (now >= this.#expiresAtMs) {
            const reason = "Lease expired before renewal.";
            void this.revoke(reason).catch(() => undefined);
            return { allowed: false, reason };
        }
        if (!this.safeRevalidate()) {
            const reason = "Lease revalidation failed during renewal.";
            void this.revoke(reason).catch(() => undefined);
            return { allowed: false, reason };
        }
        this.#expiresAtMs = now + effectiveTtlMs;
        return { allowed: true, expiresAtMs: this.#expiresAtMs };
    }

    revoke(reason: string): Promise<void> {
        if (this.#state !== "active") return this.#revokePromise ?? Promise.resolve();
        this.#state = "committed";
        this.#revocationReason = reason;
        let startNotify!: () => void;
        const ready = new Promise<void>((resolve) => {
            startNotify = resolve;
        });
        const promise = (async () => {
            await ready;
            try { await this.#onRevoke?.(reason); } finally {
                if (this.#state === "committed") this.#state = "notified";
            }
        })();
        this.#revokePromise = promise;
        try {
            this.#controller.abort(reason);
        } finally {
            startNotify();
        }
        return promise;
    }

    confirmStopped(): void {
        this.#state = "confirmed-stopped";
        this.#onDispose(this.id, this);
    }
    dispose(): void { this.confirmStopped(); }
}

export class RevocationLeaseManager {
    readonly registry: ObjectRegistry;
    readonly #defaultTtlMs: number;
    readonly #leases = new Map<string, ManagedRevocationLease>();
    readonly #now: () => number;
    readonly #unsubscribe: () => void;
    #disposed = false;

    constructor(registry: ObjectRegistry, options: RevocationLeaseManagerOptions = {}) {
        this.registry = registry;
        this.#defaultTtlMs = validateTtlMs(options.defaultTtlMs ?? DEFAULT_LEASE_TTL_MS);
        this.#now = options.now ?? (() => Date.now());
        this.#unsubscribe = registry.onChange((event) => this.#onRegistryChange(event));
    }

    create(options: RevocationLeaseOptions): RevocationLease {
        if (this.#disposed) throw new Error("RevocationLeaseManager is disposed.");
        const id = options.id ?? randomUUID();
        if (this.#leases.has(id)) throw new Error(`Revocation lease "${id}" already exists.`);
        const lease = new ManagedRevocationLease(id, options, this.#defaultTtlMs, this.#now, (leaseId, instance) => {
            if (this.#leases.get(leaseId) === instance) this.#leases.delete(leaseId);
        });
        this.#leases.set(id, lease);
        return lease;
    }

    get(id: string): RevocationLease | undefined { return this.#leases.get(id); }
    listActive(): readonly RevocationLease[] { return [...this.#leases.values()].filter((l) => l.state === "active"); }

    async revokeAll(reason: string): Promise<void> {
        await Promise.allSettled(this.listActive().map((lease) => lease.revoke(reason)));
    }

    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#unsubscribe();
        for (const lease of this.listActive()) void lease.revoke("RevocationLeaseManager disposed.").catch(() => undefined);
        this.#leases.clear();
    }

    #onRegistryChange(event: ObjectRegistryChangeEvent): void {
        for (const lease of [...this.#leases.values()]) {
            if (lease.state !== "active" || !matchesDependency(lease.dependencies, lease.instanceIds, event)) continue;
            if (lease.safeRevalidate()) continue;
            void lease.revoke(`Revoked on ${event.kind}${event.removed ? " removal" : " change"} (epoch ${event.epoch}).`).catch(() => undefined);
        }
    }
}

function validateTtlMs(ttlMs: number): number {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("Revocation lease ttlMs must be a positive finite number.");
    }
    return ttlMs;
}

function matchesDependency(dep: RevocationLeaseDependency, instanceIds: ReadonlySet<string>, event: ObjectRegistryChangeEvent): boolean {
    if (event.kind === "definition") return false;
    if (dep.ctxId !== undefined && event.ctxId === dep.ctxId) return true;
    if (event.instanceId !== undefined && instanceIds.has(event.instanceId.toLowerCase())) return true;
    if (event.targetUuid !== undefined && instanceIds.has(event.targetUuid.toLowerCase())) return true;
    if (dep.extensionIds !== undefined && dep.extensionIds.length > 0 && event.kind === "capability") {
        if (instanceIds.size === 0 || event.instanceId === undefined) return true;
    }
    if (dep.policyScope === true) {
        if (event.kind === "policy" || event.kind === "control") {
            return event.ctxId === undefined || dep.ctxId === undefined || event.ctxId === dep.ctxId;
        }
        if ((event.kind === "instance" || event.kind === "capability") && instanceIds.size === 0) return true;
    }
    return false;
}
