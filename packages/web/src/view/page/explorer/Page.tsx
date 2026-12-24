import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
    createObjectClient,
    Format,
    Input,
    type ObjectClient,
    type OperationalOverview,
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
import { InstanceCreate } from "../InstancesCreate.js";
import type { WebStore } from "../../../state/Store.js";
import * as Tree from "./model/Tree.js";
import type { ExplorerFilter, ExplorerSpaceOption, ExplorerTreeNode } from "./model/Tree.js";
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
import * as P from "./shell/Primitives.js";
import { ActionBtn, Muted, Tag } from "./shell/Primitives.js";
import { StreamPanel } from "./shell/StreamPanel.js";

type InspectorTab = "access" | "config" | "methods" | "overview" | "stream";

const TREE_WIDTH_KEY = "portable-devshell.explorer.treeWidth";
const clampTreeWidth = (n: number) => Math.min(520, Math.max(260, n));
const formatDefId = (id: string) =>
    id.replace(/\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, "");
const isVirtualObjectFolder = (node: ExplorerTreeNode) =>
    !node.header &&
    (/^\/instances(?:\/[^/]+)?$/u.test(node.path) ||
        /^\/extensions\/[^/]+$/u.test(node.path) ||
        node.path === "/contexts");
const isInstancePath = (path: string) =>
    path !== "/instances/workspace-envs" && /^\/instances\/[^/]+$/u.test(path);

function createUnavailableObjectClient(
    getInstances: () => readonly { readonly enabled?: boolean; readonly name: string }[],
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
                    kind: "collection",
                    path: "/instances",
                    revision: 0,
                    status: "active",
                    uuid: "instances",
                },
                ...getInstances().map((inst) => ({
                    definitionId: "instance-bundle",
                    kind: "state" as const,
                    path: `/instances/${inst.name}`,
                    revision: 0,
                    status: inst.enabled === false ? ("disabled" as const) : ("active" as const),
                    uuid: inst.name,
                })),
            ],
        }),
        subscribe: unavailable,
    };
}

function readTreeWidth(): number {
    try {
        const raw = Number(window.localStorage.getItem(TREE_WIDTH_KEY));
        return Number.isFinite(raw) ? clampTreeWidth(raw) : 304;
    } catch {
        return 304;
    }
}

