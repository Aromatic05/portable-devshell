import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import type { StateNode } from "../../object/Api.js";
import { ObjectRegistry } from "../../object/Public.js";
import { isMissing } from "../../util/Fs.js";
import { isRecord } from "../../util/Input.js";
import { ContextCleanupLedger } from "./Ledger.js";
import {
    appendEnvironmentCleanup, bindExternalRecord, cloneContextMap, cloneRecord,
    cloneRecordForRead, cloneStoredRecord, contextEntryInstance, contextEnvironment,
    disabledContext, invalidContext, invalidExternalBinding, isCtxId, isDocument,
    isExternalBinding, maskedInstance, migrateContextDocument, parseRecord,
    restoreContextMap, sameExternalBinding,
} from "./Record.js";
import { ContextRemoteHandleStore } from "./RemoteHandles.js";

interface StoredContextState {
    archived: Record<string, ContextStoredRecord>;
    live: Record<string, ContextStoredRecord>;
}

const CONTEXT_STATE_PATH = "/contexts/state";

export class ContextRegistry implements ContextRegistryPort {
    readonly objectRegistry: ObjectRegistry;
    readonly #ownedRegistry?: ObjectRegistry;
    readonly #contexts = new Map<string, ContextStoredRecord>();
    readonly #archived = new Map<string, ContextStoredRecord>();
    readonly #persistedExpiresAt = new Map<string, number>();
    readonly #filePath?: string;
    readonly #idFactory: () => string;
    readonly #ledger: ContextCleanupLedger;
    readonly #maxTerminalContexts: number;
    readonly #now: () => number;
    readonly #remoteAcl?: (entryInstance: string) => readonly string[];
    readonly #remoteHandles: ContextRemoteHandleStore;
    readonly #ttlMs: number;
    #state?: StateNode<StoredContextState>;
    #initialized = false;
    #operation: Promise<void> = Promise.resolve();

