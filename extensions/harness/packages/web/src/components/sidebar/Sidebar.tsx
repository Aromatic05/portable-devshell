import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent,
    type ReactNode,
} from "react";
import * as Fmt from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import "../../styles/palette-sidebar.css";
import type { SettingsTabId } from "../modals/SettingsModal.js";
import * as Ic from "../ui/Icons.js";
import { Btn, Dot, IconBtn, Monogram } from "../ui/Primitives.js";

const DONE_KEY = "devshell.harness.sidebar.doneExpanded";

export interface SidebarProps {
    connectionState: ConnectionState;
    projects: readonly C.ProjectRecord[];
    threads: readonly C.ThreadRecord[];
    drivers?: readonly C.DriverStatusEntry[];
    activeThreadId?: string;
    activeView?: "chat" | "bots";
    botsCount?: number;
    runningBotsCount?: number;
    botSessionsCount?: number;
    confirmThreadDelete?: boolean;
    pinnedThreadIds: ReadonlySet<string>;
    theme: ThemeMode;
    collapsed: boolean;
    mobileOpen: boolean;
    onSelectThread: (threadId: string) => void;
    onOpenLaunchpad: () => void;
    onOpenBots?: () => void;
    onToggleTheme: () => void;
    onToggleCollapse: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string) => void;
    onDeleteProject: (projectId: string) => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onTogglePinThread: (thread: C.ThreadRecord) => void;
    onRenameThread: (threadId: string, title: string) => void;
    onSpawnSubagent: (thread: C.ThreadRecord) => void;
    onArchiveThread: (threadId: string, archived?: boolean) => void;
    onUnarchiveThread?: (threadId: string) => void;
    onToggleUnread?: (threadId: string, unread: boolean) => void;
    onMoveThreadProject?: (threadId: string, projectId: string) => void;
    onCopyThreadLink?: (thread: C.ThreadRecord) => void;
    onDeleteThread: (threadId: string) => void;
    onCopyPath: (path: string) => void;
    onCloseMobile: () => void;
}

type FilterMode = "all" | "active" | "approvals";
type MenuState =
    | { kind: "thread"; thread: C.ThreadRecord; x: number; y: number }
    | { kind: "project"; project: C.ProjectRecord; x: number; y: number };
type PendingDel =
    { kind: "project"; project: C.ProjectRecord } | { kind: "thread"; thread: C.ThreadRecord };
type ProjStatus = "waiting" | "failed" | "running" | "unread" | "completed" | undefined;
type MenuRow = "div" | [ReactNode, string, () => void, ("danger" | "mono")?];
type ProjGroup = {
    project: C.ProjectRecord;
    roots: Fmt.ThreadTreeNode[];
    count: number;
    status: ProjStatus;
};

function computeProjStatus(list: readonly C.ThreadRecord[]): ProjStatus {
    let running = false,
        failed = false,
        unread = false,
        completed = false;
    for (const t of list) {
        if (t.pendingApprovalCount > 0 || t.runState === "waiting_approval") return "waiting";
        if (t.runState === "failed") failed = true;
        else if (Fmt.isThreadActiveRunState(t.runState)) running = true;
        if (t.unread) unread = true;
        if (t.runState === "completed") completed = true;
    }
    return failed
        ? "failed"
        : running
          ? "running"
          : unread
            ? "unread"
            : completed
              ? "completed"
              : undefined;
}

const getThreadLink = (t: C.ThreadRecord) =>
    `${typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}` : "/"}#thread=${encodeURIComponent(t.id)}`;

