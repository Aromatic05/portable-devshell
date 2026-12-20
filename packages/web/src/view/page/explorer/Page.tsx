import { useEffect, useMemo, useRef, useState } from "react";
import { createObjectClient, Format, type ObjectClient } from "@portable-devshell/shared";

import "./explorer.css";

import { copyToClipboard } from "../../../app/Clipboard.js";
import { useDomainSnapshot, useWebDomains } from "../../../app/domain/Context.js";
import type { WebRoute } from "../../../app/Route.js";
import { overviewAlertRoute, overviewAlerts, overviewToolCalls } from "../../ReadModel.js";
import { useNow } from "../../Clock.js";
import { ChevronRightIcon } from "../../component/Icons.js";
import { ConnectDevicePanel } from "../../component/ConnectDevicePanel.js";
import { InstanceCreate } from "../InstancesCreate.js";
import { SystemResources } from "../Overview.js";
import type { WebStore } from "../../../state/Store.js";
import {
    attachedStreamPath,
    buildExplorerSpaces,
    findExplorerNode,
    isSubsidiaryStreamNode,
    relatedExplorerPaths,
    type ExplorerFilter,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "./model/Tree.js";
import { ExplorerViewModel, type ExplorerProjectionDiff } from "./model/ViewModel.js";
import { resolveExplorerOverviewRenderer } from "./renderer/Registry.js";
import { AccessPanel } from "./shell/AccessPanel.js";
import { ExplorerTree } from "./shell/ExplorerTree.js";
import { MethodsPanel } from "./shell/MethodsPanel.js";
import { StreamPanel } from "./shell/StreamPanel.js";

type InspectorTab = "access" | "config" | "methods" | "overview" | "stream";

const TREE_WIDTH_KEY = "portable-devshell.explorer.treeWidth";

function createUnavailableObjectClient(
    getInstances: () => readonly {
        readonly name: string;
        readonly snapshot: { readonly status: string };
    }[],
): ObjectClient {
    const unavailable = async (): Promise<never> => {
        throw new Error("Explorer object service is unavailable.");
    };
    return {
        describe: unavailable,
        invoke: unavailable,
        list: async () => ({
            objects: [
                {
                    definitionId: "instances",
                    kind: "collection" as const,
                    path: "/instances",
                    revision: 0,
                    status: "active" as const,
                    uuid: "instances",
                },
                ...getInstances().map((instance) => ({
                    definitionId: "instance.runtime",
                    kind: "state" as const,
                    path: `/instances/${instance.name}`,
                    revision: 0,
                    status:
                        instance.snapshot.status === "ready"
                            ? ("active" as const)
                            : ("stopped" as const),
                    uuid: instance.name,
                })),
            ],
        }),
        subscribe: unavailable,
    };
}

function readTreeWidth(): number {
    try {
        const raw = Number(window.localStorage.getItem(TREE_WIDTH_KEY));
        return Number.isFinite(raw) ? Math.min(520, Math.max(260, raw)) : 304;
    } catch {
        return 304;
    }
}

function formatDefinitionId(id: string): string {
    return id.replace(/\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, "");
}

export function ExplorerPage({
    disabled,
    instanceView,
    mode,
    navigate,
    route,
    store,
}: {
    disabled?: boolean;
    instanceView?: "config" | "connections";
    mode?: "overview" | "instances";
    navigate(route: WebRoute): boolean | void;
    route?: Extract<WebRoute, { page: "explorer" }>;
    store: WebStore;
}) {
    const domains = useWebDomains();
    const overviewState = useDomainSnapshot(domains.overview);
    const instancesState = useDomainSnapshot(domains.instances);
    const contextState = useDomainSnapshot(domains.context);
    const instancesRef = useRef(instancesState.instances);
    instancesRef.current = instancesState.instances;
    const explorer = useMemo(
        () =>
            new ExplorerViewModel(
                domains.endpoint === undefined
                    ? createUnavailableObjectClient(() => instancesRef.current)
                    : createObjectClient(domains.endpoint),
            ),
        [domains.endpoint],
    );
    const state = useDomainSnapshot(explorer);
    const [tab, setTab] = useState<InspectorTab>("overview");
    const [explainMethod, setExplainMethod] = useState<string | undefined>(undefined);
    const [rawOpen, setRawOpen] = useState(false);
    const [copiedKey, setCopiedKey] = useState<string | undefined>(undefined);
    const [diffOpen, setDiffOpen] = useState(false);
    const [diffLeft, setDiffLeft] = useState("");
    const [diffRight, setDiffRight] = useState("");
    const [diffResult, setDiffResult] = useState<ExplorerProjectionDiff | undefined>(undefined);
    const [diffError, setDiffError] = useState<string | undefined>(undefined);
    const [diffLoading, setDiffLoading] = useState(false);
    const [treeWidth, setTreeWidth] = useState(readTreeWidth);
    const [dragging, setDragging] = useState(false);
    const [creating, setCreating] = useState(false);
    const [connectingDevice, setConnectingDevice] = useState(false);
    const [createNotice, setCreateNotice] = useState<string>();
    const [copiedEnrollment, setCopiedEnrollment] = useState(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const now = useNow(30_000);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement | null;
            const inField =
                target !== null &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable);
            if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !inField)) {
                e.preventDefault();
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    useEffect(() => {
        void explorer.start();
        return () => explorer.close();
    }, [explorer]);

    useEffect(() => {
        explorer.setSpaces(buildExplorerSpaces(instancesState.instances, contextState.contexts));
    }, [contextState.contexts, explorer, instancesState.instances]);

    useEffect(() => {
        let current = true;
        void explorer.setSpace(route?.space || undefined).then(() => {
            if (current) void explorer.select(route?.path);
        });
        return () => {
            current = false;
        };
    }, [explorer, route?.path, route?.space]);

    const selectedNode = state.selectedPath
        ? findExplorerNode(state.root, state.selectedPath)
        : undefined;
    const header = selectedNode?.header;
    const methods = state.detail?.methods ?? [];
    const streamEvents = state.pausedEvents ?? state.streamEvents;
    const hasConfig = Boolean(
        header &&
        !header.path.startsWith("/config/") &&
        methods.some((m) => m.name === "update" || m.name === "validate"),
    );
    const isStream = header?.kind === "stream";
    const isInstanceFolder = Boolean(
        selectedNode &&
        !header &&
        (/^\/instances(?:\/[^/]+)?$/u.test(selectedNode.path) || selectedNode.path === "/contexts"),
    );
    const linkedStreamPath =
        selectedNode && !isStream ? attachedStreamPath(state.root, selectedNode.path) : undefined;
    const effectiveStreamPath = isStream ? header?.path : linkedStreamPath;
    const hasStreamTab = Boolean(effectiveStreamPath);

    useEffect(() => {
        setRawOpen(false);
        if (!header && !isInstanceFolder) {
            setTab("overview");
            return;
        }
        if (header?.kind === "stream") {
            setTab("overview");
            return;
        }
        if (explainMethod !== undefined) {
            setTab("access");
            return;
        }
        setTab("overview");
    }, [selectedNode?.path]);

    useEffect(() => {
        if ((tab === "stream" && !hasStreamTab) || (tab === "config" && !hasConfig)) {
            setTab("overview");
        }
    }, [hasConfig, hasStreamTab, tab]);

    useEffect(() => {
        if (tab === "stream" && effectiveStreamPath) {
            explorer.openStream(effectiveStreamPath);
        }
    }, [explorer, effectiveStreamPath, tab]);

    const copyText = (key: string, value: string) => {
        void copyToClipboard(value).then((ok) => {
            if (!ok) return;
            setCopiedKey(key);
            setTimeout(() => setCopiedKey((prev) => (prev === key ? undefined : prev)), 1500);
        });
    };

    const onStartResize = (e: React.PointerEvent) => {
        e.preventDefault();
        setDragging(true);
        const startX = e.clientX;
        const startWidth = treeWidth;
        let latestWidth = startWidth;
        const onMove = (ev: PointerEvent) => {
            const next = Math.min(520, Math.max(260, startWidth + ev.clientX - startX));
            latestWidth = next;
            setTreeWidth(next);
        };
        const onUp = () => {
            setDragging(false);
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            try {
                window.localStorage.setItem(TREE_WIDTH_KEY, String(latestWidth));
            } catch {
                /* ignore */
            }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    const runDiff = async () => {
        setDiffLoading(true);
        setDiffError(undefined);
        try {
            setDiffResult(await explorer.diffSpaces(diffLeft || undefined, diffRight || undefined));
        } catch (err) {
            setDiffError(err instanceof Error ? err.message : String(err));
        } finally {
            setDiffLoading(false);
        }
    };

    const jumpExplain = (targetPath: string, method: string) => {
        setExplainMethod(method);
        setTab("access");
        selectPath(targetPath);
    };

    const filters: readonly { count: number; id: ExplorerFilter; label: string }[] = [
        { count: state.root.totalCount, id: "all", label: "All" },
        { count: state.root.errorCount, id: "issues", label: "Issues" },
        { count: state.root.streamCount, id: "streams", label: "Streams" },
    ];
    const related = header
        ? relatedExplorerPaths(state.root, header.path)
        : isInstanceFolder && selectedNode
          ? relatedExplorerPaths(state.root, selectedNode.path)
          : [];
    const breadcrumbs = selectedNode
        ? selectedNode.path
              .split("/")
              .filter(Boolean)
              .map((seg, idx, arr) => ({
                  label: seg,
                  path: `/${arr.slice(0, idx + 1).join("/")}`,
              }))
        : [];

    const pageHeading =
        mode === "instances" || route?.path === "/instances"
            ? "Instances"
            : mode === "overview"
              ? "Overview"
              : state.space.kind === "root"
                ? "Explorer"
                : state.space.label;

    const treeRoot =
        route?.path === "/instances" ? { ...state.filteredRoot, children: [] } : state.filteredRoot;

    const selectPath = (path?: string, space = state.space.as) => {
        const next: WebRoute = {
            page: "explorer",
            ...(space === undefined ? {} : { space }),
            ...(path === undefined ? {} : { path }),
        };
        if (navigate(next) === false) return;
        void explorer.select(path);
    };

    return (
        <div className={`explorer-page${selectedNode ? " has-selection" : ""}`}>
            <div className="explorer-perspective-bar">
                <div className="explorer-perspective-primary">
                    <h1 className="explorer-page-title">{pageHeading}</h1>
                    <SpaceCombobox
                        active={state.space}
                        onChange={(as) => selectPath(undefined, as)}
                        spaces={state.spaces}
                    />
                    <input
                        aria-label="Filter objects"
                        className="explorer-search-input"
                        onChange={(e) => explorer.setQuery(e.target.value)}
                        placeholder="Filter path, definition, status… (press /)"
                        ref={searchInputRef}
                        type="search"
                        value={state.query}
                    />
                </div>
                <div className="explorer-perspective-secondary">
                    <div className="explorer-chips" role="group" aria-label="Object filters">
                        {filters.map((f) => (
                            <button
                                className={`explorer-toggle-chip${state.filter === f.id ? " active" : ""}${f.id === "issues" && f.count > 0 ? " has-error" : ""}`}
                                key={f.id}
                                onClick={() => explorer.setFilter(f.id)}
                                type="button"
                            >
                                {f.label}
                                <span className="explorer-chip-count">{f.count}</span>
                            </button>
                        ))}
                    </div>
                    {state.revision !== undefined ? (
                        <span
                            className="explorer-rev-pill"
                            title={`policyEpoch=${state.policyEpoch ?? 0}`}
                        >
                            rev {state.revision}
                        </span>
                    ) : null}
                    <button
                        className={`explorer-toggle-chip${diffOpen ? " active" : ""}`}
                        onClick={() => setDiffOpen((v) => !v)}
                        type="button"
                    >
                        Diff
                    </button>
                    <button
                        className="explorer-refresh-btn"
                        disabled={state.loading}
                        onClick={() => void explorer.refresh()}
                        type="button"
                    >
                        {state.loading ? "…" : "Refresh"}
                    </button>
                    <button
                        className="explorer-refresh-btn"
                        disabled={disabled || creating || connectingDevice}
                        onClick={() => {
                            setConnectingDevice(true);
                            setCreating(false);
                        }}
                        type="button"
                    >
                        Connect device
                    </button>
                    <button
                        className="explorer-exec-btn"
                        disabled={disabled || creating || connectingDevice}
                        onClick={() => {
                            setCreating(true);
                            setConnectingDevice(false);
                            setCreateNotice(undefined);
                            setCopiedEnrollment(false);
                        }}
                        type="button"
                    >
                        New instance
                    </button>
                </div>
            </div>

            {connectingDevice ? (
                <ConnectDevicePanel
                    disabled={Boolean(disabled)}
                    onClose={() => setConnectingDevice(false)}
                    store={store}
                />
            ) : null}
            {creating ? (
                <InstanceCreate
                    disabled={Boolean(disabled)}
                    onCancel={() => setCreating(false)}
                    onCreated={(enrollment) => {
                        setCreating(false);
                        setCreateNotice(enrollment ?? "Instance created successfully.");
                    }}
                    store={store}
                />
            ) : null}
            {createNotice === undefined ? null : (
                <div className="card notice explorer-enrollment-notice" role="status">
                    <div className="explorer-section-bar">
                        <strong>Instance enrollment</strong>
                        <div className="explorer-action-row">
                            <button
                                className="explorer-link-btn"
                                onClick={() => {
                                    const command = createNotice.split("\n", 1)[0] ?? createNotice;
                                    void copyToClipboard(command).then((ok) => {
                                        if (ok) setCopiedEnrollment(true);
                                    });
                                }}
                                type="button"
                            >
                                {copiedEnrollment ? "Copied" : "Copy command"}
                            </button>
                            <button
                                className="explorer-link-btn"
                                onClick={() => {
                                    setCreateNotice(undefined);
                                    setCopiedEnrollment(false);
                                }}
                                type="button"
                            >
                                Dismiss
                            </button>
                        </div>
                    </div>
                    <pre>
                        <code>{createNotice}</code>
                    </pre>
                </div>
            )}

            {state.error ? (
                <div className="explorer-banner deny" role="alert">
                    {state.error}
                </div>
            ) : null}

            {diffOpen ? (
                <section className="card explorer-diff-drawer">
                    <div className="explorer-diff-controls">
                        <select
                            aria-label="Left space"
                            onChange={(e) => setDiffLeft(e.target.value)}
                            value={diffLeft}
                        >
                            {state.spaces.map((s) => (
                                <option key={s.id} value={s.as ?? ""}>
                                    {s.label}
                                </option>
                            ))}
                        </select>
                        <span className="explorer-muted">vs</span>
                        <select
                            aria-label="Right space"
                            onChange={(e) => setDiffRight(e.target.value)}
                            value={diffRight}
                        >
                            {state.spaces.map((s) => (
                                <option key={s.id} value={s.as ?? ""}>
                                    {s.label}
                                </option>
                            ))}
                        </select>
                        <button
                            className="explorer-exec-btn"
                            disabled={diffLoading}
                            onClick={() => void runDiff()}
                            type="button"
                        >
                            {diffLoading ? "Comparing…" : "Compare"}
                        </button>
                    </div>
                    {diffError ? (
                        <div className="explorer-banner deny" role="alert">
                            {diffError}
                        </div>
                    ) : null}
                    {diffResult ? (
                        <div className="explorer-diff-grid">
                            <DiffList
                                items={diffResult.onlyLeft}
                                label={`Only left (${diffResult.onlyLeft.length})`}
                                onPick={(p) => selectPath(p)}
                            />
                            <DiffList
                                items={diffResult.onlyRight}
                                label={`Only right (${diffResult.onlyRight.length})`}
                                onPick={(p) => selectPath(p)}
                            />
                            <DiffList
                                items={diffResult.common}
                                label={`Common (${diffResult.common.length})`}
                                onPick={(p) => selectPath(p)}
                            />
                        </div>
                    ) : null}
                </section>
            ) : null}

            <div className="explorer-workspace">
                <aside className="explorer-sidebar" style={{ width: `${treeWidth}px` }}>
                    <div className="explorer-sidebar-header">
                        <span>Objects</span>
                        <span className="explorer-sidebar-space" title={state.space.label}>
                            {state.space.label}
                        </span>
                    </div>
                    <div className="explorer-tree-scroll">
                        <ExplorerTree
                            foldSubsidiaryStreams={
                                state.filter !== "streams" && state.query.trim().length === 0
                            }
                            forceExpand={state.filter !== "all" || state.query.trim().length > 0}
                            onSelect={(path) => {
                                setExplainMethod(undefined);
                                selectPath(path);
                            }}
                            root={treeRoot}
                            selectedPath={state.selectedPath}
                        />
                    </div>
                </aside>
                <div
                    aria-label="Resize object tree"
                    className={`explorer-splitter${dragging ? " dragging" : ""}`}
                    onPointerDown={onStartResize}
                    role="separator"
                />
                <section className="explorer-inspector-pane">
                    <div className="card explorer-inspector">
                        {!selectedNode ? (
                            <div className="explorer-inspector-body">
                                <div className="explorer-inspector-title-bar">
                                    <div>
                                        <div className="explorer-object-path">
                                            {mode === "overview" ||
                                            (mode === undefined && state.space.kind === "root")
                                                ? "Overview"
                                                : mode === "instances"
                                                  ? "Instances"
                                                  : state.space.label}
                                        </div>
                                        <p className="explorer-muted">
                                            {state.root.totalCount} objects ·{" "}
                                            {state.root.errorCount} issues ·{" "}
                                            {state.root.streamCount} streams
                                        </p>
                                    </div>
                                    {state.root.errorCount > 0 ? (
                                        <button
                                            className="explorer-exec-btn"
                                            onClick={() => explorer.setFilter("issues")}
                                            type="button"
                                        >
                                            Show {state.root.errorCount} issue(s)
                                        </button>
                                    ) : null}
                                </div>
                                {(() => {
                                    const ov = overviewState.overview;
                                    const readyCount = instancesState.instances.filter(
                                        (i) => i.snapshot.status === "ready",
                                    ).length;
                                    const alerts = ov ? overviewAlerts(ov) : [];
                                    const calls = ov ? overviewToolCalls(ov) : [];
                                    const pendingApprovals = new Map<string, number>(
                                        (ov?.instances ?? []).map((instance) => [
                                            String(instance.name),
                                            instance.pendingApprovals,
                                        ]),
                                    );
                                    return (
                                        <>
                                            <div className="explorer-summary-strip">
                                                <div className="explorer-summary-item">
                                                    <span className="explorer-summary-label">
                                                        Health
                                                    </span>
                                                    <span className="explorer-summary-value">
                                                        {ov?.health ?? "unknown"}
                                                    </span>
                                                </div>
                                                <div className="explorer-summary-item">
                                                    <span className="explorer-summary-label">
                                                        Instances
                                                    </span>
                                                    <span className="explorer-summary-value">
                                                        {readyCount} /{" "}
                                                        {instancesState.instances.length} ready
                                                    </span>
                                                </div>
                                                <div className="explorer-summary-item">
                                                    <span className="explorer-summary-label">
                                                        Pending approvals
                                                    </span>
                                                    <span className="explorer-summary-value">
                                                        {ov?.counts.pendingApprovals ?? 0}
                                                    </span>
                                                </div>
                                                <div className="explorer-summary-item">
                                                    <span className="explorer-summary-label">
                                                        Alerts
                                                    </span>
                                                    <span className="explorer-summary-value">
                                                        {alerts.length}
                                                    </span>
                                                </div>
                                            </div>
                                            <SystemResources
                                                system={ov?.controller.system}
                                                uptimeSeconds={ov?.controller.uptimeSeconds}
                                            />
                                            <div className="explorer-dashboard-actions">
                                                <button
                                                    className="explorer-btn primary"
                                                    onClick={() => selectPath("/instances")}
                                                    type="button"
                                                >
                                                    Manage instances
                                                </button>
                                                <button
                                                    className="explorer-btn"
                                                    onClick={() => selectPath("/extensions")}
                                                    type="button"
                                                >
                                                    Manage extensions
                                                </button>
                                                <a className="explorer-btn" href="#/audit">
                                                    Open audit
                                                </a>
                                            </div>
                                            {alerts.length > 0 ? (
                                                <section className="explorer-flat-section">
                                                    <div className="explorer-section-bar">
                                                        <h3 className="explorer-section-heading">
                                                            Active alerts
                                                        </h3>
                                                        <span className="explorer-muted">
                                                            {alerts.length} active
                                                        </span>
                                                    </div>
                                                    <div className="explorer-alert-list">
                                                        {alerts.map((alert) => (
                                                            <a
                                                                className={`explorer-banner ${alert.severity === "critical" ? "deny" : "warn"}`}
                                                                href={overviewAlertRoute(
                                                                    alert.kind,
                                                                )}
                                                                key={alert.id}
                                                            >
                                                                <strong>{alert.title}</strong>
                                                                <span>{alert.detail}</span>
                                                            </a>
                                                        ))}
                                                    </div>
                                                </section>
                                            ) : null}
                                            <div className="explorer-dashboard-grid">
                                                <section className="explorer-flat-section">
                                                    <div className="explorer-section-bar">
                                                        <a
                                                            className="explorer-section-heading explorer-section-link"
                                                            href="#/audit"
                                                        >
                                                            Recent tool calls
                                                        </a>
                                                        <a
                                                            className="explorer-link-btn"
                                                            href="#/audit"
                                                        >
                                                            Audit →
                                                        </a>
                                                    </div>
                                                    {calls.length === 0 ? (
                                                        <p className="explorer-empty-hint">
                                                            No recent activity.
                                                        </p>
                                                    ) : (
                                                        <div className="explorer-compact-list">
                                                            {calls.map((call) => (
                                                                <a
                                                                    className="explorer-compact-row explorer-compact-link"
                                                                    href={`#/audit/instance/${encodeURIComponent(call.instance)}/call/${encodeURIComponent(call.callId)}`}
                                                                    key={call.callId}
                                                                >
                                                                    <span>
                                                                        <span className="explorer-muted">
                                                                            {Format.relativeTime(
                                                                                call.completedAt ??
                                                                                    call.startedAt,
                                                                                now,
                                                                            )}
                                                                        </span>{" "}
                                                                        <strong>
                                                                            {call.instance}
                                                                        </strong>{" "}
                                                                        {call.toolName}
                                                                    </span>
                                                                    <span className="explorer-tag neutral">
                                                                        {call.status}
                                                                    </span>
                                                                </a>
                                                            ))}
                                                        </div>
                                                    )}
                                                </section>
                                                {mode === "instances" ? null : (
                                                    <section className="explorer-flat-section">
                                                        <div className="explorer-section-bar">
                                                            <h3 className="explorer-section-heading">
                                                                Instances
                                                            </h3>
                                                            <button
                                                                className="explorer-link-btn"
                                                                onClick={() =>
                                                                    selectPath("/instances")
                                                                }
                                                                type="button"
                                                            >
                                                                All →
                                                            </button>
                                                        </div>
                                                        {instancesState.instances.length === 0 ? (
                                                            <p className="explorer-empty-hint">
                                                                No instances configured yet.
                                                            </p>
                                                        ) : (
                                                            <div className="explorer-compact-list">
                                                                {instancesState.instances
                                                                    .slice(0, 6)
                                                                    .map((instance) => (
                                                                        <button
                                                                            className="explorer-compact-row explorer-compact-link"
                                                                            key={instance.name}
                                                                            onClick={() =>
                                                                                selectPath(
                                                                                    `/instances/${instance.name}`,
                                                                                )
                                                                            }
                                                                            type="button"
                                                                        >
                                                                            <span>
                                                                                <strong>
                                                                                    {instance.name}
                                                                                </strong>{" "}
                                                                                <span className="explorer-muted">
                                                                                    {
                                                                                        instance
                                                                                            .snapshot
                                                                                            .status
                                                                                    }{" "}
                                                                                    ·{" "}
                                                                                    {
                                                                                        instance
                                                                                            .snapshot
                                                                                            .connectionState
                                                                                    }
                                                                                </span>
                                                                                {(pendingApprovals.get(
                                                                                    instance.name,
                                                                                ) ?? 0) > 0 ? (
                                                                                    <span className="summary-pending-pill">
                                                                                        {pendingApprovals.get(
                                                                                            instance.name,
                                                                                        )}{" "}
                                                                                        pending
                                                                                    </span>
                                                                                ) : null}
                                                                            </span>
                                                                            <ChevronRightIcon
                                                                                size={16}
                                                                            />
                                                                        </button>
                                                                    ))}
                                                            </div>
                                                        )}
                                                    </section>
                                                )}
                                            </div>
                                        </>
                                    );
                                })()}
                                <ChildrenTable
                                    nodes={state.root.children}
                                    onSelect={(p) => selectPath(p)}
                                />
                            </div>
                        ) : !header && !isInstanceFolder ? (
                            <div className="explorer-inspector-body">
                                <Breadcrumbs
                                    crumbs={breadcrumbs}
                                    onBack={() => selectPath(undefined)}
                                    onSelect={(p) => selectPath(p)}
                                    rootLabel={state.space.label}
                                />
                                <div className="explorer-inspector-title-bar">
                                    <div className="explorer-object-path">{selectedNode.path}</div>
                                    <span className="explorer-tag neutral">
                                        {selectedNode.totalCount} objects
                                    </span>
                                </div>
                                <ChildrenTable
                                    nodes={selectedNode.children}
                                    onSelect={(p) => selectPath(p)}
                                />
                            </div>
                        ) : (
                            <>
                                <header className="explorer-inspector-head">
                                    <Breadcrumbs
                                        crumbs={breadcrumbs}
                                        onBack={() => selectPath(undefined)}
                                        onSelect={(p) => selectPath(p)}
                                        rootLabel={state.space.label}
                                    />
                                    <div className="explorer-inspector-title-bar">
                                        <div className="explorer-inspector-title-wrap">
                                            <span
                                                className={`explorer-dot lg ${header?.status ?? (selectedNode.errorCount > 0 ? "error" : "active")}`}
                                            />
                                            <div>
                                                <div className="explorer-object-path">
                                                    {selectedNode.path === "/instances"
                                                        ? "Instances"
                                                        : (header?.path ?? selectedNode.path)}
                                                </div>
                                                <div className="explorer-inspector-meta">
                                                    {header ? (
                                                        <>
                                                            <span title={header.definitionId}>
                                                                {formatDefinitionId(
                                                                    header.definitionId,
                                                                )}
                                                            </span>
                                                            <span>·</span>
                                                            <span>rev {header.revision}</span>
                                                            <button
                                                                className="explorer-tonal-btn sm explorer-mono"
                                                                onClick={() =>
                                                                    copyText("uuid", header.uuid)
                                                                }
                                                                title={`Copy UUID: ${header.uuid}`}
                                                                type="button"
                                                            >
                                                                {copiedKey === "uuid"
                                                                    ? "Copied"
                                                                    : header.uuid.slice(0, 8)}
                                                            </button>
                                                        </>
                                                    ) : (
                                                        <span>instance.runtime</span>
                                                    )}
                                                    {related.map((link) => (
                                                        <button
                                                            className="explorer-tonal-btn sm"
                                                            key={link.path}
                                                            onClick={() => selectPath(link.path)}
                                                            type="button"
                                                        >
                                                            {link.label} →
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        </div>
                                        <div className="explorer-inspector-badges">
                                            {state.stateSnapshot !== undefined ? (
                                                <button
                                                    className={`explorer-tonal-btn sm explorer-mono${rawOpen ? " active" : ""}`}
                                                    onClick={() => setRawOpen((v) => !v)}
                                                    type="button"
                                                >
                                                    {"{ } Raw"}
                                                </button>
                                            ) : null}
                                            {header ? (
                                                <>
                                                    <span className="explorer-tag accent">
                                                        {header.kind}
                                                    </span>
                                                    <span
                                                        className={`explorer-tag ${header.status === "active" ? "allow" : header.status === "error" ? "deny" : "neutral"}`}
                                                    >
                                                        {header.status}
                                                    </span>
                                                </>
                                            ) : (
                                                <span className="explorer-tag accent">
                                                    instance
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    <nav className="explorer-tabs" role="tablist">
                                        <button
                                            aria-controls="explorer-inspector-panel"
                                            aria-selected={tab === "overview"}
                                            className={`explorer-tab${tab === "overview" ? " active" : ""}`}
                                            onClick={() => setTab("overview")}
                                            role="tab"
                                            type="button"
                                        >
                                            Overview
                                        </button>
                                        {hasConfig ? (
                                            <button
                                                aria-controls="explorer-inspector-panel"
                                                aria-selected={tab === "config"}
                                                className={`explorer-tab${tab === "config" ? " active" : ""}`}
                                                onClick={() => setTab("config")}
                                                role="tab"
                                                type="button"
                                            >
                                                Config
                                            </button>
                                        ) : null}
                                        {hasStreamTab && !isStream ? (
                                            <button
                                                aria-controls="explorer-inspector-panel"
                                                aria-selected={tab === "stream"}
                                                className={`explorer-tab${tab === "stream" ? " active" : ""}`}
                                                onClick={() => setTab("stream")}
                                                role="tab"
                                                type="button"
                                            >
                                                Events / Logs
                                                {state.streamPath === effectiveStreamPath
                                                    ? ` (${streamEvents.length})`
                                                    : ""}
                                            </button>
                                        ) : null}
                                        {header ? (
                                            <>
                                                <button
                                                    aria-controls="explorer-inspector-panel"
                                                    aria-selected={tab === "methods"}
                                                    className={`explorer-tab${tab === "methods" ? " active" : ""}`}
                                                    onClick={() => setTab("methods")}
                                                    role="tab"
                                                    type="button"
                                                >
                                                    Methods ({methods.length})
                                                </button>
                                                <button
                                                    aria-controls="explorer-inspector-panel"
                                                    aria-selected={tab === "access"}
                                                    className={`explorer-tab${tab === "access" ? " active" : ""}`}
                                                    onClick={() => setTab("access")}
                                                    role="tab"
                                                    type="button"
                                                >
                                                    Access
                                                </button>
                                            </>
                                        ) : null}
                                    </nav>
                                </header>

                                <div
                                    className="explorer-inspector-body"
                                    id="explorer-inspector-panel"
                                    role="tabpanel"
                                >
                                    {state.detailLoading ? (
                                        <p className="explorer-muted">Loading object details…</p>
                                    ) : null}
                                    {state.detailError ? (
                                        <div className="explorer-banner deny" role="alert">
                                            {state.detailError}
                                        </div>
                                    ) : null}
                                    {rawOpen && state.stateSnapshot !== undefined ? (
                                        <div className="explorer-raw-drawer">
                                            <div className="explorer-try-head">
                                                <strong className="explorer-mono">
                                                    Raw Snapshot
                                                </strong>
                                                <button
                                                    className="explorer-tonal-btn sm"
                                                    onClick={() =>
                                                        copyText(
                                                            "json",
                                                            JSON.stringify(
                                                                state.stateSnapshot,
                                                                null,
                                                                2,
                                                            ),
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    {copiedKey === "json"
                                                        ? "Copied JSON"
                                                        : "Copy JSON"}
                                                </button>
                                            </div>
                                            <pre className="explorer-invoke-output">
                                                {JSON.stringify(state.stateSnapshot, null, 2)}
                                            </pre>
                                        </div>
                                    ) : null}
                                    {tab === "overview" ? (
                                        <div className="explorer-overview">
                                            {resolveExplorerOverviewRenderer(selectedNode)({
                                                activeSpace: state.space,
                                                detail: state.detail,
                                                disabled,
                                                explain: (p, m, as) => explorer.explain(p, m, as),
                                                explainMethod,
                                                initialInstanceTab:
                                                    instanceView === "connections"
                                                        ? "connections"
                                                        : undefined,
                                                invoke: (p, m, input, ws) =>
                                                    explorer.invoke(p, m, input, ws),
                                                navigate: (p, opts) => {
                                                    if (opts?.explainMethod) {
                                                        jumpExplain(p, opts.explainMethod);
                                                    } else {
                                                        setExplainMethod(undefined);
                                                        selectPath(p);
                                                    }
                                                },
                                                node: selectedNode,
                                                refresh: () => explorer.refresh(),
                                                root: state.root,
                                                spaces: state.spaces,
                                                store,
                                                stateError: state.stateError,
                                                stateSnapshot: state.stateSnapshot,
                                                stream: {
                                                    clear: () => explorer.clearStream(),
                                                    connected: state.streamConnected,
                                                    events: streamEvents,
                                                    gap: state.streamGap,
                                                    hasMore: state.streamHasMore,
                                                    loadOlder: () =>
                                                        void explorer.loadOlderStreamEvents(),
                                                    loadingMore: state.streamLoadingMore,
                                                    paused: state.pausedEvents !== undefined,
                                                    togglePause: () => explorer.toggleStreamPause(),
                                                },
                                            })}
                                        </div>
                                    ) : null}
                                    {tab === "config" && hasConfig && header ? (
                                        <MethodsPanel
                                            allowWorkspace={state.space.kind === "root"}
                                            disabled={disabled}
                                            methods={methods}
                                            mode="config"
                                            onInvoke={(method, input, workspace) =>
                                                explorer.invoke(
                                                    header.path,
                                                    method,
                                                    input,
                                                    workspace,
                                                )
                                            }
                                            path={header.path}
                                            stateSnapshot={state.stateSnapshot}
                                        />
                                    ) : null}
                                    {tab === "stream" && hasStreamTab ? (
                                        <StreamPanel
                                            connected={state.streamConnected}
                                            events={streamEvents}
                                            gap={state.streamGap}
                                            hasMore={state.streamHasMore}
                                            loadingMore={state.streamLoadingMore}
                                            onClear={() => explorer.clearStream()}
                                            onExplainAudit={jumpExplain}
                                            onLoadOlder={() =>
                                                void explorer.loadOlderStreamEvents()
                                            }
                                            onTogglePause={() => explorer.toggleStreamPause()}
                                            paused={state.pausedEvents !== undefined}
                                        />
                                    ) : null}
                                    {tab === "methods" && header ? (
                                        <MethodsPanel
                                            allowWorkspace={state.space.kind === "root"}
                                            disabled={disabled}
                                            methods={methods}
                                            mode="methods"
                                            onInvoke={(method, input, workspace) =>
                                                explorer.invoke(
                                                    header.path,
                                                    method,
                                                    input,
                                                    workspace,
                                                )
                                            }
                                            path={header.path}
                                        />
                                    ) : null}
                                    {tab === "access" && header ? (
                                        <AccessPanel
                                            activeSpace={state.space}
                                            defaultMethod={explainMethod}
                                            methods={methods}
                                            onExplain={(p, m, as) => explorer.explain(p, m, as)}
                                            path={header.path}
                                            spaces={state.spaces}
                                        />
                                    ) : null}
                                </div>
                            </>
                        )}
                    </div>
                </section>
            </div>
        </div>
    );
}

function SpaceCombobox({
    active,
    onChange,
    spaces,
}: {
    active: ExplorerSpaceOption;
    onChange(as?: string): void;
    spaces: readonly ExplorerSpaceOption[];
}) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!open) return;
        const onPointer = (e: PointerEvent) => {
            if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") setOpen(false);
        };
        document.addEventListener("pointerdown", onPointer);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("pointerdown", onPointer);
            document.removeEventListener("keydown", onKey);
        };
    }, [open]);

    const filtered = query.trim()
        ? spaces.filter((s) => s.label.toLowerCase().includes(query.trim().toLowerCase()))
        : spaces;

    return (
        <div className="explorer-combobox" ref={ref}>
            <button
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label="Object space"
                className="explorer-space-trigger"
                onClick={() => setOpen((v) => !v)}
                type="button"
            >
                <span className={`explorer-space-badge ${active.kind}`}>
                    {active.kind === "context" ? "ctx" : active.kind}
                </span>
                <span className="explorer-space-name">{active.label}</span>
                <svg aria-hidden="true" className="explorer-chevron-svg open" viewBox="0 0 16 16">
                    <path
                        d="M6 3.5 10.5 8 6 12.5"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.6"
                    />
                </svg>
            </button>
            {open ? (
                <div className="explorer-combobox-popover" role="listbox">
                    {spaces.length > 5 ? (
                        <div className="explorer-combobox-search">
                            <input
                                autoFocus
                                className="explorer-combobox-search-input"
                                onChange={(e) => setQuery(e.target.value)}
                                placeholder="Search spaces…"
                                type="search"
                                value={query}
                            />
                        </div>
                    ) : null}
                    <div className="explorer-combobox-list">
                        {filtered.map((s) => (
                            <button
                                aria-selected={s.id === active.id}
                                className={`explorer-combobox-item${s.id === active.id ? " active" : ""}`}
                                key={s.id}
                                onClick={() => {
                                    onChange(s.as);
                                    setOpen(false);
                                    setQuery("");
                                }}
                                role="option"
                                type="button"
                            >
                                <span className={`explorer-space-badge ${s.kind}`}>
                                    {s.kind === "context" ? "ctx" : s.kind}
                                </span>
                                <span className="explorer-space-name">{s.label}</span>
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

function Breadcrumbs({
    crumbs,
    onBack,
    onSelect,
    rootLabel,
}: {
    crumbs: readonly { label: string; path: string }[];
    onBack(): void;
    onSelect(path: string): void;
    rootLabel: string;
}) {
    return (
        <div className="explorer-breadcrumbs">
            <button className="explorer-back-btn" onClick={onBack} type="button">
                ← Tree
            </button>
            <button className="explorer-crumb-btn" onClick={onBack} type="button">
                {rootLabel}
            </button>
            {crumbs.map((c) => (
                <span className="explorer-crumb-part" key={c.path}>
                    <span className="explorer-crumb-sep">/</span>
                    <button
                        className="explorer-crumb-btn"
                        onClick={() => onSelect(c.path)}
                        type="button"
                    >
                        {c.label}
                    </button>
                </span>
            ))}
        </div>
    );
}

const PARTITION_DESCRIPTIONS: Readonly<Record<string, string>> = {
    "/artifacts": "Shared files, exports, and temporary download links",
    "/config": "Controller, instance, extension, network, and web settings",
    "/config/control": "Core controller daemon settings and runtime defaults",
    "/config/extensions": "Extension enablement, trust policy, and registry config",
    "/config/instances": "Per-instance workspace, security, and tool configuration",
    "/config/mcp": "MCP server connections and client settings",
    "/config/network": "Reverse tunnel, direct transport, and peer networking",
    "/config/web": "Web UI listener, CORS, and session settings",
    "/contexts": "Persistent workspaces and multi-turn execution contexts",
    "/control": "Controller health overview, server lifecycle, auth, and secrets",
    "/control/auth": "Access tokens, session credentials, and authentication policy",
    "/control/overview": "Live system summary, instance status, and active alerts",
    "/control/secret": "Encrypted secret vault and credential bindings",
    "/control/server": "Control daemon status, memory usage, restart, and shutdown",
    "/debug": "Runtime memory diagnostics, audit trail, leases, and projections",
    "/debug/audit": "Security and tool-call audit log stream",
    "/debug/leases": "Active capability revocation leases",
    "/debug/patches": "Loaded runtime hot-patches",
    "/debug/projection": "Object graph projection state and sync diagnostics",
    "/debug/runtime": "Process PID, uptime, and V8/RSS memory breakdown",
    "/extensions": "Installed extensions, versions, reload, and enable/disable controls",
    "/instances": "Managed worker instances, terminals, and process lifecycle",
    "/network": "Reverse invites, peer nodes, and direct transport endpoints",
    "/network/direct": "Direct transport listener, port, and SPKI fingerprint",
    "/network/peers": "Registered peer nodes and mesh connectivity",
    "/network/reverse": "Reverse tunnel invite codes and remote worker onboarding",
};

function ChildrenTable({
    nodes,
    onSelect,
}: {
    nodes: readonly ExplorerTreeNode[];
    onSelect(path: string): void;
}) {
    const visibleNodes = nodes.filter((child) => !isSubsidiaryStreamNode(child));
    return (
        <div className="explorer-table-wrap">
            <table className="explorer-table">
                <thead>
                    <tr>
                        <th>Partition</th>
                        <th>Kind</th>
                        <th>Status</th>
                        <th>Objects</th>
                    </tr>
                </thead>
                <tbody>
                    {visibleNodes.map((child) => {
                        const desc = PARTITION_DESCRIPTIONS[child.path];
                        return (
                            <tr
                                className="explorer-table-clickable"
                                key={child.path}
                                onKeyDown={(event) => {
                                    if (event.key !== "Enter" && event.key !== " ") return;
                                    event.preventDefault();
                                    onSelect(child.path);
                                }}
                                onClick={() => onSelect(child.path)}
                                tabIndex={0}
                            >
                                <td>
                                    <div className="explorer-cell-stack">
                                        <span className="explorer-mono">{child.path}</span>
                                        {desc ? (
                                            <span className="explorer-muted">{desc}</span>
                                        ) : null}
                                    </div>
                                </td>
                                <td>
                                    <span className="explorer-tag neutral">
                                        {child.header?.kind ?? "folder"}
                                    </span>
                                </td>
                                <td>
                                    {child.header ? (
                                        <span
                                            className={`explorer-tag ${child.header.status === "active" ? "allow" : child.header.status === "error" ? "deny" : "neutral"}`}
                                        >
                                            {child.header.status}
                                        </span>
                                    ) : child.errorCount > 0 ? (
                                        <span className="explorer-tag deny">
                                            {child.errorCount} error(s)
                                        </span>
                                    ) : (
                                        <span className="explorer-muted">—</span>
                                    )}
                                </td>
                                <td className="explorer-mono">{child.totalCount}</td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

function DiffList({
    items,
    label,
    onPick,
}: {
    items: readonly { readonly path: string; readonly status: string }[];
    label: string;
    onPick(path: string): void;
}) {
    return (
        <div className="explorer-diff-col">
            <strong>{label}</strong>
            {items.length === 0 ? (
                <span className="explorer-muted">None</span>
            ) : (
                <div className="explorer-diff-items">
                    {items.map((item) => (
                        <button
                            className="explorer-crumb-btn explorer-mono"
                            key={item.path}
                            onClick={() => onPick(item.path)}
                            type="button"
                        >
                            {item.path}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
