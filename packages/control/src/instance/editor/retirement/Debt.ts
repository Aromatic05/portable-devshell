import { randomUUID } from "node:crypto";
import {
    createRemoteError,
    normalizeConfigInstanceDraft,
    parseConfigInstanceDraft,
    toConfigInstanceDraft,
    type ControlConfig,
    runtimeErrorCodes,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";
import type { InstanceEditorCoordinatorOptions } from "../Options.js";
import type { StateNode } from "../../../object/Api.js";

export interface InstanceCleanupDebtRecord {
    /** Controller retirement record identity; not a remote Worker identifier. */
    generationId?: string;
    createdAt?: string;
    lastFailure?: string;
    instance: ControlConfig["instances"][number];
    operation: "delete" | "disable" | "rebuild";
    /** Remote target could not be safely retired; never replay by name. */
    remoteAbandoned?: boolean;
    /** Local cleanup completed; retained solely as an orphan resource record. */
    orphaned?: boolean;
    skipRuntimeRetirement?: boolean;
    /** Unreleased volatile remote scopes, handed off from the Context ledger. */
    abandonedContextAlerts?: string[];
}

export interface InstanceCleanupStatus {
    cleanupPending: boolean;
    cleanupWarnings?: string[];
}

const CLEANUP_DEBT_PATH = "/instances/cleanup-debt";

function findPendingDebt(
    records: Record<string, InstanceCleanupDebtRecord>,
    instance: string,
): [string, InstanceCleanupDebtRecord] | undefined {
    return Object.entries(records).find(
        ([, record]) => record.instance.name === instance && record.orphaned !== true,
    );
}

function hydrateDebtRecord(record: InstanceCleanupDebtRecord): InstanceCleanupDebtRecord {
    return {
        ...record,
        instance: normalizeConfigInstanceDraft(
            parseConfigInstanceDraft(record.instance, ["instance"]),
        ),
    };
}

function serializeDebtRecord(record: InstanceCleanupDebtRecord): InstanceCleanupDebtRecord {
    return {
        ...record,
        instance: toConfigInstanceDraft(
            record.instance,
        ) as unknown as ControlConfig["instances"][number],
    };
}

export class InstanceCleanupDebt {
    #debtNode?: StateNode<Record<string, InstanceCleanupDebtRecord>>;
    // A committed retirement owns its name until every cleanup side effect
    // finishes. Reconciliation joins that operation instead of replaying it.
    readonly #activeCleanups = new Map<string, Promise<void>>();
    readonly #cleanupOnlyDescriptors = new Map<string, Instance | undefined>();
    readonly #options: InstanceEditorCoordinatorOptions;
    readonly #hooks: InstanceRetirementHooks;
    readonly #prepareContextCleanup: (
        instance: string,
        descriptor: Instance | undefined,
    ) => Promise<void>;
    readonly #syncMcpEndpoint: (instance: string) => Promise<void>;

    constructor(
        options: InstanceEditorCoordinatorOptions,
        hooks: InstanceRetirementHooks,
        prepareContextCleanup: (
            instance: string,
            descriptor: Instance | undefined,
        ) => Promise<void>,
        syncMcpEndpoint: (instance: string) => Promise<void>,
    ) {
        this.#options = options;
        this.#hooks = hooks;
        this.#prepareContextCleanup = prepareContextCleanup;
        this.#syncMcpEndpoint = syncMcpEndpoint;
    }

    #debtState(): StateNode<Record<string, InstanceCleanupDebtRecord>> {
        return (this.#debtNode ??= this.#options.objectRegistry.ensureState<
            Record<string, InstanceCleanupDebtRecord>
        >(CLEANUP_DEBT_PATH, "instances.cleanupDebt", {}, "sqlite"));
    }

    #hasStoredDebt(): boolean {
        return (
            this.#debtNode !== undefined ||
            this.#options.objectRegistry.getState(CLEANUP_DEBT_PATH) !== undefined ||
            this.#options.objectRegistry.hasStored(CLEANUP_DEBT_PATH)
        );
    }

    #getDebt(instance: string): InstanceCleanupDebtRecord | undefined {
        if (!this.#hasStoredDebt()) return undefined;
        const entry = findPendingDebt(this.#debtState().get(), instance);
        return entry ? hydrateDebtRecord(entry[1]) : undefined;
    }

    #listDebts(): InstanceCleanupDebtRecord[] {
        if (!this.#hasStoredDebt()) return [];
        return Object.values(this.#debtState().get()).map(hydrateDebtRecord);
    }

    async #abandonContextAlerts(instance: string, workspace: string): Promise<void> {
        await this.#debtState().update((records) => {
            const found = findPendingDebt(records, instance);
            if (!found) throw new Error(`Missing cleanup debt for ${instance}.`);
            const [id, record] = found;
            return {
                ...records,
                [id]: {
                    ...record,
                    remoteAbandoned: true,
                    abandonedContextAlerts: [
                        ...new Set([...(record.abandonedContextAlerts ?? []), workspace]),
                    ],
                    lastFailure:
                        "Offline self-managed Worker alert scopes require manual cleanup; never replay against a replacement generation.",
                },
            };
        });
    }

    retainDescriptor(instance: string, descriptor: Instance): void {
        this.#cleanupOnlyDescriptors.set(instance, descriptor);
    }

    releaseDescriptor(instance: string): void {
        this.#cleanupOnlyDescriptors.delete(instance);
    }

    async recordDebt(record: InstanceCleanupDebtRecord): Promise<void> {
        await this.#debtState().update((records) => {
            const next = { ...records };
            const previous = findPendingDebt(next, record.instance.name);
            if (previous) delete next[previous[0]];
            const generationId = record.generationId ?? randomUUID();
            next[generationId] = serializeDebtRecord({
                ...record,
                generationId,
                createdAt: record.createdAt ?? new Date().toISOString(),
            });
            return next;
        });
    }

    /** Read-only, sanitized projection; never expose full provider credentials. */
    async listCleanupDebts(): Promise<Array<Record<string, string>>> {
        return this.#listDebts().map((record) => ({
            generationId: record.generationId ?? "legacy",
            instance: record.instance.name,
            provider: record.instance.provider,
            target: cleanupTargetDescription(record.instance),
            operation: record.operation,
            state: record.orphaned ? "orphaned" : "pending",
            ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
            ...(record.lastFailure === undefined ? {} : { reason: record.lastFailure }),
            ...(record.abandonedContextAlerts === undefined
                ? {}
                : { abandonedContextAlertCount: String(record.abandonedContextAlerts.length) }),
            guidance: record.orphaned
                ? "Inspect the old remote resource manually; no immutable remote generation identity is available."
                : "Retry with: devshell instance cleanup retry " + record.instance.name,
        }));
    }

    async rememberCleanupFailure(instance: string, error: unknown): Promise<void> {
        await this.#debtState().update((records) => {
            const found = findPendingDebt(records, instance);
            if (!found) return records;
            return {
                ...records,
                [found[0]]: { ...found[1], lastFailure: describeDebtFailure(error).slice(0, 500) },
            };
        });
    }

    async clearDebt(instance: string): Promise<void> {
        await this.#debtState().update((records) => {
            const found = findPendingDebt(records, instance);
            if (!found) return records;
            const next = { ...records };
            if (found[1].remoteAbandoned) next[found[0]] = { ...found[1], orphaned: true };
            else delete next[found[0]];
            return next;
        });
    }

    async markRemoteAbandoned(instance: string): Promise<void> {
        await this.#debtState().update((records) => {
            const found = findPendingDebt(records, instance);
            if (!found) return records;
            return { ...records, [found[0]]: { ...found[1], remoteAbandoned: true } };
        });
    }

    async reconcileSelfManagedContextCleanup(
        instance: string,
        descriptor: Instance,
    ): Promise<void> {
        await this.#options.reconcileContextInstanceCleanup?.(instance, {
            releaseReference: (reference) =>
                descriptor.supervision.ownership.releaseReference(reference),
            releaseAlerts: async (workspace) => {
                const record = this.#getDebt(instance);
                if (record === undefined) throw new Error(`Missing cleanup debt for ${instance}.`);
                if (record.abandonedContextAlerts?.includes(workspace)) {
                    await this.#abandonContextAlerts(instance, workspace);
                    return;
                }
                if (descriptor.supervision.snapshot().ready) {
                    await descriptor.environment.releaseAlerts(workspace);
                    return;
                }
                await this.#abandonContextAlerts(instance, workspace);
            },
        });
    }

    reserveCommittedCleanup(instance: string): () => void {
        if (this.#activeCleanups.has(instance)) {
            throw this.#cleanupConflict(instance);
        }
        let resolve!: () => void;
        const pending = new Promise<void>((done) => {
            resolve = done;
        });
        this.#activeCleanups.set(instance, pending);
        let finished = false;
        return () => {
            if (finished) return;
            finished = true;
            if (this.#activeCleanups.get(instance) === pending) {
                this.#activeCleanups.delete(instance);
            }
            resolve();
        };
    }

    async assertInstanceCleanupSettled(instance: string, reconcile = true): Promise<void> {
        if (this.#options.isPreviousLifecycleRecoveryPending?.(instance))
            throw this.#cleanupConflict(instance);
        const active = this.#activeCleanups.get(instance);
        // Callers inside ConfigEngine.runExclusive must never wait for a
        // cleanup which can itself need the configuration transaction.
        if (active !== undefined) {
            if (!reconcile) throw this.#cleanupConflict(instance);
            await active;
        }
        if (this.#getDebt(instance) === undefined) return;
        if (reconcile && this.#options.instanceRegistry.get(instance) === undefined) {
            await this.reconcileCleanupDebt(instance);
        }
        if (this.#getDebt(instance) === undefined) return;
        throw this.#cleanupConflict(instance);
    }

    async reconcileCleanupDebt(instance?: string): Promise<void> {
        if (instance !== undefined && this.#options.isPreviousLifecycleRecoveryPending?.(instance))
            throw this.#cleanupConflict(instance);
        for (const record of this.#listDebts()) {
            if (record.orphaned) continue;
            if (instance !== undefined && record.instance.name !== instance) continue;
            if (this.#options.isPreviousLifecycleRecoveryPending?.(record.instance.name)) continue;
            const active = this.#activeCleanups.get(record.instance.name);
            if (active !== undefined) {
                await active;
                continue;
            }
            const finish = this.reserveCommittedCleanup(record.instance.name);
            try {
                // Another reconciler may have settled or replaced the debt
                // while the original list was being read.
                const current = this.#getDebt(record.instance.name);
                if (
                    current === undefined ||
                    current.orphaned ||
                    current.generationId !== record.generationId
                )
                    continue;
                try {
                    const failures =
                        current.operation === "rebuild"
                            ? await this.#reconcileRebuildCleanup(current)
                            : await this.#reconcileCleanupRecord(current);
                    if (failures.length === 0) {
                        await this.clearDebt(current.instance.name);
                        continue;
                    }
                    await this.rememberCleanupFailure(current.instance.name, failures[0]).catch(
                        (error) => console.warn("Could not persist cleanup failure:", error),
                    );
                    warnCommittedCleanupFailures(
                        current.instance.name,
                        current.operation === "delete" ? "delete" : "update",
                        failures,
                    );
                } catch (error) {
                    await this.rememberCleanupFailure(current.instance.name, error).catch(
                        (persistError) =>
                            console.warn("Could not persist cleanup failure:", persistError),
                    );
                    warnCommittedCleanupFailures(
                        current.instance.name,
                        current.operation === "delete" ? "delete" : "update",
                        [error],
                    );
                }
            } finally {
                finish();
            }
        }
    }

    #cleanupConflict(instance: string): Error {
        return createRemoteError({
            code: runtimeErrorCodes.instanceConflict,
            details: { instance, operation: "cleanup" },
            message: `Instance ${instance} still has incomplete lifecycle cleanup.`,
            retryable: true,
        });
    }

    async cleanupCommittedInstanceChangeWithDebt(
        existing: ControlConfig["instances"][number] | undefined,
        next: ControlConfig["instances"][number] | undefined,
        descriptor: Instance | undefined,
        preparedDescriptor: Instance | undefined,
        rebuildRequired: boolean,
        cleanup: () => Promise<unknown[]>,
    ): Promise<InstanceCleanupStatus> {
        const debt: InstanceCleanupDebtRecord | undefined =
            existing !== undefined && next !== undefined && existing.enabled && !next.enabled
                ? {
                      instance: existing,
                      operation: "disable",
                  }
                : existing !== undefined &&
                    next !== undefined &&
                    existing.enabled &&
                    next.enabled &&
                    rebuildRequired &&
                    descriptor !== undefined &&
                    preparedDescriptor !== undefined &&
                    descriptor !== preparedDescriptor
                  ? {
                        instance: existing,
                        operation: "rebuild",
                    }
                  : undefined;
        const failures: unknown[] = [];
        let debtPersisted = false;
        if (debt !== undefined) {
            await this.recordDebt(debt)
                .then(() => {
                    debtPersisted = true;
                })
                .catch((error) => failures.push(error));
        }
        const cleanupFailures = await cleanup().catch((error) => [error]);
        failures.push(...cleanupFailures);
        const cleanupSettled =
            cleanupFailures.length === 0 &&
            (debt?.operation !== "rebuild" ||
                (preparedDescriptor !== undefined &&
                    this.#options.instanceRegistry.get(debt.instance.name) === preparedDescriptor));
        if (debt !== undefined && debtPersisted && cleanupSettled) {
            await this.clearDebt(debt.instance.name).catch((error) => failures.push(error));
        }
        if (debtPersisted && debt !== undefined && failures.length > 0)
            await this.rememberCleanupFailure(debt.instance.name, failures[0]).catch((error) =>
                failures.push(error),
            );
        warnCommittedCleanupFailures(next?.name ?? existing?.name ?? "unknown", "update", failures);
        return {
            cleanupPending:
                failures.length > 0 || (debt !== undefined && (!debtPersisted || !cleanupSettled)),
            ...(failures.length === 0
                ? {}
                : {
                      cleanupWarnings: failures.map((error) =>
                          error instanceof Error ? error.message : String(error),
                      ),
                  }),
        };
    }

    async #reconcileRebuildCleanup(record: InstanceCleanupDebtRecord): Promise<unknown[]> {
        const failures: unknown[] = [];
        let candidate = this.#options.instanceRegistry.get(record.instance.name);
        if (candidate !== undefined) {
            try {
                await this.#options.instanceRegistry.remove(record.instance.name, candidate, () =>
                    this.#options.objectRegistry.notify("instance", "registry"),
                );
            } catch (error) {
                failures.push(error);
                return failures;
            }
        }
        await this.#hooks
            .retireGenerationResources(record.instance)
            .catch((error) => failures.push(error));

        if (failures.length > 0) {
            if (candidate !== undefined) {
                await this.#options
                    .finalizeRuntimeInstance(candidate)
                    .catch((error) => failures.push(error));
            }
            return failures;
        }

        if (candidate === undefined) {
            const configured = this.#options.engine.current.instances.find(
                (instance) => instance.name === record.instance.name && instance.enabled,
            );
            if (configured !== undefined) {
                candidate = this.#options.createRuntimeInstance(configured);
            }
        }
        if (candidate === undefined) return failures;

        try {
            this.#options.instanceRegistry.add(candidate);
            this.#options.objectRegistry.notify("instance", "registry");
            await this.#syncMcpEndpoint(record.instance.name);
        } catch (error) {
            failures.push(error);
            if (this.#options.instanceRegistry.get(record.instance.name) === candidate) {
                await this.#options.instanceRegistry
                    .remove(record.instance.name, candidate, () =>
                        this.#options.objectRegistry.notify("instance", "registry"),
                    )
                    .catch((cleanupError) => failures.push(cleanupError));
                await this.#syncMcpEndpoint(record.instance.name).catch((cleanupError) =>
                    failures.push(cleanupError),
                );
            }
            await this.#options
                .finalizeRuntimeInstance(candidate)
                .catch((cleanupError) => failures.push(cleanupError));
        }
        return failures;
    }

    async #reconcileCleanupRecord(record: InstanceCleanupDebtRecord): Promise<unknown[]> {
        const failures: unknown[] = [];
        if (
            record.operation === "delete" &&
            (this.#options.instanceRegistry.get(record.instance.name) !== undefined ||
                this.#options.engine.current.instances.some(
                    (entry) => entry.name === record.instance.name,
                ))
        ) {
            // A controller debt ID does not identify a Worker generation.
            // Never send name-addressed cleanup to a replacement instance.
            return [this.#cleanupConflict(record.instance.name)];
        }
        const descriptor =
            this.#cleanupOnlyDescriptors.get(record.instance.name) ??
            this.#options.createRuntimeInstance(record.instance);
        this.#cleanupOnlyDescriptors.set(record.instance.name, descriptor);
        if (record.operation === "delete") {
            this.#cleanupOnlyDescriptors.set(record.instance.name, descriptor);
            try {
                if (descriptor.supervision.managementMode === "selfManaged") {
                    await this.#options.detachContextInstance?.(record.instance.name);
                    await this.reconcileSelfManagedContextCleanup(record.instance.name, descriptor);
                } else {
                    await this.#prepareContextCleanup(record.instance.name, descriptor);
                }
            } catch (error) {
                failures.push(error);
                return failures;
            }
        }
        if (record.operation === "delete") {
            await this.#options.mcp
                ?.retireMcpApp(record.instance.name)
                .catch((error) => failures.push(error));
        }
        if (!descriptor.lifecycle.retired) {
            await descriptor.retire().catch((error) => failures.push(error));
        }
        await this.#hooks
            .retireGenerationResources(record.instance)
            .catch((error) => failures.push(error));
        let workerRetirementSucceeded = false;
        if (record.operation === "disable") {
            failures.push(...(await this.#hooks.retireDisable(record.instance)));
            await this.#options.mcp
                ?.retireMcpApp(record.instance.name)
                .catch((error) => failures.push(error));
            try {
                await descriptor.stopWorkerForDisable();
                workerRetirementSucceeded = true;
            } catch (error) {
                failures.push(error);
            }
        } else {
            failures.push(...(await this.#hooks.retireDelete(record.instance)));
            if (record.remoteAbandoned) workerRetirementSucceeded = true;
            else
                try {
                    await descriptor.retireWorkerResources(
                        descriptor.supervision.managementMode === "selfManaged" ||
                            (record.instance.provider !== "local" &&
                                (record.skipRuntimeRetirement === true ||
                                    !record.instance.enabled)),
                    );
                    workerRetirementSucceeded = true;
                } catch (error) {
                    if (record.instance.provider === "local") failures.push(error);
                    else {
                        // Persist the orphan identity before releasing the name.
                        // No later reconciliation may retire a different generation.
                        await this.markRemoteAbandoned(record.instance.name);
                        console.warn(
                            `Remote resource orphan recorded for ${record.instance.name}:`,
                            error,
                        );
                        workerRetirementSucceeded = true;
                    }
                }
        }
        let descriptorFinalized = false;
        if (workerRetirementSucceeded) {
            await this.#options
                .finalizeRuntimeInstance(descriptor)
                .then(() => {
                    descriptorFinalized = true;
                })
                .catch((error) => failures.push(error));
        }
        if (
            descriptorFinalized &&
            this.#cleanupOnlyDescriptors.get(record.instance.name) === descriptor
        ) {
            this.#cleanupOnlyDescriptors.delete(record.instance.name);
        }
        return failures;
    }
}

export function warnCommittedCleanupFailures(
    instance: string,
    operation: "delete" | "update",
    failures: readonly unknown[],
): void {
    if (failures.length === 0) return;
    console.warn(
        new AggregateError(
            [...failures],
            `Instance ${instance} ${operation} committed but cleanup was incomplete.`,
        ),
    );
}

function describeDebtFailure(error: unknown): string {
    if (error instanceof AggregateError)
        return [error.message, ...error.errors.map(describeDebtFailure)].filter(Boolean).join(": ");
    return error instanceof Error ? error.message : String(error);
}

/** Display only resource locators, never provider configuration or credentials. */
function cleanupTargetDescription(instance: ControlConfig["instances"][number]): string {
    switch (instance.provider) {
        case "docker":
        case "podman":
            return instance.container.mode === "compose"
                ? "compose " +
                      instance.container.compose.projectName +
                      "/" +
                      instance.container.compose.service
                : "container " + instance.container.containerName;
        case "ssh":
            // ssh.command may contain ProxyCommand, private paths or tokens.
            // Never echo that shell expression into a cleanup status response.
            return "SSH target (inspect the saved instance ssh.command locally)";
        case "reverse":
            return "reverse Worker (enrolled instance name: " + instance.name + ")";
        case "local":
            return "this Control host";
    }
}

type InstanceRetirementHook = (instance: ControlConfig["instances"][number]) => Promise<void>;

export class InstanceRetirementHooks {
    readonly #deleteHooks = new Set<InstanceRetirementHook>();
    readonly #disableHooks = new Set<InstanceRetirementHook>();
    readonly #generationHooks = new Set<InstanceRetirementHook>();

    #register(set: Set<InstanceRetirementHook>, hook: InstanceRetirementHook): () => void {
        set.add(hook);
        return () => set.delete(hook);
    }

    async #run(
        set: Set<InstanceRetirementHook>,
        instance: ControlConfig["instances"][number],
    ): Promise<unknown[]> {
        const failures: unknown[] = [];
        for (const retire of [...set]) {
            await retire(instance).catch((error) => failures.push(error));
        }
        return failures;
    }

    registerInstanceDeleteRetirement(retire: InstanceRetirementHook): () => void {
        return this.#register(this.#deleteHooks, retire);
    }

    registerInstanceDisableRetirement(retire: InstanceRetirementHook): () => void {
        return this.#register(this.#disableHooks, retire);
    }

    registerInstanceGenerationRetirement(retire: InstanceRetirementHook): () => void {
        return this.#register(this.#generationHooks, retire);
    }

    async retireGenerationResources(instance: ControlConfig["instances"][number]): Promise<void> {
        const failures = await this.#run(this.#generationHooks, instance);
        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                `Instance ${instance.name} generation retirement was incomplete.`,
            );
        }
    }

    async retireDisable(instance: ControlConfig["instances"][number]): Promise<unknown[]> {
        return await this.#run(this.#disableHooks, instance);
    }

    async retireDelete(instance: ControlConfig["instances"][number]): Promise<unknown[]> {
        return await this.#run(this.#deleteHooks, instance);
    }
}
