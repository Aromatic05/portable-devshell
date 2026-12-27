import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useI18n } from "../../../lib/i18n.js";
import * as Ic from "../../ui/Icons.js";
import { Textarea } from "../../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../../ui/PopoverMenu.js";
import { Btn, FieldRow, Tag, useAsyncAction } from "../../ui/Primitives.js";
import { Switch } from "../../ui/Switch.js";
import { ErrBox, SecGroup, SpinBtn } from "./SettingsLeftRail.js";

const PROMPT_SECTION_DEFS: ReadonlyArray<readonly [keyof C.PromptSectionToggles, string, string]> =
    [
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
    ];

const PROMPT_SOURCE_TAGS: Readonly<Record<C.PromptPreviewPart["source"], string>> = {
    base: "[Base]",
    global: "[Global]",
    agent: "[Agent]",
    project: "[Project]",
    workspace: "[Workspace]",
    devshell: "[DevShell]",
    memory: "[Memory]",
    skills: "[Skills]",
    bot: "[Bot]",
};

interface AgentPromptDraft {
    basePrompt: string;
    appendix: string;
    sections: Record<keyof C.PromptSectionToggles, boolean | undefined>;
}

const makeDraft = (cfg?: C.DriverInstanceConfig): AgentPromptDraft => ({
    basePrompt: cfg?.promptConfig?.basePrompt ?? "",
    appendix: cfg?.promptConfig?.appendix ?? "",
    sections: { ...(cfg?.promptConfig?.sections ?? {}) } as AgentPromptDraft["sections"],
});

const PromptFooter = (p: {
    left: ReactNode;
    dirty: boolean;
    busy: boolean;
    submitDisabled?: boolean;
    saveLabel: string;
    onReset: () => void;
    t: (k: string) => string;
}) => (
    <div className="settings-form-actions">
        <span className="settings-muted">{p.left}</span>
        <div className="settings-card-actions">
            {p.dirty && (
                <Btn size="sm" disabled={p.busy} onClick={p.onReset}>
                    {p.t("Reset")}
                </Btn>
            )}
            <Btn variant="primary" size="sm" type="submit" disabled={p.submitDisabled ?? p.busy}>
                {p.t(p.busy ? "Saving..." : p.saveLabel)}
            </Btn>
        </div>
    </div>
);

