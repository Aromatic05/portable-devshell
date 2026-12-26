import type {
    ApprovalProfile,
    DirectoryBrowseResponse,
    DriverStatusEntry,
    ExecutionMode,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ModelDescriptor,
    PermissionRule,
    ProjectAttachedEnvironment,
    ProjectRecord,
    ProjectScriptRecord,
    ReasoningEffort,
    ScheduleRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
    formatApprovalProfileLabel,
    formatCompactNumber,
    formatDriverLabel,
    formatReasoningEffortLabel,
    formatRelativeTime,
    formatTimeShort,
    getMonogramTone,
    getProjectMonogram,
} from "../../lib/format.js";
import "../../styles/settings.css";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    BrainIcon,
    ChevronUpIcon,
    ClockIcon,
    FolderIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    ServerIcon,
    ShieldIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export type ProjectSettingsSectionId =
    "general" | "instructions" | "memory" | "permissions" | "automation" | "danger";

export type ProjectSettingsSubTab = ProjectSettingsSectionId;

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
    attachedEnvironments?: readonly ProjectAttachedEnvironment[] | null;
    gitWorktreeDefault?: boolean;
    worktreeBaseRef?: string | null;
    instructions?: string | null;
    approvalRules?: readonly PermissionRule[] | null;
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
    activeSection?: ProjectSettingsSectionId;
    hideHero?: boolean;
    omitTestId?: boolean;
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
    onBrowseDirectories?: (instance: string, path?: string) => Promise<DirectoryBrowseResponse>;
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

const REASONING_EFFORT_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit", description: "Use driver default" },
    { value: "none", label: "None", description: "Disable extended reasoning" },
    { value: "low", label: "Low", description: "Fast light reasoning" },
    { value: "medium", label: "Medium", description: "Balanced depth and latency" },
    { value: "high", label: "High", description: "Deeper multi-step reasoning" },
    { value: "xhigh", label: "Extra High", description: "Extended reasoning budget" },
    { value: "max", label: "Max", description: "Maximum reasoning depth" },
];

const RULE_ACTION_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "allow", label: "Allow", description: "Auto-approve matching calls" },
    { value: "deny", label: "Deny", description: "Block matching calls" },
];

const APPROVAL_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit (Global Default)", description: "Use global workspace default" },
    { value: "plan", label: "Plan", description: "Read-only planning" },
    { value: "supervised", label: "Supervised", description: "Approve writes & commands" },
    {
        value: "workspace-auto",
        label: "Workspace Auto",
        description: "Auto-allow workspace edits",
    },
    { value: "full-auto", label: "Full Access", description: "Unattended full access" },
];

const EXEC_MODE_OPTIONS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit", description: "Use global workspace default" },
    { value: "local-hybrid", label: "Hybrid", description: "Native CLI + DevShell tools" },
    {
        value: "devshell-strict",
        label: "Full DevShell",
        description: "Disable CLI FS/shell builtins",
    },
    { value: "devshell-disabled", label: "Off", description: "Disable DevShell tools" },
];

const CUSTOM_INSTANCE_VALUE = "__custom__";

function formatExecutionModeLabel(mode: ExecutionMode | ""): string {
    switch (mode) {
        case "local-hybrid":
            return "Hybrid";
        case "devshell-strict":
            return "Full DevShell";
        case "devshell-disabled":
            return "Off";
        case "":
            return "Inherit";
    }
}

function deriveAttachedEnvironments(target: ProjectRecord): ProjectAttachedEnvironment[] {
    if (target.attachedEnvironments !== undefined) {
        return target.attachedEnvironments.map((env) => ({ ...env }));
    }
    if (target.allowedInstances !== undefined && target.allowedInstances.length > 0) {
        return target.allowedInstances
            .filter((instName) => instName !== target.target.instance)
            .map((instName) => ({ instance: instName }));
    }
    return [];
}

function pickInitialAttachInstance(
    instances: readonly InstanceStatusEntry[],
    primaryInstance: string,
): string {
    const remote = instances.find((inst) => inst.name !== primaryInstance);
    if (remote !== undefined) {
        return remote.name;
    }
    return instances[0]?.name ?? CUSTOM_INSTANCE_VALUE;
}

function findFirstEnabledDriver(
    drivers: readonly DriverStatusEntry[],
): DriverStatusEntry | undefined {
    return drivers.find((entry) => entry.config.enabled) ?? drivers[0];
}

function collectDriverModels(entry?: DriverStatusEntry): readonly ModelDescriptor[] {
    if (entry === undefined) {
        return [];
    }
    const seen = new Set<string>();
    const list: ModelDescriptor[] = [];
    if (entry.models !== undefined) {
        for (const model of entry.models) {
            if (!seen.has(model.id)) {
                seen.add(model.id);
                list.push(model);
            }
        }
    }
    if (entry.config.models !== undefined) {
        for (const modelId of entry.config.models) {
            const trimmed = modelId.trim();
            if (trimmed.length > 0 && !seen.has(trimmed)) {
                seen.add(trimmed);
                list.push({ id: trimmed, isCustom: true });
            }
        }
    }
    if (entry.config.model !== undefined && entry.config.model.trim().length > 0) {
        const trimmed = entry.config.model.trim();
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            list.push({ id: trimmed, isDefault: true });
        }
    }
    return list;
}

