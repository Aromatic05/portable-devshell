import type {
    ApprovalProfile,
    BotAdapterDescriptor,
    BotConfigRecord,
    BotEventSubscription,
    BotRuntimeStatus,
    BotStatusEntry,
    ChannelKind,
    DriverStatusEntry,
    ExecutionMode,
    JsonValue,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useMemo, useRef, useState, type FormEvent } from "react";
import {
    formatApprovalProfileLabel,
    formatDriverLabel,
    formatRelativeTime,
    getLeafPathName,
    getRunStateDotClass,
} from "../../lib/format.js";
import "../../styles/bots.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    BotIcon,
    CheckIcon,
    ChevronRightIcon,
    ClockIcon,
    FolderIcon,
    GlobeIcon,
    MenuIcon,
    MessageSquareIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    RefreshIcon,
    ShieldIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export interface BotsViewProps {
    bots: readonly BotStatusEntry[];
    botAdapters: readonly BotAdapterDescriptor[];
    projects: readonly ProjectRecord[];
    drivers: readonly DriverStatusEntry[];
    botThreads: readonly ThreadRecord[];
    onUpsertBot: (
        bot: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string },
    ) => Promise<void>;
    onDeleteBot: (botId: string) => Promise<void>;
    onSetBotEnabled: (botId: string, enabled: boolean) => Promise<void>;
    onTestBot: (botId: string) => Promise<JsonValue>;
    onSelectThread: (threadId: string) => void;
    onOpenMobileSidebar?: () => void;
    onBackToThreads?: () => void;
}

interface EventOption {
    readonly id: BotEventSubscription;
    readonly label: string;
    readonly description: string;
}

const EVENT_SUBSCRIPTION_OPTIONS: readonly EventOption[] = [
    {
        id: "turn.completed",
        label: "Turn completed",
        description: "Send final summary when an agent turn finishes",
    },
    {
        id: "approval.requested",
        label: "Approval requested",
        description: "Notify when a tool call waits for user approval",
    },
    {
        id: "schedule.triggered",
        label: "Schedule triggered",
        description: "Post updates when a scheduled automation runs",
    },
    {
        id: "turn.failed",
        label: "Turn failed",
        description: "Alert when a turn aborts or fails with an error",
    },
];

const DEFAULT_SUBSCRIPTIONS: readonly BotEventSubscription[] = [
    "turn.completed",
    "approval.requested",
    "turn.failed",
];

interface BotDraft {
    readonly id?: string;
    readonly name: string;
    readonly kind: ChannelKind;
    readonly enabled: boolean;
    readonly defaultProjectId: string;
    readonly defaultDriverInstanceId: string;
    readonly defaultApprovalProfile: "" | ApprovalProfile;
    readonly defaultExecutionMode: "" | ExecutionMode;
    readonly outboundUrl: string;
    readonly secretRef: string;
    readonly allowedChatIdsText: string;
    readonly eventSubscriptions: readonly BotEventSubscription[];
    readonly config: Readonly<Record<string, string>>;
}

interface TestResultState {
    readonly ok: boolean;
    readonly message: string;
}

function getStatusBadgeVariant(status: BotRuntimeStatus): BadgeVariant {
    switch (status) {
        case "running":
            return "emerald";
        case "error":
            return "rose";
        case "unconfigured":
            return "amber";
        case "stopped":
            return "neutral";
    }
}

function formatStatusLabel(status: BotRuntimeStatus): string {
    switch (status) {
        case "running":
            return "Running";
        case "stopped":
            return "Stopped";
        case "error":
            return "Error";
        case "unconfigured":
            return "Unconfigured";
    }
}

function formatExecutionModeLabel(mode?: ExecutionMode): string {
    switch (mode) {
        case "devshell-strict":
            return "Full DevShell";
        case "local-hybrid":
            return "Hybrid";
        case "devshell-disabled":
            return "DevShell Off";
        default:
            return "Inherit DevShell";
    }
}

function formatAdapterKindLabel(
    kind: ChannelKind,
    adapters: readonly BotAdapterDescriptor[],
): string {
    const found = adapters.find((a) => a.kind === kind);
    if (found !== undefined) {
        return found.label;
    }
    return kind.charAt(0).toUpperCase() + kind.slice(1);
}

