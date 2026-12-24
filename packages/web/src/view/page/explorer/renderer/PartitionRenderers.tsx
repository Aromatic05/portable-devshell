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
    ActionBanners,
    ActionBtn,
    asRecord,
    asRecords,
    asStrings,
    Banner,
    CellStack,
    CompactInput,
    ConfirmAction,
    CopyButton,
    DataTable,
    encodeUtf8Base64,
    ExplorerSection,
    extractRecords,
    FilterBar,
    formatLocalTime,
    formatMb,
    InlineConfirmButton,
    nonEmptyStr,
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
    const primaryBtn = compact ? "explorer-tonal-btn sm" : "explorer-btn primary";
    const dangerBtn = compact ? "explorer-tonal-btn sm danger" : "explorer-btn danger";
    const variant = compact ? "tonal-sm" : "btn";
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
                    <ActionBtn
                        busy={actions.busyKey === `${name}:restart`}
                        busyLabel="Restarting…"
                        disabled={busy || isDisabled}
                        label="Restart"
                        onClick={() => void actions.runProcess(name, "restart")}
                        variant={variant}
                    />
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
                <ActionBtn
                    busy={actions.busyKey === `${name}:start`}
                    busyLabel="Starting…"
                    disabled={busy || isDisabled}
                    label="Start"
                    onClick={() => void actions.runProcess(name, "start")}
                    primary={!compact}
                    title={isDisabled ? "Enable instance before starting" : undefined}
                    variant={variant}
                />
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
                <ActionBtn
                    active
                    busy={actions.busyKey === `${name}:enable`}
                    busyLabel="Enabling…"
                    disabled={busy}
                    label="Enable"
                    onClick={() => void actions.setEnabled(name, true)}
                />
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
    const snap = asRecord(ctx.stateSnapshot);
    const counts = asRecord(snap?.counts);
    const health = str(snap?.health, "unknown");
    const alerts = Array.isArray(snap?.alerts)
        ? overviewAlerts({ alerts: snap.alerts } as unknown as Parameters<typeof overviewAlerts>[0])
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
                {(
                    [
                        ["/control/server", "Server Controls →"],
                        ["/instances", "Instances →"],
                        ["/extensions", "Extensions →"],
                        ["/config/control", "Config →"],
                    ] as const
                ).map(([path, label]) => (
                    <ActionBtn key={path} label={label} onClick={() => ctx.navigate(path)} />
                ))}
            </div>
            <ExplorerSection title={`Instances (${totalInst})`}>
                <DataTable
                    columns={["Instance", "Runtime", "Daemon / Link", "Action"]}
                    empty="No instances configured."
                    items={instances.instances}
                    keyOf={(inst) => inst.name}
                    renderRow={(inst) => (
                        <>
                            <td className="explorer-mono">{inst.name}</td>
                            <td>
                                <StatusTag status={inst.snapshot.status} />
                            </td>
                            <td className="explorer-muted">
                                {inst.snapshot.daemonState} · {inst.snapshot.connectionState}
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
                                    <ActionBtn
                                        label="Inspect →"
                                        onClick={() => ctx.navigate(`/instances/${inst.name}`)}
                                        variant="link"
                                    />
                                </div>
                            </td>
                        </>
                    )}
                />
            </ExplorerSection>
            <ExplorerSection title={`Active Alerts (${alerts.length})`}>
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
            </ExplorerSection>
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
        const status = asRecord(statusRes);
        const rt = asRecord(runtimeRes);
        return status
            ? {
                  ...status,
                  ...(typeof rt?.uptimeSeconds === "number"
                      ? { uptimeSeconds: rt.uptimeSeconds }
                      : {}),
              }
            : undefined;
    }, [ctx.node.path, ctx.activeSpace.id]);
    const action = useAsyncAction();
    const status = query.data;
    const mem = asRecord(status?.memory);
    const rss = asRecord(mem?.control)?.rssBytes ?? mem?.rssBytes ?? mem?.rss;
    const degradedServices = asStrings(status?.degradedServices);
    const instanceLoadFailures = asRecords(status?.instanceLoadFailures);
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
    const webUrl = nonEmptyStr(asRecord(config.view?.web)?.publicBaseUrl);
    const mcpUrl = nonEmptyStr(asRecord(config.view?.mcp)?.publicBaseUrl);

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
                    { label: "Instances", value: str(status?.instanceCount) },
                    {
                        label: "Sandbox",
                        value: status?.sandboxEnabled === false ? "disabled" : "enabled",
                    },
                    { label: "Memory (RSS)", value: formatMb(rss) },
                ]}
            />
            {runtimeStale ? (
                <Banner tone="warn">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </Banner>
            ) : null}
            {degradedServices.length > 0 ? (
                <Banner tone="warn">Degraded services: {degradedServices.join(", ")}</Banner>
            ) : null}
            {instanceLoadFailures.length > 0 ? (
                <ExplorerSection title={`Instance Load Failures (${instanceLoadFailures.length})`}>
                    <DataTable
                        columns={["Instance", "Error"]}
                        items={instanceLoadFailures}
                        keyOf={(item, idx) => str(item.instance, String(idx))}
                        renderRow={(item) => (
                            <>
                                <td className="explorer-mono">
                                    <ActionBtn
                                        label={str(item.instance)}
                                        onClick={() =>
                                            ctx.navigate(`/config/instances/${str(item.instance)}`)
                                        }
                                        variant="link"
                                    />
                                </td>
                                <td className="explorer-muted">{str(item.message)}</td>
                            </>
                        )}
                    />
                </ExplorerSection>
            ) : null}
            <div className="explorer-action-row">
                <ActionBtn
                    busy={query.loading}
                    busyLabel="Refreshing…"
                    disabled={action.busyKey !== undefined}
                    label="Refresh"
                    onClick={() => void query.reload()}
                />
                <ConfirmAction
                    action={action}
                    actionKey="restart"
                    busyLabel="Restarting…"
                    className="explorer-tonal-btn sm"
                    confirmLabel="Confirm Restart"
                    disabled={ctx.disabled}
                    label="Restart Control"
                    task={() => ctx.invoke(ctx.node.path, "restart", {})}
                />
                <ConfirmAction
                    action={action}
                    actionKey="shutdown"
                    busyLabel="Stopping…"
                    disabled={ctx.disabled}
                    label="Shutdown"
                    task={() => ctx.invoke(ctx.node.path, "shutdown", {})}
                />
                <ActionBtn
                    label="Server Config →"
                    onClick={() => ctx.navigate("/config/control")}
                    variant="link"
                />
                <ActionBtn
                    label="Runtime Diagnostics →"
                    onClick={() => ctx.navigate("/debug/runtime")}
                    variant="link"
                />
            </div>
            <ActionBanners error={action.error ?? query.error} />
            {webUrl || mcpUrl ? (
                <ExplorerSection title="Listeners">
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
                </ExplorerSection>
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
            return asRecords(await ctx.invoke("/instances", "listCleanupDebts", {}));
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
            return !q || inst.name.toLowerCase().includes(q);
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
                    <ActionBtn
                        label="Workspace Envs →"
                        onClick={() => ctx.navigate("/instances/workspace-envs")}
                        variant="link"
                    />
                    {ctx.onConnectDevice ? (
                        <ActionBtn
                            disabled={ctx.disabled}
                            label="Connect device"
                            onClick={ctx.onConnectDevice}
                            variant="tonal"
                        />
                    ) : null}
                    {ctx.onNewInstance ? (
                        <ActionBtn
                            disabled={ctx.disabled}
                            label="New instance"
                            onClick={ctx.onNewInstance}
                            variant="exec"
                        />
                    ) : null}
                </div>
            </div>
            {cleanupDebts.length > 0 ? (
                <ExplorerSection title={`Pending Cleanup Debts (${cleanupDebts.length})`}>
                    <DataTable
                        columns={["Instance", "Provider / Target", "State", "Action"]}
                        items={cleanupDebts}
                        keyOf={(debt, idx) => `${str(debt.instance, String(idx))}:${idx}`}
                        renderRow={(debt, idx) => {
                            const instName = str(debt.instance, String(idx));
                            const st = str(debt.state, "pending");
                            return (
                                <>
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
                                            <ActionBtn
                                                busy={debtAction.busyKey === `retry:${instName}`}
                                                busyLabel="Retrying…"
                                                disabled={
                                                    debtAction.busyKey !== undefined || ctx.disabled
                                                }
                                                label="Retry Cleanup"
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
                                            />
                                        )}
                                    </td>
                                </>
                            );
                        }}
                    />
                </ExplorerSection>
            ) : null}
            <ActionBanners error={debtAction.error} notice={debtAction.notice} />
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
            <ActionBanners error={actions.error} notice={actions.notice} />
            <DataTable
                columns={["Instance", "Type / Link", "Runtime", "Actions"]}
                empty={
                    instances.length === 0
                        ? "No instances configured yet."
                        : "No instances match the current filter."
                }
                items={filtered}
                keyOf={(inst) => inst.name}
                renderRow={(inst) => {
                    const isRunning = inst.snapshot.daemonState === "running";
                    const isDisabled = enabledByName.get(inst.name) === false;
                    const selfManaged = inst.snapshot.reverse?.managementMode === "selfManaged";
                    const worker = workerByName.get(inst.name);
                    const busy = actions.busyKey !== undefined || Boolean(ctx.disabled);
                    return (
                        <>
                            <td>
                                <CellStack
                                    primary={
                                        <ActionBtn
                                            className="explorer-mono"
                                            label={inst.name}
                                            onClick={() => ctx.navigate(`/instances/${inst.name}`)}
                                            variant="link"
                                        />
                                    }
                                    secondary={
                                        isDisabled ? (
                                            <span className="explorer-tag warn">disabled</span>
                                        ) : worker ? (
                                            <span className="explorer-mono">
                                                {worker.platform.os}/{worker.platform.arch} · v
                                                {worker.version}
                                            </span>
                                        ) : undefined
                                    }
                                />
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
                                        <ActionBtn
                                            active
                                            busy={actions.busyKey === `${inst.name}:start`}
                                            busyLabel="Starting…"
                                            disabled={busy || isDisabled}
                                            label="Start"
                                            onClick={() =>
                                                void actions.runProcess(inst.name, "start")
                                            }
                                        />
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
                                    <ActionBtn
                                        label="Details →"
                                        onClick={() => ctx.navigate(`/instances/${inst.name}`)}
                                        variant="link"
                                    />
                                </div>
                            </td>
                        </>
                    );
                }}
            />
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
        return asRecords(res).filter(
            (item) => typeof item.seq === "number" && typeof item.message === "string",
        ) as unknown as InstanceLogEntry[];
    }, [logsPath, ctx.activeSpace.id]);

    useEffect(() => {
        if (!live) return;
        const timer = window.setInterval(() => void query.reload(), 3_000);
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
                return (
                    !q ||
                    `${entry.message} ${entry.source ?? ""} ${entry.toolName ?? ""} ${entry.ctxId ?? ""}`
                        .toLowerCase()
                        .includes(q)
                );
            })
            .reverse();
    }, [entries, search, sourceFilter, streamFilter]);

    const toggleRow = (key: string) =>
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });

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
                <CompactInput
                    ariaLabel="Filter instance logs"
                    className="explorer-stream-search"
                    onChange={(v) => {
                        setSearch(v);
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
                    <ActionBtn
                        busy={query.loading}
                        busyLabel="Loading…"
                        label="Refresh"
                        onClick={() => void query.reload()}
                        variant="tonal"
                    />
                </div>
            </div>
            <ActionBanners error={query.error} />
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
}): { label: string; tone: "active" | "disabled" | "failed" | "ready" } {
    const state = typeof record.state === "string" ? record.state : undefined;
    if (record.failure !== undefined || state === "failed" || record.status === "error") {
        return { label: "Failed", tone: "failed" };
    }
    if (record.enabled === false) return { label: "Disabled", tone: "disabled" };
    if (state === "installed") return { label: "Ready (lazy)", tone: "ready" };
    return { label: "Active", tone: "active" };
}

