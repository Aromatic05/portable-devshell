import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
    Errors,
    findOfficialExtensionById,
    Format,
    Input,
    isBuiltinExtensionId,
    OFFICIAL_EXTENSION_CATALOG,
    runInstanceProcess,
    type ExtensionPublicRuntimeRecord,
    type InstanceLogEntry,
    type JsonValue,
    type OfficialExtensionCatalogEntry,
    type OfficialExtensionId,
    type OperationalOverviewSystem,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { webRouteHref } from "../../../../app/Route.js";
import { overviewAlerts } from "../../../ReadModel.js";
import { ConfirmationDialog } from "../../../component/Confirm.js";
import { extensionApplicationHref } from "../../../component/Navigation.js";
import { ReverseLinkBadge } from "../../../component/ReverseLinkBadge.js";
import { ReverseMigrationPanel } from "../../../component/ReverseMigrationPanel.js";
import { SystemResources } from "../../../component/SystemResources.js";
import { configInstances } from "../../ConfigDraft.js";
import { findExplorerNode, findMountedExtensionCapabilities } from "../model/Tree.js";
import {
    CopyButton,
    encodeUtf8Base64,
    FilterBar,
    formatLocalTime,
    formatMb,
    InlineConfirmButton,
    PaginatedTable,
    StatusTag,
    str,
    StructuredJson,
    SummaryStrip,
    useAsyncAction,
    useRpcQuery,
} from "../shell/Primitives.js";
import type { ExplorerNodeContext } from "./Registry.js";

export function useInstanceActions(ctx: ExplorerNodeContext) {
    const domains = useWebDomains();
    const action = useAsyncAction();

    const runProcess = (name: string, op: "restart" | "start" | "stop") => {
        const verb = op === "start" ? "Started" : op === "stop" ? "Stopped" : "Restarted";
        return action.run(
            `${name}:${op}`,
            async () => {
                await runInstanceProcess(domains, name, op);
                await domains.instances.refresh();
                domains.overview.scheduleRefresh(0);
                await ctx.refresh();
            },
            `${verb} ${name}.`,
        );
    };

    const setEnabled = (name: string, enabled: boolean) =>
        action.run(
            `${name}:${enabled ? "enable" : "disable"}`,
            async () => {
                const ok = await ctx.store.setInstanceEnabled(name, enabled);
                if (!ok) {
                    throw new Error(
                        ctx.store.state.error ??
                            `${name} could not be ${enabled ? "enabled" : "disabled"}.`,
                    );
                }
                await ctx.refresh();
            },
            `${enabled ? "Enabled" : "Disabled"} ${name}.`,
        );

    const removeInstance = (name: string, onDeleted?: () => void) =>
        action.run(`${name}:delete`, async () => {
            const ok = await ctx.store.deleteInstance(name);
            if (!ok) throw new Error(ctx.store.state.error ?? `${name} could not be deleted.`);
            await ctx.refresh();
            onDeleted?.();
        });

    const refreshInstance = (name: string) =>
        action.run(`${name}:refresh`, async () => {
            try {
                await ctx.invoke(`/instances/${name}`, "refresh", {});
            } catch {
                // Fallback to tree refresh when instance process isn't directly refreshable.
            }
            await domains.instances.refresh();
            domains.overview.scheduleRefresh(0);
            await ctx.refresh();
        });

    return { ...action, refreshInstance, removeInstance, runProcess, setEnabled };
}

export function InstanceActionControls({
    actions,
    compact = false,
    disabled,
    enabled,
    isRunning,
    name,
    onDeleted,
}: {
    actions: ReturnType<typeof useInstanceActions>;
    compact?: boolean;
    disabled?: boolean;
    enabled?: boolean;
    isRunning: boolean;
    name: string;
    onDeleted?(): void;
}) {
    const busy = actions.busyKey !== undefined || Boolean(disabled);
    const isDisabled = enabled === false;
    const btn = compact ? "explorer-tonal-btn sm" : "explorer-btn";
    const primaryBtn = compact ? "explorer-tonal-btn sm" : "explorer-btn primary";
    const dangerBtn = compact ? "explorer-tonal-btn sm danger" : "explorer-btn danger";
    return (
        <>
            {isRunning ? (
                <>
                    <a
                        className={primaryBtn}
                        href={webRouteHref({ instance: name, page: "terminal", tab: "instances" })}
                    >
                        {compact ? "Terminal" : "Open Terminal"}
                    </a>
                    <button
                        className={btn}
                        disabled={busy || isDisabled}
                        onClick={() => void actions.runProcess(name, "restart")}
                        type="button"
                    >
                        {actions.busyKey === `${name}:restart` ? "Restarting…" : "Restart"}
                    </button>
                    <InlineConfirmButton
                        busyLabel="Stopping…"
                        className={dangerBtn}
                        confirmLabel="Confirm Stop"
                        disabled={busy}
                        isBusy={actions.busyKey === `${name}:stop`}
                        label="Stop"
                        onConfirm={() => void actions.runProcess(name, "stop")}
                    />
                </>
            ) : (
                <button
                    className={primaryBtn}
                    disabled={busy || isDisabled}
                    onClick={() => void actions.runProcess(name, "start")}
                    title={isDisabled ? "Enable instance before starting" : undefined}
                    type="button"
                >
                    {actions.busyKey === `${name}:start` ? "Starting…" : "Start"}
                </button>
            )}
            {compact ? (
                <InstanceConfigActions
                    actions={actions}
                    disabled={disabled}
                    enabled={enabled}
                    name={name}
                    onDeleted={onDeleted}
                />
            ) : null}
        </>
    );
}

export function InstanceConfigActions({
    actions,
    disabled,
    enabled,
    name,
    onDeleted,
}: {
    actions: ReturnType<typeof useInstanceActions>;
    disabled?: boolean;
    enabled?: boolean;
    name: string;
    onDeleted?(): void;
}) {
    const busy = actions.busyKey !== undefined || Boolean(disabled);
    return (
        <>
            {enabled === true ? (
                <InlineConfirmButton
                    busyLabel="Disabling…"
                    className="explorer-tonal-btn sm"
                    confirmLabel="Confirm Disable"
                    disabled={busy}
                    isBusy={actions.busyKey === `${name}:disable`}
                    label="Disable"
                    onConfirm={() => void actions.setEnabled(name, false)}
                />
            ) : enabled === false ? (
                <button
                    className="explorer-tonal-btn sm active"
                    disabled={busy}
                    onClick={() => void actions.setEnabled(name, true)}
                    type="button"
                >
                    {actions.busyKey === `${name}:enable` ? "Enabling…" : "Enable"}
                </button>
            ) : null}
            <InlineConfirmButton
                busyLabel="Deleting…"
                className="explorer-tonal-btn sm danger"
                confirmLabel="Confirm Delete"
                disabled={busy}
                isBusy={actions.busyKey === `${name}:delete`}
                label="Delete"
                onConfirm={() => void actions.removeInstance(name, onDeleted)}
            />
        </>
    );
}