    constructor(options: ContextRegistryOptions = {}) {
        const maxTerminalContexts = options.maxTerminalContexts ?? defaultContextTerminalHistory;
        this.#ttlMs = options.ttlMs ?? defaultContextTtlMs;
        if (!Number.isSafeInteger(maxTerminalContexts) || maxTerminalContexts < 0)
            throw new Error("MCP context maxTerminalContexts must be a non-negative safe integer.");
        if (!Number.isFinite(this.#ttlMs) || this.#ttlMs <= 0)
            throw new Error("MCP context ttlMs must be a positive finite number.");

        this.#filePath = options.filePath;
        this.#maxTerminalContexts = maxTerminalContexts;
        this.objectRegistry = options.objectRegistry
            ?? (options.filePath
                ? (this.#ownedRegistry = new ObjectRegistry(
                    basename(options.filePath) === "contexts.json"
                        ? join(dirname(options.filePath), "control.sqlite3")
                        : `${options.filePath}.sqlite3`,
                ))
                : new ObjectRegistry());
        this.#idFactory = options.idFactory ?? (() => `ctx-${randomUUID()}`);
        this.#now = options.now ?? Date.now;
        this.#remoteAcl = options.remoteAcl;
        this.#initialized = options.filePath === undefined;

        this.#ledger = new ContextCleanupLedger({
            records: this.#contexts,
            assertInitialized: () => this.#assertInitialized(),
            run: (op) => this.#enqueue(op),
            runRead: (op) => this.#enqueue(op),
            mutate: (op) => this.#mutateAndPersist(op),
        });
        this.#remoteHandles = new ContextRemoteHandleStore({
            contexts: this.#contexts,
            activeRecord: (ctxId, warm) => this.#activeRecord(ctxId, warm),
            archivedByInstance: (instance) => this.#archivedByInstance(instance),
            assertInitialized: () => this.#assertInitialized(),
            isRemoteAllowed: (entry, target) => this.#isRemoteAllowed(entry, target),
            mutate: (op) => this.#mutateAndPersist(op),
            now: this.#now,
            runRead: (op) => this.#enqueue(op),
            runWrite: (op) => this.#enqueue(op),
        });
    }

    initialize(): Promise<void> {
        return this.#enqueue(async () => {
            if (this.#initialized) return;
            const state = this.#ensureState();
            const stored = state.get();
            this.#contexts.clear();
            this.#archived.clear();
            for (const [id, rec] of Object.entries(stored.live)) {
                const parsed = parseRecord(rec);
                if (!parsed) throw new Error(`Invalid MCP context registry record: ${id}`);
                this.#contexts.set(id, parsed);
            }
            for (const [id, rec] of Object.entries(stored.archived)) {
                const parsed = parseRecord(rec);
                if (!parsed) throw new Error(`Invalid archived Context record: ${id}`);
                this.#archived.set(id, parsed);
            }
            this.#initialized = true;
            await this.#withRollback(async () => {
                const expired = this.#expireOverdue(this.#now());
                const collected = this.#collectAllSettled();
                const compacted = this.#compactTerminalContexts();
                if (expired || collected || compacted) await this.#persist();
            });
            this.#syncObjectRegistry([...this.#contexts.keys()]);
        });
    }

    close(): void { this.#ownedRegistry?.dispose(); }

    create(binding: ContextBinding): Promise<ContextRecord> {
        return this.#write(async () => {
            const environments = parseContextEnvironments(binding.environments ?? []);
            if (environments === undefined)
                throw new Error("Invalid Context environments: each instance must have at most one valid environment.");
            const now = this.#now();
            let ctxId = this.#idFactory();
            while (this.#contexts.has(ctxId) || this.#archived.has(ctxId)) ctxId = `ctx-${randomUUID()}`;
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
            await this.#mutateAndPersist(() => { this.#contexts.set(ctxId, record); }, [ctxId]);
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
            await this.#touchRecord(record, now);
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
            for (const archived of this.#archivedByInstance(instance)) this.#record(archived.ctxId);
            const affected = [...this.#contexts.values()].filter(
                (r) => r.environments.some((e) => e.instance === instance) ||
                    r.remoteInstanceHandles?.some((ref) => ref.instance === instance) === true,
            );
            if (affected.length === 0) return [];
            await this.#mutateAndPersist(() => {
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
            }, affected.map((r) => r.ctxId));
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
            const affectedIds = new Set<string>([ctxId]);
            if (external !== undefined) {
                if (record.principal !== external.principal || external.bindings.some((c) => !isExternalBinding(c)))
                    throw invalidExternalBinding();
                for (const ext of external.bindings)
                    for (const prev of this.#archivedByExternal(ext, external.principal)) {
                        this.#record(prev.ctxId);
                        affectedIds.add(prev.ctxId);
                    }
            }
            await this.#mutateAndPersist(() => {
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
                    this.#retireDeferredEnvironments(
                        record,
                        record.environments.filter((e) => e.workspaceEnvEntry === binding.instance),
                    );
                }
                if (external !== undefined) {
                    for (const ext of external.bindings)
                        bindExternalRecord(this.#contexts.values(), record, ext, external.principal);
                }
            }, [...affectedIds]);
            return cloneRecord(record);
        });
    }

    detachEnvironment(ctxId: string, instance: string): Promise<ContextRecord> {
        return this.#write(async () => {
            const record = this.#record(ctxId, undefined, false);
            if (!record.environments.some((e) => e.instance === instance)) return cloneRecord(record);
            await this.#mutateAndPersist(() => {
                if (!this.#contexts.has(ctxId)) this.#contexts.set(ctxId, record);
                record.environments = record.environments.filter((e) => e.instance !== instance);
            }, [ctxId]);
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
            await this.#mutateAndPersist(() => this.#retireDeferredEnvironments(record, stale), [ctxId]);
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
            return {
                contexts: this.#allRecords().map((r) => cloneRecordForRead(r, now)),
                revision: this.objectRegistry.revision,
            };
        });
    }

    list(query: ContextQuery = {}): Promise<ContextRecord[]> {
        return this.#read(() => {
            const now = this.#now();
            const source = query.status === "active" ? [...this.#contexts.values()] : this.#allRecords();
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
            const overdue = [...this.#contexts.values()].filter((r) =>
                (r.status === "active" && Date.parse(r.expiresAt) <= now) ||
                (r.status !== "active" && r.cleanupPending === undefined),
            );
            if (overdue.length === 0) return;
            await this.#mutateAndPersist(() => {
                this.#expireOverdue(this.#now());
                for (const r of this.#contexts.values())
                    if (r.status !== "active" && r.cleanupPending === undefined) r.cleanupPending = true;
            }, overdue.map((r) => r.ctxId));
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
                await this.#mutateAndPersist(() => {
                    if (!this.#contexts.has(ctxId)) this.#contexts.set(ctxId, record);
                    record.status = "disabled";
                    record.cleanupPending = true;
                }, [ctxId]);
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
            await this.#mutateAndPersist(() => {
                this.#contexts.delete(ctxId);
                this.#archived.delete(ctxId);
                this.#persistedExpiresAt.delete(ctxId);
            }, [ctxId]);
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
            await this.#mutateAndPersist(() => {
                this.#queueWorkspaceAlertsCleanup(record, instance, env.workspace, binding.workspace);
                env.workspace = binding.workspace;
                env.temporaryDirectory = binding.temporaryDirectory;
            }, [ctxId]);
            return cloneRecord(record);
        });
    }

    syncObjectRegistry(): void {
        if (!this.#initialized) return;
        const activeIds = new Set<string>();
        for (const record of this.#contexts.values()) {
            const entry = contextEntryInstance(record);
            const entryId = entry ? this.objectRegistry.getInstanceByName(entry)?.id : undefined;
            if (!entryId) continue;
            activeIds.add(record.ctxId);
            const objStatus = record.status === "disabled" ? "disabled" : record.status === "expired" ? "stopped" : "active";
            const maskIds = (record.maskedInstances ?? [])
                .map((name) => this.objectRegistry.getInstanceByName(name)?.id)
                .filter((id): id is string => id !== undefined);
            this.objectRegistry.upsertContext({
                ctxId: record.ctxId,
                entryInstanceId: entryId,
                ...(maskIds.length > 0 ? { maskedInstanceIds: maskIds } : {}),
                status: objStatus,
            });
        }
        for (const existing of this.objectRegistry.listContexts()) {
            if (!existing.stateless && !activeIds.has(existing.ctxId)) {
                this.objectRegistry.removeContext(existing.ctxId);
            }
        }
    }

    #ensureState(): StateNode<StoredContextState> {
        return (this.#state ??=
            this.objectRegistry.getState<StoredContextState>(CONTEXT_STATE_PATH)
            ?? this.objectRegistry.state<StoredContextState>(
                CONTEXT_STATE_PATH,
                "contexts.state",
                { archived: {}, live: {} },
                { kind: "sqlite", migrate: () => migrateLegacyContextFiles(this.#filePath) },
            ));
    }

    #allRecords(): ContextStoredRecord[] {
        return [
            ...this.#contexts.values(),
            ...[...this.#archived.values()].filter((r) => !this.#contexts.has(r.ctxId)),
        ];
    }

    #archivedByInstance(instance: string): ContextStoredRecord[] {
        return [...this.#archived.values()].filter((r) =>
            r.environments.some((e) => e.instance === instance) ||
            r.remoteInstanceHandles?.some((h) => h.instance === instance) === true,
        );
    }

    #archivedByExternal(external: ContextExternalBinding, principal: string): ContextStoredRecord[] {
        return [...this.#archived.values()].filter((r) =>
            r.principal === principal && (r.externalBindings ?? []).some((c) => sameExternalBinding(c, external)),
        );
    }

    #peekRecord(ctxId: string): ContextStoredRecord | undefined {
        return this.#initialized && isCtxId(ctxId) ? (this.#contexts.get(ctxId) ?? this.#archived.get(ctxId)) : undefined;
    }

    #activeRecord(ctxId: string, warm = true): ContextStoredRecord {
        const record = this.#record(ctxId, undefined, warm);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    #record(ctxId: string, principal?: string, warm = true): ContextStoredRecord {
        const record = isCtxId(ctxId) ? (this.#contexts.get(ctxId) ?? this.#archived.get(ctxId)) : undefined;
        if (record === undefined || (principal !== undefined && record.principal !== principal))
            throw invalidContext(ctxId);
        if (warm && !this.#contexts.has(ctxId)) this.#contexts.set(ctxId, cloneStoredRecord(record));
        return this.#contexts.get(ctxId) ?? record;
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
            await this.#touchRecord(record, now);
            return cloneRecord(record);
        }
        await this.#mutateAndPersist(() => {
            record.status = "active";
            record.cleanupPending = undefined;
            record.retiredEnvironmentInstances = undefined;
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
        }, [record.ctxId]);
        return cloneRecord(record);
    }

    async #touchRecord(record: ContextStoredRecord, now: number): Promise<void> {
        const previous = cloneStoredRecord(record);
        const persistedUntil = this.#persistedExpiresAt.get(record.ctxId) ?? Date.parse(record.expiresAt);
        this.#persistedExpiresAt.set(record.ctxId, persistedUntil);
        record.lastAccessedAt = new Date(now).toISOString();
        record.expiresAt = new Date(now + this.#ttlMs).toISOString();
        if (persistedUntil - now > this.#ttlMs / 2) return;
        try { await this.#persist(); } catch (error) {
            this.#contexts.set(previous.ctxId, previous);
            throw error;
        }
    }

    #expireOverdue(now: number): boolean {
        let changed = false;
        for (const record of this.#contexts.values()) {
            if (record.status === "active" && Date.parse(record.expiresAt) <= now) {
                record.status = "expired";
                changed = true;
            }
        }
        return changed;
    }

    #archiveIfSettled(record: ContextStoredRecord | undefined): boolean {
        if (
            this.#filePath === undefined ||
            record?.status !== "expired" ||
            record.cleanupPending !== false ||
            (record.pendingEnvironmentCleanup?.length ?? 0) !== 0
        ) return false;
        const entryInstance = contextEntryInstance(record);
        this.#archived.set(record.ctxId, {
            ...(record.autoRemote === undefined ? {} : { autoRemote: record.autoRemote }),
            createdAt: record.createdAt,
            ctxId: record.ctxId,
            ...(entryInstance === undefined ? {} : { entryInstance }),
            environments: record.environments.map(({ instance, workspace, workspaceEnvEntry }) => ({
                instance,
                ...(workspace === undefined ? {} : { workspace }),
                ...(workspaceEnvEntry === undefined ? {} : { workspaceEnvEntry }),
            })),
            expiresAt: record.expiresAt,
            lastAccessedAt: record.lastAccessedAt,
            principal: record.principal,
            status: "expired",
            cleanupPending: false,
            ...(record.externalBindings === undefined ? {} : { externalBindings: record.externalBindings }),
            ...(record.remoteInstanceHandles === undefined ? {} : { remoteInstanceHandles: record.remoteInstanceHandles }),
            ...(record.maskedInstances === undefined ? {} : { maskedInstances: record.maskedInstances }),
        });
        return true;
    }

    #collectAllSettled(): boolean {
        let collected = false;
        for (const record of this.#contexts.values()) {
            if (!this.#archiveIfSettled(record)) continue;
            this.#contexts.delete(record.ctxId);
            this.#persistedExpiresAt.delete(record.ctxId);
            collected = true;
        }
        return collected;
    }

    #compactTerminalContexts(): boolean {
        const terminal = [...this.#contexts.values()]
            .filter((r) => r.status === "disabled")
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ctxId.localeCompare(b.ctxId));
        let changed = false;
        for (const record of terminal.slice(0, Math.max(0, terminal.length - this.#maxTerminalContexts))) {
            if (record.cleanupPending === false) {
                this.#contexts.delete(record.ctxId);
                this.#persistedExpiresAt.delete(record.ctxId);
                changed = true;
            } else if (record.cleanupPending !== true) {
                record.cleanupPending = true;
                changed = true;
            }
        }
        return changed;
    }

    async #persist(): Promise<void> {
        if (this.#filePath === undefined && this.#state === undefined) return;
        const state = this.#ensureState();
        for (const id of this.#contexts.keys()) this.#archived.delete(id);
        const live = Object.fromEntries([...this.#contexts.entries()].map(([k, v]) => [k, cloneStoredRecord(v)]));
        const archived = Object.fromEntries([...this.#archived.entries()].map(([k, v]) => [k, cloneStoredRecord(v)]));
        await state.update(() => ({ archived, live }));
        for (const record of this.#contexts.values()) {
            this.#persistedExpiresAt.set(record.ctxId, Date.parse(record.expiresAt));
        }
    }

    async #withRollback(operation: () => Promise<void>): Promise<void> {
        const prevLive = cloneContextMap(this.#contexts);
        const prevArchived = cloneContextMap(this.#archived);
        try { await operation(); } catch (error) {
            restoreContextMap(this.#contexts, prevLive);
            restoreContextMap(this.#archived, prevArchived);
            throw error;
        }
    }

    async #mutateAndPersist(mutate: () => void, hintedIds?: readonly string[]): Promise<void> {
        const beforeIds = new Set(this.#contexts.keys());
        await this.#withRollback(async () => {
            mutate();
            this.#expireOverdue(this.#now());
            this.#compactTerminalContexts();
            await this.#persist();
        });
        const changed = new Set<string>(hintedIds ?? []);
        for (const id of beforeIds) if (!this.#contexts.has(id)) changed.add(id);
        for (const id of this.#contexts.keys()) if (!beforeIds.has(id) || hintedIds === undefined) changed.add(id);
        this.#syncObjectRegistry([...changed]);
    }

    #syncObjectRegistry(changedIds: readonly string[]): void {
        if (!this.#initialized) return;
        this.syncObjectRegistry();
        const unique = [...new Set(changedIds)].sort();
        if (unique.length === 0) return;
        const terminal = unique.filter((ctxId) => {
            const record = this.#contexts.get(ctxId);
            return record?.status === "disabled" || (record === undefined && !this.#archived.has(ctxId));
        });
        for (const ctxId of terminal) {
            this.objectRegistry.removeContext(ctxId);
        }
        this.objectRegistry.notify(
            "context",
            {
                ctxIds: unique,
                ...(terminal.length === 0 ? {} : { terminalCtxIds: terminal }),
            },
            "/contexts",
        );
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
        const cold = this.#archivedByExternal(external, principal).filter((r) => !this.#contexts.has(r.ctxId));
        return [...hot, ...cold];
    }

    #collectSettled(ctxId: string): Promise<void> {
        return this.#enqueue(async () => {
            if (!this.#archiveIfSettled(this.#contexts.get(ctxId))) return;
            await this.#mutateAndPersist(() => {
                this.#contexts.delete(ctxId);
                this.#persistedExpiresAt.delete(ctxId);
            }, [ctxId]);
        });
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("MCP context registry is not initialized.");
    }

    #enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#operation.then(operation, operation);
        this.#operation = next.then(() => undefined, () => undefined);
        return next;
    }

    #read<Result>(operation: () => Promise<Result> | Result): Promise<Result> {
        return this.#enqueue(async () => {
            this.#assertInitialized();
            return await operation();
        });
    }

    #write<Result>(operation: () => Promise<Result> | Result): Promise<Result> {
        return this.#enqueue(async () => {
            this.#assertInitialized();
            return await operation();
        });
    }
}