function SidebarContextMenu({
    menu,
    p,
    onClose,
    onStartRename,
    onPendingDel,
}: {
    menu: MenuState;
    p: SidebarProps;
    onClose: () => void;
    onStartRename: (t: C.ThreadRecord) => void;
    onPendingDel: (d: PendingDel) => void;
}) {
    const ref = useRef<HTMLDivElement | null>(null);
    const [moveOpen, setMoveOpen] = useState(false);
    const [pos, setPos] = useState<{ left: number; top: number } | undefined>();

    useEffect(() => {
        const onDown = (e: globalThis.MouseEvent) => {
            if (ref.current && !ref.current.contains(e.target as Node)) onClose();
        };
        window.addEventListener("mousedown", onDown);
        return () => window.removeEventListener("mousedown", onDown);
    }, [onClose]);

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || typeof window === "undefined") {
            setPos({ left: menu.x, top: menu.y });
            return;
        }
        const r = el.getBoundingClientRect();
        setPos({
            left: Math.max(8, Math.min(menu.x, (window.innerWidth || 1280) - r.width - 8)),
            top: Math.max(8, Math.min(menu.y, (window.innerHeight || 800) - r.height - 8)),
        });
    }, [menu, moveOpen]);

    useEffect(() => {
        ref.current
            ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
            ?.focus({ preventScroll: true });
    }, [menu]);

    const act = (fn: () => void) => () => {
        fn();
        onClose();
    };
    const renderRows = (rows: readonly (MenuRow | false | undefined)[]) =>
        rows
            .filter((x): x is MenuRow => Boolean(x))
            .map((r, i) =>
                r === "div" ? (
                    <div key={`d-${i}`} className="context-menu-divider" />
                ) : (
                    <button
                        key={r[1]}
                        type="button"
                        role="menuitem"
                        className={`context-menu-item${r[3] === "danger" ? " context-menu-item--danger" : ""}`}
                        onClick={act(r[2])}
                    >
                        {r[0]}
                        <span
                            className={r[3] === "mono" ? "mono" : undefined}
                            dir={r[3] === "mono" ? "ltr" : undefined}
                        >
                            {r[1]}
                        </span>
                    </button>
                ),
            );

    const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        const items = Array.from(
            ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
        );
        if (!items.length) return;
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        const idx =
            e.key === "ArrowDown"
                ? cur < 0
                    ? 0
                    : (cur + 1) % items.length
                : e.key === "ArrowUp"
                  ? cur < 0
                      ? items.length - 1
                      : (cur - 1 + items.length) % items.length
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? items.length - 1
                      : -1;
        if (idx >= 0) {
            e.preventDefault();
            items[idx]?.focus({ preventScroll: true });
        }
    };

    const renderProjectMenu = (pr: C.ProjectRecord) =>
        renderRows([
            [<Ic.PlusIcon size={13} />, "New Session", () => p.onOpenNewThread(pr.id)],
            [
                <Ic.SettingsIcon size={13} />,
                "Project Settings…",
                () => p.onOpenProjectSettings(pr.id),
            ],
            [
                <Ic.CopyIcon size={13} />,
                "Copy Target Path",
                () => p.onCopyPath(`${pr.target.instance}:${pr.target.path}`),
            ],
            "div",
            [
                <Ic.TrashIcon size={13} />,
                "Delete Project",
                () => onPendingDel({ kind: "project", project: pr }),
                "danger",
            ],
        ]);

    const renderThreadMenu = (t: C.ThreadRecord) => {
        const moveTargets = p.projects.filter((x) => x.id !== t.projectId);
        return (
            <>
                {renderRows([
                    [
                        <Ic.PinIcon size={13} />,
                        t.pinned || p.pinnedThreadIds.has(t.id) ? "Unpin" : "Pin",
                        () => p.onTogglePinThread(t),
                    ],
                    p.onToggleUnread && [
                        <Ic.MessageSquareIcon size={13} />,
                        t.unread ? "Mark Read" : "Mark Unread",
                        () => p.onToggleUnread!(t.id, !t.unread),
                    ],
                    [<Ic.PencilIcon size={13} />, "Rename…", () => onStartRename(t)],
                    [<Ic.PlusIcon size={13} />, "Spawn Subagent", () => p.onSpawnSubagent(t)],
                ])}
                {p.onMoveThreadProject && moveTargets.length > 0 && (
                    <>
                        <button
                            type="button"
                            role="menuitem"
                            aria-expanded={moveOpen}
                            className="context-menu-item context-menu-item--split"
                            onClick={() => setMoveOpen((v) => !v)}
                        >
                            <span className="context-menu-item-left">
                                <Ic.FolderIcon size={13} />
                                <span>Move to Project…</span>
                            </span>
                            <Ic.ChevronRightIcon
                                size={12}
                                className={`chevron-rot${moveOpen ? " chevron-rot--open" : ""}`}
                            />
                        </button>
                        {moveOpen && (
                            <div className="context-menu-submenu" role="menu">
                                {moveTargets.map((tp) => (
                                    <button
                                        key={tp.id}
                                        type="button"
                                        role="menuitem"
                                        className="context-menu-subitem"
                                        onClick={act(() => p.onMoveThreadProject!(t.id, tp.id))}
                                    >
                                        <Monogram name={tp.name} />
                                        <span>{tp.name}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </>
                )}
                {renderRows([
                    "div",
                    [<Ic.CopyIcon size={13} />, "Copy Path", () => p.onCopyPath(t.path), "mono"],
                    [
                        <Ic.CopyIcon size={13} />,
                        "Copy Link",
                        () =>
                            p.onCopyThreadLink
                                ? p.onCopyThreadLink(t)
                                : p.onCopyPath(getThreadLink(t)),
                    ],
                    [<Ic.CopyIcon size={13} />, "Copy Thread ID", () => p.onCopyPath(t.id)],
                    "div",
                    t.lifecycle === "alive" && [
                        <Ic.ArchiveIcon size={13} />,
                        "Archive",
                        () => p.onArchiveThread(t.id, true),
                    ],
                    t.lifecycle === "archived" && [
                        <Ic.RotateCcwIcon size={13} />,
                        "Restore / Unarchive",
                        () =>
                            p.onUnarchiveThread
                                ? p.onUnarchiveThread(t.id)
                                : p.onArchiveThread(t.id, false),
                    ],
                    [
                        <Ic.TrashIcon size={13} />,
                        "Delete",
                        () =>
                            (p.confirmThreadDelete ?? true)
                                ? onPendingDel({ kind: "thread", thread: t })
                                : p.onDeleteThread(t.id),
                        "danger",
                    ],
                ])}
            </>
        );
    };

    return (
        <div
            ref={ref}
            className="context-menu"
            role="menu"
            style={{ left: pos?.left ?? menu.x, top: pos?.top ?? menu.y }}
            onKeyDown={onMenuKey}
        >
            {menu.kind === "project"
                ? renderProjectMenu(menu.project)
                : renderThreadMenu(menu.thread)}
        </div>
    );
}

export function Sidebar(props: SidebarProps) {
    const {
        connectionState,
        projects,
        threads,
        drivers = [],
        activeThreadId,
        activeView = "chat",
        botsCount = 0,
        runningBotsCount = 0,
        botSessionsCount,
        pinnedThreadIds,
        theme,
        collapsed,
        mobileOpen,
        onSelectThread,
        onOpenLaunchpad,
        onOpenBots,
        onToggleTheme,
        onToggleCollapse,
        onOpenNewThread,
        onOpenNewProject,
        onOpenProjectSettings,
        onDeleteProject,
        onOpenSettings,
        onRenameThread,
        onDeleteThread,
        onCloseMobile,
    } = props;

    const [searchQuery, setSearchQuery] = useState("");
    const [filterMode, setFilterMode] = useState<FilterMode>("all");
    const [collapsedProjs, setCollapsedProjs] = useState<ReadonlySet<string>>(() => new Set());
    const [expandOverrides, setExpandOverrides] = useState<ReadonlyMap<string, boolean>>(
        () => new Map(),
    );
    const [doneExpanded, setDoneExpanded] = useState(() => {
        try {
            return globalThis.localStorage?.getItem(DONE_KEY) === "true";
        } catch {
            return false;
        }
    });
    const [menu, setMenu] = useState<MenuState | undefined>();
    const [pendingDel, setPendingDel] = useState<PendingDel | undefined>();
    const [renamingId, setRenamingId] = useState<string | undefined>();
    const [renameDraft, setRenameDraft] = useState("");
    const treeRef = useRef<HTMLDivElement | null>(null);
    const renameCancelRef = useRef(false);
    const driverById = useMemo(() => new Map(drivers.map((d) => [d.config.id, d])), [drivers]);

    useEffect(() => {
        if (!menu && !pendingDel && !mobileOpen) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            e.preventDefault();
            e.stopPropagation();
            if (menu) setMenu(undefined);
            else if (pendingDel) setPendingDel(undefined);
            else if (mobileOpen) onCloseMobile();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [menu, pendingDel, mobileOpen, onCloseMobile]);

    const { liveThreads, doneThreads } = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        const live: C.ThreadRecord[] = [];
        const done: C.ThreadRecord[] = [];
        for (const t of threads) {
            if (filterMode === "active" && !Fmt.isThreadActiveRunState(t.runState)) continue;
            if (filterMode === "approvals" && t.pendingApprovalCount === 0) continue;
            if (q) {
                const drv = driverById.get(t.driverInstanceId);
                const hay =
                    `${t.title} ${t.path} ${t.sid} ${t.driverKind} ${t.model ?? ""} ${drv?.config.name ?? ""} ${t.target.instance} ${t.target.worktree?.branch ?? ""}`.toLowerCase();
                if (!hay.includes(q)) continue;
            }
            (t.lifecycle === "terminated" || t.lifecycle === "archived" ? done : live).push(t);
        }
        return { liveThreads: live, doneThreads: done };
    }, [threads, searchQuery, filterMode, driverById]);

    const groupedProjects = useMemo<ProjGroup[]>(() => {
        const byProj = new Map<string, C.ThreadRecord[]>();
        for (const t of liveThreads)
            byProj.set(t.projectId, [...(byProj.get(t.projectId) ?? []), t]);
        const groups: ProjGroup[] = [];
        const known = new Set<string>();
        const filtering = Boolean(searchQuery.trim() || filterMode !== "all");
        for (const p of projects) {
            known.add(p.id);
            const list = byProj.get(p.id) ?? [];
            if (filtering && !list.length) continue;
            groups.push({
                project: p,
                roots: Fmt.buildThreadTree(list, pinnedThreadIds),
                count: list.length,
                status: computeProjStatus(list),
            });
        }
        const orphans = liveThreads.filter((t) => !known.has(t.projectId));
        if (orphans.length) {
            groups.push({
                project: {
                    id: "__unassigned__",
                    name: "Workspace",
                    target: orphans[0].target,
                    createdAt: orphans[0].createdAt,
                    updatedAt: orphans[0].updatedAt,
                },
                roots: Fmt.buildThreadTree(orphans, pinnedThreadIds),
                count: orphans.length,
                status: computeProjStatus(orphans),
            });
        }
        return groups;
    }, [projects, liveThreads, searchQuery, filterMode, pinnedThreadIds]);

    const nodeById = useMemo(() => {
        const m = new Map<string, Fmt.ThreadTreeNode>();
        const walk = (nodes: readonly Fmt.ThreadTreeNode[]) => {
            for (const n of nodes) {
                m.set(n.thread.id, n);
                walk(n.children);
            }
        };
        groupedProjects.forEach((g) => walk(g.roots));
        if (doneExpanded && doneThreads.length)
            walk(Fmt.buildThreadTree(doneThreads, pinnedThreadIds));
        return m;
    }, [groupedProjects, doneExpanded, doneThreads, pinnedThreadIds]);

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
        const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
        const vh = typeof window !== "undefined" ? window.innerHeight : 800;
        setMenu({
            ...state,
            x: Math.max(8, Math.min(e.clientX, vw - 220)),
            y: Math.max(8, Math.min(e.clientY, vh - 320)),
        });
    };

    const finishRename = (id: string, orig?: string) => {
        const t = renameDraft.trim();
        setRenamingId(undefined);
        if (t && t !== orig) onRenameThread(id, t);
    };

    const renderRename = (t: C.ThreadRecord, sub: boolean) => (
        <form
            className={`thread-rename-form${sub ? " subagent-rename-form" : ""}`}
            onSubmit={(e: FormEvent) => {
                e.preventDefault();
                renameCancelRef.current = true;
                finishRename(t.id, t.title);
            }}
        >
            <input
                type="text"
                className="ui-input ui-input--sm"
                aria-label={sub ? "Rename subagent" : "Rename session"}
                value={renameDraft}
                autoFocus
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        renameCancelRef.current = true;
                        setRenamingId(undefined);
                    }
                }}
                onBlur={() => {
                    if (renameCancelRef.current) {
                        renameCancelRef.current = false;
                        return;
                    }
                    finishRename(t.id, t.title);
                }}
            />
        </form>
    );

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
            if (e.key === "ArrowRight" && node && node.children.length > 0) {
                e.preventDefault();
                if (!isExpanded(node)) setExpanded(tid!, true);
                else items[idx + 1]?.focus();
            } else if (e.key === "ArrowLeft") {
                if (node && node.children.length > 0 && isExpanded(node)) {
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
                onSelectThread(tid);
                onCloseMobile();
            }
        }
    };

    const renderSubagent = (node: Fmt.ThreadTreeNode, parentId: string): ReactNode => {
        const { thread: t, children } = node;
        const active = t.id === activeThreadId;
        const pinned = Boolean(t.pinned || pinnedThreadIds.has(t.id));
        const hasKids = children.length > 0;
        const exp = hasKids && isExpanded(node);
        const leaf = Fmt.getLeafPathName(t.path, t.title);
        const drv = driverById.get(t.driverInstanceId);
        const openTMenu = (e: MouseEvent) =>
            openMenu({ kind: "thread", thread: t, x: e.clientX, y: e.clientY }, e);
        return (
            <div key={t.id} className="subagent-node" data-testid={`subagent-node-${t.id}`}>
                <div
                    className={`subagent-row-wrap${active ? " subagent-row-wrap--active" : ""}`}
                    onContextMenu={openTMenu}
                >
                    {hasKids ? (
                        <button
                            type="button"
                            className="subagent-tree-toggle"
                            aria-label={exp ? `Collapse ${leaf}` : `Expand ${leaf}`}
                            aria-expanded={exp}
                            onClick={(e) => {
                                e.stopPropagation();
                                setExpanded(t.id, !exp);
                            }}
                        >
                            <Ic.ChevronRightIcon
                                size={11}
                                className={`chevron-rot${exp ? " chevron-rot--open" : ""}`}
                            />
                        </button>
                    ) : (
                        <span className="subagent-tree-spacer" aria-hidden="true" />
                    )}
                    {renamingId === t.id ? (
                        renderRename(t, true)
                    ) : (
                        <>
                            <button
                                type="button"
                                role="treeitem"
                                aria-selected={active}
                                aria-expanded={hasKids ? exp : undefined}
                                data-thread-id={t.id}
                                data-parent-thread-id={parentId}
                                className={`subagent-row${active ? " subagent-row--active" : ""}${t.unread ? " thread-row--unread" : ""}`}
                                title={`${t.title} (${t.path})`}
                                onClick={() => {
                                    onSelectThread(t.id);
                                    onCloseMobile();
                                }}
                            >
                                <span className="subagent-glyph-slot">
                                    <Ic.ProviderGlyph
                                        driver={t.driverKind}
                                        hint={
                                            drv
                                                ? `${drv.config.name} ${drv.config.command ?? ""}`
                                                : ""
                                        }
                                        size={13}
                                    />
                                    {Fmt.isThreadActiveRunState(t.runState) && (
                                        <span
                                            className={`${Fmt.getRunStateDotClass(t.runState)} subagent-live-dot`}
                                            title={t.runState}
                                        />
                                    )}
                                </span>
                                {pinned && (
                                    <Ic.PinIcon
                                        size={10}
                                        className="subagent-pin-icon"
                                        aria-label="Pinned"
                                    />
                                )}
                                {t.unread && (
                                    <span
                                        className="thread-unread-dot"
                                        aria-label="Unread"
                                        title="Unread"
                                    />
                                )}
                                <span className="subagent-leaf-name mono" dir="ltr">
                                    {leaf}
                                </span>
                                <span className="subagent-row-right">
                                    {t.pendingApprovalCount > 0 ? (
                                        <span
                                            className="thread-approval-dot tabular-nums"
                                            title={`${t.pendingApprovalCount} pending approval`}
                                        >
                                            {t.pendingApprovalCount}
                                        </span>
                                    ) : t.runState === "running" ? (
                                        <span className="subagent-status-chip subagent-status-chip--running">
                                            run
                                        </span>
                                    ) : t.runState === "failed" ? (
                                        <span className="subagent-status-chip subagent-status-chip--failed">
                                            err
                                        </span>
                                    ) : t.runState === "completed" ? (
                                        <Ic.CheckIcon size={11} className="subagent-done-icon" />
                                    ) : null}
                                </span>
                            </button>
                            <button
                                type="button"
                                className="thread-more-btn thread-more-btn--compact"
                                aria-label={`Thread actions for ${t.title}`}
                                title="Thread actions"
                                onClick={openTMenu}
                            >
                                <Ic.MoreHorizontalIcon size={13} />
                            </button>
                        </>
                    )}
                </div>
                {hasKids && exp && (
                    <div className="subagent-tree-branch" role="group">
                        {children.map((c) => renderSubagent(c, t.id))}
                    </div>
                )}
            </div>
        );
    };

    const renderMainThread = (node: Fmt.ThreadTreeNode) => {
        const { thread: t, children } = node;
        const active = t.id === activeThreadId;
        const pinned = Boolean(t.pinned || pinnedThreadIds.has(t.id));
        const isBot = Boolean(t.isBot || t.origin === "bot");
        const hasKids = children.length > 0;
        const exp = hasKids && isExpanded(node);
        const childCount = hasKids ? Fmt.countDescendants(node) : 0;
        const relTime = Fmt.formatRelativeTime(t.lastActivity ?? t.updatedAt);
        const drv = driverById.get(t.driverInstanceId);
        const isAgy = /agy|antigravity/iu.test(t.driverInstanceId);
        const rawLabel =
            drv || t.model?.trim()
                ? Fmt.resolveFriendlyModelLabel(drv, t.model, t.driverKind)
                : t.driverKind === "acp" && isAgy
                  ? "Antigravity (agy)"
                  : Fmt.formatDriverLabel(t.driverKind);
        const driverLabel = rawLabel === "ACP" && isAgy ? "Antigravity (agy)" : rawLabel;
        const openTMenu = (e: MouseEvent) =>
            openMenu({ kind: "thread", thread: t, x: e.clientX, y: e.clientY }, e);

        return (
            <div key={t.id} className="main-thread-group">
                <div
                    className={`thread-row-wrap${active ? " thread-row-wrap--active" : ""}`}
                    onContextMenu={openTMenu}
                >
                    {renamingId === t.id ? (
                        renderRename(t, false)
                    ) : (
                        <button
                            type="button"
                            role="treeitem"
                            aria-selected={active}
                            aria-expanded={hasKids ? exp : undefined}
                            data-thread-id={t.id}
                            className={`thread-row${active ? " thread-row--active" : ""}${t.unread ? " thread-row--unread" : ""}`}
                            onClick={() => {
                                onSelectThread(t.id);
                                onCloseMobile();
                            }}
                        >
                            <div className="thread-row-main">
                                <div className="thread-row-line1">
                                    <span className="thread-row-title-wrap">
                                        {t.unread && (
                                            <span
                                                className="thread-unread-dot"
                                                aria-label="Unread"
                                                title="Unread"
                                            />
                                        )}
                                        {pinned && (
                                            <Ic.PinIcon
                                                size={11}
                                                className="thread-pin-icon"
                                                aria-label="Pinned"
                                            />
                                        )}
                                        {isBot && (
                                            <span
                                                className="thread-bot-badge"
                                                aria-label="Bot session"
                                                title={
                                                    t.botPersona?.name
                                                        ? `Bot: ${t.botPersona.name}`
                                                        : "Bot session"
                                                }
                                                data-testid={`thread-bot-badge-${t.id}`}
                                            >
                                                <Ic.BotIcon size={10} />
                                            </span>
                                        )}
                                        <span className="thread-row-title" dir="auto">
                                            {t.title}
                                        </span>
                                    </span>
                                    <span className="thread-row-status tabular-nums">
                                        {t.pendingApprovalCount > 0 ? (
                                            <span
                                                className="thread-approval-dot"
                                                title={`${t.pendingApprovalCount} pending approval`}
                                            >
                                                {t.pendingApprovalCount}
                                            </span>
                                        ) : Fmt.isThreadActiveRunState(t.runState) ? (
                                            <span
                                                className={Fmt.getRunStateDotClass(t.runState)}
                                                title={t.runState}
                                            />
                                        ) : t.runState === "completed" ? (
                                            <span className="thread-status-quiet" title="Done">
                                                <Ic.CheckIcon size={11} />
                                                <span>{relTime}</span>
                                            </span>
                                        ) : (
                                            <span className="thread-status-quiet">{relTime}</span>
                                        )}
                                    </span>
                                </div>
                                <div className="thread-row-line2">
                                    <span className="thread-row-instance" dir="ltr">
                                        <Ic.MonitorIcon size={11} />
                                        <span>{t.target.instance}</span>
                                        <span className="meta-dot">·</span>
                                        <span className="thread-row-driver">{driverLabel}</span>
                                    </span>
                                    {hasKids && <span className="thread-children-placeholder" />}
                                </div>
                            </div>
                        </button>
                    )}
                    {hasKids && renamingId !== t.id && (
                        <button
                            type="button"
                            className="thread-children-pill"
                            aria-label={
                                exp
                                    ? `Collapse subagents for ${t.title}`
                                    : `Expand subagents for ${t.title}`
                            }
                            aria-expanded={exp}
                            title={`${childCount} subagent${childCount === 1 ? "" : "s"}`}
                            onClick={(e) => {
                                e.stopPropagation();
                                setExpanded(t.id, !exp);
                            }}
                        >
                            <Ic.ChevronRightIcon
                                size={10}
                                className={`chevron-rot${exp ? " chevron-rot--open" : ""}`}
                            />
                            <span className="tabular-nums">{childCount}</span>
                        </button>
                    )}
                    {renamingId !== t.id && (
                        <button
                            type="button"
                            className="thread-more-btn"
                            aria-label={`Thread actions for ${t.title}`}
                            title="Thread actions"
                            onClick={openTMenu}
                        >
                            <Ic.MoreHorizontalIcon size={14} />
                        </button>
                    )}
                </div>
                {hasKids && exp && (
                    <div
                        className="subagent-tree-branch"
                        role="group"
                        aria-label={`Subagents of ${t.title}`}
                    >
                        {children.map((c) => renderSubagent(c, t.id))}
                    </div>
                )}
            </div>
        );
    };

    const renderProjectGroup = ({ project: p, roots, count, status }: ProjGroup) => {
        const isCol = collapsedProjs.has(p.id);
        const toggleCol = () =>
            setCollapsedProjs((prev) => {
                const n = new Set(prev);
                if (n.has(p.id)) n.delete(p.id);
                else n.add(p.id);
                return n;
            });
        return (
            <div key={p.id} className="project-group">
                <div
                    className="project-group-header"
                    onContextMenu={(e) => {
                        if (p.id !== "__unassigned__")
                            openMenu(
                                { kind: "project", project: p, x: e.clientX, y: e.clientY },
                                e,
                            );
                    }}
                >
                    <button
                        type="button"
                        className="project-group-toggle"
                        title={`${p.target.instance}:${p.target.path}`}
                        aria-expanded={!isCol}
                        onClick={toggleCol}
                    >
                        <Monogram name={p.name} />
                        <span className="project-group-name">{p.name}</span>
                        {isCol && (count > 0 || status) && (
                            <span className="project-collapsed-meta">
                                {status && <Dot status={status} />}
                                {count > 0 && (
                                    <span className="project-count-pill tabular-nums">{count}</span>
                                )}
                            </span>
                        )}
                    </button>
                    <div className="project-header-actions">
                        {p.id !== "__unassigned__" && (
                            <>
                                <button
                                    type="button"
                                    className="project-action-btn"
                                    aria-label={`New session in ${p.name}`}
                                    title={`New session in ${p.name}`}
                                    onClick={() => {
                                        onOpenNewThread(p.id);
                                        onCloseMobile();
                                    }}
                                >
                                    <Ic.PlusIcon size={13} />
                                </button>
                                <button
                                    type="button"
                                    className="project-action-btn"
                                    aria-label={`Project settings for ${p.name}`}
                                    title={`Project settings for ${p.name}`}
                                    onClick={() => {
                                        onOpenProjectSettings(p.id);
                                        onCloseMobile();
                                    }}
                                >
                                    <Ic.SettingsIcon size={13} />
                                </button>
                            </>
                        )}
                        <button
                            type="button"
                            className="project-chevron-btn"
                            aria-label={isCol ? `Expand ${p.name}` : `Collapse ${p.name}`}
                            onClick={toggleCol}
                        >
                            <Ic.ChevronDownIcon
                                size={12}
                                className={`project-chevron-icon${isCol ? " project-chevron-icon--collapsed" : ""}`}
                            />
                        </button>
                    </div>
                </div>
                {!isCol && (
                    <div className="project-group-list">
                        {roots.length === 0 ? (
                            <div className="project-empty-hint">No sessions yet</div>
                        ) : (
                            roots.map(renderMainThread)
                        )}
                    </div>
                )}
            </div>
        );
    };

    const renderConfirmBar = (d: PendingDel) => (
        <div
            className="sidebar-confirm-bar"
            role="alertdialog"
            aria-label="Confirm deletion"
            data-testid="sidebar-delete-confirm"
        >
            <div className="sidebar-confirm-text">
                {d.kind === "project" ? (
                    <>
                        Delete project <strong>{d.project.name}</strong>?
                    </>
                ) : (
                    <>
                        Delete session <strong>{d.thread.title}</strong>?
                    </>
                )}
            </div>
            <div className="sidebar-confirm-sub">
                {d.kind === "project"
                    ? "This permanently removes the project and its associated session records."
                    : "This permanently removes conversation history and any isolated worktree."}
            </div>
            <div className="sidebar-confirm-actions">
                <Btn onClick={() => setPendingDel(undefined)}>Cancel</Btn>
                <Btn
                    variant="danger"
                    onClick={() => {
                        if (d.kind === "project") onDeleteProject(d.project.id);
                        else onDeleteThread(d.thread.id);
                        setPendingDel(undefined);
                    }}
                >
                    Confirm Delete
                </Btn>
            </div>
        </div>
    );

    const toggleDone = () =>
        setDoneExpanded((p) => {
            const n = !p;
            try {
                globalThis.localStorage?.setItem(DONE_KEY, String(n));
            } catch {
                /* ignore */
            }
            return n;
        });

    const filterTitle =
        filterMode === "all"
            ? "Filter threads (All)"
            : filterMode === "active"
              ? "Filter: Active runs (click to cycle)"
              : "Filter: Pending approvals (click to reset)";
    const sessionsN = botSessionsCount ?? 0;
    const botsBadge =
        sessionsN > 0 && runningBotsCount > 0
            ? { text: `${sessionsN} · ${runningBotsCount} live`, live: true }
            : runningBotsCount > 0
              ? { text: String(runningBotsCount), live: true }
              : sessionsN > 0
                ? { text: String(sessionsN), live: false }
                : botsCount > 0
                  ? { text: String(botsCount), live: false }
                  : null;

    return (
        <>
            {mobileOpen && (
                <div
                    className="drawer-backdrop drawer-backdrop--sidebar"
                    role="presentation"
                    data-testid="sidebar-backdrop"
                    onClick={onCloseMobile}
                />
            )}
            <aside
                className={`sidebar${collapsed ? " sidebar--collapsed" : ""}${mobileOpen ? " sidebar--mobile-open" : ""}`}
                aria-label="Workspace sidebar"
            >
                <div className="sidebar-header">
                    <div className="sidebar-header-left">
                        <IconBtn
                            label="Collapse sidebar"
                            className="desktop-only"
                            onClick={onToggleCollapse}
                        >
                            <Ic.PanelLeftIcon size={16} />
                        </IconBtn>
                        <button
                            type="button"
                            className="sidebar-brand"
                            onClick={() => {
                                onOpenLaunchpad();
                                onCloseMobile();
                            }}
                        >
                            <Ic.HarnessLogo size={18} />
                            <span>DevShell Harness</span>
                        </button>
                        {connectionState !== "connected" && (
                            <span
                                className={`status-dot ${connectionState === "reconnecting" || connectionState === "connecting" ? "status-dot--waiting" : "status-dot--failed"}`}
                                data-testid="connection-alert-dot"
                                title={`Connection: ${connectionState}`}
                            />
                        )}
                    </div>
                    <IconBtn
                        label="Close sidebar"
                        title="Close sidebar (Esc)"
                        className="mobile-only"
                        onClick={onCloseMobile}
                    >
                        <Ic.XIcon size={15} />
                    </IconBtn>
                </div>

                <div className="sidebar-search-row">
                    <div className="sidebar-search-box">
                        <Ic.SearchIcon size={14} className="sidebar-search-icon" />
                        <input
                            type="search"
                            className="sidebar-search-input"
                            aria-label="Search threads"
                            placeholder="Search..."
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                        />
                    </div>
                    <IconBtn
                        label={filterTitle}
                        variant={filterMode === "all" ? "ghost" : "secondary"}
                        onClick={() =>
                            setFilterMode((p) =>
                                p === "all" ? "active" : p === "active" ? "approvals" : "all",
                            )
                        }
                    >
                        <Ic.FilterIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label="Open or create project"
                        testId="sidebar-add-project-icon-btn"
                        onClick={() => {
                            onOpenNewProject();
                            onCloseMobile();
                        }}
                    >
                        <Ic.FolderPlusIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label="New session"
                        onClick={() => {
                            onOpenNewThread();
                            onCloseMobile();
                        }}
                    >
                        <Ic.EditSquareIcon size={15} />
                    </IconBtn>
                </div>

                {onOpenBots && (
                    <div className="sidebar-nav-section">
                        <button
                            type="button"
                            className={`sidebar-nav-btn${activeView === "bots" ? " sidebar-nav-btn--active" : ""}`}
                            aria-current={activeView === "bots" ? "page" : undefined}
                            data-testid="sidebar-bots-btn"
                            onClick={() => {
                                onOpenBots();
                                onCloseMobile();
                            }}
                        >
                            <Ic.BotIcon size={14} className="sidebar-nav-icon" />
                            <span className="sidebar-nav-label">Bots</span>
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

                <div className="sidebar-projects-header" data-testid="sidebar-projects-header">
                    <span className="sidebar-projects-title">PROJECTS</span>
                    <button
                        type="button"
                        className="sidebar-projects-add-btn"
                        aria-label="+ Project"
                        title="Open or create project"
                        data-testid="sidebar-projects-add-btn"
                        onClick={() => {
                            onOpenNewProject();
                            onCloseMobile();
                        }}
                    >
                        <Ic.PlusIcon size={11} />
                        <span>Project</span>
                    </button>
                </div>

                {pendingDel && renderConfirmBar(pendingDel)}

                <div
                    ref={treeRef}
                    className="sidebar-tree"
                    role="tree"
                    aria-label="Session threads"
                    onKeyDown={onTreeKey}
                >
                    {groupedProjects.length === 0 ? (
                        <div className="sidebar-empty">
                            <span>No matching sessions</span>
                            <Btn
                                icon={<Ic.PlusIcon size={13} />}
                                onClick={() =>
                                    projects.length === 0 ? onOpenNewProject() : onOpenNewThread()
                                }
                            >
                                {projects.length === 0 ? "Add project" : "New session"}
                            </Btn>
                        </div>
                    ) : (
                        groupedProjects.map(renderProjectGroup)
                    )}
                    {doneThreads.length > 0 && (
                        <div className="sidebar-done-section">
                            <button
                                type="button"
                                className="sidebar-done-toggle"
                                aria-expanded={doneExpanded}
                                onClick={toggleDone}
                            >
                                <span className="tabular-nums">Done ({doneThreads.length})</span>
                                <Ic.ChevronRightIcon
                                    size={13}
                                    className={`chevron-rot${doneExpanded ? " chevron-rot--open" : ""}`}
                                />
                            </button>
                            {doneExpanded && (
                                <div className="project-group-list">
                                    {Fmt.buildThreadTree(doneThreads, pinnedThreadIds).map(
                                        renderMainThread,
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                <div className="sidebar-rail" role="toolbar" aria-label="Workspace tools">
                    <IconBtn
                        label="Settings"
                        title="Settings (⌘,)"
                        onClick={() => onOpenSettings("general")}
                    >
                        <Ic.SettingsIcon size={16} />
                    </IconBtn>
                    <IconBtn label="Memory" onClick={() => onOpenSettings("memory")}>
                        <Ic.BrainIcon size={16} />
                    </IconBtn>
                    <IconBtn
                        label="Providers & Environments"
                        onClick={() => onOpenSettings("providers")}
                    >
                        <Ic.GlobeIcon size={16} />
                    </IconBtn>
                    <IconBtn
                        label="Toggle theme"
                        title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                        onClick={onToggleTheme}
                    >
                        {theme === "dark" ? <Ic.SunIcon size={16} /> : <Ic.MoonIcon size={16} />}
                    </IconBtn>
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
}
