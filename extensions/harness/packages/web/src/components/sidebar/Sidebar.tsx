import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type {
    ChannelAdapterStatus,
    DriverStatusEntry,
    InstanceStatusEntry,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useMemo, useState } from "react";
import {
    buildThreadTree,
    flattenThreadTree,
    formatDriverLabel,
    getDriverBadgeVariant,
    getRunStateDotClass,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    FolderIcon,
    GitBranchIcon,
    HarnessLogo,
    MoonIcon,
    PlusIcon,
    SearchIcon,
    SunIcon,
} from "../ui/Icons.js";
import { Input } from "../ui/Input.js";

export interface SidebarProps {
    connectionState: ConnectionState;
    controlConnected: boolean;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    channels: readonly ChannelAdapterStatus[];
    activeThreadId?: string;
    theme: ThemeMode;
    mobileOpen: boolean;
    onSelectThread: (threadId: string) => void;
    onOpenLaunchpad: () => void;
    onToggleTheme: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenSystemInspector: () => void;
    onCloseMobile: () => void;
}

function formatConnectionLabel(state: ConnectionState): { label: string; dotClass: string } {
    switch (state) {
        case "connected":
            return { label: "Connected", dotClass: "status-dot status-dot--completed" };
        case "connecting":
            return { label: "Connecting", dotClass: "status-dot status-dot--running" };
        case "reconnecting":
            return { label: "Reconnecting", dotClass: "status-dot status-dot--waiting" };
        case "auth_failed":
            return { label: "Auth Failed", dotClass: "status-dot status-dot--failed" };
        case "disconnected":
            return { label: "Offline", dotClass: "status-dot status-dot--idle" };
    }
}

