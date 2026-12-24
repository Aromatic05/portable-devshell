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
import { AccessPanel } from "../shell/AccessPanel.js";
import * as P from "../shell/Primitives.js";
import {
    ActionBtn,
    CellStack,
    CopyButton,
    DataTable,
    Empty,
    ExplorerSection,
    Muted,
    NavLink,
    Row,
    Stack,
    StatusTag,
    str,
    Tag,
} from "../shell/Primitives.js";
import { StreamPanel, type ExplorerStreamBinding } from "../shell/StreamPanel.js";
import { ConfigEditorView, ConfigRootView } from "./ConfigEditor.js";
import * as H from "./HubRenderers.js";
import * as PR from "./PartitionRenderers.js";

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
    readonly stream: ExplorerStreamBinding;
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
    const rpc = P.useRpcActions(ctx);
    const refreshArtifacts = () => void domains.artifact.refresh().catch(() => undefined);
    const art = rpc.on(ARTIFACT_PATH, { refresh: true, reload: refreshArtifacts });
    return {
        ...rpc,
        art,
        resolveShareUrl: async (shareId: string): Promise<string> => {
            const url = P.optStr(
                P.asRecord(await ctx.invoke(ARTIFACT_PATH, "shareUrl", { shareId }))?.url,
            );
            if (url) return url;
            throw new Error(`Download URL for share ${shareId} is unavailable.`);
        },
    };
}

function resolveInstanceMcp(
    instName: string,
    mcpGlobal?: Record<string, JsonValue>,
    mcpInstance?: Record<string, JsonValue>,
) {
    const enabled = mcpGlobal?.enabled !== false && mcpInstance?.enabled !== false;
    const mcpPath = P.optStr(mcpInstance?.path) ?? `/${instName}/mcp`;
    const rawHost = P.nonEmptyStr(mcpGlobal?.listenHost) ?? "127.0.0.1";
    const host =
        rawHost === "0.0.0.0" || rawHost === "::" || rawHost === "[::]"
            ? "127.0.0.1"
            : rawHost.includes(":") && !rawHost.startsWith("[")
              ? `[${rawHost}]`
              : rawHost;
    const publicBase = (P.optStr(mcpGlobal?.publicBaseUrl) ?? "").replace(/\/$/u, "");
    return {
        authMode: P.optStr(mcpInstance?.auth) ?? "none",
        localUrl:
            enabled && mcpGlobal
                ? `http://${host}:${P.optNum(mcpGlobal.listenPort) ?? 0}${mcpPath}`
                : undefined,
        publicUrl: enabled && publicBase ? `${publicBase}${mcpPath}` : undefined,
    };
}

function InstanceOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const overview = useDomainSnapshot(domains.overview).overview;
    const { instances } = useDomainSnapshot(domains.instances);
    const artifactState = useDomainSnapshot(domains.artifact);
    const configState = useDomainSnapshot(domains.config);
    const instActions = PR.useInstanceActions(ctx);
    const shareActions = useArtifactActions(ctx);
    const now = useNow(30_000);

    const instName = ctx.node.name;
    const overviewInst = overview?.instances.find((item) => item.name === instName);
    const listEntry = instances.find((item) => item.name === instName);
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
    const mcp = resolveInstanceMcp(
        instName,
        P.asRecord(configState.view?.mcp),
        P.asRecord(cfgRecord?.mcp),
    );
    const enabled =
        typeof cfgRecord?.enabled === "boolean"
            ? cfgRecord.enabled
            : typeof listEntry?.enabled === "boolean"
              ? listEntry.enabled
              : undefined;
    const isDisabled = enabled === false || ctx.node.header?.status === "disabled";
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
    const capabilityGroups = (
        [
            ["Execution & Files", execCaps],
            ["Tools & Integrations", toolCaps],
            ["Other", capabilities.filter((c) => !execCaps.includes(c) && !toolCaps.includes(c))],
        ] as readonly [string, ExplorerTreeNode[]][]
    ).filter(([, items]) => items.length > 0);
    const auditTimelineHref = webRouteHref({
        page: "audit",
        scope: { instance: instName, kind: "instance" },
        view: "timeline",
    });

    const renderShareRow = (share: (typeof shares)[number]) => {
        const isActive = share.state === "active";
        return (
            <div className="explorer-compact-row" key={share.shareId}>
                <span className="explorer-mono">{share.downloadName || share.shareId}</span>
                <Row>
                    {isActive && (
                        <CopyButton
                            copiedLabel="Copied link"
                            disabled={ctx.disabled}
                            label="Copy link"
                            onError={shareActions.setError}
                            resolveValue={() => shareActions.resolveShareUrl(share.shareId)}
                        />
                    )}
                    <ActionBtn
                        busy={shareActions.busyKey === `revoke:${share.shareId}`}
                        busyLabel="…"
                        danger
                        disabled={!isActive || ctx.disabled}
                        label="Revoke"
                        onClick={() =>
                            void shareActions.art.exec(
                                `revoke:${share.shareId}`,
                                "revoke",
                                { shareId: share.shareId },
                                { notice: "Share revoked." },
                            )
                        }
                        variant="link"
                    />
                </Row>
            </div>
        );
    };

    return (
        <Stack>
            <P.SummaryStrip
                items={[
                    [
                        "Config State",
                        <StatusTag
                            status={ctx.node.header?.status ?? (isDisabled ? "disabled" : "active")}
                        />,
                        { sub: enabled === false ? "maintenance only" : "enabled" },
                    ],
                    [
                        "Runtime State",
                        <StatusTag status={runtimeStatus} />,
                        {
                            sub: `${snapshot?.daemonState ?? "stopped"} · ${snapshot?.connectionState ?? "disconnected"}`,
                        },
                    ],
                    [
                        "Transport",
                        snapshot?.reverse ? (
                            <ReverseLinkBadge reverse={snapshot.reverse} />
                        ) : (
                            (listEntry?.provider ?? snapshot?.daemonState ?? "local")
                        ),
                    ],
                    [
                        "Worker",
                        worker ? `${worker.platform.os}/${worker.platform.arch}` : "—",
                        {
                            sub: worker
                                ? `v${worker.version}`
                                : overview?.controller.uptimeSeconds !== undefined
                                  ? `ctrl up ${Format.duration(overview.controller.uptimeSeconds)}`
                                  : "idle",
                        },
                    ],
                    pendingCount > 0
                        ? [
                              "Pending",
                              <a className="explorer-link-btn" href={auditTimelineHref}>
                                  {pendingCount}
                              </a>,
                              { sub: "approvals" },
                          ]
                        : ["Capabilities", capabilities.length, { sub: "mounted" }],
                ]}
            />
            {isDisabled && (
                <P.Banner tone="warn">
                    This instance is disabled in configuration; enable it before starting the
                    managed worker process.
                </P.Banner>
            )}
            <div className="explorer-action-bar">
                {!selfManaged ? (
                    <PR.InstanceActionControls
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
                <P.RefreshBtn
                    busy={instActions.busyKey === `${instName}:refresh`}
                    disabled={instActions.busy}
                    onClick={() => void instActions.refreshInstance(instName)}
                    variant="btn"
                />
                {enabled !== undefined && (
                    <span className="explorer-action-spacer">
                        <PR.InstanceConfigActions
                            actions={instActions}
                            disabled={ctx.disabled}
                            enabled={enabled}
                            name={instName}
                            onDeleted={() => ctx.navigate("/instances")}
                        />
                    </span>
                )}
            </div>
            <P.ActionBanners
                error={instActions.error ?? shareActions.error}
                notice={instActions.notice ?? shareActions.notice}
            />
            {alerts.length > 0 && (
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
            )}
            {snapshot?.reverse?.lastProbe && (
                <ExplorerSection flat title="Reverse Link & Direct Probes">
                    <ReverseDirectProbeDetails probe={snapshot.reverse.lastProbe} />
                </ExplorerSection>
            )}
            {(mcp.localUrl || mcp.publicUrl) && (
                <ExplorerSection
                    actions={
                        <NavLink label="Global MCP Config →" nav={ctx.navigate} to="/config/mcp" />
                    }
                    title="MCP Connection"
                >
                    <div className="explorer-compact-list">
                        {(
                            [
                                ["Local MCP: ", mcp.localUrl],
                                ["Public MCP: ", mcp.publicUrl],
                            ] as const
                        ).map(([lbl, url]) =>
                            url ? (
                                <div className="explorer-compact-row" key={lbl}>
                                    <span>
                                        <Muted>{lbl}</Muted>
                                        <code className="explorer-mono">{url}</code>
                                    </span>
                                    <CopyButton className="explorer-meta-copy" value={url} />
                                </div>
                            ) : null,
                        )}
                        <div className="explorer-compact-row">
                            <Muted>
                                Auth mode: <code className="explorer-mono">{mcp.authMode}</code>
                            </Muted>
                            <Muted>
                                Append <code>/stateless</code> for Gemini Web or{" "}
                                <code>/agy-session</code> for AGY
                            </Muted>
                        </div>
                    </div>
                </ExplorerSection>
            )}
            <ExplorerSection flat title="Mounted Capabilities">
                {capabilities.length === 0 ? (
                    <Empty>No capabilities mounted on this instance.</Empty>
                ) : (
                    <div className="explorer-cap-groups">
                        {capabilityGroups.map(([title, items]) => (
                            <div className="explorer-cap-group" key={title}>
                                <span className="explorer-cap-group-label">{title}</span>
                                <P.Pills>
                                    {items.map((cap) => (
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
                                </P.Pills>
                            </div>
                        ))}
                    </div>
                )}
            </ExplorerSection>
            <div className="explorer-dashboard-grid">
                <ExplorerSection
                    actions={
                        <a className="explorer-link-btn" href={auditTimelineHref}>
                            Audit →
                        </a>
                    }
                    bar
                    flat
                    title="Recent Tool Calls"
                >
                    {recentCalls.length === 0 ? (
                        <Empty>No recent calls for {instName}.</Empty>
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
                                        <Muted>
                                            {Format.relativeTime(
                                                call.completedAt ?? call.startedAt,
                                                now,
                                            )}
                                        </Muted>{" "}
                                        <span className="explorer-mono">{call.toolName}</span>
                                    </span>
                                    <Tag
                                        tone={
                                            call.status === "failed" || call.status === "denied"
                                                ? "deny"
                                                : "neutral"
                                        }
                                    >
                                        {call.status}
                                    </Tag>
                                </a>
                            ))}
                        </div>
                    )}
                </ExplorerSection>
                <ExplorerSection
                    actions={<NavLink label="All →" nav={ctx.navigate} to={ARTIFACT_PATH} />}
                    bar
                    flat
                    title="Instance Shares"
                >
                    {shares.length === 0 ? (
                        <Empty>No active artifact shares.</Empty>
                    ) : (
                        <div className="explorer-compact-list">{shares.map(renderShareRow)}</div>
                    )}
                </ExplorerSection>
            </div>
            {worker !== undefined && <WorkerDiagnostics worker={worker} />}
        </Stack>
    );
}

function AccessOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const rpc = P.useRpcActions(ctx);
    const [generatedToken, setGeneratedToken] = useState<string>();

    const statusQuery = P.useRpcQuery(
        async () => P.asRecord(await ctx.invoke(ctx.node.path, "status", {})),
        [ctx.node.path, ctx.activeSpace.id],
    );
    const approvalsQuery = P.useRpcQuery(async () => {
        try {
            return {
                available: true as const,
                items: P.extractRecords(
                    await ctx.invoke(ctx.node.path, "listApprovals", {}),
                    "approvals",
                ),
            };
        } catch (err) {
            if (/not available|disabled/iu.test(err instanceof Error ? err.message : String(err)))
                return { available: false as const, items: [] as Record<string, JsonValue>[] };
            throw err;
        }
    }, [ctx.node.path, ctx.activeSpace.id]);
    const adminQuery = P.useRpcQuery(async () => {
        const errors: string[] = [];
        const read = async (label: string, method: string) =>
            ctx
                .invoke(ctx.node.path, method, {})
                .then(P.asRecords)
                .catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (!/not available|disabled|unsupported|unknown method/iu.test(msg))
                        errors.push(`${label}: ${msg}`);
                    return [] as Record<string, JsonValue>[];
                });
        const [sessions, pairCodes, oauthClients, oauthGrants] = await Promise.all([
            read("Web sessions", "listSessions"),
            read("Pair codes", "listPairCodes"),
            read("OAuth clients", "listOAuthClients"),
            read("OAuth grants", "listOAuthGrants"),
        ]);
        return { errors, oauthClients, oauthGrants, pairCodes, sessions };
    }, [ctx.node.path, ctx.activeSpace.id]);
    const admin = rpc.on(ctx.node.path, { reload: adminQuery.reload });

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
    const webAuthMode = P.optStr(P.asRecord(config.view?.web)?.auth) ?? "—";
    const mcpRunning = status?.running === true || status?.appReady === true;
    const mcpAuthMode = P.optStr(status?.authMode);
    const availablePaths = useMemo(() => collectExplorerPaths(ctx.root), [ctx.root]);
    const mcpOAuth2 = P.asRecord(P.asRecord(config.view?.mcp)?.oauth2);
    const oauthMode: "token" | "tui" = mcpOAuth2?.approval === "token" ? "token" : "tui";
    const tokenConfigured = oauthMode === "token" && typeof mcpOAuth2?.token === "string";

    const updateOAuthMode = (mode: "token" | "tui", rotate = false) => {
        if (mode === oauthMode && !rotate) return Promise.resolve();
        return rpc.run(
            `oauth-approval:${mode}:${rotate ? "rotate" : "set"}`,
            async () => {
                const generated =
                    mode === "token" && (rotate || !tokenConfigured)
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
                if (!ok)
                    throw new Error(
                        ctx.store.state.error ??
                            "OAuth2 approval configuration could not be saved.",
                    );
                setGeneratedToken(generated);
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
        void rpc.exec(
            `${approvalId}:${decision}`,
            ctx.node.path,
            "decideApproval",
            { approvalId, decision },
            {
                notice: decision === "approve" ? "Approval granted." : "Approval denied.",
                reload: approvalsQuery.reload,
            },
        );

    const renderApprovalCells = (item: Record<string, JsonValue>, idx: number) => {
        const id = str(item.approvalId ?? item.id, String(idx));
        const st = str(item.status, "pending");
        const strArr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
        const resources = strArr(item.requestedResources);
        const scopes = strArr(item.requestedScopes);
        const redirects = strArr(item.redirectUris);
        const exp = P.maybeLocalTime(item.expiresAt);
        return [
            <CellStack
                mono
                primary={str(item.clientName ?? item.clientId, id)}
                secondary={typeof item.kind === "string" ? `${item.kind} · ${id}` : id}
                secondaryMono
            />,
            <div className="explorer-cell-stack">
                {resources.length > 0 && (
                    <span className="explorer-mono">{resources.join(", ")}</span>
                )}
                {scopes.length > 0 && (
                    <span className="explorer-muted explorer-mono">scopes: {scopes.join(" ")}</span>
                )}
                {resources.length === 0 && scopes.length === 0 && (
                    <Muted>{str(item.instance ?? item.scope)}</Muted>
                )}
            </div>,
            ["mono muted", redirects.length > 0 ? redirects.join(", ") : "—"] as const,
            <CellStack
                primary={<StatusTag status={st} />}
                secondary={exp ? <span title={exp.full}>exp {exp.short}</span> : undefined}
            />,
            <P.ApprovalActions
                action={rpc.action}
                busy={rpc.busy}
                denyKey={`${id}:deny`}
                onApprove={() => decide(id, "approve")}
                onDeny={() => decide(id, "deny")}
                pending={st === "pending"}
            />,
        ];
    };

    return (
        <Stack>
            <P.SummaryStrip
                items={[
                    ["Web Auth", <StatusTag status={webAuthMode} />],
                    [
                        "MCP Runtime",
                        <StatusTag
                            label={mcpRunning ? "running" : "inactive"}
                            status={mcpRunning ? "running" : "disabled"}
                        />,
                        {
                            sub:
                                P.optStr(status?.reason) ??
                                (mcpAuthMode !== undefined
                                    ? `auth: ${mcpAuthMode}${status?.oauthReady === true ? " · OAuth ready" : ""}`
                                    : undefined),
                        },
                    ],
                    ["Pending Approvals", approvalsAvailable ? pendingApprovals.length : "N/A"],
                    ["Web Sessions", sessions.length],
                    ["OAuth Grants", oauthGrants.length],
                ]}
            />
            <P.ActionBanners
                error={
                    rpc.error ??
                    statusQuery.error ??
                    approvalsQuery.error ??
                    (adminErrors.length > 0 ? adminErrors.join(" · ") : undefined)
                }
                notice={rpc.notice}
            />
            <ExplorerSection
                actions={<NavLink label="MCP Config →" nav={ctx.navigate} to="/config/mcp" />}
                title="MCP OAuth2 Approval Mode"
            >
                <p className="explorer-muted">
                    Choose whether MCP OAuth2 authorization requests are approved interactively
                    (TUI/Web) or with a static approval token.
                </p>
                <Row>
                    {(
                        [
                            ["tui", "Interactive (TUI / Web)"],
                            ["token", "Approval Token"],
                        ] as const
                    ).map(([mode, label]) => (
                        <P.ToggleChip
                            active={oauthMode === mode}
                            disabled={rpc.busy || oauthMode === mode}
                            key={mode}
                            onClick={() => void updateOAuthMode(mode)}
                        >
                            {label}
                        </P.ToggleChip>
                    ))}
                    {oauthMode === "token" && (
                        <P.InlineConfirmButton
                            busyLabel="Rotating…"
                            confirmLabel="Confirm Rotate"
                            disabled={rpc.busy}
                            isBusy={rpc.busyKey === "oauth-approval:token:rotate"}
                            label="Rotate Token"
                            onConfirm={() => void updateOAuthMode("token", true)}
                        />
                    )}
                </Row>
                {generatedToken && (
                    <P.Banner className="explorer-banner-row" tone="warn">
                        <span>
                            New approval token (shown once):{" "}
                            <code className="explorer-mono">{generatedToken}</code>
                        </span>
                        <CopyButton label="Copy token" value={generatedToken} />
                    </P.Banner>
                )}
            </ExplorerSection>
            <ExplorerSection
                actions={
                    <P.RefreshBtn
                        busy={approvalsQuery.loading}
                        disabled={approvalsQuery.loading || adminQuery.loading}
                        onClick={() => (
                            void statusQuery.reload(),
                            void approvalsQuery.reload(),
                            void adminQuery.reload()
                        )}
                        variant="link"
                    />
                }
                title={`MCP OAuth Approvals (${pendingApprovals.length} pending)`}
            >
                {!approvalsAvailable ? (
                    <Empty>
                        MCP OAuth approval flow is not enabled on this controller. Configure OAuth
                        in <NavLink label="/config/mcp" nav={ctx.navigate} to="/config/mcp" /> when
                        exposing remote HTTPS clients.
                    </Empty>
                ) : (
                    <DataTable
                        cells={renderApprovalCells}
                        columns="Client / Kind|Resources & Scopes|Redirect URIs|Status / Expires|Actions"
                        empty="No pending or recent OAuth approvals."
                        items={approvals}
                        keyOf={(item, idx) => str(item.approvalId ?? item.id, String(idx))}
                    />
                )}
            </ExplorerSection>
            <ExplorerSection title={`Web Sessions (${sessions.length})`}>
                <DataTable
                    cells={(s, idx) => {
                        const id = str(s.id, String(idx));
                        const isCurrent = s.current === true || s.isCurrent === true;
                        return [
                            [
                                "mono",
                                <>
                                    {id}
                                    {isCurrent && (
                                        <>
                                            {" "}
                                            <Tag tone="allow">current</Tag>
                                        </>
                                    )}
                                </>,
                            ],
                            P.expCell(s.expiresAt),
                            admin.confirm(
                                `session:${id}`,
                                "Revoke",
                                "revokeSession",
                                { id },
                                {
                                    armedContent: (
                                        <Muted>
                                            {isCurrent
                                                ? "Revoking your active session will sign you out immediately."
                                                : "Revoking this session will immediately sign out its client."}
                                        </Muted>
                                    ),
                                    notice: `Revoked web session ${id}.`,
                                },
                            ),
                        ];
                    }}
                    columns="Session ID|Expires|Action"
                    empty="No active web sessions."
                    items={sessions}
                    keyOf={(s, idx) => str(s.id, String(idx))}
                />
            </ExplorerSection>
            <ExplorerSection title={`Mobile Pair Codes (${pairCodes.length})`}>
                <DataTable
                    cells={(p, idx) => {
                        const id = str(p.id, String(idx));
                        return [
                            ["mono", id],
                            P.expCell(p.expiresAt),
                            admin.confirm(
                                `pair:${id}`,
                                "Revoke",
                                "revokePairCode",
                                { id },
                                { notice: `Revoked pair code ${id}.` },
                            ),
                        ];
                    }}
                    columns="Code ID|Expires|Action"
                    empty="No active mobile pair codes."
                    items={pairCodes}
                    keyOf={(p, idx) => str(p.id, String(idx))}
                />
            </ExplorerSection>
            <ExplorerSection
                title={`OAuth Clients (${oauthClients.length}) & Grants (${oauthGrants.length})`}
            >
                {oauthClients.length > 0 && (
                    <DataTable
                        cells={(c, idx) => {
                            const cid = str(c.clientId, String(idx));
                            return [
                                <CellStack
                                    mono
                                    primary={str(c.clientName ?? c.clientId, cid)}
                                    secondary={cid}
                                    secondaryMono
                                />,
                                [
                                    "mono muted",
                                    Array.isArray(c.redirectUris)
                                        ? c.redirectUris.map(String).join(", ")
                                        : "—",
                                ],
                            ];
                        }}
                        columns="Client|Redirect URIs"
                        items={oauthClients}
                        keyOf={(c, idx) => str(c.clientId, String(idx))}
                    />
                )}
                <DataTable
                    cells={(g, idx) => {
                        const gid = str(g.grantId ?? g.id, String(idx));
                        const res = Array.isArray(g.resources)
                            ? g.resources.map(String).join(", ")
                            : "";
                        return [
                            <CellStack
                                mono
                                primary={gid}
                                secondary={str(g.clientId)}
                                secondaryMono
                            />,
                            [
                                "mono muted",
                                [str(g.scope, ""), res].filter(Boolean).join(" · ") || "—",
                            ],
                            admin.confirm(
                                `grant:${gid}`,
                                "Revoke",
                                "revokeOAuthGrant",
                                { grantId: gid },
                                { notice: `Revoked OAuth grant ${gid}.` },
                            ),
                        ];
                    }}
                    columns="Grant / Client|Scope / Resources|Action"
                    empty="No active OAuth grants."
                    items={oauthGrants}
                    keyOf={(g, idx) => str(g.grantId ?? g.id, String(idx))}
                />
            </ExplorerSection>
            <MobilePairCard onCreated={() => void adminQuery.reload()} />
            <P.CollapsibleSection
                subtitle="Test authorization rules across any object path"
                title="Policy Diagnostics & Revocation Leases"
            >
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
                    <Muted>Inspect or revoke active capability leases.</Muted>
                    <NavLink
                        label="Open Revocation Leases →"
                        nav={ctx.navigate}
                        to="/debug/leases"
                    />
                </div>
            </P.CollapsibleSection>
        </Stack>
    );
}

const EMPTY_SECRET_FORM = {
    key: "",
    scope: "control",
    ttlSec: "",
    value: "",
    visibility: "model-hidden",
};

function SecretOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const { instances } = useDomainSnapshot(domains.instances);
    const { contexts } = useDomainSnapshot(domains.context);
    const [adding, setAdding] = useState(false);
    const form = P.useFormState(EMPTY_SECRET_FORM);
    const [selectedCtxId, setSelectedCtxId] = useState("");
    const rpc = P.useRpcActions(ctx);

    const secretsQuery = P.useRpcQuery(async () => {
        const res = await ctx.invoke(ctx.node.path, "persistentList", {});
        return P.asRecords(Input.isRecord(res) ? (res.secrets ?? res.entries ?? res) : res);
    }, [ctx.node.path, ctx.activeSpace.id]);
    const slotsQuery = P.useListQuery(ctx, ctx.node.path, "slots", {
        key: "slots",
        optional: true,
    });
    const ctxSecretsQuery = P.useListQuery(ctx, ctx.node.path, "list", {
        enabled: Boolean(selectedCtxId),
        input: { ctxId: selectedCtxId },
        key: "secrets",
    });

    const entries = secretsQuery.data ?? [];
    const slots = slotsQuery.data ?? [];
    const configuredSlots = slots.filter((s) => s.configured === true).length;
    const knownScopes = Array.from(
        new Set([
            "control",
            ...instances.map((i) => `instance:${i.name}`),
            ...slots.map((s) => str(s.scope, "")).filter(Boolean),
            ...entries.map((e) => str(e.scope, "")).filter(Boolean),
        ]),
    ).sort();
    const sf = P.useSearchFilter(entries, {
        defaultFilter: "",
        matchesFilter: (item, scope) => !scope || str(item.scope, "") === scope,
        matchesQuery: (item, q) =>
            `${str(item.key, "")} ${str(item.scope, "")}`.toLowerCase().includes(q),
    });

    const openPrefilledForm = (scope: string, key: string, visibility?: string) => {
        form.reset({ key, scope, visibility: visibility ?? "model-hidden" });
        setAdding(true);
    };
    const reloadAll = async () => {
        await Promise.all([
            secretsQuery.reload(),
            slotsQuery.reload(),
            ...(selectedCtxId ? [ctxSecretsQuery.reload()] : []),
        ]);
    };
    const secRpc = rpc.on(ctx.node.path, { reload: reloadAll });
    const v = form.values;
    const ttlSec = P.parsePositiveInt(v.ttlSec);

    return (
        <Stack>
            <P.SummaryStrip
                items={[
                    ["Stored Secrets", entries.length],
                    [
                        "Scopes in Use",
                        new Set(entries.map((e) => str(e.scope, "")).filter(Boolean)).size,
                    ],
                    [
                        "Extension Slots",
                        slots.length > 0 ? `${configuredSlots} / ${slots.length}` : 0,
                        { sub: slots.length > 0 ? "configured" : "none declared" },
                    ],
                ]}
            />
            <div className="explorer-section-bar">
                <Row>
                    <P.CompactSelect
                        ariaLabel="Filter by secret scope"
                        onChange={sf.setFilter}
                        options={knownScopes}
                        placeholder={`All scopes (${entries.length})`}
                        value={sf.filter}
                    />
                    <P.CompactInput
                        ariaLabel="Filter secrets"
                        onChange={sf.setQuery}
                        placeholder="Search key or scope…"
                        type="search"
                        value={sf.query}
                    />
                    <P.RefreshBtn
                        busy={secretsQuery.loading}
                        busyLabel="Loading…"
                        onClick={() => void reloadAll()}
                        variant="tonal"
                    />
                </Row>
                <ActionBtn
                    disabled={ctx.disabled}
                    label={adding ? "Cancel" : "+ Add Secret"}
                    onClick={() => setAdding((x) => !x)}
                    variant="exec"
                />
            </div>
            <P.ActionBanners error={rpc.error ?? secretsQuery.error} notice={rpc.notice} />
            {adding && (
                <div className="explorer-card-panel">
                    <Row>
                        <P.InlineFields
                            fields={[
                                [
                                    "scope",
                                    "Secret scope",
                                    {
                                        list: "explorer-secret-scopes",
                                        placeholder: "Scope (e.g. control, extension:web)",
                                    },
                                ],
                                ["key", "Secret key", { placeholder: "KEY_NAME" }],
                                [
                                    "value",
                                    "Secret value",
                                    { placeholder: "Secret value (write-only)", type: "password" },
                                ],
                            ]}
                            onChange={form.setField}
                            values={v}
                        />
                        <P.Datalist id="explorer-secret-scopes" items={knownScopes} />
                        <P.CompactSelect
                            ariaLabel="Secret visibility"
                            onChange={(vis) => form.setField("visibility", vis)}
                            options={["model-hidden", "model-blind", "user-only"]}
                            value={v.visibility}
                        />
                        <P.CompactInput
                            ariaLabel="Secret TTL seconds"
                            onChange={(t) => form.setField("ttlSec", t)}
                            placeholder="TTL sec (optional)"
                            style={{ maxWidth: "120px" }}
                            type="number"
                            value={v.ttlSec}
                        />
                        {secRpc.btn(
                            "save",
                            "Save",
                            "persistentSet",
                            {
                                bytesBase64: P.encodeUtf8Base64(v.value),
                                key: v.key.trim(),
                                scope: v.scope.trim(),
                                visibility: v.visibility,
                                ...(ttlSec !== undefined ? { ttlSec } : {}),
                            },
                            {
                                disabled: !v.scope.trim() || !v.key.trim() || !v.value,
                                notice: `Saved secret ${v.key.trim()}.`,
                                onDone: () => (
                                    form.setValues((s) => ({
                                        ...s,
                                        key: "",
                                        ttlSec: "",
                                        value: "",
                                    })),
                                    setAdding(false)
                                ),
                                variant: "exec",
                            },
                        )}
                    </Row>
                </div>
            )}
            <ExplorerSection flat title={`Stored Secrets (${sf.filtered.length})`}>
                <DataTable
                    cells={(item) => {
                        const key = str(item.key, "");
                        const itemScope = str(item.scope, "control");
                        const itemVis = str(item.visibility, "model-hidden");
                        const exp = P.maybeLocalTime(
                            typeof item.expiresAt === "string" ? item.expiresAt : item.expiresAtMs,
                        );
                        return [
                            ["mono", key],
                            ["mono muted", itemScope],
                            <Tag>{itemVis}</Tag>,
                            ["muted", `${str(item.source)}${exp ? ` · exp ${exp.short}` : ""}`],
                            ["muted", typeof item.bytes === "number" ? `${item.bytes} B` : "—"],
                            <Row>
                                <ActionBtn
                                    disabled={rpc.busy}
                                    label="Rotate"
                                    onClick={() => openPrefilledForm(itemScope, key, itemVis)}
                                />
                                {secRpc.confirm(
                                    `del:${itemScope}:${key}`,
                                    "Delete",
                                    "persistentDelete",
                                    { key, scope: itemScope },
                                    { notice: `Deleted secret ${key}.` },
                                )}
                            </Row>,
                        ];
                    }}
                    columns="Key|Scope|Visibility|Source / Expires|Size|Action"
                    items={sf.filtered}
                    keyOf={(item) => `${str(item.scope, "control")}:${str(item.key, "")}`}
                    pagination={sf.pager(
                        10,
                        entries.length === 0 ? (
                            <Empty>
                                No persistent secrets stored yet. Click{" "}
                                <strong>+ Add Secret</strong> or configure an extension slot below.
                            </Empty>
                        ) : (
                            `No secrets match scope "${sf.filter || "all"}" and filter.`
                        ),
                    )}
                />
            </ExplorerSection>
            {slots.length > 0 && (
                <ExplorerSection
                    flat
                    title={`Extension Secret Slots (${configuredSlots} / ${slots.length} configured)`}
                >
                    <P.SecretSlotsTable
                        disabled={ctx.disabled}
                        items={slots}
                        onConfigure={(slot) =>
                            openPrefilledForm(slot.scope, slot.key, slot.visibility)
                        }
                        scopeFor={(slot) =>
                            str(slot.scope, `extension:${str(slot.extensionId, "")}`)
                        }
                        showScope
                    />
                </ExplorerSection>
            )}
            <ExplorerSection
                actions={
                    <P.CompactSelect
                        ariaLabel="Select context for secrets"
                        onChange={setSelectedCtxId}
                        options={contexts.map((c) => c.ctxId)}
                        placeholder="Select a context…"
                        value={selectedCtxId}
                    />
                }
                bar
                flat
                title="Context Secrets (Ephemeral)"
            >
                {selectedCtxId ? (
                    <P.ContextSecretsEditor
                        ctxId={selectedCtxId}
                        emptyMessage={`No ephemeral secrets stored for ${selectedCtxId}.`}
                        onReload={() => ctxSecretsQuery.reload()}
                        path={ctx.node.path}
                        rpc={rpc}
                        secrets={ctxSecretsQuery.data ?? []}
                        submitLabel="+ Set Context Secret"
                    />
                ) : (
                    <Empty>
                        Select an active context above to inspect or set ephemeral context secrets.
                    </Empty>
                )}
            </ExplorerSection>
        </Stack>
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
    const shareForm = P.useFormState(EMPTY_SHARE_FORM);
    const trForm = P.useFormState(EMPTY_TRANSFER_FORM);
    const toggleForm = (kind: "share" | "transfer") =>
        setActiveForm((v) => (v === kind ? "none" : kind));
    const sf = shareForm.values;
    const tf = trForm.values;
    const expiresInSeconds = P.parsePositiveInt(sf.ttl);
    const maxDownloads = P.parsePositiveInt(sf.maxDl);
    const { art } = shareActions;

    const renderShareCells = (
        share: (typeof artifact.shares)[number],
    ): readonly P.TableCellSpec[] => {
        const dl =
            share.maxDownloads !== undefined
                ? `${share.downloadCount ?? 0}/${share.maxDownloads}`
                : `${share.downloadCount ?? 0}`;
        const exp = P.formatLocalTime(share.expiresAtMs);
        return [
            <CellStack
                mono
                primary={share.downloadName || share.shareId}
                secondary={`downloads: ${dl}`}
            />,
            ["muted", share.source.instance],
            [
                "mono muted",
                <time dateTime={exp.full} title={exp.full}>
                    {exp.short}
                </time>,
            ],
            <StatusTag status={share.state} />,
            <Row>
                {share.state === "active" ? (
                    <>
                        <CopyButton
                            copiedLabel="Copied link"
                            disabled={ctx.disabled}
                            label="Copy link"
                            onError={shareActions.setError}
                            resolveValue={() => shareActions.resolveShareUrl(share.shareId)}
                        />
                        {art.confirm(
                            `revoke:${share.shareId}`,
                            "Revoke",
                            "revoke",
                            { shareId: share.shareId },
                            { notice: "Share revoked." },
                        )}
                    </>
                ) : (
                    <Muted />
                )}
            </Row>,
        ];
    };

    return (
        <Stack>
            <P.OverviewBar
                actions={
                    <Row>
                        <ActionBtn
                            active={activeForm === "share"}
                            disabled={ctx.disabled}
                            label={activeForm === "share" ? "Close Share" : "+ Create Share"}
                            onClick={() => toggleForm("share")}
                        />
                        <ActionBtn
                            active={activeForm === "transfer"}
                            disabled={ctx.disabled}
                            label={
                                activeForm === "transfer" ? "Close Transfer" : "+ Start Transfer"
                            }
                            onClick={() => toggleForm("transfer")}
                        />
                        <P.RefreshBtn onClick={() => void domains.artifact.refresh()} />
                    </Row>
                }
                items={[
                    ["Active Shares", artifact.shares.filter((s) => s.state === "active").length],
                    ["Total Shares", artifact.shares.length],
                    ["Transfers", artifact.transfers.length],
                ]}
            />
            {activeForm === "share" && (
                <ExplorerSection title="Create Artifact Share">
                    <Row>
                        <P.InlineFields
                            fields={[
                                [
                                    "inst",
                                    "Share instance",
                                    {
                                        list: "explorer-artifact-instances",
                                        placeholder: "Instance",
                                    },
                                ],
                                ["ws", "Share workspace", { placeholder: "Workspace path" }],
                                ["path", "Share file path", { placeholder: "File path" }],
                                [
                                    "ttl",
                                    "Expires in seconds",
                                    { placeholder: "TTL sec", type: "number", width: "90px" },
                                ],
                                [
                                    "maxDl",
                                    "Max downloads",
                                    { placeholder: "Max DL", type: "number", width: "90px" },
                                ],
                            ]}
                            onChange={shareForm.setField}
                            values={sf}
                        />
                        {art.btn(
                            "create-share",
                            "Create Share",
                            "share",
                            {
                                instance: sf.inst.trim(),
                                path: sf.path.trim(),
                                workspace: sf.ws.trim(),
                                ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
                                ...(maxDownloads !== undefined ? { maxDownloads } : {}),
                            },
                            {
                                disabled: !sf.inst.trim() || !sf.ws.trim() || !sf.path.trim(),
                                notice: "Artifact share created.",
                                onDone: () => (
                                    shareForm.setField("path", ""),
                                    setActiveForm("none")
                                ),
                                variant: "exec-sm",
                            },
                        )}
                    </Row>
                </ExplorerSection>
            )}
            {activeForm === "transfer" && (
                <ExplorerSection title="Start Artifact Transfer">
                    <Row>
                        <P.InlineFields
                            fields={[
                                [
                                    "srcInst",
                                    "Source instance",
                                    { list: "explorer-artifact-instances" },
                                ],
                                ["srcWs", "Source workspace"],
                                ["srcPath", "Source path"],
                                [
                                    "dstInst",
                                    "Target instance",
                                    { list: "explorer-artifact-instances" },
                                ],
                                ["dstWs", "Target workspace"],
                                ["dstPath", "Target path"],
                            ]}
                            onChange={trForm.setField}
                            values={tf}
                        />
                        {art.btn(
                            "start-transfer",
                            "Start Transfer",
                            "transfer",
                            {
                                instance: tf.srcInst.trim(),
                                sourcePath: tf.srcPath.trim(),
                                sourceWorkspace: tf.srcWs.trim(),
                                targetInstance: tf.dstInst.trim(),
                                targetPath: tf.dstPath.trim(),
                                targetWorkspace: tf.dstWs.trim(),
                            },
                            {
                                disabled: Object.values(tf).some((v) => !v.trim()),
                                notice: "Artifact transfer started.",
                                onDone: () => (
                                    trForm.setValues((f) => ({ ...f, dstPath: "", srcPath: "" })),
                                    setActiveForm("none")
                                ),
                                variant: "exec-sm",
                            },
                        )}
                    </Row>
                </ExplorerSection>
            )}
            <P.Datalist id="explorer-artifact-instances" items={instances.map((i) => i.name)} />
            <P.ActionBanners error={shareActions.error} notice={shareActions.notice} />
            <ExplorerSection flat title={`Shares (${artifact.shares.length})`}>
                <DataTable
                    cells={renderShareCells}
                    columns="Artifact|Instance|Expires|State|Actions"
                    empty={
                        <Empty>
                            No artifact shares yet. Create shares from an agent session, CLI (
                            <code>devshell artifact share</code>), or the Methods tab.
                        </Empty>
                    }
                    items={artifact.shares}
                    keyOf="shareId"
                    pagination={{ onPageChange: setSharePage, page: sharePage, pageSize: 10 }}
                />
            </ExplorerSection>
            <ExplorerSection flat title={`Transfers (${artifact.transfers.length})`}>
                <DataTable
                    cells={(tr) => [
                        <CellStack
                            mono
                            primary={tr.transferId}
                            secondary={tr.target.path}
                            secondaryMono
                        />,
                        ["muted", `${tr.source.instance} → ${tr.target.instance}`],
                        <StatusTag status={tr.status} />,
                        CANCELLABLE_TRANSFER_STATES.has(tr.status) ? (
                            art.confirm(
                                `cancel:${tr.transferId}`,
                                "Cancel",
                                "cancelTransfer",
                                { transferId: tr.transferId },
                                { notice: "Transfer cancelled." },
                            )
                        ) : (
                            <Muted />
                        ),
                    ]}
                    columns="Transfer|Route|State|Action"
                    empty="No active or recent transfers."
                    items={artifact.transfers}
                    keyOf="transferId"
                    pagination={{ onPageChange: setTransferPage, page: transferPage, pageSize: 10 }}
                />
            </ExplorerSection>
        </Stack>
    );
}

function GenericOverviewView({ ctx }: { ctx: ExplorerNodeContext }) {
    const visibleChildren = ctx.node.children.filter((c) => !isSubsidiaryNode(c));
    return (
        <Stack>
            <P.ActionBanners error={ctx.stateError} />
            {ctx.stateSnapshot !== undefined && Input.isRecord(ctx.stateSnapshot) && (
                <DataTable
                    cells={([key, value]) => [["mono", key], <P.StructuredJson value={value} />]}
                    columns="Field|Value"
                    items={Object.entries(ctx.stateSnapshot)}
                    keyOf={([key]) => key}
                />
            )}
            {visibleChildren.length > 0 && (
                <ExplorerSection flat title={`Children (${visibleChildren.length})`}>
                    <DataTable
                        cells={(child) => [
                            <NavLink label={child.name} nav={ctx.navigate} to={child.path} />,
                            ["mono muted", child.header?.definitionId ?? "folder"],
                            <Tag tone={child.header?.status === "error" ? "deny" : "neutral"}>
                                {child.header?.status ?? `${child.totalCount} items`}
                            </Tag>,
                        ]}
                        columns="Name|Definition|Status"
                        items={visibleChildren}
                        keyOf="path"
                    />
                </ExplorerSection>
            )}
            {ctx.stateSnapshot === undefined && visibleChildren.length === 0 && (
                <Empty>
                    Use the Methods tab to invoke operations on this object, or open Raw to inspect
                    metadata.
                </Empty>
            )}
        </Stack>
    );
}

const EXACT_PATH_RENDERERS: Readonly<Record<string, ExplorerNodeRenderer>> = {
    "/config": (ctx) => <ConfigRootView ctx={ctx} />,
    "/contexts": (ctx) => <PR.ContextsListView ctx={ctx} />,
    "/control/auth": (ctx) => <AccessOverviewView ctx={ctx} />,
    "/control/overview": (ctx) => <PR.ControlOverviewView ctx={ctx} />,
    "/control/secret": (ctx) => <SecretOverviewView ctx={ctx} />,
    "/control/server": (ctx) => <PR.ControlServerView ctx={ctx} />,
    "/control/skills": (ctx) => <H.SkillHubView ctx={ctx} />,
    "/control/toolcalls": (ctx) => <H.ToolCallHubView ctx={ctx} />,
    "/debug/leases": (ctx) => <PR.DebugLeasesView ctx={ctx} />,
    "/debug/patches": (ctx) => <PR.DebugPatchesView ctx={ctx} />,
    "/debug/runtime": (ctx) => <PR.DebugRuntimeView ctx={ctx} />,
    "/extensions": (ctx) => <PR.ExtensionsListView ctx={ctx} />,
    "/extensions/access": (ctx) => (
        <PR.ExtensionDetailView
            ctx={ctx}
            customTab={{
                label: "Endpoints",
                render: () => <PR.AccessEndpointsView ctx={ctx} />,
            }}
        />
    ),
    "/extensions/artifact": (ctx) => (
        <PR.ExtensionDetailView
            ctx={ctx}
            customTab={{
                label: "Artifacts & Shares",
                render: () => <ArtifactsOverviewView ctx={ctx} />,
            }}
        />
    ),
    "/instances": (ctx) => <PR.InstancesListView ctx={ctx} />,
    "/instances/workspace-envs": (ctx) => <H.WorkspaceEnvsView ctx={ctx} />,
    "/network/direct": (ctx) => <PR.NetworkDirectView ctx={ctx} />,
    "/network/peers": (ctx) => <PR.NetworkPeersView ctx={ctx} />,
    "/network/reverse": (ctx) => <PR.NetworkReverseView ctx={ctx} />,
};

const INSTANCE_SUB_RENDERERS: Readonly<
    Record<string, (ctx: ExplorerNodeContext, instance: string) => ReactNode>
> = {
    approvals: (ctx, instance) => <H.InstanceApprovalsView ctx={ctx} instance={instance} />,
    tasks: (ctx, instance) => <H.InstanceTasksView ctx={ctx} instance={instance} />,
    terminals: (ctx, instance) => <H.InstanceTerminalsView ctx={ctx} instance={instance} />,
    toolcalls: (ctx, instance) => <H.ToolCallHubView ctx={ctx} instance={instance} />,
};

const matchInstanceSub = (path: string) => {
    const m = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(path);
    return m && m[2]! in INSTANCE_SUB_RENDERERS ? ([m[1]!, m[2]!] as const) : undefined;
};

const RENDERER_REGISTRY: readonly (readonly [
    (node: ExplorerTreeNode) => boolean,
    ExplorerNodeRenderer,
])[] = [
    [
        (n) => n.header?.kind === "stream",
        (ctx) => (
            <StreamPanel
                onExplainAudit={(p, m) => ctx.navigate(p, { explainMethod: m })}
                stream={ctx.stream}
            />
        ),
    ],
    [(n) => n.header?.definitionId === "instance.logs", (ctx) => <PR.InstanceLogsView ctx={ctx} />],
    [(n) => n.path in EXACT_PATH_RENDERERS, (ctx) => EXACT_PATH_RENDERERS[ctx.node.path]!(ctx)],
    [
        (n) => Boolean(matchInstanceSub(n.path)),
        (ctx) => {
            const [inst, sub] = matchInstanceSub(ctx.node.path)!;
            return INSTANCE_SUB_RENDERERS[sub]!(ctx, inst);
        },
    ],
    [(n) => n.path.startsWith("/config/"), (ctx) => <ConfigEditorView ctx={ctx} />],
    [(n) => /^\/instances\/[^/]+$/u.test(n.path), (ctx) => <InstanceOverviewView ctx={ctx} />],
    [(n) => /^\/extensions\/[^/]+$/u.test(n.path), (ctx) => <PR.ExtensionDetailView ctx={ctx} />],
    [(n) => /^\/contexts\/[^/]+$/u.test(n.path), (ctx) => <H.ContextDetailView ctx={ctx} />],
    [(n) => n.header?.definitionId === "control.auth", (ctx) => <AccessOverviewView ctx={ctx} />],
    [(n) => n.header?.definitionId === "control.secret", (ctx) => <SecretOverviewView ctx={ctx} />],
];

export const hasCustomOverviewRenderer = (node: ExplorerTreeNode) =>
    RENDERER_REGISTRY.some(([matches]) => matches(node));

export const resolveExplorerOverviewRenderer = (node: ExplorerTreeNode): ExplorerNodeRenderer =>
    RENDERER_REGISTRY.find(([matches]) => matches(node))?.[1] ??
    ((ctx) => <GenericOverviewView ctx={ctx} />);
