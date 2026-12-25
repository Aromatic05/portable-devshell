import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type {
    ApiProtocol,
    ApprovalProfile,
    ChannelAdapterStatus,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    DriverStatusEntry,
    ExecutionMode,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ProjectRecord,
    ProjectScriptRecord,
    ReasoningEffort,
    ScheduleRecord,
    ThreadRecord,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from "react";
import {
    formatCompactNumber,
    formatDriverLabel,
    formatRelativeTime,
    formatTimeShort,
    getMonogramTone,
    getProjectMonogram,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import "../../styles/settings.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import {
    BotIcon,
    BrainIcon,
    CheckIcon,
    ClockIcon,
    CpuIcon,
    FileIcon,
    FolderIcon,
    GlobeIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    SettingsIcon,
    ShieldAlertIcon,
    ShieldIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";
import {
    ProjectSettingsEditor,
    type ProjectSettingsSectionId,
    type ProjectUpdatePayload,
    type ScheduleUpsertPayload,
} from "./ProjectSettingsEditor.js";

export type SettingsTabId =
    "general" | "projects" | "providers" | "memory" | "automation" | "environments";

export interface SettingsModalProps {
    open: boolean;
    initialTab: SettingsTabId;
    initialProjectId?: string;
    initialProjectSection?: ProjectSettingsSectionId;
    theme: ThemeMode;
    connectionState: ConnectionState;
    connectionError?: string;
    eventLogId?: string;
    shellSeq: number;
    controlConnected: boolean;
    projects: readonly ProjectRecord[];
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    channels: readonly ChannelAdapterStatus[];
    memories: readonly MemoryRecord[];
    schedules: readonly ScheduleRecord[];
    activeThread?: ThreadRecord;
    onClose: () => void;
    onChangeTheme: (theme: ThemeMode) => void;
    onUpsertDriver: (config: DriverInstanceConfig) => Promise<void>;
    onDeleteDriver: (driverInstanceId: string) => Promise<void>;
    onProbeDrivers: (driverInstanceId?: string) => Promise<void>;
    onRefreshDriverModels?: (driverInstanceId: string) => Promise<void>;
    onRefreshDriverUsage?: (driverInstanceId: string) => Promise<void>;
    onUpdateProject: (payload: ProjectUpdatePayload) => Promise<void>;
    onDeleteProject: (projectId: string) => Promise<void>;
    onUpsertMemory: (input: {
        scope: MemoryScope;
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags: string[];
        sourceThreadPath?: string;
    }) => Promise<void>;
    onDeleteMemory: (memoryId: string) => Promise<void>;
    onUpsertSchedule: (input: ScheduleUpsertPayload) => Promise<void>;
    onDeleteSchedule: (scheduleId: string) => Promise<void>;
    onTriggerSchedule: (scheduleId: string) => Promise<void>;
    onRunScript: (script: ProjectScriptRecord) => void;
    onProbeConnection: () => void;
    onResync: () => void;
}

export interface SettingsSearchEntry {
    id: string;
    title: string;
    sectionLabel: string;
    keywords: string;
    scope: "global" | "project";
    globalTab?: SettingsTabId;
    projectSection?: ProjectSettingsSectionId;
    targetId: string;
    driverId?: string;
    projectId?: string;
}

export interface SettingsNavItemDef {
    id: string;
    label: string;
    icon: ReactNode;
    count?: number;
    danger?: boolean;
}

export interface SettingsNavGroupDef {
    label: string;
    items: readonly SettingsNavItemDef[];
}

const ALL_PROJECTS_SCOPE = "__all__";

const CAPABILITY_ITEMS: ReadonlyArray<{ key: keyof DriverCapabilities; label: string }> = [
    { key: "streaming", label: "Streaming" },
    { key: "thinking", label: "Thinking" },
    { key: "resume", label: "Resume" },
    { key: "steer", label: "Steer" },
    { key: "fork", label: "Fork" },
    { key: "rollbackConversation", label: "Rollback" },
    { key: "approvalInterception", label: "Approvals" },
    { key: "mcpInjection", label: "MCP Injection" },
    { key: "disableBuiltinTools", label: "Strict Sandbox" },
];

const SHORTCUTS: ReadonlyArray<{ keys: string; description: string }> = [
    { keys: "⌘K / Ctrl+K", description: "Open command palette" },
    { keys: "⌘, / Ctrl+,", description: "Open settings" },
    { keys: "⌘F / Ctrl+F", description: "Find in active thread or settings" },
    { keys: "/", description: "Focus settings search" },
    { keys: "Enter", description: "Send prompt (or steer active run)" },
    { keys: "Alt+Enter", description: "Queue follow-up message" },
    { keys: "Shift+Enter", description: "Insert newline in composer" },
    { keys: "/ $ @", description: "Inline commands, skills, and workspace files" },
    { keys: "Esc", description: "Dismiss active modal, popover, or search query" },
];

const API_PROTOCOL_OPTIONS: readonly PopoverMenuOption[] = [
    {
        value: "openai-responses",
        label: "OpenAI Responses",
        description: "openai-responses (default)",
    },
    {
        value: "anthropic-messages",
        label: "Anthropic Messages",
        description: "anthropic-messages",
    },
    { value: "openai-chat", label: "OpenAI Chat Completions", description: "openai-chat" },
    { value: "mock", label: "Mock Driver", description: "Local test protocol" },
];

const PROVIDER_APPROVAL_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit", description: "Use project or workspace default" },
    { value: "plan", label: "Plan", description: "Read-only planning" },
    { value: "supervised", label: "Supervised", description: "Approve writes & commands" },
    {
        value: "workspace-auto",
        label: "Workspace Auto",
        description: "Auto-allow workspace edits",
    },
    { value: "full-auto", label: "Full Auto", description: "Unattended execution" },
];

const PROVIDER_REASONING_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit", description: "Use model default" },
    { value: "none", label: "None" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
    { value: "max", label: "Max" },
];

const PROVIDER_EXEC_MODE_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "local-hybrid", label: "local-hybrid", description: "Local + DevShell bridge" },
    {
        value: "devshell-strict",
        label: "devshell-strict",
        description: "DevShell bridge tools only",
    },
];

const EXTRA_ENV_PRESETS: ReadonlyArray<{ key: string; hint: string }> = [
    { key: "CLAUDE_CONFIG_DIR", hint: "~/.claude-work" },
    { key: "CODEX_HOME", hint: "~/.codex-alt" },
    { key: "AGY_ACCOUNT", hint: "work" },
];

interface EnvKvRow {
    id: string;
    key: string;
    value: string;
}

function scopeVariant(scope: MemoryScope): BadgeVariant {
    switch (scope) {
        case "global":
            return "violet";
        case "project":
            return "blue";
        case "thread":
            return "emerald";
    }
}

function formatCheckedAgo(iso?: string, nowMs: number = Date.now()): string | undefined {
    if (iso === undefined || iso.length === 0) {
        return undefined;
    }
    const rel = formatRelativeTime(iso, nowMs);
    if (rel.length === 0) {
        return undefined;
    }
    return rel === "now" ? "Checked just now" : `Checked ${rel} ago`;
}

function formatCountdownSeconds(remainingSec: number): string {
    if (remainingSec < 60) {
        return `${remainingSec}s`;
    }
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function parseListInput(raw: string): string[] {
    return raw
        .split(/[\n,]+/u)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
}

function serializeExtraEnv(rows: readonly EnvKvRow[]): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    let count = 0;
    for (const row of rows) {
        const k = row.key.trim();
        if (k.length > 0) {
            out[k] = row.value;
            count += 1;
        }
    }
    return count > 0 ? out : undefined;
}

function recordToEnvRows(extraEnv?: Readonly<Record<string, string>>): EnvKvRow[] {
    if (extraEnv === undefined) {
        return [];
    }
    return Object.entries(extraEnv).map(([key, value], index) => ({
        id: `env-${index}-${key}`,
        key,
        value,
    }));
}

function quotaFillTone(window: UsageQuotaWindow): "ok" | "warn" | "crit" {
    if (window.remainingPercent <= 15) {
        return "crit";
    }
    if (window.remainingPercent <= 35) {
        return "warn";
    }
    return "ok";
}

export function scrollAndHighlightSettingTarget(targetId: string): void {
    if (typeof document === "undefined") {
        return;
    }
    const run = () => {
        const el = document.getElementById(targetId);
        if (el === null || !el.isConnected) {
            return;
        }
        const prefersReducedMotion =
            typeof window !== "undefined" &&
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (typeof el.scrollIntoView === "function") {
            el.scrollIntoView({
                behavior: prefersReducedMotion ? "auto" : "smooth",
                block: "center",
            });
        }
        el.classList.remove("settings-search-target-pulse");
        void el.offsetWidth;
        el.classList.add("settings-search-target-pulse");
        window.setTimeout(() => {
            if (el.isConnected) {
                el.classList.remove("settings-search-target-pulse");
            }
        }, 1500);
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(run);
        });
    } else {
        run();
    }
}

export function buildProjectNavGroups(
    projectMemoriesCount: number,
    rulesCount: number,
    schedulesAndScriptsCount: number,
): SettingsNavGroupDef[] {
    return [
        {
            label: "Project",
            items: [
                {
                    id: "general",
                    label: "General & Runtime",
                    icon: <SettingsIcon size={15} />,
                },
                {
                    id: "instructions",
                    label: "Instructions",
                    icon: <FileIcon size={15} />,
                },
                {
                    id: "memory",
                    label: "Project Memory",
                    icon: <BrainIcon size={15} />,
                    count: projectMemoriesCount > 0 ? projectMemoriesCount : undefined,
                },
                {
                    id: "permissions",
                    label: "Permissions & ACL",
                    icon: <ShieldIcon size={15} />,
                    count: rulesCount > 0 ? rulesCount : undefined,
                },
                {
                    id: "automation",
                    label: "Scripts & Schedules",
                    icon: <TerminalIcon size={15} />,
                    count: schedulesAndScriptsCount > 0 ? schedulesAndScriptsCount : undefined,
                },
            ],
        },
        {
            label: "Danger",
            items: [
                {
                    id: "danger",
                    label: "Danger Zone",
                    icon: <ShieldAlertIcon size={15} />,
                    danger: true,
                },
            ],
        },
    ];
}

