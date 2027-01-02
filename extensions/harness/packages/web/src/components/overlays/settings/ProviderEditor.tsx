import type {
    ApprovalProfile,
    DriverInstanceConfig,
    DriverKind,
    DriverModelInfo,
    DriverQuotaSnapshot,
    ExecutionMode,
    ProfileIsolationMode,
    ProviderAuthFlowSnapshot,
    ProviderAuthFlowStatus,
    ProviderAuthMethod,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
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
    ChevronDownIcon,
    ChevronRightIcon,
    CopyIcon,
    LockIcon,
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
    SelectMenu,
    Switch,
    Tag,
} from "../../ui/Primitives.js";
import { MultiUpstreamAuthPanel } from "./provider/MultiUpstreamAuthPanel.js";

const CAPABILITY_DEFS: readonly (readonly [
    string,
    string,
    (d: DriverInstanceConfig) => boolean,
])[] = [
    ["streaming", "Streaming", (d) => !d.capabilities || d.capabilities.includes("streaming")],
    ["thinking", "Thinking", (d) => !d.capabilities || d.capabilities.includes("thinking")],
    ["resume", "Resume", () => true],
    ["steer", "Steer", (d) => !d.capabilities || d.capabilities.includes("steer")],
    ["fork", "Fork", (d) => d.kind !== "opencode"],
    ["rollback", "Rollback", (d) => d.kind === "native" || d.kind === "codex"],
    ["approvals", "Approvals", () => true],
    ["mcpInjection", "MCP Injection", () => true],
    ["strictSandbox", "Strict Sandbox", (d) => d.kind !== "opencode"],
];

const SEEDED = new Set([
    "native-default",
    "codex-cli",
    "claude-cli",
    "agy-acp",
    "opencode-cli",
    "pi-cli",
]);
const ENV_PRESETS_BY_KIND: Record<DriverKind, readonly string[]> = {
    claude: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"],
    codex: ["OPENAI_BASE_URL", "OPENAI_API_KEY"],
    agy: ["HTTP_PROXY", "HTTPS_PROXY"],
    opencode: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_API_KEY"],
    pi: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY"],
    native: ["HTTP_PROXY", "HTTPS_PROXY"],
};
const PROFILE_MODES: readonly { readonly value: ProfileIsolationMode; readonly label: string }[] = [
    { value: "default", label: "Default (CLI home directory)" },
    { value: "managed", label: "Managed Isolated Profile" },
    { value: "custom", label: "Custom Directory" },
];
const PROTOCOLS = [
    { value: "openai-responses", label: "OpenAI Responses" },
    { value: "openai-chat", label: "OpenAI Chat" },
    { value: "anthropic", label: "Anthropic" },
    { value: "google-gemini", label: "Google Gemini" },
] as const;

interface EnvRow {
    readonly key: string;
    readonly value: string;
    readonly masked?: boolean;
}

export interface ProviderDraft {
    readonly name: string;
    readonly kind: DriverKind;
    readonly enabled: boolean;
    readonly accountTag: string;
    readonly profileMode: ProfileIsolationMode | "";
    readonly profilePath: string;
    readonly command: string;
    readonly argsText: string;
    readonly protocol: NonNullable<DriverInstanceConfig["protocol"]>;
    readonly apiBaseUrl: string;
    readonly apiKey: string;
    readonly clearApiKey?: boolean;
    readonly defaultModel: string;
    readonly defaultExecutionMode: ExecutionMode | "";
    readonly defaultApprovalProfile: ApprovalProfile | "";
    readonly defaultReasoningEffort: ReasoningEffort | "";
    readonly envRows: readonly EnvRow[];
    readonly customModels: readonly string[];
}

