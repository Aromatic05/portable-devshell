import { randomUUID } from "node:crypto";

import {
    controlErrorCodes,
    createRemoteError,
    isRemoteInstanceAllowed,
    type ContextBinding,
    type ContextEnvironment,
    type ContextEnvironmentBinding,
    type ContextEnvironmentCleanup,
    type ContextExternalBinding,
    type ContextInstanceReference,
    type ContextMaskedInstance,
    type ContextQuery,
    type ContextRecord,
    type ContextSnapshot,
    type ContextValidationBinding,
} from "@portable-devshell/shared";

import type { ContextRegistryPort } from "../Api.js";
import {
    defaultContextTerminalHistory,
    defaultContextTtlMs,
    parseContextEnvironments,
    type ContextRegistryOptions,
    type ContextStoredRecord,
} from "../Model.js";
import { ContextChangeHub } from "./Change.js";
import { ContextCleanupLedger } from "./Ledger.js";
import { ContextRegistryPersistence } from "./Persistence.js";
import {
    appendEnvironmentCleanup,
    bindExternalRecord,
    cloneRecord,
    cloneRecordForRead,
    contextEntryInstance,
    contextEnvironment,
    disabledContext,
    invalidContext,
    invalidExternalBinding,
    isCtxId,
    isExternalBinding,
    maskedInstance,
    sameExternalBinding,
} from "./Record.js";
import { ContextRemoteHandleStore } from "./RemoteHandles.js";

