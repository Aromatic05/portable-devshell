import type {
    ApprovalProfile,
    DriverInstanceConfig,
    DriverKind,
    ExecutionMode,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useMemo } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import {
    collectDriverModels,
    formatCompactNumber,
    formatDriverLabel,
} from "../../../lib/format.js";
import styles from "../../../styles/Overlays.module.css";
import {
    CheckIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    StarIcon,
    TrashIcon,
} from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Dot,
    EmptyState,
    Field,
    IconBtn,
    Input,
    SectionCard,
    SelectMenu,
    Switch,
    Tag,
} from "../../ui/Primitives.js";

const CAPABILITY_DEFS: readonly (readonly [
    string,
    string,
    (d: DriverInstanceConfig) => boolean,
])[] = [
    ["streaming", "Streaming", (d) => !d.capabilities || d.capabilities.includes("streaming")],
    ["thinking", "Thinking", (d) => !d.capabilities || d.capabilities.includes("thinking")],
    ["resume", "Resume", (d) => d.kind !== "acp" || Boolean(d.capabilities?.includes("resume"))],
    ["steer", "Steer", (d) => !d.capabilities || d.capabilities.includes("steer")],
    ["fork", "Fork", (d) => d.kind !== "acp"],
    ["rollback", "Rollback", (d) => d.kind === "native" || d.kind === "codex"],
    ["approvals", "Approvals", () => true],
    ["mcpInjection", "MCP Injection", () => true],
    ["strictSandbox", "Strict Sandbox", (d) => d.kind !== "acp"],
];

const SEEDED = new Set(["native-default", "codex-cli", "claude-cli", "agy-acp", "acp-generic"]);
const ENV_PRESETS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGY_ACCOUNT"] as const;
const PROTOCOLS = [
    { value: "openai-responses", label: "OpenAI Responses" },
    { value: "openai-chat", label: "OpenAI Chat" },
    { value: "anthropic", label: "Anthropic" },
    { value: "google-gemini", label: "Google Gemini" },
] as const;

export interface ProviderDraft {
    readonly name: string;
    readonly kind: DriverKind;
    readonly enabled: boolean;
    readonly accountTag: string;
    readonly command: string;
    readonly argsText: string;
    readonly protocol: NonNullable<DriverInstanceConfig["protocol"]>;
    readonly apiBaseUrl: string;
    readonly apiKey: string;
    readonly defaultModel: string;
    readonly defaultExecutionMode: ExecutionMode | "";
    readonly defaultApprovalProfile: ApprovalProfile | "";
    readonly defaultReasoningEffort: ReasoningEffort | "";
    readonly envRows: readonly { readonly key: string; readonly value: string }[];
    readonly customModels: readonly string[];
}

export interface ProviderEditorState {
    readonly selectedId: string;
    readonly creating: boolean;
    readonly draft?: ProviderDraft;
    readonly pendingSwitchId?: string;
    readonly newCustomModel: string;
    readonly busy?: "probe" | "models" | "quota" | "save";
    readonly error?: string;
}

export const INITIAL_PROVIDER_STATE: ProviderEditorState = {
    selectedId: "",
    creating: false,
    newCustomModel: "",
};

const EMPTY_DRAFT: ProviderDraft = {
    name: "",
    kind: "native",
    enabled: true,
    accountTag: "",
    command: "",
    argsText: "",
    protocol: "openai-responses",
    apiBaseUrl: "",
    apiKey: "",
    defaultModel: "",
    defaultExecutionMode: "",
    defaultApprovalProfile: "",
    defaultReasoningEffort: "",
    envRows: [],
    customModels: [],
};

