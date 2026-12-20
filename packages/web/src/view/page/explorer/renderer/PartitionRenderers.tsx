import { useCallback, useEffect, useMemo, useState } from "react";
import { Format, Input, runInstanceProcess, type JsonValue } from "@portable-devshell/shared";

import { copyToClipboard } from "../../../../app/Clipboard.js";
import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { webRouteHref } from "../../../../app/Route.js";
import { overviewAlerts } from "../../../ReadModel.js";
import type { ExplorerNodeContext } from "./Registry.js";
import type { ExplorerTreeNode } from "../model/Tree.js";
import { configInstances } from "../../ConfigDraft.js";

function str(v: unknown, fallback = "—"): string {
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return fallback;
}

function mb(bytes: unknown): string {
    return typeof bytes === "number" && Number.isFinite(bytes)
        ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
        : "—";
}

function statusTagClass(status: string): string {
    const s = status.toLowerCase();
    if (s === "ready" || s === "active" || s === "healthy" || s === "running" || s === "connected")
        return "allow";
    if (s === "error" || s === "failed" || s === "degraded" || s === "denied") return "deny";
    return "neutral";
}

export function InlineConfirmButton({
    busyLabel,
    className = "explorer-tonal-btn sm danger",
    confirmLabel,
    disabled,
    isBusy,
    label,
    onConfirm,
}: {
    busyLabel?: string;
    className?: string;
    confirmLabel?: string;
    disabled?: boolean;
    isBusy?: boolean;
    label: string;
    onConfirm(): void;
}) {
    const [armed, setArmed] = useState(false);

    useEffect(() => {
        if (!armed) return;
        const timer = window.setTimeout(() => setArmed(false), 5000);
        return () => window.clearTimeout(timer);
    }, [armed]);

    if (isBusy) {
        return (
            <button className={className} disabled type="button">
                {busyLabel ?? `${label}…`}
            </button>
        );
    }

    if (armed) {
        return (
            <span className="explorer-confirm-inline">
                <button
                    className="explorer-tonal-btn sm danger-solid"
                    disabled={disabled}
                    onClick={() => {
                        setArmed(false);
                        onConfirm();
                    }}
                    type="button"
                >
                    {confirmLabel ?? `Confirm ${label}`}
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => setArmed(false)}
                    type="button"
                >
                    Cancel
                </button>
            </span>
        );
    }

    return (
        <button
            className={className}
            disabled={disabled}
            onClick={() => setArmed(true)}
            type="button"
        >
            {label}
        </button>
    );
}

export function StructuredJson({ value }: { value: JsonValue }) {
    if (value === null || value === undefined) return <span className="explorer-muted">—</span>;
    if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
        return <span className="explorer-mono">{String(value)}</span>;
    }
    if (Array.isArray(value)) {
        if (value.length === 0) return <span className="explorer-muted">Empty list</span>;
        return (
            <details className="explorer-nested-details">
                <summary className="explorer-muted">{value.length} item(s)</summary>
                <div className="explorer-nested-body">
                    {value.map((item, i) => (
                        <div className="explorer-nested-row" key={i}>
                            <span className="explorer-mono explorer-muted">[{i}]</span>
                            <StructuredJson value={item} />
                        </div>
                    ))}
                </div>
            </details>
        );
    }
    const entries = Object.entries(value);
    if (entries.length === 0) return <span className="explorer-muted">Empty object</span>;
    return (
        <details className="explorer-nested-details">
            <summary className="explorer-muted">{entries.length} field(s)</summary>
            <div className="explorer-nested-body">
                {entries.map(([k, v]) => (
                    <div className="explorer-nested-row" key={k}>
                        <span className="explorer-mono explorer-muted">{k}</span>
                        <StructuredJson value={v} />
                    </div>
                ))}
            </div>
        </details>
    );
}

