import { randomUUID } from "node:crypto";
import type {
    ContextInstanceReference, ContextMaskedInstance, ContextRecord, ContextValidationBinding,
} from "@portable-devshell/shared";
import type { ContextStoredRecord } from "../Model.js";
import {
    appendEnvironmentCleanup, cloneRecordForRead, contextEntryInstance, invalidRemoteHandle, maskedInstance,
} from "./Record.js";

export interface ContextRemoteHandleStatePort {
    readonly contexts: Map<string, ContextStoredRecord>;
    activeRecord(ctxId: string, warm?: boolean): ContextStoredRecord;
    archivedByInstance(instance: string): ContextStoredRecord[];
    assertInitialized(): void;
    isRemoteAllowed?(entryInstance: string, targetInstance: string): boolean;
    mutate(operation: () => void): Promise<void>;
    now(): number;
    runRead<Result>(operation: () => Promise<Result>): Promise<Result>;
    runWrite<Result>(operation: () => Promise<Result>): Promise<Result>;
}

/** Owns remote instance handle issuance, lookup, resolution, and masking for ContextRegistry. */
export class ContextRemoteHandleStore {
    readonly #host: ContextRemoteHandleStatePort;

    constructor(host: ContextRemoteHandleStatePort) {
        this.#host = host;
    }

    lookupContextByRemoteHandle(
        handle: string,
        binding: ContextValidationBinding,
        instance: string,
    ): Promise<ContextRecord | undefined> {
        return this.#host.runRead(async () => {
            this.#host.assertInitialized();
            const matchesRequest = (record: ContextStoredRecord) => {
                if (record.principal !== binding.principal || !record.environments.some((e) => e.instance === instance))
                    return false;
                const ref = this.#findHandle(record, handle);
                return ref !== undefined && this.#isAllowed(record, ref.instance);
            };
            const matches = [
                ...[...this.#host.contexts.values()].filter(matchesRequest),
                ...this.#host.archivedByInstance(instance).filter((r) => !this.#host.contexts.has(r.ctxId) && matchesRequest(r)),
            ];
            return matches.length === 1 ? cloneRecordForRead(matches[0]!, this.#host.now()) : undefined;
        });
    }

    referenceInstance(ctxId: string, instance: string): Promise<ContextInstanceReference | undefined> {
        return this.#host.runWrite(async () => {
            this.#host.assertInitialized();
            const record = this.#host.activeRecord(ctxId, false);
            if (!this.#isAllowed(record, instance)) return undefined;
            const existing = record.remoteInstanceHandles?.find((ref) => ref.instance === instance);
            if (existing !== undefined) return { current: false, handle: existing.handle };
            const handle = `ih-${randomUUID()}`;
            await this.#host.mutate(() => {
                if (!this.#host.contexts.has(ctxId)) this.#host.contexts.set(ctxId, record);
                record.remoteInstanceHandles = [...(record.remoteInstanceHandles ?? []), { handle, instance }];
            });
            return { current: false, handle };
        });
    }

    resolveRemoteInstanceHandle(ctxId: string, handle: string): Promise<string> {
        return this.#host.runRead(async () => this.visibleInstance(ctxId, { handle }));
    }

    // Synchronous read for QuickJS property lookup. Never issue handles or warm records.
    visibleInstance(ctxId: string, target: { name: string } | { handle: string }): string {
        this.#host.assertInitialized();
        const record = this.#host.activeRecord(ctxId, false);
        const instance = "name" in target ? target.name : this.#findHandle(record, target.handle)?.instance;
        if (instance === undefined) throw invalidRemoteHandle(ctxId);
        if (record.maskedInstances?.includes(instance)) throw maskedInstance(ctxId, instance);
        if (!this.#isAclAllowed(record, instance)) throw invalidRemoteHandle(ctxId);
        return instance;
    }

    maskRemoteInstance(ctxId: string, handle: string): Promise<ContextMaskedInstance> {
        return this.#host.runWrite(async () => {
            this.#host.assertInitialized();
            const record = this.#host.activeRecord(ctxId, false);
            const ref = this.#findHandle(record, handle);
            if (ref === undefined) throw invalidRemoteHandle(ctxId);
            const environment = record.environments.find((c) => c.instance === ref.instance);
            if (!(record.maskedInstances ?? []).includes(ref.instance) || environment !== undefined) {
                await this.#host.mutate(() => {
                    if (!this.#host.contexts.has(ctxId)) this.#host.contexts.set(ctxId, record);
                    if (environment !== undefined) {
                        appendEnvironmentCleanup(record, { instance: ref.instance, kind: "instance_reference" });
                        if (environment.workspace !== undefined)
                            appendEnvironmentCleanup(record, { instance: ref.instance, kind: "alerts", workspace: environment.workspace });
                    }
                    record.maskedInstances = [...new Set([...(record.maskedInstances ?? []), ref.instance])];
                    record.environments = record.environments.filter((c) => c.instance !== ref.instance);
                });
            }
            return { ...(environment === undefined ? {} : { environment: { ...environment } }), instance: ref.instance };
        });
    }

    #findHandle(record: ContextStoredRecord, handle: string) {
        return record.remoteInstanceHandles?.find((c) => c.handle === handle);
    }

    #isAclAllowed(record: ContextStoredRecord, instance: string): boolean {
        const entry = contextEntryInstance(record);
        return entry === undefined || instance === entry || this.#host.isRemoteAllowed === undefined || this.#host.isRemoteAllowed(entry, instance);
    }

    #isAllowed(record: ContextStoredRecord, instance: string): boolean {
        return !(record.maskedInstances ?? []).includes(instance) && this.#isAclAllowed(record, instance);
    }
}
