import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalProfile,
    type DriverStatusEntry,
    type ExecutionMode,
    type GlobalSettings,
    type ProjectRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { formatApprovalProfileLabel, formatDriverLabel } from "../../lib/format.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { ProviderGlyph } from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";
import { pickPreferredDriverId } from "./NewProjectModal.js";

function resolveProjectDriverId(
    project: ProjectRecord | undefined,
    drivers: readonly DriverStatusEntry[],
): string {
    const projectDefault = project?.defaultDriverInstanceId;
    if (projectDefault !== undefined && projectDefault.length > 0) {
        const entry = drivers.find((d) => d.config.id === projectDefault);
        if (entry === undefined || entry.config.enabled) {
            return projectDefault;
        }
    }
    return pickPreferredDriverId(drivers);
}

export interface NewThreadModalProps {
    open: boolean;
    projects: readonly ProjectRecord[];
    drivers: readonly DriverStatusEntry[];
    globalSettings?: GlobalSettings;
    initialProjectId?: string;
    onOpenScratchSession?: () => void | Promise<void>;
    onClose: () => void;
    onSubmit: (input: {
        projectId: string;
        title?: string;
        driverInstanceId?: string;
        model?: string;
        approvalProfile?: ApprovalProfile;
        executionMode: ExecutionMode;
        worktree: boolean;
    }) => Promise<void>;
}

const APPROVAL_PROFILE_VALUES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