function formatTestResult(result: JsonValue): TestResultState {
    if (result === null || result === undefined) {
        return { ok: true, message: "Test succeeded" };
    }
    if (typeof result === "boolean") {
        return { ok: result, message: result ? "Test passed" : "Test failed" };
    }
    if (typeof result === "string") {
        return { ok: true, message: result };
    }
    if (typeof result === "object" && !Array.isArray(result)) {
        const okVal = typeof result.ok === "boolean" ? result.ok : true;
        const msgCandidate =
            typeof result.message === "string"
                ? result.message
                : typeof result.detail === "string"
                  ? result.detail
                  : typeof result.status === "string"
                    ? result.status
                    : typeof result.error === "string"
                      ? result.error
                      : undefined;
        const statusCode =
            typeof result.statusCode === "number" ? `HTTP ${result.statusCode}` : undefined;
        const text =
            msgCandidate ?? statusCode ?? (okVal ? "Test request delivered" : "Test check failed");
        return { ok: okVal, message: text };
    }
    return { ok: true, message: JSON.stringify(result) };
}

function createEmptyDraft(kind: ChannelKind, adapters: readonly BotAdapterDescriptor[]): BotDraft {
    const adapter = adapters.find((a) => a.kind === kind);
    const initialConfig: Record<string, string> = {};
    if (adapter?.configFields !== undefined) {
        for (const field of adapter.configFields) {
            initialConfig[field.key] = "";
        }
    }
    return {
        name: "",
        kind,
        enabled: true,
        defaultProjectId: "",
        defaultDriverInstanceId: "",
        defaultApprovalProfile: "",
        defaultExecutionMode: "",
        outboundUrl: "",
        secretRef: "",
        allowedChatIdsText: "",
        eventSubscriptions: [...DEFAULT_SUBSCRIPTIONS],
        config: initialConfig,
    };
}

function draftFromConfig(
    config: BotConfigRecord,
    adapters: readonly BotAdapterDescriptor[],
): BotDraft {
    const adapter = adapters.find((a) => a.kind === config.kind);
    const mergedConfig: Record<string, string> = {};
    if (adapter?.configFields !== undefined) {
        for (const field of adapter.configFields) {
            mergedConfig[field.key] = config.config?.[field.key] ?? "";
        }
    }
    if (config.config !== undefined) {
        for (const [k, v] of Object.entries(config.config)) {
            mergedConfig[k] = v;
        }
    }
    return {
        id: config.id,
        name: config.name,
        kind: config.kind,
        enabled: config.enabled,
        defaultProjectId: config.defaultProjectId ?? "",
        defaultDriverInstanceId: config.defaultDriverInstanceId ?? "",
        defaultApprovalProfile: config.defaultApprovalProfile ?? "",
        defaultExecutionMode: config.defaultExecutionMode ?? "",
        outboundUrl: config.outboundUrl ?? "",
        secretRef: config.secretRef ?? "",
        allowedChatIdsText: config.allowedChatIds?.join(", ") ?? "",
        eventSubscriptions: [...config.eventSubscriptions],
        config: mergedConfig,
    };
}

