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

const alert = (
    kind: OperationalOverviewAlert["kind"],
    severity: OperationalOverviewAlert["severity"],
    title: string,
    detail: string,
    extra?: { id?: string; instance?: OperationalOverviewAlert["instance"] },
): OperationalOverviewAlert => ({
    detail,
    id: extra?.id ?? (extra?.instance ? `${kind}:${extra.instance}` : kind),
    ...(extra?.instance ? { instance: extra.instance } : {}),
    kind,
    severity,
    title,
});

const collectionFailure = (
    instance: OperationalOverviewAlert["instance"],
    subject: string,
    error: unknown,
): OperationalOverviewAlert =>
    alert(
        "overview.partial",
        "attention",
        `Could not read ${subject}`,
        summarize(error instanceof Error ? error.message : String(error)) ??
            "Unknown collection failure.",
        {
            id: `overview.partial:${instance ?? "control"}:${subject}`,
            ...(instance ? { instance } : {}),
        },
    );

export class OperationalOverviewInstanceCollector {
    constructor(readonly options: { activityLimit: number; endpoint: Endpoint }) {}

    async collect(descriptor: Instance, now: Date): Promise<OperationalOverviewInstanceCollection> {
        const name = asInstanceName(descriptor.config.name);
        const alerts: OperationalOverviewAlert[] = [];
        const addAlert = (
            kind: OperationalOverviewAlert["kind"],
            sev: OperationalOverviewAlert["severity"],
            title: string,
            detail: string,
        ) => alerts.push(alert(kind, sev, title, detail, { instance: name }));
        const read = async <T>(subject: string, op: () => Promise<T>, fallback: T): Promise<T> => {
            try {
                return await op();
            } catch (error) {
                alerts.push(collectionFailure(name, subject, error));
                return fallback;
            }
        };
        const port = (p: string) => createPortClient(this.options.endpoint, name, p);
        const envelope = await read<InstanceProcessEnvelope>(
            "snapshot",
            () => port("process").request<InstanceProcessEnvelope>("snapshot"),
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
        const { snapshot } = envelope;
        const snapDetail =
            summarize(snapshot.lastErrorMessage) ??
            `${snapshot.status}; ${snapshot.connectionState}; ${snapshot.daemonState}.`;
        if (isCriticalSnapshot(snapshot)) {
            addAlert("instance.failed", "critical", "Instance failed", snapDetail);
        } else if (isAttentionSnapshot(snapshot)) {
            addAlert("instance.attention", "attention", "Instance needs attention", snapDetail);
        }

        const toolPort = port("tool");
        const untilMs = now.getTime();
        const [pending, records, failure] = await Promise.all([
            read<unknown[]>(
                "approvals",
                () => port("approval").request<unknown[]>("list", { pendingOnly: true }),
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
                        sinceMs: untilMs - 24 * 60 * 60 * 1000,
                        untilMs,
                    }),
                { count: 0 },
            ),
        ]);

        if (pending.length > 0) {
            addAlert(
                "approval.pending",
                "attention",
                "Approval required",
                `${pending.length} approval requests waiting.`,
            );
        }
        if (failure.count > 0) {
            const latest = failure.latest ? `; latest: ${failure.latest.toolName}.` : ".";
            const s = failure.count === 1 ? "" : "s";
            addAlert(
                "activity.failed",
                "attention",
                "Recent tool failures",
                `${failure.count} failed or timed-out call${s} in 24h${latest}`,
            );
        }

        const activity: OperationalOverviewActivity[] = records
            .filter((r) => r.source !== "extension")
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .slice(0, Math.max(0, this.options.activityLimit))
            .map((r) => {
                const errorSummary = summarize(r.error);
                return {
                    callId: r.callId,
                    ...(r.completedAt ? { completedAt: r.completedAt } : {}),
                    ...(errorSummary ? { errorSummary } : {}),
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
                ...(envelope.worker ? { worker: envelope.worker } : {}),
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
                    .map((d) => this.#options.instanceCollector.collect(d, now)),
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
                failedCalls24h: collections.reduce((s, c) => s + c.failedCalls24h, 0),
                instancesAttention: instances.filter((i) => isAttentionSnapshot(i.snapshot)).length,
                instancesCritical: instances.filter((i) => isCriticalSnapshot(i.snapshot)).length,
                instancesReady: instances.filter((i) => i.snapshot.ready).length,
                instancesTotal: instances.length,
                pendingApprovals:
                    instances.reduce((s, i) => s + i.pendingApprovals, 0) + oauthResult.count,
            },
            generatedAt: now.toISOString(),
            health,
            instances,
        };
    }

    async #collectOAuthApprovals() {
        const approvals = this.#options.oauthApprovals?.();
        if (approvals === undefined) return { alerts: [] as OperationalOverviewAlert[], count: 0 };
        try {
            const count = (await approvals.list()).filter((a) => a.status === "pending").length;
            const detail = `${count} OAuth approval${count === 1 ? "" : "s"} waiting.`;
            return {
                alerts: count
                    ? [
                          alert(
                              "approval.oauthPending",
                              "attention",
                              "OAuth approval required",
                              detail,
                          ),
                      ]
                    : [],
                count,
            };
        } catch (error) {
            return { alerts: [collectionFailure(undefined, "OAuth approvals", error)], count: 0 };
        }
    }
}
