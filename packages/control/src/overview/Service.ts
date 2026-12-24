import {
    asInstanceName,
    createPortClient,
    type Endpoint,
    type InstanceProcessEnvelope,
    type InstanceSnapshot,
    type OperationalHealth,
    type OperationalOverview,
    type OperationalOverviewActivity,
    type OperationalOverviewAlert,
    type ToolCallRecord,
} from "@portable-devshell/shared";
import type { Instance } from "@portable-devshell/core";

import type {
    OperationalOverviewApi,
    OperationalOverviewInstanceCollection,
    OperationalOverviewRuntimeOptions,
} from "./Api.js";
import { OperationalOverviewSystemCollector } from "./System.js";

const ACTIVITY_LIMIT = 20;
const ERROR_SUMMARY_LIMIT = 240;

const summarize = (value: string | undefined): string | undefined => {
    const normalized = value?.replace(/\s+/gu, " ").trim();
    if (!normalized) return undefined;
    return normalized.length <= ERROR_SUMMARY_LIMIT
        ? normalized
        : `${normalized.slice(0, ERROR_SUMMARY_LIMIT - 1)}…`;
};

const isCriticalSnapshot = (s: InstanceSnapshot) =>
    s.status === "failed" || s.connectionState === "failed" || s.daemonState === "failed";

const isAttentionSnapshot = (s: InstanceSnapshot) =>
    !s.ready &&
    !isCriticalSnapshot(s) &&
    !(
        s.status === "stopped" &&
        s.connectionState === "disconnected" &&
        s.daemonState === "stopped"
    );

const collectionFailure = (
    instance: OperationalOverviewAlert["instance"],
    subject: string,
    error: unknown,
): OperationalOverviewAlert => ({
    detail:
        summarize(error instanceof Error ? error.message : String(error)) ??
        "Unknown collection failure.",
    id: `overview.partial:${instance ?? "control"}:${subject}`,
    ...(instance === undefined ? {} : { instance }),
    kind: "overview.partial",
    severity: "attention",
    title: `Could not read ${subject}`,
});

export class OperationalOverviewInstanceCollector {
    constructor(readonly options: { activityLimit: number; endpoint: Endpoint }) {}

    async collect(descriptor: Instance, now: Date): Promise<OperationalOverviewInstanceCollection> {
        const name = asInstanceName(descriptor.config.name);
        const alerts: OperationalOverviewAlert[] = [];
        const read = async <T>(subject: string, op: () => Promise<T>, fallback: T): Promise<T> => {
            try {
                return await op();
            } catch (error) {
                alerts.push(collectionFailure(name, subject, error));
                return fallback;
            }
        };
        const processPort = createPortClient(this.options.endpoint, name, "process");
        const approvalPort = createPortClient(this.options.endpoint, name, "approval");
        const toolPort = createPortClient(this.options.endpoint, name, "tool");

        const envelope = await read<InstanceProcessEnvelope>(
            "snapshot",
            () => processPort.request<InstanceProcessEnvelope>("snapshot"),
            {
                lastSeq: 0,
                snapshot: {
                    connectionState: "failed",
                    daemonState: "failed",
                    lastSeq: 0,
                    name,
                    ready: false,
                    status: "failed",
                },
            },
        );
        const snapshot = envelope.snapshot;
        if (isCriticalSnapshot(snapshot)) {
            alerts.push({
                detail:
                    summarize(snapshot.lastErrorMessage) ??
                    `${snapshot.status}; ${snapshot.connectionState}; ${snapshot.daemonState}.`,
                id: `instance.failed:${name}`,
                instance: name,
                kind: "instance.failed",
                severity: "critical",
                title: "Instance failed",
            });
        } else if (isAttentionSnapshot(snapshot)) {
            alerts.push({
                detail:
                    summarize(snapshot.lastErrorMessage) ??
                    `${snapshot.status}; ${snapshot.connectionState}; ${snapshot.daemonState}.`,
                id: `instance.attention:${name}`,
                instance: name,
                kind: "instance.attention",
                severity: "attention",
                title: "Instance needs attention",
            });
        }

        const [pending, records, failure] = await Promise.all([
            read<unknown[]>(
                "approvals",
                () => approvalPort.request<unknown[]>("list", { pendingOnly: true }),
                [],
            ),
            read<ToolCallRecord[]>(
                "activity",
                () =>
                    toolPort.request<ToolCallRecord[]>("listCalls", {
                        includeInput: false,
                        includeOutput: false,
                        limit: this.options.activityLimit,
                        maxBytes: 128 * 1024,
                    }),
                [],
            ),
            read<{ count: number; latest?: ToolCallRecord }>(
                "tool failures",
                () =>
                    toolPort.request("failureSummary", {
                        sinceMs: now.getTime() - 24 * 60 * 60 * 1000,
                        untilMs: now.getTime(),
                    }),
                { count: 0 },
            ),
        ]);

        if (pending.length > 0) {
            alerts.push({
                detail: `${pending.length} approval requests waiting.`,
                id: `approval.pending:${name}`,
                instance: name,
                kind: "approval.pending",
                severity: "attention",
                title: "Approval required",
            });
        }
        if (failure.count > 0) {
            alerts.push({
                detail: `${failure.count} failed or timed-out call${failure.count === 1 ? "" : "s"} in 24h${failure.latest === undefined ? "." : `; latest: ${failure.latest.toolName}.`}`,
                id: `activity.failed:${name}`,
                instance: name,
                kind: "activity.failed",
                severity: "attention",
                title: "Recent tool failures",
            });
        }

        const activity: OperationalOverviewActivity[] = records
            .filter((r) => r.source !== "extension")
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, Math.max(0, this.options.activityLimit))
            .map((r) => {
                const errorSummary = summarize(r.error);
                return {
                    callId: r.callId,
                    ...(r.completedAt === undefined ? {} : { completedAt: r.completedAt }),
                    ...(errorSummary === undefined ? {} : { errorSummary }),
                    instance: r.instance,
                    source: r.source,
                    startedAt: r.startedAt,
                    status: r.status,
                    toolName: r.toolName,
                };
            });

