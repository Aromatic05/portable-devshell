import type {
    ApprovalProfile,
    DriverStatusEntry,
    ExecutionMode,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ProjectRecord,
    ProjectScriptRecord,
    ReasoningEffort,
    ScheduleRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
    formatApprovalProfileLabel,
    formatDriverLabel,
    getMonogramTone,
    getProjectMonogram,
} from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    BrainIcon,
    ChevronRightIcon,
    ClockIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    TerminalIcon,
    TrashIcon,
} from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export type ProjectSettingsSubTab = "general" | "instructions" | "memory" | "automation";

export interface ProjectUpdatePayload {
    projectId: string;
    name?: string;
    target?: { instance: string; path: string };
    defaultDriverInstanceId?: string | null;
    defaultModel?: string | null;
    defaultExecutionMode?: ExecutionMode | null;
    defaultApprovalProfile?: ApprovalProfile | null;
    defaultReasoningEffort?: ReasoningEffort | null;
    allowedInstances?: readonly string[] | null;
    gitWorktreeDefault?: boolean;
    worktreeBaseRef?: string | null;
    instructions?: string | null;
    scripts?: readonly ProjectScriptRecord[] | null;
}

export interface ScheduleUpsertPayload {
    id?: string;
    projectId: string;
    name: string;
    cronExpr: string;
    prompt: string;
    driverInstanceId?: string;
    enabled: boolean;
}

export interface ProjectSettingsEditorProps {
    project: ProjectRecord;
    initialSubTab?: ProjectSettingsSubTab;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    memories: readonly MemoryRecord[];
    schedules: readonly ScheduleRecord[];
    onUpdateProject: (payload: ProjectUpdatePayload) => Promise<void>;
    onDeleteProject: (projectId: string) => Promise<void>;
    onUpsertMemory: (input: {
        scope: MemoryScope;
        projectId?: string;
        key: string;
        title: string;
        content: string;
        tags: string[];
    }) => Promise<void>;
    onDeleteMemory: (memoryId: string) => Promise<void>;
    onUpsertSchedule: (input: ScheduleUpsertPayload) => Promise<void>;
    onDeleteSchedule: (scheduleId: string) => Promise<void>;
    onTriggerSchedule: (scheduleId: string) => Promise<void>;
    onRunScript?: (script: ProjectScriptRecord) => void;
    onDeleted?: () => void;
}

const STARTER_RULES: ReadonlyArray<{ label: string; snippet: string }> = [
    {
        label: "Strict TypeScript",
        snippet: "- Enforce strict TypeScript with zero `any` types.",
    },
    {
        label: "Run tests before finish",
        snippet: "- Run build and test suites after edits and report exact results.",
    },
    {
        label: "Minimal diff",
        snippet: "- Keep changes minimal, scoped, and preserve existing formatting.",
    },
    {
        label: "Conventional commits",
        snippet: "- Follow conventional commit style when preparing commit messages.",
    },
];

