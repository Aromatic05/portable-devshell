import { useMemo, useState, type ReactNode } from "react";
import {
    Format,
    generateOAuth2ApprovalToken,
    Input,
    MASKED_CONFIG_TOKEN,
    type AuthExplainResult,
    type JsonValue,
    type VisibleObjectSummary,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import { webRouteHref, type WebRoute } from "../../../../app/Route.js";
import type { WebStore } from "../../../../state/Store.js";
import { useNow } from "../../../Clock.js";
import { configInstances } from "../../ConfigDraft.js";
import { MobilePairCard } from "../../../component/MobilePairCard.js";
import {
    ReverseDirectProbeDetails,
    ReverseLinkBadge,
} from "../../../component/ReverseLinkBadge.js";
import { WorkerDiagnostics } from "../../../component/WorkerDiagnostics.js";
import { overviewAlerts, overviewToolCalls } from "../../../ReadModel.js";
import {
    collectExplorerPaths,
    isSubsidiaryNode,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "../model/Tree.js";
import type { ExplorerStreamEntry, ExplorerStreamStatus } from "../model/ViewModel.js";
import { AccessPanel } from "../shell/AccessPanel.js";
import {
    CopyButton,
    encodeUtf8Base64,
    formatLocalTime,
    InlineConfirmButton,
    PaginatedTable,
    StatusTag,
    str,
    StructuredJson,
    SummaryStrip,
    useAsyncAction,
    useRpcQuery,
} from "../shell/Primitives.js";
import { StreamPanel } from "../shell/StreamPanel.js";
import { ConfigEditorView, ConfigRootView } from "./ConfigEditor.js";
import {
    ContextDetailView,
    InstanceApprovalsView,
    InstanceTasksView,
    InstanceTerminalsView,
    SkillHubView,
    ToolCallHubView,
    WorkspaceEnvsView,
} from "./HubRenderers.js";
import {
    AccessEndpointsView,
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
    readonly node: ExplorerTreeNode;
    readonly onConnectDevice?: () => void;
    readonly onNewInstance?: () => void;
    readonly root?: ExplorerTreeNode;
    readonly spaces: readonly ExplorerSpaceOption[];
    readonly stateError?: string;
    readonly stateSnapshot?: JsonValue;
    readonly store: WebStore;
    readonly stream: {
        readonly connected: boolean;
        readonly error?: string;
        readonly events: readonly ExplorerStreamEntry[];
        readonly gap: boolean;
        readonly hasMore: boolean;
        readonly loadingMore: boolean;
        readonly paused: boolean;
        readonly status?: ExplorerStreamStatus;
        clear(): void;
        loadOlder(): void;
        reconnect?(): void;
        togglePause(): void;
    };
    explain(path: string, method: string, as?: string): Promise<AuthExplainResult>;
    invoke(path: string, method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    navigate(path: string, options?: { explainMethod?: string }): void;
    navigateRoute?(route: WebRoute): void;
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
    const now = useNow(30_000);

    const instName = ctx.node.name;
    const overview = overviewState.overview;
    const overviewInst = overview?.instances.find((item) => item.name === instName);
    const listEntry = instancesState.instances.find((item) => item.name === instName);
    const snapshot = listEntry?.snapshot ?? overviewInst?.snapshot;
    const worker = overviewInst?.worker;
    const pendingCount = overviewInst?.pendingApprovals ?? 0;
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
    const cfgRecord = configInstances(configState.view).find((item) => item.name === instName);
    const cfgEnabled = cfgRecord?.enabled;
    const mcpGlobal = Input.isRecord(configState.view?.mcp) ? configState.view.mcp : undefined;
    const mcpInstance = cfgRecord && Input.isRecord(cfgRecord.mcp) ? cfgRecord.mcp : undefined;
    const mcpEnabled = mcpGlobal?.enabled !== false && mcpInstance?.enabled !== false;
    const mcpPath =
        typeof mcpInstance?.path === "string" && mcpInstance.path.length > 0
            ? mcpInstance.path
            : `/${instName}/mcp`;
    const rawListenHost =
        typeof mcpGlobal?.listenHost === "string" && mcpGlobal.listenHost.trim().length > 0
            ? mcpGlobal.listenHost.trim()
            : "127.0.0.1";
    const displayListenHost =
        rawListenHost === "0.0.0.0" || rawListenHost === "::" || rawListenHost === "[::]"
            ? "127.0.0.1"
            : rawListenHost.includes(":") && !rawListenHost.startsWith("[")
              ? `[${rawListenHost}]`
              : rawListenHost;
    const localMcpUrl =
        mcpEnabled && mcpGlobal !== undefined
            ? `http://${displayListenHost}:${typeof mcpGlobal.listenPort === "number" ? mcpGlobal.listenPort : 0}${mcpPath}`
            : undefined;
    const publicBase =
        typeof mcpGlobal?.publicBaseUrl === "string"
            ? mcpGlobal.publicBaseUrl.replace(/\/$/u, "")
            : "";
    const publicMcpUrl =
        mcpEnabled && publicBase.length > 0 ? `${publicBase}${mcpPath}` : undefined;
    const instanceAuthMode = typeof mcpInstance?.auth === "string" ? mcpInstance.auth : "none";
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
    const noticeMsg = instActions.notice ?? shareActions.notice;

    return (
        <div className="explorer-overview-stack">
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
                    ...(pendingCount > 0
                        ? [
                              {
                                  label: "Pending",
                                  sub: "approvals",
                                  value: (
                                      <a
                                          className="explorer-link-btn"
                                          href={webRouteHref({
                                              page: "audit",
                                              scope: { instance: instName, kind: "instance" },
                                              view: "timeline",
                                          })}
                                      >
                                          {pendingCount}
                                      </a>
                                  ),
                              },
                          ]
                        : [{ label: "Capabilities", sub: "mounted", value: capabilities.length }]),
                ]}
            />
            {isDisabled ? (
                <div className="explorer-banner warn" role="status">
                    This instance is disabled in configuration; enable it before starting the
                    managed worker process.
                </div>
            ) : null}

            <div className="explorer-action-bar">
                {!selfManaged ? (
                    <InstanceActionControls
                        actions={instActions}
                        disabled={ctx.disabled}
                        enabled={enabled}
                        isRunning={isRunning}
                        name={instName}
                    />
                ) : isRunning ? (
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
                ) : null}
                <button
                    className="explorer-btn"
                    disabled={busy}
                    onClick={() => void instActions.refreshInstance(instName)}
                    type="button"
                >
                    {instActions.busyKey === `${instName}:refresh` ? "Refreshing…" : "Refresh"}
                </button>
                {enabled !== undefined ? (
                    <span className="explorer-action-spacer">
                        <InstanceConfigActions
                            actions={instActions}
                            disabled={ctx.disabled}
                            enabled={enabled}
                            name={instName}
                            onDeleted={() => ctx.navigate("/instances")}
                        />
                    </span>
                ) : null}
            </div>

            {errorMsg ? (
                <div className="explorer-banner deny" role="alert">
                    {errorMsg}
                </div>
            ) : null}
            {noticeMsg ? (
                <div className="explorer-banner allow" role="status">
                    {noticeMsg}
                </div>
            ) : null}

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
                    <h3 className="explorer-section-heading">Reverse Link & Direct Probes</h3>
                    <ReverseDirectProbeDetails probe={snapshot.reverse.lastProbe} />
                </section>
            ) : null}

            {localMcpUrl || publicMcpUrl ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>MCP Connection</h3>
                        <button
                            className="explorer-link-btn"
                            onClick={() => ctx.navigate("/config/mcp")}
                            type="button"
                        >
                            Global MCP Config →
                        </button>
                    </div>
                    <div className="explorer-compact-list">
                        {localMcpUrl ? (
                            <div className="explorer-compact-row">
                                <span>
                                    <span className="explorer-muted">Local MCP: </span>
                                    <code className="explorer-mono">{localMcpUrl}</code>
                                </span>
                                <CopyButton
                                    className="explorer-meta-copy"
                                    copiedLabel="Copied"
                                    label="Copy"
                                    value={localMcpUrl}
                                />
                            </div>
                        ) : null}
                        {publicMcpUrl ? (
                            <div className="explorer-compact-row">
                                <span>
                                    <span className="explorer-muted">Public MCP: </span>
                                    <code className="explorer-mono">{publicMcpUrl}</code>
                                </span>
                                <CopyButton
                                    className="explorer-meta-copy"
                                    copiedLabel="Copied"
                                    label="Copy"
                                    value={publicMcpUrl}
                                />
                            </div>
                        ) : null}
                        <div className="explorer-compact-row">
                            <span className="explorer-muted">
                                Auth mode: <code className="explorer-mono">{instanceAuthMode}</code>
                            </span>
                            <span className="explorer-muted">
                                Append <code>/stateless</code> for Gemini Web or{" "}
                                <code>/agy-session</code> for AGY
                            </span>
                        </div>
                    </div>
                </section>
            ) : null}

            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">Mounted Capabilities</h3>
                {capabilities.length === 0 ? (
                    <p className="explorer-empty-hint">No capabilities mounted on this instance.</p>
                ) : (
                    <div className="explorer-cap-groups">
                        {capabilityGroups.map((group) => (
                            <div className="explorer-cap-group" key={group.title}>
                                <span className="explorer-cap-group-label">{group.title}</span>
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
                                            <span className="explorer-mono">{cap.name}</span>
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
                        <a
                            className="explorer-link-btn"
                            href={webRouteHref({
                                page: "audit",
                                scope: { instance: instName, kind: "instance" },
                                view: "timeline",
                            })}
                        >
                            Audit →
                        </a>
                    </div>
                    {recentCalls.length === 0 ? (
                        <p className="explorer-empty-hint">No recent calls for {instName}.</p>
                    ) : (
                        <div className="explorer-compact-list">
                            {recentCalls.map((call) => (
                                <a
                                    className="explorer-compact-row explorer-compact-link"
                                    href={webRouteHref({
                                        callId: call.callId,
                                        instance: instName,
                                        page: "audit",
                                        view: "call",
                                    })}
                                    key={call.callId}
                                >
                                    <span className="explorer-call-row-main">
                                        <span className="explorer-muted">
                                            {Format.relativeTime(
                                                call.completedAt ?? call.startedAt,
                                                now,
                                            )}
                                        </span>{" "}
                                        <span className="explorer-mono">{call.toolName}</span>
                                    </span>
                                    <span
                                        className={`explorer-tag ${call.status === "failed" || call.status === "denied" ? "deny" : "neutral"}`}
                                    >
                                        {call.status}
                                    </span>
                                </a>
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
                                    <div className="explorer-compact-row" key={share.shareId}>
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
                                                        shareActions.resolveShareUrl(share.shareId)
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
                                                    void shareActions.revokeShare(share.shareId)
                                                }
                                                type="button"
                                            >
                                                {shareActions.busyKey === `revoke:${share.shareId}`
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
            {worker !== undefined ? <WorkerDiagnostics worker={worker} /> : null}
        </div>
    );
}

function AccessOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const action = useAsyncAction();
    const [generatedApprovalToken, setGeneratedApprovalToken] = useState<string>();

    const statusQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(ctx.node.path, "status", {});
        return Input.isRecord(res) ? res : undefined;
    }, [ctx.node.path, ctx.activeSpace.id]);

    const approvalsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke(ctx.node.path, "listApprovals", {});
            const arr = Array.isArray(res)
                ? res
                : Input.isRecord(res) && Array.isArray(res.approvals)
                  ? res.approvals
                  : [];
            return {
                available: true as const,
                items: arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)),
            };
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/not available|disabled/iu.test(msg)) {
                return { available: false as const, items: [] as Record<string, JsonValue>[] };
            }
            throw err;
        }
    }, [ctx.node.path, ctx.activeSpace.id]);

    const adminQuery = useRpcQuery(async () => {
        const errors: string[] = [];
        const readList = async (
            label: string,
            method: string,
        ): Promise<Record<string, JsonValue>[]> => {
            try {
                const res = await ctx.invoke(ctx.node.path, method, {});
                const arr = Array.isArray(res) ? res : [];
                return arr.filter((x): x is Record<string, JsonValue> => Input.isRecord(x));
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!/not available|disabled|unsupported|unknown method/iu.test(msg)) {
                    errors.push(`${label}: ${msg}`);
                }
                return [];
            }
        };
        const [sessions, pairCodes, oauthClients, oauthGrants] = await Promise.all([
            readList("Web sessions", "listSessions"),
            readList("Pair codes", "listPairCodes"),
            readList("OAuth clients", "listOAuthClients"),
            readList("OAuth grants", "listOAuthGrants"),
        ]);
        return { errors, oauthClients, oauthGrants, pairCodes, sessions };
    }, [ctx.node.path, ctx.activeSpace.id]);

    const status = statusQuery.data;
    const approvals = approvalsQuery.data?.items ?? [];
    const approvalsAvailable = approvalsQuery.data?.available !== false;
    const pendingApprovals = approvals.filter((a) => str(a.status, "pending") === "pending");
    const sessions = adminQuery.data?.sessions ?? [];
    const pairCodes = adminQuery.data?.pairCodes ?? [];
    const oauthClients = adminQuery.data?.oauthClients ?? [];
    const oauthGrants = adminQuery.data?.oauthGrants ?? [];
    const adminErrors = adminQuery.data?.errors ?? [];
    const webAuthMode =
        Input.isRecord(config.view?.web) && typeof config.view.web.auth === "string"
            ? config.view.web.auth
            : "—";
    const mcpRunning = status?.running === true || status?.appReady === true;
    const mcpAuthMode = typeof status?.authMode === "string" ? status.authMode : undefined;
    const oauthReady = status?.oauthReady === true;
    const availablePaths = useMemo(() => collectExplorerPaths(ctx.root), [ctx.root]);

    const mcpOAuth2 =
        Input.isRecord(config.view?.mcp) && Input.isRecord(config.view.mcp.oauth2)
            ? config.view.mcp.oauth2
            : undefined;
    const oauthApprovalMode: "token" | "tui" = mcpOAuth2?.approval === "token" ? "token" : "tui";
    const oauthApprovalTokenConfigured =
        oauthApprovalMode === "token" && typeof mcpOAuth2?.token === "string";

    const updateOAuthApprovalMode = (mode: "token" | "tui", rotate = false) => {
        if (mode === oauthApprovalMode && !rotate) return Promise.resolve();
        return action.run(
            `oauth-approval:${mode}:${rotate ? "rotate" : "set"}`,
            async () => {
                const shouldGenerate =
                    mode === "token" && (rotate || !oauthApprovalTokenConfigured);
                const generated = shouldGenerate ? generateOAuth2ApprovalToken() : undefined;
                const ok = await ctx.store.updateConfig({
                    mcp: {
                        oauth2:
                            mode === "tui"
                                ? { approval: "tui" }
                                : {
                                      approval: "token",
                                      token: generated ?? MASKED_CONFIG_TOKEN,
                                  },
                    },
                });
                if (!ok) {
                    throw new Error(
                        ctx.store.state.error ??
                            "OAuth2 approval configuration could not be saved.",
                    );
                }
                setGeneratedApprovalToken(generated);
                await domains.config.refresh();
                await statusQuery.reload();
            },
            mode === "tui"
                ? "OAuth2 approval mode changed to TUI / Web."
                : rotate
                  ? "OAuth2 approval token rotated."
                  : "OAuth2 token approval enabled.",
        );
    };

    const decide = (approvalId: string, decision: "approve" | "deny") =>
        action.run(
            `${approvalId}:${decision}`,
            async () => {
                await ctx.invoke(ctx.node.path, "decideApproval", { approvalId, decision });
                await approvalsQuery.reload();
            },
            decision === "approve" ? "Approval granted." : "Approval denied.",
        );

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Web Auth", value: <StatusTag status={webAuthMode} /> },
                    {
                        label: "MCP Runtime",
                        sub:
                            typeof status?.reason === "string"
                                ? status.reason
                                : mcpAuthMode !== undefined
                                  ? `auth: ${mcpAuthMode}${oauthReady ? " · OAuth ready" : ""}`
                                  : undefined,
                        value: (
                            <StatusTag
                                label={mcpRunning ? "running" : "inactive"}
                                status={mcpRunning ? "running" : "disabled"}
                            />
                        ),
                    },
                    {
                        label: "Pending Approvals",
                        value: approvalsAvailable ? pendingApprovals.length : "N/A",
                    },
                    { label: "Web Sessions", value: sessions.length },
                    { label: "OAuth Grants", value: oauthGrants.length },
                ]}
            />

            {action.error || statusQuery.error || approvalsQuery.error || adminErrors.length > 0 ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ??
                        statusQuery.error ??
                        approvalsQuery.error ??
                        adminErrors.join(" · ")}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>MCP OAuth2 Approval Mode</h3>
                    <button
                        className="explorer-link-btn"
                        onClick={() => ctx.navigate("/config/mcp")}
                        type="button"
                    >
                        MCP Config →
                    </button>
                </div>
                <p className="explorer-muted">
                    Choose whether MCP OAuth2 authorization requests are approved interactively
                    (TUI/Web) or with a static approval token.
                </p>
                <div className="explorer-inline-form">
                    <button
                        className={`explorer-toggle-chip${oauthApprovalMode === "tui" ? " active" : ""}`}
                        disabled={
                            action.busyKey !== undefined ||
                            ctx.disabled ||
                            oauthApprovalMode === "tui"
                        }
                        onClick={() => void updateOAuthApprovalMode("tui")}
                        type="button"
                    >
                        Interactive (TUI / Web)
                    </button>
                    <button
                        className={`explorer-toggle-chip${oauthApprovalMode === "token" ? " active" : ""}`}
                        disabled={
                            action.busyKey !== undefined ||
                            ctx.disabled ||
                            oauthApprovalMode === "token"
                        }
                        onClick={() => void updateOAuthApprovalMode("token")}
                        type="button"
                    >
                        Approval Token
                    </button>
                    {oauthApprovalMode === "token" ? (
                        <InlineConfirmButton
                            busyLabel="Rotating…"
                            confirmLabel="Confirm Rotate"
                            disabled={action.busyKey !== undefined || ctx.disabled}
                            isBusy={action.busyKey === "oauth-approval:token:rotate"}
                            label="Rotate Token"
                            onConfirm={() => void updateOAuthApprovalMode("token", true)}
                        />
                    ) : null}
                </div>
                {generatedApprovalToken ? (
                    <div className="explorer-banner warn explorer-banner-row" role="status">
                        <span>
                            New approval token (shown once):{" "}
                            <code className="explorer-mono">{generatedApprovalToken}</code>
                        </span>
                        <CopyButton
                            copiedLabel="Copied"
                            label="Copy token"
                            value={generatedApprovalToken}
                        />
                    </div>
                ) : null}
            </section>

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>MCP OAuth Approvals ({pendingApprovals.length} pending)</h3>
                    <button
                        className="explorer-link-btn"
                        disabled={approvalsQuery.loading || adminQuery.loading}
                        onClick={() => {
                            void statusQuery.reload();
                            void approvalsQuery.reload();
                            void adminQuery.reload();
                        }}
                        type="button"
                    >
                        {approvalsQuery.loading ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
                {!approvalsAvailable ? (
                    <p className="explorer-empty-hint">
                        MCP OAuth approval flow is not enabled on this controller. Configure OAuth
                        in{" "}
                        <button
                            className="explorer-link-btn"
                            onClick={() => ctx.navigate("/config/mcp")}
                            type="button"
                        >
                            /config/mcp
                        </button>{" "}
                        when exposing remote HTTPS clients.
                    </p>
                ) : approvals.length === 0 ? (
                    <p className="explorer-empty-hint">No pending or recent OAuth approvals.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Client / Kind</th>
                                <th>Resources & Scopes</th>
                                <th>Redirect URIs</th>
                                <th>Status / Expires</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {approvals.map((item, idx) => {
                                const id = str(item.approvalId ?? item.id, String(idx));
                                const st = str(item.status, "pending");
                                const isPending = st === "pending";
                                const resources = Array.isArray(item.requestedResources)
                                    ? item.requestedResources.map(String)
                                    : [];
                                const scopes = Array.isArray(item.requestedScopes)
                                    ? item.requestedScopes.map(String)
                                    : [];
                                const redirects = Array.isArray(item.redirectUris)
                                    ? item.redirectUris.map(String)
                                    : [];
                                const fallbackScope =
                                    resources.length === 0 && scopes.length === 0
                                        ? str(item.instance ?? item.scope)
                                        : undefined;
                                return (
                                    <tr key={id}>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span className="explorer-mono">
                                                    {str(item.clientName ?? item.clientId, id)}
                                                </span>
                                                <span className="explorer-muted explorer-mono">
                                                    {typeof item.kind === "string"
                                                        ? `${item.kind} · ${id}`
                                                        : id}
                                                </span>
                                            </div>
                                        </td>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                {resources.length > 0 ? (
                                                    <span className="explorer-mono">
                                                        {resources.join(", ")}
                                                    </span>
                                                ) : null}
                                                {scopes.length > 0 ? (
                                                    <span className="explorer-muted explorer-mono">
                                                        scopes: {scopes.join(" ")}
                                                    </span>
                                                ) : null}
                                                {fallbackScope ? (
                                                    <span className="explorer-muted">
                                                        {fallbackScope}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </td>
                                        <td className="explorer-mono explorer-muted">
                                            {redirects.length > 0 ? redirects.join(", ") : "—"}
                                        </td>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <StatusTag status={st} />
                                                {typeof item.expiresAt === "string" ? (
                                                    <span
                                                        className="explorer-muted"
                                                        title={formatLocalTime(item.expiresAt).full}
                                                    >
                                                        exp {formatLocalTime(item.expiresAt).short}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </td>
                                        <td>
                                            {isPending ? (
                                                <div className="explorer-inline-form">
                                                    <button
                                                        className="explorer-tonal-btn sm active"
                                                        disabled={
                                                            action.busyKey !== undefined ||
                                                            ctx.disabled
                                                        }
                                                        onClick={() => void decide(id, "approve")}
                                                        type="button"
                                                    >
                                                        Approve
                                                    </button>
                                                    <InlineConfirmButton
                                                        busyLabel="Denying…"
                                                        confirmLabel="Confirm Deny"
                                                        disabled={
                                                            action.busyKey !== undefined ||
                                                            ctx.disabled
                                                        }
                                                        isBusy={action.busyKey === `${id}:deny`}
                                                        label="Deny"
                                                        onConfirm={() => void decide(id, "deny")}
                                                    />
                                                </div>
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
            </section>

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Web Sessions ({sessions.length})</h3>
                </div>
                {sessions.length === 0 ? (
                    <p className="explorer-empty-hint">No active web sessions.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Session ID</th>
                                <th>Expires</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {sessions.map((s, idx) => {
                                const id = str(s.id, String(idx));
                                const isCurrent = s.current === true || s.isCurrent === true;
                                return (
                                    <tr key={id}>
                                        <td className="explorer-mono">
                                            {id}
                                            {isCurrent ? (
                                                <>
                                                    {" "}
                                                    <span className="explorer-tag allow">
                                                        current
                                                    </span>
                                                </>
                                            ) : null}
                                        </td>
                                        <td
                                            className="explorer-muted"
                                            title={
                                                typeof s.expiresAt === "string"
                                                    ? formatLocalTime(s.expiresAt).full
                                                    : undefined
                                            }
                                        >
                                            {typeof s.expiresAt === "string"
                                                ? formatLocalTime(s.expiresAt).short
                                                : "—"}
                                        </td>
                                        <td>
                                            <InlineConfirmButton
                                                armedContent={
                                                    <span className="explorer-muted">
                                                        {isCurrent
                                                            ? "Revoking your active session will sign you out immediately."
                                                            : "Revoking this session will immediately sign out its client."}
                                                    </span>
                                                }
                                                busyLabel="Revoking…"
                                                confirmLabel="Confirm Revoke"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `session:${id}`}
                                                label="Revoke"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `session:${id}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                ctx.node.path,
                                                                "revokeSession",
                                                                { id },
                                                            );
                                                            await adminQuery.reload();
                                                        },
                                                        `Revoked web session ${id}.`,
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

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>Mobile Pair Codes ({pairCodes.length})</h3>
                </div>
                {pairCodes.length === 0 ? (
                    <p className="explorer-empty-hint">No active mobile pair codes.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Code ID</th>
                                <th>Expires</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {pairCodes.map((p, idx) => {
                                const id = str(p.id, String(idx));
                                return (
                                    <tr key={id}>
                                        <td className="explorer-mono">{id}</td>
                                        <td
                                            className="explorer-muted"
                                            title={
                                                typeof p.expiresAt === "string"
                                                    ? formatLocalTime(p.expiresAt).full
                                                    : undefined
                                            }
                                        >
                                            {typeof p.expiresAt === "string"
                                                ? formatLocalTime(p.expiresAt).short
                                                : "—"}
                                        </td>
                                        <td>
                                            <InlineConfirmButton
                                                busyLabel="Revoking…"
                                                confirmLabel="Confirm Revoke"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `pair:${id}`}
                                                label="Revoke"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `pair:${id}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                ctx.node.path,
                                                                "revokePairCode",
                                                                { id },
                                                            );
                                                            await adminQuery.reload();
                                                        },
                                                        `Revoked pair code ${id}.`,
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

            <section className="explorer-section">
                <div className="explorer-section-head">
                    <h3>
                        OAuth Clients ({oauthClients.length}) & Grants ({oauthGrants.length})
                    </h3>
                </div>
                {oauthClients.length > 0 ? (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Client</th>
                                <th>Redirect URIs</th>
                            </tr>
                        </thead>
                        <tbody>
                            {oauthClients.map((c, idx) => {
                                const cid = str(c.clientId, String(idx));
                                const uris = Array.isArray(c.redirectUris)
                                    ? c.redirectUris.map(String).join(", ")
                                    : "—";
                                return (
                                    <tr key={cid}>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span className="explorer-mono">
                                                    {str(c.clientName ?? c.clientId, cid)}
                                                </span>
                                                <span className="explorer-muted explorer-mono">
                                                    {cid}
                                                </span>
                                            </div>
                                        </td>
                                        <td className="explorer-mono explorer-muted">{uris}</td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                ) : null}
                {oauthGrants.length === 0 ? (
                    <p className="explorer-empty-hint">No active OAuth grants.</p>
                ) : (
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Grant / Client</th>
                                <th>Scope / Resources</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {oauthGrants.map((g, idx) => {
                                const gid = str(g.grantId ?? g.id, String(idx));
                                const resources = Array.isArray(g.resources)
                                    ? g.resources.map(String).join(", ")
                                    : "";
                                return (
                                    <tr key={gid}>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span className="explorer-mono">{gid}</span>
                                                <span className="explorer-muted explorer-mono">
                                                    {str(g.clientId)}
                                                </span>
                                            </div>
                                        </td>
                                        <td className="explorer-mono explorer-muted">
                                            {[str(g.scope, ""), resources]
                                                .filter(Boolean)
                                                .join(" · ") || "—"}
                                        </td>
                                        <td>
                                            <InlineConfirmButton
                                                busyLabel="Revoking…"
                                                confirmLabel="Confirm Revoke"
                                                disabled={
                                                    action.busyKey !== undefined || ctx.disabled
                                                }
                                                isBusy={action.busyKey === `grant:${gid}`}
                                                label="Revoke"
                                                onConfirm={() =>
                                                    void action.run(
                                                        `grant:${gid}`,
                                                        async () => {
                                                            await ctx.invoke(
                                                                ctx.node.path,
                                                                "revokeOAuthGrant",
                                                                { grantId: gid },
                                                            );
                                                            await adminQuery.reload();
                                                        },
                                                        `Revoked OAuth grant ${gid}.`,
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

            <MobilePairCard onCreated={() => void adminQuery.reload()} />

            <details className="explorer-collapsible-section">
                <summary className="explorer-collapsible-summary">
                    <span>Policy Diagnostics & Revocation Leases</span>
                    <span className="explorer-muted">
                        Test authorization rules across any object path
                    </span>
                </summary>
                <div className="explorer-collapsible-body">
                    <AccessPanel
                        activeSpace={ctx.activeSpace}
                        allowPathEdit
                        availablePaths={availablePaths}
                        defaultMethod={ctx.explainMethod}
                        methods={[]}
                        onExplain={ctx.explain}
                        path={availablePaths[0] ?? ctx.node.path}
                        spaces={ctx.spaces}
                    />
                    <div className="explorer-section-bar">
                        <span className="explorer-muted">
                            Inspect or revoke active capability leases.
                        </span>
                        <button
                            className="explorer-link-btn"
                            onClick={() => ctx.navigate("/debug/leases")}
                            type="button"
                        >
                            Open Revocation Leases →
                        </button>
                    </div>
                </div>
            </details>
        </div>
    );
}

function SecretOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const { contexts } = useDomainSnapshot(domains.context);
    const [secretQuery, setSecretQuery] = useState("");
    const [secretPage, setSecretPage] = useState(0);
    const [scopeFilter, setScopeFilter] = useState("");
    const [adding, setAdding] = useState(false);
    const [newScope, setNewScope] = useState("control");
    const [newKey, setNewKey] = useState("");
    const [newValue, setNewValue] = useState("");
    const [newTtlSec, setNewTtlSec] = useState("");
    const [visibility, setVisibility] = useState("model-hidden");
    const [selectedCtxId, setSelectedCtxId] = useState("");
    const [ctxKey, setCtxKey] = useState("");
    const [ctxVal, setCtxVal] = useState("");
    const [ctxTtl, setCtxTtl] = useState("");
    const action = useAsyncAction();

    const secretsQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(ctx.node.path, "persistentList", {});
        const raw =
            Input.isRecord(res) && Array.isArray(res.secrets)
                ? res.secrets
                : Input.isRecord(res) && Array.isArray(res.entries)
                  ? res.entries
                  : Array.isArray(res)
                    ? res
                    : [];
        return raw.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
    }, [ctx.node.path, ctx.activeSpace.id]);

    const slotsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke(ctx.node.path, "slots", {});
            const raw = Input.isRecord(res) && Array.isArray(res.slots) ? res.slots : [];
            return raw.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.node.path, ctx.activeSpace.id]);

    const ctxSecretsQuery = useRpcQuery(
        async () => {
            if (!selectedCtxId) return [] as Record<string, JsonValue>[];
            const res = await ctx.invoke(ctx.node.path, "list", { ctxId: selectedCtxId });
            const raw = Input.isRecord(res) && Array.isArray(res.secrets) ? res.secrets : [];
            return raw.filter((v): v is Record<string, JsonValue> => Input.isRecord(v));
        },
        [ctx.node.path, selectedCtxId],
        Boolean(selectedCtxId),
    );

    const entries = secretsQuery.data ?? [];
    const slots = slotsQuery.data ?? [];
    const ctxSecrets = ctxSecretsQuery.data ?? [];
    const configuredSlots = slots.filter((s) => s.configured === true).length;
    const busy = action.busyKey !== undefined;

    const knownScopes = Array.from(
        new Set([
            "control",
            ...instances.map((i) => `instance:${i.name}`),
            ...slots.map((s) => str(s.scope, "")).filter(Boolean),
            ...entries.map((e) => str(e.scope, "")).filter(Boolean),
        ]),
    ).sort();

    const filteredEntries = entries.filter((item) => {
        const itemScope = str(item.scope, "");
        if (scopeFilter && itemScope !== scopeFilter) return false;
        const q = secretQuery.trim().toLowerCase();
        if (!q) return true;
        return `${str(item.key, "")} ${itemScope}`.toLowerCase().includes(q);
    });

    const openPrefilledForm = (scope: string, key: string, vis: string) => {
        setNewScope(scope);
        setNewKey(key);
        setNewValue("");
        setNewTtlSec("");
        setVisibility(vis);
        setAdding(true);
    };

    const reloadAll = async () => {
        await Promise.all([
            secretsQuery.reload(),
            slotsQuery.reload(),
            ...(selectedCtxId ? [ctxSecretsQuery.reload()] : []),
        ]);
    };

    return (
        <div className="explorer-overview-stack">
            <SummaryStrip
                items={[
                    { label: "Stored Secrets", value: entries.length },
                    {
                        label: "Scopes in Use",
                        value: new Set(entries.map((e) => str(e.scope, "")).filter(Boolean)).size,
                    },
                    {
                        label: "Extension Slots",
                        sub: slots.length > 0 ? "configured" : "none declared",
                        value: slots.length > 0 ? `${configuredSlots} / ${slots.length}` : 0,
                    },
                ]}
            />

            <div className="explorer-section-bar">
                <div className="explorer-inline-form">
                    <select
                        aria-label="Filter by secret scope"
                        className="explorer-compact-input"
                        onChange={(e) => {
                            setScopeFilter(e.target.value);
                            setSecretPage(0);
                        }}
                        value={scopeFilter}
                    >
                        <option value="">All scopes ({entries.length})</option>
                        {knownScopes.map((sc) => (
                            <option key={sc} value={sc}>
                                {sc}
                            </option>
                        ))}
                    </select>
                    <input
                        aria-label="Filter secrets"
                        className="explorer-compact-input"
                        onChange={(e) => {
                            setSecretQuery(e.target.value);
                            setSecretPage(0);
                        }}
                        placeholder="Search key or scope…"
                        type="search"
                        value={secretQuery}
                    />
                    <button
                        className="explorer-tonal-btn"
                        disabled={secretsQuery.loading}
                        onClick={() => void reloadAll()}
                        type="button"
                    >
                        {secretsQuery.loading ? "Loading…" : "Refresh"}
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

            {secretsQuery.error || action.error ? (
                <div className="explorer-banner deny" role="alert">
                    {action.error ?? secretsQuery.error}
                </div>
            ) : null}
            {action.notice ? (
                <div className="explorer-banner allow" role="status">
                    {action.notice}
                </div>
            ) : null}

            {adding ? (
                <div className="explorer-card-panel">
                    <div className="explorer-inline-form">
                        <input
                            aria-label="Secret scope"
                            className="explorer-compact-input"
                            list="explorer-secret-scopes"
                            onChange={(e) => setNewScope(e.target.value)}
                            placeholder="Scope (e.g. control, extension:web)"
                            type="text"
                            value={newScope}
                        />
                        <datalist id="explorer-secret-scopes">
                            {knownScopes.map((sc) => (
                                <option key={sc} value={sc} />
                            ))}
                        </datalist>
                        <input
                            aria-label="Secret key"
                            className="explorer-compact-input"
                            onChange={(e) => setNewKey(e.target.value)}
                            placeholder="KEY_NAME"
                            type="text"
                            value={newKey}
                        />
                        <input
                            aria-label="Secret value"
                            className="explorer-compact-input"
                            onChange={(e) => setNewValue(e.target.value)}
                            placeholder="Secret value (write-only)"
                            type="password"
                            value={newValue}
                        />
                        <select
                            aria-label="Secret visibility"
                            className="explorer-compact-input"
                            onChange={(e) => setVisibility(e.target.value)}
                            value={visibility}
                        >
                            <option value="model-hidden">model-hidden</option>
                            <option value="model-blind">model-blind</option>
                            <option value="user-only">user-only</option>
                        </select>
                        <input
                            aria-label="Secret TTL seconds"
                            className="explorer-compact-input"
                            min={1}
                            onChange={(e) => setNewTtlSec(e.target.value)}
                            placeholder="TTL sec (optional)"
                            style={{ maxWidth: "120px" }}
                            type="number"
                            value={newTtlSec}
                        />
                        <button
                            className="explorer-exec-btn"
                            disabled={busy || !newScope.trim() || !newKey.trim() || !newValue}
                            onClick={() =>
                                void action.run(
                                    "save",
                                    async () => {
                                        const ttl = Number(newTtlSec);
                                        await ctx.invoke(ctx.node.path, "persistentSet", {
                                            bytesBase64: encodeUtf8Base64(newValue),
                                            key: newKey.trim(),
                                            scope: newScope.trim(),
                                            visibility,
                                            ...(newTtlSec.trim() && Number.isFinite(ttl) && ttl > 0
                                                ? { ttlSec: Math.floor(ttl) }
                                                : {}),
                                        });
                                        setNewKey("");
                                        setNewValue("");
                                        setNewTtlSec("");
                                        setAdding(false);
                                        await reloadAll();
                                    },
                                    `Saved secret ${newKey.trim()}.`,
                                )
                            }
                            type="button"
                        >
                            {action.busyKey === "save" ? "Saving…" : "Save"}
                        </button>
                    </div>
                </div>
            ) : null}

            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">
                    Stored Secrets ({filteredEntries.length})
                </h3>
                {entries.length === 0 ? (
                    <p className="explorer-empty-hint">
                        No persistent secrets stored yet. Click <strong>+ Add Secret</strong> or
                        configure an extension slot below.
                    </p>
                ) : (
                    <PaginatedTable
                        emptyMessage={`No secrets match scope "${scopeFilter || "all"}" and filter.`}
                        items={filteredEntries}
                        onPageChange={setSecretPage}
                        page={secretPage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Key</th>
                                        <th>Scope</th>
                                        <th>Visibility</th>
                                        <th>Source / Expires</th>
                                        <th>Size</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((item) => {
                                        const key = str(item.key, "");
                                        const itemScope = str(item.scope, "control");
                                        const itemVis = str(item.visibility, "model-hidden");
                                        const rowId = `${itemScope}:${key}`;
                                        return (
                                            <tr key={rowId}>
                                                <td className="explorer-mono">{key}</td>
                                                <td className="explorer-mono explorer-muted">
                                                    {itemScope}
                                                </td>
                                                <td>
                                                    <span className="explorer-tag neutral">
                                                        {itemVis}
                                                    </span>
                                                </td>
                                                <td className="explorer-muted">
                                                    {str(item.source)}
                                                    {typeof item.expiresAt === "string" ||
                                                    typeof item.expiresAtMs === "number"
                                                        ? ` · exp ${
                                                              formatLocalTime(
                                                                  typeof item.expiresAt === "string"
                                                                      ? item.expiresAt
                                                                      : item.expiresAtMs,
                                                              ).short
                                                          }`
                                                        : ""}
                                                </td>
                                                <td className="explorer-muted">
                                                    {typeof item.bytes === "number"
                                                        ? `${item.bytes} B`
                                                        : "—"}
                                                </td>
                                                <td>
                                                    <div className="explorer-inline-form">
                                                        <button
                                                            className="explorer-tonal-btn sm"
                                                            disabled={busy || ctx.disabled}
                                                            onClick={() =>
                                                                openPrefilledForm(
                                                                    itemScope,
                                                                    key,
                                                                    itemVis,
                                                                )
                                                            }
                                                            type="button"
                                                        >
                                                            Rotate
                                                        </button>
                                                        <InlineConfirmButton
                                                            busyLabel="Deleting…"
                                                            confirmLabel="Confirm Delete"
                                                            disabled={busy || ctx.disabled}
                                                            isBusy={
                                                                action.busyKey === `del:${rowId}`
                                                            }
                                                            label="Delete"
                                                            onConfirm={() =>
                                                                void action.run(
                                                                    `del:${rowId}`,
                                                                    async () => {
                                                                        await ctx.invoke(
                                                                            ctx.node.path,
                                                                            "persistentDelete",
                                                                            {
                                                                                key,
                                                                                scope: itemScope,
                                                                            },
                                                                        );
                                                                        await reloadAll();
                                                                    },
                                                                    `Deleted secret ${key}.`,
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
                    />
                )}
            </section>

            {slots.length > 0 ? (
                <section className="explorer-flat-section">
                    <h3 className="explorer-section-heading">
                        Extension Secret Slots ({configuredSlots} / {slots.length} configured)
                    </h3>
                    <table className="explorer-table">
                        <thead>
                            <tr>
                                <th>Extension / Key</th>
                                <th>Purpose</th>
                                <th>Status</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {slots.map((slot) => {
                                const extId = str(slot.extensionId, "");
                                const key = str(slot.key, "");
                                const scope = str(slot.scope, `extension:${extId}`);
                                const vis = str(slot.visibility, "model-hidden");
                                const configured = slot.configured === true;
                                return (
                                    <tr key={`${scope}:${key}`}>
                                        <td>
                                            <div className="explorer-cell-stack">
                                                <span className="explorer-mono">{key}</span>
                                                <span className="explorer-muted explorer-mono">
                                                    {scope}
                                                </span>
                                            </div>
                                        </td>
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
                                            <button
                                                className="explorer-tonal-btn sm"
                                                disabled={ctx.disabled}
                                                onClick={() => openPrefilledForm(scope, key, vis)}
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

            <section className="explorer-flat-section">
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">Context Secrets (Ephemeral)</h3>
                    <select
                        aria-label="Select context for secrets"
                        className="explorer-compact-input"
                        onChange={(e) => setSelectedCtxId(e.target.value)}
                        value={selectedCtxId}
                    >
                        <option value="">Select a context…</option>
                        {contexts.map((c) => (
                            <option key={c.ctxId} value={c.ctxId}>
                                {c.ctxId}
                            </option>
                        ))}
                    </select>
                </div>
                {selectedCtxId ? (
                    <>
                        <div className="explorer-inline-form">
                            <input
                                aria-label="Context secret key"
                                className="explorer-compact-input"
                                onChange={(e) => setCtxKey(e.target.value)}
                                placeholder="KEY"
                                type="text"
                                value={ctxKey}
                            />
                            <input
                                aria-label="Context secret value"
                                className="explorer-compact-input"
                                onChange={(e) => setCtxVal(e.target.value)}
                                placeholder="Secret value"
                                type="password"
                                value={ctxVal}
                            />
                            <input
                                aria-label="Context secret TTL"
                                className="explorer-compact-input"
                                onChange={(e) => setCtxTtl(e.target.value)}
                                placeholder="TTL sec"
                                style={{ maxWidth: "100px" }}
                                type="number"
                                value={ctxTtl}
                            />
                            <button
                                className="explorer-tonal-btn sm"
                                disabled={busy || !ctxKey.trim() || !ctxVal || ctx.disabled}
                                onClick={() =>
                                    void action.run(
                                        "ctx-set",
                                        async () => {
                                            const ttl = Number(ctxTtl);
                                            await ctx.invoke(ctx.node.path, "set", {
                                                bytesBase64: encodeUtf8Base64(ctxVal),
                                                ctxId: selectedCtxId,
                                                key: ctxKey.trim(),
                                                ...(ctxTtl.trim() && Number.isFinite(ttl) && ttl > 0
                                                    ? { ttlSec: Math.floor(ttl) }
                                                    : {}),
                                            });
                                            setCtxKey("");
                                            setCtxVal("");
                                            setCtxTtl("");
                                            await ctxSecretsQuery.reload();
                                        },
                                        `Stored context secret ${ctxKey.trim()}.`,
                                    )
                                }
                                type="button"
                            >
                                + Set Context Secret
                            </button>
                        </div>
                        {ctxSecrets.length === 0 ? (
                            <p className="explorer-empty-hint">
                                No ephemeral secrets stored for {selectedCtxId}.
                            </p>
                        ) : (
                            <table className="explorer-table">
                                <thead>
                                    <tr>
                                        <th>Key</th>
                                        <th>Source</th>
                                        <th>Expires</th>
                                        <th>Action</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {ctxSecrets.map((sec) => {
                                        const k = str(sec.key, "");
                                        return (
                                            <tr key={k}>
                                                <td className="explorer-mono">{k}</td>
                                                <td className="explorer-muted">
                                                    {str(sec.source)}
                                                </td>
                                                <td className="explorer-muted">
                                                    {typeof sec.expiresAt === "string" ||
                                                    typeof sec.expiresAtMs === "number"
                                                        ? formatLocalTime(
                                                              typeof sec.expiresAt === "string"
                                                                  ? sec.expiresAt
                                                                  : sec.expiresAtMs,
                                                          ).short
                                                        : "—"}
                                                </td>
                                                <td>
                                                    <InlineConfirmButton
                                                        busyLabel="Deleting…"
                                                        confirmLabel="Confirm Delete"
                                                        disabled={busy || ctx.disabled}
                                                        isBusy={action.busyKey === `ctxdel:${k}`}
                                                        label="Delete"
                                                        onConfirm={() =>
                                                            void action.run(
                                                                `ctxdel:${k}`,
                                                                async () => {
                                                                    await ctx.invoke(
                                                                        ctx.node.path,
                                                                        "delete",
                                                                        {
                                                                            ctxId: selectedCtxId,
                                                                            key: k,
                                                                        },
                                                                    );
                                                                    await ctxSecretsQuery.reload();
                                                                },
                                                                `Deleted context secret ${k}.`,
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
                    </>
                ) : (
                    <p className="explorer-empty-hint">
                        Select an active context above to inspect or set ephemeral context secrets.
                    </p>
                )}
            </section>
        </div>
    );
}

function ArtifactsOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const artifact = useDomainSnapshot(domains.artifact);
    const { instances } = useDomainSnapshot(domains.instances);
    const shareActions = useArtifactActions(ctx);
    const [sharePage, setSharePage] = useState(0);
    const [transferPage, setTransferPage] = useState(0);
    const [showShareForm, setShowShareForm] = useState(false);
    const [showTransferForm, setShowTransferForm] = useState(false);
    const [shareInst, setShareInst] = useState("");
    const [shareWs, setShareWs] = useState("");
    const [sharePath, setSharePath] = useState("");
    const [shareTtl, setShareTtl] = useState("");
    const [shareMaxDl, setShareMaxDl] = useState("");
    const [trSrcInst, setTrSrcInst] = useState("");
    const [trSrcWs, setTrSrcWs] = useState("");
    const [trSrcPath, setTrSrcPath] = useState("");
    const [trDstInst, setTrDstInst] = useState("");
    const [trDstWs, setTrDstWs] = useState("");
    const [trDstPath, setTrDstPath] = useState("");

    const activeShares = artifact.shares.filter((s) => s.state === "active").length;

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-section-bar">
                <SummaryStrip
                    items={[
                        { label: "Active Shares", value: activeShares },
                        { label: "Total Shares", value: artifact.shares.length },
                        { label: "Transfers", value: artifact.transfers.length },
                    ]}
                />
                <div className="explorer-inline-form">
                    <button
                        className={`explorer-tonal-btn sm${showShareForm ? " active" : ""}`}
                        disabled={ctx.disabled}
                        onClick={() => {
                            setShowShareForm((v) => !v);
                            setShowTransferForm(false);
                        }}
                        type="button"
                    >
                        {showShareForm ? "Close Share" : "+ Create Share"}
                    </button>
                    <button
                        className={`explorer-tonal-btn sm${showTransferForm ? " active" : ""}`}
                        disabled={ctx.disabled}
                        onClick={() => {
                            setShowTransferForm((v) => !v);
                            setShowShareForm(false);
                        }}
                        type="button"
                    >
                        {showTransferForm ? "Close Transfer" : "+ Start Transfer"}
                    </button>
                    <button
                        className="explorer-tonal-btn sm"
                        onClick={() => void domains.artifact.refresh()}
                        type="button"
                    >
                        Refresh
                    </button>
                </div>
            </div>
            {showShareForm ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Create Artifact Share</h3>
                    </div>
                    <div className="explorer-inline-form">
                        <input
                            aria-label="Share instance"
                            className="explorer-compact-input"
                            list="explorer-artifact-instances"
                            onChange={(e) => setShareInst(e.target.value)}
                            placeholder="Instance"
                            type="text"
                            value={shareInst}
                        />
                        <input
                            aria-label="Share workspace"
                            className="explorer-compact-input"
                            onChange={(e) => setShareWs(e.target.value)}
                            placeholder="Workspace path"
                            type="text"
                            value={shareWs}
                        />
                        <input
                            aria-label="Share file path"
                            className="explorer-compact-input"
                            onChange={(e) => setSharePath(e.target.value)}
                            placeholder="File path"
                            type="text"
                            value={sharePath}
                        />
                        <input
                            aria-label="Expires in seconds"
                            className="explorer-compact-input"
                            onChange={(e) => setShareTtl(e.target.value)}
                            placeholder="TTL sec"
                            style={{ maxWidth: "90px" }}
                            type="number"
                            value={shareTtl}
                        />
                        <input
                            aria-label="Max downloads"
                            className="explorer-compact-input"
                            onChange={(e) => setShareMaxDl(e.target.value)}
                            placeholder="Max DL"
                            style={{ maxWidth: "90px" }}
                            type="number"
                            value={shareMaxDl}
                        />
                        <button
                            className="explorer-exec-btn sm"
                            disabled={
                                !shareInst.trim() ||
                                !shareWs.trim() ||
                                !sharePath.trim() ||
                                shareActions.busyKey !== undefined ||
                                ctx.disabled
                            }
                            onClick={() =>
                                void shareActions.run(
                                    "create-share",
                                    async () => {
                                        const ttl = Number(shareTtl);
                                        const maxDl = Number(shareMaxDl);
                                        await ctx.invoke(ARTIFACT_PATH, "share", {
                                            instance: shareInst.trim(),
                                            path: sharePath.trim(),
                                            workspace: shareWs.trim(),
                                            ...(shareTtl.trim() && Number.isFinite(ttl) && ttl > 0
                                                ? { expiresInSeconds: Math.floor(ttl) }
                                                : {}),
                                            ...(shareMaxDl.trim() &&
                                            Number.isFinite(maxDl) &&
                                            maxDl > 0
                                                ? { maxDownloads: Math.floor(maxDl) }
                                                : {}),
                                        });
                                        setSharePath("");
                                        setShowShareForm(false);
                                        void domains.artifact.refresh().catch(() => undefined);
                                        await ctx.refresh();
                                    },
                                    "Artifact share created.",
                                )
                            }
                            type="button"
                        >
                            Create Share
                        </button>
                    </div>
                </section>
            ) : null}
            {showTransferForm ? (
                <section className="explorer-section">
                    <div className="explorer-section-head">
                        <h3>Start Artifact Transfer</h3>
                    </div>
                    <div className="explorer-inline-form">
                        <input
                            aria-label="Source instance"
                            className="explorer-compact-input"
                            list="explorer-artifact-instances"
                            onChange={(e) => setTrSrcInst(e.target.value)}
                            placeholder="Source instance"
                            type="text"
                            value={trSrcInst}
                        />
                        <input
                            aria-label="Source workspace"
                            className="explorer-compact-input"
                            onChange={(e) => setTrSrcWs(e.target.value)}
                            placeholder="Source workspace"
                            type="text"
                            value={trSrcWs}
                        />
                        <input
                            aria-label="Source path"
                            className="explorer-compact-input"
                            onChange={(e) => setTrSrcPath(e.target.value)}
                            placeholder="Source path"
                            type="text"
                            value={trSrcPath}
                        />
                        <input
                            aria-label="Target instance"
                            className="explorer-compact-input"
                            list="explorer-artifact-instances"
                            onChange={(e) => setTrDstInst(e.target.value)}
                            placeholder="Target instance"
                            type="text"
                            value={trDstInst}
                        />
                        <input
                            aria-label="Target workspace"
                            className="explorer-compact-input"
                            onChange={(e) => setTrDstWs(e.target.value)}
                            placeholder="Target workspace"
                            type="text"
                            value={trDstWs}
                        />
                        <input
                            aria-label="Target path"
                            className="explorer-compact-input"
                            onChange={(e) => setTrDstPath(e.target.value)}
                            placeholder="Target path"
                            type="text"
                            value={trDstPath}
                        />
                        <button
                            className="explorer-exec-btn sm"
                            disabled={
                                !trSrcInst.trim() ||
                                !trSrcWs.trim() ||
                                !trSrcPath.trim() ||
                                !trDstInst.trim() ||
                                !trDstWs.trim() ||
                                !trDstPath.trim() ||
                                shareActions.busyKey !== undefined ||
                                ctx.disabled
                            }
                            onClick={() =>
                                void shareActions.run(
                                    "start-transfer",
                                    async () => {
                                        await ctx.invoke(ARTIFACT_PATH, "transfer", {
                                            instance: trSrcInst.trim(),
                                            sourcePath: trSrcPath.trim(),
                                            sourceWorkspace: trSrcWs.trim(),
                                            targetInstance: trDstInst.trim(),
                                            targetPath: trDstPath.trim(),
                                            targetWorkspace: trDstWs.trim(),
                                        });
                                        setTrSrcPath("");
                                        setTrDstPath("");
                                        setShowTransferForm(false);
                                        void domains.artifact.refresh().catch(() => undefined);
                                        await ctx.refresh();
                                    },
                                    "Artifact transfer started.",
                                )
                            }
                            type="button"
                        >
                            Start Transfer
                        </button>
                    </div>
                </section>
            ) : null}
            <datalist id="explorer-artifact-instances">
                {instances.map((i) => (
                    <option key={i.name} value={i.name} />
                ))}
            </datalist>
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
                <h3 className="explorer-section-heading">Shares ({artifact.shares.length})</h3>
                {artifact.shares.length === 0 ? (
                    <p className="explorer-empty-hint">
                        No artifact shares yet. Create shares from an agent session, CLI (
                        <code>devshell artifact share</code>), or the Methods tab.
                    </p>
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
                                        <th>Expires</th>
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
                                        const exp = formatLocalTime(share.expiresAtMs);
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
                                                <td className="explorer-mono explorer-muted">
                                                    <time dateTime={exp.full} title={exp.full}>
                                                        {exp.short}
                                                    </time>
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
                                                <td>
                                                    <div className="explorer-cell-stack">
                                                        <span className="explorer-mono">
                                                            {tr.transferId}
                                                        </span>
                                                        {tr.target.path ? (
                                                            <span className="explorer-muted explorer-mono">
                                                                {tr.target.path}
                                                            </span>
                                                        ) : null}
                                                    </div>
                                                </td>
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
                error={ctx.stream.error}
                events={ctx.stream.events}
                gap={ctx.stream.gap}
                hasMore={ctx.stream.hasMore}
                loadingMore={ctx.stream.loadingMore}
                onClear={ctx.stream.clear}
                onExplainAudit={(p, m) => ctx.navigate(p, { explainMethod: m })}
                onLoadOlder={ctx.stream.loadOlder}
                onReconnect={ctx.stream.reconnect}
                onTogglePause={ctx.stream.togglePause}
                paused={ctx.stream.paused}
                status={ctx.stream.status}
            />
        ),
    },
    {
        match: (node) => node.header?.definitionId === "instance.logs",
        render: (ctx) => <InstanceLogsView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/instances/workspace-envs",
        render: (ctx) => <WorkspaceEnvsView ctx={ctx} />,
    },
    {
        match: (node) => /^\/instances\/[^/]+\/toolcalls$/u.test(node.path),
        render: (ctx) => <ToolCallHubView ctx={ctx} instance={ctx.node.path.split("/")[2] ?? ""} />,
    },
    {
        match: (node) => /^\/instances\/[^/]+\/approvals$/u.test(node.path),
        render: (ctx) => (
            <InstanceApprovalsView ctx={ctx} instance={ctx.node.path.split("/")[2] ?? ""} />
        ),
    },
    {
        match: (node) => /^\/instances\/[^/]+\/tasks$/u.test(node.path),
        render: (ctx) => (
            <InstanceTasksView ctx={ctx} instance={ctx.node.path.split("/")[2] ?? ""} />
        ),
    },
    {
        match: (node) => /^\/instances\/[^/]+\/terminals$/u.test(node.path),
        render: (ctx) => (
            <InstanceTerminalsView ctx={ctx} instance={ctx.node.path.split("/")[2] ?? ""} />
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
        match: (node) => node.path === "/control/toolcalls",
        render: (ctx) => <ToolCallHubView ctx={ctx} />,
    },
    {
        match: (node) => node.path === "/control/skills",
        render: (ctx) => <SkillHubView ctx={ctx} />,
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
            node.path === "/control/auth" || node.header?.definitionId === "control.auth",
        render: (ctx) => <AccessOverviewView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path === "/control/secret" || node.header?.definitionId === "control.secret",
        render: (ctx) => <SecretOverviewView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path === "/extensions/access" ||
            node.header?.definitionId === "control.extensions.access" ||
            node.header?.definitionId === "access",
        render: (ctx) => (
            <ExtensionDetailView
                ctx={ctx}
                customTab={{
                    label: "Access Tunnels",
                    render: () => <AccessEndpointsView ctx={ctx} embedded />,
                }}
            />
        ),
    },
    {
        match: (node) =>
            node.path === ARTIFACT_PATH ||
            node.header?.definitionId === "control.extensions.artifact",
        render: (ctx) => (
            <ExtensionDetailView
                ctx={ctx}
                customTab={{
                    label: "Shares & Transfers",
                    render: () => <ArtifactsOverviewView ctx={ctx} />,
                }}
            />
        ),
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
        match: (node) => /^\/contexts\/[^/]+$/u.test(node.path),
        render: (ctx) => <ContextDetailView ctx={ctx} />,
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
        match: (node) => node.path === "/config",
        render: (ctx) => <ConfigRootView ctx={ctx} />,
    },
    {
        match: (node) =>
            node.path.startsWith("/config/") ||
            (node.header?.definitionId.startsWith("config.") ?? false),
        render: (ctx) => <ConfigEditorView ctx={ctx} />,
    },
];

export function hasCustomOverviewRenderer(node: ExplorerTreeNode): boolean {
    return RENDERER_REGISTRY.some((entry) => entry.match(node));
}

export function resolveExplorerOverviewRenderer(node: ExplorerTreeNode): ExplorerNodeRenderer {
    return (
        RENDERER_REGISTRY.find((entry) => entry.match(node))?.render ??
        ((ctx) => <GenericOverviewView ctx={ctx} />)
    );
}