export interface ProviderEditorState {
    readonly selectedId: string;
    readonly creating: boolean;
    readonly draft?: ProviderDraft;
    readonly baselineDraft?: ProviderDraft;
    readonly pendingSwitchId?: string;
    readonly newCustomModel: string;
    readonly busy?: "probe" | "models" | "quota" | "save" | "auth";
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
    profileMode: "",
    profilePath: "",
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

function supportsProfileIsolation(kind: DriverKind): boolean {
    return kind === "claude" || kind === "codex" || kind === "opencode" || kind === "pi";
}

function supportsInAppAuth(kind: DriverKind): boolean {
    return kind === "codex" || kind === "claude" || kind === "agy";
}

function resolveAuthBadge(
    d: DriverInstanceConfig,
    t: (key: string) => string,
): { readonly label: string; readonly variant?: "emerald" | "amber" | "blue" } | null {
    if (d.available === false) return { label: t("Unavailable"), variant: "amber" };
    if (d.kind === "native") {
        if (d.hasApiKey || d.authStatus === "authenticated") {
            return { label: t("API Key Ready"), variant: "emerald" };
        }
        if (d.authStatus === "custom_endpoint" || d.apiBaseUrl?.trim()) {
            return { label: t("Custom Endpoint"), variant: "blue" };
        }
        return { label: t("No API Key"), variant: "amber" };
    }
    if (d.authIdentity?.authenticated || d.authStatus === "authenticated") {
        return {
            label: d.authIdentity?.authMethod === "api_key" ? t("API Key") : t("Signed in"),
            variant: "emerald",
        };
    }
    if (d.authStatus === "unauthenticated") return { label: t("Not signed in"), variant: "amber" };
    if (d.authStatus === "cli_ready") return { label: t("CLI Ready"), variant: "blue" };
    return d.authStatus ? { label: d.authStatus } : null;
}

function formatFlowStatus(status: ProviderAuthFlowStatus, t: (key: string) => string): string {
    switch (status) {
        case "starting":
            return t("Starting sign-in...");
        case "awaiting_user":
            return t("Waiting for browser sign-in");
        case "completing":
            return t("Completing sign-in...");
        case "completed":
            return t("Sign-in completed");
        case "failed":
            return t("Sign-in failed");
        case "cancelled":
            return t("Sign-in cancelled");
    }
}

const driverToDraft = (d: DriverInstanceConfig): ProviderDraft => {
    const publicRows: EnvRow[] = Object.entries(d.env ?? {}).map(([key, value]) => ({
        key,
        value,
    }));
    const existingKeys = new Set(publicRows.map((r) => r.key));
    const secretRows: EnvRow[] = (d.secretEnvKeys ?? [])
        .filter((k) => !existingKeys.has(k))
        .map((key) => ({ key, value: "", masked: true }));
    return {
        name: d.name,
        kind: d.kind,
        enabled: d.enabled,
        accountTag: d.accountTag ?? "",
        profileMode: d.profileMode ?? "",
        profilePath: d.profilePath ?? "",
        command: d.command ?? "",
        argsText: (d.args ?? []).join(", "),
        protocol: d.protocol ?? "openai-responses",
        apiBaseUrl: d.apiBaseUrl ?? "",
        apiKey: "",
        defaultModel: d.defaultModel ?? "",
        defaultExecutionMode: d.defaultExecutionMode ?? "",
        defaultApprovalProfile: d.defaultApprovalProfile ?? "",
        defaultReasoningEffort: d.defaultReasoningEffort ?? "",
        envRows: [...publicRows, ...secretRows],
        customModels: (d.customModels ?? []).map((m) => m.id),
    };
};

export function isProviderDirty(
    ui: ProviderEditorState,
    drivers: Readonly<Record<string, DriverInstanceConfig>>,
): boolean {
    if (!ui.draft) return false;
    const base = ui.creating
        ? (ui.baselineDraft ?? EMPTY_DRAFT)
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
    const { client } = useHarnessClient();
    const { driversMap, favoriteModels, quotasMap } = useHarnessSelector(
        (st) => ({
            driversMap: st.server.drivers,
            favoriteModels: st.server.favoriteModels,
            quotasMap: st.server.quotas,
        }),
        shallowEqual,
    );
    const { t } = useI18n();
    const run = useRunAction();

    const drivers = useMemo(
        () =>
            Object.values(driversMap).sort(
                (a, b) =>
                    Number(SEEDED.has(b.id)) - Number(SEEDED.has(a.id)) ||
                    a.name.localeCompare(b.name),
            ),
        [driversMap],
    );
    const activeId = ui.creating
        ? ""
        : driversMap[ui.selectedId]
          ? ui.selectedId
          : (drivers[0]?.id ?? "");
    const active = activeId ? driversMap[activeId] : undefined;
    const draft = ui.draft ?? (active ? driverToDraft(active) : EMPTY_DRAFT);
    const dirty = isProviderDirty({ ...ui, selectedId: activeId }, driversMap);

    const [authFlow, setAuthFlow] = useState<ProviderAuthFlowSnapshot | undefined>(undefined);
    const [authInput, setAuthInput] = useState("");
    const [showApiKeyAuth, setShowApiKeyAuth] = useState(false);
    const [cliApiKey, setCliApiKey] = useState("");
    const [claudeBaseUrl, setClaudeBaseUrl] = useState("");
    const [revealEmail, setRevealEmail] = useState(false);
    const [showAddCustomModel, setShowAddCustomModel] = useState(false);
    const [showAdvanced, setShowAdvanced] = useState(false);
    const [copiedKey, setCopiedKey] = useState<string | undefined>(undefined);

    useEffect(() => {
        setShowApiKeyAuth(false);
        setCliApiKey("");
        setClaudeBaseUrl("");
        setRevealEmail(false);
        setShowAddCustomModel(false);
    }, [activeId, ui.creating]);

    useEffect(() => {
        if (!authFlow || authFlow.driverInstanceId !== activeId) return;
        if (
            authFlow.status === "completed" ||
            authFlow.status === "failed" ||
            authFlow.status === "cancelled"
        ) {
            return;
        }
        const timer = window.setInterval(() => {
            void client.providers
                .authStatus({ flowId: authFlow.flowId })
                .then((snap) => {
                    setAuthFlow(snap);
                    if (snap.status === "completed") {
                        setUi({ draft: undefined, baselineDraft: undefined });
                    }
                })
                .catch(() => {});
        }, 1200);
        return () => window.clearInterval(timer);
    }, [authFlow, activeId, client, setUi]);

    const activeAuthFlow =
        authFlow && active && authFlow.driverInstanceId === active.id ? authFlow : undefined;

    const copyText = (key: string, text: string) => {
        void navigator.clipboard?.writeText(text).then(() => {
            setCopiedKey(key);
            window.setTimeout(() => setCopiedKey((c) => (c === key ? undefined : c)), 1600);
        });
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

    const startAddAccount = (base: DriverInstanceConfig) => {
        const sameKindCount = drivers.filter((d) => d.kind === base.kind).length + 1;
        const prefix =
            base.kind === "claude"
                ? "C"
                : base.kind === "codex"
                  ? "X"
                  : base.kind === "opencode"
                    ? "O"
                    : base.kind === "pi"
                      ? "P"
                      : "A";
        const nextDraft: ProviderDraft = {
            ...EMPTY_DRAFT,
            kind: base.kind,
            name: `${formatDriverLabel(base.kind)} #${sameKindCount}`,
            accountTag: `${prefix}${sameKindCount}`.slice(0, 2),
            profileMode: supportsProfileIsolation(base.kind) ? "managed" : "",
            command: base.command ?? "",
            argsText: (base.args ?? []).join(", "),
        };
        setUi({
            creating: true,
            selectedId: "",
            pendingSwitchId: undefined,
            error: undefined,
            draft: nextDraft,
            baselineDraft: nextDraft,
        });
    };

    const saveProvider = async (quiet = false): Promise<DriverInstanceConfig | undefined> => {
        if (!draft.name.trim()) {
            setUi({ error: t("Display name is required.") });
            return undefined;
        }
        const env: Record<string, string> = {};
        const preserveSecretEnvKeys: string[] = [];
        for (const r of draft.envRows) {
            const k = r.key.trim();
            if (!k) continue;
            if (r.masked && !r.value) {
                preserveSecretEnvKeys.push(k);
            } else {
                env[k] = r.value;
            }
        }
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
                        ...(draft.kind !== "native" && draft.profileMode
                            ? { profileMode: draft.profileMode }
                            : {}),
                        ...(draft.kind !== "native" &&
                        draft.profileMode === "custom" &&
                        draft.profilePath.trim()
                            ? { profilePath: draft.profilePath.trim() }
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
                        ...(Object.keys(env).length > 0 ? { env } : {}),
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
                    ...(draft.kind !== "native"
                        ? {
                              profileMode: draft.profileMode || null,
                              profilePath:
                                  draft.profileMode === "custom"
                                      ? draft.profilePath.trim() || null
                                      : draft.profileMode === "default"
                                        ? null
                                        : undefined,
                          }
                        : {}),
                    ...(draft.kind === "native"
                        ? {
                              protocol: draft.protocol,
                              apiBaseUrl: draft.apiBaseUrl.trim() || null,
                              ...(draft.clearApiKey
                                  ? { apiKey: null }
                                  : draft.apiKey.trim()
                                    ? { apiKey: draft.apiKey.trim() }
                                    : {}),
                          }
                        : { command: draft.command.trim() || null, args }),
                    env,
                    preserveSecretEnvKeys,
                    defaultModel: draft.defaultModel.trim() || null,
                    defaultExecutionMode: draft.defaultExecutionMode || null,
                    defaultApprovalProfile: draft.defaultApprovalProfile || null,
                    defaultReasoningEffort: draft.defaultReasoningEffort || null,
                    customModels,
                });
            },
            quiet ? undefined : t("Provider saved"),
        );
        if (saved) {
            setUi({
                creating: false,
                selectedId: saved.id,
                draft: driverToDraft(saved),
                baselineDraft: undefined,
                pendingSwitchId: undefined,
            });
            if (saved.enabled && saved.kind !== "native") {
                void client.providers
                    .refreshQuota({ driverInstanceId: saved.id, force: true })
                    .catch(() => {});
            } else if (saved.enabled && saved.kind === "native") {
                void client.providers.probe({ driverInstanceId: saved.id }).catch(() => {});
            }
        }
        return saved;
    };

    const startSignIn = async (method?: ProviderAuthMethod, apiKey?: string, targetId?: string) => {
        let driverId = targetId ?? active?.id;
        if (!targetId && (ui.creating || dirty)) {
            const saved = await saveProvider(true);
            if (!saved) return;
            driverId = saved.id;
        }
        if (!driverId) return;
        setAuthInput("");
        const snap = await withBusy("auth", () =>
            client.providers.authStart({
                driverInstanceId: driverId,
                ...(method ? { method } : {}),
                ...(apiKey ? { apiKey } : {}),
            }),
        );
        if (snap) {
            setAuthFlow(snap);
            if (snap.status === "completed") {
                setUi({ draft: undefined, baselineDraft: undefined });
            }
        }
    };

    const applyClaudeApiKeyAuth = async () => {
        if (!cliApiKey.trim()) return;
        let target = active;
        if (ui.creating || dirty || !target) {
            const savedFirst = await saveProvider(true);
            if (!savedFirst) return;
            target = savedFirst;
        }
        const base = claudeBaseUrl.trim();
        const key = cliApiKey.trim();
        const nextEnv: Record<string, string> = { ...(target.env ?? {}) };
        const preserve = (target.secretEnvKeys ?? []).filter(
            (k) => k !== "ANTHROPIC_API_KEY" && k !== "ANTHROPIC_AUTH_TOKEN",
        );
        if (base) {
            nextEnv.ANTHROPIC_BASE_URL = base;
            nextEnv.ANTHROPIC_AUTH_TOKEN = key;
            nextEnv.ANTHROPIC_API_KEY = "";
        } else {
            delete nextEnv.ANTHROPIC_BASE_URL;
            nextEnv.ANTHROPIC_API_KEY = key;
        }
        const targetId = target.id;
        const saved = await withBusy(
            "auth",
            async () => {
                const updated = await client.providers.update({
                    driverInstanceId: targetId,
                    env: nextEnv,
                    preserveSecretEnvKeys: preserve,
                });
                await client.providers
                    .refreshQuota({ driverInstanceId: targetId, force: true })
                    .catch(() => {});
                return updated;
            },
            t("API Key configured"),
        );
        if (saved) {
            setCliApiKey("");
            setClaudeBaseUrl("");
            setShowApiKeyAuth(false);
            setUi({ draft: driverToDraft(saved), baselineDraft: undefined });
        }
    };

    const submitAuthInput = async () => {
        if (!activeAuthFlow || !authInput.trim()) return;
        const snap = await withBusy("auth", () =>
            client.providers.authSubmit({
                flowId: activeAuthFlow.flowId,
                input: authInput.trim(),
            }),
        );
        if (snap) {
            setAuthFlow(snap);
            setAuthInput("");
        }
    };

    const cancelSignIn = async () => {
        if (!activeAuthFlow) return;
        await withBusy("auth", () =>
            client.providers.authCancel({ flowId: activeAuthFlow.flowId }),
        );
        setAuthFlow(undefined);
        setAuthInput("");
    };

    const signOutAccount = async () => {
        if (!active) return;
        await withBusy(
            "auth",
            () => client.providers.authLogout({ driverInstanceId: active.id }),
            t("Signed out"),
        );
        setAuthFlow(undefined);
    };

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
                baselineDraft: EMPTY_DRAFT,
                pendingSwitchId: undefined,
                error: undefined,
            });
        } else {
            const next = driversMap[target];
            setUi({
                creating: false,
                selectedId: target,
                draft: next ? driverToDraft(next) : undefined,
                baselineDraft: undefined,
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

    const addCustomModel = () => {
        const id = ui.newCustomModel.trim();
        if (!id || draft.customModels.includes(id)) return;
        const nextCustom = [...draft.customModels, id];
        patchDraft({ customModels: nextCustom });
        setUi({ newCustomModel: "" });
        if (!ui.creating && active) {
            void run(() =>
                client.providers.update({
                    driverInstanceId: active.id,
                    customModels: nextCustom.map((m) => ({ id: m })),
                }),
            );
        }
    };

    const deleteModel = (modelId: string) => {
        const nextCustom = draft.customModels.filter((x) => x !== modelId);
        const nextDefault = draft.defaultModel === modelId ? "" : draft.defaultModel;
        patchDraft({ customModels: nextCustom, defaultModel: nextDefault });
        if (!ui.creating && active) {
            const nextModels = active.models.filter((m) => m.id !== modelId);
            void run(() =>
                client.providers.update({
                    driverInstanceId: active.id,
                    models: nextModels,
                    customModels: nextCustom.map((m) => ({ id: m })),
                    ...(active.defaultModel === modelId ? { defaultModel: null } : {}),
                }),
            );
        }
    };

    const favSet = useMemo(
        () =>
            new Set(
                favoriteModels.filter((f) => f.driverInstanceId === activeId).map((f) => f.modelId),
            ),
        [favoriteModels, activeId],
    );
    const quotas: readonly DriverQuotaSnapshot[] = useMemo(
        () => Object.values(quotasMap).filter((q) => q.driverInstanceId === activeId),
        [quotasMap, activeId],
    );
    const knownModels = useMemo(() => {
        const base = collectDriverModels(active);
        const seen = new Set(base.map((m) => m.id));
        const extra: DriverModelInfo[] = draft.customModels
            .filter((id) => !seen.has(id))
            .map((id) => ({ id, name: id }));
        return [...base, ...extra];
    }, [active, draft.customModels]);
    const activeBadge = !ui.creating && active ? resolveAuthBadge(active, t) : null;
    const envPresets = ENV_PRESETS_BY_KIND[draft.kind];
    const canSignIn = supportsInAppAuth(draft.kind);
    const canIsolateProfile = supportsProfileIsolation(draft.kind);

    return (
        <div className={styles.providersSplit}>
            <div className={styles.providersListPane}>
                <div className={styles.providersListHead}>
                    <div className={styles.subhead} style={{ margin: 0 }}>
                        {t("Agent Providers ({count})", { count: drivers.length })}
                    </div>
                    <div className={styles.row} style={{ gap: 4 }}>
                        <IconBtn
                            label={ui.busy === "probe" ? t("Probing...") : t("Refresh all")}
                            disabled={ui.busy === "probe"}
                            onClick={() =>
                                void withBusy("probe", async () => {
                                    await client.providers.probe();
                                    await Promise.all(
                                        drivers
                                            .filter((d) => d.enabled && d.kind !== "native")
                                            .map((d) =>
                                                client.providers
                                                    .refreshQuota({
                                                        driverInstanceId: d.id,
                                                        force: true,
                                                    })
                                                    .catch(() => {}),
                                            ),
                                    );
                                })
                            }
                        >
                            <RefreshIcon size={13} />
                        </IconBtn>
                        <IconBtn
                            label={t("Add Provider")}
                            onClick={() => requestSwitch("__create__")}
                        >
                            <PlusIcon size={14} />
                        </IconBtn>
                    </div>
                </div>

                <div className={styles.providersListScroll} role="tablist">
                    {ui.creating && (
                        <button
                            type="button"
                            role="tab"
                            aria-selected={true}
                            className={`${styles.providerListRow} ${styles.providerListRowActive}`}
                        >
                            <PlusIcon size={14} />
                            <span className={`${styles.providerListName} h-grow`}>
                                {draft.name.trim() || t("New Provider")}
                            </span>
                        </button>
                    )}
                    {drivers.map((d) => {
                        const isActive = !ui.creating && d.id === activeId;
                        const dot = !d.enabled
                            ? "waiting"
                            : d.available === false
                              ? "failed"
                              : d.authStatus === "unauthenticated" ||
                                  d.authIdentity?.authenticated === false ||
                                  (d.kind === "native" &&
                                      !d.hasApiKey &&
                                      d.authStatus !== "authenticated" &&
                                      d.authStatus !== "custom_endpoint" &&
                                      !d.apiBaseUrl?.trim())
                                ? "waiting"
                                : "completed";
                        return (
                            <button
                                key={d.id}
                                type="button"
                                role="tab"
                                aria-selected={isActive}
                                className={`${styles.providerListRow}${isActive ? ` ${styles.providerListRowActive}` : ""}`}
                                onClick={() => requestSwitch(d.id)}
                            >
                                <ProviderGlyph driverConfig={d} size={14} />
                                <Dot status={dot} />
                                <span className={`${styles.providerListName} h-grow`}>
                                    {d.name}
                                </span>
                                {d.accountTag && (
                                    <span className={styles.providerAccountBadge}>
                                        {d.accountTag}
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>

            <div className={styles.providersDetailPane}>
                {ui.pendingSwitchId && (
                    <div className={styles.providerInlinePanel}>
                        <div className="h-between">
                            <span>
                                {t("You have unsaved provider changes. Discard them and switch?")}
                            </span>
                            <div className={styles.row}>
                                <Btn
                                    size="xs"
                                    onClick={() => setUi({ pendingSwitchId: undefined })}
                                >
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

                {!ui.creating && !active ? (
                    <EmptyState
                        title={t("No providers configured yet.")}
                        action={
                            <Btn
                                size="xs"
                                variant="primary"
                                icon={<PlusIcon size={12} />}
                                onClick={() => requestSwitch("__create__")}
                            >
                                {t("Add Provider")}
                            </Btn>
                        }
                    />
                ) : (
                    <>
                        <div className={styles.providerHeaderBar}>
                            <div className={styles.providerHeaderTitle}>
                                {active && <ProviderGlyph driverConfig={active} size={16} />}
                                <span className={styles.providerHeaderName}>
                                    {ui.creating
                                        ? t("New Provider")
                                        : active?.name || t("Provider")}
                                </span>
                                {activeBadge && (
                                    <Tag variant={activeBadge.variant}>{activeBadge.label}</Tag>
                                )}
                                {!ui.creating && active?.version && (
                                    <span className={styles.muted}>v{active.version}</span>
                                )}
                            </div>
                            <div className={styles.row} style={{ flexWrap: "wrap" }}>
                                {!ui.creating &&
                                    active &&
                                    supportsProfileIsolation(active.kind) && (
                                        <Btn
                                            size="xs"
                                            icon={<PlusIcon size={12} />}
                                            onClick={() => startAddAccount(active)}
                                        >
                                            {t("Add Account")}
                                        </Btn>
                                    )}
                                {!ui.creating && active && (
                                    <Btn
                                        size="xs"
                                        icon={<RefreshIcon size={12} />}
                                        disabled={ui.busy === "probe"}
                                        onClick={() =>
                                            void withBusy("probe", async () => {
                                                await client.providers.probe({
                                                    driverInstanceId: active.id,
                                                });
                                                if (active.kind !== "native") {
                                                    await client.providers
                                                        .refreshQuota({
                                                            driverInstanceId: active.id,
                                                            force: true,
                                                        })
                                                        .catch(() => {});
                                                }
                                            })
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
                        </div>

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
                                            [
                                                "native",
                                                "codex",
                                                "claude",
                                                "agy",
                                                "opencode",
                                                "pi",
                                            ] as const
                                        ).map((k) => ({
                                            value: k,
                                            label: formatDriverLabel(k),
                                        }))}
                                        onChange={(kind) =>
                                            patchDraft({
                                                kind,
                                                profileMode: supportsProfileIsolation(kind)
                                                    ? "managed"
                                                    : "",
                                            })
                                        }
                                    />
                                ) : (
                                    <span className={styles.muted}>
                                        {formatDriverLabel(draft.kind)}
                                    </span>
                                )}
                            </Field>
                            <Field label={t("Account Tag (2 chars)")}>
                                <Input
                                    maxLength={2}
                                    placeholder="W1"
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
                                        onChange={(e) => patchDraft({ apiBaseUrl: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("API Key")}>
                                    <div className={styles.row}>
                                        <Input
                                            type="password"
                                            placeholder={
                                                !ui.creating &&
                                                active?.hasApiKey &&
                                                !draft.clearApiKey
                                                    ? t("Saved — enter new key to replace")
                                                    : "sk-..."
                                            }
                                            value={draft.apiKey}
                                            onChange={(e) =>
                                                patchDraft({
                                                    apiKey: e.target.value,
                                                    clearApiKey: false,
                                                })
                                            }
                                        />
                                        {!ui.creating &&
                                            active?.hasApiKey &&
                                            !draft.clearApiKey && (
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    onClick={() =>
                                                        patchDraft({
                                                            apiKey: "",
                                                            clearApiKey: true,
                                                        })
                                                    }
                                                >
                                                    {t("Clear")}
                                                </Btn>
                                            )}
                                    </div>
                                </Field>
                            </div>
                        ) : canIsolateProfile ? (
                            <div className={styles.settingsGrid2}>
                                <Field label={t("Profile Isolation")}>
                                    <SelectMenu
                                        value={draft.profileMode || "default"}
                                        ariaLabel={t("Profile Isolation")}
                                        options={PROFILE_MODES.map((m) => ({
                                            value: m.value,
                                            label: t(m.label),
                                        }))}
                                        onChange={(profileMode) =>
                                            patchDraft({
                                                profileMode: profileMode as ProfileIsolationMode,
                                            })
                                        }
                                    />
                                </Field>
                                {draft.profileMode === "custom" ? (
                                    <Field label={t("Custom Profile Directory")}>
                                        <Input
                                            value={draft.profilePath}
                                            placeholder="~/.claude-work"
                                            onChange={(e) =>
                                                patchDraft({ profilePath: e.target.value })
                                            }
                                        />
                                    </Field>
                                ) : draft.profileMode === "managed" && draft.profilePath ? (
                                    <Field label={t("Managed Profile Path")}>
                                        <div className={styles.providerReadonlyPath}>
                                            <span
                                                className={styles.providerReadonlyPathText}
                                                title={draft.profilePath}
                                            >
                                                {draft.profilePath}
                                            </span>
                                            <IconBtn
                                                label={t("Copy")}
                                                onClick={() =>
                                                    void copyText("profilePath", draft.profilePath)
                                                }
                                            >
                                                {copiedKey === "profilePath" ? (
                                                    <CheckIcon size={12} />
                                                ) : (
                                                    <CopyIcon size={12} />
                                                )}
                                            </IconBtn>
                                        </div>
                                    </Field>
                                ) : draft.profileMode === "managed" ? (
                                    <Field label={t("Managed Profile Path")}>
                                        <div className={styles.providerReadonlyPath}>
                                            <span className={styles.muted}>
                                                {t("Assigned automatically on save")}
                                            </span>
                                        </div>
                                    </Field>
                                ) : null}
                            </div>
                        ) : null}

                        {(draft.kind === "opencode" || draft.kind === "pi") && (
                            <MultiUpstreamAuthPanel
                                driver={!ui.creating ? active : undefined}
                                busy={ui.busy === "auth" || ui.busy === "save"}
                                onEnsureSaved={async () => {
                                    if (!ui.creating && !dirty && active) return active;
                                    return saveProvider(true);
                                }}
                            />
                        )}

                        {draft.kind !== "native" &&
                            draft.kind !== "opencode" &&
                            draft.kind !== "pi" && (
                                <div className={styles.providerSection}>
                                    <div className="h-between" style={{ flexWrap: "wrap", gap: 8 }}>
                                        <div className={styles.row} style={{ flexWrap: "wrap" }}>
                                            <span className={styles.providerSectionTitle}>
                                                {t("Account & Sign-In")}
                                            </span>
                                            {!ui.creating && active?.authIdentity?.accountKey ? (
                                                <span
                                                    title={
                                                        active.authIdentity.accountKey.includes("@")
                                                            ? t("Click to show or hide account")
                                                            : undefined
                                                    }
                                                    className={
                                                        active.authIdentity.accountKey.includes(
                                                            "@",
                                                        ) && !revealEmail
                                                            ? styles.providerBlurred
                                                            : undefined
                                                    }
                                                    onClick={() =>
                                                        active.authIdentity?.accountKey?.includes(
                                                            "@",
                                                        ) && setRevealEmail((v) => !v)
                                                    }
                                                >
                                                    <Tag variant="emerald" mono>
                                                        {active.authIdentity.accountKey}
                                                    </Tag>
                                                </span>
                                            ) : (
                                                <span className={styles.muted}>
                                                    {canSignIn
                                                        ? t("No verified account identity yet.")
                                                        : t(
                                                              "Configure provider API keys in Environment Variables or run `pi auth login <provider>` in a terminal.",
                                                          )}
                                                </span>
                                            )}
                                            {!ui.creating && active?.authIdentity?.authMethod && (
                                                <Tag variant="blue">
                                                    {active.authIdentity.authMethod === "api_key"
                                                        ? t("API Key")
                                                        : t("Subscription")}
                                                </Tag>
                                            )}
                                            {!ui.creating && active?.authIdentity?.plan && (
                                                <span className={styles.muted}>
                                                    {active.authIdentity.plan}
                                                </span>
                                            )}
                                        </div>
                                        <div className={styles.row}>
                                            {canSignIn && (
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    disabled={
                                                        ui.busy === "auth" || ui.busy === "save"
                                                    }
                                                    onClick={() =>
                                                        void startSignIn("oauth_browser")
                                                    }
                                                >
                                                    {t("Sign in")}
                                                </Btn>
                                            )}
                                            {draft.kind === "codex" && (
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    disabled={
                                                        ui.busy === "auth" || ui.busy === "save"
                                                    }
                                                    onClick={() => void startSignIn("device_code")}
                                                >
                                                    {t("Device Code")}
                                                </Btn>
                                            )}
                                            {(draft.kind === "codex" ||
                                                draft.kind === "claude") && (
                                                <Btn
                                                    size="xs"
                                                    variant={showApiKeyAuth ? "primary" : "ghost"}
                                                    onClick={() =>
                                                        setShowApiKeyAuth((prev) => !prev)
                                                    }
                                                >
                                                    {t("Use API Key")}
                                                </Btn>
                                            )}
                                            {!ui.creating && active && canSignIn && (
                                                <ConfirmButton
                                                    label={t("Sign out")}
                                                    confirmLabel={t("Confirm Sign out")}
                                                    onConfirm={() => void signOutAccount()}
                                                />
                                            )}
                                        </div>
                                    </div>

                                    {showApiKeyAuth && draft.kind === "codex" && (
                                        <div className={styles.providerInlinePanel}>
                                            <div className={styles.row}>
                                                <Input
                                                    type="password"
                                                    placeholder={t(
                                                        "Enter OpenAI API key (sk-...)...",
                                                    )}
                                                    value={cliApiKey}
                                                    onChange={(e) => setCliApiKey(e.target.value)}
                                                />
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    disabled={
                                                        ui.busy === "auth" || !cliApiKey.trim()
                                                    }
                                                    onClick={() => {
                                                        const key = cliApiKey.trim();
                                                        setCliApiKey("");
                                                        setShowApiKeyAuth(false);
                                                        void startSignIn("api_key", key);
                                                    }}
                                                >
                                                    {t("Apply Key")}
                                                </Btn>
                                            </div>
                                        </div>
                                    )}

                                    {showApiKeyAuth && draft.kind === "claude" && (
                                        <div className={styles.providerInlinePanel}>
                                            <div className={styles.settingsGrid2}>
                                                <Field label={t("API Key / Auth Token")}>
                                                    <Input
                                                        type="password"
                                                        placeholder="sk-ant-... / sk-or-..."
                                                        value={cliApiKey}
                                                        onChange={(e) =>
                                                            setCliApiKey(e.target.value)
                                                        }
                                                    />
                                                </Field>
                                                <Field label={t("Custom Base URL (optional)")}>
                                                    <Input
                                                        placeholder="https://openrouter.ai/api"
                                                        value={claudeBaseUrl}
                                                        onChange={(e) =>
                                                            setClaudeBaseUrl(e.target.value)
                                                        }
                                                    />
                                                </Field>
                                            </div>
                                            <div className="h-between">
                                                <span className={styles.muted}>
                                                    {claudeBaseUrl.trim()
                                                        ? t(
                                                              "Sets ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN and clears ANTHROPIC_API_KEY.",
                                                          )
                                                        : t(
                                                              "Sets ANTHROPIC_API_KEY on this account.",
                                                          )}
                                                </span>
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    disabled={
                                                        ui.busy === "auth" || !cliApiKey.trim()
                                                    }
                                                    onClick={() => void applyClaudeApiKeyAuth()}
                                                >
                                                    {t("Apply Key")}
                                                </Btn>
                                            </div>
                                        </div>
                                    )}

                                    {activeAuthFlow && (
                                        <div className={styles.providerInlinePanel}>
                                            <div className="h-between">
                                                <Tag
                                                    variant={
                                                        activeAuthFlow.status === "completed"
                                                            ? "emerald"
                                                            : activeAuthFlow.status === "failed"
                                                              ? "amber"
                                                              : "blue"
                                                    }
                                                >
                                                    {formatFlowStatus(activeAuthFlow.status, t)}
                                                </Tag>
                                                {activeAuthFlow.status === "completed" ||
                                                activeAuthFlow.status === "failed" ||
                                                activeAuthFlow.status === "cancelled" ? (
                                                    <Btn
                                                        size="xs"
                                                        variant="ghost"
                                                        onClick={() => setAuthFlow(undefined)}
                                                    >
                                                        {t("Dismiss")}
                                                    </Btn>
                                                ) : (
                                                    <Btn
                                                        size="xs"
                                                        onClick={() => void cancelSignIn()}
                                                    >
                                                        {t("Cancel")}
                                                    </Btn>
                                                )}
                                            </div>
                                            {activeAuthFlow.instructions &&
                                                activeAuthFlow.status !== "completed" && (
                                                    <span className={styles.muted}>
                                                        {activeAuthFlow.instructions}
                                                    </span>
                                                )}
                                            {activeAuthFlow.userCode &&
                                                activeAuthFlow.status !== "completed" && (
                                                    <div className={styles.row}>
                                                        <span className={styles.muted}>
                                                            {t("Device Code:")}
                                                        </span>
                                                        <Tag variant="violet" mono>
                                                            {activeAuthFlow.userCode}
                                                        </Tag>
                                                        <IconBtn
                                                            label={t("Copy")}
                                                            onClick={() =>
                                                                copyText(
                                                                    "code",
                                                                    activeAuthFlow.userCode!,
                                                                )
                                                            }
                                                        >
                                                            {copiedKey === "code" ? (
                                                                <CheckIcon size={12} />
                                                            ) : (
                                                                <CopyIcon size={12} />
                                                            )}
                                                        </IconBtn>
                                                    </div>
                                                )}
                                            {(activeAuthFlow.authUrl ||
                                                activeAuthFlow.verificationUri) &&
                                                activeAuthFlow.status !== "completed" && (
                                                    <div className={styles.row}>
                                                        <Btn
                                                            size="xs"
                                                            variant="primary"
                                                            onClick={() =>
                                                                window.open(
                                                                    activeAuthFlow.authUrl ??
                                                                        activeAuthFlow.verificationUri,
                                                                    "_blank",
                                                                    "noopener,noreferrer",
                                                                )
                                                            }
                                                        >
                                                            {t("Open Sign-In Page")}
                                                        </Btn>
                                                        <IconBtn
                                                            label={t("Copy link")}
                                                            onClick={() =>
                                                                copyText(
                                                                    "url",
                                                                    (activeAuthFlow.authUrl ??
                                                                        activeAuthFlow.verificationUri)!,
                                                                )
                                                            }
                                                        >
                                                            {copiedKey === "url" ? (
                                                                <CheckIcon size={12} />
                                                            ) : (
                                                                <CopyIcon size={12} />
                                                            )}
                                                        </IconBtn>
                                                    </div>
                                                )}
                                            {activeAuthFlow.needsCodeInput &&
                                                activeAuthFlow.status !== "completed" &&
                                                activeAuthFlow.status !== "failed" &&
                                                activeAuthFlow.status !== "cancelled" && (
                                                    <div className={styles.row}>
                                                        <Input
                                                            placeholder={t(
                                                                "Paste auth code or http://localhost:... redirect URL",
                                                            )}
                                                            value={authInput}
                                                            onChange={(e) =>
                                                                setAuthInput(e.target.value)
                                                            }
                                                            onKeyDown={(e) =>
                                                                e.key === "Enter" &&
                                                                (e.preventDefault(),
                                                                void submitAuthInput())
                                                            }
                                                        />
                                                        <Btn
                                                            size="xs"
                                                            variant="primary"
                                                            disabled={
                                                                ui.busy === "auth" ||
                                                                !authInput.trim()
                                                            }
                                                            onClick={() => void submitAuthInput()}
                                                        >
                                                            {t("Submit")}
                                                        </Btn>
                                                    </div>
                                                )}
                                            {activeAuthFlow.error && (
                                                <div className="h-field-error">
                                                    {activeAuthFlow.error}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                        {!ui.creating && active && active.kind !== "native" && (
                            <div className={styles.providerSection}>
                                <div className="h-between">
                                    <span className={styles.providerSectionTitle}>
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
                                        <div
                                            key={q.accountKey}
                                            className="h-col"
                                            style={{ gap: 8 }}
                                        >
                                            {q.windows.length === 0 ? (
                                                <span className={styles.muted}>
                                                    {q.authenticated
                                                        ? t(
                                                              "Quota reporting unavailable for this provider.",
                                                          )
                                                        : t("Not signed in")}
                                                </span>
                                            ) : (
                                                q.windows.map((w) => {
                                                    const rem = Math.max(
                                                        0,
                                                        Math.min(100, Math.round(100 - w.usedPct)),
                                                    );
                                                    const barCls = `${styles.quotaBarFill}${
                                                        rem <= 10
                                                            ? ` ${styles.providerQuotaFillDanger}`
                                                            : rem <= 25
                                                              ? ` ${styles.providerQuotaFillWarn}`
                                                              : ""
                                                    }`;
                                                    return (
                                                        <div
                                                            key={w.label}
                                                            className="h-col"
                                                            style={{ gap: 4 }}
                                                        >
                                                            <div className="h-between">
                                                                <span style={{ fontSize: 12.5 }}>
                                                                    {w.label}
                                                                </span>
                                                                <span className={styles.muted}>
                                                                    {t("{rem}% left", { rem })}
                                                                </span>
                                                            </div>
                                                            <div className={styles.quotaBarTrack}>
                                                                <div
                                                                    className={barCls}
                                                                    style={{ width: `${rem}%` }}
                                                                />
                                                            </div>
                                                        </div>
                                                    );
                                                })
                                            )}
                                        </div>
                                    ))
                                )}
                            </div>
                        )}

                        {!ui.creating && active && (
                            <div className={styles.providerSection}>
                                <div className="h-between" style={{ flexWrap: "wrap", gap: 8 }}>
                                    <div className={styles.row}>
                                        <span className={styles.providerSectionTitle}>
                                            {t("Models")}
                                        </span>
                                        <span className={styles.muted}>
                                            {knownModels.length} ·{" "}
                                            {t(
                                                "Click any model to set it as this provider's Default Model.",
                                            )}
                                        </span>
                                    </div>
                                    <div className={styles.row}>
                                        <Btn
                                            size="xs"
                                            variant="ghost"
                                            icon={<PlusIcon size={12} />}
                                            onClick={() => setShowAddCustomModel((v) => !v)}
                                        >
                                            {t("Add Custom Model")}
                                        </Btn>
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
                                </div>

                                {showAddCustomModel && (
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
                                        <Btn size="xs" variant="primary" onClick={addCustomModel}>
                                            {t("Add")}
                                        </Btn>
                                    </div>
                                )}

                                <div className={styles.providerModelList}>
                                    {knownModels.map((m) => {
                                        const isFav = favSet.has(m.id);
                                        const isSel = draft.defaultModel === m.id;
                                        const metaParts = [
                                            m.contextWindow !== undefined
                                                ? formatCompactNumber(m.contextWindow)
                                                : undefined,
                                            m.reasoningLevels?.length
                                                ? t("{n} reasoning", {
                                                      n: m.reasoningLevels.length,
                                                  })
                                                : undefined,
                                            m.supportsSearchTool ? t("Web Search") : undefined,
                                        ].filter(Boolean);
                                        return (
                                            <div
                                                key={m.id}
                                                className={`${styles.providerModelRow}${isSel ? ` ${styles.providerModelRowSelected}` : ""}`}
                                            >
                                                <IconBtn
                                                    label={t(
                                                        isFav
                                                            ? "Unfavorite model"
                                                            : "Favorite model",
                                                    )}
                                                    onClick={() =>
                                                        void run(() =>
                                                            client.providers.toggleFavorite({
                                                                driverInstanceId: active.id,
                                                                modelId: m.id,
                                                            }),
                                                        )
                                                    }
                                                >
                                                    <StarIcon size={13} filled={isFav} />
                                                </IconBtn>
                                                <button
                                                    type="button"
                                                    className={styles.providerModelRowMain}
                                                    onClick={() =>
                                                        patchDraft({ defaultModel: m.id })
                                                    }
                                                >
                                                    <span className={styles.providerModelRowName}>
                                                        {m.name || m.id}
                                                    </span>
                                                    {m.name && m.name !== m.id && (
                                                        <span
                                                            className={styles.providerModelRowId}
                                                            dir="ltr"
                                                        >
                                                            {m.id}
                                                        </span>
                                                    )}
                                                    {metaParts.length > 0 && (
                                                        <span
                                                            className={styles.providerModelRowMeta}
                                                        >
                                                            {metaParts.join(" · ")}
                                                        </span>
                                                    )}
                                                </button>
                                                {isSel && <CheckIcon size={13} />}
                                                <IconBtn
                                                    label={t("Remove")}
                                                    onClick={() => deleteModel(m.id)}
                                                >
                                                    <TrashIcon size={12} />
                                                </IconBtn>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        )}

                        <div className={styles.providerSection}>
                            <button
                                type="button"
                                className={styles.providerFlatToggle}
                                onClick={() => setShowAdvanced((v) => !v)}
                            >
                                <span>
                                    {t("Advanced Settings")}
                                    {draft.envRows.length > 0
                                        ? ` (${draft.envRows.length} env)`
                                        : ""}
                                </span>
                                {showAdvanced ? (
                                    <ChevronDownIcon size={14} />
                                ) : (
                                    <ChevronRightIcon size={14} />
                                )}
                            </button>

                            {showAdvanced && (
                                <div className="h-col" style={{ gap: 12 }}>
                                    <div className={styles.settingsGrid2}>
                                        <Field label={t("Default Model")}>
                                            <Input
                                                value={draft.defaultModel}
                                                onChange={(e) =>
                                                    patchDraft({ defaultModel: e.target.value })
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
                                        <Field label={t("Default Execution Mode")}>
                                            <SelectMenu
                                                value={draft.defaultExecutionMode}
                                                ariaLabel={t("Default Execution Mode")}
                                                options={[
                                                    {
                                                        value: "",
                                                        label: t("Inherit (Global Default)"),
                                                    },
                                                    { value: "local-hybrid", label: t("Hybrid") },
                                                    {
                                                        value: "devshell-strict",
                                                        label: t("Full DevShell"),
                                                    },
                                                    {
                                                        value: "local-only",
                                                        label: t("No DevShell"),
                                                    },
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
                                                    {
                                                        value: "",
                                                        label: t("Inherit (Global Default)"),
                                                    },
                                                    { value: "plan", label: t("Plan") },
                                                    { value: "ask", label: t("Supervised") },
                                                    {
                                                        value: "workspace-auto",
                                                        label: t("Workspace Auto"),
                                                    },
                                                    { value: "auto", label: t("Full Access") },
                                                ]}
                                                onChange={(defaultApprovalProfile) =>
                                                    patchDraft({ defaultApprovalProfile })
                                                }
                                            />
                                        </Field>
                                    </div>

                                    {draft.kind !== "native" && (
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
                                                {t("Environment Variables & Secrets")}
                                            </span>
                                            <Btn
                                                size="xs"
                                                icon={<PlusIcon size={12} />}
                                                onClick={() =>
                                                    patchDraft({
                                                        envRows: [
                                                            ...draft.envRows,
                                                            { key: "", value: "" },
                                                        ],
                                                    })
                                                }
                                            >
                                                {t("Add Variable")}
                                            </Btn>
                                        </div>
                                        <div className={styles.row} style={{ flexWrap: "wrap" }}>
                                            <span className={styles.muted}>{t("Presets:")}</span>
                                            {envPresets.map((p) => (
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
                                                                    ? {
                                                                          ...r,
                                                                          key: e.target.value,
                                                                          masked: false,
                                                                      }
                                                                    : r,
                                                            ),
                                                        })
                                                    }
                                                />
                                                <Input
                                                    type={row.masked ? "password" : "text"}
                                                    placeholder={
                                                        row.masked
                                                            ? t("Secret saved (type to replace)")
                                                            : t("value (leave empty to unset)")
                                                    }
                                                    value={row.value}
                                                    onChange={(e) =>
                                                        patchDraft({
                                                            envRows: draft.envRows.map((r, i) =>
                                                                i === idx
                                                                    ? {
                                                                          ...r,
                                                                          value: e.target.value,
                                                                      }
                                                                    : r,
                                                            ),
                                                        })
                                                    }
                                                />
                                                {row.masked && !row.value && <LockIcon size={12} />}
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

                                    {!ui.creating && active && (
                                        <div className={styles.muted}>
                                            {t("Capabilities")}:{" "}
                                            {CAPABILITY_DEFS.filter(([, , check]) => check(active))
                                                .map(([, label]) => t(label))
                                                .join(" · ")}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}