export function BotsView({
    bots,
    botAdapters,
    projects,
    drivers,
    botThreads,
    onUpsertBot,
    onDeleteBot,
    onSetBotEnabled,
    onTestBot,
    onSelectThread,
    onOpenMobileSidebar,
    onBackToThreads,
}: BotsViewProps) {
    const [draft, setDraft] = useState<BotDraft | null>(null);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | undefined>(undefined);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);
    const [busyDeleteId, setBusyDeleteId] = useState<string | undefined>(undefined);
    const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
    const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(() => new Set());
    const [testResults, setTestResults] = useState<Readonly<Record<string, TestResultState>>>({});

    const editorRef = useRef<HTMLElement | null>(null);

    const runningCount = useMemo(() => bots.filter((b) => b.status === "running").length, [bots]);

    const enabledDrivers = useMemo(() => drivers.filter((d) => d.config.enabled), [drivers]);

    const projectById = useMemo(() => {
        const map = new Map<string, ProjectRecord>();
        for (const project of projects) {
            map.set(project.id, project);
        }
        return map;
    }, [projects]);

    const driverById = useMemo(() => {
        const map = new Map<string, DriverStatusEntry>();
        for (const driver of drivers) {
            map.set(driver.config.id, driver);
        }
        return map;
    }, [drivers]);

    const recentBotThreads = useMemo(() => {
        return [...botThreads]
            .filter((t) => t.origin === "bot")
            .sort((a, b) => {
                const aTs = a.lastActivity ?? a.updatedAt;
                const bTs = b.lastActivity ?? b.updatedAt;
                return bTs.localeCompare(aTs);
            });
    }, [botThreads]);

    const adapterOptions = useMemo<PopoverMenuOption[]>(() => {
        if (botAdapters.length === 0) {
            return [{ value: "webhook", label: "Webhook", description: "Ready" }];
        }
        return botAdapters.map((adapter) => ({
            value: adapter.kind,
            label: adapter.label,
            description: adapter.implemented ? "Ready" : "Framework Slot",
        }));
    }, [botAdapters]);

    const projectOptions = useMemo<PopoverMenuOption[]>(() => {
        return [
            { value: "", label: "No default project", description: "Resolve from inbound target" },
            ...projects.map((p) => ({
                value: p.id,
                label: p.name,
                description: getLeafPathName(p.target.path, p.target.instance),
            })),
        ];
    }, [projects]);

    const driverOptions = useMemo<PopoverMenuOption[]>(() => {
        return [
            { value: "", label: "Inherit default", description: "Use project or global driver" },
            ...enabledDrivers.map((d) => ({
                value: d.config.id,
                label: d.config.name,
                description: formatDriverLabel(d.config.driver),
            })),
        ];
    }, [enabledDrivers]);

    const permissionOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: "Inherit", description: "Use project or global permission" },
            { value: "plan", label: "Plan", description: "Read-only planning" },
            { value: "supervised", label: "Supervised", description: "Confirm edits & commands" },
            {
                value: "workspace-auto",
                label: "Workspace Auto",
                description: "Auto-approve workspace actions",
            },
            { value: "full-auto", label: "Full Auto", description: "Run without approval prompts" },
        ],
        [],
    );

    const executionModeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: "Inherit", description: "Use project or global DevShell mode" },
            { value: "local-hybrid", label: "Hybrid", description: "DevShell + native tools" },
            {
                value: "devshell-strict",
                label: "Full DevShell",
                description: "All file & shell calls via DevShell",
            },
            {
                value: "devshell-disabled",
                label: "Off",
                description: "Disable DevShell tool bridge",
            },
        ],
        [],
    );

    const selectedAdapter = useMemo(
        () => (draft === null ? undefined : botAdapters.find((a) => a.kind === draft.kind)),
        [botAdapters, draft],
    );

    const openCreateEditor = (kind?: ChannelKind): void => {
        const defaultKind: ChannelKind =
            kind ??
            botAdapters.find((a) => a.kind === "webhook")?.kind ??
            botAdapters[0]?.kind ??
            "webhook";
        setFormError(undefined);
        setDraft(createEmptyDraft(defaultKind, botAdapters));
        window.requestAnimationFrame(() => {
            editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    };

    const openEditEditor = (config: BotConfigRecord): void => {
        setFormError(undefined);
        setDraft(draftFromConfig(config, botAdapters));
        window.requestAnimationFrame(() => {
            editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    };

    const handleKindChange = (nextKind: ChannelKind): void => {
        setDraft((prev) => {
            if (prev === null) {
                return prev;
            }
            const nextAdapter = botAdapters.find((a) => a.kind === nextKind);
            const nextConfig: Record<string, string> = {};
            if (nextAdapter?.configFields !== undefined) {
                for (const field of nextAdapter.configFields) {
                    nextConfig[field.key] = prev.config[field.key] ?? "";
                }
            }
            return {
                ...prev,
                kind: nextKind,
                config: nextConfig,
            };
        });
    };

    const handleToggleSubscription = (eventId: BotEventSubscription): void => {
        setDraft((prev) => {
            if (prev === null) {
                return prev;
            }
            const exists = prev.eventSubscriptions.includes(eventId);
            const next = exists
                ? prev.eventSubscriptions.filter((item) => item !== eventId)
                : [...prev.eventSubscriptions, eventId];
            return { ...prev, eventSubscriptions: next };
        });
    };

    const handleSave = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (draft === null || saving) {
            return;
        }
        const trimmedName = draft.name.trim();
        if (trimmedName.length === 0) {
            setFormError("Bot name is required.");
            return;
        }

        const parsedAllowedChatIds = draft.allowedChatIdsText
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0);

        const cleanedConfig: Record<string, string> = {};
        for (const [key, value] of Object.entries(draft.config)) {
            const trimmedVal = value.trim();
            if (trimmedVal.length > 0) {
                cleanedConfig[key] = trimmedVal;
            }
        }

        const payload: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & {
            readonly id?: string;
        } = {
            ...(draft.id !== undefined ? { id: draft.id } : {}),
            name: trimmedName,
            kind: draft.kind,
            enabled: draft.enabled,
            ...(draft.defaultProjectId.length > 0
                ? { defaultProjectId: draft.defaultProjectId }
                : {}),
            ...(draft.defaultDriverInstanceId.length > 0
                ? { defaultDriverInstanceId: draft.defaultDriverInstanceId }
                : {}),
            ...(draft.defaultApprovalProfile !== ""
                ? { defaultApprovalProfile: draft.defaultApprovalProfile }
                : {}),
            ...(draft.defaultExecutionMode !== ""
                ? { defaultExecutionMode: draft.defaultExecutionMode }
                : {}),
            ...(draft.outboundUrl.trim().length > 0
                ? { outboundUrl: draft.outboundUrl.trim() }
                : {}),
            ...(draft.secretRef.trim().length > 0 ? { secretRef: draft.secretRef.trim() } : {}),
            ...(parsedAllowedChatIds.length > 0 ? { allowedChatIds: parsedAllowedChatIds } : {}),
            eventSubscriptions: draft.eventSubscriptions,
            ...(Object.keys(cleanedConfig).length > 0 ? { config: cleanedConfig } : {}),
        };

        setSaving(true);
        setFormError(undefined);
        try {
            await onUpsertBot(payload);
            setDraft(null);
        } catch (err) {
            setFormError(err instanceof Error ? err.message : "Failed to save bot configuration.");
        } finally {
            setSaving(false);
        }
    };

    const handleToggleEnabled = async (botId: string, enabled: boolean): Promise<void> => {
        if (togglingIds.has(botId)) {
            return;
        }
        setTogglingIds((prev) => {
            const next = new Set(prev);
            next.add(botId);
            return next;
        });
        try {
            await onSetBotEnabled(botId, enabled);
        } finally {
            setTogglingIds((prev) => {
                const next = new Set(prev);
                next.delete(botId);
                return next;
            });
        }
    };

    const handleTest = async (botId: string): Promise<void> => {
        if (testingIds.has(botId)) {
            return;
        }
        setTestingIds((prev) => {
            const next = new Set(prev);
            next.add(botId);
            return next;
        });
        try {
            const result = await onTestBot(botId);
            setTestResults((prev) => ({
                ...prev,
                [botId]: formatTestResult(result),
            }));
        } catch (err) {
            setTestResults((prev) => ({
                ...prev,
                [botId]: {
                    ok: false,
                    message: err instanceof Error ? err.message : "Bot test failed",
                },
            }));
        } finally {
            setTestingIds((prev) => {
                const next = new Set(prev);
                next.delete(botId);
                return next;
            });
        }
    };

    const handleConfirmDelete = async (botId: string): Promise<void> => {
        if (busyDeleteId === botId) {
            return;
        }
        setBusyDeleteId(botId);
        try {
            await onDeleteBot(botId);
            setConfirmDeleteId(undefined);
            if (draft?.id === botId) {
                setDraft(null);
            }
        } finally {
            setBusyDeleteId(undefined);
        }
    };

    return (
        <section className="bots-view" aria-label="Bots management" data-testid="bots-view">
            {/* Sticky Header Bar */}
            <header className="bots-header">
                <div className="bots-header-left">
                    {onOpenMobileSidebar !== undefined ? (
                        <Button
                            variant="ghost"
                            size="icon"
                            className="mobile-only bots-mobile-menu-btn"
                            aria-label="Open sidebar"
                            onClick={onOpenMobileSidebar}
                        >
                            <MenuIcon size={16} />
                        </Button>
                    ) : null}

                    <div className="bots-title-group">
                        <BotIcon size={16} className="bots-title-icon" />
                        <h1 className="bots-title">Bots</h1>
                        <Badge
                            variant={runningCount > 0 ? "emerald" : "neutral"}
                            size="xs"
                            className="tabular-nums"
                        >
                            {runningCount} running
                        </Badge>
                    </div>
                </div>

                <div className="bots-header-right">
                    {onBackToThreads !== undefined ? (
                        <Button variant="ghost" size="sm" onClick={onBackToThreads}>
                            Threads
                        </Button>
                    ) : null}
                    <Button variant="primary" size="sm" onClick={() => openCreateEditor()}>
                        <PlusIcon size={14} />
                        <span>Add Bot</span>
                    </Button>
                </div>
            </header>

            <div className="bots-scroll">
                <div className="bots-container">
                    {/* Inline Bot Create / Edit Form Panel */}
                    {draft !== null ? (
                        <section
                            ref={editorRef}
                            className="bots-editor-card"
                            aria-label={draft.id !== undefined ? "Edit bot" : "Create bot"}
                            data-testid="bots-editor-panel"
                        >
                            <div className="bots-editor-header">
                                <div className="bots-editor-title-wrap">
                                    <h2 className="bots-editor-title">
                                        {draft.id !== undefined ? "Edit Bot" : "Add Bot"}
                                    </h2>
                                    <Badge variant="blue" size="xs">
                                        {formatAdapterKindLabel(draft.kind, botAdapters)}
                                    </Badge>
                                </div>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Close bot editor"
                                    onClick={() => setDraft(null)}
                                >
                                    <XIcon size={14} />
                                </Button>
                            </div>

                            <form className="bots-editor-form" onSubmit={(e) => void handleSave(e)}>
                                {formError !== undefined ? (
                                    <div className="bots-form-error" role="alert">
                                        {formError}
                                    </div>
                                ) : null}

                                <div className="bots-form-grid">
                                    <label className="bots-field">
                                        <span className="bots-field-label">Name</span>
                                        <Input
                                            size="sm"
                                            required
                                            placeholder="e.g. Deploy Notifications Webhook"
                                            value={draft.name}
                                            onChange={(e) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? { ...prev, name: e.target.value }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </label>

                                    <div className="bots-field">
                                        <span className="bots-field-label">Adapter Kind</span>
                                        <PopoverMenu
                                            value={draft.kind}
                                            options={adapterOptions}
                                            ariaLabel="Bot adapter kind"
                                            onChange={(val) => handleKindChange(val as ChannelKind)}
                                        />
                                    </div>

                                    <div className="bots-field">
                                        <span className="bots-field-label">Default Project</span>
                                        <PopoverMenu
                                            value={draft.defaultProjectId}
                                            options={projectOptions}
                                            ariaLabel="Default project"
                                            onChange={(val) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? { ...prev, defaultProjectId: val }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </div>

                                    <div className="bots-field">
                                        <span className="bots-field-label">Default Driver</span>
                                        <PopoverMenu
                                            value={draft.defaultDriverInstanceId}
                                            options={driverOptions}
                                            ariaLabel="Default driver"
                                            onChange={(val) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? { ...prev, defaultDriverInstanceId: val }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </div>

                                    <div className="bots-field">
                                        <span className="bots-field-label">Default Permission</span>
                                        <PopoverMenu
                                            value={draft.defaultApprovalProfile}
                                            options={permissionOptions}
                                            ariaLabel="Default permission"
                                            onChange={(val) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? {
                                                              ...prev,
                                                              defaultApprovalProfile: val as
                                                                  "" | ApprovalProfile,
                                                          }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </div>

                                    <div className="bots-field">
                                        <span className="bots-field-label">
                                            Default DevShell Mode
                                        </span>
                                        <PopoverMenu
                                            value={draft.defaultExecutionMode}
                                            options={executionModeOptions}
                                            ariaLabel="Default DevShell mode"
                                            onChange={(val) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? {
                                                              ...prev,
                                                              defaultExecutionMode: val as
                                                                  "" | ExecutionMode,
                                                          }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </div>

                                    {draft.kind === "webhook" ? (
                                        <label className="bots-field bots-field--span2">
                                            <span className="bots-field-label">
                                                Outbound Webhook URL
                                            </span>
                                            <Input
                                                size="sm"
                                                type="url"
                                                placeholder="https://hooks.example.com/harness"
                                                value={draft.outboundUrl}
                                                onChange={(e) =>
                                                    setDraft((prev) =>
                                                        prev !== null
                                                            ? {
                                                                  ...prev,
                                                                  outboundUrl: e.target.value,
                                                              }
                                                            : prev,
                                                    )
                                                }
                                            />
                                        </label>
                                    ) : null}

                                    <label className="bots-field">
                                        <span className="bots-field-label">Secret Ref</span>
                                        <Input
                                            size="sm"
                                            className="mono"
                                            placeholder="HARNESS_WEBHOOK_SECRET"
                                            value={draft.secretRef}
                                            onChange={(e) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? { ...prev, secretRef: e.target.value }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </label>

                                    <label className="bots-field">
                                        <span className="bots-field-label">
                                            Allowed Chat IDs (comma-separated)
                                        </span>
                                        <Input
                                            size="sm"
                                            className="mono"
                                            placeholder="chat_ops, chat_release"
                                            value={draft.allowedChatIdsText}
                                            onChange={(e) =>
                                                setDraft((prev) =>
                                                    prev !== null
                                                        ? {
                                                              ...prev,
                                                              allowedChatIdsText: e.target.value,
                                                          }
                                                        : prev,
                                                )
                                            }
                                        />
                                    </label>
                                </div>

                                {selectedAdapter?.configFields !== undefined &&
                                selectedAdapter.configFields.length > 0 ? (
                                    <div className="bots-form-subsection">
                                        <div className="bots-subsection-title">
                                            {selectedAdapter.label} Settings
                                        </div>
                                        <div className="bots-form-grid">
                                            {selectedAdapter.configFields.map((field) => (
                                                <label key={field.key} className="bots-field">
                                                    <span className="bots-field-label">
                                                        {field.label}
                                                        {field.required === true ? " *" : ""}
                                                    </span>
                                                    <Input
                                                        size="sm"
                                                        type={
                                                            field.secret === true
                                                                ? "password"
                                                                : "text"
                                                        }
                                                        required={field.required === true}
                                                        placeholder={field.placeholder ?? ""}
                                                        value={draft.config[field.key] ?? ""}
                                                        onChange={(e) =>
                                                            setDraft((prev) =>
                                                                prev !== null
                                                                    ? {
                                                                          ...prev,
                                                                          config: {
                                                                              ...prev.config,
                                                                              [field.key]:
                                                                                  e.target.value,
                                                                          },
                                                                      }
                                                                    : prev,
                                                            )
                                                        }
                                                    />
                                                </label>
                                            ))}
                                        </div>
                                    </div>
                                ) : null}

                                <div className="bots-form-subsection">
                                    <div className="bots-subsection-title">Event Subscriptions</div>
                                    <div className="bots-events-grid">
                                        {EVENT_SUBSCRIPTION_OPTIONS.map((opt) => {
                                            const checked = draft.eventSubscriptions.includes(
                                                opt.id,
                                            );
                                            return (
                                                <label
                                                    key={opt.id}
                                                    className={`bots-event-check${checked ? " bots-event-check--checked" : ""}`}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={() =>
                                                            handleToggleSubscription(opt.id)
                                                        }
                                                    />
                                                    <span className="bots-event-check-copy">
                                                        <span className="bots-event-check-label">
                                                            {opt.label}
                                                        </span>
                                                        <span className="bots-event-check-desc">
                                                            {opt.description}
                                                        </span>
                                                    </span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>

                                <div className="bots-editor-switch-row">
                                    <Switch
                                        checked={draft.enabled}
                                        onChange={(checked) =>
                                            setDraft((prev) =>
                                                prev !== null
                                                    ? { ...prev, enabled: checked }
                                                    : prev,
                                            )
                                        }
                                        label="Enabled"
                                        description="Activate adapter immediately after saving"
                                    />
                                </div>

                                <div className="bots-editor-footer">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        disabled={saving}
                                        onClick={() => setDraft(null)}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        type="submit"
                                        variant="primary"
                                        size="sm"
                                        disabled={saving}
                                    >
                                        {saving
                                            ? "Saving..."
                                            : draft.id !== undefined
                                              ? "Save Changes"
                                              : "Create Bot"}
                                    </Button>
                                </div>
                            </form>
                        </section>
                    ) : null}

                    {/* Section 1: Configured Bots */}
                    <section className="bots-section" aria-label="Configured bots">
                        <div className="bots-section-head">
                            <h2 className="bots-section-title">Configured Bots</h2>
                            <span className="bots-section-count tabular-nums">{bots.length}</span>
                        </div>

                        {bots.length === 0 ? (
                            <div className="bots-empty" data-testid="bots-empty-state">
                                <div className="bots-empty-icon">
                                    <BotIcon size={22} />
                                </div>
                                <h3 className="bots-empty-title">No bots configured yet</h3>
                                <p className="bots-empty-desc">
                                    Connect a Webhook bot to receive turn summaries and approvals,
                                    or preview upcoming messaging adapter slots below.
                                </p>
                                <div className="bots-empty-actions">
                                    <Button
                                        variant="primary"
                                        size="sm"
                                        onClick={() => openCreateEditor("webhook")}
                                    >
                                        <PlusIcon size={14} />
                                        <span>Create Webhook Bot</span>
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="bots-grid">
                                {bots.map((entry) => {
                                    const { config } = entry;
                                    const project =
                                        config.defaultProjectId !== undefined
                                            ? projectById.get(config.defaultProjectId)
                                            : undefined;
                                    const driver =
                                        config.defaultDriverInstanceId !== undefined
                                            ? driverById.get(config.defaultDriverInstanceId)
                                            : undefined;
                                    const isToggling = togglingIds.has(config.id);
                                    const isTesting = testingIds.has(config.id);
                                    const isConfirmingDelete = confirmDeleteId === config.id;
                                    const isDeleting = busyDeleteId === config.id;
                                    const testResult = testResults[config.id];

                                    return (
                                        <article
                                            key={config.id}
                                            className="bots-card"
                                            data-testid={`bot-card-${config.id}`}
                                        >
                                            <div className="bots-card-top">
                                                <div className="bots-card-identity">
                                                    <span
                                                        className={`bots-status-dot bots-status-dot--${entry.status}`}
                                                        aria-label={`Status: ${entry.status}`}
                                                    />
                                                    <span
                                                        className="bots-card-name"
                                                        title={config.name}
                                                    >
                                                        {config.name}
                                                    </span>
                                                    <Badge variant="blue" size="xs">
                                                        {formatAdapterKindLabel(
                                                            config.kind,
                                                            botAdapters,
                                                        )}
                                                    </Badge>
                                                    <Badge
                                                        variant={getStatusBadgeVariant(
                                                            entry.status,
                                                        )}
                                                        size="xs"
                                                    >
                                                        {formatStatusLabel(entry.status)}
                                                    </Badge>
                                                </div>

                                                <Switch
                                                    checked={config.enabled}
                                                    disabled={isToggling}
                                                    ariaLabel={`Toggle ${config.name}`}
                                                    onChange={(checked) =>
                                                        void handleToggleEnabled(config.id, checked)
                                                    }
                                                />
                                            </div>

                                            {entry.lastError !== undefined &&
                                            entry.lastError.length > 0 ? (
                                                <div className="bots-card-error" role="status">
                                                    {entry.lastError}
                                                </div>
                                            ) : entry.detail !== undefined &&
                                              entry.detail.length > 0 ? (
                                                <div className="bots-card-detail">
                                                    {entry.detail}
                                                </div>
                                            ) : null}

                                            <div className="bots-chips">
                                                <span className="bots-chip" title="Default project">
                                                    <FolderIcon size={11} />
                                                    <span>{project?.name ?? "Any project"}</span>
                                                </span>
                                                <span className="bots-chip" title="Default driver">
                                                    <GlobeIcon size={11} />
                                                    <span>
                                                        {driver?.config.name ?? "Default driver"}
                                                    </span>
                                                </span>
                                                <span
                                                    className="bots-chip"
                                                    title="Default permission profile"
                                                >
                                                    <ShieldIcon size={11} />
                                                    <span>
                                                        {config.defaultApprovalProfile !== undefined
                                                            ? formatApprovalProfileLabel(
                                                                  config.defaultApprovalProfile,
                                                              )
                                                            : "Inherit permission"}
                                                    </span>
                                                </span>
                                                <span
                                                    className="bots-chip"
                                                    title="Default DevShell mode"
                                                >
                                                    <TerminalIcon size={11} />
                                                    <span>
                                                        {formatExecutionModeLabel(
                                                            config.defaultExecutionMode,
                                                        )}
                                                    </span>
                                                </span>
                                            </div>

                                            <div className="bots-card-stats">
                                                <span className="bots-stat-item mono tabular-nums">
                                                    {entry.messagesIn ?? 0} in /{" "}
                                                    {entry.messagesOut ?? 0} out
                                                </span>
                                                <span className="bots-stat-sep">·</span>
                                                <span className="bots-stat-item">
                                                    <ClockIcon size={11} />
                                                    <span>
                                                        {entry.lastActivityAt !== undefined
                                                            ? formatRelativeTime(
                                                                  entry.lastActivityAt,
                                                              )
                                                            : "No activity"}
                                                    </span>
                                                </span>
                                            </div>

                                            {testResult !== undefined ? (
                                                <div
                                                    className={`bots-test-pill bots-test-pill--${testResult.ok ? "ok" : "error"}`}
                                                    role="status"
                                                >
                                                    {testResult.ok ? (
                                                        <CheckIcon size={12} />
                                                    ) : (
                                                        <XIcon size={12} />
                                                    )}
                                                    <span className="bots-test-pill-text">
                                                        {testResult.message}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        className="bots-test-pill-close"
                                                        aria-label="Dismiss test result"
                                                        onClick={() =>
                                                            setTestResults((prev) => {
                                                                const next = { ...prev };
                                                                delete next[config.id];
                                                                return next;
                                                            })
                                                        }
                                                    >
                                                        <XIcon size={11} />
                                                    </button>
                                                </div>
                                            ) : null}

                                            <div className="bots-card-actions">
                                                <Button
                                                    variant="secondary"
                                                    size="xs"
                                                    disabled={isTesting}
                                                    onClick={() => void handleTest(config.id)}
                                                >
                                                    {isTesting ? (
                                                        <RefreshIcon size={11} />
                                                    ) : (
                                                        <PlayIcon size={10} />
                                                    )}
                                                    <span>{isTesting ? "Testing..." : "Test"}</span>
                                                </Button>

                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    onClick={() => openEditEditor(config)}
                                                >
                                                    <PencilIcon size={11} />
                                                    <span>Edit</span>
                                                </Button>

                                                <div className="bots-card-actions-spacer" />

                                                {isConfirmingDelete ? (
                                                    <div className="bots-confirm-group">
                                                        <Button
                                                            variant="danger"
                                                            size="xs"
                                                            disabled={isDeleting}
                                                            onClick={() =>
                                                                void handleConfirmDelete(config.id)
                                                            }
                                                        >
                                                            {isDeleting
                                                                ? "Deleting..."
                                                                : "Confirm Delete"}
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="xs"
                                                            disabled={isDeleting}
                                                            onClick={() =>
                                                                setConfirmDeleteId(undefined)
                                                            }
                                                        >
                                                            Cancel
                                                        </Button>
                                                    </div>
                                                ) : (
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        className="bots-delete-btn"
                                                        onClick={() =>
                                                            setConfirmDeleteId(config.id)
                                                        }
                                                    >
                                                        <TrashIcon size={11} />
                                                        <span>Delete</span>
                                                    </Button>
                                                )}
                                            </div>
                                        </article>
                                    );
                                })}
                            </div>
                        )}
                    </section>

                    {/* Section 2: Available Bot Adapters */}
                    <section className="bots-section" aria-label="Available bot adapters">
                        <div className="bots-section-head">
                            <h2 className="bots-section-title">Available Bot Adapters</h2>
                            <span className="bots-section-count tabular-nums">
                                {botAdapters.length}
                            </span>
                        </div>

                        <div className="bots-adapters-grid">
                            {botAdapters.map((adapter) => (
                                <article
                                    key={adapter.kind}
                                    className="bots-adapter-card"
                                    data-testid={`bot-adapter-${adapter.kind}`}
                                >
                                    <div className="bots-adapter-top">
                                        <span className="bots-adapter-label">{adapter.label}</span>
                                        <Badge
                                            variant={adapter.implemented ? "emerald" : "amber"}
                                            size="xs"
                                        >
                                            {adapter.implemented ? "Ready" : "Framework Slot"}
                                        </Badge>
                                    </div>

                                    <p className="bots-adapter-desc">{adapter.description}</p>

                                    <div className="bots-adapter-caps">
                                        {adapter.supportsInbound ? (
                                            <Badge variant="neutral" size="xs">
                                                Inbound
                                            </Badge>
                                        ) : null}
                                        {adapter.supportsOutbound ? (
                                            <Badge variant="neutral" size="xs">
                                                Outbound
                                            </Badge>
                                        ) : null}
                                        {adapter.supportsApprovals ? (
                                            <Badge variant="violet" size="xs">
                                                Approvals
                                            </Badge>
                                        ) : null}
                                    </div>

                                    <div className="bots-adapter-footer">
                                        <Button
                                            variant="secondary"
                                            size="xs"
                                            onClick={() => openCreateEditor(adapter.kind)}
                                        >
                                            <PlusIcon size={12} />
                                            <span>Configure</span>
                                        </Button>
                                    </div>
                                </article>
                            ))}
                        </div>
                    </section>

                    {/* Section 3: Recent Bot Conversations */}
                    <section className="bots-section" aria-label="Recent bot conversations">
                        <div className="bots-section-head">
                            <h2 className="bots-section-title">Recent Bot Conversations</h2>
                            <span className="bots-section-count tabular-nums">
                                {recentBotThreads.length}
                            </span>
                        </div>

                        {recentBotThreads.length === 0 ? (
                            <div className="bots-threads-empty">
                                <MessageSquareIcon size={14} />
                                <span>No bot-initiated conversations yet.</span>
                            </div>
                        ) : (
                            <div className="bots-threads-list">
                                {recentBotThreads.map((thread) => {
                                    const proj = projectById.get(thread.projectId);
                                    return (
                                        <button
                                            key={thread.id}
                                            type="button"
                                            className="bots-thread-row"
                                            onClick={() => onSelectThread(thread.id)}
                                        >
                                            <span
                                                className={getRunStateDotClass(thread.runState)}
                                                aria-hidden="true"
                                            />
                                            <span className="bots-thread-title">
                                                {thread.title}
                                            </span>
                                            {proj !== undefined ? (
                                                <Badge variant="neutral" size="xs">
                                                    {proj.name}
                                                </Badge>
                                            ) : null}
                                            <span className="bots-thread-time tabular-nums">
                                                {formatRelativeTime(
                                                    thread.lastActivity ?? thread.updatedAt,
                                                )}
                                            </span>
                                            <ChevronRightIcon
                                                size={13}
                                                className="bots-thread-chevron"
                                            />
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </section>
                </div>
            </div>
        </section>
    );
}
