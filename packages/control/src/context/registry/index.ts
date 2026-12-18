import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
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
import type { ContextEnvironmentRetiredEvent, ContextRegistryPort } from "../Api.js";
import {
    defaultContextTerminalHistory,
    defaultContextTtlMs,
    parseContextEnvironments,
    type ContextRegistryOptions,
    type ContextStoredRecord,
} from "../Model.js";
import type { StateNode } from "../../object/Api.js";
import { ObjectRegistry } from "../../object/Public.js";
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
    invalidRemoteHandle,
    isCtxId,
    isExternalBinding,
    maskedInstance,
    parseEnvironmentCleanup,
    parseRecord,
    sameEnvironmentCleanup,
    sameExternalBinding,
} from "./Record.js";

interface StoredContextState {
    archived: Record<string, ContextStoredRecord>;
    live: Record<string, ContextStoredRecord>;
}

const CONTEXT_STATE_PATH = "/contexts/state";
const REGISTRY_LOCK = "context-registry";

export class ContextRegistry implements ContextRegistryPort {
    readonly objectRegistry: ObjectRegistry;
    readonly #ownedRegistry?: ObjectRegistry;
    readonly #durable: boolean;
    readonly #idFactory: () => string;
    readonly #maxTerminalContexts: number;
    readonly #now: () => number;
    readonly #remoteAcl?: (entryInstance: string) => readonly string[];
    readonly #softTouches = new Map<string, { expiresAt: string; lastAccessedAt: string }>();
    readonly #ttlMs: number;
    #data: StoredContextState = { archived: {}, live: {} };
    #state?: StateNode<StoredContextState>;
    #initialized = false;

