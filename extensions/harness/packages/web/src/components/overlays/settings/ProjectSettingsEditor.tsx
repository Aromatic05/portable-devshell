import type {
    ApprovalProfile,
    ExecutionMode,
    MemoryEntry,
    PermissionDecision,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import type { InstanceInfo } from "../../../lib/format.js";
import styles from "../../../styles/Overlays.module.css";
import { PlusIcon, TrashIcon } from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    EmptyState,
    Field,
    IconBtn,
    Input,
    SearchBox,
    SectionCard,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";

export type ProjectSubTab =
    "general" | "instructions" | "memory" | "permissions" | "danger";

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
    readonly memQuery: string;
    readonly memEditId?: string;
    readonly memKey: string;
    readonly memTitle: string;
    readonly memContent: string;
    readonly memTags: string;
}

export const INITIAL_PROJECT_STATE: ProjectEditorState = {
    subTab: "general",
    ruleDecision: "allow",
    ruleTool: "",
    rulePattern: "",
    ruleNote: "",
    memories: [],
    memQuery: "",
    memKey: "",
    memTitle: "",
    memContent: "",
    memTags: "",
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
    const { client } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const run = useRunAction();

    const projects = useMemo(
        () => Object.values(state.server.projects).sort((a, b) => a.name.localeCompare(b.name)),
        [state.server.projects],
    );
    const project = (projectId ? state.server.projects[projectId] : undefined) ?? projects[0];
    const pid = project?.id ?? "";
    const drivers = useMemo(() => Object.values(state.server.drivers), [state.server.drivers]);
    const rules = useMemo(
        () =>
            Object.values(state.server.permissionRules).filter(
                (r) => r.scope === "project" && r.projectId === pid,
            ),
        [state.server.permissionRules, pid],
    );
    const filteredMemories = useMemo(() => {
        const q = ui.memQuery.trim().toLowerCase();
        if (!q) return ui.memories;
        return ui.memories.filter((m) =>
            `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")}`
                .toLowerCase()
                .includes(q),
        );
    }, [ui.memories, ui.memQuery]);

    useEffect(() => {
        if (!pid) return;
        let alive = true;
        setUi({ memEditId: undefined });
        void client.memory
            .list({ scope: "project", projectId: pid, limit: 500 })
            .then((memories) => alive && setUi({ memories: Array.isArray(memories) ? memories : [] }))
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [client, pid, setUi]);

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

    const saveMemory = () => {
        if (!ui.memKey.trim() || !ui.memContent.trim()) return;
        const tags = ui.memTags
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
        void run(async () => {
            await client.memory.upsert({
                ...(ui.memEditId ? { id: ui.memEditId } : {}),
                scope: "project",
                projectId: project.id,
                key: ui.memKey.trim(),
                title: ui.memTitle.trim() || ui.memKey.trim(),
                content: ui.memContent.trim(),
                ...(tags.length ? { tags } : {}),
            });
            const memories = await client.memory.list({
                scope: "project",
                projectId: project.id,
                limit: 500,
            });
            setUi({
                memories: Array.isArray(memories) ? memories : [],
                memEditId: undefined,
                memKey: "",
                memTitle: "",
                memContent: "",
                memTags: "",
            });
        }, t("Project memory saved"));
    };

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
                <SectionCard
                    title={t("Project Settings — {name}", { name: project.name })}
                    subtitle={`${project.instance} · ${project.path}`}
                    actions={
                        <Btn size="xs" variant="primary" onClick={saveGeneral}>
                            {t("Save Project Settings")}
                        </Btn>
                    }
                >
                    <div className={styles.settingsGrid2}>
                        <Field label={t("Project Name")}>
                            <Input
                                value={nameVal}
                                onChange={(e) => setUi({ nameDraft: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Default Driver")}>
                            <SelectMenu
                                value={driverVal}
                                ariaLabel={t("Default Driver")}
                                options={[
                                    { value: "", label: t("Inherit (Global Default)") },
                                    ...drivers.map((d) => ({ value: d.id, label: d.name })),
                                ]}
                                onChange={(driverIdDraft) => setUi({ driverIdDraft })}
                            />
                        </Field>
                        <Field label={t("Default Model")}>
                            <Input
                                value={modelVal}
                                onChange={(e) => setUi({ modelDraft: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Default Execution Mode")}>
                            <SelectMenu
                                value={execVal}
                                ariaLabel={t("Default Execution Mode")}
                                options={[
                                    { value: "", label: t("Inherit (Global Default)") },
                                    { value: "local-hybrid", label: t("Hybrid") },
                                    { value: "devshell-strict", label: t("Full DevShell") },
                                    { value: "local-only", label: t("No DevShell") },
                                ]}
                                onChange={(execModeDraft) => setUi({ execModeDraft })}
                            />
                        </Field>
                        <Field label={t("Default Approval Profile")}>
                            <SelectMenu
                                value={approvalVal}
                                ariaLabel={t("Default Approval Profile")}
                                options={[
                                    { value: "", label: t("Inherit (Global Default)") },
                                    { value: "plan", label: t("Plan") },
                                    { value: "ask", label: t("Supervised") },
                                    { value: "workspace-auto", label: t("Workspace Auto") },
                                    { value: "auto", label: t("Full Access") },
                                ]}
                                onChange={(approvalDraft) => setUi({ approvalDraft })}
                            />
                        </Field>
                        <Field label={t("Base Branch / Ref")}>
                            <Input
                                value={baseRefVal}
                                placeholder="main"
                                onChange={(e) => setUi({ baseRefDraft: e.target.value })}
                            />
                        </Field>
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
            )}

            {ui.subTab === "instructions" && (
                <SectionCard
                    title={t("Project System Instructions (Markdown)")}
                    subtitle={t("{chars} chars · ~{tokens} tokens", {
                        chars: instrVal.length,
                        tokens: Math.ceil(instrVal.length / 4),
                    })}
                    actions={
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
                                }, t("Instructions saved"))
                            }
                        >
                            {t("Save Instructions")}
                        </Btn>
                    }
                >
                    <div className={styles.row} style={{ flexWrap: "wrap" }}>
                        {SNIPPETS.map(([lbl, body]) => (
                            <Btn
                                key={lbl}
                                size="xs"
                                variant="ghost"
                                onClick={() =>
                                    setUi({
                                        instructionsDraft: instrVal ? `${instrVal}\n${body}` : body,
                                    })
                                }
                            >
                                +{t(lbl)}
                            </Btn>
                        ))}
                    </div>
                    <Textarea
                        rows={8}
                        value={instrVal}
                        placeholder={t(
                            "Describe architecture constraints, testing rules, or domain conventions...",
                        )}
                        onChange={(e) => setUi({ instructionsDraft: e.target.value })}
                    />
                </SectionCard>
            )}

            {ui.subTab === "memory" && (
                <SectionCard
                    title={t("Project Memory")}
                    subtitle={t("Bound to project: {name}", { name: project.name })}
                >
                    <SearchBox
                        value={ui.memQuery}
                        placeholder={t("Filter project memories...")}
                        onChange={(memQuery) => setUi({ memQuery })}
                    />
                    <div className={styles.settingsGrid2}>
                        <Input
                            placeholder={t("Key")}
                            value={ui.memKey}
                            onChange={(e) => setUi({ memKey: e.target.value })}
                        />
                        <Input
                            placeholder={t("Title")}
                            value={ui.memTitle}
                            onChange={(e) => setUi({ memTitle: e.target.value })}
                        />
                    </div>
                    <Input
                        placeholder={t("Tags (comma separated)")}
                        value={ui.memTags}
                        onChange={(e) => setUi({ memTags: e.target.value })}
                    />
                    <Textarea
                        rows={2}
                        placeholder={t("Details persisted for agents...")}
                        value={ui.memContent}
                        onChange={(e) => setUi({ memContent: e.target.value })}
                    />
                    <div className="h-between">
                        {ui.memEditId ? (
                            <Btn
                                size="xs"
                                variant="ghost"
                                onClick={() =>
                                    setUi({
                                        memEditId: undefined,
                                        memKey: "",
                                        memTitle: "",
                                        memContent: "",
                                        memTags: "",
                                    })
                                }
                            >
                                {t("Cancel")}
                            </Btn>
                        ) : (
                            <span />
                        )}
                        <Btn size="xs" variant="primary" onClick={saveMemory}>
                            {t("Save Project Memory")}
                        </Btn>
                    </div>
                    {filteredMemories.length === 0 ? (
                        <div className={styles.muted}>
                            {ui.memories.length === 0
                                ? t("No project-scoped memories yet.")
                                : t("No saved memories match this filter.")}
                        </div>
                    ) : (
                        filteredMemories.map((m) => (
                            <div key={m.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                    <span
                                        className={styles.row}
                                        style={{ flexWrap: "wrap", minWidth: 0 }}
                                    >
                                        <strong>{m.title}</strong>
                                        <Tag mono>{m.key}</Tag>
                                    </span>
                                    <div className={styles.row}>
                                        <Btn
                                            size="xs"
                                            variant="ghost"
                                            onClick={() =>
                                                setUi({
                                                    memEditId: m.id,
                                                    memKey: m.key,
                                                    memTitle: m.title,
                                                    memContent: m.content,
                                                    memTags: (m.tags ?? []).join(", "),
                                                })
                                            }
                                        >
                                            {t("Edit")}
                                        </Btn>
                                        <ConfirmButton
                                            iconOnly
                                            onConfirm={() =>
                                                void run(async () => {
                                                    await client.memory.delete({ memoryId: m.id });
                                                    setUi({
                                                        memories: ui.memories.filter(
                                                            (x) => x.id !== m.id,
                                                        ),
                                                    });
                                                })
                                            }
                                        />
                                    </div>
                                </div>
                                <div className={styles.muted}>{m.content}</div>
                                {m.tags && m.tags.length > 0 && (
                                    <div
                                        className={styles.row}
                                        style={{ flexWrap: "wrap", gap: 4 }}
                                    >
                                        {m.tags.map((tg) => (
                                            <Tag key={tg}>#{tg}</Tag>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))
                    )}
                </SectionCard>
            )}

            {ui.subTab === "permissions" && (
                <SectionCard title={t("Permission Rules ({count})", { count: rules.length })}>
                    <div className={styles.settingsGrid2}>
                        <Field label={t("Action")}>
                            <SelectMenu
                                value={ui.ruleDecision}
                                ariaLabel={t("Action")}
                                options={decisionOpts}
                                onChange={(ruleDecision) => setUi({ ruleDecision })}
                            />
                        </Field>
                        <Field label={t("Tool Name")}>
                            <Input
                                value={ui.ruleTool}
                                placeholder="bash_run"
                                onChange={(e) => setUi({ ruleTool: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Pattern (optional)")}>
                            <Input
                                value={ui.rulePattern}
                                placeholder="npm test*"
                                onChange={(e) => setUi({ rulePattern: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Description / Label (optional)")}>
                            <Input
                                value={ui.ruleNote}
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
