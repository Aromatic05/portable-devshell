import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
    createObjectClient,
    Format,
    Input,
    type ObjectClient,
    type OperationalOverviewSystem,
} from "@portable-devshell/shared";

import "./explorer.css";

import { useDomainSnapshot, useWebDomains } from "../../../app/domain/Context.js";
import type { WebRoute } from "../../../app/Route.js";
import { overviewAlertRoute, overviewAlerts, overviewToolCalls } from "../../ReadModel.js";
import { useNow } from "../../Clock.js";
import { ChevronRightIcon } from "../../component/Icons.js";
import { ConnectDevicePanel } from "../../component/ConnectDevicePanel.js";
import { SystemResources } from "../../component/SystemResources.js";
import { Connections } from "../Connections.js";
import { InstanceCreate } from "../InstancesCreate.js";
import type { WebStore } from "../../../state/Store.js";
import {
    attachedLogsPath,
    attachedStreamPath,
    buildExplorerSpaces,
    findExplorerNode,
    isSubsidiaryNode,
    parentInstanceLogsPath,
    relatedExplorerPaths,
    type ExplorerFilter,
    type ExplorerSpaceOption,
    type ExplorerTreeNode,
} from "./model/Tree.js";
import { ExplorerViewModel, type ExplorerProjectionDiff } from "./model/ViewModel.js";
import { ConfigEditorView } from "./renderer/ConfigEditor.js";
import { InstanceLogsView } from "./renderer/PartitionRenderers.js";
import {
    hasCustomOverviewRenderer,
    resolveExplorerOverviewRenderer,
    type ExplorerNodeContext,
} from "./renderer/Registry.js";
import { AccessPanel } from "./shell/AccessPanel.js";
import { ExplorerTree } from "./shell/ExplorerTree.js";
import { MethodsPanel } from "./shell/MethodsPanel.js";
import { ChevronIcon, CopyButton, StatusTag, SummaryStrip } from "./shell/Primitives.js";
import { StreamPanel } from "./shell/StreamPanel.js";

type InspectorTab = "access" | "config" | "connections" | "methods" | "overview" | "stream";

const TREE_WIDTH_KEY = "portable-devshell.explorer.treeWidth";

