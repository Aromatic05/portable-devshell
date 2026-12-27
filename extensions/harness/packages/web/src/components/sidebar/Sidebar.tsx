import type * as C from "@portable-devshell/harness-contracts";
import {
    memo,
    useEffect,
    useMemo,
    useRef,
    useState,
    type DragEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent,
} from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/palette-sidebar.css";
import * as Ic from "../ui/Icons.js";
import { Btn, IconBtn } from "../ui/Primitives.js";
import { SidebarContextMenu } from "./SidebarContextMenu.js";
import {
    computeProjStatus,
    DeleteConfirmBar,
    MainThreadRow,
    ProjectGroupView,
    SETTLED_PAGE_SIZE,
    SettledThreadRow,
    type FilterMode,
    type MenuState,
    type PendingDel,
    type ProjGroup,
    type SidebarProps,
    type ThreadRowContext,
} from "./SidebarRows.js";

export type { SidebarProps } from "./SidebarRows.js";

const toggleSet = (prev: ReadonlySet<string>, key: string) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
};

const SearchBox = (a: {
    value: string;
    label: string;
    placeholder: string;
    onChange: (v: string) => void;
}) => (
    <div className="sidebar-search-box">
        <Ic.SearchIcon size={14} className="sidebar-search-icon" />
        <input
            type="search"
            className="sidebar-search-input"
            aria-label={a.label}
            placeholder={a.placeholder}
            value={a.value}
            onChange={(e) => a.onChange(e.target.value)}
        />
    </div>
);

const FILTER_NEXT: Record<FilterMode, FilterMode> = {
    all: "active",
    active: "approvals",
    approvals: "all",
};
const FILTER_LABEL: Record<FilterMode, string> = {
    all: "Filter threads (All)",
    active: "Filter: Active runs (click to cycle)",
    approvals: "Filter: Pending approvals (click to reset)",
};

