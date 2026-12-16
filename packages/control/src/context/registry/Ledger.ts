import type { ContextEnvironmentCleanup, ContextRecord } from "@portable-devshell/shared";
import type { ContextCleanupLedgerPort, ContextEnvironmentRetiredEvent } from "../Api.js";
import type { ContextStoredRecord } from "../Model.js";
import {
    appendEnvironmentCleanup, cloneRecord, invalidContext, isCtxId,
    parseEnvironmentCleanup, sameEnvironmentCleanup, type ContextStatePort,
} from "./Record.js";

export class ContextCleanupLedger implements ContextCleanupLedgerPort {
    readonly #host: ContextStatePort;

    constructor(host: ContextStatePort) {
        this.#host = host;
    }

    listCleanupPending(): Promise<ContextRecord[]> {
        return this.#read(() =>
            [...this.#host.records.values()]
                .filter((r) => r.cleanupPending === true || (r.status !== "active" && r.cleanupPending === undefined))
                .map(cloneRecord),
        );
    }

    listRetiredEnvironmentInstances(ctxId: string): Promise<string[]> {
        return this.#read(() => [...(this.#host.records.get(ctxId)?.retiredEnvironmentInstances ?? [])]);
    }

    settleEnvironmentRetirement(event: ContextEnvironmentRetiredEvent): Promise<void> {
        return this.#withRecord(event.ctxId, async (record) => {
            if (record.status === "active") throw invalidContext(event.ctxId);
            if (record.retiredEnvironmentInstances?.includes(event.instance)) return;
            await this.#host.mutate(() => {
                record.retiredEnvironmentInstances = [...(record.retiredEnvironmentInstances ?? []), event.instance];
            });
        });
    }

    listEnvironmentCleanup(ctxId?: string): Promise<Array<{ cleanup: ContextEnvironmentCleanup; ctxId: string }>> {
        return this.#read(() =>
            [...this.#host.records.values()]
                .filter((r) => ctxId === undefined || r.ctxId === ctxId)
                .flatMap((r) =>
                    (r.pendingEnvironmentCleanup ?? []).map((cleanup) => ({ cleanup: { ...cleanup }, ctxId: r.ctxId })),
                ),
        );
    }

    recordEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        return this.#withRecord(ctxId, async (record) => {
            if (parseEnvironmentCleanup(cleanup) === undefined)
                throw new Error("Invalid Context environment cleanup record.");
            if ((record.pendingEnvironmentCleanup ?? []).some((c) => sameEnvironmentCleanup(c, cleanup))) return;
            await this.#host.mutate(() => appendEnvironmentCleanup(record, cleanup));
        });
    }

    settleCleanup(ctxId: string): Promise<void> {
        return this.#withRecord(ctxId, async (record) => {
            if (record.status === "active" || record.cleanupPending === false) return;
            if ((record.pendingEnvironmentCleanup?.length ?? 0) > 0)
                throw new Error(`Context ${ctxId} cannot settle terminal cleanup while environment cleanup is pending.`);
            await this.#host.mutate(() => {
                record.cleanupPending = false;
                if (record.status === "expired")
                    record.environments = record.environments.map(({ temporaryDirectory: _collected, ...env }) => env);
            });
        });
    }

    settleEnvironmentCleanup(ctxId: string, cleanup: ContextEnvironmentCleanup): Promise<void> {
        return this.#withRecord(ctxId, async (record) => {
            if (!(record.pendingEnvironmentCleanup ?? []).some((c) => sameEnvironmentCleanup(c, cleanup))) return;
            await this.#host.mutate(() => {
                const remaining = record.pendingEnvironmentCleanup?.filter((c) => !sameEnvironmentCleanup(c, cleanup));
                record.pendingEnvironmentCleanup = remaining?.length ? remaining : undefined;
            });
        });
    }

    #read<Result>(operation: () => Result): Promise<Result> {
        return (this.#host.runRead ?? this.#host.run)(async () => {
            this.#host.assertInitialized();
            return operation();
        });
    }

    #withRecord(ctxId: string, operation: (record: ContextStoredRecord) => Promise<void> | void): Promise<void> {
        return this.#host.run(async () => {
            this.#host.assertInitialized();
            const record = this.#host.records.get(ctxId);
            if (record === undefined || !isCtxId(ctxId)) throw invalidContext(ctxId);
            await operation(record);
        });
    }
}
