import { KeyedMutex } from "@portable-devshell/shared";
import type { ContextEnvironmentCleanup, ContextRecord, EnvironmentTransport, InstanceRuntimeTransport, } from "@portable-devshell/shared";

import type {
    ContextEnvironmentRetiredCallback, ContextCleanupLedgerPort, ContextInstanceCleanupPort, ContextLifecycleCleanupPort, ContextRecordPort, } from "../Api.js";

export class ContextCleanupService implements ContextLifecycleCleanupPort {
    readonly #registry: ContextCleanupLedgerPort &
        Pick<ContextRecordPort, "list">;
    readonly #environment: (instance: string) => EnvironmentTransport;
    readonly #runtime: (instance: string) => InstanceRuntimeTransport;
    readonly #environmentRetired?: ContextEnvironmentRetiredCallback;
    readonly #locks = new KeyedMutex();

    constructor(options: {
        contextRegistry: ContextCleanupLedgerPort &
            Pick<ContextRecordPort, "list">;
        environmentRetired?: ContextEnvironmentRetiredCallback;
        environment(instance: string): EnvironmentTransport;
        runtime(instance: string): InstanceRuntimeTransport;
    }) {
        this.#registry = options.contextRegistry;
        this.#environmentRetired = options.environmentRetired;
        this.#environment = options.environment;
        this.#runtime = options.runtime;
    }

    async withContext<Result>(ctxId: string, operation: () => Promise<Result>): Promise<Result> {
        return await this.#run(ctxId, operation);
    }

