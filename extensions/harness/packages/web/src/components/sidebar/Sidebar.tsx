import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type {
    DriverStatusEntry,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import {
    buildThreadTree,
    countDescendants,
    formatDriverLabel,
    formatRelativeTime,
    getLeafPathName,
    getMonogramTone,
    getProjectMonogram,
    getRunStateDotClass,
    isThreadActiveRunState,
    treeNodeContains,
    type ThreadTreeNode,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import type { SettingsTabId } from "../modals/SettingsModal.js";
import { Button } from "../ui/Button.js";
import {
    ArchiveIcon,
    BrainIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    CopyIcon,
    EditSquareIcon,
    FilterIcon,
    GlobeIcon,
    HarnessLogo,
    MonitorIcon,
    MoonIcon,
    MoreHorizontalIcon,
    PanelLeftIcon,
    PencilIcon,
    PinIcon,
    PlusIcon,
    ProviderGlyph,
    SearchIcon,
    SettingsIcon,
    SunIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";

export interface SidebarProps {
    connectionState: ConnectionState;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    activeThreadId?: string;
    pinnedThreadIds: ReadonlySet<string>;
    theme: ThemeMode;
    collapsed: boolean;
    mobileOpen: boolean;
    onSelectThread: (threadId: string) => void;
    onOpenLaunchpad: () => void;
    onToggleTheme: () => void;
    onToggleCollapse: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string) => void;
    onDeleteProject: (projectId: string) => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onTogglePinThread: (thread: ThreadRecord) => void;
    onRenameThread: (threadId: string, title: string) => void;
    onSpawnSubagent: (thread: ThreadRecord) => void;
    onArchiveThread: (threadId: string) => void;
    onDeleteThread: (threadId: string) => void;
    onCopyPath: (path: string) => void;
    onCloseMobile: () => void;
}

type ThreadFilterMode = "all" | "active" | "approvals";

type ContextMenuState =
    | { kind: "thread"; thread: ThreadRecord; x: number; y: number }
    | { kind: "project"; project: ProjectRecord; x: number; y: number };

export function Sidebar({
    connectionState,
    projects,
    threads,
    drivers,
    activeThreadId,
    pinnedThreadIds,
    theme,
    collapsed,
    mobileOpen,
    onSelectThread,
    onOpenLaunchpad,
    onToggleTheme,
    onToggleCollapse,
    onOpenNewThread,
    onOpenNewProject,
    onOpenProjectSettings,
    onDeleteProject,
    onOpenSettings,
    onTogglePinThread,
    onRenameThread,
    onSpawnSubagent,
    onArchiveThread,
    onDeleteThread,
    onCopyPath,
    onCloseMobile,
}: SidebarProps) {
    const [searchQuery, setSearchQuery] = useState("");
    const [filterMode, setFilterMode] = useState<ThreadFilterMode>("all");
    const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    // Manual expand/collapse overrides for parent threads in Explorer tree
    const [treeExpandOverrides, setTreeExpandOverrides] = useState<ReadonlyMap<string, boolean>>(
        () => new Map(),
    );
    const [doneExpanded, setDoneExpanded] = useState(false);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | undefined>(undefined);
    const [renamingThreadId, setRenamingThreadId] = useState<string | undefined>(undefined);
    const [renameDraft, setRenameDraft] = useState("");
    const menuRef = useRef<HTMLDivElement | null>(null);

    const driverById = useMemo(() => {
        const map = new Map<string, DriverStatusEntry>();
        for (const entry of drivers) {
            map.set(entry.config.id, entry);
        }
        return map;
    }, [drivers]);

    useEffect(() => {
        if (contextMenu === undefined) {
            return undefined;
        }
        const handlePointerDown = (event: globalThis.MouseEvent): void => {
            if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) {
                setContextMenu(undefined);
            }
        };
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                setContextMenu(undefined);
            }
        };
        window.addEventListener("mousedown", handlePointerDown);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("mousedown", handlePointerDown);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [contextMenu]);

    useEffect(() => {
        if (!mobileOpen) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                onCloseMobile();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [mobileOpen, onCloseMobile]);

    const { liveThreads, doneThreads } = useMemo(() => {
        const needle = searchQuery.trim().toLowerCase();
        const live: ThreadRecord[] = [];
        const done: ThreadRecord[] = [];

        for (const thread of threads) {
            if (filterMode === "active" && !isThreadActiveRunState(thread.runState)) {
                continue;
            }
            if (filterMode === "approvals" && thread.pendingApprovalCount === 0) {
                continue;
            }
            if (needle.length > 0) {
                const haystack = [
                    thread.title,
                    thread.path,
                    thread.sid,
                    thread.driverKind,
                    thread.target.instance,
                    thread.target.worktree?.branch ?? "",
                ]
                    .join(" ")
                    .toLowerCase();
                if (!haystack.includes(needle)) {
                    continue;
                }
            }
            if (thread.lifecycle === "terminated" || thread.lifecycle === "archived") {
                done.push(thread);
            } else {
                live.push(thread);
            }
        }
        return { liveThreads: live, doneThreads: done };
    }, [threads, searchQuery, filterMode]);

    const groupedProjects = useMemo(() => {
        const threadsByProject = new Map<string, ThreadRecord[]>();
        for (const thread of liveThreads) {
            const list = threadsByProject.get(thread.projectId) ?? [];
            list.push(thread);
            threadsByProject.set(thread.projectId, list);
        }

        const groups: Array<{
            project: ProjectRecord;
            roots: ThreadTreeNode[];
        }> = [];
        const knownIds = new Set<string>();

        for (const project of projects) {
            knownIds.add(project.id);
            const projectThreads = threadsByProject.get(project.id) ?? [];
            if (
                (searchQuery.trim().length > 0 || filterMode !== "all") &&
                projectThreads.length === 0
            ) {
                continue;
            }
            groups.push({
                project,
                roots: buildThreadTree(projectThreads, pinnedThreadIds),
            });
        }

        const orphanThreads = liveThreads.filter((t) => !knownIds.has(t.projectId));
        if (orphanThreads.length > 0) {
            groups.push({
                project: {
                    id: "__unassigned__",
                    name: "Workspace",
                    target: orphanThreads[0].target,
                    createdAt: orphanThreads[0].createdAt,
                    updatedAt: orphanThreads[0].updatedAt,
                },
                roots: buildThreadTree(orphanThreads, pinnedThreadIds),
            });
        }

        return groups;
    }, [projects, liveThreads, searchQuery, filterMode, pinnedThreadIds]);

    const cycleFilter = (): void => {
        setFilterMode((prev) =>
            prev === "all" ? "active" : prev === "active" ? "approvals" : "all",
        );
    };

    const toggleProjectCollapsed = (projectId: string): void => {
        setCollapsedProjects((prev) => {
            const next = new Set(prev);
            if (next.has(projectId)) {
                next.delete(projectId);
            } else {
                next.add(projectId);
            }
            return next;
        });
    };

    const isNodeExpanded = (node: ThreadTreeNode): boolean => {
        const override = treeExpandOverrides.get(node.thread.id);
        if (override !== undefined) {
            return override;
        }
        if (node.thread.id === activeThreadId) {
            return true;
        }
        return treeNodeContains(
            node,
            (desc) =>
                desc.id === activeThreadId ||
                desc.runState === "running" ||
                desc.runState === "waiting_approval" ||
                desc.pendingApprovalCount > 0,
        );
    };

    const toggleNodeExpanded = (node: ThreadTreeNode, event: MouseEvent): void => {
        event.stopPropagation();
        const currentlyExpanded = isNodeExpanded(node);
        setTreeExpandOverrides((prev) => {
            const next = new Map(prev);
            next.set(node.thread.id, !currentlyExpanded);
            return next;
        });
    };

    const openMenuForThread = (thread: ThreadRecord, event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
        const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;
        const x = Math.min(event.clientX, viewportW - 210);
        const y = Math.min(event.clientY, viewportH - 220);
        setContextMenu({ kind: "thread", thread, x: Math.max(8, x), y: Math.max(8, y) });
    };

    const openMenuForProject = (project: ProjectRecord, event: MouseEvent): void => {
        if (project.id === "__unassigned__") {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
        const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;
        const x = Math.min(event.clientX, viewportW - 210);
        const y = Math.min(event.clientY, viewportH - 180);
        setContextMenu({ kind: "project", project, x: Math.max(8, x), y: Math.max(8, y) });
    };

    const commitRename = (event: FormEvent, threadId: string): void => {
        event.preventDefault();
        const trimmed = renameDraft.trim();
        if (trimmed.length > 0) {
            onRenameThread(threadId, trimmed);
        }
        setRenamingThreadId(undefined);
    };

    const renderSubagentNode = (node: ThreadTreeNode) => {
        const { thread, children } = node;
        const active = thread.id === activeThreadId;
        const hasChildren = children.length > 0;
        const expanded = hasChildren ? isNodeExpanded(node) : false;
        const leafName = getLeafPathName(thread.path, thread.title);
        const activeRun = isThreadActiveRunState(thread.runState);
        const drvEntry = driverById.get(thread.driverInstanceId);
        const drvHint =
            drvEntry !== undefined
                ? `${drvEntry.config.name} ${drvEntry.config.command ?? ""}`
                : "";

        return (
            <div
                key={thread.id}
                className="subagent-node"
                data-testid={`subagent-node-${thread.id}`}
            >
                <div
                    className={`subagent-row-wrap${active ? " subagent-row-wrap--active" : ""}`}
                    onContextMenu={(event) => openMenuForThread(thread, event)}
                >
                    {hasChildren ? (
                        <button
                            type="button"
                            className="subagent-tree-toggle"
                            aria-label={expanded ? `Collapse ${leafName}` : `Expand ${leafName}`}
                            aria-expanded={expanded}
                            onClick={(event) => toggleNodeExpanded(node, event)}
                        >
                            <ChevronRightIcon
                                size={11}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
                        </button>
                    ) : (
                        <span className="subagent-tree-spacer" aria-hidden="true" />
                    )}

                    <button
                        type="button"
                        role="treeitem"
                        aria-selected={active}
                        className={`subagent-row${active ? " subagent-row--active" : ""}`}
                        title={`${thread.title} (${thread.path})`}
                        onClick={() => {
                            onSelectThread(thread.id);
                            onCloseMobile();
                        }}
                    >
                        <span className="subagent-glyph-slot">
                            <ProviderGlyph driver={thread.driverKind} hint={drvHint} size={13} />
                            {activeRun ? (
                                <span
                                    className={`${getRunStateDotClass(thread.runState)} subagent-live-dot`}
                                    title={thread.runState}
                                />
                            ) : null}
                        </span>

                        <span className="subagent-leaf-name mono" dir="ltr">
                            {leafName}
                        </span>

                        <span className="subagent-row-right">
                            {thread.pendingApprovalCount > 0 ? (
                                <span
                                    className="thread-approval-dot tabular-nums"
                                    title={`${thread.pendingApprovalCount} pending approval`}
                                >
                                    {thread.pendingApprovalCount}
                                </span>
                            ) : thread.runState === "running" ? (
                                <span className="subagent-status-chip subagent-status-chip--running">
                                    run
                                </span>
                            ) : thread.runState === "failed" ? (
                                <span className="subagent-status-chip subagent-status-chip--failed">
                                    err
                                </span>
                            ) : thread.runState === "completed" ? (
                                <CheckIcon size={11} className="subagent-done-icon" />
                            ) : null}
                        </span>
                    </button>

                    <button
                        type="button"
                        className="thread-more-btn thread-more-btn--compact"
                        aria-label={`Thread actions for ${thread.title}`}
                        title="Thread actions"
                        onClick={(event) => openMenuForThread(thread, event)}
                    >
                        <MoreHorizontalIcon size={13} />
                    </button>
                </div>

                {hasChildren && expanded ? (
                    <div className="subagent-tree-branch" role="group">
                        {children.map((grandChild) => renderSubagentNode(grandChild))}
                    </div>
                ) : null}
            </div>
        );
    };

    const renderMainThreadNode = (node: ThreadTreeNode) => {
        const { thread, children } = node;
        const active = thread.id === activeThreadId;
        const isPinned = thread.pinned === true || pinnedThreadIds.has(thread.id);
        const hasChildren = children.length > 0;
        const expanded = hasChildren ? isNodeExpanded(node) : false;
        const childCount = hasChildren ? countDescendants(node) : 0;
        const activeRun = isThreadActiveRunState(thread.runState);
        const relTime = formatRelativeTime(thread.lastActivity ?? thread.updatedAt);
        const isRenaming = renamingThreadId === thread.id;

        return (
            <div key={thread.id} className="main-thread-group">
                <div
                    className={`thread-row-wrap${active ? " thread-row-wrap--active" : ""}`}
                    onContextMenu={(event) => openMenuForThread(thread, event)}
                >
                    {isRenaming ? (
                        <form
                            className="thread-rename-form"
                            onSubmit={(event) => commitRename(event, thread.id)}
                        >
                            <input
                                type="text"
                                className="ui-input ui-input--sm"
                                aria-label="Rename session"
                                value={renameDraft}
                                autoFocus
                                onChange={(event) => setRenameDraft(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === "Escape") {
                                        setRenamingThreadId(undefined);
                                    }
                                }}
                                onBlur={() => setRenamingThreadId(undefined)}
                            />
                        </form>
                    ) : (
                        <button
                            type="button"
                            role="treeitem"
                            aria-selected={active}
                            aria-expanded={hasChildren ? expanded : undefined}
                            className={`thread-row${active ? " thread-row--active" : ""}`}
                            onClick={() => {
                                onSelectThread(thread.id);
                                onCloseMobile();
                            }}
                        >
                            <div className="thread-row-main">
                                <div className="thread-row-line1">
                                    <span className="thread-row-title-wrap">
                                        {isPinned ? (
                                            <PinIcon
                                                size={11}
                                                className="thread-pin-icon"
                                                aria-label="Pinned"
                                            />
                                        ) : null}
                                        <span className="thread-row-title" dir="auto">
                                            {thread.title}
                                        </span>
                                    </span>

                                    <span className="thread-row-status tabular-nums">
                                        {thread.pendingApprovalCount > 0 ? (
                                            <span
                                                className="thread-approval-dot"
                                                title={`${thread.pendingApprovalCount} pending approval`}
                                            >
                                                {thread.pendingApprovalCount}
                                            </span>
                                        ) : activeRun ? (
                                            <span
                                                className={getRunStateDotClass(thread.runState)}
                                                title={thread.runState}
                                            />
                                        ) : thread.runState === "completed" ? (
                                            <span className="thread-status-quiet" title="Done">
                                                <CheckIcon size={11} />
                                                <span>{relTime}</span>
                                            </span>
                                        ) : (
                                            <span className="thread-status-quiet">{relTime}</span>
                                        )}
                                    </span>
                                </div>

                                <div className="thread-row-line2">
                                    <span className="thread-row-instance" dir="ltr">
                                        <MonitorIcon size={11} />
                                        <span>{thread.target.instance}</span>
                                        <span className="meta-dot">·</span>
                                        <span className="thread-row-driver">
                                            {formatDriverLabel(thread.driverKind)}
                                        </span>
                                    </span>
                                    {hasChildren ? (
                                        <span className="thread-children-placeholder" />
                                    ) : null}
                                </div>
                            </div>
                        </button>
                    )}

                    {hasChildren && !isRenaming ? (
                        <button
                            type="button"
                            className="thread-children-pill"
                            aria-label={
                                expanded
                                    ? `Collapse subagents for ${thread.title}`
                                    : `Expand subagents for ${thread.title}`
                            }
                            aria-expanded={expanded}
                            title={`${childCount} subagent${childCount === 1 ? "" : "s"}`}
                            onClick={(event) => toggleNodeExpanded(node, event)}
                        >
                            <ChevronRightIcon
                                size={10}
                                className={`chevron-rot${expanded ? " chevron-rot--open" : ""}`}
                            />
                            <span className="tabular-nums">{childCount}</span>
                        </button>
                    ) : null}

                    {!isRenaming ? (
                        <button
                            type="button"
                            className="thread-more-btn"
                            aria-label={`Thread actions for ${thread.title}`}
                            title="Thread actions"
                            onClick={(event) => openMenuForThread(thread, event)}
                        >
                            <MoreHorizontalIcon size={14} />
                        </button>
                    ) : null}
                </div>

                {hasChildren && expanded ? (
                    <div
                        className="subagent-tree-branch"
                        role="group"
                        aria-label={`Subagents of ${thread.title}`}
                    >
                        {children.map((child) => renderSubagentNode(child))}
                    </div>
                ) : null}
            </div>
        );
    };

    const showConnectionAlert = connectionState !== "connected";
    const filterTitle =
        filterMode === "all"
            ? "Filter threads (All)"
            : filterMode === "active"
              ? "Filter: Active runs (click to cycle)"
              : "Filter: Pending approvals (click to reset)";

    return (
        <>
            {mobileOpen ? (
                <div
                    className="drawer-backdrop drawer-backdrop--sidebar"
                    role="presentation"
                    data-testid="sidebar-backdrop"
                    onClick={onCloseMobile}
                />
            ) : null}

            <aside
                className={`sidebar${collapsed ? " sidebar--collapsed" : ""}${mobileOpen ? " sidebar--mobile-open" : ""}`}
                aria-label="Workspace sidebar"
            >
                <div className="sidebar-header">
                    <div className="sidebar-header-left">
                        <Button
                            variant="ghost"
                            size="icon"
                            className="desktop-only"
                            aria-label="Collapse sidebar"
                            title="Collapse sidebar"
                            onClick={onToggleCollapse}
                        >
                            <PanelLeftIcon size={16} />
                        </Button>
                        <button
                            type="button"
                            className="sidebar-brand"
                            onClick={() => {
                                onOpenLaunchpad();
                                onCloseMobile();
                            }}
                        >
                            <HarnessLogo size={18} />
                            <span>DevShell Harness</span>
                        </button>
                        {showConnectionAlert ? (
                            <span
                                className={`status-dot ${
                                    connectionState === "reconnecting" ||
                                    connectionState === "connecting"
                                        ? "status-dot--waiting"
                                        : "status-dot--failed"
                                }`}
                                data-testid="connection-alert-dot"
                                title={`Connection: ${connectionState}`}
                            />
                        ) : null}
                    </div>

                    <Button
                        variant="ghost"
                        size="icon"
                        className="mobile-only"
                        aria-label="Close sidebar"
                        title="Close sidebar (Esc)"
                        onClick={onCloseMobile}
                    >
                        <XIcon size={15} />
                    </Button>
                </div>

                <div className="sidebar-search-row">
                    <div className="sidebar-search-box">
                        <SearchIcon size={14} className="sidebar-search-icon" />
                        <input
                            type="search"
                            className="sidebar-search-input"
                            aria-label="Search threads"
                            placeholder="Search..."
                            value={searchQuery}
                            onChange={(event) => setSearchQuery(event.target.value)}
                        />
                    </div>
                    <Button
                        variant={filterMode === "all" ? "ghost" : "secondary"}
                        size="icon"
                        aria-label={filterTitle}
                        title={filterTitle}
                        onClick={cycleFilter}
                    >
                        <FilterIcon size={15} />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="New session"
                        title="New session"
                        onClick={() => {
                            onOpenNewThread();
                            onCloseMobile();
                        }}
                    >
                        <EditSquareIcon size={15} />
                    </Button>
                </div>

                <div className="sidebar-tree" role="tree" aria-label="Session threads">
                    {groupedProjects.length === 0 ? (
                        <div className="sidebar-empty">
                            <span>No matching sessions</span>
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                    if (projects.length === 0) {
                                        onOpenNewProject();
                                    } else {
                                        onOpenNewThread();
                                    }
                                }}
                            >
                                <PlusIcon size={13} />
                                <span>{projects.length === 0 ? "Add project" : "New session"}</span>
                            </Button>
                        </div>
                    ) : (
                        groupedProjects.map(({ project, roots }) => {
                            const isProjectCollapsed = collapsedProjects.has(project.id);
                            const tone = getMonogramTone(project.name);
                            return (
                                <div key={project.id} className="project-group">
                                    <div
                                        className="project-group-header"
                                        onContextMenu={(event) =>
                                            openMenuForProject(project, event)
                                        }
                                    >
                                        <button
                                            type="button"
                                            className="project-group-toggle"
                                            title={`${project.target.instance}:${project.target.path}`}
                                            aria-expanded={!isProjectCollapsed}
                                            onClick={() => toggleProjectCollapsed(project.id)}
                                        >
                                            <span
                                                className={`project-monogram project-monogram--${tone}`}
                                                aria-hidden="true"
                                            >
                                                {getProjectMonogram(project.name)}
                                            </span>
                                            <span className="project-group-name">
                                                {project.name}
                                            </span>
                                        </button>

                                        <div className="project-header-actions">
                                            {project.id !== "__unassigned__" ? (
                                                <>
                                                    <button
                                                        type="button"
                                                        className="project-action-btn"
                                                        aria-label={`New session in ${project.name}`}
                                                        title={`New session in ${project.name}`}
                                                        onClick={() => {
                                                            onOpenNewThread(project.id);
                                                            onCloseMobile();
                                                        }}
                                                    >
                                                        <PlusIcon size={13} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="project-action-btn"
                                                        aria-label={`Project settings for ${project.name}`}
                                                        title={`Project settings for ${project.name}`}
                                                        onClick={() => {
                                                            onOpenProjectSettings(project.id);
                                                            onCloseMobile();
                                                        }}
                                                    >
                                                        <SettingsIcon size={13} />
                                                    </button>
                                                </>
                                            ) : null}
                                            <button
                                                type="button"
                                                className="project-chevron-btn"
                                                aria-label={
                                                    isProjectCollapsed
                                                        ? `Expand ${project.name}`
                                                        : `Collapse ${project.name}`
                                                }
                                                onClick={() => toggleProjectCollapsed(project.id)}
                                            >
                                                <ChevronDownIcon
                                                    size={12}
                                                    className={`project-chevron-icon${isProjectCollapsed ? " project-chevron-icon--collapsed" : ""}`}
                                                />
                                            </button>
                                        </div>
                                    </div>

                                    {!isProjectCollapsed ? (
                                        <div className="project-group-list">
                                            {roots.length === 0 ? (
                                                <div className="project-empty-hint">
                                                    No sessions yet
                                                </div>
                                            ) : (
                                                roots.map((rootNode) =>
                                                    renderMainThreadNode(rootNode),
                                                )
                                            )}
                                        </div>
                                    ) : null}
                                </div>
                            );
                        })
                    )}

                    {doneThreads.length > 0 ? (
                        <div className="sidebar-done-section">
                            <button
                                type="button"
                                className="sidebar-done-toggle"
                                aria-expanded={doneExpanded}
                                onClick={() => setDoneExpanded((prev) => !prev)}
                            >
                                <span className="tabular-nums">Done ({doneThreads.length})</span>
                                <ChevronRightIcon
                                    size={13}
                                    className={`chevron-rot${doneExpanded ? " chevron-rot--open" : ""}`}
                                />
                            </button>
                            {doneExpanded ? (
                                <div className="project-group-list">
                                    {buildThreadTree(doneThreads, pinnedThreadIds).map((node) =>
                                        renderMainThreadNode(node),
                                    )}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>

                <div className="sidebar-rail" role="toolbar" aria-label="Workspace tools">
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Settings"
                        title="Settings (⌘,)"
                        onClick={() => onOpenSettings("general")}
                    >
                        <SettingsIcon size={16} />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Memory"
                        title="Memory"
                        onClick={() => onOpenSettings("memory")}
                    >
                        <BrainIcon size={16} />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Providers & Environments"
                        title="Providers & Environments"
                        onClick={() => onOpenSettings("providers")}
                    >
                        <GlobeIcon size={16} />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Toggle theme"
                        title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                        onClick={onToggleTheme}
                    >
                        {theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
                    </Button>
                </div>
            </aside>

            {contextMenu !== undefined ? (
                <div
                    ref={menuRef}
                    className="context-menu"
                    role="menu"
                    style={{ left: contextMenu.x, top: contextMenu.y }}
                >
                    {contextMenu.kind === "project" ? (
                        <>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onOpenNewThread(contextMenu.project.id);
                                    setContextMenu(undefined);
                                }}
                            >
                                <PlusIcon size={13} />
                                <span>New Session</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onOpenProjectSettings(contextMenu.project.id);
                                    setContextMenu(undefined);
                                }}
                            >
                                <SettingsIcon size={13} />
                                <span>Project Settings…</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onCopyPath(
                                        `${contextMenu.project.target.instance}:${contextMenu.project.target.path}`,
                                    );
                                    setContextMenu(undefined);
                                }}
                            >
                                <CopyIcon size={13} />
                                <span>Copy Target Path</span>
                            </button>
                            <div className="context-menu-divider" />
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item context-menu-item--danger"
                                onClick={() => {
                                    onDeleteProject(contextMenu.project.id);
                                    setContextMenu(undefined);
                                }}
                            >
                                <TrashIcon size={13} />
                                <span>Delete Project</span>
                            </button>
                        </>
                    ) : (
                        <>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onTogglePinThread(contextMenu.thread);
                                    setContextMenu(undefined);
                                }}
                            >
                                <PinIcon size={13} />
                                <span>
                                    {contextMenu.thread.pinned === true ||
                                    pinnedThreadIds.has(contextMenu.thread.id)
                                        ? "Unpin"
                                        : "Pin"}
                                </span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    setRenamingThreadId(contextMenu.thread.id);
                                    setRenameDraft(contextMenu.thread.title);
                                    setContextMenu(undefined);
                                }}
                            >
                                <PencilIcon size={13} />
                                <span>Rename…</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onCopyPath(contextMenu.thread.path);
                                    setContextMenu(undefined);
                                }}
                            >
                                <CopyIcon size={13} />
                                <span className="mono" dir="ltr">
                                    Copy {contextMenu.thread.path}
                                </span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onSpawnSubagent(contextMenu.thread);
                                    setContextMenu(undefined);
                                }}
                            >
                                <PlusIcon size={13} />
                                <span>Spawn Subagent</span>
                            </button>
                            <div className="context-menu-divider" />
                            {contextMenu.thread.lifecycle === "alive" ? (
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="context-menu-item"
                                    onClick={() => {
                                        onArchiveThread(contextMenu.thread.id);
                                        setContextMenu(undefined);
                                    }}
                                >
                                    <ArchiveIcon size={13} />
                                    <span>Archive</span>
                                </button>
                            ) : null}
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item context-menu-item--danger"
                                onClick={() => {
                                    onDeleteThread(contextMenu.thread.id);
                                    setContextMenu(undefined);
                                }}
                            >
                                <TrashIcon size={13} />
                                <span>Delete</span>
                            </button>
                        </>
                    )}
                </div>
            ) : null}
        </>
    );
}