export function ProjectSettingsEditor({
    project,
    initialSubTab = "general",
    drivers,
    instances,
    memories,
    schedules,
    onUpdateProject,
    onDeleteProject,
    onUpsertMemory,
    onDeleteMemory,
    onUpsertSchedule,
    onDeleteSchedule,
    onTriggerSchedule,
    onRunScript,
    onDeleted,
}: ProjectSettingsEditorProps) {
    const [subTab, setSubTab] = useState<ProjectSettingsSubTab>(initialSubTab);

    // General & Runtime fields
    const [name, setName] = useState(project.name);
    const [instance, setInstance] = useState(project.target.instance);
    const [path, setPath] = useState(project.target.path);
    const [defaultDriverId, setDefaultDriverId] = useState(project.defaultDriverInstanceId ?? "");
    const [defaultModel, setDefaultModel] = useState(project.defaultModel ?? "");
    const [defaultApprovalProfile, setDefaultApprovalProfile] = useState<ApprovalProfile>(
        project.defaultApprovalProfile ?? "supervised",
    );
    const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode>(
        project.defaultExecutionMode ?? "local-hybrid",
    );
    const [allowedInstances, setAllowedInstances] = useState<string[]>(() => [
        ...(project.allowedInstances ?? []),
    ]);
    const [gitWorktreeDefault, setGitWorktreeDefault] = useState(
        project.gitWorktreeDefault ?? false,
    );
    const [worktreeBaseRef, setWorktreeBaseRef] = useState(project.worktreeBaseRef ?? "");
    const [dangerOpen, setDangerOpen] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);

    // Instructions
    const [instructions, setInstructions] = useState(project.instructions ?? "");

    // Project Memory form
    const [memQuery, setMemQuery] = useState("");
    const [showAddMem, setShowAddMem] = useState(false);
    const [memKey, setMemKey] = useState("");
    const [memTitle, setMemTitle] = useState("");
    const [memContent, setMemContent] = useState("");
    const [memTags, setMemTags] = useState("");

    // Schedules & Scripts
    const [showAddSchedule, setShowAddSchedule] = useState(false);
    const [schedName, setSchedName] = useState("");
    const [schedCron, setSchedCron] = useState("0 9 * * 1-5");
    const [schedPrompt, setSchedPrompt] = useState("");
    const [schedDriver, setSchedDriver] = useState(
        project.defaultDriverInstanceId ?? drivers[0]?.config.id ?? "",
    );

    const [scriptName, setScriptName] = useState("");
    const [scriptCmd, setScriptCmd] = useState("");
    const [scripts, setScripts] = useState<ProjectScriptRecord[]>(() => [
        ...(project.scripts ?? []),
    ]);

    const [saving, setSaving] = useState(false);
    const [savedHint, setSavedHint] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);

    useEffect(() => {
        setSubTab(initialSubTab);
    }, [initialSubTab]);

    useEffect(() => {
        setName(project.name);
        setInstance(project.target.instance);
        setPath(project.target.path);
        setDefaultDriverId(project.defaultDriverInstanceId ?? "");
        setDefaultModel(project.defaultModel ?? "");
        setDefaultApprovalProfile(project.defaultApprovalProfile ?? "supervised");
        setDefaultExecutionMode(project.defaultExecutionMode ?? "local-hybrid");
        setAllowedInstances([...(project.allowedInstances ?? [])]);
        setGitWorktreeDefault(project.gitWorktreeDefault ?? false);
        setWorktreeBaseRef(project.worktreeBaseRef ?? "");
        setInstructions(project.instructions ?? "");
        setScripts([...(project.scripts ?? [])]);
        setConfirmDelete(false);
        setSavedHint(undefined);
        setError(undefined);
    }, [project]);

    const projectMemories = useMemo(() => {
        const needle = memQuery.trim().toLowerCase();
        return memories
            .filter((mem) => mem.projectId === project.id)
            .filter((mem) => {
                if (needle.length === 0) return true;
                return `${mem.key} ${mem.title} ${mem.content} ${mem.tags.join(" ")}`
                    .toLowerCase()
                    .includes(needle);
            })
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }, [memories, project.id, memQuery]);

    const projectSchedules = useMemo(
        () => schedules.filter((s) => s.projectId === project.id),
        [schedules, project.id],
    );

    const instanceOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = instances.map((inst) => ({
            value: inst.name,
            label: inst.name,
            description: inst.ready ? "Ready" : "Offline",
            icon: (
                <span
                    className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                />
            ),
        }));
        if (instance.length > 0 && !opts.some((o) => o.value === instance)) {
            opts.unshift({ value: instance, label: instance, description: "Custom" });
        }
        return opts;
    }, [instances, instance]);

    const driverOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            { value: "", label: "Auto (Workspace default)" },
            ...drivers.map((entry) => ({
                value: entry.config.id,
                label: entry.config.name,
                description: formatDriverLabel(entry.config.driver),
                icon: (
                    <ProviderGlyph
                        driver={entry.config.driver}
                        hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                        size={13}
                    />
                ),
            })),
        ];
        return opts;
    }, [drivers]);

    const approvalOptions: PopoverMenuOption[] = [
        { value: "plan", label: "Plan", description: "Read-only planning" },
        { value: "supervised", label: "Supervised", description: "Approve writes & commands" },
        {
            value: "workspace-auto",
            label: "Workspace Auto",
            description: "Auto-allow workspace edits",
        },
        { value: "full-auto", label: "Full Auto", description: "Unattended execution" },
    ];

    const execModeOptions: PopoverMenuOption[] = [
        { value: "local-hybrid", label: "Hybrid", description: "Local tools + DevShell bridge" },
        { value: "devshell-strict", label: "Strict", description: "DevShell bridge tools only" },
    ];

    const handleSaveGeneral = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (name.trim().length === 0 || path.trim().length === 0) {
            setError("Project name and workspace path are required.");
            return;
        }
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                name: name.trim(),
                target: {
                    instance: instance.trim().length > 0 ? instance.trim() : "local",
                    path: path.trim(),
                },
                defaultDriverInstanceId: defaultDriverId.length > 0 ? defaultDriverId : null,
                defaultModel: defaultModel.trim().length > 0 ? defaultModel.trim() : null,
                defaultApprovalProfile,
                defaultExecutionMode,
                allowedInstances: allowedInstances.length > 0 ? allowedInstances : null,
                gitWorktreeDefault,
                worktreeBaseRef: worktreeBaseRef.trim().length > 0 ? worktreeBaseRef.trim() : null,
            });
            setSavedHint("Project settings saved");
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleSaveInstructions = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                instructions: instructions.trim().length > 0 ? instructions : null,
            });
            setSavedHint("Instructions saved");
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleAddMemory = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (
            memKey.trim().length === 0 ||
            memTitle.trim().length === 0 ||
            memContent.trim().length === 0
        ) {
            return;
        }
        setSaving(true);
        setError(undefined);
        try {
            await onUpsertMemory({
                scope: "project",
                projectId: project.id,
                key: memKey.trim(),
                title: memTitle.trim(),
                content: memContent.trim(),
                tags: memTags
                    .split(",")
                    .map((t) => t.trim())
                    .filter((t) => t.length > 0),
            });
            setMemKey("");
            setMemTitle("");
            setMemContent("");
            setMemTags("");
            setShowAddMem(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleAddSchedule = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (
            schedName.trim().length === 0 ||
            schedCron.trim().length === 0 ||
            schedPrompt.trim().length === 0
        ) {
            return;
        }
        setSaving(true);
        setError(undefined);
        try {
            await onUpsertSchedule({
                projectId: project.id,
                name: schedName.trim(),
                cronExpr: schedCron.trim(),
                prompt: schedPrompt.trim(),
                driverInstanceId: schedDriver.length > 0 ? schedDriver : undefined,
                enabled: true,
            });
            setSchedName("");
            setSchedPrompt("");
            setShowAddSchedule(false);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleAddScript = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (scriptName.trim().length === 0 || scriptCmd.trim().length === 0) {
            return;
        }
        const nextScripts: ProjectScriptRecord[] = [
            ...scripts,
            {
                id: `scr-${Date.now().toString(36)}`,
                name: scriptName.trim(),
                command: scriptCmd.trim(),
            },
        ];
        setScripts(nextScripts);
        setScriptName("");
        setScriptCmd("");
        await onUpdateProject({
            projectId: project.id,
            scripts: nextScripts,
        });
    };

    const handleRemoveScript = async (scriptId: string): Promise<void> => {
        const nextScripts = scripts.filter((s) => s.id !== scriptId);
        setScripts(nextScripts);
        await onUpdateProject({
            projectId: project.id,
            scripts: nextScripts,
        });
    };

    const toggleAllowedInstance = (instName: string): void => {
        setAllowedInstances((prev) =>
            prev.includes(instName)
                ? prev.filter((item) => item !== instName)
                : [...prev, instName],
        );
    };

    const tone = getMonogramTone(name || project.name);
    const approxTokens = Math.ceil(instructions.length / 4);

    return (
        <div className="project-settings-editor" data-testid="project-settings-editor">
            <div className="project-settings-hero">
                <span className={`project-monogram project-monogram--lg project-monogram--${tone}`}>
                    {getProjectMonogram(name || project.name)}
                </span>
                <div className="project-settings-hero-copy">
                    <div className="project-settings-hero-name">{name || project.name}</div>
                    <div className="project-settings-hero-sub mono" dir="ltr">
                        {instance}:{path}
                    </div>
                </div>
                {savedHint !== undefined ? (
                    <Badge variant="emerald" size="xs">
                        {savedHint}
                    </Badge>
                ) : null}
            </div>

            <div className="project-subtabs" role="tablist" aria-label="Project settings sections">
                {(
                    [
                        { id: "general", label: "General & Runtime" },
                        { id: "instructions", label: "Instructions" },
                        { id: "memory", label: `Project Memory (${projectMemories.length})` },
                        { id: "automation", label: "Automation & Scripts" },
                    ] as const
                ).map((tab) => (
                    <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={subTab === tab.id}
                        className={`project-subtab-btn${subTab === tab.id ? " project-subtab-btn--active" : ""}`}
                        onClick={() => setSubTab(tab.id)}
                    >
                        {tab.label}
                    </button>
                ))}
            </div>

            {error !== undefined ? <div className="form-error">{error}</div> : null}

            {subTab === "general" ? (
                <form className="settings-form" onSubmit={(e) => void handleSaveGeneral(e)}>
                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-name">
                                Project Name
                            </label>
                            <Input
                                id="ps-name"
                                size="sm"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                required
                            />
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-instance">
                                Target DevShell Instance
                            </label>
                            <PopoverMenu
                                id="ps-instance"
                                ariaLabel="Target DevShell Instance"
                                value={instance}
                                options={instanceOptions}
                                onChange={setInstance}
                            />
                        </div>
                    </div>

                    <div className="form-field">
                        <label className="form-label" htmlFor="ps-path">
                            Workspace Path
                        </label>
                        <Input
                            id="ps-path"
                            size="sm"
                            dir="ltr"
                            value={path}
                            onChange={(e) => setPath(e.target.value)}
                            required
                        />
                    </div>

                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-driver">
                                Default Driver
                            </label>
                            <PopoverMenu
                                id="ps-driver"
                                ariaLabel="Default Driver"
                                value={defaultDriverId}
                                options={driverOptions}
                                onChange={setDefaultDriverId}
                            />
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-model">
                                Default Model
                            </label>
                            <Input
                                id="ps-model"
                                size="sm"
                                dir="ltr"
                                placeholder="gpt-5.4 / claude-sonnet-4"
                                value={defaultModel}
                                onChange={(e) => setDefaultModel(e.target.value)}
                            />
                        </div>
                    </div>

                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-approval">
                                Default Approval Profile
                            </label>
                            <PopoverMenu
                                id="ps-approval"
                                ariaLabel="Default Approval Profile"
                                value={defaultApprovalProfile}
                                options={approvalOptions}
                                onChange={(val) =>
                                    setDefaultApprovalProfile(val as ApprovalProfile)
                                }
                            />
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="ps-exec-mode">
                                Default Execution Mode
                            </label>
                            <PopoverMenu
                                id="ps-exec-mode"
                                ariaLabel="Default Execution Mode"
                                value={defaultExecutionMode}
                                options={execModeOptions}
                                onChange={(val) => setDefaultExecutionMode(val as ExecutionMode)}
                            />
                        </div>
                    </div>

                    {instances.length > 0 ? (
                        <div className="form-field">
                            <span className="form-label">
                                Allowed Instances ACL{" "}
                                <span className="form-label-hint">
                                    (empty = allow target instance)
                                </span>
                            </span>
                            <div className="acl-chips">
                                {instances.map((inst) => {
                                    const active = allowedInstances.includes(inst.name);
                                    return (
                                        <button
                                            key={inst.name}
                                            type="button"
                                            className={`acl-chip${active ? " acl-chip--active" : ""}`}
                                            onClick={() => toggleAllowedInstance(inst.name)}
                                        >
                                            <span
                                                className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                                            />
                                            <span className="mono">{inst.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    ) : null}

                    <div className="settings-card">
                        <Switch
                            checked={gitWorktreeDefault}
                            onChange={setGitWorktreeDefault}
                            label="Default new sessions to isolated Git worktrees"
                            description="Automatically create a dedicated worktree branch per session."
                        />
                        {gitWorktreeDefault ? (
                            <div className="form-field" style={{ marginTop: 10 }}>
                                <label className="form-label" htmlFor="ps-base-ref">
                                    Base Branch / Ref
                                </label>
                                <Input
                                    id="ps-base-ref"
                                    size="sm"
                                    dir="ltr"
                                    placeholder="main"
                                    value={worktreeBaseRef}
                                    onChange={(e) => setWorktreeBaseRef(e.target.value)}
                                />
                            </div>
                        ) : null}
                    </div>

                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {formatApprovalProfileLabel(defaultApprovalProfile)} ·{" "}
                            {defaultExecutionMode}
                        </span>
                        <Button variant="primary" size="sm" type="submit" disabled={saving}>
                            {saving ? "Saving..." : "Save Project Settings"}
                        </Button>
                    </div>

                    <div className="danger-zone">
                        <button
                            type="button"
                            className="danger-zone-toggle"
                            aria-expanded={dangerOpen}
                            onClick={() => setDangerOpen((prev) => !prev)}
                        >
                            <ChevronRightIcon
                                size={12}
                                className={`chevron-rot${dangerOpen ? " chevron-rot--open" : ""}`}
                            />
                            <span>Danger Zone</span>
                        </button>
                        {dangerOpen ? (
                            <div className="danger-zone-body">
                                <span className="settings-muted">
                                    Remove this project configuration from DevShell Harness. Local
                                    files on disk are never deleted.
                                </span>
                                {confirmDelete ? (
                                    <div className="danger-confirm-row">
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            type="button"
                                            onClick={() => setConfirmDelete(false)}
                                        >
                                            Cancel
                                        </Button>
                                        <Button
                                            variant="danger"
                                            size="xs"
                                            type="button"
                                            disabled={saving}
                                            onClick={() => {
                                                void onDeleteProject(project.id).then(() => {
                                                    onDeleted?.();
                                                });
                                            }}
                                        >
                                            <TrashIcon size={12} />
                                            <span>Confirm Delete Project</span>
                                        </Button>
                                    </div>
                                ) : (
                                    <Button
                                        variant="danger"
                                        size="xs"
                                        type="button"
                                        onClick={() => setConfirmDelete(true)}
                                    >
                                        <TrashIcon size={12} />
                                        <span>Delete Project</span>
                                    </Button>
                                )}
                            </div>
                        ) : null}
                    </div>
                </form>
            ) : null}

            {subTab === "instructions" ? (
                <form className="settings-form" onSubmit={(e) => void handleSaveInstructions(e)}>
                    <div className="instructions-starter-row">
                        {STARTER_RULES.map((rule) => (
                            <button
                                key={rule.label}
                                type="button"
                                className="starter-rule-chip"
                                onClick={() =>
                                    setInstructions((prev) =>
                                        prev.trim().length === 0
                                            ? rule.snippet
                                            : `${prev.trimEnd()}\n${rule.snippet}`,
                                    )
                                }
                            >
                                <PlusIcon size={11} />
                                <span>{rule.label}</span>
                            </button>
                        ))}
                    </div>

                    <div className="form-field">
                        <label className="form-label" htmlFor="ps-instructions">
                            Project System Instructions (Markdown)
                        </label>
                        <Textarea
                            id="ps-instructions"
                            rows={10}
                            placeholder="Repository coding rules, architecture notes, test commands..."
                            value={instructions}
                            onChange={(e) => setInstructions(e.target.value)}
                        />
                    </div>

                    <div className="settings-form-actions">
                        <span className="settings-muted mono tabular-nums">
                            {instructions.length} chars · ~{approxTokens} tokens
                        </span>
                        <Button variant="primary" size="sm" type="submit" disabled={saving}>
                            {saving ? "Saving..." : "Save Instructions"}
                        </Button>
                    </div>
                </form>
            ) : null}

            {subTab === "memory" ? (
                <div className="settings-stack" data-testid="project-memory-panel">
                    <div className="memory-toolbar">
                        <Input
                            type="search"
                            size="sm"
                            aria-label="Search project memories"
                            placeholder="Filter project memories..."
                            value={memQuery}
                            onChange={(e) => setMemQuery(e.target.value)}
                        />
                        <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => setShowAddMem((prev) => !prev)}
                        >
                            <PlusIcon size={12} />
                            <span>{showAddMem ? "Close" : "Add Memory"}</span>
                        </Button>
                    </div>

                    {showAddMem ? (
                        <form
                            className="settings-card settings-form"
                            onSubmit={(e) => void handleAddMemory(e)}
                        >
                            <div className="form-row">
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pm-key">
                                        Key
                                    </label>
                                    <Input
                                        id="pm-key"
                                        size="sm"
                                        placeholder="repo.architecture"
                                        value={memKey}
                                        onChange={(e) => setMemKey(e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pm-title">
                                        Title
                                    </label>
                                    <Input
                                        id="pm-title"
                                        size="sm"
                                        placeholder="Workspace conventions"
                                        value={memTitle}
                                        onChange={(e) => setMemTitle(e.target.value)}
                                        required
                                    />
                                </div>
                            </div>
                            <div className="form-field">
                                <label className="form-label" htmlFor="pm-content">
                                    Content
                                </label>
                                <Textarea
                                    id="pm-content"
                                    rows={3}
                                    placeholder="Details persisted for agents working in this project..."
                                    value={memContent}
                                    onChange={(e) => setMemContent(e.target.value)}
                                    required
                                />
                            </div>
                            <div className="form-field">
                                <label className="form-label" htmlFor="pm-tags">
                                    Tags (comma separated)
                                </label>
                                <Input
                                    id="pm-tags"
                                    size="sm"
                                    placeholder="style, architecture"
                                    value={memTags}
                                    onChange={(e) => setMemTags(e.target.value)}
                                />
                            </div>
                            <div className="settings-form-actions">
                                <span className="settings-muted">
                                    Bound to project: {project.name}
                                </span>
                                <Button variant="primary" size="xs" type="submit" disabled={saving}>
                                    Save Project Memory
                                </Button>
                            </div>
                        </form>
                    ) : null}

                    {projectMemories.length === 0 ? (
                        <div className="empty-panel-state">
                            <BrainIcon size={16} />
                            <span>No project-scoped memories yet.</span>
                        </div>
                    ) : (
                        <div className="memory-card-list">
                            {projectMemories.map((mem) => (
                                <div key={mem.id} className="settings-card memory-card">
                                    <div className="memory-card-top">
                                        <div className="memory-card-title-row">
                                            <span className="memory-card-title">{mem.title}</span>
                                            <Badge variant="blue" size="xs">
                                                project
                                            </Badge>
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label={`Delete project memory ${mem.key}`}
                                            onClick={() => void onDeleteMemory(mem.id)}
                                        >
                                            <TrashIcon size={13} />
                                        </Button>
                                    </div>
                                    <div className="memory-card-key mono" dir="ltr">
                                        {mem.key}
                                    </div>
                                    <div className="memory-card-body">{mem.content}</div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            ) : null}

            {subTab === "automation" ? (
                <div className="settings-stack" data-testid="project-automation-panel">
                    <section className="settings-group">
                        <div className="sheet-pane-head">
                            <h4 className="settings-subhead">
                                Scheduled Runs ({projectSchedules.length})
                            </h4>
                            <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => setShowAddSchedule((prev) => !prev)}
                            >
                                <PlusIcon size={12} />
                                <span>{showAddSchedule ? "Close" : "Add Schedule"}</span>
                            </Button>
                        </div>

                        {showAddSchedule ? (
                            <form
                                className="settings-card settings-form"
                                onSubmit={(e) => void handleAddSchedule(e)}
                            >
                                <div className="form-row">
                                    <div className="form-field">
                                        <label className="form-label" htmlFor="sched-name">
                                            Schedule Name
                                        </label>
                                        <Input
                                            id="sched-name"
                                            size="sm"
                                            placeholder="Morning CI Audit"
                                            value={schedName}
                                            onChange={(e) => setSchedName(e.target.value)}
                                            required
                                        />
                                    </div>
                                    <div className="form-field">
                                        <label className="form-label" htmlFor="sched-cron">
                                            Cron Expression
                                        </label>
                                        <Input
                                            id="sched-cron"
                                            size="sm"
                                            dir="ltr"
                                            placeholder="0 9 * * 1-5"
                                            value={schedCron}
                                            onChange={(e) => setSchedCron(e.target.value)}
                                            required
                                        />
                                    </div>
                                </div>
                                <div className="form-field">
                                    <label className="form-label" htmlFor="sched-driver">
                                        Driver
                                    </label>
                                    <PopoverMenu
                                        id="sched-driver"
                                        ariaLabel="Schedule driver"
                                        value={schedDriver}
                                        options={driverOptions}
                                        onChange={setSchedDriver}
                                    />
                                </div>
                                <div className="form-field">
                                    <label className="form-label" htmlFor="sched-prompt">
                                        Prompt
                                    </label>
                                    <Textarea
                                        id="sched-prompt"
                                        rows={2}
                                        placeholder="Run tests and summarize any regressions..."
                                        value={schedPrompt}
                                        onChange={(e) => setSchedPrompt(e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="settings-form-actions">
                                    <span />
                                    <Button
                                        variant="primary"
                                        size="xs"
                                        type="submit"
                                        disabled={saving}
                                    >
                                        Save Schedule
                                    </Button>
                                </div>
                            </form>
                        ) : null}

                        {projectSchedules.length === 0 ? (
                            <div className="settings-card settings-muted">
                                No recurring schedules configured for this project.
                            </div>
                        ) : (
                            <div className="settings-list">
                                {projectSchedules.map((sched) => (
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
                                                    onClick={() => void onTriggerSchedule(sched.id)}
                                                >
                                                    <PlayIcon size={10} />
                                                    <span>Run now</span>
                                                </Button>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    aria-label={`Delete schedule ${sched.name}`}
                                                    onClick={() => void onDeleteSchedule(sched.id)}
                                                >
                                                    <TrashIcon size={12} />
                                                </Button>
                                            </div>
                                        </div>
                                        <div className="settings-muted">{sched.prompt}</div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    <section className="settings-group">
                        <h4 className="settings-subhead">Project Scripts ({scripts.length})</h4>
                        <form className="script-add-form" onSubmit={(e) => void handleAddScript(e)}>
                            <Input
                                size="sm"
                                aria-label="Script name"
                                placeholder="Test"
                                value={scriptName}
                                onChange={(e) => setScriptName(e.target.value)}
                            />
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label="Script command"
                                placeholder="pnpm test"
                                value={scriptCmd}
                                onChange={(e) => setScriptCmd(e.target.value)}
                            />
                            <Button
                                variant="secondary"
                                size="sm"
                                type="submit"
                                disabled={
                                    scriptName.trim().length === 0 || scriptCmd.trim().length === 0
                                }
                            >
                                <PlusIcon size={12} />
                                <span>Add</span>
                            </Button>
                        </form>

                        {scripts.length > 0 ? (
                            <div className="settings-list">
                                {scripts.map((script) => (
                                    <div key={script.id} className="settings-card">
                                        <div className="settings-card-row">
                                            <div className="settings-card-left">
                                                <TerminalIcon size={13} />
                                                <span className="settings-card-name">
                                                    {script.name}
                                                </span>
                                                <code className="mono settings-muted" dir="ltr">
                                                    {script.command}
                                                </code>
                                            </div>
                                            <div className="settings-card-actions">
                                                {onRunScript !== undefined ? (
                                                    <Button
                                                        variant="secondary"
                                                        size="xs"
                                                        onClick={() => onRunScript(script)}
                                                    >
                                                        <PlayIcon size={10} />
                                                        <span>Run</span>
                                                    </Button>
                                                ) : null}
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    aria-label={`Remove script ${script.name}`}
                                                    onClick={() =>
                                                        void handleRemoveScript(script.id)
                                                    }
                                                >
                                                    <TrashIcon size={12} />
                                                </Button>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : null}
                    </section>
                </div>
            ) : null}
        </div>
    );
}
