import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type {
    DriverStatusEntry,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent,
} from "react";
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
    resolveFriendlyModelLabel,
    treeNodeContains,
    type ThreadTreeNode,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import "../../styles/palette-sidebar.css";
import type { SettingsTabId } from "../modals/SettingsModal.js";
import { Button } from "../ui/Button.js";
import {
    ArchiveIcon,
    BotIcon,
    BrainIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    CopyIcon,
    EditSquareIcon,
    FilterIcon,
    FolderIcon,
    FolderPlusIcon,
    GlobeIcon,
    HarnessLogo,
    MessageSquareIcon,
    MonitorIcon,
    MoonIcon,
    MoreHorizontalIcon,
    PanelLeftIcon,
    PencilIcon,
    PinIcon,
    PlusIcon,
    ProviderGlyph,
    RotateCcwIcon,
    SearchIcon,
    SettingsIcon,
    SunIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";

const DONE_EXPANDED_STORAGE_KEY = "devshell.harness.sidebar.doneExpanded";

function readInitialDoneExpanded(): boolean {
    try {
        return globalThis.localStorage?.getItem(DONE_EXPANDED_STORAGE_KEY) === "true";
    } catch {
        return false;
    }
}

export interface SidebarProps {
    connectionState: ConnectionState;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    drivers?: readonly DriverStatusEntry[];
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
    onTogglePinThread: (thread: ThreadRecord) => void;
    onRenameThread: (threadId: string, title: string) => void;
    onSpawnSubagent: (thread: ThreadRecord) => void;
    onArchiveThread: (threadId: string, archived?: boolean) => void;
    onUnarchiveThread?: (threadId: string) => void;
    onToggleUnread?: (threadId: string, unread: boolean) => void;
    onMoveThreadProject?: (threadId: string, projectId: string) => void;
    onCopyThreadLink?: (thread: ThreadRecord) => void;
    onDeleteThread: (threadId: string) => void;
    onCopyPath: (path: string) => void;
    onCloseMobile: () => void;
}

type ThreadFilterMode = "all" | "active" | "approvals";

type ContextMenuState =
    | { kind: "thread"; thread: ThreadRecord; x: number; y: number }
    | { kind: "project"; project: ProjectRecord; x: number; y: number };

type PendingDeleteState =
    { kind: "project"; project: ProjectRecord } | { kind: "thread"; thread: ThreadRecord };

type ProjectCollapsedStatus = "waiting" | "failed" | "running" | "unread" | "completed" | undefined;

function computeProjectStatus(projectThreads: readonly ThreadRecord[]): ProjectCollapsedStatus {
    let hasRunning = false;
    let hasFailed = false;
    let hasUnread = false;
    let hasCompleted = false;
    for (const thread of projectThreads) {
        if (thread.pendingApprovalCount > 0 || thread.runState === "waiting_approval") {
            return "waiting";
        }
        if (thread.runState === "failed") {
            hasFailed = true;
        } else if (isThreadActiveRunState(thread.runState)) {
            hasRunning = true;
        }
        if (thread.unread === true) {
            hasUnread = true;
        }
        if (thread.runState === "completed") {
            hasCompleted = true;
        }
    }
    if (hasFailed) {
        return "failed";
    }
    if (hasRunning) {
        return "running";
    }
    if (hasUnread) {
        return "unread";
    }
    if (hasCompleted) {
        return "completed";
    }
    return undefined;
}

export function Sidebar({
    connectionState,
    projects,
    threads,
    drivers = [],
    activeThreadId,
    activeView = "chat",
    botsCount = 0,
    runningBotsCount = 0,
    botSessionsCount,
    confirmThreadDelete = true,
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
    onTogglePinThread,
    onRenameThread,
    onSpawnSubagent,
    onArchiveThread,
    onUnarchiveThread,
    onToggleUnread,
    onMoveThreadProject,
    onCopyThreadLink,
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
    const [doneExpanded, setDoneExpanded] = useState<boolean>(readInitialDoneExpanded);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | undefined>(undefined);
    const [moveMenuOpen, setMoveMenuOpen] = useState(false);
    const [pendingDelete, setPendingDelete] = useState<PendingDeleteState | undefined>(undefined);
    const [renamingThreadId, setRenamingThreadId] = useState<string | undefined>(undefined);
    const [renameDraft, setRenameDraft] = useState("");
    const [menuPos, setMenuPos] = useState<{ left: number; top: number } | undefined>(undefined);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const treeRef = useRef<HTMLDivElement | null>(null);
    const renameCancelledRef = useRef(false);

    const driverById = useMemo(() => {
        const map = new Map<string, DriverStatusEntry>();
        for (const entry of drivers) {
            map.set(entry.config.id, entry);
        }
        return map;
    }, [drivers]);

    const toggleDoneExpanded = (): void => {
        setDoneExpanded((prev) => {
            const next = !prev;
            try {
                globalThis.localStorage?.setItem(DONE_EXPANDED_STORAGE_KEY, String(next));
            } catch {
                // Ignore storage quota / private mode failures
            }
            return next;
        });
    };

    useEffect(() => {
        if (contextMenu === undefined) {
            setMoveMenuOpen(false);
            setMenuPos(undefined);
            return undefined;
        }
        const handlePointerDown = (event: globalThis.MouseEvent): void => {
            if (menuRef.current !== null && !menuRef.current.contains(event.target as Node)) {
                setContextMenu(undefined);
            }
        };
        window.addEventListener("mousedown", handlePointerDown);
        return () => {
            window.removeEventListener("mousedown", handlePointerDown);
        };
    }, [contextMenu]);

    // Clamp context menu inside viewport whenever it opens or Move-to-Project submenu expands
    useLayoutEffect(() => {
        if (contextMenu === undefined) {
            return;
        }
        const el = menuRef.current;
        if (el === null || typeof window === "undefined") {
            setMenuPos({ left: contextMenu.x, top: contextMenu.y });
            return;
        }
        const rect = el.getBoundingClientRect();
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const margin = 8;
        const clampedLeft = Math.max(margin, Math.min(contextMenu.x, vw - rect.width - margin));
        const clampedTop = Math.max(margin, Math.min(contextMenu.y, vh - rect.height - margin));
        setMenuPos({ left: clampedLeft, top: clampedTop });
    }, [contextMenu, moveMenuOpen]);

    // Focus first item when context menu opens for keyboard navigation
    useEffect(() => {
        if (contextMenu === undefined) {
            return;
        }
        const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
        firstItem?.focus({ preventScroll: true });
    }, [contextMenu]);

    // Single prioritized Escape handler: context menu -> delete confirm -> mobile drawer
    useEffect(() => {
        if (contextMenu === undefined && pendingDelete === undefined && !mobileOpen) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key !== "Escape") {
                return;
            }
            if (contextMenu !== undefined) {
                event.preventDefault();
                event.stopPropagation();
                setContextMenu(undefined);
                return;
            }
            if (pendingDelete !== undefined) {
                event.preventDefault();
                event.stopPropagation();
                setPendingDelete(undefined);
                return;
            }
            if (mobileOpen) {
                event.preventDefault();
                event.stopPropagation();
                onCloseMobile();
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [contextMenu, pendingDelete, mobileOpen, onCloseMobile]);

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
                const drvEntry = driverById.get(thread.driverInstanceId);
                const haystack = [
                    thread.title,
                    thread.path,
                    thread.sid,
                    thread.driverKind,
                    thread.model ?? "",
                    drvEntry?.config.name ?? "",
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
    }, [threads, searchQuery, filterMode, driverById]);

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
            threadCount: number;
            collapsedStatus: ProjectCollapsedStatus;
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
                threadCount: projectThreads.length,
                collapsedStatus: computeProjectStatus(projectThreads),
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
                threadCount: orphanThreads.length,
                collapsedStatus: computeProjectStatus(orphanThreads),
            });
        }

        return groups;
    }, [projects, liveThreads, searchQuery, filterMode, pinnedThreadIds]);

    // Map threadId -> ThreadTreeNode for keyboard expand/collapse
    const treeNodeById = useMemo(() => {
        const map = new Map<string, ThreadTreeNode>();
        const walk = (nodes: readonly ThreadTreeNode[]): void => {
            for (const node of nodes) {
                map.set(node.thread.id, node);
                if (node.children.length > 0) {
                    walk(node.children);
                }
            }
        };
        for (const group of groupedProjects) {
            walk(group.roots);
        }
        if (doneExpanded && doneThreads.length > 0) {
            walk(buildThreadTree(doneThreads, pinnedThreadIds));
        }
        return map;
    }, [groupedProjects, doneExpanded, doneThreads, pinnedThreadIds]);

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

    const setNodeExpanded = (threadId: string, expanded: boolean): void => {
        setTreeExpandOverrides((prev) => {
            const next = new Map(prev);
            next.set(threadId, expanded);
            return next;
        });
    };

    const toggleNodeExpanded = (node: ThreadTreeNode, event: MouseEvent): void => {
        event.stopPropagation();
        setNodeExpanded(node.thread.id, !isNodeExpanded(node));
    };

    const openMenuForThread = (thread: ThreadRecord, event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        const viewportW = typeof window !== "undefined" ? window.innerWidth : 1280;
        const viewportH = typeof window !== "undefined" ? window.innerHeight : 800;
        const x = Math.min(event.clientX, viewportW - 220);
        const y = Math.min(event.clientY, viewportH - 320);
        setMoveMenuOpen(false);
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
        setMoveMenuOpen(false);
        setContextMenu({ kind: "project", project, x: Math.max(8, x), y: Math.max(8, y) });
    };

    const finishRename = (threadId: string, originalTitle?: string): void => {
        const trimmed = renameDraft.trim();
        setRenamingThreadId(undefined);
        if (trimmed.length > 0 && trimmed !== originalTitle) {
            onRenameThread(threadId, trimmed);
        }
    };

    const commitRename = (event: FormEvent, threadId: string, originalTitle?: string): void => {
        event.preventDefault();
        renameCancelledRef.current = true;
        finishRename(threadId, originalTitle);
    };

    const handleContextMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        const menuEl = menuRef.current;
        if (menuEl === null) {
            return;
        }
        const menuItems = Array.from(
            menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
        );
        if (menuItems.length === 0) {
            return;
        }
        const activeEl = document.activeElement as HTMLButtonElement | null;
        const currentIdx = activeEl !== null ? menuItems.indexOf(activeEl) : -1;
        if (event.key === "ArrowDown") {
            event.preventDefault();
            const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % menuItems.length;
            menuItems[nextIdx]?.focus({ preventScroll: true });
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            const prevIdx =
                currentIdx < 0
                    ? menuItems.length - 1
                    : (currentIdx - 1 + menuItems.length) % menuItems.length;
            menuItems[prevIdx]?.focus({ preventScroll: true });
        } else if (event.key === "Home") {
            event.preventDefault();
            menuItems[0]?.focus({ preventScroll: true });
        } else if (event.key === "End") {
            event.preventDefault();
            menuItems[menuItems.length - 1]?.focus({ preventScroll: true });
        }
    };

    const handleConfirmDelete = (): void => {
        if (pendingDelete === undefined) {
            return;
        }
        if (pendingDelete.kind === "project") {
            onDeleteProject(pendingDelete.project.id);
        } else {
            onDeleteThread(pendingDelete.thread.id);
        }
        setPendingDelete(undefined);
    };

    const handleCopyThreadLink = (thread: ThreadRecord): void => {
        if (onCopyThreadLink !== undefined) {
            onCopyThreadLink(thread);
            return;
        }
        const origin = typeof window !== "undefined" ? window.location.origin : "";
        const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
        onCopyPath(`${origin}${pathname}#thread=${encodeURIComponent(thread.id)}`);
    };

    const handleTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
        const target = event.target as HTMLElement | null;
        if (
            target !== null &&
            (target.tagName === "INPUT" ||
                target.tagName === "TEXTAREA" ||
                target.isContentEditable)
        ) {
            return;
        }
        const treeEl = treeRef.current;
        if (treeEl === null) {
            return;
        }
        const items = Array.from(treeEl.querySelectorAll<HTMLElement>('[role="treeitem"]'));
        if (items.length === 0) {
            return;
        }
        const activeEl = document.activeElement as HTMLElement | null;
        const currentIdx = activeEl !== null ? items.indexOf(activeEl) : -1;

        if (event.key === "ArrowDown") {
            event.preventDefault();
            const nextIdx = currentIdx < 0 ? 0 : Math.min(items.length - 1, currentIdx + 1);
            const nextEl = items[nextIdx];
            nextEl?.focus();
            nextEl?.scrollIntoView?.({ block: "nearest" });
            return;
        }

        if (event.key === "ArrowUp") {
            event.preventDefault();
            const prevIdx = currentIdx < 0 ? items.length - 1 : Math.max(0, currentIdx - 1);
            const prevEl = items[prevIdx];
            prevEl?.focus();
            prevEl?.scrollIntoView?.({ block: "nearest" });
            return;
        }

        if (event.key === "ArrowRight" && currentIdx >= 0) {
            const focusedEl = items[currentIdx];
            const threadId = focusedEl?.dataset.threadId;
            if (threadId !== undefined) {
                const node = treeNodeById.get(threadId);
                if (node !== undefined && node.children.length > 0) {
                    event.preventDefault();
                    if (!isNodeExpanded(node)) {
                        setNodeExpanded(threadId, true);
                    } else if (currentIdx + 1 < items.length) {
                        items[currentIdx + 1]?.focus();
                    }
                }
            }
            return;
        }

        if (event.key === "ArrowLeft" && currentIdx >= 0) {
            const focusedEl = items[currentIdx];
            const threadId = focusedEl?.dataset.threadId;
            if (threadId !== undefined) {
                const node = treeNodeById.get(threadId);
                if (node !== undefined && node.children.length > 0 && isNodeExpanded(node)) {
                    event.preventDefault();
                    setNodeExpanded(threadId, false);
                    return;
                }
                const parentThreadId = focusedEl?.dataset.parentThreadId;
                if (parentThreadId !== undefined) {
                    const parentEl = items.find((el) => el.dataset.threadId === parentThreadId);
                    if (parentEl !== undefined) {
                        event.preventDefault();
                        parentEl.focus();
                        parentEl.scrollIntoView?.({ block: "nearest" });
                    }
                }
            }
            return;
        }

        if (event.key === "Enter" && currentIdx >= 0) {
            const focusedEl = items[currentIdx];
            const threadId = focusedEl?.dataset.threadId;
            if (threadId !== undefined) {
                event.preventDefault();
                onSelectThread(threadId);
                onCloseMobile();
            }
        }
    };

    const renderSubagentNode = (node: ThreadTreeNode, parentId: string) => {
        const { thread, children } = node;
        const active = thread.id === activeThreadId;
        const isPinned = thread.pinned === true || pinnedThreadIds.has(thread.id);
        const isUnread = thread.unread === true;
        const hasChildren = children.length > 0;
        const expanded = hasChildren ? isNodeExpanded(node) : false;
        const leafName = getLeafPathName(thread.path, thread.title);
        const activeRun = isThreadActiveRunState(thread.runState);
        const isRenaming = renamingThreadId === thread.id;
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

                    {isRenaming ? (
                        <form
                            className="thread-rename-form subagent-rename-form"
                            onSubmit={(event) => commitRename(event, thread.id, thread.title)}
                        >
                            <input
                                type="text"
                                className="ui-input ui-input--sm"
                                aria-label="Rename subagent"
                                value={renameDraft}
                                autoFocus
                                onChange={(event) => setRenameDraft(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === "Escape") {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        renameCancelledRef.current = true;
                                        setRenamingThreadId(undefined);
                                    }
                                }}
                                onBlur={() => {
                                    if (renameCancelledRef.current) {
                                        renameCancelledRef.current = false;
                                        return;
                                    }
                                    finishRename(thread.id, thread.title);
                                }}
                            />
                        </form>
                    ) : (
                        <>
                            <button
                                type="button"
                                role="treeitem"
                                aria-selected={active}
                                aria-expanded={hasChildren ? expanded : undefined}
                                data-thread-id={thread.id}
                                data-parent-thread-id={parentId}
                                className={`subagent-row${active ? " subagent-row--active" : ""}${isUnread ? " thread-row--unread" : ""}`}
                                title={`${thread.title} (${thread.path})`}
                                onClick={() => {
                                    onSelectThread(thread.id);
                                    onCloseMobile();
                                }}
                            >
                                <span className="subagent-glyph-slot">
                                    <ProviderGlyph
                                        driver={thread.driverKind}
                                        hint={drvHint}
                                        size={13}
                                    />
                                    {activeRun ? (
                                        <span
                                            className={`${getRunStateDotClass(thread.runState)} subagent-live-dot`}
                                            title={thread.runState}
                                        />
                                    ) : null}
                                </span>

                                {isPinned ? (
                                    <PinIcon
                                        size={10}
                                        className="subagent-pin-icon"
                                        aria-label="Pinned"
                                    />
                                ) : null}

                                {isUnread ? (
                                    <span
                                        className="thread-unread-dot"
                                        aria-label="Unread"
                                        title="Unread"
                                    />
                                ) : null}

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
                        </>
                    )}
                </div>

                {hasChildren && expanded ? (
                    <div className="subagent-tree-branch" role="group">
                        {children.map((grandChild) => renderSubagentNode(grandChild, thread.id))}
                    </div>
                ) : null}
            </div>
        );
    };

    const renderMainThreadNode = (node: ThreadTreeNode) => {
        const { thread, children } = node;
        const active = thread.id === activeThreadId;
        const isPinned = thread.pinned === true || pinnedThreadIds.has(thread.id);
        const isUnread = thread.unread === true;
        const isBotThread = thread.isBot === true || thread.origin === "bot";
        const hasChildren = children.length > 0;
        const expanded = hasChildren ? isNodeExpanded(node) : false;
        const childCount = hasChildren ? countDescendants(node) : 0;
        const activeRun = isThreadActiveRunState(thread.runState);
        const relTime = formatRelativeTime(thread.lastActivity ?? thread.updatedAt);
        const isRenaming = renamingThreadId === thread.id;
        const drvEntry = driverById.get(thread.driverInstanceId);
        const resolvedDriverLabel =
            drvEntry !== undefined || (thread.model !== undefined && thread.model.trim().length > 0)
                ? resolveFriendlyModelLabel(drvEntry, thread.model, thread.driverKind)
                : thread.driverKind === "acp" && /agy|antigravity/iu.test(thread.driverInstanceId)
                  ? "Antigravity (agy)"
                  : formatDriverLabel(thread.driverKind);
        const driverLabel =
            resolvedDriverLabel === "ACP" && /agy|antigravity/iu.test(thread.driverInstanceId)
                ? "Antigravity (agy)"
                : resolvedDriverLabel;

        return (
            <div key={thread.id} className="main-thread-group">
                <div
                    className={`thread-row-wrap${active ? " thread-row-wrap--active" : ""}`}
                    onContextMenu={(event) => openMenuForThread(thread, event)}
                >
                    {isRenaming ? (
                        <form
                            className="thread-rename-form"
                            onSubmit={(event) => commitRename(event, thread.id, thread.title)}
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
                                        event.preventDefault();
                                        event.stopPropagation();
                                        renameCancelledRef.current = true;
                                        setRenamingThreadId(undefined);
                                    }
                                }}
                                onBlur={() => {
                                    if (renameCancelledRef.current) {
                                        renameCancelledRef.current = false;
                                        return;
                                    }
                                    finishRename(thread.id, thread.title);
                                }}
                            />
                        </form>
                    ) : (
                        <button
                            type="button"
                            role="treeitem"
                            aria-selected={active}
                            aria-expanded={hasChildren ? expanded : undefined}
                            data-thread-id={thread.id}
                            className={`thread-row${active ? " thread-row--active" : ""}${isUnread ? " thread-row--unread" : ""}`}
                            onClick={() => {
                                onSelectThread(thread.id);
                                onCloseMobile();
                            }}
                        >
                            <div className="thread-row-main">
                                <div className="thread-row-line1">
                                    <span className="thread-row-title-wrap">
                                        {isUnread ? (
                                            <span
                                                className="thread-unread-dot"
                                                aria-label="Unread"
                                                title="Unread"
                                            />
                                        ) : null}
                                        {isPinned ? (
                                            <PinIcon
                                                size={11}
                                                className="thread-pin-icon"
                                                aria-label="Pinned"
                                            />
                                        ) : null}
                                        {isBotThread ? (
                                            <span
                                                className="thread-bot-badge"
                                                aria-label="Bot session"
                                                title={
                                                    thread.botPersona?.name !== undefined &&
                                                    thread.botPersona.name.length > 0
                                                        ? `Bot: ${thread.botPersona.name}`
                                                        : "Bot session"
                                                }
                                                data-testid={`thread-bot-badge-${thread.id}`}
                                            >
                                                <BotIcon size={10} />
                                            </span>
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
                                        <span className="thread-row-driver">{driverLabel}</span>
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
                        {children.map((child) => renderSubagentNode(child, thread.id))}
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

    const moveTargets =
        contextMenu?.kind === "thread"
            ? projects.filter((p) => p.id !== contextMenu.thread.projectId)
            : [];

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
                        aria-label="Open or create project"
                        title="Open or create project"
                        data-testid="sidebar-add-project-icon-btn"
                        onClick={() => {
                            onOpenNewProject();
                            onCloseMobile();
                        }}
                    >
                        <FolderPlusIcon size={15} />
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

                {onOpenBots !== undefined ? (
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
                            <BotIcon size={14} className="sidebar-nav-icon" />
                            <span className="sidebar-nav-label">Bots</span>
                            {(() => {
                                const sessions = botSessionsCount ?? 0;
                                if (sessions > 0 && runningBotsCount > 0) {
                                    return (
                                        <span
                                            className="sidebar-nav-badge sidebar-nav-badge--running tabular-nums"
                                            title={`${sessions} bot session${sessions === 1 ? "" : "s"} · ${runningBotsCount} active channel${runningBotsCount === 1 ? "" : "s"}`}
                                        >
                                            {sessions} · {runningBotsCount} live
                                        </span>
                                    );
                                }
                                if (runningBotsCount > 0) {
                                    return (
                                        <span
                                            className="sidebar-nav-badge sidebar-nav-badge--running tabular-nums"
                                            title={`${runningBotsCount} running channel${runningBotsCount === 1 ? "" : "s"}`}
                                        >
                                            {runningBotsCount}
                                        </span>
                                    );
                                }
                                if (sessions > 0) {
                                    return (
                                        <span
                                            className="sidebar-nav-badge tabular-nums"
                                            title={`${sessions} bot session${sessions === 1 ? "" : "s"}`}
                                        >
                                            {sessions}
                                        </span>
                                    );
                                }
                                if (botsCount > 0) {
                                    return (
                                        <span
                                            className="sidebar-nav-badge tabular-nums"
                                            title={`${botsCount} configured channel${botsCount === 1 ? "" : "s"}`}
                                        >
                                            {botsCount}
                                        </span>
                                    );
                                }
                                return null;
                            })()}
                        </button>
                    </div>
                ) : null}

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
                        <PlusIcon size={11} />
                        <span>Project</span>
                    </button>
                </div>

                {pendingDelete !== undefined ? (
                    <div
                        className="sidebar-confirm-bar"
                        role="alertdialog"
                        aria-label="Confirm deletion"
                        data-testid="sidebar-delete-confirm"
                    >
                        <div className="sidebar-confirm-text">
                            {pendingDelete.kind === "project" ? (
                                <>
                                    Delete project <strong>{pendingDelete.project.name}</strong>?
                                </>
                            ) : (
                                <>
                                    Delete session <strong>{pendingDelete.thread.title}</strong>?
                                </>
                            )}
                        </div>
                        <div className="sidebar-confirm-sub">
                            {pendingDelete.kind === "project"
                                ? "This permanently removes the project and its associated session records."
                                : "This permanently removes conversation history and any isolated worktree."}
                        </div>
                        <div className="sidebar-confirm-actions">
                            <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => setPendingDelete(undefined)}
                            >
                                Cancel
                            </Button>
                            <Button variant="danger" size="xs" onClick={handleConfirmDelete}>
                                Confirm Delete
                            </Button>
                        </div>
                    </div>
                ) : null}

                <div
                    ref={treeRef}
                    className="sidebar-tree"
                    role="tree"
                    aria-label="Session threads"
                    onKeyDown={handleTreeKeyDown}
                >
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
                        groupedProjects.map(({ project, roots, threadCount, collapsedStatus }) => {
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

                                            {isProjectCollapsed &&
                                            (threadCount > 0 || collapsedStatus !== undefined) ? (
                                                <span className="project-collapsed-meta">
                                                    {collapsedStatus !== undefined ? (
                                                        <span
                                                            className={`status-dot status-dot--${collapsedStatus}`}
                                                            title={
                                                                collapsedStatus === "waiting"
                                                                    ? "Waiting for approval"
                                                                    : collapsedStatus === "failed"
                                                                      ? "Failed thread"
                                                                      : collapsedStatus ===
                                                                          "running"
                                                                        ? "Running thread"
                                                                        : collapsedStatus ===
                                                                            "unread"
                                                                          ? "Unread updates"
                                                                          : "Completed thread"
                                                            }
                                                        />
                                                    ) : null}
                                                    {threadCount > 0 ? (
                                                        <span
                                                            className="project-count-pill tabular-nums"
                                                            title={`${threadCount} active session${threadCount === 1 ? "" : "s"}`}
                                                        >
                                                            {threadCount}
                                                        </span>
                                                    ) : null}
                                                </span>
                                            ) : null}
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
                                onClick={toggleDoneExpanded}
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
                    style={{
                        left: menuPos?.left ?? contextMenu.x,
                        top: menuPos?.top ?? contextMenu.y,
                    }}
                    onKeyDown={handleContextMenuKeyDown}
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
                                    setPendingDelete({
                                        kind: "project",
                                        project: contextMenu.project,
                                    });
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
                            {onToggleUnread !== undefined ? (
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="context-menu-item"
                                    onClick={() => {
                                        onToggleUnread(
                                            contextMenu.thread.id,
                                            contextMenu.thread.unread !== true,
                                        );
                                        setContextMenu(undefined);
                                    }}
                                >
                                    <MessageSquareIcon size={13} />
                                    <span>
                                        {contextMenu.thread.unread === true
                                            ? "Mark Read"
                                            : "Mark Unread"}
                                    </span>
                                </button>
                            ) : null}
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    renameCancelledRef.current = false;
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
                                    onSpawnSubagent(contextMenu.thread);
                                    setContextMenu(undefined);
                                }}
                            >
                                <PlusIcon size={13} />
                                <span>Spawn Subagent</span>
                            </button>

                            {onMoveThreadProject !== undefined && moveTargets.length > 0 ? (
                                <>
                                    <button
                                        type="button"
                                        role="menuitem"
                                        aria-expanded={moveMenuOpen}
                                        className="context-menu-item context-menu-item--split"
                                        onClick={() => setMoveMenuOpen((prev) => !prev)}
                                    >
                                        <span className="context-menu-item-left">
                                            <FolderIcon size={13} />
                                            <span>Move to Project…</span>
                                        </span>
                                        <ChevronRightIcon
                                            size={12}
                                            className={`chevron-rot${moveMenuOpen ? " chevron-rot--open" : ""}`}
                                        />
                                    </button>
                                    {moveMenuOpen ? (
                                        <div className="context-menu-submenu" role="menu">
                                            {moveTargets.map((targetProject) => {
                                                const tone = getMonogramTone(targetProject.name);
                                                return (
                                                    <button
                                                        key={targetProject.id}
                                                        type="button"
                                                        role="menuitem"
                                                        className="context-menu-subitem"
                                                        onClick={() => {
                                                            onMoveThreadProject(
                                                                contextMenu.thread.id,
                                                                targetProject.id,
                                                            );
                                                            setContextMenu(undefined);
                                                        }}
                                                    >
                                                        <span
                                                            className={`project-monogram project-monogram--${tone}`}
                                                            aria-hidden="true"
                                                        >
                                                            {getProjectMonogram(targetProject.name)}
                                                        </span>
                                                        <span>{targetProject.name}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    ) : null}
                                </>
                            ) : null}

                            <div className="context-menu-divider" />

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
                                    Copy Path
                                </span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    handleCopyThreadLink(contextMenu.thread);
                                    setContextMenu(undefined);
                                }}
                            >
                                <CopyIcon size={13} />
                                <span>Copy Link</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item"
                                onClick={() => {
                                    onCopyPath(contextMenu.thread.id);
                                    setContextMenu(undefined);
                                }}
                            >
                                <CopyIcon size={13} />
                                <span>Copy Thread ID</span>
                            </button>

                            <div className="context-menu-divider" />

                            {contextMenu.thread.lifecycle === "alive" ? (
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="context-menu-item"
                                    onClick={() => {
                                        onArchiveThread(contextMenu.thread.id, true);
                                        setContextMenu(undefined);
                                    }}
                                >
                                    <ArchiveIcon size={13} />
                                    <span>Archive</span>
                                </button>
                            ) : contextMenu.thread.lifecycle === "archived" ? (
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="context-menu-item"
                                    onClick={() => {
                                        if (onUnarchiveThread !== undefined) {
                                            onUnarchiveThread(contextMenu.thread.id);
                                        } else {
                                            onArchiveThread(contextMenu.thread.id, false);
                                        }
                                        setContextMenu(undefined);
                                    }}
                                >
                                    <RotateCcwIcon size={13} />
                                    <span>Restore / Unarchive</span>
                                </button>
                            ) : null}

                            <button
                                type="button"
                                role="menuitem"
                                className="context-menu-item context-menu-item--danger"
                                onClick={() => {
                                    if (!confirmThreadDelete) {
                                        onDeleteThread(contextMenu.thread.id);
                                    } else {
                                        setPendingDelete({
                                            kind: "thread",
                                            thread: contextMenu.thread,
                                        });
                                    }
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