export const driverToDraft = (d: DriverInstanceConfig): ProviderDraft => ({
    name: d.name,
    kind: d.kind,
    enabled: d.enabled,
    accountTag: d.accountTag ?? "",
    command: d.command ?? "",
    argsText: (d.args ?? []).join(", "),
    protocol: d.protocol ?? "openai-responses",
    apiBaseUrl: d.apiBaseUrl ?? "",
    apiKey: d.apiKey ?? "",
    defaultModel: d.defaultModel ?? "",
    defaultExecutionMode: d.defaultExecutionMode ?? "",
    defaultApprovalProfile: d.defaultApprovalProfile ?? "",
    defaultReasoningEffort: d.defaultReasoningEffort ?? "",
    envRows: Object.entries(d.env ?? {}).map(([key, value]) => ({ key, value })),
    customModels: (d.customModels ?? []).map((m) => m.id),
});

export function isProviderDirty(
    ui: ProviderEditorState,
    drivers: Readonly<Record<string, DriverInstanceConfig>>,
): boolean {
    if (!ui.draft) return false;
    const base = ui.creating
        ? EMPTY_DRAFT
        : drivers[ui.selectedId]
          ? driverToDraft(drivers[ui.selectedId]!)
          : undefined;
    return base ? JSON.stringify(ui.draft) !== JSON.stringify(base) : false;
}