function createUnavailableObjectClient(
    getInstances: () => readonly {
        readonly enabled?: boolean;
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
                    definitionId: "control.instances",
                    kind: "collection" as const,
                    path: "/instances",
                    revision: 0,
                    status: "active" as const,
                    uuid: "instances",
                },
                ...getInstances().map((instance) => ({
                    definitionId: "instance-bundle",
                    kind: "state" as const,
                    path: `/instances/${instance.name}`,
                    revision: 0,
                    status:
                        instance.enabled === false ? ("disabled" as const) : ("active" as const),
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

function isVirtualObjectFolder(node: ExplorerTreeNode): boolean {
    return (
        !node.header &&
        (/^\/instances(?:\/[^/]+)?$/u.test(node.path) ||
            /^\/extensions\/[^/]+$/u.test(node.path) ||
            node.path === "/contexts")
    );
}

export function ExplorerPage({
    disabled,
    instanceView,
    navigate,
    route,
    store,
}: {
    disabled?: boolean;
    instanceView?: "config" | "connections";
    navigate(route: WebRoute): boolean | void;
    route?: Extract<WebRoute, { page: "explorer" }>;
    store: WebStore;
}) {
    const domains = useWebDomains();
    const serverState = useDomainSnapshot(domains.server);
    const overviewState = useDomainSnapshot(domains.overview);
    const instancesState = useDomainSnapshot(domains.instances);
    const contextState = useDomainSnapshot(domains.context);
    const prevServerStatusRef = useRef(serverState.status);
    const instancesRef = useRef(instancesState.instances);
    instancesRef.current = instancesState.instances;
    const explorer = useMemo(
        () =>
            new ExplorerViewModel(
                domains.objects ??
                    (domains.endpoint === undefined
                        ? createUnavailableObjectClient(() => instancesRef.current)
                        : createObjectClient(domains.endpoint)),
            ),
        [domains.endpoint, domains.objects],
    );
    const state = useDomainSnapshot(explorer);
    const [runtimeMetrics, setRuntimeMetrics] = useState<
        { readonly system?: OperationalOverviewSystem; readonly uptimeSeconds?: number } | undefined
    >(undefined);
    const [tab, setTab] = useState<InspectorTab>("overview");
    const [explainMethod, setExplainMethod] = useState<string | undefined>(undefined);
    const [rawOpen, setRawOpen] = useState(false);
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
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const [mobilePane, setMobilePane] = useState<"overview" | "tree">("overview");
    const searchInputRef = useRef<HTMLInputElement>(null);
    const connectCloseRef = useRef<(() => void) | undefined>(undefined);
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

    useEffect(() => () => explorer.close(), [explorer]);

    useEffect(() => {
        explorer.setSpaces(buildExplorerSpaces(instancesState.instances, contextState.contexts));
    }, [contextState.contexts, explorer, instancesState.instances]);

    useEffect(() => {
        void explorer.syncRoute(route?.space || undefined, route?.path);
    }, [explorer, route?.path, route?.space]);

    useEffect(() => {
        if (state.selectedPath !== undefined || state.space.kind !== "root") return;
        let active = true;
        void explorer
            .invoke("/debug/runtime", "get", {})
            .then((res) => {
                if (!active || !Input.isRecord(res)) return;
                setRuntimeMetrics({
                    system: Input.isRecord(res.system)
                        ? (res.system as unknown as OperationalOverviewSystem)
                        : undefined,
                    uptimeSeconds:
                        typeof res.uptimeSeconds === "number" ? res.uptimeSeconds : undefined,
                });
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [explorer, serverState.status, state.selectedPath, state.space.kind]);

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
    const isLogsNode = header?.definitionId === "instance.logs";
    const isInstanceNode = Boolean(
        selectedNode &&
        selectedNode.path !== "/instances/workspace-envs" &&
        /^\/instances\/[^/]+$/u.test(selectedNode.path),
    );
    const virtualFolder = selectedNode ? isVirtualObjectFolder(selectedNode) : false;
    const linkedStreamPath =
        selectedNode && !isStream ? attachedStreamPath(state.root, selectedNode.path) : undefined;
    const linkedLogsPath =
        selectedNode && !isLogsNode ? attachedLogsPath(state.root, selectedNode.path) : undefined;
    const parentLogsPath =
        selectedNode && !isInstanceNode && !isLogsNode
            ? parentInstanceLogsPath(state.root, selectedNode.path)
            : undefined;
    const effectiveStreamPath = isStream ? header?.path : linkedStreamPath;
    const effectiveLogsPath = linkedLogsPath ?? parentLogsPath;
    const hasStreamOrLogsTab = Boolean(
        (!isStream && linkedStreamPath) || (!isLogsNode && effectiveLogsPath),
    );
    const visibleChildren = selectedNode
        ? selectedNode.children.filter((c) => !isSubsidiaryNode(c))
        : [];
    const isMethodFirstCapability = Boolean(
        selectedNode &&
        header &&
        !hasCustomOverviewRenderer(selectedNode) &&
        header.kind === "capability" &&
        methods.length > 0 &&
        visibleChildren.length === 0 &&
        state.stateSnapshot === undefined,
    );

    const selectedPath = selectedNode?.path;
    const headerPath = header?.path;
    const headerKind = header?.kind;

    useEffect(() => {
        setRawOpen(false);
        if (!headerPath && !virtualFolder) {
            setTab("overview");
            return;
        }
        if (headerKind === "stream" || isLogsNode) {
            setTab("overview");
            return;
        }
        if (explainMethod !== undefined) {
            setTab("access");
            return;
        }
        if (isInstanceNode && instanceView === "connections") {
            setTab("connections");
            return;
        }
        setTab(isMethodFirstCapability ? "methods" : "overview");
    }, [
        explainMethod,
        headerKind,
        headerPath,
        instanceView,
        isInstanceNode,
        isLogsNode,
        isMethodFirstCapability,
        selectedPath,
        virtualFolder,
    ]);

    useEffect(() => {
        if (
            (tab === "stream" && !hasStreamOrLogsTab) ||
            (tab === "config" && !hasConfig && !isInstanceNode) ||
            (tab === "connections" && !isInstanceNode) ||
            (tab === "overview" && isMethodFirstCapability)
        ) {
            setTab(isMethodFirstCapability ? "methods" : "overview");
        }
    }, [hasConfig, hasStreamOrLogsTab, isInstanceNode, isMethodFirstCapability, tab]);

    useEffect(() => {
        const prev = prevServerStatusRef.current;
        prevServerStatusRef.current = serverState.status;
        if (prev !== "online" && serverState.status === "online") {
            void explorer.reconnect();
        }
    }, [explorer, serverState.status]);

    useEffect(() => {
        if (tab === "stream" && effectiveStreamPath) {
            void explorer.openStream(effectiveStreamPath);
        } else if (!isStream) {
            explorer.closeNodeStream();
        }
    }, [explorer, effectiveStreamPath, isStream, tab]);

    const onStartResize = (e: React.PointerEvent) => {
        e.preventDefault();
        setDragging(true);
        const startX = e.clientX;
        const startWidth = treeWidth;
        let latestWidth = startWidth;
        const onMove = (ev: PointerEvent) => {
            latestWidth = Math.min(520, Math.max(260, startWidth + ev.clientX - startX));
            setTreeWidth(latestWidth);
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

    const selectPath = (path?: string, space = state.space.as) => {
        const next: WebRoute = {
            page: "explorer",
            ...(space === undefined ? {} : { space }),
            ...(path === undefined ? {} : { path }),
        };
        if (navigate(next) === false) return;
        void explorer.select(path);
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
    const related =
        header || virtualFolder ? relatedExplorerPaths(state.root, selectedNode!.path) : [];
    const breadcrumbs = selectedNode
        ? selectedNode.path
              .split("/")
              .filter(Boolean)
              .map((seg, idx, arr) => ({
                  label: seg,
                  path: `/${arr.slice(0, idx + 1).join("/")}`,
              }))
        : [];

    const showDiagnostics = inspectorOpen || state.space.kind !== "root" || diffOpen;
    const pageHeading = state.space.kind === "root" ? "Explorer" : state.space.label;
    const treeRoot = state.filteredRoot;
    const nodeStatuses = useMemo(() => {
        const map = new Map<string, string>();
        for (const inst of instancesState.instances) {
            map.set(
                `/instances/${inst.name}`,
                inst.enabled === false ? "disabled" : inst.snapshot.status,
            );
        }
        return map;
    }, [instancesState.instances]);

    const openConnectDevice = () => {
        setConnectingDevice(true);
        setCreating(false);
    };

    const openNewInstance = () => {
        setCreating(true);
        setConnectingDevice(false);
        setCreateNotice(undefined);
    };

    const makeNodeContext = (node: ExplorerTreeNode): ExplorerNodeContext => ({
        activeSpace: state.space,
        detail: state.detail,
        disabled,
        explain: (p, m, as) => explorer.explain(p, m, as),
        explainMethod,
        invoke: (p, m, input, ws) => explorer.invoke(p, m, input, ws),
        navigate: (p, opts) => {
            if (opts?.explainMethod) {
                jumpExplain(p, opts.explainMethod);
            } else {
                setExplainMethod(undefined);
                selectPath(p);
            }
        },
        navigateRoute: (next) => {
            navigate(next);
        },
        node,
        onConnectDevice: openConnectDevice,
        onNewInstance: openNewInstance,
        refresh: () => explorer.refresh(),
        root: state.root,
        spaces: state.spaces,
        stateError: state.stateError,
        stateSnapshot: state.stateSnapshot,
        store,
        stream: {
            clear: () => explorer.clearStream(),
            connected: state.streamConnected,
            events: streamEvents,
            gap: state.streamGap,
            hasMore: state.streamHasMore,
            loadOlder: () => void explorer.loadOlderStreamEvents(),
            loadingMore: state.streamLoadingMore,
            paused: state.pausedEvents !== undefined,
            togglePause: () => explorer.toggleStreamPause(),
        },
    });

    const ov = overviewState.overview;
    const readyCount = instancesState.instances.filter((i) => i.snapshot.status === "ready").length;
    const alerts = ov ? overviewAlerts(ov) : [];
    const calls = ov ? overviewToolCalls(ov) : [];
    const pendingApprovals = new Map<string, number>(
        (ov?.instances ?? []).map((instance) => [String(instance.name), instance.pendingApprovals]),
    );

    const canonicalNodePath = selectedNode ? (header?.path ?? selectedNode.path) : undefined;
    const nodeHeading = selectedNode
        ? formatNodeHeading(selectedNode.path, selectedNode.name, header?.path)
        : undefined;

    return (
        <div
            className={`explorer-page${selectedNode ? " has-selection" : ""}${!selectedNode && mobilePane === "tree" ? " mobile-show-tree" : ""}`}
        >
            <div className="explorer-perspective-bar">
                <div className="explorer-perspective-primary">
                    <h1 className="explorer-page-title">{pageHeading}</h1>
                    {showDiagnostics ? (
                        <SpaceCombobox
                            active={state.space}
                            onChange={(as) => selectPath(undefined, as)}
                            spaces={state.spaces}
                        />
                    ) : null}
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
                    <div aria-label="Object filters" className="explorer-chips" role="group">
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
                    {showDiagnostics && state.revision !== undefined ? (
                        <span
                            className="explorer-rev-pill"
                            title={`Object tree revision ${state.revision} · policyEpoch=${state.policyEpoch ?? 0}`}
                        >
                            rev {state.revision}
                        </span>
                    ) : null}
                    {showDiagnostics ? (
                        <button
                            className={`explorer-toggle-chip${diffOpen ? " active" : ""}`}
                            onClick={() => {
                                setDiffOpen((prev) => {
                                    const next = !prev;
                                    if (next && diffLeft === diffRight && state.spaces.length > 1) {
                                        setDiffLeft(state.spaces[0]?.as ?? "");
                                        setDiffRight(state.spaces[1]?.as ?? "");
                                    }
                                    return next;
                                });
                            }}
                            title="Compare visible objects across two spaces"
                            type="button"
                        >
                            Compare Spaces
                        </button>
                    ) : null}
                    <button
                        aria-pressed={showDiagnostics}
                        className={`explorer-toggle-chip${showDiagnostics ? " active" : ""}`}
                        onClick={() => {
                            setInspectorOpen((prev) => {
                                const next = !prev;
                                if (!next) setDiffOpen(false);
                                return next;
                            });
                        }}
                        title="Toggle space selector, revision, diff, and object UUID diagnostics"
                        type="button"
                    >
                        Inspector
                    </button>
                    <button
                        className="explorer-tonal-btn"
                        disabled={state.loading}
                        onClick={() => void explorer.refresh()}
                        type="button"
                    >
                        {state.loading ? "…" : "Refresh"}
                    </button>
                </div>
            </div>

            {!selectedNode ? (
                <div aria-label="Mobile view switcher" className="explorer-mobile-switcher">
                    <button
                        aria-pressed={mobilePane === "overview"}
                        className={`explorer-toggle-chip${mobilePane === "overview" ? " active" : ""}`}
                        onClick={() => setMobilePane("overview")}
                        type="button"
                    >
                        Overview
                    </button>
                    <button
                        aria-pressed={mobilePane === "tree"}
                        className={`explorer-toggle-chip${mobilePane === "tree" ? " active" : ""}`}
                        onClick={() => setMobilePane("tree")}
                        type="button"
                    >
                        Object Tree ({state.root.totalCount})
                    </button>
                </div>
            ) : null}

            {connectingDevice ? (
                <ExplorerModal
                    label="Connect a device"
                    onClose={() => {
                        if (connectCloseRef.current) connectCloseRef.current();
                        else setConnectingDevice(false);
                    }}
                >
                    <ConnectDevicePanel
                        closeRequestRef={connectCloseRef}
                        disabled={Boolean(disabled)}
                        onClose={() => setConnectingDevice(false)}
                        store={store}
                    />
                </ExplorerModal>
            ) : null}
            {creating ? (
                <ExplorerModal label="Create an instance" onClose={() => setCreating(false)}>
                    <InstanceCreate
                        disabled={Boolean(disabled)}
                        onCancel={() => setCreating(false)}
                        onCreated={(enrollment) => {
                            setCreating(false);
                            setCreateNotice(enrollment ?? "Instance created successfully.");
                        }}
                        store={store}
                    />
                </ExplorerModal>
            ) : null}
            {createNotice !== undefined ? (
                <div className="card notice explorer-enrollment-notice" role="status">
                    <div className="explorer-section-bar">
                        <strong>Instance enrollment</strong>
                        <div className="explorer-action-row">
                            <CopyButton
                                className="explorer-link-btn"
                                copiedLabel="Copied"
                                label="Copy command"
                                value={createNotice.split("\n", 1)[0] ?? createNotice}
                            />
                            <button
                                className="explorer-link-btn"
                                onClick={() => setCreateNotice(undefined)}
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
            ) : null}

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
                        <div className="explorer-sidebar-header-actions">
                            {selectedNode ? (
                                <button
                                    className="explorer-link-btn"
                                    onClick={() => {
                                        setMobilePane("overview");
                                        selectPath(undefined);
                                    }}
                                    type="button"
                                >
                                    Overview
                                </button>
                            ) : null}
                            <span className="explorer-sidebar-space" title={state.space.label}>
                                {state.space.label}
                            </span>
                        </div>
                    </div>
                    <div className="explorer-tree-scroll">
                        <ExplorerTree
                            foldSubsidiaryStreams={
                                state.filter !== "streams" && state.query.trim().length === 0
                            }
                            forceExpand={state.filter !== "all" || state.query.trim().length > 0}
                            nodeStatuses={nodeStatuses}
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
                                        <h2 className="explorer-object-path">
                                            {state.space.kind === "root"
                                                ? "Overview"
                                                : state.space.label}
                                        </h2>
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
                                {state.space.kind !== "root" ? (
                                    <>
                                        <SummaryStrip
                                            items={[
                                                {
                                                    label: "Space",
                                                    mono: true,
                                                    value: state.space.label,
                                                },
                                                {
                                                    label: "Visible Objects",
                                                    value: state.root.totalCount,
                                                },
                                                {
                                                    label: "Streams / Logs",
                                                    value: state.root.streamCount,
                                                },
                                                { label: "Issues", value: state.root.errorCount },
                                            ]}
                                        />
                                        <ChildrenTable
                                            nodes={state.root.children}
                                            onSelect={(p) => selectPath(p)}
                                        />
                                    </>
                                ) : (
                                    <>
                                        <SummaryStrip
                                            items={[
                                                { label: "Health", value: ov?.health ?? "unknown" },
                                                {
                                                    label: "Instances",
                                                    value: `${readyCount} / ${instancesState.instances.length} ready`,
                                                },
                                                {
                                                    label: "Pending approvals",
                                                    value: ov?.counts.pendingApprovals ?? 0,
                                                },
                                                { label: "Alerts", value: alerts.length },
                                            ]}
                                        />
                                        <SystemResources
                                            system={runtimeMetrics?.system ?? ov?.controller.system}
                                            uptimeSeconds={
                                                runtimeMetrics?.uptimeSeconds ??
                                                ov?.controller.uptimeSeconds
                                            }
                                        />
                                        <div className="explorer-dashboard-actions">
                                            <button
                                                className="explorer-btn primary"
                                                disabled={disabled || creating || connectingDevice}
                                                onClick={openNewInstance}
                                                type="button"
                                            >
                                                New instance
                                            </button>
                                            <button
                                                className="explorer-btn"
                                                disabled={disabled || creating || connectingDevice}
                                                onClick={openConnectDevice}
                                                type="button"
                                            >
                                                Connect device
                                            </button>
                                            <button
                                                className="explorer-btn"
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
                                                            href={overviewAlertRoute(alert.kind)}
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
                                                    <h3 className="explorer-section-heading">
                                                        <a
                                                            className="explorer-section-link"
                                                            href="#/audit"
                                                        >
                                                            Recent tool calls
                                                        </a>
                                                    </h3>
                                                    <a className="explorer-link-btn" href="#/audit">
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
                                                                    <strong>{call.instance}</strong>{" "}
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
                                            <section className="explorer-flat-section">
                                                <div className="explorer-section-bar">
                                                    <h3 className="explorer-section-heading">
                                                        Instances
                                                    </h3>
                                                    <button
                                                        className="explorer-link-btn"
                                                        onClick={() => selectPath("/instances")}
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
                                                                                instance.snapshot
                                                                                    .status
                                                                            }{" "}
                                                                            ·{" "}
                                                                            {
                                                                                instance.snapshot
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
                                                                    <ChevronRightIcon size={16} />
                                                                </button>
                                                            ))}
                                                    </div>
                                                )}
                                            </section>
                                        </div>
                                        <details className="explorer-collapsible-section">
                                            <summary className="explorer-collapsible-summary">
                                                <span>
                                                    Object Tree Partitions (
                                                    {state.root.children.length})
                                                </span>
                                                <span className="explorer-muted">
                                                    Browse root namespaces directly
                                                </span>
                                            </summary>
                                            <div className="explorer-collapsible-body">
                                                <ChildrenTable
                                                    nodes={state.root.children}
                                                    onSelect={(p) => selectPath(p)}
                                                />
                                            </div>
                                        </details>
                                    </>
                                )}
                            </div>
                        ) : !header && !virtualFolder ? (
                            <div className="explorer-inspector-body">
                                <Breadcrumbs
                                    crumbs={breadcrumbs}
                                    onBack={() => {
                                        setMobilePane("tree");
                                        selectPath(undefined);
                                    }}
                                    onHome={() => {
                                        setMobilePane("overview");
                                        selectPath(undefined);
                                    }}
                                    onSelect={(p) => selectPath(p)}
                                    rootLabel={state.space.label}
                                />
                                <div className="explorer-inspector-title-bar">
                                    <div>
                                        <h2 className="explorer-object-path">{nodeHeading}</h2>
                                        {nodeHeading !== selectedNode.path ? (
                                            <code className="explorer-object-path-sub">
                                                {selectedNode.path}
                                            </code>
                                        ) : null}
                                        {describeExplorerNode(selectedNode.path) ? (
                                            <p className="explorer-object-desc">
                                                {describeExplorerNode(selectedNode.path)}
                                            </p>
                                        ) : null}
                                    </div>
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
                                    <div className="explorer-head-top-row">
                                        <Breadcrumbs
                                            crumbs={breadcrumbs}
                                            onBack={() => {
                                                setMobilePane("tree");
                                                selectPath(undefined);
                                            }}
                                            onHome={() => {
                                                setMobilePane("overview");
                                                selectPath(undefined);
                                            }}
                                            onSelect={(p) => selectPath(p)}
                                            rootLabel={state.space.label}
                                        />
                                        <div className="explorer-inspector-meta">
                                            {showDiagnostics ? (
                                                header ? (
                                                    <>
                                                        <span title={header.definitionId}>
                                                            {formatDefinitionId(
                                                                header.definitionId,
                                                            )}
                                                        </span>
                                                        <span>·</span>
                                                        <span>rev {header.revision}</span>
                                                        <CopyButton
                                                            className="explorer-meta-copy explorer-mono"
                                                            label={header.uuid.slice(0, 8)}
                                                            title={`Copy UUID: ${header.uuid}`}
                                                            value={header.uuid}
                                                        />
                                                    </>
                                                ) : (
                                                    <span>
                                                        {selectedNode.path.startsWith(
                                                            "/extensions/",
                                                        )
                                                            ? "extension"
                                                            : "instance-bundle"}
                                                    </span>
                                                )
                                            ) : null}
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
                                    <div className="explorer-inspector-title-bar">
                                        <div className="explorer-inspector-title-wrap">
                                            <span
                                                className={`explorer-dot lg ${header?.status ?? (selectedNode.errorCount > 0 ? "error" : "active")}`}
                                            />
                                            <div>
                                                <div className="explorer-object-heading-row">
                                                    <h2 className="explorer-object-path">
                                                        {nodeHeading}
                                                    </h2>
                                                    {canonicalNodePath &&
                                                    nodeHeading !== canonicalNodePath ? (
                                                        <code className="explorer-object-path-sub">
                                                            {canonicalNodePath}
                                                        </code>
                                                    ) : null}
                                                </div>
                                                {describeExplorerNode(selectedNode.path) ? (
                                                    <p className="explorer-object-desc">
                                                        {describeExplorerNode(selectedNode.path)}
                                                    </p>
                                                ) : null}
                                            </div>
                                        </div>
                                        <div className="explorer-inspector-badges">
                                            {state.stateSnapshot !== undefined ? (
                                                <button
                                                    className={`explorer-meta-copy explorer-mono${rawOpen ? " active" : ""}`}
                                                    onClick={() => setRawOpen((v) => !v)}
                                                    type="button"
                                                >
                                                    {"{ } Raw"}
                                                </button>
                                            ) : null}
                                            {state.detail?.disabledMaintenanceFacet ? (
                                                <span className="explorer-tag warn">
                                                    maintenance only
                                                </span>
                                            ) : null}
                                            {header ? (
                                                <>
                                                    <span className="explorer-tag neutral">
                                                        {header.kind}
                                                    </span>
                                                    <StatusTag status={header.status} />
                                                </>
                                            ) : (
                                                <span className="explorer-tag neutral">
                                                    {selectedNode.path.startsWith("/extensions/")
                                                        ? "extension"
                                                        : "instance"}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    <nav
                                        aria-label={
                                            isInstanceNode ? "Instance sections" : "Object sections"
                                        }
                                        className="explorer-tabs"
                                        role="tablist"
                                    >
                                        {!isMethodFirstCapability ? (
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
                                        ) : null}
                                        {isInstanceNode ? (
                                            <>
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
                                                <button
                                                    aria-controls="explorer-inspector-panel"
                                                    aria-selected={tab === "connections"}
                                                    className={`explorer-tab${tab === "connections" ? " active" : ""}`}
                                                    onClick={() => setTab("connections")}
                                                    role="tab"
                                                    type="button"
                                                >
                                                    Connections
                                                </button>
                                            </>
                                        ) : hasConfig ? (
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
                                        {isMethodFirstCapability ? (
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
                                        ) : null}
                                        {hasStreamOrLogsTab ? (
                                            <button
                                                aria-controls="explorer-inspector-panel"
                                                aria-selected={tab === "stream"}
                                                className={`explorer-tab${tab === "stream" ? " active" : ""}`}
                                                onClick={() => setTab("stream")}
                                                role="tab"
                                                type="button"
                                            >
                                                {effectiveLogsPath && !linkedStreamPath
                                                    ? "Logs"
                                                    : "Events / Logs"}
                                                {linkedStreamPath &&
                                                state.streamPath === effectiveStreamPath
                                                    ? ` (${streamEvents.length})`
                                                    : ""}
                                            </button>
                                        ) : null}
                                        {header ? (
                                            <>
                                                <span
                                                    aria-hidden="true"
                                                    className="explorer-tab-sep"
                                                />
                                                {!isMethodFirstCapability ? (
                                                    <button
                                                        aria-controls="explorer-inspector-panel"
                                                        aria-selected={tab === "methods"}
                                                        className={`explorer-tab secondary${tab === "methods" ? " active" : ""}`}
                                                        onClick={() => setTab("methods")}
                                                        role="tab"
                                                        type="button"
                                                    >
                                                        Methods ({methods.length})
                                                    </button>
                                                ) : null}
                                                <button
                                                    aria-controls="explorer-inspector-panel"
                                                    aria-selected={tab === "access"}
                                                    className={`explorer-tab secondary${tab === "access" ? " active" : ""}`}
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
                                                <CopyButton
                                                    copiedLabel="Copied JSON"
                                                    label="Copy JSON"
                                                    value={JSON.stringify(
                                                        state.stateSnapshot,
                                                        null,
                                                        2,
                                                    )}
                                                />
                                            </div>
                                            <pre className="explorer-invoke-output">
                                                {JSON.stringify(state.stateSnapshot, null, 2)}
                                            </pre>
                                        </div>
                                    ) : null}
                                    {tab === "overview" && !isMethodFirstCapability ? (
                                        <div className="explorer-overview" key={selectedNode.path}>
                                            {resolveExplorerOverviewRenderer(selectedNode)(
                                                makeNodeContext(selectedNode),
                                            )}
                                        </div>
                                    ) : null}
                                    {tab === "config" && isInstanceNode ? (
                                        <ConfigEditorView
                                            ctx={makeNodeContext(selectedNode)}
                                            targetPath={`/config/instances/${selectedNode.name}`}
                                        />
                                    ) : null}
                                    {tab === "connections" && isInstanceNode ? (
                                        <Connections
                                            disabled={Boolean(disabled)}
                                            instance={selectedNode.name}
                                            store={store}
                                        />
                                    ) : null}
                                    {(tab === "config" && !isInstanceNode && hasConfig && header) ||
                                    (tab === "methods" && header) ? (
                                        <MethodsPanel
                                            allowWorkspace={state.space.kind === "root"}
                                            disabled={disabled}
                                            methods={methods}
                                            mode={tab === "config" ? "config" : "methods"}
                                            onInvoke={(method, input, workspace) =>
                                                explorer.invoke(
                                                    header.path,
                                                    method,
                                                    input,
                                                    workspace,
                                                )
                                            }
                                            path={header.path}
                                            stateSnapshot={
                                                tab === "config" ? state.stateSnapshot : undefined
                                            }
                                        />
                                    ) : null}
                                    {tab === "stream" && hasStreamOrLogsTab ? (
                                        effectiveLogsPath && !linkedStreamPath ? (
                                            <InstanceLogsView
                                                ctx={makeNodeContext(selectedNode)}
                                                defaultQuery={
                                                    parentLogsPath ? selectedNode.name : undefined
                                                }
                                                path={effectiveLogsPath}
                                            />
                                        ) : (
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
                                        )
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

function ExplorerModal({
    children,
    label,
    onClose,
}: {
    children: ReactNode;
    label: string;
    onClose(): void;
}) {
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            onCloseRef.current();
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);

    return (
        <div
            aria-label={label}
            aria-modal="true"
            className="explorer-modal-backdrop"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
            role="dialog"
        >
            <div className="explorer-modal-dialog">{children}</div>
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
    const [activeIndex, setActiveIndex] = useState(0);
    const ref = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    const filtered = query.trim()
        ? spaces.filter((s) => s.label.toLowerCase().includes(query.trim().toLowerCase()))
        : spaces;

    useEffect(() => {
        if (!open) return;
        const idx = filtered.findIndex((s) => s.id === active.id);
        setActiveIndex(idx >= 0 ? idx : 0);
    }, [active.id, filtered.length, open]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (e: PointerEvent) => {
            if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
        };
        document.addEventListener("pointerdown", onPointer);
        return () => {
            document.removeEventListener("pointerdown", onPointer);
        };
    }, [open]);

    const commitSelection = (option: ExplorerSpaceOption | undefined) => {
        if (!option) return;
        onChange(option.as);
        setOpen(false);
        setQuery("");
        triggerRef.current?.focus();
    };

    const handleListKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === "Escape") {
            e.preventDefault();
            setOpen(false);
            triggerRef.current?.focus();
            return;
        }
        if (filtered.length === 0) return;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIndex((prev) => (prev + 1) % filtered.length);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
        } else if (e.key === "Home") {
            e.preventDefault();
            setActiveIndex(0);
        } else if (e.key === "End") {
            e.preventDefault();
            setActiveIndex(filtered.length - 1);
        } else if (e.key === "Enter") {
            e.preventDefault();
            commitSelection(filtered[activeIndex]);
        }
    };

    return (
        <div
            className="explorer-combobox"
            onKeyDown={open ? handleListKeyDown : undefined}
            ref={ref}
        >
            <button
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label="Object space"
                className="explorer-space-trigger"
                onClick={() => setOpen((v) => !v)}
                onKeyDown={(e) => {
                    if (open) return;
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        setOpen(true);
                    }
                }}
                ref={triggerRef}
                type="button"
            >
                <span className={`explorer-space-badge ${active.kind}`}>
                    {active.kind === "context" ? "ctx" : active.kind}
                </span>
                <span className="explorer-space-name">{active.label}</span>
                <ChevronIcon open={open} />
            </button>
            {open ? (
                <div
                    aria-activedescendant={
                        filtered[activeIndex]
                            ? `explorer-space-opt-${filtered[activeIndex]!.id}`
                            : undefined
                    }
                    className="explorer-combobox-popover"
                    role="listbox"
                    tabIndex={spaces.length > 5 ? undefined : -1}
                >
                    {spaces.length > 5 ? (
                        <div className="explorer-combobox-search">
                            <input
                                autoFocus
                                className="explorer-combobox-search-input"
                                onChange={(e) => {
                                    setQuery(e.target.value);
                                    setActiveIndex(0);
                                }}
                                placeholder="Search spaces…"
                                type="search"
                                value={query}
                            />
                        </div>
                    ) : null}
                    <div className="explorer-combobox-list">
                        {filtered.length === 0 ? (
                            <span className="explorer-muted explorer-combobox-empty">
                                No matching spaces
                            </span>
                        ) : (
                            filtered.map((s, idx) => (
                                <button
                                    aria-selected={s.id === active.id}
                                    className={`explorer-combobox-item${s.id === active.id ? " active" : ""}${idx === activeIndex ? " focused" : ""}`}
                                    id={`explorer-space-opt-${s.id}`}
                                    key={s.id}
                                    onClick={() => commitSelection(s)}
                                    onMouseEnter={() => setActiveIndex(idx)}
                                    role="option"
                                    type="button"
                                >
                                    <span className={`explorer-space-badge ${s.kind}`}>
                                        {s.kind === "context" ? "ctx" : s.kind}
                                    </span>
                                    <span className="explorer-space-name">{s.label}</span>
                                </button>
                            ))
                        )}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

function Breadcrumbs({
    crumbs,
    onBack,
    onHome,
    onSelect,
    rootLabel,
}: {
    crumbs: readonly { label: string; path: string }[];
    onBack(): void;
    onHome(): void;
    onSelect(path: string): void;
    rootLabel: string;
}) {
    return (
        <div className="explorer-breadcrumbs">
            <button className="explorer-back-btn" onClick={onBack} type="button">
                ← Tree
            </button>
            <button className="explorer-crumb-btn" onClick={onHome} type="button">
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

const PARTITION_HEADINGS: Readonly<Record<string, string>> = {
    "/config": "Configuration",
    "/config/control": "Control Configuration",
    "/config/extensions": "Extension Configuration",
    "/config/instances": "Instance Configuration",
    "/config/mcp": "MCP Configuration",
    "/config/network": "Network Configuration",
    "/config/web": "Web Configuration",
    "/contexts": "Contexts",
    "/control": "Control",
    "/control/auth": "Authentication & Sessions",
    "/control/overview": "System Overview",
    "/control/secret": "Secret Vault",
    "/control/server": "Control Server",
    "/control/skills": "Skills",
    "/control/toolcalls": "Tool Calls",
    "/debug": "Diagnostics",
    "/debug/audit": "Audit Stream",
    "/debug/leases": "Capability Leases",
    "/debug/patches": "Runtime Patches",
    "/debug/projection": "Object Projection",
    "/debug/runtime": "Runtime Metrics",
    "/extensions": "Extensions",
    "/extensions/access": "Access Tunnels",
    "/extensions/artifact": "Artifacts & Shares",
    "/instances": "Instances",
    "/instances/workspace-envs": "Workspace Envs",
    "/network": "Network",
    "/network/direct": "Direct Transport",
    "/network/peers": "Peers",
    "/network/reverse": "Reverse Invites",
};

const PARTITION_DESCRIPTIONS: Readonly<Record<string, string>> = {
    "/config": "Controller, instance, extension, network, and web settings",
    "/config/control": "Core controller daemon settings and runtime defaults",
    "/config/extensions": "Extension enablement, trust policy, and registry config",
    "/config/instances": "Per-instance workspace, security, and tool configuration",
    "/config/mcp": "MCP server connections and client settings",
    "/config/network": "Reverse tunnel, direct transport, and peer networking",
    "/config/web": "Web UI listener, CORS, and session settings",
    "/contexts": "Persistent workspaces and multi-turn execution contexts",
    "/control":
        "Controller health overview, server lifecycle, auth, skills, tool calls, and secrets",
    "/control/auth": "Access tokens, OAuth approvals, web sessions, and mobile pairing",
    "/control/overview": "Live system summary, instance status, and active alerts",
    "/control/secret": "Encrypted secret vault and credential bindings",
    "/control/server": "Control daemon status, memory usage, restart, and shutdown",
    "/control/skills": "Reusable skill catalog and per-instance projection status",
    "/control/toolcalls": "Cross-instance tool call history, failure summaries, and traces",
    "/debug": "Runtime memory diagnostics, audit trail, leases, and projections",
    "/debug/audit": "Security and tool-call audit log stream",
    "/debug/leases": "Active capability and MCP App revocation leases",
    "/debug/patches": "Loaded runtime hot-patches",
    "/debug/projection": "Object graph projection state and sync diagnostics",
    "/debug/runtime": "Process PID, uptime, and V8/RSS memory breakdown",
    "/extensions": "Installed extensions, versions, reload, and enable/disable controls",
    "/extensions/access":
        "Managed remote access tunnels (Cloudflare, FRP, SSH reverse) and public endpoints",
    "/extensions/artifact": "Shared files, artifact transfers, and on-demand download links",
    "/instances": "Managed worker instances, terminals, and process lifecycle",
    "/instances/workspace-envs":
        "Reusable workspace environment presets, validation, and instance bindings",
    "/network": "Reverse invites, peer nodes, and direct transport endpoints",
    "/network/direct": "Direct transport listener, port, and SPKI fingerprint",
    "/network/peers": "Registered peer nodes and mesh connectivity",
    "/network/reverse": "Reverse tunnel invite codes and remote worker onboarding",
};

function describeExplorerNode(path: string): string | undefined {
    if (PARTITION_DESCRIPTIONS[path]) return PARTITION_DESCRIPTIONS[path];
    const inst = /^\/instances\/([^/]+)$/u.exec(path);
    if (inst) {
        return `Worker runtime status, configuration, capabilities, and logs for ${inst[1]}.`;
    }
    const instCap = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(path);
    if (instCap) {
        return instCap[2] === "logs"
            ? `Captured worker and tool execution output for ${instCap[1]}.`
            : `Invoke ${instCap[2]} capability methods on ${instCap[1]} and inspect instance logs.`;
    }
    const cfgInst = /^\/config\/instances\/([^/]+)$/u.exec(path);
    if (cfgInst) {
        return `Workspace, runtime, security, and integration configuration for ${cfgInst[1]}.`;
    }
    const ext = /^\/extensions\/([^/]+)$/u.exec(path);
    if (ext) {
        return `Extension lifecycle controls, mounted capabilities, and runtime metadata for ${ext[1]}.`;
    }
    const ctxMatch = /^\/contexts\/([^/]+)$/u.exec(path);
    if (ctxMatch) {
        return "Persistent execution context and bound environments.";
    }
    return undefined;
}

function formatNodeHeading(path: string, name: string, headerPath?: string): string {
    if (PARTITION_HEADINGS[path]) return PARTITION_HEADINGS[path]!;
    if (path !== "/instances/workspace-envs" && /^\/instances\/[^/]+$/u.test(path)) return name;
    return headerPath ?? path;
}

function ChildrenTable({
    nodes,
    onSelect,
}: {
    nodes: readonly ExplorerTreeNode[];
    onSelect(path: string): void;
}) {
    const visibleNodes = nodes.filter((child) => !isSubsidiaryNode(child));
    return (
        <div className="explorer-table-wrap">
            <table className="explorer-table">
                <thead>
                    <tr>
                        <th>Path</th>
                        <th>Kind</th>
                        <th>Status</th>
                        <th>Objects</th>
                        <th aria-label="Open" />
                    </tr>
                </thead>
                <tbody>
                    {visibleNodes.map((child) => {
                        const desc = PARTITION_DESCRIPTIONS[child.path];
                        return (
                            <tr
                                className="explorer-table-clickable"
                                key={child.path}
                                onClick={() => onSelect(child.path)}
                                onKeyDown={(event) => {
                                    if (event.key !== "Enter" && event.key !== " ") return;
                                    event.preventDefault();
                                    onSelect(child.path);
                                }}
                                tabIndex={0}
                            >
                                <td>
                                    <div className="explorer-cell-stack">
                                        <span className="explorer-mono explorer-table-path">
                                            {child.path}
                                        </span>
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
                                        <StatusTag status={child.header.status} />
                                    ) : child.errorCount > 0 ? (
                                        <span className="explorer-tag deny">
                                            {child.errorCount} error(s)
                                        </span>
                                    ) : (
                                        <span className="explorer-muted">—</span>
                                    )}
                                </td>
                                <td className="explorer-mono">{child.totalCount}</td>
                                <td className="explorer-table-chevron" aria-hidden="true">
                                    ›
                                </td>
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
