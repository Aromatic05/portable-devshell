import { useEffect, useState, type ReactNode } from "react";
import {
    Format,
    Input,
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
    isSubsidiaryNode,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "../model/Tree.js";
import type { ExplorerStreamEntry } from "../model/ViewModel.js";
import { AccessPanel } from "../shell/AccessPanel.js";
import {
    CopyButton,
    InlineConfirmButton,
    PaginatedTable,
    StatusTag,
    StructuredJson,
    SummaryStrip,
    useAsyncAction,
    useRpcQuery,
} from "../shell/Primitives.js";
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
    InstanceActionControls,
    InstanceConfigActions,
    InstanceLogsView,
    InstancesListView,
    LeasesSection,
    NetworkDirectView,
    NetworkPeersView,
    NetworkReverseView,
    useInstanceActions,
} from "./PartitionRenderers.js";

export interface ExplorerNodeContext {
    readonly activeSpace: ExplorerSpaceOption;
    readonly detail?: VisibleObjectSummary;
    readonly disabled?: boolean;
    readonly explainMethod?: string;
    readonly initialInstanceTab?: "connections" | "overview";
    readonly node: ExplorerTreeNode;
    readonly root?: ExplorerTreeNode;
    readonly spaces: readonly ExplorerSpaceOption[];
    readonly stateError?: string;
    readonly stateSnapshot?: JsonValue;
    readonly store: WebStore;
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

const ARTIFACT_PATH = "/extensions/artifact";

function useArtifactActions(ctx: ExplorerNodeContext) {
    const domains = useWebDomains();
    const action = useAsyncAction();

    const revokeShare = (shareId: string) =>
        action.run(
            `revoke:${shareId}`,
            async () => {
                await ctx.invoke(ARTIFACT_PATH, "revoke", { shareId });
                void domains.artifact.refresh().catch(() => undefined);
                await ctx.refresh();
            },
            "Share revoked.",
        );

    const resolveShareUrl = async (shareId: string): Promise<string> => {
        const res = await ctx.invoke(ARTIFACT_PATH, "shareUrl", { shareId });
        if (Input.isRecord(res) && typeof res.url === "string" && res.url.length > 0) {
            return res.url;
        }
        throw new Error(`Download URL for share ${shareId} is unavailable.`);
    };

    const cancelTransfer = (transferId: string) =>
        action.run(
            `cancel:${transferId}`,
            async () => {
                await ctx.invoke(ARTIFACT_PATH, "cancelTransfer", { transferId });
                void domains.artifact.refresh().catch(() => undefined);
                await ctx.refresh();
            },
            "Transfer cancelled.",
        );

    return { ...action, cancelTransfer, resolveShareUrl, revokeShare };
}

function InstanceOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const overviewState = useDomainSnapshot(domains.overview);
    const instancesState = useDomainSnapshot(domains.instances);
    const artifactState = useDomainSnapshot(domains.artifact);
    const configState = useDomainSnapshot(domains.config);
    const instActions = useInstanceActions(ctx);
    const shareActions = useArtifactActions(ctx);
    const [detailTab, setDetailTab] = useState<"connections" | "overview">("overview");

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
    const cfgEnabled = configInstances(configState.view).find(
        (item) => item.name === instName,
    )?.enabled;
    const enabled =
        typeof cfgEnabled === "boolean"
            ? cfgEnabled
            : typeof listEntry?.enabled === "boolean"
              ? listEntry.enabled
              : undefined;
    const isDisabled = enabled === false || ctx.node.header?.status === "disabled";
    const configStatus = ctx.node.header?.status ?? (isDisabled ? "disabled" : "active");
    const runtimeStatus = snapshot?.status ?? "stopped";
    const isRunning = snapshot?.daemonState === "running" || runtimeStatus === "ready";
    const selfManaged = snapshot?.reverse?.managementMode === "selfManaged";

