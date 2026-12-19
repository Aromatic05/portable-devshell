import { randomUUID } from "node:crypto";
import { Input, type JsonValue } from "@portable-devshell/shared";
import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../Api.js";
import { validateMethodCallInput } from "./Projection.js";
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
export interface RevocationLeaseManagerOptions {
    readonly defaultTtlMs?: number;
    readonly now?: () => number;
}
export interface RevocationLeaseSummary {
    readonly dependencies: RevocationLeaseDependency;
    readonly expiresAtMs: number;
    readonly id: string;
    readonly revocationReason?: string;
    readonly state: RevocationLeaseState;
}
export interface RevocationLease {
    readonly expiresAtMs: number;
    readonly id: string;
    readonly revocationReason?: string;
    readonly signal: AbortSignal;
    readonly state: RevocationLeaseState;
    confirmStopped(): void;
    dispose(): void;
    renew(ttlMs?: number): RevocationLeaseRenewal;
    revoke(reason: string): Promise<void>;
}

const DEFAULT_LEASE_TTL_MS = 30_000;

class ManagedRevocationLease implements RevocationLease {
    readonly id: string;
    readonly dependencies: RevocationLeaseDependency;
    readonly instanceIds: ReadonlySet<string>;
    readonly #controller = new AbortController();
    readonly #defaultTtlMs: number;
    readonly #now: () => number;
    readonly #onChange: () => void;
    readonly #onDispose: (id: string, lease: ManagedRevocationLease) => void;
    readonly #onRevoke?: (reason: string) => Promise<void> | void;
    readonly #revalidate: () => boolean;
    #expiresAtMs: number;
    #revocationReason?: string;
    #revokePromise?: Promise<void>;
    #state: RevocationLeaseState = "active";

    constructor(
        id: string,
        opts: RevocationLeaseOptions,
        defaultTtlMs: number,
        now: () => number,
        onDispose: (id: string, lease: ManagedRevocationLease) => void,
        onChange: () => void,
    ) {
        this.id = id;
        this.dependencies = opts.dependencies;
        this.instanceIds = new Set(
            (opts.dependencies.instanceIds ?? [])
                .map((v) => v.trim().toLowerCase())
                .filter(Boolean),
        );
        this.#defaultTtlMs = validateTtlMs(opts.ttlMs ?? defaultTtlMs);
        this.#now = now;
        this.#expiresAtMs = now() + this.#defaultTtlMs;
        this.#onDispose = onDispose;
        this.#onChange = onChange;
        this.#onRevoke = opts.onRevoke;
        this.#revalidate = opts.revalidate;
    }

    get expiresAtMs(): number {
        return this.#expiresAtMs;
    }
    get signal(): AbortSignal {
        return this.#controller.signal;
    }
    get state(): RevocationLeaseState {
        return this.#state;
    }
    get revocationReason(): string | undefined {
        return this.#revocationReason;
    }
    safeRevalidate(): boolean {
        try {
            return this.#revalidate();
        } catch {
            return false;
        }
    }
    confirmStopped(): void {
        this.#state = "confirmed-stopped";
        this.#onDispose(this.id, this);
    }
    dispose(): void {
        this.confirmStopped();
    }

