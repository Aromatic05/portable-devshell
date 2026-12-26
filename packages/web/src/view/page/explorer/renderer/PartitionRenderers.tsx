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
import { findMountedExtensionCapabilities } from "../model/Tree.js";
import * as P from "../shell/Primitives.js";
import {
    ActionBtn,
    Banner,
    CopyButton,
    DataTable,
    Empty,
    ExplorerSection,
    Muted,
    NavLink,
    OverviewBar,
    Pills,
    RefreshBtn,
    Row,
    Stack,
    StatusTag,
    str,
    SummaryStrip,
    Tag,
} from "../shell/Primitives.js";
import type { ExplorerNodeContext } from "./Registry.js";

const termHref = (instance: string) =>
    webRouteHref({ instance, page: "terminal", tab: "instances" });

export function useInstanceActions(ctx: ExplorerNodeContext) {
    const domains = useWebDomains();
    const action = P.useAsyncAction(ctx.disabled);
    const refreshAll = async () => {
        await domains.instances.refresh();
        domains.overview.scheduleRefresh(0);
        await ctx.refresh();
    };
    const runProcess = (name: string, op: "restart" | "start" | "stop") =>
        action.run(
            `${name}:${op}`,
            async () => {
                await runInstanceProcess(domains, name, op);
                await refreshAll();
            },
            `${op === "start" ? "Started" : op === "stop" ? "Stopped" : "Restarted"} ${name}.`,
        );
    const setEnabled = (name: string, enabled: boolean) =>
        action.run(
            `${name}:${enabled ? "enable" : "disable"}`,
            async () => {
                if (!(await ctx.store.setInstanceEnabled(name, enabled))) {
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
            if (!(await ctx.store.deleteInstance(name))) {
                throw new Error(ctx.store.state.error ?? `${name} could not be deleted.`);
            }
            await ctx.refresh();
            onDeleted?.();
        });
    const refreshInstance = (name: string) =>
        action.run(`${name}:refresh`, async () => {
            await ctx.invoke(`/instances/${name}`, "refresh", {}).catch(() => undefined);
            await refreshAll();
        });
    return { ...action, refreshInstance, removeInstance, runProcess, setEnabled };
}

export function InstanceActionControls(p: {
    actions: ReturnType<typeof useInstanceActions>;
    disabled?: boolean;
    enabled?: boolean;
    isRunning: boolean;
    name: string;
}) {
    const busy = p.actions.busy || Boolean(p.disabled);
    const isDisabled = p.enabled === false;
    return p.isRunning ? (
        <>
            <a className="explorer-btn primary" href={termHref(p.name)}>
                Open Terminal
            </a>
            <ActionBtn
                busy={p.actions.busyKey === `${p.name}:restart`}
                disabled={busy || isDisabled}
                label="Restart"
                onClick={() => void p.actions.runProcess(p.name, "restart")}
                variant="btn"
            />
            <P.InlineConfirmButton
                className="explorer-btn danger"
                disabled={busy}
                isBusy={p.actions.busyKey === `${p.name}:stop`}
                label="Stop"
                onConfirm={() => void p.actions.runProcess(p.name, "stop")}
            />
        </>
    ) : (
        <ActionBtn
            busy={p.actions.busyKey === `${p.name}:start`}
            disabled={busy || isDisabled}
            label="Start"
            onClick={() => void p.actions.runProcess(p.name, "start")}
            primary
            title={isDisabled ? "Enable instance before starting" : undefined}
            variant="btn"
        />
    );
}

export function InstanceConfigActions(p: {
    actions: ReturnType<typeof useInstanceActions>;
    disabled?: boolean;
    enabled?: boolean;
    name: string;
    onDeleted?(): void;
}) {
    const busy = p.actions.busy || Boolean(p.disabled);
    return (
        <>
            {p.enabled === true ? (
                <P.InlineConfirmButton
                    className="explorer-tonal-btn sm"
                    disabled={busy}
                    isBusy={p.actions.busyKey === `${p.name}:disable`}
                    label="Disable"
                    onConfirm={() => void p.actions.setEnabled(p.name, false)}
                />
            ) : p.enabled === false ? (
                <ActionBtn
                    active
                    busy={p.actions.busyKey === `${p.name}:enable`}
                    disabled={busy}
                    label="Enable"
                    onClick={() => void p.actions.setEnabled(p.name, true)}
                />
            ) : null}
            <P.InlineConfirmButton
                disabled={busy}
                isBusy={p.actions.busyKey === `${p.name}:delete`}
                label="Delete"
                onConfirm={() => void p.actions.removeInstance(p.name, p.onDeleted)}
            />
        </>
    );
}

export function ControlOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const { extensions } = useDomainSnapshot(domains.extension);
    const snap = P.asRecord(ctx.stateSnapshot);
    const counts = P.asRecord(snap?.counts);
    const alerts = Array.isArray(snap?.alerts)
        ? overviewAlerts({ alerts: snap.alerts } as unknown as Parameters<typeof overviewAlerts>[0])
        : [];
    const readyInst = instances.filter((i) => i.snapshot.status === "ready").length;
    const links = [
        ["/control/server", "Server Controls →"],
        ["/instances", "Instances →"],
        ["/extensions", "Extensions →"],
        ["/config/control", "Config →"],
    ] as const;

    return (
        <Stack>
            <SummaryStrip
                items={[
                    ["Health", <StatusTag status={str(snap?.health, "unknown")} />],
                    ["Instances", `${readyInst} / ${instances.length}`, { sub: "ready" }],
                    [
                        "Extensions",
                        typeof counts?.extensions === "number"
                            ? counts.extensions
                            : extensions.length,
                    ],
                    ["Alerts", alerts.length],
                ]}
            />
            <div className="explorer-action-row">
                {links.map(([path, label]) => (
                    <ActionBtn key={path} label={label} onClick={() => ctx.navigate(path)} />
                ))}
            </div>
            <ExplorerSection title={`Instances (${instances.length})`}>
                <DataTable
                    cells={(inst) => [
                        ["mono", inst.name],
                        <StatusTag status={inst.snapshot.status} />,
                        [
                            "muted",
                            `${inst.snapshot.daemonState} · ${inst.snapshot.connectionState}`,
                        ],
                        <Row>
                            <a className="explorer-tonal-btn sm" href={termHref(inst.name)}>
                                Terminal
                            </a>
                            <NavLink
                                label="Inspect →"
                                nav={ctx.navigate}
                                to={`/instances/${inst.name}`}
                            />
                        </Row>,
                    ]}
                    columns="Instance|Runtime|Daemon / Link|Action"
                    empty="No instances configured."
                    items={instances}
                    keyOf="name"
                />
            </ExplorerSection>
            <ExplorerSection title={`Active Alerts (${alerts.length})`}>
                {alerts.length === 0 ? (
                    <Empty>No active alerts.</Empty>
                ) : (
                    <ul className="explorer-alert-list">
                        {alerts.map((a) => (
                            <li className={`explorer-alert-item ${a.severity}`} key={a.id}>
                                <strong>{a.title}</strong>
                                {a.detail && <Muted>{a.detail}</Muted>}
                            </li>
                        ))}
                    </ul>
                )}
            </ExplorerSection>
        </Stack>
    );
}