export function ControlOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const instances = useDomainSnapshot(domains.instances);
    const extension = useDomainSnapshot(domains.extension);

    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const counts = snap && Input.isRecord(snap.counts) ? snap.counts : undefined;
    const health = str(snap?.health, "unknown");
    const alerts = Array.isArray(snap?.alerts)
        ? overviewAlerts({
              alerts: snap.alerts,
          } as unknown as Parameters<typeof overviewAlerts>[0])
        : [];
    const readyInst = instances.instances.filter((i) => i.snapshot.status === "ready").length;
    const totalInst = instances.instances.length;
    const extTotal =
        typeof counts?.extensions === "number" ? counts.extensions : extension.extensions.length;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Health", value: <StatusTag status={health} /> },
                    { label: "Instances", sub: "ready", value: `${readyInst} / ${totalInst}` },
                    { label: "Extensions", value: extTotal },
                    { label: "Alerts", value: alerts.length },
                ]}
            />
            <div className="explorer-action-row">
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => ctx.navigate("/control/server")}
                    type="button"
                >
                    Server Controls →
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => ctx.navigate("/instances")}
                    type="button"
                >
                    Instances →
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => ctx.navigate("/extensions")}
                    type="button"
                >
                    Extensions →
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => ctx.navigate("/config/control")}
                    type="button"
                >
                    Config →
                </button>
            </div>
            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Instances ({totalInst})</h3>
                </div>
                {totalInst === 0 ? (
                    <p className="explorer-empty-hint">No instances configured.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Runtime</th>
                                <th>Daemon / Link</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {instances.instances.map((inst) => (
                                <tr key={inst.name}>
                                    <td className="explorer-mono">{inst.name}</td>
                                    <td>
                                        <StatusTag status={inst.snapshot.status} />
                                    </td>
                                    <td className="explorer-muted">
                                        {inst.snapshot.daemonState} ·{" "}
                                        {inst.snapshot.connectionState}
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <a
                                                className="explorer-tonal-btn sm"
                                                href={webRouteHref({
                                                    instance: inst.name,
                                                    page: "terminal",
                                                    tab: "instances",
                                                })}
                                            >
                                                Terminal
                                            </a>
                                            <button
                                                className="explorer-link-btn"
                                                onClick={() =>
                                                    ctx.navigate(`/instances/${inst.name}`)
                                                }
                                                type="button"
                                            >
                                                Inspect →
                                            </button>
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </section>
            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Active Alerts ({alerts.length})</h3>
                </div>
                {alerts.length === 0 ? (
                    <p className="explorer-empty-hint">No active alerts.</p>
                ) : (
                    <ul className="explorer-alert-list">
                        {alerts.map((a) => (
                            <li className={`explorer-alert-item ${a.severity}`} key={a.id}>
                                <strong>{a.title}</strong>
                                {a.detail ? (
                                    <span className="explorer-muted">{a.detail}</span>
                                ) : null}
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
}

export function ControlServerView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const query = useRpcQuery(async (): Promise<Record<string, JsonValue> | undefined> => {
        const [statusRes, runtimeRes] = await Promise.all([
            ctx.invoke(ctx.node.path, "status", { includeMemory: true }),
            ctx.invoke("/debug/runtime", "get", {}).catch(() => undefined),
        ]);
        const status = Input.isRecord(statusRes) ? statusRes : undefined;
        const uptimeSeconds =
            Input.isRecord(runtimeRes) && typeof runtimeRes.uptimeSeconds === "number"
                ? runtimeRes.uptimeSeconds
                : undefined;
        return status
            ? { ...status, ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}) }
            : undefined;
    }, [ctx.node.path, ctx.activeSpace.id]);
    const action = useAsyncAction();
    const status = query.data;
    const mem = status && Input.isRecord(status.memory) ? status.memory : undefined;
    const rss =
        mem && Input.isRecord(mem.control) ? mem.control.rssBytes : (mem?.rssBytes ?? mem?.rss);
    const degradedServices = Array.isArray(status?.degradedServices)
        ? status.degradedServices.filter((s): s is string => typeof s === "string")
        : [];
    const instanceLoadFailures = Array.isArray(status?.instanceLoadFailures)
        ? status.instanceLoadFailures.filter((item): item is Record<string, JsonValue> =>
              Input.isRecord(item),
          )
        : [];
    const runtimeStale = status?.runtimeStale === true;
    const serverStatusTag =
        status?.ready === true
            ? degradedServices.length > 0
                ? "degraded"
                : "ready"
            : query.error
              ? "error"
              : query.loading
                ? "starting"
                : "degraded";
    const uptime = typeof status?.uptimeSeconds === "number" ? status.uptimeSeconds : undefined;
    const webUrl =
        Input.isRecord(config.view?.web) && typeof config.view.web.publicBaseUrl === "string"
            ? config.view.web.publicBaseUrl
            : undefined;
    const mcpUrl =
        Input.isRecord(config.view?.mcp) && typeof config.view.mcp.publicBaseUrl === "string"
            ? config.view.mcp.publicBaseUrl
            : undefined;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    {
                        label: "Status",
                        sub: uptime !== undefined ? `up ${Format.duration(uptime)}` : undefined,
                        value: <StatusTag status={serverStatusTag} />,
                    },
                    { label: "PID", mono: true, value: str(status?.pid) },
                    {
                        label: "Instances",
                        value: str(status?.instanceCount),
                    },
                    {
                        label: "Sandbox",
                        value: status?.sandboxEnabled === false ? "disabled" : "enabled",
                    },
                    { label: "Memory (RSS)", value: formatMb(rss) },
                ]}
            />
            {runtimeStale ? (
                <div className="explorer-banner warn" role="status">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </div>
            ) : null}
            {degradedServices.length > 0 ? (
                <div className="explorer-banner warn" role="status">
                    Degraded services: {degradedServices.join(", ")}
                </div>
            ) : null}
            {instanceLoadFailures.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Instance Load Failures ({instanceLoadFailures.length})</h3>
                    </div>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Error</th>
                            </tr>
                        </thead>
                        <tbody>
                            {instanceLoadFailures.map((item, idx) => (
                                <tr key={str(item.instance, String(idx))}>
                                    <td className="explorer-mono">
                                        <button
                                            className="explorer-link-btn"
                                            onClick={() =>
                                                ctx.navigate(
                                                    `/config/instances/${str(item.instance)}`,
                                                )
                                            }
                                            type="button"
                                        >
                                            {str(item.instance)}
                                        </button>
                                    </td>
                                    <td className="explorer-muted">{str(item.message)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </section>
            ) : null}
            <div className="explorer-action-row">
                <button
                    className="explorer-tonal-btn sm"
                    disabled={query.loading || action.busyKey !== undefined}
                    onClick={() => void query.reload()}
                    type="button"
                >
                    {query.loading ? "Refreshing…" : "Refresh"}
                </button>
                <InlineConfirmButton
                    busyLabel="Restarting…"
                    className="explorer-tonal-btn sm"
                    confirmLabel="Confirm Restart"
                    disabled={action.busyKey !== undefined || ctx.disabled}
                    isBusy={action.busyKey === "restart"}
                    label="Restart Control"
                    onConfirm={() =>
                        void action.run("restart", () => ctx.invoke(ctx.node.path, "restart", {}))
                    }
                />
                <InlineConfirmButton
                    busyLabel="Stopping…"
                    confirmLabel="Confirm Shutdown"
                    disabled={action.busyKey !== undefined || ctx.disabled}
                    isBusy={action.busyKey === "shutdown"}
                    label="Shutdown"
                    onConfirm={() =>
                        void action.run("shutdown", () => ctx.invoke(ctx.node.path, "shutdown", {}))
                    }
                />
                <button
                    className="explorer-link-btn"
                    onClick={() => ctx.navigate("/config/control")}
                    type="button"
                >
                    Server Config →
                </button>
                <button
                    className="explorer-link-btn"
                    onClick={() => ctx.navigate("/debug/runtime")}
                    type="button"
                >
                    Runtime Diagnostics →
                </button>
            </div>
            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
                </div>
            ) : null}
            {webUrl || mcpUrl ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Listeners</h3>
                    </div>
                    <table className="explorer-table">
                        <tbody>
                            {webUrl ? (
                                <tr>
                                    <td className="explorer-muted">Web UI</td>
                                    <td className="explorer-mono">{webUrl}</td>
                                </tr>
                            ) : null}
                            {mcpUrl ? (
                                <tr>
                                    <td className="explorer-muted">MCP Base URL</td>
                                    <td className="explorer-mono">{mcpUrl}</td>
                                </tr>
                            ) : null}
                        </tbody>
                    </table>
                </section>
            ) : null}
        </div>
    );
}

export function InstancesListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const overviewState = useDomainSnapshot(domains.overview);
    const config = useDomainSnapshot(domains.config);
    const actions = useInstanceActions(ctx);
    const debtAction = useAsyncAction();
    const [query, setQuery] = useState("");
    const [statusFilter, setStatusFilter] = useState<
        "all" | "disabled" | "issues" | "ready" | "stopped"
    >("all");

    const cleanupDebtsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke("/instances", "listCleanupDebts", {});
            const arr = Array.isArray(res) ? res : [];
            return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.activeSpace.id]);
    const cleanupDebts = cleanupDebtsQuery.data ?? [];

    const workerByName = useMemo(
        () =>
            new Map(
                (overviewState.overview?.instances ?? []).map((item) => [
                    String(item.name),
                    item.worker,
                ]),
            ),
        [overviewState.overview],
    );

    const enabledByName = useMemo(() => {
        const map = new Map<string, boolean>();
        for (const item of configInstances(config.view)) {
            if (typeof item.enabled === "boolean") map.set(item.name, item.enabled);
        }
        for (const inst of instances) {
            if (!map.has(inst.name) && typeof inst.enabled === "boolean") {
                map.set(inst.name, inst.enabled);
            }
        }
        return map;
    }, [config.view, instances]);

    const isIssue = (status: string) =>
        status !== "ready" && status !== "stopped" && status !== "starting";
    const ready = instances.filter((i) => i.snapshot.status === "ready").length;
    const running = instances.filter((i) => i.snapshot.daemonState === "running").length;
    const disabledCount = instances.filter((i) => enabledByName.get(i.name) === false).length;
    const stopped = instances.length - running;
    const issues = instances.filter((i) => isIssue(i.snapshot.status)).length;

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return instances.filter((inst) => {
            const isDisabled = enabledByName.get(inst.name) === false;
            if (statusFilter === "ready" && inst.snapshot.status !== "ready") return false;
            if (statusFilter === "stopped" && inst.snapshot.daemonState === "running") return false;
            if (statusFilter === "disabled" && !isDisabled) return false;
            if (statusFilter === "issues" && !isIssue(inst.snapshot.status)) return false;
            if (q && !inst.name.toLowerCase().includes(q)) return false;
            return true;
        });
    }, [enabledByName, instances, query, statusFilter]);

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Total", value: instances.length },
                        { label: "Ready", value: ready },
                        { label: "Running", value: running },
                        { label: "Stopped", value: stopped },
                        ...(disabledCount > 0 ? [{ label: "Disabled", value: disabledCount }] : []),
                    ]}
                />
                <div className="explorer-inline-form">
                    <button
                        className="explorer-link-btn"
                        onClick={() => ctx.navigate("/instances/workspace-envs")}
                        type="button"
                    >
                        Workspace Envs →
                    </button>
                    {ctx.onConnectDevice ? (
                        <button
                            className="explorer-tonal-btn"
                            disabled={ctx.disabled}
                            onClick={ctx.onConnectDevice}
                            type="button"
                        >
                            Connect device
                        </button>
                    ) : null}
                    {ctx.onNewInstance ? (
                        <button
                            className="explorer-exec-btn"
                            disabled={ctx.disabled}
                            onClick={ctx.onNewInstance}
                            type="button"
                        >
                            New instance
                        </button>
                    ) : null}
                </div>
            </div>
            {cleanupDebts.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Pending Cleanup Debts ({cleanupDebts.length})</h3>
                    </div>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Provider / Target</th>
                                <th>State</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {cleanupDebts.map((debt, idx) => {
                                const instName = str(debt.instance, String(idx));
                                const st = str(debt.state, "pending");
                                return (
                                    <tr key={`${instName}:${idx}`}>
                                        <td className="explorer-mono">{instName}</td>
                                        <td className="explorer-mono explorer-muted">
                                            {[str(debt.provider, ""), str(debt.target, "")]
                                                .filter(Boolean)
                                                .join(" · ") || "—"}
                                        </td>
                                        <td>
                                            <StatusTag status={st} />
                                        </td>
                                        <td>
                                            {st === "orphaned" ? (
                                                <span className="explorer-muted">
                                                    Manual cleanup required
                                                </span>
                                            ) : (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={
                                                        debtAction.busyKey !== undefined ||
                                                        ctx.disabled
                                                    }
                                                    onClick={() =>
                                                        void debtAction.run(
                                                            `retry:${instName}`,
                                                            async () => {
                                                                await ctx.invoke(
                                                                    "/instances",
                                                                    "retryCleanupDebt",
                                                                    { instanceName: instName },
                                                                );
                                                                await cleanupDebtsQuery.reload();
                                                            },
                                                            `Retried cleanup for ${instName}.`,
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    {debtAction.busyKey === `retry:${instName}`
                                                        ? "Retrying…"
                                                        : "Retry Cleanup"}
                                                </button>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            ) : null}
            {debtAction.error ? (
                <div className="explorer-banner deny" role="alert">
                    {debtAction.error}
                </div>
            ) : null}
            {debtAction.notice ? (
                <div className="explorer-banner allow" role="status">
                    {debtAction.notice}
                </div>
            ) : null}
            {instances.length > 0 ? (
                <FilterBar
                    activeFilter={statusFilter}
                    ariaLabel="Filter instances"
                    filters={[
                        ["all", `All (${instances.length})`],
                        ["ready", `Ready (${ready})`],
                        ["stopped", `Stopped (${stopped})`],
                        ...(disabledCount > 0
                            ? ([["disabled", `Disabled (${disabledCount})`]] as const)
                            : []),
                        ...(issues > 0 ? ([["issues", `Issues (${issues})`]] as const) : []),
                    ]}
                    onFilterChange={(next) => setStatusFilter(next)}
                    onQueryChange={setQuery}
                    placeholder="Search instances…"
                    query={query}
                />
            ) : null}
            {actions.error ? (
                <div className="explorer-banner deny" role="alert">
                    {actions.error}
                </div>
            ) : null}
            {actions.notice ? (
                <div className="explorer-banner allow" role="status">
                    {actions.notice}
                </div>
            ) : null}
            {instances.length === 0 ? (
                <p className="explorer-empty-hint">No instances configured yet.</p>
            ) : filtered.length === 0 ? (
                <p className="explorer-empty-hint">No instances match the current filter.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Instance</th>
                            <th>Type / Link</th>
                            <th>Runtime</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {filtered.map((inst) => {
                            const isRunning = inst.snapshot.daemonState === "running";
                            const cfgEnabled = enabledByName.get(inst.name);
                            const isDisabled = cfgEnabled === false;
                            const selfManaged =
                                inst.snapshot.reverse?.managementMode === "selfManaged";
                            const worker = workerByName.get(inst.name);
                            const busy = actions.busyKey !== undefined || Boolean(ctx.disabled);
                            return (
                                <tr key={inst.name}>
                                    <td>
                                        <div className="explorer-cell-stack">
                                            <button
                                                className="explorer-link-btn explorer-mono"
                                                onClick={() =>
                                                    ctx.navigate(`/instances/${inst.name}`)
                                                }
                                                type="button"
                                            >
                                                {inst.name}
                                            </button>
                                            {isDisabled ? (
                                                <span className="explorer-tag warn">disabled</span>
                                            ) : worker ? (
                                                <span className="explorer-muted explorer-mono">
                                                    {worker.platform.os}/{worker.platform.arch} · v
                                                    {worker.version}
                                                </span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <span className="explorer-tag neutral">
                                                {inst.provider ??
                                                    (inst.snapshot.reverse ? "reverse" : "local")}
                                            </span>
                                            {inst.snapshot.reverse ? (
                                                <ReverseLinkBadge reverse={inst.snapshot.reverse} />
                                            ) : null}
                                        </div>
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <StatusTag status={inst.snapshot.status} />
                                            <span className="explorer-muted">
                                                {inst.snapshot.daemonState} ·{" "}
                                                {inst.snapshot.connectionState}
                                            </span>
                                        </div>
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            {isRunning ? (
                                                <a
                                                    className="explorer-tonal-btn sm active"
                                                    href={webRouteHref({
                                                        instance: inst.name,
                                                        page: "terminal",
                                                        tab: "instances",
                                                    })}
                                                >
                                                    Terminal
                                                </a>
                                            ) : !selfManaged ? (
                                                <button
                                                    className="explorer-tonal-btn sm active"
                                                    disabled={busy || isDisabled}
                                                    onClick={() =>
                                                        void actions.runProcess(inst.name, "start")
                                                    }
                                                    type="button"
                                                >
                                                    {actions.busyKey === `${inst.name}:start`
                                                        ? "Starting…"
                                                        : "Start"}
                                                </button>
                                            ) : null}
                                            {isRunning && !selfManaged ? (
                                                <InlineConfirmButton
                                                    busyLabel="Stopping…"
                                                    confirmLabel="Confirm Stop"
                                                    disabled={busy}
                                                    isBusy={actions.busyKey === `${inst.name}:stop`}
                                                    label="Stop"
                                                    onConfirm={() =>
                                                        void actions.runProcess(inst.name, "stop")
                                                    }
                                                />
                                            ) : null}
                                            <button
                                                className="explorer-link-btn"
                                                onClick={() =>
                                                    ctx.navigate(`/instances/${inst.name}`)
                                                }
                                                type="button"
                                            >
                                                Details →
                                            </button>
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}

export function InstanceLogsView({
    ctx,
    defaultQuery,
    path,
}: {
    ctx: ExplorerNodeContext;
    defaultQuery?: string;
    path?: string;
}) {
    const logsPath = path ?? ctx.node.path;
    const [streamFilter, setStreamFilter] = useState<"all" | "stderr" | "stdout">("all");
    const [sourceFilter, setSourceFilter] = useState("all");
    const [search, setSearch] = useState(defaultQuery ?? "");
    const [page, setPage] = useState(0);
    const [live, setLive] = useState(false);
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

    const query = useRpcQuery(async () => {
        const res = await ctx.invoke(logsPath, "read", { limit: 150 });
        if (!Array.isArray(res)) return [] as InstanceLogEntry[];
        return res.filter(
            (item): item is Record<string, JsonValue> =>
                Input.isRecord(item) &&
                typeof item.seq === "number" &&
                typeof item.message === "string",
        ) as unknown as InstanceLogEntry[];
    }, [logsPath, ctx.activeSpace.id]);

    useEffect(() => {
        if (!live) return;
        const timer = window.setInterval(() => {
            void query.reload();
        }, 3_000);
        return () => window.clearInterval(timer);
    }, [live, query.reload]);

    const entries = query.data ?? [];
    const sources = useMemo(
        () =>
            Array.from(
                new Set(
                    entries
                        .map((e) => e.source)
                        .filter((s): s is NonNullable<typeof s> => Boolean(s)),
                ),
            ).sort(),
        [entries],
    );

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return entries
            .filter((entry) => {
                if (streamFilter !== "all" && entry.stream !== streamFilter) return false;
                if (sourceFilter !== "all" && entry.source !== sourceFilter) return false;
                if (!q) return true;
                return `${entry.message} ${entry.source ?? ""} ${entry.toolName ?? ""} ${entry.ctxId ?? ""}`
                    .toLowerCase()
                    .includes(q);
            })
            .reverse();
    }, [entries, search, sourceFilter, streamFilter]);

    const toggleRow = (key: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-stream-bar">
                <div className="explorer-chips">
                    {(["all", "stdout", "stderr"] as const).map((s) => (
                        <button
                            className={`explorer-toggle-chip${streamFilter === s ? " active" : ""}`}
                            key={s}
                            onClick={() => {
                                setStreamFilter(s);
                                setPage(0);
                            }}
                            type="button"
                        >
                            {s}
                        </button>
                    ))}
                </div>
                {sources.length > 0 ? (
                    <select
                        aria-label="Filter by log source"
                        className="explorer-compact-input"
                        onChange={(e) => {
                            setSourceFilter(e.target.value);
                            setPage(0);
                        }}
                        value={sourceFilter}
                    >
                        <option value="all">All sources ({entries.length})</option>
                        {sources.map((src) => (
                            <option key={src} value={src}>
                                source: {src}
                            </option>
                        ))}
                    </select>
                ) : null}
                <input
                    aria-label="Filter instance logs"
                    className="explorer-compact-input explorer-stream-search"
                    onChange={(e) => {
                        setSearch(e.target.value);
                        setPage(0);
                    }}
                    placeholder="Filter message, tool, context…"
                    type="search"
                    value={search}
                />
                <div className="explorer-stream-actions">
                    <span className="explorer-muted">{filtered.length} entries</span>
                    <button
                        aria-pressed={live}
                        className={`explorer-toggle-chip${live ? " active" : ""}`}
                        onClick={() => setLive((v) => !v)}
                        title="Auto-refresh logs every 3 seconds"
                        type="button"
                    >
                        {live ? "Live" : "Auto-refresh"}
                    </button>
                    <button
                        className="explorer-tonal-btn"
                        disabled={query.loading}
                        onClick={() => void query.reload()}
                        type="button"
                    >
                        {query.loading ? "Loading…" : "Refresh"}
                    </button>
                </div>
            </div>
            {query.error ? (
                <div className="explorer-banner deny" role="alert">
                    {query.error}
                </div>
            ) : null}
            {query.loading && entries.length === 0 ? (
                <p className="explorer-empty-hint">Loading instance logs…</p>
            ) : (
                <PaginatedTable
                    emptyMessage="No log entries captured for this instance."
                    items={filtered}
                    onPageChange={setPage}
                    page={page}
                    pageSize={25}
                    renderTable={(rows) => (
                        <div className="explorer-stream-list">
                            {rows.map((entry) => {
                                const rowKey = `${entry.seq}:${entry.at}`;
                                const isOpen = expanded.has(rowKey);
                                const ts = formatLocalTime(entry.at, true);
                                const shortCtx =
                                    entry.ctxId && entry.ctxId.length > 16
                                        ? `${entry.ctxId.slice(0, 12)}…`
                                        : entry.ctxId;
                                return (
                                    <div
                                        className={`explorer-stream-row${entry.stream === "stderr" ? " error" : ""}`}
                                        key={rowKey}
                                    >
                                        <button
                                            aria-expanded={isOpen}
                                            className="explorer-stream-summary"
                                            onClick={() => toggleRow(rowKey)}
                                            type="button"
                                        >
                                            <span className="explorer-muted">
                                                {isOpen ? "▾" : "▸"}
                                            </span>
                                            <time
                                                className="explorer-mono explorer-muted"
                                                dateTime={ts.full}
                                                title={ts.full ?? entry.at}
                                            >
                                                {ts.short}
                                            </time>
                                            <span
                                                className={`explorer-tag ${entry.stream === "stderr" ? "deny" : "neutral"}`}
                                            >
                                                {entry.stream}
                                            </span>
                                            {entry.source ? (
                                                <span className="explorer-log-source">
                                                    {entry.source}
                                                </span>
                                            ) : null}
                                            {entry.toolName ? (
                                                <span className="explorer-tag accent explorer-mono">
                                                    {entry.toolName}
                                                </span>
                                            ) : null}
                                            <span className="explorer-mono explorer-log-msg">
                                                {entry.message}
                                            </span>
                                            {entry.truncated ? (
                                                <span className="explorer-tag warn">truncated</span>
                                            ) : null}
                                            <span className="explorer-mono explorer-muted">
                                                #{entry.seq}
                                            </span>
                                        </button>
                                        {isOpen ? (
                                            <div className="explorer-stream-detail">
                                                <div className="explorer-stream-detail-head">
                                                    <span className="explorer-mono explorer-muted">
                                                        {ts.full ?? entry.at}
                                                        {entry.ctxId ? ` · ctx=${shortCtx}` : ""}
                                                        {entry.callId
                                                            ? ` · call=${entry.callId}`
                                                            : ""}
                                                    </span>
                                                    <CopyButton
                                                        copiedLabel="Copied"
                                                        label="Copy message"
                                                        value={entry.message}
                                                    />
                                                </div>
                                                <pre className="explorer-stream-json">
                                                    {entry.message}
                                                </pre>
                                            </div>
                                        ) : null}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                />
            )}
        </div>
    );
}

interface PendingExtensionRemoval {
    extensionId: string;
    name: string;
    purge: boolean;
}

function extensionStatusPresentation(record: {
    enabled?: boolean;
    failure?: unknown;
    state?: string;
    status?: unknown;
}): {
    label: string;
    tone: "active" | "disabled" | "failed" | "ready";
} {
    const state = typeof record.state === "string" ? record.state : undefined;
    if (record.failure !== undefined || state === "failed" || record.status === "error") {
        return { label: "Failed", tone: "failed" };
    }
    if (record.enabled === false) {
        return { label: "Disabled", tone: "disabled" };
    }
    if (state === "installed") {
        return { label: "Ready (lazy)", tone: "ready" };
    }
    return { label: "Active", tone: "active" };
}

function matchesInstalledExtensionQuery(
    record: {
        failure?: { message?: string };
        id: string;
        name?: string;
        state?: string;
    },
    query: string,
): boolean {
    if (!query) return true;
    const catalog = findOfficialExtensionById(record.id);
    return [
        record.id,
        record.name ?? "",
        catalog?.name ?? "",
        catalog?.description ?? "",
        record.state ?? "",
        record.failure?.message ?? "",
    ]
        .join(" ")
        .toLowerCase()
        .includes(query);
}

function matchesOfficialCatalogQuery(entry: OfficialExtensionCatalogEntry, query: string): boolean {
    if (!query) return true;
    return [entry.id, entry.name, entry.category, entry.description]
        .join(" ")
        .toLowerCase()
        .includes(query);
}

export function ExtensionsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const extDomain = useDomainSnapshot(domains.extension);
    const isRootSpace = ctx.activeSpace.kind === "root";
    const useDomain = isRootSpace;
    const rpcQuery = useRpcQuery(
        async () => {
            const res = await ctx.invoke("/extensions", "list", {});
            const arr = Array.isArray(res)
                ? res
                : Input.isRecord(res) && Array.isArray(res.extensions)
                  ? res.extensions
                  : [];
            return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
        },
        [ctx.activeSpace.id],
        !useDomain,
    );
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<"all" | "disabled" | "enabled" | "failed">("all");
    const [busyId, setBusyId] = useState<string>();
    const [refreshing, setRefreshing] = useState(false);
    const [feedback, setFeedback] = useState<{ kind: "error" | "notice"; text: string }>();
    const [pendingRemoval, setPendingRemoval] = useState<PendingExtensionRemoval>();
    const [showBuiltin, setShowBuiltin] = useState(false);

    const items: readonly (ExtensionPublicRuntimeRecord | Record<string, JsonValue>)[] = useDomain
        ? extDomain.extensions
        : (rpcQuery.data ?? []);

    const readStatus = (ext: ExtensionPublicRuntimeRecord | Record<string, JsonValue>) =>
        "status" in ext ? ext.status : undefined;
    const readFailure = (ext: ExtensionPublicRuntimeRecord | Record<string, JsonValue>) =>
        Input.isRecord(ext.failure) && typeof ext.failure.message === "string"
            ? { message: ext.failure.message }
            : undefined;
    const isFailed = (ext: ExtensionPublicRuntimeRecord | Record<string, JsonValue>) =>
        ext.state === "failed" || ext.failure !== undefined || readStatus(ext) === "error";

    const enabledCount = items.filter((e) => e.enabled !== false).length;
    const disabledCount = items.length - enabledCount;
    const failedExtensions = items.filter(isFailed);
    const failedCount = failedExtensions.length;
    const normalizedQuery = query.trim().toLowerCase();

    const installedIds = useMemo(() => new Set(items.map((e) => str(e.id, ""))), [items]);

    const filtered = useMemo(() => {
        return items.filter((ext) => {
            const id = str(ext.id, "");
            const enabled = ext.enabled !== false;
            const failed = isFailed(ext);
            if (filter === "enabled" && !enabled) return false;
            if (filter === "disabled" && enabled) return false;
            if (filter === "failed" && !failed) return false;
            return matchesInstalledExtensionQuery(
                {
                    failure: readFailure(ext),
                    id,
                    name: typeof ext.name === "string" ? ext.name : undefined,
                    state: typeof ext.state === "string" ? ext.state : undefined,
                },
                normalizedQuery,
            );
        });
    }, [filter, items, normalizedQuery]);

    const optionalItems = useMemo(
        () =>
            filtered
                .filter((e) => !isBuiltinExtensionId(str(e.id, "")))
                .sort((left, right) => str(left.id, "").localeCompare(str(right.id, ""))),
        [filtered],
    );
    const builtinItems = useMemo(
        () =>
            filtered
                .filter((e) => isBuiltinExtensionId(str(e.id, "")))
                .sort((left, right) => str(left.id, "").localeCompare(str(right.id, ""))),
        [filtered],
    );
    const availableOfficial = useMemo(
        () =>
            isRootSpace && (filter === "all" || filter === "enabled")
                ? OFFICIAL_EXTENSION_CATALOG.filter((entry) => !installedIds.has(entry.id)).filter(
                      (entry) => matchesOfficialCatalogQuery(entry, normalizedQuery),
                  )
                : [],
        [filter, installedIds, isRootSpace, normalizedQuery],
    );
    const hasBuiltinFailure = builtinItems.some(isFailed);
    const builtinExpanded = showBuiltin || normalizedQuery.length > 0 || hasBuiltinFailure;

    async function handleRefresh(): Promise<void> {
        if (ctx.disabled || refreshing) return;
        setRefreshing(true);
        setFeedback(undefined);
        try {
            if (useDomain) {
                await domains.extension.refreshCatalogs();
            } else {
                await rpcQuery.reload();
            }
            await ctx.refresh();
        } catch (error) {
            setFeedback({ kind: "error", text: Errors.message(error) });
        } finally {
            setRefreshing(false);
        }
    }

    async function runMutation<T>(
        key: string,
        actionFn: () => Promise<T>,
        formatResult: string | ((result: T) => { kind: "error" | "notice"; text: string }),
    ): Promise<void> {
        if (ctx.disabled || busyId !== undefined) return;
        setBusyId(key);
        setFeedback(undefined);
        try {
            const result = await actionFn();
            const message =
                typeof formatResult === "string"
                    ? { kind: "notice" as const, text: formatResult }
                    : formatResult(result);
            setFeedback(message);
            setPendingRemoval(undefined);
            await ctx.refresh();
            if (!useDomain) await rpcQuery.reload();
        } catch (error) {
            setFeedback({ kind: "error", text: Errors.message(error) });
        } finally {
            setBusyId(undefined);
        }
    }

    const openExtensionPage = (pageId: string) => {
        if (ctx.navigateRoute) {
            ctx.navigateRoute({ id: pageId, page: "extension" });
        } else {
            window.location.hash = webRouteHref({ id: pageId, page: "extension" });
        }
    };

    const renderExtTable = (
        records: readonly (ExtensionPublicRuntimeRecord | Record<string, JsonValue>)[],
        builtin: boolean,
    ) => (
        <table className="explorer-table explorer-ext-table">
            <thead>
                <tr>
                    <th>Extension</th>
                    <th>Status</th>
                    <th>Version</th>
                    <th className="explorer-ext-actions-col">Actions</th>
                </tr>
            </thead>
            <tbody>
                {records.map((ext) => {
                    const id = str(ext.id, "");
                    const catalog = findOfficialExtensionById(id);
                    const name = typeof ext.name === "string" ? ext.name : (catalog?.name ?? id);
                    const enabled = ext.enabled !== false;
                    const failure = readFailure(ext);
                    const status = extensionStatusPresentation({
                        enabled,
                        failure,
                        state: typeof ext.state === "string" ? ext.state : undefined,
                        status: readStatus(ext),
                    });
                    const version = typeof ext.version === "string" ? ext.version : undefined;
                    const selectedGeneration =
                        typeof ext.selectedGeneration === "string"
                            ? ext.selectedGeneration
                            : undefined;
                    const webPages = extDomain.webPages.filter((page) => page.extensionId === id);
                    const webApps = extDomain.webApplications.filter(
                        (app) => app.extensionId === id,
                    );
                    const extRec = ext as Record<string, unknown>;
                    const extSecretSlots = Array.isArray(extRec.secretSlots)
                        ? extRec.secretSlots.filter((s): s is Record<string, JsonValue> =>
                              Input.isRecord(s),
                          )
                        : [];
                    const missingRequiredSecrets = extSecretSlots.filter(
                        (s) => s.configured !== true && s.optional !== true,
                    ).length;
                    const extHasConfig = extRec.hasConfig === true || extSecretSlots.length > 0;
                    const isBusy = busyId !== undefined;

                    return (
                        <tr
                            data-extension-id={id}
                            data-extension-kind={builtin ? "builtin" : "optional"}
                            key={id}
                        >
                            <td className="explorer-ext-name-cell">
                                <div className="explorer-ext-title-row">
                                    <button
                                        className="explorer-link-btn explorer-ext-name"
                                        onClick={() => ctx.navigate(`/extensions/${id}`)}
                                        type="button"
                                    >
                                        {name}
                                    </button>
                                    {name !== id ? (
                                        <code className="explorer-ext-id">{id}</code>
                                    ) : null}
                                    {selectedGeneration === undefined ? null : (
                                        <span className="explorer-ext-gen explorer-mono">
                                            {selectedGeneration.slice(0, 12)}
                                        </span>
                                    )}
                                </div>
                                {catalog?.description === undefined ? null : (
                                    <p className="explorer-ext-sub">{catalog.description}</p>
                                )}
                                {catalog?.runtime.kind === "on-demand" ? (
                                    <p className="explorer-ext-sub">
                                        Runtime: <code>{catalog.runtime.prepareCommand}</code>{" "}
                                        <CopyButton
                                            className="explorer-meta-copy"
                                            copiedLabel="Copied"
                                            label="Copy"
                                            value={catalog.runtime.prepareCommand}
                                        />
                                    </p>
                                ) : null}
                                {missingRequiredSecrets > 0 ? (
                                    <p className="explorer-ext-sub">
                                        <StatusTag
                                            label={`${missingRequiredSecrets} required secret${missingRequiredSecrets === 1 ? "" : "s"} missing`}
                                            status="pending"
                                        />
                                    </p>
                                ) : null}
                                {failure === undefined ? null : (
                                    <p className="explorer-ext-error" role="alert">
                                        {failure.message}
                                    </p>
                                )}
                            </td>
                            <td>
                                <span className={`extension-pill ${status.tone}`}>
                                    {status.label}
                                </span>
                            </td>
                            <td className="explorer-mono explorer-muted">
                                {version ? `v${version}` : "—"}
                            </td>
                            <td className="explorer-ext-actions-col">
                                <div className="explorer-ext-actions">
                                    {extHasConfig ? (
                                        <button
                                            className="explorer-tonal-btn sm"
                                            disabled={ctx.disabled}
                                            onClick={() => ctx.navigate(`/extensions/${id}`)}
                                            type="button"
                                        >
                                            Configure
                                        </button>
                                    ) : null}
                                    {webPages.map((page) => (
                                        <button
                                            className="explorer-tonal-btn sm"
                                            disabled={ctx.disabled}
                                            key={`page:${page.id}`}
                                            onClick={() => openExtensionPage(page.id)}
                                            type="button"
                                        >
                                            Open {page.title}
                                        </button>
                                    ))}
                                    {webApps.map((app) => (
                                        <a
                                            className="explorer-tonal-btn sm"
                                            href={extensionApplicationHref(app.id)}
                                            key={`app:${app.id}`}
                                            rel="noreferrer"
                                            target="_blank"
                                        >
                                            Open {app.title} Web UI
                                        </a>
                                    ))}

                                    {enabled ? (
                                        <>
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={ctx.disabled || isBusy}
                                                onClick={() =>
                                                    void runMutation(
                                                        `reload:${id}`,
                                                        async () => {
                                                            if (useDomain) {
                                                                await domains.extension.reload(id);
                                                            } else {
                                                                await ctx.invoke(
                                                                    "/extensions",
                                                                    "reload",
                                                                    {
                                                                        extensionId: id,
                                                                    },
                                                                );
                                                            }
                                                        },
                                                        `Reloaded extension "${id}".`,
                                                    )
                                                }
                                                type="button"
                                            >
                                                {busyId === `reload:${id}`
                                                    ? "Reloading…"
                                                    : "Reload"}
                                            </button>
                                            {id === "comment" ? null : (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={ctx.disabled || isBusy}
                                                    onClick={() =>
                                                        void runMutation(
                                                            `disable:${id}`,
                                                            async () => {
                                                                if (useDomain) {
                                                                    await domains.extension.disable(
                                                                        id,
                                                                    );
                                                                } else {
                                                                    await ctx.invoke(
                                                                        "/extensions",
                                                                        "disable",
                                                                        {
                                                                            extensionId: id,
                                                                        },
                                                                    );
                                                                }
                                                            },
                                                            `Disabled extension "${id}".`,
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    {busyId === `disable:${id}`
                                                        ? "Disabling…"
                                                        : "Disable"}
                                                </button>
                                            )}
                                        </>
                                    ) : (
                                        <button
                                            className="explorer-exec-btn sm"
                                            disabled={ctx.disabled || isBusy}
                                            onClick={() =>
                                                void runMutation(
                                                    `enable:${id}`,
                                                    async () => {
                                                        if (useDomain) {
                                                            await domains.extension.enable(id);
                                                        } else {
                                                            await ctx.invoke(
                                                                "/extensions",
                                                                "enable",
                                                                {
                                                                    extensionId: id,
                                                                },
                                                            );
                                                        }
                                                    },
                                                    `Enabled extension "${id}".`,
                                                )
                                            }
                                            type="button"
                                        >
                                            {busyId === `enable:${id}` ? "Enabling…" : "Enable"}
                                        </button>
                                    )}

                                    {builtin ? null : (
                                        <>
                                            <button
                                                className="explorer-tonal-btn sm danger"
                                                disabled={ctx.disabled || isBusy}
                                                onClick={() =>
                                                    setPendingRemoval({
                                                        extensionId: id,
                                                        name,
                                                        purge: false,
                                                    })
                                                }
                                                type="button"
                                            >
                                                Remove
                                            </button>
                                            <button
                                                className="explorer-tonal-btn sm danger"
                                                disabled={ctx.disabled || isBusy}
                                                onClick={() =>
                                                    setPendingRemoval({
                                                        extensionId: id,
                                                        name,
                                                        purge: true,
                                                    })
                                                }
                                                type="button"
                                            >
                                                Purge
                                            </button>
                                        </>
                                    )}
                                </div>
                            </td>
                        </tr>
                    );
                })}
            </tbody>
        </table>
    );

    return (
        <div className="explorer-overview-stack extensions-manager">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Installed", value: items.length },
                        { label: "Enabled", value: enabledCount },
                        { label: "Available", value: availableOfficial.length },
                        { label: "Failed", value: failedCount },
                    ]}
                />
                <button
                    className="explorer-tonal-btn"
                    disabled={ctx.disabled || refreshing || busyId !== undefined}
                    onClick={() => void handleRefresh()}
                    type="button"
                >
                    {refreshing ? "Refreshing…" : "Refresh"}
                </button>
            </div>

            <FilterBar
                activeFilter={filter}
                ariaLabel="Filter extensions"
                filters={[
                    ["all", `All (${items.length})`],
                    ["enabled", `Enabled (${enabledCount})`],
                    ...(disabledCount > 0
                        ? ([["disabled", `Disabled (${disabledCount})`]] as const)
                        : []),
                    ...(failedCount > 0 ? ([["failed", `Failed (${failedCount})`]] as const) : []),
                ]}
                onFilterChange={(next) => setFilter(next)}
                onQueryChange={setQuery}
                placeholder="Filter extensions…"
                query={query}
            />

            {feedback === undefined ? null : (
                <div
                    className={`explorer-banner ${feedback.kind === "error" ? "deny" : "allow"}`}
                    role={feedback.kind === "error" ? "alert" : "status"}
                >
                    {feedback.text}
                </div>
            )}
            {extDomain.extensionsFailure === undefined ? null : (
                <div className="explorer-banner deny" role="alert">
                    {extDomain.extensionsFailure.message}
                </div>
            )}
            {rpcQuery.error ? (
                <div className="explorer-banner deny" role="alert">
                    {rpcQuery.error}
                </div>
            ) : null}

            {failedExtensions.length === 0 ? null : (
                <div className="extensions-banner-failed" role="alert">
                    <strong>
                        {failedExtensions.length}{" "}
                        {failedExtensions.length === 1
                            ? "extension needs attention"
                            : "extensions need attention"}
                    </strong>
                    <ul>
                        {failedExtensions.map((record) => {
                            const id = str(record.id, "");
                            const failure = readFailure(record);
                            return (
                                <li key={id}>
                                    <span>
                                        <code>{id}</code>: {failure?.message ?? "Runtime faulted."}
                                    </span>
                                    <button
                                        className="explorer-tonal-btn sm"
                                        disabled={ctx.disabled || busyId !== undefined}
                                        onClick={() =>
                                            void runMutation(
                                                `reload:${id}`,
                                                async () => {
                                                    if (useDomain) {
                                                        await domains.extension.reload(id);
                                                    } else {
                                                        await ctx.invoke("/extensions", "reload", {
                                                            extensionId: id,
                                                        });
                                                    }
                                                },
                                                `Reloaded extension "${id}".`,
                                            )
                                        }
                                        type="button"
                                    >
                                        {busyId === `reload:${id}` ? "Reloading…" : "Reload"}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}

            {!useDomain && rpcQuery.loading && items.length === 0 ? (
                <p className="explorer-empty-hint">Loading extensions…</p>
            ) : (
                <>
                    <section className="explorer-flat-section">
                        <h3 className="explorer-section-heading">
                            Installed Extensions ({optionalItems.length})
                        </h3>
                        {optionalItems.length === 0 ? (
                            <p className="explorer-empty-hint">
                                {normalizedQuery.length > 0
                                    ? "No installed extensions match this filter."
                                    : "No optional extensions installed yet. Install one from Official Extensions below."}
                            </p>
                        ) : (
                            renderExtTable(optionalItems, false)
                        )}
                    </section>

                    {isRootSpace ? (
                        <section className="explorer-flat-section">
                            <h3 className="explorer-section-heading">
                                Official Extensions ({availableOfficial.length})
                            </h3>
                            {availableOfficial.length === 0 ? (
                                <p className="explorer-empty-hint">
                                    {normalizedQuery.length > 0
                                        ? "No available official extensions match this filter."
                                        : "All official extensions are already installed."}
                                </p>
                            ) : (
                                <table className="explorer-table explorer-ext-table">
                                    <thead>
                                        <tr>
                                            <th>Extension</th>
                                            <th>Category</th>
                                            <th>Surfaces</th>
                                            <th>Runtime</th>
                                            <th className="explorer-ext-actions-col">Action</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {availableOfficial.map((entry) => (
                                            <tr data-extension-catalog={entry.id} key={entry.id}>
                                                <td className="explorer-ext-name-cell">
                                                    <div className="explorer-ext-title-row">
                                                        <strong className="explorer-ext-name">
                                                            {entry.name}
                                                        </strong>
                                                        <code className="explorer-ext-id">
                                                            {entry.id}
                                                        </code>
                                                    </div>
                                                    <p className="explorer-ext-sub">
                                                        {entry.description}
                                                    </p>
                                                    {entry.runtime.kind === "on-demand" ? (
                                                        <p className="explorer-ext-sub">
                                                            After install, run{" "}
                                                            <code>
                                                                {entry.runtime.prepareCommand}
                                                            </code>{" "}
                                                            <CopyButton
                                                                className="explorer-meta-copy"
                                                                copiedLabel="Copied"
                                                                label="Copy"
                                                                value={entry.runtime.prepareCommand}
                                                            />{" "}
                                                            to pull Chromium on demand.
                                                        </p>
                                                    ) : null}
                                                </td>
                                                <td className="explorer-muted">{entry.category}</td>
                                                <td className="explorer-mono explorer-muted">
                                                    {entry.surfaces.join(", ")}
                                                </td>
                                                <td className="explorer-muted">
                                                    {entry.runtime.kind === "release-tarball"
                                                        ? "auto (release tarball)"
                                                        : entry.runtime.kind === "on-demand"
                                                          ? "on-demand"
                                                          : "none"}
                                                </td>
                                                <td className="explorer-ext-actions-col">
                                                    <div className="explorer-ext-actions">
                                                        <button
                                                            className="explorer-exec-btn sm"
                                                            disabled={
                                                                ctx.disabled || busyId !== undefined
                                                            }
                                                            onClick={() =>
                                                                void runMutation(
                                                                    `install:${entry.id}`,
                                                                    () =>
                                                                        domains.extension.installFromCatalog(
                                                                            entry.id as OfficialExtensionId,
                                                                        ),
                                                                    (result) => {
                                                                        const runtime =
                                                                            result.runtimeInstall;
                                                                        if (
                                                                            runtime?.status ===
                                                                            "skipped"
                                                                        ) {
                                                                            return {
                                                                                kind: "error",
                                                                                text: `Installed "${entry.id}", but runtime install was skipped (${runtime.reason ?? "unknown error"}). ${runtime.hint ?? ""}`.trim(),
                                                                            };
                                                                        }
                                                                        if (
                                                                            runtime?.status ===
                                                                            "on-demand"
                                                                        ) {
                                                                            return {
                                                                                kind: "notice",
                                                                                text: `Installed official extension "${entry.id}". ${runtime.hint ?? ""}`.trim(),
                                                                            };
                                                                        }
                                                                        if (
                                                                            runtime?.status ===
                                                                            "installed"
                                                                        ) {
                                                                            return {
                                                                                kind: "notice",
                                                                                text: `Installed official extension "${entry.id}" and its runtime.`,
                                                                            };
                                                                        }
                                                                        return {
                                                                            kind: "notice",
                                                                            text: `Installed official extension "${entry.id}".`,
                                                                        };
                                                                    },
                                                                )
                                                            }
                                                            type="button"
                                                        >
                                                            {busyId === `install:${entry.id}`
                                                                ? "Installing…"
                                                                : "Install"}
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </section>
                    ) : null}

                    <section className="explorer-flat-section">
                        <div className="explorer-section-bar">
                            <h3 className="explorer-section-heading">
                                Built-in Extensions ({builtinItems.length})
                            </h3>
                            <button
                                aria-expanded={builtinExpanded}
                                className="explorer-tonal-btn sm"
                                onClick={() => setShowBuiltin((value) => !value)}
                                type="button"
                            >
                                {builtinExpanded ? "Hide built-ins" : "Show built-ins"}
                            </button>
                        </div>
                        {!builtinExpanded ? null : builtinItems.length === 0 ? (
                            <p className="explorer-empty-hint">No built-in extensions match.</p>
                        ) : (
                            renderExtTable(builtinItems, true)
                        )}
                    </section>
                </>
            )}

            {pendingRemoval === undefined ? null : (
                <ConfirmationDialog
                    actionLabel={pendingRemoval.purge ? "Remove & Purge" : "Remove"}
                    busy={busyId === `remove:${pendingRemoval.extensionId}`}
                    busyLabel={pendingRemoval.purge ? "Purging…" : "Removing…"}
                    description={
                        pendingRemoval.purge
                            ? `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId}) and permanently delete its databases, cached runtimes, and extension:${pendingRemoval.extensionId} secrets?`
                            : `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId})? Stored extension data and secrets will be preserved.`
                    }
                    onCancel={() => setPendingRemoval(undefined)}
                    onConfirm={() => {
                        const target = pendingRemoval;
                        void runMutation(
                            `remove:${target.extensionId}`,
                            async () => {
                                if (useDomain) {
                                    await domains.extension.remove(
                                        target.extensionId,
                                        target.purge,
                                    );
                                } else {
                                    await ctx.invoke("/extensions", "remove", {
                                        extensionId: target.extensionId,
                                        ...(target.purge ? { purge: true } : {}),
                                    });
                                }
                            },
                            target.purge
                                ? `Removed "${target.extensionId}" and purged stored data.`
                                : `Removed "${target.extensionId}".`,
                        );
                    }}
                    variant="destructive"
                />
            )}
        </div>
    );
}

const EXT_FIELD_LABELS: Readonly<Record<string, string>> = {
    activeGeneration: "Active Generation",
    failure: "Failure",
    lastKnownGoodGeneration: "Last Known Good",
    name: "Display Name",
    retired: "Retired Generations",
    selectedGeneration: "Selected Generation",
};

function compactHash(value: string): string {
    return value.length > 30 ? `${value.slice(0, 16)}…${value.slice(-8)}` : value;
}

const ACCESS_EXTENSION_PATH = "/extensions/access";

interface AccessEndpointRow {
    readonly arguments?: readonly string[];
    readonly binary?: string;
    readonly enabled: boolean;
    readonly error?: string;
    readonly hasToken?: boolean;
    readonly host?: string;
    readonly id: string;
    readonly identityFile?: string;
    readonly options?: readonly string[];
    readonly origin?: string;
    readonly port?: number;
    readonly provider: string;
    readonly publicUrl?: string;
    readonly remoteBindHost?: string;
    readonly remotePort?: number;
    readonly serverHost?: string;
    readonly serverPort?: number;
    readonly state: string;
    readonly target: string;
    readonly tokenSecret?: string;
    readonly user?: string;
}

function parseAccessEndpoints(raw: JsonValue | undefined): AccessEndpointRow[] {
    if (!Array.isArray(raw)) return [];
    const rows: AccessEndpointRow[] = [];
    for (const item of raw) {
        if (!Input.isRecord(item) || typeof item.id !== "string") continue;
        rows.push({
            arguments: Array.isArray(item.arguments)
                ? item.arguments.filter((x): x is string => typeof x === "string")
                : undefined,
            binary:
                typeof item.binary === "string" && item.binary.length > 0 ? item.binary : undefined,
            enabled: item.enabled !== false,
            error: typeof item.error === "string" && item.error.length > 0 ? item.error : undefined,
            hasToken: item.hasToken === true,
            host: typeof item.host === "string" && item.host.length > 0 ? item.host : undefined,
            id: item.id,
            identityFile:
                typeof item.identityFile === "string" && item.identityFile.length > 0
                    ? item.identityFile
                    : undefined,
            options: Array.isArray(item.options)
                ? item.options.filter((x): x is string => typeof x === "string")
                : undefined,
            origin:
                typeof item.origin === "string" && item.origin.length > 0 ? item.origin : undefined,
            port: typeof item.port === "number" ? item.port : undefined,
            provider: str(item.provider, "unknown"),
            publicUrl:
                typeof item.publicUrl === "string" && item.publicUrl.length > 0
                    ? item.publicUrl
                    : undefined,
            remoteBindHost:
                typeof item.remoteBindHost === "string" && item.remoteBindHost.length > 0
                    ? item.remoteBindHost
                    : undefined,
            remotePort: typeof item.remotePort === "number" ? item.remotePort : undefined,
            serverHost:
                typeof item.serverHost === "string" && item.serverHost.length > 0
                    ? item.serverHost
                    : undefined,
            serverPort: typeof item.serverPort === "number" ? item.serverPort : undefined,
            state: str(item.state, item.enabled === false ? "disabled" : "waiting"),
            target: str(item.target, "mcp"),
            tokenSecret:
                typeof item.tokenSecret === "string" && item.tokenSecret.length > 0
                    ? item.tokenSecret
                    : undefined,
            user: typeof item.user === "string" && item.user.length > 0 ? item.user : undefined,
        });
    }
    return rows;
}

export function AccessEndpointsView({
    ctx,
    embedded = false,
}: {
    ctx: ExplorerNodeContext;
    embedded?: boolean;
}) {
    const query = useRpcQuery(
        () => ctx.invoke(ACCESS_EXTENSION_PATH, "list"),
        [ctx.activeSpace.id],
    );
    const action = useAsyncAction();
    const [search, setSearch] = useState("");
    const [stateFilter, setStateFilter] = useState("all");
    const [showAdd, setShowAdd] = useState(false);

    // Add / upsert endpoint form state
    const [endpointId, setEndpointId] = useState("");
    const [provider, setProvider] = useState<"cloudflared" | "frp" | "ssh">("cloudflared");
    const [target, setTarget] = useState<"mcp" | "web">("mcp");
    const [enabled, setEnabled] = useState(true);
    const [token, setToken] = useState("");
    const [tokenSecret, setTokenSecret] = useState("");
    const [editingHasToken, setEditingHasToken] = useState(false);
    const [publicUrl, setPublicUrl] = useState("");
    const [host, setHost] = useState("");
    const [user, setUser] = useState("");
    const [sshPort, setSshPort] = useState("22");
    const [remoteBindHost, setRemoteBindHost] = useState("127.0.0.1");
    const [serverHost, setServerHost] = useState("");
    const [serverPort, setServerPort] = useState("7000");
    const [remotePort, setRemotePort] = useState("");
    const [binary, setBinary] = useState("");
    const [extraArgs, setExtraArgs] = useState("");
    const [identityFile, setIdentityFile] = useState("");
    const [sshOptions, setSshOptions] = useState("");

    const resetForm = () => {
        setEndpointId("");
        setProvider("cloudflared");
        setTarget("mcp");
        setEnabled(true);
        setToken("");
        setTokenSecret("");
        setEditingHasToken(false);
        setPublicUrl("");
        setHost("");
        setUser("");
        setSshPort("22");
        setRemoteBindHost("127.0.0.1");
        setServerHost("");
        setServerPort("7000");
        setRemotePort("");
        setBinary("");
        setExtraArgs("");
        setIdentityFile("");
        setSshOptions("");
    };

    const handleProviderChange = (next: "cloudflared" | "frp" | "ssh") => {
        setProvider(next);
        setToken("");
        setTokenSecret("");
        setEditingHasToken(false);
        setHost("");
        setUser("");
        setSshPort("22");
        setRemoteBindHost("127.0.0.1");
        setServerHost("");
        setServerPort("7000");
        setRemotePort("");
        setExtraArgs("");
        setIdentityFile("");
        setSshOptions("");
    };

    const rows = useMemo(() => parseAccessEndpoints(query.data), [query.data]);
    const runningCount = rows.filter((r) => r.state === "running").length;
    const errorCount = rows.filter((r) => r.state === "error").length;
    const disabledCount = rows.filter((r) => !r.enabled || r.state === "disabled").length;

    const filtered = useMemo(() => {
        const needle = search.trim().toLowerCase();
        return rows.filter((r) => {
            if (stateFilter === "running" && r.state !== "running") return false;
            if (stateFilter === "error" && r.state !== "error") return false;
            if (stateFilter === "disabled" && r.enabled && r.state !== "disabled") return false;
            if (!needle) return true;
            return (
                r.id.toLowerCase().includes(needle) ||
                r.provider.toLowerCase().includes(needle) ||
                r.target.toLowerCase().includes(needle) ||
                r.state.toLowerCase().includes(needle) ||
                (r.origin ?? "").toLowerCase().includes(needle) ||
                (r.publicUrl ?? "").toLowerCase().includes(needle) ||
                (r.error ?? "").toLowerCase().includes(needle)
            );
        });
    }, [rows, search, stateFilter]);

    const configPath =
        ctx.root && findExplorerNode(ctx.root, "/config/extensions/access")
            ? "/config/extensions/access"
            : "/config/extensions";

    const runEndpointOp = (
        key: string,
        method: "disable" | "enable" | "reload" | "remove",
        payload: JsonValue | undefined,
        notice: string,
    ) =>
        action.run(
            key,
            async () => {
                await ctx.invoke(ACCESS_EXTENSION_PATH, method, payload);
                await query.reload();
                await ctx.refresh();
            },
            notice,
        );

    const handleUpsert = () => {
        const id = endpointId.trim();
        if (!id) return;
        const trimmedPublicUrl = publicUrl.trim();
        const parsedArgs = extraArgs
            .split(/\s+/u)
            .map((s) => s.trim())
            .filter(Boolean);
        const parsedOpts = sshOptions
            .split(/\r?\n/u)
            .map((s) => s.trim())
            .filter(Boolean);
        const commonOptional: Record<string, JsonValue> = {
            ...(binary.trim() ? { binary: binary.trim() } : {}),
            ...(provider !== "ssh" && parsedArgs.length > 0 ? { arguments: parsedArgs } : {}),
        };
        const trimmedToken = token.trim();
        const trimmedTokenSecret = tokenSecret.trim();
        let payload: Record<string, JsonValue>;
        if (provider === "cloudflared") {
            payload = {
                ...commonOptional,
                enabled,
                id,
                provider: "cloudflared",
                target,
                ...(trimmedToken
                    ? { token: trimmedToken }
                    : trimmedTokenSecret
                      ? { tokenSecret: trimmedTokenSecret }
                      : {}),
                ...(trimmedPublicUrl ? { publicUrl: trimmedPublicUrl } : {}),
            };
        } else if (provider === "ssh") {
            const parsedPort = Number(sshPort);
            const parsedRemotePort = Number(remotePort);
            payload = {
                ...commonOptional,
                enabled,
                host: host.trim(),
                id,
                ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}),
                ...(parsedOpts.length > 0 ? { options: parsedOpts } : {}),
                ...(Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
                    ? { port: parsedPort }
                    : {}),
                provider: "ssh",
                ...(trimmedPublicUrl ? { publicUrl: trimmedPublicUrl } : {}),
                ...(remoteBindHost.trim() ? { remoteBindHost: remoteBindHost.trim() } : {}),
                remotePort: parsedRemotePort,
                target,
                ...(user.trim() ? { user: user.trim() } : {}),
            };
        } else {
            payload = {
                ...commonOptional,
                enabled,
                id,
                provider: "frp",
                ...(trimmedPublicUrl ? { publicUrl: trimmedPublicUrl } : {}),
                remotePort: Number(remotePort),
                serverHost: serverHost.trim(),
                serverPort: Number(serverPort),
                target,
                ...(trimmedToken
                    ? { token: trimmedToken }
                    : trimmedTokenSecret
                      ? { tokenSecret: trimmedTokenSecret }
                      : {}),
            };
        }
        void action.run(
            "upsert",
            async () => {
                await ctx.invoke(ACCESS_EXTENSION_PATH, "set", payload);
                resetForm();
                setShowAdd(false);
                await query.reload();
                await ctx.refresh();
            },
            `Saved access endpoint "${id}".`,
        );
    };

    const startEditRow = (row: (typeof rows)[number]) => {
        resetForm();
        setEndpointId(row.id);
        if (row.provider === "cloudflared" || row.provider === "ssh" || row.provider === "frp") {
            setProvider(row.provider);
        }
        if (row.target === "mcp" || row.target === "web") {
            setTarget(row.target);
        }
        setEnabled(row.enabled);
        setPublicUrl(row.publicUrl ?? "");
        setHost(row.host ?? "");
        setUser(row.user ?? "");
        setSshPort(row.port !== undefined ? String(row.port) : "22");
        setRemoteBindHost(row.remoteBindHost ?? "127.0.0.1");
        setRemotePort(row.remotePort !== undefined ? String(row.remotePort) : "");
        setServerHost(row.serverHost ?? "");
        setServerPort(row.serverPort !== undefined ? String(row.serverPort) : "7000");
        setBinary(row.binary ?? "");
        setExtraArgs(row.arguments?.join(" ") ?? "");
        setIdentityFile(row.identityFile ?? "");
        setSshOptions(row.options?.join("\n") ?? "");
        setToken("");
        setTokenSecret(row.tokenSecret ?? "");
        setEditingHasToken(row.hasToken === true);
        setShowAdd(true);
    };

    const canSubmitAdd =
        endpointId.trim().length > 0 &&
        (provider === "cloudflared"
            ? token.trim().length > 0 || tokenSecret.trim().length > 0 || editingHasToken
            : provider === "ssh"
              ? host.trim().length > 0 && Number(remotePort) >= 1 && Number(remotePort) <= 65535
              : serverHost.trim().length > 0 &&
                Number(serverPort) >= 1 &&
                Number(serverPort) <= 65535 &&
                Number(remotePort) >= 1 &&
                Number(remotePort) <= 65535);

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Endpoints", value: rows.length },
                        { label: "Running", value: runningCount },
                        { label: "Errors", value: errorCount },
                        { label: "Disabled", value: disabledCount },
                    ]}
                />
                <div className="explorer-inline-form">
                    <button
                        className={`explorer-tonal-btn sm${showAdd ? " active" : ""}`}
                        disabled={ctx.disabled || action.busyKey !== undefined}
                        onClick={() => {
                            if (showAdd) {
                                resetForm();
                                setShowAdd(false);
                            } else {
                                resetForm();
                                setShowAdd(true);
                            }
                        }}
                        type="button"
                    >
                        {showAdd ? "Close Form" : "+ Add Endpoint"}
                    </button>
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={ctx.disabled || action.busyKey !== undefined}
                        onClick={() =>
                            void runEndpointOp(
                                "reload",
                                "reload",
                                undefined,
                                "Reloaded access endpoints.",
                            )
                        }
                        type="button"
                    >
                        {action.busyKey === "reload" ? "Reloading…" : "Reload"}
                    </button>
                    <button
                        className="explorer-tonal-btn sm"
                        disabled={query.loading || action.busyKey !== undefined}
                        onClick={() => void query.reload()}
                        type="button"
                    >
                        {query.loading ? "Refreshing…" : "Refresh"}
                    </button>
                    {!embedded ? (
                        <button
                            className="explorer-link-btn"
                            onClick={() => ctx.navigate(configPath)}
                            type="button"
                        >
                            Edit Config →
                        </button>
                    ) : null}
                </div>
            </div>

            {action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            {query.error ? (
                <div className="explorer-banner deny" role="alert">
                    {query.error}
                </div>
            ) : null}

            {showAdd ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Configure Remote Access Endpoint</h3>
                    </div>
                    <div className="explorer-access-upsert-grid">
                        <label className="explorer-config-field">
                            <span>Endpoint ID</span>
                            <input
                                onChange={(e) => setEndpointId(e.target.value)}
                                placeholder="cloudflare-mcp"
                                type="text"
                                value={endpointId}
                            />
                        </label>
                        <label className="explorer-config-field">
                            <span>Provider</span>
                            <select
                                onChange={(e) =>
                                    handleProviderChange(
                                        e.target.value as "cloudflared" | "frp" | "ssh",
                                    )
                                }
                                value={provider}
                            >
                                <option value="cloudflared">cloudflared</option>
                                <option value="ssh">ssh</option>
                                <option value="frp">frp</option>
                            </select>
                        </label>
                        <label className="explorer-config-field">
                            <span>Target</span>
                            <select
                                onChange={(e) => setTarget(e.target.value as "mcp" | "web")}
                                value={target}
                            >
                                <option value="mcp">mcp</option>
                                <option value="web">web</option>
                            </select>
                        </label>

                        {provider === "cloudflared" ? (
                            <>
                                <label className="explorer-config-field">
                                    <span>
                                        Tunnel Token
                                        {editingHasToken ? " (leave blank to keep existing)" : ""}
                                    </span>
                                    <input
                                        autoComplete="off"
                                        onChange={(e) => setToken(e.target.value)}
                                        placeholder={
                                            editingHasToken
                                                ? "Stored token retained unless changed"
                                                : "Cloudflare tunnel token"
                                        }
                                        type="password"
                                        value={token}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Token Secret Slot (optional)</span>
                                    <input
                                        onChange={(e) => setTokenSecret(e.target.value)}
                                        placeholder="e.g. cloudflaredToken"
                                        type="text"
                                        value={tokenSecret}
                                    />
                                </label>
                            </>
                        ) : null}

                        {provider === "ssh" ? (
                            <>
                                <label className="explorer-config-field">
                                    <span>SSH Host</span>
                                    <input
                                        onChange={(e) => setHost(e.target.value)}
                                        placeholder="gateway.example.com"
                                        type="text"
                                        value={host}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>SSH User</span>
                                    <input
                                        onChange={(e) => setUser(e.target.value)}
                                        placeholder="optional"
                                        type="text"
                                        value={user}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>SSH Port</span>
                                    <input
                                        onChange={(e) => setSshPort(e.target.value)}
                                        type="number"
                                        value={sshPort}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Remote Bind Host</span>
                                    <input
                                        onChange={(e) => setRemoteBindHost(e.target.value)}
                                        type="text"
                                        value={remoteBindHost}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Remote Port</span>
                                    <input
                                        onChange={(e) => setRemotePort(e.target.value)}
                                        placeholder="8443"
                                        type="number"
                                        value={remotePort}
                                    />
                                </label>
                            </>
                        ) : null}

                        {provider === "frp" ? (
                            <>
                                <label className="explorer-config-field">
                                    <span>Server Host</span>
                                    <input
                                        onChange={(e) => setServerHost(e.target.value)}
                                        placeholder="frp.example.com"
                                        type="text"
                                        value={serverHost}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Server Port</span>
                                    <input
                                        onChange={(e) => setServerPort(e.target.value)}
                                        type="number"
                                        value={serverPort}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Remote Port</span>
                                    <input
                                        onChange={(e) => setRemotePort(e.target.value)}
                                        placeholder="8443"
                                        type="number"
                                        value={remotePort}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>
                                        Auth Token (optional
                                        {editingHasToken ? ", leave blank to keep existing" : ""})
                                    </span>
                                    <input
                                        autoComplete="off"
                                        onChange={(e) => setToken(e.target.value)}
                                        placeholder={
                                            editingHasToken
                                                ? "Stored token retained unless changed"
                                                : undefined
                                        }
                                        type="password"
                                        value={token}
                                    />
                                </label>
                                <label className="explorer-config-field">
                                    <span>Token Secret Slot (optional)</span>
                                    <input
                                        onChange={(e) => setTokenSecret(e.target.value)}
                                        placeholder="e.g. frpToken"
                                        type="text"
                                        value={tokenSecret}
                                    />
                                </label>
                            </>
                        ) : null}

                        <label className="explorer-config-field">
                            <span>Public URL (optional)</span>
                            <input
                                onChange={(e) => setPublicUrl(e.target.value)}
                                placeholder="https://mcp.example.com"
                                type="url"
                                value={publicUrl}
                            />
                        </label>
                    </div>
                    <details className="explorer-collapsible-section">
                        <summary className="explorer-collapsible-summary">
                            <span>Advanced options (binary, arguments, SSH identity/options)</span>
                        </summary>
                        <div className="explorer-collapsible-body explorer-access-upsert-grid">
                            <label className="explorer-config-field">
                                <span>Binary path (optional)</span>
                                <input
                                    onChange={(e) => setBinary(e.target.value)}
                                    placeholder="cloudflared / ssh / frpc"
                                    type="text"
                                    value={binary}
                                />
                            </label>
                            {provider !== "ssh" ? (
                                <label className="explorer-config-field">
                                    <span>Extra arguments (space-separated)</span>
                                    <input
                                        onChange={(e) => setExtraArgs(e.target.value)}
                                        placeholder="--protocol http2"
                                        type="text"
                                        value={extraArgs}
                                    />
                                </label>
                            ) : null}
                            {provider === "ssh" ? (
                                <>
                                    <label className="explorer-config-field">
                                        <span>Identity file</span>
                                        <input
                                            onChange={(e) => setIdentityFile(e.target.value)}
                                            placeholder="~/.ssh/id_ed25519"
                                            type="text"
                                            value={identityFile}
                                        />
                                    </label>
                                    <label className="explorer-config-field">
                                        <span>SSH options (one per line)</span>
                                        <textarea
                                            className="explorer-try-textarea"
                                            onChange={(e) => setSshOptions(e.target.value)}
                                            placeholder="ServerAliveInterval=30"
                                            rows={2}
                                            value={sshOptions}
                                        />
                                    </label>
                                </>
                            ) : null}
                        </div>
                    </details>
                    <div className="explorer-action-row">
                        <label className="explorer-config-switch-row">
                            <input
                                checked={enabled}
                                onChange={(e) => setEnabled(e.target.checked)}
                                type="checkbox"
                            />
                            <span>Enable immediately</span>
                        </label>
                        <button
                            className="explorer-exec-btn sm"
                            disabled={ctx.disabled || !canSubmitAdd || action.busyKey === "upsert"}
                            onClick={handleUpsert}
                            type="button"
                        >
                            {action.busyKey === "upsert" ? "Saving…" : "Save Endpoint"}
                        </button>
                    </div>
                </section>
            ) : null}

            {rows.length > 0 ? (
                <FilterBar
                    activeFilter={stateFilter}
                    ariaLabel="Filter access endpoints"
                    filters={[
                        ["all", `All (${rows.length})`],
                        ...(runningCount > 0
                            ? ([["running", `Running (${runningCount})`]] as const)
                            : []),
                        ...(errorCount > 0 ? ([["error", `Errors (${errorCount})`]] as const) : []),
                        ...(disabledCount > 0
                            ? ([["disabled", `Disabled (${disabledCount})`]] as const)
                            : []),
                    ]}
                    onFilterChange={setStateFilter}
                    onQueryChange={setSearch}
                    placeholder="Filter endpoints, provider, URL…"
                    query={search}
                />
            ) : null}

            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">
                    Remote Access Endpoints ({filtered.length})
                </h3>
                {query.loading && rows.length === 0 ? (
                    <p className="explorer-empty-hint">Loading access endpoints…</p>
                ) : rows.length === 0 ? (
                    <p className="explorer-empty-hint">
                        No remote access endpoints configured. Use <strong>+ Add Endpoint</strong>{" "}
                        above or run <code>devshell access cloudflare</code> /{" "}
                        <code>devshell access ssh</code>.
                    </p>
                ) : filtered.length === 0 ? (
                    <p className="explorer-empty-hint">No endpoints match this filter.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Endpoint</th>
                                <th>Provider</th>
                                <th>Target</th>
                                <th>State</th>
                                <th>Service URL</th>
                                <th>Public URL</th>
                                <th>Error</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filtered.map((row) => {
                                const busy =
                                    action.busyKey === `toggle:${row.id}` ||
                                    action.busyKey === `remove:${row.id}`;
                                return (
                                    <tr data-access-endpoint={row.id} key={row.id}>
                                        <td className="explorer-mono">{row.id}</td>
                                        <td>
                                            <span className="explorer-tag neutral">
                                                {row.provider}
                                            </span>
                                        </td>
                                        <td className="explorer-mono">{row.target}</td>
                                        <td>
                                            <StatusTag status={row.state} />
                                        </td>
                                        <td className="explorer-mono explorer-muted">
                                            {row.origin ?? "—"}
                                        </td>
                                        <td>
                                            {row.publicUrl ? (
                                                <div className="explorer-inline-form">
                                                    <a
                                                        className="explorer-link-btn explorer-mono"
                                                        href={row.publicUrl}
                                                        rel="noreferrer"
                                                        target="_blank"
                                                    >
                                                        {row.publicUrl}
                                                    </a>
                                                    <CopyButton
                                                        label="Copy"
                                                        value={row.publicUrl}
                                                    />
                                                </div>
                                            ) : (
                                                <span className="explorer-muted">—</span>
                                            )}
                                        </td>
                                        <td>
                                            {row.error ? (
                                                <span className="explorer-error-inline">
                                                    {row.error}
                                                </span>
                                            ) : (
                                                <span className="explorer-muted">—</span>
                                            )}
                                        </td>
                                        <td>
                                            <div className="explorer-inline-form">
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={ctx.disabled || busy}
                                                    onClick={() => startEditRow(row)}
                                                    type="button"
                                                >
                                                    Edit
                                                </button>
                                                {row.enabled ? (
                                                    <InlineConfirmButton
                                                        busyLabel="Disabling…"
                                                        className="explorer-tonal-btn sm"
                                                        confirmLabel="Confirm Disable"
                                                        disabled={ctx.disabled || busy}
                                                        isBusy={
                                                            action.busyKey === `toggle:${row.id}`
                                                        }
                                                        label="Disable"
                                                        onConfirm={() =>
                                                            void runEndpointOp(
                                                                `toggle:${row.id}`,
                                                                "disable",
                                                                { id: row.id },
                                                                `Disabled endpoint "${row.id}".`,
                                                            )
                                                        }
                                                    />
                                                ) : (
                                                    <button
                                                        className="explorer-exec-btn sm"
                                                        disabled={ctx.disabled || busy}
                                                        onClick={() =>
                                                            void runEndpointOp(
                                                                `toggle:${row.id}`,
                                                                "enable",
                                                                { id: row.id },
                                                                `Enabled endpoint "${row.id}".`,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        {action.busyKey === `toggle:${row.id}`
                                                            ? "Enabling…"
                                                            : "Enable"}
                                                    </button>
                                                )}
                                                <InlineConfirmButton
                                                    busyLabel="Removing…"
                                                    confirmLabel="Confirm Remove"
                                                    disabled={ctx.disabled || busy}
                                                    isBusy={action.busyKey === `remove:${row.id}`}
                                                    label="Remove"
                                                    onConfirm={() =>
                                                        void runEndpointOp(
                                                            `remove:${row.id}`,
                                                            "remove",
                                                            { id: row.id },
                                                            `Removed endpoint "${row.id}".`,
                                                        )
                                                    }
                                                />
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    );
}

export function ExtensionDetailView({
    ctx,
    customTab,
}: {
    ctx: ExplorerNodeContext;
    customTab?: {
        readonly label: string;
        readonly render: () => ReactNode;
    };
}) {
    const domains = useWebDomains();
    const extDomain = useDomainSnapshot(domains.extension);
    const extId = ctx.node.name;
    const [subTab, setSubTab] = useState<"custom" | "runtime">(customTab ? "custom" : "runtime");
    const [cascadeDisable, setCascadeDisable] = useState(false);
    const [purgeRemove, setPurgeRemove] = useState(false);
    const [slotEditor, setSlotEditor] = useState<
        { readonly key: string; readonly scope: string; readonly visibility?: string } | undefined
    >(undefined);
    const [slotValue, setSlotValue] = useState("");
    const action = useAsyncAction();

    useEffect(() => {
        setSubTab(customTab ? "custom" : "runtime");
    }, [customTab?.label, extId]);

    const metaQuery = useRpcQuery(async () => {
        const res = await ctx.invoke("/extensions", "get", { extensionId: extId });
        return Input.isRecord(res) && (typeof res.id === "string" || typeof res.state === "string")
            ? res
            : undefined;
    }, [extId, ctx.activeSpace.id]);

    const domainMeta = extDomain.extensions.find((e) => e.id === extId);
    const record: Record<string, JsonValue> | undefined =
        metaQuery.data ??
        (domainMeta ? (domainMeta as unknown as Record<string, JsonValue>) : undefined);
    const enabled = record?.enabled !== false;
    const extState = str(
        record?.state,
        ctx.node.header?.status ?? (enabled ? "active" : "disabled"),
    );
    const hasConfig = record?.hasConfig === true;
    const configTarget = hasConfig
        ? typeof record?.configPath === "string"
            ? record.configPath
            : `/config/extensions/${extId}`
        : undefined;
    const mountedCaps = useMemo(
        () => findMountedExtensionCapabilities(ctx.root, extId),
        [ctx.root, extId],
    );
    const webPages = extDomain.webPages.filter((p) => p.extensionId === extId);
    const webApps = extDomain.webApplications.filter((a) => a.extensionId === extId);

    const act = (method: "disable" | "enable" | "reload" | "remove") => {
        const verb =
            method === "enable"
                ? "Enabled"
                : method === "disable"
                  ? "Disabled"
                  : method === "remove"
                    ? "Removed"
                    : "Reloaded";
        return action.run(
            method,
            async () => {
                const payload: Record<string, JsonValue> = {
                    extensionId: extId,
                    ...(method === "disable" && cascadeDisable ? { cascade: true } : {}),
                    ...(method === "remove" && purgeRemove ? { purge: true } : {}),
                };
                await ctx.invoke("/extensions", method, payload);
                await ctx.refresh();
                if (method === "remove") ctx.navigate("/extensions");
                else await metaQuery.reload();
            },
            `${verb} ${extId}.`,
        );
    };

    const failure = record && Input.isRecord(record.failure) ? record.failure : undefined;
    const contributions =
        record && Input.isRecord(record.contributions)
            ? Object.entries(record.contributions).filter(
                  ([, items]) => Array.isArray(items) && items.length > 0,
              )
            : [];
    const secretSlots = Array.isArray(record?.secretSlots)
        ? record.secretSlots.filter((s): s is Record<string, JsonValue> => Input.isRecord(s))
        : [];
    const assets = record && Input.isRecord(record.assets) ? record.assets : undefined;
    const assetBundles = Array.isArray(assets?.bundles)
        ? assets.bundles.filter((b): b is Record<string, JsonValue> => Input.isRecord(b))
        : [];
    const extraEntries = record
        ? Object.entries(record).filter(
              ([k]) =>
                  ![
                      "assets",
                      "capabilities",
                      "configPath",
                      "contributions",
                      "enabled",
                      "failure",
                      "hasConfig",
                      "id",
                      "secretSlots",
                      "state",
                      "version",
                  ].includes(k),
          )
        : [];

    const builtin = isBuiltinExtensionId(extId);
    const catalog = findOfficialExtensionById(extId);

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "State", value: <StatusTag status={extState} /> },
                    {
                        label: "Type",
                        value: builtin ? "Built-in" : "Installed",
                    },
                    { label: "Version", mono: true, value: str(record?.version) },
                    { label: "Capabilities", value: mountedCaps.length },
                ]}
            />
            {catalog?.description ? (
                <p className="explorer-muted">
                    {catalog.description}
                    {catalog.runtime.kind === "on-demand" ? (
                        <>
                            {" "}
                            Runtime: <code>{catalog.runtime.prepareCommand}</code>{" "}
                            <CopyButton
                                className="explorer-meta-copy"
                                copiedLabel="Copied"
                                label="Copy"
                                value={catalog.runtime.prepareCommand}
                            />
                        </>
                    ) : null}
                </p>
            ) : null}
            {failure ? (
                <div className="explorer-banner deny" role="alert">
                    <strong>Runtime failure</strong> — {str(failure.message)}
                </div>
            ) : null}
            <div className="explorer-action-row">
                {enabled ? (
                    extId === "comment" ? null : (
                        <InlineConfirmButton
                            armedContent={
                                <label className="explorer-config-switch-row">
                                    <input
                                        checked={cascadeDisable}
                                        onChange={(e) => setCascadeDisable(e.target.checked)}
                                        type="checkbox"
                                    />
                                    <span className="explorer-muted">Cascade dependents</span>
                                </label>
                            }
                            busyLabel="Disabling…"
                            className="explorer-tonal-btn sm"
                            confirmLabel="Confirm Disable"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            isBusy={action.busyKey === "disable"}
                            label={customTab ? "Disable Extension" : "Disable"}
                            onConfirm={() => void act("disable")}
                        />
                    )
                ) : (
                    <button
                        className="explorer-tonal-btn sm active"
                        disabled={action.busyKey !== undefined || ctx.disabled}
                        onClick={() => void act("enable")}
                        type="button"
                    >
                        {action.busyKey === "enable"
                            ? "Enabling…"
                            : customTab
                              ? "Enable Extension"
                              : "Enable"}
                    </button>
                )}
                <button
                    className="explorer-tonal-btn sm"
                    disabled={action.busyKey !== undefined || ctx.disabled}
                    onClick={() => void act("reload")}
                    type="button"
                >
                    {action.busyKey === "reload"
                        ? "Reloading…"
                        : customTab
                          ? "Reload Extension"
                          : "Reload"}
                </button>
                {!builtin ? (
                    <InlineConfirmButton
                        armedContent={
                            <label className="explorer-config-switch-row">
                                <input
                                    checked={purgeRemove}
                                    onChange={(e) => setPurgeRemove(e.target.checked)}
                                    type="checkbox"
                                />
                                <span className="explorer-muted">Purge data</span>
                            </label>
                        }
                        busyLabel="Removing…"
                        confirmLabel={purgeRemove ? "Confirm Remove + Purge" : "Confirm Remove"}
                        disabled={action.busyKey !== undefined || ctx.disabled}
                        isBusy={action.busyKey === "remove"}
                        label={customTab ? "Remove Extension" : "Remove"}
                        onConfirm={() => void act("remove")}
                    />
                ) : null}
                {configTarget ? (
                    <button
                        className="explorer-link-btn"
                        onClick={() => ctx.navigate(configTarget)}
                        type="button"
                    >
                        Edit Config →
                    </button>
                ) : null}
            </div>
            {metaQuery.error && !record && !customTab ? (
                <div className="explorer-banner warn" role="status">
                    Extension lifecycle metadata unavailable: {metaQuery.error}
                </div>
            ) : null}
            {action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            {customTab ? (
                <div aria-label="Extension sub-views" className="explorer-chips" role="tablist">
                    <button
                        aria-selected={subTab === "custom"}
                        className={`explorer-toggle-chip${subTab === "custom" ? " active" : ""}`}
                        onClick={() => setSubTab("custom")}
                        role="tab"
                        type="button"
                    >
                        {customTab.label}
                    </button>
                    <button
                        aria-selected={subTab === "runtime"}
                        className={`explorer-toggle-chip${subTab === "runtime" ? " active" : ""}`}
                        onClick={() => setSubTab("runtime")}
                        role="tab"
                        type="button"
                    >
                        Extension & Runtime
                    </button>
                </div>
            ) : null}

            {customTab && subTab === "custom" ? (
                customTab.render()
            ) : (
                <>
                    {contributions.length > 0 ? (
                        <section className="explorer-section">
                            <div className="explorer-section-head">
                                <h3>
                                    Extension Point Contributions ({contributions.length} points)
                                </h3>
                            </div>
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Extension Point</th>
                                        <th>Contributions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {contributions.map(([point, items]) => (
                                        <tr key={point}>
                                            <td className="explorer-mono">{point}</td>
                                            <td>
                                                <div className="explorer-cap-pills">
                                                    {(items as JsonValue[]).map((item, idx) => {
                                                        const rec = Input.isRecord(item)
                                                            ? item
                                                            : undefined;
                                                        const id = str(
                                                            rec?.id ?? item,
                                                            String(idx),
                                                        );
                                                        const scope =
                                                            typeof rec?.scopeLevel === "string"
                                                                ? rec.scopeLevel
                                                                : undefined;
                                                        const desc =
                                                            typeof rec?.summary === "string"
                                                                ? rec.summary
                                                                : undefined;
                                                        return (
                                                            <span
                                                                className="explorer-tag neutral explorer-mono"
                                                                key={`${point}:${id}:${idx}`}
                                                                title={desc}
                                                            >
                                                                {id}
                                                                {scope ? ` (${scope})` : ""}
                                                            </span>
                                                        );
                                                    })}
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </section>
                    ) : null}

                    {secretSlots.length > 0 ? (
                        <section className="explorer-section">
                            <div className="explorer-section-head">
                                <h3>Secret Slots ({secretSlots.length})</h3>
                                <button
                                    className="explorer-link-btn"
                                    onClick={() => ctx.navigate("/control/secret")}
                                    type="button"
                                >
                                    Open Secret Vault →
                                </button>
                            </div>
                            {slotEditor ? (
                                <div className="explorer-card-panel explorer-inline-form">
                                    <span className="explorer-mono">{slotEditor.key}</span>
                                    <input
                                        aria-label={`Secret value for ${slotEditor.key}`}
                                        className="explorer-compact-input"
                                        onChange={(e) => setSlotValue(e.target.value)}
                                        placeholder="Enter secret value"
                                        type="password"
                                        value={slotValue}
                                    />
                                    <button
                                        className="explorer-exec-btn sm"
                                        disabled={
                                            !slotValue ||
                                            action.busyKey !== undefined ||
                                            ctx.disabled
                                        }
                                        onClick={() =>
                                            void action.run(
                                                `slot:${slotEditor.key}`,
                                                async () => {
                                                    await ctx.invoke(
                                                        "/control/secret",
                                                        "persistentSet",
                                                        {
                                                            bytesBase64:
                                                                encodeUtf8Base64(slotValue),
                                                            key: slotEditor.key,
                                                            scope: slotEditor.scope,
                                                            ...(slotEditor.visibility !== undefined
                                                                ? {
                                                                      visibility:
                                                                          slotEditor.visibility,
                                                                  }
                                                                : {}),
                                                        },
                                                    );
                                                    setSlotEditor(undefined);
                                                    setSlotValue("");
                                                    await metaQuery.reload();
                                                },
                                                `Saved secret slot ${slotEditor.key}.`,
                                            )
                                        }
                                        type="button"
                                    >
                                        Save Slot
                                    </button>
                                    <button
                                        className="explorer-tonal-btn sm"
                                        onClick={() => {
                                            setSlotEditor(undefined);
                                            setSlotValue("");
                                        }}
                                        type="button"
                                    >
                                        Cancel
                                    </button>
                                </div>
                            ) : null}
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Key</th>
                                        <th>Summary</th>
                                        <th>Status</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {secretSlots.map((slot) => {
                                        const key = str(slot.key, "");
                                        const configured = slot.configured === true;
                                        const rawVis =
                                            typeof slot.visibility === "string"
                                                ? slot.visibility
                                                : undefined;
                                        const visibility =
                                            rawVis === "model-hidden" ||
                                            rawVis === "model-blind" ||
                                            rawVis === "user-only"
                                                ? rawVis
                                                : undefined;
                                        return (
                                            <tr key={key}>
                                                <td className="explorer-mono">{key}</td>
                                                <td className="explorer-muted">
                                                    {str(slot.summary)}
                                                    {slot.optional === true ? " (optional)" : ""}
                                                </td>
                                                <td>
                                                    <StatusTag
                                                        label={
                                                            configured ? "configured" : "missing"
                                                        }
                                                        status={
                                                            configured
                                                                ? "active"
                                                                : slot.optional === true
                                                                  ? "neutral"
                                                                  : "warn"
                                                        }
                                                    />
                                                </td>
                                                <td>
                                                    <button
                                                        className="explorer-tonal-btn sm"
                                                        disabled={ctx.disabled}
                                                        onClick={() => {
                                                            setSlotEditor({
                                                                key,
                                                                scope: `extension:${extId}`,
                                                                visibility,
                                                            });
                                                            setSlotValue("");
                                                        }}
                                                        type="button"
                                                    >
                                                        {configured ? "Update" : "Configure"}
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </section>
                    ) : null}

                    {assets?.declared === true || assetBundles.length > 0 ? (
                        <section className="explorer-section">
                            <div className="explorer-section-head">
                                <h3>
                                    Assets ({assetBundles.length} bundle
                                    {assetBundles.length === 1 ? "" : "s"})
                                </h3>
                            </div>
                            {assetBundles.length === 0 ? (
                                <p className="explorer-empty-hint">
                                    Assets declared; no materialized bundles cached yet.
                                </p>
                            ) : (
                                <div className="explorer-cap-pills">
                                    {assetBundles.map((b, idx) => (
                                        <span
                                            className="explorer-tag neutral explorer-mono"
                                            key={str(b.generation, String(idx))}
                                        >
                                            gen {str(b.generation)}
                                        </span>
                                    ))}
                                </div>
                            )}
                        </section>
                    ) : null}

                    <section className="explorer-section">
                        <div className="explorer-section-head">
                            <h3>Mounted Capabilities ({mountedCaps.length})</h3>
                        </div>
                        {mountedCaps.length === 0 ? (
                            <p className="explorer-empty-hint">
                                No runtime capability objects are currently mounted for {extId}.
                            </p>
                        ) : (
                            <div className="explorer-cap-pills">
                                {mountedCaps.map((cap) => (
                                    <button
                                        className="explorer-cap-pill"
                                        key={cap.path}
                                        onClick={() => ctx.navigate(cap.path)}
                                        title={`Open ${cap.path}`}
                                        type="button"
                                    >
                                        <span className={`explorer-dot ${cap.status}`} />
                                        <span className="explorer-tag neutral">{cap.scope}</span>
                                        <span>{cap.label}</span>
                                        <span className="explorer-muted">→</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </section>

                    {webPages.length > 0 || webApps.length > 0 ? (
                        <section className="explorer-section">
                            <div className="explorer-section-head">
                                <h3>Extension Pages</h3>
                            </div>
                            <div className="explorer-cap-pills">
                                {webPages.map((p) => (
                                    <a
                                        className="explorer-cap-pill"
                                        href={webRouteHref({ id: p.id, page: "extension" })}
                                        key={p.id}
                                    >
                                        <span className="explorer-tag accent">Page</span>
                                        <span>{p.title}</span>
                                        <span className="explorer-muted">→</span>
                                    </a>
                                ))}
                                {webApps.map((a) => (
                                    <a
                                        className="explorer-cap-pill"
                                        href={extensionApplicationHref(a.id)}
                                        key={a.id}
                                    >
                                        <span className="explorer-tag neutral">App</span>
                                        <span>{a.title}</span>
                                        <span className="explorer-muted">→</span>
                                    </a>
                                ))}
                            </div>
                        </section>
                    ) : null}

                    {extraEntries.length > 0 ? (
                        <details className="explorer-collapsible-section">
                            <summary className="explorer-collapsible-summary">
                                <span>Runtime Metadata ({extraEntries.length} fields)</span>
                                <span className="explorer-muted">
                                    Generation hashes and runtime state details
                                </span>
                            </summary>
                            <div className="explorer-collapsible-body">
                                <table className="explorer-table">
                                    <thead>
                                        <tr>
                                            <th>Field</th>
                                            <th>Value</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {extraEntries.map(([k, v]) => {
                                            const isLongStr =
                                                typeof v === "string" && v.length > 30;
                                            const isEmptyArr = Array.isArray(v) && v.length === 0;
                                            return (
                                                <tr key={k}>
                                                    <td className="explorer-muted">
                                                        {EXT_FIELD_LABELS[k] ?? k}
                                                    </td>
                                                    <td>
                                                        {isLongStr ? (
                                                            <div className="explorer-inline-form">
                                                                <code
                                                                    className="explorer-mono"
                                                                    title={v}
                                                                >
                                                                    {compactHash(v)}
                                                                </code>
                                                                <CopyButton value={v} />
                                                            </div>
                                                        ) : isEmptyArr ? (
                                                            <span className="explorer-muted">
                                                                None
                                                            </span>
                                                        ) : (
                                                            <StructuredJson value={v} />
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        </details>
                    ) : null}
                </>
            )}
        </div>
    );
}

export function ContextsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { contexts } = useDomainSnapshot(domains.context);
    const [search, setSearch] = useState("");
    const [statusFilter, setStatusFilter] = useState<"all" | "active" | "disabled">("all");
    const action = useAsyncAction();

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        return contexts.filter((c) => {
            if (statusFilter === "active" && c.status !== "active") return false;
            if (statusFilter === "disabled" && c.status === "active") return false;
            if (!q) return true;
            return (
                c.ctxId.toLowerCase().includes(q) ||
                c.environments.some((e) => e.instance.toLowerCase().includes(q))
            );
        });
    }, [contexts, search, statusFilter]);

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip items={[{ label: "Contexts", value: contexts.length }]} />
            {contexts.length > 0 ? (
                <FilterBar<"all" | "active" | "disabled">
                    activeFilter={statusFilter}
                    ariaLabel="Filter contexts"
                    filters={[
                        ["all", `All (${contexts.length})`],
                        ["active", "Active"],
                        ["disabled", "Disabled"],
                    ]}
                    onFilterChange={setStatusFilter}
                    onQueryChange={setSearch}
                    placeholder="Filter by context ID or instance…"
                    query={search}
                />
            ) : null}
            {action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            {contexts.length === 0 ? (
                <p className="explorer-empty-hint">
                    No active contexts. Persistent execution contexts created by agents or CLI
                    sessions appear here.
                </p>
            ) : filtered.length === 0 ? (
                <p className="explorer-empty-hint">No contexts match the current filter.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Context</th>
                            <th>Instances</th>
                            <th>Updated</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {filtered.map((c) => {
                            const updated = formatLocalTime(c.lastAccessedAt ?? c.createdAt);
                            const shortId =
                                c.ctxId.length > 22
                                    ? `${c.ctxId.slice(0, 14)}…${c.ctxId.slice(-4)}`
                                    : c.ctxId;
                            return (
                                <tr key={c.ctxId}>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <code className="explorer-mono" title={c.ctxId}>
                                                {shortId}
                                            </code>
                                            <CopyButton label="Copy" value={c.ctxId} />
                                        </div>
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        {c.environments.map((e) => e.instance).join(", ") || "—"}
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        <time dateTime={updated.full} title={updated.full}>
                                            {updated.short}
                                        </time>
                                    </td>
                                    <td>
                                        <StatusTag status={c.status} />
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <button
                                                className="explorer-link-btn"
                                                onClick={() => ctx.navigate(`/contexts/${c.ctxId}`)}
                                                type="button"
                                            >
                                                Open →
                                            </button>
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                onClick={() =>
                                                    void action.run(
                                                        `renew:${c.ctxId}`,
                                                        async () => {
                                                            await ctx.invoke("/contexts", "renew", {
                                                                ctxId: c.ctxId,
                                                            });
                                                            await ctx.refresh();
                                                        },
                                                        `Renewed ${shortId}.`,
                                                    )
                                                }
                                                type="button"
                                            >
                                                Renew
                                            </button>
                                            {c.status === "active" ? (
                                                <InlineConfirmButton
                                                    busyLabel="Disabling…"
                                                    confirmLabel="Confirm Disable"
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
                                                    isBusy={action.busyKey === `disable:${c.ctxId}`}
                                                    label="Disable"
                                                    onConfirm={() =>
                                                        void action.run(
                                                            `disable:${c.ctxId}`,
                                                            async () => {
                                                                await ctx.invoke(
                                                                    "/contexts",
                                                                    "disable",
                                                                    { ctxId: c.ctxId },
                                                                );
                                                                await ctx.refresh();
                                                            },
                                                            `Disabled ${shortId}.`,
                                                        )
                                                    }
                                                />
                                            ) : null}
                                        </div>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </div>
    );
}

export function NetworkReverseView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const [createdInvite, setCreatedInvite] = useState<
        | {
              readonly code: string;
              readonly commands?: Readonly<Record<string, string>>;
              readonly expiresAt?: string;
          }
        | undefined
    >(undefined);
    const [label, setLabel] = useState("");
    const [maxUses, setMaxUses] = useState("");
    const [ttlSeconds, setTtlSeconds] = useState("");
    const action = useAsyncAction();

    const query = useRpcQuery(async () => {
        const res = await ctx.invoke("/network/reverse", "listInvites", {});
        const arr = Array.isArray(res)
            ? res
            : Input.isRecord(res) && Array.isArray(res.invites)
              ? res.invites
              : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [ctx.activeSpace.id]);

    const unavailable = Boolean(query.error?.toLowerCase().includes("not available"));
    const invites = query.data ?? [];
    const controllerUrl =
        Input.isRecord(config.view?.mcp) && typeof config.view.mcp.publicBaseUrl === "string"
            ? config.view.mcp.publicBaseUrl
            : undefined;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Reverse Management", value: unavailable ? "Disabled" : "Enabled" },
                    { label: "Active Invites", value: invites.length },
                ]}
            />
            {unavailable ? (
                <div className="explorer-banner warn explorer-banner-row">
                    <span>
                        Reverse connection management is disabled on this server. Enable it in
                        network configuration to issue remote worker invites.
                    </span>
                    <button
                        className="explorer-tonal-btn sm"
                        onClick={() => ctx.navigate("/config/network")}
                        type="button"
                    >
                        Configure Network →
                    </button>
                </div>
            ) : (
                <>
                    <div className="explorer-inline-form">
                        <input
                            aria-label="Invite label"
                            className="explorer-compact-input"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            onChange={(e) => setLabel(e.target.value)}
                            placeholder="Optional invite label (e.g. macbook)"
                            type="text"
                            value={label}
                        />
                        <input
                            aria-label="Max uses"
                            className="explorer-compact-input"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            min={1}
                            onChange={(e) => setMaxUses(e.target.value)}
                            placeholder="Max uses"
                            style={{ maxWidth: "110px" }}
                            type="number"
                            value={maxUses}
                        />
                        <input
                            aria-label="TTL seconds"
                            className="explorer-compact-input"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            min={60}
                            onChange={(e) => setTtlSeconds(e.target.value)}
                            placeholder="TTL (sec)"
                            style={{ maxWidth: "110px" }}
                            type="number"
                            value={ttlSeconds}
                        />
                        <button
                            className="explorer-exec-btn"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            onClick={() =>
                                void action.run("create", async () => {
                                    const payload: Record<string, JsonValue> = {};
                                    if (label.trim()) payload.label = label.trim();
                                    const parsedMaxUses = Number(maxUses);
                                    if (
                                        maxUses.trim() &&
                                        Number.isFinite(parsedMaxUses) &&
                                        parsedMaxUses > 0
                                    ) {
                                        payload.maxUses = Math.floor(parsedMaxUses);
                                    }
                                    const parsedTtl = Number(ttlSeconds);
                                    if (
                                        ttlSeconds.trim() &&
                                        Number.isFinite(parsedTtl) &&
                                        parsedTtl > 0
                                    ) {
                                        payload.ttlSeconds = Math.floor(parsedTtl);
                                    }
                                    const res = await ctx.invoke(
                                        "/network/reverse",
                                        "createInvite",
                                        payload,
                                    );
                                    if (Input.isRecord(res)) {
                                        const code =
                                            typeof res.inviteCode === "string"
                                                ? res.inviteCode
                                                : typeof res.code === "string"
                                                  ? res.code
                                                  : undefined;
                                        if (code) {
                                            const commands: Record<string, string> = {};
                                            if (Input.isRecord(res.commands)) {
                                                for (const plat of [
                                                    "linux",
                                                    "macos",
                                                    "windows",
                                                ] as const) {
                                                    const val = res.commands[plat];
                                                    if (typeof val === "string" && val.trim()) {
                                                        commands[plat] = val;
                                                    }
                                                }
                                            }
                                            if (Object.keys(commands).length === 0) {
                                                commands.cli =
                                                    typeof res.command === "string"
                                                        ? res.command
                                                        : controllerUrl
                                                          ? `devshell connect --controller ${controllerUrl} --invite ${code}`
                                                          : `devshell connect --invite ${code}`;
                                            }
                                            const inviteRec = Input.isRecord(res.invite)
                                                ? res.invite
                                                : undefined;
                                            const expiresAt =
                                                typeof inviteRec?.expiresAt === "string"
                                                    ? inviteRec.expiresAt
                                                    : typeof res.expiresAt === "string"
                                                      ? res.expiresAt
                                                      : undefined;
                                            setCreatedInvite({ code, commands, expiresAt });
                                        }
                                    }
                                    setLabel("");
                                    setMaxUses("");
                                    setTtlSeconds("");
                                    await query.reload();
                                })
                            }
                            type="button"
                        >
                            {action.busyKey === "create" ? "Creating…" : "+ Create Invite"}
                        </button>
                    </div>
                    {createdInvite ? (
                        <div className="explorer-banner allow">
                            <div className="explorer-section-bar">
                                <span>
                                    Invite code:{" "}
                                    <code className="explorer-mono">{createdInvite.code}</code>
                                    {createdInvite.expiresAt ? (
                                        <span
                                            className="explorer-muted"
                                            title={formatLocalTime(createdInvite.expiresAt).full}
                                        >
                                            {" "}
                                            · expires{" "}
                                            {formatLocalTime(createdInvite.expiresAt).short}
                                        </span>
                                    ) : null}
                                </span>
                                <CopyButton label="Copy code" value={createdInvite.code} />
                            </div>
                            {createdInvite.commands
                                ? Object.entries(createdInvite.commands).map(([platform, cmd]) => (
                                      <div className="explorer-compact-row" key={platform}>
                                          <span className="explorer-tag neutral">{platform}</span>
                                          <code className="explorer-mono explorer-muted">
                                              {cmd}
                                          </code>
                                          <CopyButton label="Copy" value={cmd} />
                                      </div>
                                  ))
                                : null}
                        </div>
                    ) : null}
                    {(!unavailable && query.error) || action.error ? (
                        <div className="explorer-banner deny" role="alert">
                            {action.error ?? query.error}
                        </div>
                    ) : null}
                    {invites.length === 0 ? (
                        <p className="explorer-empty-hint">No active reverse invites.</p>
                    ) : (
                        <table className="explorer-table">
                            <thead>
                                <tr>
                                    <th>Invite ID</th>
                                    <th>Label</th>
                                    <th>Uses</th>
                                    <th>Expires</th>
                                    <th>Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {invites.map((inv) => {
                                    const id = str(inv.inviteId ?? inv.id);
                                    return (
                                        <tr key={id}>
                                            <td className="explorer-mono">{id}</td>
                                            <td>{str(inv.label)}</td>
                                            <td className="explorer-muted">
                                                {str(inv.usedCount, "0")} / {str(inv.maxUses, "∞")}
                                            </td>
                                            <td
                                                className="explorer-muted"
                                                title={
                                                    typeof inv.expiresAt === "string"
                                                        ? formatLocalTime(inv.expiresAt).full
                                                        : undefined
                                                }
                                            >
                                                {typeof inv.expiresAt === "string"
                                                    ? formatLocalTime(inv.expiresAt).short
                                                    : "—"}
                                            </td>
                                            <td>
                                                <InlineConfirmButton
                                                    busyLabel="Revoking…"
                                                    confirmLabel="Confirm Revoke"
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
                                                    isBusy={action.busyKey === `revoke:${id}`}
                                                    label="Revoke"
                                                    onConfirm={() =>
                                                        void action.run(
                                                            `revoke:${id}`,
                                                            async () => {
                                                                await ctx.invoke(
                                                                    "/network/reverse",
                                                                    "revokeInvite",
                                                                    { inviteId: id },
                                                                );
                                                                await query.reload();
                                                            },
                                                        )
                                                    }
                                                />
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                    <ReverseMigrationPanel disabled={Boolean(ctx.disabled)} store={ctx.store} />
                </>
            )}
        </div>
    );
}

export function NetworkPeersView({ ctx }: { ctx: ExplorerNodeContext }) {
    const action = useAsyncAction();
    const [initiatorHost, setInitiatorHost] = useState("");
    const [targetHost, setTargetHost] = useState("");
    const query = useRpcQuery(async () => {
        const res = await ctx.invoke("/network/peers", "list", {});
        const arr = Input.isRecord(res) && Array.isArray(res.nodes) ? res.nodes : [];
        return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
    }, [ctx.activeSpace.id]);
    const grantsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke("/network/peers", "grants", {});
            const arr = Input.isRecord(res) && Array.isArray(res.grants) ? res.grants : [];
            return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.activeSpace.id]);
    const nodes = query.data ?? [];
    const grants = grantsQuery.data ?? [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Peers", value: nodes.length },
                        { label: "Active Grants", value: grants.length },
                    ]}
                />
                <button
                    className="explorer-tonal-btn sm"
                    disabled={query.loading || grantsQuery.loading}
                    onClick={() => {
                        void query.reload();
                        void grantsQuery.reload();
                    }}
                    type="button"
                >
                    {query.loading ? "Refreshing…" : "Refresh"}
                </button>
            </div>
            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            <div className="explorer-inline-form">
                <input
                    aria-label="Initiator host"
                    className="explorer-compact-input"
                    onChange={(e) => setInitiatorHost(e.target.value)}
                    placeholder="Initiator worker host"
                    type="text"
                    value={initiatorHost}
                />
                <input
                    aria-label="Target host"
                    className="explorer-compact-input"
                    onChange={(e) => setTargetHost(e.target.value)}
                    placeholder="Target host"
                    type="text"
                    value={targetHost}
                />
                <button
                    className="explorer-exec-btn sm"
                    disabled={
                        !initiatorHost.trim() ||
                        !targetHost.trim() ||
                        action.busyKey !== undefined ||
                        ctx.disabled
                    }
                    onClick={() =>
                        void action.run(
                            "connect",
                            async () => {
                                await ctx.invoke("/network/peers", "connect", {
                                    initiatorHost: initiatorHost.trim(),
                                    targetHost: targetHost.trim(),
                                });
                                await Promise.all([query.reload(), grantsQuery.reload()]);
                            },
                            `Connected ${initiatorHost.trim()} → ${targetHost.trim()}.`,
                        )
                    }
                    type="button"
                >
                    {action.busyKey === "connect" ? "Connecting…" : "Connect Peers"}
                </button>
            </div>
            {query.loading && nodes.length === 0 ? (
                <p className="explorer-empty-hint">Loading peers…</p>
            ) : nodes.length === 0 ? (
                <p className="explorer-empty-hint">
                    No peer nodes registered. Peers appear when mesh networking or cross-host
                    federation is configured.
                </p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Host</th>
                            <th>Status</th>
                            <th>Kind / Instance</th>
                            <th>Transport</th>
                        </tr>
                    </thead>
                    <tbody>
                        {nodes.map((n, i) => {
                            const status =
                                typeof n.status === "string"
                                    ? n.status
                                    : n.online === true
                                      ? "online"
                                      : n.online === false
                                        ? "offline"
                                        : "unknown";
                            const kindInst = [
                                typeof n.kind === "string" ? n.kind : "",
                                typeof n.instance === "string" ? n.instance : "",
                            ]
                                .filter(Boolean)
                                .join(" · ");
                            const transport =
                                typeof n.url === "string"
                                    ? n.url
                                    : typeof n.endpoint === "string"
                                      ? n.endpoint
                                      : typeof n.transport === "string"
                                        ? n.transport
                                        : n.peerDirect === true
                                          ? "direct"
                                          : n.peerDirect === false
                                            ? "relay"
                                            : "—";
                            return (
                                <tr key={str(n.host ?? n.id, String(i))}>
                                    <td className="explorer-mono">{str(n.host ?? n.id)}</td>
                                    <td>
                                        <StatusTag status={status} />
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        {kindInst || "—"}
                                    </td>
                                    <td className="explorer-mono explorer-muted">{transport}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Peer Grants ({grants.length})</h3>
                </div>
                {grants.length === 0 ? (
                    <p className="explorer-empty-hint">No active peer grants.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Grant ID</th>
                                <th>Kind</th>
                                <th>Route</th>
                                <th>Expires</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {grants.map((g, idx) => {
                                const gid = str(g.grantId, String(idx));
                                return (
                                    <tr key={gid}>
                                        <td className="explorer-mono">{gid}</td>
                                        <td>
                                            <span className="explorer-tag neutral">
                                                {str(g.kind, "grant")}
                                            </span>
                                        </td>
                                        <td className="explorer-mono explorer-muted">
                                            {str(g.initiatorHost)} → {str(g.targetHost)}
                                        </td>
                                        <td className="explorer-muted">
                                            {typeof g.expiresAt === "string" ||
                                            typeof g.expiresAt === "number"
                                                ? formatLocalTime(g.expiresAt).short
                                                : "—"}
                                        </td>
                                        <td>
                                            <InlineConfirmButton
                                                busyLabel="Revoking…"
                                                confirmLabel="Confirm Revoke"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `revoke:${gid}`}
                                                label="Revoke"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `revoke:${gid}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                "/network/peers",
                                                                "revoke",
                                                                { grantId: gid },
                                                            );
                                                            await grantsQuery.reload();
                                                        },
                                                        `Revoked peer grant ${gid}.`,
                                                    )
                                                }
                                            />
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    );
}

export function NetworkDirectView({ ctx }: { ctx: ExplorerNodeContext }) {
    const action = useAsyncAction();
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const port = snap?.listeningPort;
    const spki = typeof snap?.spkiSha256 === "string" ? snap.spkiSha256 : undefined;
    const endpoints =
        Input.isRecord(snap?.endpoints) && Array.isArray(snap.endpoints.candidates)
            ? snap.endpoints.candidates
            : Array.isArray(snap?.endpoints)
              ? snap.endpoints
              : [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Direct Transport", value: port ? "Listening" : "Disabled" },
                        { label: "Port", mono: true, value: port ? String(port) : "—" },
                        { label: "Endpoints", value: endpoints.length },
                    ]}
                />
                <button
                    className="explorer-tonal-btn sm"
                    disabled={action.busyKey !== undefined || ctx.disabled}
                    onClick={() =>
                        void action.run(
                            "reprobe",
                            async () => {
                                const res = await ctx.invoke("/network/direct", "reprobe", {});
                                await ctx.refresh();
                                return res;
                            },
                            (res) => {
                                const delivered =
                                    Input.isRecord(res) && typeof res.delivered === "number"
                                        ? res.delivered
                                        : undefined;
                                return delivered !== undefined
                                    ? `Direct endpoints broadcast to ${delivered} connected worker${delivered === 1 ? "" : "s"}.`
                                    : "Direct endpoints re-probed.";
                            },
                        )
                    }
                    type="button"
                >
                    {action.busyKey === "reprobe" ? "Re-probing…" : "Re-probe"}
                </button>
            </div>
            {action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}
            {spki ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>TLS Pinning Fingerprint (SPKI SHA-256)</h3>
                        <CopyButton value={spki} />
                    </div>
                    <p className="explorer-muted">
                        Used by remote workers to verify this controller&apos;s identity during
                        direct P2P / LAN handshakes.
                    </p>
                    <code className="explorer-mono">{spki}</code>
                </section>
            ) : (
                <p className="explorer-empty-hint">
                    Direct transport is not listening on this host.
                </p>
            )}
            {endpoints.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Advertised Endpoints ({endpoints.length})</h3>
                    </div>
                    <div className="explorer-compact-list">
                        {endpoints.map((ep, idx) => {
                            const text =
                                typeof ep === "string"
                                    ? ep
                                    : Input.isRecord(ep)
                                      ? typeof ep.host === "string" && typeof ep.port === "number"
                                          ? `${ep.host}:${ep.port}${typeof ep.source === "string" ? ` (${ep.source})` : ""}`
                                          : str(ep.url ?? ep.address ?? ep.host, JSON.stringify(ep))
                                      : String(ep);
                            const copyValue =
                                Input.isRecord(ep) &&
                                typeof ep.host === "string" &&
                                typeof ep.port === "number"
                                    ? `${ep.host}:${ep.port}`
                                    : text;
                            return (
                                <div className="explorer-compact-row" key={`${idx}:${text}`}>
                                    <code className="explorer-mono">{text}</code>
                                    <CopyButton label="Copy" value={copyValue} />
                                </div>
                            );
                        })}
                    </div>
                </section>
            ) : null}
        </div>
    );
}

function formatLeaseDependencies(deps: JsonValue | undefined): string {
    if (!Input.isRecord(deps)) return "—";
    const parts: string[] = [];
    if (typeof deps.ctxId === "string" && deps.ctxId) parts.push(`ctx:${deps.ctxId}`);
    if (Array.isArray(deps.instanceIds) && deps.instanceIds.length > 0) {
        parts.push(`instances:[${deps.instanceIds.map(String).join(", ")}]`);
    }
    if (Array.isArray(deps.extensionIds) && deps.extensionIds.length > 0) {
        parts.push(`ext:[${deps.extensionIds.map(String).join(", ")}]`);
    }
    if (deps.policyScope === true) parts.push("policy");
    return parts.length > 0 ? parts.join(" · ") : "—";
}

export function LeasesSection({
    ctx,
    showSummary = false,
}: {
    ctx: ExplorerNodeContext;
    showSummary?: boolean;
}) {
    const [filterQuery, setFilterQuery] = useState("");
    const [page, setPage] = useState(0);
    const action = useAsyncAction();
    const query = useRpcQuery(async () => {
        const res = await ctx.invoke("/debug/leases", "list", {});
        const items =
            Input.isRecord(res) && Array.isArray(res.leases)
                ? res.leases
                : Array.isArray(res)
                  ? res
                  : [];
        return items.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
    }, [ctx.activeSpace.id]);

    const appLeasesQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke("/debug/leases", "mcpAppLeases", {});
            const items = Array.isArray(res) ? res : [];
            return items.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.activeSpace.id]);

    const leases = query.data ?? [];
    const appLeases = appLeasesQuery.data ?? [];
    const filtered = leases.filter((l) => {
        const q = filterQuery.trim().toLowerCase();
        return !q || JSON.stringify(l).toLowerCase().includes(q);
    });

    return (
        <div className="explorer-overview-stack">
            <section className="explorer-flat-section">
                {showSummary ? (
                    <SummaryStrip
                        items={[
                            { label: "Revocation Leases", value: leases.length },
                            { label: "MCP App Leases", value: appLeases.length },
                        ]}
                    />
                ) : null}
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">Active Leases ({leases.length})</h3>
                    <div className="explorer-inline-form">
                        {leases.length > 0 ? (
                            <input
                                aria-label="Filter leases"
                                className="explorer-compact-input"
                                onChange={(e) => {
                                    setFilterQuery(e.target.value);
                                    setPage(0);
                                }}
                                placeholder="Filter leases…"
                                type="search"
                                value={filterQuery}
                            />
                        ) : null}
                        <button
                            className="explorer-link-btn"
                            disabled={query.loading || appLeasesQuery.loading}
                            onClick={() => {
                                void query.reload();
                                void appLeasesQuery.reload();
                            }}
                            type="button"
                        >
                            Refresh
                        </button>
                    </div>
                </div>
                {query.error || action.error ? (
                    <div className="explorer-banner deny" role="alert">
                        {action.error ?? query.error}
                    </div>
                ) : null}
                {action.notice ? (
                    <div className="explorer-banner allow" role="status">
                        {action.notice}
                    </div>
                ) : null}
                {leases.length === 0 ? (
                    <p className="explorer-empty-hint">No active revocation leases.</p>
                ) : (
                    <PaginatedTable
                        items={filtered}
                        onPageChange={setPage}
                        page={page}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Lease</th>
                                        <th>Dependencies</th>
                                        <th>State / Expires</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((lease, idx) => {
                                        const id = str(lease.leaseId ?? lease.id, String(idx));
                                        const depsText =
                                            lease.dependencies !== undefined
                                                ? formatLeaseDependencies(lease.dependencies)
                                                : str(lease.targetPath ?? lease.path);
                                        const expiresText =
                                            typeof lease.expiresAtMs === "number"
                                                ? formatLocalTime(
                                                      new Date(lease.expiresAtMs).toISOString(),
                                                  ).short
                                                : undefined;
                                        return (
                                            <tr key={id}>
                                                <td className="explorer-mono">{id}</td>
                                                <td className="explorer-mono explorer-muted">
                                                    {depsText}
                                                </td>
                                                <td>
                                                    <div className="explorer-cell-stack">
                                                        <StatusTag
                                                            status={str(lease.state, "active")}
                                                        />
                                                        {expiresText ? (
                                                            <span className="explorer-muted">
                                                                exp {expiresText}
                                                            </span>
                                                        ) : null}
                                                        {typeof lease.revocationReason ===
                                                            "string" && lease.revocationReason ? (
                                                            <span className="explorer-muted">
                                                                {lease.revocationReason}
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                </td>
                                                <td>
                                                    <InlineConfirmButton
                                                        busyLabel="Revoking…"
                                                        confirmLabel="Confirm Revoke"
                                                        disabled={
                                                            action.busyKey !== undefined ||
                                                            ctx.disabled
                                                        }
                                                        isBusy={action.busyKey === id}
                                                        label="Revoke"
                                                        onConfirm={() =>
                                                            void action.run(
                                                                id,
                                                                async () => {
                                                                    await ctx.invoke(
                                                                        "/debug/leases",
                                                                        "revoke",
                                                                        { leaseId: id },
                                                                    );
                                                                    await query.reload();
                                                                },
                                                                `Revoked lease ${id}.`,
                                                            )
                                                        }
                                                    />
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    />
                )}
            </section>

            <section className="explorer-flat-section">
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">
                        MCP App Leases ({appLeases.length})
                    </h3>
                </div>
                {appLeases.length === 0 ? (
                    <p className="explorer-empty-hint">No active MCP App leases.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Instance</th>
                                <th>Context</th>
                                <th>Tokens</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {appLeases.map((entry, idx) => {
                                const inst = str(entry.instance);
                                const ctxId = str(entry.ctxId);
                                const rowKey = `${inst}:${ctxId}:${idx}`;
                                return (
                                    <tr key={rowKey}>
                                        <td className="explorer-mono">{inst}</td>
                                        <td className="explorer-mono explorer-muted">{ctxId}</td>
                                        <td>{str(entry.tokenCount, "0")}</td>
                                        <td>
                                            <InlineConfirmButton
                                                busyLabel="Revoking…"
                                                confirmLabel="Confirm Revoke"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `mcp:${rowKey}`}
                                                label="Revoke"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `mcp:${rowKey}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                "/debug/leases",
                                                                "revokeMcpAppLease",
                                                                { ctxId, instance: inst },
                                                            );
                                                            await appLeasesQuery.reload();
                                                        },
                                                        `Revoked MCP App lease for ${inst} (${ctxId}).`,
                                                    )
                                                }
                                            />
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </section>
        </div>
    );
}

export function DebugLeasesView({ ctx }: { ctx: ExplorerNodeContext }) {
    return (
        <div className="explorer-overview-stack">
            <LeasesSection ctx={ctx} showSummary />
        </div>
    );
}

export function DebugPatchesView({ ctx }: { ctx: ExplorerNodeContext }) {
    const query = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke("/debug/patches", "list", {});
            const arr = Array.isArray(res)
                ? res
                : Input.isRecord(res) && Array.isArray(res.patches)
                  ? res.patches
                  : [];
            return {
                cliOnly: false as const,
                items: arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)),
            };
        } catch (err) {
            const msg = Errors.message(err);
            if (/restricted to the local owner cli|debugaccessdenied/iu.test(msg)) {
                return { cliOnly: true as const, items: [] as Record<string, JsonValue>[] };
            }
            throw err;
        }
    }, [ctx.activeSpace.id]);
    const patches = query.data?.items ?? [];
    const cliOnly = query.data?.cliOnly === true;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    {
                        label: "Loaded Patches",
                        value: cliOnly ? "CLI Only" : patches.length,
                    },
                ]}
            />
            {cliOnly ? (
                <div className="explorer-banner warn" role="status">
                    Runtime debug patches are restricted to the local owner CLI for security. Use{" "}
                    <code>devshell debug</code> in a local terminal to inspect or load patches.
                </div>
            ) : query.error ? (
                <div className="explorer-banner deny">{query.error}</div>
            ) : patches.length === 0 ? (
                <p className="explorer-empty-hint">No runtime debug patches loaded.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Patch</th>
                            <th>Target</th>
                            <th>Scope</th>
                        </tr>
                    </thead>
                    <tbody>
                        {patches.map((p, i) => (
                            <tr key={str(p.patchId ?? p.id, String(i))}>
                                <td className="explorer-mono">{str(p.name ?? p.patchId)}</td>
                                <td className="explorer-mono">{str(p.target)}</td>
                                <td className="explorer-muted">{str(p.scope)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

const MEMORY_METRIC_ORDER: readonly [string, string][] = [
    ["rssBytes", "Resident Set (RSS)"],
    ["heapUsedBytes", "Heap Used"],
    ["heapTotalBytes", "Heap Total"],
    ["heapSizeLimitBytes", "Heap Size Limit"],
    ["externalBytes", "External Memory"],
    ["arrayBuffersBytes", "Array Buffers"],
    ["mallocedMemoryBytes", "Malloced Memory"],
];

export function DebugRuntimeView({ ctx }: { ctx: ExplorerNodeContext }) {
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const mem = snap && Input.isRecord(snap.memory) ? snap.memory : undefined;
    const system =
        snap && Input.isRecord(snap.system)
            ? (snap.system as unknown as OperationalOverviewSystem)
            : undefined;
    const runtimeStale = snap?.runtimeStale === true;
    const platformLabel =
        typeof snap?.platform === "string" || typeof snap?.arch === "string"
            ? `${str(snap?.platform, "?")}/${str(snap?.arch, "?")}`
            : undefined;
    const nodeVersion = typeof snap?.nodeVersion === "string" ? snap.nodeVersion : undefined;
    const uptimeSec = typeof snap?.uptimeSeconds === "number" ? snap.uptimeSeconds : undefined;
    const heapUsed = typeof mem?.heapUsedBytes === "number" ? mem.heapUsedBytes : undefined;
    const heapTotal = typeof mem?.heapTotalBytes === "number" ? mem.heapTotalBytes : undefined;
    const heapLimit =
        typeof mem?.heapSizeLimitBytes === "number" ? mem.heapSizeLimitBytes : undefined;
    const heapPct =
        heapUsed !== undefined && heapTotal && heapTotal > 0
            ? Math.min(100, Math.round((heapUsed / heapTotal) * 100))
            : undefined;
    const limitPct =
        heapUsed !== undefined && heapLimit && heapLimit > 0
            ? Math.min(100, (heapUsed / heapLimit) * 100)
            : undefined;
    const activeExts = Array.isArray(mem?.activeExtensions)
        ? mem.activeExtensions.filter((x): x is string => typeof x === "string")
        : [];
    const orderedMemRows: readonly [string, string, JsonValue][] = mem
        ? [
              ...MEMORY_METRIC_ORDER.filter(([k]) => mem[k] !== undefined).map(
                  ([k, label]) => [k, label, mem[k]!] as [string, string, JsonValue],
              ),
              ...Object.entries(mem)
                  .filter(
                      ([k]) =>
                          k !== "activeExtensions" && !MEMORY_METRIC_ORDER.some(([mk]) => mk === k),
                  )
                  .map(([k, v]) => [k, k, v] as [string, string, JsonValue]),
          ]
        : [];

    const action = useAsyncAction();

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "PID", mono: true, value: str(snap?.pid) },
                        { label: "Ready", value: snap?.ready === true ? "Yes" : "No" },
                        {
                            label: "Uptime",
                            value: uptimeSec !== undefined ? Format.duration(uptimeSec) : "—",
                        },
                        {
                            label: "RSS / Heap",
                            value: `${formatMb(mem?.rss ?? mem?.rssBytes)} / ${formatMb(mem?.heapUsed ?? mem?.heapUsedBytes)}`,
                        },
                        ...(platformLabel
                            ? [
                                  {
                                      label: "Runtime",
                                      mono: true,
                                      sub: nodeVersion,
                                      value: platformLabel,
                                  },
                              ]
                            : []),
                    ]}
                />
                <button
                    className="explorer-tonal-btn sm"
                    disabled={action.busyKey !== undefined}
                    onClick={() => void action.run("refresh", () => ctx.refresh())}
                    type="button"
                >
                    {action.busyKey === "refresh" ? "Refreshing…" : "Refresh"}
                </button>
            </div>
            {runtimeStale ? (
                <div className="explorer-banner warn" role="status">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </div>
            ) : null}
            {system ? <SystemResources system={system} uptimeSeconds={uptimeSec} /> : null}
            {heapPct !== undefined ? (
                <div className="explorer-meter-card">
                    <div className="explorer-meter-head">
                        <span>V8 Heap Utilization</span>
                        <span className="explorer-mono explorer-muted">
                            {formatMb(heapUsed)} / {formatMb(heapTotal)} ({heapPct}% allocated
                            {limitPct !== undefined ? ` · ${limitPct.toFixed(1)}% of limit` : ""})
                        </span>
                    </div>
                    <div className="explorer-meter-track">
                        <div
                            className={`explorer-meter-fill${heapPct >= 90 ? " danger" : heapPct >= 75 ? " warn" : ""}`}
                            style={{ width: `${heapPct}%` }}
                        />
                    </div>
                </div>
            ) : null}
            {orderedMemRows.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Memory Breakdown</h3>
                    </div>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Metric</th>
                                <th>Value</th>
                            </tr>
                        </thead>
                        <tbody>
                            {orderedMemRows.map(([k, label, v]) => (
                                <tr key={k}>
                                    <td className="explorer-muted">{label}</td>
                                    <td className="explorer-mono">
                                        {typeof v === "number" && k.endsWith("Bytes") ? (
                                            formatMb(v)
                                        ) : (
                                            <StructuredJson value={v} />
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </section>
            ) : null}
            {activeExts.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Active Runtime Extensions ({activeExts.length})</h3>
                    </div>
                    <div className="explorer-cap-pills">
                        {activeExts.map((ext) => (
                            <button
                                className="explorer-cap-pill"
                                key={ext}
                                onClick={() => ctx.navigate(`/extensions/${ext}`)}
                                type="button"
                            >
                                <span className="explorer-dot active" />
                                <span className="explorer-mono">{ext}</span>
                            </button>
                        ))}
                    </div>
                </section>
            ) : null}
        </div>
    );
}