    renew(ttlMs?: number): RevocationLeaseRenewal {
        if (this.#state !== "active")
            return { allowed: false, reason: this.#revocationReason ?? `Lease is ${this.#state}.` };
        const effectiveTtlMs = ttlMs ?? this.#defaultTtlMs;
        if (!Number.isFinite(effectiveTtlMs) || effectiveTtlMs <= 0)
            return { allowed: false, reason: "Lease ttlMs must be a positive finite number." };
        const now = this.#now();
        const reason =
            now >= this.#expiresAtMs
                ? "Lease expired before renewal."
                : !this.safeRevalidate()
                  ? "Lease revalidation failed during renewal."
                  : undefined;
        if (reason !== undefined) {
            void this.revoke(reason).catch(() => undefined);
            return { allowed: false, reason };
        }
        this.#expiresAtMs = now + effectiveTtlMs;
        this.#onChange();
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
            try {
                await this.#onRevoke?.(reason);
            } finally {
                if (this.#state === "committed") this.#state = "notified";
                this.#onChange();
            }
        })();
        this.#revokePromise = promise;
        this.#onChange();
        try {
            this.#controller.abort(reason);
        } finally {
            startNotify();
        }
        return promise;
    }
}

export class RevocationLeaseManager {
    readonly registry: ObjectRegistry;
    readonly #defaultTtlMs: number;
    readonly #leases = new Map<string, ManagedRevocationLease>();
    readonly #now: () => number;
    readonly #unsubscribe: () => void;
    #disposed = false;
    #sweeper?: ReturnType<typeof setInterval>;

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
        const notify = () => {
            if (!this.#disposed) this.registry.notify("control", { leaseId: id }, "/debug/leases");
        };
        const lease = new ManagedRevocationLease(
            id,
            options,
            this.#defaultTtlMs,
            this.#now,
            (leaseId, inst) => {
                if (this.#leases.get(leaseId) === inst) {
                    this.#leases.delete(leaseId);
                    if (this.#leases.size === 0 && this.#sweeper !== undefined) {
                        clearInterval(this.#sweeper);
                        this.#sweeper = undefined;
                    }
                    notify();
                }
            },
            notify,
        );
        this.#leases.set(id, lease);
        this.#sweeper ??= setInterval(() => this.sweepExpired(), 1_000).unref();
        notify();
        return lease;
    }

    get(id: string): RevocationLease | undefined {
        return this.#leases.get(id);
    }
    listActive(): readonly RevocationLease[] {
        return [...this.#leases.values()].filter((l) => l.state === "active");
    }
    list(): RevocationLeaseSummary[] {
        return [...this.#leases.values()].map((lease) => ({
            dependencies: lease.dependencies,
            expiresAtMs: lease.expiresAtMs,
            id: lease.id,
            ...(lease.revocationReason === undefined
                ? {}
                : { revocationReason: lease.revocationReason }),
            state: lease.state,
        }));
    }
    async revoke(id: string, reason = "Revoked by owner."): Promise<boolean> {
        const lease = this.#leases.get(id);
        if (lease === undefined) return false;
        await lease.revoke(reason);
        return true;
    }
    sweepExpired(): void {
        const now = this.#now();
        for (const lease of [...this.#leases.values()]) {
            if (lease.state === "active" && now >= lease.expiresAtMs)
                void lease.revoke("Lease TTL expired.").catch(() => undefined);
        }
    }
    async revokeAll(reason: string): Promise<void> {
        await Promise.allSettled(this.listActive().map((lease) => lease.revoke(reason)));
    }

    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        if (this.#sweeper !== undefined) {
            clearInterval(this.#sweeper);
            this.#sweeper = undefined;
        }
        this.#unsubscribe();
        for (const lease of this.listActive())
            void lease.revoke("RevocationLeaseManager disposed.").catch(() => undefined);
        this.#leases.clear();
    }

    #onRegistryChange(event: ObjectRegistryChangeEvent): void {
        if (event.path === "/debug/leases") return;
        for (const lease of [...this.#leases.values()]) {
            if (
                lease.state !== "active" ||
                !matchesDependency(lease.dependencies, lease.instanceIds, event) ||
                lease.safeRevalidate()
            )
                continue;
            void lease
                .revoke(
                    `Revoked on ${event.kind}${event.removed ? " removal" : " change"} (epoch ${event.epoch}).`,
                )
                .catch(() => undefined);
        }
    }
}

const validateTtlMs = (ttlMs: number): number => {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
        throw new RangeError("Revocation lease ttlMs must be a positive finite number.");
    return ttlMs;
};

function matchesDependency(
    dep: RevocationLeaseDependency,
    instanceIds: ReadonlySet<string>,
    event: ObjectRegistryChangeEvent,
): boolean {
    if (event.kind === "definition") return false;
    if (dep.ctxId !== undefined && event.ctxId === dep.ctxId) return true;
    if (
        (event.instanceId !== undefined && instanceIds.has(event.instanceId.toLowerCase())) ||
        (event.targetUuid !== undefined && instanceIds.has(event.targetUuid.toLowerCase()))
    )
        return true;
    if (
        dep.extensionIds?.length &&
        event.kind === "capability" &&
        (instanceIds.size === 0 || event.instanceId === undefined)
    )
        return true;
    if (dep.policyScope !== true) return false;
    if (event.kind === "policy" || event.kind === "control")
        return event.ctxId === undefined || dep.ctxId === undefined || event.ctxId === dep.ctxId;
    return (event.kind === "instance" || event.kind === "capability") && instanceIds.size === 0;
}

export interface HandleSessionOptions {
    readonly deadlineMs?: number;
    readonly parentCallId: string;
    readonly principal: CodeExecutionPrincipal;
    readonly remoteAccess?: boolean;
    readonly revalidateHandle?: (entry: {
        readonly instance?: string;
        readonly objectId: string;
    }) => Promise<CodeObjectDescriptor> | CodeObjectDescriptor;
    readonly resolveModelInstanceTarget?: (
        signal: AbortSignal,
    ) => NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]>;
    readonly workingDirectory?: string;
}

export class HandleSession {
    readonly #handles: Array<{
        readonly descriptor: CodeObjectDescriptor;
        readonly handleId: string;
        readonly instance?: string;
        readonly objectId: string;
        readonly pending: Set<Promise<JsonValue | undefined>>;
        readonly provider: CodeObjectProvider;
        readonly workspace?: string;
    }> = [];
    #closed = false;

