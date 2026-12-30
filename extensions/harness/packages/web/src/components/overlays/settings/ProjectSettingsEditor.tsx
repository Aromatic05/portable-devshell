import type {
    ApprovalProfile,
    ExecutionMode,
    MemoryEntry,
    PermissionDecision,
    ProjectScript,
    ReasoningEffort,
    TriggerKind,
    TriggerRecord,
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
import { PlayIcon, PlusIcon, TrashIcon } from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    EmptyState,
    Field,
    IconBtn,
    Input,
    SearchBox,
    SectionCard,
    Segmented,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";

export type ProjectSubTab =
    "general" | "instructions" | "memory" | "permissions" | "triggers" | "danger";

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
    readonly scriptName: string;
    readonly scriptCmd: string;
    readonly ruleDecision: PermissionDecision;
    readonly ruleTool: string;
    readonly rulePattern: string;
    readonly ruleNote: string;
    readonly memories: readonly MemoryEntry[];
    readonly memQuery: string;
    readonly memKey: string;
    readonly memTitle: string;
    readonly memContent: string;
    readonly triggers: readonly TriggerRecord[];
    readonly trigSessionId: string;
    readonly trigName: string;
    readonly trigKind: TriggerKind;
    readonly trigCron: string;
    readonly trigPrompt: string;
    readonly trigIsolated: boolean;
}

