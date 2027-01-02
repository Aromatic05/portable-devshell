import type {
    ApprovalProfile,
    ExecutionMode,
    MemoryEntry,
    PermissionDecision,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import { collectDriverModels, type InstanceInfo } from "../../../lib/format.js";
import styles from "../../../styles/Overlays.module.css";
import { ArrowLeftIcon } from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    EmptyState,
    Field,
    Input,
    SectionCard,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";
import { MemoryPanel } from "./MemoryPanel.js";

export type ProjectSubTab = "general" | "instructions" | "memory" | "permissions" | "danger";

export interface ProjectEditorState {
    readonly subTab: ProjectSubTab;
    readonly nameDraft?: string;
    readonly driverIdDraft?: string;
    readonly modelDraft?: string;
    readonly execModeDraft?: ExecutionMode | "";
    readonly approvalDraft?: ApprovalProfile | "";
    readonly effortDraft?: ReasoningEffort | "";
    readonly worktreeDraft?: boolean;
    readonly baseRefDraft?: string;
    readonly instructionsDraft?: string;
    readonly ruleDecision: PermissionDecision;
    readonly ruleTool: string;
    readonly rulePattern: string;
    readonly ruleNote: string;
    readonly memories: readonly MemoryEntry[];
}

export const INITIAL_PROJECT_STATE: ProjectEditorState = {
    subTab: "general",
    ruleDecision: "allow",
    ruleTool: "",
    rulePattern: "",
    ruleNote: "",
    memories: [],
};

const SNIPPETS = [
    ["Strict TypeScript", "- Use strict TypeScript with explicit types and zero `any`."],
    ["Run tests before finish", "- Run unit tests and typecheck before finishing."],
    ["Minimal diff", "- Keep diffs minimal and focused on the requested change."],
    ["Conventional commits", "- Use Conventional Commits for commit messages."],
] as const;

export function ProjectSettingsEditor({
    ui,
    setUi,
    projectId,
    onDeletedProject,
}: {
    readonly ui: ProjectEditorState;
    readonly setUi: (patch: Partial<ProjectEditorState>) => void;
    readonly projectId?: string;
    readonly onSelectProject?: (id: string) => void;
    readonly onDeletedProject: () => void;
    readonly onBackToAll?: () => void;
    readonly instances: readonly InstanceInfo[];
}) {
    const { client } = useHarnessClient();
    const { projectsMap, driversMap, permissionRules, defaultDriverInstanceId } =
        useHarnessSelector(
            (st) => ({
                projectsMap: st.server.projects,
                driversMap: st.server.drivers,
                permissionRules: st.server.permissionRules,
                defaultDriverInstanceId: st.server.settings.defaultDriverInstanceId,
            }),
            shallowEqual,
        );
    const { t } = useI18n();
    const run = useRunAction();

    const [editingInstructions, setEditingInstructions] = useState(false);

    const projects = useMemo(
        () =>
            Object.values(projectsMap)
                .filter((p) => !p.isScratch)
                .sort((a, b) => a.name.localeCompare(b.name)),
        [projectsMap],
    );
    const project = (projectId ? projectsMap[projectId] : undefined) ?? projects[0];
    const pid = project?.id ?? "";
    const drivers = useMemo(() => Object.values(driversMap).filter((d) => d.enabled), [driversMap]);
    const rules = useMemo(
        () =>
            Object.values(permissionRules).filter(
                (r) => r.scope === "project" && r.projectId === pid,
            ),
        [permissionRules, pid],
    );

    const reloadMemories = useCallback(async () => {
        if (!pid) return;
        try {
            const memories = await client.memory.list({
                scope: "project",
                projectId: pid,
                limit: 500,
            });
            setUi({ memories: Array.isArray(memories) ? memories : [] });
        } catch {
            // ignore transient load failure
        }
    }, [client, pid, setUi]);

    useEffect(() => {
        setEditingInstructions(false);
        setUi({
            nameDraft: undefined,
            driverIdDraft: undefined,
            modelDraft: undefined,
            execModeDraft: undefined,
            approvalDraft: undefined,
            effortDraft: undefined,
            worktreeDraft: undefined,
            baseRefDraft: undefined,
            instructionsDraft: undefined,
            ruleTool: "",
            rulePattern: "",
            ruleNote: "",
        });
        void reloadMemories();
    }, [pid, reloadMemories, setUi]);

    if (!project) return <EmptyState title={t("No projects registered yet.")} />;

    const nameVal = ui.nameDraft ?? project.name;
    const driverVal = ui.driverIdDraft ?? project.defaults?.driverInstanceId ?? "";
    const modelVal = ui.modelDraft ?? project.defaults?.model ?? "";
    const execVal = ui.execModeDraft ?? project.defaults?.executionMode ?? "";
    const approvalVal = ui.approvalDraft ?? project.defaults?.approvalProfile ?? "";
    const effortVal = ui.effortDraft ?? project.defaults?.reasoningEffort ?? "";
    const wtVal = ui.worktreeDraft ?? Boolean(project.worktreePolicy?.enabledByDefault);
    const baseRefVal = ui.baseRefDraft ?? project.worktreePolicy?.baseRef ?? "";
    const instrVal = ui.instructionsDraft ?? project.instructions ?? "";

    const effectiveDriver =
        (driverVal ? driversMap[driverVal] : undefined) ??
        (defaultDriverInstanceId ? driversMap[defaultDriverInstanceId] : undefined) ??
        drivers[0];
    const modelChoices = collectDriverModels(effectiveDriver);
    const modelOptions = [
        { value: "", label: t("Inherit (Global Default)") },
        ...modelChoices.map((m) => ({ value: m.id, label: m.name?.trim() || m.id })),
        ...(modelVal && !modelChoices.some((m) => m.id === modelVal)
            ? [{ value: modelVal, label: modelVal }]
            : []),
    ];
    const generalDirty =
        ui.nameDraft !== undefined ||
        ui.driverIdDraft !== undefined ||
        ui.modelDraft !== undefined ||
        ui.execModeDraft !== undefined ||
        ui.approvalDraft !== undefined ||
        ui.effortDraft !== undefined ||
        ui.worktreeDraft !== undefined ||
        ui.baseRefDraft !== undefined;

    const decisionOpts = [
        { value: "allow" as const, label: t("Allow") },
        { value: "deny" as const, label: t("Deny") },
        { value: "ask" as const, label: t("Prompt for approval") },
    ];

    const saveGeneral = () =>
        void run(async () => {
            await client.projects.update({
                projectId: project.id,
                name: nameVal.trim() || project.name,
                defaults: {
                    ...(driverVal ? { driverInstanceId: driverVal } : {}),
                    ...(modelVal.trim() ? { model: modelVal.trim() } : {}),
                    ...(execVal ? { executionMode: execVal } : {}),
                    ...(approvalVal ? { approvalProfile: approvalVal } : {}),
                    ...(effortVal ? { reasoningEffort: effortVal } : {}),
                },
                worktreePolicy: {
                    ...(project.worktreePolicy ?? {}),
                    enabledByDefault: wtVal,
                    ...(baseRefVal.trim() ? { baseRef: baseRefVal.trim() } : {}),
                },
            });
            setUi({
                nameDraft: undefined,
                driverIdDraft: undefined,
                modelDraft: undefined,
                execModeDraft: undefined,
                approvalDraft: undefined,
                effortDraft: undefined,
                worktreeDraft: undefined,
                baseRefDraft: undefined,
            });
        }, t("Project settings saved"));

    const addRule = () => {
        if (!ui.ruleTool.trim()) return;
        void run(async () => {
            await client.permissions.addRule({
                scope: "project",
                projectId: project.id,
                decision: ui.ruleDecision,
                toolPattern: ui.ruleTool.trim(),
                ...(ui.rulePattern.trim() ? { commandPattern: ui.rulePattern.trim() } : {}),
                ...(ui.ruleNote.trim() ? { note: ui.ruleNote.trim() } : {}),
            });
            setUi({ ruleTool: "", rulePattern: "", ruleNote: "" });
        }, t("Permission rule added"));
    };

    return (
        <div className="h-col" style={{ gap: 12 }}>
            {ui.subTab === "general" && (
                <>
                    <SectionCard
                        title={t("Basic & Default Model")}
                        subtitle={`${project.instance} · ${project.path}`}
                        actions={
                            <div className={styles.row} style={{ gap: 8 }}>
                                {generalDirty && <Tag variant="amber">{t("Unsaved changes")}</Tag>}
                                <Btn
                                    size="xs"
                                    variant="primary"
                                    disabled={!generalDirty}
                                    onClick={saveGeneral}
                                >
                                    {t("Save Project Settings")}
                                </Btn>
                            </div>
                        }
                    >
                        <div className={styles.settingsGrid2}>
                            <Field label={t("Project Name")}>
                                <Input
                                    value={nameVal}
                                    onChange={(e) => setUi({ nameDraft: e.target.value })}
                                />
                            </Field>
                            <Field
                                label={t("Default Driver")}
                                hint={t("New sessions in this project use this agent driver.")}
                            >
                                <SelectMenu
                                    value={driverVal}
                                    ariaLabel={t("Default Driver")}
                                    options={[
                                        { value: "", label: t("Inherit (Global Default)") },
                                        ...drivers.map((d) => ({ value: d.id, label: d.name })),
                                    ]}
                                    onChange={(driverIdDraft) => {
                                        const nextDrv = driverIdDraft
                                            ? driversMap[driverIdDraft]
                                            : undefined;
                                        const nextModels = collectDriverModels(nextDrv);
                                        const keepModel =
                                            !modelVal || nextModels.some((m) => m.id === modelVal);
                                        setUi({
                                            driverIdDraft,
                                            ...(!keepModel ? { modelDraft: "" } : {}),
                                        });
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Default Model")}
                                hint={t("Choose from models provided by the selected driver.")}
                            >
                                <SelectMenu
                                    value={modelVal}
                                    ariaLabel={t("Default Model")}
                                    options={modelOptions}
                                    onChange={(modelDraft) => setUi({ modelDraft })}
                                />
                            </Field>
                            <Field
                                label={t("Default Approval Policy")}
                                hint={t(
                                    "Controls when the agent asks before editing or running commands.",
                                )}
                            >
                                <SelectMenu
                                    value={approvalVal}
                                    ariaLabel={t("Default Approval Policy")}
                                    options={[
                                        { value: "", label: t("Inherit (Global Default)") },
                                        {
                                            value: "workspace-auto",
                                            label: t("Workspace Auto (Recommended)"),
                                        },
                                        { value: "ask", label: t("Ask before actions") },
                                        { value: "plan", label: t("Plan only (Read-only)") },
                                        { value: "auto", label: t("Full Access") },
                                    ]}
                                    onChange={(approvalDraft) => setUi({ approvalDraft })}
                                />
                            </Field>
                        </div>
                    </SectionCard>

                    <SectionCard
                        title={t("Execution & Git Isolation (Optional)")}
                        subtitle={t(
                            "Leave at default unless this project needs strict sandbox or branch isolation.",
                        )}
                    >
                        <div className={styles.settingsGrid2}>
                            <Field
                                label={t("Tool Execution Mode")}
                                hint={t(
                                    "Hybrid uses local + DevShell; Strict routes all tools through DevShell.",
                                )}
                            >
                                <SelectMenu
                                    value={execVal}
                                    ariaLabel={t("Tool Execution Mode")}
                                    options={[
                                        { value: "", label: t("Inherit (Global Default)") },
                                        { value: "local-hybrid", label: t("Hybrid (Default)") },
                                        {
                                            value: "devshell-strict",
                                            label: t("Strict DevShell Sandbox"),
                                        },
                                        {
                                            value: "local-only",
                                            label: t("Local Only (No DevShell)"),
                                        },
                                    ]}
                                    onChange={(execModeDraft) => setUi({ execModeDraft })}
                                />
                            </Field>
                            {wtVal && (
                                <Field
                                    label={t("Base Branch / Ref")}
                                    hint={t("Branch used when creating new session worktrees.")}
                                >
                                    <Input
                                        value={baseRefVal}
                                        placeholder="main"
                                        onChange={(e) => setUi({ baseRefDraft: e.target.value })}
                                    />
                                </Field>
                            )}
                        </div>
                        <Switch
                            checked={wtVal}
                            label={t("Default new sessions to isolated Git worktrees")}
                            description={t(
                                "Automatically create a dedicated worktree branch per session.",
                            )}
                            onChange={(worktreeDraft) => setUi({ worktreeDraft })}
                        />
                    </SectionCard>
                </>
            )}

            {ui.subTab === "instructions" &&
                (editingInstructions ? (
                    <div className={styles.editorView}>
                        <div className={styles.editorHeader}>
                            <Btn
                                size="xs"
                                variant="ghost"
                                icon={<ArrowLeftIcon size={13} />}
                                onClick={() => {
                                    setUi({ instructionsDraft: undefined });
                                    setEditingInstructions(false);
                                }}
                            >
                                {t("Back")}
                            </Btn>
                            <h3 className={styles.editorTitle}>
                                {t("Edit Project Instructions — {name}", { name: project.name })}
                            </h3>
                            <div className={styles.row}>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => {
                                        setUi({ instructionsDraft: undefined });
                                        setEditingInstructions(false);
                                    }}
                                >
                                    {t("Cancel")}
                                </Btn>
                                <Btn
                                    size="xs"
                                    variant="primary"
                                    onClick={() =>
                                        void run(async () => {
                                            await client.projects.update({
                                                projectId: project.id,
                                                instructions: instrVal,
                                            });
                                            setUi({ instructionsDraft: undefined });
                                            setEditingInstructions(false);
                                        }, t("Instructions saved"))
                                    }
                                >
                                    {t("Save Instructions")}
                                </Btn>
                            </div>
                        </div>
                        <div className={styles.editorBanner}>
                            {t(
                                "Injected into every agent turn inside {name}. Describe repository architecture, testing rules, or domain conventions.",
                                { name: project.name },
                            )}
                        </div>
                        <div className={styles.row} style={{ flexWrap: "wrap" }}>
                            {SNIPPETS.map(([lbl, body]) => (
                                <Btn
                                    key={lbl}
                                    size="xs"
                                    variant="ghost"
                                    onClick={() =>
                                        setUi({
                                            instructionsDraft: instrVal
                                                ? `${instrVal}\n${body}`
                                                : body,
                                        })
                                    }
                                >
                                    +{t(lbl)}
                                </Btn>
                            ))}
                        </div>
                        <Field
                            label={t("Project System Instructions (Markdown)")}
                            hint={t(
                                "Markdown supported. Applied only to sessions in this project.",
                            )}
                        >
                            <Textarea
                                className={styles.longTextEditorTall}
                                value={instrVal}
                                placeholder={t(
                                    "Describe architecture constraints, testing rules, or domain conventions...",
                                )}
                                onChange={(e) => setUi({ instructionsDraft: e.target.value })}
                            />
                        </Field>
                        <div className="h-between">
                            <span className={`${styles.muted} h-mono`}>
                                {t("{chars} chars · ~{tokens} tokens", {
                                    chars: instrVal.length,
                                    tokens: Math.ceil(instrVal.length / 4),
                                })}
                            </span>
                        </div>
                    </div>
                ) : (
                    <section className={styles.flatPane}>
                        <div className={styles.flatPaneHead}>
                            <div className="h-col" style={{ gap: 2 }}>
                                <h3 className={styles.flatPaneTitle}>
                                    {t("Project System Instructions (Markdown)")}
                                </h3>
                                <span className={`${styles.muted} h-mono`}>
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: (project.instructions ?? "").length,
                                        tokens: Math.ceil((project.instructions ?? "").length / 4),
                                    })}
                                </span>
                            </div>
                            <Btn
                                size="xs"
                                variant={project.instructions?.trim() ? "secondary" : "primary"}
                                onClick={() => {
                                    setUi({ instructionsDraft: project.instructions ?? "" });
                                    setEditingInstructions(true);
                                }}
                            >
                                {t("Edit Instructions")}
                            </Btn>
                        </div>
                        {project.instructions?.trim() ? (
                            <div className={styles.readonlyDoc}>{project.instructions}</div>
                        ) : (
                            <div className={styles.muted}>
                                {t("No project instructions configured yet.")}
                            </div>
                        )}
                    </section>
                ))}

            {ui.subTab === "memory" && (
                <MemoryPanel
                    scope="project"
                    projectId={project.id}
                    projectName={project.name}
                    memories={ui.memories}
                    onReload={reloadMemories}
                    onChangeMemories={(memories) => setUi({ memories })}
                />
            )}

            {ui.subTab === "permissions" && (
                <SectionCard
                    title={t("Permission Rules ({count})", { count: rules.length })}
                    subtitle={t(
                        "Pre-approve or block specific tools for this project. Leave empty to use the default approval policy.",
                    )}
                >
                    <div className={styles.row} style={{ flexWrap: "wrap", gap: 6 }}>
                        <span className={styles.muted} style={{ fontSize: 12 }}>
                            {t("Quick fill:")}
                        </span>
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                                setUi({
                                    ruleDecision: "allow",
                                    ruleTool: "ds_bash_run",
                                    rulePattern: "pnpm test*",
                                    ruleNote: t("Allow running tests"),
                                })
                            }
                        >
                            {t("+ Allow pnpm test")}
                        </Btn>
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                                setUi({
                                    ruleDecision: "allow",
                                    ruleTool: "ds_file_read",
                                    rulePattern: "",
                                    ruleNote: t("Allow reading files"),
                                })
                            }
                        >
                            {t("+ Allow file read")}
                        </Btn>
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                                setUi({
                                    ruleDecision: "deny",
                                    ruleTool: "ds_bash_*",
                                    rulePattern: "",
                                    ruleNote: t("Block shell commands"),
                                })
                            }
                        >
                            {t("+ Block shell")}
                        </Btn>
                    </div>
                    <div className={styles.settingsGrid2}>
                        <Field label={t("Action")}>
                            <SelectMenu
                                value={ui.ruleDecision}
                                ariaLabel={t("Action")}
                                options={decisionOpts}
                                onChange={(ruleDecision) => setUi({ ruleDecision })}
                            />
                        </Field>
                        <Field
                            label={t("Tool Name")}
                            hint={t("Supports wildcards like ds_bash_* or *.")}
                        >
                            <Input
                                value={ui.ruleTool}
                                placeholder="ds_bash_run"
                                onChange={(e) => setUi({ ruleTool: e.target.value })}
                            />
                        </Field>
                        <Field
                            label={t("Command Pattern (optional)")}
                            hint={t("Only match commands matching this glob, e.g. pnpm test*.")}
                        >
                            <Input
                                value={ui.rulePattern}
                                placeholder="pnpm test*"
                                onChange={(e) => setUi({ rulePattern: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Note (optional)")}>
                            <Input
                                value={ui.ruleNote}
                                placeholder={t("Why this rule exists")}
                                onChange={(e) => setUi({ ruleNote: e.target.value })}
                            />
                        </Field>
                    </div>
                    <div className="h-between">
                        <span />
                        <Btn size="xs" variant="primary" onClick={addRule}>
                            {t("Add Rule")}
                        </Btn>
                    </div>
                    {rules.length === 0 ? (
                        <div className={styles.muted}>
                            {t("No project permission rules configured yet.")}
                        </div>
                    ) : (
                        rules.map((r) => (
                            <div key={r.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                    <div className="h-col h-grow">
                                        <span className={styles.row}>
                                            <Tag mono>{r.toolPattern}</Tag>
                                            {r.commandPattern && (
                                                <code className={styles.muted}>
                                                    {r.commandPattern}
                                                </code>
                                            )}
                                        </span>
                                        {r.note && <span className={styles.muted}>{r.note}</span>}
                                    </div>
                                    <div className={styles.row}>
                                        <SelectMenu
                                            value={r.decision}
                                            ariaLabel={t("Action")}
                                            options={decisionOpts}
                                            onChange={(decision) =>
                                                void run(() =>
                                                    client.permissions.updateRule({
                                                        ruleId: r.id,
                                                        decision,
                                                    }),
                                                )
                                            }
                                        />
                                        <ConfirmButton
                                            label={t("Revoke")}
                                            onConfirm={() =>
                                                void run(
                                                    () =>
                                                        client.permissions.deleteRule({
                                                            ruleId: r.id,
                                                        }),
                                                    t("Permission rule revoked"),
                                                )
                                            }
                                        />
                                    </div>
                                </div>
                            </div>
                        ))
                    )}
                </SectionCard>
            )}

            {ui.subTab === "danger" && (
                <SectionCard
                    title={t("Danger Zone")}
                    subtitle={t(
                        "This permanently removes the project and its associated session records.",
                    )}
                >
                    <ConfirmButton
                        variant="danger"
                        label={t("Remove Project")}
                        confirmLabel={t("Confirm Delete Project")}
                        onConfirm={() =>
                            void run(async () => {
                                await client.projects.delete({ projectId: project.id });
                                onDeletedProject();
                            })
                        }
                    />
                </SectionCard>
            )}
        </div>
    );
}