export function Sidebar({
    connectionState,
    controlConnected,
    projects,
    threads,
    drivers,
    instances,
    channels,
    activeThreadId,
    theme,
    mobileOpen,
    onSelectThread,
    onOpenLaunchpad,
    onToggleTheme,
    onOpenNewThread,
    onOpenNewProject,
    onOpenSystemInspector,
    onCloseMobile,
}: SidebarProps) {
    const [searchQuery, setSearchQuery] = useState("");

    const filteredThreads = useMemo(() => {
        const needle = searchQuery.trim().toLowerCase();
        if (needle.length === 0) {
            return threads;
        }
        return threads.filter((thread) => {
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
            return haystack.includes(needle);
        });
    }, [threads, searchQuery]);

    const groupedProjects = useMemo(() => {
        const threadsByProject = new Map<string, ThreadRecord[]>();
        for (const thread of filteredThreads) {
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
            if (searchQuery.trim().length > 0 && projectThreads.length === 0) {
                continue;
            }
            groups.push({
                project,
                nodes: flattenThreadTree(buildThreadTree(projectThreads)),
            });
        }

        const orphanThreads = filteredThreads.filter((t) => !knownIds.has(t.projectId));
        if (orphanThreads.length > 0) {
            groups.push({
                project: {
                    id: "__unassigned__",
                    name: "Workspace Sessions",
                    target: orphanThreads[0].target,
                    createdAt: orphanThreads[0].createdAt,
                    updatedAt: orphanThreads[0].updatedAt,
                },
                nodes: flattenThreadTree(buildThreadTree(orphanThreads)),
            });
        }

        return groups;
    }, [projects, filteredThreads, searchQuery]);

    const connInfo = formatConnectionLabel(connectionState);
    const readyDrivers = drivers.filter((d) => d.available).length;
    const readyInstances = instances.filter((i) => i.ready).length;
    const connectedChannels = channels.filter((c) => c.connected).length;

    return (
        <aside
            className={`sidebar${mobileOpen ? " sidebar--mobile-open" : ""}`}
            aria-label="Workspace sidebar"
        >
            <div className="sidebar-header">
                <div className="sidebar-brand-row">
                    <button
                        type="button"
                        className="sidebar-brand"
                        onClick={() => {
                            onOpenLaunchpad();
                            onCloseMobile();
                        }}
                    >
                        <HarnessLogo size={20} />
                        <span>DevShell Harness</span>
                    </button>

                    <div className="sidebar-actions">
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Toggle theme"
                            title={
                                theme === "dark" ? "Switch to light theme" : "Switch to dark theme"
                            }
                            onClick={onToggleTheme}
                        >
                            {theme === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
                        </Button>
                        <Button
                            variant="primary"
                            size="xs"
                            onClick={() => {
                                onOpenNewThread();
                                onCloseMobile();
                            }}
                        >
                            <PlusIcon size={12} />
                            <span>New Session</span>
                        </Button>
                    </div>
                </div>

                <div className="sidebar-status-row">
                    <span className="connection-pill" data-testid="connection-pill">
                        <span className={connInfo.dotClass} />
                        <span>{connInfo.label}</span>
                    </span>
                    <span className="ipc-pill" title="DevShell Control IPC">
                        <span
                            className={`status-dot ${controlConnected ? "status-dot--completed" : "status-dot--idle"}`}
                        />
                        <span>IPC {controlConnected ? "Ready" : "Local"}</span>
                    </span>
                </div>
            </div>

            <div className="sidebar-search">
                <SearchIcon size={13} className="sidebar-search-icon" />
                <Input
                    type="search"
                    size="sm"
                    className="sidebar-search-input"
                    aria-label="Filter threads"
                    placeholder="Filter threads, paths, drivers..."
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                />
            </div>

            <div className="sidebar-tree" role="tree" aria-label="Session threads">
                {groupedProjects.length === 0 ? (
                    <div className="empty-panel-state">
                        <span>No matching sessions.</span>
                        <Button variant="secondary" size="xs" onClick={() => onOpenNewThread()}>
                            Start a session
                        </Button>
                    </div>
                ) : (
                    groupedProjects.map(({ project, nodes }) => (
                        <div key={project.id} className="project-group">
                            <div className="project-group-header">
                                <span
                                    className="project-group-title"
                                    title={`${project.target.instance}:${project.target.path}`}
                                >
                                    <FolderIcon size={12} />
                                    <span className="project-group-name">{project.name}</span>
                                </span>
                                {project.id !== "__unassigned__" ? (
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        style={{ width: 22, height: 22 }}
                                        aria-label={`New session in ${project.name}`}
                                        onClick={() => onOpenNewThread(project.id)}
                                    >
                                        <PlusIcon size={12} />
                                    </Button>
                                ) : null}
                            </div>

                            {nodes.length === 0 ? (
                                <div
                                    style={{
                                        padding: "4px 10px 6px",
                                        fontSize: 11.5,
                                        color: "var(--text-muted)",
                                    }}
                                >
                                    No threads yet
                                </div>
                            ) : (
                                nodes.map(({ thread, depth }) => {
                                    const active = thread.id === activeThreadId;
                                    const indentPx = 8 + depth * 14;
                                    return (
                                        <button
                                            key={thread.id}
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
                                            <span
                                                className={getRunStateDotClass(thread.runState)}
                                            />
                                            <div className="thread-row-main">
                                                <div className="thread-row-top">
                                                    <span className="thread-row-title" dir="auto">
                                                        {thread.title}
                                                    </span>
                                                    <div
                                                        style={{
                                                            display: "inline-flex",
                                                            gap: 4,
                                                            flexShrink: 0,
                                                        }}
                                                    >
                                                        {thread.pendingApprovalCount > 0 ? (
                                                            <Badge variant="amber" size="xs" mono>
                                                                {thread.pendingApprovalCount}
                                                            </Badge>
                                                        ) : null}
                                                        <Badge
                                                            variant={getDriverBadgeVariant(
                                                                thread.driverKind,
                                                            )}
                                                            size="xs"
                                                        >
                                                            {formatDriverLabel(thread.driverKind)}
                                                        </Badge>
                                                    </div>
                                                </div>

                                                <div className="thread-row-meta">
                                                    <span className="thread-row-path" dir="ltr">
                                                        {thread.path}
                                                    </span>
                                                    {thread.target.worktree !== undefined ? (
                                                        <span
                                                            className="thread-row-branch"
                                                            dir="ltr"
                                                        >
                                                            <GitBranchIcon size={10} />
                                                            <span>
                                                                {thread.target.worktree.branch}
                                                            </span>
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    ))
                )}
            </div>

            <div className="sidebar-footer">
                <div className="sidebar-summary-grid">
                    <button type="button" className="sidebar-stat" onClick={onOpenSystemInspector}>
                        <span className="sidebar-stat-value">
                            {readyDrivers}/{drivers.length}
                        </span>
                        <span className="sidebar-stat-label">Drivers</span>
                    </button>
                    <button type="button" className="sidebar-stat" onClick={onOpenSystemInspector}>
                        <span className="sidebar-stat-value">
                            {readyInstances}/{instances.length}
                        </span>
                        <span className="sidebar-stat-label">Instances</span>
                    </button>
                    <button type="button" className="sidebar-stat" onClick={onOpenSystemInspector}>
                        <span className="sidebar-stat-value">
                            {connectedChannels}/{channels.length}
                        </span>
                        <span className="sidebar-stat-label">Channels</span>
                    </button>
                </div>

                <Button variant="secondary" size="sm" onClick={onOpenNewProject}>
                    <PlusIcon size={13} />
                    <span>New Project</span>
                </Button>
            </div>
        </aside>
    );
}