export function ControlOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const overview = useDomainSnapshot(domains.overview);
    const instances = useDomainSnapshot(domains.instances);
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | undefined>(undefined);
    const [extCount, setExtCount] = useState<number | undefined>(undefined);

    useEffect(() => {
        void ctx
            .invoke("/extensions", "list", {})
            .then((res) => {
                const arr = Array.isArray(res)
                    ? res
                    : Input.isRecord(res) && Array.isArray(res.extensions)
                      ? res.extensions
                      : undefined;
                if (arr) setExtCount(arr.length);
            })
            .catch(() => {});
    }, [ctx]);

    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const counts = snap && Input.isRecord(snap.counts) ? snap.counts : undefined;
    const health = str(snap?.health, overview.overview?.health ?? "unknown");
    const alerts = overview.overview ? overviewAlerts(overview.overview) : [];
    const readyInst = instances.instances.filter((i) => i.snapshot.status === "ready").length;
    const totalInst = instances.instances.length;
    const extTotal = typeof counts?.extensions === "number" ? counts.extensions : extCount;

    const restartControl = async () => {
        setBusy(true);
        setErr(undefined);
        try {
            await ctx.invoke("/control/server", "restart", {});
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Health</span>
                    <strong className="explorer-metric-value">{health}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Instances</span>
                    <strong className="explorer-metric-value">
                        {readyInst} / {totalInst}
                    </strong>
                    <span className="explorer-metric-sub">ready</span>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Extensions</span>
                    <strong className="explorer-metric-value">{extTotal ?? "—"}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Alerts</span>
                    <strong className="explorer-metric-value">{alerts.length}</strong>
                </div>
            </div>

            <div className="explorer-action-row">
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
                <InlineConfirmButton
                    busyLabel="Restarting…"
                    confirmLabel="Confirm Restart"
                    disabled={busy || ctx.disabled}
                    isBusy={busy}
                    label="Restart Control"
                    onConfirm={() => void restartControl()}
                />
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}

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
                                <th>Status</th>
                                <th>Daemon / Connection</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {instances.instances.map((inst) => (
                                <tr key={inst.name}>
                                    <td className="explorer-mono">{inst.name}</td>
                                    <td>
                                        <span
                                            className={`explorer-tag ${statusTagClass(inst.snapshot.status)}`}
                                        >
                                            {inst.snapshot.status}
                                        </span>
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
                        {alerts.map((a, i) => (
                            <li className={`explorer-alert-item ${a.severity}`} key={i}>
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
    const [status, setStatus] = useState<Record<string, JsonValue> | undefined>(undefined);
    const [busy, setBusy] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);

    const load = useCallback(async () => {
        setErr(undefined);
        try {
            const res = await ctx.invoke(ctx.node.path, "status", { includeMemory: true });
            if (Input.isRecord(res)) setStatus(res);
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        }
    }, [ctx]);

    useEffect(() => {
        void load();
    }, [load]);

    const run = async (method: "restart" | "shutdown") => {
        setBusy(method);
        setErr(undefined);
        try {
            await ctx.invoke(ctx.node.path, method, {});
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(undefined);
        }
    };

    const mem = status && Input.isRecord(status.memory) ? status.memory : undefined;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Status</span>
                    <strong className="explorer-metric-value">
                        {status?.ready === true ? "ready" : status ? "starting" : "…"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">PID</span>
                    <strong className="explorer-metric-value explorer-mono">
                        {str(status?.pid)}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Sandbox</span>
                    <strong className="explorer-metric-value">
                        {status?.sandboxEnabled === false ? "disabled" : "enabled"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Memory (RSS)</span>
                    <strong className="explorer-metric-value">
                        {mb(
                            mem && Input.isRecord(mem.control)
                                ? mem.control.rssBytes
                                : (mem?.rssBytes ?? mem?.rss),
                        )}
                    </strong>
                </div>
            </div>

            <div className="explorer-action-row">
                <button
                    className="explorer-tonal-btn sm"
                    disabled={busy !== undefined}
                    onClick={() => void load()}
                    type="button"
                >
                    Refresh
                </button>
                <InlineConfirmButton
                    busyLabel="Restarting…"
                    className="explorer-tonal-btn sm"
                    confirmLabel="Confirm Restart"
                    disabled={busy !== undefined || ctx.disabled}
                    isBusy={busy === "restart"}
                    label="Restart Control"
                    onConfirm={() => void run("restart")}
                />
                <InlineConfirmButton
                    busyLabel="Stopping…"
                    confirmLabel="Confirm Shutdown"
                    disabled={busy !== undefined || ctx.disabled}
                    isBusy={busy === "shutdown"}
                    label="Shutdown"
                    onConfirm={() => void run("shutdown")}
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
            {err ? <div className="explorer-banner deny">{err}</div> : null}
        </div>
    );
}

export function InstancesListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const config = useDomainSnapshot(domains.config);
    const [busyKey, setBusyKey] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [query, setQuery] = useState("");
    const [statusFilter, setStatusFilter] = useState<"all" | "issues" | "ready" | "stopped">("all");

    const ready = instances.filter((i) => i.snapshot.status === "ready").length;
    const running = instances.filter((i) => i.snapshot.daemonState === "running").length;
    const stopped = instances.length - running;
    const isIssue = (status: string) =>
        status !== "ready" && status !== "stopped" && status !== "starting";
    const issues = instances.filter((i) => isIssue(i.snapshot.status)).length;
    const enabledByName = new Map(
        configInstances(config.view).map((item) => [item.name, item.enabled]),
    );

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return instances.filter((inst) => {
            if (statusFilter === "ready" && inst.snapshot.status !== "ready") return false;
            if (statusFilter === "stopped" && inst.snapshot.daemonState === "running") return false;
            if (statusFilter === "issues" && !isIssue(inst.snapshot.status)) {
                return false;
            }
            if (q && !inst.name.toLowerCase().includes(q)) return false;
            return true;
        });
    }, [instances, query, statusFilter]);

    const act = async (name: string, op: "restart" | "start" | "stop") => {
        setBusyKey(`${name}:${op}`);
        setErr(undefined);
        setNotice(undefined);
        try {
            await runInstanceProcess(domains, name, op);
            const verb = op === "start" ? "Started" : op === "stop" ? "Stopped" : "Restarted";
            setNotice(`${verb} ${name}.`);
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyKey(undefined);
        }
    };

    const setEnabled = async (name: string, enabled: boolean) => {
        setBusyKey(`${name}:${enabled ? "enable" : "disable"}`);
        setErr(undefined);
        try {
            if (!(await ctx.store.setInstanceEnabled(name, enabled))) {
                setErr(
                    ctx.store.state.error ??
                        `${name} could not be ${enabled ? "enabled" : "disabled"}.`,
                );
                return;
            }
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyKey(undefined);
        }
    };

    const remove = async (name: string) => {
        setBusyKey(`${name}:delete`);
        setErr(undefined);
        try {
            if (!(await ctx.store.deleteInstance(name))) {
                setErr(ctx.store.state.error ?? `${name} could not be deleted.`);
                return;
            }
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyKey(undefined);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Total</span>
                    <strong className="explorer-metric-value">{instances.length}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Ready</span>
                    <strong className="explorer-metric-value">{ready}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Running</span>
                    <strong className="explorer-metric-value">{running}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Stopped</span>
                    <strong className="explorer-metric-value">{stopped}</strong>
                </div>
            </div>
            {instances.length > 0 ? (
                <div className="explorer-filter-bar">
                    <input
                        aria-label="Filter instances"
                        className="explorer-compact-input explorer-filter-input"
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search instances…"
                        type="search"
                        value={query}
                    />
                    <div className="explorer-filter-pills">
                        {(
                            [
                                ["all", `All (${instances.length})`],
                                ["ready", `Ready (${ready})`],
                                ["stopped", `Stopped (${stopped})`],
                                ...(issues > 0 ? [["issues", `Issues (${issues})`] as const] : []),
                            ] as const
                        ).map(([key, label]) => (
                            <button
                                className={`explorer-tonal-btn sm${statusFilter === key ? " active" : ""}`}
                                key={key}
                                onClick={() => setStatusFilter(key)}
                                type="button"
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {notice ? <div className="explorer-banner allow">{notice}</div> : null}
            {instances.length === 0 ? (
                <p className="explorer-empty-hint">No instances configured yet.</p>
            ) : filtered.length === 0 ? (
                <p className="explorer-empty-hint">No instances match the current filter.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Instance</th>
                            <th>Status</th>
                            <th>Daemon / Link</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {filtered.map((inst) => {
                            const isRunning = inst.snapshot.daemonState === "running";
                            return (
                                <tr key={inst.name}>
                                    <td>
                                        <button
                                            className="explorer-link-btn explorer-mono"
                                            onClick={() => ctx.navigate(`/instances/${inst.name}`)}
                                            type="button"
                                        >
                                            {inst.name}
                                        </button>
                                    </td>
                                    <td>
                                        <span
                                            className={`explorer-tag ${statusTagClass(inst.snapshot.status)}`}
                                        >
                                            {inst.snapshot.status}
                                        </span>
                                    </td>
                                    <td className="explorer-muted">
                                        {inst.snapshot.daemonState} ·{" "}
                                        {inst.snapshot.connectionState}
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            {isRunning ? (
                                                <>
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
                                                        className="explorer-tonal-btn sm"
                                                        disabled={
                                                            busyKey !== undefined || ctx.disabled
                                                        }
                                                        onClick={() =>
                                                            void act(inst.name, "restart")
                                                        }
                                                        type="button"
                                                    >
                                                        {busyKey === `${inst.name}:restart`
                                                            ? "Restarting…"
                                                            : "Restart"}
                                                    </button>
                                                    <InlineConfirmButton
                                                        busyLabel="Stopping…"
                                                        confirmLabel="Confirm Stop"
                                                        disabled={
                                                            busyKey !== undefined || ctx.disabled
                                                        }
                                                        isBusy={busyKey === `${inst.name}:stop`}
                                                        label="Stop"
                                                        onConfirm={() =>
                                                            void act(inst.name, "stop")
                                                        }
                                                    />
                                                </>
                                            ) : (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={busyKey !== undefined || ctx.disabled}
                                                    onClick={() => void act(inst.name, "start")}
                                                    type="button"
                                                >
                                                    {busyKey === `${inst.name}:start`
                                                        ? "Starting…"
                                                        : "Start"}
                                                </button>
                                            )}
                                            <button
                                                className="explorer-tonal-btn sm"
                                                onClick={() =>
                                                    ctx.navigate(`/config/instances/${inst.name}`)
                                                }
                                                type="button"
                                            >
                                                Config
                                            </button>
                                            {enabledByName.get(inst.name) === true ? (
                                                <InlineConfirmButton
                                                    busyLabel="Disabling…"
                                                    confirmLabel="Confirm Disable"
                                                    disabled={busyKey !== undefined || ctx.disabled}
                                                    isBusy={busyKey === `${inst.name}:disable`}
                                                    label="Disable"
                                                    onConfirm={() =>
                                                        void setEnabled(inst.name, false)
                                                    }
                                                />
                                            ) : enabledByName.get(inst.name) === false ? (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={busyKey !== undefined || ctx.disabled}
                                                    onClick={() => void setEnabled(inst.name, true)}
                                                    type="button"
                                                >
                                                    {busyKey === `${inst.name}:enable`
                                                        ? "Enabling…"
                                                        : "Enable"}
                                                </button>
                                            ) : null}
                                            <InlineConfirmButton
                                                busyLabel="Deleting…"
                                                confirmLabel="Confirm Delete"
                                                disabled={busyKey !== undefined || ctx.disabled}
                                                isBusy={busyKey === `${inst.name}:delete`}
                                                label="Delete"
                                                onConfirm={() => void remove(inst.name)}
                                            />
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

export function ExtensionsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [items, setItems] = useState<readonly Record<string, JsonValue>[]>([]);
    const [loading, setLoading] = useState(true);
    const [busyId, setBusyId] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<"all" | "disabled" | "enabled" | "failed">("all");

    const load = useCallback(async () => {
        setLoading(true);
        setErr(undefined);
        try {
            const res = await ctx.invoke("/extensions", "list", {});
            const arr = Array.isArray(res)
                ? res
                : Input.isRecord(res) && Array.isArray(res.extensions)
                  ? res.extensions
                  : [];
            setItems(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    }, [ctx]);

    useEffect(() => {
        void load();
    }, [load]);

    const act = async (id: string, method: "disable" | "enable" | "reload") => {
        setBusyId(`${id}:${method}`);
        setErr(undefined);
        setNotice(undefined);
        try {
            await ctx.invoke(`/extensions/${id}`, method, {});
            const verb =
                method === "enable" ? "Enabled" : method === "disable" ? "Disabled" : "Reloaded";
            setNotice(`${verb} ${id}.`);
            await load();
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyId(undefined);
        }
    };

    const enabledCount = items.filter((e) => e.enabled !== false).length;
    const disabledCount = items.length - enabledCount;
    const failedCount = items.filter((e) => str(e.status, "") === "error").length;

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return items.filter((ext) => {
            const id = str(ext.id ?? ext.extensionId, "").toLowerCase();
            const desc = str(ext.description ?? ext.summary, "").toLowerCase();
            const enabled = ext.enabled !== false;
            const failed = str(ext.status, "") === "error";
            if (filter === "enabled" && !enabled) return false;
            if (filter === "disabled" && enabled) return false;
            if (filter === "failed" && !failed) return false;
            if (q && !id.includes(q) && !desc.includes(q)) return false;
            return true;
        });
    }, [filter, items, query]);

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Installed</span>
                    <strong className="explorer-metric-value">{items.length}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Enabled</span>
                    <strong className="explorer-metric-value">{enabledCount}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Failed</span>
                    <strong className="explorer-metric-value">{failedCount}</strong>
                </div>
            </div>
            {items.length > 0 ? (
                <div className="explorer-filter-bar">
                    <input
                        aria-label="Filter extensions"
                        className="explorer-compact-input explorer-filter-input"
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search extensions by name or description…"
                        type="search"
                        value={query}
                    />
                    <div className="explorer-filter-pills">
                        {(
                            [
                                ["all", `All (${items.length})`],
                                ["enabled", `Enabled (${enabledCount})`],
                                ...(disabledCount > 0
                                    ? [["disabled", `Disabled (${disabledCount})`] as const]
                                    : []),
                                ...(failedCount > 0
                                    ? [["failed", `Failed (${failedCount})`] as const]
                                    : []),
                            ] as const
                        ).map(([key, label]) => (
                            <button
                                className={`explorer-tonal-btn sm${filter === key ? " active" : ""}`}
                                key={key}
                                onClick={() => setFilter(key)}
                                type="button"
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {notice ? <div className="explorer-banner allow">{notice}</div> : null}
            {loading && items.length === 0 ? (
                <p className="explorer-empty-hint">Loading extensions…</p>
            ) : items.length === 0 ? (
                <p className="explorer-empty-hint">No extensions installed.</p>
            ) : filtered.length === 0 ? (
                <p className="explorer-empty-hint">No extensions match the current filter.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Extension</th>
                            <th>Status</th>
                            <th>Version</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {filtered.map((ext) => {
                            const id = str(ext.id ?? ext.extensionId);
                            const desc = str(ext.description ?? ext.summary, "");
                            const enabled = ext.enabled !== false;
                            const status = str(ext.status, enabled ? "active" : "disabled");
                            return (
                                <tr key={id}>
                                    <td>
                                        <div className="explorer-cell-stack">
                                            <button
                                                className="explorer-link-btn explorer-mono"
                                                onClick={() => ctx.navigate(`/extensions/${id}`)}
                                                type="button"
                                            >
                                                {id}
                                            </button>
                                            {desc ? (
                                                <span className="explorer-muted">{desc}</span>
                                            ) : null}
                                        </div>
                                    </td>
                                    <td>
                                        <span className={`explorer-tag ${statusTagClass(status)}`}>
                                            {status}
                                        </span>
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        {str(ext.version)}
                                    </td>
                                    <td>
                                        <div className="explorer-inline-form">
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={busyId !== undefined || ctx.disabled}
                                                onClick={() =>
                                                    void act(id, enabled ? "disable" : "enable")
                                                }
                                                type="button"
                                            >
                                                {busyId ===
                                                `${id}:${enabled ? "disable" : "enable"}`
                                                    ? enabled
                                                        ? "Disabling…"
                                                        : "Enabling…"
                                                    : enabled
                                                      ? "Disable"
                                                      : "Enable"}
                                            </button>
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={busyId !== undefined || ctx.disabled}
                                                onClick={() => void act(id, "reload")}
                                                type="button"
                                            >
                                                {busyId === `${id}:reload`
                                                    ? "Reloading…"
                                                    : "Reload"}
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

const EXT_FIELD_LABELS: Readonly<Record<string, string>> = {
    author: "Author",
    description: "Description",
    homepage: "Homepage",
    lastKnownGoodGeneration: "Last Known Good",
    name: "Display Name",
    retired: "Retired Generations",
    selectedGeneration: "Selected Generation",
    source: "Source",
    state: "Install State",
    summary: "Summary",
};

const EXT_CONFIG_NAMES = new Set(["mcp", "network", "web"]);

function compactHash(value: string): string {
    return value.length > 30 ? `${value.slice(0, 16)}…${value.slice(-8)}` : value;
}

function findMountedExtensionCapabilities(
    root: ExplorerTreeNode | undefined,
    extId: string,
): readonly { readonly label: string; readonly path: string; readonly scope: string }[] {
    if (!root) return [];
    const found: { label: string; path: string; scope: string }[] = [];
    const seen = new Set<string>();
    const walk = (node: ExplorerTreeNode) => {
        const p = node.path;
        if (p.startsWith(`/extensions/${extId}/capabilities/`) && node.header && !seen.has(p)) {
            seen.add(p);
            found.push({ label: node.name, path: p, scope: "Control" });
        } else if (
            /^\/instances\/[^/]+\/[^/]+$/u.test(p) &&
            node.name === extId &&
            node.header &&
            !seen.has(p)
        ) {
            const inst = p.split("/")[2] ?? "";
            seen.add(p);
            found.push({ label: `${inst} / ${node.name}`, path: p, scope: "Instance" });
        } else if (extId === "artifact" && p === "/artifacts" && node.header && !seen.has(p)) {
            seen.add(p);
            found.push({ label: "/artifacts", path: p, scope: "Control" });
        }
        for (const child of node.children) walk(child);
    };
    walk(root);
    return found;
}

export function ExtensionDetailView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [busy, setBusy] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [copiedField, setCopiedField] = useState<string | undefined>(undefined);
    const [cascadeDisable, setCascadeDisable] = useState(false);
    const [purgeRemove, setPurgeRemove] = useState(false);
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const enabled = snap?.enabled !== false;
    const status = str(snap?.status, ctx.node.header?.status ?? "active");
    const configTarget = EXT_CONFIG_NAMES.has(ctx.node.name)
        ? `/config/${ctx.node.name}`
        : "/config/extensions";
    const mountedCaps = useMemo(
        () => findMountedExtensionCapabilities(ctx.root, ctx.node.name),
        [ctx.root, ctx.node.name],
    );

    const act = async (method: "disable" | "enable" | "reload" | "remove") => {
        setBusy(method);
        setErr(undefined);
        setNotice(undefined);
        try {
            const payload: JsonValue =
                method === "disable" && cascadeDisable
                    ? { cascade: true }
                    : method === "remove" && purgeRemove
                      ? { purge: true }
                      : {};
            await ctx.invoke(ctx.node.path, method, payload);
            const verb =
                method === "enable"
                    ? "Enabled"
                    : method === "disable"
                      ? "Disabled"
                      : method === "remove"
                        ? "Removed"
                        : "Reloaded";
            setNotice(`${verb} ${ctx.node.name}.`);
            await ctx.refresh();
            if (method === "remove") ctx.navigate("/extensions");
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(undefined);
        }
    };

    const copyVal = (field: string, value: string) => {
        void copyToClipboard(value);
        setCopiedField(field);
        window.setTimeout(() => {
            setCopiedField((cur) => (cur === field ? undefined : cur));
        }, 1800);
    };

    const extraEntries = snap
        ? Object.entries(snap).filter(([k]) => !["enabled", "id", "status", "version"].includes(k))
        : [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Status</span>
                    <strong className="explorer-metric-value">{status}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Enabled</span>
                    <strong className="explorer-metric-value">{enabled ? "Yes" : "No"}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Version</span>
                    <strong className="explorer-metric-value explorer-mono">
                        {str(snap?.version)}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Trust</span>
                    <strong className="explorer-metric-value">{str(snap?.trust)}</strong>
                </div>
            </div>

            <div className="explorer-action-row">
                {enabled ? (
                    <InlineConfirmButton
                        busyLabel="Disabling…"
                        confirmLabel="Confirm Disable"
                        disabled={busy !== undefined || ctx.disabled}
                        isBusy={busy === "disable"}
                        label="Disable"
                        onConfirm={() => void act("disable")}
                    />
                ) : (
                    <button
                        className="explorer-tonal-btn sm active"
                        disabled={busy !== undefined || ctx.disabled}
                        onClick={() => void act("enable")}
                        type="button"
                    >
                        {busy === "enable" ? "Enabling…" : "Enable"}
                    </button>
                )}
                <button
                    className="explorer-tonal-btn sm"
                    disabled={busy !== undefined || ctx.disabled}
                    onClick={() => void act("reload")}
                    type="button"
                >
                    {busy === "reload" ? "Reloading…" : "Reload"}
                </button>
                <InlineConfirmButton
                    busyLabel="Removing…"
                    confirmLabel={purgeRemove ? "Confirm Remove + Purge" : "Confirm Remove"}
                    disabled={busy !== undefined || ctx.disabled}
                    isBusy={busy === "remove"}
                    label="Remove"
                    onConfirm={() => void act("remove")}
                />
                <button
                    className="explorer-link-btn"
                    onClick={() => ctx.navigate(configTarget)}
                    type="button"
                >
                    Edit Config →
                </button>
            </div>
            <div className="explorer-inline-form">
                {enabled ? (
                    <label className="explorer-config-switch-row">
                        <input
                            checked={cascadeDisable}
                            onChange={(e) => setCascadeDisable(e.target.checked)}
                            type="checkbox"
                        />
                        <span className="explorer-muted">Cascade disable dependents</span>
                    </label>
                ) : null}
                <label className="explorer-config-switch-row">
                    <input
                        checked={purgeRemove}
                        onChange={(e) => setPurgeRemove(e.target.checked)}
                        type="checkbox"
                    />
                    <span className="explorer-muted">Purge data on remove</span>
                </label>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {notice ? <div className="explorer-banner allow">{notice}</div> : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Mounted Capabilities</h3>
                    <span className="explorer-muted">
                        Extension lifecycle lives here; runtime operations live on mounted
                        capability nodes.
                    </span>
                </div>
                {mountedCaps.length === 0 ? (
                    <p className="explorer-empty-hint">
                        No runtime capability objects are currently mounted for {ctx.node.name}.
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
                                <span className="explorer-tag neutral">{cap.scope}</span>
                                <span>{cap.label}</span>
                                <span className="explorer-muted">→</span>
                            </button>
                        ))}
                    </div>
                )}
            </section>

            {extraEntries.length > 0 ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Extension Details</h3>
                    </div>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Field</th>
                                <th>Value</th>
                            </tr>
                        </thead>
                        <tbody>
                            {extraEntries.map(([k, v]) => {
                                const isLongStr = typeof v === "string" && v.length > 30;
                                const isEmptyArr = Array.isArray(v) && v.length === 0;
                                return (
                                    <tr key={k}>
                                        <td className="explorer-muted">
                                            {EXT_FIELD_LABELS[k] ?? k}
                                        </td>
                                        <td>
                                            {isLongStr ? (
                                                <div className="explorer-inline-form">
                                                    <code className="explorer-mono" title={v}>
                                                        {compactHash(v)}
                                                    </code>
                                                    <button
                                                        className="explorer-tonal-btn sm"
                                                        onClick={() => copyVal(k, v)}
                                                        type="button"
                                                    >
                                                        {copiedField === k ? "Copied" : "Copy"}
                                                    </button>
                                                </div>
                                            ) : isEmptyArr ? (
                                                <span className="explorer-muted">None</span>
                                            ) : (
                                                <StructuredJson value={v} />
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            ) : null}
        </div>
    );
}

export function ContextsListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { contexts } = useDomainSnapshot(domains.context);
    const userContexts = contexts.filter((c) => !c.ctxId.startsWith("stateless-"));
    const internalCount = contexts.length - userContexts.length;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Contexts</span>
                    <strong className="explorer-metric-value">{userContexts.length}</strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Internal Stateless</span>
                    <strong className="explorer-metric-value">{internalCount}</strong>
                </div>
            </div>
            {userContexts.length === 0 ? (
                <p className="explorer-empty-hint">
                    No active user contexts. Persistent execution contexts created by agents or CLI
                    sessions appear here
                    {internalCount > 0
                        ? ` (${internalCount} internal stateless context(s) hidden)`
                        : ""}
                    .
                </p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Context</th>
                            <th>Instance</th>
                            <th>Status</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {userContexts.map((c) => (
                            <tr key={c.ctxId}>
                                <td className="explorer-mono">{c.ctxId}</td>
                                <td className="explorer-mono explorer-muted">
                                    {c.environments.map((e) => e.instance).join(", ") || "—"}
                                </td>
                                <td>
                                    <span className={`explorer-tag ${statusTagClass(c.status)}`}>
                                        {c.status}
                                    </span>
                                </td>
                                <td>
                                    <button
                                        className="explorer-link-btn"
                                        onClick={() => ctx.navigate(`/contexts/${c.ctxId}`)}
                                        type="button"
                                    >
                                        Open →
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

export function NetworkReverseView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [invites, setInvites] = useState<readonly Record<string, JsonValue>[]>([]);
    const [createdCode, setCreatedCode] = useState<string | undefined>(undefined);
    const [copiedCode, setCopiedCode] = useState(false);
    const [label, setLabel] = useState("");
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState<string | undefined>(undefined);
    const [unavailable, setUnavailable] = useState(false);

    const load = useCallback(async () => {
        setErr(undefined);
        setUnavailable(false);
        try {
            const res = await ctx.invoke("/network/reverse", "listInvites", {});
            const arr = Array.isArray(res)
                ? res
                : Input.isRecord(res) && Array.isArray(res.invites)
                  ? res.invites
                  : [];
            setInvites(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg.toLowerCase().includes("not available")) setUnavailable(true);
            else setErr(msg);
        }
    }, [ctx]);

    useEffect(() => {
        void load();
    }, [load]);

    const createInvite = async () => {
        setBusy(true);
        setErr(undefined);
        try {
            const res = await ctx.invoke(
                "/network/reverse",
                "createInvite",
                label.trim() ? { label: label.trim() } : {},
            );
            if (Input.isRecord(res) && typeof res.code === "string") setCreatedCode(res.code);
            setLabel("");
            await load();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    const revoke = async (inviteId: string) => {
        setBusy(true);
        setErr(undefined);
        try {
            await ctx.invoke("/network/reverse", "revokeInvite", { inviteId });
            await load();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Reverse Management</span>
                    <strong className="explorer-metric-value">
                        {unavailable ? "Disabled" : "Enabled"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Active Invites</span>
                    <strong className="explorer-metric-value">{invites.length}</strong>
                </div>
            </div>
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
                            className="explorer-compact-input"
                            disabled={busy || ctx.disabled}
                            onChange={(e) => setLabel(e.target.value)}
                            placeholder="Optional invite label (e.g. macbook)"
                            type="text"
                            value={label}
                        />
                        <button
                            className="explorer-exec-btn"
                            disabled={busy || ctx.disabled}
                            onClick={() => void createInvite()}
                            type="button"
                        >
                            {busy ? "Creating…" : "+ Create Invite"}
                        </button>
                    </div>
                    {createdCode ? (
                        <div className="explorer-banner allow explorer-banner-row">
                            <span>
                                Invite code: <code className="explorer-mono">{createdCode}</code>
                            </span>
                            <button
                                className="explorer-tonal-btn sm"
                                onClick={() => {
                                    void copyToClipboard(createdCode);
                                    setCopiedCode(true);
                                    window.setTimeout(() => setCopiedCode(false), 1800);
                                }}
                                type="button"
                            >
                                {copiedCode ? "Copied" : "Copy"}
                            </button>
                        </div>
                    ) : null}
                    {err ? <div className="explorer-banner deny">{err}</div> : null}
                    {invites.length === 0 ? (
                        <p className="explorer-empty-hint">No active reverse invites.</p>
                    ) : (
                        <table className="explorer-table">
                            <thead>
                                <tr>
                                    <th>Invite ID</th>
                                    <th>Label</th>
                                    <th>Uses</th>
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
                                            <td>
                                                <InlineConfirmButton
                                                    busyLabel="Revoking…"
                                                    confirmLabel="Confirm Revoke"
                                                    disabled={busy || ctx.disabled}
                                                    isBusy={busy}
                                                    label="Revoke"
                                                    onConfirm={() => void revoke(id)}
                                                />
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </>
            )}
        </div>
    );
}

export function NetworkPeersView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [nodes, setNodes] = useState<readonly Record<string, JsonValue>[]>([]);
    const [err, setErr] = useState<string | undefined>(undefined);

    useEffect(() => {
        void ctx
            .invoke("/network/peers", "list", {})
            .then((res) => {
                const arr = Input.isRecord(res) && Array.isArray(res.nodes) ? res.nodes : [];
                setNodes(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
            })
            .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
    }, [ctx]);

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Peers</span>
                    <strong className="explorer-metric-value">{nodes.length}</strong>
                </div>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {nodes.length === 0 ? (
                <p className="explorer-empty-hint">No peer nodes registered.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Host</th>
                            <th>Status</th>
                            <th>Details</th>
                        </tr>
                    </thead>
                    <tbody>
                        {nodes.map((n, i) => (
                            <tr key={str(n.host ?? n.id, String(i))}>
                                <td className="explorer-mono">{str(n.host ?? n.id)}</td>
                                <td>
                                    <span
                                        className={`explorer-tag ${statusTagClass(str(n.status))}`}
                                    >
                                        {str(n.status)}
                                    </span>
                                </td>
                                <td>
                                    <StructuredJson value={n} />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}

export function NetworkDirectView({ ctx }: { ctx: ExplorerNodeContext }) {
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const port = snap?.listeningPort;
    const spki = typeof snap?.spkiSha256 === "string" ? snap.spkiSha256 : undefined;
    const endpoints = Array.isArray(snap?.endpoints) ? snap.endpoints : [];

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Direct Transport</span>
                    <strong className="explorer-metric-value">
                        {port ? "Listening" : "Disabled"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Port</span>
                    <strong className="explorer-metric-value explorer-mono">
                        {port ? String(port) : "—"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Endpoints</span>
                    <strong className="explorer-metric-value">{endpoints.length}</strong>
                </div>
            </div>
            {spki ? (
                <div className="explorer-inline-form">
                    <span className="explorer-muted">SPKI SHA-256:</span>
                    <code className="explorer-mono">{spki}</code>
                    <button
                        className="explorer-tonal-btn sm"
                        onClick={() => void copyToClipboard(spki)}
                        type="button"
                    >
                        Copy
                    </button>
                </div>
            ) : (
                <p className="explorer-empty-hint">
                    Direct transport is not listening on this host.
                </p>
            )}
        </div>
    );
}

export function DebugLeasesView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [leases, setLeases] = useState<readonly Record<string, JsonValue>[]>([]);
    const [err, setErr] = useState<string | undefined>(undefined);

    const load = useCallback(async () => {
        setErr(undefined);
        try {
            const res = await ctx.invoke("/debug/leases", "list", {});
            const arr = Array.isArray(res) ? res : [];
            setLeases(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        }
    }, [ctx]);

    useEffect(() => {
        void load();
    }, [load]);

    const revoke = async (leaseId: string) => {
        try {
            await ctx.invoke("/debug/leases", "revoke", { leaseId });
            await load();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        }
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Active Leases</span>
                    <strong className="explorer-metric-value">{leases.length}</strong>
                </div>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {leases.length === 0 ? (
                <p className="explorer-empty-hint">No active revocation leases.</p>
            ) : (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Lease ID</th>
                            <th>State</th>
                            <th>Action</th>
                        </tr>
                    </thead>
                    <tbody>
                        {leases.map((l) => {
                            const id = str(l.leaseId ?? l.id);
                            return (
                                <tr key={id}>
                                    <td className="explorer-mono">{id}</td>
                                    <td>{str(l.state)}</td>
                                    <td>
                                        <InlineConfirmButton
                                            busyLabel="Revoking…"
                                            confirmLabel="Confirm Revoke"
                                            disabled={ctx.disabled}
                                            isBusy={false}
                                            label="Revoke"
                                            onConfirm={() => void revoke(id)}
                                        />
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

export function DebugPatchesView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [patches, setPatches] = useState<readonly Record<string, JsonValue>[]>([]);
    const [err, setErr] = useState<string | undefined>(undefined);

    useEffect(() => {
        void ctx
            .invoke("/debug/patches", "list", {})
            .then((res) => {
                const arr = Array.isArray(res)
                    ? res
                    : Input.isRecord(res) && Array.isArray(res.patches)
                      ? res.patches
                      : [];
                setPatches(arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)));
            })
            .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
    }, [ctx]);

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Loaded Patches</span>
                    <strong className="explorer-metric-value">{patches.length}</strong>
                </div>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {patches.length === 0 ? (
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

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-summary-strip">
                <div className="explorer-metric">
                    <span className="explorer-metric-label">PID</span>
                    <strong className="explorer-metric-value explorer-mono">
                        {str(snap?.pid)}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Ready</span>
                    <strong className="explorer-metric-value">
                        {snap?.ready === true ? "Yes" : "No"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">Uptime</span>
                    <strong className="explorer-metric-value">
                        {uptimeSec !== undefined ? Format.duration(uptimeSec) : "—"}
                    </strong>
                </div>
                <div className="explorer-metric">
                    <span className="explorer-metric-label">RSS / Heap</span>
                    <strong className="explorer-metric-value">
                        {mb(mem?.rss ?? mem?.rssBytes)} / {mb(mem?.heapUsed ?? mem?.heapUsedBytes)}
                    </strong>
                </div>
            </div>
            {heapPct !== undefined ? (
                <div className="explorer-meter-card">
                    <div className="explorer-meter-head">
                        <span>V8 Heap Utilization</span>
                        <span className="explorer-mono explorer-muted">
                            {mb(heapUsed)} / {mb(heapTotal)} ({heapPct}% allocated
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
                                            mb(v)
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