export function ProviderEditor({
    ui,
    setUi,
}: {
    readonly ui: ProviderEditorState;
    readonly setUi: (
        p: Partial<ProviderEditorState> | ((prev: ProviderEditorState) => ProviderEditorState),
    ) => void;
}) {
    const { client } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const run = useRunAction();

    const drivers = useMemo(
        () =>
            Object.values(state.server.drivers).sort(
                (a, b) =>
                    Number(SEEDED.has(b.id)) - Number(SEEDED.has(a.id)) ||
                    a.name.localeCompare(b.name),
            ),
        [state.server.drivers],
    );
    const activeId = ui.creating
        ? ""
        : state.server.drivers[ui.selectedId]
          ? ui.selectedId
          : (drivers[0]?.id ?? "");
    const active = activeId ? state.server.drivers[activeId] : undefined;
    const draft = ui.draft ?? (active ? driverToDraft(active) : EMPTY_DRAFT);
    const dirty = isProviderDirty({ ...ui, selectedId: activeId }, state.server.drivers);

    const patchDraft = (p: Partial<ProviderDraft>) =>
        setUi((prev) => ({
            ...prev,
            selectedId: activeId,
            error: undefined,
            draft: { ...(prev.draft ?? (active ? driverToDraft(active) : EMPTY_DRAFT)), ...p },
        }));

    const applyTarget = (target: string) => {
        if (target === "__create__") {
            setUi({
                creating: true,
                selectedId: "",
                draft: EMPTY_DRAFT,
                pendingSwitchId: undefined,
                error: undefined,
            });
        } else {
            const next = state.server.drivers[target];
            setUi({
                creating: false,
                selectedId: target,
                draft: next ? driverToDraft(next) : undefined,
                pendingSwitchId: undefined,
                error: undefined,
            });
        }
    };

    const requestSwitch = (target: string) => {
        if ((!ui.creating && target === activeId) || (ui.creating && target === "__create__"))
            return;
        if (dirty) setUi({ pendingSwitchId: target });
        else applyTarget(target);
    };

    const withBusy = async <T,>(
        busy: ProviderEditorState["busy"],
        fn: () => Promise<T>,
        msg?: string,
    ): Promise<T | undefined> => {
        setUi({ busy });
        try {
            return await run(fn, msg);
        } finally {
            setUi({ busy: undefined });
        }
    };

    const saveProvider = async () => {
        if (!draft.name.trim()) return setUi({ error: t("Display name is required.") });
        const env: Record<string, string> = {};
        for (const r of draft.envRows) if (r.key.trim()) env[r.key.trim()] = r.value;
        const args = draft.argsText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        const customModels = draft.customModels.map((id) => ({ id }));
        const saved = await withBusy(
            "save",
            async () => {
                if (ui.creating) {
                    return client.providers.create({
                        name: draft.name.trim(),
                        kind: draft.kind,
                        enabled: draft.enabled,
                        ...(draft.accountTag.trim()
                            ? { accountTag: draft.accountTag.trim().slice(0, 2) }
                            : {}),
                        ...(draft.kind === "native"
                            ? {
                                  protocol: draft.protocol,
                                  ...(draft.apiBaseUrl.trim()
                                      ? { apiBaseUrl: draft.apiBaseUrl.trim() }
                                      : {}),
                                  ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
                              }
                            : {
                                  ...(draft.command.trim()
                                      ? { command: draft.command.trim() }
                                      : {}),
                                  args,
                              }),
                        env,
                        ...(draft.defaultModel.trim()
                            ? { defaultModel: draft.defaultModel.trim() }
                            : {}),
                        ...(draft.defaultExecutionMode
                            ? { defaultExecutionMode: draft.defaultExecutionMode }
                            : {}),
                        ...(draft.defaultApprovalProfile
                            ? { defaultApprovalProfile: draft.defaultApprovalProfile }
                            : {}),
                        ...(draft.defaultReasoningEffort
                            ? { defaultReasoningEffort: draft.defaultReasoningEffort }
                            : {}),
                        customModels,
                    });
                }
                if (!active) return undefined;
                return client.providers.update({
                    driverInstanceId: active.id,
                    name: draft.name.trim(),
                    enabled: draft.enabled,
                    accountTag: draft.accountTag.trim().slice(0, 2) || null,
                    ...(draft.kind === "native"
                        ? {
                              protocol: draft.protocol,
                              apiBaseUrl: draft.apiBaseUrl.trim() || null,
                              apiKey: draft.apiKey.trim() || null,
                          }
                        : { command: draft.command.trim() || null, args }),
                    env,
                    defaultModel: draft.defaultModel.trim() || null,
                    defaultExecutionMode: draft.defaultExecutionMode || null,
                    defaultApprovalProfile: draft.defaultApprovalProfile || null,
                    defaultReasoningEffort: draft.defaultReasoningEffort || null,
                    customModels,
                });
            },
            t("Provider saved"),
        );
        if (saved)
            setUi({
                creating: false,
                selectedId: saved.id,
                draft: driverToDraft(saved),
                pendingSwitchId: undefined,
            });
    };

    const addCustomModel = () => {
        const id = ui.newCustomModel.trim();
        if (!id || draft.customModels.includes(id)) return;
        patchDraft({ customModels: [...draft.customModels, id] });
        setUi({ newCustomModel: "" });
    };

    const favSet = useMemo(
        () =>
            new Set(
                state.server.favoriteModels
                    .filter((f) => f.driverInstanceId === activeId)
                    .map((f) => f.modelId),
            ),
        [state.server.favoriteModels, activeId],
    );
    const quotas = useMemo(
        () => Object.values(state.server.quotas).filter((q) => q.driverInstanceId === activeId),
        [state.server.quotas, activeId],
    );
    const knownModels = useMemo(() => collectDriverModels(active), [active]);

    return (
        <div className="h-col" style={{ gap: 12 }}>
            <div className="h-between">
                <div className={styles.subhead} style={{ margin: 0 }}>
                    {t("Agent Providers ({count})", { count: drivers.length })}
                </div>
                <div className={styles.row}>
                    <Btn
                        size="xs"
                        icon={<RefreshIcon size={12} />}
                        disabled={ui.busy === "probe"}
                        onClick={() => void withBusy("probe", () => client.providers.probe())}
                    >
                        {ui.busy === "probe" ? t("Probing...") : t("Refresh all")}
                    </Btn>
                    <Btn
                        size="xs"
                        variant="primary"
                        icon={<PlusIcon size={12} />}
                        onClick={() => requestSwitch("__create__")}
                    >
                        {t("Add")}
                    </Btn>
                </div>
            </div>

            {ui.pendingSwitchId && (
                <div
                    className={styles.providerCard}
                    style={{ borderColor: "var(--accent-amber-border)" }}
                >
                    <div className={styles.providerHead}>
                        <span>
                            {t("You have unsaved provider changes. Discard them and switch?")}
                        </span>
                        <div className={styles.row}>
                            <Btn size="xs" onClick={() => setUi({ pendingSwitchId: undefined })}>
                                {t("Stay")}
                            </Btn>
                            <Btn
                                size="xs"
                                variant="danger"
                                onClick={() => applyTarget(ui.pendingSwitchId!)}
                            >
                                {t("Discard & Switch")}
                            </Btn>
                        </div>
                    </div>
                </div>
            )}

            <div className={styles.providersMasterDetail}>
                <div className={styles.providersListPane}>
                    {drivers.map((d) => {
                        const isActive = !ui.creating && d.id === activeId;
                        const dot = !d.enabled
                            ? "waiting"
                            : d.available === false
                              ? "failed"
                              : "completed";
                        const meta = `${formatDriverLabel(d.kind)}${d.version ? ` v${d.version}` : ""}${d.defaultModel ? ` · ${d.defaultModel}` : ""}`;
                        return (
                            <div
                                key={d.id}
                                className={`${styles.providerListItem}${isActive ? ` ${styles.providerListItemActive}` : ""}`}
                            >
                                <button
                                    type="button"
                                    className={styles.providerListSelect}
                                    onClick={() => requestSwitch(d.id)}
                                >
                                    <ProviderGlyph driverConfig={d} size={15} />
                                    <div className={styles.providerListText}>
                                        <span className={styles.providerListNameRow}>
                                            <Dot status={dot} />
                                            <span className={styles.providerListName}>
                                                {d.name}
                                            </span>
                                        </span>
                                        <span className={styles.providerListMeta}>{meta}</span>
                                    </div>
                                </button>
                                <Switch
                                    checked={d.enabled}
                                    ariaLabel={t("Enable provider")}
                                    onChange={(enabled) =>
                                        void run(() =>
                                            client.providers.update({
                                                driverInstanceId: d.id,
                                                enabled,
                                            }),
                                        )
                                    }
                                />
                            </div>
                        );
                    })}
                </div>

                <div className={styles.providersDetailPane}>
                    {!active && !ui.creating ? (
                        <EmptyState title={t("No providers configured yet.")} />
                    ) : (
                        <SectionCard
                            title={
                                <span className={styles.row}>
                                    <ProviderGlyph
                                        driver={draft.kind}
                                        accountTag={draft.accountTag}
                                        hint={`${draft.name} ${draft.command}`}
                                        size={16}
                                    />
                                    <span>{ui.creating ? t("Add Provider") : active?.name}</span>
                                    {!ui.creating && active && <Tag mono>{active.id}</Tag>}
                                    {active?.authStatus && (
                                        <Tag
                                            variant={
                                                active.available === false ? "amber" : "emerald"
                                            }
                                        >
                                            {active.authStatus}
                                        </Tag>
                                    )}
                                </span>
                            }
                            actions={
                                <div className={styles.row}>
                                    {!ui.creating && active && (
                                        <Btn
                                            size="xs"
                                            icon={<RefreshIcon size={12} />}
                                            disabled={ui.busy === "probe"}
                                            onClick={() =>
                                                void withBusy("probe", () =>
                                                    client.providers.probe({
                                                        driverInstanceId: active.id,
                                                    }),
                                                )
                                            }
                                        >
                                            {t("Refresh Probe")}
                                        </Btn>
                                    )}
                                    {!ui.creating && active && !SEEDED.has(active.id) && (
                                        <ConfirmButton
                                            variant="danger"
                                            label={t("Delete")}
                                            confirmLabel={t("Confirm Delete")}
                                            onConfirm={() =>
                                                void run(async () => {
                                                    await client.providers.delete({
                                                        driverInstanceId: active.id,
                                                    });
                                                    setUi({
                                                        selectedId: "",
                                                        draft: undefined,
                                                        creating: false,
                                                    });
                                                })
                                            }
                                        />
                                    )}
                                    <Btn
                                        size="xs"
                                        variant="primary"
                                        disabled={ui.busy === "save"}
                                        onClick={() => void saveProvider()}
                                    >
                                        {ui.busy === "save"
                                            ? t("Saving...")
                                            : ui.creating
                                              ? t("Create")
                                              : t("Save Changes")}
                                    </Btn>
                                </div>
                            }
                        >
                            {ui.error && <div className="h-field-error">{ui.error}</div>}
                            <div className={styles.settingsGrid2}>
                                <Field label={t("Display Name")}>
                                    <Input
                                        value={draft.name}
                                        onChange={(e) => patchDraft({ name: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("Driver Type")}>
                                    {ui.creating ? (
                                        <SelectMenu
                                            value={draft.kind}
                                            ariaLabel={t("Driver Type")}
                                            options={(
                                                ["native", "codex", "claude", "acp"] as const
                                            ).map((k) => ({
                                                value: k,
                                                label: formatDriverLabel(k),
                                            }))}
                                            onChange={(kind) => patchDraft({ kind })}
                                        />
                                    ) : (
                                        <Tag variant="blue">{formatDriverLabel(draft.kind)}</Tag>
                                    )}
                                </Field>
                                <Field label={t("Account Tag (2 chars)")}>
                                    <Input
                                        maxLength={2}
                                        value={draft.accountTag}
                                        onChange={(e) =>
                                            patchDraft({ accountTag: e.target.value.slice(0, 2) })
                                        }
                                    />
                                </Field>
                                <Field label={t("Enable provider")} row>
                                    <Switch
                                        checked={draft.enabled}
                                        ariaLabel={t("Enable provider")}
                                        onChange={(enabled) => patchDraft({ enabled })}
                                    />
                                </Field>
                            </div>

                            {draft.kind === "native" ? (
                                <div className={styles.settingsGrid2}>
                                    <Field label={t("API Protocol")}>
                                        <SelectMenu
                                            value={draft.protocol}
                                            ariaLabel={t("API Protocol")}
                                            options={PROTOCOLS}
                                            onChange={(protocol) => patchDraft({ protocol })}
                                        />
                                    </Field>
                                    <Field label={t("API Base URL (optional)")}>
                                        <Input
                                            value={draft.apiBaseUrl}
                                            placeholder="https://api.openai.com/v1"
                                            onChange={(e) =>
                                                patchDraft({ apiBaseUrl: e.target.value })
                                            }
                                        />
                                    </Field>
                                    <Field label={t("API Key")}>
                                        <Input
                                            type="password"
                                            value={draft.apiKey}
                                            onChange={(e) => patchDraft({ apiKey: e.target.value })}
                                        />
                                    </Field>
                                </div>
                            ) : (
                                <div className={styles.settingsGrid2}>
                                    <Field label={t("CLI Command")}>
                                        <Input
                                            value={draft.command}
                                            onChange={(e) =>
                                                patchDraft({ command: e.target.value })
                                            }
                                        />
                                    </Field>
                                    <Field label={t("Arguments (comma separated)")}>
                                        <Input
                                            value={draft.argsText}
                                            onChange={(e) =>
                                                patchDraft({ argsText: e.target.value })
                                            }
                                        />
                                    </Field>
                                </div>
                            )}

                            <div className="h-col" style={{ gap: 6 }}>
                                <div className="h-between">
                                    <span className="h-field-label">
                                        {t("Auth Env Keys & Custom Environment")}
                                    </span>
                                    <Btn
                                        size="xs"
                                        icon={<PlusIcon size={12} />}
                                        onClick={() =>
                                            patchDraft({
                                                envRows: [...draft.envRows, { key: "", value: "" }],
                                            })
                                        }
                                    >
                                        {t("Add Variable")}
                                    </Btn>
                                </div>
                                <div className={styles.row} style={{ flexWrap: "wrap" }}>
                                    <span className={styles.muted}>{t("extraEnv presets:")}</span>
                                    {ENV_PRESETS.map((p) => (
                                        <Btn
                                            key={p}
                                            size="xs"
                                            variant="ghost"
                                            onClick={() =>
                                                !draft.envRows.some((r) => r.key === p) &&
                                                patchDraft({
                                                    envRows: [
                                                        ...draft.envRows,
                                                        { key: p, value: "" },
                                                    ],
                                                })
                                            }
                                        >
                                            +{p}
                                        </Btn>
                                    ))}
                                </div>
                                {draft.envRows.map((row, idx) => (
                                    <div key={idx} className={styles.row}>
                                        <Input
                                            placeholder={t("Key")}
                                            value={row.key}
                                            onChange={(e) =>
                                                patchDraft({
                                                    envRows: draft.envRows.map((r, i) =>
                                                        i === idx
                                                            ? { ...r, key: e.target.value }
                                                            : r,
                                                    ),
                                                })
                                            }
                                        />
                                        <Input
                                            placeholder={t("value")}
                                            value={row.value}
                                            onChange={(e) =>
                                                patchDraft({
                                                    envRows: draft.envRows.map((r, i) =>
                                                        i === idx
                                                            ? { ...r, value: e.target.value }
                                                            : r,
                                                    ),
                                                })
                                            }
                                        />
                                        <IconBtn
                                            label={t("Remove")}
                                            onClick={() =>
                                                patchDraft({
                                                    envRows: draft.envRows.filter(
                                                        (_, i) => i !== idx,
                                                    ),
                                                })
                                            }
                                        >
                                            <TrashIcon size={12} />
                                        </IconBtn>
                                    </div>
                                ))}
                            </div>

                            <div className={styles.settingsGrid2}>
                                <Field label={t("Default Model")}>
                                    <Input
                                        value={draft.defaultModel}
                                        onChange={(e) =>
                                            patchDraft({ defaultModel: e.target.value })
                                        }
                                    />
                                </Field>
                                <Field label={t("Default Execution Mode")}>
                                    <SelectMenu
                                        value={draft.defaultExecutionMode}
                                        ariaLabel={t("Default Execution Mode")}
                                        options={[
                                            { value: "", label: t("Inherit (Global Default)") },
                                            { value: "local-hybrid", label: t("Hybrid") },
                                            { value: "devshell-strict", label: t("Full DevShell") },
                                            { value: "local-only", label: t("No DevShell") },
                                        ]}
                                        onChange={(defaultExecutionMode) =>
                                            patchDraft({ defaultExecutionMode })
                                        }
                                    />
                                </Field>
                                <Field label={t("Default Approval Profile")}>
                                    <SelectMenu
                                        value={draft.defaultApprovalProfile}
                                        ariaLabel={t("Default Approval Profile")}
                                        options={[
                                            { value: "", label: t("Inherit (Global Default)") },
                                            { value: "plan", label: t("Plan") },
                                            { value: "ask", label: t("Supervised") },
                                            { value: "workspace-auto", label: t("Workspace Auto") },
                                            { value: "auto", label: t("Full Access") },
                                        ]}
                                        onChange={(defaultApprovalProfile) =>
                                            patchDraft({ defaultApprovalProfile })
                                        }
                                    />
                                </Field>
                                <Field label={t("Default Reasoning Effort")}>
                                    <SelectMenu
                                        value={draft.defaultReasoningEffort}
                                        ariaLabel={t("Default Reasoning Effort")}
                                        options={[
                                            { value: "", label: t("Default") },
                                            { value: "low", label: t("Low") },
                                            { value: "medium", label: t("Medium") },
                                            { value: "high", label: t("High") },
                                            { value: "xhigh", label: t("Extra High") },
                                            { value: "max", label: t("Max") },
                                        ]}
                                        onChange={(defaultReasoningEffort) =>
                                            patchDraft({ defaultReasoningEffort })
                                        }
                                    />
                                </Field>
                            </div>

                            {!ui.creating && active && (
                                <>
                                    <div className="h-col" style={{ gap: 6 }}>
                                        <div className="h-between">
                                            <div>
                                                <div className="h-field-label">
                                                    {t("Models & Custom Models")}
                                                </div>
                                                <div className={styles.muted}>
                                                    {t(
                                                        "Click any model to set it as this provider's Default Model.",
                                                    )}
                                                </div>
                                            </div>
                                            <Btn
                                                size="xs"
                                                icon={<RefreshIcon size={12} />}
                                                disabled={ui.busy === "models"}
                                                onClick={() =>
                                                    void withBusy(
                                                        "models",
                                                        () =>
                                                            client.providers.refreshModels({
                                                                driverInstanceId: active.id,
                                                            }),
                                                        t("Models refreshed"),
                                                    )
                                                }
                                            >
                                                {t("Refresh Models")}
                                            </Btn>
                                        </div>
                                        <div className={styles.providerModelsGrid}>
                                            {knownModels.map((m) => {
                                                const isFav = favSet.has(m.id);
                                                const isSel = draft.defaultModel === m.id;
                                                return (
                                                    <div
                                                        key={m.id}
                                                        className={`${styles.providerModelCard}${isSel ? ` ${styles.providerModelCardSelected}` : ""}`}
                                                    >
                                                        <button
                                                            type="button"
                                                            className={
                                                                styles.providerModelCardSelect
                                                            }
                                                            onClick={() =>
                                                                patchDraft({ defaultModel: m.id })
                                                            }
                                                        >
                                                            <div
                                                                className={
                                                                    styles.providerModelCardHead
                                                                }
                                                            >
                                                                <span
                                                                    className={
                                                                        styles.providerModelCardName
                                                                    }
                                                                >
                                                                    {m.name || m.id}
                                                                </span>
                                                                {isSel && <CheckIcon size={12} />}
                                                            </div>
                                                            {m.name && m.name !== m.id && (
                                                                <span
                                                                    className={
                                                                        styles.providerModelCardId
                                                                    }
                                                                    dir="ltr"
                                                                >
                                                                    {m.id}
                                                                </span>
                                                            )}
                                                            <div
                                                                className={
                                                                    styles.providerModelCardMeta
                                                                }
                                                            >
                                                                {m.contextWindow !== undefined && (
                                                                    <Tag mono>
                                                                        {formatCompactNumber(
                                                                            m.contextWindow,
                                                                        )}
                                                                    </Tag>
                                                                )}
                                                                {m.reasoningLevels?.length ? (
                                                                    <Tag variant="violet">
                                                                        {t("{n} reasoning", {
                                                                            n: m.reasoningLevels
                                                                                .length,
                                                                        })}
                                                                    </Tag>
                                                                ) : null}
                                                                {m.supportsSearchTool && (
                                                                    <Tag variant="blue">
                                                                        {t("Web Search")}
                                                                    </Tag>
                                                                )}
                                                            </div>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className={`${styles.providerModelFavBtn}${isFav ? ` ${styles.providerModelFavActive}` : ""}`}
                                                            aria-label={t(
                                                                isFav
                                                                    ? "Unfavorite model"
                                                                    : "Favorite model",
                                                            )}
                                                            onClick={() =>
                                                                void run(() =>
                                                                    client.providers.toggleFavorite(
                                                                        {
                                                                            driverInstanceId:
                                                                                active.id,
                                                                            modelId: m.id,
                                                                        },
                                                                    ),
                                                                )
                                                            }
                                                        >
                                                            <StarIcon size={12} filled={isFav} />
                                                        </button>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                        <div className={styles.row}>
                                            <Input
                                                placeholder={t("Add custom model ID...")}
                                                value={ui.newCustomModel}
                                                onChange={(e) =>
                                                    setUi({ newCustomModel: e.target.value })
                                                }
                                                onKeyDown={(e) =>
                                                    e.key === "Enter" &&
                                                    (e.preventDefault(), addCustomModel())
                                                }
                                            />
                                            <Btn size="xs" onClick={addCustomModel}>
                                                {t("Add")}
                                            </Btn>
                                        </div>
                                        {draft.customModels.length > 0 && (
                                            <div className={styles.instanceList}>
                                                {draft.customModels.map((cm) => (
                                                    <Tag key={cm} variant="violet" mono>
                                                        <span>{cm}</span>
                                                        <button
                                                            type="button"
                                                            aria-label={t("Remove")}
                                                            onClick={() =>
                                                                patchDraft({
                                                                    customModels:
                                                                        draft.customModels.filter(
                                                                            (x) => x !== cm,
                                                                        ),
                                                                })
                                                            }
                                                        >
                                                            ×
                                                        </button>
                                                    </Tag>
                                                ))}
                                            </div>
                                        )}
                                    </div>

                                    <div className="h-col" style={{ gap: 6 }}>
                                        <div className="h-between">
                                            <span className="h-field-label">
                                                {t("Quota & Usage Limits")}
                                            </span>
                                            <Btn
                                                size="xs"
                                                icon={<RefreshIcon size={12} />}
                                                disabled={ui.busy === "quota"}
                                                onClick={() =>
                                                    void withBusy("quota", () =>
                                                        client.providers.refreshQuota({
                                                            driverInstanceId: active.id,
                                                            force: true,
                                                        }),
                                                    )
                                                }
                                            >
                                                {t("Refresh Quota")}
                                            </Btn>
                                        </div>
                                        {quotas.length === 0 ? (
                                            <div className={styles.muted}>
                                                {t(
                                                    "No cached quota snapshot yet. Use Refresh Quota to check manually.",
                                                )}
                                            </div>
                                        ) : (
                                            quotas.map((q) => (
                                                <div key={q.accountKey} className={styles.itemCard}>
                                                    <div className={styles.itemHead}>
                                                        <span>{q.plan || q.accountKey}</span>
                                                        <Tag
                                                            variant={
                                                                q.authenticated
                                                                    ? "emerald"
                                                                    : "amber"
                                                            }
                                                        >
                                                            {q.authenticated
                                                                ? t("Authenticated")
                                                                : t("Unavailable")}
                                                        </Tag>
                                                    </div>
                                                    {q.windows.map((w) => (
                                                        <div
                                                            key={w.label}
                                                            className="h-col"
                                                            style={{ gap: 3 }}
                                                        >
                                                            <div className="h-between">
                                                                <span className={styles.muted}>
                                                                    {w.label}
                                                                </span>
                                                                <span className={styles.muted}>
                                                                    {t("{rem}% left", {
                                                                        rem: Math.max(
                                                                            0,
                                                                            Math.round(
                                                                                100 - w.usedPct,
                                                                            ),
                                                                        ),
                                                                    })}
                                                                </span>
                                                            </div>
                                                            <div className={styles.quotaBarTrack}>
                                                                <div
                                                                    className={styles.quotaBarFill}
                                                                    style={{
                                                                        width: `${Math.min(100, Math.max(0, w.usedPct))}%`,
                                                                    }}
                                                                />
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            ))
                                        )}
                                    </div>

                                    <div className="h-col" style={{ gap: 6 }}>
                                        <span className="h-field-label">{t("Capabilities")}</span>
                                        <div className={styles.capGrid}>
                                            {CAPABILITY_DEFS.map(([key, label, check]) => {
                                                const supported = check(active);
                                                return (
                                                    <span
                                                        key={key}
                                                        className={`${styles.capPill} ${supported ? styles.capPillYes : styles.capPillNo}`}
                                                    >
                                                        {supported && <CheckIcon size={10} />}
                                                        <span>{t(label)}</span>
                                                    </span>
                                                );
                                            })}
                                        </div>
                                    </div>
                                </>
                            )}
                        </SectionCard>
                    )}
                </div>
            </div>
        </div>
    );
}