    const capabilities = ctx.node.children.filter((c) => !isSubsidiaryNode(c));
    const execCaps = capabilities.filter((c) =>
        /^(bash|code|environ|exec|file|fs|git|pty|shell|task|terminal|workspace)/iu.test(c.name),
    );
    const toolCaps = capabilities.filter(
        (c) =>
            !execCaps.includes(c) &&
            /^(artifact|direnv|mcp|recall|scheduler|secret|skill|storage|tool)/iu.test(c.name),
    );
    const otherCaps = capabilities.filter((c) => !execCaps.includes(c) && !toolCaps.includes(c));
    const capabilityGroups = [
        { items: execCaps, title: "Execution & Files" },
        { items: toolCaps, title: "Tools & Integrations" },
        { items: otherCaps, title: "Other" },
    ].filter((g) => g.items.length > 0);

    const busy = instActions.busyKey !== undefined || Boolean(ctx.disabled);
    const errorMsg = instActions.error ?? shareActions.error;

    return (
        <div className="explorer-overview-stack">
            <h3 className="explorer-instance-title">{instName}</h3>
            <nav aria-label="Instance sections" className="explorer-instance-sections">
                <a href={webRouteHref({ instance: instName, page: "instances", view: "config" })}>
                    Config
                </a>
                <a
                    href={webRouteHref({
                        instance: instName,
                        page: "instances",
                        view: "connections",
                    })}
                >
                    Connections
                </a>
            </nav>

            <SummaryStrip
                items={[
                    {
                        label: "Config State",
                        sub: enabled === false ? "maintenance only" : "enabled",
                        value: <StatusTag status={configStatus} />,
                    },
                    {
                        label: "Runtime State",
                        sub: `${snapshot?.daemonState ?? "stopped"} · ${snapshot?.connectionState ?? "disconnected"}`,
                        value: <StatusTag status={runtimeStatus} />,
                    },
                    {
                        label: "Transport",
                        value: snapshot?.reverse ? (
                            <ReverseLinkBadge reverse={snapshot.reverse} />
                        ) : (
                            (listEntry?.provider ?? snapshot?.daemonState ?? "local")
                        ),
                    },
                    {
                        label: "Worker",
                        sub: worker
                            ? `v${worker.version}`
                            : overview?.controller.uptimeSeconds !== undefined
                              ? `ctrl up ${Format.duration(overview.controller.uptimeSeconds)}`
                              : "idle",
                        value: worker ? `${worker.platform.os}/${worker.platform.arch}` : "—",
                    },
                    { label: "Capabilities", sub: "mounted", value: capabilities.length },
                ]}
            />

            {isDisabled ? (
                <div className="explorer-banner warn" role="status">
                    This instance is disabled in configuration; enable it before starting the
                    managed worker process.
                </div>
            ) : null}

            {!selfManaged ? (
                <div className="explorer-action-bar">
                    <InstanceActionControls
                        actions={instActions}
                        disabled={ctx.disabled}
                        enabled={enabled}
                        isRunning={isRunning}
                        name={instName}
                    />
                    <button
                        className="explorer-btn"
                        onClick={() => ctx.navigate(`/config/instances/${instName}`)}
                        type="button"
                    >
                        Edit Config →
                    </button>
                    <button
                        className="explorer-btn"
                        disabled={busy}
                        onClick={() => void instActions.refreshInstance(instName)}
                        type="button"
                    >
                        {instActions.busyKey === `${instName}:refresh` ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            ) : null}

            <div aria-label="Instance details" className="explorer-detail-tabs" role="tablist">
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
                    <InstanceConfigActions
                        actions={instActions}
                        disabled={ctx.disabled}
                        enabled={enabled}
                        name={instName}
                        onDeleted={() => ctx.navigate("/instances")}
                    />
                </div>
            ) : null}

            {errorMsg ? (
                <div className="explorer-banner deny" role="alert">
                    {errorMsg}
                </div>
            ) : null}

