import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import type {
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
    ScheduleRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
    formatCompactNumber,
    formatDriverLabel,
    getMonogramTone,
    getProjectMonogram,
} from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import {
    BotIcon,
    BrainIcon,
    ClockIcon,
    CpuIcon,
    FolderIcon,
    GlobeIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    SettingsIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";
import {
    ProjectSettingsEditor,
    type ProjectUpdatePayload,
    type ScheduleUpsertPayload,
} from "./ProjectSettingsEditor.js";

export type SettingsTabId =
    "general" | "projects" | "providers" | "memory" | "automation" | "environments";

export interface SettingsModalProps {
    open: boolean;
    initialTab: SettingsTabId;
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
    { keys: "⌘F / Ctrl+F", description: "Find in active thread" },
    { keys: "Enter", description: "Send prompt (or steer active run)" },
    { keys: "Alt+Enter", description: "Queue follow-up message" },
    { keys: "Shift+Enter", description: "Insert newline in composer" },
    { keys: "/ $ @", description: "Inline commands, skills, and workspace files" },
    { keys: "Esc", description: "Dismiss active modal, popover, or find bar" },
];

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

interface ProviderEditorProps {
    entry?: DriverStatusEntry;
    creating: boolean;
    canDelete: boolean;
    onSave: (config: DriverInstanceConfig) => Promise<void>;
    onDelete: (id: string) => Promise<void>;
    onProbe: (id: string) => Promise<void>;
    onCancelCreate: () => void;
}

function ProviderEditor({
    entry,
    creating,
    canDelete,
    onSave,
    onDelete,
    onProbe,
    onCancelCreate,
}: ProviderEditorProps) {
    const [id, setId] = useState(entry?.config.id ?? "");
    const [name, setName] = useState(entry?.config.name ?? "");
    const [driver, setDriver] = useState<DriverKind>(entry?.config.driver ?? "native");
    const [enabled, setEnabled] = useState(entry?.config.enabled ?? true);
    const [model, setModel] = useState(entry?.config.model ?? "");
    const [accountTag, setAccountTag] = useState(entry?.config.accountTag ?? "");
    const [command, setCommand] = useState(entry?.config.command ?? "");
    const [apiBaseUrl, setApiBaseUrl] = useState(entry?.config.apiBaseUrl ?? "");
    const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode>(
        entry?.config.defaultExecutionMode ?? "local-hybrid",
    );
    const [saving, setSaving] = useState(false);
    const [probing, setProbing] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const driverKindOptions: PopoverMenuOption[] = [
        { value: "native", label: "Native", icon: <ProviderGlyph driver="native" size={13} /> },
        { value: "claude", label: "Claude", icon: <ProviderGlyph driver="claude" size={13} /> },
        { value: "codex", label: "Codex", icon: <ProviderGlyph driver="codex" size={13} /> },
        { value: "acp", label: "ACP", icon: <ProviderGlyph driver="acp" size={13} /> },
    ];

    const execModeOptions: PopoverMenuOption[] = [
        { value: "local-hybrid", label: "local-hybrid" },
        { value: "devshell-strict", label: "devshell-strict" },
    ];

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
        setSaving(true);
        setError(undefined);
        try {
            await onSave({
                ...(entry?.config ?? {}),
                id: resolvedId,
                name: trimmedName,
                driver,
                enabled,
                model: model.trim().length > 0 ? model.trim() : undefined,
                accountTag:
                    accountTag.trim().length > 0 ? accountTag.trim().slice(0, 2) : undefined,
                command: command.trim().length > 0 ? command.trim() : undefined,
                apiBaseUrl: apiBaseUrl.trim().length > 0 ? apiBaseUrl.trim() : undefined,
                defaultExecutionMode,
            });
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
        try {
            await onProbe(entry.config.id);
        } finally {
            setProbing(false);
        }
    };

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
                        <Button
                            variant="secondary"
                            size="xs"
                            disabled={probing}
                            onClick={() => void handleProbe()}
                        >
                            <RefreshIcon size={12} />
                            <span>{probing ? "Probing..." : "Refresh Probe"}</span>
                        </Button>
                        <Badge variant={entry.available ? "emerald" : "rose"} size="xs">
                            {entry.available ? "Available" : "Unavailable"}
                        </Badge>
                    </div>
                ) : null}
            </div>

            {!creating && entry?.quotaSummary !== undefined ? (
                <div className="settings-card settings-muted">{entry.quotaSummary}</div>
            ) : null}

            {error !== undefined ? <div className="form-error">{error}</div> : null}

            <form className="settings-form" onSubmit={(e) => void handleSubmit(e)}>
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
                        <label className="form-label" htmlFor="provider-model">
                            Default Model
                        </label>
                        <Input
                            id="provider-model"
                            size="sm"
                            dir="ltr"
                            placeholder="gpt-5.4 / claude-sonnet-4"
                            value={model}
                            onChange={(e) => setModel(e.target.value)}
                        />
                    </div>
                    <div className="form-field">
                        <label className="form-label" htmlFor="provider-exec-mode">
                            Default Execution Mode
                        </label>
                        <PopoverMenu
                            id="provider-exec-mode"
                            ariaLabel="Default Execution Mode"
                            value={defaultExecutionMode}
                            options={execModeOptions}
                            onChange={(val) => setDefaultExecutionMode(val as ExecutionMode)}
                        />
                    </div>
                </div>

                <div className="form-row">
                    {driver === "native" ? (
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
                    ) : (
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
                    )}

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
                ) : null}

                <Switch
                    checked={enabled}
                    onChange={setEnabled}
                    label="Enable this provider for sessions"
                />

                <div className="settings-form-actions">
                    {creating ? (
                        <Button variant="ghost" size="sm" onClick={onCancelCreate}>
                            Cancel
                        </Button>
                    ) : canDelete && entry !== undefined ? (
                        <Button
                            variant="danger"
                            size="sm"
                            disabled={saving}
                            onClick={() => void onDelete(entry.config.id)}
                        >
                            <TrashIcon size={12} />
                            <span>Remove</span>
                        </Button>
                    ) : (
                        <span />
                    )}
                    <Button variant="primary" size="sm" type="submit" disabled={saving}>
                        {saving ? "Saving..." : creating ? "Add Provider" : "Save Changes"}
                    </Button>
                </div>
            </form>

            {!creating &&
            entry !== undefined &&
            entry.models !== undefined &&
            entry.models.length > 0 ? (
                <div className="provider-caps-section">
                    <h4 className="settings-subhead">Discovered Models ({entry.models.length})</h4>
                    <div className="cap-grid">
                        {entry.models.map((m) => (
                            <span key={m.id} className="cap-pill cap-pill--yes mono">
                                <span>{m.label ?? m.id}</span>
                                {m.contextWindow !== undefined ? (
                                    <span className="tabular-nums">
                                        {formatCompactNumber(m.contextWindow)}
                                    </span>
                                ) : null}
                            </span>
                        ))}
                    </div>
                </div>
            ) : null}

            {!creating && entry !== undefined ? (
                <div className="provider-caps-section">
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
    const [navQuery, setNavQuery] = useState("");

    // Projects tab selection
    const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(
        activeThread?.projectId ?? projects[0]?.id,
    );

    // Providers master-detail state
    const [selectedDriverId, setSelectedDriverId] = useState<string | undefined>(
        drivers[0]?.config.id,
    );
    const [creatingProvider, setCreatingProvider] = useState(false);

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

    useEffect(() => {
        if (open) {
            setActiveTab(initialTab);
            setCreatingProvider(false);
            setNavQuery("");
            setMemProjectId(activeThread?.projectId ?? projects[0]?.id ?? "");
        }
    }, [open, initialTab, activeThread?.projectId, projects]);

    useEffect(() => {
        if (selectedProjectId === undefined || !projects.some((p) => p.id === selectedProjectId)) {
            setSelectedProjectId(activeThread?.projectId ?? projects[0]?.id);
        }
    }, [projects, selectedProjectId, activeThread?.projectId]);

    useEffect(() => {
        if (
            selectedDriverId === undefined ||
            !drivers.some((d) => d.config.id === selectedDriverId)
        ) {
            setSelectedDriverId(drivers[0]?.config.id);
        }
    }, [drivers, selectedDriverId]);

    const navItems = useMemo(() => {
        const all: Array<{
            id: SettingsTabId;
            label: string;
            keywords: string;
            icon: JSX.Element;
        }> = [
            {
                id: "general",
                label: "General & Appearance",
                keywords: "theme dark light shortcuts keyboard appearance",
                icon: <SettingsIcon size={15} />,
            },
            {
                id: "projects",
                label: "Projects",
                keywords: "projects workspace instructions scripts worktree acl",
                icon: <FolderIcon size={15} />,
            },
            {
                id: "providers",
                label: "Agent Providers",
                keywords: "drivers native claude codex acp agy models capabilities",
                icon: <CpuIcon size={15} />,
            },
            {
                id: "memory",
                label: "Memory",
                keywords: "memory sqlite notes context global project thread",
                icon: <BrainIcon size={15} />,
            },
            {
                id: "automation",
                label: "Automation & Bots",
                keywords: "bots telegram feishu discord channels schedules cron",
                icon: <BotIcon size={15} />,
            },
            {
                id: "environments",
                label: "Environments & IPC",
                keywords: "ipc instances control rpc connection supervisor",
                icon: <GlobeIcon size={15} />,
            },
        ];
        const needle = navQuery.trim().toLowerCase();
        if (needle.length === 0) {
            return all;
        }
        return all.filter(
            (item) => item.label.toLowerCase().includes(needle) || item.keywords.includes(needle),
        );
    }, [navQuery]);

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
    const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? projects[0];

    const memScopeOptions: PopoverMenuOption[] = [
        { value: "global", label: "Global" },
        { value: "project", label: "Project" },
        { value: "thread", label: "Thread" },
    ];

    const projectSelectOptions: PopoverMenuOption[] = projects.map((p) => ({
        value: p.id,
        label: p.name,
        description: p.target.instance,
    }));

    const handleMemorySubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (
            memKey.trim().length === 0 ||
            memTitle.trim().length === 0 ||
            memContent.trim().length === 0
        ) {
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

    const handleToggleDriverEnabled = (entry: DriverStatusEntry): void => {
        void onUpsertDriver({
            ...entry.config,
            enabled: !entry.config.enabled,
        });
    };

    return (
        <Dialog
            open={open}
            title="Settings"
            size="xl"
            bare
            className="settings-dialog"
            onClose={onClose}
        >
            <div className="settings-layout" data-testid="settings-modal">
                <nav className="settings-nav" aria-label="Settings categories">
                    <div className="settings-nav-search">
                        <SearchIcon size={13} className="settings-nav-search-icon" />
                        <input
                            type="search"
                            className="settings-nav-search-input"
                            aria-label="Search settings"
                            placeholder="Search..."
                            value={navQuery}
                            onChange={(e) => setNavQuery(e.target.value)}
                        />
                    </div>

                    <div className="settings-nav-list" role="tablist" aria-orientation="vertical">
                        {navItems.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                role="tab"
                                aria-selected={activeTab === item.id}
                                className={`settings-nav-item${activeTab === item.id ? " settings-nav-item--active" : ""}`}
                                onClick={() => setActiveTab(item.id)}
                            >
                                {item.icon}
                                <span>{item.label}</span>
                            </button>
                        ))}
                    </div>
                </nav>

                <div className="settings-content">
                    <div className="settings-content-header">
                        <h2 className="settings-content-title">
                            {activeTab === "general"
                                ? "General & Appearance"
                                : activeTab === "projects"
                                  ? "Projects"
                                  : activeTab === "providers"
                                    ? "Agent Providers"
                                    : activeTab === "memory"
                                      ? "Memory"
                                      : activeTab === "automation"
                                        ? "Automation & Bots"
                                        : "Environments & IPC"}
                        </h2>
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

                    <div className="settings-content-body">
                        {activeTab === "general" ? (
                            <div className="settings-stack">
                                <section className="settings-group">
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

                                <section className="settings-group">
                                    <h3 className="settings-section-title">Keyboard Shortcuts</h3>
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

                        {activeTab === "projects" ? (
                            projects.length === 0 ? (
                                <div className="empty-panel-state">
                                    <FolderIcon size={18} />
                                    <span>No projects registered yet.</span>
                                </div>
                            ) : (
                                <div className="providers-master-detail">
                                    <div className="providers-list-pane">
                                        <div className="providers-list-head">
                                            <span className="settings-subhead">
                                                Projects ({projects.length})
                                            </span>
                                        </div>
                                        <div className="providers-list">
                                            {projects.map((proj) => {
                                                const active = proj.id === selectedProject?.id;
                                                const tone = getMonogramTone(proj.name);
                                                return (
                                                    <button
                                                        key={proj.id}
                                                        type="button"
                                                        className={`provider-list-item provider-list-select${active ? " provider-list-item--active" : ""}`}
                                                        onClick={() =>
                                                            setSelectedProjectId(proj.id)
                                                        }
                                                    >
                                                        <span
                                                            className={`project-monogram project-monogram--${tone}`}
                                                        >
                                                            {getProjectMonogram(proj.name)}
                                                        </span>
                                                        <div className="provider-list-text">
                                                            <span className="provider-list-name">
                                                                {proj.name}
                                                            </span>
                                                            <span className="provider-list-meta mono">
                                                                {proj.target.instance}
                                                            </span>
                                                        </div>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    <div className="providers-detail-pane">
                                        {selectedProject !== undefined ? (
                                            <ProjectSettingsEditor
                                                key={selectedProject.id}
                                                project={selectedProject}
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
                                            />
                                        ) : null}
                                    </div>
                                </div>
                            )
                        ) : null}

                        {activeTab === "providers" ? (
                            <div className="providers-master-detail">
                                <div className="providers-list-pane">
                                    <div className="providers-list-head">
                                        <span className="settings-subhead">
                                            Configured ({drivers.length})
                                        </span>
                                        <div style={{ display: "flex", gap: 4 }}>
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                aria-label="Refresh all provider probes"
                                                title="Refresh all provider probes"
                                                onClick={() => void onProbeDrivers()}
                                            >
                                                <RefreshIcon size={12} />
                                            </Button>
                                            <Button
                                                variant="secondary"
                                                size="xs"
                                                onClick={() => setCreatingProvider(true)}
                                            >
                                                <PlusIcon size={12} />
                                                <span>Add</span>
                                            </Button>
                                        </div>
                                    </div>

                                    <div className="providers-list">
                                        {drivers.map((entry) => {
                                            const active =
                                                !creatingProvider &&
                                                entry.config.id === selectedDriver?.config.id;
                                            return (
                                                <div
                                                    key={entry.config.id}
                                                    className={`provider-list-item${active ? " provider-list-item--active" : ""}`}
                                                >
                                                    <button
                                                        type="button"
                                                        className="provider-list-select"
                                                        onClick={() => {
                                                            setCreatingProvider(false);
                                                            setSelectedDriverId(entry.config.id);
                                                        }}
                                                    >
                                                        <ProviderGlyph
                                                            driver={entry.config.driver}
                                                            hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                                            accountTag={entry.config.accountTag}
                                                            size={15}
                                                        />
                                                        <div className="provider-list-text">
                                                            <span className="provider-list-name">
                                                                {entry.config.name}
                                                            </span>
                                                            <span className="provider-list-meta">
                                                                {formatDriverLabel(
                                                                    entry.config.driver,
                                                                )}
                                                                {entry.config.model !== undefined
                                                                    ? ` · ${entry.config.model}`
                                                                    : ""}
                                                            </span>
                                                        </div>
                                                    </button>

                                                    <Switch
                                                        checked={entry.config.enabled}
                                                        ariaLabel={`Toggle ${entry.config.name}`}
                                                        onChange={() =>
                                                            handleToggleDriverEnabled(entry)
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
                                            onCancelCreate={() => setCreatingProvider(false)}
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
                                            onCancelCreate={() => setCreatingProvider(false)}
                                        />
                                    ) : (
                                        <div className="empty-panel-state">
                                            <span>No providers configured yet.</span>
                                        </div>
                                    )}
                                </div>
                            </div>
                        ) : null}

                        {activeTab === "memory" ? (
                            <div className="settings-stack" data-testid="memory-panel">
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
                                                <label className="form-label" htmlFor="mem-scope">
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
                                        {filteredMemories.map((mem) => (
                                            <div key={mem.id} className="settings-card memory-card">
                                                <div className="memory-card-top">
                                                    <div className="memory-card-title-row">
                                                        <span className="memory-card-title">
                                                            {mem.title}
                                                        </span>
                                                        <Badge
                                                            variant={scopeVariant(mem.scope)}
                                                            size="xs"
                                                        >
                                                            {mem.scope}
                                                        </Badge>
                                                    </div>
                                                    <Button
                                                        variant="ghost"
                                                        size="icon"
                                                        aria-label={`Delete memory ${mem.key}`}
                                                        title="Delete memory"
                                                        onClick={() => void onDeleteMemory(mem.id)}
                                                    >
                                                        <TrashIcon size={13} />
                                                    </Button>
                                                </div>
                                                <div className="memory-card-key mono" dir="ltr">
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
                                                    {mem.sourceThreadPath !== undefined ? (
                                                        <span
                                                            className="mono memory-source-path"
                                                            dir="ltr"
                                                        >
                                                            {mem.sourceThreadPath}
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : null}

                        {activeTab === "automation" ? (
                            <div className="settings-stack">
                                <section className="settings-group">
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
                                                            <Badge variant="neutral" size="xs" mono>
                                                                {ch.kind}
                                                            </Badge>
                                                        </div>
                                                        <Badge
                                                            variant={
                                                                ch.connected ? "emerald" : "neutral"
                                                            }
                                                            size="xs"
                                                        >
                                                            {ch.connected ? "Connected" : "Idle"}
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

                                <section className="settings-group">
                                    <h3 className="settings-section-title">
                                        Scheduled Runs ({schedules.length})
                                    </h3>
                                    {schedules.length === 0 ? (
                                        <div className="settings-card settings-muted">
                                            Configure recurring cron schedules inside Project
                                            Settings → Automation &amp; Scripts.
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
                                                            <Badge variant="neutral" size="xs" mono>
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
                                                                        projectId: sched.projectId,
                                                                        name: sched.name,
                                                                        cronExpr: sched.cronExpr,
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
                                                                    void onTriggerSchedule(sched.id)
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

                        {activeTab === "environments" ? (
                            <div className="settings-stack">
                                <section className="settings-group">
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
                                                            : connectionState === "reconnecting" ||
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
                                        <div className="settings-muted mono tabular-nums" dir="ltr">
                                            log: {eventLogId ?? "—"} · seq: {shellSeq}
                                            {connectionError !== undefined
                                                ? ` · ${connectionError}`
                                                : ""}
                                        </div>
                                    </div>
                                </section>

                                <section className="settings-group">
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

                                <section className="settings-group">
                                    <h3 className="settings-section-title">DevShell Instances</h3>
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
        </Dialog>
    );
}