export const Sidebar = memo(function Sidebar(props: SidebarProps) {
    const { t: tr } = useI18n();
    const {
        projects,
        threads,
        drivers = [],
        activeThreadId,
        pinnedThreadIds,
        onCloseMobile,
    } = props;
    const activeView = props.activeView ?? "chat";

    const [searchQuery, setSearchQuery] = useState("");
    const [filterMode, setFilterMode] = useState<FilterMode>("all");
    const [collapsedProjs, setCollapsedProjs] = useState<ReadonlySet<string>>(() => new Set());
    const [expandOverrides, setExpandOverrides] = useState<ReadonlyMap<string, boolean>>(
        () => new Map(),
    );
    const [snoozedExpanded, setSnoozedExpanded] = useState(false);
    const [settledViewOpen, setSettledViewOpen] = useState(false);
    const [settledQuery, setSettledQuery] = useState("");
    const [settledLimit, setSettledLimit] = useState(SETTLED_PAGE_SIZE);
    const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
    const [draggingThreadId, setDraggingThreadId] = useState<string | undefined>();
    const [settleDropOver, setSettleDropOver] = useState(false);
    const [fileDropThreadId, setFileDropThreadId] = useState<string | undefined>();
    const [menu, setMenu] = useState<MenuState | undefined>();
    const [pendingDel, setPendingDel] = useState<PendingDel | undefined>();
    const [renamingId, setRenamingId] = useState<string | undefined>();
    const [renameDraft, setRenameDraft] = useState("");
    const treeRef = useRef<HTMLDivElement | null>(null);
    const renameCancelRef = useRef(false);
    const driverById = useMemo(() => new Map(drivers.map((d) => [d.config.id, d])), [drivers]);
    const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

    useEffect(() => {
        if (!menu && !pendingDel && !settledViewOpen && !props.mobileOpen) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            e.preventDefault();
            e.stopPropagation();
            if (menu) setMenu(undefined);
            else if (pendingDel) setPendingDel(undefined);
            else if (settledViewOpen) setSettledViewOpen(false);
            else if (props.mobileOpen) onCloseMobile();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [menu, pendingDel, settledViewOpen, props.mobileOpen, onCloseMobile]);

    const matchThread = (t: C.ThreadRecord, q: string, includeProj = false) =>
        `${t.title} ${includeProj ? (projectById.get(t.projectId)?.name ?? "") : ""} ${t.path} ${t.sid} ${t.driverKind} ${t.model ?? ""} ${driverById.get(t.driverInstanceId)?.config.name ?? ""} ${t.target.instance} ${t.target.worktree?.branch ?? ""} ${t.groupName ?? ""}`
            .toLowerCase()
            .includes(q);

    const { liveThreads, snoozedThreads, settledAndDoneThreads } = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        const now = Date.now();
        const [live, snoozed, settledAll]: C.ThreadRecord[][] = [[], [], []];
        for (const t of threads) {
            if (t.isSideChat) continue;
            if (t.lifecycle !== "alive") {
                settledAll.push(t);
                continue;
            }
            if (filterMode === "active" && !Fmt.isThreadActiveRunState(t.runState)) continue;
            if (filterMode === "approvals" && t.pendingApprovalCount === 0) continue;
            if (q && !matchThread(t, q)) continue;
            (t.snoozedUntil && Date.parse(t.snoozedUntil) > now ? snoozed : live).push(t);
        }
        settledAll.sort(
            (a, b) =>
                (Date.parse(b.lastActivity ?? b.updatedAt) || 0) -
                (Date.parse(a.lastActivity ?? a.updatedAt) || 0),
        );
        return { liveThreads: live, snoozedThreads: snoozed, settledAndDoneThreads: settledAll };
    }, [threads, searchQuery, filterMode, driverById]);

    const filteredSettled = useMemo(() => {
        const q = settledQuery.trim().toLowerCase();
        return q
            ? settledAndDoneThreads.filter((t) => matchThread(t, q, true))
            : settledAndDoneThreads;
    }, [settledAndDoneThreads, settledQuery, driverById, projectById]);

    const visibleSettled = useMemo(
        () => filteredSettled.slice(0, settledLimit),
        [filteredSettled, settledLimit],
    );

    const groupedProjects = useMemo<ProjGroup[]>(() => {
        const byProj = new Map<string, C.ThreadRecord[]>();
        for (const t of liveThreads)
            (byProj.get(t.projectId) ?? byProj.set(t.projectId, []).get(t.projectId)!).push(t);
        const groups: ProjGroup[] = [];
        const known = new Set<string>();
        const filtering = Boolean(searchQuery.trim() || filterMode !== "all");
        const pushG = (project: C.ProjectRecord, list: C.ThreadRecord[]) =>
            groups.push({
                project,
                roots: Fmt.buildThreadTree(list, pinnedThreadIds),
                count: list.length,
                status: computeProjStatus(list),
            });
        for (const p of projects) {
            known.add(p.id);
            const list = byProj.get(p.id) ?? [];
            if (!filtering || list.length) pushG(p, list);
        }
        const orphans = liveThreads.filter((t) => !known.has(t.projectId));
        if (orphans.length)
            pushG(
                {
                    id: "__unassigned__",
                    name: tr("Workspace"),
                    target: orphans[0].target,
                    createdAt: orphans[0].createdAt,
                    updatedAt: orphans[0].updatedAt,
                },
                orphans,
            );
        return groups;
    }, [projects, liveThreads, searchQuery, filterMode, pinnedThreadIds, tr]);

    const nodeById = useMemo(() => {
        const m = new Map<string, Fmt.ThreadTreeNode>();
        const walk = (nodes: readonly Fmt.ThreadTreeNode[]) => {
            for (const n of nodes) {
                m.set(n.thread.id, n);
                walk(n.children);
            }
        };
        groupedProjects.forEach((g) => walk(g.roots));
        return m;
    }, [groupedProjects]);

    const isExpanded = (node: Fmt.ThreadTreeNode): boolean =>
        expandOverrides.get(node.thread.id) ??
        (node.thread.id === activeThreadId ||
            Fmt.treeNodeContains(
                node,
                (d) =>
                    d.id === activeThreadId ||
                    d.runState === "running" ||
                    d.runState === "waiting_approval" ||
                    d.pendingApprovalCount > 0,
            ));
    const setExpanded = (id: string, val: boolean) =>
        setExpandOverrides((p) => new Map(p).set(id, val));

    const openMenu = (state: MenuState, e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const [vw, vh] =
            typeof window !== "undefined" ? [window.innerWidth, window.innerHeight] : [1280, 800];
        setMenu({
            ...state,
            x: Math.max(8, Math.min(e.clientX, vw - 220)),
            y: Math.max(8, Math.min(e.clientY, vh - 320)),
        });
    };

    const safe =
        props.onSafe ??
        (<T,>(pr: Promise<T>) =>
            pr.then(
                (r) => r,
                () => undefined,
            ));
    const finishRename = (id: string, orig?: string) => {
        const t = renameDraft.trim();
        setRenamingId(undefined);
        if (t && t !== orig && props.client)
            void safe(props.client.updateThread({ threadId: id, title: t }));
    };

    const rowCtx: ThreadRowContext = {
        props,
        driverById,
        projectById,
        renamingId,
        renameDraft,
        setRenameDraft,
        renameCancelRef,
        finishRename,
        cancelRename: () => setRenamingId(undefined),
        isExpanded,
        setExpanded,
        openMenu,
        fileDropThreadId,
        setFileDropThreadId,
        setDraggingThreadId,
        setSettleDropOver,
    };

    const onTreeKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        const tgt = e.target as HTMLElement | null;
        if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.isContentEditable))
            return;
        const items = Array.from(
            treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
        );
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement as HTMLElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const next =
                e.key === "ArrowDown"
                    ? idx < 0
                        ? 0
                        : Math.min(items.length - 1, idx + 1)
                    : idx < 0
                      ? items.length - 1
                      : Math.max(0, idx - 1);
            items[next]?.focus();
            items[next]?.scrollIntoView?.({ block: "nearest" });
        } else if (idx >= 0) {
            const tid = items[idx]?.dataset.threadId;
            const node = tid ? nodeById.get(tid) : undefined;
            if (e.key === "ArrowRight" && node?.children.length) {
                e.preventDefault();
                if (!isExpanded(node)) setExpanded(tid!, true);
                else items[idx + 1]?.focus();
            } else if (e.key === "ArrowLeft") {
                if (node?.children.length && isExpanded(node)) {
                    e.preventDefault();
                    setExpanded(tid!, false);
                } else {
                    const pid = items[idx]?.dataset.parentThreadId;
                    const pEl = pid ? items.find((el) => el.dataset.threadId === pid) : undefined;
                    if (pEl) {
                        e.preventDefault();
                        pEl.focus();
                        pEl.scrollIntoView?.({ block: "nearest" });
                    }
                }
            } else if (e.key === "Enter" && tid) {
                e.preventDefault();
                props.onSelectThread(tid);
                onCloseMobile();
            }
        }
    };

    const confirmBar = pendingDel && (
        <DeleteConfirmBar
            pendingDel={pendingDel}
            onCancel={() => setPendingDel(undefined)}
            onConfirm={() => {
                if (props.client) {
                    void safe(
                        pendingDel.kind === "project"
                            ? props.client.deleteProject(pendingDel.project.id)
                            : props.client.deleteThread(pendingDel.thread.id),
                    );
                }
                setPendingDel(undefined);
            }}
        />
    );

    const [sessionsN, runN, botsN] = [
        props.botSessionsCount ?? 0,
        props.runningBotsCount ?? 0,
        props.botsCount ?? 0,
    ];
    const botsBadge =
        sessionsN > 0 && runN > 0
            ? {
                  text: tr("{sessions} · {running} live", { sessions: sessionsN, running: runN }),
                  live: true,
              }
            : runN > 0
              ? { text: String(runN), live: true }
              : sessionsN > 0
                ? { text: String(sessionsN), live: false }
                : botsN > 0
                  ? { text: String(botsN), live: false }
                  : null;

    const railItems = [
        [
            tr("Settings"),
            tr("Settings (⌘,)"),
            <Ic.SettingsIcon size={16} />,
            () => props.onOpenSettings("general"),
        ],
        [tr("Memory"), undefined, <Ic.BrainIcon size={16} />, () => props.onOpenSettings("memory")],
        [
            tr("Providers & Environments"),
            undefined,
            <Ic.GlobeIcon size={16} />,
            () => props.onOpenSettings("providers"),
        ],
        [
            tr("Toggle theme"),
            props.theme === "dark" ? tr("Switch to light theme") : tr("Switch to dark theme"),
            props.theme === "dark" ? <Ic.SunIcon size={16} /> : <Ic.MoonIcon size={16} />,
            props.onToggleTheme,
        ],
    ] as const;

    const closeThen = (fn: () => void) => () => {
        fn();
        onCloseMobile();
    };

    const onSettleDrop = (e: DragEvent<HTMLButtonElement>) => {
        e.preventDefault();
        setSettleDropOver(false);
        const tid = e.dataTransfer.getData("application/x-harness-thread-id") || draggingThreadId;
        setDraggingThreadId(undefined);
        if (tid && props.onSettleThread) props.onSettleThread(tid, false);
    };

    const settledPanel = (
        <div className="sidebar-settled-panel" data-testid="sidebar-settled-panel">
            <div className="sidebar-settled-header">
                <button
                    type="button"
                    className="sidebar-settled-back-btn"
                    data-testid="sidebar-settled-back-btn"
                    aria-label={tr("Back to sessions")}
                    title={tr("Back to sessions")}
                    onClick={() => setSettledViewOpen(false)}
                >
                    <Ic.ArrowLeftIcon size={14} />
                </button>
                <span className="sidebar-settled-title">{tr("Settled")}</span>
                <span className="sidebar-settled-count tabular-nums">
                    {settledQuery.trim()
                        ? `${filteredSettled.length}/${settledAndDoneThreads.length}`
                        : settledAndDoneThreads.length}
                </span>
            </div>
            <div className="sidebar-settled-search">
                <SearchBox
                    value={settledQuery}
                    label={tr("Search settled...")}
                    placeholder={tr("Search settled...")}
                    onChange={(v) => {
                        setSettledQuery(v);
                        setSettledLimit(SETTLED_PAGE_SIZE);
                    }}
                />
            </div>
            {confirmBar}
            <div
                className="sidebar-settled-list"
                data-testid="sidebar-settled-list"
                onScroll={(e) => {
                    const el = e.currentTarget;
                    if (
                        filteredSettled.length > visibleSettled.length &&
                        el.scrollHeight - el.scrollTop - el.clientHeight < 120
                    )
                        setSettledLimit((n) => n + SETTLED_PAGE_SIZE);
                }}
            >
                {!visibleSettled.length ? (
                    <div className="sidebar-empty">
                        <span>{tr("No settled sessions")}</span>
                    </div>
                ) : (
                    <>
                        {visibleSettled.map((t) => (
                            <SettledThreadRow key={t.id} thread={t} ctx={rowCtx} />
                        ))}
                        {filteredSettled.length > visibleSettled.length && (
                            <button
                                type="button"
                                className="sidebar-settled-load-more"
                                data-testid="sidebar-settled-load-more"
                                onClick={() => setSettledLimit((n) => n + SETTLED_PAGE_SIZE)}
                            >
                                {tr("Load more ({remaining})", {
                                    remaining: filteredSettled.length - visibleSettled.length,
                                })}
                            </button>
                        )}
                    </>
                )}
            </div>
        </div>
    );

    const connAlertCls =
        props.connectionState === "reconnecting" || props.connectionState === "connecting"
            ? "status-dot--waiting"
            : "status-dot--failed";

    return (
        <>
            {props.mobileOpen && (
                <div
                    className="drawer-backdrop drawer-backdrop--sidebar"
                    role="presentation"
                    data-testid="sidebar-backdrop"
                    onClick={onCloseMobile}
                />
            )}
            <aside
                className={`sidebar${props.collapsed ? " sidebar--collapsed" : ""}${props.mobileOpen ? " sidebar--mobile-open" : ""}`}
                aria-label={tr("Workspace sidebar")}
            >
                <div className="sidebar-header">
                    <div className="sidebar-header-left">
                        <IconBtn
                            label={tr("Collapse sidebar")}
                            className="desktop-only"
                            onClick={props.onToggleCollapse}
                        >
                            <Ic.PanelLeftIcon size={16} />
                        </IconBtn>
                        <button
                            type="button"
                            className="sidebar-brand"
                            onClick={closeThen(props.onOpenLaunchpad)}
                        >
                            <Ic.HarnessLogo size={18} />
                            <span>DevShell Harness</span>
                        </button>
                        {props.connectionState !== "connected" && (
                            <span
                                className={`status-dot ${connAlertCls}`}
                                data-testid="connection-alert-dot"
                                title={tr("Connection: {state}", { state: props.connectionState })}
                            />
                        )}
                    </div>
                    <IconBtn
                        label={tr("Close sidebar")}
                        title={tr("Close sidebar (Esc)")}
                        className="mobile-only"
                        onClick={onCloseMobile}
                    >
                        <Ic.XIcon size={15} />
                    </IconBtn>
                </div>

                {settledViewOpen ? (
                    settledPanel
                ) : (
                    <>
                        <div className="sidebar-search-row">
                            <SearchBox
                                value={searchQuery}
                                label={tr("Search threads")}
                                placeholder={tr("Search...")}
                                onChange={setSearchQuery}
                            />
                            <IconBtn
                                label={tr(FILTER_LABEL[filterMode])}
                                variant={filterMode === "all" ? "ghost" : "secondary"}
                                onClick={() => setFilterMode((p) => FILTER_NEXT[p])}
                            >
                                <Ic.FilterIcon size={15} />
                            </IconBtn>
                            <IconBtn
                                label={tr("Open or create project")}
                                testId="sidebar-add-project-icon-btn"
                                onClick={closeThen(props.onOpenNewProject)}
                            >
                                <Ic.FolderPlusIcon size={15} />
                            </IconBtn>
                            <IconBtn
                                label={tr("New session")}
                                onClick={closeThen(() => props.onOpenNewThread())}
                            >
                                <Ic.EditSquareIcon size={15} />
                            </IconBtn>
                        </div>

                        {props.onOpenBots && (
                            <div className="sidebar-nav-section">
                                <button
                                    type="button"
                                    className={`sidebar-nav-btn${activeView === "bots" ? " sidebar-nav-btn--active" : ""}`}
                                    aria-current={activeView === "bots" ? "page" : undefined}
                                    data-testid="sidebar-bots-btn"
                                    onClick={closeThen(props.onOpenBots)}
                                >
                                    <Ic.BotIcon size={14} className="sidebar-nav-icon" />
                                    <span className="sidebar-nav-label">{tr("Bots")}</span>
                                    {botsBadge && (
                                        <span
                                            className={`sidebar-nav-badge tabular-nums${botsBadge.live ? " sidebar-nav-badge--running" : ""}`}
                                        >
                                            {botsBadge.text}
                                        </span>
                                    )}
                                </button>
                            </div>
                        )}

                        <div
                            className="sidebar-projects-header"
                            data-testid="sidebar-projects-header"
                        >
                            <span className="sidebar-projects-title">{tr("PROJECTS")}</span>
                            <button
                                type="button"
                                className="sidebar-projects-add-btn"
                                aria-label={tr("+ Project")}
                                title={tr("Open or create project")}
                                data-testid="sidebar-projects-add-btn"
                                onClick={closeThen(props.onOpenNewProject)}
                            >
                                <Ic.PlusIcon size={11} />
                                <span>{tr("Project")}</span>
                            </button>
                        </div>

                        {confirmBar}

                        <div
                            ref={treeRef}
                            className="sidebar-tree"
                            role="tree"
                            aria-label={tr("Session threads")}
                            onKeyDown={onTreeKey}
                        >
                            {!groupedProjects.length ? (
                                <div className="sidebar-empty">
                                    <span>{tr("No matching sessions")}</span>
                                    <Btn
                                        icon={<Ic.PlusIcon size={13} />}
                                        onClick={() =>
                                            projects.length
                                                ? props.onOpenNewThread()
                                                : props.onOpenNewProject()
                                        }
                                    >
                                        {projects.length ? tr("New session") : tr("Add project")}
                                    </Btn>
                                </div>
                            ) : (
                                groupedProjects.map((g) => (
                                    <ProjectGroupView
                                        key={g.project.id}
                                        group={g}
                                        isCol={collapsedProjs.has(g.project.id)}
                                        onToggleCol={() =>
                                            setCollapsedProjs((prev) =>
                                                toggleSet(prev, g.project.id),
                                            )
                                        }
                                        collapsedGroups={collapsedGroups}
                                        onToggleGroup={(gid) =>
                                            setCollapsedGroups((prev) => toggleSet(prev, gid))
                                        }
                                        ctx={rowCtx}
                                    />
                                ))
                            )}
                            {snoozedThreads.length > 0 && (
                                <div
                                    className="sidebar-done-section"
                                    data-testid="sidebar-snoozed-section"
                                >
                                    <button
                                        type="button"
                                        className="sidebar-done-toggle"
                                        aria-expanded={snoozedExpanded}
                                        onClick={() => setSnoozedExpanded((v) => !v)}
                                    >
                                        <span className="tabular-nums">
                                            {tr("Snoozed ({count})", {
                                                count: snoozedThreads.length,
                                            })}
                                        </span>
                                        <Ic.ChevronRightIcon
                                            size={13}
                                            className={`chevron-rot${snoozedExpanded ? " chevron-rot--open" : ""}`}
                                        />
                                    </button>
                                    {snoozedExpanded && (
                                        <div className="project-group-list">
                                            {Fmt.buildThreadTree(
                                                snoozedThreads,
                                                pinnedThreadIds,
                                            ).map((n) => (
                                                <MainThreadRow
                                                    key={n.thread.id}
                                                    node={n}
                                                    ctx={rowCtx}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {(settledAndDoneThreads.length > 0 ||
                            (draggingThreadId && props.onSettleThread)) && (
                            <button
                                type="button"
                                className={`sidebar-settled-bar${settleDropOver ? " sidebar-dropzone--active" : ""}`}
                                data-testid="sidebar-settled-dropzone"
                                onClick={() => {
                                    setSettledViewOpen(true);
                                    setSettledQuery("");
                                    setSettledLimit(SETTLED_PAGE_SIZE);
                                }}
                                onDragOver={(e) => {
                                    if (!props.onSettleThread) return;
                                    e.preventDefault();
                                    e.dataTransfer.dropEffect = "move";
                                    if (!settleDropOver) setSettleDropOver(true);
                                }}
                                onDragLeave={() => setSettleDropOver(false)}
                                onDrop={onSettleDrop}
                            >
                                <span className="sidebar-settled-bar-label">
                                    {draggingThreadId ? tr("Drop here to Settle") : tr("Settled")}
                                </span>
                                <span className="sidebar-settled-bar-meta">
                                    <span className="sidebar-settled-bar-count tabular-nums">
                                        {settledAndDoneThreads.length}
                                    </span>
                                    <Ic.ChevronRightIcon
                                        size={13}
                                        className="sidebar-settled-bar-chevron"
                                    />
                                </span>
                            </button>
                        )}
                    </>
                )}

                <div className="sidebar-rail" role="toolbar" aria-label={tr("Workspace tools")}>
                    {railItems.map(([label, title, icon, onClick]) => (
                        <IconBtn key={label} label={label} title={title} onClick={onClick}>
                            {icon}
                        </IconBtn>
                    ))}
                </div>
            </aside>

            {menu && (
                <SidebarContextMenu
                    menu={menu}
                    p={props}
                    onClose={() => setMenu(undefined)}
                    onStartRename={(t) => {
                        renameCancelRef.current = false;
                        setRenamingId(t.id);
                        setRenameDraft(t.title);
                    }}
                    onPendingDel={setPendingDel}
                />
            )}
        </>
    );
});