export class ContextRegistry implements ContextRegistryPort {
    readonly changes = new ContextChangeHub();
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
        const maxTerminalContexts =
            options.maxTerminalContexts ?? defaultContextTerminalHistory;
        this.#ttlMs = options.ttlMs ?? defaultContextTtlMs;
        if (
            !Number.isSafeInteger(maxTerminalContexts) ||
            maxTerminalContexts < 0
        ) {
            throw new Error(
                "MCP context maxTerminalContexts must be a non-negative safe integer.",
            );
        }
        if (!Number.isFinite(this.#ttlMs) || this.#ttlMs <= 0) {
            throw new Error(
                "MCP context ttlMs must be a positive finite number.",
            );
        }

        this.#idFactory = options.idFactory ?? (() => `ctx-${randomUUID()}`);
        this.#now = options.now ?? Date.now;
        this.#remoteAcl = options.remoteAcl;
        this.#initialized = options.filePath === undefined;

        this.#persistence = new ContextRegistryPersistence({
            contexts: this.#contexts,
            ...(options.filePath === undefined
                ? {}
                : { filePath: options.filePath }),
            maxTerminalContexts,
            now: this.#now,
            ttlMs: this.#ttlMs,
        });
        this.#ledger = new ContextCleanupLedger({
            records: this.#contexts,
            assertInitialized: () => this.#assertInitialized(),
            run: <Result>(operation: () => Promise<Result>) =>
                this.#runWrite(operation),
            runRead: <Result>(operation: () => Promise<Result>) =>
                this.#runRead(operation),
            mutate: (operation: () => void) =>
                this.#persistence.mutateAndPersist(operation),
        });
        this.#remoteHandles = new ContextRemoteHandleStore({
            contexts: this.#contexts,
            activeRecord: (ctxId, warm) => this.#activeRecord(ctxId, warm),
            archivedByInstance: (instance) =>
                this.#persistence.archivedByInstance(instance),
            assertInitialized: () => this.#assertInitialized(),
            isRemoteAllowed: (entryInstance, targetInstance) =>
                this.#isRemoteAllowed(entryInstance, targetInstance),
            mutate: (operation) =>
                this.#persistence.mutateAndPersist(operation),
            now: this.#now,
            runRead: <Result>(operation: () => Promise<Result>) =>
                this.#runRead(operation),
            runWrite: <Result>(operation: () => Promise<Result>) =>
                this.#runWrite(operation),
        });
    }

    async initialize(): Promise<void> {
        await this.#runWrite(async () => {
            if (this.#initialized) return;
            await this.#persistence.initialize();
            this.#initialized = true;
        });
    }

    close(): void {
        this.#persistence.close();
    }

    async create(binding: ContextBinding): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const environments = parseContextEnvironments(
                binding.environments === undefined ? [] : binding.environments,
            );
            if (environments === undefined) {
                throw new Error(
                    "Invalid Context environments: each instance must have at most one valid environment.",
                );
            }
            const now = this.#now();
            let ctxId = this.#idFactory();
            while (
                this.#contexts.has(ctxId) ||
                this.#persistence.hasArchived(ctxId)
            ) {
                ctxId = `ctx-${randomUUID()}`;
            }
            const at = new Date(now).toISOString();
            const entryInstance = environments[0]?.instance;
            const record: ContextStoredRecord = {
                ...(binding.autoRemote === true ? { autoRemote: true } : {}),
                principal: binding.principal,
                createdAt: at,
                ctxId,
                ...(entryInstance === undefined ? {} : { entryInstance }),
                environments,
                expiresAt: new Date(now + this.#ttlMs).toISOString(),
                lastAccessedAt: at,
                status: "active",
            };
            for (const env of environments.slice(1)) {
                this.#assertRemoteAclAllowed(record, env.instance);
            }
            await this.#persistence.mutateAndPersist(() => {
                this.#contexts.set(ctxId, record);
            });
            return cloneRecord(record);
        });
    }

    async lookupExternal(
        external: ContextExternalBinding,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord | undefined> {
        return await this.#runRead(async () => {
            this.#assertInitialized();
            if (!isExternalBinding(external)) {
                throw invalidExternalBinding();
            }
            const matches = this.#externalMatches(external, binding.principal);
            if (matches.length === 0) return undefined;
            if (matches.length !== 1) throw invalidExternalBinding();
            return cloneRecordForRead(matches[0]!, this.#now());
        });
    }

    lookupContextByRemoteHandle(
        handle: string,
        binding: ContextValidationBinding,
        instance: string,
    ): Promise<ContextRecord | undefined> {
        return this.#remoteHandles.lookupContextByRemoteHandle(
            handle,
            binding,
            instance,
        );
    }

    async lookup(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord> {
        return await this.#runRead(async () => {
            this.#assertInitialized();
            return cloneRecordForRead(
                this.#record(ctxId, binding.principal, false),
                this.#now(),
            );
        });
    }

    async validateAndTouch(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId);
            if (record.principal !== binding.principal) {
                throw invalidContext(ctxId);
            }
            if (
                record.status === "expired" ||
                Date.parse(record.expiresAt) <= this.#now()
            ) {
                return await this.#renew(record);
            }
            const now = await this.#requireActive(record);
            await this.#persistence.touchRecord(record, now);
            return cloneRecord(record);
        });
    }

    async validate(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord> {
        const record = await this.lookup(ctxId, binding);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    async validateForInstance(
        ctxId: string,
        instance: string,
    ): Promise<ContextRecord> {
        return await this.#runRead(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId, undefined, false);
            await this.#requireActive(record);
            if ((record.maskedInstances ?? []).includes(instance)) {
                throw maskedInstance(ctxId, instance);
            }
            this.#assertRemoteAclAllowed(record, instance);
            if (contextEnvironment(record, instance) === undefined) {
                throw invalidContext(ctxId);
            }
            return cloneRecord(record);
        });
    }

    async resolveEnvironment(
        ctxId: string,
        instance: string,
    ): Promise<ContextEnvironment | undefined> {
        return await this.#runRead(async () => {
            this.#assertInitialized();
            const record = this.#activeRecord(ctxId, false);
            if ((record.maskedInstances ?? []).includes(instance)) {
                return undefined;
            }
            const entryInstance = contextEntryInstance(record);
            if (
                entryInstance !== undefined &&
                instance !== entryInstance &&
                !this.#isRemoteAllowed(entryInstance, instance)
            ) {
                return undefined;
            }
            const environment = contextEnvironment(record, instance);
            return environment === undefined ? undefined : { ...environment };
        });
    }

    async assertInstanceAvailable(
        ctxId: string,
        instance: string,
    ): Promise<void> {
        await this.#runRead(async () => {
            this.#assertInitialized();
            const record = this.#activeRecord(ctxId, false);
            if ((record.maskedInstances ?? []).includes(instance)) {
                throw maskedInstance(ctxId, instance);
            }
            this.#assertRemoteAclAllowed(record, instance);
        });
    }

    async detachInstance(instance: string): Promise<ContextRecord[]> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            for (const archived of this.#persistence.archivedByInstance(
                instance,
            )) {
                this.#record(archived.ctxId);
            }
            const affected = [...this.#contexts.values()].filter(
                (record) =>
                    record.environments.some(
                        (environment) => environment.instance === instance,
                    ) ||
                    record.remoteInstanceHandles?.some(
                        (reference) => reference.instance === instance,
                    ) === true,
            );
            if (affected.length === 0) return [];
            await this.#persistence.mutateAndPersist(() => {
                for (const record of affected) {
                    const environment = record.environments.find(
                        (candidate) => candidate.instance === instance,
                    );
                    if (environment !== undefined) {
                        appendEnvironmentCleanup(record, {
                            instance,
                            kind: "instance_reference",
                        });
                        if (environment.workspace !== undefined) {
                            appendEnvironmentCleanup(record, {
                                instance,
                                kind: "alerts",
                                workspace: environment.workspace,
                            });
                        }
                    }
                    record.environments = record.environments.filter(
                        (environment) => environment.instance !== instance,
                    );
                    record.remoteInstanceHandles =
                        record.remoteInstanceHandles?.filter(
                            (reference) => reference.instance !== instance,
                        );
                    if (record.remoteInstanceHandles?.length === 0) {
                        record.remoteInstanceHandles = undefined;
                    }
                }
            });
            return affected.map(cloneRecord);
        });
    }

    async attachEnvironment(
        ctxId: string,
        binding: ContextEnvironmentBinding,
        external?: {
            bindings: readonly ContextExternalBinding[];
            principal: string;
        },
        workspaceSwitch?: { signal?: AbortSignal },
    ): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId);
            await this.#requireActive(record);
            if ((record.maskedInstances ?? []).includes(binding.instance)) {
                throw maskedInstance(ctxId, binding.instance);
            }
            this.#assertRemoteAclAllowed(record, binding.instance);
            if (
                external !== undefined &&
                (record.principal !== external.principal ||
                    external.bindings.some(
                        (candidate) => !isExternalBinding(candidate),
                    ))
            ) {
                throw invalidExternalBinding();
            }
            if (external !== undefined) {
                for (const externalBinding of external.bindings) {
                    for (const previous of this.#persistence.archivedByExternal(
                        externalBinding,
                        external.principal,
                    )) {
                        this.#record(previous.ctxId);
                    }
                }
            }
            await this.#persistence.mutateAndPersist(() => {
                workspaceSwitch?.signal?.throwIfAborted();
                if (record.entryInstance === undefined) {
                    record.entryInstance = binding.instance;
                }
                const index = record.environments.findIndex(
                    (environment) => environment.instance === binding.instance,
                );
                const current =
                    index < 0 ? undefined : record.environments[index];
                if (
                    current?.workspace !== undefined &&
                    binding.workspace !== undefined &&
                    current.workspace !== binding.workspace
                ) {
                    appendEnvironmentCleanup(record, {
                        instance: binding.instance,
                        kind: "alerts",
                        workspace: current.workspace,
                    });
                }
                const { workspaceEnvEntry: _previousEntry, ...currentBinding } = current ?? {};
                const next: ContextEnvironment =
                    binding.workspace === undefined
                        ? { ...currentBinding, instance: binding.instance }
                        : {
                              instance: binding.instance,
                              ...(binding.temporaryDirectory === undefined
                                  ? {}
                                  : {
                                        temporaryDirectory:
                                            binding.temporaryDirectory,
                                    }),
                              workspace: binding.workspace,
                              ...(binding.workspaceEnvEntry === undefined
                                  ? {}
                                  : { workspaceEnvEntry: binding.workspaceEnvEntry }),
                          };
                if (index < 0) {
                    record.environments.push(next);
                } else {
                    record.environments[index] = next;
                }
                if (workspaceSwitch !== undefined && binding.workspace !== undefined && current?.workspace !== binding.workspace) {
                    // The new entry workspace and retirement of its old peers are one commit.
                    this.#retireWorkspaceEnv(record, record.environments.filter(
                        (environment) => environment.workspaceEnvEntry === binding.instance,
                    ));
                }
                if (external !== undefined) {
                    for (const externalBinding of external.bindings) {
                        bindExternalRecord(
                            this.#contexts.values(),
                            record,
                            externalBinding,
                            external.principal,
                        );
                    }
                }
            });
            return cloneRecord(record);
        });
    }

    async detachEnvironment(
        ctxId: string,
        instance: string,
    ): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId, undefined, false);
            if (
                !record.environments.some(
                    (environment) => environment.instance === instance,
                )
            ) {
                return cloneRecord(record);
            }
            await this.#persistence.mutateAndPersist(() => {
                if (!this.#contexts.has(ctxId)) {
                    this.#contexts.set(ctxId, record);
                }
                record.environments = record.environments.filter(
                    (environment) => environment.instance !== instance,
                );
            });
            return cloneRecord(record);
        });
    }

    async pruneWorkspaceEnv(
        ctxId: string,
        entryInstance: string,
        retained: ReadonlySet<string>,
    ): Promise<void> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId);
            const stale = record.environments.filter(({ instance, workspaceEnvEntry }) =>
                workspaceEnvEntry === entryInstance && !retained.has(instance),
            );
            if (stale.length === 0) return;
            await this.#persistence.mutateAndPersist(() => {
                this.#retireWorkspaceEnv(record, stale);
            });
        });
    }

    #retireWorkspaceEnv(record: ContextStoredRecord, stale: readonly ContextEnvironment[]): void {
        record.environments = record.environments.filter((environment) => !stale.includes(environment));
        for (const { instance, workspace } of stale) {
            if (workspace !== undefined) {
                appendEnvironmentCleanup(record, { deferWhileActive: true, instance, kind: "alerts", workspace });
            }
            appendEnvironmentCleanup(record, { deferWhileActive: true, instance, kind: "instance_reference" });
        }
    }

    referenceInstance(
        ctxId: string,
        instance: string,
    ): Promise<ContextInstanceReference | undefined> {
        return this.#remoteHandles.referenceInstance(ctxId, instance);
    }

    visibleInstance(ctxId: string, target: { name: string } | { handle: string }): string {
        return this.#remoteHandles.visibleInstance(ctxId, target);
    }

    isInstanceMasked(ctxId: string, instance: string): boolean {
        if (!this.#initialized || !isCtxId(ctxId)) return false;
        const record =
            this.#contexts.get(ctxId) ?? this.#persistence.getArchived(ctxId);
        return (record?.maskedInstances ?? []).includes(instance);
    }

    getEntryInstance(ctxId: string): string | undefined {
        if (!this.#initialized || !isCtxId(ctxId)) return undefined;
        const record =
            this.#contexts.get(ctxId) ?? this.#persistence.getArchived(ctxId);
        return record === undefined ? undefined : contextEntryInstance(record);
    }

    getMaskedInstances(ctxId: string): readonly string[] {
        if (!this.#initialized || !isCtxId(ctxId)) return [];
        const record =
            this.#contexts.get(ctxId) ?? this.#persistence.getArchived(ctxId);
        return [...(record?.maskedInstances ?? [])];
    }

    resolveRemoteInstanceHandle(
        ctxId: string,
        handle: string,
    ): Promise<string> {
        return this.#remoteHandles.resolveRemoteInstanceHandle(ctxId, handle);
    }

    maskRemoteInstance(
        ctxId: string,
        handle: string,
    ): Promise<ContextMaskedInstance> {
        return this.#remoteHandles.maskRemoteInstance(ctxId, handle);
    }

    async snapshot(): Promise<ContextSnapshot> {
        return this.#runRead(async () => {
            this.#assertInitialized();
            const now = this.#now();
            this.#publishPublicChanges(now);
            return {
                contexts: this.#persistence
                    .allRecords()
                    .map((record) => cloneRecordForRead(record, now)),
                revision: this.changes.revision,
            };
        });
    }

    async list(query: ContextQuery = {}): Promise<ContextRecord[]> {
        return await this.#runRead(async () => {
            this.#assertInitialized();
            const now = this.#now();
            return (
                query.status === "active"
                    ? [...this.#contexts.values()]
                    : this.#persistence.allRecords()
            )
                .map((record) => cloneRecordForRead(record, now))
                .filter(
                    (record) =>
                        (query.instance === undefined &&
                            query.workspace === undefined) ||
                        record.environments.some(
                            (environment) =>
                                (query.instance === undefined ||
                                    environment.instance === query.instance) &&
                                (query.workspace === undefined ||
                                    environment.workspace === query.workspace),
                        ),
                )
                .filter(
                    (record) =>
                        query.status === undefined ||
                        record.status === query.status,
                )
                .sort((left, right) =>
                    left.createdAt.localeCompare(right.createdAt),
                );
        });
    }

    async listCleanupPending(): Promise<ContextRecord[]> {
        await this.#runWrite(async () => {
            this.#assertInitialized();
            if (
                [...this.#contexts.values()].some(
                    (record) =>
                        (record.status === "active" &&
                            Date.parse(record.expiresAt) <= this.#now()) ||
                        (record.status !== "active" &&
                            record.cleanupPending === undefined),
                )
            ) {
                await this.#persistence.mutateAndPersist(() => {
                    this.#persistence.expireOverdue(this.#now());
                    for (const record of this.#contexts.values()) {
                        if (
                            record.status !== "active" &&
                            record.cleanupPending === undefined
                        ) {
                            record.cleanupPending = true;
                        }
                    }
                });
            }
        });
        return this.#ledger.listCleanupPending();
    }

    listRetiredEnvironmentInstances(
        ...args: Parameters<
            ContextCleanupLedger["listRetiredEnvironmentInstances"]
        >
    ) {
        return this.#ledger.listRetiredEnvironmentInstances(...args);
    }

    settleEnvironmentRetirement(
        ...args: Parameters<ContextCleanupLedger["settleEnvironmentRetirement"]>
    ) {
        return this.#ledger.settleEnvironmentRetirement(...args);
    }

    listEnvironmentCleanup(
        ...args: Parameters<ContextCleanupLedger["listEnvironmentCleanup"]>
    ): ReturnType<ContextCleanupLedger["listEnvironmentCleanup"]> {
        return this.#ledger.listEnvironmentCleanup(...args);
    }

    async recordEnvironmentCleanup(
        ctxId: string,
        cleanup: ContextEnvironmentCleanup,
    ): Promise<void> {
        await this.#runWrite(async () => {
            this.#assertInitialized();
            this.#record(ctxId);
        });
        await this.#ledger.recordEnvironmentCleanup(ctxId, cleanup);
    }

    async disable(ctxId: string): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId, undefined, false);
            if (
                record.status !== "disabled" ||
                record.cleanupPending === undefined
            ) {
                await this.#persistence.mutateAndPersist(() => {
                    if (!this.#contexts.has(ctxId)) {
                        this.#contexts.set(ctxId, record);
                    }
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

    async park(ctxId: string): Promise<void> {
        await this.#collectSettled(ctxId);
    }

    async settleEnvironmentCleanup(
        ctxId: string,
        cleanup: ContextEnvironmentCleanup,
    ): Promise<void> {
        await this.#ledger.settleEnvironmentCleanup(ctxId, cleanup);
        await this.#collectSettled(ctxId);
    }

    async discard(ctxId: string): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId, undefined, false);
            if (this.#contexts.has(ctxId)) {
                await this.#persistence.mutateAndPersist(() => {
                    this.#contexts.delete(ctxId);
                });
            }
            this.#persistence.forget(ctxId);
            return cloneRecord(record);
        });
    }

    async renewForPrincipal(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            return await this.#renew(this.#record(ctxId, binding.principal));
        });
    }

    async renew(ctxId: string): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            return await this.#renew(this.#record(ctxId));
        });
    }

    async updateWorkerState(
        ctxId: string,
        instance: string,
        binding: Pick<
            ContextEnvironmentBinding,
            "temporaryDirectory" | "workspace"
        >,
    ): Promise<ContextRecord> {
        return await this.#runWrite(async () => {
            this.#assertInitialized();
            const record = this.#record(ctxId);
            await this.#requireActive(record);
            if ((record.maskedInstances ?? []).includes(instance)) {
                throw maskedInstance(ctxId, instance);
            }
            this.#assertRemoteAclAllowed(record, instance);
            const environment = contextEnvironment(record, instance);
            if (environment === undefined) {
                throw invalidContext(ctxId);
            }
            await this.#persistence.mutateAndPersist(() => {
                if (
                    environment.workspace !== undefined &&
                    environment.workspace !== binding.workspace
                ) {
                    appendEnvironmentCleanup(record, {
                        instance,
                        kind: "alerts",
                        workspace: environment.workspace,
                    });
                }
                environment.workspace = binding.workspace;
                environment.temporaryDirectory = binding.temporaryDirectory;
            });
            return cloneRecord(record);
        });
    }

    #activeRecord(ctxId: string, warm = true): ContextStoredRecord {
        const record = this.#record(ctxId, undefined, warm);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    #record(
        ctxId: string,
        principal?: string,
        warm = true,
    ): ContextStoredRecord {
        const record = isCtxId(ctxId)
            ? (this.#contexts.get(ctxId) ??
              this.#persistence.getArchived(ctxId))
            : undefined;
        if (
            record === undefined ||
            (principal !== undefined && record.principal !== principal)
        ) {
            throw invalidContext(ctxId);
        }
        if (warm && !this.#contexts.has(ctxId)) {
            this.#contexts.set(ctxId, record);
        }
        return record;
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
            // Re-evaluate attached remote environments against the entry
            // instance's CURRENT security.remote ACL and monotonic masks upon
            // recovery from TTL archive.
            const entryInstance = contextEntryInstance(record);
            if (entryInstance !== undefined) {
                const masked = new Set(record.maskedInstances ?? []);
                const revoked = record.environments.filter(
                    (environment) =>
                        environment.instance !== entryInstance &&
                        (masked.has(environment.instance) ||
                            !this.#isRemoteAllowed(
                                entryInstance,
                                environment.instance,
                            )),
                );
                if (revoked.length > 0) {
                    const revokedSet = new Set(revoked.map((env) => env.instance));
                    record.environments = record.environments.filter(
                        (environment) => !revokedSet.has(environment.instance),
                    );
                    for (const env of revoked) {
                        if (env.workspace !== undefined) {
                            appendEnvironmentCleanup(record, {
                                deferWhileActive: true,
                                instance: env.instance,
                                kind: "alerts",
                                workspace: env.workspace,
                            });
                        }
                        appendEnvironmentCleanup(record, {
                            deferWhileActive: true,
                            instance: env.instance,
                            kind: "instance_reference",
                        });
                    }
                }
            }
            record.lastAccessedAt = new Date(now).toISOString();
            record.expiresAt = new Date(now + this.#ttlMs).toISOString();
        });
        return cloneRecord(record);
    }

    #isRemoteAllowed(entryInstance: string, targetInstance: string): boolean {
        if (this.#remoteAcl === undefined || targetInstance === entryInstance) {
            return true;
        }
        return isRemoteInstanceAllowed(
            entryInstance,
            targetInstance,
            this.#remoteAcl(entryInstance),
        );
    }

    #assertRemoteAclAllowed(
        record: ContextStoredRecord,
        targetInstance: string,
    ): void {
        const entryInstance = contextEntryInstance(record);
        if (entryInstance === undefined || targetInstance === entryInstance) {
            return;
        }
        if (this.#isRemoteAllowed(entryInstance, targetInstance)) {
            return;
        }
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }

    async #requireActive(record: ContextStoredRecord): Promise<number> {
        if (record.status === "disabled") throw disabledContext(record.ctxId);
        return this.#now();
    }

    #externalMatches(
        external: ContextExternalBinding,
        principal: string,
    ): ContextStoredRecord[] {
        const hot = [...this.#contexts.values()].filter(
            (record) =>
                record.principal === principal &&
                (record.externalBindings ?? []).some((candidate) =>
                    sameExternalBinding(candidate, external),
                ),
        );
        const cold = this.#persistence
            .archivedByExternal(external, principal)
            .filter((record) => !this.#contexts.has(record.ctxId));
        return [...hot, ...cold];
    }

    async #collectSettled(ctxId: string): Promise<void> {
        await this.#runWrite(async () => {
            await this.#persistence.collectSettled(ctxId);
        });
    }

    #assertInitialized(): void {
        if (!this.#initialized) {
            throw new Error("MCP context registry is not initialized.");
        }
    }

    snapshotObjectCoreContexts(): readonly {
        readonly ctxId: string;
        readonly entryInstance: string;
        readonly maskedInstances?: readonly string[];
        readonly status: "active" | "disabled" | "expired";
    }[] {
        const snapshots: Array<{
            readonly ctxId: string;
            readonly entryInstance: string;
            readonly maskedInstances?: readonly string[];
            readonly status: "active" | "disabled" | "expired";
        }> = [];
        for (const record of this.#contexts.values()) {
            const entryInstance = contextEntryInstance(record);
            if (entryInstance === undefined) continue;
            const maskedInstances =
                record.maskedInstances === undefined ||
                record.maskedInstances.length === 0
                    ? undefined
                    : [...record.maskedInstances].sort();
            snapshots.push({
                ctxId: record.ctxId,
                entryInstance,
                ...(maskedInstances === undefined ? {} : { maskedInstances }),
                status: record.status,
            });
        }
        return snapshots;
    }

    #publishPublicChanges(now?: number): void {
        if (!this.#initialized) return;
        const observedAt = now ?? this.#now();
        const current = new Map(
            [...this.#contexts.values()].map((record) => [
                record.ctxId,
                JSON.stringify({
                    entryInstance: contextEntryInstance(record) ?? null,
                    maskedInstances: [...(record.maskedInstances ?? [])].sort(),
                    publicRecord: cloneRecordForRead(record, observedAt),
                }),
            ]),
        );
        const changed = [
            ...new Set([...this.#publicRecords.keys(), ...current.keys()]),
        ].filter(
            (ctxId) => this.#publicRecords.get(ctxId) !== current.get(ctxId),
        );
        this.#publicRecords.clear();
        for (const [ctxId, record] of current) {
            this.#publicRecords.set(ctxId, record);
        }
        const terminal = changed.filter((ctxId) => {
            const record = this.#contexts.get(ctxId);
            return (
                record?.status === "disabled" ||
                (record === undefined && !this.#persistence.hasArchived(ctxId))
            );
        });
        this.changes.publish(changed, terminal);
    }

    async #runRead<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#operation.then(operation, operation);
        this.#operation = result.then(
            () => undefined,
            () => undefined,
        );
        return await result;
    }

    async #runWrite<T>(operation: () => Promise<T>): Promise<T> {
        const observe = async () => {
            try {
                return await operation();
            } finally {
                this.#publishPublicChanges();
            }
        };
        const result = this.#operation.then(observe, observe);
        this.#operation = result.then(
            () => undefined,
            () => undefined,
        );
        return await result;
    }
}