function NewThreadForm({
    projects,
    drivers,
    globalSettings,
    initialProjectId,
    onOpenScratchSession,
    onClose,
    onSubmit,
}: Omit<NewThreadModalProps, "open">) {
    const effectiveGlobal = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const initialProject = projects.find((p) => p.id === initialProjectId) ?? projects[0];
    const initialDriverId = resolveProjectDriverId(initialProject, drivers);
    const initialDriver = drivers.find((d) => d.config.id === initialDriverId);

    const [projectId, setProjectId] = useState(initialProject?.id ?? "");
    const [title, setTitle] = useState("");
    const [driverInstanceId, setDriverInstanceId] = useState(initialDriverId);
    const [model, setModel] = useState(initialProject?.defaultModel ?? "");
    const [approvalProfile, setApprovalProfile] = useState<ApprovalProfile | "">(
        initialProject?.defaultApprovalProfile ?? "",
    );
    const [executionMode, setExecutionMode] = useState<ExecutionMode>(
        initialProject?.defaultExecutionMode ??
            initialDriver?.config.defaultExecutionMode ??
            effectiveGlobal.defaultExecutionMode,
    );
    const [worktree, setWorktree] = useState(
        initialProject?.gitWorktreeDefault ?? effectiveGlobal.defaultWorktree,
    );
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const userTouchedDriverRef = useRef(false);

    // Sync defaults when projects arrive after mount
    useEffect(() => {
        if (projectId.length === 0 && projects.length > 0) {
            const target = projects.find((p) => p.id === initialProjectId) ?? projects[0];
            if (target !== undefined) {
                const resolvedDrvId = resolveProjectDriverId(target, drivers);
                const resolvedDrv = drivers.find((d) => d.config.id === resolvedDrvId);
                setProjectId(target.id);
                setDriverInstanceId(resolvedDrvId);
                setExecutionMode(
                    target.defaultExecutionMode ??
                        resolvedDrv?.config.defaultExecutionMode ??
                        effectiveGlobal.defaultExecutionMode,
                );
                setWorktree(target.gitWorktreeDefault ?? effectiveGlobal.defaultWorktree);
                setModel(target.defaultModel ?? "");
                setApprovalProfile(target.defaultApprovalProfile ?? "");
            }
        }
    }, [
        projects,
        projectId,
        initialProjectId,
        drivers,
        effectiveGlobal.defaultExecutionMode,
        effectiveGlobal.defaultWorktree,
    ]);

    // Sync preferred driver if drivers arrive after mount and current selection is disabled/empty
    useEffect(() => {
        if (userTouchedDriverRef.current || drivers.length === 0) {
            return;
        }
        const current = drivers.find((d) => d.config.id === driverInstanceId);
        if (driverInstanceId.length === 0 || current === undefined || !current.config.enabled) {
            const activeProject = projects.find((p) => p.id === projectId);
            const preferred = resolveProjectDriverId(activeProject, drivers);
            if (preferred !== driverInstanceId) {
                setDriverInstanceId(preferred);
            }
        }
    }, [drivers, driverInstanceId, projects, projectId]);

    const handleProjectChange = (nextProjectId: string): void => {
        setProjectId(nextProjectId);
        const nextProject = projects.find((p) => p.id === nextProjectId);
        if (nextProject !== undefined) {
            userTouchedDriverRef.current = false;
            const resolvedDrvId = resolveProjectDriverId(nextProject, drivers);
            const resolvedDrv = drivers.find((d) => d.config.id === resolvedDrvId);
            setDriverInstanceId(resolvedDrvId);
            setExecutionMode(
                nextProject.defaultExecutionMode ??
                    resolvedDrv?.config.defaultExecutionMode ??
                    effectiveGlobal.defaultExecutionMode,
            );
            setWorktree(nextProject.gitWorktreeDefault ?? effectiveGlobal.defaultWorktree);
            setModel(nextProject.defaultModel ?? "");
            setApprovalProfile(nextProject.defaultApprovalProfile ?? "");
        }
    };

    const projectOptions: PopoverMenuOption[] = projects.map((project) => ({
        value: project.id,
        label: project.name,
        description: project.target.instance,
    }));

    const driverOptions: PopoverMenuOption[] = [
        {
            value: "",
            label: "Auto",
            description: "Best available enabled driver",
        },
        ...drivers.map((entry) => {
            const statusLabel = !entry.config.enabled
                ? "Disabled"
                : entry.available
                  ? "Ready"
                  : "Unavailable";
            const dotClass = !entry.config.enabled
                ? "status-dot--idle"
                : entry.available
                  ? "status-dot--completed"
                  : "status-dot--failed";
            return {
                value: entry.config.id,
                label: entry.config.name,
                description: `${formatDriverLabel(entry.config.driver)} · ${statusLabel}`,
                disabled: !entry.config.enabled,
                icon: (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <span className={`status-dot ${dotClass}`} />
                        <ProviderGlyph
                            driver={entry.config.driver}
                            hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                            size={13}
                        />
                    </span>
                ),
            };
        }),
    ];

    const selectedDriver = useMemo(
        () => drivers.find((entry) => entry.config.id === driverInstanceId),
        [drivers, driverInstanceId],
    );

    const modelOptions = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: "",
                label: "Default",
                description: selectedDriver?.config.model ?? "Driver default model",
            },
        ];
        const seen = new Set<string>();
        for (const descriptor of selectedDriver?.models ?? []) {
            if (!seen.has(descriptor.id)) {
                seen.add(descriptor.id);
                opts.push({
                    value: descriptor.id,
                    label: descriptor.label || descriptor.id,
                    description: descriptor.id !== descriptor.label ? descriptor.id : undefined,
                });
            }
        }
        for (const fallbackModel of selectedDriver?.config.models ?? []) {
            if (!seen.has(fallbackModel)) {
                seen.add(fallbackModel);
                opts.push({ value: fallbackModel, label: fallbackModel });
            }
        }
        if (model.length > 0 && !seen.has(model)) {
            opts.push({ value: model, label: model });
        }
        return opts;
    }, [selectedDriver, model]);

    const selectedProject = useMemo(
        () => projects.find((p) => p.id === projectId),
        [projects, projectId],
    );
    const inheritedApproval: ApprovalProfile =
        selectedProject?.defaultApprovalProfile ??
        selectedDriver?.config.defaultApprovalProfile ??
        effectiveGlobal.defaultApprovalProfile;

    const approvalOptions: PopoverMenuOption[] = [
        {
            value: "",
            label: `Default (${formatApprovalProfileLabel(inheritedApproval)})`,
        },
        ...APPROVAL_PROFILE_VALUES.map((profile) => ({
            value: profile,
            label: formatApprovalProfileLabel(profile),
        })),
    ];

    const execModeOptions: PopoverMenuOption[] = [
        {
            value: "local-hybrid",
            label: "Hybrid",
            description: "DevShell + driver native tools",
        },
        {
            value: "devshell-strict",
            label: "Full DevShell",
            description: "All file & shell calls via DevShell",
        },
        {
            value: "devshell-disabled",
            label: "DevShell Off",
            description: "Disable DevShell tool bridge",
        },
    ];

    const handleStartScratch = async (): Promise<void> => {
        if (onOpenScratchSession === undefined) {
            return;
        }
        setSubmitting(true);
        setError(undefined);
        try {
            await onOpenScratchSession();
            onClose();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    };

    const handleSubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (projectId.length === 0) {
            return;
        }
        setSubmitting(true);
        setError(undefined);
        try {
            await onSubmit({
                projectId,
                title: title.trim().length > 0 ? title.trim() : undefined,
                driverInstanceId: driverInstanceId.length > 0 ? driverInstanceId : undefined,
                model: model.trim().length > 0 ? model.trim() : undefined,
                approvalProfile: approvalProfile !== "" ? approvalProfile : inheritedApproval,
                executionMode,
                worktree,
            });
            onClose();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <form
            id="new-thread-form"
            onSubmit={(e) => void handleSubmit(e)}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            {projects.length === 0 ? (
                <div className="form-error">
                    {onOpenScratchSession !== undefined
                        ? "No projects configured yet. Start a scratch session without a project, or create a project first."
                        : "Create a project first before starting a new session."}
                </div>
            ) : null}

            {error !== undefined ? <div className="form-error">{error}</div> : null}

            {projects.length > 0 ? (
                <div className="form-field">
                    <label className="form-label" htmlFor="thread-project">
                        Project
                    </label>
                    <PopoverMenu
                        id="thread-project"
                        ariaLabel="Project"
                        size="md"
                        value={projectId}
                        options={projectOptions}
                        onChange={handleProjectChange}
                    />
                </div>
            ) : null}

            <div className="form-field">
                <label className="form-label" htmlFor="thread-title">
                    Session Title (optional)
                </label>
                <Input
                    id="thread-title"
                    size="md"
                    autoFocus
                    placeholder="Implement streaming diff review"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                />
            </div>

            <div className="form-row">
                <div className="form-field">
                    <label className="form-label" htmlFor="thread-driver">
                        Engine Driver
                    </label>
                    <PopoverMenu
                        id="thread-driver"
                        ariaLabel="Engine Driver"
                        size="md"
                        value={driverInstanceId}
                        options={driverOptions}
                        onChange={(val) => {
                            userTouchedDriverRef.current = true;
                            setDriverInstanceId(val);
                            setModel("");
                        }}
                    />
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="thread-exec-mode">
                        Execution Mode
                    </label>
                    <PopoverMenu
                        id="thread-exec-mode"
                        ariaLabel="Execution Mode"
                        size="md"
                        value={executionMode}
                        options={execModeOptions}
                        onChange={(val) => setExecutionMode(val as ExecutionMode)}
                    />
                </div>
            </div>

            <div className="form-row">
                <div className="form-field">
                    <label className="form-label" htmlFor="thread-model">
                        Model (optional)
                    </label>
                    <PopoverMenu
                        id="thread-model"
                        ariaLabel="Model"
                        size="md"
                        value={model}
                        options={modelOptions}
                        onChange={setModel}
                    />
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="thread-approval">
                        Approval Profile
                    </label>
                    <PopoverMenu
                        id="thread-approval"
                        ariaLabel="Approval Profile"
                        size="md"
                        value={approvalProfile}
                        options={approvalOptions}
                        onChange={(val) => setApprovalProfile(val as ApprovalProfile | "")}
                    />
                </div>
            </div>

            <Switch
                checked={worktree}
                onChange={setWorktree}
                label="Create dedicated Git worktree branch"
            />

            <div className="modal-inline-footer">
                {onOpenScratchSession !== undefined ? (
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={submitting}
                        style={{ marginRight: "auto" }}
                        onClick={() => void handleStartScratch()}
                    >
                        Start without a project
                    </Button>
                ) : null}
                <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
                    Cancel
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    type="submit"
                    disabled={projects.length === 0 || submitting}
                >
                    {submitting ? "Starting..." : "Start Session"}
                </Button>
            </div>
        </form>
    );
}

export function NewThreadModal({
    open,
    projects,
    drivers,
    globalSettings,
    initialProjectId,
    onOpenScratchSession,
    onClose,
    onSubmit,
}: NewThreadModalProps) {
    return (
        <Dialog open={open} title="New Session" onClose={onClose}>
            {open ? (
                <NewThreadForm
                    projects={projects}
                    drivers={drivers}
                    globalSettings={globalSettings}
                    initialProjectId={initialProjectId}
                    onOpenScratchSession={onOpenScratchSession}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            ) : null}
        </Dialog>
    );
}
