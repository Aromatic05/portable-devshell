import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, type FormEvent } from "react";
import * as Fmt from "../../lib/format.js";
import { Dialog } from "../ui/Dialog.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    Btn,
    buildDriverMenuOptions,
    EXEC_OPTS,
    field,
    FieldGrid,
    useAsyncAction,
    useDraftState,
} from "../ui/Primitives.js";

export interface NewThreadModalProps {
    open: boolean;
    projects: readonly C.ProjectRecord[];
    drivers: readonly C.DriverStatusEntry[];
    globalSettings?: C.GlobalSettings;
    initialProjectId?: string;
    onOpenScratchSession?: () => void | Promise<void>;
    onClose: () => void;
    onSubmit: (input: {
        projectId: string;
        title?: string;
        driverInstanceId?: string;
        model?: string;
        approvalProfile?: C.ApprovalProfile;
        executionMode: C.ExecutionMode;
        worktree: boolean;
    }) => Promise<void>;
}

const APPROVALS: readonly C.ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

const resolveDriver = (
    proj: C.ProjectRecord | undefined,
    drivers: readonly C.DriverStatusEntry[],
) => {
    const def = proj?.defaultDriverInstanceId;
    if (def) {
        const e = drivers.find((d) => d.config.id === def);
        if (!e || e.config.enabled) return def;
    }
    return Fmt.pickBestDefaultDriverId(drivers);
};

const defaultsFor = (
    proj: C.ProjectRecord | undefined,
    drivers: readonly C.DriverStatusEntry[],
    gs: C.GlobalSettings,
) => {
    const driverInstanceId = resolveDriver(proj, drivers);
    const drv = drivers.find((d) => d.config.id === driverInstanceId);
    return {
        projectId: proj?.id ?? "",
        driverInstanceId,
        model: proj?.defaultModel ?? "",
        approvalProfile: (proj?.defaultApprovalProfile ?? "") as C.ApprovalProfile | "",
        executionMode: (proj?.defaultExecutionMode ??
            drv?.config.defaultExecutionMode ??
            gs.defaultExecutionMode) as C.ExecutionMode,
        worktree: proj?.gitWorktreeDefault ?? gs.defaultWorktree,
    };
};