export function PromptsPanel(p: {
    client: HarnessClient;
    gs: C.GlobalSettings;
    drivers: readonly C.DriverStatusEntry[];
    projects: readonly C.ProjectRecord[];
    activeThread?: C.ThreadRecord;
}) {
    const { t } = useI18n();
    const { client, gs, drivers, projects, activeThread } = p;
    const [globalOverride, setGlobalOverride] = useState<string | null>(null);
    const globalDraft = globalOverride ?? gs.globalPrompt ?? "";
    const globalAction = useAsyncAction();

    const [selDriverId, setSelDriverId] = useState(drivers[0]?.config.id ?? "");
    const selDriver = useMemo(
        () => drivers.find((d) => d.config.id === selDriverId) ?? drivers[0],
        [drivers, selDriverId],
    );
    const [agentOverride, setAgentOverride] = useState<AgentPromptDraft | null>(null);
    const agentDraft = agentOverride ?? makeDraft(selDriver?.config);
    const agentAction = useAsyncAction();

    const [previewProjectId, setPreviewProjectId] = useState(
        () => activeThread?.projectId ?? projects[0]?.id ?? "",
    );
    const [previewRaw, setPreviewRaw] = useState(false);
    const [previewNonce, setPreviewNonce] = useState(0);
    const [preview, setPreview] = useState<C.PromptPreviewResponse | undefined>();
    const [previewBusy, setPreviewBusy] = useState(false);
    const [previewErr, setPreviewErr] = useState<string | undefined>();

    useEffect(() => {
        if (previewProjectId && !projects.some((pr) => pr.id === previewProjectId))
            setPreviewProjectId(projects[0]?.id ?? "");
    }, [projects, previewProjectId]);

    useEffect(() => {
        if (!selDriver) return setPreview(undefined);
        let cancelled = false;
        setPreviewBusy(true);
        setPreviewErr(undefined);
        void client
            .getPromptPreview(selDriver.config.id, previewProjectId || undefined)
            .then(
                (res) =>
                    !cancelled && setPreview(res && Array.isArray(res.parts) ? res : undefined),
            )
            .catch((err: unknown) => {
                if (!cancelled) {
                    setPreview(undefined);
                    setPreviewErr(err instanceof Error ? err.message : String(err));
                }
            })
            .finally(() => !cancelled && setPreviewBusy(false));
        return () => {
            cancelled = true;
        };
    }, [
        client,
        selDriver?.config.id,
        selDriver?.config.promptConfig,
        gs.globalPrompt,
        previewProjectId,
        previewNonce,
    ]);

    const projectOpts = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: t("Global only (no project)") },
            ...projects.map((pr) => ({
                value: pr.id,
                label: pr.name,
                description: `${pr.target.instance}:${pr.target.path}`,
            })),
        ],
        [projects, t],
    );

    const editAgent = (fn: (d: AgentPromptDraft) => AgentPromptDraft) => {
        setAgentOverride((prev) => fn(prev ?? makeDraft(selDriver?.config)));
        agentAction.setHint(undefined);
    };

    const saveGlobal = (e: FormEvent) => {
        e.preventDefault();
        void globalAction
            .run(() => client.updateGlobalSettings({ globalPrompt: globalDraft.trim() }), {
                successHint: t("Global instructions saved"),
            })
            .then((ok) => {
                if (ok !== undefined) {
                    setGlobalOverride(null);
                    setPreviewNonce((n) => n + 1);
                }
            });
    };

    const saveAgent = (e: FormEvent) => {
        e.preventDefault();
        if (!selDriver) return;
        const sections: Record<string, boolean> = {};
        for (const [k] of PROMPT_SECTION_DEFS)
            if (agentDraft.sections[k] === false) sections[k] = false;
        const basePrompt = selDriver.config.driver === "native" ? agentDraft.basePrompt.trim() : "";
        const appendix = agentDraft.appendix.trim();
        const promptConfig: C.DriverPromptConfig | undefined =
            basePrompt || appendix || Object.keys(sections).length
                ? {
                      ...(basePrompt && { basePrompt }),
                      ...(appendix && { appendix }),
                      ...(Object.keys(sections).length && { sections }),
                  }
                : undefined;
        const { promptConfig: _prev, ...rest } = selDriver.config;
        void agentAction
            .run(() => client.upsertDriver(promptConfig ? { ...rest, promptConfig } : rest), {
                successHint: t("Agent prompt saved"),
            })
            .then((ok) => {
                if (ok !== undefined) {
                    setAgentOverride(null);
                    setPreviewNonce((n) => n + 1);
                }
            });
    };

    const isNative = selDriver?.config.driver === "native";
    const renderPreview = () => {
        if (previewErr) return <ErrBox error={previewErr} />;
        if (previewBusy && !preview)
            return <div className="settings-muted">{t("Loading composed prompt preview...")}</div>;
        if (!preview)
            return (
                <div className="settings-muted">
                    {t("Prompt preview is unavailable for this driver.")}
                </div>
            );
        if (previewRaw)
            return (
                <pre className="prompt-preview-raw mono" data-testid="prompt-preview-raw">
                    {preview.combined || t("(empty)")}
                </pre>
            );
        if (!preview.parts.length)
            return (
                <div className="settings-muted">
                    {t("No active prompt layers for this configuration.")}
                </div>
            );
        return (
            <div className="prompt-preview-list" data-testid="prompt-preview-parts">
                {preview.parts.map((part) => (
                    <div
                        key={part.id}
                        className={`prompt-preview-part${part.enabled ? "" : " prompt-preview-part--disabled"}`}
                        data-testid={`prompt-preview-part-${part.id}`}
                    >
                        <div className="prompt-preview-part-head">
                            <div className="settings-card-left">
                                <Tag variant={part.enabled ? "blue" : "neutral"} mono>
                                    {PROMPT_SOURCE_TAGS[part.source] ?? `[${part.source}]`}
                                </Tag>
                                <span className="settings-card-name">{t(part.label)}</span>
                                {!part.enabled && <Tag variant="amber">{t("Disabled")}</Tag>}
                            </div>
                            <span className="settings-muted mono tabular-nums">
                                {t("~{tokens} tokens", { tokens: part.estimatedTokens })}
                            </span>
                        </div>
                        <pre className="prompt-preview-code mono">
                            {part.content.length > 600
                                ? `${part.content.slice(0, 600)}…`
                                : part.content}
                        </pre>
                    </div>
                ))}
            </div>
        );
    };

    return (
        <div className="settings-stack" data-testid="prompts-panel">
            <div>
                <h3 className="settings-section-title">{t("Prompts & Instructions")}</h3>
                <div className="settings-section-sub">
                    {t(
                        "Compose layered instructions across global defaults, per-agent overrides, and project workspaces.",
                    )}
                </div>
            </div>

            <SecGroup id="prompts-global-base" title={t("Global Instructions")}>
                <form className="settings-card settings-form" onSubmit={saveGlobal}>
                    <div className="settings-card-row">
                        <span className="settings-muted">
                            {t(
                                "Shared across all agents and projects. Avoid duplicating repository-specific rules here.",
                            )}
                        </span>
                        {globalAction.hint && <Tag variant="emerald">{globalAction.hint}</Tag>}
                    </div>
                    <ErrBox error={globalAction.error} />
                    <FieldRow label={t("Global Base Prompt")} htmlFor="prompts-global-textarea">
                        <Textarea
                            id="prompts-global-textarea"
                            rows={4}
                            placeholder={t(
                                "e.g. Always be concise, prefer explicit types, and run tests after edits...",
                            )}
                            value={globalDraft}
                            onChange={(e) => {
                                setGlobalOverride(e.target.value);
                                globalAction.setHint(undefined);
                            }}
                        />
                    </FieldRow>
                    <PromptFooter
                        left={
                            <span className="mono tabular-nums">
                                {t("{chars} chars · ~{tokens} tokens", {
                                    chars: globalDraft.length,
                                    tokens: Math.ceil(globalDraft.length / 4),
                                })}
                            </span>
                        }
                        dirty={globalOverride !== null}
                        busy={globalAction.busy}
                        saveLabel="Save Global Instructions"
                        onReset={() => setGlobalOverride(null)}
                        t={t}
                    />
                </form>
            </SecGroup>

            <SecGroup id="prompts-per-agent" title={t("Per-Agent Prompt Parts")}>
                {!drivers.length ? (
                    <div className="settings-card settings-muted">
                        {t("No providers configured yet.")}
                    </div>
                ) : (
                    <form className="settings-card settings-form" onSubmit={saveAgent}>
                        <div className="settings-card-row">
                            <div
                                className="prompt-driver-pills"
                                role="tablist"
                                aria-label={t("Select Agent Provider")}
                            >
                                {drivers.map((entry) => {
                                    const active = entry.config.id === selDriver?.config.id;
                                    return (
                                        <button
                                            key={entry.config.id}
                                            type="button"
                                            role="tab"
                                            aria-selected={active}
                                            className={`prompt-driver-pill${active ? " prompt-driver-pill--active" : ""}`}
                                            onClick={() => {
                                                if (entry.config.id !== selDriver?.config.id) {
                                                    setSelDriverId(entry.config.id);
                                                    setAgentOverride(null);
                                                    agentAction.clear();
                                                }
                                            }}
                                        >
                                            <Ic.ProviderGlyph
                                                driver={entry.config.driver}
                                                hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                                accountTag={entry.config.accountTag}
                                                size={13}
                                            />
                                            <span>{entry.config.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                            <div className="settings-card-actions">
                                {agentAction.hint && (
                                    <Tag variant="emerald">{agentAction.hint}</Tag>
                                )}
                                {selDriver && (
                                    <Tag variant={isNative ? "blue" : "violet"}>
                                        {t(
                                            isNative
                                                ? "Full system prompt"
                                                : "Appended to host prompt",
                                        )}
                                    </Tag>
                                )}
                            </div>
                        </div>
                        <ErrBox error={agentAction.error} />
                        {isNative && (
                            <FieldRow
                                label={t("Base System Prompt (optional override)")}
                                htmlFor="prompts-agent-base"
                            >
                                <Textarea
                                    id="prompts-agent-base"
                                    rows={4}
                                    placeholder={t(
                                        "Leave empty to use built-in default working guidelines...",
                                    )}
                                    value={agentDraft.basePrompt}
                                    onChange={(e) =>
                                        editAgent((d) => ({ ...d, basePrompt: e.target.value }))
                                    }
                                />
                                {agentDraft.basePrompt.trim() && (
                                    <div className="settings-card-actions">
                                        <Btn
                                            size="sm"
                                            variant="ghost"
                                            icon={<Ic.RotateCcwIcon size={12} />}
                                            onClick={() =>
                                                editAgent((d) => ({ ...d, basePrompt: "" }))
                                            }
                                        >
                                            {t("Reset to default")}
                                        </Btn>
                                    </div>
                                )}
                            </FieldRow>
                        )}
                        <FieldRow label={t("Agent Appendix")} htmlFor="prompts-agent-appendix">
                            <Textarea
                                id="prompts-agent-appendix"
                                rows={3}
                                placeholder={t(
                                    "Engine-specific instructions (no need to repeat Global Instructions)...",
                                )}
                                value={agentDraft.appendix}
                                onChange={(e) =>
                                    editAgent((d) => ({ ...d, appendix: e.target.value }))
                                }
                            />
                        </FieldRow>
                        <div className="settings-group">
                            <span className="settings-subhead">{t("Context Module Toggles")}</span>
                            <div className="prompt-section-toggles">
                                {PROMPT_SECTION_DEFS.map(([key, label, desc]) => (
                                    <div key={key} className="prompt-section-toggle-item">
                                        <Switch
                                            checked={agentDraft.sections[key] !== false}
                                            label={t(label)}
                                            description={t(desc)}
                                            ariaLabel={t(label)}
                                            onChange={(checked) =>
                                                editAgent((d) => ({
                                                    ...d,
                                                    sections: { ...d.sections, [key]: checked },
                                                }))
                                            }
                                        />
                                    </div>
                                ))}
                            </div>
                        </div>
                        <PromptFooter
                            left={t(
                                isNative
                                    ? "Native agent controls the complete system prompt sent to the model."
                                    : "CLI / ACP agents append these layers to the host CLI's built-in prompt.",
                            )}
                            dirty={agentOverride !== null && Boolean(selDriver)}
                            busy={agentAction.busy}
                            submitDisabled={agentAction.busy || !selDriver}
                            saveLabel="Save Agent Prompt"
                            onReset={() => setAgentOverride(null)}
                            t={t}
                        />
                    </form>
                )}
            </SecGroup>

            <SecGroup id="prompts-preview" title={t("Composed Prompt Preview")}>
                <div className="settings-card settings-stack" data-testid="prompt-preview-card">
                    <div className="prompt-preview-header">
                        <div className="settings-card-left">
                            <PopoverMenu
                                ariaLabel={t("Preview project context")}
                                size="sm"
                                value={previewProjectId}
                                options={projectOpts}
                                onChange={setPreviewProjectId}
                            />
                            {preview && (
                                <span
                                    className="settings-muted mono tabular-nums"
                                    data-testid="prompt-preview-totals"
                                >
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: preview.totalChars,
                                        tokens: preview.totalEstimatedTokens,
                                    })}
                                </span>
                            )}
                        </div>
                        <div className="settings-card-actions">
                            <Btn
                                size="sm"
                                variant={previewRaw ? "primary" : "ghost"}
                                onClick={() => setPreviewRaw((v) => !v)}
                            >
                                {t(previewRaw ? "Parts View" : "Raw Combined")}
                            </Btn>
                            <SpinBtn
                                size="sm"
                                busy={previewBusy}
                                label={t("Refresh")}
                                onClick={() => setPreviewNonce((n) => n + 1)}
                            />
                        </div>
                    </div>
                    {renderPreview()}
                </div>
            </SecGroup>
        </div>
    );
}
