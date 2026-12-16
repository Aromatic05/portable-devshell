import { randomUUID } from "node:crypto";

import type {
    ContextInstanceReference,
    ContextMaskedInstance,
    ContextRecord,
    ContextValidationBinding,
} from "@portable-devshell/shared";

import type { ContextStoredRecord } from "../Model.js";
import {
    appendEnvironmentCleanup,
    cloneRecordForRead,
    contextEntryInstance,
    invalidRemoteHandle,
    maskedInstance,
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

/**
 * Owns remote instance handle issuance, lookup, resolution, and masking for ContextRegistry.
 */
export class ContextRemoteHandleStore {
    readonly #host: ContextRemoteHandleStatePort;

    constructor(host: ContextRemoteHandleStatePort) {
        this.#host = host;
    }

    async lookupContextByRemoteHandle(
        handle: string,
        binding: ContextValidationBinding,
        instance: string,
    ): Promise<ContextRecord | undefined> {
        return await this.#host.runRead(async () => {
            this.#host.assertInitialized();
            const belongsToRequest = (record: ContextStoredRecord) => {
                if (
                    record.principal !== binding.principal ||
                    !record.environments.some(
                        (environment) => environment.instance === instance,
                    )
                ) {
                    return false;
                }
                const reference = record.remoteInstanceHandles?.find(
                    (candidate) => candidate.handle === handle,
                );
                if (reference === undefined) return false;
                if ((record.maskedInstances ?? []).includes(reference.instance)) {
                    return false;
                }
                const entryInstance = contextEntryInstance(record);
                if (
                    entryInstance !== undefined &&
                    reference.instance !== entryInstance &&
                    this.#host.isRemoteAllowed !== undefined &&
                    !this.#host.isRemoteAllowed(entryInstance, reference.instance)
                ) {
                    return false;
                }
                return true;
            };
            const hot = [...this.#host.contexts.values()].filter(
                belongsToRequest,
            );
            const cold = this.#host
                .archivedByInstance(instance)
                .filter(
                    (record) =>
                        !this.#host.contexts.has(record.ctxId) &&
                        belongsToRequest(record),
                );
            const matches = [...hot, ...cold];
            return matches.length === 1
                ? cloneRecordForRead(matches[0]!, this.#host.now())
                : undefined;
        });
    }

    async referenceInstance(
        ctxId: string,
        instance: string,
    ): Promise<ContextInstanceReference | undefined> {
        return await this.#host.runWrite(async () => {
            this.#host.assertInitialized();
            const record = this.#host.activeRecord(ctxId, false);
            if ((record.maskedInstances ?? []).includes(instance)) {
                return undefined;
            }
            const entryInstance = contextEntryInstance(record);
            if (
                entryInstance !== undefined &&
                instance !== entryInstance &&
                this.#host.isRemoteAllowed !== undefined &&
                !this.#host.isRemoteAllowed(entryInstance, instance)
            ) {
                return undefined;
            }
            const existing = record.remoteInstanceHandles?.find(
                (reference) => reference.instance === instance,
            );
            if (existing !== undefined) {
                return { current: false, handle: existing.handle };
            }
            const handle = `ih-${randomUUID()}`;
            await this.#host.mutate(() => {
                if (!this.#host.contexts.has(ctxId)) {
                    this.#host.contexts.set(ctxId, record);
                }
                record.remoteInstanceHandles = [
                    ...(record.remoteInstanceHandles ?? []),
                    { handle, instance },
                ];
            });
            return { current: false, handle };
        });
    }

    async resolveRemoteInstanceHandle(
        ctxId: string,
        handle: string,
    ): Promise<string> {
        return await this.#host.runRead(async () => this.visibleInstance(ctxId, { handle }));
    }

    // Synchronous read for QuickJS property lookup. Never issue handles or warm records.
    visibleInstance(ctxId: string, target: { name: string } | { handle: string }): string {
        this.#host.assertInitialized();
        const record = this.#host.activeRecord(ctxId, false);
        const instance = "name" in target ? target.name : record.remoteInstanceHandles?.find(
            (candidate) => candidate.handle === target.handle,
        )?.instance;
        if (instance === undefined) throw invalidRemoteHandle(ctxId);
        if (record.maskedInstances?.includes(instance)) throw maskedInstance(ctxId, instance);
        const entryInstance = contextEntryInstance(record);
        if (
            entryInstance !== undefined &&
            instance !== entryInstance &&
            this.#host.isRemoteAllowed !== undefined &&
            !this.#host.isRemoteAllowed(entryInstance, instance)
        ) {
            throw invalidRemoteHandle(ctxId);
        }
        return instance;
    }

    async maskRemoteInstance(
        ctxId: string,
        handle: string,
    ): Promise<ContextMaskedInstance> {
        return await this.#host.runWrite(async () => {
            this.#host.assertInitialized();
            const record = this.#host.activeRecord(ctxId, false);
            const reference = record.remoteInstanceHandles?.find(
                (candidate) => candidate.handle === handle,
            );
            if (reference === undefined) throw invalidRemoteHandle(ctxId);
            const environment = record.environments.find(
                (candidate) => candidate.instance === reference.instance,
            );
            if (
                !(record.maskedInstances ?? []).includes(reference.instance) ||
                environment !== undefined
            ) {
                await this.#host.mutate(() => {
                    if (!this.#host.contexts.has(ctxId)) {
                        this.#host.contexts.set(ctxId, record);
                    }
                    if (environment !== undefined) {
                        appendEnvironmentCleanup(record, {
                            instance: reference.instance,
                            kind: "instance_reference",
                        });
                        if (environment.workspace !== undefined) {
                            appendEnvironmentCleanup(record, {
                                instance: reference.instance,
                                kind: "alerts",
                                workspace: environment.workspace,
                            });
                        }
                    }
                    record.maskedInstances = [
                        ...new Set([
                            ...(record.maskedInstances ?? []),
                            reference.instance,
                        ]),
                    ];
                    record.environments = record.environments.filter(
                        (candidate) =>
                            candidate.instance !== reference.instance,
                    );
                });
            }
            return {
                ...(environment === undefined
                    ? {}
                    : { environment: { ...environment } }),
                instance: reference.instance,
            };
        });
    }
}