export function ExplorerPage(p: {
    disabled?: boolean;
    navigate(route: WebRoute): boolean | void;
    route?: Extract<WebRoute, { page: "explorer" }>;
    store: WebStore;
}) {
    const { disabled, navigate, route, store } = p;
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
    const [runtimeMetrics, setRuntimeMetrics] = useState<{
        readonly system?: OperationalOverviewSystem;
        readonly uptimeSeconds?: number;
    }>();
    const [tab, setTab] = useState<InspectorTab>("overview");
    const [explainMethod, setExplainMethod] = useState<string>();
    const [rawOpen, setRawOpen] = useState(false);
    const [diffOpen, setDiffOpen] = useState(false);
    const [diffLeft, setDiffLeft] = useState("");
    const [diffRight, setDiffRight] = useState("");
    const [diffResult, setDiffResult] = useState<ExplorerProjectionDiff>();
    const diffAction = P.useAsyncAction();
    const [treeWidth, setTreeWidth] = useState(readTreeWidth);
    const [dragging, setDragging] = useState(false);
    const [modal, setModal] = useState<"connect" | "create">();
    const [createNotice, setCreateNotice] = useState<string>();
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const [mobilePane, setMobilePane] = useState<"overview" | "tree">("overview");
    const searchInputRef = useRef<HTMLInputElement>(null);
    const connectCloseRef = useRef<(() => void) | undefined>(undefined);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (modal !== undefined) return;
            const t = e.target as HTMLElement | null;
            const inField =
                t !== null &&
                (["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || t.isContentEditable);
            if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !inField)) {
                e.preventDefault();
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [modal]);

    useEffect(() => () => explorer.close(), [explorer]);
    useEffect(
        () =>
            explorer.setSpaces(
                Tree.buildExplorerSpaces(instancesState.instances, contextState.contexts),
            ),
        [contextState.contexts, explorer, instancesState.instances],
    );
    useEffect(
        () => void explorer.syncRoute(route?.space || undefined, route?.path),
        [explorer, route?.path, route?.space],
    );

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
                    uptimeSeconds: P.optNum(res.uptimeSeconds),
                });
            })
            .catch(() => undefined);
        return () => void (active = false);
    }, [explorer, serverState.status, state.selectedPath, state.space.kind]);

    const selectedNode = state.selectedPath
        ? Tree.findExplorerNode(state.root, state.selectedPath)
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
    const isInstanceNode = Boolean(selectedNode && isInstancePath(selectedNode.path));
    const virtualFolder = selectedNode ? isVirtualObjectFolder(selectedNode) : false;
    const linkedStreamPath =
        selectedNode && !isStream
            ? Tree.attachedStreamPath(state.root, selectedNode.path)
            : undefined;
    const linkedLogsPath =
        selectedNode && !isLogsNode
            ? Tree.attachedLogsPath(state.root, selectedNode.path)
            : undefined;
    const parentLogsPath =
        selectedNode && !isInstanceNode && !isLogsNode
            ? Tree.parentInstanceLogsPath(state.root, selectedNode.path)
            : undefined;
    const effectiveStreamPath = isStream ? header?.path : linkedStreamPath;
    const effectiveLogsPath = linkedLogsPath ?? parentLogsPath;
    const hasStreamOrLogsTab = Boolean(
        (!isStream && linkedStreamPath) || (!isLogsNode && effectiveLogsPath),
    );
    const visibleChildren = selectedNode
        ? selectedNode.children.filter((c) => !Tree.isSubsidiaryNode(c))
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

    useEffect(() => {
        setRawOpen(false);
        if ((!header?.path && !virtualFolder) || header?.kind === "stream" || isLogsNode)
            setTab("overview");
        else if (explainMethod !== undefined) setTab("access");
        else setTab(isMethodFirstCapability ? "methods" : "overview");
    }, [
        explainMethod,
        header?.kind,
        header?.path,
        isLogsNode,
        isMethodFirstCapability,
        selectedNode?.path,
        virtualFolder,
    ]);

    useEffect(() => {
        if (
            (tab === "stream" && !hasStreamOrLogsTab) ||
            (tab === "config" && !hasConfig && !isInstanceNode) ||
            (tab === "overview" && isMethodFirstCapability)
        ) {
            setTab(isMethodFirstCapability ? "methods" : "overview");
        }
    }, [hasConfig, hasStreamOrLogsTab, isInstanceNode, isMethodFirstCapability, tab]);

    useEffect(() => {
        const prev = prevServerStatusRef.current;
        prevServerStatusRef.current = serverState.status;
        if (prev !== "online" && serverState.status === "online") void explorer.reconnect();
    }, [explorer, serverState.status]);

    useEffect(() => {
        if (tab === "stream" && effectiveStreamPath) void explorer.openStream(effectiveStreamPath);
        else if (!isStream) explorer.closeNodeStream();
    }, [explorer, effectiveStreamPath, isStream, tab]);

    const onStartResize = (e: React.PointerEvent) => {
        e.preventDefault();
        setDragging(true);
        const startX = e.clientX;
        const startWidth = treeWidth;
        let latest = startWidth;
        const onMove = (ev: PointerEvent) =>
            setTreeWidth((latest = clampTreeWidth(startWidth + ev.clientX - startX)));
        const onUp = () => {
            setDragging(false);
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            try {
                window.localStorage.setItem(TREE_WIDTH_KEY, String(latest));
            } catch {
                /* ignore */
            }
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    const selectPath = (path?: string, space = state.space.as) => {
        const next: WebRoute = {
            page: "explorer",
            ...(space !== undefined ? { space } : {}),
            ...(path !== undefined ? { path } : {}),
        };
        if (navigate(next) === false) return;
        void explorer.select(path);
    };
    const jumpExplain = (targetPath: string, method: string) => {
        setExplainMethod(method);
        setTab("access");
        selectPath(targetPath);
    };
    const openConnectDevice = () => setModal("connect");
    const openNewInstance = () => (setCreateNotice(undefined), setModal("create"));
    const showDiagnostics = inspectorOpen || state.space.kind !== "root" || diffOpen;
    const nodeStatuses = useMemo(
        () =>
            new Map(
                instancesState.instances.map((i) => [
                    `/instances/${i.name}`,
                    i.enabled === false ? "disabled" : i.snapshot.status,
                ]),
            ),
        [instancesState.instances],
    );

    const makeNodeContext = (node: ExplorerTreeNode): ExplorerNodeContext => ({
        activeSpace: state.space,
        detail: state.detail,
        disabled,
        explain: (ep, m, as) => explorer.explain(ep, m, as),
        explainMethod,
        invoke: (ip, m, input, ws) => explorer.invoke(ip, m, input, ws),
        navigate: (np, opts) =>
            opts?.explainMethod
                ? jumpExplain(np, opts.explainMethod)
                : (setExplainMethod(undefined), selectPath(np)),
        navigateRoute: (next) => void navigate(next),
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
            error: state.streamError,
            events: streamEvents,
            gap: state.streamGap,
            hasMore: state.streamHasMore,
            loadOlder: () => void explorer.loadOlderStreamEvents(),
            loadingMore: state.streamLoadingMore,
            paused: state.pausedEvents !== undefined,
            reconnect: () => explorer.reconnectStream(),
            status: state.streamStatus,
            togglePause: () => explorer.toggleStreamPause(),
        },
    });

    const renderBreadcrumbs = (node: ExplorerTreeNode) => (
        <Breadcrumbs
            crumbs={node.path
                .split("/")
                .filter(Boolean)
                .map((seg, idx, arr) => ({
                    label: seg,
                    path: `/${arr.slice(0, idx + 1).join("/")}`,
                }))}
            onBack={() => (setMobilePane("tree"), selectPath(undefined))}
            onHome={() => (setMobilePane("overview"), selectPath(undefined))}
            onSelect={(path) => selectPath(path)}
            rootLabel={state.space.label}
        />
    );

    const renderDiffDrawer = () => (
        <section className="card explorer-diff-drawer">
            <div className="explorer-diff-controls">
                {(
                    [
                        ["Left space", diffLeft, setDiffLeft],
                        ["Right space", diffRight, setDiffRight],
                    ] as const
                ).map(([aria, val, setVal], idx) => (
                    <span key={aria} style={{ display: "contents" }}>
                        {idx === 1 && <Muted>vs</Muted>}
                        <select
                            aria-label={aria}
                            onChange={(e) => setVal(e.target.value)}
                            value={val}
                        >
                            {state.spaces.map((s) => (
                                <option key={s.id} value={s.as ?? ""}>
                                    {s.label}
                                </option>
                            ))}
                        </select>
                    </span>
                ))}
                <ActionBtn
                    busy={diffAction.busyKey === "diff"}
                    busyLabel="Comparing…"
                    label="Compare"
                    onClick={() =>
                        void diffAction.run("diff", async () =>
                            setDiffResult(
                                await explorer.diffSpaces(
                                    diffLeft || undefined,
                                    diffRight || undefined,
                                ),
                            ),
                        )
                    }
                    variant="exec"
                />
            </div>
            {diffAction.error && <P.Banner tone="deny">{diffAction.error}</P.Banner>}
            {diffResult && (
                <div className="explorer-diff-grid">
                    {(
                        [
                            [`Only left (${diffResult.onlyLeft.length})`, diffResult.onlyLeft],
                            [`Only right (${diffResult.onlyRight.length})`, diffResult.onlyRight],
                            [`Common (${diffResult.common.length})`, diffResult.common],
                        ] as const
                    ).map(([label, items]) => (
                        <div className="explorer-diff-col" key={label}>
                            <strong>{label}</strong>
                            {items.length === 0 ? (
                                <Muted>None</Muted>
                            ) : (
                                <div className="explorer-diff-items">
                                    {items.map((item) => (
                                        <button
                                            className="explorer-crumb-btn explorer-mono"
                                            key={item.path}
                                            onClick={() => selectPath(item.path)}
                                            type="button"
                                        >
                                            {item.path}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </section>
    );

    const renderInspector = () => {
        if (!selectedNode)
            return (
                <ExplorerLanding
                    disabled={Boolean(disabled) || modal !== undefined}
                    instances={instancesState.instances}
                    onConnectDevice={openConnectDevice}
                    onNewInstance={openNewInstance}
                    onSelect={(path) => selectPath(path)}
                    onShowIssues={() => explorer.setFilter("issues")}
                    overview={overviewState.overview}
                    root={state.root}
                    runtimeMetrics={runtimeMetrics}
                    space={state.space}
                />
            );
        const nodeHeading = formatNodeHeading(selectedNode.path, selectedNode.name, header?.path);
        const nodeDesc = describeExplorerNode(selectedNode.path);
        if (!header && !virtualFolder)
            return (
                <div className="explorer-inspector-body">
                    {renderBreadcrumbs(selectedNode)}
                    <div className="explorer-inspector-title-bar">
                        <div>
                            <h2 className="explorer-object-path">{nodeHeading}</h2>
                            {nodeHeading !== selectedNode.path && (
                                <code className="explorer-object-path-sub">
                                    {selectedNode.path}
                                </code>
                            )}
                            {nodeDesc && <p className="explorer-object-desc">{nodeDesc}</p>}
                        </div>
                        <Tag>{selectedNode.totalCount} objects</Tag>
                    </div>
                    <ChildrenTable
                        nodes={selectedNode.children}
                        onSelect={(path) => selectPath(path)}
                    />
                </div>
            );
        const canonicalPath = header?.path ?? selectedNode.path;
        const related = Tree.relatedExplorerPaths(state.root, selectedNode.path);
        const streamTabLabel = `${effectiveLogsPath && !linkedStreamPath ? "Logs" : "Events / Logs"}${
            linkedStreamPath && state.streamPath === effectiveStreamPath
                ? ` (${streamEvents.length})`
                : ""
        }`;
        const primaryTabs = (
            [
                !isMethodFirstCapability && ["overview", "Overview"],
                (isInstanceNode || hasConfig) && ["config", "Config"],
                isMethodFirstCapability && ["methods", `Methods (${methods.length})`],
                hasStreamOrLogsTab && ["stream", streamTabLabel],
            ] as (false | readonly [InspectorTab, string])[]
        ).filter((x): x is readonly [InspectorTab, string] => Boolean(x));
        const secondaryTabs: (readonly [InspectorTab, string])[] = header
            ? [
                  ...(!isMethodFirstCapability
                      ? ([["methods", `Methods (${methods.length})`]] as const)
                      : []),
                  ["access", "Access"],
              ]
            : [];
        const tabBtn = ([id, label]: readonly [InspectorTab, string], secondary = false) => (
            <button
                aria-controls="explorer-inspector-panel"
                aria-selected={tab === id}
                className={`explorer-tab${secondary ? " secondary" : ""}${tab === id ? " active" : ""}`}
                key={id}
                onClick={() => setTab(id)}
                role="tab"
                type="button"
            >
                {label}
            </button>
        );
        const kindLabel = selectedNode.path.startsWith("/extensions/") ? "extension" : "instance";
        const nodeCtx = makeNodeContext(selectedNode);
        return (
            <>
                <header className="explorer-inspector-head">
                    <div className="explorer-head-top-row">
                        {renderBreadcrumbs(selectedNode)}
                        <div className="explorer-inspector-meta">
                            {showDiagnostics &&
                                (header ? (
                                    <>
                                        <span title={header.definitionId}>
                                            {formatDefId(header.definitionId)}
                                        </span>
                                        <span>·</span>
                                        <span>rev {header.revision}</span>
                                        <P.CopyButton
                                            className="explorer-meta-copy explorer-mono"
                                            label={header.uuid.slice(0, 8)}
                                            title={`Copy UUID: ${header.uuid}`}
                                            value={header.uuid}
                                        />
                                    </>
                                ) : (
                                    <span>
                                        {kindLabel === "extension"
                                            ? "extension"
                                            : "instance-bundle"}
                                    </span>
                                ))}
                            {related.map((l) => (
                                <ActionBtn
                                    key={l.path}
                                    label={`${l.label} →`}
                                    onClick={() => selectPath(l.path)}
                                />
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
                                    <h2 className="explorer-object-path">{nodeHeading}</h2>
                                    {nodeHeading !== canonicalPath && (
                                        <code className="explorer-object-path-sub">
                                            {canonicalPath}
                                        </code>
                                    )}
                                </div>
                                {nodeDesc && <p className="explorer-object-desc">{nodeDesc}</p>}
                            </div>
                        </div>
                        <div className="explorer-inspector-badges">
                            {state.stateSnapshot !== undefined && (
                                <button
                                    className={`explorer-meta-copy explorer-mono${rawOpen ? " active" : ""}`}
                                    onClick={() => setRawOpen((v) => !v)}
                                    type="button"
                                >
                                    {"{ } Raw"}
                                </button>
                            )}
                            {state.detail?.disabledMaintenanceFacet && (
                                <Tag tone="warn">maintenance only</Tag>
                            )}
                            {header ? (
                                <>
                                    <Tag>{header.kind}</Tag>
                                    <P.StatusTag status={header.status} />
                                </>
                            ) : (
                                <Tag>{kindLabel}</Tag>
                            )}
                        </div>
                    </div>
                    <nav
                        aria-label={isInstanceNode ? "Instance sections" : "Object sections"}
                        className="explorer-tabs"
                        role="tablist"
                    >
                        {primaryTabs.map((t) => tabBtn(t))}
                        {secondaryTabs.length > 0 && (
                            <>
                                <span aria-hidden="true" className="explorer-tab-sep" />
                                {secondaryTabs.map((t) => tabBtn(t, true))}
                            </>
                        )}
                    </nav>
                </header>
                <div
                    className="explorer-inspector-body"
                    id="explorer-inspector-panel"
                    role="tabpanel"
                >
                    {state.detailLoading && (
                        <p className="explorer-muted">Loading object details…</p>
                    )}
                    {state.detailError && <P.Banner tone="deny">{state.detailError}</P.Banner>}
                    {rawOpen && state.stateSnapshot !== undefined && (
                        <div className="explorer-raw-drawer">
                            <div className="explorer-try-head">
                                <strong className="explorer-mono">Raw Snapshot</strong>
                                <P.CopyButton
                                    copiedLabel="Copied JSON"
                                    label="Copy JSON"
                                    value={JSON.stringify(state.stateSnapshot, null, 2)}
                                />
                            </div>
                            <pre className="explorer-invoke-output">
                                {JSON.stringify(state.stateSnapshot, null, 2)}
                            </pre>
                        </div>
                    )}
                    {tab === "overview" && !isMethodFirstCapability && (
                        <div className="explorer-overview" key={selectedNode.path}>
                            {resolveExplorerOverviewRenderer(selectedNode)(nodeCtx)}
                        </div>
                    )}
                    {tab === "config" && isInstanceNode && (
                        <ConfigEditorView
                            ctx={nodeCtx}
                            targetPath={`/config/instances/${selectedNode.name}`}
                        />
                    )}
                    {header &&
                        ((tab === "config" && !isInstanceNode && hasConfig) ||
                            tab === "methods") && (
                            <MethodsPanel
                                allowWorkspace={state.space.kind === "root"}
                                disabled={disabled}
                                methods={methods}
                                mode={tab === "config" ? "config" : "methods"}
                                onInvoke={(method, input, workspace) =>
                                    explorer.invoke(header.path, method, input, workspace)
                                }
                                path={header.path}
                                stateSnapshot={tab === "config" ? state.stateSnapshot : undefined}
                            />
                        )}
                    {tab === "stream" &&
                        hasStreamOrLogsTab &&
                        (effectiveLogsPath && !linkedStreamPath ? (
                            <InstanceLogsView
                                ctx={nodeCtx}
                                defaultQuery={parentLogsPath ? selectedNode.name : undefined}
                                path={effectiveLogsPath}
                            />
                        ) : (
                            <StreamPanel onExplainAudit={jumpExplain} stream={nodeCtx.stream} />
                        ))}
                    {tab === "access" && header && (
                        <AccessPanel
                            activeSpace={state.space}
                            defaultMethod={explainMethod}
                            methods={methods}
                            onExplain={(ep, m, as) => explorer.explain(ep, m, as)}
                            path={header.path}
                            spaces={state.spaces}
                        />
                    )}
                </div>
            </>
        );
    };

    return (
        <div
            className={`explorer-page${selectedNode ? " has-selection" : ""}${!selectedNode && mobilePane === "tree" ? " mobile-show-tree" : ""}`}
        >
            <div className="explorer-perspective-bar">
                <div className="explorer-perspective-primary">
                    <h1 className="explorer-page-title">
                        {state.space.kind === "root" ? "Explorer" : state.space.label}
                    </h1>
                    {showDiagnostics && (
                        <SpaceCombobox
                            active={state.space}
                            onChange={(as) => selectPath(undefined, as)}
                            spaces={state.spaces}
                        />
                    )}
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
                    <P.ChipGroup<ExplorerFilter>
                        active={state.filter}
                        ariaLabel="Object filters"
                        items={[
                            { count: state.root.totalCount, id: "all", label: "All" },
                            {
                                count: state.root.errorCount,
                                hasError: state.root.errorCount > 0,
                                id: "issues",
                                label: "Issues",
                            },
                            { count: state.root.streamCount, id: "streams", label: "Streams" },
                        ]}
                        onChange={(f) => explorer.setFilter(f)}
                        role="group"
                    />
                    {showDiagnostics && state.revision !== undefined && (
                        <span
                            className="explorer-rev-pill"
                            title={`Object tree revision ${state.revision} · policyEpoch=${state.policyEpoch ?? 0}`}
                        >
                            rev {state.revision}
                        </span>
                    )}
                    {showDiagnostics && (
                        <P.ToggleChip
                            active={diffOpen}
                            onClick={() =>
                                setDiffOpen((prev) => {
                                    const next = !prev;
                                    if (next && diffLeft === diffRight && state.spaces.length > 1) {
                                        setDiffLeft(state.spaces[0]?.as ?? "");
                                        setDiffRight(state.spaces[1]?.as ?? "");
                                    }
                                    return next;
                                })
                            }
                            title="Compare visible objects across two spaces"
                        >
                            Compare Spaces
                        </P.ToggleChip>
                    )}
                    <P.ToggleChip
                        active={showDiagnostics}
                        ariaPressed={showDiagnostics}
                        onClick={() =>
                            setInspectorOpen((prev) => (prev && setDiffOpen(false), !prev))
                        }
                        title="Toggle space selector, revision, diff, and object UUID diagnostics"
                    >
                        Inspector
                    </P.ToggleChip>
                    <P.RefreshBtn
                        busy={state.loading}
                        busyLabel="…"
                        onClick={() => void explorer.refresh()}
                        variant="tonal"
                    />
                </div>
            </div>
            {!selectedNode && (
                <div aria-label="Mobile view switcher" className="explorer-mobile-switcher">
                    {(
                        [
                            ["overview", "Overview"],
                            ["tree", `Object Tree (${state.root.totalCount})`],
                        ] as const
                    ).map(([id, label]) => (
                        <P.ToggleChip
                            active={mobilePane === id}
                            ariaPressed={mobilePane === id}
                            key={id}
                            onClick={() => setMobilePane(id)}
                        >
                            {label}
                        </P.ToggleChip>
                    ))}
                </div>
            )}
            {modal && (
                <ExplorerModal
                    label={modal === "connect" ? "Connect a device" : "Create an instance"}
                    onClose={() =>
                        modal === "connect" && connectCloseRef.current
                            ? connectCloseRef.current()
                            : setModal(undefined)
                    }
                >
                    {modal === "connect" ? (
                        <ConnectDevicePanel
                            closeRequestRef={connectCloseRef}
                            disabled={Boolean(disabled)}
                            onClose={() => setModal(undefined)}
                            store={store}
                        />
                    ) : (
                        <InstanceCreate
                            disabled={Boolean(disabled)}
                            onCancel={() => setModal(undefined)}
                            onCreated={(enrollment) => (
                                setModal(undefined),
                                setCreateNotice(enrollment ?? "Instance created successfully.")
                            )}
                            store={store}
                        />
                    )}
                </ExplorerModal>
            )}
            {createNotice !== undefined && (
                <div className="card notice explorer-enrollment-notice" role="status">
                    <div className="explorer-section-bar">
                        <strong>Instance enrollment</strong>
                        <div className="explorer-action-row">
                            <P.CopyButton
                                className="explorer-link-btn"
                                label="Copy command"
                                value={createNotice.split("\n", 1)[0] ?? createNotice}
                            />
                            <ActionBtn
                                label="Dismiss"
                                onClick={() => setCreateNotice(undefined)}
                                variant="link"
                            />
                        </div>
                    </div>
                    <pre>
                        <code>{createNotice}</code>
                    </pre>
                </div>
            )}
            {state.error && <P.Banner tone="deny">{state.error}</P.Banner>}
            {diffOpen && renderDiffDrawer()}
            <div className="explorer-workspace">
                <aside className="explorer-sidebar" style={{ width: `${treeWidth}px` }}>
                    <div className="explorer-sidebar-header">
                        <span>Objects</span>
                        <div className="explorer-sidebar-header-actions">
                            {selectedNode && (
                                <ActionBtn
                                    label="Overview"
                                    onClick={() => (
                                        setMobilePane("overview"),
                                        selectPath(undefined)
                                    )}
                                    variant="link"
                                />
                            )}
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
                            onSelect={(path) => (setExplainMethod(undefined), selectPath(path))}
                            root={state.filteredRoot}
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
                    <div className="card explorer-inspector">{renderInspector()}</div>
                </section>
            </div>
        </div>
    );
}

function ExplorerLanding(p: {
    disabled: boolean;
    instances: readonly {
        readonly name: string;
        readonly snapshot: { readonly connectionState: string; readonly status: string };
    }[];
    onConnectDevice(): void;
    onNewInstance(): void;
    onSelect(path: string): void;
    onShowIssues(): void;
    overview?: OperationalOverview;
    root: ExplorerTreeNode;
    runtimeMetrics?: {
        readonly system?: OperationalOverviewSystem;
        readonly uptimeSeconds?: number;
    };
    space: ExplorerSpaceOption;
}) {
    const now = useNow(30_000);
    const { overview: ov } = p;
    const header = (
        <div className="explorer-inspector-title-bar">
            <div>
                <h2 className="explorer-object-path">
                    {p.space.kind === "root" ? "Overview" : p.space.label}
                </h2>
                <p className="explorer-muted">
                    {p.root.totalCount} objects · {p.root.errorCount} issues · {p.root.streamCount}{" "}
                    streams
                </p>
            </div>
            {p.root.errorCount > 0 && (
                <ActionBtn
                    label={`Show ${p.root.errorCount} issue(s)`}
                    onClick={p.onShowIssues}
                    variant="exec"
                />
            )}
        </div>
    );
    if (p.space.kind !== "root") {
        return (
            <div className="explorer-inspector-body">
                {header}
                <P.SummaryStrip
                    items={[
                        ["Space", p.space.label, { mono: true }],
                        ["Visible Objects", p.root.totalCount],
                        ["Streams / Logs", p.root.streamCount],
                        ["Issues", p.root.errorCount],
                    ]}
                />
                <ChildrenTable nodes={p.root.children} onSelect={p.onSelect} />
            </div>
        );
    }
    const readyCount = p.instances.filter((i) => i.snapshot.status === "ready").length;
    const alerts = ov ? overviewAlerts(ov) : [];
    const calls = ov ? overviewToolCalls(ov) : [];
    const pendingApprovals = new Map(
        (ov?.instances ?? []).map((inst) => [String(inst.name), inst.pendingApprovals]),
    );
    const dashActions = [
        ["New instance", p.onNewInstance, p.disabled, true],
        ["Connect device", p.onConnectDevice, p.disabled, false],
        ["Manage instances", () => p.onSelect("/instances"), false, false],
        ["Manage extensions", () => p.onSelect("/extensions"), false, false],
    ] as const;

    return (
        <div className="explorer-inspector-body">
            {header}
            <P.SummaryStrip
                items={[
                    ["Health", ov?.health ?? "unknown"],
                    ["Instances", `${readyCount} / ${p.instances.length} ready`],
                    ["Pending approvals", ov?.counts.pendingApprovals ?? 0],
                    ["Alerts", alerts.length],
                ]}
            />
            <SystemResources
                system={p.runtimeMetrics?.system ?? ov?.controller.system}
                uptimeSeconds={p.runtimeMetrics?.uptimeSeconds ?? ov?.controller.uptimeSeconds}
            />
            <div className="explorer-dashboard-actions">
                {dashActions.map(([label, onClick, dis, primary]) => (
                    <ActionBtn
                        disabled={dis}
                        key={label}
                        label={label}
                        onClick={onClick}
                        primary={primary}
                        variant="btn"
                    />
                ))}
                <a className="explorer-btn" href="#/audit">
                    Open audit
                </a>
            </div>
            {alerts.length > 0 && (
                <P.ExplorerSection
                    actions={<Muted>{alerts.length} active</Muted>}
                    bar
                    flat
                    title="Active alerts"
                >
                    <div className="explorer-alert-list">
                        {alerts.map((a) => (
                            <a
                                className={`explorer-banner ${a.severity === "critical" ? "deny" : "warn"}`}
                                href={overviewAlertRoute(a.kind)}
                                key={a.id}
                            >
                                <strong>{a.title}</strong>
                                <span>{a.detail}</span>
                            </a>
                        ))}
                    </div>
                </P.ExplorerSection>
            )}
            <div className="explorer-dashboard-grid">
                <P.ExplorerSection
                    actions={
                        <a className="explorer-link-btn" href="#/audit">
                            Audit →
                        </a>
                    }
                    bar
                    flat
                    title={
                        <a className="explorer-section-link" href="#/audit">
                            Recent tool calls
                        </a>
                    }
                >
                    {calls.length === 0 ? (
                        <P.Empty>No recent activity.</P.Empty>
                    ) : (
                        <div className="explorer-compact-list">
                            {calls.map((c) => (
                                <a
                                    className="explorer-compact-row explorer-compact-link"
                                    href={`#/audit/instance/${encodeURIComponent(c.instance)}/call/${encodeURIComponent(c.callId)}`}
                                    key={c.callId}
                                >
                                    <span>
                                        <Muted>
                                            {Format.relativeTime(c.completedAt ?? c.startedAt, now)}
                                        </Muted>{" "}
                                        <strong>{c.instance}</strong> {c.toolName}
                                    </span>
                                    <Tag>{c.status}</Tag>
                                </a>
                            ))}
                        </div>
                    )}
                </P.ExplorerSection>
                <P.ExplorerSection
                    actions={<P.NavLink label="All →" nav={p.onSelect} to="/instances" />}
                    bar
                    flat
                    title="Instances"
                >
                    {p.instances.length === 0 ? (
                        <P.Empty>No instances configured yet.</P.Empty>
                    ) : (
                        <div className="explorer-compact-list">
                            {p.instances.slice(0, 6).map((inst) => {
                                const pending = pendingApprovals.get(inst.name) ?? 0;
                                return (
                                    <button
                                        className="explorer-compact-row explorer-compact-link"
                                        key={inst.name}
                                        onClick={() => p.onSelect(`/instances/${inst.name}`)}
                                        type="button"
                                    >
                                        <span>
                                            <strong>{inst.name}</strong>{" "}
                                            <Muted>
                                                {inst.snapshot.status} ·{" "}
                                                {inst.snapshot.connectionState}
                                            </Muted>
                                            {pending > 0 && (
                                                <span className="summary-pending-pill">
                                                    {pending} pending
                                                </span>
                                            )}
                                        </span>
                                        <ChevronRightIcon size={16} />
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </P.ExplorerSection>
            </div>
            <P.CollapsibleSection
                subtitle="Browse root namespaces directly"
                title={`Object Tree Partitions (${p.root.children.length})`}
            >
                <ChildrenTable nodes={p.root.children} onSelect={p.onSelect} />
            </P.CollapsibleSection>
        </div>
    );
}

function ExplorerModal(p: { children: ReactNode; label: string; onClose(): void }) {
    const onCloseRef = useRef(p.onClose);
    onCloseRef.current = p.onClose;
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                onCloseRef.current();
            }
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);
    return (
        <div
            aria-label={p.label}
            aria-modal="true"
            className="explorer-modal-backdrop"
            onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}
            role="dialog"
        >
            <div className="explorer-modal-dialog">{p.children}</div>
        </div>
    );
}

function SpaceCombobox(p: {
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
        ? p.spaces.filter((s) => s.label.toLowerCase().includes(query.trim().toLowerCase()))
        : p.spaces;

    useEffect(() => {
        if (!open) return;
        const idx = filtered.findIndex((s) => s.id === p.active.id);
        setActiveIndex(idx >= 0 ? idx : 0);
        const onPtr = (e: PointerEvent) => {
            if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
        };
        document.addEventListener("pointerdown", onPtr);
        return () => document.removeEventListener("pointerdown", onPtr);
    }, [p.active.id, filtered.length, open]);

    const commit = (option?: ExplorerSpaceOption) => {
        if (!option) return;
        p.onChange(option.as);
        setOpen(false);
        setQuery("");
        triggerRef.current?.focus();
    };

    const onKeyDown = (e: React.KeyboardEvent) => {
        const nav: Record<string, () => void> = {
            ArrowDown: () => setActiveIndex((i) => (i + 1) % filtered.length),
            ArrowUp: () => setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length),
            End: () => setActiveIndex(filtered.length - 1),
            Enter: () => commit(filtered[activeIndex]),
            Escape: () => (setOpen(false), triggerRef.current?.focus()),
            Home: () => setActiveIndex(0),
        };
        if (nav[e.key] && (e.key === "Escape" || filtered.length > 0)) {
            e.preventDefault();
            nav[e.key]!();
        }
    };
    const renderSpaceLabel = (s: ExplorerSpaceOption) => (
        <>
            <span className={`explorer-space-badge ${s.kind}`}>
                {s.kind === "context" ? "ctx" : s.kind}
            </span>
            <span className="explorer-space-name">{s.label}</span>
        </>
    );

    return (
        <div className="explorer-combobox" onKeyDown={open ? onKeyDown : undefined} ref={ref}>
            <button
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-label="Object space"
                className="explorer-space-trigger"
                onClick={() => setOpen((v) => !v)}
                onKeyDown={(e) =>
                    !open &&
                    (e.key === "ArrowDown" || e.key === "ArrowUp") &&
                    (e.preventDefault(), setOpen(true))
                }
                ref={triggerRef}
                type="button"
            >
                {renderSpaceLabel(p.active)}
                <P.ChevronIcon open={open} />
            </button>
            {open && (
                <div
                    aria-activedescendant={
                        filtered[activeIndex]
                            ? `explorer-space-opt-${filtered[activeIndex]!.id}`
                            : undefined
                    }
                    className="explorer-combobox-popover"
                    role="listbox"
                    tabIndex={p.spaces.length > 5 ? undefined : -1}
                >
                    {p.spaces.length > 5 && (
                        <div className="explorer-combobox-search">
                            <input
                                autoFocus
                                className="explorer-combobox-search-input"
                                onChange={(e) => (setQuery(e.target.value), setActiveIndex(0))}
                                placeholder="Search spaces…"
                                type="search"
                                value={query}
                            />
                        </div>
                    )}
                    <div className="explorer-combobox-list">
                        {filtered.length === 0 ? (
                            <span className="explorer-muted explorer-combobox-empty">
                                No matching spaces
                            </span>
                        ) : (
                            filtered.map((s, idx) => (
                                <button
                                    aria-selected={s.id === p.active.id}
                                    className={`explorer-combobox-item${s.id === p.active.id ? " active" : ""}${idx === activeIndex ? " focused" : ""}`}
                                    id={`explorer-space-opt-${s.id}`}
                                    key={s.id}
                                    onClick={() => commit(s)}
                                    onMouseEnter={() => setActiveIndex(idx)}
                                    role="option"
                                    type="button"
                                >
                                    {renderSpaceLabel(s)}
                                </button>
                            ))
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

const Breadcrumbs = (p: {
    crumbs: readonly { label: string; path: string }[];
    onBack(): void;
    onHome(): void;
    onSelect(path: string): void;
    rootLabel: string;
}) => (
    <div className="explorer-breadcrumbs">
        <button className="explorer-back-btn" onClick={p.onBack} type="button">
            ← Tree
        </button>
        <button className="explorer-crumb-btn" onClick={p.onHome} type="button">
            {p.rootLabel}
        </button>
        {p.crumbs.map((c) => (
            <span className="explorer-crumb-part" key={c.path}>
                <span className="explorer-crumb-sep">/</span>
                <button
                    className="explorer-crumb-btn"
                    onClick={() => p.onSelect(c.path)}
                    type="button"
                >
                    {c.label}
                </button>
            </span>
        ))}
    </div>
);

const PARTITION_META: Readonly<Record<string, string>> = {
    "/config": "Configuration|Controller, instance, extension, network, and web settings",
    "/config/control": "Control Configuration|Core controller daemon settings and runtime defaults",
    "/config/extensions":
        "Extension Configuration|Extension enablement, trust policy, and registry config",
    "/config/instances":
        "Instance Configuration|Per-instance workspace, security, and tool configuration",
    "/config/mcp": "MCP Configuration|MCP server connections and client settings",
    "/config/network":
        "Network Configuration|Reverse tunnel, direct transport, and peer networking",
    "/config/web": "Web Configuration|Web UI listener, CORS, and session settings",
    "/contexts": "Contexts|Persistent workspaces and multi-turn execution contexts",
    "/control":
        "Control|Controller health overview, server lifecycle, auth, skills, tool calls, and secrets",
    "/control/auth":
        "Authentication & Sessions|Access tokens, OAuth approvals, web sessions, and mobile pairing",
    "/control/overview": "System Overview|Live system summary, instance status, and active alerts",
    "/control/secret": "Secret Vault|Encrypted secret vault and credential bindings",
    "/control/server": "Control Server|Control daemon status, memory usage, restart, and shutdown",
    "/control/skills": "Skills|Reusable skill catalog and per-instance projection status",
    "/control/toolcalls":
        "Tool Calls|Cross-instance tool call history, failure summaries, and traces",
    "/debug": "Diagnostics|Runtime memory diagnostics, audit trail, leases, and projections",
    "/debug/audit": "Audit Stream|Security and tool-call audit log stream",
    "/debug/leases": "Capability Leases|Active capability and MCP App revocation leases",
    "/debug/patches": "Runtime Patches|Loaded runtime hot-patches",
    "/debug/projection": "Object Projection|Object graph projection state and sync diagnostics",
    "/debug/runtime": "Runtime Metrics|Process PID, uptime, and V8/RSS memory breakdown",
    "/extensions": "Extensions|Installed extensions, versions, reload, and enable/disable controls",
    "/extensions/access":
        "Access Tunnels|Managed remote access tunnels (Cloudflare, FRP, SSH reverse) and public endpoints",
    "/extensions/artifact":
        "Artifacts & Shares|Shared files, artifact transfers, and on-demand download links",
    "/instances": "Instances|Managed worker instances, terminals, and process lifecycle",
    "/instances/workspace-envs":
        "Workspace Envs|Reusable workspace environment presets, validation, and instance bindings",
    "/network": "Network|Reverse invites, peer nodes, and direct transport endpoints",
    "/network/direct": "Direct Transport|Direct transport listener, port, and SPKI fingerprint",
    "/network/peers": "Peers|Registered peer nodes and mesh connectivity",
    "/network/reverse": "Reverse Invites|Reverse tunnel invite codes and remote worker onboarding",
};
const partitionPart = (path: string, idx: 0 | 1) => PARTITION_META[path]?.split("|")[idx];

const NODE_DESC_PATTERNS: readonly [RegExp, (m: RegExpExecArray) => string][] = [
    [
        /^\/instances\/([^/]+)$/u,
        (m) => `Worker runtime status, configuration, capabilities, and logs for ${m[1]}.`,
    ],
    [
        /^\/instances\/([^/]+)\/([^/]+)$/u,
        (m) =>
            m[2] === "logs"
                ? `Captured worker and tool execution output for ${m[1]}.`
                : `Invoke ${m[2]} capability methods on ${m[1]} and inspect instance logs.`,
    ],
    [
        /^\/config\/instances\/([^/]+)$/u,
        (m) => `Workspace, runtime, security, and integration configuration for ${m[1]}.`,
    ],
    [
        /^\/extensions\/([^/]+)$/u,
        (m) =>
            `Extension lifecycle controls, mounted capabilities, and runtime metadata for ${m[1]}.`,
    ],
    [/^\/contexts\/([^/]+)$/u, () => "Persistent execution context and bound environments."],
];

function describeExplorerNode(path: string): string | undefined {
    const fixed = partitionPart(path, 1);
    if (fixed) return fixed;
    for (const [re, fmt] of NODE_DESC_PATTERNS) {
        const m = re.exec(path);
        if (m) return fmt(m);
    }
    return undefined;
}

const formatNodeHeading = (path: string, name: string, headerPath?: string) =>
    partitionPart(path, 0) ?? (isInstancePath(path) ? name : (headerPath ?? path));

const ChildrenTable = (p: { nodes: readonly ExplorerTreeNode[]; onSelect(path: string): void }) => (
    <div className="explorer-table-wrap">
        <P.DataTable
            cells={(child) => [
                <P.CellStack
                    primary={
                        <span className="explorer-mono explorer-table-path">{child.path}</span>
                    }
                    secondary={partitionPart(child.path, 1)}
                />,
                <Tag>{child.header?.kind ?? "folder"}</Tag>,
                child.header ? (
                    <P.StatusTag status={child.header.status} />
                ) : child.errorCount > 0 ? (
                    <Tag tone="deny">{child.errorCount} error(s)</Tag>
                ) : (
                    <Muted />
                ),
                ["mono", child.totalCount],
                ["explorer-table-chevron", <span aria-hidden="true">›</span>],
            ]}
            columnProps={[...Array(4), { "aria-label": "Open" }]}
            columns="Path|Kind|Status|Objects|"
            items={p.nodes.filter((c) => !Tree.isSubsidiaryNode(c))}
            keyOf="path"
            onRowClick={(child) => p.onSelect(child.path)}
            rowClassName="explorer-table-clickable"
            rowProps={(child) => ({
                onKeyDown: (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        p.onSelect(child.path);
                    }
                },
                tabIndex: 0,
            })}
        />
    </div>
);
