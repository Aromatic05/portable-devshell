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
    ActionBanners,
    ActionBtn,
    asRecord,
    asRecords,
    Banner,
    CellStack,
    CompactInput,
    ConfirmAction,
    ContextSecretsEditor,
    CopyButton,
    DataTable,
    encodeUtf8Base64,
    ExplorerSection,
    extractRecords,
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
    const refreshArtifacts = async () => {
        void domains.artifact.refresh().catch(() => undefined);
        await ctx.refresh();
    };
    return {
        ...action,
        cancelTransfer: (transferId: string) =>
            action.run(
                `cancel:${transferId}`,
                async () => {
                    await ctx.invoke(ARTIFACT_PATH, "cancelTransfer", { transferId });
                    await refreshArtifacts();
                },
                "Transfer cancelled.",
            ),
        resolveShareUrl: async (shareId: string): Promise<string> => {
            const res = asRecord(await ctx.invoke(ARTIFACT_PATH, "shareUrl", { shareId }));
            if (typeof res?.url === "string" && res.url.length > 0) return res.url;
            throw new Error(`Download URL for share ${shareId} is unavailable.`);
        },
        revokeShare: (shareId: string) =>
            action.run(
                `revoke:${shareId}`,
                async () => {
                    await ctx.invoke(ARTIFACT_PATH, "revoke", { shareId });
                    await refreshArtifacts();
                },
                "Share revoked.",
            ),
    };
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
    const mcpGlobal = asRecord(configState.view?.mcp);
    const mcpInstance = asRecord(cfgRecord?.mcp);
    const mcpEnabled = mcpGlobal?.enabled !== false && mcpInstance?.enabled !== false;
    const mcpPath =
        typeof mcpInstance?.path === "string" && mcpInstance.path.length > 0
            ? mcpInstance.path
            : `/${instName}/mcp`;
    const rawHost =
        typeof mcpGlobal?.listenHost === "string" && mcpGlobal.listenHost.trim()
            ? mcpGlobal.listenHost.trim()
            : "127.0.0.1";
    const displayHost =
        rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
            ? "127.0.0.1"
            : rawHost.includes(":") && !rawHost.startsWith("[")
              ? `[${rawHost}]`
              : rawHost;
    const localMcpUrl =
        mcpEnabled && mcpGlobal !== undefined
            ? `http://${displayHost}:${typeof mcpGlobal.listenPort === "number" ? mcpGlobal.listenPort : 0}${mcpPath}`
            : undefined;
    const publicBase =
        typeof mcpGlobal?.publicBaseUrl === "string"
            ? mcpGlobal.publicBaseUrl.replace(/\/$/u, "")
            : "";
    const publicMcpUrl = mcpEnabled && publicBase ? `${publicBase}${mcpPath}` : undefined;
    const instanceAuthMode = typeof mcpInstance?.auth === "string" ? mcpInstance.auth : "none";
    const enabled =
        typeof cfgRecord?.enabled === "boolean"
            ? cfgRecord.enabled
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
                <Banner tone="warn">
                    This instance is disabled in configuration; enable it before starting the
                    managed worker process.
                </Banner>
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
                <ActionBtn
                    busy={instActions.busyKey === `${instName}:refresh`}
                    busyLabel="Refreshing…"
                    disabled={busy}
                    label="Refresh"
                    onClick={() => void instActions.refreshInstance(instName)}
                    variant="btn"
                />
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

            <ActionBanners
                error={instActions.error ?? shareActions.error}
                notice={instActions.notice ?? shareActions.notice}
            />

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
                <ExplorerSection flat title="Reverse Link & Direct Probes">
                    <ReverseDirectProbeDetails probe={snapshot.reverse.lastProbe} />
                </ExplorerSection>
            ) : null}

            {localMcpUrl || publicMcpUrl ? (
                <ExplorerSection
                    actions={
                        <ActionBtn
                            label="Global MCP Config →"
                            onClick={() => ctx.navigate("/config/mcp")}
                            variant="link"
                        />
                    }
                    title="MCP Connection"
                >
                    <div className="explorer-compact-list">
                        {(
                            [
                                ["Local MCP: ", localMcpUrl],
                                ["Public MCP: ", publicMcpUrl],
                            ] as const
                        ).map(([lbl, url]) =>
                            url ? (
                                <div className="explorer-compact-row" key={lbl}>
                                    <span>
                                        <span className="explorer-muted">{lbl}</span>
                                        <code className="explorer-mono">{url}</code>
                                    </span>
                                    <CopyButton
                                        className="explorer-meta-copy"
                                        copiedLabel="Copied"
                                        label="Copy"
                                        value={url}
                                    />
                                </div>
                            ) : null,
                        )}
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
                </ExplorerSection>
            ) : null}

            <ExplorerSection flat title="Mounted Capabilities">
                {capabilities.length === 0 ? (
                    <p className="explorer-empty-hint">No capabilities mounted on this instance.</p>
                ) : (
                    <div className="explorer-cap-groups">
                        {capabilityGroups.map((group) => (
                            <div className="explorer-cap-group" key={group.title}>
                                <span className="explorer-cap-group-label">{group.title}</span>
                                <div className="explorer-cap-pills">
                                    {group.items.map((cap) => (
                                        <ActionBtn
                                            key={cap.path}
                                            onClick={() => ctx.navigate(cap.path)}
                                            variant="pill"
                                        >
                                            <span
                                                className={`explorer-dot ${cap.header?.status ?? "active"}`}
                                            />
                                            <span className="explorer-mono">{cap.name}</span>
                                        </ActionBtn>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </ExplorerSection>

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
                        <ActionBtn
                            label="All →"
                            onClick={() => ctx.navigate(ARTIFACT_PATH)}
                            variant="link"
                        />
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
                                            <ActionBtn
                                                busy={
                                                    shareActions.busyKey ===
                                                    `revoke:${share.shareId}`
                                                }
                                                busyLabel="…"
                                                danger
                                                disabled={!isActive || ctx.disabled}
                                                label="Revoke"
                                                onClick={() =>
                                                    void shareActions.revokeShare(share.shareId)
                                                }
                                                variant="link"
                                            />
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

    const statusQuery = useRpcQuery(
        async () => asRecord(await ctx.invoke(ctx.node.path, "status", {})),
        [ctx.node.path, ctx.activeSpace.id],
    );

    const approvalsQuery = useRpcQuery(async () => {
        try {
            const res = await ctx.invoke(ctx.node.path, "listApprovals", {});
            return { available: true as const, items: extractRecords(res, "approvals") };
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
        const readList = async (label: string, method: string) => {
            try {
                return asRecords(await ctx.invoke(ctx.node.path, method, {}));
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!/not available|disabled|unsupported|unknown method/iu.test(msg)) {
                    errors.push(`${label}: ${msg}`);
                }
                return [] as Record<string, JsonValue>[];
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
    const {
        errors: adminErrors = [],
        oauthClients = [],
        oauthGrants = [],
        pairCodes = [],
        sessions = [],
    } = adminQuery.data ?? {};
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
                const generated =
                    mode === "token" && (rotate || !oauthApprovalTokenConfigured)
                        ? generateOAuth2ApprovalToken()
                        : undefined;
                const ok = await ctx.store.updateConfig({
                    mcp: {
                        oauth2:
                            mode === "tui"
                                ? { approval: "tui" }
                                : { approval: "token", token: generated ?? MASKED_CONFIG_TOKEN },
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

    const fmtExpCell = (value: unknown) => {
        const ts = typeof value === "string" ? formatLocalTime(value) : undefined;
        return (
            <td className="explorer-muted" title={ts?.full}>
                {ts ? ts.short : "—"}
            </td>
        );
    };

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

            <ActionBanners
                error={
                    action.error ??
                    statusQuery.error ??
                    approvalsQuery.error ??
                    (adminErrors.length > 0 ? adminErrors.join(" · ") : undefined)
                }
                notice={action.notice}
            />

            <ExplorerSection
                actions={
                    <ActionBtn
                        label="MCP Config →"
                        onClick={() => ctx.navigate("/config/mcp")}
                        variant="link"
                    />
                }
                title="MCP OAuth2 Approval Mode"
            >
                <p className="explorer-muted">
                    Choose whether MCP OAuth2 authorization requests are approved interactively
                    (TUI/Web) or with a static approval token.
                </p>
                <div className="explorer-inline-form">
                    {(
                        [
                            ["tui", "Interactive (TUI / Web)"],
                            ["token", "Approval Token"],
                        ] as const
                    ).map(([mode, label]) => (
                        <button
                            className={`explorer-toggle-chip${oauthApprovalMode === mode ? " active" : ""}`}
                            disabled={
                                action.busyKey !== undefined ||
                                ctx.disabled ||
                                oauthApprovalMode === mode
                            }
                            key={mode}
                            onClick={() => void updateOAuthApprovalMode(mode)}
                            type="button"
                        >
                            {label}
                        </button>
                    ))}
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
                    <Banner className="explorer-banner-row" tone="warn">
                        <span>
                            New approval token (shown once):{" "}
                            <code className="explorer-mono">{generatedApprovalToken}</code>
                        </span>
                        <CopyButton
                            copiedLabel="Copied"
                            label="Copy token"
                            value={generatedApprovalToken}
                        />
                    </Banner>
                ) : null}
            </ExplorerSection>

            <ExplorerSection
                actions={
                    <ActionBtn
                        busy={approvalsQuery.loading}
                        busyLabel="Refreshing…"
                        disabled={approvalsQuery.loading || adminQuery.loading}
                        label="Refresh"
                        onClick={() => {
                            void statusQuery.reload();
                            void approvalsQuery.reload();
                            void adminQuery.reload();
                        }}
                        variant="link"
                    />
                }
                title={`MCP OAuth Approvals (${pendingApprovals.length} pending)`}
            >
                {!approvalsAvailable ? (
                    <p className="explorer-empty-hint">
                        MCP OAuth approval flow is not enabled on this controller. Configure OAuth
                        in{" "}
                        <ActionBtn
                            label="/config/mcp"
                            onClick={() => ctx.navigate("/config/mcp")}
                            variant="link"
                        />{" "}
                        when exposing remote HTTPS clients.
                    </p>
                ) : (
                    <DataTable
                        columns={[
                            "Client / Kind",
                            "Resources & Scopes",
                            "Redirect URIs",
                            "Status / Expires",
                            "Actions",
                        ]}
                        empty="No pending or recent OAuth approvals."
                        items={approvals}
                        keyOf={(item, idx) => str(item.approvalId ?? item.id, String(idx))}
                        renderRow={(item, idx) => {
                            const id = str(item.approvalId ?? item.id, String(idx));
                            const st = str(item.status, "pending");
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
                            const exp =
                                typeof item.expiresAt === "string"
                                    ? formatLocalTime(item.expiresAt)
                                    : undefined;
                            return (
                                <>
                                    <td>
                                        <CellStack
                                            mono
                                            primary={str(item.clientName ?? item.clientId, id)}
                                            secondary={
                                                <span className="explorer-mono">
                                                    {typeof item.kind === "string"
                                                        ? `${item.kind} · ${id}`
                                                        : id}
                                                </span>
                                            }
                                        />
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
                                        <CellStack
                                            primary={<StatusTag status={st} />}
                                            secondary={
                                                exp ? (
                                                    <span title={exp.full}>exp {exp.short}</span>
                                                ) : undefined
                                            }
                                        />
                                    </td>
                                    <td>
                                        {st === "pending" ? (
                                            <div className="explorer-inline-form">
                                                <ActionBtn
                                                    active
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
                                                    }
                                                    label="Approve"
                                                    onClick={() => void decide(id, "approve")}
                                                />
                                                <InlineConfirmButton
                                                    busyLabel="Denying…"
                                                    confirmLabel="Confirm Deny"
                                                    disabled={
                                                        action.busyKey !== undefined || ctx.disabled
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
                                </>
                            );
                        }}
                    />
                )}
            </ExplorerSection>

            <ExplorerSection title={`Web Sessions (${sessions.length})`}>
                <DataTable
                    columns={["Session ID", "Expires", "Action"]}
                    empty="No active web sessions."
                    items={sessions}
                    keyOf={(s, idx) => str(s.id, String(idx))}
                    renderRow={(s, idx) => {
                        const id = str(s.id, String(idx));
                        const isCurrent = s.current === true || s.isCurrent === true;
                        return (
                            <>
                                <td className="explorer-mono">
                                    {id}
                                    {isCurrent ? (
                                        <>
                                            {" "}
                                            <span className="explorer-tag allow">current</span>
                                        </>
                                    ) : null}
                                </td>
                                {fmtExpCell(s.expiresAt)}
                                <td>
                                    <ConfirmAction
                                        action={action}
                                        actionKey={`session:${id}`}
                                        armedContent={
                                            <span className="explorer-muted">
                                                {isCurrent
                                                    ? "Revoking your active session will sign you out immediately."
                                                    : "Revoking this session will immediately sign out its client."}
                                            </span>
                                        }
                                        busyLabel="Revoking…"
                                        disabled={ctx.disabled}
                                        label="Revoke"
                                        notice={`Revoked web session ${id}.`}
                                        task={async () => {
                                            await ctx.invoke(ctx.node.path, "revokeSession", {
                                                id,
                                            });
                                            await adminQuery.reload();
                                        }}
                                    />
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>

            <ExplorerSection title={`Mobile Pair Codes (${pairCodes.length})`}>
                <DataTable
                    columns={["Code ID", "Expires", "Action"]}
                    empty="No active mobile pair codes."
                    items={pairCodes}
                    keyOf={(p, idx) => str(p.id, String(idx))}
                    renderRow={(p, idx) => {
                        const id = str(p.id, String(idx));
                        return (
                            <>
                                <td className="explorer-mono">{id}</td>
                                {fmtExpCell(p.expiresAt)}
                                <td>
                                    <ConfirmAction
                                        action={action}
                                        actionKey={`pair:${id}`}
                                        busyLabel="Revoking…"
                                        disabled={ctx.disabled}
                                        label="Revoke"
                                        notice={`Revoked pair code ${id}.`}
                                        task={async () => {
                                            await ctx.invoke(ctx.node.path, "revokePairCode", {
                                                id,
                                            });
                                            await adminQuery.reload();
                                        }}
                                    />
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>

            <ExplorerSection
                title={`OAuth Clients (${oauthClients.length}) & Grants (${oauthGrants.length})`}
            >
                {oauthClients.length > 0 ? (
                    <DataTable
                        columns={["Client", "Redirect URIs"]}
                        items={oauthClients}
                        keyOf={(c, idx) => str(c.clientId, String(idx))}
                        renderRow={(c, idx) => {
                            const cid = str(c.clientId, String(idx));
                            return (
                                <>
                                    <td>
                                        <CellStack
                                            mono
                                            primary={str(c.clientName ?? c.clientId, cid)}
                                            secondary={<span className="explorer-mono">{cid}</span>}
                                        />
                                    </td>
                                    <td className="explorer-mono explorer-muted">
                                        {Array.isArray(c.redirectUris)
                                            ? c.redirectUris.map(String).join(", ")
                                            : "—"}
                                    </td>
                                </>
                            );
                        }}
                    />
                ) : null}
                <DataTable
                    columns={["Grant / Client", "Scope / Resources", "Action"]}
                    empty="No active OAuth grants."
                    items={oauthGrants}
                    keyOf={(g, idx) => str(g.grantId ?? g.id, String(idx))}
                    renderRow={(g, idx) => {
                        const gid = str(g.grantId ?? g.id, String(idx));
                        const resources = Array.isArray(g.resources)
                            ? g.resources.map(String).join(", ")
                            : "";
                        return (
                            <>
                                <td>
                                    <CellStack
                                        mono
                                        primary={gid}
                                        secondary={
                                            <span className="explorer-mono">{str(g.clientId)}</span>
                                        }
                                    />
                                </td>
                                <td className="explorer-mono explorer-muted">
                                    {[str(g.scope, ""), resources].filter(Boolean).join(" · ") ||
                                        "—"}
                                </td>
                                <td>
                                    <ConfirmAction
                                        action={action}
                                        actionKey={`grant:${gid}`}
                                        busyLabel="Revoking…"
                                        disabled={ctx.disabled}
                                        label="Revoke"
                                        notice={`Revoked OAuth grant ${gid}.`}
                                        task={async () => {
                                            await ctx.invoke(ctx.node.path, "revokeOAuthGrant", {
                                                grantId: gid,
                                            });
                                            await adminQuery.reload();
                                        }}
                                    />
                                </td>
                            </>
                        );
                    }}
                />
            </ExplorerSection>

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
                        <ActionBtn
                            label="Open Revocation Leases →"
                            onClick={() => ctx.navigate("/debug/leases")}
                            variant="link"
                        />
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
    const [newSecret, setNewSecret] = useState({
        key: "",
        scope: "control",
        ttlSec: "",
        value: "",
        visibility: "model-hidden",
    });
    const [selectedCtxId, setSelectedCtxId] = useState("");
    const action = useAsyncAction();

    const secretsQuery = useRpcQuery(async () => {
        const res = await ctx.invoke(ctx.node.path, "persistentList", {});
        const raw =
            Input.isRecord(res) && Array.isArray(res.secrets)
                ? res.secrets
                : Input.isRecord(res) && Array.isArray(res.entries)
                  ? res.entries
                  : res;
        return asRecords(raw);
    }, [ctx.node.path, ctx.activeSpace.id]);

    const slotsQuery = useRpcQuery(async () => {
        try {
            return extractRecords(await ctx.invoke(ctx.node.path, "slots", {}), "slots");
        } catch {
            return [] as Record<string, JsonValue>[];
        }
    }, [ctx.node.path, ctx.activeSpace.id]);

    const ctxSecretsQuery = useRpcQuery(
        async () =>
            selectedCtxId
                ? extractRecords(
                      await ctx.invoke(ctx.node.path, "list", { ctxId: selectedCtxId }),
                      "secrets",
                  )
                : ([] as Record<string, JsonValue>[]),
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
        return !q || `${str(item.key, "")} ${itemScope}`.toLowerCase().includes(q);
    });

    const openPrefilledForm = (scope: string, key: string, visibility: string) => {
        setNewSecret({ key, scope, ttlSec: "", value: "", visibility });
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
                    <CompactInput
                        ariaLabel="Filter secrets"
                        onChange={(v) => {
                            setSecretQuery(v);
                            setSecretPage(0);
                        }}
                        placeholder="Search key or scope…"
                        type="search"
                        value={secretQuery}
                    />
                    <ActionBtn
                        busy={secretsQuery.loading}
                        busyLabel="Loading…"
                        label="Refresh"
                        onClick={() => void reloadAll()}
                        variant="tonal"
                    />
                </div>
                <ActionBtn
                    disabled={ctx.disabled}
                    label={adding ? "Cancel" : "+ Add Secret"}
                    onClick={() => setAdding((v) => !v)}
                    variant="exec"
                />
            </div>

            <ActionBanners error={action.error ?? secretsQuery.error} notice={action.notice} />

            {adding ? (
                <div className="explorer-card-panel">
                    <div className="explorer-inline-form">
                        <CompactInput
                            ariaLabel="Secret scope"
                            list="explorer-secret-scopes"
                            onChange={(scope) => setNewSecret((s) => ({ ...s, scope }))}
                            placeholder="Scope (e.g. control, extension:web)"
                            value={newSecret.scope}
                        />
                        <datalist id="explorer-secret-scopes">
                            {knownScopes.map((sc) => (
                                <option key={sc} value={sc} />
                            ))}
                        </datalist>
                        <CompactInput
                            ariaLabel="Secret key"
                            onChange={(key) => setNewSecret((s) => ({ ...s, key }))}
                            placeholder="KEY_NAME"
                            value={newSecret.key}
                        />
                        <CompactInput
                            ariaLabel="Secret value"
                            onChange={(value) => setNewSecret((s) => ({ ...s, value }))}
                            placeholder="Secret value (write-only)"
                            type="password"
                            value={newSecret.value}
                        />
                        <select
                            aria-label="Secret visibility"
                            className="explorer-compact-input"
                            onChange={(e) =>
                                setNewSecret((s) => ({ ...s, visibility: e.target.value }))
                            }
                            value={newSecret.visibility}
                        >
                            <option value="model-hidden">model-hidden</option>
                            <option value="model-blind">model-blind</option>
                            <option value="user-only">user-only</option>
                        </select>
                        <CompactInput
                            ariaLabel="Secret TTL seconds"
                            onChange={(ttlSec) => setNewSecret((s) => ({ ...s, ttlSec }))}
                            placeholder="TTL sec (optional)"
                            style={{ maxWidth: "120px" }}
                            type="number"
                            value={newSecret.ttlSec}
                        />
                        <ActionBtn
                            busy={action.busyKey === "save"}
                            busyLabel="Saving…"
                            disabled={
                                busy ||
                                !newSecret.scope.trim() ||
                                !newSecret.key.trim() ||
                                !newSecret.value
                            }
                            label="Save"
                            onClick={() =>
                                void action.run(
                                    "save",
                                    async () => {
                                        const ttl = Number(newSecret.ttlSec);
                                        await ctx.invoke(ctx.node.path, "persistentSet", {
                                            bytesBase64: encodeUtf8Base64(newSecret.value),
                                            key: newSecret.key.trim(),
                                            scope: newSecret.scope.trim(),
                                            visibility: newSecret.visibility,
                                            ...(newSecret.ttlSec.trim() &&
                                            Number.isFinite(ttl) &&
                                            ttl > 0
                                                ? { ttlSec: Math.floor(ttl) }
                                                : {}),
                                        });
                                        setNewSecret((s) => ({
                                            ...s,
                                            key: "",
                                            ttlSec: "",
                                            value: "",
                                        }));
                                        setAdding(false);
                                        await reloadAll();
                                    },
                                    `Saved secret ${newSecret.key.trim()}.`,
                                )
                            }
                            variant="exec"
                        />
                    </div>
                </div>
            ) : null}

            <ExplorerSection flat title={`Stored Secrets (${filteredEntries.length})`}>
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
                            <DataTable
                                columns={[
                                    "Key",
                                    "Scope",
                                    "Visibility",
                                    "Source / Expires",
                                    "Size",
                                    "Action",
                                ]}
                                items={rows}
                                keyOf={(item) =>
                                    `${str(item.scope, "control")}:${str(item.key, "")}`
                                }
                                renderRow={(item) => {
                                    const key = str(item.key, "");
                                    const itemScope = str(item.scope, "control");
                                    const itemVis = str(item.visibility, "model-hidden");
                                    const rowId = `${itemScope}:${key}`;
                                    const expVal =
                                        typeof item.expiresAt === "string"
                                            ? item.expiresAt
                                            : item.expiresAtMs;
                                    return (
                                        <>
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
                                                {typeof expVal === "string" ||
                                                typeof expVal === "number"
                                                    ? ` · exp ${formatLocalTime(expVal).short}`
                                                    : ""}
                                            </td>
                                            <td className="explorer-muted">
                                                {typeof item.bytes === "number"
                                                    ? `${item.bytes} B`
                                                    : "—"}
                                            </td>
                                            <td>
                                                <div className="explorer-inline-form">
                                                    <ActionBtn
                                                        disabled={busy || ctx.disabled}
                                                        label="Rotate"
                                                        onClick={() =>
                                                            openPrefilledForm(
                                                                itemScope,
                                                                key,
                                                                itemVis,
                                                            )
                                                        }
                                                    />
                                                    <ConfirmAction
                                                        action={action}
                                                        actionKey={`del:${rowId}`}
                                                        busyLabel="Deleting…"
                                                        disabled={ctx.disabled}
                                                        label="Delete"
                                                        notice={`Deleted secret ${key}.`}
                                                        task={async () => {
                                                            await ctx.invoke(
                                                                ctx.node.path,
                                                                "persistentDelete",
                                                                { key, scope: itemScope },
                                                            );
                                                            await reloadAll();
                                                        }}
                                                    />
                                                </div>
                                            </td>
                                        </>
                                    );
                                }}
                            />
                        )}
                    />
                )}
            </ExplorerSection>

            {slots.length > 0 ? (
                <ExplorerSection
                    flat
                    title={`Extension Secret Slots (${configuredSlots} / ${slots.length} configured)`}
                >
                    <DataTable
                        columns={["Extension / Key", "Purpose", "Status", "Action"]}
                        items={slots}
                        keyOf={(slot) =>
                            `${str(slot.scope, `extension:${str(slot.extensionId, "")}`)}:${str(slot.key, "")}`
                        }
                        renderRow={(slot) => {
                            const key = str(slot.key, "");
                            const scope = str(slot.scope, `extension:${str(slot.extensionId, "")}`);
                            const vis = str(slot.visibility, "model-hidden");
                            const configured = slot.configured === true;
                            return (
                                <>
                                    <td>
                                        <CellStack
                                            mono
                                            primary={key}
                                            secondary={
                                                <span className="explorer-mono">{scope}</span>
                                            }
                                        />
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
                                        <ActionBtn
                                            disabled={ctx.disabled}
                                            label={configured ? "Update" : "Configure"}
                                            onClick={() => openPrefilledForm(scope, key, vis)}
                                        />
                                    </td>
                                </>
                            );
                        }}
                    />
                </ExplorerSection>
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
                    <ContextSecretsEditor
                        action={action}
                        ctxId={selectedCtxId}
                        disabled={ctx.disabled}
                        emptyMessage={`No ephemeral secrets stored for ${selectedCtxId}.`}
                        invoke={ctx.invoke}
                        onReload={() => ctxSecretsQuery.reload()}
                        path={ctx.node.path}
                        secrets={ctxSecrets}
                        submitLabel="+ Set Context Secret"
                    />
                ) : (
                    <p className="explorer-empty-hint">
                        Select an active context above to inspect or set ephemeral context secrets.
                    </p>
                )}
            </section>
        </div>
    );
}

const EMPTY_SHARE_FORM = { inst: "", maxDl: "", path: "", ttl: "", ws: "" };
const EMPTY_TRANSFER_FORM = {
    dstInst: "",
    dstPath: "",
    dstWs: "",
    srcInst: "",
    srcPath: "",
    srcWs: "",
};
const CANCELLABLE_TRANSFER_STATES = new Set([
    "queued",
    "preparing",
    "transferring",
    "verifying",
    "committing",
]);

function ArtifactsOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const artifact = useDomainSnapshot(domains.artifact);
    const { instances } = useDomainSnapshot(domains.instances);
    const shareActions = useArtifactActions(ctx);
    const [sharePage, setSharePage] = useState(0);
    const [transferPage, setTransferPage] = useState(0);
    const [activeForm, setActiveForm] = useState<"none" | "share" | "transfer">("none");
    const [shareForm, setShareForm] = useState(EMPTY_SHARE_FORM);
    const [trForm, setTrForm] = useState(EMPTY_TRANSFER_FORM);

    const activeShares = artifact.shares.filter((s) => s.state === "active").length;
    const busy = shareActions.busyKey !== undefined || ctx.disabled;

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
                    <ActionBtn
                        active={activeForm === "share"}
                        disabled={ctx.disabled}
                        label={activeForm === "share" ? "Close Share" : "+ Create Share"}
                        onClick={() => setActiveForm((v) => (v === "share" ? "none" : "share"))}
                    />
                    <ActionBtn
                        active={activeForm === "transfer"}
                        disabled={ctx.disabled}
                        label={activeForm === "transfer" ? "Close Transfer" : "+ Start Transfer"}
                        onClick={() =>
                            setActiveForm((v) => (v === "transfer" ? "none" : "transfer"))
                        }
                    />
                    <ActionBtn label="Refresh" onClick={() => void domains.artifact.refresh()} />
                </div>
            </div>
            {activeForm === "share" ? (
                <ExplorerSection title="Create Artifact Share">
                    <div className="explorer-inline-form">
                        {(
                            [
                                ["inst", "Share instance", "Instance", "text", true, undefined],
                                [
                                    "ws",
                                    "Share workspace",
                                    "Workspace path",
                                    "text",
                                    false,
                                    undefined,
                                ],
                                ["path", "Share file path", "File path", "text", false, undefined],
                                ["ttl", "Expires in seconds", "TTL sec", "number", false, "90px"],
                                ["maxDl", "Max downloads", "Max DL", "number", false, "90px"],
                            ] as const
                        ).map(([field, ariaLabel, placeholder, type, useList, width]) => (
                            <CompactInput
                                ariaLabel={ariaLabel}
                                key={field}
                                list={useList ? "explorer-artifact-instances" : undefined}
                                onChange={(v) => setShareForm((f) => ({ ...f, [field]: v }))}
                                placeholder={placeholder}
                                style={width ? { maxWidth: width } : undefined}
                                type={type}
                                value={shareForm[field]}
                            />
                        ))}
                        <ActionBtn
                            className="sm"
                            disabled={
                                !shareForm.inst.trim() ||
                                !shareForm.ws.trim() ||
                                !shareForm.path.trim() ||
                                busy
                            }
                            label="Create Share"
                            onClick={() =>
                                void shareActions.run(
                                    "create-share",
                                    async () => {
                                        const ttl = Number(shareForm.ttl);
                                        const maxDl = Number(shareForm.maxDl);
                                        await ctx.invoke(ARTIFACT_PATH, "share", {
                                            instance: shareForm.inst.trim(),
                                            path: shareForm.path.trim(),
                                            workspace: shareForm.ws.trim(),
                                            ...(shareForm.ttl.trim() &&
                                            Number.isFinite(ttl) &&
                                            ttl > 0
                                                ? { expiresInSeconds: Math.floor(ttl) }
                                                : {}),
                                            ...(shareForm.maxDl.trim() &&
                                            Number.isFinite(maxDl) &&
                                            maxDl > 0
                                                ? { maxDownloads: Math.floor(maxDl) }
                                                : {}),
                                        });
                                        setShareForm((f) => ({ ...f, path: "" }));
                                        setActiveForm("none");
                                        void domains.artifact.refresh().catch(() => undefined);
                                        await ctx.refresh();
                                    },
                                    "Artifact share created.",
                                )
                            }
                            variant="exec"
                        />
                    </div>
                </ExplorerSection>
            ) : null}
            {activeForm === "transfer" ? (
                <ExplorerSection title="Start Artifact Transfer">
                    <div className="explorer-inline-form">
                        {(
                            [
                                ["srcInst", "Source instance", true],
                                ["srcWs", "Source workspace", false],
                                ["srcPath", "Source path", false],
                                ["dstInst", "Target instance", true],
                                ["dstWs", "Target workspace", false],
                                ["dstPath", "Target path", false],
                            ] as const
                        ).map(([field, label, useList]) => (
                            <CompactInput
                                ariaLabel={label}
                                key={field}
                                list={useList ? "explorer-artifact-instances" : undefined}
                                onChange={(v) => setTrForm((f) => ({ ...f, [field]: v }))}
                                placeholder={label}
                                value={trForm[field]}
                            />
                        ))}
                        <ActionBtn
                            className="sm"
                            disabled={Object.values(trForm).some((v) => !v.trim()) || busy}
                            label="Start Transfer"
                            onClick={() =>
                                void shareActions.run(
                                    "start-transfer",
                                    async () => {
                                        await ctx.invoke(ARTIFACT_PATH, "transfer", {
                                            instance: trForm.srcInst.trim(),
                                            sourcePath: trForm.srcPath.trim(),
                                            sourceWorkspace: trForm.srcWs.trim(),
                                            targetInstance: trForm.dstInst.trim(),
                                            targetPath: trForm.dstPath.trim(),
                                            targetWorkspace: trForm.dstWs.trim(),
                                        });
                                        setTrForm((f) => ({ ...f, dstPath: "", srcPath: "" }));
                                        setActiveForm("none");
                                        void domains.artifact.refresh().catch(() => undefined);
                                        await ctx.refresh();
                                    },
                                    "Artifact transfer started.",
                                )
                            }
                            variant="exec"
                        />
                    </div>
                </ExplorerSection>
            ) : null}
            <datalist id="explorer-artifact-instances">
                {instances.map((i) => (
                    <option key={i.name} value={i.name} />
                ))}
            </datalist>
            <ActionBanners error={shareActions.error} notice={shareActions.notice} />
            <ExplorerSection flat title={`Shares (${artifact.shares.length})`}>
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
                            <DataTable
                                columns={["Artifact", "Instance", "Expires", "State", "Actions"]}
                                items={rows}
                                keyOf={(share) => share.shareId}
                                renderRow={(share) => {
                                    const isActive = share.state === "active";
                                    const downloads =
                                        share.maxDownloads !== undefined
                                            ? `${share.downloadCount ?? 0}/${share.maxDownloads}`
                                            : `${share.downloadCount ?? 0}`;
                                    const exp = formatLocalTime(share.expiresAtMs);
                                    return (
                                        <>
                                            <td>
                                                <CellStack
                                                    mono
                                                    primary={share.downloadName || share.shareId}
                                                    secondary={`downloads: ${downloads}`}
                                                />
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
                                                        <>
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
                                                            <InlineConfirmButton
                                                                busyLabel="Revoking…"
                                                                confirmLabel="Confirm Revoke"
                                                                disabled={busy}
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
                                                        </>
                                                    ) : (
                                                        <span className="explorer-muted">—</span>
                                                    )}
                                                </div>
                                            </td>
                                        </>
                                    );
                                }}
                            />
                        )}
                    />
                )}
            </ExplorerSection>
            <ExplorerSection flat title={`Transfers (${artifact.transfers.length})`}>
                {artifact.transfers.length === 0 ? (
                    <p className="explorer-empty-hint">No active or recent transfers.</p>
                ) : (
                    <PaginatedTable
                        items={artifact.transfers}
                        onPageChange={setTransferPage}
                        page={transferPage}
                        pageSize={10}
                        renderTable={(rows) => (
                            <DataTable
                                columns={["Transfer", "Route", "State", "Action"]}
                                items={rows}
                                keyOf={(tr) => tr.transferId}
                                renderRow={(tr) => (
                                    <>
                                        <td>
                                            <CellStack
                                                mono
                                                primary={tr.transferId}
                                                secondary={
                                                    tr.target.path ? (
                                                        <span className="explorer-mono">
                                                            {tr.target.path}
                                                        </span>
                                                    ) : undefined
                                                }
                                            />
                                        </td>
                                        <td className="explorer-muted">
                                            {tr.source.instance} → {tr.target.instance}
                                        </td>
                                        <td>
                                            <StatusTag status={tr.status} />
                                        </td>
                                        <td>
                                            {CANCELLABLE_TRANSFER_STATES.has(tr.status) ? (
                                                <InlineConfirmButton
                                                    busyLabel="Cancelling…"
                                                    confirmLabel="Confirm Cancel"
                                                    disabled={busy}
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
                                    </>
                                )}
                            />
                        )}
                    />
                )}
            </ExplorerSection>
        </div>
    );
}

function GenericOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const visibleChildren = ctx.node.children.filter((c) => !isSubsidiaryNode(c));
    return (
        <div className="explorer-overview-stack">
            <ActionBanners error={ctx.stateError} />
            {ctx.stateSnapshot !== undefined && Input.isRecord(ctx.stateSnapshot) ? (
                <DataTable
                    columns={["Field", "Value"]}
                    items={Object.entries(ctx.stateSnapshot)}
                    keyOf={([key]) => key}
                    renderRow={([key, value]) => (
                        <>
                            <td className="explorer-mono">{key}</td>
                            <td>
                                <StructuredJson value={value} />
                            </td>
                        </>
                    )}
                />
            ) : null}
            {visibleChildren.length > 0 ? (
                <ExplorerSection flat title={`Children (${visibleChildren.length})`}>
                    <DataTable
                        columns={["Name", "Definition", "Status"]}
                        items={visibleChildren}
                        keyOf={(child) => child.path}
                        renderRow={(child) => (
                            <>
                                <td>
                                    <ActionBtn
                                        label={child.name}
                                        onClick={() => ctx.navigate(child.path)}
                                        variant="link"
                                    />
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
                            </>
                        )}
                    />
                </ExplorerSection>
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

const EXACT_PATH_RENDERERS: Readonly<Record<string, ExplorerNodeRenderer>> = {
    "/config": (ctx) => <ConfigRootView ctx={ctx} />,
    "/contexts": (ctx) => <ContextsListView ctx={ctx} />,
    "/control/overview": (ctx) => <ControlOverviewView ctx={ctx} />,
    "/control/server": (ctx) => <ControlServerView ctx={ctx} />,
    "/control/skills": (ctx) => <SkillHubView ctx={ctx} />,
    "/control/toolcalls": (ctx) => <ToolCallHubView ctx={ctx} />,
    "/debug/leases": (ctx) => <DebugLeasesView ctx={ctx} />,
    "/debug/patches": (ctx) => <DebugPatchesView ctx={ctx} />,
    "/debug/runtime": (ctx) => <DebugRuntimeView ctx={ctx} />,
    "/extensions": (ctx) => <ExtensionsListView ctx={ctx} />,
    "/instances": (ctx) => <InstancesListView ctx={ctx} />,
    "/instances/workspace-envs": (ctx) => <WorkspaceEnvsView ctx={ctx} />,
    "/network/direct": (ctx) => <NetworkDirectView ctx={ctx} />,
    "/network/peers": (ctx) => <NetworkPeersView ctx={ctx} />,
    "/network/reverse": (ctx) => <NetworkReverseView ctx={ctx} />,
};

const instFrom = (ctx: ExplorerNodeContext) => ctx.node.path.split("/")[2] ?? "";

const RENDERER_REGISTRY: readonly RegisteredRenderer[] = [
    {
        match: (n) => n.header?.kind === "stream",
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
        match: (n) => n.header?.definitionId === "instance.logs",
        render: (ctx) => <InstanceLogsView ctx={ctx} />,
    },
    {
        match: (n) => n.path in EXACT_PATH_RENDERERS,
        render: (ctx) => EXACT_PATH_RENDERERS[ctx.node.path]!(ctx),
    },
    {
        match: (n) => /^\/instances\/[^/]+\/toolcalls$/u.test(n.path),
        render: (ctx) => <ToolCallHubView ctx={ctx} instance={instFrom(ctx)} />,
    },
    {
        match: (n) => /^\/instances\/[^/]+\/approvals$/u.test(n.path),
        render: (ctx) => <InstanceApprovalsView ctx={ctx} instance={instFrom(ctx)} />,
    },
    {
        match: (n) => /^\/instances\/[^/]+\/tasks$/u.test(n.path),
        render: (ctx) => <InstanceTasksView ctx={ctx} instance={instFrom(ctx)} />,
    },
    {
        match: (n) => /^\/instances\/[^/]+\/terminals$/u.test(n.path),
        render: (ctx) => <InstanceTerminalsView ctx={ctx} instance={instFrom(ctx)} />,
    },
    {
        match: (n) => /^\/instances\/[^/]+$/u.test(n.path),
        render: (ctx) => <InstanceOverviewView ctx={ctx} />,
    },
    {
        match: (n) => n.path === "/control/auth" || n.header?.definitionId === "control.auth",
        render: (ctx) => <AccessOverviewView ctx={ctx} />,
    },
    {
        match: (n) => n.path === "/control/secret" || n.header?.definitionId === "control.secret",
        render: (ctx) => <SecretOverviewView ctx={ctx} />,
    },
    {
        match: (n) =>
            n.path === "/extensions/access" ||
            n.header?.definitionId === "control.extensions.access" ||
            n.header?.definitionId === "access",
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
        match: (n) =>
            n.path === ARTIFACT_PATH || n.header?.definitionId === "control.extensions.artifact",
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
        match: (n) => /^\/extensions\/[^/]+$/u.test(n.path),
        render: (ctx) => <ExtensionDetailView ctx={ctx} />,
    },
    {
        match: (n) => /^\/contexts\/[^/]+$/u.test(n.path),
        render: (ctx) => <ContextDetailView ctx={ctx} />,
    },
    {
        match: (n) =>
            n.path.startsWith("/config/") ||
            (n.header?.definitionId.startsWith("config.") ?? false),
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