function NewThreadForm({
    projects,
    drivers,
    globalSettings,
    initialProjectId,
    onOpenScratchSession,
    onClose,
    onSubmit,
}: Omit<NewThreadModalProps, "open">) {
    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const [d, patch] = useDraftState(() => ({
        title: "",
        ...defaultsFor(projects.find((p) => p.id === initialProjectId) ?? projects[0], drivers, gs),
    }));
    const action = useAsyncAction();
    const touchedDrv = useRef(false);

    useEffect(() => {
        if (!d.projectId && projects.length) {
            const tgt = projects.find((p) => p.id === initialProjectId) ?? projects[0];
            if (tgt) patch(defaultsFor(tgt, drivers, gs));
        }
    }, [projects, d.projectId, initialProjectId, drivers, gs, patch]);
    useEffect(() => {
        if (touchedDrv.current || !drivers.length) return;
        const cur = drivers.find((x) => x.config.id === d.driverInstanceId);
        if (!d.driverInstanceId || !cur?.config.enabled) {
            const pref = resolveDriver(
                projects.find((p) => p.id === d.projectId),
                drivers,
            );
            if (pref !== d.driverInstanceId) patch({ driverInstanceId: pref });
        }
    }, [drivers, d.driverInstanceId, projects, d.projectId, patch]);

    const selDrv = useMemo(
        () => drivers.find((e) => e.config.id === d.driverInstanceId),
        [drivers, d.driverInstanceId],
    );
    const selProj = useMemo(
        () => projects.find((p) => p.id === d.projectId),
        [projects, d.projectId],
    );
    const drvOpts = useMemo(() => buildDriverMenuOptions(drivers, { rich: true }), [drivers]);
    const modelOpts = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: "",
                label: "Default",
                description: selDrv?.config.model ?? "Driver default model",
            },
        ];
        const seen = new Set<string>();
        for (const m of selDrv?.models ?? [])
            if (!seen.has(m.id)) {
                seen.add(m.id);
                opts.push({
                    value: m.id,
                    label: m.label || m.id,
                    description: m.id !== m.label ? m.id : undefined,
                });
            }
        for (const m of selDrv?.config.models ?? [])
            if (!seen.has(m)) {
                seen.add(m);
                opts.push({ value: m, label: m });
            }
        if (d.model && !seen.has(d.model)) opts.push({ value: d.model, label: d.model });
        return opts;
    }, [selDrv, d.model]);

    const inheritedApproval =
        selProj?.defaultApprovalProfile ??
        selDrv?.config.defaultApprovalProfile ??
        gs.defaultApprovalProfile;
    const approvalOpts: PopoverMenuOption[] = [
        { value: "", label: `Default (${Fmt.formatApprovalProfileLabel(inheritedApproval)})` },
        ...APPROVALS.map((p) => ({ value: p, label: Fmt.formatApprovalProfileLabel(p) })),
    ];
    const projOpts = useMemo(
        () => projects.map((p) => ({ value: p.id, label: p.name, description: p.target.instance })),
        [projects],
    );

    const runAndClose = (fn: () => Promise<void> | void) =>
        void action.run(async () => {
            await fn();
            onClose();
        });

    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (!d.projectId) return;
        runAndClose(() =>
            onSubmit({
                projectId: d.projectId,
                title: d.title.trim() || undefined,
                driverInstanceId: d.driverInstanceId || undefined,
                model: d.model.trim() || undefined,
                approvalProfile: d.approvalProfile !== "" ? d.approvalProfile : inheritedApproval,
                executionMode: d.executionMode,
                worktree: d.worktree,
            }),
        );
    };

    return (
        <form
            id="new-thread-form"
            onSubmit={submit}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            {!projects.length && (
                <div className="form-error">
                    {onOpenScratchSession
                        ? "No projects configured yet. Start a scratch session without a project, or create a project first."
                        : "Create a project first before starting a new session."}
                </div>
            )}
            {action.error && <div className="form-error">{action.error}</div>}
            <FieldGrid
                draft={d}
                patch={patch}
                size="md"
                rows={[
                    projects.length > 0 &&
                        field("projectId", "Project", {
                            id: "thread-project",
                            options: projOpts,
                            onValue: (nextId) => {
                                touchedDrv.current = false;
                                patch(
                                    defaultsFor(
                                        projects.find((p) => p.id === nextId),
                                        drivers,
                                        gs,
                                    ),
                                );
                            },
                        }),
                    field("title", "Session Title (optional)", {
                        id: "thread-title",
                        placeholder: "Implement streaming diff review",
                    }),
                    [
                        field("driverInstanceId", "Engine Driver", {
                            id: "thread-driver",
                            options: drvOpts,
                            onValue: (v) => {
                                touchedDrv.current = true;
                                patch({ driverInstanceId: v, model: "" });
                            },
                        }),
                        field("executionMode", "Execution Mode", {
                            id: "thread-exec-mode",
                            options: EXEC_OPTS,
                        }),
                    ],
                    [
                        field("model", "Model (optional)", {
                            id: "thread-model",
                            ariaLabel: "Model",
                            options: modelOpts,
                        }),
                        field("approvalProfile", "Approval Profile", {
                            id: "thread-approval",
                            options: approvalOpts,
                        }),
                    ],
                    field("worktree", "Create dedicated Git worktree branch", { type: "switch" }),
                ]}
            />
            <div className="modal-inline-footer">
                {onOpenScratchSession && (
                    <Btn
                        size="sm"
                        className="new-thread-scratch-btn"
                        disabled={action.busy}
                        onClick={() => runAndClose(onOpenScratchSession)}
                    >
                        Start without a project
                    </Btn>
                )}
                <Btn variant="ghost" size="sm" onClick={onClose} disabled={action.busy}>
                    Cancel
                </Btn>
                <Btn
                    variant="primary"
                    size="sm"
                    type="submit"
                    disabled={!projects.length || action.busy}
                >
                    {action.busy ? "Starting..." : "Start Session"}
                </Btn>
            </div>
        </form>
    );
}

export function NewThreadModal({ open, onClose, ...rest }: NewThreadModalProps) {
    return (
        <Dialog open={open} title="New Session" onClose={onClose}>
            {open ? <NewThreadForm onClose={onClose} {...rest} /> : null}
        </Dialog>
    );
}