        return {
            activity,
            alerts,
            failedCalls24h: failure.count,
            instance: {
                mcpEnabled: descriptor.config.mcpEnabled,
                name,
                pendingApprovals: pending.length,
                provider: descriptor.config.provider,
                snapshot,
                ...(envelope.worker === undefined ? {} : { worker: envelope.worker }),
            },
        };
    }
}

export class OperationalOverviewService implements OperationalOverviewApi {
    #inFlight?: Promise<OperationalOverview>;
    readonly #options: OperationalOverviewRuntimeOptions;
    readonly #systemCollector: NonNullable<OperationalOverviewRuntimeOptions["systemCollector"]>;

    constructor(options: OperationalOverviewRuntimeOptions) {
        this.#options = options;
        this.#systemCollector = options.systemCollector ?? new OperationalOverviewSystemCollector();
    }

    async read(): Promise<OperationalOverview> {
        if (this.#inFlight !== undefined) return await this.#inFlight;
        const request = this.#collect();
        this.#inFlight = request;
        try {
            return await request;
        } finally {
            if (this.#inFlight === request) this.#inFlight = undefined;
        }
    }

    async #collect(): Promise<OperationalOverview> {
        const now = this.#options.now?.() ?? new Date();
        const [collections, systemResult, oauthResult] = await Promise.all([
            Promise.all(
                this.#options.instances
                    .list()
                    .map((descriptor) => this.#options.instanceCollector.collect(descriptor, now)),
            ),
            this.#systemCollector.collect().catch((error: unknown) => ({
                alerts: [collectionFailure(undefined, "controller resources", error)],
                system: undefined,
            })),
            this.#collectOAuthApprovals(),
        ]);

        const alerts = [
            ...collections.flatMap((c) => c.alerts),
            ...systemResult.alerts,
            ...oauthResult.alerts,
        ].sort((a, b) => {
            const rank = (b.severity === "critical" ? 2 : 1) - (a.severity === "critical" ? 2 : 1);
            return rank === 0 ? a.id.localeCompare(b.id) : rank;
        });
        const instances = collections
            .map((c) => c.instance)
            .sort((a, b) => a.name.localeCompare(b.name));
        const activity = collections
            .flatMap((c) => c.activity)
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, ACTIVITY_LIMIT);
        const health: OperationalHealth = alerts.some((a) => a.severity === "critical")
            ? "critical"
            : alerts.length > 0
              ? "attention"
              : "healthy";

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
                failedCalls24h: collections.reduce((sum, c) => sum + c.failedCalls24h, 0),
                instancesAttention: instances.filter((i) => isAttentionSnapshot(i.snapshot)).length,
                instancesCritical: instances.filter((i) => isCriticalSnapshot(i.snapshot)).length,
                instancesReady: instances.filter((i) => i.snapshot.ready).length,
                instancesTotal: instances.length,
                pendingApprovals:
                    instances.reduce((sum, i) => sum + i.pendingApprovals, 0) + oauthResult.count,
            },
            generatedAt: now.toISOString(),
            health,
            instances,
        };
    }

    async #collectOAuthApprovals(): Promise<{
        alerts: OperationalOverviewAlert[];
        count: number;
    }> {
        const approvals = this.#options.oauthApprovals?.();
        if (approvals === undefined) return { alerts: [], count: 0 };
        try {
            const pending = (await approvals.list()).filter((a) => a.status === "pending");
            if (pending.length === 0) return { alerts: [], count: 0 };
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
                alerts: [collectionFailure(undefined, "OAuth approvals", error)],
                count: 0,
            };
        }
    }
}