    constructor(private readonly options: HandleSessionOptions) {}

    buildInvocationContext(o: {
        readonly instance?: string;
        readonly signal: AbortSignal;
        readonly workspace?: string;
    }): CodeMethodInvocationContext {
        const {
            deadlineMs,
            parentCallId,
            principal,
            remoteAccess,
            resolveModelInstanceTarget,
            workingDirectory,
        } = this.options;
        return Object.freeze(
            Input.compact({
                allowedExtensions: principal.allowedExtensions
                    ? [...principal.allowedExtensions]
                    : undefined,
                audience: principal.audience,
                autoRemote: principal.autoRemote === true ? true : undefined,
                ctxId: principal.ctxId,
                deadlineMs,
                entryInstance: principal.instance,
                instance: o.instance,
                localOwner: principal.localOwner,
                parentCallId,
                remoteAccess,
                requestId: principal.requestId,
                resolveInstanceTarget:
                    principal.audience === "model"
                        ? resolveModelInstanceTarget?.(o.signal)
                        : undefined,
                signal: o.signal,
                toolCtxId: principal.toolCtxId,
                workingDirectory,
                workspace: o.workspace,
            }),
        ) as unknown as CodeMethodInvocationContext;
    }

    async openHandle(o: {
        readonly descriptor: CodeObjectDescriptor;
        readonly instance?: string;
        readonly objectId: string;
        readonly provider: CodeObjectProvider;
        readonly signal: AbortSignal;
        readonly target: JsonValue;
        readonly workspace?: string;
    }): Promise<string> {
        if (!o.provider.openHandle) {
            throw new TypeError(`devshell.${o.objectId} does not support opening handles.`);
        }
        o.signal.throwIfAborted();
        const handleId = await o.provider.openHandle(
            o.objectId,
            o.target,
            this.buildInvocationContext(o),
        );
        if (this.#closed) {
            await o.provider.closeHandle?.(o.objectId, handleId);
            throw new Error("Code handle session is closed.");
        }
        this.#handles.push({
            descriptor: o.descriptor,
            handleId,
            ...Input.compact({ instance: o.instance, workspace: o.workspace }),
            objectId: o.objectId,
            pending: new Set(),
            provider: o.provider,
        });
        return handleId;
    }

    handleDescriptor(objectId: string, handleId: string): CodeObjectDescriptor {
        return this.#requireHandle(objectId, handleId).descriptor;
    }

    async invokeHandle(o: {
        readonly handleId: string;
        readonly input: JsonValue;
        readonly method: string;
        readonly objectId: string;
        readonly signal: AbortSignal;
    }): Promise<JsonValue | undefined> {
        const entry = this.#requireHandle(o.objectId, o.handleId);
        const live = this.options.revalidateHandle
            ? await this.options.revalidateHandle({
                  ...Input.compact({ instance: entry.instance }),
                  objectId: entry.objectId,
              })
            : entry.descriptor;
        if (!entry.provider.invokeHandle) {
            throw new TypeError(`devshell.${o.objectId} does not support handle methods.`);
        }
        const handleMethods = live.handleMethods ?? entry.descriptor.handleMethods;
        if (handleMethods) {
            const method = handleMethods.find((c) => c.name === o.method);
            if (!method) {
                throw new TypeError(
                    `Unknown handle method devshell.${o.objectId}(...).${o.method}.`,
                );
            }
            validateMethodCallInput(o.objectId, method, o.input, {
                handle: true,
                ...Input.compact({
                    objectRequiresWorkspace: live.requiresWorkspace,
                    workspace: entry.workspace,
                }),
            });
        }
        o.signal.throwIfAborted();
        const pending = entry.provider.invokeHandle(
            o.objectId,
            o.handleId,
            o.method,
            o.input,
            this.buildInvocationContext({
                ...Input.compact({ instance: entry.instance, workspace: entry.workspace }),
                signal: o.signal,
            }),
        );
        entry.pending.add(pending);
        try {
            return await pending;
        } finally {
            entry.pending.delete(pending);
        }
    }

    async closeAll(): Promise<void> {
        this.#closed = true;
        await Promise.allSettled(
            this.#handles.splice(0).map(async (entry) => {
                await Promise.allSettled(entry.pending);
                await entry.provider.closeHandle?.(entry.objectId, entry.handleId);
            }),
        );
    }

    #requireHandle(objectId: string, handleId: string) {
        const entry = this.#handles.find((c) => c.objectId === objectId && c.handleId === handleId);
        if (!entry) throw new Error(`Handle ${handleId} on devshell.${objectId} is not active.`);
        return entry;
    }
}
