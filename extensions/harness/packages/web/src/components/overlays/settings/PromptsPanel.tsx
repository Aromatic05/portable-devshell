import type { JsonObject, SkillInfo } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import styles from "../../../styles/Overlays.module.css";
import { ChevronRightIcon, RefreshIcon, SparklesIcon } from "../../ui/Icons.js";
import {
    Btn,
    EmptyState,
    Field,
    SectionCard,
    Segmented,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";

const PROMPT_SECTIONS = [
    ["globalPrompt", "Global Instructions", "Include shared workspace-wide instructions"],
    ["projectInstructions", "Project Instructions", "Include project-level markdown rules"],
    [
        "workspaceFiles",
        "Workspace Files (AGENTS.md / CLAUDE.md)",
        "Auto-discovered repository instruction files",
    ],
    ["devshellContext", "DevShell Context", "Workspace topology, remotes, and MCP tool hints"],
    ["memory", "Relevant Memory", "Injected project and global memory entries"],
    ["skills", "Workspace Skills", "Discovered repository skills index"],
] as const;

export interface PromptsPanelState {
    readonly globalDraft?: string;
    readonly selectedDriverId: string;
    readonly baseDraft?: string;
    readonly appendixDraft?: string;
    readonly disabledSectionsDraft?: readonly string[];
    readonly previewThreadId: string;
    readonly previewMode: "parts" | "raw";
    readonly previewData?: {
        readonly systemPrompt?: string;
        readonly composedText?: string;
        readonly contextParts: readonly JsonObject[];
    };
    readonly loadingPreview: boolean;
    readonly skills: readonly SkillInfo[];
    readonly loadingSkills: boolean;
    readonly openSkill?: { readonly name: string; readonly content: string };
}

export const INITIAL_PROMPTS_STATE: PromptsPanelState = {
    selectedDriverId: "",
    previewThreadId: "",
    previewMode: "parts",
    loadingPreview: false,
    skills: [],
    loadingSkills: false,
};

export function PromptsPanel({
    ui,
    setUi,
    projectId,
}: {
    readonly ui: PromptsPanelState;
    readonly setUi: (patch: Partial<PromptsPanelState>) => void;
    readonly projectId?: string;
}) {
    const { client } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const run = useRunAction();

    const drivers = useMemo(() => Object.values(state.server.drivers), [state.server.drivers]);
    const threads = useMemo(
        () =>
            Object.values(state.server.threads)
                .filter((th) => th.role === "main")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        [state.server.threads],
    );
    const activeDriverId = state.server.drivers[ui.selectedDriverId]
        ? ui.selectedDriverId
        : (drivers[0]?.id ?? "");
    const activeDriver = activeDriverId ? state.server.drivers[activeDriverId] : undefined;
    const activeThreadId = state.server.threads[ui.previewThreadId]
        ? ui.previewThreadId
        : (state.ui.route.threadId ?? threads[0]?.id ?? "");

    const globalText = ui.globalDraft ?? state.server.settings.customInstructions ?? "";
    const baseText = ui.baseDraft ?? activeDriver?.promptConfig?.basePrompt ?? "";
    const appendixText = ui.appendixDraft ?? activeDriver?.promptConfig?.appendix ?? "";
    const disabledSections =
        ui.disabledSectionsDraft ?? activeDriver?.promptConfig?.disabledSections ?? [];

    useEffect(() => {
        let alive = true;
        setUi({ loadingSkills: true });
        void client.skills
            .list(projectId ? { projectId } : undefined)
            .then((skills) => alive && setUi({ skills, loadingSkills: false }))
            .catch(() => alive && setUi({ loadingSkills: false }));
        return () => {
            alive = false;
        };
    }, [client, projectId, setUi]);

    useEffect(() => {
        if (!activeThreadId) return;
        let alive = true;
        setUi({ loadingPreview: true });
        void client.prompts
            .preview({ threadId: activeThreadId })
            .then((previewData) => alive && setUi({ previewData, loadingPreview: false }))
            .catch(() => alive && setUi({ loadingPreview: false }));
        return () => {
            alive = false;
        };
    }, [
        client,
        activeThreadId,
        activeDriverId,
        state.server.settings.customInstructions,
        activeDriver?.promptConfig,
        setUi,
    ]);

    const saveGlobal = () =>
        void run(async () => {
            await client.settings.update({ customInstructions: globalText });
            setUi({ globalDraft: undefined });
        }, t("Global instructions saved"));

    const saveAgent = () =>
        activeDriver &&
        void run(async () => {
            await client.providers.update({
                driverInstanceId: activeDriver.id,
                promptConfig: {
                    ...(baseText.trim() ? { basePrompt: baseText.trim() } : {}),
                    ...(appendixText.trim() ? { appendix: appendixText.trim() } : {}),
                    ...(disabledSections.length > 0
                        ? { disabledSections: [...disabledSections] }
                        : {}),
                },
            });
            setUi({
                baseDraft: undefined,
                appendixDraft: undefined,
                disabledSectionsDraft: undefined,
            });
        }, t("Agent prompt saved"));

    const toggleSection = (key: string, enabled: boolean) => {
        const next = enabled
            ? disabledSections.filter((x) => x !== key)
            : Array.from(new Set([...disabledSections, key]));
        setUi({ disabledSectionsDraft: next });
    };

    const refreshPreview = () =>
        activeThreadId &&
        void run(async () => {
            setUi({ loadingPreview: true });
            const previewData = await client.prompts.preview({ threadId: activeThreadId });
            setUi({ previewData, loadingPreview: false });
        });

    const refreshSkills = () =>
        void run(async () => {
            setUi({ loadingSkills: true });
            const skills = await client.skills.refresh(projectId ? { projectId } : undefined);
            setUi({ skills, loadingSkills: false });
        }, t("Skills refreshed"));

    const toggleSkill = (name: string) => {
        if (ui.openSkill?.name === name) return setUi({ openSkill: undefined });
        void run(async () => {
            const res = await client.skills.get({ name, ...(projectId ? { projectId } : {}) });
            setUi({ openSkill: { name, content: res.content || t("(empty)") } });
        });
    };

    const skillList = ui.skills.length > 0 ? ui.skills : state.server.skills;
    const disabledSet = useMemo(() => new Set(disabledSections), [disabledSections]);

    // Merge server-computed layers with active driver prompt parts & skills index; preserve multiple entries per source
    const effectiveParts = useMemo(() => {
        const parts: { readonly source: string; readonly content: string }[] = [];
        const presentSources = new Set<string>();
        const push = (source: string, content?: string) => {
            const trimmed = content?.trim();
            if (!trimmed) return;
            presentSources.add(source);
            parts.push({ source, content: trimmed });
        };
        const isDisabledSource = (src: string) =>
            ((src === "global_settings" || src === "global") && disabledSet.has("globalPrompt")) ||
            ((src === "project" || src === "project_instructions") &&
                disabledSet.has("projectInstructions")) ||
            ((src === "workspace" || src === "workspace_file" || src === "workspace_files") &&
                disabledSet.has("workspaceFiles")) ||
            ((src === "devshell" || src === "devshell_context") &&
                disabledSet.has("devshellContext")) ||
            (src === "memory" && disabledSet.has("memory")) ||
            (src === "skills" && disabledSet.has("skills"));

        if (baseText.trim()) push("base", baseText);
        if (appendixText.trim()) push("agent_appendix", appendixText);
        for (const p of ui.previewData?.contextParts ?? []) {
            const src = String(p.source ?? "context");
            if (isDisabledSource(src)) continue;
            push(src, String(p.content ?? ""));
        }
        if (
            !disabledSet.has("globalPrompt") &&
            !presentSources.has("global_settings") &&
            !presentSources.has("global") &&
            globalText.trim()
        ) {
            push("global_settings", globalText);
        }
        if (!disabledSet.has("skills") && !presentSources.has("skills") && skillList.length > 0) {
            push(
                "skills",
                skillList
                    .map((s) => `- $${s.name}${s.description ? `: ${s.description}` : ""}`)
                    .join("\n"),
            );
        }
        return parts;
    }, [baseText, globalText, appendixText, ui.previewData, disabledSet, skillList]);

    const previewText = useMemo(
        () =>
            effectiveParts.length > 0
                ? effectiveParts.map((p) => p.content).join("\n\n")
                : (ui.previewData?.composedText ?? ui.previewData?.systemPrompt ?? ""),
        [effectiveParts, ui.previewData],
    );

    return (
        <>
            <SectionCard
                title={t("Global Instructions")}
                subtitle={t(
                    "Shared across all agents and projects. Avoid duplicating repository-specific rules here.",
                )}
                actions={
                    <Btn size="xs" variant="primary" onClick={saveGlobal}>
                        {t("Save Global Instructions")}
                    </Btn>
                }
            >
                <Textarea
                    rows={3}
                    value={globalText}
                    placeholder={t(
                        "e.g. Always be concise, prefer explicit types, and run tests after edits...",
                    )}
                    onChange={(e) => setUi({ globalDraft: e.target.value })}
                />
                <div className="h-between">
                    <span className={`${styles.muted} h-mono`}>
                        {t("{chars} chars · ~{tokens} tokens", {
                            chars: globalText.length,
                            tokens: Math.ceil(globalText.length / 4),
                        })}
                    </span>
                </div>
            </SectionCard>

            <SectionCard
                title={t("Per-Agent Prompt Parts")}
                actions={
                    <Btn size="xs" variant="primary" disabled={!activeDriver} onClick={saveAgent}>
                        {t("Save Agent Prompt")}
                    </Btn>
                }
            >
                <Field label={t("Select Agent Provider")}>
                    <SelectMenu
                        className={styles.settingsFullSelect}
                        value={activeDriverId}
                        ariaLabel={t("Select Agent Provider")}
                        options={drivers.map((d) => ({ value: d.id, label: d.name }))}
                        onChange={(v) =>
                            setUi({
                                selectedDriverId: v,
                                baseDraft: undefined,
                                appendixDraft: undefined,
                                disabledSectionsDraft: undefined,
                            })
                        }
                    />
                </Field>
                <div className={styles.settingsGrid2}>
                    <Field label={t("Base System Prompt (optional override)")}>
                        <Textarea
                            rows={3}
                            value={baseText}
                            placeholder={t(
                                "Leave empty to use built-in default working guidelines...",
                            )}
                            onChange={(e) => setUi({ baseDraft: e.target.value })}
                        />
                    </Field>
                    <Field label={t("Agent Appendix")}>
                        <Textarea
                            rows={3}
                            value={appendixText}
                            placeholder={t(
                                "Engine-specific instructions (no need to repeat Global Instructions)...",
                            )}
                            onChange={(e) => setUi({ appendixDraft: e.target.value })}
                        />
                    </Field>
                </div>
                <div className="h-col" style={{ gap: 6 }}>
                    <span className="h-field-label">{t("Context Module Toggles")}</span>
                    <div className={styles.promptSectionGrid}>
                        {PROMPT_SECTIONS.map(([key, label, desc]) => {
                            const enabled = !disabledSet.has(key);
                            return (
                                <div key={key} className={styles.promptSectionRow}>
                                    <div className="h-col h-grow" style={{ gap: 2 }}>
                                        <span style={{ fontSize: 12, fontWeight: 500 }}>
                                            {t(label)}
                                        </span>
                                        <span className={styles.muted}>{t(desc)}</span>
                                    </div>
                                    <Switch
                                        checked={enabled}
                                        ariaLabel={t(label)}
                                        onChange={(v) => toggleSection(key, v)}
                                    />
                                </div>
                            );
                        })}
                    </div>
                </div>
            </SectionCard>

            <SectionCard
                title={t("Composed Prompt Preview")}
                subtitle={t("~{tokens} tokens", { tokens: Math.ceil(previewText.length / 4) })}
                actions={
                    <div className={styles.row}>
                        <Segmented
                            value={ui.previewMode}
                            options={[
                                { value: "parts", label: t("Parts View") },
                                { value: "raw", label: t("Raw Combined") },
                            ]}
                            onChange={(previewMode) => setUi({ previewMode })}
                        />
                        <Btn
                            size="xs"
                            icon={<RefreshIcon size={12} />}
                            disabled={!activeThreadId || ui.loadingPreview}
                            onClick={refreshPreview}
                        >
                            {t("Refresh")}
                        </Btn>
                    </div>
                }
            >
                {threads.length > 0 && (
                    <SelectMenu
                        className={styles.settingsFullSelect}
                        value={activeThreadId}
                        ariaLabel={t("Preview session context")}
                        options={threads.map((th) => ({
                            value: th.id,
                            label: state.server.sessions[th.sessionId]?.title || th.id,
                        }))}
                        onChange={(previewThreadId) => setUi({ previewThreadId })}
                    />
                )}
                {ui.loadingPreview && effectiveParts.length === 0 ? (
                    <div className={styles.muted}>{t("Loading...")}</div>
                ) : ui.previewMode === "parts" && effectiveParts.length > 0 ? (
                    effectiveParts.map((part, i) => (
                        <div key={`${part.source}:${i}`} className={styles.itemCard}>
                            <div className="h-between">
                                <Tag variant="blue" mono>
                                    {part.source}
                                </Tag>
                                <span className={`${styles.muted} h-mono`}>
                                    {t("~{tokens} tokens", {
                                        tokens: Math.ceil(part.content.length / 4),
                                    })}
                                </span>
                            </div>
                            <pre className={styles.codePreview}>{part.content}</pre>
                        </div>
                    ))
                ) : (
                    <pre className={styles.codePreview}>{previewText || t("(empty)")}</pre>
                )}
            </SectionCard>

            <details className={styles.skillsDetails}>
                <summary className={styles.skillsSummary}>
                    <span className={styles.row}>
                        <ChevronRightIcon size={13} />
                        <SparklesIcon size={14} />
                        <strong style={{ fontSize: 13.5 }}>{t("DevShell Skills")}</strong>
                        <Tag>{skillList.length}</Tag>
                    </span>
                    <Btn
                        size="xs"
                        icon={<RefreshIcon size={12} />}
                        disabled={ui.loadingSkills}
                        onClick={(e) => {
                            e.preventDefault();
                            refreshSkills();
                        }}
                    >
                        {ui.loadingSkills ? t("Refreshing...") : t("Refresh")}
                    </Btn>
                </summary>
                <div className={styles.skillsDetailsBody}>
                    {skillList.length === 0 ? (
                        <EmptyState icon={<SparklesIcon size={18} />} title={t("No matches")} />
                    ) : (
                        skillList.map((sk) => {
                            const open = ui.openSkill?.name === sk.name;
                            return (
                                <div key={`${sk.source}:${sk.name}`} className={styles.itemCard}>
                                    <div className={styles.itemHead}>
                                        <button
                                            type="button"
                                            className="h-row h-grow"
                                            onClick={() => toggleSkill(sk.name)}
                                        >
                                            <strong className="h-ellipsis">${sk.name}</strong>
                                            <Tag>{sk.source}</Tag>
                                        </button>
                                        <Btn
                                            size="xs"
                                            variant="ghost"
                                            onClick={() => toggleSkill(sk.name)}
                                        >
                                            {open ? t("Hide") : t("Details")}
                                        </Btn>
                                    </div>
                                    {sk.description && (
                                        <div className={styles.muted}>{sk.description}</div>
                                    )}
                                    {open && (
                                        <pre className={styles.codePreview}>
                                            {ui.openSkill?.content}
                                        </pre>
                                    )}
                                </div>
                            );
                        })
                    )}
                </div>
            </details>
        </>
    );
}
