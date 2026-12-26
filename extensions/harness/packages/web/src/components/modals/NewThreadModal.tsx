import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, type FormEvent } from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import { Dialog } from "../ui/Dialog.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    Btn,
    buildDriverMenuOptions,
    EXEC_OPTS,
    field,
    FieldGrid,
    translateOpts,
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
        parallelTargets?: readonly { driverInstanceId: string; model?: string; label: string }[];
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
    const { t } = useI18n();
    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const [d, patch] = useDraftState(() => ({
        title: "",
        multiModel: false,
        selectedKeys: [] as string[],
        ...defaultsFor(projects.find((p) => p.id === initialProjectId) ?? projects[0], drivers, gs),
    }));
    const action = useAsyncAction();
    const touchedDrv = useRef(false);

    const parallelChoices = useMemo(() => {
        const seen = new Set<string>();
        return drivers
            .filter((e) => e.config.enabled)
            .flatMap((drv) => {
                const models = drv.models?.length
                    ? drv.models.map((m) => ({ id: m.id, label: m.label || m.id }))
                    : [{ id: drv.config.model ?? "", label: drv.config.model || drv.config.name }];
                return models.slice(0, 4).flatMap((m) => {
                    const key = `${drv.config.id}::${m.id}`;
                    if (seen.has(key)) return [];
                    seen.add(key);
                    return [
                        {
                            key,
                            driverInstanceId: drv.config.id,
                            model: m.id || undefined,
                            label: m.id ? `${drv.config.name} · ${m.label}` : drv.config.name,
                        },
                    ];
                });
            });
    }, [drivers]);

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
    const drvOpts = useMemo(() => buildDriverMenuOptions(drivers, { rich: true }), [drivers, t]);
    const execOpts = useMemo(() => translateOpts(EXEC_OPTS, t), [t]);
    const modelOpts = useMemo<PopoverMenuOption[]>(() => {
        const opts: PopoverMenuOption[] = [
            {
                value: "",
                label: t("Default"),
                description: selDrv?.config.model ?? t("Driver default model"),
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
    }, [selDrv, d.model, t]);

    const inheritedApproval =
        selProj?.defaultApprovalProfile ??
        selDrv?.config.defaultApprovalProfile ??
        gs.defaultApprovalProfile;
    const approvalOpts: PopoverMenuOption[] = [
        {
            value: "",
            label: t("Default ({label})", {
                label: Fmt.formatApprovalProfileLabel(inheritedApproval),
            }),
        },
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
        const targets = d.multiModel
            ? parallelChoices.filter((c) => d.selectedKeys.includes(c.key))
            : [];
        if (d.multiModel && targets.length < 2) return;
        runAndClose(() =>
            onSubmit({
                projectId: d.projectId,
                title: d.title.trim() || undefined,
                driverInstanceId: d.driverInstanceId || undefined,
                model: d.model.trim() || undefined,
                approvalProfile: d.approvalProfile !== "" ? d.approvalProfile : inheritedApproval,
                executionMode: d.executionMode,
                worktree: d.multiModel ? true : d.worktree,
                ...(targets.length >= 2 ? { parallelTargets: targets } : {}),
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
                        ? t(
                              "No projects configured yet. Start a scratch session without a project, or create a project first.",
                          )
                        : t("Create a project first before starting a new session.")}
                </div>
            )}
            {action.error && <div className="form-error">{action.error}</div>}
            <FieldGrid
                draft={d}
                patch={patch}
                size="md"
                rows={[
                    projects.length > 0 &&
                        field("projectId", t("Project"), {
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
                    field("title", t("Session Title (optional)"), {
                        id: "thread-title",
                        placeholder: t("Implement streaming diff review"),
                    }),
                    [
                        field("driverInstanceId", t("Engine Driver"), {
                            id: "thread-driver",
                            options: drvOpts,
                            onValue: (v) => {
                                touchedDrv.current = true;
                                patch({ driverInstanceId: v, model: "" });
                            },
                        }),
                        field("executionMode", t("Execution Mode"), {
                            id: "thread-exec-mode",
                            options: execOpts,
                        }),
                    ],
                    [
                        field("model", t("Model (optional)"), {
                            id: "thread-model",
                            ariaLabel: t("Model"),
                            options: modelOpts,
                        }),
                        field("approvalProfile", t("Approval Profile"), {
                            id: "thread-approval",
                            options: approvalOpts,
                        }),
                    ],
                    field("worktree", t("Create dedicated Git worktree branch"), {
                        type: "switch",
                        disabled: d.multiModel,
                    }),
                    parallelChoices.length >= 2 &&
                        field("multiModel", t("Multi-model parallel launch (isolated worktrees)"), {
                            type: "switch",
                            id: "thread-multi-model",
                        }),
                ]}
            />
            {d.multiModel && (
                <div className="parallel-model-picker" data-testid="parallel-model-picker">
                    <div className="ui-field-hint">
                        {t("Select 2 or more models to launch in parallel under a shared group:")}
                    </div>
                    <div className="parallel-model-list">
                        {parallelChoices.map((c) => {
                            const checked = d.selectedKeys.includes(c.key);
                            return (
                                <label
                                    key={c.key}
                                    className={`parallel-model-chip${checked ? " parallel-model-chip--active" : ""}`}
                                >
                                    <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() =>
                                            patch({
                                                selectedKeys: checked
                                                    ? d.selectedKeys.filter((k) => k !== c.key)
                                                    : [...d.selectedKeys, c.key],
                                            })
                                        }
                                    />
                                    <span>{c.label}</span>
                                </label>
                            );
                        })}
                    </div>
                </div>
            )}
            <div className="modal-inline-footer">
                {onOpenScratchSession && (
                    <Btn
                        size="sm"
                        className="new-thread-scratch-btn"
                        disabled={action.busy}
                        onClick={() => runAndClose(onOpenScratchSession)}
                    >
                        {t("Start without a project")}
                    </Btn>
                )}
                <Btn variant="ghost" size="sm" onClick={onClose} disabled={action.busy}>
                    {t("Cancel")}
                </Btn>
                <Btn
                    variant="primary"
                    size="sm"
                    type="submit"
                    disabled={
                        !projects.length ||
                        action.busy ||
                        (d.multiModel && d.selectedKeys.length < 2)
                    }
                >
                    {action.busy
                        ? t("Starting...")
                        : d.multiModel
                          ? t("Launch {count} Parallel", { count: d.selectedKeys.length })
                          : t("Start Session")}
                </Btn>
            </div>
        </form>
    );
}

export function NewThreadModal({ open, onClose, ...rest }: NewThreadModalProps) {
    const { t } = useI18n();
    return (
        <Dialog open={open} title={t("New Session")} onClose={onClose}>
            {open ? <NewThreadForm onClose={onClose} {...rest} /> : null}
        </Dialog>
    );
}
