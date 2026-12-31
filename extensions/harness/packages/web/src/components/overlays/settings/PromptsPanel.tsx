import type { JsonObject, SkillInfo } from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import styles from "../../../styles/Overlays.module.css";
import { ArrowLeftIcon, ChevronRightIcon, RefreshIcon, SparklesIcon } from "../../ui/Icons.js";
import {
    Btn,
    EmptyState,
    Field,
    Segmented,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";

const PROMPT_SECTIONS = [
    ["globalPrompt", "Global Instructions", "Include shared workspace-wide instructions"],
    ["projectInstructions", "Project Instructions", "Include project-level markdown rules"],
    ["memory", "Relevant Memory", "Injected project and global memory entries"],
    ["skills", "Workspace Skills", "Discovered repository skills index"],
] as const;

type EditingTarget = "global" | "base" | "appendix";

export interface PromptsPanelState {
    readonly selectedDriverId: string;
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

    const [editing, setEditing] = useState<EditingTarget | null>(null);
    const [draftText, setDraftText] = useState("");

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

    const globalText = state.server.settings.customInstructions ?? "";
    const baseText = activeDriver?.promptConfig?.basePrompt ?? "";
    const appendixText = activeDriver?.promptConfig?.appendix ?? "";
    const disabledSections = activeDriver?.promptConfig?.disabledSections ?? [];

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
            .preview({
                threadId: activeThreadId,
                ...(activeDriverId ? { driverInstanceId: activeDriverId } : {}),
            })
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

    const openEditor = (target: EditingTarget) => {
        if (target === "global") setDraftText(globalText);
        else if (target === "base") setDraftText(baseText);
        else setDraftText(appendixText);
        setEditing(target);
    };

    const saveEditor = () => {
        if (!editing) return;
        if (editing === "global") {
            void run(async () => {
                await client.settings.update({ customInstructions: draftText });
                setEditing(null);
            }, t("Global instructions saved"));
            return;
        }
        if (!activeDriver) return;
        const nextBase = editing === "base" ? draftText : baseText;
        const nextAppendix = editing === "appendix" ? draftText : appendixText;
        void run(async () => {
            await client.providers.update({
                driverInstanceId: activeDriver.id,
                promptConfig: {
                    ...(nextBase.trim() ? { basePrompt: nextBase.trim() } : {}),
                    ...(nextAppendix.trim() ? { appendix: nextAppendix.trim() } : {}),
                    ...(disabledSections.length > 0
                        ? { disabledSections: [...disabledSections] }
                        : {}),
                },
            });
            setEditing(null);
        }, t("Agent prompt saved"));
    };

    const toggleSection = (key: string, enabled: boolean) => {
        if (!activeDriver) return;
        const next = enabled
            ? disabledSections.filter((x) => x !== key)
            : Array.from(new Set([...disabledSections, key]));
        void run(async () => {
            await client.providers.update({
                driverInstanceId: activeDriver.id,
                promptConfig: {
                    ...(baseText.trim() ? { basePrompt: baseText.trim() } : {}),
                    ...(appendixText.trim() ? { appendix: appendixText.trim() } : {}),
                    ...(next.length > 0 ? { disabledSections: next } : {}),
                },
            });
        });
    };

    const refreshPreview = () =>
        activeThreadId &&
        void run(async () => {
            setUi({ loadingPreview: true });
            const previewData = await client.prompts.preview({
                threadId: activeThreadId,
                ...(activeDriverId ? { driverInstanceId: activeDriverId } : {}),
            });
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

    const effectiveParts = useMemo(
        () =>
            (ui.previewData?.contextParts ?? [])
                .map((p) => ({
                    source: String(p.source ?? "context"),
                    content: String(p.content ?? "").trim(),
                }))
                .filter((p) => Boolean(p.content)),
        [ui.previewData],
    );
    const previewText = ui.previewData?.systemPrompt ?? ui.previewData?.composedText ?? "";

    if (editing !== null) {
        const driverName = activeDriver?.name ?? "";
        const meta =
            editing === "global"
                ? {
                      title: t("Edit Global Instructions"),
                      banner: t(
                          "Shared across all agents and projects. Injected into every session unless disabled per agent. Avoid duplicating repository-specific rules here.",
                      ),
                      label: t("Global Instructions"),
                      hint: t("Markdown supported. Leave empty to clear global instructions."),
                      placeholder: t(
                          "e.g. Always be concise, prefer explicit types, and run tests after edits...",
                      ),
                  }
                : editing === "base"
                  ? {
                        title: t("Edit Base System Prompt — {name}", { name: driverName }),
                        banner: t(
                            "Replaces the built-in default working guidelines for {name}. Leave empty to use the built-in default.",
                            { name: driverName },
                        ),
                        label: t("Base System Prompt (optional override)"),
                        hint: t("Applied at the start of every turn for this provider."),
                        placeholder: t("Leave empty to use built-in default working guidelines..."),
                    }
                  : {
                        title: t("Edit Agent Appendix — {name}", { name: driverName }),
                        banner: t(
                            "Appended after Global Instructions and Project Instructions for {name}. Use this for provider-specific tone, tool rules, or constraints.",
                            { name: driverName },
                        ),
                        label: t("Agent Appendix"),
                        hint: t("No need to repeat Global Instructions here."),
                        placeholder: t(
                            "Engine-specific instructions (no need to repeat Global Instructions)...",
                        ),
                    };

        return (
            <div className={styles.editorView}>
                <div className={styles.editorHeader}>
                    <Btn
                        size="xs"
                        variant="ghost"
                        icon={<ArrowLeftIcon size={13} />}
                        onClick={() => setEditing(null)}
                    >
                        {t("Back")}
                    </Btn>
                    <h3 className={styles.editorTitle}>{meta.title}</h3>
                    <div className={styles.row}>
                        <Btn size="xs" variant="ghost" onClick={() => setEditing(null)}>
                            {t("Cancel")}
                        </Btn>
                        <Btn size="xs" variant="primary" onClick={saveEditor}>
                            {t("Save")}
                        </Btn>
                    </div>
                </div>

                <div className={styles.editorBanner}>{meta.banner}</div>

                <Field label={meta.label} hint={meta.hint}>
                    <Textarea
                        className={styles.longTextEditorTall}
                        value={draftText}
                        placeholder={meta.placeholder}
                        onChange={(e) => setDraftText(e.target.value)}
                    />
                </Field>

                <div className="h-between">
                    <span className={`${styles.muted} h-mono`}>
                        {t("{chars} chars · ~{tokens} tokens", {
                            chars: draftText.length,
                            tokens: Math.ceil(draftText.length / 4),
                        })}
                    </span>
                    {draftText.length > 0 && (
                        <Btn size="xs" variant="ghost" onClick={() => setDraftText("")}>
                            {t("Clear")}
                        </Btn>
                    )}
                </div>
            </div>
        );
    }

    return (
        <div className="h-col" style={{ gap: 20 }}>
            <section className={styles.flatPane}>
                <div className={styles.flatPaneHead}>
                    <div className="h-col" style={{ gap: 2 }}>
                        <h3 className={styles.flatPaneTitle}>{t("Global Instructions")}</h3>
                        <span className={styles.muted}>
                            {t(
                                "Shared across all agents and projects. Avoid duplicating repository-specific rules here.",
                            )}
                        </span>
                    </div>
                    <div className={styles.row}>
                        {globalText.trim() && (
                            <span className={`${styles.muted} h-mono`}>
                                {t("~{tokens} tokens", {
                                    tokens: Math.ceil(globalText.length / 4),
                                })}
                            </span>
                        )}
                        <Btn
                            size="xs"
                            variant={globalText.trim() ? "secondary" : "primary"}
                            onClick={() => openEditor("global")}
                        >
                            {t("Edit")}
                        </Btn>
                    </div>
                </div>
                {globalText.trim() ? (
                    <div className={styles.readonlyDoc}>{globalText}</div>
                ) : (
                    <div className={styles.muted}>
                        {t("No global instructions configured yet.")}
                    </div>
                )}
            </section>

            <section className={styles.flatPane}>
                <div className={styles.flatPaneHead}>
                    <h3 className={styles.flatPaneTitle}>{t("Per-Agent Prompt Parts")}</h3>
                    <div style={{ minWidth: 200 }}>
                        <SelectMenu
                            className={styles.settingsFullSelect}
                            value={activeDriverId}
                            ariaLabel={t("Select Agent Provider")}
                            options={drivers.map((d) => ({ value: d.id, label: d.name }))}
                            onChange={(v) => setUi({ selectedDriverId: v })}
                        />
                    </div>
                </div>

                <div className={styles.flatList}>
                    <div className={styles.flatRow}>
                        <div className={styles.flatRowMain}>
                            <div className={styles.row}>
                                <strong>{t("Base System Prompt (optional override)")}</strong>
                                {baseText.trim() && (
                                    <Tag mono>
                                        {t("~{tokens} tokens", {
                                            tokens: Math.ceil(baseText.length / 4),
                                        })}
                                    </Tag>
                                )}
                            </div>
                            <div className={styles.flatRowPreview}>
                                {baseText.trim()
                                    ? baseText
                                    : t("Using built-in default working guidelines.")}
                            </div>
                        </div>
                        <Btn
                            size="xs"
                            variant="secondary"
                            disabled={!activeDriver}
                            onClick={() => openEditor("base")}
                        >
                            {t("Edit")}
                        </Btn>
                    </div>

                    <div className={styles.flatRow}>
                        <div className={styles.flatRowMain}>
                            <div className={styles.row}>
                                <strong>{t("Agent Appendix")}</strong>
                                {appendixText.trim() && (
                                    <Tag mono>
                                        {t("~{tokens} tokens", {
                                            tokens: Math.ceil(appendixText.length / 4),
                                        })}
                                    </Tag>
                                )}
                            </div>
                            <div className={styles.flatRowPreview}>
                                {appendixText.trim()
                                    ? appendixText
                                    : t("No agent appendix configured.")}
                            </div>
                        </div>
                        <Btn
                            size="xs"
                            variant="secondary"
                            disabled={!activeDriver}
                            onClick={() => openEditor("appendix")}
                        >
                            {t("Edit")}
                        </Btn>
                    </div>
                </div>

                <div className="h-col" style={{ gap: 6, marginTop: 4 }}>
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
            </section>

            <section className={styles.flatPane}>
                <div className={styles.flatPaneHead}>
                    <div className="h-col" style={{ gap: 2 }}>
                        <h3 className={styles.flatPaneTitle}>{t("Composed Prompt Preview")}</h3>
                        <span className={`${styles.muted} h-mono`}>
                            {t("~{tokens} tokens", { tokens: Math.ceil(previewText.length / 4) })}
                        </span>
                    </div>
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
                </div>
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
                    <div className={styles.flatList}>
                        {effectiveParts.map((part, i) => (
                            <div
                                key={`${part.source}:${i}`}
                                className="h-col"
                                style={{
                                    gap: 6,
                                    padding: "10px 0",
                                    borderBottom: "1px solid var(--border-hairline)",
                                }}
                            >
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
                        ))}
                    </div>
                ) : (
                    <pre className={styles.codePreview}>{previewText || t("(empty)")}</pre>
                )}
            </section>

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
                        <div className={styles.flatList}>
                            {skillList.map((sk) => {
                                const open = ui.openSkill?.name === sk.name;
                                return (
                                    <div
                                        key={`${sk.source}:${sk.name}`}
                                        className="h-col"
                                        style={{
                                            gap: 6,
                                            padding: "10px 0",
                                            borderBottom: "1px solid var(--border-hairline)",
                                        }}
                                    >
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
                            })}
                        </div>
                    )}
                </div>
            </details>
        </div>
    );
}