            {detailTab === "overview" ? (
                <>
                    {alerts.length > 0 ? (
                        <div className="explorer-alert-list">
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

                    <div className="explorer-dashboard-grid">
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
                                    onClick={() => ctx.navigate(ARTIFACT_PATH)}
                                    type="button"
                                >
                                    All →
                                </button>
                            </div>
                            {shares.length === 0 ? (
                                <p className="explorer-empty-hint">No active artifact shares.</p>
                            ) : (
                                <div className="explorer-compact-list">
                                    {shares.map((share) => {
                                        const isActive = share.state === "active";
                                        return (
                                            <div
                                                className="explorer-compact-row"
                                                key={share.shareId}
                                            >
                                                <span className="explorer-mono">
                                                    {share.downloadName || share.shareId}
                                                </span>
                                                <div className="explorer-inline-form">
                                                    {isActive ? (
                                                        <CopyButton
                                                            copiedLabel="Copied link"
                                                            disabled={ctx.disabled}
                                                            label="Copy link"
                                                            onError={shareActions.setError}
                                                            resolveValue={() =>
                                                                shareActions.resolveShareUrl(
                                                                    share.shareId,
                                                                )
                                                            }
                                                        />
                                                    ) : null}
                                                    <button
                                                        className="explorer-link-btn danger"
                                                        disabled={
                                                            !isActive ||
                                                            shareActions.busyKey ===
                                                                `revoke:${share.shareId}` ||
                                                            ctx.disabled
                                                        }
                                                        onClick={() =>
                                                            void shareActions.revokeShare(
                                                                share.shareId,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        {shareActions.busyKey ===
                                                        `revoke:${share.shareId}`
                                                            ? "…"
                                                            : "Revoke"}
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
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
            <LeasesSection ctx={ctx} />
        </div>
    );
}

function SecretOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [secretQuery, setSecretQuery] = useState("");
    const [secretPage, setSecretPage] = useState(0);
    const [scope, setScope] = useState("control");
    const [adding, setAdding] = useState(false);
    const [newKey, setNewKey] = useState("");
    const [newValue, setNewValue] = useState("");
    const [visibility, setVisibility] = useState("model-hidden");
    const action = useAsyncAction();

    const query = useRpcQuery(async () => {
        const res = await ctx.invoke(ctx.node.path, "persistentList", { scope });
        const raw =
            Input.isRecord(res) && Array.isArray(res.entries)
                ? res.entries
                : Input.isRecord(res) && Array.isArray(res.secrets)
                  ? res.secrets
                  : Array.isArray(res)
                    ? res
                    : [];
        return raw.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
    }, [ctx.node.path, scope, ctx.activeSpace.id]);

    const entries = query.data ?? [];
    const busy = action.busyKey !== undefined;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <div className="explorer-inline-form">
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
                        disabled={query.loading}
                        onClick={() => void query.reload()}
                        type="button"
                    >
                        {query.loading ? "Loading…" : "Load"}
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

            {query.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? query.error}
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
                        onClick={() =>
                            void action.run("save", async () => {
                                await ctx.invoke(ctx.node.path, "persistentSet", {
                                    key: newKey.trim(),
                                    scope,
                                    value: newValue,
                                    visibility,
                                });
                                setNewKey("");
                                setNewValue("");
                                setAdding(false);
                                await query.reload();
                            })
                        }
                        type="button"
                    >
                        {action.busyKey === "save" ? "Saving…" : "Save"}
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
                                                    <InlineConfirmButton
                                                        busyLabel="Deleting…"
                                                        confirmLabel="Confirm Delete"
                                                        disabled={busy || ctx.disabled}
                                                        isBusy={action.busyKey === `del:${key}`}
                                                        label="Delete"
                                                        onConfirm={() =>
                                                            void action.run(
                                                                `del:${key}`,
                                                                async () => {
                                                                    await ctx.invoke(
                                                                        ctx.node.path,
                                                                        "persistentDelete",
                                                                        { key, scope },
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
                    />
                </>
            )}
        </div>
    );
}

function ArtifactsOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const artifact = useDomainSnapshot(domains.artifact);
    const shareActions = useArtifactActions(ctx);
    const [sharePage, setSharePage] = useState(0);
    const [transferPage, setTransferPage] = useState(0);

    const activeShares = artifact.shares.filter((s) => s.state === "active").length;

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Active Shares", value: activeShares },
                    { label: "Total Shares", value: artifact.shares.length },
                    { label: "Transfers", value: artifact.transfers.length },
                ]}
            />
            {shareActions.error ? (
                <div className="explorer-banner deny" role="alert">
                    {shareActions.error}
                </div>
            ) : null}
            {shareActions.notice ? (
                <div className="explorer-banner allow" role="status">
                    {shareActions.notice}
                </div>
            ) : null}
            <section className="explorer-flat-section">
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">Shares ({artifact.shares.length})</h3>
                    <span className="explorer-muted">
                        Share URLs are redacted in snapshots; use Copy link to fetch on demand.
                    </span>
                </div>
                {artifact.shares.length === 0 ? (
                    <p className="explorer-empty-hint">No artifact shares.</p>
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
                                        <th>State</th>
                                        <th>Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((share) => {
                                        const isActive = share.state === "active";
                                        const downloads =
                                            share.maxDownloads !== undefined
                                                ? `${share.downloadCount ?? 0}/${share.maxDownloads}`
                                                : `${share.downloadCount ?? 0}`;
                                        return (
                                            <tr key={share.shareId}>
                                                <td>
                                                    <div className="explorer-cell-stack">
                                                        <span className="explorer-mono">
                                                            {share.downloadName || share.shareId}
                                                        </span>
                                                        <span className="explorer-muted">
                                                            downloads: {downloads}
                                                        </span>
                                                    </div>
                                                </td>
                                                <td className="explorer-muted">
                                                    {share.source.instance}
                                                </td>
                                                <td>
                                                    <StatusTag status={share.state} />
                                                </td>
                                                <td>
                                                    <div className="explorer-inline-form">
                                                        {isActive ? (
                                                            <CopyButton
                                                                copiedLabel="Copied link"
                                                                disabled={ctx.disabled}
                                                                label="Copy link"
                                                                onError={shareActions.setError}
                                                                resolveValue={() =>
                                                                    shareActions.resolveShareUrl(
                                                                        share.shareId,
                                                                    )
                                                                }
                                                            />
                                                        ) : null}
                                                        {isActive ? (
                                                            <InlineConfirmButton
                                                                busyLabel="Revoking…"
                                                                confirmLabel="Confirm Revoke"
                                                                disabled={
                                                                    shareActions.busyKey !==
                                                                        undefined || ctx.disabled
                                                                }
                                                                isBusy={
                                                                    shareActions.busyKey ===
                                                                    `revoke:${share.shareId}`
                                                                }
                                                                label="Revoke"
                                                                onConfirm={() =>
                                                                    void shareActions.revokeShare(
                                                                        share.shareId,
                                                                    )
                                                                }
                                                            />
                                                        ) : (
                                                            <span className="explorer-muted">
                                                                —
                                                            </span>
                                                        )}
                                                    </div>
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
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((tr) => {
                                        const cancellable =
                                            tr.status === "queued" ||
                                            tr.status === "preparing" ||
                                            tr.status === "transferring" ||
                                            tr.status === "verifying" ||
                                            tr.status === "committing";
                                        return (
                                            <tr key={tr.transferId}>
                                                <td className="explorer-mono">{tr.transferId}</td>
                                                <td className="explorer-muted">
                                                    {tr.source.instance} → {tr.target.instance}
                                                </td>
                                                <td>
                                                    <StatusTag status={tr.status} />
                                                </td>
                                                <td>
                                                    {cancellable ? (
                                                        <InlineConfirmButton
                                                            busyLabel="Cancelling…"
                                                            confirmLabel="Confirm Cancel"
                                                            disabled={
                                                                shareActions.busyKey !==
                                                                    undefined || ctx.disabled
                                                            }
                                                            isBusy={
                                                                shareActions.busyKey ===
                                                                `cancel:${tr.transferId}`
                                                            }
                                                            label="Cancel"
                                                            onConfirm={() =>
                                                                void shareActions.cancelTransfer(
                                                                    tr.transferId,
                                                                )
                                                            }
                                                        />
                                                    ) : (
                                                        <span className="explorer-muted">—</span>
                                                    )}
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

function GenericOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const visibleChildren = ctx.node.children.filter((c) => !isSubsidiaryNode(c));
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
        match: (node) => node.header?.definitionId === "instance.logs",
        render: (ctx) => <InstanceLogsView ctx={ctx} />,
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
            node.path === ARTIFACT_PATH ||
            node.header?.definitionId === "control.extensions.artifact",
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
