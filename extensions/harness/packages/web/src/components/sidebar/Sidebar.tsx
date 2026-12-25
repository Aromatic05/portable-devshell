import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type { ProjectRecord, ThreadRecord } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import {
    buildThreadTree,
    flattenThreadTree,
    formatDriverLabel,
    formatRelativeTime,
    getMonogramTone,
    getProjectMonogram,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import type { SettingsTabId } from "../modals/SettingsModal.js";
import { Button } from "../ui/Button.js";
import {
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
    PinIcon,
    PlusIcon,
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
    onOpenSettings: (tab: SettingsTabId) => void;
    onTogglePinThread: (threadId: string) => void;
    onSpawnSubagent: (thread: ThreadRecord) => void;
    onTerminateThread: (threadId: string) => void;
    onCopyPath: (path: string) => void;
    onCloseMobile: () => void;
}

type ThreadFilterMode = "all" | "active" | "approvals";

interface ContextMenuState {
    thread: ThreadRecord;
    x: number;
    y: number;
}

export function Sidebar({
    connectionState,
    projects,
    threads,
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
    onOpenSettings,
    onTogglePinThread,
    onSpawnSubagent,
    onTerminateThread,
    onCopyPath,
    onCloseMobile,
}: SidebarProps) {
    const [searchQuery, setSearchQuery] = useState("");
    const [filterMode, setFilterMode] = useState<ThreadFilterMode>("all");
    const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [doneExpanded, setDoneExpanded] = useState(false);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | undefined>(undefined);
    const menuRef = useRef<HTMLDivElement | null>(null);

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
            nodes: ReturnType<typeof flattenThreadTree>;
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
                nodes: flattenThreadTree(buildThreadTree(projectThreads, pinnedThreadIds)),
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
                nodes: flattenThreadTree(buildThreadTree(orphanThreads, pinnedThreadIds)),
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

    const openMenuForThread = (thread: ThreadRecord, event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
        const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;
        const x = Math.min(event.clientX, viewportW - 200);
        const y = Math.min(event.clientY, viewportH - 170);
        setContextMenu({ thread, x: Math.max(8, x), y: Math.max(8, y) });
    };

    const renderThreadRow = (thread: ThreadRecord, depth: number) => {
        const active = thread.id === activeThreadId;
        const isPinned = pinnedThreadIds.has(thread.id);
        const indentPx = 10 + depth * 14;
        const activeRun = isThreadActiveRunState(thread.runState);
        const relTime = formatRelativeTime(thread.lastActivity ?? thread.updatedAt);

        return (
            <div
                key={thread.id}
                className={`thread-row-wrap${active ? " thread-row-wrap--active" : ""}`}
                onContextMenu={(event) => openMenuForThread(thread, event)}
            >
                <button
                    type="button"
                    role="treeitem"
                    aria-selected={active}
                    className={`thread-row${active ? " thread-row--active" : ""}`}
                    style={{ paddingLeft: indentPx }}
                    onClick={() => {
                        onSelectThread(thread.id);
                        onCloseMobile();
                    }}
                >
                    {depth > 0 ? (
                        <span
                            className="thread-row-connector"
                            style={{ left: indentPx - 8 }}
                            aria-hidden="true"
                        />
                    ) : null}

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

                            <span className="thread-row-status">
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
                            </span>
                            <span className="thread-row-driver">
                                {formatDriverLabel(thread.driverKind)}
                            </span>
                        </div>
                    </div>
                </button>

                <button
                    type="button"
                    className="thread-more-btn"
                    aria-label={`Thread actions for ${thread.title}`}
                    title="Thread actions"
                    onClick={(event) => openMenuForThread(thread, event)}
                >
                    <MoreHorizontalIcon size={14} />
                </button>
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
                        groupedProjects.map(({ project, nodes }) => {
                            const isProjectCollapsed = collapsedProjects.has(project.id);
                            const tone = getMonogramTone(project.name);
                            return (
                                <div key={project.id} className="project-group">
                                    <div className="project-group-header">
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
                                            <span className="project-chevron">
                                                {isProjectCollapsed ? (
                                                    <ChevronRightIcon size={12} />
                                                ) : (
                                                    <ChevronDownIcon size={12} />
                                                )}
                                            </span>
                                        </button>

                                        {project.id !== "__unassigned__" ? (
                                            <button
                                                type="button"
                                                className="project-add-btn"
                                                aria-label={`New session in ${project.name}`}
                                                title={`New session in ${project.name}`}
                                                onClick={() => {
                                                    onOpenNewThread(project.id);
                                                    onCloseMobile();
                                                }}
                                            >
                                                <PlusIcon size={14} />
                                            </button>
                                        ) : null}
                                    </div>

                                    {!isProjectCollapsed ? (
                                        <div className="project-group-list">
                                            {nodes.length === 0 ? (
                                                <div className="project-empty-hint">
                                                    No sessions yet
                                                </div>
                                            ) : (
                                                nodes.map(({ thread, depth }) =>
                                                    renderThreadRow(thread, depth),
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
                                <span>Done ({doneThreads.length})</span>
                                {doneExpanded ? (
                                    <ChevronDownIcon size={13} />
                                ) : (
                                    <ChevronRightIcon size={13} />
                                )}
                            </button>
                            {doneExpanded ? (
                                <div className="project-group-list">
                                    {doneThreads.map((thread) => renderThreadRow(thread, 0))}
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
                    <button
                        type="button"
                        role="menuitem"
                        className="context-menu-item"
                        onClick={() => {
                            onTogglePinThread(contextMenu.thread.id);
                            setContextMenu(undefined);
                        }}
                    >
                        <PinIcon size={13} />
                        <span>{pinnedThreadIds.has(contextMenu.thread.id) ? "Unpin" : "Pin"}</span>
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
                    {contextMenu.thread.lifecycle === "alive" ? (
                        <button
                            type="button"
                            role="menuitem"
                            className="context-menu-item context-menu-item--danger"
                            onClick={() => {
                                onTerminateThread(contextMenu.thread.id);
                                setContextMenu(undefined);
                            }}
                        >
                            <TrashIcon size={13} />
                            <span>Archive / Terminate</span>
                        </button>
                    ) : null}
                </div>
            ) : null}
        </>
    );
}