export function ControlServerView({ ctx }: { ctx: ExplorerNodeContext }) {
    const config = useDomainSnapshot(useWebDomains().config);
    const query = P.useRpcQuery(async () => {
        const [statusRes, runtimeRes] = await Promise.all([
            ctx.invoke(ctx.node.path, "status", { includeMemory: true }),
            ctx.invoke("/debug/runtime", "get", {}).catch(() => undefined),
        ]);
        const status = P.asRecord(statusRes);
        const rt = P.asRecord(runtimeRes);
        return status
            ? ({
                  ...status,
                  ...(typeof rt?.uptimeSeconds === "number"
                      ? { uptimeSeconds: rt.uptimeSeconds }
                      : {}),
              } as Record<string, JsonValue>)
            : undefined;
    }, [ctx.node.path, ctx.activeSpace.id]);
    const rpc = P.useRpcActions(ctx);
    const srv = rpc.on(ctx.node.path);
    const status = query.data;
    const mem = P.asRecord(status?.memory);
    const degraded = P.asStrings(status?.degradedServices);
    const failures = P.asRecords(status?.instanceLoadFailures);
    const tag =
        status?.ready === true
            ? degraded.length > 0
                ? "degraded"
                : "ready"
            : query.error
              ? "error"
              : query.loading
                ? "starting"
                : "degraded";
    const uptime = typeof status?.uptimeSeconds === "number" ? status.uptimeSeconds : undefined;
    const listeners = (
        [
            ["Web UI", P.nonEmptyStr(P.asRecord(config.view?.web)?.publicBaseUrl)],
            ["MCP Base URL", P.nonEmptyStr(P.asRecord(config.view?.mcp)?.publicBaseUrl)],
        ] as [string, string | undefined][]
    ).filter((x): x is [string, string] => x[1] !== undefined);

    return (
        <Stack>
            <SummaryStrip
                items={[
                    [
                        "Status",
                        <StatusTag status={tag} />,
                        { sub: uptime !== undefined ? `up ${Format.duration(uptime)}` : undefined },
                    ],
                    ["PID", str(status?.pid), { mono: true }],
                    ["Instances", str(status?.instanceCount)],
                    ["Sandbox", status?.sandboxEnabled === false ? "disabled" : "enabled"],
                    [
                        "Memory (RSS)",
                        P.formatMb(P.asRecord(mem?.control)?.rssBytes ?? mem?.rssBytes ?? mem?.rss),
                    ],
                ]}
            />
            {status?.runtimeStale === true && (
                <Banner tone="warn">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </Banner>
            )}
            {degraded.length > 0 && (
                <Banner tone="warn">Degraded services: {degraded.join(", ")}</Banner>
            )}
            {failures.length > 0 && (
                <ExplorerSection title={`Instance Load Failures (${failures.length})`}>
                    <DataTable
                        cells={(item) => [
                            [
                                "mono",
                                <NavLink
                                    label={str(item.instance)}
                                    nav={ctx.navigate}
                                    to={`/config/instances/${str(item.instance)}`}
                                />,
                            ],
                            ["muted", str(item.message)],
                        ]}
                        columns="Instance|Error"
                        items={failures}
                        keyOf={(item, idx) => str(item.instance, String(idx))}
                    />
                </ExplorerSection>
            )}
            <div className="explorer-action-row">
                <RefreshBtn
                    busy={query.loading}
                    disabled={rpc.busyKey !== undefined}
                    onClick={() => void query.reload()}
                />
                {srv.confirm(
                    "restart",
                    "Restart Control",
                    "restart",
                    {},
                    {
                        busyLabel: "Restarting…",
                        className: "explorer-tonal-btn sm",
                        confirmLabel: "Confirm Restart",
                    },
                )}
                {srv.confirm("shutdown", "Shutdown", "shutdown", {})}
                <NavLink label="Server Config →" nav={ctx.navigate} to="/config/control" />
                <NavLink label="Runtime Diagnostics →" nav={ctx.navigate} to="/debug/runtime" />
            </div>
            <P.ActionBanners error={rpc.error ?? query.error} />
            {listeners.length > 0 && (
                <ExplorerSection title="Listeners">
                    <table className="explorer-table">
                        <tbody>
                            {listeners.map(([lbl, url]) => (
                                <tr key={lbl}>
                                    <td className="explorer-muted">{lbl}</td>
                                    <td className="explorer-mono">{url}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </ExplorerSection>
            )}
        </Stack>
    );
}

export function InstancesListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const overviewState = useDomainSnapshot(domains.overview);
    const config = useDomainSnapshot(domains.config);
    const actions = useInstanceActions(ctx);
    const debtRpc = P.useRpcActions(ctx);
    const debtsQuery = P.useListQuery(ctx, "/instances", "listCleanupDebts", { optional: true });
    const debts = debtsQuery.data ?? [];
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
        for (const item of configInstances(config.view))
            if (typeof item.enabled === "boolean") map.set(item.name, item.enabled);
        for (const inst of instances)
            if (!map.has(inst.name) && typeof inst.enabled === "boolean")
                map.set(inst.name, inst.enabled);
        return map;
    }, [config.view, instances]);

    const isIssue = (st: string) => st !== "ready" && st !== "stopped" && st !== "starting";
    const ready = instances.filter((i) => i.snapshot.status === "ready").length;
    const running = instances.filter((i) => i.snapshot.daemonState === "running").length;
    const disabledCount = instances.filter((i) => enabledByName.get(i.name) === false).length;
    const stopped = instances.length - running;
    const issues = instances.filter((i) => isIssue(i.snapshot.status)).length;
    const sf = P.useSearchFilter<
        (typeof instances)[number],
        "all" | "disabled" | "issues" | "ready" | "stopped"
    >(instances, {
        deps: [enabledByName],
        matchesFilter: (inst, f) =>
            f === "all" ||
            (f === "ready" && inst.snapshot.status === "ready") ||
            (f === "stopped" && inst.snapshot.daemonState !== "running") ||
            (f === "disabled" && enabledByName.get(inst.name) === false) ||
            (f === "issues" && isIssue(inst.snapshot.status)),
        matchesQuery: (inst, q) => inst.name.toLowerCase().includes(q),
    });

    const renderDebtCells = (debt: Record<string, JsonValue>, idx: number) => {
        const name = str(debt.instance, String(idx));
        const st = str(debt.state, "pending");
        const target = [str(debt.provider, ""), str(debt.target, "")].filter(Boolean).join(" · ");
        return [
            ["mono", name] as const,
            ["mono muted", target || "—"] as const,
            <StatusTag status={st} />,
            st === "orphaned" ? (
                <Muted>Manual cleanup required</Muted>
            ) : (
                debtRpc.btn(
                    `retry:${name}`,
                    "Retry Cleanup",
                    "/instances",
                    "retryCleanupDebt",
                    { instanceName: name },
                    {
                        busyLabel: "Retrying…",
                        notice: `Retried cleanup for ${name}.`,
                        reload: debtsQuery.reload,
                    },
                )
            ),
        ];
    };

    const renderInstCells = (inst: (typeof instances)[number]) => {
        const isRunning = inst.snapshot.daemonState === "running";
        const isDisabled = enabledByName.get(inst.name) === false;
        const selfManaged = inst.snapshot.reverse?.managementMode === "selfManaged";
        const worker = workerByName.get(inst.name);
        return [
            <P.CellStack
                primary={
                    <NavLink
                        className="explorer-mono"
                        label={inst.name}
                        nav={ctx.navigate}
                        to={`/instances/${inst.name}`}
                    />
                }
                secondary={
                    isDisabled ? (
                        <Tag tone="warn">disabled</Tag>
                    ) : worker ? (
                        <span className="explorer-mono">
                            {worker.platform.os}/{worker.platform.arch} · v{worker.version}
                        </span>
                    ) : undefined
                }
            />,
            <Row>
                <Tag>{inst.provider ?? (inst.snapshot.reverse ? "reverse" : "local")}</Tag>
                {inst.snapshot.reverse && <ReverseLinkBadge reverse={inst.snapshot.reverse} />}
            </Row>,
            <Row>
                <StatusTag status={inst.snapshot.status} />
                <Muted>
                    {inst.snapshot.daemonState} · {inst.snapshot.connectionState}
                </Muted>
            </Row>,
            <Row>
                {isRunning ? (
                    <a className="explorer-tonal-btn sm active" href={termHref(inst.name)}>
                        Terminal
                    </a>
                ) : !selfManaged ? (
                    <ActionBtn
                        active
                        busy={actions.busyKey === `${inst.name}:start`}
                        disabled={actions.busy || isDisabled}
                        label="Start"
                        onClick={() => void actions.runProcess(inst.name, "start")}
                    />
                ) : null}
                {isRunning && !selfManaged && (
                    <P.InlineConfirmButton
                        disabled={actions.busy}
                        isBusy={actions.busyKey === `${inst.name}:stop`}
                        label="Stop"
                        onConfirm={() => void actions.runProcess(inst.name, "stop")}
                    />
                )}
                <NavLink label="Details →" nav={ctx.navigate} to={`/instances/${inst.name}`} />
            </Row>,
        ] as const;
    };

    return (
        <Stack>
            <OverviewBar
                actions={
                    <Row>
                        <NavLink
                            label="Workspace Envs →"
                            nav={ctx.navigate}
                            to="/instances/workspace-envs"
                        />
                        {ctx.onConnectDevice && (
                            <ActionBtn
                                disabled={ctx.disabled}
                                label="Connect device"
                                onClick={ctx.onConnectDevice}
                                variant="tonal"
                            />
                        )}
                        {ctx.onNewInstance && (
                            <ActionBtn
                                disabled={ctx.disabled}
                                label="New instance"
                                onClick={ctx.onNewInstance}
                                variant="exec"
                            />
                        )}
                    </Row>
                }
                items={[
                    ["Total", instances.length],
                    ["Ready", ready],
                    ["Running", running],
                    ["Stopped", stopped],
                    disabledCount > 0 && ["Disabled", disabledCount],
                ]}
            />
            {debts.length > 0 && (
                <ExplorerSection title={`Pending Cleanup Debts (${debts.length})`}>
                    <DataTable
                        cells={renderDebtCells}
                        columns="Instance|Provider / Target|State|Action"
                        items={debts}
                        keyOf={(debt, idx) => `${str(debt.instance, String(idx))}:${idx}`}
                    />
                </ExplorerSection>
            )}
            <P.ActionBanners error={debtRpc.error} notice={debtRpc.notice} />
            {instances.length > 0 && (
                <P.FilterBar
                    {...sf.filterProps}
                    ariaLabel="Filter instances"
                    filters={[
                        ["all", `All (${instances.length})`],
                        ["ready", `Ready (${ready})`],
                        ["stopped", `Stopped (${stopped})`],
                        disabledCount > 0 && ["disabled", `Disabled (${disabledCount})`],
                        issues > 0 && ["issues", `Issues (${issues})`],
                    ]}
                    placeholder="Search instances…"
                />
            )}
            <P.ActionBanners error={actions.error} notice={actions.notice} />
            <DataTable
                cells={renderInstCells}
                columns="Instance|Type / Link|Runtime|Actions"
                empty={
                    instances.length === 0
                        ? "No instances configured yet."
                        : "No instances match the current filter."
                }
                items={sf.filtered}
                keyOf="name"
            />
        </Stack>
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
    const [sourceFilter, setSourceFilter] = useState("all");
    const [live, setLive] = useState(false);
    const expanded = P.useToggleSet();
    const query = P.useRpcQuery(async () => {
        const res = await ctx.invoke(logsPath, "read", { limit: 150 });
        return P.asRecords(res).filter(
            (i) => typeof i.seq === "number" && typeof i.message === "string",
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
    const sf = P.useSearchFilter<InstanceLogEntry, "all" | "stderr" | "stdout">(entries, {
        defaultQuery,
        deps: [sourceFilter],
        matchesFilter: (entry, st) =>
            (st === "all" || entry.stream === st) &&
            (sourceFilter === "all" || entry.source === sourceFilter),
        matchesQuery: (entry, q) =>
            `${entry.message} ${entry.source ?? ""} ${entry.toolName ?? ""} ${entry.ctxId ?? ""}`
                .toLowerCase()
                .includes(q),
        reverse: true,
    });

    const renderLogRow = (e: InstanceLogEntry) => {
        const rowKey = `${e.seq}:${e.at}`;
        const ts = P.formatLocalTime(e.at, true);
        const shortCtx = e.ctxId && e.ctxId.length > 16 ? `${e.ctxId.slice(0, 12)}…` : e.ctxId;
        return (
            <P.StreamRow
                at={e.at}
                detail={
                    <>
                        <div className="explorer-stream-detail-head">
                            <span className="explorer-mono explorer-muted">
                                {ts.full ?? e.at}
                                {e.ctxId ? ` · ctx=${shortCtx}` : ""}
                                {e.callId ? ` · call=${e.callId}` : ""}
                            </span>
                            <CopyButton label="Copy message" value={e.message} />
                        </div>
                        <pre className="explorer-stream-json">{e.message}</pre>
                    </>
                }
                isOpen={expanded.has(rowKey)}
                key={rowKey}
                onToggle={() => expanded.toggle(rowKey)}
                rowClass={e.stream === "stderr" ? "error" : undefined}
                seq={e.seq}
                summary={
                    <>
                        <Tag tone={e.stream === "stderr" ? "deny" : "neutral"}>{e.stream}</Tag>
                        {e.source && <span className="explorer-log-source">{e.source}</span>}
                        {e.toolName && (
                            <Tag mono tone="accent">
                                {e.toolName}
                            </Tag>
                        )}
                        <span className="explorer-mono explorer-log-msg">{e.message}</span>
                        {e.truncated && <Tag tone="warn">truncated</Tag>}
                    </>
                }
            />
        );
    };

    const formatLogs = () =>
        [...sf.filtered]
            .reverse()
            .map(
                (e) =>
                    `[${e.at}] [${e.stream}]${e.source ? ` [${e.source}]` : ""}${e.toolName ? ` [${e.toolName}]` : ""} ${e.message}`,
            )
            .join("\n");
    const downloadLogs = () => {
        const text = formatLogs();
        if (!text) return;
        const stem =
            logsPath
                .replace(/^\/+/u, "")
                .replace(/[^A-Za-z0-9._-]+/gu, "-")
                .replace(/-+/gu, "-") || "instance-logs";
        const url = URL.createObjectURL(
            new Blob([`${text}\n`], { type: "text/plain;charset=utf-8" }),
        );
        const link = document.createElement("a");
        link.download = `${stem}.log`;
        link.href = url;
        link.style.display = "none";
        document.body.append(link);
        try {
            link.click();
        } finally {
            link.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
        }
    };

    return (
        <Stack>
            <div className="explorer-stream-bar">
                <P.ChipGroup
                    active={sf.filter}
                    items={["all", "stdout", "stderr"]}
                    onChange={sf.setFilter}
                />
                {sources.length > 0 && (
                    <P.CompactSelect
                        ariaLabel="Filter by log source"
                        onChange={(v) => (setSourceFilter(v), sf.setPage(0))}
                        options={[
                            ["all", `All sources (${entries.length})`],
                            ...sources.map((src): readonly [string, string] => [
                                src,
                                `source: ${src}`,
                            ]),
                        ]}
                        value={sourceFilter}
                    />
                )}
                <P.CompactInput
                    ariaLabel="Filter instance logs"
                    className="explorer-stream-search"
                    onChange={sf.setQuery}
                    placeholder="Filter message, tool, context…"
                    type="search"
                    value={sf.query}
                />
                <div className="explorer-stream-actions">
                    <Muted>{sf.filtered.length} entries</Muted>
                    <CopyButton
                        disabled={sf.filtered.length === 0}
                        label="Copy logs"
                        resolveValue={async () => formatLogs()}
                        title="Copy filtered logs to clipboard"
                    />
                    <ActionBtn
                        disabled={sf.filtered.length === 0}
                        label="Download"
                        onClick={downloadLogs}
                        title="Download filtered logs as .log file"
                    />
                    <P.ToggleChip
                        active={live}
                        ariaPressed={live}
                        onClick={() => setLive((v) => !v)}
                        title="Auto-refresh logs every 3 seconds"
                    >
                        {live ? "Live" : "Auto-refresh"}
                    </P.ToggleChip>
                    <RefreshBtn
                        busy={query.loading}
                        busyLabel="Loading…"
                        onClick={() => void query.reload()}
                        variant="tonal"
                    />
                </div>
            </div>
            <P.ActionBanners error={query.error} />
            {query.loading && entries.length === 0 ? (
                <Empty>Loading instance logs…</Empty>
            ) : (
                <P.PaginatedTable
                    {...sf.pager(25, "No log entries captured for this instance.")}
                    items={sf.filtered}
                    renderTable={(rows) => (
                        <div className="explorer-stream-list">{rows.map(renderLogRow)}</div>
                    )}
                />
            )}
        </Stack>
    );
}

type ExtRecord = ExtensionPublicRuntimeRecord | Record<string, JsonValue>;
const readExtStatus = (ext: ExtRecord) => ("status" in ext ? ext.status : undefined);
const readExtFailure = (ext: ExtRecord) =>
    Input.isRecord(ext.failure) && typeof ext.failure.message === "string"
        ? { message: ext.failure.message }
        : undefined;
const isExtFailed = (ext: ExtRecord) =>
    ext.state === "failed" || ext.failure !== undefined || readExtStatus(ext) === "error";

const extensionStatusPresentation = (r: {
    enabled?: boolean;
    failure?: unknown;
    state?: string;
    status?: unknown;
}) =>
    r.failure !== undefined || r.state === "failed" || r.status === "error"
        ? { label: "Failed", tone: "failed" as const }
        : r.enabled === false
          ? { label: "Disabled", tone: "disabled" as const }
          : r.state === "installed"
            ? { label: "Ready (lazy)", tone: "ready" as const }
            : { label: "Active", tone: "active" as const };

const formatCatalogInstallResult = (
    id: string,
    rt?: { readonly hint?: string; readonly reason?: string; readonly status?: string },
): { kind: "error" | "notice"; text: string } =>
    rt?.status === "skipped"
        ? {
              kind: "error",
              text: `Installed "${id}", but runtime install was skipped (${rt.reason ?? "unknown error"}). ${rt.hint ?? ""}`.trim(),
          }
        : {
              kind: "notice",
              text:
                  rt?.status === "on-demand"
                      ? `Installed official extension "${id}". ${rt.hint ?? ""}`.trim()
                      : `Installed official extension "${id}"${rt?.status === "installed" ? " and its runtime" : ""}.`,
          };

export function ExtensionsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const extDomain = useDomainSnapshot(domains.extension);
    const isRootSpace = ctx.activeSpace.kind === "root";
    const rpcQuery = P.useListQuery(ctx, "/extensions", "list", {
        enabled: !isRootSpace,
        key: "extensions",
    });
    const action = P.useAsyncAction(ctx.disabled);
    const [pendingRemoval, setPendingRemoval] = useState<{
        extensionId: string;
        name: string;
        purge: boolean;
    }>();
    const [showBuiltin, setShowBuiltin] = useState(false);

    const items: readonly ExtRecord[] = isRootSpace ? extDomain.extensions : (rpcQuery.data ?? []);
    const enabledCount = items.filter((e) => e.enabled !== false).length;
    const disabledCount = items.length - enabledCount;
    const failedExtensions = items.filter(isExtFailed);
    const installedIds = useMemo(() => new Set(items.map((e) => str(e.id, ""))), [items]);

    const sf = P.useSearchFilter<ExtRecord, "all" | "disabled" | "enabled" | "failed">(items, {
        matchesFilter: (ext, f) =>
            f === "all" ||
            (f === "enabled" && ext.enabled !== false) ||
            (f === "disabled" && ext.enabled === false) ||
            (f === "failed" && isExtFailed(ext)),
        matchesQuery: (ext, q) => {
            const id = str(ext.id, "");
            const cat = findOfficialExtensionById(id);
            return [
                id,
                str(ext.name, ""),
                cat?.name ?? "",
                cat?.description ?? "",
                str(ext.state, ""),
                readExtFailure(ext)?.message ?? "",
            ]
                .join(" ")
                .toLowerCase()
                .includes(q);
        },
    });

    const sortById = (arr: readonly ExtRecord[]) =>
        [...arr].sort((a, b) => str(a.id, "").localeCompare(str(b.id, "")));
    const optionalItems = useMemo(
        () => sortById(sf.filtered.filter((e) => !isBuiltinExtensionId(str(e.id, "")))),
        [sf.filtered],
    );
    const builtinItems = useMemo(
        () => sortById(sf.filtered.filter((e) => isBuiltinExtensionId(str(e.id, "")))),
        [sf.filtered],
    );
    const availableOfficial = useMemo(
        () =>
            isRootSpace && (sf.filter === "all" || sf.filter === "enabled")
                ? OFFICIAL_EXTENSION_CATALOG.filter(
                      (entry: OfficialExtensionCatalogEntry) =>
                          !installedIds.has(entry.id) &&
                          (!sf.normalizedQuery ||
                              [entry.id, entry.name, entry.category, entry.description]
                                  .join(" ")
                                  .toLowerCase()
                                  .includes(sf.normalizedQuery)),
                  )
                : [],
        [installedIds, isRootSpace, sf.filter, sf.normalizedQuery],
    );
    const builtinExpanded =
        showBuiltin || sf.normalizedQuery.length > 0 || builtinItems.some(isExtFailed);

    const runMutation = <T,>(
        key: string,
        fn: () => Promise<T>,
        formatResult: string | ((result: T) => { kind: "error" | "notice"; text: string }),
    ) => {
        if (action.busy) return Promise.resolve(undefined);
        return action.run(key, async () => {
            const result = await fn();
            setPendingRemoval(undefined);
            await ctx.refresh();
            if (!isRootSpace) await rpcQuery.reload();
            const msg =
                typeof formatResult === "string"
                    ? { kind: "notice" as const, text: formatResult }
                    : formatResult(result);
            if (msg.kind === "error") action.setError(msg.text);
            else action.setNotice(msg.text);
        });
    };

    const runExtOp = (op: "disable" | "enable" | "reload", id: string) =>
        runMutation(
            `${op}:${id}`,
            async () => {
                if (isRootSpace) await domains.extension[op](id);
                else await ctx.invoke("/extensions", op, { extensionId: id });
            },
            `${op === "reload" ? "Reloaded" : op === "disable" ? "Disabled" : "Enabled"} extension "${id}".`,
        );

    const extOpBtn = (
        op: "disable" | "enable" | "reload",
        id: string,
        label: string,
        execStyle = false,
    ) => (
        <ActionBtn
            busy={action.busyKey === `${op}:${id}`}
            disabled={action.busy}
            label={label}
            onClick={() => void runExtOp(op, id)}
            variant={execStyle ? "exec-sm" : "tonal-sm"}
        />
    );

    const openExtensionPage = (pageId: string) => {
        if (ctx.navigateRoute) ctx.navigateRoute({ id: pageId, page: "extension" });
        else window.location.hash = webRouteHref({ id: pageId, page: "extension" });
    };

    const renderExtCells = (ext: ExtRecord, builtin: boolean): readonly P.TableCellSpec[] => {
        const id = str(ext.id, "");
        const catalog = findOfficialExtensionById(id);
        const name = typeof ext.name === "string" ? ext.name : (catalog?.name ?? id);
        const enabled = ext.enabled !== false;
        const failure = readExtFailure(ext);
        const status = extensionStatusPresentation({
            enabled,
            failure,
            state: optStr(ext.state),
            status: readExtStatus(ext),
        });
        const version = optStr(ext.version);
        const selectedGen = optStr(ext.selectedGeneration);
        const extRec = ext as Record<string, unknown>;
        const slots = P.asRecords(extRec.secretSlots);
        const missing = slots.filter((s) => s.configured !== true && s.optional !== true).length;
        return [
            [
                "explorer-ext-name-cell",
                <>
                    <div className="explorer-ext-title-row">
                        <NavLink
                            className="explorer-ext-name"
                            label={name}
                            nav={ctx.navigate}
                            to={`/extensions/${id}`}
                        />
                        {name !== id && <code className="explorer-ext-id">{id}</code>}
                        {selectedGen && (
                            <span className="explorer-ext-gen explorer-mono">
                                {selectedGen.slice(0, 12)}
                            </span>
                        )}
                    </div>
                    {catalog?.description && (
                        <p className="explorer-ext-sub">{catalog.description}</p>
                    )}
                    {catalog?.runtime.kind === "on-demand" && (
                        <p className="explorer-ext-sub">
                            <P.OnDemandRuntimeHint command={catalog.runtime.prepareCommand} />
                        </p>
                    )}
                    {missing > 0 && (
                        <p className="explorer-ext-sub">
                            <StatusTag
                                label={`${missing} required secret${missing === 1 ? "" : "s"} missing`}
                                status="pending"
                            />
                        </p>
                    )}
                    {failure && (
                        <p className="explorer-ext-error" role="alert">
                            {failure.message}
                        </p>
                    )}
                </>,
            ],
            <span className={`extension-pill ${status.tone}`}>{status.label}</span>,
            ["mono muted", version ? `v${version}` : "—"],
            [
                "explorer-ext-actions-col",
                <div className="explorer-ext-actions">
                    {(extRec.hasConfig === true || slots.length > 0) && (
                        <ActionBtn
                            disabled={ctx.disabled}
                            label="Configure"
                            onClick={() => ctx.navigate(`/extensions/${id}`)}
                        />
                    )}
                    {extDomain.webPages
                        .filter((p) => p.extensionId === id)
                        .map((page) => (
                            <ActionBtn
                                disabled={ctx.disabled}
                                key={`page:${page.id}`}
                                label={`Open ${page.title}`}
                                onClick={() => openExtensionPage(page.id)}
                            />
                        ))}
                    {extDomain.webApplications
                        .filter((a) => a.extensionId === id)
                        .map((app) => (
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
                            {extOpBtn("reload", id, "Reload")}
                            {id !== "comment" && extOpBtn("disable", id, "Disable")}
                        </>
                    ) : (
                        extOpBtn("enable", id, "Enable", true)
                    )}
                    {!builtin &&
                        ([false, true] as const).map((purge) => (
                            <ActionBtn
                                danger
                                disabled={action.busy}
                                key={String(purge)}
                                label={purge ? "Purge" : "Remove"}
                                onClick={() => setPendingRemoval({ extensionId: id, name, purge })}
                            />
                        ))}
                </div>,
            ],
        ];
    };

    const renderExtTable = (records: readonly ExtRecord[], builtin: boolean, empty: string) => (
        <DataTable
            cells={(ext) => renderExtCells(ext, builtin)}
            className="explorer-table explorer-ext-table"
            columnProps={[...Array(3), { className: "explorer-ext-actions-col" }]}
            columns="Extension|Status|Version|Actions"
            empty={empty}
            items={records}
            keyOf={(ext) => str(ext.id, "")}
            rowProps={(ext) =>
                ({
                    "data-extension-id": str(ext.id, ""),
                    "data-extension-kind": builtin ? "builtin" : "optional",
                }) as Record<string, string>
            }
        />
    );

    const renderCatalogCells = (entry: OfficialExtensionCatalogEntry) =>
        [
            [
                "explorer-ext-name-cell",
                <>
                    <div className="explorer-ext-title-row">
                        <strong className="explorer-ext-name">{entry.name}</strong>
                        <code className="explorer-ext-id">{entry.id}</code>
                    </div>
                    <p className="explorer-ext-sub">{entry.description}</p>
                    {entry.runtime.kind === "on-demand" && (
                        <p className="explorer-ext-sub">
                            <P.OnDemandRuntimeHint
                                command={entry.runtime.prepareCommand}
                                prefix="After install, run "
                                suffix=" to pull Chromium on demand."
                            />
                        </p>
                    )}
                </>,
            ],
            ["muted", entry.category],
            ["mono muted", entry.surfaces.join(", ")],
            [
                "muted",
                entry.runtime.kind === "release-tarball"
                    ? "auto (release tarball)"
                    : entry.runtime.kind === "on-demand"
                      ? "on-demand"
                      : "none",
            ],
            [
                "explorer-ext-actions-col",
                <div className="explorer-ext-actions">
                    <ActionBtn
                        busy={action.busyKey === `install:${entry.id}`}
                        disabled={action.busy}
                        label="Install"
                        onClick={() =>
                            void runMutation(
                                `install:${entry.id}`,
                                () =>
                                    domains.extension.installFromCatalog(
                                        entry.id as OfficialExtensionId,
                                    ),
                                (r) => formatCatalogInstallResult(entry.id, r.runtimeInstall),
                            )
                        }
                        variant="exec-sm"
                    />
                </div>,
            ],
        ] as const;

    return (
        <Stack className="extensions-manager">
            <OverviewBar
                actions={
                    <RefreshBtn
                        busy={action.busyKey === "refresh"}
                        disabled={action.busy}
                        onClick={() =>
                            void action.run("refresh", async () => {
                                if (isRootSpace) await domains.extension.refreshCatalogs();
                                else await rpcQuery.reload();
                                await ctx.refresh();
                            })
                        }
                        variant="tonal"
                    />
                }
                items={[
                    ["Installed", items.length],
                    ["Enabled", enabledCount],
                    ["Available", availableOfficial.length],
                    ["Failed", failedExtensions.length],
                ]}
            />
            <P.FilterBar
                {...sf.filterProps}
                ariaLabel="Filter extensions"
                filters={[
                    ["all", `All (${items.length})`],
                    ["enabled", `Enabled (${enabledCount})`],
                    disabledCount > 0 && ["disabled", `Disabled (${disabledCount})`],
                    failedExtensions.length > 0 && [
                        "failed",
                        `Failed (${failedExtensions.length})`,
                    ],
                ]}
                placeholder="Filter extensions…"
            />
            <P.ActionBanners
                error={action.error ?? extDomain.extensionsFailure?.message ?? rpcQuery.error}
                notice={action.notice}
            />
            {failedExtensions.length > 0 && (
                <div className="extensions-banner-failed" role="alert">
                    <strong>
                        {failedExtensions.length}{" "}
                        {failedExtensions.length === 1
                            ? "extension needs attention"
                            : "extensions need attention"}
                    </strong>
                    <ul>
                        {failedExtensions.map((rec) => {
                            const id = str(rec.id, "");
                            return (
                                <li key={id}>
                                    <span>
                                        <code>{id}</code>:{" "}
                                        {readExtFailure(rec)?.message ?? "Runtime faulted."}
                                    </span>
                                    {extOpBtn("reload", id, "Reload")}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}
            {!isRootSpace && rpcQuery.loading && items.length === 0 ? (
                <Empty>Loading extensions…</Empty>
            ) : (
                <>
                    <ExplorerSection flat title={`Installed Extensions (${optionalItems.length})`}>
                        {renderExtTable(
                            optionalItems,
                            false,
                            sf.normalizedQuery.length > 0
                                ? "No installed extensions match this filter."
                                : "No optional extensions installed yet. Install one from Official Extensions below.",
                        )}
                    </ExplorerSection>
                    {isRootSpace && (
                        <ExplorerSection
                            flat
                            title={`Official Extensions (${availableOfficial.length})`}
                        >
                            <DataTable
                                cells={renderCatalogCells}
                                className="explorer-table explorer-ext-table"
                                columnProps={[
                                    ...Array(4),
                                    { className: "explorer-ext-actions-col" },
                                ]}
                                columns="Extension|Category|Surfaces|Runtime|Action"
                                empty={
                                    sf.normalizedQuery.length > 0
                                        ? "No available official extensions match this filter."
                                        : "All official extensions are already installed."
                                }
                                items={availableOfficial}
                                keyOf="id"
                                rowProps={(entry) =>
                                    ({ "data-extension-catalog": entry.id }) as Record<
                                        string,
                                        string
                                    >
                                }
                            />
                        </ExplorerSection>
                    )}
                    <ExplorerSection
                        actions={
                            <button
                                aria-expanded={builtinExpanded}
                                className="explorer-tonal-btn sm"
                                onClick={() => setShowBuiltin((v) => !v)}
                                type="button"
                            >
                                {builtinExpanded ? "Hide built-ins" : "Show built-ins"}
                            </button>
                        }
                        bar
                        flat
                        title={`Built-in Extensions (${builtinItems.length})`}
                    >
                        {builtinExpanded &&
                            renderExtTable(builtinItems, true, "No built-in extensions match.")}
                    </ExplorerSection>
                </>
            )}
            {pendingRemoval && (
                <ConfirmationDialog
                    actionLabel={pendingRemoval.purge ? "Remove & Purge" : "Remove"}
                    busy={action.busyKey === `remove:${pendingRemoval.extensionId}`}
                    busyLabel={pendingRemoval.purge ? "Purging…" : "Removing…"}
                    description={
                        pendingRemoval.purge
                            ? `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId}) and permanently delete its databases, cached runtimes, and extension:${pendingRemoval.extensionId} secrets?`
                            : `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId})? Stored extension data and secrets will be preserved.`
                    }
                    onCancel={() => setPendingRemoval(undefined)}
                    onConfirm={() => {
                        const { extensionId, purge } = pendingRemoval;
                        void runMutation(
                            `remove:${extensionId}`,
                            async () => {
                                if (isRootSpace) await domains.extension.remove(extensionId, purge);
                                else
                                    await ctx.invoke("/extensions", "remove", {
                                        extensionId,
                                        ...(purge ? { purge: true } : {}),
                                    });
                            },
                            purge
                                ? `Removed "${extensionId}" and purged stored data.`
                                : `Removed "${extensionId}".`,
                        );
                    }}
                    variant="destructive"
                />
            )}
        </Stack>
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
const compactHash = (v: string) => (v.length > 30 ? `${v.slice(0, 16)}…${v.slice(-8)}` : v);

const ACCESS_PATH = "/extensions/access";
const { optNum, optStr, trimOpt } = P;

const DEFAULT_ENDPOINT_FORM = {
    binary: "",
    editingHasToken: false,
    enabled: true,
    endpointId: "",
    extraArgs: "",
    host: "",
    identityFile: "",
    provider: "cloudflared" as "cloudflared" | "frp" | "ssh",
    publicUrl: "",
    remoteBindHost: "127.0.0.1",
    remotePort: "",
    serverHost: "",
    serverPort: "7000",
    sshOptions: "",
    sshPort: "22",
    target: "mcp" as "mcp" | "web",
    token: "",
    tokenSecret: "",
    user: "",
};
type EndpointFormState = typeof DEFAULT_ENDPOINT_FORM;
type EndpointStrKey = {
    [K in keyof EndpointFormState]: EndpointFormState[K] extends string ? K : never;
}[keyof EndpointFormState];
type EndpointPlainKey = Exclude<EndpointStrKey, "provider" | "target">;
const validPort = (s: string) => Number(s) >= 1 && Number(s) <= 65535;
const ENDPOINT_STR_KEYS = "binary host identityFile publicUrl serverHost tokenSecret user".split(
    " ",
) as readonly EndpointPlainKey[];

export function AccessEndpointsView({ ctx }: { ctx: ExplorerNodeContext }) {
    const query = P.useListQuery(ctx, ACCESS_PATH, "list");
    const rpc = P.useRpcActions(ctx);
    const ep = rpc.on(ACCESS_PATH, { refresh: true, reload: query.reload });
    const [showAdd, setShowAdd] = useState(false);
    const {
        reset: resetForm,
        setField,
        setValues: setForm,
        values: form,
    } = P.useFormState<EndpointFormState>(DEFAULT_ENDPOINT_FORM);

    const rows = useMemo(
        () => (query.data ?? []).filter((i) => typeof i.id === "string"),
        [query.data],
    );
    const rowState = (r: Record<string, JsonValue>) =>
        str(r.state, r.enabled === false ? "disabled" : "waiting");
    const runningCount = rows.filter((r) => rowState(r) === "running").length;
    const errorCount = rows.filter((r) => rowState(r) === "error").length;
    const disabledCount = rows.filter(
        (r) => r.enabled === false || rowState(r) === "disabled",
    ).length;
    const sf = P.useSearchFilter(rows, {
        matchesFilter: (r, st) =>
            st === "all" ||
            (st === "running" && rowState(r) === "running") ||
            (st === "error" && rowState(r) === "error") ||
            (st === "disabled" && (r.enabled === false || rowState(r) === "disabled")),
        matchesQuery: (r, q) =>
            [r.id, r.provider, r.target, rowState(r), r.origin, r.publicUrl, r.error]
                .filter((x) => typeof x === "string" && x.length > 0)
                .join(" ")
                .toLowerCase()
                .includes(q),
    });

    const handleUpsert = () => {
        const id = form.endpointId.trim();
        if (!id) return;
        const split = (s: string, re: RegExp) =>
            s
                .split(re)
                .map((x) => x.trim())
                .filter(Boolean);
        const args = split(form.extraArgs, /\s+/u);
        const opts = split(form.sshOptions, /\r?\n/u);
        const base: Record<string, JsonValue> = {
            enabled: form.enabled,
            id,
            provider: form.provider,
            target: form.target,
            ...trimOpt("binary", form.binary),
            ...(form.provider !== "ssh" && args.length > 0 ? { arguments: args } : {}),
            ...trimOpt("publicUrl", form.publicUrl),
        };
        const tokenFields: Record<string, JsonValue> = form.token.trim()
            ? { token: form.token.trim() }
            : trimOpt("tokenSecret", form.tokenSecret);
        const sshPort = Number(form.sshPort);
        const payload: Record<string, JsonValue> =
            form.provider === "cloudflared"
                ? { ...base, ...tokenFields }
                : form.provider === "ssh"
                  ? {
                        ...base,
                        host: form.host.trim(),
                        ...trimOpt("identityFile", form.identityFile),
                        ...(opts.length > 0 ? { options: opts } : {}),
                        ...(Number.isInteger(sshPort) && validPort(form.sshPort)
                            ? { port: sshPort }
                            : {}),
                        ...trimOpt("remoteBindHost", form.remoteBindHost),
                        remotePort: Number(form.remotePort),
                        ...trimOpt("user", form.user),
                    }
                  : {
                        ...base,
                        ...tokenFields,
                        remotePort: Number(form.remotePort),
                        serverHost: form.serverHost.trim(),
                        serverPort: Number(form.serverPort),
                    };
        void ep.exec("upsert", "set", payload, {
            notice: `Saved access endpoint "${id}".`,
            onDone: () => (resetForm(), setShowAdd(false)),
        });
    };

    const startEditRow = (r: Record<string, JsonValue>) => {
        const numStr = (v: unknown, fb: string) => (typeof v === "number" ? String(v) : fb);
        const next: EndpointFormState = {
            ...DEFAULT_ENDPOINT_FORM,
            editingHasToken: r.hasToken === true,
            enabled: r.enabled !== false,
            endpointId: r.id as string,
            extraArgs: P.asStrings(r.arguments).join(" "),
            provider: r.provider === "ssh" || r.provider === "frp" ? r.provider : "cloudflared",
            remoteBindHost: optStr(r.remoteBindHost) ?? "127.0.0.1",
            remotePort: numStr(r.remotePort, ""),
            serverPort: numStr(r.serverPort, "7000"),
            sshOptions: P.asStrings(r.options).join("\n"),
            sshPort: numStr(r.port, "22"),
            target: r.target === "web" ? "web" : "mcp",
        };
        for (const k of ENDPOINT_STR_KEYS) next[k] = optStr(r[k]) ?? "";
        setForm(next);
        setShowAdd(true);
    };

    const canSubmitAdd =
        form.endpointId.trim().length > 0 &&
        (form.provider === "cloudflared"
            ? Boolean(form.token.trim() || form.tokenSecret.trim() || form.editingHasToken)
            : form.provider === "ssh"
              ? form.host.trim().length > 0 && validPort(form.remotePort)
              : form.serverHost.trim().length > 0 &&
                validPort(form.serverPort) &&
                validPort(form.remotePort));

    type EpFieldOpts = {
        autoComplete?: string;
        placeholder?: string;
        type?: "number" | "password" | "text" | "url";
    };
    const inputField = (key: EndpointPlainKey, label: string, opts?: EpFieldOpts) => (
        <P.CompactInput
            autoComplete={opts?.autoComplete}
            key={key}
            label={label}
            onChange={(v) => setField(key, v)}
            placeholder={opts?.placeholder}
            type={opts?.type}
            value={form[key]}
        />
    );
    const tokenHint = form.editingHasToken ? "Stored token retained unless changed" : undefined;
    const providerFields: readonly [EndpointPlainKey, string, EpFieldOpts?][] =
        form.provider === "cloudflared"
            ? [
                  [
                      "token",
                      `Tunnel Token${form.editingHasToken ? " (leave blank to keep existing)" : ""}`,
                      {
                          autoComplete: "off",
                          placeholder: tokenHint ?? "Cloudflare tunnel token",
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
                        { autoComplete: "off", placeholder: tokenHint, type: "password" },
                    ],
                    [
                        "tokenSecret",
                        "Token Secret Slot (optional)",
                        { placeholder: "e.g. frpToken" },
                    ],
                ];

    const renderEpCells = (row: Record<string, JsonValue>) => {
        const id = row.id as string;
        const enabled = row.enabled !== false;
        const publicUrl = optStr(row.publicUrl);
        const err = optStr(row.error);
        const dis =
            ctx.disabled || rpc.busyKey === `toggle:${id}` || rpc.busyKey === `remove:${id}`;
        return [
            ["mono", id],
            <Tag>{str(row.provider, "unknown")}</Tag>,
            ["mono", str(row.target, "mcp")],
            <StatusTag status={rowState(row)} />,
            ["mono muted", optStr(row.origin) ?? "—"],
            publicUrl ? (
                <Row>
                    <a
                        className="explorer-link-btn explorer-mono"
                        href={publicUrl}
                        rel="noreferrer"
                        target="_blank"
                    >
                        {publicUrl}
                    </a>
                    <CopyButton value={publicUrl} />
                </Row>
            ) : (
                <Muted />
            ),
            err ? <span className="explorer-error-inline">{err}</span> : <Muted />,
            <Row>
                <ActionBtn disabled={dis} label="Edit" onClick={() => startEditRow(row)} />
                {enabled
                    ? ep.confirm(
                          `toggle:${id}`,
                          "Disable",
                          "disable",
                          { id },
                          {
                              className: "explorer-tonal-btn sm",
                              disabled: dis,
                              notice: `Disabled endpoint "${id}".`,
                          },
                      )
                    : ep.btn(
                          `toggle:${id}`,
                          "Enable",
                          "enable",
                          { id },
                          {
                              disabled: dis,
                              notice: `Enabled endpoint "${id}".`,
                              variant: "exec-sm",
                          },
                      )}
                {ep.confirm(
                    `remove:${id}`,
                    "Remove",
                    "remove",
                    { id },
                    { disabled: dis, notice: `Removed endpoint "${id}".` },
                )}
            </Row>,
        ] as const;
    };

    return (
        <Stack>
            <OverviewBar
                actions={
                    <Row>
                        <ActionBtn
                            active={showAdd}
                            disabled={rpc.busy}
                            label={showAdd ? "Close Form" : "+ Add Endpoint"}
                            onClick={() => (resetForm(), setShowAdd((v) => !v))}
                        />
                        {ep.btn("reload", "Reload", "reload", undefined, {
                            notice: "Reloaded access endpoints.",
                        })}
                        <RefreshBtn
                            busy={query.loading}
                            disabled={rpc.busyKey !== undefined}
                            onClick={() => void query.reload()}
                        />
                    </Row>
                }
                items={[
                    ["Endpoints", rows.length],
                    ["Running", runningCount],
                    ["Errors", errorCount],
                    ["Disabled", disabledCount],
                ]}
            />
            <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
            {showAdd && (
                <ExplorerSection title="Configure Remote Access Endpoint">
                    <div className="explorer-access-upsert-grid">
                        {inputField("endpointId", "Endpoint ID", { placeholder: "cloudflare-mcp" })}
                        <P.CompactSelect
                            label="Provider"
                            onChange={(next) =>
                                resetForm({
                                    binary: form.binary,
                                    enabled: form.enabled,
                                    endpointId: form.endpointId,
                                    provider: next as EndpointFormState["provider"],
                                    publicUrl: form.publicUrl,
                                    target: form.target,
                                })
                            }
                            options={["cloudflared", "ssh", "frp"]}
                            value={form.provider}
                        />
                        <P.CompactSelect
                            label="Target"
                            onChange={(v) => setField("target", v as "mcp" | "web")}
                            options={["mcp", "web"]}
                            value={form.target}
                        />
                        {providerFields.map(([k, lbl, opts]) => inputField(k, lbl, opts))}
                        {inputField("publicUrl", "Public URL (optional)", {
                            placeholder: "https://mcp.example.com",
                            type: "url",
                        })}
                    </div>
                    <P.CollapsibleSection
                        bodyClassName="explorer-access-upsert-grid"
                        title="Advanced options (binary, arguments, SSH identity/options)"
                    >
                        {inputField("binary", "Binary path (optional)", {
                            placeholder: "cloudflared / ssh / frpc",
                        })}
                        {form.provider !== "ssh" &&
                            inputField("extraArgs", "Extra arguments (space-separated)", {
                                placeholder: "--protocol http2",
                            })}
                        {form.provider === "ssh" && (
                            <>
                                {inputField("identityFile", "Identity file", {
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
                        )}
                    </P.CollapsibleSection>
                    <div className="explorer-action-row">
                        <P.CheckboxRow
                            checked={form.enabled}
                            label="Enable immediately"
                            onChange={(v) => setField("enabled", v)}
                        />
                        <ActionBtn
                            busy={rpc.busyKey === "upsert"}
                            busyLabel="Saving…"
                            disabled={ctx.disabled || !canSubmitAdd}
                            label="Save Endpoint"
                            onClick={handleUpsert}
                            variant="exec-sm"
                        />
                    </div>
                </ExplorerSection>
            )}
            {rows.length > 0 && (
                <P.FilterBar
                    {...sf.filterProps}
                    ariaLabel="Filter access endpoints"
                    filters={[
                        ["all", `All (${rows.length})`],
                        runningCount > 0 && ["running", `Running (${runningCount})`],
                        errorCount > 0 && ["error", `Errors (${errorCount})`],
                        disabledCount > 0 && ["disabled", `Disabled (${disabledCount})`],
                    ]}
                    placeholder="Filter endpoints, provider, URL…"
                />
            )}
            <ExplorerSection flat title={`Remote Access Endpoints (${sf.filtered.length})`}>
                {query.loading && rows.length === 0 ? (
                    <Empty>Loading access endpoints…</Empty>
                ) : rows.length === 0 ? (
                    <Empty>
                        No remote access endpoints configured. Use <strong>+ Add Endpoint</strong>{" "}
                        above or run <code>devshell access cloudflare</code> /{" "}
                        <code>devshell access ssh</code>.
                    </Empty>
                ) : (
                    <DataTable
                        cells={renderEpCells}
                        columns="Endpoint|Provider|Target|State|Service URL|Public URL|Error|Actions"
                        empty="No endpoints match this filter."
                        items={sf.filtered}
                        keyOf={(row) => row.id as string}
                        rowProps={(row) =>
                            ({ "data-access-endpoint": row.id as string }) as Record<string, string>
                        }
                    />
                )}
            </ExplorerSection>
        </Stack>
    );
}

const EXT_HIDDEN_META_KEYS = new Set(
    "assets capabilities configPath contributions enabled failure hasConfig id secretSlots state version".split(
        " ",
    ),
);

export function ExtensionDetailView({
    ctx,
    customTab,
}: {
    ctx: ExplorerNodeContext;
    customTab?: { readonly label: string; readonly render: () => ReactNode };
}) {
    const extDomain = useDomainSnapshot(useWebDomains().extension);
    const extId = ctx.node.name;
    const [subTab, setSubTab] = useState<"custom" | "runtime">(customTab ? "custom" : "runtime");
    const [cascadeDisable, setCascadeDisable] = useState(false);
    const [purgeRemove, setPurgeRemove] = useState(false);
    const [slotEditor, setSlotEditor] = useState<{
        readonly key: string;
        readonly scope: string;
        readonly visibility?: string;
    }>();
    const [slotValue, setSlotValue] = useState("");
    const rpc = P.useRpcActions(ctx);

    useEffect(() => setSubTab(customTab ? "custom" : "runtime"), [customTab?.label, extId]);

    const metaQuery = P.useRpcQuery(async () => {
        const res = P.asRecord(await ctx.invoke("/extensions", "get", { extensionId: extId }));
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
        return rpc.exec(
            method,
            "/extensions",
            method,
            {
                extensionId: extId,
                ...(method === "disable" && cascadeDisable ? { cascade: true } : {}),
                ...(method === "remove" && purgeRemove ? { purge: true } : {}),
            },
            {
                notice: `${verb} ${extId}.`,
                onDone: () => method === "remove" && ctx.navigate("/extensions"),
                refresh: true,
                reload: method === "remove" ? undefined : metaQuery.reload,
            },
        );
    };

    const armedCheck = (checked: boolean, onChange: (v: boolean) => void, text: string) => (
        <P.CheckboxRow checked={checked} label={<Muted>{text}</Muted>} onChange={onChange} />
    );

    const failure = P.asRecord(record?.failure);
    const contributions =
        record && Input.isRecord(record.contributions)
            ? Object.entries(record.contributions).filter(
                  ([, items]) => Array.isArray(items) && items.length > 0,
              )
            : [];
    const secretSlots = P.asRecords(record?.secretSlots);
    const assets = P.asRecord(record?.assets);
    const assetBundles = P.asRecords(assets?.bundles);
    const extraEntries = record
        ? Object.entries(record).filter(([k]) => !EXT_HIDDEN_META_KEYS.has(k))
        : [];
    const builtin = isBuiltinExtensionId(extId);
    const catalog = findOfficialExtensionById(extId);

    const extLbl = (s: string) => (customTab ? `${s} Extension` : s);
    const extLinks = [
        ...webPages.map(
            (p) =>
                [
                    "Page",
                    "accent",
                    `p:${p.id}`,
                    webRouteHref({ id: p.id, page: "extension" }),
                    p.title,
                ] as const,
        ),
        ...webApps.map(
            (a) =>
                ["App", "neutral", `a:${a.id}`, extensionApplicationHref(a.id), a.title] as const,
        ),
    ];

    const runtimeBody = (
        <>
            {contributions.length > 0 && (
                <ExplorerSection
                    title={`Extension Point Contributions (${contributions.length} points)`}
                >
                    <DataTable
                        cells={([point, items]) => [
                            ["mono", point],
                            <Pills>
                                {(items as JsonValue[]).map((item, idx) => {
                                    const rec = P.asRecord(item);
                                    const id = str(rec?.id ?? item, String(idx));
                                    const scope = optStr(rec?.scopeLevel);
                                    return (
                                        <Tag
                                            key={`${point}:${id}:${idx}`}
                                            mono
                                            title={optStr(rec?.summary)}
                                        >
                                            {id}
                                            {scope ? ` (${scope})` : ""}
                                        </Tag>
                                    );
                                })}
                            </Pills>,
                        ]}
                        columns="Extension Point|Contributions"
                        items={contributions}
                        keyOf={([point]) => point}
                    />
                </ExplorerSection>
            )}
            {secretSlots.length > 0 && (
                <ExplorerSection
                    actions={
                        <NavLink
                            label="Open Secret Vault →"
                            nav={ctx.navigate}
                            to="/control/secret"
                        />
                    }
                    title={`Secret Slots (${secretSlots.length})`}
                >
                    {slotEditor && (
                        <div className="explorer-card-panel explorer-inline-form">
                            <span className="explorer-mono">{slotEditor.key}</span>
                            <P.CompactInput
                                ariaLabel={`Secret value for ${slotEditor.key}`}
                                onChange={setSlotValue}
                                placeholder="Enter secret value"
                                type="password"
                                value={slotValue}
                            />
                            {rpc.btn(
                                `slot:${slotEditor.key}`,
                                "Save Slot",
                                "/control/secret",
                                "persistentSet",
                                {
                                    bytesBase64: P.encodeUtf8Base64(slotValue),
                                    key: slotEditor.key,
                                    scope: slotEditor.scope,
                                    ...(slotEditor.visibility
                                        ? { visibility: slotEditor.visibility }
                                        : {}),
                                },
                                {
                                    disabled: !slotValue,
                                    notice: `Saved secret slot ${slotEditor.key}.`,
                                    onDone: () => (setSlotEditor(undefined), setSlotValue("")),
                                    reload: metaQuery.reload,
                                    variant: "exec-sm",
                                },
                            )}
                            <ActionBtn
                                label="Cancel"
                                onClick={() => (setSlotEditor(undefined), setSlotValue(""))}
                            />
                        </div>
                    )}
                    <P.SecretSlotsTable
                        disabled={ctx.disabled}
                        items={secretSlots}
                        onConfigure={(slot) => {
                            const v = slot.visibility;
                            setSlotEditor({
                                key: slot.key,
                                scope: slot.scope,
                                visibility:
                                    v === "model-hidden" || v === "model-blind" || v === "user-only"
                                        ? v
                                        : undefined,
                            });
                            setSlotValue("");
                        }}
                        scopeFor={() => `extension:${extId}`}
                    />
                </ExplorerSection>
            )}
            {(assets?.declared === true || assetBundles.length > 0) && (
                <ExplorerSection
                    title={`Assets (${assetBundles.length} bundle${assetBundles.length === 1 ? "" : "s"})`}
                >
                    {assetBundles.length === 0 ? (
                        <Empty>Assets declared; no materialized bundles cached yet.</Empty>
                    ) : (
                        <Pills>
                            {assetBundles.map((b, idx) => (
                                <Tag key={str(b.generation, String(idx))} mono>
                                    gen {str(b.generation)}
                                </Tag>
                            ))}
                        </Pills>
                    )}
                </ExplorerSection>
            )}
            <ExplorerSection title={`Mounted Capabilities (${mountedCaps.length})`}>
                {mountedCaps.length === 0 ? (
                    <Empty>No runtime capability objects are currently mounted for {extId}.</Empty>
                ) : (
                    <Pills>
                        {mountedCaps.map((cap) => (
                            <ActionBtn
                                key={cap.path}
                                onClick={() => ctx.navigate(cap.path)}
                                title={`Open ${cap.path}`}
                                variant="pill"
                            >
                                <span className={`explorer-dot ${cap.status}`} />
                                <Tag>{cap.scope}</Tag>
                                <span>{cap.label}</span>
                                <Muted>→</Muted>
                            </ActionBtn>
                        ))}
                    </Pills>
                )}
            </ExplorerSection>
            {extLinks.length > 0 && (
                <ExplorerSection title="Extension Pages">
                    <Pills>
                        {extLinks.map(([badge, tone, key, href, title]) => (
                            <a className="explorer-cap-pill" href={href} key={key}>
                                <Tag tone={tone}>{badge}</Tag>
                                <span>{title}</span>
                                <Muted>→</Muted>
                            </a>
                        ))}
                    </Pills>
                </ExplorerSection>
            )}
            {extraEntries.length > 0 && (
                <P.CollapsibleSection
                    subtitle="Generation hashes and runtime state details"
                    title={`Runtime Metadata (${extraEntries.length} fields)`}
                >
                    <DataTable
                        cells={([k, v]) => [
                            ["muted", EXT_FIELD_LABELS[k] ?? k],
                            typeof v === "string" && v.length > 30 ? (
                                <Row>
                                    <code className="explorer-mono" title={v}>
                                        {compactHash(v)}
                                    </code>
                                    <CopyButton value={v} />
                                </Row>
                            ) : Array.isArray(v) && v.length === 0 ? (
                                <Muted>None</Muted>
                            ) : (
                                <P.StructuredJson value={v} />
                            ),
                        ]}
                        columns="Field|Value"
                        items={extraEntries}
                        keyOf={([k]) => k}
                    />
                </P.CollapsibleSection>
            )}
        </>
    );

    return (
        <Stack>
            <SummaryStrip
                items={[
                    ["State", <StatusTag status={extState} />],
                    ["Type", builtin ? "Built-in" : "Installed"],
                    ["Version", str(record?.version), { mono: true }],
                    ["Capabilities", mountedCaps.length],
                ]}
            />
            {catalog?.description && (
                <p className="explorer-muted">
                    {catalog.description}
                    {catalog.runtime.kind === "on-demand" && (
                        <>
                            {" "}
                            <P.OnDemandRuntimeHint command={catalog.runtime.prepareCommand} />
                        </>
                    )}
                </p>
            )}
            {failure && (
                <Banner tone="deny">
                    <strong>Runtime failure</strong> — {str(failure.message)}
                </Banner>
            )}
            <div className="explorer-action-row">
                {enabled ? (
                    extId !== "comment" && (
                        <P.InlineConfirmButton
                            armedContent={armedCheck(
                                cascadeDisable,
                                setCascadeDisable,
                                "Cascade dependents",
                            )}
                            busyLabel="Disabling…"
                            className="explorer-tonal-btn sm"
                            confirmLabel="Confirm Disable"
                            disabled={rpc.busy}
                            isBusy={rpc.busyKey === "disable"}
                            label={extLbl("Disable")}
                            onConfirm={() => void act("disable")}
                        />
                    )
                ) : (
                    <ActionBtn
                        active
                        busy={rpc.busyKey === "enable"}
                        busyLabel="Enabling…"
                        disabled={rpc.busy}
                        label={extLbl("Enable")}
                        onClick={() => void act("enable")}
                    />
                )}
                <ActionBtn
                    busy={rpc.busyKey === "reload"}
                    busyLabel="Reloading…"
                    disabled={rpc.busy}
                    label={extLbl("Reload")}
                    onClick={() => void act("reload")}
                />
                {!builtin && (
                    <P.InlineConfirmButton
                        armedContent={armedCheck(purgeRemove, setPurgeRemove, "Purge data")}
                        busyLabel="Removing…"
                        confirmLabel={purgeRemove ? "Confirm Remove + Purge" : "Confirm Remove"}
                        disabled={rpc.busy}
                        isBusy={rpc.busyKey === "remove"}
                        label={extLbl("Remove")}
                        onConfirm={() => void act("remove")}
                    />
                )}
                {configTarget && (
                    <NavLink label="Edit Config →" nav={ctx.navigate} to={configTarget} />
                )}
            </div>
            {metaQuery.error && !record && !customTab && (
                <Banner tone="warn">
                    Extension lifecycle metadata unavailable: {metaQuery.error}
                </Banner>
            )}
            <P.ActionBanners error={rpc.error} notice={rpc.notice} />
            {customTab && (
                <P.ChipGroup
                    active={subTab}
                    ariaLabel="Extension sub-views"
                    items={[
                        ["custom", customTab.label],
                        ["runtime", "Extension & Runtime"],
                    ]}
                    onChange={setSubTab}
                    role="tablist"
                />
            )}
            {customTab && subTab === "custom" ? customTab.render() : runtimeBody}
        </Stack>
    );
}

export function ContextsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const { contexts } = useDomainSnapshot(useWebDomains().context);
    const rpc = P.useRpcActions(ctx);
    const ctxRpc = rpc.on("/contexts", { refresh: true });
    const sf = P.useSearchFilter<(typeof contexts)[number], "all" | "active" | "disabled">(
        contexts,
        {
            matchesFilter: (c, f) =>
                f === "all" || (f === "active" ? c.status === "active" : c.status !== "active"),
            matchesQuery: (c, q) =>
                c.ctxId.toLowerCase().includes(q) ||
                c.environments.some((e) => e.instance.toLowerCase().includes(q)),
        },
    );

    return (
        <Stack>
            <SummaryStrip items={[["Contexts", contexts.length]]} />
            {contexts.length > 0 && (
                <P.FilterBar
                    {...sf.filterProps}
                    ariaLabel="Filter contexts"
                    filters={[
                        ["all", `All (${contexts.length})`],
                        ["active", "Active"],
                        ["disabled", "Disabled"],
                    ]}
                    placeholder="Filter by context ID or instance…"
                />
            )}
            <P.ActionBanners error={rpc.error} notice={rpc.notice} />
            <DataTable
                cells={(c) => {
                    const updated = P.formatLocalTime(c.lastAccessedAt ?? c.createdAt);
                    const shortId =
                        c.ctxId.length > 22
                            ? `${c.ctxId.slice(0, 14)}…${c.ctxId.slice(-4)}`
                            : c.ctxId;
                    return [
                        <Row>
                            <code className="explorer-mono" title={c.ctxId}>
                                {shortId}
                            </code>
                            <CopyButton value={c.ctxId} />
                        </Row>,
                        ["mono muted", c.environments.map((e) => e.instance).join(", ") || "—"],
                        [
                            "mono muted",
                            <time dateTime={updated.full} title={updated.full}>
                                {updated.short}
                            </time>,
                        ],
                        <StatusTag status={c.status} />,
                        <Row>
                            <NavLink
                                label="Open →"
                                nav={ctx.navigate}
                                to={`/contexts/${c.ctxId}`}
                            />
                            {ctxRpc.btn(
                                `renew:${c.ctxId}`,
                                "Renew",
                                "renew",
                                { ctxId: c.ctxId },
                                { notice: `Renewed ${shortId}.` },
                            )}
                            {c.status === "active" &&
                                ctxRpc.confirm(
                                    `disable:${c.ctxId}`,
                                    "Disable",
                                    "disable",
                                    { ctxId: c.ctxId },
                                    { notice: `Disabled ${shortId}.` },
                                )}
                        </Row>,
                    ];
                }}
                columns="Context|Instances|Updated|Status|Actions"
                empty={
                    contexts.length === 0
                        ? "No active contexts. Persistent execution contexts created by agents or CLI sessions appear here."
                        : "No contexts match the current filter."
                }
                items={sf.filtered}
                keyOf="ctxId"
            />
        </Stack>
    );
}

export function NetworkReverseView({ ctx }: { ctx: ExplorerNodeContext }) {
    const config = useDomainSnapshot(useWebDomains().config);
    const [created, setCreated] = useState<{
        readonly code: string;
        readonly commands?: Readonly<Record<string, string>>;
        readonly expiresAt?: string;
    }>();
    const formState = P.useFormState({ label: "", maxUses: "", ttlSeconds: "" });
    const form = formState.values;
    const rpc = P.useRpcActions(ctx);
    const query = P.useListQuery(ctx, "/network/reverse", "listInvites", { key: "invites" });
    const rev = rpc.on("/network/reverse", { reload: query.reload });
    const unavailable = Boolean(query.error?.toLowerCase().includes("not available"));
    const invites = query.data ?? [];
    const controllerUrl = P.nonEmptyStr(P.asRecord(config.view?.mcp)?.publicBaseUrl);

    const createInvite = () =>
        void rpc.run("create", async () => {
            const maxUses = P.parsePositiveInt(form.maxUses);
            const ttlSeconds = P.parsePositiveInt(form.ttlSeconds);
            const res = P.asRecord(
                await ctx.invoke("/network/reverse", "createInvite", {
                    ...trimOpt("label", form.label),
                    ...(maxUses !== undefined ? { maxUses } : {}),
                    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
                }),
            );
            const code = P.nonEmptyStr(res?.inviteCode, res?.code);
            if (res && code) {
                const commands: Record<string, string> = {};
                const cmdMap = P.asRecord(res.commands);
                for (const plat of ["linux", "macos", "windows"] as const) {
                    const v = P.nonEmptyStr(cmdMap?.[plat]);
                    if (v) commands[plat] = v;
                }
                if (Object.keys(commands).length === 0) {
                    commands.cli =
                        typeof res.command === "string"
                            ? res.command
                            : controllerUrl
                              ? `devshell connect --controller ${controllerUrl} --invite ${code}`
                              : `devshell connect --invite ${code}`;
                }
                setCreated({
                    code,
                    commands,
                    expiresAt: P.nonEmptyStr(P.asRecord(res.invite)?.expiresAt, res.expiresAt),
                });
            }
            formState.reset();
            await query.reload();
        });

    const summary = (
        <SummaryStrip
            items={[
                ["Reverse Management", unavailable ? "Disabled" : "Enabled"],
                ["Active Invites", invites.length],
            ]}
        />
    );
    if (unavailable) {
        return (
            <Stack>
                {summary}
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
            </Stack>
        );
    }
    return (
        <Stack>
            {summary}
            <Row>
                <P.InlineFields
                    disabled={rpc.busy}
                    fields={[
                        [
                            "label",
                            "Invite label",
                            { placeholder: "Optional invite label (e.g. macbook)" },
                        ],
                        ["maxUses", "Max uses", { type: "number", width: "110px" }],
                        [
                            "ttlSeconds",
                            "TTL seconds",
                            { placeholder: "TTL (sec)", type: "number", width: "110px" },
                        ],
                    ]}
                    onChange={formState.setField}
                    values={form}
                />
                <ActionBtn
                    busy={rpc.busyKey === "create"}
                    busyLabel="Creating…"
                    disabled={rpc.busy}
                    label="+ Create Invite"
                    onClick={createInvite}
                    variant="exec"
                />
            </Row>
            {created && (
                <div className="explorer-banner allow">
                    <div className="explorer-section-bar">
                        <span>
                            Invite code: <code className="explorer-mono">{created.code}</code>
                            {created.expiresAt && (
                                <span
                                    className="explorer-muted"
                                    title={P.formatLocalTime(created.expiresAt).full}
                                >
                                    {" "}
                                    · expires {P.formatLocalTime(created.expiresAt).short}
                                </span>
                            )}
                        </span>
                        <CopyButton label="Copy code" value={created.code} />
                    </div>
                    {created.commands &&
                        Object.entries(created.commands).map(([platform, cmd]) => (
                            <div className="explorer-compact-row" key={platform}>
                                <Tag>{platform}</Tag>
                                <code className="explorer-mono explorer-muted">{cmd}</code>
                                <CopyButton value={cmd} />
                            </div>
                        ))}
                </div>
            )}
            <P.ActionBanners error={rpc.error ?? query.error} />
            <DataTable
                cells={(inv) => {
                    const id = str(inv.inviteId ?? inv.id);
                    return [
                        ["mono", id],
                        str(inv.label),
                        ["muted", `${str(inv.usedCount, "0")} / ${str(inv.maxUses, "∞")}`],
                        P.expCell(inv.expiresAt),
                        rev.confirm(`revoke:${id}`, "Revoke", "revokeInvite", { inviteId: id }),
                    ];
                }}
                columns="Invite ID|Label|Uses|Expires|Action"
                empty="No active reverse invites."
                items={invites}
                keyOf={(inv) => str(inv.inviteId ?? inv.id)}
            />
            <ReverseMigrationPanel disabled={Boolean(ctx.disabled)} store={ctx.store} />
        </Stack>
    );
}

export function NetworkPeersView({ ctx }: { ctx: ExplorerNodeContext }) {
    const rpc = P.useRpcActions(ctx);
    const formState = P.useFormState({ initiatorHost: "", targetHost: "" });
    const form = formState.values;
    const query = P.useListQuery(ctx, "/network/peers", "list", { key: "nodes" });
    const grantsQuery = P.useListQuery(ctx, "/network/peers", "grants", {
        key: "grants",
        optional: true,
    });
    const peers = rpc.on("/network/peers", { reload: [query.reload, grantsQuery.reload] });
    const nodes = query.data ?? [];
    const grants = grantsQuery.data ?? [];

    return (
        <Stack>
            <OverviewBar
                actions={
                    <RefreshBtn
                        busy={query.loading}
                        disabled={grantsQuery.loading}
                        onClick={() => (void query.reload(), void grantsQuery.reload())}
                    />
                }
                items={[
                    ["Peers", nodes.length],
                    ["Active Grants", grants.length],
                ]}
            />
            <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
            <Row>
                <P.InlineFields
                    fields={[
                        [
                            "initiatorHost",
                            "Initiator host",
                            { placeholder: "Initiator worker host" },
                        ],
                        ["targetHost", "Target host"],
                    ]}
                    onChange={formState.setField}
                    values={form}
                />
                {peers.btn(
                    "connect",
                    "Connect Peers",
                    "connect",
                    {
                        initiatorHost: form.initiatorHost.trim(),
                        targetHost: form.targetHost.trim(),
                    },
                    {
                        busyLabel: "Connecting…",
                        disabled: !form.initiatorHost.trim() || !form.targetHost.trim(),
                        notice: `Connected ${form.initiatorHost.trim()} → ${form.targetHost.trim()}.`,
                        variant: "exec-sm",
                    },
                )}
            </Row>
            {query.loading && nodes.length === 0 ? (
                <Empty>Loading peers…</Empty>
            ) : (
                <DataTable
                    cells={(n) => [
                        ["mono", str(n.host ?? n.id)],
                        <StatusTag
                            status={
                                typeof n.status === "string"
                                    ? n.status
                                    : n.online === true
                                      ? "online"
                                      : n.online === false
                                        ? "offline"
                                        : "unknown"
                            }
                        />,
                        [
                            "mono muted",
                            [str(n.kind, ""), str(n.instance, "")].filter(Boolean).join(" · ") ||
                                "—",
                        ],
                        [
                            "mono muted",
                            P.nonEmptyStr(n.url, n.endpoint, n.transport) ??
                                (n.peerDirect === true
                                    ? "direct"
                                    : n.peerDirect === false
                                      ? "relay"
                                      : "—"),
                        ],
                    ]}
                    columns="Host|Status|Kind / Instance|Transport"
                    empty="No peer nodes registered. Peers appear when mesh networking or cross-host federation is configured."
                    items={nodes}
                    keyOf={(n, i) => str(n.host ?? n.id, String(i))}
                />
            )}
            <ExplorerSection title={`Peer Grants (${grants.length})`}>
                <DataTable
                    cells={(g, idx) => {
                        const gid = str(g.grantId, String(idx));
                        return [
                            ["mono", gid],
                            <Tag>{str(g.kind, "grant")}</Tag>,
                            ["mono muted", `${str(g.initiatorHost)} → ${str(g.targetHost)}`],
                            ["muted", P.maybeLocalTime(g.expiresAt)?.short ?? "—"],
                            peers.confirm(
                                `revoke:${gid}`,
                                "Revoke",
                                "revoke",
                                { grantId: gid },
                                {
                                    notice: `Revoked peer grant ${gid}.`,
                                    reload: grantsQuery.reload,
                                },
                            ),
                        ];
                    }}
                    columns="Grant ID|Kind|Route|Expires|Action"
                    empty="No active peer grants."
                    items={grants}
                    keyOf={(g, idx) => str(g.grantId, String(idx))}
                />
            </ExplorerSection>
        </Stack>
    );
}

export function NetworkDirectView({ ctx }: { ctx: ExplorerNodeContext }) {
    const rpc = P.useRpcActions(ctx);
    const snap = P.asRecord(ctx.stateSnapshot);
    const port = snap?.listeningPort;
    const spki = optStr(snap?.spkiSha256);
    const endpoints =
        Input.isRecord(snap?.endpoints) && Array.isArray(snap.endpoints.candidates)
            ? snap.endpoints.candidates
            : Array.isArray(snap?.endpoints)
              ? snap.endpoints
              : [];

    const formatEndpoint = (ep: JsonValue) => {
        const rec = P.asRecord(ep);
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
                    ? str(rec.url ?? rec.address ?? rec.host, JSON.stringify(ep))
                    : String(ep);
        return { copy: hostPort ?? text, text };
    };

    return (
        <Stack>
            <OverviewBar
                actions={rpc.btn(
                    "reprobe",
                    "Re-probe",
                    "/network/direct",
                    "reprobe",
                    {},
                    {
                        busyLabel: "Re-probing…",
                        notice: (res) =>
                            Input.isRecord(res) && typeof res.delivered === "number"
                                ? `Direct endpoints broadcast to ${res.delivered} connected worker${res.delivered === 1 ? "" : "s"}.`
                                : "Direct endpoints re-probed.",
                        refresh: true,
                    },
                )}
                items={[
                    ["Direct Transport", port ? "Listening" : "Disabled"],
                    ["Port", port ? String(port) : "—", { mono: true }],
                    ["Endpoints", endpoints.length],
                ]}
            />
            <P.ActionBanners error={rpc.error} notice={rpc.notice} />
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
                <Empty>Direct transport is not listening on this host.</Empty>
            )}
            {endpoints.length > 0 && (
                <ExplorerSection title={`Advertised Endpoints (${endpoints.length})`}>
                    <div className="explorer-compact-list">
                        {endpoints.map((ep, idx) => {
                            const { copy, text } = formatEndpoint(ep);
                            return (
                                <div className="explorer-compact-row" key={`${idx}:${text}`}>
                                    <code className="explorer-mono">{text}</code>
                                    <CopyButton value={copy} />
                                </div>
                            );
                        })}
                    </div>
                </ExplorerSection>
            )}
        </Stack>
    );
}

function formatLeaseDependencies(deps: JsonValue | undefined): string {
    const rec = P.asRecord(deps);
    if (!rec) return "—";
    return (
        [
            typeof rec.ctxId === "string" && rec.ctxId ? `ctx:${rec.ctxId}` : "",
            Array.isArray(rec.instanceIds) && rec.instanceIds.length > 0
                ? `instances:[${rec.instanceIds.map(String).join(", ")}]`
                : "",
            Array.isArray(rec.extensionIds) && rec.extensionIds.length > 0
                ? `ext:[${rec.extensionIds.map(String).join(", ")}]`
                : "",
            rec.policyScope === true ? "policy" : "",
        ]
            .filter(Boolean)
            .join(" · ") || "—"
    );
}

export function DebugLeasesView({ ctx }: { ctx: ExplorerNodeContext }) {
    const rpc = P.useRpcActions(ctx);
    const query = P.useListQuery(ctx, "/debug/leases", "list", { key: "leases" });
    const appQuery = P.useListQuery(ctx, "/debug/leases", "mcpAppLeases", { optional: true });
    const leaseRpc = rpc.on("/debug/leases");
    const leases = query.data ?? [];
    const appLeases = appQuery.data ?? [];
    const sf = P.useSearchFilter(leases, {
        matchesQuery: (l, q) => JSON.stringify(l).toLowerCase().includes(q),
    });

    return (
        <Stack>
            <SummaryStrip
                items={[
                    ["Revocation Leases", leases.length],
                    ["MCP App Leases", appLeases.length],
                ]}
            />
            <ExplorerSection
                actions={
                    <Row>
                        {leases.length > 0 && (
                            <P.CompactInput
                                ariaLabel="Filter leases"
                                onChange={sf.setQuery}
                                placeholder="Filter leases…"
                                type="search"
                                value={sf.query}
                            />
                        )}
                        <RefreshBtn
                            disabled={query.loading || appQuery.loading}
                            onClick={() => (void query.reload(), void appQuery.reload())}
                            variant="link"
                        />
                    </Row>
                }
                bar
                flat
                title={`Active Leases (${leases.length})`}
            >
                <P.ActionBanners error={rpc.error ?? query.error} notice={rpc.notice} />
                <DataTable
                    cells={(lease, idx) => {
                        const id = str(lease.leaseId ?? lease.id, String(idx));
                        const exp = P.maybeLocalTime(lease.expiresAtMs)?.short;
                        return [
                            ["mono", id],
                            [
                                "mono muted",
                                lease.dependencies !== undefined
                                    ? formatLeaseDependencies(lease.dependencies)
                                    : str(lease.targetPath ?? lease.path),
                            ],
                            <div className="explorer-cell-stack">
                                <StatusTag status={str(lease.state, "active")} />
                                {exp && <Muted>exp {exp}</Muted>}
                                {P.nonEmptyStr(lease.revocationReason) && (
                                    <Muted>{String(lease.revocationReason)}</Muted>
                                )}
                            </div>,
                            leaseRpc.confirm(
                                id,
                                "Revoke",
                                "revoke",
                                { leaseId: id },
                                { notice: `Revoked lease ${id}.`, reload: query.reload },
                            ),
                        ];
                    }}
                    columns="Lease|Dependencies|State / Expires|Action"
                    items={sf.filtered}
                    keyOf={(lease, idx) => str(lease.leaseId ?? lease.id, String(idx))}
                    pagination={sf.pager(
                        10,
                        leases.length === 0 ? "No active revocation leases." : undefined,
                    )}
                />
            </ExplorerSection>
            <ExplorerSection flat title={`MCP App Leases (${appLeases.length})`}>
                <DataTable
                    cells={(entry, idx) => {
                        const inst = str(entry.instance);
                        const ctxId = str(entry.ctxId);
                        return [
                            ["mono", inst],
                            ["mono muted", ctxId],
                            str(entry.tokenCount, "0"),
                            leaseRpc.confirm(
                                `mcp:${inst}:${ctxId}:${idx}`,
                                "Revoke",
                                "revokeMcpAppLease",
                                { ctxId, instance: inst },
                                {
                                    notice: `Revoked MCP App lease for ${inst} (${ctxId}).`,
                                    reload: appQuery.reload,
                                },
                            ),
                        ];
                    }}
                    columns="Instance|Context|Tokens|Action"
                    empty="No active MCP App leases."
                    items={appLeases}
                    keyOf={(entry, idx) => `${str(entry.instance)}:${str(entry.ctxId)}:${idx}`}
                />
            </ExplorerSection>
        </Stack>
    );
}

export function DebugPatchesView({ ctx }: { ctx: ExplorerNodeContext }) {
    const query = P.useRpcQuery(async () => {
        try {
            return {
                cliOnly: false as const,
                items: P.extractRecords(await ctx.invoke("/debug/patches", "list", {}), "patches"),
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
        <Stack>
            <SummaryStrip items={[["Loaded Patches", cliOnly ? "CLI Only" : patches.length]]} />
            {cliOnly ? (
                <Banner tone="warn">
                    Runtime debug patches are restricted to the local owner CLI for security. Use{" "}
                    <code>devshell debug</code> in a local terminal to inspect or load patches.
                </Banner>
            ) : query.error ? (
                <Banner tone="deny">{query.error}</Banner>
            ) : (
                <DataTable
                    cells={(p) => [
                        ["mono", str(p.name ?? p.patchId)],
                        ["mono", str(p.target)],
                        ["muted", str(p.scope)],
                    ]}
                    columns="Patch|Target|Scope"
                    empty="No runtime debug patches loaded."
                    items={patches}
                    keyOf={(p, i) => str(p.patchId ?? p.id, String(i))}
                />
            )}
        </Stack>
    );
}

const MEMORY_METRIC_LABELS: Readonly<Record<string, string>> = {
    arrayBuffersBytes: "Array Buffers",
    externalBytes: "External Memory",
    heapSizeLimitBytes: "Heap Size Limit",
    heapTotalBytes: "Heap Total",
    heapUsedBytes: "Heap Used",
    mallocedMemoryBytes: "Malloced Memory",
    rssBytes: "Resident Set (RSS)",
};
const MEMORY_METRIC_KEYS =
    "rssBytes heapUsedBytes heapTotalBytes heapSizeLimitBytes externalBytes arrayBuffersBytes mallocedMemoryBytes".split(
        " ",
    );

export function DebugRuntimeView({ ctx }: { ctx: ExplorerNodeContext }) {
    const snap = P.asRecord(ctx.stateSnapshot);
    const mem = P.asRecord(snap?.memory);
    const system = P.asRecord(snap?.system) as OperationalOverviewSystem | undefined;
    const platformLabel =
        typeof snap?.platform === "string" || typeof snap?.arch === "string"
            ? `${str(snap?.platform, "?")}/${str(snap?.arch, "?")}`
            : undefined;
    const uptimeSec = optNum(snap?.uptimeSeconds);
    const [heapUsed, heapTotal, heapLimit] = [
        optNum(mem?.heapUsedBytes),
        optNum(mem?.heapTotalBytes),
        optNum(mem?.heapSizeLimitBytes),
    ];
    const heapPct =
        heapUsed !== undefined && heapTotal && heapTotal > 0
            ? Math.min(100, Math.round((heapUsed / heapTotal) * 100))
            : undefined;
    const limitPct =
        heapUsed !== undefined && heapLimit && heapLimit > 0
            ? Math.min(100, (heapUsed / heapLimit) * 100)
            : undefined;
    const activeExts = P.asStrings(mem?.activeExtensions);
    const orderedMemRows: readonly [string, string, JsonValue][] = mem
        ? [
              ...MEMORY_METRIC_KEYS.filter((k) => mem[k] !== undefined).map(
                  (k): [string, string, JsonValue] => [k, MEMORY_METRIC_LABELS[k]!, mem[k]!],
              ),
              ...Object.entries(mem)
                  .filter(([k]) => k !== "activeExtensions" && !(k in MEMORY_METRIC_LABELS))
                  .map(([k, v]): [string, string, JsonValue] => [k, k, v]),
          ]
        : [];
    const action = P.useAsyncAction();

    return (
        <Stack>
            <OverviewBar
                actions={
                    <RefreshBtn
                        busy={action.busyKey === "refresh"}
                        disabled={action.busy}
                        onClick={() => void action.run("refresh", () => ctx.refresh())}
                    />
                }
                items={[
                    ["PID", str(snap?.pid), { mono: true }],
                    ["Ready", snap?.ready === true ? "Yes" : "No"],
                    ["Uptime", uptimeSec !== undefined ? Format.duration(uptimeSec) : "—"],
                    [
                        "RSS / Heap",
                        `${P.formatMb(mem?.rss ?? mem?.rssBytes)} / ${P.formatMb(mem?.heapUsed ?? mem?.heapUsedBytes)}`,
                    ],
                    platformLabel && [
                        "Runtime",
                        platformLabel,
                        { mono: true, sub: optStr(snap?.nodeVersion) },
                    ],
                ]}
            />
            {snap?.runtimeStale === true && (
                <Banner tone="warn">
                    Control runtime files have changed on disk since startup. Restart Control to
                    load the latest build.
                </Banner>
            )}
            {system && <SystemResources system={system} uptimeSeconds={uptimeSec} />}
            {heapPct !== undefined && (
                <div className="explorer-meter-card">
                    <div className="explorer-meter-head">
                        <span>V8 Heap Utilization</span>
                        <span className="explorer-mono explorer-muted">
                            {P.formatMb(heapUsed)} / {P.formatMb(heapTotal)} ({heapPct}% allocated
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
            )}
            {orderedMemRows.length > 0 && (
                <ExplorerSection title="Memory Breakdown">
                    <DataTable
                        cells={([k, label, v]) => [
                            ["muted", label],
                            [
                                "mono",
                                typeof v === "number" && k.endsWith("Bytes") ? (
                                    P.formatMb(v)
                                ) : (
                                    <P.StructuredJson value={v} />
                                ),
                            ],
                        ]}
                        columns="Metric|Value"
                        items={orderedMemRows}
                        keyOf={([k]) => k}
                    />
                </ExplorerSection>
            )}
            {activeExts.length > 0 && (
                <ExplorerSection title={`Active Runtime Extensions (${activeExts.length})`}>
                    <Pills>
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
                    </Pills>
                </ExplorerSection>
            )}
        </Stack>
    );
}