export const INITIAL_PROJECT_STATE: ProjectEditorState = {
    subTab: "general",
    scriptName: "",
    scriptCmd: "",
    ruleDecision: "allow",
    ruleTool: "",
    rulePattern: "",
    ruleNote: "",
    memories: [],
    memQuery: "",
    memKey: "",
    memTitle: "",
    memContent: "",
    triggers: [],
    trigSessionId: "",
    trigName: "",
    trigKind: "cron",
    trigCron: "0 9 * * *",
    trigPrompt: "",
    trigIsolated: false,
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
    const projectSessions = useMemo(
        () =>
            Object.values(state.server.sessions).filter(
                (s) => s.projectId === pid && s.lifecycle === "alive",
            ),
        [state.server.sessions, pid],
    );
    const rules = useMemo(
        () =>
            Object.values(state.server.permissionRules).filter(
                (r) => r.scope === "project" && r.projectId === pid,
            ),
        [state.server.permissionRules, pid],
    );

    useEffect(() => {
        if (!pid) return;
        let alive = true;
        const q = ui.memQuery.trim();
        const req = q
            ? client.memory.search({ projectId: pid, query: q })
            : client.memory.list({ scope: "project", projectId: pid });
        void req.then((memories) => alive && setUi({ memories })).catch(() => {});
        return () => {
            alive = false;
        };
    }, [client, pid, ui.memQuery, setUi]);

    useEffect(() => {
        if (!pid) return;
        let alive = true;
        void client.automation
            .listTriggers()
            .then((all) => {
                const sids = new Set(
                    Object.values(state.server.sessions)
                        .filter((s) => s.projectId === pid)
                        .map((s) => s.id),
                );
                if (alive) setUi({ triggers: all.filter((tr) => sids.has(tr.sessionId)) });
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [client, pid, state.server.sessions, setUi]);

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

    const addScript = () => {
        if (!ui.scriptName.trim() || !ui.scriptCmd.trim()) return;
        const scripts: ProjectScript[] = [
            ...(project.scripts ?? []),
            { id: `scr_${Date.now()}`, name: ui.scriptName.trim(), command: ui.scriptCmd.trim() },
        ];
        void run(async () => {
            await client.projects.update({ projectId: project.id, scripts });
            setUi({ scriptName: "", scriptCmd: "" });
        }, t("Script added"));
    };

    const saveMemory = () => {
        if (!ui.memKey.trim() || !ui.memContent.trim()) return;
        void run(async () => {
            await client.memory.upsert({
                scope: "project",
                projectId: project.id,
                key: ui.memKey.trim(),
                title: ui.memTitle.trim() || ui.memKey.trim(),
                content: ui.memContent.trim(),
            });
            const memories = await client.memory.list({ scope: "project", projectId: project.id });
            setUi({ memories, memKey: "", memTitle: "", memContent: "" });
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

    const addTrigger = () => {
        const sid = ui.trigSessionId || projectSessions[0]?.id;
        if (!sid || !ui.trigName.trim() || !ui.trigPrompt.trim()) return;
        void run(async () => {
            const created = await client.automation.createTrigger({
                sessionId: sid,
                name: ui.trigName.trim(),
                kind: ui.trigKind,
                prompt: ui.trigPrompt.trim(),
                isolated: ui.trigIsolated,
                ...(ui.trigKind === "cron"
                    ? { cronExpression: ui.trigCron.trim() || "0 9 * * *" }
                    : {}),
                ...(ui.trigKind === "interval" ? { intervalMs: 3600_000 } : {}),
            });
            setUi({ triggers: [created, ...ui.triggers], trigName: "", trigPrompt: "" });
        });
    };

    const toggleTrig = (tr: TriggerRecord, enabled: boolean) =>
        void run(async () => {
            const u = await client.automation.updateTrigger({ triggerId: tr.id, enabled });
            setUi({ triggers: ui.triggers.map((x) => (x.id === tr.id ? u : x)) });
        });

    const delTrig = (id: string) =>
        void run(async () => {
            await client.automation.deleteTrigger({ triggerId: id });
            setUi({ triggers: ui.triggers.filter((x) => x.id !== id) });
        });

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
                    <Textarea
                        rows={2}
                        placeholder={t("Details persisted for agents...")}
                        value={ui.memContent}
                        onChange={(e) => setUi({ memContent: e.target.value })}
                    />
                    <div className="h-between">
                        <span />
                        <Btn size="xs" variant="primary" onClick={saveMemory}>
                            {t("Save Project Memory")}
                        </Btn>
                    </div>
                    {ui.memories.length === 0 ? (
                        <div className={styles.muted}>{t("No project-scoped memories yet.")}</div>
                    ) : (
                        ui.memories.map((m) => (
                            <div key={m.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                    <span className={styles.row}>
                                        <strong>{m.title}</strong>
                                        <Tag mono>{m.key}</Tag>
                                    </span>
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
                                <div className={styles.muted}>{m.content}</div>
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

            {ui.subTab === "triggers" && (
                <>
                    <SectionCard title={t("Project Scripts")}>
                        {(project.scripts ?? []).map((s) => (
                            <div key={s.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                    <div className="h-col h-grow">
                                        <strong>{s.name}</strong>
                                        <code className={styles.muted}>{s.command}</code>
                                    </div>
                                    <IconBtn
                                        label={t("Remove")}
                                        onClick={() =>
                                            void run(
                                                () =>
                                                    client.projects.update({
                                                        projectId: project.id,
                                                        scripts: (project.scripts ?? []).filter(
                                                            (x) => x.id !== s.id,
                                                        ),
                                                    }),
                                                t("Script removed"),
                                            )
                                        }
                                    >
                                        <TrashIcon size={12} />
                                    </IconBtn>
                                </div>
                            </div>
                        ))}
                        <div className={styles.row}>
                            <Input
                                placeholder={t("Name")}
                                value={ui.scriptName}
                                onChange={(e) => setUi({ scriptName: e.target.value })}
                            />
                            <Input
                                placeholder={t("Script command")}
                                value={ui.scriptCmd}
                                onChange={(e) => setUi({ scriptCmd: e.target.value })}
                            />
                            <Btn size="xs" icon={<PlusIcon size={12} />} onClick={addScript}>
                                {t("Add")}
                            </Btn>
                        </div>
                    </SectionCard>
                    <SectionCard title={t("Automation")}>
                        <div className={styles.settingsGrid2}>
                            <Field label={t("Sessions")}>
                                <SelectMenu
                                    value={ui.trigSessionId || projectSessions[0]?.id || ""}
                                    ariaLabel={t("Sessions")}
                                    options={projectSessions.map((s) => ({
                                        value: s.id,
                                        label: s.title,
                                    }))}
                                    onChange={(trigSessionId) => setUi({ trigSessionId })}
                                />
                            </Field>
                            <Field label={t("Label")}>
                                <Input
                                    value={ui.trigName}
                                    placeholder={t("Morning Check")}
                                    onChange={(e) => setUi({ trigName: e.target.value })}
                                />
                            </Field>
                            <Field label={t("Schedule")}>
                                <Segmented
                                    value={ui.trigKind}
                                    options={[
                                        { value: "cron", label: t("Cron") },
                                        { value: "interval", label: t("Delay") },
                                        { value: "event", label: t("Event") },
                                        { value: "callback", label: t("HTTP Callback") },
                                    ]}
                                    onChange={(trigKind) => setUi({ trigKind })}
                                />
                            </Field>
                            {ui.trigKind === "cron" && (
                                <Field label={t("Cron Expression")}>
                                    <Input
                                        value={ui.trigCron}
                                        onChange={(e) => setUi({ trigCron: e.target.value })}
                                    />
                                </Field>
                            )}
                        </div>
                        <Textarea
                            rows={2}
                            placeholder={t("Prompt injected when trigger fires...")}
                            value={ui.trigPrompt}
                            onChange={(e) => setUi({ trigPrompt: e.target.value })}
                        />
                        <div className="h-between">
                            <Switch
                                checked={ui.trigIsolated}
                                label={t("Isolated branch per fire")}
                                onChange={(trigIsolated) => setUi({ trigIsolated })}
                            />
                            <Btn size="xs" variant="primary" onClick={addTrigger}>
                                {t("Create Trigger")}
                            </Btn>
                        </div>
                        {ui.triggers.map((tr) => (
                            <div key={tr.id} className={styles.itemCard}>
                                <div className={styles.itemHead}>
                                    <span className={styles.row}>
                                        <strong>{tr.name}</strong>
                                        <Tag>{tr.kind}</Tag>
                                    </span>
                                    <div className={styles.row}>
                                        <Switch
                                            checked={tr.enabled}
                                            ariaLabel={tr.name}
                                            onChange={(en) => toggleTrig(tr, en)}
                                        />
                                        <IconBtn
                                            label={t("Fire Now")}
                                            onClick={() =>
                                                void run(() =>
                                                    client.automation.fireTrigger({
                                                        triggerId: tr.id,
                                                    }),
                                                )
                                            }
                                        >
                                            <PlayIcon size={12} />
                                        </IconBtn>
                                        <ConfirmButton iconOnly onConfirm={() => delTrig(tr.id)} />
                                    </div>
                                </div>
                            </div>
                        ))}
                    </SectionCard>
                </>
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
