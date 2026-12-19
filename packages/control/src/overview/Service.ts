import type { OperationalOverview, OperationalOverviewAlert } from "@portable-devshell/shared";

import {
    OperationalOverviewSystemCollector,
    type OperationalOverviewSystemCollection,
} from "./collector/System.js";
import {
    createCollectionFailure,
    isAttentionSnapshot,
    isCriticalSnapshot,
    readOperationalHealth,
    sortOperationalAlerts,
} from "./collector/Policy.js";
import type {
    OperationalOverviewRuntime,
    OperationalOverviewRuntimeOptions,
    OperationalOverviewSystemCollectorPort,
} from "./Api.js";

const activityLimit = 20;

export class OperationalOverviewService implements OperationalOverviewRuntime {
    #inFlight?: Promise<OperationalOverview>;
    readonly #options: OperationalOverviewRuntimeOptions;
    readonly #systemCollector: OperationalOverviewSystemCollectorPort;

    constructor(options: OperationalOverviewRuntimeOptions) {
        this.#options = options;
        this.#systemCollector = options.systemCollector ?? new OperationalOverviewSystemCollector();
    }

    async read(): Promise<OperationalOverview> {
        if (this.#inFlight !== undefined) {
            return await this.#inFlight;
        }
        const request = this.#collect();
        this.#inFlight = request;
        try {
            return await request;
        } finally {
            if (this.#inFlight === request) {
                this.#inFlight = undefined;
            }
        }
    }

    async #collect(): Promise<OperationalOverview> {
        const now = this.#options.now?.() ?? new Date();
        const [collections, systemResult, oauthResult] = await Promise.all([
            Promise.all(
                this.#options.instances
                    .list()
                    .map(
                        async (descriptor) =>
                            await this.#options.instanceCollector.collect(descriptor, now),
                    ),
            ),
            this.#collectSystem(),
            this.#collectOAuthApprovals(),
        ]);
        const alerts = collections.flatMap((collection) => collection.alerts);
        alerts.push(...systemResult.alerts);
        const instances = collections
            .map((collection) => collection.instance)
            .sort((left, right) => left.name.localeCompare(right.name));
        const activity = collections
            .flatMap((collection) => collection.activity)
            .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
            .slice(0, activityLimit);
        let pendingApprovals = instances.reduce(
            (total, instance) => total + instance.pendingApprovals,
            0,
        );
        pendingApprovals += oauthResult.count;
        alerts.push(...oauthResult.alerts);
        sortOperationalAlerts(alerts);

        return {
            activity,
            alerts,
            controller: {
                pid: this.#options.processId?.() ?? process.pid,
                ...(systemResult.system === undefined ? {} : { system: systemResult.system }),
                uptimeSeconds: Math.max(
                    0,
                    Math.floor(this.#options.uptimeSeconds?.() ?? process.uptime()),
                ),
            },
            counts: {
                failedCalls24h: collections.reduce(
                    (total, collection) => total + collection.failedCalls24h,
                    0,
                ),
                instancesAttention: instances.filter((instance) =>
                    isAttentionSnapshot(instance.snapshot),
                ).length,
                instancesCritical: instances.filter((instance) =>
                    isCriticalSnapshot(instance.snapshot),
                ).length,
                instancesReady: instances.filter((instance) => instance.snapshot.ready).length,
                instancesTotal: instances.length,
                pendingApprovals,
            },
            generatedAt: now.toISOString(),
            health: readOperationalHealth(alerts),
            instances,
        };
    }

    async #collectSystem(): Promise<{
        alerts: OperationalOverviewAlert[];
        system?: OperationalOverviewSystemCollection["system"];
    }> {
        try {
            return await this.#systemCollector.collect();
        } catch (error) {
            return {
                alerts: [createCollectionFailure(undefined, "controller resources", error)],
            };
        }
    }

    async #collectOAuthApprovals(): Promise<{
        alerts: OperationalOverviewAlert[];
        count: number;
    }> {
        const approvals = this.#options.oauthApprovals?.();
        if (approvals === undefined) {
            return { alerts: [], count: 0 };
        }
        try {
            const pending = (await approvals.list()).filter(
                (approval) => approval.status === "pending",
            );
            if (pending.length === 0) {
                return { alerts: [], count: 0 };
            }
            return {
                alerts: [
                    {
                        detail: `${pending.length} OAuth approval${pending.length === 1 ? "" : "s"} waiting.`,
                        id: "approval.oauthPending",
                        kind: "approval.oauthPending",
                        severity: "attention",
                        title: "OAuth approval required",
                    },
                ],
                count: pending.length,
            };
        } catch (error) {
            return {
                alerts: [createCollectionFailure(undefined, "OAuth approvals", error)],
                count: 0,
            };
        }
    }
}
