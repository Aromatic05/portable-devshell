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
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import type { ThemeMode } from "../../lib/theme.js";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import {
    BotIcon,
    BrainIcon,
    CpuIcon,
    GlobeIcon,
    MoonIcon,
    PlusIcon,
    RefreshIcon,
    SearchIcon,
    SettingsIcon,
    SunIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input, Select, Textarea } from "../ui/Input.js";

export type SettingsTabId = "general" | "providers" | "memory" | "automation" | "environments";

export interface SettingsModalProps {
    open: boolean;
    initialTab: SettingsTabId;
    theme: ThemeMode;
    connectionState: ConnectionState;
    connectionError?: string;
    eventLogId?: string;
    shellSeq: number;
    controlConnected: boolean;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    channels: readonly ChannelAdapterStatus[];
    memories: readonly MemoryRecord[];
    activeThread?: ThreadRecord;
    onClose: () => void;
    onChangeTheme: (theme: ThemeMode) => void;
    onUpsertDriver: (config: DriverInstanceConfig) => Promise<void>;
    onDeleteDriver: (driverInstanceId: string) => Promise<void>;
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
    { keys: "Esc", description: "Dismiss active modal, menu, or find bar" },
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
    onCancelCreate: () => void;
}

function ProviderEditor({
    entry,
    creating,
    canDelete,
    onSave,
    onDelete,
    onCancelCreate,
}: ProviderEditorProps) {
    const [id, setId] = useState(entry?.config.id ?? "");
    const [name, setName] = useState(entry?.config.name ?? "");
    const [driver, setDriver] = useState<DriverKind>(entry?.config.driver ?? "native");
    const [enabled, setEnabled] = useState(entry?.config.enabled ?? true);
    const [model, setModel] = useState(entry?.config.model ?? "");
    const [command, setCommand] = useState(entry?.config.command ?? "");
    const [apiBaseUrl, setApiBaseUrl] = useState(entry?.config.apiBaseUrl ?? "");
    const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode>(
        entry?.config.defaultExecutionMode ?? "local-hybrid",
    );
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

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

    return (
        <div className="provider-detail">
            <div className="provider-detail-header">
                <div>
                    <h3 className="settings-section-title">
                        {creating ? "Add Agent Provider" : (entry?.config.name ?? "Provider")}
                    </h3>
                    {!creating && entry !== undefined ? (
                        <div className="settings-section-sub" dir="ltr">
                            {formatDriverLabel(entry.config.driver)}
                            {entry.detail !== undefined ? ` · ${entry.detail}` : ""}
                        </div>
                    ) : null}
                </div>
                {!creating && entry !== undefined ? (
                    <Badge variant={entry.available ? "emerald" : "rose"} size="xs">
                        {entry.available ? "Available" : "Unavailable"}
                    </Badge>
                ) : null}
            </div>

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
                        <Select
                            id="provider-kind"
                            size="sm"
                            value={driver}
                            disabled={!creating}
                            onChange={(e) => setDriver(e.target.value as DriverKind)}
                        >
                            <option value="native">Native</option>
                            <option value="claude">Claude</option>
                            <option value="codex">Codex</option>
                            <option value="acp">ACP</option>
                        </Select>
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
                        <Select
                            id="provider-exec-mode"
                            size="sm"
                            value={defaultExecutionMode}
                            onChange={(e) =>
                                setDefaultExecutionMode(e.target.value as ExecutionMode)
                            }
                        >
                            <option value="local-hybrid">local-hybrid</option>
                            <option value="devshell-strict">devshell-strict</option>
                        </Select>
                    </div>
                </div>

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
                                      : "opencode"
                            }
                            value={command}
                            onChange={(e) => setCommand(e.target.value)}
                        />
                    </div>
                )}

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

                <label className="form-checkbox">
                    <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => setEnabled(e.target.checked)}
                    />
                    <span>Enable this provider for sessions</span>
                </label>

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
    drivers,
    instances,
    channels,
    memories,
    activeThread,
    onClose,
    onChangeTheme,
    onUpsertDriver,
    onDeleteDriver,
    onUpsertMemory,
    onDeleteMemory,
    onProbeConnection,
    onResync,
}: SettingsModalProps) {
    const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
    const [navQuery, setNavQuery] = useState("");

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
        }
    }, [open, initialTab]);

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
                id: "providers",
                label: "Agent Providers",
                keywords: "drivers native claude codex acp models capabilities",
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
            await onUpsertMemory({
                scope: memScope,
                projectId: memScope !== "global" ? activeThread?.projectId : undefined,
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
                                            <MoonIcon size={16} />
                                            <div>
                                                <div className="theme-choice-name">Dark</div>
                                                <div className="theme-choice-desc">
                                                    Calm obsidian surfaces
                                                </div>
                                            </div>
                                        </button>
                                        <button
                                            type="button"
                                            className={`theme-choice-card${theme === "light" ? " theme-choice-card--active" : ""}`}
                                            onClick={() => onChangeTheme("light")}
                                        >
                                            <SunIcon size={16} />
                                            <div>
                                                <div className="theme-choice-name">Light</div>
                                                <div className="theme-choice-desc">
                                                    Crisp studio paper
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

                        {activeTab === "providers" ? (
                            <div className="providers-master-detail">
                                <div className="providers-list-pane">
                                    <div className="providers-list-head">
                                        <span className="settings-subhead">
                                            Configured ({drivers.length})
                                        </span>
                                        <Button
                                            variant="secondary"
                                            size="xs"
                                            onClick={() => setCreatingProvider(true)}
                                        >
                                            <PlusIcon size={12} />
                                            <span>Add Provider</span>
                                        </Button>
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
                                                        <span
                                                            className={`status-dot ${entry.available ? "status-dot--completed" : "status-dot--failed"}`}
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

                                                    <label
                                                        className="provider-toggle"
                                                        title={
                                                            entry.config.enabled
                                                                ? "Disable provider"
                                                                : "Enable provider"
                                                        }
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            aria-label={`Toggle ${entry.config.name}`}
                                                            checked={entry.config.enabled}
                                                            onChange={() =>
                                                                handleToggleDriverEnabled(entry)
                                                            }
                                                        />
                                                    </label>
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
                                                <Select
                                                    id="mem-scope"
                                                    size="sm"
                                                    value={memScope}
                                                    onChange={(e) =>
                                                        setMemScope(e.target.value as MemoryScope)
                                                    }
                                                >
                                                    <option value="global">Global</option>
                                                    <option value="project">Project</option>
                                                    <option value="thread">Thread</option>
                                                </Select>
                                            </div>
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
                                        </div>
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
                                    <h3 className="settings-section-title">Scheduled Runs</h3>
                                    <div className="settings-card settings-muted">
                                        Recurring cron schedules trigger new or reused Harness
                                        sessions automatically via the daemon scheduler.
                                    </div>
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
                                        <div className="settings-muted mono" dir="ltr">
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
