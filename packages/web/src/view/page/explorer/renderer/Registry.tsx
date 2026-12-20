import { useEffect, useState, type ReactNode } from "react";
import {
    Format,
    Input,
    runInstanceProcess,
    type AuthExplainResult,
    type JsonValue,
    type VisibleObjectSummary,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { webRouteHref } from "../../../../app/Route.js";
import type { WebStore } from "../../../../state/Store.js";
import { Connections } from "../../Connections.js";
import { configInstances } from "../../ConfigDraft.js";
import {
    ReverseDirectProbeDetails,
    ReverseLinkBadge,
} from "../../../component/ReverseLinkBadge.js";
import { overviewAlerts, overviewToolCalls } from "../../../ReadModel.js";
import {
    isSubsidiaryStreamNode,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "../model/Tree.js";
import type { ExplorerStreamEntry } from "../model/ViewModel.js";
import { AccessPanel } from "../shell/AccessPanel.js";
import { StreamPanel } from "../shell/StreamPanel.js";
import { ConfigEditorView } from "./ConfigEditor.js";
import {
    ContextsListView,
    ControlOverviewView,
    ControlServerView,
    DebugLeasesView,
    DebugPatchesView,
    DebugRuntimeView,
    ExtensionDetailView,
    ExtensionsListView,
    InlineConfirmButton,
    InstancesListView,
    NetworkDirectView,
    NetworkPeersView,
    NetworkReverseView,
    StructuredJson,
} from "./PartitionRenderers.js";

export interface ExplorerNodeContext {
    readonly activeSpace: ExplorerSpaceOption;
    readonly detail?: VisibleObjectSummary;
    readonly disabled?: boolean;
    readonly explainMethod?: string;
    readonly initialInstanceTab?: "overview" | "connections";
    readonly node: ExplorerTreeNode;
    readonly root?: ExplorerTreeNode;
    readonly spaces: readonly ExplorerSpaceOption[];
    readonly store: WebStore;
    readonly stateError?: string;
    readonly stateSnapshot?: JsonValue;
    readonly stream: {
        readonly connected: boolean;
        readonly events: readonly ExplorerStreamEntry[];
        readonly gap: boolean;
        readonly hasMore: boolean;
        readonly loadingMore: boolean;
        readonly paused: boolean;
        clear(): void;
        loadOlder(): void;
        togglePause(): void;
    };
    explain(path: string, method: string, as?: string): Promise<AuthExplainResult>;
    invoke(path: string, method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    navigate(path: string, options?: { explainMethod?: string }): void;
    refresh(): Promise<void>;
}

export type ExplorerNodeRenderer = (ctx: ExplorerNodeContext) => ReactNode;

function InstanceOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const overviewState = useDomainSnapshot(domains.overview);
    const instancesState = useDomainSnapshot(domains.instances);
    const artifactState = useDomainSnapshot(domains.artifact);
    const configState = useDomainSnapshot(domains.config);
    const [busyId, setBusyId] = useState<string | undefined>(undefined);
    const [lifecycleBusy, setLifecycleBusy] = useState<"start" | "stop" | "restart" | undefined>(
        undefined,
    );
    const [managementBusy, setManagementBusy] = useState<
        "enable" | "disable" | "delete" | "refresh"
    >();
    const [detailTab, setDetailTab] = useState<"overview" | "connections">("overview");
    const [actionError, setActionError] = useState<string | undefined>(undefined);

    const instName = ctx.node.name;

    useEffect(() => {
        if (ctx.initialInstanceTab !== undefined) setDetailTab(ctx.initialInstanceTab);
    }, [ctx.initialInstanceTab]);
    const overview = overviewState.overview;
    const overviewInst = overview?.instances.find((item) => item.name === instName);
    const listEntry = instancesState.instances.find((item) => item.name === instName);
    const snapshot = overviewInst?.snapshot ?? listEntry?.snapshot;
    const worker = overviewInst?.worker;
    const alerts = overview
        ? overviewAlerts(overview).filter(
              (a) => a.title.includes(instName) || a.detail.includes(instName),
          )
        : [];
    const recentCalls = overview
        ? overviewToolCalls(overview)
              .filter((c) => c.instance === instName)
              .slice(0, 5)
        : [];
    const shares = artifactState.shares.filter((s) => s.source.instance === instName);
    const enabled = configInstances(configState.view).find(
        (item) => item.name === instName,
    )?.enabled;
    const capabilities = ctx.node.children.filter((c) => !isSubsidiaryStreamNode(c));
    const selfManaged = snapshot?.reverse?.managementMode === "selfManaged";
    const isStopped = (snapshot?.status ?? ctx.node.header?.status) === "stopped";
    const execCaps = capabilities.filter((c) =>
        /^(worker\.)?(bash|code|environ|exec|file|fs|git|pty|shell|task|terminal|workspace)/iu.test(
            c.name,
        ),
    );
    const toolCaps = capabilities.filter(
        (c) =>
            !execCaps.includes(c) &&
            /^(worker\.)?(artifact|direnv|mcp|recall|scheduler|secret|skill|storage|tool)/iu.test(
                c.name,
            ),
    );
    const otherCaps = capabilities.filter((c) => !execCaps.includes(c) && !toolCaps.includes(c));
    const capabilityGroups = [
        { items: execCaps, title: "Execution & Files" },
        { items: toolCaps, title: "Tools & Integrations" },
        { items: otherCaps, title: "Other" },
    ].filter((g) => g.items.length > 0);

    const runLifecycle = async (action: "start" | "stop" | "restart") => {
        setLifecycleBusy(action);
        setActionError(undefined);
        try {
            await runInstanceProcess(domains, instName, action);
            domains.overview.scheduleRefresh(0);
            await ctx.refresh();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setLifecycleBusy(undefined);
        }
    };

    const revokeShare = async (shareId: string) => {
        setBusyId(shareId);
        setActionError(undefined);
        try {
            await ctx.invoke("/artifacts", "revokeShare", { shareId });
            await ctx.refresh();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(undefined);
        }
    };

    const runManagement = async (action: "enable" | "disable" | "delete" | "refresh") => {
        setManagementBusy(action);
        setActionError(undefined);
        try {
            const succeeded =
                action === "enable"
                    ? await ctx.store.setInstanceEnabled(instName, true)
                    : action === "disable"
                      ? await ctx.store.setInstanceEnabled(instName, false)
                      : action === "delete"
                        ? await ctx.store.deleteInstance(instName)
                        : (await ctx.refresh(), true);
            if (!succeeded) {
                setActionError(ctx.store.state.error ?? `${instName} ${action} failed.`);
                return;
            }
            await ctx.refresh();
            if (action === "delete") ctx.navigate("/instances");
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setManagementBusy(undefined);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <h3 className="explorer-instance-title">{instName}</h3>
            <nav aria-label="Instance sections" className="explorer-instance-sections">
                <a href={webRouteHref({ page: "instances", instance: instName, view: "config" })}>
                    Config
                </a>
                <a
                    href={webRouteHref({
                        page: "instances",
                        instance: instName,
                        view: "connections",
                    })}
                >
                    Connections
                </a>
            </nav>
            <div className="explorer-summary-strip">
                <div className="explorer-summary-cell">
                    <span className="explorer-summary-label">Status</span>
                    <strong className={`explorer-summary-val ${ctx.node.header?.status ?? ""}`}>
                        {snapshot?.status ?? ctx.node.header?.status ?? "unknown"}
                    </strong>
                    <span className="explorer-muted">
                        {snapshot?.connectionState ?? snapshot?.daemonState ?? "instance"}
                    </span>
                </div>
                <div className="explorer-summary-cell">
                    <span className="explorer-summary-label">Transport</span>
                    {snapshot?.reverse ? (
                        <ReverseLinkBadge reverse={snapshot.reverse} />
                    ) : (
                        <strong className="explorer-summary-val">
                            {snapshot?.daemonState ?? "local"}
                        </strong>
                    )}
                </div>
                <div className="explorer-summary-cell">
                    <span className="explorer-summary-label">Worker</span>
                    <strong className="explorer-summary-val">
                        {worker ? `${worker.platform.os}/${worker.platform.arch}` : "—"}
                    </strong>
                    <span className="explorer-muted">
                        {worker
                            ? `v${worker.version}`
                            : overview?.controller.uptimeSeconds !== undefined
                              ? `ctrl up ${Format.duration(overview.controller.uptimeSeconds)}`
                              : "idle"}
                    </span>
                </div>
                <div className="explorer-summary-cell">
                    <span className="explorer-summary-label">Capabilities</span>
                    <strong className="explorer-summary-val">{capabilities.length}</strong>
                    <span className="explorer-muted">mounted</span>
                </div>
            </div>

            {!selfManaged ? (
                <div className="explorer-action-bar">
                    {isStopped ? (
                        <button
                            className="explorer-btn primary"
                            disabled={ctx.disabled || lifecycleBusy !== undefined}
                            onClick={() => void runLifecycle("start")}
                            type="button"
                        >
                            {lifecycleBusy === "start" ? "Starting..." : "Start"}
                        </button>
                    ) : (
                        <>
                            <a
                                className="explorer-btn primary"
                                href={webRouteHref({
                                    instance: instName,
                                    page: "terminal",
                                    tab: "instances",
                                })}
                            >
                                Open Terminal
                            </a>
                            <button
                                className="explorer-btn"
                                disabled={ctx.disabled || lifecycleBusy !== undefined}
                                onClick={() => void runLifecycle("restart")}
                                type="button"
                            >
                                {lifecycleBusy === "restart" ? "Restarting..." : "Restart"}
                            </button>
                            <InlineConfirmButton
                                busyLabel="Stopping..."
                                className="explorer-btn danger"
                                confirmLabel="Confirm Stop"
                                disabled={ctx.disabled || lifecycleBusy !== undefined}
                                isBusy={lifecycleBusy === "stop"}
                                label="Stop"
                                onConfirm={() => void runLifecycle("stop")}
                            />
                        </>
                    )}
                    <button
                        className="explorer-btn"
                        onClick={() => ctx.navigate(`/config/instances/${instName}`)}
                        type="button"
                    >
                        Edit Config →
                    </button>
                    <button
                        className="explorer-btn"
                        disabled={ctx.disabled || managementBusy !== undefined}
                        onClick={() => void runManagement("refresh")}
                        type="button"
                    >
                        {managementBusy === "refresh" ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            ) : null}

            <div className="explorer-detail-tabs" role="tablist" aria-label="Instance details">
                <button
                    aria-selected={detailTab === "overview"}
                    className={`explorer-tab${detailTab === "overview" ? " active" : ""}`}
                    onClick={() => setDetailTab("overview")}
                    role="tab"
                    type="button"
                >
                    Overview
                </button>
                <button
                    aria-selected={detailTab === "connections"}
                    className={`explorer-tab${detailTab === "connections" ? " active" : ""}`}
                    onClick={() => setDetailTab("connections")}
                    role="tab"
                    type="button"
                >
                    Connections
                </button>
            </div>

            {detailTab === "connections" ? (
                <Connections
                    disabled={Boolean(ctx.disabled)}
                    instance={instName}
                    store={ctx.store}
                />
            ) : null}

            {detailTab === "overview" && enabled !== undefined ? (
                <div className="explorer-action-row">
                    {enabled ? (
                        <InlineConfirmButton
                            className="explorer-tonal-btn sm danger"
                            confirmLabel="Confirm Disable"
                            disabled={ctx.disabled || managementBusy !== undefined}
                            isBusy={managementBusy === "disable"}
                            label="Disable"
                            onConfirm={() => void runManagement("disable")}
                        />
                    ) : (
                        <button
                            className="explorer-tonal-btn sm"
                            disabled={ctx.disabled || managementBusy !== undefined}
                            onClick={() => void runManagement("enable")}
                            type="button"
                        >
                            {managementBusy === "enable" ? "Enabling…" : "Enable"}
                        </button>
                    )}
                    <InlineConfirmButton
                        className="explorer-tonal-btn sm danger"
                        confirmLabel="Confirm Delete"
                        disabled={ctx.disabled || managementBusy !== undefined}
                        isBusy={managementBusy === "delete"}
                        label="Delete"
                        onConfirm={() => void runManagement("delete")}
                    />
                </div>
            ) : null}

            {actionError ? (
                <div className="explorer-banner deny" role="alert">
                    {actionError}
                </div>
            ) : null}

            {detailTab === "overview" ? (
                <>
                    {alerts.length > 0 ? (
                        <div className="explorer-flat-alerts">
                            {alerts.map((a) => (
                                <div
                                    className={`explorer-banner ${a.severity === "critical" ? "deny" : "warn"}`}
                                    key={a.id}
                                >
                                    <strong>{a.title}</strong> — {a.detail}
                                </div>
                            ))}
                        </div>
                    ) : null}

                    {snapshot?.reverse?.lastProbe ? (
                        <section className="explorer-flat-section">
                            <h3 className="explorer-section-heading">
                                Reverse Link & Direct Probes
                            </h3>
                            <ReverseDirectProbeDetails probe={snapshot.reverse.lastProbe} />
                        </section>
                    ) : null}

                    <section className="explorer-flat-section">
                        <h3 className="explorer-section-heading">Mounted Capabilities</h3>
                        {capabilities.length === 0 ? (
                            <p className="explorer-empty-hint">
                                No capabilities mounted on this instance.
                            </p>
                        ) : (
                            <div className="explorer-cap-groups">
                                {capabilityGroups.map((group) => (
                                    <div className="explorer-cap-group" key={group.title}>
                                        <span className="explorer-cap-group-label">
                                            {group.title}
                                        </span>
                                        <div className="explorer-cap-pills">
                                            {group.items.map((cap) => (
                                                <button
                                                    className="explorer-cap-pill"
                                                    key={cap.path}
                                                    onClick={() => ctx.navigate(cap.path)}
                                                    type="button"
                                                >
                                                    <span
                                                        className={`explorer-dot ${cap.header?.status ?? "active"}`}
                                                    />
                                                    <span className="explorer-mono">
                                                        {cap.name}
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    <div className="explorer-flat-grid">
                        <section className="explorer-flat-section">
                            <div className="explorer-section-bar">
                                <h3 className="explorer-section-heading">Recent Tool Calls</h3>
                                <button
                                    className="explorer-link-btn"
                                    onClick={() => ctx.navigate("/debug/audit")}
                                    type="button"
                                >
                                    Audit →
                                </button>
                            </div>
                            {recentCalls.length === 0 ? (
                                <p className="explorer-empty-hint">
                                    No recent calls for {instName}.
                                </p>
                            ) : (
                                <div className="explorer-compact-list">
                                    {recentCalls.map((call) => (
                                        <div className="explorer-compact-row" key={call.callId}>
                                            <span className="explorer-mono">{call.toolName}</span>
                                            <span
                                                className={`explorer-tag ${call.status === "failed" || call.status === "denied" ? "deny" : "neutral"}`}
                                            >
                                                {call.status}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </section>

                        <section className="explorer-flat-section">
                            <div className="explorer-section-bar">
                                <h3 className="explorer-section-heading">Instance Shares</h3>
                                <button
                                    className="explorer-link-btn"
                                    onClick={() => ctx.navigate("/artifacts")}
                                    type="button"
                                >
                                    All →
                                </button>
                            </div>
                            {shares.length === 0 ? (
                                <p className="explorer-empty-hint">No active artifact shares.</p>
                            ) : (
                                <div className="explorer-compact-list">
                                    {shares.map((share) => (
                                        <div className="explorer-compact-row" key={share.shareId}>
                                            <span className="explorer-mono">
                                                {share.downloadName || share.shareId}
                                            </span>
                                            <button
                                                className="explorer-link-btn danger"
                                                disabled={busyId === share.shareId || ctx.disabled}
                                                onClick={() => void revokeShare(share.shareId)}
                                                type="button"
                                            >
                                                {busyId === share.shareId ? "…" : "Revoke"}
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </section>
                    </div>
                </>
            ) : null}
        </div>
    );
}

function AccessOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [leases, setLeases] = useState<readonly Record<string, JsonValue>[]>([]);
    const [leaseQuery, setLeaseQuery] = useState("");
    const [leasePage, setLeasePage] = useState(0);
    const [leaseError, setLeaseError] = useState<string | undefined>(undefined);
    const [busyLease, setBusyLease] = useState<string | undefined>(undefined);

    const loadLeases = async () => {
        try {
            const res = await ctx.invoke("/debug/leases", "list", {});
            const items =
                Input.isRecord(res) && Array.isArray(res.leases)
                    ? res.leases.filter((v): v is Record<string, JsonValue> => Input.isRecord(v))
                    : Array.isArray(res)
                      ? res.filter((v): v is Record<string, JsonValue> => Input.isRecord(v))
                      : [];
            setLeases(items);
            setLeaseError(undefined);
        } catch (err) {
            setLeaseError(err instanceof Error ? err.message : String(err));
        }
    };

    useEffect(() => {
        void loadLeases();
    }, [ctx.activeSpace.id]);

    const revoke = async (leaseId: string) => {
        setBusyLease(leaseId);
        try {
            await ctx.invoke("/debug/leases", "revoke", { leaseId });
            await loadLeases();
        } catch (err) {
            setLeaseError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyLease(undefined);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <AccessPanel
                activeSpace={ctx.activeSpace}
                defaultMethod={ctx.explainMethod}
                methods={ctx.detail?.methods ?? []}
                onExplain={ctx.explain}
                path={ctx.node.path}
                spaces={ctx.spaces}
            />
            <section className="explorer-flat-section">
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">Active Leases ({leases.length})</h3>
                    <div className="explorer-inline-form">
                        <input
                            aria-label="Filter leases"
                            className="explorer-compact-input"
                            onChange={(e) => {
                                setLeaseQuery(e.target.value);
                                setLeasePage(0);
                            }}
                            placeholder="Filter leases…"
                            type="search"
                            value={leaseQuery}
                        />
                        <button
                            className="explorer-link-btn"
                            onClick={() => void loadLeases()}
                            type="button"
                        >
                            Refresh
                        </button>
                    </div>
                </div>
                {leaseError ? (
                    <p className="explorer-empty-hint">{leaseError}</p>
                ) : leases.length === 0 ? (
                    <p className="explorer-empty-hint">No active revocation leases.</p>
                ) : (
                    <PaginatedTable
                        items={leases.filter((l) => {
                            const q = leaseQuery.trim().toLowerCase();
                            return !q || JSON.stringify(l).toLowerCase().includes(q);
                        })}
                        onPageChange={setLeasePage}
                        page={leasePage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Lease</th>
                                        <th>Target</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((lease, idx) => {
                                        const id = String(lease.leaseId ?? lease.id ?? idx);
                                        return (
                                            <tr key={id}>
                                                <td className="explorer-mono">{id}</td>
                                                <td className="explorer-mono">
                                                    {String(lease.targetPath ?? lease.path ?? "—")}
                                                </td>
                                                <td>
                                                    <button
                                                        className="explorer-link-btn danger"
                                                        disabled={busyLease === id || ctx.disabled}
                                                        onClick={() => void revoke(id)}
                                                        type="button"
                                                    >
                                                        {busyLease === id ? "…" : "Revoke"}
                                                    </button>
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
        </div>
    );
}

function SecretOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [entries, setEntries] = useState<readonly Record<string, JsonValue>[]>([]);
    const [secretQuery, setSecretQuery] = useState("");
    const [secretPage, setSecretPage] = useState(0);
    const [scope, setScope] = useState("control");
    const [adding, setAdding] = useState(false);
    const [newKey, setNewKey] = useState("");
    const [newValue, setNewValue] = useState("");
    const [visibility, setVisibility] = useState("model-hidden");
    const [error, setError] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);

    const load = async (targetScope = scope) => {
        setError(undefined);
        try {
            const res = await ctx.invoke(ctx.node.path, "persistentList", { scope: targetScope });
            const list =
                Input.isRecord(res) && Array.isArray(res.entries)
                    ? res.entries.filter((v): v is Record<string, JsonValue> => Input.isRecord(v))
                    : Input.isRecord(res) && Array.isArray(res.secrets)
                      ? res.secrets.filter((v): v is Record<string, JsonValue> => Input.isRecord(v))
                      : Array.isArray(res)
                        ? res.filter((v): v is Record<string, JsonValue> => Input.isRecord(v))
                        : [];
            setEntries(list);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setEntries([]);
        }
    };

    useEffect(() => {
        void load(scope);
    }, [ctx.node.path, scope]);

    const saveSecret = async () => {
        if (!newKey.trim() || !newValue) return;
        setBusy(true);
        setError(undefined);
        try {
            await ctx.invoke(ctx.node.path, "persistentSet", {
                key: newKey.trim(),
                scope,
                value: newValue,
                visibility,
            });
            setNewKey("");
            setNewValue("");
            setAdding(false);
            await load(scope);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const removeSecret = async (key: string) => {
        setBusy(true);
        setError(undefined);
        try {
            await ctx.invoke(ctx.node.path, "persistentDelete", { key, scope });
            await load(scope);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <div className="explorer-inline-controls">
                    <input
                        aria-label="Secret scope"
                        className="explorer-compact-input"
                        onChange={(e) => setScope(e.target.value)}
                        placeholder="control / instance:<name>"
                        type="text"
                        value={scope}
                    />
                    <button
                        className="explorer-tonal-btn"
                        onClick={() => void load(scope)}
                        type="button"
                    >
                        Load
                    </button>
                </div>
                <button
                    className="explorer-exec-btn"
                    disabled={ctx.disabled}
                    onClick={() => setAdding((v) => !v)}
                    type="button"
                >
                    {adding ? "Cancel" : "+ Add Secret"}
                </button>
            </div>

            {error ? (
                <div className="explorer-banner deny" role="alert">
                    {error}
                </div>
            ) : null}

            {adding ? (
                <div className="explorer-inline-form">
                    <input
                        className="explorer-compact-input"
                        onChange={(e) => setNewKey(e.target.value)}
                        placeholder="KEY_NAME"
                        type="text"
                        value={newKey}
                    />
                    <input
                        className="explorer-compact-input"
                        onChange={(e) => setNewValue(e.target.value)}
                        placeholder="Secret value (write-only)"
                        type="password"
                        value={newValue}
                    />
                    <select
                        className="explorer-compact-input"
                        onChange={(e) => setVisibility(e.target.value)}
                        value={visibility}
                    >
                        <option value="model-hidden">model-hidden</option>
                        <option value="model-blind">model-blind</option>
                        <option value="user-only">user-only</option>
                    </select>
                    <button
                        className="explorer-exec-btn"
                        disabled={busy || !newKey.trim() || !newValue}
                        onClick={() => void saveSecret()}
                        type="button"
                    >
                        {busy ? "Saving…" : "Save"}
                    </button>
                </div>
            ) : null}

            {entries.length === 0 ? (
                <p className="explorer-empty-hint">No masked secrets in scope “{scope}”.</p>
            ) : (
                <>
                    <input
                        aria-label="Filter secrets"
                        className="explorer-compact-input"
                        onChange={(e) => {
                            setSecretQuery(e.target.value);
                            setSecretPage(0);
                        }}
                        placeholder="Filter secrets…"
                        type="search"
                        value={secretQuery}
                    />
                    <PaginatedTable
                        items={entries.filter((item) => {
                            const q = secretQuery.trim().toLowerCase();
                            return (
                                !q ||
                                String(item.key ?? "")
                                    .toLowerCase()
                                    .includes(q)
                            );
                        })}
                        onPageChange={setSecretPage}
                        page={secretPage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Key</th>
                                        <th>Visibility</th>
                                        <th>Size</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((item) => {
                                        const key = String(item.key ?? "");
                                        return (
                                            <tr key={key}>
                                                <td className="explorer-mono">{key}</td>
                                                <td>
                                                    <span className="explorer-tag neutral">
                                                        {String(item.visibility ?? "model-hidden")}
                                                    </span>
                                                </td>
                                                <td className="explorer-muted">
                                                    {typeof item.bytes === "number"
                                                        ? `${item.bytes} B`
                                                        : "—"}
                                                </td>
                                                <td>
                                                    <button
                                                        className="explorer-link-btn danger"
                                                        disabled={busy || ctx.disabled}
                                                        onClick={() => void removeSecret(key)}
                                                        type="button"
                                                    >
                                                        Delete
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    />
                </>
            )}
        </div>
    );
}

function ArtifactsOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const artifact = useDomainSnapshot(domains.artifact);
    const [sharePage, setSharePage] = useState(0);
    const [transferPage, setTransferPage] = useState(0);
    const [busyId, setBusyId] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);

    const revokeShare = async (shareId: string) => {
        setBusyId(shareId);
        setError(undefined);
        try {
            await ctx.invoke("/artifacts", "revokeShare", { shareId });
            await ctx.refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(undefined);
        }
    };

    return (
        <div className="explorer-overview-stack">
            {error ? (
                <div className="explorer-banner deny" role="alert">
                    {error}
                </div>
            ) : null}
            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">
                    Active Shares ({artifact.shares.length})
                </h3>
                {artifact.shares.length === 0 ? (
                    <p className="explorer-empty-hint">No active artifact shares.</p>
                ) : (
                    <PaginatedTable
                        items={artifact.shares}
                        onPageChange={setSharePage}
                        page={sharePage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Artifact</th>
                                        <th>Instance</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((share) => (
                                        <tr key={share.shareId}>
                                            <td className="explorer-mono">
                                                {share.downloadName || share.shareId}
                                            </td>
                                            <td className="explorer-muted">
                                                {share.source.instance}
                                            </td>
                                            <td>
                                                <button
                                                    className="explorer-link-btn danger"
                                                    disabled={
                                                        busyId === share.shareId || ctx.disabled
                                                    }
                                                    onClick={() => void revokeShare(share.shareId)}
                                                    type="button"
                                                >
                                                    {busyId === share.shareId ? "…" : "Revoke"}
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    />
                )}
            </section>
            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">
                    Transfers ({artifact.transfers.length})
                </h3>
                {artifact.transfers.length === 0 ? (
                    <p className="explorer-empty-hint">No active or recent transfers.</p>
                ) : (
                    <PaginatedTable
                        items={artifact.transfers}
                        onPageChange={setTransferPage}
                        page={transferPage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Transfer</th>
                                        <th>Route</th>
                                        <th>State</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((tr) => (
                                        <tr key={tr.transferId}>
                                            <td className="explorer-mono">{tr.transferId}</td>
                                            <td className="explorer-muted">
                                                {tr.source.instance} → {tr.target.instance}
                                            </td>
                                            <td>
                                                <span className="explorer-tag neutral">
                                                    {tr.status}
                                                </span>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        )}
                    />
                )}
            </section>
        </div>
    );
}

function PaginatedTable<T>({
    items,
    onPageChange,
    page,
    pageSize,
    renderTable,
}: {
    items: readonly T[];
    onPageChange(page: number): void;
    page: number;
    pageSize: number;
    renderTable(rows: readonly T[]): ReactNode;
}) {
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(page, totalPages - 1);
    const rows = items.slice(safePage * pageSize, (safePage + 1) * pageSize);
    return (
        <>
            {rows.length === 0 ? (
                <p className="explorer-empty-hint">No matching items.</p>
            ) : (
                renderTable(rows)
            )}
            {items.length > pageSize ? (
                <div className="explorer-pager">
                    <span className="explorer-muted">
                        Showing {safePage * pageSize + 1}–
                        {Math.min((safePage + 1) * pageSize, items.length)} of {items.length}
                    </span>
                    <div className="explorer-inline-form">
                        <button
                            className="explorer-tonal-btn sm"
                            disabled={safePage === 0}
                            onClick={() => onPageChange(Math.max(0, safePage - 1))}
                            type="button"
                        >
                            Prev
                        </button>
                        <span className="explorer-muted explorer-mono">
                            {safePage + 1} / {totalPages}
                        </span>
                        <button
                            className="explorer-tonal-btn sm"
                            disabled={safePage >= totalPages - 1}
                            onClick={() => onPageChange(Math.min(totalPages - 1, safePage + 1))}
                            type="button"
                        >
                            Next
                        </button>
                    </div>
                </div>
            ) : null}
        </>
    );
}

function GenericOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const visibleChildren = ctx.node.children.filter((c) => !isSubsidiaryStreamNode(c));
    return (
        <div className="explorer-overview-stack">
            {ctx.stateError ? (
                <div className="explorer-banner deny" role="alert">
                    {ctx.stateError}
                </div>
            ) : null}
            {ctx.stateSnapshot !== undefined && Input.isRecord(ctx.stateSnapshot) ? (
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Field</th>
                            <th>Value</th>
                        </tr>
                    </thead>
                    <tbody>
                        {Object.entries(ctx.stateSnapshot).map(([key, value]) => (
                            <tr key={key}>
                                <td className="explorer-mono">{key}</td>
                                <td>
                                    <StructuredJson value={value} />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : null}
            {visibleChildren.length > 0 ? (
                <section className="explorer-flat-section">
                    <h3 className="explorer-section-heading">
                        Children ({visibleChildren.length})
                    </h3>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th>Definition</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            {visibleChildren.map((child) => (
                                <tr key={child.path}>
                                    <td>
                                        <button
                                            className="explorer-link-btn"
                                            onClick={() => ctx.navigate(child.path)}
                                            type="button"
                                        >
                                            {child.name}
                                        </button>
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        {child.header?.definitionId ?? "folder"}
                                    </td>
                                    <td>
                                        <span
                                            className={`explorer-tag ${child.header?.status === "error" ? "deny" : "neutral"}`}
                                        >
                                            {child.header?.status ?? `${child.totalCount} items`}
                                        </span>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </section>
            ) : null}
            {ctx.stateSnapshot === undefined && visibleChildren.length === 0 ? (
                <p className="explorer-empty-hint">
                    Use the Methods tab to invoke operations on this object, or open Raw to inspect
                    metadata.
                </p>
            ) : null}
        </div>
    );
}

interface RegisteredRenderer {
    readonly match: (node: ExplorerTreeNode) => boolean;
    readonly render: ExplorerNodeRenderer;
}

const RENDERER_REGISTRY: readonly RegisteredRenderer[] = [
    {
        match: (node) => node.header?.kind === "stream",
        render: (ctx) => (
            <StreamPanel
                connected={ctx.stream.connected}
                events={ctx.stream.events}
                gap={ctx.stream.gap}
                hasMore={ctx.stream.hasMore}
                loadingMore={ctx.stream.loadingMore}
                onClear={ctx.stream.clear}
                onExplainAudit={(p, m) => ctx.navigate(p, { explainMethod: m })}
                onLoadOlder={ctx.stream.loadOlder}
                onTogglePause={ctx.stream.togglePause}
                paused={ctx.stream.paused}
            />
        ),
    },
    {
        match: (node) => /^\/instances\/[^/]+$/u.test(node.path),
        render: (ctx) => <InstanceOverviewView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/instances",
        render: (ctx) => <InstancesListView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/control/overview",
        render: (ctx) => <ControlOverviewView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/control/server",
        render: (ctx) => <ControlServerView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path === "/control/auth" || (node.header?.definitionId.includes("auth") ?? false),
        render: (ctx) => <AccessOverviewView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path === "/control/secret" ||
            (node.header?.definitionId.includes("secret") ?? false),
        render: (ctx) => <SecretOverviewView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path === "/artifacts" || node.header?.definitionId === "artifacts.control",
        render: (ctx) => <ArtifactsOverviewView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/extensions",
        render: (ctx) => <ExtensionsListView ctx={ctx} />,
    },
    {
        match: (node) => /^\/extensions\/[^/]+$/u.test(node.path),
        render: (ctx) => <ExtensionDetailView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/contexts",
        render: (ctx) => <ContextsListView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/network/reverse",
        render: (ctx) => <NetworkReverseView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/network/peers",
        render: (ctx) => <NetworkPeersView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/network/direct",
        render: (ctx) => <NetworkDirectView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/debug/leases",
        render: (ctx) => <DebugLeasesView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/debug/patches",
        render: (ctx) => <DebugPatchesView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/debug/runtime",
        render: (ctx) => <DebugRuntimeView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path.startsWith("/config/") ||
            (node.header?.definitionId.startsWith("config.") ?? false),
        render: (ctx) => <ConfigEditorView ctx={ctx} />,
    },
];

export function resolveExplorerOverviewRenderer(node: ExplorerTreeNode): ExplorerNodeRenderer {
    return (
        RENDERER_REGISTRY.find((entry) => entry.match(node))?.render ??
        ((ctx) => <GenericOverviewView ctx={ctx} />)
    );
}
