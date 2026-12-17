import { randomUUID } from "node:crypto";
import {
    controlErrorCodes, createRemoteError, isRemoteInstanceAllowed,
    type ContextBinding, type ContextEnvironment, type ContextEnvironmentBinding,
    type ContextEnvironmentCleanup, type ContextExternalBinding, type ContextInstanceReference,
    type ContextMaskedInstance, type ContextQuery, type ContextRecord,
    type ContextSnapshot, type ContextValidationBinding,
} from "@portable-devshell/shared";
import type { ContextEnvironmentRetiredEvent, ContextRegistryPort } from "../Api.js";
import {
    defaultContextTerminalHistory, defaultContextTtlMs, parseContextEnvironments,
    type ContextRegistryOptions, type ContextStoredRecord,
} from "../Model.js";
import { ObjectRegistry } from "../../object/Public.js";
import { ContextCleanupLedger } from "./Ledger.js";
import { ContextRegistryPersistence } from "./Persistence.js";
import {
    appendEnvironmentCleanup, bindExternalRecord, cloneRecord, cloneRecordForRead,
    contextEntryInstance, contextEnvironment, disabledContext, invalidContext,
    invalidExternalBinding, isCtxId, isExternalBinding, maskedInstance, sameExternalBinding,
} from "./Record.js";
import { ContextRemoteHandleStore } from "./RemoteHandles.js";

export class ContextRegistry implements ContextRegistryPort {
    readonly objectRegistry: ObjectRegistry;
    readonly #contexts = new Map<string, ContextStoredRecord>();
    readonly #idFactory: () => string;
    readonly #ledger: ContextCleanupLedger;
    readonly #now: () => number;
    readonly #persistence: ContextRegistryPersistence;
    readonly #publicRecords = new Map<string, string>();
    readonly #remoteAcl?: (entryInstance: string) => readonly string[];
    readonly #remoteHandles: ContextRemoteHandleStore;
    readonly #ttlMs: number;
    #initialized = false;
    #operation: Promise<void> = Promise.resolve();