    async reconcile(ctxId?: string): Promise<void> {
        if (ctxId === undefined) {
            // Startup reconciliation is maintenance, not a prerequisite for
            // using live Contexts. Preserve debt and continue on ledger errors.
            try {
                for (const terminal of await this.#registry.listCleanupPending())
                    await this.terminate(terminal).catch((error) => {
                        console.warn(`Deferred Context ${terminal.ctxId} cleanup:`, error);
                    });
            } catch (error) {
                console.warn("Deferred Context cleanup ledger inspection:", error);
            }
            await this.#reconcile(undefined, undefined, false, undefined, "startup")
                .catch((error) => {
                    console.warn("Deferred Context cleanup ledger reconciliation:", error);
                });
            return;
        }
        for (const terminal of await this.#registry.listCleanupPending())
            if (terminal.ctxId === ctxId) await this.terminate(terminal);
        await this.#reconcile(ctxId, undefined, false, undefined, "active");
    }

    async reconcileInstance(
        instance: string,
        target?: ContextInstanceCleanupPort,
    ): Promise<void> {
        await this.#reconcile(undefined, instance, false, target);
    }

    async terminate(terminal: ContextRecord): Promise<void> {
        await this.#run(terminal.ctxId, () => this.#terminate(terminal));
    }

    async #terminate(terminal: ContextRecord): Promise<void> {
        if (terminal.status === "active")
            throw new Error(
                `Active Context ${terminal.ctxId} cannot be terminally cleaned.`,
            );

        // Repeated disable requests must not replay a settled terminal epoch.
        const pending = await this.#registry.listCleanupPending();
        const current = pending.find((record) => record.ctxId === terminal.ctxId);
        if (current === undefined) return;
        terminal = current;
        const failures: unknown[] = [];
        const cleanup = async (
            operation: () => Promise<unknown> | unknown,
        ): Promise<void> => {
            try {
                await operation();
            } catch (error) {
                failures.push(error);
            }
        };
        if (terminal.status === "disabled") {
            const retired = await this.#registry.listRetiredEnvironmentInstances(terminal.ctxId);
            // Explicit disable retires business state; TTL collection only
            // releases resources and must leave ongoing work intact.
            await Promise.all(terminal.environments.filter(({ instance }) => !retired.includes(instance)).map(
                async ({ instance }) => cleanup(async () => {
                    const event = { ctxId: terminal.ctxId, instance, reason: "disabled" } as const;
                    await this.#environmentRetired?.(event);
                    await this.#registry.settleEnvironmentRetirement(event);
                }),
            ));
        }

        for (const environment of terminal.environments) {
            if (environment.workspace !== undefined) {
                await cleanup(async () => {
                    await this.#registry.recordEnvironmentCleanup(
                        terminal.ctxId,
                        {
                            instance: environment.instance,
                            kind: "alerts",
                            workspace: environment.workspace!,
                        },
                    );
                });
            }
            await cleanup(async () => {
                await this.#registry.recordEnvironmentCleanup(terminal.ctxId, {
                    instance: environment.instance,
                    kind: "instance_reference",
                });
            });
        }

        await cleanup(async () => {
            await this.#reconcile(terminal.ctxId, undefined, true);
        });
        if (failures.length === 0) {
            await cleanup(async () => {
                const pending = await this.#registry.listEnvironmentCleanup(
                    terminal.ctxId,
                );
                if (pending.length === 0)
                    await this.#registry.settleCleanup(terminal.ctxId);
            });
        }
        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                `Context ${terminal.ctxId} resource cleanup was incomplete.`,
            );
        }
    }

    async #reconcile(
        ctxId?: string,
        instance?: string,
        serialized = false,
        target?: ContextInstanceCleanupPort,
        mode: "strict" | "active" | "startup" = "strict",
    ): Promise<void> {
        const pending = await this.#registry.listEnvironmentCleanup(ctxId);
        const scoped =
            instance === undefined
                ? pending
                : pending.filter(
                      ({ cleanup }) => cleanup.instance === instance,
                  );
        const failures: unknown[] = [];
        const deferred: unknown[] = [];
        for (const id of [
            ...new Set(scoped.map(({ ctxId: value }) => value)),
        ]) {
            const operation = async () => {
                for (const {
                    cleanup,
                } of await this.#registry.listEnvironmentCleanup(id)) {
                    if (instance !== undefined && cleanup.instance !== instance)
                        continue;
                    // Ledger reads/writes are not remote cleanup failures.
                    const contexts = await this.#registry.list({ status: "active" });
                    let cleaned: boolean;
                    try {
                        cleaned = await this.#cleanup(id, cleanup, contexts, target);
                    } catch (error) {
                        // Pruned peers can stay offline without blocking an active Context.
                        // Terminal and instance retirement still require cleanup to finish.
                        const errors = mode === "startup" || (mode === "active" && cleanup.deferWhileActive)
                            ? deferred : failures;
                        errors.push(error);
                        continue;
                    }
                    if (cleaned)
                        await this.#registry.settleEnvironmentCleanup(id, cleanup);
                }
            };
            if (serialized) await operation();
            else {
                try {
                    await this.#run(id, operation);
                } catch (error) {
                    if (mode !== "startup") throw error;
                    deferred.push(error);
                }
            }
        }
        if (deferred.length > 0) {
            console.warn("Context cleanup deferred; debt retained:", new AggregateError(deferred));
        }
        if (failures.length > 0) {
            throw new AggregateError(failures, "Context environment cleanup was incomplete.");
        }
    }

    async #cleanup(
        ctxId: string,
        cleanup: ContextEnvironmentCleanup,
        contexts: readonly ContextRecord[],
        target?: ContextInstanceCleanupPort,
    ): Promise<boolean> {
        const now = Date.now();
        const active = (context: ContextRecord) =>
            context.status === "active" && Date.parse(context.expiresAt) > now;

        if (cleanup.kind === "instance_reference") {
            const stillOwned = contexts.some(
                (context) =>
                    context.ctxId === ctxId &&
                    active(context) &&
                    context.environments.some(
                        (environment) =>
                            environment.instance === cleanup.instance,
                    ),
            );
            if (stillOwned) return true;
            if (target !== undefined) await target.releaseReference(ctxId);
            else await this.#runtime(cleanup.instance).releaseReference(ctxId);
            return true;
        }

        const ownsActiveScope = contexts.some(
            (context) =>
                context.ctxId === ctxId &&
                active(context) &&
                context.environments.some(
                    (environment) =>
                        environment.instance === cleanup.instance &&
                        environment.workspace === cleanup.workspace,
                ),
        );
        if (ownsActiveScope) return true;

        const sharedScope = contexts.some(
            (context) =>
                active(context) &&
                context.environments.some(
                    (environment) =>
                        environment.instance === cleanup.instance &&
                        environment.workspace === cleanup.workspace,
                ),
        );
        if (sharedScope) return false;
        if (cleanup.workspace === undefined)
            throw new Error("Alert cleanup requires a workspace.");

        if (target !== undefined) await target.releaseAlerts(cleanup.workspace);
        else await this.#environment(cleanup.instance).releaseAlerts(cleanup.workspace);
        return true;
    }

    async #run<Result>(ctxId: string, operation: () => Promise<Result>): Promise<Result> {
        return await this.#locks.run(ctxId, operation);
    }
}