function migrateLegacyContextFiles(filePath: string | undefined) {
    if (!filePath) return undefined;
    const live: Record<string, ContextStoredRecord> = {};
    const archived: Record<string, ContextStoredRecord> = {};
    const cleanupFiles: string[] = [];

    let raw: string | undefined;
    try { raw = readFileSync(filePath, "utf8"); }
    catch (error) { if (!isMissing(error)) throw error; }
    if (raw !== undefined) {
        let parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed) && parsed.version === 1) parsed = migrateContextDocument(parsed);
        if (!isDocument(parsed)) throw new Error(`Invalid MCP context registry: ${filePath}`);
        for (const value of parsed.contexts) {
            const record = parseRecord(value);
            if (!record) throw new Error(`Invalid MCP context registry record: ${filePath}`);
            live[record.ctxId] = record;
        }
        cleanupFiles.push(filePath);
    }

    const archivePath = `${filePath}.identity.sqlite3`;
    if (existsSync(archivePath)) {
        const db = new DatabaseSync(archivePath, { readOnly: true });
        try {
            const rows = db.prepare("SELECT ctx_id, record FROM context_identity").all() as Array<{ ctx_id: string; record: unknown }>;
            for (const row of rows) {
                if (typeof row.record !== "string") continue;
                const record = parseRecord(JSON.parse(row.record) as unknown);
                if (record && record.ctxId === row.ctx_id && !(row.ctx_id in live)) archived[row.ctx_id] = record;
            }
        } finally {
            db.close();
        }
        cleanupFiles.push(archivePath, `${archivePath}-wal`, `${archivePath}-shm`);
    }

    if (cleanupFiles.length === 0) return undefined;
    return {
        value: { archived, live },
        finalize: () => { for (const f of cleanupFiles) rmSync(f, { force: true }); },
    };
}
