import type { ProjectRecord, ThreadRecord } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formatDriverLabel, getMonogramTone, getProjectMonogram } from "../../lib/format.js";
import type { SettingsTabId } from "./SettingsModal.js";
import {
    BrainIcon,
    CpuIcon,
    EditSquareIcon,
    FolderIcon,
    ListDetailsIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    PlusIcon,
    SearchIcon,
    SettingsIcon,
    SparklesIcon,
    SunIcon,
} from "../ui/Icons.js";

export interface CommandPaletteProps {
    open: boolean;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    hasActiveThread: boolean;
    onClose: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string) => void;
    onOpenSpawnModal: () => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onToggleTheme: () => void;
    onToggleThreadDetails: () => void;
    onToggleTerminalDrawer: () => void;
    onToggleWorkspaceSheet: () => void;
    onCompactContext: () => void;
    onToggleSidebar: () => void;
}

interface PaletteEntry {
    id: string;
    group: "Actions" | "Projects" | "Sessions";
    label: string;
    subtitle?: string;
    hint?: string;
    keywords: string;
    icon: JSX.Element;
    run: () => void;
}

export function CommandPalette({
    open,
    projects,
    threads,
    hasActiveThread,
    onClose,
    onSelectThread,
    onOpenNewThread,
    onOpenNewProject,
    onOpenProjectSettings,
    onOpenSpawnModal,
    onOpenSettings,
    onToggleTheme,
    onToggleThreadDetails,
    onToggleTerminalDrawer,
    onToggleWorkspaceSheet,
    onCompactContext,
    onToggleSidebar,
}: CommandPaletteProps) {
    const [query, setQuery] = useState("");
    const [selectedIndex, setSelectedIndex] = useState(0);
    const inputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (open) {
            setQuery("");
            setSelectedIndex(0);
            inputRef.current?.focus();
        }
    }, [open]);

    const entries = useMemo<PaletteEntry[]>(() => {
        const list: PaletteEntry[] = [
            {
                id: "act-new-session",
                group: "Actions",
                label: "New Session",
                subtitle: "Start a new conversation thread",
                keywords: "new session thread chat create",
                icon: <EditSquareIcon size={14} />,
                run: () => onOpenNewThread(),
            },
            {
                id: "act-new-project",
                group: "Actions",
                label: "New Project",
                subtitle: "Register a workspace folder",
                keywords: "new project repo workspace add",
                icon: <FolderIcon size={14} />,
                run: () => onOpenNewProject(),
            },
        ];

        if (hasActiveThread) {
            list.push(
                {
                    id: "act-spawn",
                    group: "Actions",
                    label: "Spawn Subagent",
                    subtitle: "Delegate a task to a child agent",
                    keywords: "spawn child subagent delegate agent",
                    icon: <PlusIcon size={14} />,
                    run: () => onOpenSpawnModal(),
                },
                {
                    id: "act-compact",
                    group: "Actions",
                    label: "Compact Context",
                    subtitle: "Summarize and shrink active conversation context",
                    hint: "/compact",
                    keywords: "compact context tokens shrink summarize",
                    icon: <SparklesIcon size={14} />,
                    run: () => onCompactContext(),
                },
            );
        }

        list.push(
            {
                id: "act-memory",
                group: "Actions",
                label: "Open Memory",
                subtitle: "Browse and manage saved memories",
                keywords: "memory sqlite notes recall",
                icon: <BrainIcon size={14} />,
                run: () => onOpenSettings("memory"),
            },
            {
                id: "act-providers",
                group: "Actions",
                label: "Agent Providers",
                subtitle: "Configure Native, Claude, Codex, and ACP drivers",
                keywords: "providers drivers models claude codex acp native agy",
                icon: <CpuIcon size={14} />,
                run: () => onOpenSettings("providers"),
            },
            {
                id: "act-settings",
                group: "Actions",
                label: "Open Settings",
                subtitle: "Appearance, projects, shortcuts, and environments",
                hint: "⌘,",
                keywords: "settings preferences configuration",
                icon: <SettingsIcon size={14} />,
                run: () => onOpenSettings("general"),
            },
            {
                id: "act-theme",
                group: "Actions",
                label: "Toggle Theme",
                subtitle: "Switch between Dark and Light mode",
                keywords: "theme dark light appearance mode",
                icon: <SunIcon size={14} />,
                run: () => onToggleTheme(),
            },
            {
                id: "act-details",
                group: "Actions",
                label: "Toggle Thread Details",
                subtitle: "Show or hide compact floating session summary",
                keywords: "details context card summary",
                icon: <ListDetailsIcon size={14} />,
                run: () => onToggleThreadDetails(),
            },
            {
                id: "act-terminal",
                group: "Actions",
                label: "Toggle Terminal Drawer",
                subtitle: "Open or close bottom workspace terminal",
                keywords: "terminal shell console drawer",
                icon: <PanelBottomIcon size={14} />,
                run: () => onToggleTerminalDrawer(),
            },
            {
                id: "act-sheet",
                group: "Actions",
                label: "Toggle Workspace Sheet",
                subtitle: "Open multi-tab Diff, Files, Subagents, and Tools sheet",
                keywords: "workspace sheet diff files panel open",
                icon: <PanelRightIcon size={14} />,
                run: () => onToggleWorkspaceSheet(),
            },
            {
                id: "act-sidebar",
                group: "Actions",
                label: "Toggle Sidebar",
                subtitle: "Collapse or expand workspace sidebar",
                keywords: "sidebar collapse expand navigation",
                icon: <PanelLeftIcon size={14} />,
                run: () => onToggleSidebar(),
            },
        );

        for (const project of projects) {
            const tone = getMonogramTone(project.name);
            list.push({
                id: `proj-${project.id}`,
                group: "Projects",
                label: project.name,
                subtitle: `${project.target.instance}:${project.target.path}`,
                hint: "New session",
                keywords: `${project.name} ${project.target.instance} ${project.target.path}`,
                icon: (
                    <span
                        className={`project-monogram project-monogram--${tone}`}
                        aria-hidden="true"
                    >
                        {getProjectMonogram(project.name)}
                    </span>
                ),
                run: () => onOpenNewThread(project.id),
            });
            list.push({
                id: `proj-settings-${project.id}`,
                group: "Projects",
                label: `Project Settings: ${project.name}`,
                subtitle: "Runtime, instructions, memory, schedules & scripts",
                hint: "Settings",
                keywords: `project settings ${project.name} instructions scripts schedules`,
                icon: <SettingsIcon size={14} />,
                run: () => onOpenProjectSettings(project.id),
            });
        }

        for (const thread of threads) {
            list.push({
                id: `thread-${thread.id}`,
                group: "Sessions",
                label: thread.title,
                subtitle: thread.path,
                hint: `${thread.target.instance} · ${formatDriverLabel(thread.driverKind)}`,
                keywords: `${thread.title} ${thread.path} ${thread.sid} ${thread.driverKind} ${thread.target.instance}`,
                icon: <span className="palette-thread-dot" aria-hidden="true" />,
                run: () => onSelectThread(thread.id),
            });
        }

        const needle = query.trim().toLowerCase();
        if (needle.length === 0) {
            return list;
        }
        return list.filter(
            (entry) =>
                entry.label.toLowerCase().includes(needle) ||
                (entry.subtitle?.toLowerCase().includes(needle) ?? false) ||
                entry.keywords.toLowerCase().includes(needle),
        );
    }, [
        projects,
        threads,
        hasActiveThread,
        query,
        onOpenNewThread,
        onOpenNewProject,
        onOpenProjectSettings,
        onOpenSpawnModal,
        onOpenSettings,
        onToggleTheme,
        onToggleThreadDetails,
        onToggleTerminalDrawer,
        onToggleWorkspaceSheet,
        onCompactContext,
        onToggleSidebar,
        onSelectThread,
    ]);

    const clampedIndex = entries.length === 0 ? 0 : Math.min(selectedIndex, entries.length - 1);

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (entries.length > 0) {
                setSelectedIndex((prev) => (prev + 1) % entries.length);
            }
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            if (entries.length > 0) {
                setSelectedIndex((prev) => (prev - 1 + entries.length) % entries.length);
            }
            return;
        }
        if (event.key === "Enter") {
            event.preventDefault();
            const chosen = entries[clampedIndex];
            if (chosen !== undefined) {
                onClose();
                chosen.run();
            }
        }
    };

    if (!open) {
        return null;
    }

    const groups: Array<"Actions" | "Projects" | "Sessions"> = ["Actions", "Projects", "Sessions"];

    return (
        <div
            className="palette-backdrop"
            role="presentation"
            data-testid="command-palette"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <div
                className="palette-modal"
                role="dialog"
                aria-modal="true"
                aria-label="Command palette"
            >
                <div className="palette-input-row">
                    <SearchIcon size={16} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    <input
                        ref={inputRef}
                        type="text"
                        className="palette-input"
                        aria-label="Search commands, projects, and sessions"
                        placeholder="Search sessions, projects, or actions..."
                        value={query}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setSelectedIndex(0);
                        }}
                        onKeyDown={handleKeyDown}
                    />
                </div>

                <div className="palette-results" role="listbox">
                    {entries.length === 0 ? (
                        <div className="palette-empty">No matching results.</div>
                    ) : (
                        groups.map((groupName) => {
                            const groupEntries = entries
                                .map((entry, idx) => ({ entry, idx }))
                                .filter(({ entry }) => entry.group === groupName);
                            if (groupEntries.length === 0) {
                                return null;
                            }
                            return (
                                <div key={groupName} className="palette-group">
                                    <div className="palette-group-label">{groupName}</div>
                                    {groupEntries.map(({ entry, idx }) => {
                                        const active = idx === clampedIndex;
                                        return (
                                            <button
                                                key={entry.id}
                                                type="button"
                                                role="option"
                                                aria-selected={active}
                                                className={`palette-item${active ? " palette-item--active" : ""}`}
                                                onMouseEnter={() => setSelectedIndex(idx)}
                                                onClick={() => {
                                                    onClose();
                                                    entry.run();
                                                }}
                                            >
                                                <span className="palette-item-icon">
                                                    {entry.icon}
                                                </span>
                                                <span className="palette-item-text">
                                                    <span className="palette-item-label">
                                                        {entry.label}
                                                    </span>
                                                    {entry.subtitle !== undefined ? (
                                                        <span
                                                            className={`palette-item-sub${entry.group === "Sessions" ? " mono" : ""}`}
                                                            dir={
                                                                entry.group === "Sessions"
                                                                    ? "ltr"
                                                                    : undefined
                                                            }
                                                        >
                                                            {entry.subtitle}
                                                        </span>
                                                    ) : null}
                                                </span>
                                                {entry.hint !== undefined ? (
                                                    <span className="palette-item-hint">
                                                        {entry.hint}
                                                    </span>
                                                ) : null}
                                            </button>
                                        );
                                    })}
                                </div>
                            );
                        })
                    )}
                </div>

                <div className="palette-footer">
                    <span>
                        <kbd className="kbd">↑↓</kbd> Navigate
                    </span>
                    <span>
                        <kbd className="kbd">↵</kbd> Open
                    </span>
                    <span>
                        <kbd className="kbd">Esc</kbd> Close
                    </span>
                </div>
            </div>
        </div>
    );
}
