import { useCallback, useEffect, useState } from "react";
import { Format, Input, runInstanceProcess, type JsonValue } from "@portable-devshell/shared";

import { copyToClipboard } from "../../../../app/Clipboard.js";
import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { overviewAlerts } from "../../../ReadModel.js";
import type { ExplorerNodeContext } from "./Registry.js";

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
        if (!window.confirm("Restart Control server? Active connections will briefly reconnect."))
            return;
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
                <button
                    className="explorer-tonal-btn sm danger"
                    disabled={busy || ctx.disabled}
                    onClick={() => void restartControl()}
                    type="button"
                >
                    {busy ? "Restarting…" : "Restart Control"}
                </button>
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
                                        <button
                                            className="explorer-link-btn"
                                            onClick={() => ctx.navigate(`/instances/${inst.name}`)}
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

    const run = async (method: "restart" | "shutdown", label: string) => {
        if (!window.confirm(`${label} Control server?`)) return;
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
                        {mb(mem && Input.isRecord(mem.control) ? mem.control.rssBytes : mem?.rss)}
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
                <button
                    className="explorer-tonal-btn sm"
                    disabled={busy !== undefined || ctx.disabled}
                    onClick={() => void run("restart", "Restart")}
                    type="button"
                >
                    {busy === "restart" ? "Restarting…" : "Restart Control"}
                </button>
                <button
                    className="explorer-tonal-btn sm danger"
                    disabled={busy !== undefined || ctx.disabled}
                    onClick={() => void run("shutdown", "Shut down")}
                    type="button"
                >
                    {busy === "shutdown" ? "Stopping…" : "Shutdown"}
                </button>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}
        </div>
    );
}

export function InstancesListView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const [busyKey, setBusyKey] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);

    const ready = instances.filter((i) => i.snapshot.status === "ready").length;
    const running = instances.filter((i) => i.snapshot.daemonState === "running").length;
    const stopped = instances.length - running;

    const act = async (name: string, op: "restart" | "start" | "stop") => {
        setBusyKey(`${name}:${op}`);
        setErr(undefined);
        try {
            await runInstanceProcess(domains, name, op);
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
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {instances.length === 0 ? (
                <p className="explorer-empty-hint">No instances configured yet.</p>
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
                        {instances.map((inst) => {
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
                                                        Restart
                                                    </button>
                                                    <button
                                                        className="explorer-tonal-btn sm danger"
                                                        disabled={
                                                            busyKey !== undefined || ctx.disabled
                                                        }
                                                        onClick={() => void act(inst.name, "stop")}
                                                        type="button"
                                                    >
                                                        Stop
                                                    </button>
                                                </>
                                            ) : (
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    disabled={busyKey !== undefined || ctx.disabled}
                                                    onClick={() => void act(inst.name, "start")}
                                                    type="button"
                                                >
                                                    Start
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
        try {
            await ctx.invoke(`/extensions/${id}`, method, {});
            await load();
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusyId(undefined);
        }
    };

    const enabledCount = items.filter((e) => e.enabled !== false).length;
    const failedCount = items.filter((e) => str(e.status, "") === "error").length;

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
            {err ? <div className="explorer-banner deny">{err}</div> : null}
            {loading && items.length === 0 ? (
                <p className="explorer-empty-hint">Loading extensions…</p>
            ) : items.length === 0 ? (
                <p className="explorer-empty-hint">No extensions installed.</p>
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
                        {items.map((ext) => {
                            const id = str(ext.id ?? ext.extensionId);
                            const enabled = ext.enabled !== false;
                            const status = str(ext.status, enabled ? "active" : "disabled");
                            return (
                                <tr key={id}>
                                    <td>
                                        <button
                                            className="explorer-link-btn explorer-mono"
                                            onClick={() => ctx.navigate(`/extensions/${id}`)}
                                            type="button"
                                        >
                                            {id}
                                        </button>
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
                                                {enabled ? "Disable" : "Enable"}
                                            </button>
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={busyId !== undefined || ctx.disabled}
                                                onClick={() => void act(id, "reload")}
                                                type="button"
                                            >
                                                Reload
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

export function ExtensionDetailView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [busy, setBusy] = useState<string | undefined>(undefined);
    const [err, setErr] = useState<string | undefined>(undefined);
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const enabled = snap?.enabled !== false;
    const status = str(snap?.status, ctx.node.header?.status ?? "active");

    const act = async (method: "disable" | "enable" | "reload") => {
        setBusy(method);
        setErr(undefined);
        try {
            await ctx.invoke(ctx.node.path, method, {});
            await ctx.refresh();
        } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(undefined);
        }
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
                <button
                    className={`explorer-tonal-btn sm${enabled ? " danger" : ""}`}
                    disabled={busy !== undefined || ctx.disabled}
                    onClick={() => void act(enabled ? "disable" : "enable")}
                    type="button"
                >
                    {enabled ? "Disable" : "Enable"}
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    disabled={busy !== undefined || ctx.disabled}
                    onClick={() => void act("reload")}
                    type="button"
                >
                    {busy === "reload" ? "Reloading…" : "Reload"}
                </button>
            </div>
            {err ? <div className="explorer-banner deny">{err}</div> : null}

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
                            {extraEntries.map(([k, v]) => (
                                <tr key={k}>
                                    <td className="explorer-mono explorer-muted">{k}</td>
                                    <td>
                                        <StructuredJson value={v} />
                                    </td>
                                </tr>
                            ))}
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
                    No user contexts active. {internalCount} internal stateless context(s) hidden.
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
                    <span className="explorer-metric-label">Active Invites</span>
                    <strong className="explorer-metric-value">{invites.length}</strong>
                </div>
            </div>
            <div className="explorer-inline-form">
                <input
                    className="explorer-compact-input"
                    disabled={unavailable || busy || ctx.disabled}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder="Optional invite label (e.g. macbook)"
                    type="text"
                    value={label}
                />
                <button
                    className="explorer-exec-btn"
                    disabled={unavailable || busy || ctx.disabled}
                    onClick={() => void createInvite()}
                    type="button"
                >
                    + Create Invite
                </button>
            </div>
            {unavailable ? (
                <p className="explorer-empty-hint">
                    Reverse connection management is not enabled on this server.
                </p>
            ) : null}
            {createdCode ? (
                <div className="explorer-banner allow">
                    Invite code: <code className="explorer-mono">{createdCode}</code>{" "}
                    <button
                        className="explorer-tonal-btn sm"
                        onClick={() => void copyToClipboard(createdCode)}
                        type="button"
                    >
                        Copy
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
                                        <button
                                            className="explorer-tonal-btn sm danger"
                                            disabled={busy || ctx.disabled}
                                            onClick={() => void revoke(id)}
                                            type="button"
                                        >
                                            Revoke
                                        </button>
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
                                        <button
                                            className="explorer-tonal-btn sm danger"
                                            disabled={ctx.disabled}
                                            onClick={() => void revoke(id)}
                                            type="button"
                                        >
                                            Revoke
                                        </button>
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

export function DebugRuntimeView({ ctx }: { ctx: ExplorerNodeContext }) {
    const snap = Input.isRecord(ctx.stateSnapshot) ? ctx.stateSnapshot : undefined;
    const mem = snap && Input.isRecord(snap.memory) ? snap.memory : undefined;
    const uptimeSec = typeof snap?.uptimeSeconds === "number" ? snap.uptimeSeconds : undefined;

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
            {mem ? (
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
                            {Object.entries(mem).map(([k, v]) => (
                                <tr key={k}>
                                    <td className="explorer-mono explorer-muted">{k}</td>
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
        </div>
    );
}