    constructor(options: ContextRegistryOptions = {}) {
        const maxTerminalContexts = options.maxTerminalContexts ?? defaultContextTerminalHistory;
        this.#ttlMs = options.ttlMs ?? defaultContextTtlMs;
        if (!Number.isSafeInteger(maxTerminalContexts) || maxTerminalContexts < 0)
            throw new Error("MCP context maxTerminalContexts must be a non-negative safe integer.");
        if (!Number.isFinite(this.#ttlMs) || this.#ttlMs <= 0)
            throw new Error("MCP context ttlMs must be a positive finite number.");

        this.objectRegistry = options.objectRegistry ?? new ObjectRegistry();
        this.#idFactory = options.idFactory ?? (() => `ctx-${randomUUID()}`);
        this.#now = options.now ?? Date.now;
        this.#remoteAcl = options.remoteAcl;
        this.#initialized = options.filePath === undefined;

        this.#persistence = new ContextRegistryPersistence({
            contexts: this.#contexts,
            ...(options.filePath === undefined ? {} : { filePath: options.filePath }),
            maxTerminalContexts, now: this.#now, ttlMs: this.#ttlMs,
        });
        this.#ledger = new ContextCleanupLedger({
            records: this.#contexts,
            assertInitialized: () => this.#assertInitialized(),
            run: (op) => this.#enqueue(op, true),
            runRead: (op) => this.#enqueue(op),
            mutate: (op) => this.#persistence.mutateAndPersist(op),
        });
        this.#remoteHandles = new ContextRemoteHandleStore({
            contexts: this.#contexts,
            activeRecord: (ctxId, warm) => this.#activeRecord(ctxId, warm),
            archivedByInstance: (instance) => this.#persistence.archivedByInstance(instance),
            assertInitialized: () => this.#assertInitialized(),
            isRemoteAllowed: (entry, target) => this.#isRemoteAllowed(entry, target),
            mutate: (op) => this.#persistence.mutateAndPersist(op),
            now: this.#now,
            runRead: (op) => this.#enqueue(op),
            runWrite: (op) => this.#enqueue(op, true),
        });
    }

    initialize(): Promise<void> {
        return this.#enqueue(async () => {
            if (this.#initialized) return;
            await this.#persistence.initialize();
            this.#initialized = true;
        }, true);
    }

    close(): void { this.#persistence.close(); }

    create(binding: ContextBinding): Promise<ContextRecord> {
        return this.#write(async () => {
            const environments = parseContextEnvironments(binding.environments ?? []);
            if (environments === undefined)
                throw new Error("Invalid Context environments: each instance must have at most one valid environment.");
            const now = this.#now();
            let ctxId = this.#idFactory();
            while (this.#contexts.has(ctxId) || this.#persistence.hasArchived(ctxId)) ctxId = `ctx-${randomUUID()}`;
            const at = new Date(now).toISOString();
            const entryInstance = environments[0]?.instance;
            const record: ContextStoredRecord = {
                ...(binding.autoRemote === true ? { autoRemote: true } : {}),
                principal: binding.principal, createdAt: at, ctxId,
                ...(entryInstance === undefined ? {} : { entryInstance }),
                environments, expiresAt: new Date(now + this.#ttlMs).toISOString(),
                lastAccessedAt: at, status: "active",
            };
            for (const env of environments.slice(1)) this.#assertRemoteAclAllowed(record, env.instance);
            await this.#persistence.mutateAndPersist(() => { this.#contexts.set(ctxId, record); });
            return cloneRecord(record);
        });
    }

    lookupExternal(external: ContextExternalBinding, binding: ContextValidationBinding): Promise<ContextRecord | undefined> {
        return this.#read(() => {
            if (!isExternalBinding(external)) throw invalidExternalBinding();
            const matches = this.#externalMatches(external, binding.principal);
            if (matches.length === 0) return undefined;
            if (matches.length !== 1) throw invalidExternalBinding();
            return cloneRecordForRead(matches[0]!, this.#now());
        });
    }

    lookup(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#read(() => cloneRecordForRead(this.#record(ctxId, binding.principal, false), this.#now()));
    }

    validateAndTouch(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId);
            if (record.principal !== binding.principal) throw invalidContext(ctxId);
            if (record.status === "expired" || Date.parse(record.expiresAt) <= this.#now())
                return await this.#renew(record);
            const now = this.#requireActive(record);
            await this.#persistence.touchRecord(record, now);
            return cloneRecord(record);
        });
    }

    async validate(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        const record = await this.lookup(ctxId, binding);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    validateForInstance(ctxId: string, instance: string): Promise<ContextRecord> {
        return this.#read(() => {
            const record = this.#record(ctxId, undefined, false);
            this.#requireActive(record);
            this.#assertAllowedForRecord(record, instance);
            if (contextEnvironment(record, instance) === undefined) throw invalidContext(ctxId);
            return cloneRecord(record);
        });
    }

    resolveEnvironment(ctxId: string, instance: string): Promise<ContextEnvironment | undefined> {
        return this.#read(() => {
            const record = this.#activeRecord(ctxId, false);
            const entryInstance = contextEntryInstance(record);
            if (
                (record.maskedInstances ?? []).includes(instance) ||
                (entryInstance !== undefined && instance !== entryInstance && !this.#isRemoteAllowed(entryInstance, instance))
            ) return undefined;
            const env = contextEnvironment(record, instance);
            return env === undefined ? undefined : { ...env };
        });
    }

    assertInstanceAvailable(ctxId: string, instance: string): Promise<void> {
        return this.#read(() => { this.#assertAllowedForRecord(this.#activeRecord(ctxId, false), instance); });
    }

    detachInstance(instance: string): Promise<ContextRecord[]> {
        return this.#write(async () => {
            for (const archived of this.#persistence.archivedByInstance(instance)) this.#record(archived.ctxId);
            const affected = [...this.#contexts.values()].filter(
                (r) => r.environments.some((e) => e.instance === instance) ||
                    r.remoteInstanceHandles?.some((ref) => ref.instance === instance) === true,
            );
            if (affected.length === 0) return [];
            await this.#persistence.mutateAndPersist(() => {
                for (const record of affected) {
                    const env = record.environments.find((c) => c.instance === instance);
                    if (env !== undefined) {
                        appendEnvironmentCleanup(record, { instance, kind: "instance_reference" });
                        if (env.workspace !== undefined)
                            appendEnvironmentCleanup(record, { instance, kind: "alerts", workspace: env.workspace });
                    }
                    record.environments = record.environments.filter((e) => e.instance !== instance);
                    const remaining = record.remoteInstanceHandles?.filter((ref) => ref.instance !== instance);
                    record.remoteInstanceHandles = remaining?.length ? remaining : undefined;
                }
            });
            return affected.map(cloneRecord);
        });
    }

    attachEnvironment(
        ctxId: string,
        binding: ContextEnvironmentBinding,
        external?: { bindings: readonly ContextExternalBinding[]; principal: string },
        workspaceSwitch?: { signal?: AbortSignal },
    ): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId);
            this.#requireActive(record);
            this.#assertAllowedForRecord(record, binding.instance);
            if (external !== undefined) {
                if (record.principal !== external.principal || external.bindings.some((c) => !isExternalBinding(c)))
                    throw invalidExternalBinding();
                for (const ext of external.bindings)
                    for (const prev of this.#persistence.archivedByExternal(ext, external.principal))
                        this.#record(prev.ctxId);
            }
            await this.#persistence.mutateAndPersist(() => {
                workspaceSwitch?.signal?.throwIfAborted();
                record.entryInstance ??= binding.instance;
                const index = record.environments.findIndex((e) => e.instance === binding.instance);
                const current = index < 0 ? undefined : record.environments[index];
                this.#queueWorkspaceAlertsCleanup(record, binding.instance, current?.workspace, binding.workspace);
                const { workspaceEnvEntry: _previousEntry, ...currentBinding } = current ?? {};
                const next: ContextEnvironment = binding.workspace === undefined
                    ? { ...currentBinding, instance: binding.instance }
                    : {
                          instance: binding.instance,
                          ...(binding.temporaryDirectory === undefined ? {} : { temporaryDirectory: binding.temporaryDirectory }),
                          workspace: binding.workspace,
                          ...(binding.workspaceEnvEntry === undefined ? {} : { workspaceEnvEntry: binding.workspaceEnvEntry }),
                      };
                if (index < 0) record.environments.push(next);
                else record.environments[index] = next;
                if (workspaceSwitch !== undefined && binding.workspace !== undefined && current?.workspace !== binding.workspace) {
                    // The new entry workspace and retirement of its old peers are one commit.
                    this.#retireDeferredEnvironments(
                        record,
                        record.environments.filter((e) => e.workspaceEnvEntry === binding.instance),
                    );
                }
                if (external !== undefined) {
                    for (const ext of external.bindings)
                        bindExternalRecord(this.#contexts.values(), record, ext, external.principal);
                }
            });
            return cloneRecord(record);
        });
    }

    detachEnvironment(ctxId: string, instance: string): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId, undefined, false);
            if (!record.environments.some((e) => e.instance === instance)) return cloneRecord(record);
            await this.#persistence.mutateAndPersist(() => {
                if (!this.#contexts.has(ctxId)) this.#contexts.set(ctxId, record);
                record.environments = record.environments.filter((e) => e.instance !== instance);
            });
            return cloneRecord(record);
        });
    }

    pruneWorkspaceEnv(ctxId: string, entryInstance: string, retained: ReadonlySet<string>): Promise<void> {
        return this.#write(async () => {
            const record = this.#record(ctxId);
            const stale = record.environments.filter(
                ({ instance, workspaceEnvEntry }) => workspaceEnvEntry === entryInstance && !retained.has(instance),
            );
            if (stale.length === 0) return;
            await this.#persistence.mutateAndPersist(() => this.#retireDeferredEnvironments(record, stale));
        });
    }

    lookupContextByRemoteHandle = (h: string, b: ContextValidationBinding, i: string): Promise<ContextRecord | undefined> =>
        this.#remoteHandles.lookupContextByRemoteHandle(h, b, i);
    referenceInstance = (ctxId: string, instance: string): Promise<ContextInstanceReference | undefined> =>
        this.#remoteHandles.referenceInstance(ctxId, instance);
    visibleInstance = (ctxId: string, target: { name: string } | { handle: string }): string =>
        this.#remoteHandles.visibleInstance(ctxId, target);
    resolveRemoteInstanceHandle = (ctxId: string, handle: string): Promise<string> =>
        this.#remoteHandles.resolveRemoteInstanceHandle(ctxId, handle);
    maskRemoteInstance = (ctxId: string, handle: string): Promise<ContextMaskedInstance> =>
        this.#remoteHandles.maskRemoteInstance(ctxId, handle);
    listRetiredEnvironmentInstances = (ctxId: string): Promise<string[]> =>
        this.#ledger.listRetiredEnvironmentInstances(ctxId);
    settleEnvironmentRetirement = (event: ContextEnvironmentRetiredEvent): Promise<void> =>
        this.#ledger.settleEnvironmentRetirement(event);
    listEnvironmentCleanup = (ctxId?: string) => this.#ledger.listEnvironmentCleanup(ctxId);

    isInstanceMasked(ctxId: string, instance: string): boolean {
        return (this.#peekRecord(ctxId)?.maskedInstances ?? []).includes(instance);
    }

    getEntryInstance(ctxId: string): string | undefined {
        const record = this.#peekRecord(ctxId);
        return record === undefined ? undefined : contextEntryInstance(record);
    }

    getMaskedInstances(ctxId: string): readonly string[] {
        return [...(this.#peekRecord(ctxId)?.maskedInstances ?? [])];
    }

    snapshot(): Promise<ContextSnapshot> {
        return this.#read(() => {
            const now = this.#now();
            this.#publishPublicChanges(now);
            return {
                contexts: this.#persistence.allRecords().map((r) => cloneRecordForRead(r, now)),
                revision: this.objectRegistry.revision,
            };
        });
    }

    list(query: ContextQuery = {}): Promise<ContextRecord[]> {
        return this.#read(() => {
            const now = this.#now();
            const source = query.status === "active" ? [...this.#contexts.values()] : this.#persistence.allRecords();
            return source
                .map((r) => cloneRecordForRead(r, now))
                .filter((r) =>
                    (query.status === undefined || r.status === query.status) &&
                    ((query.instance === undefined && query.workspace === undefined) ||
                        r.environments.some((e) =>
                            (query.instance === undefined || e.instance === query.instance) &&
                            (query.workspace === undefined || e.workspace === query.workspace),
                        )),
                )
                .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        });
    }

    async listCleanupPending(): Promise<ContextRecord[]> {
        await this.#write(async () => {
            const now = this.#now();
            if (![...this.#contexts.values()].some((r) =>
                (r.status === "active" && Date.parse(r.expiresAt) <= now) ||
                (r.status !== "active" && r.cleanupPending === undefined),
            )) return;
            await this.#persistence.mutateAndPersist(() => {
                this.#persistence.expireOverdue(this.#now());
                for (const r of this.#contexts.values())
                    if (r.status !== "active" && r.cleanupPending === undefined) r.cleanupPending = true;
            });
        });
        return this.#ledger.listCleanupPending();
    }

    async recordEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        await this.#write(() => { this.#record(ctxId); });
        await this.#ledger.recordEnvironmentCleanup(ctxId, cleanup);
    }

    disable(ctxId: string): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId, undefined, false);
            if (record.status !== "disabled" || record.cleanupPending === undefined) {
                await this.#persistence.mutateAndPersist(() => {
                    if (!this.#contexts.has(ctxId)) this.#contexts.set(ctxId, record);
                    record.status = "disabled";
                    record.cleanupPending = true;
                });
            }
            return cloneRecord(record);
        });
    }

    async settleCleanup(ctxId: string): Promise<void> {
        await this.#ledger.settleCleanup(ctxId);
        await this.#collectSettled(ctxId);
    }

    park(ctxId: string): Promise<void> { return this.#collectSettled(ctxId); }

    async settleEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        await this.#ledger.settleEnvironmentCleanup(ctxId, cleanup);
        await this.#collectSettled(ctxId);
    }

    discard(ctxId: string): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId, undefined, false);
            if (this.#contexts.has(ctxId))
                await this.#persistence.mutateAndPersist(() => { this.#contexts.delete(ctxId); });
            this.#persistence.forget(ctxId);
            return cloneRecord(record);
        });
    }

    renewForPrincipal(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#write(() => this.#renew(this.#record(ctxId, binding.principal)));
    }

    renew(ctxId: string): Promise<ContextRecord> {
        return this.#write(() => this.#renew(this.#record(ctxId)));
    }

    updateWorkerState(
        ctxId: string,
        instance: string,
        binding: Pick<ContextEnvironmentBinding, "temporaryDirectory" | "workspace">,
    ): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId);
            this.#requireActive(record);
            this.#assertAllowedForRecord(record, instance);
            const env = contextEnvironment(record, instance);
            if (env === undefined) throw invalidContext(ctxId);
            await this.#persistence.mutateAndPersist(() => {
                this.#queueWorkspaceAlertsCleanup(record, instance, env.workspace, binding.workspace);
                env.workspace = binding.workspace;
                env.temporaryDirectory = binding.temporaryDirectory;
            });
            return cloneRecord(record);
        });
    }

    snapshotObjectCoreContexts(): readonly {
        readonly ctxId: string; readonly entryInstance: string;
        readonly maskedInstances?: readonly string[]; readonly status: "active" | "disabled" | "expired";
    }[] {
        return [...this.#contexts.values()].flatMap((record) => {
            const entryInstance = contextEntryInstance(record);
            if (entryInstance === undefined) return [];
            const maskedInstances = record.maskedInstances?.length ? [...record.maskedInstances].sort() : undefined;
            return [{
                ctxId: record.ctxId, entryInstance,
                ...(maskedInstances === undefined ? {} : { maskedInstances }),
                status: record.status,
            }];
        });
    }

    #peekRecord(ctxId: string): ContextStoredRecord | undefined {
        return this.#initialized && isCtxId(ctxId)
            ? (this.#contexts.get(ctxId) ?? this.#persistence.getArchived(ctxId))
            : undefined;
    }

    #activeRecord(ctxId: string, warm = true): ContextStoredRecord {
        const record = this.#record(ctxId, undefined, warm);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    #record(ctxId: string, principal?: string, warm = true): ContextStoredRecord {
        const record = isCtxId(ctxId) ? (this.#contexts.get(ctxId) ?? this.#persistence.getArchived(ctxId)) : undefined;
        if (record === undefined || (principal !== undefined && record.principal !== principal))
            throw invalidContext(ctxId);
        if (warm && !this.#contexts.has(ctxId)) this.#contexts.set(ctxId, record);
        return record;
    }

    #queueWorkspaceAlertsCleanup(
        record: ContextStoredRecord,
        instance: string,
        previousWorkspace: string | undefined,
        nextWorkspace: string | undefined,
    ): void {
        if (previousWorkspace !== undefined && nextWorkspace !== undefined && previousWorkspace !== nextWorkspace)
            appendEnvironmentCleanup(record, { instance, kind: "alerts", workspace: previousWorkspace });
    }

    #retireDeferredEnvironments(record: ContextStoredRecord, stale: readonly ContextEnvironment[]): void {
        const staleSet = new Set(stale);
        record.environments = record.environments.filter((e) => !staleSet.has(e));
        for (const { instance, workspace } of stale) {
            if (workspace !== undefined)
                appendEnvironmentCleanup(record, { deferWhileActive: true, instance, kind: "alerts", workspace });
            appendEnvironmentCleanup(record, { deferWhileActive: true, instance, kind: "instance_reference" });
        }
    }

    async #renew(record: ContextStoredRecord): Promise<ContextRecord> {
        if (record.status === "disabled") throw disabledContext(record.ctxId);
        const now = this.#now();
        if (record.status === "active" && Date.parse(record.expiresAt) > now) {
            await this.#persistence.touchRecord(record, now);
            return cloneRecord(record);
        }
        await this.#persistence.mutateAndPersist(() => {
            record.status = "active";
            record.cleanupPending = undefined;
            record.retiredEnvironmentInstances = undefined;
            // Re-evaluate attached remote environments against current ACL and monotonic masks.
            const entryInstance = contextEntryInstance(record);
            if (entryInstance !== undefined) {
                const masked = new Set(record.maskedInstances ?? []);
                const revoked = record.environments.filter((e) =>
                    e.instance !== entryInstance &&
                    (masked.has(e.instance) || !this.#isRemoteAllowed(entryInstance, e.instance)),
                );
                if (revoked.length > 0) this.#retireDeferredEnvironments(record, revoked);
            }
            record.lastAccessedAt = new Date(now).toISOString();
            record.expiresAt = new Date(now + this.#ttlMs).toISOString();
        });
        return cloneRecord(record);
    }

    #isRemoteAllowed(entryInstance: string, targetInstance: string): boolean {
        return this.#remoteAcl === undefined || targetInstance === entryInstance ||
            isRemoteInstanceAllowed(entryInstance, targetInstance, this.#remoteAcl(entryInstance));
    }

    #assertRemoteAclAllowed(record: ContextStoredRecord, targetInstance: string): void {
        const entryInstance = contextEntryInstance(record);
        if (entryInstance === undefined || targetInstance === entryInstance || this.#isRemoteAllowed(entryInstance, targetInstance))
            return;
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }

    #assertAllowedForRecord(record: ContextStoredRecord, instance: string): void {
        if ((record.maskedInstances ?? []).includes(instance)) throw maskedInstance(record.ctxId, instance);
        this.#assertRemoteAclAllowed(record, instance);
    }

    #requireActive(record: ContextStoredRecord): number {
        if (record.status === "disabled") throw disabledContext(record.ctxId);
        return this.#now();
    }

    #externalMatches(external: ContextExternalBinding, principal: string): ContextStoredRecord[] {
        const hot = [...this.#contexts.values()].filter(
            (r) => r.principal === principal && (r.externalBindings ?? []).some((c) => sameExternalBinding(c, external)),
        );
        const cold = this.#persistence.archivedByExternal(external, principal).filter((r) => !this.#contexts.has(r.ctxId));
        return [...hot, ...cold];
    }

    #collectSettled(ctxId: string): Promise<void> {
        return this.#enqueue(() => this.#persistence.collectSettled(ctxId), true);
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("MCP context registry is not initialized.");
    }

    #publishPublicChanges(now?: number): void {
        if (!this.#initialized) return;
        const observedAt = now ?? this.#now();
        const current = new Map([...this.#contexts.values()].map((record) => [
            record.ctxId,
            JSON.stringify({
                entryInstance: contextEntryInstance(record) ?? null,
                maskedInstances: [...(record.maskedInstances ?? [])].sort(),
                publicRecord: cloneRecordForRead(record, observedAt),
            }),
        ]));
        const changed = [...new Set([...this.#publicRecords.keys(), ...current.keys()])].filter(
            (ctxId) => this.#publicRecords.get(ctxId) !== current.get(ctxId),
        );
        this.#publicRecords.clear();
        for (const [ctxId, record] of current) this.#publicRecords.set(ctxId, record);
        const terminal = changed.filter((ctxId) => {
            const record = this.#contexts.get(ctxId);
            return record?.status === "disabled" || (record === undefined && !this.#persistence.hasArchived(ctxId));
        });
        const unique = [...new Set(changed)].sort();
        if (unique.length > 0) {
            this.objectRegistry.notify(
                "context",
                {
                    ctxIds: unique,
                    ...(terminal.length === 0 ? {} : { terminalCtxIds: [...new Set(terminal)] }),
                },
                "/contexts",
            );
        }
    }

    #enqueue<T>(operation: () => Promise<T>, publishAfter = false): Promise<T> {
        const run = publishAfter
            ? async () => { try { return await operation(); } finally { this.#publishPublicChanges(); } }
            : operation;
        const result = this.#operation.then(run, run);
        this.#operation = result.then(() => undefined, () => undefined);
        return result;
    }

    #read<T>(op: () => Promise<T> | T): Promise<T> {
        return this.#enqueue(async () => { this.#assertInitialized(); return await op(); });
    }

    #write<T>(op: () => Promise<T> | T): Promise<T> {
        return this.#enqueue(async () => { this.#assertInitialized(); return await op(); }, true);
    }
}