export function buildProjectSettingsSearchEntries(
    projectName?: string,
    projectId?: string,
): SettingsSearchEntry[] {
    const prefix = projectName !== undefined ? `${projectName} · ` : "";
    const idPrefix = projectId !== undefined ? `${projectId}::` : "";
    const nameKeyword = projectName !== undefined ? ` ${projectName}` : "";
    return [
        {
            id: `${idPrefix}proj-identity`,
            title: "Project Name & Workspace Path",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `project name path instance directory target workspace${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-identity",
            projectId,
        },
        {
            id: `${idPrefix}proj-model`,
            title: "Default Driver & Default Model",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `driver model provider default claude codex native acp${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-default-model",
            projectId,
        },
        {
            id: `${idPrefix}proj-approval`,
            title: "Default Approval Profile",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `approval profile plan supervised workspace-auto full-auto permissions${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-approval-profile",
            projectId,
        },
        {
            id: `${idPrefix}proj-exec`,
            title: "Default Execution Mode",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `execution mode local-hybrid devshell-strict sandbox${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-execution-mode",
            projectId,
        },
        {
            id: `${idPrefix}proj-reasoning`,
            title: "Default Reasoning Effort",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `reasoning effort thinking none low medium high xhigh max${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-reasoning-effort",
            projectId,
        },
        {
            id: `${idPrefix}proj-worktree`,
            title: "Git Worktree Default & Base Ref",
            sectionLabel: `${prefix}General & Runtime`,
            keywords: `git worktree branch base ref isolated sessions${nameKeyword}`,
            scope: "project",
            projectSection: "general",
            targetId: "project-worktree",
            projectId,
        },
        {
            id: `${idPrefix}proj-instructions`,
            title: "Project System Instructions",
            sectionLabel: `${prefix}Instructions`,
            keywords: `instructions markdown system prompt rules coding conventions${nameKeyword}`,
            scope: "project",
            projectSection: "instructions",
            targetId: "project-instructions",
            projectId,
        },
        {
            id: `${idPrefix}proj-memory`,
            title: "Project Memory Entries",
            sectionLabel: `${prefix}Project Memory`,
            keywords: `memory notes context tags edit sqlite${nameKeyword}`,
            scope: "project",
            projectSection: "memory",
            targetId: "project-memory-section",
            projectId,
        },
        {
            id: `${idPrefix}proj-approval-rules`,
            title: "Permission Rules (Allow / Deny)",
            sectionLabel: `${prefix}Permissions & ACL`,
            keywords: `approval rules permission allow deny tool pattern glob revoke${nameKeyword}`,
            scope: "project",
            projectSection: "permissions",
            targetId: "project-approval-rules",
            projectId,
        },
        {
            id: `${idPrefix}proj-acl`,
            title: "Allowed Instances ACL",
            sectionLabel: `${prefix}Permissions & ACL`,
            keywords: `acl allowed instances worker isolation security${nameKeyword}`,
            scope: "project",
            projectSection: "permissions",
            targetId: "project-allowed-instances",
            projectId,
        },
        {
            id: `${idPrefix}proj-schedules`,
            title: "Scheduled Runs (Cron)",
            sectionLabel: `${prefix}Scripts & Schedules`,
            keywords: `schedule cron automation recurring trigger run prompt${nameKeyword}`,
            scope: "project",
            projectSection: "automation",
            targetId: "project-schedules",
            projectId,
        },
        {
            id: `${idPrefix}proj-scripts`,
            title: "Project Scripts",
            sectionLabel: `${prefix}Scripts & Schedules`,
            keywords: `scripts commands terminal run test build${nameKeyword}`,
            scope: "project",
            projectSection: "automation",
            targetId: "project-scripts",
            projectId,
        },
        {
            id: `${idPrefix}proj-danger`,
            title: "Delete Project (Danger Zone)",
            sectionLabel: `${prefix}Danger Zone`,
            keywords: `danger delete remove project destructive${nameKeyword}`,
            scope: "project",
            projectSection: "danger",
            targetId: "project-danger-zone",
            projectId,
        },
    ];
}

export interface SettingsLeftRailProps {
    open: boolean;
    navGroups: readonly SettingsNavGroupDef[];
    activeItemId: string;
    searchEntries: readonly SettingsSearchEntry[];
    backAction?: { label: string; onClick: () => void };
    onSelectNavItem: (id: string) => void;
    onSelectSearchEntry: (entry: SettingsSearchEntry) => void;
}

export function SettingsLeftRail({
    open,
    navGroups,
    activeItemId,
    searchEntries,
    backAction,
    onSelectNavItem,
    onSelectSearchEntry,
}: SettingsLeftRailProps) {
    const [query, setQuery] = useState("");
    const [activeResultIdx, setActiveResultIdx] = useState(0);
    const [compactSearchOpen, setCompactSearchOpen] = useState(false);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const resultRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map());
    const pointerHoveredResultRef = useRef<number | null>(null);
    const focusRafRef = useRef<number | null>(null);

    const scheduleSearchFocus = useCallback((selectAll: boolean): void => {
        if (focusRafRef.current !== null) {
            window.cancelAnimationFrame(focusRafRef.current);
        }
        focusRafRef.current = window.requestAnimationFrame(() => {
            focusRafRef.current = null;
            searchInputRef.current?.focus();
            if (selectAll) {
                searchInputRef.current?.select();
            }
        });
    }, []);

    useEffect(
        () => () => {
            if (focusRafRef.current !== null) {
                window.cancelAnimationFrame(focusRafRef.current);
                focusRafRef.current = null;
            }
        },
        [],
    );

    const isSearching = query.trim().length > 0;

    const searchResults = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (needle.length === 0) {
            return [];
        }
        const tokens = needle.split(/\s+/u).filter((t) => t.length > 0);
        return searchEntries.filter((entry) => {
            const haystack = `${entry.title} ${entry.sectionLabel} ${entry.keywords}`.toLowerCase();
            return tokens.every((tok) => haystack.includes(tok));
        });
    }, [query, searchEntries]);

    useEffect(() => {
        if (!open) {
            setQuery("");
            setCompactSearchOpen(false);
            setActiveResultIdx(0);
        }
    }, [open]);

    useEffect(() => {
        if (activeResultIdx >= searchResults.length) {
            setActiveResultIdx(Math.max(0, searchResults.length - 1));
        }
    }, [activeResultIdx, searchResults.length]);

    useLayoutEffect(() => {
        if (!open || !isSearching) {
            return;
        }
        const hovered = pointerHoveredResultRef.current;
        pointerHoveredResultRef.current = null;
        if (hovered === activeResultIdx) {
            return;
        }
        const el = resultRefs.current.get(activeResultIdx);
        if (el !== null && el !== undefined && typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "nearest" });
        }
    }, [open, isSearching, activeResultIdx]);

    // Global `/` and `Cmd/Ctrl+F` shortcuts focus settings search while modal is open
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleGlobalKeyDown = (event: globalThis.KeyboardEvent): void => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
                return;
            }
            const isFind =
                (event.metaKey || event.ctrlKey) &&
                !event.altKey &&
                !event.shiftKey &&
                event.key.toLowerCase() === "f";
            const isSlash = event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;

            if (!isFind && !isSlash) {
                return;
            }
            const target = event.target;
            if (
                isSlash &&
                target instanceof HTMLElement &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.isContentEditable)
            ) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            setCompactSearchOpen(true);
            scheduleSearchFocus(true);
        };
        window.addEventListener("keydown", handleGlobalKeyDown, true);
        return () => window.removeEventListener("keydown", handleGlobalKeyDown, true);
    }, [open, scheduleSearchFocus]);

    const clearSearch = (): void => {
        setQuery("");
        setActiveResultIdx(0);
    };

    const handleChooseResult = (entry: SettingsSearchEntry): void => {
        clearSearch();
        setCompactSearchOpen(false);
        onSelectSearchEntry(entry);
    };

    const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            if (query.length > 0) {
                event.preventDefault();
                event.stopPropagation();
                clearSearch();
                return;
            }
            if (compactSearchOpen) {
                event.preventDefault();
                event.stopPropagation();
                setCompactSearchOpen(false);
            }
            return;
        }
        if (searchResults.length === 0) {
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            setActiveResultIdx((prev) => (prev + 1) % searchResults.length);
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveResultIdx((prev) => (prev - 1 + searchResults.length) % searchResults.length);
        } else if (event.key === "Enter") {
            event.preventDefault();
            const chosen = searchResults[activeResultIdx];
            if (chosen !== undefined) {
                handleChooseResult(chosen);
            }
        }
    };

    return (
        <nav
            className={`settings-nav${compactSearchOpen ? " settings-nav--compact-open" : ""}`}
            aria-label="Settings navigation"
            onKeyDown={(event) => {
                if (
                    event.key === "Escape" &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229 &&
                    isSearching
                ) {
                    event.preventDefault();
                    event.stopPropagation();
                    clearSearch();
                    searchInputRef.current?.focus();
                }
            }}
        >
            <button
                type="button"
                className="settings-nav-compact-search-btn"
                aria-label="Search settings"
                title="Search settings (/)"
                onClick={() => {
                    setCompactSearchOpen(true);
                    scheduleSearchFocus(false);
                }}
            >
                <SearchIcon size={14} />
            </button>

            <div className="settings-nav-search-box">
                <SearchIcon size={13} className="settings-nav-search-icon-inline" />
                <input
                    ref={searchInputRef}
                    type="text"
                    className="settings-nav-search-field"
                    aria-label="Search settings"
                    placeholder="Search settings..."
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setActiveResultIdx(0);
                    }}
                    onKeyDown={handleSearchKeyDown}
                />
                {isSearching ? (
                    <button
                        type="button"
                        className="settings-search-clear-btn"
                        aria-label="Clear search"
                        onClick={() => {
                            clearSearch();
                            searchInputRef.current?.focus();
                        }}
                    >
                        <XIcon size={12} />
                    </button>
                ) : (
                    <kbd className="settings-search-kbd" aria-hidden="true">
                        /
                    </kbd>
                )}
            </div>

            {isSearching ? (
                searchResults.length === 0 ? (
                    <p role="status" className="settings-search-empty">
                        No settings found
                    </p>
                ) : (
                    <div
                        className="settings-search-results"
                        role="listbox"
                        aria-label="Settings search results"
                    >
                        {searchResults.map((entry, idx) => (
                            <button
                                key={entry.id}
                                ref={(el) => {
                                    resultRefs.current.set(idx, el);
                                }}
                                type="button"
                                role="option"
                                aria-selected={idx === activeResultIdx}
                                className={`settings-search-result${idx === activeResultIdx ? " settings-search-result--active" : ""}`}
                                onMouseEnter={() => {
                                    pointerHoveredResultRef.current = idx;
                                    setActiveResultIdx(idx);
                                }}
                                onClick={() => handleChooseResult(entry)}
                            >
                                <span className="settings-search-result-title">{entry.title}</span>
                                <span className="settings-search-result-meta">
                                    {entry.sectionLabel}
                                </span>
                            </button>
                        ))}
                    </div>
                )
            ) : (
                <div className="settings-nav-groups" role="tablist" aria-orientation="vertical">
                    {backAction !== undefined ? (
                        <button
                            type="button"
                            className="settings-nav-back-btn"
                            title={backAction.label}
                            onClick={() => {
                                setCompactSearchOpen(false);
                                backAction.onClick();
                            }}
                        >
                            <GlobeIcon size={14} />
                            <span className="settings-nav-item-label">{backAction.label}</span>
                        </button>
                    ) : null}
                    {navGroups.map((group) => (
                        <div key={group.label} className="settings-nav-group">
                            <h3 className="settings-nav-group-label">{group.label}</h3>
                            {group.items.map((item) => {
                                const isActive = activeItemId === item.id;
                                return (
                                    <button
                                        key={item.id}
                                        type="button"
                                        role="tab"
                                        aria-selected={isActive}
                                        title={item.label}
                                        className={`settings-nav-item${isActive ? " settings-nav-item--active" : ""}${item.danger === true ? " settings-nav-item--danger" : ""}`}
                                        onClick={() => {
                                            setCompactSearchOpen(false);
                                            onSelectNavItem(item.id);
                                        }}
                                    >
                                        {item.icon}
                                        <span className="settings-nav-item-label">
                                            {item.label}
                                        </span>
                                        {item.count !== undefined ? (
                                            <span
                                                className="settings-nav-item-count"
                                                aria-hidden="true"
                                            >
                                                {item.count}
                                            </span>
                                        ) : null}
                                    </button>
                                );
                            })}
                        </div>
                    ))}
                </div>
            )}
        </nav>
    );
}

export interface SettingsScopeSentenceBarProps {
    scopeValue: string;
    scopeLabel: string;
    scopeOptions: readonly PopoverMenuOption[];
    instanceLabel: string;
    instanceReady?: boolean;
    onChangeScope?: (nextScope: string) => void;
    onClickInstance?: () => void;
    onClose: () => void;
}

export function SettingsScopeSentenceBar({
    scopeValue,
    scopeLabel,
    scopeOptions,
    instanceLabel,
    instanceReady,
    onChangeScope,
    onClickInstance,
    onClose,
}: SettingsScopeSentenceBarProps) {
    const canSwitchScope = onChangeScope !== undefined && scopeOptions.length > 1;
    const instancePillContent = (
        <>
            {instanceReady !== undefined ? (
                <span
                    className={`status-dot ${instanceReady ? "status-dot--completed" : "status-dot--failed"}`}
                />
            ) : (
                <GlobeIcon size={12} />
            )}
            <span className="settings-scope-pill-text mono" dir="ltr">
                {instanceLabel}
            </span>
        </>
    );

    return (
        <div className="settings-scope-bar">
            <div className="settings-scope-sentence">
                <span>Applying settings for</span>
                {canSwitchScope ? (
                    <PopoverMenu
                        ariaLabel="Settings project scope"
                        value={scopeValue}
                        options={scopeOptions}
                        size="sm"
                        className="settings-scope-picker"
                        searchPlaceholder="Filter projects..."
                        onChange={onChangeScope}
                    />
                ) : (
                    <span className="settings-scope-pill">
                        <FolderIcon size={12} />
                        <span className="settings-scope-pill-text">{scopeLabel}</span>
                    </span>
                )}
                <span>on</span>
                {onClickInstance !== undefined ? (
                    <button
                        type="button"
                        className="settings-scope-pill settings-scope-pill--interactive"
                        title={`View Environments (${instanceLabel})`}
                        onClick={onClickInstance}
                    >
                        {instancePillContent}
                    </button>
                ) : (
                    <span className="settings-scope-pill">{instancePillContent}</span>
                )}
            </div>
            <Button
                variant="ghost"
                size="icon"
                aria-label="Close settings"
                title="Close (Esc)"
                onClick={onClose}
            >
                <XIcon size={15} />
            </Button>
        </div>
    );
}

interface ProviderEditorProps {
    entry?: DriverStatusEntry;
    creating: boolean;
    canDelete: boolean;
    onSave: (config: DriverInstanceConfig) => Promise<void>;
    onDelete: (id: string) => Promise<void>;
    onProbe: (id: string) => Promise<void>;
    onRefreshModels?: (id: string) => Promise<void>;
    onRefreshUsage?: (id: string) => Promise<void>;
    onCancelCreate: () => void;
    onDirtyChange?: (dirty: boolean) => void;
}

function ProviderEditor({
    entry,
    creating,
    canDelete,
    onSave,
    onDelete,
    onProbe,
    onRefreshModels,
    onRefreshUsage,
    onCancelCreate,
    onDirtyChange,
}: ProviderEditorProps) {
    const [id, setId] = useState(entry?.config.id ?? "");
    const [name, setName] = useState(entry?.config.name ?? "");
    const [driver, setDriver] = useState<DriverKind>(entry?.config.driver ?? "native");
    const [enabled, setEnabled] = useState(entry?.config.enabled ?? true);
    const [model, setModel] = useState(entry?.config.model ?? "");
    const [customModels, setCustomModels] = useState<string[]>(() => [
        ...(entry?.config.models ?? []),
    ]);
    const [newCustomModel, setNewCustomModel] = useState("");
    const [accountTag, setAccountTag] = useState(entry?.config.accountTag ?? "");
    const [command, setCommand] = useState(entry?.config.command ?? "");
    const [argsText, setArgsText] = useState((entry?.config.args ?? []).join(", "));
    const [apiProtocol, setApiProtocol] = useState<ApiProtocol>(
        entry?.config.apiProtocol ?? "openai-responses",
    );
    const [apiBaseUrl, setApiBaseUrl] = useState(entry?.config.apiBaseUrl ?? "");
    const [envKeysText, setEnvKeysText] = useState((entry?.config.envKeys ?? []).join(", "));
    const [extraEnvRows, setExtraEnvRows] = useState<EnvKvRow[]>(() =>
        recordToEnvRows(entry?.config.extraEnv),
    );
    const [defaultApprovalProfile, setDefaultApprovalProfile] = useState<ApprovalProfile | "">(
        entry?.config.defaultApprovalProfile ?? "",
    );
    const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode>(
        entry?.config.defaultExecutionMode ?? "local-hybrid",
    );
    const [defaultReasoningEffort, setDefaultReasoningEffort] = useState<ReasoningEffort | "">(
        entry?.config.defaultReasoningEffort ?? "",
    );

    const [saving, setSaving] = useState(false);
    const [probing, setProbing] = useState(false);
    const [refreshingModels, setRefreshingModels] = useState(false);
    const [refreshingUsage, setRefreshingUsage] = useState(false);
    const [confirmRemove, setConfirmRemove] = useState(false);
    const [savedHint, setSavedHint] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const [nowMs, setNowMs] = useState(() => Date.now());

    // Live 1s countdown while quota cooldown is active
    const cooldownTargetMs = useMemo(() => {
        const nextAllowed = entry?.usageLimits?.nextAllowedAt
            ? Date.parse(entry.usageLimits.nextAllowedAt)
            : Number.NaN;
        const backoff = entry?.usageLimits?.backoffUntil
            ? Date.parse(entry.usageLimits.backoffUntil)
            : Number.NaN;
        const candidates = [nextAllowed, backoff].filter((val) => !Number.isNaN(val));
        return candidates.length > 0 ? Math.max(...candidates) : undefined;
    }, [entry?.usageLimits?.nextAllowedAt, entry?.usageLimits?.backoffUntil]);

    const cooldownRemainingSec =
        cooldownTargetMs !== undefined && cooldownTargetMs > nowMs
            ? Math.ceil((cooldownTargetMs - nowMs) / 1000)
            : 0;
    const isCoolingDown = cooldownRemainingSec > 0;

    useEffect(() => {
        if (!isCoolingDown) {
            return undefined;
        }
        const timer = window.setInterval(() => {
            setNowMs(Date.now());
        }, 1000);
        return () => window.clearInterval(timer);
    }, [isCoolingDown]);

    useEffect(() => {
        if (!creating && entry !== undefined) {
            setEnabled(entry.config.enabled);
        }
    }, [creating, entry?.config.enabled]);

    const isDirty = useMemo(() => {
        if (creating) {
            return (
                name.trim().length > 0 ||
                model.trim().length > 0 ||
                command.trim().length > 0 ||
                apiBaseUrl.trim().length > 0 ||
                customModels.length > 0 ||
                extraEnvRows.some((r) => r.key.trim().length > 0 || r.value.length > 0)
            );
        }
        if (entry === undefined) {
            return false;
        }
        const cfg = entry.config;
        const origArgs = (cfg.args ?? []).join(", ");
        const origEnvKeys = (cfg.envKeys ?? []).join(", ");
        const origCustomModels = (cfg.models ?? []).join("\0");
        const origExtraEnv = JSON.stringify(cfg.extraEnv ?? {});
        const curExtraEnv = JSON.stringify(serializeExtraEnv(extraEnvRows) ?? {});
        return (
            name !== cfg.name ||
            enabled !== cfg.enabled ||
            model !== (cfg.model ?? "") ||
            accountTag !== (cfg.accountTag ?? "") ||
            command !== (cfg.command ?? "") ||
            argsText !== origArgs ||
            apiProtocol !== (cfg.apiProtocol ?? "openai-responses") ||
            apiBaseUrl !== (cfg.apiBaseUrl ?? "") ||
            envKeysText !== origEnvKeys ||
            customModels.join("\0") !== origCustomModels ||
            curExtraEnv !== origExtraEnv ||
            defaultApprovalProfile !== (cfg.defaultApprovalProfile ?? "") ||
            defaultExecutionMode !== (cfg.defaultExecutionMode ?? "local-hybrid") ||
            defaultReasoningEffort !== (cfg.defaultReasoningEffort ?? "")
        );
    }, [
        creating,
        entry,
        name,
        enabled,
        model,
        accountTag,
        command,
        argsText,
        apiProtocol,
        apiBaseUrl,
        envKeysText,
        customModels,
        extraEnvRows,
        defaultApprovalProfile,
        defaultExecutionMode,
        defaultReasoningEffort,
    ]);

    useEffect(() => {
        onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);

    const resetFormToEntry = (): void => {
        if (entry === undefined) {
            return;
        }
        setName(entry.config.name);
        setEnabled(entry.config.enabled);
        setModel(entry.config.model ?? "");
        setCustomModels([...(entry.config.models ?? [])]);
        setAccountTag(entry.config.accountTag ?? "");
        setCommand(entry.config.command ?? "");
        setArgsText((entry.config.args ?? []).join(", "));
        setApiProtocol(entry.config.apiProtocol ?? "openai-responses");
        setApiBaseUrl(entry.config.apiBaseUrl ?? "");
        setEnvKeysText((entry.config.envKeys ?? []).join(", "));
        setExtraEnvRows(recordToEnvRows(entry.config.extraEnv));
        setDefaultApprovalProfile(entry.config.defaultApprovalProfile ?? "");
        setDefaultExecutionMode(entry.config.defaultExecutionMode ?? "local-hybrid");
        setDefaultReasoningEffort(entry.config.defaultReasoningEffort ?? "");
        setError(undefined);
        setSavedHint(undefined);
    };

    const driverKindOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "native", label: "Native", icon: <ProviderGlyph driver="native" size={13} /> },
            { value: "claude", label: "Claude", icon: <ProviderGlyph driver="claude" size={13} /> },
            { value: "codex", label: "Codex", icon: <ProviderGlyph driver="codex" size={13} /> },
            { value: "acp", label: "ACP", icon: <ProviderGlyph driver="acp" size={13} /> },
        ],
        [],
    );

    const dynamicModelPlaceholder = entry?.models?.[0]?.id ?? customModels[0] ?? "Enter model ID";

    const handleSubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        const trimmedName = name.trim();
        if (trimmedName.length === 0) {
            setError("Display name is required.");
            return;
        }
        const resolvedId =
            id.trim().length > 0
                ? id.trim()
                : `drv-${driver}-${trimmedName.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
        const parsedArgs = parseListInput(argsText);
        const parsedEnvKeys = parseListInput(envKeysText);
        const cleanedCustomModels = customModels
            .map((m) => m.trim())
            .filter((m, idx, arr) => m.length > 0 && arr.indexOf(m) === idx);
        const serializedEnv = serializeExtraEnv(extraEnvRows);

        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onSave({
                ...(entry?.config ?? {}),
                id: resolvedId,
                name: trimmedName,
                driver,
                enabled,
                model: model.trim().length > 0 ? model.trim() : undefined,
                models: cleanedCustomModels.length > 0 ? cleanedCustomModels : undefined,
                accountTag:
                    accountTag.trim().length > 0 ? accountTag.trim().slice(0, 2) : undefined,
                command: command.trim().length > 0 ? command.trim() : undefined,
                args: parsedArgs.length > 0 ? parsedArgs : undefined,
                apiProtocol: driver === "native" ? apiProtocol : undefined,
                apiBaseUrl:
                    driver === "native" && apiBaseUrl.trim().length > 0
                        ? apiBaseUrl.trim()
                        : undefined,
                envKeys: parsedEnvKeys.length > 0 ? parsedEnvKeys : undefined,
                extraEnv: serializedEnv,
                defaultApprovalProfile:
                    defaultApprovalProfile !== "" ? defaultApprovalProfile : undefined,
                defaultExecutionMode,
                defaultReasoningEffort:
                    defaultReasoningEffort !== "" ? defaultReasoningEffort : undefined,
            });
            setSavedHint("Provider saved");
            if (creating) {
                onCancelCreate();
            }
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleProbe = async (): Promise<void> => {
        if (entry === undefined) return;
        setProbing(true);
        setError(undefined);
        try {
            await onProbe(entry.config.id);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setProbing(false);
        }
    };

    const handleRefreshModelsClick = async (): Promise<void> => {
        if (entry === undefined) return;
        setRefreshingModels(true);
        setError(undefined);
        try {
            if (onRefreshModels !== undefined) {
                await onRefreshModels(entry.config.id);
            } else {
                await onProbe(entry.config.id);
            }
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setRefreshingModels(false);
        }
    };

    const handleRefreshUsageClick = async (): Promise<void> => {
        if (entry === undefined || onRefreshUsage === undefined || cooldownRemainingSec > 0) {
            return;
        }
        setRefreshingUsage(true);
        setError(undefined);
        try {
            await onRefreshUsage(entry.config.id);
            setNowMs(Date.now());
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setRefreshingUsage(false);
        }
    };

    const handleAddCustomModel = (): void => {
        const trimmed = newCustomModel.trim();
        if (trimmed.length === 0) {
            return;
        }
        if (!customModels.includes(trimmed)) {
            setCustomModels((prev) => [...prev, trimmed]);
        }
        setNewCustomModel("");
    };

    const handleRemoveCustomModel = (modelId: string): void => {
        setCustomModels((prev) => prev.filter((item) => item !== modelId));
    };

    const handleAddEnvRow = (presetKey?: string): void => {
        if (presetKey !== undefined && extraEnvRows.some((row) => row.key.trim() === presetKey)) {
            return;
        }
        setExtraEnvRows((prev) => [
            ...prev,
            {
                id: `env-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                key: presetKey ?? "",
                value: "",
            },
        ]);
    };

    const handleDeleteConfirmed = async (): Promise<void> => {
        if (entry === undefined) return;
        setSaving(true);
        setError(undefined);
        try {
            await onDelete(entry.config.id);
            setConfirmRemove(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const usageLimits = entry?.usageLimits;
    const usageCheckedLabel = formatCheckedAgo(usageLimits?.checkedAt, nowMs);

    return (
        <div className="provider-detail">
            <div className="provider-detail-header">
                <div className="provider-detail-title-wrap">
                    <ProviderGlyph
                        driver={driver}
                        hint={`${name} ${command}`}
                        accountTag={accountTag}
                        size={18}
                    />
                    <div>
                        <h3 className="settings-section-title">
                            {creating ? "Add Agent Provider" : (entry?.config.name ?? "Provider")}
                        </h3>
                        {!creating && entry !== undefined ? (
                            <div className="settings-section-sub" dir="ltr">
                                {formatDriverLabel(entry.config.driver)}
                                {entry.version !== undefined ? ` v${entry.version}` : ""}
                                {entry.accountLabel !== undefined ? ` · ${entry.accountLabel}` : ""}
                                {entry.detail !== undefined ? ` · ${entry.detail}` : ""}
                            </div>
                        ) : null}
                    </div>
                </div>
                {!creating && entry !== undefined ? (
                    <div className="provider-detail-header-right">
                        {isDirty ? (
                            <Badge variant="amber" size="xs">
                                Unsaved changes
                            </Badge>
                        ) : savedHint !== undefined ? (
                            <Badge variant="emerald" size="xs">
                                {savedHint}
                            </Badge>
                        ) : null}
                        <Button
                            variant="secondary"
                            size="xs"
                            disabled={probing}
                            onClick={() => void handleProbe()}
                        >
                            <RefreshIcon
                                size={12}
                                className={probing ? "settings-spin" : undefined}
                            />
                            <span>{probing ? "Probing..." : "Refresh Probe"}</span>
                        </Button>
                        <Badge variant={entry.available ? "emerald" : "rose"} size="xs">
                            {entry.available ? "Available" : "Unavailable"}
                        </Badge>
                    </div>
                ) : null}
            </div>

            {error !== undefined ? (
                <div className="form-error" role="alert">
                    {error}
                </div>
            ) : null}

            <form className="settings-form" onSubmit={(e) => void handleSubmit(e)}>
                <div id="provider-identity" className="settings-card">
                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="provider-name">
                                Display Name
                            </label>
                            <Input
                                id="provider-name"
                                size="sm"
                                placeholder="Claude Code CLI"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                required
                            />
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="provider-kind">
                                Driver Kind
                            </label>
                            <PopoverMenu
                                id="provider-kind"
                                ariaLabel="Driver Kind"
                                value={driver}
                                options={driverKindOptions}
                                disabled={!creating}
                                onChange={(val) => setDriver(val as DriverKind)}
                            />
                        </div>
                    </div>

                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="provider-tag">
                                Account Tag (2 chars)
                            </label>
                            <Input
                                id="provider-tag"
                                size="sm"
                                dir="ltr"
                                maxLength={2}
                                placeholder="AN"
                                value={accountTag}
                                onChange={(e) => setAccountTag(e.target.value)}
                            />
                        </div>
                        {creating ? (
                            <div className="form-field">
                                <label className="form-label" htmlFor="provider-id">
                                    Instance ID (optional)
                                </label>
                                <Input
                                    id="provider-id"
                                    size="sm"
                                    dir="ltr"
                                    placeholder="drv-custom-1"
                                    value={id}
                                    onChange={(e) => setId(e.target.value)}
                                />
                            </div>
                        ) : (
                            <div className="form-field">
                                <span className="form-label">Instance ID</span>
                                <span className="settings-muted mono" dir="ltr">
                                    {entry?.config.id}
                                </span>
                            </div>
                        )}
                    </div>

                    <Switch
                        checked={enabled}
                        onChange={setEnabled}
                        label="Enable this provider for sessions"
                    />
                </div>

                <div id="provider-transport" className="settings-card">
                    <h4 className="settings-subhead">
                        {driver === "native"
                            ? "API Protocol & Endpoint"
                            : "CLI Command & Arguments"}
                    </h4>
                    {driver === "native" ? (
                        <div className="form-row">
                            <div className="form-field">
                                <label className="form-label" htmlFor="provider-api-protocol">
                                    API Protocol
                                </label>
                                <PopoverMenu
                                    id="provider-api-protocol"
                                    ariaLabel="API Protocol"
                                    value={apiProtocol}
                                    options={API_PROTOCOL_OPTIONS}
                                    onChange={(val) => setApiProtocol(val as ApiProtocol)}
                                />
                            </div>
                            <div className="form-field">
                                <label className="form-label" htmlFor="provider-endpoint">
                                    API Base URL (optional)
                                </label>
                                <Input
                                    id="provider-endpoint"
                                    size="sm"
                                    dir="ltr"
                                    placeholder="https://api.openai.com/v1"
                                    value={apiBaseUrl}
                                    onChange={(e) => setApiBaseUrl(e.target.value)}
                                />
                            </div>
                        </div>
                    ) : (
                        <div className="form-row">
                            <div className="form-field">
                                <label className="form-label" htmlFor="provider-command">
                                    CLI Command (optional)
                                </label>
                                <Input
                                    id="provider-command"
                                    size="sm"
                                    dir="ltr"
                                    placeholder={
                                        driver === "claude"
                                            ? "claude"
                                            : driver === "codex"
                                              ? "codex"
                                              : "agy"
                                    }
                                    value={command}
                                    onChange={(e) => setCommand(e.target.value)}
                                />
                            </div>
                            <div className="form-field">
                                <label className="form-label" htmlFor="provider-args">
                                    CLI Args (comma or newline separated)
                                </label>
                                <Input
                                    id="provider-args"
                                    size="sm"
                                    dir="ltr"
                                    placeholder="--flag, value"
                                    value={argsText}
                                    onChange={(e) => setArgsText(e.target.value)}
                                />
                            </div>
                        </div>
                    )}
                </div>

                <div id="provider-defaults" className="settings-card">
                    <h4 className="settings-subhead">Session Defaults</h4>
                    <div className="form-row">
                        <div id="provider-default-model" className="form-field">
                            <label className="form-label" htmlFor="provider-model">
                                Default Model
                            </label>
                            <Input
                                id="provider-model"
                                size="sm"
                                dir="ltr"
                                placeholder={dynamicModelPlaceholder}
                                value={model}
                                onChange={(e) => setModel(e.target.value)}
                            />
                        </div>
                        <div id="provider-execution-mode" className="form-field">
                            <label className="form-label" htmlFor="provider-exec-mode">
                                Default Execution Mode
                            </label>
                            <PopoverMenu
                                id="provider-exec-mode"
                                ariaLabel="Default Execution Mode"
                                value={defaultExecutionMode}
                                options={PROVIDER_EXEC_MODE_OPTIONS}
                                onChange={(val) => setDefaultExecutionMode(val as ExecutionMode)}
                            />
                        </div>
                    </div>

                    <div className="form-row">
                        <div id="provider-approval-profile" className="form-field">
                            <label className="form-label" htmlFor="provider-approval">
                                Default Approval Profile
                            </label>
                            <PopoverMenu
                                id="provider-approval"
                                ariaLabel="Default Approval Profile"
                                value={defaultApprovalProfile}
                                options={PROVIDER_APPROVAL_OPTIONS}
                                onChange={(val) =>
                                    setDefaultApprovalProfile(val as ApprovalProfile | "")
                                }
                            />
                        </div>
                        <div id="provider-reasoning-effort" className="form-field">
                            <label className="form-label" htmlFor="provider-reasoning">
                                Default Reasoning Effort
                            </label>
                            <PopoverMenu
                                id="provider-reasoning"
                                ariaLabel="Default Reasoning Effort"
                                value={defaultReasoningEffort}
                                options={PROVIDER_REASONING_OPTIONS}
                                onChange={(val) =>
                                    setDefaultReasoningEffort(val as ReasoningEffort | "")
                                }
                            />
                        </div>
                    </div>
                </div>

                <div id="provider-extra-env" className="settings-card env-kv-section">
                    <h4 className="settings-subhead">Auth Env Keys &amp; Custom Environment</h4>
                    <div className="form-field">
                        <label className="form-label" htmlFor="provider-env-keys">
                            Auth Env Keys (comma separated)
                        </label>
                        <Input
                            id="provider-env-keys"
                            size="sm"
                            dir="ltr"
                            placeholder="OPENAI_API_KEY, ANTHROPIC_API_KEY"
                            value={envKeysText}
                            onChange={(e) => setEnvKeysText(e.target.value)}
                        />
                    </div>

                    <div className="env-kv-presets">
                        <span className="settings-muted">extraEnv presets:</span>
                        {EXTRA_ENV_PRESETS.map((preset) => (
                            <button
                                key={preset.key}
                                type="button"
                                className="starter-rule-chip mono"
                                title={`Add ${preset.key} (e.g. ${preset.hint})`}
                                onClick={() => handleAddEnvRow(preset.key)}
                            >
                                <PlusIcon size={10} />
                                <span>{preset.key}</span>
                            </button>
                        ))}
                        <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            onClick={() => handleAddEnvRow()}
                        >
                            <PlusIcon size={11} />
                            <span>Add Variable</span>
                        </Button>
                    </div>

                    {extraEnvRows.length > 0 ? (
                        <div className="settings-list">
                            {extraEnvRows.map((row) => (
                                <div key={row.id} className="env-kv-row">
                                    <Input
                                        size="sm"
                                        dir="ltr"
                                        aria-label="Environment variable name"
                                        placeholder="ENV_KEY"
                                        value={row.key}
                                        onChange={(e) =>
                                            setExtraEnvRows((prev) =>
                                                prev.map((item) =>
                                                    item.id === row.id
                                                        ? { ...item, key: e.target.value }
                                                        : item,
                                                ),
                                            )
                                        }
                                    />
                                    <Input
                                        size="sm"
                                        dir="ltr"
                                        aria-label={`Value for ${row.key || "environment variable"}`}
                                        placeholder={
                                            EXTRA_ENV_PRESETS.find((p) => p.key === row.key)
                                                ?.hint ?? "value"
                                        }
                                        value={row.value}
                                        onChange={(e) =>
                                            setExtraEnvRows((prev) =>
                                                prev.map((item) =>
                                                    item.id === row.id
                                                        ? { ...item, value: e.target.value }
                                                        : item,
                                                ),
                                            )
                                        }
                                    />
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        type="button"
                                        aria-label={`Remove ${row.key || "environment variable"}`}
                                        onClick={() =>
                                            setExtraEnvRows((prev) =>
                                                prev.filter((item) => item.id !== row.id),
                                            )
                                        }
                                    >
                                        <TrashIcon size={12} />
                                    </Button>
                                </div>
                            ))}
                        </div>
                    ) : null}
                </div>

                <div id="provider-models" className="settings-card">
                    <div className="settings-card-row">
                        <div>
                            <h4 className="settings-subhead">
                                Models &amp; Custom Models
                                {entry?.models !== undefined
                                    ? ` (${entry.models.length} discovered)`
                                    : ""}
                            </h4>
                            <div className="settings-muted">
                                Click any model to set it as this provider&apos;s Default Model.
                            </div>
                        </div>
                        {!creating && entry !== undefined ? (
                            <Button
                                variant="secondary"
                                size="xs"
                                type="button"
                                disabled={refreshingModels}
                                onClick={() => void handleRefreshModelsClick()}
                            >
                                <RefreshIcon
                                    size={11}
                                    className={refreshingModels ? "settings-spin" : undefined}
                                />
                                <span>{refreshingModels ? "Refreshing..." : "Refresh Models"}</span>
                            </Button>
                        ) : null}
                    </div>

                    {!creating && entry?.models !== undefined && entry.models.length > 0 ? (
                        <div className="provider-models-grid">
                            {entry.models.map((m) => {
                                const isDefaultSelected = model === m.id;
                                return (
                                    <button
                                        key={m.id}
                                        type="button"
                                        className={`provider-model-card${isDefaultSelected ? " provider-model-card--selected" : ""}`}
                                        onClick={() => setModel(m.id)}
                                    >
                                        <div className="provider-model-card-head">
                                            <span className="provider-model-card-name">
                                                {m.label ?? m.id}
                                            </span>
                                            {isDefaultSelected ? <CheckIcon size={12} /> : null}
                                        </div>
                                        {m.label !== undefined && m.label !== m.id ? (
                                            <span className="provider-model-card-id mono" dir="ltr">
                                                {m.id}
                                            </span>
                                        ) : null}
                                        <div className="provider-model-card-meta">
                                            {m.contextWindow !== undefined ? (
                                                <Badge variant="neutral" size="xs" mono>
                                                    {formatCompactNumber(m.contextWindow)}
                                                </Badge>
                                            ) : null}
                                            {m.reasoningLevels !== undefined &&
                                            m.reasoningLevels.length > 0 ? (
                                                <Badge variant="violet" size="xs">
                                                    {m.reasoningLevels.length} reasoning
                                                </Badge>
                                            ) : null}
                                            {m.supportsVision === true ? (
                                                <Badge variant="blue" size="xs">
                                                    Vision
                                                </Badge>
                                            ) : null}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    ) : null}

                    <div className="form-field">
                        <label className="form-label" htmlFor="provider-custom-model-input">
                            Custom Model IDs
                        </label>
                        <div className="custom-models-add-row">
                            <Input
                                id="provider-custom-model-input"
                                size="sm"
                                dir="ltr"
                                placeholder="Add custom model ID..."
                                value={newCustomModel}
                                onChange={(e) => setNewCustomModel(e.target.value)}
                                onKeyDown={(e) => {
                                    if (
                                        e.key === "Enter" &&
                                        !e.nativeEvent.isComposing &&
                                        e.keyCode !== 229
                                    ) {
                                        e.preventDefault();
                                        handleAddCustomModel();
                                    }
                                }}
                            />
                            <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                disabled={newCustomModel.trim().length === 0}
                                onClick={handleAddCustomModel}
                            >
                                <PlusIcon size={12} />
                                <span>Add</span>
                            </Button>
                        </div>
                    </div>

                    {customModels.length > 0 ? (
                        <div className="custom-model-chips">
                            {customModels.map((modelId) => {
                                const active = model === modelId;
                                return (
                                    <span
                                        key={modelId}
                                        className={`custom-model-chip mono${active ? " custom-model-chip--active" : ""}`}
                                    >
                                        <button
                                            type="button"
                                            className="custom-model-chip-select"
                                            title="Set as Default Model"
                                            onClick={() => setModel(modelId)}
                                        >
                                            {modelId}
                                        </button>
                                        <button
                                            type="button"
                                            className="custom-model-chip-remove"
                                            aria-label={`Remove custom model ${modelId}`}
                                            onClick={() => handleRemoveCustomModel(modelId)}
                                        >
                                            <XIcon size={10} />
                                        </button>
                                    </span>
                                );
                            })}
                        </div>
                    ) : null}
                </div>

                <div className="settings-form-actions">
                    {creating ? (
                        <Button variant="ghost" size="sm" type="button" onClick={onCancelCreate}>
                            Cancel
                        </Button>
                    ) : canDelete && entry !== undefined ? (
                        confirmRemove ? (
                            <div className="danger-confirm-row">
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => setConfirmRemove(false)}
                                >
                                    Cancel
                                </Button>
                                <Button
                                    variant="danger"
                                    size="xs"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => void handleDeleteConfirmed()}
                                >
                                    <TrashIcon size={12} />
                                    <span>Confirm Remove</span>
                                </Button>
                            </div>
                        ) : (
                            <Button
                                variant="danger"
                                size="sm"
                                type="button"
                                disabled={saving}
                                onClick={() => setConfirmRemove(true)}
                            >
                                <TrashIcon size={12} />
                                <span>Remove</span>
                            </Button>
                        )
                    ) : (
                        <span />
                    )}

                    <div className="settings-card-actions">
                        {!creating && isDirty ? (
                            <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={resetFormToEntry}
                            >
                                Reset
                            </Button>
                        ) : null}
                        <Button variant="primary" size="sm" type="submit" disabled={saving}>
                            {saving ? "Saving..." : creating ? "Add Provider" : "Save Changes"}
                        </Button>
                    </div>
                </div>
            </form>

            {!creating && entry !== undefined ? (
                <div id="provider-quota-usage" className="settings-card">
                    <div className="settings-card-row">
                        <div className="settings-card-left">
                            <h4 className="settings-subhead">Quota &amp; Usage Limits</h4>
                            {usageLimits !== undefined ? (
                                <Badge variant="neutral" size="xs">
                                    {usageLimits.source === "passive_stream" ? "Passive" : "Manual"}
                                </Badge>
                            ) : null}
                            {usageCheckedLabel !== undefined ? (
                                <span className="settings-muted tabular-nums">
                                    {usageCheckedLabel}
                                </span>
                            ) : null}
                        </div>
                        <Button
                            variant="secondary"
                            size="xs"
                            type="button"
                            disabled={
                                onRefreshUsage === undefined ||
                                refreshingUsage ||
                                cooldownRemainingSec > 0
                            }
                            onClick={() => void handleRefreshUsageClick()}
                        >
                            <RefreshIcon
                                size={11}
                                className={refreshingUsage ? "settings-spin" : undefined}
                            />
                            <span>
                                {refreshingUsage
                                    ? "Checking..."
                                    : cooldownRemainingSec > 0
                                      ? `Cooldown ${formatCountdownSeconds(cooldownRemainingSec)}`
                                      : "Refresh Quota"}
                            </span>
                        </Button>
                    </div>

                    {usageLimits?.unsupported === true ? (
                        <div className="settings-muted">
                            {usageLimits.message ?? "Unsupported on custom endpoint"}
                        </div>
                    ) : usageLimits !== undefined && usageLimits.windows.length > 0 ? (
                        <div className="quota-windows-list">
                            {usageLimits.windows.map((win) => {
                                const clampedUsed = Math.max(0, Math.min(100, win.usedPercent));
                                const clampedRem = Math.max(0, Math.min(100, win.remainingPercent));
                                return (
                                    <div key={win.id} className="quota-window-item">
                                        <div className="quota-window-header">
                                            <span className="quota-window-label">
                                                <span>{win.label}</span>
                                                <Badge variant="neutral" size="xs">
                                                    {win.kind}
                                                </Badge>
                                            </span>
                                            <span className="quota-window-stats">
                                                <span>{Math.round(clampedRem)}% remaining</span>
                                                <span>({Math.round(clampedUsed)}% used)</span>
                                                {win.resetsAt !== undefined ? (
                                                    <span>
                                                        · Resets {formatTimeShort(win.resetsAt)}
                                                    </span>
                                                ) : null}
                                            </span>
                                        </div>
                                        <div className="quota-bar-track">
                                            <div
                                                className={`quota-bar-fill quota-bar-fill--${quotaFillTone(win)}`}
                                                style={{ width: `${clampedUsed}%` }}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ) : usageLimits?.message !== undefined ? (
                        <div className="settings-muted">{usageLimits.message}</div>
                    ) : entry.quotaSummary !== undefined ? (
                        <div className="settings-muted">{entry.quotaSummary}</div>
                    ) : (
                        <div className="settings-muted">
                            No cached quota snapshot yet. Use Refresh Quota to check manually.
                        </div>
                    )}
                </div>
            ) : null}

            {!creating && entry !== undefined ? (
                <div id="provider-capabilities" className="provider-caps-section">
                    <h4 className="settings-subhead">Capabilities</h4>
                    <div className="cap-grid">
                        {CAPABILITY_ITEMS.map((cap) => {
                            const supported = entry.capabilities[cap.key];
                            return (
                                <span
                                    key={cap.key}
                                    className={`cap-pill${supported ? " cap-pill--yes" : " cap-pill--no"}`}
                                >
                                    <span>{supported ? "✓" : "–"}</span>
                                    <span>{cap.label}</span>
                                </span>
                            );
                        })}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

export function SettingsModal({
    open,
    initialTab,
    initialProjectId,
    initialProjectSection = "general",
    theme,
    connectionState,
    connectionError,
    eventLogId,
    shellSeq,
    controlConnected,
    projects,
    drivers,
    instances,
    channels,
    memories,
    schedules,
    activeThread,
    onClose,
    onChangeTheme,
    onUpsertDriver,
    onDeleteDriver,
    onProbeDrivers,
    onRefreshDriverModels,
    onRefreshDriverUsage,
    onUpdateProject,
    onDeleteProject,
    onUpsertMemory,
    onDeleteMemory,
    onUpsertSchedule,
    onDeleteSchedule,
    onTriggerSchedule,
    onRunScript,
    onProbeConnection,
    onResync,
}: SettingsModalProps) {
    const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
    const [scopedProjectId, setScopedProjectId] = useState<string | undefined>(initialProjectId);
    const [activeProjectSection, setActiveProjectSection] =
        useState<ProjectSettingsSectionId>(initialProjectSection);

    // Providers master-detail state
    const [selectedDriverId, setSelectedDriverId] = useState<string | undefined>(
        drivers[0]?.config.id,
    );
    const [creatingProvider, setCreatingProvider] = useState(false);
    const [probingAll, setProbingAll] = useState(false);
    const [providerDirty, setProviderDirty] = useState(false);
    const [providerListError, setProviderListError] = useState<string | undefined>(undefined);
    const [pendingProviderSwitch, setPendingProviderSwitch] = useState<
        | { kind: "select"; id: string }
        | { kind: "create" }
        | { kind: "tab"; tab: SettingsTabId }
        | { kind: "scope"; scope: string }
        | { kind: "search"; entry: SettingsSearchEntry }
        | undefined
    >(undefined);
    const [nowMs, setNowMs] = useState(() => Date.now());

    // Memory state
    const [memoryScopeFilter, setMemoryScopeFilter] = useState<"all" | MemoryScope>("all");
    const [memoryQuery, setMemoryQuery] = useState("");
    const [showAddMemory, setShowAddMemory] = useState(false);
    const [memScope, setMemScope] = useState<MemoryScope>("project");
    const [memProjectId, setMemProjectId] = useState<string>(
        activeThread?.projectId ?? projects[0]?.id ?? "",
    );
    const [memKey, setMemKey] = useState("");
    const [memTitle, setMemTitle] = useState("");
    const [memContent, setMemContent] = useState("");
    const [memTags, setMemTags] = useState("");
    const [memError, setMemError] = useState<string | undefined>(undefined);
    const [memSaving, setMemSaving] = useState(false);
    const [editingMemId, setEditingMemId] = useState<string | undefined>(undefined);
    const [editMemTitle, setEditMemTitle] = useState("");
    const [editMemContent, setEditMemContent] = useState("");
    const [editMemTags, setEditMemTags] = useState("");

    const wasOpenRef = useRef(false);
    const defaultMemProjectIdRef = useRef(activeThread?.projectId ?? projects[0]?.id ?? "");
    defaultMemProjectIdRef.current = activeThread?.projectId ?? projects[0]?.id ?? "";

    useEffect(() => {
        if (!open) {
            wasOpenRef.current = false;
            return;
        }
        const justOpened = !wasOpenRef.current;
        wasOpenRef.current = true;
        setActiveTab(initialTab);
        setScopedProjectId(initialProjectId);
        setActiveProjectSection(initialProjectSection);
        if (justOpened) {
            setCreatingProvider(false);
            setProviderDirty(false);
            setProviderListError(undefined);
            setPendingProviderSwitch(undefined);
            setEditingMemId(undefined);
            setMemProjectId(defaultMemProjectIdRef.current);
            setNowMs(Date.now());
        }
    }, [open, initialTab, initialProjectId, initialProjectSection]);

    useEffect(() => {
        if (
            memProjectId.length === 0 ||
            (projects.length > 0 && !projects.some((p) => p.id === memProjectId))
        ) {
            const fallbackId = activeThread?.projectId ?? projects[0]?.id ?? "";
            if (fallbackId !== memProjectId) {
                setMemProjectId(fallbackId);
            }
        }
    }, [activeThread?.projectId, projects, memProjectId]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, [open]);

    useEffect(() => {
        if (scopedProjectId !== undefined && !projects.some((p) => p.id === scopedProjectId)) {
            setScopedProjectId(undefined);
        }
    }, [projects, scopedProjectId]);

    useEffect(() => {
        if (
            selectedDriverId === undefined ||
            !drivers.some((d) => d.config.id === selectedDriverId)
        ) {
            setSelectedDriverId(drivers[0]?.config.id);
        }
    }, [drivers, selectedDriverId]);

    useEffect(() => {
        if (memScope === "thread" && activeThread === undefined) {
            setMemScope(projects.length > 0 ? "project" : "global");
        }
    }, [memScope, activeThread, projects.length]);

    const memScopeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "global", label: "Global", description: "Shared across all projects" },
            {
                value: "project",
                label: "Project",
                disabled: projects.length === 0,
                description:
                    projects.length === 0 ? "Add a project first" : "Scoped to selected project",
            },
            {
                value: "thread",
                label: "Thread",
                disabled: activeThread === undefined,
                description:
                    activeThread === undefined ? "Requires an active session" : activeThread.title,
            },
        ],
        [projects.length, activeThread],
    );
    const scopedProject =
        scopedProjectId !== undefined ? projects.find((p) => p.id === scopedProjectId) : undefined;
    const isProjectScoped = scopedProject !== undefined;

    const latestProviderCheckedAt = useMemo(() => {
        let latest: string | undefined;
        for (const entry of drivers) {
            if (
                entry.checkedAt !== undefined &&
                (latest === undefined || entry.checkedAt > latest)
            ) {
                latest = entry.checkedAt;
            }
        }
        return latest;
    }, [drivers]);

    const providerCheckedLabel = formatCheckedAgo(latestProviderCheckedAt, nowMs);

    const globalNavGroups = useMemo<SettingsNavGroupDef[]>(
        () => [
            {
                label: "Workspace",
                items: [
                    { id: "general", label: "General", icon: <SettingsIcon size={15} /> },
                    {
                        id: "providers",
                        label: "Providers",
                        icon: <CpuIcon size={15} />,
                        count: drivers.length > 0 ? drivers.length : undefined,
                    },
                    {
                        id: "memory",
                        label: "Memory",
                        icon: <BrainIcon size={15} />,
                        count: memories.length > 0 ? memories.length : undefined,
                    },
                    {
                        id: "automation",
                        label: "Automation",
                        icon: <BotIcon size={15} />,
                        count:
                            schedules.length + channels.length > 0
                                ? schedules.length + channels.length
                                : undefined,
                    },
                    {
                        id: "environments",
                        label: "Environments",
                        icon: <GlobeIcon size={15} />,
                        count: instances.length > 0 ? instances.length : undefined,
                    },
                ],
            },
            {
                label: "Projects",
                items: [
                    {
                        id: "projects",
                        label: "Projects",
                        icon: <FolderIcon size={15} />,
                        count: projects.length > 0 ? projects.length : undefined,
                    },
                ],
            },
        ],
        [
            drivers.length,
            memories.length,
            schedules.length,
            channels.length,
            instances.length,
            projects.length,
        ],
    );

    const projectNavGroups = useMemo<SettingsNavGroupDef[]>(() => {
        if (scopedProject === undefined) {
            return [];
        }
        const memCount = memories.filter((m) => m.projectId === scopedProject.id).length;
        const ruleCount = scopedProject.approvalRules?.length ?? 0;
        const autoCount =
            schedules.filter((s) => s.projectId === scopedProject.id).length +
            (scopedProject.scripts?.length ?? 0);
        return buildProjectNavGroups(memCount, ruleCount, autoCount);
    }, [scopedProject, memories, schedules]);

    const searchEntries = useMemo<SettingsSearchEntry[]>(() => {
        const globalEntries: SettingsSearchEntry[] = [
            {
                id: "global-appearance",
                title: "Theme & Appearance",
                sectionLabel: "General",
                keywords: "theme dark light appearance colors studio obsidian",
                scope: "global",
                globalTab: "general",
                targetId: "global-appearance",
            },
            {
                id: "global-shortcuts",
                title: "Keyboard Shortcuts",
                sectionLabel: "General",
                keywords: "keyboard shortcuts hotkeys command palette keybindings",
                scope: "global",
                globalTab: "general",
                targetId: "global-shortcuts",
            },
            {
                id: "provider-identity",
                title: "Provider Name, Kind & Account Tag",
                sectionLabel: "Providers",
                keywords: "provider driver native claude codex acp account tag enabled",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-identity",
            },
            {
                id: "provider-transport",
                title: "CLI Command, Args & API Protocol",
                sectionLabel: "Providers",
                keywords: "cli command args api protocol base url endpoint responses messages chat",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-transport",
            },
            {
                id: "provider-approval",
                title: "Provider Default Approval Profile",
                sectionLabel: "Providers",
                keywords: "approval profile plan supervised workspace-auto full-auto",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-approval-profile",
            },
            {
                id: "provider-reasoning",
                title: "Provider Default Reasoning Effort",
                sectionLabel: "Providers",
                keywords: "reasoning effort thinking none low medium high xhigh max",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-reasoning-effort",
            },
            {
                id: "provider-extra-env",
                title: "Auth Env Keys & Custom Environment (extraEnv)",
                sectionLabel: "Providers",
                keywords: "extraEnv envKeys environment CLAUDE_CONFIG_DIR CODEX_HOME AGY_ACCOUNT",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-extra-env",
            },
            {
                id: "provider-models",
                title: "Discovered & Custom Models",
                sectionLabel: "Providers",
                keywords: "models custom model refresh default vision contextWindow",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-models",
            },
            {
                id: "provider-quota",
                title: "Quota & Usage Limits",
                sectionLabel: "Providers",
                keywords: "quota usage limits remaining cooldown refresh passive manual",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-quota-usage",
            },
            {
                id: "provider-capabilities",
                title: "Driver Capabilities",
                sectionLabel: "Providers",
                keywords: "capabilities streaming thinking resume steer fork rollback mcp sandbox",
                scope: "global",
                globalTab: "providers",
                targetId: "provider-capabilities",
            },
            ...drivers.map((entry) => ({
                id: `drv-entry-${entry.config.id}`,
                title: entry.config.name,
                sectionLabel: `Providers · ${formatDriverLabel(entry.config.driver)}`,
                keywords: `${entry.config.id} ${entry.config.driver} ${entry.config.model ?? ""} ${entry.config.command ?? ""}`,
                scope: "global" as const,
                globalTab: "providers" as const,
                targetId: "provider-identity",
                driverId: entry.config.id,
            })),
            {
                id: "global-memory",
                title: "Saved Memories (Global / Project / Thread)",
                sectionLabel: "Memory",
                keywords: "memory sqlite notes context global project thread tags",
                scope: "global",
                globalTab: "memory",
                targetId: "global-memory-panel",
            },
            {
                id: "global-bot-channels",
                title: "Bot Channels (Telegram, Feishu, Discord)",
                sectionLabel: "Automation",
                keywords: "bots telegram feishu discord webhook channels adapters",
                scope: "global",
                globalTab: "automation",
                targetId: "global-bot-channels",
            },
            {
                id: "global-schedules",
                title: "Scheduled Runs (Cron)",
                sectionLabel: "Automation",
                keywords: "cron schedules recurring automation trigger run",
                scope: "global",
                globalTab: "automation",
                targetId: "global-schedules",
            },
            {
                id: "global-connection",
                title: "Connection Supervisor & /rpc Transport",
                sectionLabel: "Environments",
                keywords: "connection rpc supervisor probe resync reconnect",
                scope: "global",
                globalTab: "environments",
                targetId: "global-connection",
            },
            {
                id: "global-ipc",
                title: "Control Local IPC Bridge",
                sectionLabel: "Environments",
                keywords: "ipc control daemon local bridge",
                scope: "global",
                globalTab: "environments",
                targetId: "global-ipc",
            },
            {
                id: "global-instances",
                title: "DevShell Worker Instances",
                sectionLabel: "Environments",
                keywords: "instances worker hosts ready offline environments",
                scope: "global",
                globalTab: "environments",
                targetId: "global-instances",
            },
            ...projects.map((proj) => ({
                id: `proj-jump-${proj.id}`,
                title: proj.name,
                sectionLabel: `Projects · ${proj.target.instance}`,
                keywords: `project ${proj.name} ${proj.target.path} ${proj.target.instance}`,
                scope: "project" as const,
                projectSection: "general" as const,
                targetId: "project-identity",
                projectId: proj.id,
            })),
        ];

        const allProjectEntries: SettingsSearchEntry[] = [];
        if (scopedProject !== undefined) {
            allProjectEntries.push(
                ...buildProjectSettingsSearchEntries(scopedProject.name, scopedProject.id),
            );
        }
        for (const proj of projects) {
            if (proj.id === scopedProject?.id) {
                continue;
            }
            allProjectEntries.push(...buildProjectSettingsSearchEntries(proj.name, proj.id));
        }

        return isProjectScoped
            ? [
                  ...allProjectEntries.filter((e) => e.projectId === scopedProject.id),
                  ...globalEntries,
                  ...allProjectEntries.filter((e) => e.projectId !== scopedProject.id),
              ]
            : [...globalEntries, ...allProjectEntries];
    }, [drivers, projects, scopedProject, isProjectScoped]);

    const scopeOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: ALL_PROJECTS_SCOPE,
                label: "All Projects",
                description: "Global workspace settings",
                icon: <GlobeIcon size={13} />,
            },
            ...projects.map((proj) => {
                const tone = getMonogramTone(proj.name);
                return {
                    value: proj.id,
                    label: proj.name,
                    description: `${proj.target.instance}:${proj.target.path}`,
                    icon: (
                        <span className={`project-monogram project-monogram--${tone}`}>
                            {getProjectMonogram(proj.name)}
                        </span>
                    ),
                };
            }),
        ];
        return opts;
    }, [projects]);

    const activeInstanceInfo = useMemo(() => {
        if (scopedProject !== undefined) {
            const matched = instances.find((i) => i.name === scopedProject.target.instance);
            return {
                label: scopedProject.target.instance,
                ready: matched?.ready,
            };
        }
        if (instances.length === 1) {
            return { label: instances[0].name, ready: instances[0].ready };
        }
        if (instances.length > 1) {
            return {
                label: `${instances.length} instances`,
                ready: instances.some((i) => i.ready),
            };
        }
        return { label: "local", ready: connectionState === "connected" };
    }, [scopedProject, instances, connectionState]);

    const hasUnsavedProviderEdits = providerDirty && !isProjectScoped && activeTab === "providers";

    const applyScopeChange = (nextScope: string): void => {
        if (nextScope === ALL_PROJECTS_SCOPE) {
            setScopedProjectId(undefined);
            return;
        }
        setScopedProjectId(nextScope);
        setActiveProjectSection("general");
    };

    const handleChangeScope = (nextScope: string): void => {
        const currentScope = scopedProject?.id ?? ALL_PROJECTS_SCOPE;
        if (nextScope === currentScope) {
            return;
        }
        if (hasUnsavedProviderEdits) {
            setPendingProviderSwitch({ kind: "scope", scope: nextScope });
            return;
        }
        applyScopeChange(nextScope);
    };

    const applySearchEntry = (entry: SettingsSearchEntry): void => {
        if (entry.scope === "project") {
            const targetProjectId =
                entry.projectId ?? scopedProject?.id ?? activeThread?.projectId ?? projects[0]?.id;
            if (targetProjectId !== undefined) {
                setScopedProjectId(targetProjectId);
                setActiveProjectSection(entry.projectSection ?? "general");
            }
        } else {
            setScopedProjectId(undefined);
            if (entry.globalTab !== undefined) {
                setActiveTab(entry.globalTab);
            }
            if (entry.driverId !== undefined) {
                setCreatingProvider(false);
                setSelectedDriverId(entry.driverId);
                setPendingProviderSwitch(undefined);
            }
        }
        scrollAndHighlightSettingTarget(entry.targetId);
    };

    const handleSelectSearchEntry = (entry: SettingsSearchEntry): void => {
        const leavesCurrentProviderEditor =
            entry.scope === "project" ||
            entry.globalTab !== "providers" ||
            (entry.driverId !== undefined &&
                (creatingProvider || entry.driverId !== selectedDriver?.config.id));
        if (hasUnsavedProviderEdits && leavesCurrentProviderEditor) {
            setPendingProviderSwitch({ kind: "search", entry });
            return;
        }
        applySearchEntry(entry);
    };

    const handleSelectGlobalTab = (tab: SettingsTabId): void => {
        if (!isProjectScoped && tab === activeTab) {
            return;
        }
        if (hasUnsavedProviderEdits && tab !== "providers") {
            setPendingProviderSwitch({ kind: "tab", tab });
            return;
        }
        setScopedProjectId(undefined);
        setActiveTab(tab);
    };

    const filteredMemories = useMemo(() => {
        const needle = memoryQuery.trim().toLowerCase();
        return memories
            .filter((mem) => {
                if (memoryScopeFilter !== "all" && mem.scope !== memoryScopeFilter) {
                    return false;
                }
                if (needle.length === 0) {
                    return true;
                }
                const haystack = [
                    mem.key,
                    mem.title,
                    mem.content,
                    mem.tags.join(" "),
                    mem.sourceThreadPath ?? "",
                ]
                    .join(" ")
                    .toLowerCase();
                return haystack.includes(needle);
            })
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }, [memories, memoryScopeFilter, memoryQuery]);

    const selectedDriver = drivers.find((d) => d.config.id === selectedDriverId) ?? drivers[0];

    const projectSelectOptions = useMemo<PopoverMenuOption[]>(
        () =>
            projects.map((p) => ({
                value: p.id,
                label: p.name,
                description: p.target.instance,
            })),
        [projects],
    );

    const handleMemorySubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (
            memKey.trim().length === 0 ||
            memTitle.trim().length === 0 ||
            memContent.trim().length === 0
        ) {
            return;
        }
        if (memScope === "thread" && activeThread === undefined) {
            setMemError("Thread-scoped memories require an active session.");
            return;
        }
        setMemSaving(true);
        setMemError(undefined);
        try {
            const tags = memTags
                .split(",")
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            const targetProjectId =
                memScope === "global"
                    ? undefined
                    : memProjectId.length > 0
                      ? memProjectId
                      : activeThread?.projectId;
            await onUpsertMemory({
                scope: memScope,
                projectId: targetProjectId,
                threadId: memScope === "thread" ? activeThread?.id : undefined,
                key: memKey.trim(),
                title: memTitle.trim(),
                content: memContent.trim(),
                tags,
                sourceThreadPath: activeThread?.path,
            });
            setMemKey("");
            setMemTitle("");
            setMemContent("");
            setMemTags("");
            setShowAddMemory(false);
        } catch (err: unknown) {
            setMemError(err instanceof Error ? err.message : String(err));
        } finally {
            setMemSaving(false);
        }
    };

    const handleStartEditGlobalMemory = (mem: MemoryRecord): void => {
        setEditingMemId(mem.id);
        setEditMemTitle(mem.title);
        setEditMemContent(mem.content);
        setEditMemTags(mem.tags.join(", "));
        setMemError(undefined);
    };

    const handleSaveEditGlobalMemory = async (
        mem: MemoryRecord,
        event: FormEvent,
    ): Promise<void> => {
        event.preventDefault();
        if (editMemTitle.trim().length === 0 || editMemContent.trim().length === 0) {
            setMemError("Memory title and content are required.");
            return;
        }
        setMemSaving(true);
        setMemError(undefined);
        try {
            await onUpsertMemory({
                scope: mem.scope,
                projectId: mem.projectId,
                threadId: mem.threadId,
                key: mem.key,
                title: editMemTitle.trim(),
                content: editMemContent.trim(),
                tags: editMemTags
                    .split(",")
                    .map((part) => part.trim())
                    .filter((part) => part.length > 0),
                sourceThreadPath: mem.sourceThreadPath,
            });
            setEditingMemId(undefined);
        } catch (err: unknown) {
            setMemError(err instanceof Error ? err.message : String(err));
        } finally {
            setMemSaving(false);
        }
    };

    const handleToggleDriverEnabled = async (entry: DriverStatusEntry): Promise<void> => {
        setProviderListError(undefined);
        try {
            await onUpsertDriver({
                ...entry.config,
                enabled: !entry.config.enabled,
            });
        } catch (err: unknown) {
            setProviderListError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleProbeAllProviders = async (): Promise<void> => {
        setProbingAll(true);
        try {
            await onProbeDrivers();
            setNowMs(Date.now());
        } finally {
            setProbingAll(false);
        }
    };

    const requestSelectDriver = (nextId: string): void => {
        if (!creatingProvider && nextId === selectedDriver?.config.id) {
            return;
        }
        if (providerDirty) {
            setPendingProviderSwitch({ kind: "select", id: nextId });
            return;
        }
        setCreatingProvider(false);
        setSelectedDriverId(nextId);
        setPendingProviderSwitch(undefined);
    };

    const requestCreateDriver = (): void => {
        if (creatingProvider) {
            return;
        }
        if (providerDirty) {
            setPendingProviderSwitch({ kind: "create" });
            return;
        }
        setCreatingProvider(true);
        setPendingProviderSwitch(undefined);
    };

    const confirmPendingProviderSwitch = (): void => {
        const target = pendingProviderSwitch;
        setPendingProviderSwitch(undefined);
        setProviderDirty(false);
        if (target === undefined) {
            return;
        }
        if (target.kind === "create") {
            setCreatingProvider(true);
        } else if (target.kind === "select") {
            setCreatingProvider(false);
            setSelectedDriverId(target.id);
        } else if (target.kind === "tab") {
            setCreatingProvider(false);
            setScopedProjectId(undefined);
            setActiveTab(target.tab);
        } else if (target.kind === "scope") {
            setCreatingProvider(false);
            applyScopeChange(target.scope);
        } else if (target.kind === "search") {
            setCreatingProvider(false);
            applySearchEntry(target.entry);
        }
    };

    const handleProviderDirtyChange = useCallback((dirty: boolean): void => {
        setProviderDirty(dirty);
    }, []);

    return (
        <Dialog
            open={open}
            title="Settings"
            size="xl"
            bare
            className="settings-dialog"
            onClose={onClose}
        >
            {open ? (
                <div className="settings-layout" data-testid="settings-modal">
                    <SettingsLeftRail
                        open={open}
                        navGroups={isProjectScoped ? projectNavGroups : globalNavGroups}
                        activeItemId={isProjectScoped ? activeProjectSection : activeTab}
                        searchEntries={searchEntries}
                        backAction={
                            isProjectScoped
                                ? {
                                      label: "All Workspace Settings",
                                      onClick: () => handleChangeScope(ALL_PROJECTS_SCOPE),
                                  }
                                : undefined
                        }
                        onSelectNavItem={(id) => {
                            if (isProjectScoped) {
                                setActiveProjectSection(id as ProjectSettingsSectionId);
                            } else {
                                handleSelectGlobalTab(id as SettingsTabId);
                            }
                        }}
                        onSelectSearchEntry={handleSelectSearchEntry}
                    />

                    <div className="settings-content">
                        <SettingsScopeSentenceBar
                            scopeValue={scopedProject?.id ?? ALL_PROJECTS_SCOPE}
                            scopeLabel={scopedProject?.name ?? "All Projects"}
                            scopeOptions={scopeOptions}
                            instanceLabel={activeInstanceInfo.label}
                            instanceReady={activeInstanceInfo.ready}
                            onChangeScope={handleChangeScope}
                            onClickInstance={() => handleSelectGlobalTab("environments")}
                            onClose={onClose}
                        />

                        <div className="settings-content-body">
                            {isProjectScoped ? (
                                <ProjectSettingsEditor
                                    key={scopedProject.id}
                                    project={scopedProject}
                                    activeSection={activeProjectSection}
                                    drivers={drivers}
                                    instances={instances}
                                    memories={memories}
                                    schedules={schedules}
                                    onUpdateProject={onUpdateProject}
                                    onDeleteProject={onDeleteProject}
                                    onUpsertMemory={onUpsertMemory}
                                    onDeleteMemory={onDeleteMemory}
                                    onUpsertSchedule={onUpsertSchedule}
                                    onDeleteSchedule={onDeleteSchedule}
                                    onTriggerSchedule={onTriggerSchedule}
                                    onRunScript={(script) => {
                                        onClose();
                                        onRunScript(script);
                                    }}
                                    onDeleted={() => setScopedProjectId(undefined)}
                                />
                            ) : null}

                            {!isProjectScoped && activeTab === "general" ? (
                                <div className="settings-stack">
                                    <section id="global-appearance" className="settings-group">
                                        <h3 className="settings-section-title">Appearance</h3>
                                        <div className="theme-choice-grid">
                                            <button
                                                type="button"
                                                className={`theme-choice-card${theme === "dark" ? " theme-choice-card--active" : ""}`}
                                                onClick={() => onChangeTheme("dark")}
                                            >
                                                <div
                                                    className="theme-preview theme-preview--dark"
                                                    aria-hidden="true"
                                                >
                                                    <div className="theme-preview-rail" />
                                                    <div className="theme-preview-main">
                                                        <span className="theme-preview-bar" />
                                                        <span className="theme-preview-card" />
                                                    </div>
                                                </div>
                                                <div className="theme-choice-copy">
                                                    <div className="theme-choice-name">Dark</div>
                                                    <div className="theme-choice-desc">
                                                        Machined obsidian surfaces
                                                    </div>
                                                </div>
                                            </button>
                                            <button
                                                type="button"
                                                className={`theme-choice-card${theme === "light" ? " theme-choice-card--active" : ""}`}
                                                onClick={() => onChangeTheme("light")}
                                            >
                                                <div
                                                    className="theme-preview theme-preview--light"
                                                    aria-hidden="true"
                                                >
                                                    <div className="theme-preview-rail" />
                                                    <div className="theme-preview-main">
                                                        <span className="theme-preview-bar" />
                                                        <span className="theme-preview-card" />
                                                    </div>
                                                </div>
                                                <div className="theme-choice-copy">
                                                    <div className="theme-choice-name">Light</div>
                                                    <div className="theme-choice-desc">
                                                        Studio paper elevation
                                                    </div>
                                                </div>
                                            </button>
                                        </div>
                                    </section>

                                    <section id="global-shortcuts" className="settings-group">
                                        <h3 className="settings-section-title">
                                            Keyboard Shortcuts
                                        </h3>
                                        <div className="shortcuts-table">
                                            {SHORTCUTS.map((row) => (
                                                <div key={row.keys} className="shortcut-row">
                                                    <span className="shortcut-desc">
                                                        {row.description}
                                                    </span>
                                                    <kbd className="kbd">{row.keys}</kbd>
                                                </div>
                                            ))}
                                        </div>
                                    </section>
                                </div>
                            ) : null}

                            {!isProjectScoped && activeTab === "projects" ? (
                                projects.length === 0 ? (
                                    <div className="empty-panel-state">
                                        <FolderIcon size={18} />
                                        <span>No projects registered yet.</span>
                                    </div>
                                ) : (
                                    <div className="settings-stack">
                                        <div>
                                            <h3 className="settings-section-title">
                                                Registered Projects ({projects.length})
                                            </h3>
                                            <div className="settings-section-sub">
                                                Select a project to configure its runtime defaults,
                                                instructions, permissions, scripts, and schedules.
                                            </div>
                                        </div>
                                        <div className="projects-overview-grid">
                                            {projects.map((proj) => {
                                                const tone = getMonogramTone(proj.name);
                                                const projSchedCount = schedules.filter(
                                                    (s) => s.projectId === proj.id,
                                                ).length;
                                                const projRuleCount =
                                                    proj.approvalRules?.length ?? 0;
                                                return (
                                                    <button
                                                        key={proj.id}
                                                        type="button"
                                                        className="project-overview-card"
                                                        onClick={() => {
                                                            setScopedProjectId(proj.id);
                                                            setActiveProjectSection("general");
                                                        }}
                                                    >
                                                        <div className="project-overview-card-head">
                                                            <span
                                                                className={`project-monogram project-monogram--${tone}`}
                                                            >
                                                                {getProjectMonogram(proj.name)}
                                                            </span>
                                                            <div className="provider-list-text">
                                                                <span className="provider-list-name">
                                                                    {proj.name}
                                                                </span>
                                                                <span
                                                                    className="provider-list-meta mono"
                                                                    dir="ltr"
                                                                >
                                                                    {proj.target.instance}:
                                                                    {proj.target.path}
                                                                </span>
                                                            </div>
                                                        </div>
                                                        <div className="project-overview-card-meta">
                                                            {proj.defaultModel !== undefined ? (
                                                                <Badge
                                                                    variant="neutral"
                                                                    size="xs"
                                                                    mono
                                                                >
                                                                    {proj.defaultModel}
                                                                </Badge>
                                                            ) : null}
                                                            {proj.gitWorktreeDefault === true ? (
                                                                <Badge variant="blue" size="xs">
                                                                    Worktree
                                                                </Badge>
                                                            ) : null}
                                                            {projRuleCount > 0 ? (
                                                                <Badge variant="violet" size="xs">
                                                                    {projRuleCount} rules
                                                                </Badge>
                                                            ) : null}
                                                            {projSchedCount > 0 ? (
                                                                <Badge variant="emerald" size="xs">
                                                                    {projSchedCount} schedules
                                                                </Badge>
                                                            ) : null}
                                                        </div>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )
                            ) : null}

                            {!isProjectScoped && activeTab === "providers" ? (
                                <div className="settings-stack">
                                    <div className="providers-top-bar">
                                        <div className="providers-top-meta">
                                            <span className="settings-subhead">
                                                Agent Providers ({drivers.length})
                                            </span>
                                            {probingAll ? (
                                                <span aria-live="polite">Checking...</span>
                                            ) : providerCheckedLabel !== undefined ? (
                                                <span className="tabular-nums">
                                                    {providerCheckedLabel}
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="providers-top-actions">
                                            <Button
                                                variant="secondary"
                                                size="xs"
                                                disabled={probingAll}
                                                onClick={() => void handleProbeAllProviders()}
                                            >
                                                <RefreshIcon
                                                    size={12}
                                                    className={
                                                        probingAll ? "settings-spin" : undefined
                                                    }
                                                />
                                                <span>
                                                    {probingAll ? "Refreshing..." : "Refresh all"}
                                                </span>
                                            </Button>
                                            <Button
                                                variant="secondary"
                                                size="xs"
                                                onClick={requestCreateDriver}
                                            >
                                                <PlusIcon size={12} />
                                                <span>Add</span>
                                            </Button>
                                        </div>
                                    </div>

                                    {providerListError !== undefined ? (
                                        <div className="form-error" role="alert">
                                            {providerListError}
                                        </div>
                                    ) : null}

                                    {pendingProviderSwitch !== undefined ? (
                                        <div className="provider-dirty-banner" role="alert">
                                            <span>
                                                You have unsaved provider changes. Discard them and
                                                switch?
                                            </span>
                                            <div className="provider-dirty-banner-actions">
                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    onClick={() =>
                                                        setPendingProviderSwitch(undefined)
                                                    }
                                                >
                                                    Stay
                                                </Button>
                                                <Button
                                                    variant="danger"
                                                    size="xs"
                                                    onClick={confirmPendingProviderSwitch}
                                                >
                                                    Discard &amp; Switch
                                                </Button>
                                            </div>
                                        </div>
                                    ) : null}

                                    <div className="providers-master-detail">
                                        <div className="providers-list-pane">
                                            <div className="providers-list">
                                                {drivers.map((entry) => {
                                                    const active =
                                                        !creatingProvider &&
                                                        entry.config.id ===
                                                            selectedDriver?.config.id;
                                                    const statusDotClass = !entry.config.enabled
                                                        ? "status-dot--idle"
                                                        : !entry.available ||
                                                            entry.status === "error"
                                                          ? "status-dot--failed"
                                                          : entry.status === "warning"
                                                            ? "status-dot--waiting"
                                                            : "status-dot--completed";
                                                    return (
                                                        <div
                                                            key={entry.config.id}
                                                            className={`provider-list-item${active ? " provider-list-item--active" : ""}`}
                                                        >
                                                            <button
                                                                type="button"
                                                                className="provider-list-select"
                                                                onClick={() =>
                                                                    requestSelectDriver(
                                                                        entry.config.id,
                                                                    )
                                                                }
                                                            >
                                                                <ProviderGlyph
                                                                    driver={entry.config.driver}
                                                                    hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                                                    accountTag={
                                                                        entry.config.accountTag
                                                                    }
                                                                    size={15}
                                                                />
                                                                <div className="provider-list-text">
                                                                    <span className="provider-list-name-row">
                                                                        <span
                                                                            className={`status-dot ${statusDotClass}`}
                                                                            aria-hidden="true"
                                                                        />
                                                                        <span className="provider-list-name">
                                                                            {entry.config.name}
                                                                        </span>
                                                                    </span>
                                                                    <span className="provider-list-meta">
                                                                        {formatDriverLabel(
                                                                            entry.config.driver,
                                                                        )}
                                                                        {entry.version !== undefined
                                                                            ? ` v${entry.version}`
                                                                            : ""}
                                                                        {entry.config.model !==
                                                                        undefined
                                                                            ? ` · ${entry.config.model}`
                                                                            : ""}
                                                                    </span>
                                                                </div>
                                                            </button>

                                                            <Switch
                                                                checked={entry.config.enabled}
                                                                ariaLabel={`Toggle ${entry.config.name}`}
                                                                onChange={() =>
                                                                    void handleToggleDriverEnabled(
                                                                        entry,
                                                                    )
                                                                }
                                                            />
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>

                                        <div className="providers-detail-pane">
                                            {creatingProvider ? (
                                                <ProviderEditor
                                                    key="__create__"
                                                    creating
                                                    canDelete={false}
                                                    onSave={onUpsertDriver}
                                                    onDelete={onDeleteDriver}
                                                    onProbe={onProbeDrivers}
                                                    onCancelCreate={() => {
                                                        setCreatingProvider(false);
                                                        setProviderDirty(false);
                                                    }}
                                                    onDirtyChange={handleProviderDirtyChange}
                                                />
                                            ) : selectedDriver !== undefined ? (
                                                <ProviderEditor
                                                    key={selectedDriver.config.id}
                                                    entry={selectedDriver}
                                                    creating={false}
                                                    canDelete={drivers.length > 1}
                                                    onSave={onUpsertDriver}
                                                    onDelete={onDeleteDriver}
                                                    onProbe={onProbeDrivers}
                                                    onRefreshModels={onRefreshDriverModels}
                                                    onRefreshUsage={onRefreshDriverUsage}
                                                    onCancelCreate={() =>
                                                        setCreatingProvider(false)
                                                    }
                                                    onDirtyChange={handleProviderDirtyChange}
                                                />
                                            ) : (
                                                <div className="empty-panel-state">
                                                    <span>No providers configured yet.</span>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            ) : null}

                            {!isProjectScoped && activeTab === "memory" ? (
                                <div
                                    id="global-memory-panel"
                                    className="settings-stack"
                                    data-testid="memory-panel"
                                >
                                    <div className="memory-toolbar">
                                        <div
                                            className="segmented-control"
                                            role="group"
                                            aria-label="Memory scope filter"
                                        >
                                            {(["all", "global", "project", "thread"] as const).map(
                                                (item) => (
                                                    <button
                                                        key={item}
                                                        type="button"
                                                        className={`segmented-btn${memoryScopeFilter === item ? " segmented-btn--active" : ""}`}
                                                        onClick={() => setMemoryScopeFilter(item)}
                                                    >
                                                        {item === "all"
                                                            ? "All"
                                                            : item[0].toUpperCase() + item.slice(1)}
                                                    </button>
                                                ),
                                            )}
                                        </div>

                                        <Button
                                            variant="secondary"
                                            size="xs"
                                            onClick={() => setShowAddMemory((prev) => !prev)}
                                        >
                                            <PlusIcon size={12} />
                                            <span>{showAddMemory ? "Close" : "Add Memory"}</span>
                                        </Button>
                                    </div>

                                    <Input
                                        type="search"
                                        size="sm"
                                        aria-label="Search memories"
                                        placeholder="Search memory keys, content, tags..."
                                        value={memoryQuery}
                                        onChange={(e) => setMemoryQuery(e.target.value)}
                                    />

                                    {showAddMemory ? (
                                        <form
                                            className="settings-card settings-form"
                                            onSubmit={(e) => void handleMemorySubmit(e)}
                                        >
                                            {memError !== undefined ? (
                                                <div className="form-error">{memError}</div>
                                            ) : null}
                                            <div className="form-row">
                                                <div className="form-field">
                                                    <label
                                                        className="form-label"
                                                        htmlFor="mem-scope"
                                                    >
                                                        Scope
                                                    </label>
                                                    <PopoverMenu
                                                        id="mem-scope"
                                                        ariaLabel="Memory scope"
                                                        value={memScope}
                                                        options={memScopeOptions}
                                                        onChange={(val) =>
                                                            setMemScope(val as MemoryScope)
                                                        }
                                                    />
                                                </div>
                                                {memScope !== "global" && projects.length > 0 ? (
                                                    <div className="form-field">
                                                        <label
                                                            className="form-label"
                                                            htmlFor="mem-project"
                                                        >
                                                            Project
                                                        </label>
                                                        <PopoverMenu
                                                            id="mem-project"
                                                            ariaLabel="Memory project"
                                                            value={memProjectId}
                                                            options={projectSelectOptions}
                                                            onChange={setMemProjectId}
                                                        />
                                                    </div>
                                                ) : (
                                                    <div className="form-field">
                                                        <label
                                                            className="form-label"
                                                            htmlFor="mem-key"
                                                        >
                                                            Key
                                                        </label>
                                                        <Input
                                                            id="mem-key"
                                                            size="sm"
                                                            placeholder="repo.conventions"
                                                            value={memKey}
                                                            onChange={(e) =>
                                                                setMemKey(e.target.value)
                                                            }
                                                            required
                                                        />
                                                    </div>
                                                )}
                                            </div>
                                            {memScope !== "global" && projects.length > 0 ? (
                                                <div className="form-field">
                                                    <label className="form-label" htmlFor="mem-key">
                                                        Key
                                                    </label>
                                                    <Input
                                                        id="mem-key"
                                                        size="sm"
                                                        placeholder="repo.conventions"
                                                        value={memKey}
                                                        onChange={(e) => setMemKey(e.target.value)}
                                                        required
                                                    />
                                                </div>
                                            ) : null}
                                            <div className="form-field">
                                                <label className="form-label" htmlFor="mem-title">
                                                    Title
                                                </label>
                                                <Input
                                                    id="mem-title"
                                                    size="sm"
                                                    placeholder="Formatting & lint conventions"
                                                    value={memTitle}
                                                    onChange={(e) => setMemTitle(e.target.value)}
                                                    required
                                                />
                                            </div>
                                            <div className="form-field">
                                                <label className="form-label" htmlFor="mem-content">
                                                    Content
                                                </label>
                                                <Textarea
                                                    id="mem-content"
                                                    rows={3}
                                                    placeholder="Always use 4-space indentation and strict TypeScript..."
                                                    value={memContent}
                                                    onChange={(e) => setMemContent(e.target.value)}
                                                    required
                                                />
                                            </div>
                                            <div className="form-field">
                                                <label className="form-label" htmlFor="mem-tags">
                                                    Tags (comma separated)
                                                </label>
                                                <Input
                                                    id="mem-tags"
                                                    size="sm"
                                                    placeholder="style, typescript"
                                                    value={memTags}
                                                    onChange={(e) => setMemTags(e.target.value)}
                                                />
                                            </div>
                                            <div className="settings-form-actions">
                                                <span />
                                                <Button
                                                    variant="primary"
                                                    size="xs"
                                                    type="submit"
                                                    disabled={memSaving}
                                                >
                                                    {memSaving ? "Saving..." : "Save Memory"}
                                                </Button>
                                            </div>
                                        </form>
                                    ) : null}

                                    {filteredMemories.length === 0 ? (
                                        <div className="empty-panel-state">
                                            <BrainIcon size={18} />
                                            <span>No saved memories match this filter.</span>
                                        </div>
                                    ) : (
                                        <div className="memory-card-list">
                                            {filteredMemories.map((mem) => {
                                                const isEditing = editingMemId === mem.id;
                                                return (
                                                    <div
                                                        key={mem.id}
                                                        className="settings-card memory-card"
                                                    >
                                                        {isEditing ? (
                                                            <form
                                                                className="settings-form"
                                                                onSubmit={(e) =>
                                                                    void handleSaveEditGlobalMemory(
                                                                        mem,
                                                                        e,
                                                                    )
                                                                }
                                                            >
                                                                {memError !== undefined ? (
                                                                    <div
                                                                        className="form-error"
                                                                        role="alert"
                                                                    >
                                                                        {memError}
                                                                    </div>
                                                                ) : null}
                                                                <div
                                                                    className="memory-card-key mono"
                                                                    dir="ltr"
                                                                >
                                                                    {mem.key}
                                                                </div>
                                                                <div className="form-field">
                                                                    <label
                                                                        className="form-label"
                                                                        htmlFor={`gm-edit-title-${mem.id}`}
                                                                    >
                                                                        Title
                                                                    </label>
                                                                    <Input
                                                                        id={`gm-edit-title-${mem.id}`}
                                                                        size="sm"
                                                                        value={editMemTitle}
                                                                        onChange={(e) =>
                                                                            setEditMemTitle(
                                                                                e.target.value,
                                                                            )
                                                                        }
                                                                        required
                                                                    />
                                                                </div>
                                                                <div className="form-field">
                                                                    <label
                                                                        className="form-label"
                                                                        htmlFor={`gm-edit-content-${mem.id}`}
                                                                    >
                                                                        Content
                                                                    </label>
                                                                    <Textarea
                                                                        id={`gm-edit-content-${mem.id}`}
                                                                        rows={3}
                                                                        value={editMemContent}
                                                                        onChange={(e) =>
                                                                            setEditMemContent(
                                                                                e.target.value,
                                                                            )
                                                                        }
                                                                        required
                                                                    />
                                                                </div>
                                                                <div className="form-field">
                                                                    <label
                                                                        className="form-label"
                                                                        htmlFor={`gm-edit-tags-${mem.id}`}
                                                                    >
                                                                        Tags (comma separated)
                                                                    </label>
                                                                    <Input
                                                                        id={`gm-edit-tags-${mem.id}`}
                                                                        size="sm"
                                                                        value={editMemTags}
                                                                        onChange={(e) =>
                                                                            setEditMemTags(
                                                                                e.target.value,
                                                                            )
                                                                        }
                                                                    />
                                                                </div>
                                                                <div className="settings-form-actions">
                                                                    <Button
                                                                        variant="ghost"
                                                                        size="xs"
                                                                        type="button"
                                                                        onClick={() =>
                                                                            setEditingMemId(
                                                                                undefined,
                                                                            )
                                                                        }
                                                                    >
                                                                        Cancel
                                                                    </Button>
                                                                    <Button
                                                                        variant="primary"
                                                                        size="xs"
                                                                        type="submit"
                                                                        disabled={memSaving}
                                                                    >
                                                                        {memSaving
                                                                            ? "Saving..."
                                                                            : "Save Changes"}
                                                                    </Button>
                                                                </div>
                                                            </form>
                                                        ) : (
                                                            <>
                                                                <div className="memory-card-top">
                                                                    <div className="memory-card-title-row">
                                                                        <span className="memory-card-title">
                                                                            {mem.title}
                                                                        </span>
                                                                        <Badge
                                                                            variant={scopeVariant(
                                                                                mem.scope,
                                                                            )}
                                                                            size="xs"
                                                                        >
                                                                            {mem.scope}
                                                                        </Badge>
                                                                    </div>
                                                                    <div className="settings-card-actions">
                                                                        <Button
                                                                            variant="ghost"
                                                                            size="icon"
                                                                            aria-label={`Edit memory ${mem.key}`}
                                                                            title="Edit memory"
                                                                            onClick={() =>
                                                                                handleStartEditGlobalMemory(
                                                                                    mem,
                                                                                )
                                                                            }
                                                                        >
                                                                            <PencilIcon size={12} />
                                                                        </Button>
                                                                        <Button
                                                                            variant="ghost"
                                                                            size="icon"
                                                                            aria-label={`Delete memory ${mem.key}`}
                                                                            title="Delete memory"
                                                                            onClick={() =>
                                                                                void onDeleteMemory(
                                                                                    mem.id,
                                                                                )
                                                                            }
                                                                        >
                                                                            <TrashIcon size={13} />
                                                                        </Button>
                                                                    </div>
                                                                </div>
                                                                <div
                                                                    className="memory-card-key mono"
                                                                    dir="ltr"
                                                                >
                                                                    {mem.key}
                                                                </div>
                                                                <div className="memory-card-body">
                                                                    {mem.content}
                                                                </div>
                                                                <div className="memory-card-footer">
                                                                    <div className="memory-tag-row">
                                                                        {mem.tags.map((tag) => (
                                                                            <Badge
                                                                                key={tag}
                                                                                variant="neutral"
                                                                                size="xs"
                                                                            >
                                                                                #{tag}
                                                                            </Badge>
                                                                        ))}
                                                                    </div>
                                                                    {mem.sourceThreadPath !==
                                                                    undefined ? (
                                                                        <span
                                                                            className="mono memory-source-path"
                                                                            dir="ltr"
                                                                        >
                                                                            {mem.sourceThreadPath}
                                                                        </span>
                                                                    ) : null}
                                                                </div>
                                                            </>
                                                        )}
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            ) : null}

                            {!isProjectScoped && activeTab === "automation" ? (
                                <div className="settings-stack">
                                    <section id="global-bot-channels" className="settings-group">
                                        <h3 className="settings-section-title">Bot Channels</h3>
                                        {channels.length === 0 ? (
                                            <div className="settings-card settings-muted">
                                                No IM or webhook channels configured.
                                            </div>
                                        ) : (
                                            <div className="settings-list">
                                                {channels.map((ch) => (
                                                    <div key={ch.id} className="settings-card">
                                                        <div className="settings-card-row">
                                                            <div className="settings-card-left">
                                                                <span
                                                                    className={`status-dot ${ch.connected ? "status-dot--completed" : "status-dot--idle"}`}
                                                                />
                                                                <span className="settings-card-name">
                                                                    {ch.name}
                                                                </span>
                                                                <Badge
                                                                    variant="neutral"
                                                                    size="xs"
                                                                    mono
                                                                >
                                                                    {ch.kind}
                                                                </Badge>
                                                            </div>
                                                            <Badge
                                                                variant={
                                                                    ch.connected
                                                                        ? "emerald"
                                                                        : "neutral"
                                                                }
                                                                size="xs"
                                                            >
                                                                {ch.connected
                                                                    ? "Connected"
                                                                    : "Idle"}
                                                            </Badge>
                                                        </div>
                                                        {ch.detail !== undefined ? (
                                                            <div className="settings-muted">
                                                                {ch.detail}
                                                            </div>
                                                        ) : null}
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </section>

                                    <section id="global-schedules" className="settings-group">
                                        <h3 className="settings-section-title">
                                            Scheduled Runs ({schedules.length})
                                        </h3>
                                        {schedules.length === 0 ? (
                                            <div className="settings-card settings-muted">
                                                Select a project from the scope bar above to
                                                configure recurring cron schedules under Scripts
                                                &amp; Schedules.
                                            </div>
                                        ) : (
                                            <div className="settings-list">
                                                {schedules.map((sched) => (
                                                    <div key={sched.id} className="settings-card">
                                                        <div className="settings-card-row">
                                                            <div className="settings-card-left">
                                                                <ClockIcon size={13} />
                                                                <span className="settings-card-name">
                                                                    {sched.name}
                                                                </span>
                                                                <Badge
                                                                    variant="neutral"
                                                                    size="xs"
                                                                    mono
                                                                >
                                                                    {sched.cronExpr}
                                                                </Badge>
                                                            </div>
                                                            <div className="settings-card-actions">
                                                                <Switch
                                                                    checked={sched.enabled}
                                                                    ariaLabel={`Toggle schedule ${sched.name}`}
                                                                    onChange={(enabled) =>
                                                                        void onUpsertSchedule({
                                                                            id: sched.id,
                                                                            projectId:
                                                                                sched.projectId,
                                                                            name: sched.name,
                                                                            cronExpr:
                                                                                sched.cronExpr,
                                                                            prompt: sched.prompt,
                                                                            driverInstanceId:
                                                                                sched.driverInstanceId,
                                                                            enabled,
                                                                        })
                                                                    }
                                                                />
                                                                <Button
                                                                    variant="secondary"
                                                                    size="xs"
                                                                    onClick={() =>
                                                                        void onTriggerSchedule(
                                                                            sched.id,
                                                                        )
                                                                    }
                                                                >
                                                                    <PlayIcon size={10} />
                                                                    <span>Run now</span>
                                                                </Button>
                                                            </div>
                                                        </div>
                                                        <div className="settings-muted">
                                                            {sched.prompt}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </section>
                                </div>
                            ) : null}

                            {!isProjectScoped && activeTab === "environments" ? (
                                <div className="settings-stack">
                                    <section id="global-connection" className="settings-group">
                                        <h3 className="settings-section-title">
                                            Connection Supervisor
                                        </h3>
                                        <div className="settings-card">
                                            <div className="settings-card-row">
                                                <div className="settings-card-left">
                                                    <span
                                                        className={`status-dot ${
                                                            connectionState === "connected"
                                                                ? "status-dot--completed"
                                                                : connectionState ===
                                                                        "reconnecting" ||
                                                                    connectionState === "connecting"
                                                                  ? "status-dot--waiting"
                                                                  : "status-dot--failed"
                                                        }`}
                                                    />
                                                    <span className="settings-card-name">
                                                        DevShell /rpc Transport
                                                    </span>
                                                    <Badge
                                                        variant={
                                                            connectionState === "connected"
                                                                ? "emerald"
                                                                : "amber"
                                                        }
                                                        size="xs"
                                                    >
                                                        {connectionState}
                                                    </Badge>
                                                </div>

                                                <div className="settings-card-actions">
                                                    <Button
                                                        variant="secondary"
                                                        size="xs"
                                                        onClick={onProbeConnection}
                                                    >
                                                        Probe
                                                    </Button>
                                                    <Button
                                                        variant="secondary"
                                                        size="xs"
                                                        onClick={onResync}
                                                    >
                                                        <RefreshIcon size={12} />
                                                        <span>
                                                            {connectionState === "connected"
                                                                ? "Resync"
                                                                : "Reconnect"}
                                                        </span>
                                                    </Button>
                                                </div>
                                            </div>
                                            <div
                                                className="settings-muted mono tabular-nums"
                                                dir="ltr"
                                            >
                                                log: {eventLogId ?? "—"} · seq: {shellSeq}
                                                {connectionError !== undefined
                                                    ? ` · ${connectionError}`
                                                    : ""}
                                            </div>
                                        </div>
                                    </section>

                                    <section id="global-ipc" className="settings-group">
                                        <h3 className="settings-section-title">
                                            Control Local IPC Bridge
                                        </h3>
                                        <div className="settings-card">
                                            <div className="settings-card-row">
                                                <span className="settings-card-name">
                                                    DevShell Control Daemon
                                                </span>
                                                <Badge
                                                    variant={controlConnected ? "emerald" : "amber"}
                                                    size="xs"
                                                >
                                                    {controlConnected ? "Connected" : "Standalone"}
                                                </Badge>
                                            </div>
                                        </div>
                                    </section>

                                    <section id="global-instances" className="settings-group">
                                        <h3 className="settings-section-title">
                                            DevShell Instances
                                        </h3>
                                        {instances.length === 0 ? (
                                            <div className="settings-card settings-muted">
                                                No worker instances reported.
                                            </div>
                                        ) : (
                                            <div className="settings-list">
                                                {instances.map((inst) => (
                                                    <div key={inst.name} className="settings-card">
                                                        <div className="settings-card-row">
                                                            <div className="settings-card-left">
                                                                <span
                                                                    className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                                                                />
                                                                <span
                                                                    className="settings-card-name mono"
                                                                    dir="ltr"
                                                                >
                                                                    {inst.name}
                                                                </span>
                                                                {inst.kind !== undefined ? (
                                                                    <Badge
                                                                        variant="neutral"
                                                                        size="xs"
                                                                        mono
                                                                    >
                                                                        {inst.kind}
                                                                    </Badge>
                                                                ) : null}
                                                            </div>
                                                            <Badge
                                                                variant={
                                                                    inst.ready ? "emerald" : "rose"
                                                                }
                                                                size="xs"
                                                            >
                                                                {inst.ready ? "Ready" : "Offline"}
                                                            </Badge>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </section>
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}
        </Dialog>
    );
}