function matchesInstalledExtensionQuery(
    record: { failure?: { message?: string }; id: string; name?: string; state?: string },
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
    return (
        !query ||
        [entry.id, entry.name, entry.category, entry.description]
            .join(" ")
            .toLowerCase()
            .includes(query)
    );
}

export function ExtensionsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const extDomain = useDomainSnapshot(domains.extension);
    const isRootSpace = ctx.activeSpace.kind === "root";
    const useDomain = isRootSpace;
    const rpcQuery = useRpcQuery(
        async () => extractRecords(await ctx.invoke("/extensions", "list", {}), "extensions"),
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

    const filtered = useMemo(
        () =>
            items.filter((ext) => {
                const enabled = ext.enabled !== false;
                if (filter === "enabled" && !enabled) return false;
                if (filter === "disabled" && enabled) return false;
                if (filter === "failed" && !isFailed(ext)) return false;
                return matchesInstalledExtensionQuery(
                    {
                        failure: readFailure(ext),
                        id: str(ext.id, ""),
                        name: typeof ext.name === "string" ? ext.name : undefined,
                        state: typeof ext.state === "string" ? ext.state : undefined,
                    },
                    normalizedQuery,
                );
            }),
        [filter, items, normalizedQuery],
    );

    const sortById = (arr: typeof filtered) =>
        [...arr].sort((a, b) => str(a.id, "").localeCompare(str(b.id, "")));
    const optionalItems = useMemo(
        () => sortById(filtered.filter((e) => !isBuiltinExtensionId(str(e.id, "")))),
        [filtered],
    );
    const builtinItems = useMemo(
        () => sortById(filtered.filter((e) => isBuiltinExtensionId(str(e.id, "")))),
        [filtered],
    );
    const availableOfficial = useMemo(
        () =>
            isRootSpace && (filter === "all" || filter === "enabled")
                ? OFFICIAL_EXTENSION_CATALOG.filter(
                      (entry) =>
                          !installedIds.has(entry.id) &&
                          matchesOfficialCatalogQuery(entry, normalizedQuery),
                  )
                : [],
        [filter, installedIds, isRootSpace, normalizedQuery],
    );
    const builtinExpanded =
        showBuiltin || normalizedQuery.length > 0 || builtinItems.some(isFailed);

    async function handleRefresh(): Promise<void> {
        if (ctx.disabled || refreshing) return;
        setRefreshing(true);
        setFeedback(undefined);
        try {
            if (useDomain) await domains.extension.refreshCatalogs();
            else await rpcQuery.reload();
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
            setFeedback(
                typeof formatResult === "string"
                    ? { kind: "notice", text: formatResult }
                    : formatResult(result),
            );
            setPendingRemoval(undefined);
            await ctx.refresh();
            if (!useDomain) await rpcQuery.reload();
        } catch (error) {
            setFeedback({ kind: "error", text: Errors.message(error) });
        } finally {
            setBusyId(undefined);
        }
    }

    const runExtOp = (op: "disable" | "enable" | "reload", id: string) => {
        const past = op === "reload" ? "Reloaded" : op === "disable" ? "Disabled" : "Enabled";
        return runMutation(
            `${op}:${id}`,
            async () => {
                if (useDomain) await domains.extension[op](id);
                else await ctx.invoke("/extensions", op, { extensionId: id });
            },
            `${past} extension "${id}".`,
        );
    };

    const openExtensionPage = (pageId: string) => {
        if (ctx.navigateRoute) ctx.navigateRoute({ id: pageId, page: "extension" });
        else window.location.hash = webRouteHref({ id: pageId, page: "extension" });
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
                    const extSecretSlots = asRecords(extRec.secretSlots);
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
                                    <ActionBtn
                                        className="explorer-ext-name"
                                        label={name}
                                        onClick={() => ctx.navigate(`/extensions/${id}`)}
                                        variant="link"
                                    />
                                    {name !== id ? (
                                        <code className="explorer-ext-id">{id}</code>
                                    ) : null}
                                    {selectedGeneration ? (
                                        <span className="explorer-ext-gen explorer-mono">
                                            {selectedGeneration.slice(0, 12)}
                                        </span>
                                    ) : null}
                                </div>
                                {catalog?.description ? (
                                    <p className="explorer-ext-sub">{catalog.description}</p>
                                ) : null}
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
                                {failure ? (
                                    <p className="explorer-ext-error" role="alert">
                                        {failure.message}
                                    </p>
                                ) : null}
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
                                        <ActionBtn
                                            disabled={ctx.disabled}
                                            label="Configure"
                                            onClick={() => ctx.navigate(`/extensions/${id}`)}
                                        />
                                    ) : null}
                                    {webPages.map((page) => (
                                        <ActionBtn
                                            disabled={ctx.disabled}
                                            key={`page:${page.id}`}
                                            label={`Open ${page.title}`}
                                            onClick={() => openExtensionPage(page.id)}
                                        />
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
                                            <ActionBtn
                                                busy={busyId === `reload:${id}`}
                                                busyLabel="Reloading…"
                                                disabled={ctx.disabled || isBusy}
                                                label="Reload"
                                                onClick={() => void runExtOp("reload", id)}
                                            />
                                            {id === "comment" ? null : (
                                                <ActionBtn
                                                    busy={busyId === `disable:${id}`}
                                                    busyLabel="Disabling…"
                                                    disabled={ctx.disabled || isBusy}
                                                    label="Disable"
                                                    onClick={() => void runExtOp("disable", id)}
                                                />
                                            )}
                                        </>
                                    ) : (
                                        <ActionBtn
                                            busy={busyId === `enable:${id}`}
                                            busyLabel="Enabling…"
                                            className="sm"
                                            disabled={ctx.disabled || isBusy}
                                            label="Enable"
                                            onClick={() => void runExtOp("enable", id)}
                                            variant="exec"
                                        />
                                    )}
                                    {builtin ? null : (
                                        <>
                                            <ActionBtn
                                                danger
                                                disabled={ctx.disabled || isBusy}
                                                label="Remove"
                                                onClick={() =>
                                                    setPendingRemoval({
                                                        extensionId: id,
                                                        name,
                                                        purge: false,
                                                    })
                                                }
                                            />
                                            <ActionBtn
                                                danger
                                                disabled={ctx.disabled || isBusy}
                                                label="Purge"
                                                onClick={() =>
                                                    setPendingRemoval({
                                                        extensionId: id,
                                                        name,
                                                        purge: true,
                                                    })
                                                }
                                            />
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
                <ActionBtn
                    busy={refreshing}
                    busyLabel="Refreshing…"
                    disabled={ctx.disabled || busyId !== undefined}
                    label="Refresh"
                    onClick={() => void handleRefresh()}
                    variant="tonal"
                />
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

            {feedback ? (
                <Banner tone={feedback.kind === "error" ? "deny" : "allow"}>{feedback.text}</Banner>
            ) : null}
            <ActionBanners error={extDomain.extensionsFailure?.message} />
            <ActionBanners error={rpcQuery.error} />

            {failedExtensions.length > 0 ? (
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
                            return (
                                <li key={id}>
                                    <span>
                                        <code>{id}</code>:{" "}
                                        {readFailure(record)?.message ?? "Runtime faulted."}
                                    </span>
                                    <ActionBtn
                                        busy={busyId === `reload:${id}`}
                                        busyLabel="Reloading…"
                                        disabled={ctx.disabled || busyId !== undefined}
                                        label="Reload"
                                        onClick={() => void runExtOp("reload", id)}
                                    />
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ) : null}

            {!useDomain && rpcQuery.loading && items.length === 0 ? (
                <p className="explorer-empty-hint">Loading extensions…</p>
            ) : (
                <>
                    <ExplorerSection flat title={`Installed Extensions (${optionalItems.length})`}>
                        {optionalItems.length === 0 ? (
                            <p className="explorer-empty-hint">
                                {normalizedQuery.length > 0
                                    ? "No installed extensions match this filter."
                                    : "No optional extensions installed yet. Install one from Official Extensions below."}
                            </p>
                        ) : (
                            renderExtTable(optionalItems, false)
                        )}
                    </ExplorerSection>

                    {isRootSpace ? (
                        <ExplorerSection
                            flat
                            title={`Official Extensions (${availableOfficial.length})`}
                        >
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
                                                        <ActionBtn
                                                            busy={busyId === `install:${entry.id}`}
                                                            busyLabel="Installing…"
                                                            className="sm"
                                                            disabled={
                                                                ctx.disabled || busyId !== undefined
                                                            }
                                                            label="Install"
                                                            onClick={() =>
                                                                void runMutation(
                                                                    `install:${entry.id}`,
                                                                    () =>
                                                                        domains.extension.installFromCatalog(
                                                                            entry.id as OfficialExtensionId,
                                                                        ),
                                                                    (result) => {
                                                                        const rt =
                                                                            result.runtimeInstall;
                                                                        if (
                                                                            rt?.status === "skipped"
                                                                        ) {
                                                                            return {
                                                                                kind: "error",
                                                                                text: `Installed "${entry.id}", but runtime install was skipped (${rt.reason ?? "unknown error"}). ${rt.hint ?? ""}`.trim(),
                                                                            };
                                                                        }
                                                                        if (
                                                                            rt?.status ===
                                                                            "on-demand"
                                                                        ) {
                                                                            return {
                                                                                kind: "notice",
                                                                                text: `Installed official extension "${entry.id}". ${rt.hint ?? ""}`.trim(),
                                                                            };
                                                                        }
                                                                        return {
                                                                            kind: "notice",
                                                                            text:
                                                                                rt?.status ===
                                                                                "installed"
                                                                                    ? `Installed official extension "${entry.id}" and its runtime.`
                                                                                    : `Installed official extension "${entry.id}".`,
                                                                        };
                                                                    },
                                                                )
                                                            }
                                                            variant="exec"
                                                        />
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </ExplorerSection>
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

            {pendingRemoval ? (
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
            ) : null}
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

const compactHash = (value: string) =>
    value.length > 30 ? `${value.slice(0, 16)}…${value.slice(-8)}` : value;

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

const optStr = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
const optNum = (v: unknown) => (typeof v === "number" ? v : undefined);

function parseAccessEndpoints(raw: JsonValue | undefined): AccessEndpointRow[] {
    return asRecords(raw)
        .filter((item) => typeof item.id === "string")
        .map((item) => ({
            arguments: Array.isArray(item.arguments) ? asStrings(item.arguments) : undefined,
            binary: optStr(item.binary),
            enabled: item.enabled !== false,
            error: optStr(item.error),
            hasToken: item.hasToken === true,
            host: optStr(item.host),
            id: item.id as string,
            identityFile: optStr(item.identityFile),
            options: Array.isArray(item.options) ? asStrings(item.options) : undefined,
            origin: optStr(item.origin),
            port: optNum(item.port),
            provider: str(item.provider, "unknown"),
            publicUrl: optStr(item.publicUrl),
            remoteBindHost: optStr(item.remoteBindHost),
            remotePort: optNum(item.remotePort),
            serverHost: optStr(item.serverHost),
            serverPort: optNum(item.serverPort),
            state: str(item.state, item.enabled === false ? "disabled" : "waiting"),
            target: str(item.target, "mcp"),
            tokenSecret: optStr(item.tokenSecret),
            user: optStr(item.user),
        }));
}

interface EndpointFormState {
    binary: string;
    editingHasToken: boolean;
    enabled: boolean;
    endpointId: string;
    extraArgs: string;
    host: string;
    identityFile: string;
    provider: "cloudflared" | "frp" | "ssh";
    publicUrl: string;
    remoteBindHost: string;
    remotePort: string;
    serverHost: string;
    serverPort: string;
    sshOptions: string;
    sshPort: string;
    target: "mcp" | "web";
    token: string;
    tokenSecret: string;
    user: string;
}

const DEFAULT_ENDPOINT_FORM: EndpointFormState = {
    binary: "",
    editingHasToken: false,
    enabled: true,
    endpointId: "",
    extraArgs: "",
    host: "",
    identityFile: "",
    provider: "cloudflared",
    publicUrl: "",
    remoteBindHost: "127.0.0.1",
    remotePort: "",
    serverHost: "",
    serverPort: "7000",
    sshOptions: "",
    sshPort: "22",
    target: "mcp",
    token: "",
    tokenSecret: "",
    user: "",
};

type EndpointStringKey = {
    [K in keyof EndpointFormState]: EndpointFormState[K] extends string ? K : never;
}[keyof EndpointFormState];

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
    const [form, setForm] = useState<EndpointFormState>(DEFAULT_ENDPOINT_FORM);

    const setField = <K extends keyof EndpointFormState>(k: K, v: EndpointFormState[K]) =>
        setForm((prev) => ({ ...prev, [k]: v }));

    const handleProviderChange = (next: "cloudflared" | "frp" | "ssh") =>
        setForm((prev) => ({
            ...DEFAULT_ENDPOINT_FORM,
            binary: prev.binary,
            enabled: prev.enabled,
            endpointId: prev.endpointId,
            provider: next,
            publicUrl: prev.publicUrl,
            target: prev.target,
        }));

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
            return (
                !needle ||
                [r.id, r.provider, r.target, r.state, r.origin, r.publicUrl, r.error]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase()
                    .includes(needle)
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
        const id = form.endpointId.trim();
        if (!id) return;
        const parsedArgs = form.extraArgs
            .split(/\s+/u)
            .map((s) => s.trim())
            .filter(Boolean);
        const parsedOpts = form.sshOptions
            .split(/\r?\n/u)
            .map((s) => s.trim())
            .filter(Boolean);
        const base: Record<string, JsonValue> = {
            enabled: form.enabled,
            id,
            provider: form.provider,
            target: form.target,
            ...(form.binary.trim() ? { binary: form.binary.trim() } : {}),
            ...(form.provider !== "ssh" && parsedArgs.length > 0 ? { arguments: parsedArgs } : {}),
            ...(form.publicUrl.trim() ? { publicUrl: form.publicUrl.trim() } : {}),
        };
        const tokenFields: Record<string, JsonValue> = form.token.trim()
            ? { token: form.token.trim() }
            : form.tokenSecret.trim()
              ? { tokenSecret: form.tokenSecret.trim() }
              : {};
        let payload: Record<string, JsonValue>;
        if (form.provider === "cloudflared") {
            payload = { ...base, ...tokenFields };
        } else if (form.provider === "ssh") {
            const parsedPort = Number(form.sshPort);
            payload = {
                ...base,
                host: form.host.trim(),
                ...(form.identityFile.trim() ? { identityFile: form.identityFile.trim() } : {}),
                ...(parsedOpts.length > 0 ? { options: parsedOpts } : {}),
                ...(Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
                    ? { port: parsedPort }
                    : {}),
                ...(form.remoteBindHost.trim()
                    ? { remoteBindHost: form.remoteBindHost.trim() }
                    : {}),
                remotePort: Number(form.remotePort),
                ...(form.user.trim() ? { user: form.user.trim() } : {}),
            };
        } else {
            payload = {
                ...base,
                ...tokenFields,
                remotePort: Number(form.remotePort),
                serverHost: form.serverHost.trim(),
                serverPort: Number(form.serverPort),
            };
        }
        void action.run(
            "upsert",
            async () => {
                await ctx.invoke(ACCESS_EXTENSION_PATH, "set", payload);
                setForm(DEFAULT_ENDPOINT_FORM);
                setShowAdd(false);
                await query.reload();
                await ctx.refresh();
            },
            `Saved access endpoint "${id}".`,
        );
    };

    const startEditRow = (row: AccessEndpointRow) => {
        setForm({
            ...DEFAULT_ENDPOINT_FORM,
            binary: row.binary ?? "",
            editingHasToken: row.hasToken === true,
            enabled: row.enabled,
            endpointId: row.id,
            extraArgs: row.arguments?.join(" ") ?? "",
            host: row.host ?? "",
            identityFile: row.identityFile ?? "",
            provider:
                row.provider === "cloudflared" || row.provider === "ssh" || row.provider === "frp"
                    ? row.provider
                    : "cloudflared",
            publicUrl: row.publicUrl ?? "",
            remoteBindHost: row.remoteBindHost ?? "127.0.0.1",
            remotePort: row.remotePort !== undefined ? String(row.remotePort) : "",
            serverHost: row.serverHost ?? "",
            serverPort: row.serverPort !== undefined ? String(row.serverPort) : "7000",
            sshOptions: row.options?.join("\n") ?? "",
            sshPort: row.port !== undefined ? String(row.port) : "22",
            target: row.target === "mcp" || row.target === "web" ? row.target : "mcp",
            tokenSecret: row.tokenSecret ?? "",
            user: row.user ?? "",
        });
        setShowAdd(true);
    };

    const validPort = (s: string) => Number(s) >= 1 && Number(s) <= 65535;
    const canSubmitAdd =
        form.endpointId.trim().length > 0 &&
        (form.provider === "cloudflared"
            ? form.token.trim().length > 0 ||
              form.tokenSecret.trim().length > 0 ||
              form.editingHasToken
            : form.provider === "ssh"
              ? form.host.trim().length > 0 && validPort(form.remotePort)
              : form.serverHost.trim().length > 0 &&
                validPort(form.serverPort) &&
                validPort(form.remotePort));

    const renderInputField = (
        key: EndpointStringKey,
        label: string,
        opts?: { autoComplete?: string; placeholder?: string; type?: string },
    ) => (
        <label className="explorer-config-field" key={key}>
            <span>{label}</span>
            <input
                autoComplete={opts?.autoComplete}
                onChange={(e) => setField(key, e.target.value)}
                placeholder={opts?.placeholder}
                type={opts?.type ?? "text"}
                value={form[key]}
            />
        </label>
    );

    const providerFields: readonly [
        EndpointStringKey,
        string,
        { autoComplete?: string; placeholder?: string; type?: string }?,
    ][] =
        form.provider === "cloudflared"
            ? [
                  [
                      "token",
                      `Tunnel Token${form.editingHasToken ? " (leave blank to keep existing)" : ""}`,
                      {
                          autoComplete: "off",
                          placeholder: form.editingHasToken
                              ? "Stored token retained unless changed"
                              : "Cloudflare tunnel token",
                          type: "password",
                      },
                  ],
                  [
                      "tokenSecret",
                      "Token Secret Slot (optional)",
                      { placeholder: "e.g. cloudflaredToken" },
                  ],
              ]
            : form.provider === "ssh"
              ? [
                    ["host", "SSH Host", { placeholder: "gateway.example.com" }],
                    ["user", "SSH User", { placeholder: "optional" }],
                    ["sshPort", "SSH Port", { type: "number" }],
                    ["remoteBindHost", "Remote Bind Host"],
                    ["remotePort", "Remote Port", { placeholder: "8443", type: "number" }],
                ]
              : [
                    ["serverHost", "Server Host", { placeholder: "frp.example.com" }],
                    ["serverPort", "Server Port", { type: "number" }],
                    ["remotePort", "Remote Port", { placeholder: "8443", type: "number" }],
                    [
                        "token",
                        `Auth Token (optional${form.editingHasToken ? ", leave blank to keep existing" : ""})`,
                        {
                            autoComplete: "off",
                            placeholder: form.editingHasToken
                                ? "Stored token retained unless changed"
                                : undefined,
                            type: "password",
                        },
                    ],
                    [
                        "tokenSecret",
                        "Token Secret Slot (optional)",
                        { placeholder: "e.g. frpToken" },
                    ],
                ];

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
                    <ActionBtn
                        active={showAdd}
                        disabled={ctx.disabled || action.busyKey !== undefined}
                        label={showAdd ? "Close Form" : "+ Add Endpoint"}
                        onClick={() => {
                            setForm(DEFAULT_ENDPOINT_FORM);
                            setShowAdd((v) => !v);
                        }}
                    />
                    <ActionBtn
                        busy={action.busyKey === "reload"}
                        busyLabel="Reloading…"
                        disabled={ctx.disabled || action.busyKey !== undefined}
                        label="Reload"
                        onClick={() =>
                            void runEndpointOp(
                                "reload",
                                "reload",
                                undefined,
                                "Reloaded access endpoints.",
                            )
                        }
                    />
                    <ActionBtn
                        busy={query.loading}
                        busyLabel="Refreshing…"
                        disabled={action.busyKey !== undefined}
                        label="Refresh"
                        onClick={() => void query.reload()}
                    />
                    {!embedded ? (
                        <ActionBtn
                            label="Edit Config →"
                            onClick={() => ctx.navigate(configPath)}
                            variant="link"
                        />
                    ) : null}
                </div>
            </div>

            <ActionBanners error={action.error} notice={action.notice} />
            <ActionBanners error={query.error} />

            {showAdd ? (
                <ExplorerSection title="Configure Remote Access Endpoint">
                    <div className="explorer-access-upsert-grid">
                        {renderInputField("endpointId", "Endpoint ID", {
                            placeholder: "cloudflare-mcp",
                        })}
                        <label className="explorer-config-field">
                            <span>Provider</span>
                            <select
                                onChange={(e) =>
                                    handleProviderChange(
                                        e.target.value as "cloudflared" | "frp" | "ssh",
                                    )
                                }
                                value={form.provider}
                            >
                                <option value="cloudflared">cloudflared</option>
                                <option value="ssh">ssh</option>
                                <option value="frp">frp</option>
                            </select>
                        </label>
                        <label className="explorer-config-field">
                            <span>Target</span>
                            <select
                                onChange={(e) =>
                                    setField("target", e.target.value as "mcp" | "web")
                                }
                                value={form.target}
                            >
                                <option value="mcp">mcp</option>
                                <option value="web">web</option>
                            </select>
                        </label>
                        {providerFields.map(([k, lbl, opts]) => renderInputField(k, lbl, opts))}
                        {renderInputField("publicUrl", "Public URL (optional)", {
                            placeholder: "https://mcp.example.com",
                            type: "url",
                        })}
                    </div>
                    <details className="explorer-collapsible-section">
                        <summary className="explorer-collapsible-summary">
                            <span>Advanced options (binary, arguments, SSH identity/options)</span>
                        </summary>
                        <div className="explorer-collapsible-body explorer-access-upsert-grid">
                            {renderInputField("binary", "Binary path (optional)", {
                                placeholder: "cloudflared / ssh / frpc",
                            })}
                            {form.provider !== "ssh"
                                ? renderInputField(
                                      "extraArgs",
                                      "Extra arguments (space-separated)",
                                      { placeholder: "--protocol http2" },
                                  )
                                : null}
                            {form.provider === "ssh" ? (
                                <>
                                    {renderInputField("identityFile", "Identity file", {
                                        placeholder: "~/.ssh/id_ed25519",
                                    })}
                                    <label className="explorer-config-field">
                                        <span>SSH options (one per line)</span>
                                        <textarea
                                            className="explorer-try-textarea"
                                            onChange={(e) => setField("sshOptions", e.target.value)}
                                            placeholder="ServerAliveInterval=30"
                                            rows={2}
                                            value={form.sshOptions}
                                        />
                                    </label>
                                </>
                            ) : null}
                        </div>
                    </details>
                    <div className="explorer-action-row">
                        <label className="explorer-config-switch-row">
                            <input
                                checked={form.enabled}
                                onChange={(e) => setField("enabled", e.target.checked)}
                                type="checkbox"
                            />
                            <span>Enable immediately</span>
                        </label>
                        <ActionBtn
                            busy={action.busyKey === "upsert"}
                            busyLabel="Saving…"
                            className="sm"
                            disabled={ctx.disabled || !canSubmitAdd}
                            label="Save Endpoint"
                            onClick={handleUpsert}
                            variant="exec"
                        />
                    </div>
                </ExplorerSection>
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

            <ExplorerSection flat title={`Remote Access Endpoints (${filtered.length})`}>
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
                                {[
                                    "Endpoint",
                                    "Provider",
                                    "Target",
                                    "State",
                                    "Service URL",
                                    "Public URL",
                                    "Error",
                                    "Actions",
                                ].map((h) => (
                                    <th key={h}>{h}</th>
                                ))}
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
                                                <ActionBtn
                                                    disabled={ctx.disabled || busy}
                                                    label="Edit"
                                                    onClick={() => startEditRow(row)}
                                                />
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
                                                    <ActionBtn
                                                        busy={action.busyKey === `toggle:${row.id}`}
                                                        busyLabel="Enabling…"
                                                        className="sm"
                                                        disabled={ctx.disabled || busy}
                                                        label="Enable"
                                                        onClick={() =>
                                                            void runEndpointOp(
                                                                `toggle:${row.id}`,
                                                                "enable",
                                                                { id: row.id },
                                                                `Enabled endpoint "${row.id}".`,
                                                            )
                                                        }
                                                        variant="exec"
                                                    />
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
            </ExplorerSection>
        </div>
    );
}

const EXT_HIDDEN_META_KEYS = new Set([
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
]);

export function ExtensionDetailView({
    ctx,
    customTab,
}: {
    ctx: ExplorerNodeContext;
    customTab?: { readonly label: string; readonly render: () => ReactNode };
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

    useEffect(() => setSubTab(customTab ? "custom" : "runtime"), [customTab?.label, extId]);

    const metaQuery = useRpcQuery(async () => {
        const res = asRecord(await ctx.invoke("/extensions", "get", { extensionId: extId }));
        return res && (typeof res.id === "string" || typeof res.state === "string")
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
    const configTarget =
        record?.hasConfig === true
            ? typeof record.configPath === "string"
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
        const verb = {
            disable: "Disabled",
            enable: "Enabled",
            reload: "Reloaded",
            remove: "Removed",
        }[method];
        return action.run(
            method,
            async () => {
                await ctx.invoke("/extensions", method, {
                    extensionId: extId,
                    ...(method === "disable" && cascadeDisable ? { cascade: true } : {}),
                    ...(method === "remove" && purgeRemove ? { purge: true } : {}),
                });
                await ctx.refresh();
                if (method === "remove") ctx.navigate("/extensions");
                else await metaQuery.reload();
            },
            `${verb} ${extId}.`,
        );
    };

    const failure = asRecord(record?.failure);
    const contributions =
        record && Input.isRecord(record.contributions)
            ? Object.entries(record.contributions).filter(
                  ([, items]) => Array.isArray(items) && items.length > 0,
              )
            : [];
    const secretSlots = asRecords(record?.secretSlots);
    const assets = asRecord(record?.assets);
    const assetBundles = asRecords(assets?.bundles);
    const extraEntries = record
        ? Object.entries(record).filter(([k]) => !EXT_HIDDEN_META_KEYS.has(k))
        : [];
    const builtin = isBuiltinExtensionId(extId);
    const catalog = findOfficialExtensionById(extId);
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "State", value: <StatusTag status={extState} /> },
                    { label: "Type", value: builtin ? "Built-in" : "Installed" },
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
                <Banner tone="deny">
                    <strong>Runtime failure</strong> — {str(failure.message)}
                </Banner>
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
                            disabled={busy}
                            isBusy={action.busyKey === "disable"}
                            label={customTab ? "Disable Extension" : "Disable"}
                            onConfirm={() => void act("disable")}
                        />
                    )
                ) : (
                    <ActionBtn
                        active
                        busy={action.busyKey === "enable"}
                        busyLabel="Enabling…"
                        disabled={busy}
                        label={customTab ? "Enable Extension" : "Enable"}
                        onClick={() => void act("enable")}
                    />
                )}
                <ActionBtn
                    busy={action.busyKey === "reload"}
                    busyLabel="Reloading…"
                    disabled={busy}
                    label={customTab ? "Reload Extension" : "Reload"}
                    onClick={() => void act("reload")}
                />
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
                        disabled={busy}
                        isBusy={action.busyKey === "remove"}
                        label={customTab ? "Remove Extension" : "Remove"}
                        onConfirm={() => void act("remove")}
                    />
                ) : null}
                {configTarget ? (
                    <ActionBtn
                        label="Edit Config →"
                        onClick={() => ctx.navigate(configTarget)}
                        variant="link"
                    />
                ) : null}
            </div>
            {metaQuery.error && !record && !customTab ? (
                <Banner tone="warn">
                    Extension lifecycle metadata unavailable: {metaQuery.error}
                </Banner>
            ) : null}
            <ActionBanners error={action.error} notice={action.notice} />

            {customTab ? (
                <div aria-label="Extension sub-views" className="explorer-chips" role="tablist">
                    {(
                        [
                            ["custom", customTab.label],
                            ["runtime", "Extension & Runtime"],
                        ] as const
                    ).map(([id, lbl]) => (
                        <button
                            aria-selected={subTab === id}
                            className={`explorer-toggle-chip${subTab === id ? " active" : ""}`}
                            key={id}
                            onClick={() => setSubTab(id)}
                            role="tab"
                            type="button"
                        >
                            {lbl}
                        </button>
                    ))}
                </div>
            ) : null}

            {customTab && subTab === "custom" ? (
                customTab.render()
            ) : (
                <>
                    {contributions.length > 0 ? (
                        <ExplorerSection
                            title={`Extension Point Contributions (${contributions.length} points)`}
                        >
                            <DataTable
                                columns={["Extension Point", "Contributions"]}
                                items={contributions}
                                keyOf={([point]) => point}
                                renderRow={([point, items]) => (
                                    <>
                                        <td className="explorer-mono">{point}</td>
                                        <td>
                                            <div className="explorer-cap-pills">
                                                {(items as JsonValue[]).map((item, idx) => {
                                                    const rec = asRecord(item);
                                                    const id = str(rec?.id ?? item, String(idx));
                                                    const scope =
                                                        typeof rec?.scopeLevel === "string"
                                                            ? rec.scopeLevel
                                                            : undefined;
                                                    return (
                                                        <span
                                                            className="explorer-tag neutral explorer-mono"
                                                            key={`${point}:${id}:${idx}`}
                                                            title={
                                                                typeof rec?.summary === "string"
                                                                    ? rec.summary
                                                                    : undefined
                                                            }
                                                        >
                                                            {id}
                                                            {scope ? ` (${scope})` : ""}
                                                        </span>
                                                    );
                                                })}
                                            </div>
                                        </td>
                                    </>
                                )}
                            />
                        </ExplorerSection>
                    ) : null}

                    {secretSlots.length > 0 ? (
                        <ExplorerSection
                            actions={
                                <ActionBtn
                                    label="Open Secret Vault →"
                                    onClick={() => ctx.navigate("/control/secret")}
                                    variant="link"
                                />
                            }
                            title={`Secret Slots (${secretSlots.length})`}
                        >
                            {slotEditor ? (
                                <div className="explorer-card-panel explorer-inline-form">
                                    <span className="explorer-mono">{slotEditor.key}</span>
                                    <CompactInput
                                        ariaLabel={`Secret value for ${slotEditor.key}`}
                                        onChange={setSlotValue}
                                        placeholder="Enter secret value"
                                        type="password"
                                        value={slotValue}
                                    />
                                    <ActionBtn
                                        className="sm"
                                        disabled={!slotValue || busy}
                                        label="Save Slot"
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
                                        variant="exec"
                                    />
                                    <ActionBtn
                                        label="Cancel"
                                        onClick={() => {
                                            setSlotEditor(undefined);
                                            setSlotValue("");
                                        }}
                                    />
                                </div>
                            ) : null}
                            <DataTable
                                columns={["Key", "Summary", "Status", "Action"]}
                                items={secretSlots}
                                keyOf={(slot) => str(slot.key, "")}
                                renderRow={(slot) => {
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
                                        <>
                                            <td className="explorer-mono">{key}</td>
                                            <td className="explorer-muted">
                                                {str(slot.summary)}
                                                {slot.optional === true ? " (optional)" : ""}
                                            </td>
                                            <td>
                                                <StatusTag
                                                    label={configured ? "configured" : "missing"}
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
                                                <ActionBtn
                                                    disabled={ctx.disabled}
                                                    label={configured ? "Update" : "Configure"}
                                                    onClick={() => {
                                                        setSlotEditor({
                                                            key,
                                                            scope: `extension:${extId}`,
                                                            visibility,
                                                        });
                                                        setSlotValue("");
                                                    }}
                                                />
                                            </td>
                                        </>
                                    );
                                }}
                            />
                        </ExplorerSection>
                    ) : null}

                    {assets?.declared === true || assetBundles.length > 0 ? (
                        <ExplorerSection
                            title={`Assets (${assetBundles.length} bundle${assetBundles.length === 1 ? "" : "s"})`}
                        >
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
                        </ExplorerSection>
                    ) : null}

                    <ExplorerSection title={`Mounted Capabilities (${mountedCaps.length})`}>
                        {mountedCaps.length === 0 ? (
                            <p className="explorer-empty-hint">
                                No runtime capability objects are currently mounted for {extId}.
                            </p>
                        ) : (
                            <div className="explorer-cap-pills">
                                {mountedCaps.map((cap) => (
                                    <ActionBtn
                                        key={cap.path}
                                        onClick={() => ctx.navigate(cap.path)}
                                        title={`Open ${cap.path}`}
                                        variant="pill"
                                    >
                                        <span className={`explorer-dot ${cap.status}`} />
                                        <span className="explorer-tag neutral">{cap.scope}</span>
                                        <span>{cap.label}</span>
                                        <span className="explorer-muted">→</span>
                                    </ActionBtn>
                                ))}
                            </div>
                        )}
                    </ExplorerSection>

                    {webPages.length > 0 || webApps.length > 0 ? (
                        <ExplorerSection title="Extension Pages">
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
                        </ExplorerSection>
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
                                <DataTable
                                    columns={["Field", "Value"]}
                                    items={extraEntries}
                                    keyOf={([k]) => k}
                                    renderRow={([k, v]) => (
                                        <>
                                            <td className="explorer-muted">
                                                {EXT_FIELD_LABELS[k] ?? k}
                                            </td>
                                            <td>
                                                {typeof v === "string" && v.length > 30 ? (
                                                    <div className="explorer-inline-form">
                                                        <code className="explorer-mono" title={v}>
                                                            {compactHash(v)}
                                                        </code>
                                                        <CopyButton value={v} />
                                                    </div>
                                                ) : Array.isArray(v) && v.length === 0 ? (
                                                    <span className="explorer-muted">None</span>
                                                ) : (
                                                    <StructuredJson value={v} />
                                                )}
                                            </td>
                                        </>
                                    )}
                                />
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
            return (
                !q ||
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
                    onFilterChange={(next) => setStatusFilter(next)}
                    onQueryChange={setSearch}
                    placeholder="Filter by context ID or instance…"
                    query={search}
                />
            ) : null}
            <ActionBanners error={action.error} notice={action.notice} />
            <DataTable
                columns={["Context", "Instances", "Updated", "Status", "Actions"]}
                empty={
                    contexts.length === 0
                        ? "No active contexts. Persistent execution contexts created by agents or CLI sessions appear here."
                        : "No contexts match the current filter."
                }
                items={filtered}
                keyOf={(c) => c.ctxId}
                renderRow={(c) => {
                    const updated = formatLocalTime(c.lastAccessedAt ?? c.createdAt);
                    const shortId =
                        c.ctxId.length > 22
                            ? `${c.ctxId.slice(0, 14)}…${c.ctxId.slice(-4)}`
                            : c.ctxId;
                    return (
                        <>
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
                                    <ActionBtn
                                        label="Open →"
                                        onClick={() => ctx.navigate(`/contexts/${c.ctxId}`)}
                                        variant="link"
                                    />
                                    <ActionBtn
                                        disabled={action.busyKey !== undefined || ctx.disabled}
                                        label="Renew"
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
                                    />
                                    {c.status === "active" ? (
                                        <ConfirmAction
                                            action={action}
                                            actionKey={`disable:${c.ctxId}`}
                                            busyLabel="Disabling…"
                                            disabled={ctx.disabled}
                                            label="Disable"
                                            notice={`Disabled ${shortId}.`}
                                            task={async () => {
                                                await ctx.invoke("/contexts", "disable", {
                                                    ctxId: c.ctxId,
                                                });
                                                await ctx.refresh();
                                            }}
                                        />
                                    ) : null}
                                </div>
                            </td>
                        </>
                    );
                }}
            />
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

    const query = useRpcQuery(
        async () =>
            extractRecords(await ctx.invoke("/network/reverse", "listInvites", {}), "invites"),
        [ctx.activeSpace.id],
    );

    const unavailable = Boolean(query.error?.toLowerCase().includes("not available"));
    const invites = query.data ?? [];
    const controllerUrl = nonEmptyStr(asRecord(config.view?.mcp)?.publicBaseUrl);
    const busy = action.busyKey !== undefined || ctx.disabled;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Reverse Management", value: unavailable ? "Disabled" : "Enabled" },
                    { label: "Active Invites", value: invites.length },
                ]}
            />
            {unavailable ? (
                <Banner className="explorer-banner-row" tone="warn">
                    <span>
                        Reverse connection management is disabled on this server. Enable it in
                        network configuration to issue remote worker invites.
                    </span>
                    <ActionBtn
                        label="Configure Network →"
                        onClick={() => ctx.navigate("/config/network")}
                    />
                </Banner>
            ) : (
                <>
                    <div className="explorer-inline-form">
                        <CompactInput
                            ariaLabel="Invite label"
                            disabled={busy}
                            onChange={setLabel}
                            placeholder="Optional invite label (e.g. macbook)"
                            value={label}
                        />
                        <CompactInput
                            ariaLabel="Max uses"
                            disabled={busy}
                            onChange={setMaxUses}
                            placeholder="Max uses"
                            style={{ maxWidth: "110px" }}
                            type="number"
                            value={maxUses}
                        />
                        <CompactInput
                            ariaLabel="TTL seconds"
                            disabled={busy}
                            onChange={setTtlSeconds}
                            placeholder="TTL (sec)"
                            style={{ maxWidth: "110px" }}
                            type="number"
                            value={ttlSeconds}
                        />
                        <ActionBtn
                            busy={action.busyKey === "create"}
                            busyLabel="Creating…"
                            disabled={busy}
                            label="+ Create Invite"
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
                                    const res = asRecord(
                                        await ctx.invoke(
                                            "/network/reverse",
                                            "createInvite",
                                            payload,
                                        ),
                                    );
                                    const code = nonEmptyStr(res?.inviteCode, res?.code);
                                    if (res && code) {
                                        const commands: Record<string, string> = {};
                                        const cmdMap = asRecord(res.commands);
                                        if (cmdMap) {
                                            for (const plat of [
                                                "linux",
                                                "macos",
                                                "windows",
                                            ] as const) {
                                                const v = nonEmptyStr(cmdMap[plat]);
                                                if (v) commands[plat] = v;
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
                                        const expiresAt = nonEmptyStr(
                                            asRecord(res.invite)?.expiresAt,
                                            res.expiresAt,
                                        );
                                        setCreatedInvite({ code, commands, expiresAt });
                                    }
                                    setLabel("");
                                    setMaxUses("");
                                    setTtlSeconds("");
                                    await query.reload();
                                })
                            }
                            variant="exec"
                        />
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
                    <ActionBanners
                        error={action.error ?? (!unavailable ? query.error : undefined)}
                    />
                    <DataTable
                        columns={["Invite ID", "Label", "Uses", "Expires", "Action"]}
                        empty="No active reverse invites."
                        items={invites}
                        keyOf={(inv) => str(inv.inviteId ?? inv.id)}
                        renderRow={(inv) => {
                            const id = str(inv.inviteId ?? inv.id);
                            const exp =
                                typeof inv.expiresAt === "string"
                                    ? formatLocalTime(inv.expiresAt)
                                    : undefined;
                            return (
                                <>
                                    <td className="explorer-mono">{id}</td>
                                    <td>{str(inv.label)}</td>
                                    <td className="explorer-muted">
                                        {str(inv.usedCount, "0")} / {str(inv.maxUses, "∞")}
                                    </td>
                                    <td className="explorer-muted" title={exp?.full}>
                                        {exp ? exp.short : "—"}
                                    </td>
                                    <td>
                                        <ConfirmAction
                                            action={action}
                                            actionKey={`revoke:${id}`}
                                            busyLabel="Revoking…"
                                            disabled={ctx.disabled}
                                            label="Revoke"
                                            task={async () => {
                                                await ctx.invoke(
                                                    "/network/reverse",
                                                    "revokeInvite",
                                                    { inviteId: id },
                                                );
                                                await query.reload();
                                            }}
                                        />
                                    </td>
                                </>
                            );
                        }}
                    />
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
    const query = useRpcQuery(
        async () => extractRecords(await ctx.invoke("/network/peers", "list", {}), "nodes"),
        [ctx.activeSpace.id],
    );
    const grantsQuery = useRpcQuery(async () => {
        try {
            return extractRecords(await ctx.invoke("/network/peers", "grants", {}), "grants");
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
                <ActionBtn
                    busy={query.loading}
                    busyLabel="Refreshing…"
                    disabled={grantsQuery.loading}
                    label="Refresh"
                    onClick={() => {
                        void query.reload();
                        void grantsQuery.reload();
                    }}
                />
            </div>
            <ActionBanners error={action.error ?? query.error} notice={action.notice} />
            <div className="explorer-inline-form">
                <CompactInput
                    ariaLabel="Initiator host"
                    onChange={setInitiatorHost}
                    placeholder="Initiator worker host"
                    value={initiatorHost}
                />
                <CompactInput
                    ariaLabel="Target host"
                    onChange={setTargetHost}
                    placeholder="Target host"
                    value={targetHost}
                />
                <ActionBtn
                    busy={action.busyKey === "connect"}
                    busyLabel="Connecting…"
                    className="sm"
                    disabled={
                        !initiatorHost.trim() ||
                        !targetHost.trim() ||
                        action.busyKey !== undefined ||
                        ctx.disabled
                    }
                    label="Connect Peers"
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
                    variant="exec"
                />
            </div>
            {query.loading && nodes.length === 0 ? (
                <p className="explorer-empty-hint">Loading peers…</p>
            ) : (
                <DataTable
                    columns={["Host", "Status", "Kind / Instance", "Transport"]}
                    empty="No peer nodes registered. Peers appear when mesh networking or cross-host federation is configured."
                    items={nodes}
                    keyOf={(n, i) => str(n.host ?? n.id, String(i))}
                    renderRow={(n) => {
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
                            nonEmptyStr(n.url, n.endpoint, n.transport) ??
                            (n.peerDirect === true
                                ? "direct"
                                : n.peerDirect === false
                                  ? "relay"
                                  : "—");
                        return (
                            <>
                                <td className="explorer-mono">{str(n.host ?? n.id)}</td>
                                <td>
                                    <StatusTag status={status} />
                                </td>
                                <td className="explorer-mono explorer-muted">{kindInst || "—"}</td>
                                <td className="explorer-mono explorer-muted">{transport}</td>
                            </>
                        );
                    }}
                />
            )}
            <ExplorerSection title={`Peer Grants (${grants.length})`}>
                <DataTable
                    columns={["Grant ID", "Kind", "Route", "Expires", "Action"]}
                    empty="No active peer grants."
                    items={grants}
                    keyOf={(g, idx) => str(g.grantId, String(idx))}
                    renderRow={(g, idx) => {
                        const gid = str(g.grantId, String(idx));
                        return (
                            <>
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
                                    <ConfirmAction
                                        action={action}
                                        actionKey={`revoke:${gid}`}
                                        busyLabel="Revoking…"
                                        disabled={ctx.disabled}
                                        label="Revoke"
                                        notice={`Revoked peer grant ${gid}.`}
                                        task={async () => {
                                            await ctx.invoke("/network/peers", "revoke", {
                                                grantId: gid,
                                            });
                                            await grantsQuery.reload();
                                        }}
                                    />
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>
        </div>
    );
}

export function NetworkDirectView({ ctx }: { ctx: ExplorerNodeContext }) {
    const action = useAsyncAction();
    const snap = asRecord(ctx.stateSnapshot);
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
                <ActionBtn
                    busy={action.busyKey === "reprobe"}
                    busyLabel="Re-probing…"
                    disabled={action.busyKey !== undefined || ctx.disabled}
                    label="Re-probe"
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
                />
            </div>
            <ActionBanners error={action.error} notice={action.notice} />
            {spki ? (
                <ExplorerSection
                    actions={<CopyButton value={spki} />}
                    title="TLS Pinning Fingerprint (SPKI SHA-256)"
                >
                    <p className="explorer-muted">
                        Used by remote workers to verify this controller&apos;s identity during
                        direct P2P / LAN handshakes.
                    </p>
                    <code className="explorer-mono">{spki}</code>
                </ExplorerSection>
            ) : (
                <p className="explorer-empty-hint">
                    Direct transport is not listening on this host.
                </p>
            )}
            {endpoints.length > 0 ? (
                <ExplorerSection title={`Advertised Endpoints (${endpoints.length})`}>
                    <div className="explorer-compact-list">
                        {endpoints.map((ep, idx) => {
                            const rec = asRecord(ep);
                            const hostPort =
                                typeof rec?.host === "string" && typeof rec.port === "number"
                                    ? `${rec.host}:${rec.port}`
                                    : undefined;
                            const text =
                                typeof ep === "string"
                                    ? ep
                                    : hostPort
                                      ? `${hostPort}${typeof rec?.source === "string" ? ` (${rec.source})` : ""}`
                                      : rec
                                        ? str(
                                              rec.url ?? rec.address ?? rec.host,
                                              JSON.stringify(ep),
                                          )
                                        : String(ep);
                            return (
                                <div className="explorer-compact-row" key={`${idx}:${text}`}>
                                    <code className="explorer-mono">{text}</code>
                                    <CopyButton label="Copy" value={hostPort ?? text} />
                                </div>
                            );
                        })}
                    </div>
                </ExplorerSection>
            ) : null}
        </div>
    );
}

function formatLeaseDependencies(deps: JsonValue | undefined): string {
    const rec = asRecord(deps);
    if (!rec) return "—";
    const parts: string[] = [];
    if (typeof rec.ctxId === "string" && rec.ctxId) parts.push(`ctx:${rec.ctxId}`);
    if (Array.isArray(rec.instanceIds) && rec.instanceIds.length > 0) {
        parts.push(`instances:[${rec.instanceIds.map(String).join(", ")}]`);
    }
    if (Array.isArray(rec.extensionIds) && rec.extensionIds.length > 0) {
        parts.push(`ext:[${rec.extensionIds.map(String).join(", ")}]`);
    }
    if (rec.policyScope === true) parts.push("policy");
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
    const query = useRpcQuery(
        async () => extractRecords(await ctx.invoke("/debug/leases", "list", {}), "leases"),
        [ctx.activeSpace.id],
    );
    const appLeasesQuery = useRpcQuery(async () => {
        try {
            return asRecords(await ctx.invoke("/debug/leases", "mcpAppLeases", {}));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.activeSpace.id]);

    const leases = query.data ?? [];
    const appLeases = appLeasesQuery.data ?? [];
    const q = filterQuery.trim().toLowerCase();
    const filtered = leases.filter((l) => !q || JSON.stringify(l).toLowerCase().includes(q));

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
                            <CompactInput
                                ariaLabel="Filter leases"
                                onChange={(v) => {
                                    setFilterQuery(v);
                                    setPage(0);
                                }}
                                placeholder="Filter leases…"
                                type="search"
                                value={filterQuery}
                            />
                        ) : null}
                        <ActionBtn
                            disabled={query.loading || appLeasesQuery.loading}
                            label="Refresh"
                            onClick={() => {
                                void query.reload();
                                void appLeasesQuery.reload();
                            }}
                            variant="link"
                        />
                    </div>
                </div>
                <ActionBanners error={action.error ?? query.error} notice={action.notice} />
                {leases.length === 0 ? (
                    <p className="explorer-empty-hint">No active revocation leases.</p>
                ) : (
                    <PaginatedTable
                        items={filtered}
                        onPageChange={setPage}
                        page={page}
                        pageSize={10}
                        renderTable={(rows) => (
                            <DataTable
                                columns={["Lease", "Dependencies", "State / Expires", "Action"]}
                                items={rows}
                                keyOf={(lease, idx) => str(lease.leaseId ?? lease.id, String(idx))}
                                renderRow={(lease, idx) => {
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
                                        <>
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
                                                    {nonEmptyStr(lease.revocationReason) ? (
                                                        <span className="explorer-muted">
                                                            {String(lease.revocationReason)}
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </td>
                                            <td>
                                                <ConfirmAction
                                                    action={action}
                                                    actionKey={id}
                                                    busyLabel="Revoking…"
                                                    disabled={ctx.disabled}
                                                    label="Revoke"
                                                    notice={`Revoked lease ${id}.`}
                                                    task={async () => {
                                                        await ctx.invoke(
                                                            "/debug/leases",
                                                            "revoke",
                                                            {
                                                                leaseId: id,
                                                            },
                                                        );
                                                        await query.reload();
                                                    }}
                                                />
                                            </td>
                                        </>
                                    );
                                }}
                            />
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
                <DataTable
                    columns={["Instance", "Context", "Tokens", "Action"]}
                    empty="No active MCP App leases."
                    items={appLeases}
                    keyOf={(entry, idx) => `${str(entry.instance)}:${str(entry.ctxId)}:${idx}`}
                    renderRow={(entry, idx) => {
                        const inst = str(entry.instance);
                        const ctxId = str(entry.ctxId);
                        const rowKey = `${inst}:${ctxId}:${idx}`;
                        return (
                            <>
                                <td className="explorer-mono">{inst}</td>
                                <td className="explorer-mono explorer-muted">{ctxId}</td>
                                <td>{str(entry.tokenCount, "0")}</td>
                                <td>
                                    <ConfirmAction
                                        action={action}
                                        actionKey={`mcp:${rowKey}`}
                                        busyLabel="Revoking…"
                                        disabled={ctx.disabled}
                                        label="Revoke"
                                        notice={`Revoked MCP App lease for ${inst} (${ctxId}).`}
                                        task={async () => {
                                            await ctx.invoke("/debug/leases", "revokeMcpAppLease", {
                                                ctxId,
                                                instance: inst,
                                            });
                                            await appLeasesQuery.reload();
                                        }}
                                    />
                                </td>
                            </>
                        );
                    }}
                />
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
            return {
                cliOnly: false as const,
                items: extractRecords(await ctx.invoke("/debug/patches", "list", {}), "patches"),
            };
        } catch (err) {
            if (/restricted to the local owner cli|debugaccessdenied/iu.test(Errors.message(err))) {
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
                items={[{ label: "Loaded Patches", value: cliOnly ? "CLI Only" : patches.length }]}
            />
            {cliOnly ? (
                <Banner tone="warn">
                    Runtime debug patches are restricted to the local owner CLI for security. Use{" "}
                    <code>devshell debug</code> in a local terminal to inspect or load patches.
                </Banner>
            ) : query.error ? (
                <div className="explorer-banner deny">{query.error}</div>
            ) : (
                <DataTable
                    columns={["Patch", "Target", "Scope"]}
                    empty="No runtime debug patches loaded."
                    items={patches}
                    keyOf={(p, i) => str(p.patchId ?? p.id, String(i))}
                    renderRow={(p) => (
                        <>
                            <td className="explorer-mono">{str(p.name ?? p.patchId)}</td>
                            <td className="explorer-mono">{str(p.target)}</td>
                            <td className="explorer-muted">{str(p.scope)}</td>
                        </>
                    )}
                />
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
    const snap = asRecord(ctx.stateSnapshot);
    const mem = asRecord(snap?.memory);
    const system = asRecord(snap?.system) as OperationalOverviewSystem | undefined;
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
    const activeExts = asStrings(mem?.activeExtensions);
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
                <ActionBtn
                    busy={action.busyKey === "refresh"}
                    busyLabel="Refreshing…"
                    disabled={action.busyKey !== undefined}
                    label="Refresh"
                    onClick={() => void action.run("refresh", () => ctx.refresh())}
                />
            </div>
            {runtimeStale ? (
                <Banner tone="warn">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </Banner>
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
                <ExplorerSection title="Memory Breakdown">
                    <DataTable
                        columns={["Metric", "Value"]}
                        items={orderedMemRows}
                        keyOf={([k]) => k}
                        renderRow={([k, label, v]) => (
                            <>
                                <td className="explorer-muted">{label}</td>
                                <td className="explorer-mono">
                                    {typeof v === "number" && k.endsWith("Bytes") ? (
                                        formatMb(v)
                                    ) : (
                                        <StructuredJson value={v} />
                                    )}
                                </td>
                            </>
                        )}
                    />
                </ExplorerSection>
            ) : null}
            {activeExts.length > 0 ? (
                <ExplorerSection title={`Active Runtime Extensions (${activeExts.length})`}>
                    <div className="explorer-cap-pills">
                        {activeExts.map((ext) => (
                            <ActionBtn
                                key={ext}
                                onClick={() => ctx.navigate(`/extensions/${ext}`)}
                                variant="pill"
                            >
                                <span className="explorer-dot active" />
                                <span className="explorer-mono">{ext}</span>
                            </ActionBtn>
                        ))}
                    </div>
                </ExplorerSection>
            ) : null}
        </div>
    );
}