    constructor(options: ContextRegistryOptions = {}) {
        const maxTerminalContexts = options.maxTerminalContexts ?? defaultContextTerminalHistory;
        this.#ttlMs = options.ttlMs ?? defaultContextTtlMs;
        if (!Number.isSafeInteger(maxTerminalContexts) || maxTerminalContexts < 0)
            throw new Error("MCP context maxTerminalContexts must be a non-negative safe integer.");
        if (!Number.isFinite(this.#ttlMs) || this.#ttlMs <= 0)
            throw new Error("MCP context ttlMs must be a positive finite number.");

        this.#maxTerminalContexts = maxTerminalContexts;
        this.objectRegistry =
            options.objectRegistry ??
            (options.filePath
                ? (this.#ownedRegistry = new ObjectRegistry(
                      basename(options.filePath) === "contexts.json"
                          ? join(dirname(options.filePath), "control.sqlite3")
                          : `${options.filePath}.sqlite3`,
                  ))
                : new ObjectRegistry());
        this.#idFactory = options.idFactory ?? (() => `ctx-${randomUUID()}`);
        this.#now = options.now ?? Date.now;
        this.#remoteAcl = options.remoteAcl;
        this.#durable = options.filePath !== undefined || options.objectRegistry !== undefined;
        this.#initialized = !this.#durable;
    }

    initialize(): Promise<void> {
        return this.#enqueue(async () => {
            if (this.#initialized) return;
            const stored = this.#ensureState().get();
            const live: Record<string, ContextStoredRecord> = {};
            const archived: Record<string, ContextStoredRecord> = {};
            for (const [id, rec] of Object.entries(stored.live)) {
                const parsed = parseRecord(rec);
                if (!parsed) throw new Error(`Invalid MCP context registry record: ${id}`);
                live[id] = parsed;
            }
            for (const [id, rec] of Object.entries(stored.archived)) {
                const parsed = parseRecord(rec);
                if (!parsed) throw new Error(`Invalid archived Context record: ${id}`);
                archived[id] = parsed;
            }
            this.#data = { archived, live };
            this.#initialized = true;
            const draft = structuredClone(this.#data);
            const changed =
                this.#expireOverdue(draft, this.#now()) ||
                this.#collectAllSettled(draft) ||
                this.#compactTerminalContexts(draft);
            if (changed) {
                await this.#commitDraft(draft);
            }
            this.#syncObjectRegistry(Object.keys(this.#data.live));
        });
    }

    close(): void {
        this.#ownedRegistry?.dispose();
    }

    create(binding: ContextBinding): Promise<ContextRecord> {
        return this.#run(async () => {
            const environments = parseContextEnvironments(binding.environments ?? []);
            if (environments === undefined)
                throw new Error(
                    "Invalid Context environments: each instance must have at most one valid environment.",
                );
            const now = this.#now();
            let ctxId = this.#idFactory();
            while (ctxId in this.#data.live || ctxId in this.#data.archived)
                ctxId = `ctx-${randomUUID()}`;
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
            for (const env of environments.slice(1))
                this.#assertRemoteAclAllowed(record, env.instance);
            await this.#mutate(
                (draft) => {
                    draft.live[ctxId] = record;
                },
                [ctxId],
            );
            return cloneRecord(record);
        });
    }

    lookupExternal(
        external: ContextExternalBinding,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord | undefined> {
        return this.#run(() => {
            if (!isExternalBinding(external)) throw invalidExternalBinding();
            const matches = this.#allRecords().filter(
                (r) =>
                    r.principal === binding.principal &&
                    (r.externalBindings ?? []).some((c) => sameExternalBinding(c, external)),
            );
            if (matches.length === 0) return undefined;
            if (matches.length !== 1) throw invalidExternalBinding();
            return cloneRecordForRead(this.#withSoftTouch(matches[0]!), this.#now());
        });
    }

    lookup(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#run(() =>
            cloneRecordForRead(
                this.#withSoftTouch(this.#findOrThrow(ctxId, binding.principal)),
                this.#now(),
            ),
        );
    }

    validateAndTouch(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#withSoftTouch(this.#findOrThrow(ctxId));
            if (existing.principal !== binding.principal) throw invalidContext(ctxId);
            if (existing.status === "expired" || Date.parse(existing.expiresAt) <= this.#now())
                return await this.#renew(ctxId);
            const now = this.#requireActive(existing);
            return await this.#touchRecord(ctxId, existing, now);
        });
    }

    async validate(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        const record = await this.lookup(ctxId, binding);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    validateForInstance(ctxId: string, instance: string): Promise<ContextRecord> {
        return this.#run(() => {
            const record = this.#withSoftTouch(this.#findOrThrow(ctxId));
            this.#requireActive(record);
            this.#assertAllowedForRecord(record, instance);
            if (contextEnvironment(record, instance) === undefined) throw invalidContext(ctxId);
            return cloneRecord(record);
        });
    }

    resolveEnvironment(ctxId: string, instance: string): Promise<ContextEnvironment | undefined> {
        return this.#run(() => {
            const record = this.#activeRecord(ctxId);
            const entryInstance = contextEntryInstance(record);
            if (
                (record.maskedInstances ?? []).includes(instance) ||
                (entryInstance !== undefined &&
                    instance !== entryInstance &&
                    !this.#isRemoteAllowed(entryInstance, instance))
            )
                return undefined;
            const env = contextEnvironment(record, instance);
            return env === undefined ? undefined : { ...env };
        });
    }

    assertInstanceAvailable(ctxId: string, instance: string): Promise<void> {
        return this.#run(() => {
            this.#assertAllowedForRecord(this.#activeRecord(ctxId), instance);
        });
    }

    detachInstance(instance: string): Promise<ContextRecord[]> {
        return this.#run(async () => {
            const matches = (r: ContextStoredRecord) =>
                r.environments.some((e) => e.instance === instance) ||
                r.remoteInstanceHandles?.some((ref) => ref.instance === instance) === true;
            const ids = this.#allRecords()
                .filter(matches)
                .map((r) => r.ctxId);
            if (ids.length === 0) return [];
            const updated: ContextRecord[] = [];
            await this.#mutate((draft) => {
                for (const id of ids) {
                    const record = this.#warmInDraft(draft, id);
                    const env = record.environments.find((c) => c.instance === instance);
                    if (env !== undefined) {
                        appendEnvironmentCleanup(record, { instance, kind: "instance_reference" });
                        if (env.workspace !== undefined)
                            appendEnvironmentCleanup(record, {
                                instance,
                                kind: "alerts",
                                workspace: env.workspace,
                            });
                    }
                    record.environments = record.environments.filter(
                        (e) => e.instance !== instance,
                    );
                    const remaining = record.remoteInstanceHandles?.filter(
                        (ref) => ref.instance !== instance,
                    );
                    record.remoteInstanceHandles = remaining?.length ? remaining : undefined;
                    updated.push(cloneRecord(record));
                }
            }, ids);
            return updated;
        });
    }

    attachEnvironment(
        ctxId: string,
        binding: ContextEnvironmentBinding,
        external?: { bindings: readonly ContextExternalBinding[]; principal: string },
        workspaceSwitch?: { signal?: AbortSignal },
    ): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            this.#requireActive(existing);
            this.#assertAllowedForRecord(existing, binding.instance);
            const affectedIds = new Set<string>([ctxId]);
            if (external !== undefined) {
                if (
                    existing.principal !== external.principal ||
                    external.bindings.some((c) => !isExternalBinding(c))
                )
                    throw invalidExternalBinding();
                for (const ext of external.bindings)
                    for (const prev of this.#archivedByExternal(ext, external.principal))
                        affectedIds.add(prev.ctxId);
            }
            const result = await this.#mutate(
                (draft) => {
                    workspaceSwitch?.signal?.throwIfAborted();
                    const record = this.#warmInDraft(draft, ctxId);
                    for (const id of affectedIds) if (id !== ctxId) this.#warmInDraft(draft, id);
                    record.entryInstance ??= binding.instance;
                    const index = record.environments.findIndex(
                        (e) => e.instance === binding.instance,
                    );
                    const current = index < 0 ? undefined : record.environments[index];
                    this.#queueWorkspaceAlertsCleanup(
                        record,
                        binding.instance,
                        current?.workspace,
                        binding.workspace,
                    );
                    const { workspaceEnvEntry: _previousEntry, ...currentBinding } = current ?? {};
                    const next: ContextEnvironment =
                        binding.workspace === undefined
                            ? { ...currentBinding, instance: binding.instance }
                            : {
                                  instance: binding.instance,
                                  ...(binding.temporaryDirectory === undefined
                                      ? {}
                                      : { temporaryDirectory: binding.temporaryDirectory }),
                                  workspace: binding.workspace,
                                  ...(binding.workspaceEnvEntry === undefined
                                      ? {}
                                      : { workspaceEnvEntry: binding.workspaceEnvEntry }),
                              };
                    if (index < 0) record.environments.push(next);
                    else record.environments[index] = next;
                    if (
                        workspaceSwitch !== undefined &&
                        binding.workspace !== undefined &&
                        current?.workspace !== binding.workspace
                    ) {
                        this.#retireDeferredEnvironments(
                            record,
                            record.environments.filter(
                                (e) => e.workspaceEnvEntry === binding.instance,
                            ),
                        );
                    }
                    if (external !== undefined) {
                        const liveValues = Object.values(draft.live);
                        for (const ext of external.bindings)
                            bindExternalRecord(liveValues, record, ext, external.principal);
                    }
                    return cloneRecord(record);
                },
                [...affectedIds],
            );
            return result;
        });
    }

    detachEnvironment(ctxId: string, instance: string): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            if (!existing.environments.some((e) => e.instance === instance))
                return cloneRecord(existing);
            return await this.#mutate(
                (draft) => {
                    const record = this.#warmInDraft(draft, ctxId);
                    record.environments = record.environments.filter(
                        (e) => e.instance !== instance,
                    );
                    return cloneRecord(record);
                },
                [ctxId],
            );
        });
    }

    pruneWorkspaceEnv(
        ctxId: string,
        entryInstance: string,
        retained: ReadonlySet<string>,
    ): Promise<void> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            const hasStale = existing.environments.some(
                ({ instance, workspaceEnvEntry }) =>
                    workspaceEnvEntry === entryInstance && !retained.has(instance),
            );
            if (!hasStale) return;
            await this.#mutate(
                (draft) => {
                    const record = this.#warmInDraft(draft, ctxId);
                    const stale = record.environments.filter(
                        ({ instance, workspaceEnvEntry }) =>
                            workspaceEnvEntry === entryInstance && !retained.has(instance),
                    );
                    this.#retireDeferredEnvironments(record, stale);
                },
                [ctxId],
            );
        });
    }

    lookupContextByRemoteHandle(
        handle: string,
        binding: ContextValidationBinding,
        instance: string,
    ): Promise<ContextRecord | undefined> {
        return this.#run(() => {
            const matches = this.#allRecords().filter((record) => {
                if (
                    record.principal !== binding.principal ||
                    !record.environments.some((e) => e.instance === instance)
                )
                    return false;
                const ref = record.remoteInstanceHandles?.find((c) => c.handle === handle);
                return ref !== undefined && this.#isHandleAllowed(record, ref.instance);
            });
            return matches.length === 1
                ? cloneRecordForRead(this.#withSoftTouch(matches[0]!), this.#now())
                : undefined;
        });
    }

    referenceInstance(
        ctxId: string,
        instance: string,
    ): Promise<ContextInstanceReference | undefined> {
        return this.#run(async () => {
            const existing = this.#activeRecord(ctxId);
            if (!this.#isHandleAllowed(existing, instance)) return undefined;
            const prev = existing.remoteInstanceHandles?.find((ref) => ref.instance === instance);
            if (prev !== undefined) return { current: false, handle: prev.handle };
            const handle = `ih-${randomUUID()}`;
            await this.#mutate(
                (draft) => {
                    const record = this.#warmInDraft(draft, ctxId);
                    record.remoteInstanceHandles = [
                        ...(record.remoteInstanceHandles ?? []),
                        { handle, instance },
                    ];
                },
                [ctxId],
            );
            return { current: false, handle };
        });
    }

    resolveRemoteInstanceHandle(ctxId: string, handle: string): Promise<string> {
        return this.#run(() => this.visibleInstance(ctxId, { handle }));
    }

    // Synchronous read for QuickJS property lookup. Never issue handles or warm records.
    visibleInstance(ctxId: string, target: { name: string } | { handle: string }): string {
        this.#assertInitialized();
        const record = this.#activeRecord(ctxId);
        const instance =
            "name" in target
                ? target.name
                : record.remoteInstanceHandles?.find((c) => c.handle === target.handle)?.instance;
        if (instance === undefined) throw invalidRemoteHandle(ctxId);
        if (record.maskedInstances?.includes(instance)) throw maskedInstance(ctxId, instance);
        const entry = contextEntryInstance(record);
        if (entry !== undefined && instance !== entry && !this.#isRemoteAllowed(entry, instance))
            throw invalidRemoteHandle(ctxId);
        return instance;
    }

    maskRemoteInstance(ctxId: string, handle: string): Promise<ContextMaskedInstance> {
        return this.#run(async () => {
            const existing = this.#activeRecord(ctxId);
            const ref = existing.remoteInstanceHandles?.find((c) => c.handle === handle);
            if (ref === undefined) throw invalidRemoteHandle(ctxId);
            const environment = existing.environments.find((c) => c.instance === ref.instance);
            if (
                !(existing.maskedInstances ?? []).includes(ref.instance) ||
                environment !== undefined
            ) {
                await this.#mutate(
                    (draft) => {
                        const record = this.#warmInDraft(draft, ctxId);
                        if (environment !== undefined) {
                            appendEnvironmentCleanup(record, {
                                instance: ref.instance,
                                kind: "instance_reference",
                            });
                            if (environment.workspace !== undefined)
                                appendEnvironmentCleanup(record, {
                                    instance: ref.instance,
                                    kind: "alerts",
                                    workspace: environment.workspace,
                                });
                        }
                        record.maskedInstances = [
                            ...new Set([...(record.maskedInstances ?? []), ref.instance]),
                        ];
                        record.environments = record.environments.filter(
                            (c) => c.instance !== ref.instance,
                        );
                    },
                    [ctxId],
                );
            }
            return {
                ...(environment === undefined ? {} : { environment: { ...environment } }),
                instance: ref.instance,
            };
        });
    }

    listRetiredEnvironmentInstances(ctxId: string): Promise<string[]> {
        return this.#run(() => [...(this.#data.live[ctxId]?.retiredEnvironmentInstances ?? [])]);
    }

    settleEnvironmentRetirement(event: ContextEnvironmentRetiredEvent): Promise<void> {
        return this.#run(async () => {
            const existing = this.#liveOrThrow(event.ctxId);
            if (existing.status === "active") throw invalidContext(event.ctxId);
            if (existing.retiredEnvironmentInstances?.includes(event.instance)) return;
            await this.#mutate(
                (draft) => {
                    const record = draft.live[event.ctxId]!;
                    record.retiredEnvironmentInstances = [
                        ...(record.retiredEnvironmentInstances ?? []),
                        event.instance,
                    ];
                },
                [event.ctxId],
            );
        });
    }

    listEnvironmentCleanup(
        ctxId?: string,
    ): Promise<Array<{ cleanup: ContextEnvironmentCleanup; ctxId: string }>> {
        return this.#run(() =>
            Object.values(this.#data.live)
                .filter((r) => ctxId === undefined || r.ctxId === ctxId)
                .flatMap((r) =>
                    (r.pendingEnvironmentCleanup ?? []).map((cleanup) => ({
                        cleanup: { ...cleanup },
                        ctxId: r.ctxId,
                    })),
                ),
        );
    }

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
        return this.#run(() => {
            const now = this.#now();
            return {
                contexts: this.#allRecords().map((r) =>
                    cloneRecordForRead(this.#withSoftTouch(r), now),
                ),
                revision: this.objectRegistry.revision,
            };
        });
    }

    list(query: ContextQuery = {}): Promise<ContextRecord[]> {
        return this.#run(() => {
            const now = this.#now();
            const source =
                query.status === "active" ? Object.values(this.#data.live) : this.#allRecords();
            return source
                .map((r) => cloneRecordForRead(this.#withSoftTouch(r), now))
                .filter(
                    (r) =>
                        (query.status === undefined || r.status === query.status) &&
                        ((query.instance === undefined && query.workspace === undefined) ||
                            r.environments.some(
                                (e) =>
                                    (query.instance === undefined ||
                                        e.instance === query.instance) &&
                                    (query.workspace === undefined ||
                                        e.workspace === query.workspace),
                            )),
                )
                .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        });
    }

    listCleanupPending(): Promise<ContextRecord[]> {
        return this.#run(async () => {
            const now = this.#now();
            const overdue = Object.values(this.#data.live).filter(
                (r) =>
                    (r.status === "active" &&
                        Date.parse(this.#withSoftTouch(r).expiresAt) <= now) ||
                    (r.status !== "active" && r.cleanupPending === undefined),
            );
            if (overdue.length > 0) {
                await this.#mutate(
                    (draft) => {
                        this.#expireOverdue(draft, this.#now());
                        for (const r of Object.values(draft.live))
                            if (r.status !== "active" && r.cleanupPending === undefined)
                                r.cleanupPending = true;
                    },
                    overdue.map((r) => r.ctxId),
                );
            }
            return Object.values(this.#data.live)
                .filter(
                    (r) =>
                        r.cleanupPending === true ||
                        (r.status !== "active" && r.cleanupPending === undefined),
                )
                .map(cloneRecord);
        });
    }

    recordEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            if (parseEnvironmentCleanup(cleanup) === undefined)
                throw new Error("Invalid Context environment cleanup record.");
            if (
                ctxId in this.#data.live &&
                (existing.pendingEnvironmentCleanup ?? []).some((c) =>
                    sameEnvironmentCleanup(c, cleanup),
                )
            )
                return;
            await this.#mutate(
                (draft) => {
                    appendEnvironmentCleanup(this.#warmInDraft(draft, ctxId), cleanup);
                },
                [ctxId],
            );
        });
    }

    disable(ctxId: string): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            if (existing.status === "disabled" && existing.cleanupPending !== undefined)
                return cloneRecord(existing);
            return await this.#mutate(
                (draft) => {
                    const record = this.#warmInDraft(draft, ctxId);
                    record.status = "disabled";
                    record.cleanupPending = true;
                    return cloneRecord(record);
                },
                [ctxId],
            );
        });
    }

    settleCleanup(ctxId: string): Promise<void> {
        return this.#run(async () => {
            const existing = this.#liveOrThrow(ctxId);
            if (existing.status === "active") return;
            if (existing.cleanupPending !== false) {
                if ((existing.pendingEnvironmentCleanup?.length ?? 0) > 0)
                    throw new Error(
                        `Context ${ctxId} cannot settle terminal cleanup while environment cleanup is pending.`,
                    );
                await this.#mutate(
                    (draft) => {
                        const record = draft.live[ctxId]!;
                        record.cleanupPending = false;
                        if (record.status === "expired")
                            record.environments = record.environments.map(
                                ({ temporaryDirectory: _c, ...env }) => env,
                            );
                        this.#archiveIfSettled(draft, record);
                    },
                    [ctxId],
                );
                return;
            }
            await this.#collectSettledUnlocked(ctxId);
        });
    }

    park(ctxId: string): Promise<void> {
        return this.#run(() => this.#collectSettledUnlocked(ctxId));
    }

    settleEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        return this.#run(async () => {
            const existing = this.#liveOrThrow(ctxId);
            if (
                !(existing.pendingEnvironmentCleanup ?? []).some((c) =>
                    sameEnvironmentCleanup(c, cleanup),
                )
            ) {
                await this.#collectSettledUnlocked(ctxId);
                return;
            }
            await this.#mutate(
                (draft) => {
                    const record = draft.live[ctxId]!;
                    const remaining = record.pendingEnvironmentCleanup?.filter(
                        (c) => !sameEnvironmentCleanup(c, cleanup),
                    );
                    record.pendingEnvironmentCleanup = remaining?.length ? remaining : undefined;
                    this.#archiveIfSettled(draft, record);
                },
                [ctxId],
            );
        });
    }

    discard(ctxId: string): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            await this.#mutate(
                (draft) => {
                    delete draft.live[ctxId];
                    delete draft.archived[ctxId];
                },
                [ctxId],
            );
            return cloneRecord(existing);
        });
    }

    renewForPrincipal(ctxId: string, binding: ContextValidationBinding): Promise<ContextRecord> {
        return this.#run(() => {
            this.#findOrThrow(ctxId, binding.principal);
            return this.#renew(ctxId);
        });
    }

    renew(ctxId: string): Promise<ContextRecord> {
        return this.#run(() => {
            this.#findOrThrow(ctxId);
            return this.#renew(ctxId);
        });
    }

    updateWorkerState(
        ctxId: string,
        instance: string,
        binding: Pick<ContextEnvironmentBinding, "temporaryDirectory" | "workspace">,
    ): Promise<ContextRecord> {
        return this.#run(async () => {
            const existing = this.#findOrThrow(ctxId);
            this.#requireActive(existing);
            this.#assertAllowedForRecord(existing, instance);
            if (contextEnvironment(existing, instance) === undefined) throw invalidContext(ctxId);
            return await this.#mutate(
                (draft) => {
                    const record = this.#warmInDraft(draft, ctxId);
                    const env = contextEnvironment(record, instance)!;
                    this.#queueWorkspaceAlertsCleanup(
                        record,
                        instance,
                        env.workspace,
                        binding.workspace,
                    );
                    env.workspace = binding.workspace;
                    env.temporaryDirectory = binding.temporaryDirectory;
                    return cloneRecord(record);
                },
                [ctxId],
            );
        });
    }

    syncObjectRegistry(): void {
        if (!this.#initialized) return;
        const activeIds = new Set<string>();
        for (const record of Object.values(this.#data.live)) {
            if (record.status === "disabled") continue;
            const entry = contextEntryInstance(record);
            const entryId = entry ? this.objectRegistry.getInstanceByName(entry)?.id : undefined;
            if (!entryId) continue;
            activeIds.add(record.ctxId);
            const maskIds = (record.maskedInstances ?? [])
                .map((name) => this.objectRegistry.getInstanceByName(name)?.id)
                .filter((id): id is string => id !== undefined);
            this.objectRegistry.upsertContext({
                ctxId: record.ctxId,
                entryInstanceId: entryId,
                ...(maskIds.length > 0 ? { maskedInstanceIds: maskIds } : {}),
                status: record.status === "expired" ? "stopped" : "active",
            });
        }
        for (const existing of this.objectRegistry.listContexts()) {
            if (!existing.stateless && !activeIds.has(existing.ctxId)) {
                this.objectRegistry.removeContext(existing.ctxId);
            }
        }
    }

    #ensureState(): StateNode<StoredContextState> {
        return (this.#state ??= this.objectRegistry.ensureState<StoredContextState>(
            CONTEXT_STATE_PATH,
            "contexts.state",
            { archived: {}, live: {} },
            this.#durable ? "sqlite" : "ephemeral",
        ));
    }

    #allRecords(): ContextStoredRecord[] {
        return [
            ...Object.values(this.#data.live),
            ...Object.values(this.#data.archived).filter((r) => !(r.ctxId in this.#data.live)),
        ];
    }

    #archivedByExternal(
        external: ContextExternalBinding,
        principal: string,
    ): ContextStoredRecord[] {
        return Object.values(this.#data.archived).filter(
            (r) =>
                r.principal === principal &&
                (r.externalBindings ?? []).some((c) => sameExternalBinding(c, external)),
        );
    }

    #peekRecord(ctxId: string): ContextStoredRecord | undefined {
        return this.#initialized && isCtxId(ctxId)
            ? (this.#data.live[ctxId] ?? this.#data.archived[ctxId])
            : undefined;
    }

    #withSoftTouch(record: ContextStoredRecord): ContextStoredRecord {
        const touch = this.#softTouches.get(record.ctxId);
        return touch === undefined ? record : { ...record, ...touch };
    }

    #findOrThrow(ctxId: string, principal?: string): ContextStoredRecord {
        const record = isCtxId(ctxId)
            ? (this.#data.live[ctxId] ?? this.#data.archived[ctxId])
            : undefined;
        if (record === undefined || (principal !== undefined && record.principal !== principal))
            throw invalidContext(ctxId);
        return record;
    }

    #liveOrThrow(ctxId: string): ContextStoredRecord {
        const record = isCtxId(ctxId) ? this.#data.live[ctxId] : undefined;
        if (record === undefined) throw invalidContext(ctxId);
        return record;
    }

    #activeRecord(ctxId: string): ContextStoredRecord {
        const record = this.#findOrThrow(ctxId);
        if (record.status === "disabled") throw disabledContext(ctxId);
        return record;
    }

    #warmInDraft(draft: StoredContextState, ctxId: string): ContextStoredRecord {
        let record = draft.live[ctxId];
        if (record === undefined) {
            const archived = draft.archived[ctxId];
            if (archived === undefined) throw invalidContext(ctxId);
            record = archived;
            draft.live[ctxId] = record;
            delete draft.archived[ctxId];
        }
        return record;
    }

    #queueWorkspaceAlertsCleanup(
        record: ContextStoredRecord,
        instance: string,
        previousWorkspace: string | undefined,
        nextWorkspace: string | undefined,
    ): void {
        if (
            previousWorkspace !== undefined &&
            nextWorkspace !== undefined &&
            previousWorkspace !== nextWorkspace
        )
            appendEnvironmentCleanup(record, {
                instance,
                kind: "alerts",
                workspace: previousWorkspace,
            });
    }

    #retireDeferredEnvironments(
        record: ContextStoredRecord,
        stale: readonly ContextEnvironment[],
    ): void {
        const staleSet = new Set(stale);
        record.environments = record.environments.filter((e) => !staleSet.has(e));
        for (const { instance, workspace } of stale) {
            if (workspace !== undefined)
                appendEnvironmentCleanup(record, {
                    deferWhileActive: true,
                    instance,
                    kind: "alerts",
                    workspace,
                });
            appendEnvironmentCleanup(record, {
                deferWhileActive: true,
                instance,
                kind: "instance_reference",
            });
        }
    }

    async #renew(ctxId: string): Promise<ContextRecord> {
        const existing = this.#withSoftTouch(this.#findOrThrow(ctxId));
        if (existing.status === "disabled") throw disabledContext(ctxId);
        const now = this.#now();
        if (
            existing.status === "active" &&
            Date.parse(existing.expiresAt) > now &&
            ctxId in this.#data.live
        ) {
            return await this.#touchRecord(ctxId, existing, now);
        }
        return await this.#mutate(
            (draft) => {
                const record = this.#warmInDraft(draft, ctxId);
                record.status = "active";
                record.cleanupPending = undefined;
                record.retiredEnvironmentInstances = undefined;
                const entryInstance = contextEntryInstance(record);
                if (entryInstance !== undefined) {
                    const masked = new Set(record.maskedInstances ?? []);
                    const revoked = record.environments.filter(
                        (e) =>
                            e.instance !== entryInstance &&
                            (masked.has(e.instance) ||
                                !this.#isRemoteAllowed(entryInstance, e.instance)),
                    );
                    if (revoked.length > 0) this.#retireDeferredEnvironments(record, revoked);
                }
                record.lastAccessedAt = new Date(now).toISOString();
                record.expiresAt = new Date(now + this.#ttlMs).toISOString();
                return cloneRecord(record);
            },
            [ctxId],
        );
    }

    async #touchRecord(
        ctxId: string,
        existing: ContextStoredRecord,
        now: number,
    ): Promise<ContextRecord> {
        const persistedUntil = Date.parse((this.#data.live[ctxId] ?? existing).expiresAt);
        const lastAccessedAt = new Date(now).toISOString();
        const expiresAt = new Date(now + this.#ttlMs).toISOString();
        if (persistedUntil - now > this.#ttlMs / 2) {
            this.#softTouches.set(ctxId, { expiresAt, lastAccessedAt });
            return cloneRecord({ ...existing, expiresAt, lastAccessedAt });
        }
        const draft = structuredClone(this.#data);
        const record = this.#warmInDraft(draft, ctxId);
        record.lastAccessedAt = lastAccessedAt;
        record.expiresAt = expiresAt;
        await this.#commitDraft(draft);
        this.#softTouches.delete(ctxId);
        return cloneRecord(record);
    }

    #expireOverdue(draft: StoredContextState, now: number): boolean {
        let changed = false;
        for (const record of Object.values(draft.live)) {
            const effective = this.#withSoftTouch(record);
            if (record.status === "active" && Date.parse(effective.expiresAt) <= now) {
                record.status = "expired";
                changed = true;
            }
        }
        return changed;
    }

    #archiveIfSettled(draft: StoredContextState, record: ContextStoredRecord | undefined): boolean {
        if (
            !this.#durable ||
            record?.status !== "expired" ||
            record.cleanupPending !== false ||
            (record.pendingEnvironmentCleanup?.length ?? 0) !== 0
        )
            return false;
        const entryInstance = contextEntryInstance(record);
        draft.archived[record.ctxId] = {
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
            ...(record.externalBindings === undefined
                ? {}
                : { externalBindings: record.externalBindings }),
            ...(record.remoteInstanceHandles === undefined
                ? {}
                : { remoteInstanceHandles: record.remoteInstanceHandles }),
            ...(record.maskedInstances === undefined
                ? {}
                : { maskedInstances: record.maskedInstances }),
        };
        delete draft.live[record.ctxId];
        return true;
    }

    #collectAllSettled(draft: StoredContextState): boolean {
        let collected = false;
        for (const record of Object.values(draft.live)) {
            if (this.#archiveIfSettled(draft, record)) collected = true;
        }
        return collected;
    }

    #compactTerminalContexts(draft: StoredContextState): boolean {
        const terminal = Object.values(draft.live)
            .filter((r) => r.status === "disabled")
            .sort(
                (a, b) => a.createdAt.localeCompare(b.createdAt) || a.ctxId.localeCompare(b.ctxId),
            );
        let changed = false;
        for (const record of terminal.slice(
            0,
            Math.max(0, terminal.length - this.#maxTerminalContexts),
        )) {
            if (record.cleanupPending === false) {
                delete draft.live[record.ctxId];
                changed = true;
            } else if (record.cleanupPending !== true) {
                record.cleanupPending = true;
                changed = true;
            }
        }
        return changed;
    }

    async #commitDraft(draft: StoredContextState): Promise<void> {
        for (const id of Object.keys(draft.live)) delete draft.archived[id];
        if (this.#durable || this.#state !== undefined) {
            await this.#ensureState().update(() => draft);
        }
        this.#data = draft;
    }

    async #mutate<Result>(
        apply: (draft: StoredContextState) => Result,
        hintedIds?: readonly string[],
    ): Promise<Result> {
        const beforeIds = new Set(Object.keys(this.#data.live));
        const draft = structuredClone(this.#data);
        for (const [id, touch] of this.#softTouches) {
            if (draft.live[id]) Object.assign(draft.live[id], touch);
        }
        const result = apply(draft);
        this.#expireOverdue(draft, this.#now());
        this.#compactTerminalContexts(draft);
        await this.#commitDraft(draft);
        this.#softTouches.clear();
        const changed = new Set<string>(hintedIds ?? []);
        for (const id of beforeIds) if (!(id in this.#data.live)) changed.add(id);
        for (const id of Object.keys(this.#data.live))
            if (!beforeIds.has(id) || hintedIds === undefined) changed.add(id);
        this.#syncObjectRegistry([...changed]);
        return result;
    }

    #syncObjectRegistry(changedIds: readonly string[]): void {
        if (!this.#initialized) return;
        this.syncObjectRegistry();
        const unique = [...new Set(changedIds)].sort();
        if (unique.length === 0) return;
        const terminal = unique.filter((ctxId) => {
            const record = this.#data.live[ctxId];
            return (
                record?.status === "disabled" ||
                (record === undefined && !(ctxId in this.#data.archived))
            );
        });
        this.objectRegistry.notify(
            "context",
            { ctxIds: unique, ...(terminal.length === 0 ? {} : { terminalCtxIds: terminal }) },
            "/contexts",
        );
    }

    async #collectSettledUnlocked(ctxId: string): Promise<void> {
        const record = this.#data.live[ctxId];
        if (
            !this.#durable ||
            record?.status !== "expired" ||
            record.cleanupPending !== false ||
            (record.pendingEnvironmentCleanup?.length ?? 0) !== 0
        )
            return;
        await this.#mutate(
            (draft) => {
                this.#archiveIfSettled(draft, draft.live[ctxId]);
            },
            [ctxId],
        );
    }

    #isRemoteAllowed(entryInstance: string, targetInstance: string): boolean {
        return (
            this.#remoteAcl === undefined ||
            targetInstance === entryInstance ||
            isRemoteInstanceAllowed(entryInstance, targetInstance, this.#remoteAcl(entryInstance))
        );
    }

    #isHandleAllowed(record: ContextStoredRecord, instance: string): boolean {
        const entry = contextEntryInstance(record);
        return (
            !(record.maskedInstances ?? []).includes(instance) &&
            (entry === undefined || instance === entry || this.#isRemoteAllowed(entry, instance))
        );
    }

    #assertRemoteAclAllowed(record: ContextStoredRecord, targetInstance: string): void {
        const entryInstance = contextEntryInstance(record);
        if (
            entryInstance === undefined ||
            targetInstance === entryInstance ||
            this.#isRemoteAllowed(entryInstance, targetInstance)
        )
            return;
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }

    #assertAllowedForRecord(record: ContextStoredRecord, instance: string): void {
        if ((record.maskedInstances ?? []).includes(instance))
            throw maskedInstance(record.ctxId, instance);
        this.#assertRemoteAclAllowed(record, instance);
    }

    #requireActive(record: ContextStoredRecord): number {
        if (record.status === "disabled") throw disabledContext(record.ctxId);
        return this.#now();
    }

    #assertInitialized(): void {
        if (!this.#initialized) throw new Error("MCP context registry is not initialized.");
    }

    #enqueue<T>(operation: () => Promise<T>): Promise<T> {
        return this.objectRegistry.withResourceLock(REGISTRY_LOCK, operation);
    }

    #run<Result>(operation: () => Promise<Result> | Result): Promise<Result> {
        return this.#enqueue(async () => {
            this.#assertInitialized();
            return await operation();
        });
    }
}