export function ProjectSettingsEditor({
    project,
    initialSubTab = "general",
    activeSection,
    hideHero = false,
    omitTestId = false,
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
    onBrowseDirectories,
    onDeleted,
}: ProjectSettingsEditorProps) {
    const currentSection: ProjectSettingsSectionId = activeSection ?? initialSubTab;
    const firstEnabledDriverId = findFirstEnabledDriver(drivers)?.config.id ?? "";

    // General & Runtime fields
    const [name, setName] = useState(project.name);
    const [instance, setInstance] = useState(project.target.instance);
    const [path, setPath] = useState(project.target.path);
    const [defaultDriverId, setDefaultDriverId] = useState(project.defaultDriverInstanceId ?? "");
    const [defaultModel, setDefaultModel] = useState(project.defaultModel ?? "");
    const [defaultApprovalProfile, setDefaultApprovalProfile] = useState<ApprovalProfile | "">(
        project.defaultApprovalProfile ?? "",
    );
    const [defaultExecutionMode, setDefaultExecutionMode] = useState<ExecutionMode | "">(
        project.defaultExecutionMode ?? "",
    );
    const [defaultReasoningEffort, setDefaultReasoningEffort] = useState<ReasoningEffort | "">(
        project.defaultReasoningEffort ?? "",
    );
    const [gitWorktreeDefault, setGitWorktreeDefault] = useState(
        project.gitWorktreeDefault ?? false,
    );
    const [worktreeBaseRef, setWorktreeBaseRef] = useState(project.worktreeBaseRef ?? "");

    // Permissions & Attached Environments fields
    const [attachedEnvironments, setAttachedEnvironments] = useState<ProjectAttachedEnvironment[]>(
        () => deriveAttachedEnvironments(project),
    );
    const [attachInstanceChoice, setAttachInstanceChoice] = useState<string>(() =>
        pickInitialAttachInstance(instances, project.target.instance),
    );
    const [attachCustomInstance, setAttachCustomInstance] = useState("");
    const [attachWorkspace, setAttachWorkspace] = useState("");
    const [attachLabel, setAttachLabel] = useState("");
    const [browseOpen, setBrowseOpen] = useState(false);
    const [browseLoading, setBrowseLoading] = useState(false);
    const [browseError, setBrowseError] = useState<string | undefined>(undefined);
    const [browseResult, setBrowseResult] = useState<DirectoryBrowseResponse | undefined>(
        undefined,
    );
    const [approvalRules, setApprovalRules] = useState<PermissionRule[]>(() => [
        ...(project.approvalRules ?? []),
    ]);
    const [ruleAction, setRuleAction] = useState<"allow" | "deny">("allow");
    const [ruleToolName, setRuleToolName] = useState("");
    const [rulePattern, setRulePattern] = useState("");
    const [ruleLabel, setRuleLabel] = useState("");

    // Instructions
    const [instructions, setInstructions] = useState(project.instructions ?? "");

    // Project Memory form & inline edit state
    const [memQuery, setMemQuery] = useState("");
    const [showAddMem, setShowAddMem] = useState(false);
    const [memKey, setMemKey] = useState("");
    const [memTitle, setMemTitle] = useState("");
    const [memContent, setMemContent] = useState("");
    const [memTags, setMemTags] = useState("");
    const [editingMemId, setEditingMemId] = useState<string | undefined>(undefined);
    const [editMemTitle, setEditMemTitle] = useState("");
    const [editMemContent, setEditMemContent] = useState("");
    const [editMemTags, setEditMemTags] = useState("");

    // Schedules & Scripts
    const [showAddSchedule, setShowAddSchedule] = useState(false);
    const [schedName, setSchedName] = useState("");
    const [schedCron, setSchedCron] = useState("0 9 * * 1-5");
    const [schedPrompt, setSchedPrompt] = useState("");
    const [schedDriver, setSchedDriver] = useState(
        project.defaultDriverInstanceId ?? firstEnabledDriverId,
    );

    const [scriptName, setScriptName] = useState("");
    const [scriptCmd, setScriptCmd] = useState("");
    const [scripts, setScripts] = useState<ProjectScriptRecord[]>(() => [
        ...(project.scripts ?? []),
    ]);

    // Danger Zone
    const [confirmDelete, setConfirmDelete] = useState(false);

    // Status & dirty tracking (prevent background WS updates from wiping active edits)
    const [saving, setSaving] = useState(false);
    const [savedHint, setSavedHint] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const [generalDirty, setGeneralDirty] = useState(false);
    const [instructionsDirty, setInstructionsDirty] = useState(false);

    const syncedProjectIdRef = useRef(project.id);
    const generalDirtyRef = useRef(false);
    const instructionsDirtyRef = useRef(false);
    const savingRef = useRef(false);
    savingRef.current = saving;

    const markGeneralDirty = (): void => {
        generalDirtyRef.current = true;
        setGeneralDirty(true);
        setSavedHint(undefined);
    };

    const markInstructionsDirty = (): void => {
        instructionsDirtyRef.current = true;
        setInstructionsDirty(true);
        setSavedHint(undefined);
    };

    const resetGeneralFromProject = (target: ProjectRecord): void => {
        setName(target.name);
        setInstance(target.target.instance);
        setPath(target.target.path);
        setDefaultDriverId(target.defaultDriverInstanceId ?? "");
        setDefaultModel(target.defaultModel ?? "");
        setDefaultApprovalProfile(target.defaultApprovalProfile ?? "");
        setDefaultExecutionMode(target.defaultExecutionMode ?? "");
        setDefaultReasoningEffort(target.defaultReasoningEffort ?? "");
        setGitWorktreeDefault(target.gitWorktreeDefault ?? false);
        setWorktreeBaseRef(target.worktreeBaseRef ?? "");
        generalDirtyRef.current = false;
        setGeneralDirty(false);
    };

    const resetInstructionsFromProject = (target: ProjectRecord): void => {
        setInstructions(target.instructions ?? "");
        instructionsDirtyRef.current = false;
        setInstructionsDirty(false);
    };

    // Sync persisted project fields ONLY when project.id changes or when section is clean
    useEffect(() => {
        const isDifferentProject = syncedProjectIdRef.current !== project.id;
        if (isDifferentProject) {
            syncedProjectIdRef.current = project.id;
            resetGeneralFromProject(project);
            resetInstructionsFromProject(project);
            setAttachedEnvironments(deriveAttachedEnvironments(project));
            setAttachInstanceChoice(pickInitialAttachInstance(instances, project.target.instance));
            setAttachCustomInstance("");
            setAttachWorkspace("");
            setAttachLabel("");
            setBrowseOpen(false);
            setBrowseError(undefined);
            setBrowseResult(undefined);
            setApprovalRules([...(project.approvalRules ?? [])]);
            setScripts([...(project.scripts ?? [])]);

            setMemQuery("");
            setShowAddMem(false);
            setMemKey("");
            setMemTitle("");
            setMemContent("");
            setMemTags("");
            setEditingMemId(undefined);
            setEditMemTitle("");
            setEditMemContent("");
            setEditMemTags("");

            setShowAddSchedule(false);
            setSchedName("");
            setSchedCron("0 9 * * 1-5");
            setSchedPrompt("");
            setSchedDriver(project.defaultDriverInstanceId ?? firstEnabledDriverId);

            setScriptName("");
            setScriptCmd("");

            setRuleAction("allow");
            setRuleToolName("");
            setRulePattern("");
            setRuleLabel("");

            setConfirmDelete(false);
            setSavedHint(undefined);
            setError(undefined);
            return;
        }

        if (!generalDirtyRef.current) {
            resetGeneralFromProject(project);
        }
        if (!instructionsDirtyRef.current) {
            resetInstructionsFromProject(project);
        }
        if (!savingRef.current) {
            setAttachedEnvironments(deriveAttachedEnvironments(project));
            setApprovalRules([...(project.approvalRules ?? [])]);
            setScripts([...(project.scripts ?? [])]);
        }
    }, [project, firstEnabledDriverId]);

    const projectMemories = useMemo(() => {
        const needle = memQuery.trim().toLowerCase();
        return memories
            .filter((mem) => mem.projectId === project.id)
            .filter((mem) => {
                if (needle.length === 0) return true;
                return `${mem.key} ${mem.title} ${mem.content} ${mem.tags.join(" ")} ${mem.sourceThreadPath ?? ""}`
                    .toLowerCase()
                    .includes(needle);
            })
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }, [memories, project.id, memQuery]);

    const projectSchedules = useMemo(
        () => schedules.filter((s) => s.projectId === project.id),
        [schedules, project.id],
    );

    const effectiveDriver = useMemo(() => {
        if (defaultDriverId.length > 0) {
            const matched = drivers.find((entry) => entry.config.id === defaultDriverId);
            if (matched !== undefined) {
                return matched;
            }
        }
        return findFirstEnabledDriver(drivers);
    }, [defaultDriverId, drivers]);

    const availableModels = useMemo(() => collectDriverModels(effectiveDriver), [effectiveDriver]);

    const modelPlaceholder =
        availableModels[0]?.id ?? effectiveDriver?.config.model ?? "Inherit driver default";

    const modelMenuOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            { value: "", label: "Inherit driver default" },
            ...availableModels.map((m) => {
                const descParts: string[] = [];
                if (m.contextWindow !== undefined) {
                    descParts.push(`${formatCompactNumber(m.contextWindow)} ctx`);
                }
                if (m.reasoningLevels !== undefined && m.reasoningLevels.length > 0) {
                    descParts.push(`${m.reasoningLevels.length} reasoning levels`);
                }
                if (m.supportsVision === true) {
                    descParts.push("Vision");
                }
                if (m.isCustom === true) {
                    descParts.push("Custom");
                }
                return {
                    value: m.id,
                    label: m.label ?? m.id,
                    description:
                        descParts.length > 0
                            ? descParts.join(" · ")
                            : m.label !== undefined && m.label !== m.id
                              ? m.id
                              : undefined,
                };
            }),
        ];
        return opts;
    }, [availableModels]);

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
        const enabledFirst = [...drivers].sort((a, b) => {
            if (a.config.enabled !== b.config.enabled) {
                return a.config.enabled ? -1 : 1;
            }
            return 0;
        });
        const firstEnabled = findFirstEnabledDriver(drivers);
        const opts: PopoverMenuOption[] = [
            {
                value: "",
                label: "Auto (Workspace default)",
                description:
                    firstEnabled !== undefined
                        ? `Defaults to ${firstEnabled.config.name}`
                        : undefined,
            },
            ...enabledFirst.map((entry) => ({
                value: entry.config.id,
                label: entry.config.name,
                description: entry.config.enabled
                    ? formatDriverLabel(entry.config.driver)
                    : `${formatDriverLabel(entry.config.driver)} · Disabled`,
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

    const instanceByName = useMemo(
        () => new Map(instances.map((inst) => [inst.name, inst])),
        [instances],
    );

    const attachInstanceOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = instances.map((inst) => {
            const isPrimary = inst.name === project.target.instance;
            const statusText = inst.ready ? "Ready" : "Offline";
            const descParts = [statusText];
            if (isPrimary) {
                descParts.push("Primary");
            }
            if (inst.homeDirectory !== undefined && inst.homeDirectory.length > 0) {
                descParts.push(inst.homeDirectory);
            }
            return {
                value: inst.name,
                label: inst.name,
                description: descParts.join(" · "),
                icon: (
                    <span
                        className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                    />
                ),
            };
        });
        opts.push({
            value: CUSTOM_INSTANCE_VALUE,
            label: "Custom instance…",
            description: "Type any DevShell instance name",
        });
        return opts;
    }, [instances, project.target.instance]);

    const useCustomAttachInstance =
        instances.length === 0 || attachInstanceChoice === CUSTOM_INSTANCE_VALUE;
    const resolvedAttachInstance = useCustomAttachInstance
        ? attachCustomInstance.trim()
        : attachInstanceChoice.trim();
    const selectedAttachInstanceEntry =
        resolvedAttachInstance.length > 0 ? instanceByName.get(resolvedAttachInstance) : undefined;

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
                defaultApprovalProfile:
                    defaultApprovalProfile === "" ? null : defaultApprovalProfile,
                defaultExecutionMode: defaultExecutionMode !== "" ? defaultExecutionMode : null,
                defaultReasoningEffort:
                    defaultReasoningEffort !== "" ? defaultReasoningEffort : null,
                gitWorktreeDefault,
                worktreeBaseRef: worktreeBaseRef.trim().length > 0 ? worktreeBaseRef.trim() : null,
            });
            generalDirtyRef.current = false;
            setGeneralDirty(false);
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
            instructionsDirtyRef.current = false;
            setInstructionsDirty(false);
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
            setSavedHint("Project memory saved");
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleStartEditMemory = (mem: MemoryRecord): void => {
        setEditingMemId(mem.id);
        setEditMemTitle(mem.title);
        setEditMemContent(mem.content);
        setEditMemTags(mem.tags.join(", "));
        setError(undefined);
    };

    const handleSaveEditMemory = async (mem: MemoryRecord, event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (editMemTitle.trim().length === 0 || editMemContent.trim().length === 0) {
            setError("Memory title and content are required.");
            return;
        }
        setSaving(true);
        setError(undefined);
        try {
            await onUpsertMemory({
                scope: mem.scope,
                projectId: project.id,
                key: mem.key,
                title: editMemTitle.trim(),
                content: editMemContent.trim(),
                tags: editMemTags
                    .split(",")
                    .map((t) => t.trim())
                    .filter((t) => t.length > 0),
            });
            setEditingMemId(undefined);
            setSavedHint("Memory updated");
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleDeleteMemorySafe = async (memoryId: string): Promise<void> => {
        setError(undefined);
        try {
            await onDeleteMemory(memoryId);
            if (editingMemId === memoryId) {
                setEditingMemId(undefined);
            }
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleAddApprovalRule = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        const trimmedTool = ruleToolName.trim();
        if (trimmedTool.length === 0) {
            setError("Tool name is required for a permission rule.");
            return;
        }
        const newRule: PermissionRule = {
            id: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            scope: "project",
            projectId: project.id,
            toolName: trimmedTool,
            ...(rulePattern.trim().length > 0 ? { pattern: rulePattern.trim() } : {}),
            action: ruleAction,
            ...(ruleLabel.trim().length > 0 ? { label: ruleLabel.trim() } : {}),
            createdAt: new Date().toISOString(),
        };
        const previousRules = approvalRules;
        const nextRules = [...approvalRules, newRule];
        setApprovalRules(nextRules);
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                approvalRules: nextRules,
            });
            setRuleToolName("");
            setRulePattern("");
            setRuleLabel("");
            setSavedHint("Permission rule added");
        } catch (err: unknown) {
            setApprovalRules(previousRules);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleRevokeApprovalRule = async (ruleId: string): Promise<void> => {
        const previousRules = approvalRules;
        const nextRules = approvalRules.filter((rule) => rule.id !== ruleId);
        setApprovalRules(nextRules);
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                approvalRules: nextRules.length > 0 ? nextRules : null,
            });
            setSavedHint("Permission rule revoked");
        } catch (err: unknown) {
            setApprovalRules(previousRules);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handlePersistAttachedEnvironments = async (
        nextAttached: ProjectAttachedEnvironment[],
        successMessage: string,
    ): Promise<void> => {
        const previousAttached = attachedEnvironments;
        setAttachedEnvironments(nextAttached);
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                attachedEnvironments: nextAttached.length > 0 ? nextAttached : null,
                ...(nextAttached.length === 0 && (project.allowedInstances?.length ?? 0) > 0
                    ? { allowedInstances: null }
                    : {}),
            });
            setSavedHint(successMessage);
        } catch (err: unknown) {
            setAttachedEnvironments(previousAttached);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleAttachEnvironment = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        const targetInstance = resolvedAttachInstance;
        if (targetInstance.length === 0) {
            setError("Select or enter a DevShell instance name to attach.");
            return;
        }
        const trimmedWorkspace = attachWorkspace.trim();
        const trimmedLabel = attachLabel.trim();

        if (
            targetInstance === project.target.instance &&
            (trimmedWorkspace.length === 0 || trimmedWorkspace === project.target.path)
        ) {
            setError(
                "Primary workspace is already attached. Choose another instance or a different remote workspace path.",
            );
            return;
        }

        const isDuplicate = attachedEnvironments.some(
            (env) => env.instance === targetInstance && (env.workspace ?? "") === trimmedWorkspace,
        );
        if (isDuplicate) {
            setError("That environment is already attached to this project.");
            return;
        }

        const nextEnv: ProjectAttachedEnvironment = {
            instance: targetInstance,
            ...(trimmedWorkspace.length > 0 ? { workspace: trimmedWorkspace } : {}),
            ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
        };
        await handlePersistAttachedEnvironments(
            [...attachedEnvironments, nextEnv],
            "Environment attached",
        );
        setAttachWorkspace("");
        setAttachLabel("");
        if (useCustomAttachInstance) {
            setAttachCustomInstance("");
        }
        setBrowseOpen(false);
        setBrowseError(undefined);
    };

    const handleRemoveAttachedEnvironment = (index: number): void => {
        const next = attachedEnvironments.filter((_, idx) => idx !== index);
        void handlePersistAttachedEnvironments(
            next,
            next.length === 0
                ? "Attached environments cleared (single-environment mode)"
                : "Environment removed",
        );
    };

    const handleClearAttachedEnvironments = (): void => {
        void handlePersistAttachedEnvironments(
            [],
            "Attached environments cleared (single-environment mode)",
        );
    };

    const handleBrowseRemoteDirectories = async (targetPath?: string): Promise<void> => {
        if (onBrowseDirectories === undefined || resolvedAttachInstance.length === 0) {
            return;
        }
        setBrowseOpen(true);
        setBrowseLoading(true);
        setBrowseError(undefined);
        try {
            const response = await onBrowseDirectories(resolvedAttachInstance, targetPath);
            setBrowseResult(response);
        } catch (err: unknown) {
            setBrowseError(err instanceof Error ? err.message : String(err));
        } finally {
            setBrowseLoading(false);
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
        setSavedHint(undefined);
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
            setSavedHint("Schedule saved");
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleToggleSchedule = async (sched: ScheduleRecord, enabled: boolean): Promise<void> => {
        setError(undefined);
        try {
            await onUpsertSchedule({
                id: sched.id,
                projectId: sched.projectId,
                name: sched.name,
                cronExpr: sched.cronExpr,
                prompt: sched.prompt,
                driverInstanceId: sched.driverInstanceId,
                enabled,
            });
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleTriggerScheduleSafe = async (scheduleId: string): Promise<void> => {
        setError(undefined);
        try {
            await onTriggerSchedule(scheduleId);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleDeleteScheduleSafe = async (scheduleId: string): Promise<void> => {
        setError(undefined);
        try {
            await onDeleteSchedule(scheduleId);
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleAddScript = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (scriptName.trim().length === 0 || scriptCmd.trim().length === 0) {
            return;
        }
        const previousScripts = scripts;
        const nextScripts: ProjectScriptRecord[] = [
            ...scripts,
            {
                id: `scr-${Date.now().toString(36)}`,
                name: scriptName.trim(),
                command: scriptCmd.trim(),
            },
        ];
        setScripts(nextScripts);
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                scripts: nextScripts,
            });
            setScriptName("");
            setScriptCmd("");
            setSavedHint("Script added");
        } catch (err: unknown) {
            setScripts(previousScripts);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleRemoveScript = async (scriptId: string): Promise<void> => {
        const previousScripts = scripts;
        const nextScripts = scripts.filter((s) => s.id !== scriptId);
        setScripts(nextScripts);
        setSaving(true);
        setError(undefined);
        setSavedHint(undefined);
        try {
            await onUpdateProject({
                projectId: project.id,
                scripts: nextScripts,
            });
            setSavedHint("Script removed");
        } catch (err: unknown) {
            setScripts(previousScripts);
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleConfirmDeleteProject = async (): Promise<void> => {
        setSaving(true);
        setError(undefined);
        try {
            await onDeleteProject(project.id);
            onDeleted?.();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const tone = getMonogramTone(name || project.name);
    const approxTokens = Math.ceil(instructions.length / 4);

    return (
        <div
            className="project-settings-editor"
            data-testid={omitTestId ? undefined : "project-settings-editor"}
        >
            {!hideHero ? (
                <div className="project-settings-hero">
                    <span
                        className={`project-monogram project-monogram--lg project-monogram--${tone}`}
                    >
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
            ) : savedHint !== undefined ? (
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Badge variant="emerald" size="xs">
                        {savedHint}
                    </Badge>
                </div>
            ) : null}

            {error !== undefined ? (
                <div className="form-error" role="alert">
                    {error}
                </div>
            ) : null}

            {currentSection === "general" ? (
                <form className="settings-form" onSubmit={(e) => void handleSaveGeneral(e)}>
                    <div id="project-identity" className="settings-card">
                        <div className="form-row">
                            <div className="form-field">
                                <label className="form-label" htmlFor="ps-name">
                                    Project Name
                                </label>
                                <Input
                                    id="ps-name"
                                    size="sm"
                                    value={name}
                                    onChange={(e) => {
                                        markGeneralDirty();
                                        setName(e.target.value);
                                    }}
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
                                    onChange={(val) => {
                                        markGeneralDirty();
                                        setInstance(val);
                                    }}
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
                                onChange={(e) => {
                                    markGeneralDirty();
                                    setPath(e.target.value);
                                }}
                                required
                            />
                        </div>
                    </div>

                    <div id="project-default-model" className="settings-card">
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
                                    onChange={(val) => {
                                        markGeneralDirty();
                                        setDefaultDriverId(val);
                                    }}
                                />
                            </div>
                            <div className="form-field">
                                <label className="form-label" htmlFor="ps-model">
                                    Default Model
                                </label>
                                <div className="model-input-combo">
                                    <Input
                                        id="ps-model"
                                        size="sm"
                                        dir="ltr"
                                        placeholder={modelPlaceholder}
                                        value={defaultModel}
                                        onChange={(e) => {
                                            markGeneralDirty();
                                            setDefaultModel(e.target.value);
                                        }}
                                    />
                                    {availableModels.length > 6 ? (
                                        <PopoverMenu
                                            ariaLabel="Pick model from driver"
                                            value={defaultModel}
                                            options={modelMenuOptions}
                                            placeholder="Pick discovered model..."
                                            searchable
                                            searchPlaceholder="Filter models..."
                                            onChange={(val) => {
                                                markGeneralDirty();
                                                setDefaultModel(val);
                                            }}
                                        />
                                    ) : availableModels.length > 0 ? (
                                        <div className="model-quick-chips">
                                            {availableModels.map((m) => {
                                                const active = defaultModel === m.id;
                                                return (
                                                    <button
                                                        key={m.id}
                                                        type="button"
                                                        className={`model-quick-chip${active ? " model-quick-chip--active" : ""}`}
                                                        onClick={() => {
                                                            markGeneralDirty();
                                                            setDefaultModel(m.id);
                                                        }}
                                                    >
                                                        <span>{m.label ?? m.id}</span>
                                                        {m.contextWindow !== undefined ? (
                                                            <span className="tabular-nums">
                                                                {formatCompactNumber(
                                                                    m.contextWindow,
                                                                )}
                                                            </span>
                                                        ) : null}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        </div>

                        <div className="form-row">
                            <div id="project-approval-profile" className="form-field">
                                <label className="form-label" htmlFor="ps-approval">
                                    Default Approval Profile
                                </label>
                                <PopoverMenu
                                    id="ps-approval"
                                    ariaLabel="Default Approval Profile"
                                    value={defaultApprovalProfile}
                                    options={APPROVAL_OPTIONS}
                                    onChange={(val) => {
                                        markGeneralDirty();
                                        setDefaultApprovalProfile(val as ApprovalProfile | "");
                                    }}
                                />
                            </div>
                            <div id="project-execution-mode" className="form-field">
                                <label className="form-label" htmlFor="ps-exec-mode">
                                    Default Execution Mode
                                </label>
                                <PopoverMenu
                                    id="ps-exec-mode"
                                    ariaLabel="Default Execution Mode"
                                    value={defaultExecutionMode}
                                    options={EXEC_MODE_OPTIONS}
                                    onChange={(val) => {
                                        markGeneralDirty();
                                        setDefaultExecutionMode(val as ExecutionMode | "");
                                    }}
                                />
                            </div>
                        </div>

                        <div id="project-reasoning-effort" className="form-field">
                            <label className="form-label" htmlFor="ps-reasoning-effort">
                                Default Reasoning Effort
                            </label>
                            <PopoverMenu
                                id="ps-reasoning-effort"
                                ariaLabel="Default Reasoning Effort"
                                value={defaultReasoningEffort}
                                options={REASONING_EFFORT_OPTIONS}
                                onChange={(val) => {
                                    markGeneralDirty();
                                    setDefaultReasoningEffort(val as ReasoningEffort | "");
                                }}
                            />
                        </div>
                    </div>

                    <div id="project-worktree" className="settings-card">
                        <Switch
                            checked={gitWorktreeDefault}
                            onChange={(checked) => {
                                markGeneralDirty();
                                setGitWorktreeDefault(checked);
                            }}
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
                                    onChange={(e) => {
                                        markGeneralDirty();
                                        setWorktreeBaseRef(e.target.value);
                                    }}
                                />
                            </div>
                        ) : null}
                    </div>

                    <div className="settings-form-actions">
                        <span className="settings-muted">
                            {defaultApprovalProfile === ""
                                ? "Inherit"
                                : formatApprovalProfileLabel(defaultApprovalProfile)}{" "}
                            · {formatExecutionModeLabel(defaultExecutionMode)}
                            {defaultReasoningEffort !== ""
                                ? ` · ${formatReasoningEffortLabel(defaultReasoningEffort)}`
                                : ""}
                        </span>
                        <div className="settings-card-actions">
                            {generalDirty ? (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => resetGeneralFromProject(project)}
                                >
                                    Reset
                                </Button>
                            ) : null}
                            <Button variant="primary" size="sm" type="submit" disabled={saving}>
                                {saving ? "Saving..." : "Save Project Settings"}
                            </Button>
                        </div>
                    </div>
                </form>
            ) : null}

            {currentSection === "instructions" ? (
                <form
                    id="project-instructions"
                    className="settings-form"
                    onSubmit={(e) => void handleSaveInstructions(e)}
                >
                    <div className="instructions-starter-row">
                        {STARTER_RULES.map((rule) => (
                            <button
                                key={rule.label}
                                type="button"
                                className="starter-rule-chip"
                                onClick={() => {
                                    markInstructionsDirty();
                                    setInstructions((prev) =>
                                        prev.trim().length === 0
                                            ? rule.snippet
                                            : `${prev.trimEnd()}\n${rule.snippet}`,
                                    );
                                }}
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
                            rows={11}
                            placeholder="Repository coding rules, architecture notes, test commands..."
                            value={instructions}
                            onChange={(e) => {
                                markInstructionsDirty();
                                setInstructions(e.target.value);
                            }}
                        />
                    </div>

                    <div className="settings-form-actions">
                        <span className="settings-muted mono tabular-nums">
                            {instructions.length} chars · ~{approxTokens} tokens
                        </span>
                        <div className="settings-card-actions">
                            {instructionsDirty ? (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => resetInstructionsFromProject(project)}
                                >
                                    Reset
                                </Button>
                            ) : null}
                            <Button variant="primary" size="sm" type="submit" disabled={saving}>
                                {saving ? "Saving..." : "Save Instructions"}
                            </Button>
                        </div>
                    </div>
                </form>
            ) : null}

            {currentSection === "memory" ? (
                <div
                    id="project-memory-section"
                    className="settings-stack"
                    data-testid="project-memory-panel"
                >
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
                            {projectMemories.map((mem) => {
                                const isEditing = editingMemId === mem.id;
                                return (
                                    <div key={mem.id} className="settings-card memory-card">
                                        {isEditing ? (
                                            <form
                                                className="settings-form"
                                                onSubmit={(e) => void handleSaveEditMemory(mem, e)}
                                            >
                                                <div className="memory-card-key mono" dir="ltr">
                                                    {mem.key}
                                                </div>
                                                <div className="form-field">
                                                    <label
                                                        className="form-label"
                                                        htmlFor={`edit-mem-title-${mem.id}`}
                                                    >
                                                        Title
                                                    </label>
                                                    <Input
                                                        id={`edit-mem-title-${mem.id}`}
                                                        size="sm"
                                                        value={editMemTitle}
                                                        onChange={(e) =>
                                                            setEditMemTitle(e.target.value)
                                                        }
                                                        required
                                                    />
                                                </div>
                                                <div className="form-field">
                                                    <label
                                                        className="form-label"
                                                        htmlFor={`edit-mem-content-${mem.id}`}
                                                    >
                                                        Content
                                                    </label>
                                                    <Textarea
                                                        id={`edit-mem-content-${mem.id}`}
                                                        rows={3}
                                                        value={editMemContent}
                                                        onChange={(e) =>
                                                            setEditMemContent(e.target.value)
                                                        }
                                                        required
                                                    />
                                                </div>
                                                <div className="form-field">
                                                    <label
                                                        className="form-label"
                                                        htmlFor={`edit-mem-tags-${mem.id}`}
                                                    >
                                                        Tags (comma separated)
                                                    </label>
                                                    <Input
                                                        id={`edit-mem-tags-${mem.id}`}
                                                        size="sm"
                                                        value={editMemTags}
                                                        onChange={(e) =>
                                                            setEditMemTags(e.target.value)
                                                        }
                                                    />
                                                </div>
                                                <div className="settings-form-actions">
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        type="button"
                                                        onClick={() => setEditingMemId(undefined)}
                                                    >
                                                        Cancel
                                                    </Button>
                                                    <Button
                                                        variant="primary"
                                                        size="xs"
                                                        type="submit"
                                                        disabled={saving}
                                                    >
                                                        Save Changes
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
                                                        <Badge variant="blue" size="xs">
                                                            project
                                                        </Badge>
                                                    </div>
                                                    <div className="settings-card-actions">
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Edit project memory ${mem.key}`}
                                                            title="Edit memory"
                                                            onClick={() =>
                                                                handleStartEditMemory(mem)
                                                            }
                                                        >
                                                            <PencilIcon size={12} />
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Delete project memory ${mem.key}`}
                                                            title="Delete memory"
                                                            onClick={() =>
                                                                void handleDeleteMemorySafe(mem.id)
                                                            }
                                                        >
                                                            <TrashIcon size={13} />
                                                        </Button>
                                                    </div>
                                                </div>
                                                <div className="memory-card-key mono" dir="ltr">
                                                    {mem.key}
                                                </div>
                                                <div className="memory-card-body">
                                                    {mem.content}
                                                </div>
                                                {mem.tags.length > 0 ||
                                                mem.sourceThreadPath !== undefined ? (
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
                                                ) : null}
                                            </>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            ) : null}

            {currentSection === "permissions" ? (
                <div className="settings-stack" data-testid="project-permissions-panel">
                    <section id="project-approval-rules" className="settings-group">
                        <div>
                            <h3 className="settings-section-title">
                                Permission Rules ({approvalRules.length})
                            </h3>
                            <div className="settings-section-sub">
                                Persistent allow and deny rules applied to tool calls in this
                                project. Deny rules always take precedence.
                            </div>
                        </div>

                        <form
                            className="settings-card settings-form"
                            onSubmit={(e) => void handleAddApprovalRule(e)}
                        >
                            <div className="permission-rule-form-grid">
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pr-action">
                                        Action
                                    </label>
                                    <PopoverMenu
                                        id="pr-action"
                                        ariaLabel="Permission rule action"
                                        value={ruleAction}
                                        options={RULE_ACTION_OPTIONS}
                                        onChange={(val) => setRuleAction(val as "allow" | "deny")}
                                    />
                                </div>
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pr-tool">
                                        Tool Name
                                    </label>
                                    <Input
                                        id="pr-tool"
                                        size="sm"
                                        dir="ltr"
                                        placeholder="ds_bash_run or *"
                                        value={ruleToolName}
                                        onChange={(e) => setRuleToolName(e.target.value)}
                                        required
                                    />
                                </div>
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pr-pattern">
                                        Pattern (optional)
                                    </label>
                                    <Input
                                        id="pr-pattern"
                                        size="sm"
                                        dir="ltr"
                                        placeholder="pnpm *"
                                        value={rulePattern}
                                        onChange={(e) => setRulePattern(e.target.value)}
                                    />
                                </div>
                            </div>

                            <div className="form-row">
                                <div className="form-field">
                                    <label className="form-label" htmlFor="pr-label">
                                        Description / Label (optional)
                                    </label>
                                    <Input
                                        id="pr-label"
                                        size="sm"
                                        placeholder="Allow workspace package tests"
                                        value={ruleLabel}
                                        onChange={(e) => setRuleLabel(e.target.value)}
                                    />
                                </div>
                            </div>

                            <div className="settings-form-actions">
                                <span className="settings-muted">
                                    Supports glob wildcards (`*` and `?`) on tool name and command
                                    pattern.
                                </span>
                                <Button
                                    variant="primary"
                                    size="xs"
                                    type="submit"
                                    disabled={saving || ruleToolName.trim().length === 0}
                                >
                                    <PlusIcon size={12} />
                                    <span>Add Rule</span>
                                </Button>
                            </div>
                        </form>

                        {approvalRules.length === 0 ? (
                            <div className="settings-card settings-muted">
                                <div className="settings-card-left">
                                    <ShieldIcon size={14} />
                                    <span>No project permission rules configured yet.</span>
                                </div>
                            </div>
                        ) : (
                            <div className="permission-rules-table">
                                {approvalRules.map((rule) => (
                                    <div key={rule.id} className="permission-rule-row">
                                        <Badge
                                            variant={rule.action === "allow" ? "emerald" : "rose"}
                                            size="xs"
                                        >
                                            {rule.action === "allow" ? "Allow" : "Deny"}
                                        </Badge>
                                        <div className="permission-rule-main">
                                            <div className="permission-rule-tool">
                                                <code className="mono" dir="ltr">
                                                    {rule.toolName}
                                                </code>
                                                {rule.pattern !== undefined &&
                                                rule.pattern.length > 0 ? (
                                                    <code
                                                        className="permission-rule-pattern mono"
                                                        dir="ltr"
                                                    >
                                                        {rule.pattern}
                                                    </code>
                                                ) : null}
                                            </div>
                                            <div className="permission-rule-sub">
                                                {rule.label ?? "Custom rule"}
                                                {rule.createdAt.length > 0
                                                    ? ` · Added ${formatRelativeTime(rule.createdAt)}`
                                                    : ""}
                                            </div>
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={saving}
                                            aria-label={`Revoke rule ${rule.toolName}`}
                                            onClick={() => void handleRevokeApprovalRule(rule.id)}
                                        >
                                            <TrashIcon size={12} />
                                            <span>Revoke</span>
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    <section id="project-attached-envs" className="settings-group">
                        <div className="settings-card-row">
                            <div>
                                <h3 className="settings-section-title">
                                    Attached Environments ({attachedEnvironments.length})
                                </h3>
                                <div className="settings-section-sub">
                                    Attach remote DevShell worker instances and optional preset
                                    workspaces. When none are attached, sessions run strictly in
                                    single-environment mode on the primary workspace.
                                </div>
                            </div>
                            {attachedEnvironments.length > 0 ? (
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    type="button"
                                    disabled={saving}
                                    onClick={handleClearAttachedEnvironments}
                                >
                                    Clear all
                                </Button>
                            ) : null}
                        </div>

                        <div className="attached-env-list">
                            <div className="attached-env-row attached-env-row--primary">
                                <div className="attached-env-main">
                                    <div className="attached-env-head">
                                        <span
                                            className={`status-dot ${
                                                instanceByName.get(project.target.instance)
                                                    ?.ready === false
                                                    ? "status-dot--failed"
                                                    : "status-dot--completed"
                                            }`}
                                        />
                                        <span className="attached-env-instance mono" dir="ltr">
                                            {project.target.instance}
                                        </span>
                                        <Badge variant="blue" size="xs">
                                            Primary
                                        </Badge>
                                    </div>
                                    <div className="attached-env-path mono" dir="ltr">
                                        {project.target.path}
                                    </div>
                                </div>
                                <span className="settings-muted">Immutable</span>
                            </div>

                            {attachedEnvironments.map((env, index) => {
                                const instInfo = instanceByName.get(env.instance);
                                const dotClass =
                                    instInfo === undefined
                                        ? "status-dot--idle"
                                        : instInfo.ready
                                          ? "status-dot--completed"
                                          : "status-dot--failed";
                                return (
                                    <div
                                        key={`${env.instance}:${env.workspace ?? ""}:${index}`}
                                        className="attached-env-row"
                                    >
                                        <div className="attached-env-main">
                                            <div className="attached-env-head">
                                                <span className={`status-dot ${dotClass}`} />
                                                <span
                                                    className="attached-env-instance mono"
                                                    dir="ltr"
                                                >
                                                    {env.instance}
                                                </span>
                                                {env.label !== undefined && env.label.length > 0 ? (
                                                    <Badge variant="neutral" size="xs">
                                                        {env.label}
                                                    </Badge>
                                                ) : null}
                                                {instInfo === undefined ? (
                                                    <Badge variant="amber" size="xs">
                                                        offline
                                                    </Badge>
                                                ) : !instInfo.ready ? (
                                                    <Badge variant="rose" size="xs">
                                                        unavailable
                                                    </Badge>
                                                ) : null}
                                            </div>
                                            <div
                                                className={`attached-env-path${env.workspace !== undefined && env.workspace.length > 0 ? " mono" : ""}`}
                                                dir={
                                                    env.workspace !== undefined &&
                                                    env.workspace.length > 0
                                                        ? "ltr"
                                                        : undefined
                                                }
                                            >
                                                {env.workspace !== undefined &&
                                                env.workspace.length > 0
                                                    ? env.workspace
                                                    : "Default (remote home)"}
                                            </div>
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            type="button"
                                            disabled={saving}
                                            aria-label={`Remove attached environment ${env.instance}`}
                                            onClick={() => handleRemoveAttachedEnvironment(index)}
                                        >
                                            <TrashIcon size={12} />
                                            <span>Remove</span>
                                        </Button>
                                    </div>
                                );
                            })}
                        </div>

                        <form
                            className="settings-card settings-form"
                            onSubmit={(e) => void handleAttachEnvironment(e)}
                        >
                            <div className="attached-env-form-grid">
                                <div className="form-field">
                                    <label className="form-label" htmlFor="attach-env-instance">
                                        DevShell Instance
                                    </label>
                                    {instances.length > 0 ? (
                                        <PopoverMenu
                                            id="attach-env-instance"
                                            ariaLabel="Attach DevShell instance"
                                            value={attachInstanceChoice}
                                            options={attachInstanceOptions}
                                            onChange={(val) => {
                                                setAttachInstanceChoice(val);
                                                setBrowseOpen(false);
                                                setBrowseResult(undefined);
                                                setBrowseError(undefined);
                                            }}
                                        />
                                    ) : (
                                        <Input
                                            id="attach-env-instance"
                                            size="sm"
                                            dir="ltr"
                                            placeholder="gpu-worker-1"
                                            value={attachCustomInstance}
                                            onChange={(e) =>
                                                setAttachCustomInstance(e.target.value)
                                            }
                                        />
                                    )}
                                </div>

                                {instances.length > 0 && useCustomAttachInstance ? (
                                    <div className="form-field">
                                        <label
                                            className="form-label"
                                            htmlFor="attach-env-custom-instance"
                                        >
                                            Custom Instance Name
                                        </label>
                                        <Input
                                            id="attach-env-custom-instance"
                                            size="sm"
                                            dir="ltr"
                                            placeholder="gpu-worker-1"
                                            value={attachCustomInstance}
                                            onChange={(e) => {
                                                setAttachCustomInstance(e.target.value);
                                                setBrowseOpen(false);
                                                setBrowseResult(undefined);
                                            }}
                                        />
                                    </div>
                                ) : null}

                                <div className="form-field">
                                    <label className="form-label" htmlFor="attach-env-workspace">
                                        Remote Workspace Path (optional)
                                    </label>
                                    <div className="attached-env-path-input-row">
                                        <Input
                                            id="attach-env-workspace"
                                            size="sm"
                                            dir="ltr"
                                            placeholder={
                                                selectedAttachInstanceEntry?.homeDirectory ??
                                                "Default (remote home)"
                                            }
                                            value={attachWorkspace}
                                            onChange={(e) => setAttachWorkspace(e.target.value)}
                                        />
                                        {onBrowseDirectories !== undefined ? (
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                type="button"
                                                disabled={
                                                    saving ||
                                                    browseLoading ||
                                                    resolvedAttachInstance.length === 0
                                                }
                                                onClick={() =>
                                                    void handleBrowseRemoteDirectories(
                                                        attachWorkspace.trim().length > 0
                                                            ? attachWorkspace.trim()
                                                            : undefined,
                                                    )
                                                }
                                            >
                                                <FolderIcon size={12} />
                                                <span>{browseLoading ? "Loading…" : "Browse"}</span>
                                            </Button>
                                        ) : null}
                                    </div>
                                </div>

                                <div className="form-field">
                                    <label className="form-label" htmlFor="attach-env-label">
                                        Label (optional)
                                    </label>
                                    <Input
                                        id="attach-env-label"
                                        size="sm"
                                        placeholder="GPU build node"
                                        value={attachLabel}
                                        onChange={(e) => setAttachLabel(e.target.value)}
                                    />
                                </div>
                            </div>

                            {browseOpen ? (
                                <div className="attached-env-browser">
                                    <div className="attached-env-browser-head">
                                        <div className="attached-env-browser-path mono" dir="ltr">
                                            <ServerIcon size={12} />
                                            <span>
                                                {resolvedAttachInstance}:
                                                {browseResult?.path ??
                                                    (attachWorkspace.trim() || "~")}
                                            </span>
                                        </div>
                                        <div className="attached-env-browser-actions">
                                            {browseResult?.parentPath !== undefined ? (
                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    type="button"
                                                    disabled={browseLoading}
                                                    onClick={() =>
                                                        void handleBrowseRemoteDirectories(
                                                            browseResult.parentPath,
                                                        )
                                                    }
                                                >
                                                    <ChevronUpIcon size={12} />
                                                    <span>Up</span>
                                                </Button>
                                            ) : null}
                                            {browseResult !== undefined ? (
                                                <Button
                                                    variant="secondary"
                                                    size="xs"
                                                    type="button"
                                                    onClick={() => {
                                                        setAttachWorkspace(browseResult.path);
                                                        setBrowseOpen(false);
                                                    }}
                                                >
                                                    Use folder
                                                </Button>
                                            ) : null}
                                            <Button
                                                variant="ghost"
                                                size="icon"
                                                type="button"
                                                aria-label="Close directory browser"
                                                onClick={() => setBrowseOpen(false)}
                                            >
                                                <XIcon size={12} />
                                            </Button>
                                        </div>
                                    </div>

                                    {browseError !== undefined ? (
                                        <div className="form-error">{browseError}</div>
                                    ) : browseLoading ? (
                                        <div className="settings-muted">
                                            Browsing remote directories…
                                        </div>
                                    ) : browseResult !== undefined ? (
                                        (() => {
                                            const dirs = browseResult.entries.filter(
                                                (entry) => entry.kind === "directory",
                                            );
                                            if (dirs.length === 0) {
                                                return (
                                                    <div className="settings-muted">
                                                        No subdirectories in this folder.
                                                    </div>
                                                );
                                            }
                                            return (
                                                <div className="attached-env-browser-list">
                                                    {dirs.slice(0, 40).map((dir) => (
                                                        <button
                                                            key={dir.path}
                                                            type="button"
                                                            className="attached-env-browser-item"
                                                            onClick={() => {
                                                                setAttachWorkspace(dir.path);
                                                                void handleBrowseRemoteDirectories(
                                                                    dir.path,
                                                                );
                                                            }}
                                                        >
                                                            <FolderIcon size={12} />
                                                            <span className="mono" dir="ltr">
                                                                {dir.name}
                                                            </span>
                                                        </button>
                                                    ))}
                                                </div>
                                            );
                                        })()
                                    ) : null}
                                </div>
                            ) : null}

                            <div className="settings-form-actions">
                                <span className="settings-muted">
                                    Leave workspace blank to use the remote instance&apos;s default
                                    home directory.
                                </span>
                                <Button
                                    variant="primary"
                                    size="xs"
                                    type="submit"
                                    disabled={saving || resolvedAttachInstance.length === 0}
                                >
                                    <PlusIcon size={12} />
                                    <span>Attach</span>
                                </Button>
                            </div>
                        </form>
                    </section>
                </div>
            ) : null}

            {currentSection === "automation" ? (
                <div className="settings-stack" data-testid="project-automation-panel">
                    <section id="project-schedules" className="settings-group">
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
                                                        void handleToggleSchedule(sched, enabled)
                                                    }
                                                />
                                                <Button
                                                    variant="secondary"
                                                    size="xs"
                                                    onClick={() =>
                                                        void handleTriggerScheduleSafe(sched.id)
                                                    }
                                                >
                                                    <PlayIcon size={10} />
                                                    <span>Run now</span>
                                                </Button>
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    aria-label={`Delete schedule ${sched.name}`}
                                                    onClick={() =>
                                                        void handleDeleteScheduleSafe(sched.id)
                                                    }
                                                >
                                                    <TrashIcon size={12} />
                                                </Button>
                                            </div>
                                        </div>
                                        <div className="settings-muted">{sched.prompt}</div>
                                        <div className="settings-muted tabular-nums">
                                            {sched.lastRunAt !== undefined
                                                ? `Last run ${formatRelativeTime(sched.lastRunAt)} (${formatTimeShort(sched.lastRunAt)})`
                                                : "Never run"}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>

                    <section id="project-scripts" className="settings-group">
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
                                    saving ||
                                    scriptName.trim().length === 0 ||
                                    scriptCmd.trim().length === 0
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
                                                    disabled={saving}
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

            {currentSection === "danger" ? (
                <div
                    id="project-danger-zone"
                    className="danger-zone-card"
                    data-testid="project-danger-panel"
                >
                    <h3 className="danger-zone-card-title">Remove Project</h3>
                    <div className="danger-zone-card-row">
                        <span className="settings-muted">
                            Remove <strong>{project.name}</strong> from DevShell Harness. Local
                            repository files and Git history on disk are never deleted.
                        </span>
                        {confirmDelete ? (
                            <div className="danger-confirm-row">
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => setConfirmDelete(false)}
                                >
                                    Cancel
                                </Button>
                                <Button
                                    variant="danger"
                                    size="xs"
                                    type="button"
                                    disabled={saving}
                                    onClick={() => void handleConfirmDeleteProject()}
                                >
                                    <TrashIcon size={12} />
                                    <span>{saving ? "Deleting..." : "Confirm Delete Project"}</span>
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
                </div>
            ) : null}
        </div>
    );
}
