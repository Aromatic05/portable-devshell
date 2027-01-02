import type {
    DriverInstanceConfig,
    ProviderAuthConnectionsResult,
    ProviderAuthFlowSnapshot,
    ProviderUpstreamConnection,
} from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../../../context/HarnessContext.js";
import styles from "../../../../styles/Overlays.module.css";
import { RefreshIcon } from "../../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Field,
    IconBtn,
    Input,
    SelectMenu,
    Tag,
} from "../../../ui/Primitives.js";
const AuthTerminalView = lazy(() =>
    import("./AuthTerminalView.js").then((m) => ({ default: m.AuthTerminalView })),
);

const CUSTOM_PROVIDER_VALUE = "__custom__";

export function MultiUpstreamAuthPanel({
    driver,
    busy,
    onEnsureSaved,
}: {
    readonly driver?: DriverInstanceConfig;
    readonly busy?: boolean;
    readonly onEnsureSaved: () => Promise<DriverInstanceConfig | undefined>;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const [data, setData] = useState<ProviderAuthConnectionsResult | undefined>(undefined);
    const [loading, setLoading] = useState(false);
    const [showApiKeyForm, setShowApiKeyForm] = useState(false);
    const [selectedProvider, setSelectedProvider] = useState("openai");
    const [customProviderId, setCustomProviderId] = useState("");
    const [apiKeyValue, setApiKeyValue] = useState("");
    const [keyLabel, setKeyLabel] = useState("");
    const [terminalFlow, setTerminalFlow] = useState<ProviderAuthFlowSnapshot | undefined>(
        undefined,
    );

    const driverId = driver?.id;

    const loadConnections = useCallback(
        async (id?: string) => {
            const targetId = id ?? driverId;
            if (!targetId) {
                setData(undefined);
                return;
            }
            setLoading(true);
            try {
                const res = await client.providers.authConnections({ driverInstanceId: targetId });
                setData(res);
            } catch {
                // ignore transient fetch errors
            } finally {
                setLoading(false);
            }
        },
        [client, driverId],
    );

    useEffect(() => {
        setShowApiKeyForm(false);
        setTerminalFlow(undefined);
        setApiKeyValue("");
        setKeyLabel("");
        void loadConnections();
    }, [driverId, loadConnections]);

    const handleSaveApiKey = async () => {
        const targetProvider =
            selectedProvider === CUSTOM_PROVIDER_VALUE
                ? customProviderId.trim()
                : selectedProvider.trim();
        const key = apiKeyValue.trim();
        if (!targetProvider || !key) return;
        const saved = await onEnsureSaved();
        if (!saved) return;
        await run(async () => {
            const snap = await client.providers.authStart({
                driverInstanceId: saved.id,
                method: "api_key",
                targetProvider,
                apiKey: key,
                ...(keyLabel.trim() ? { label: keyLabel.trim() } : {}),
            });
            if (snap.status === "failed") {
                throw new Error(snap.error || "Failed to save API key.");
            }
            setApiKeyValue("");
            setKeyLabel("");
            setShowApiKeyForm(false);
            await loadConnections(saved.id);
        }, t("API Key configured"));
    };

    const handleOpenTerminal = async () => {
        const saved = await onEnsureSaved();
        if (!saved) return;
        const snap = await run(() =>
            client.providers.authStart({
                driverInstanceId: saved.id,
                method: "terminal",
            }),
        );
        if (snap) setTerminalFlow(snap);
    };

    const handleCloseTerminal = async () => {
        const flow = terminalFlow;
        setTerminalFlow(undefined);
        if (flow && flow.status !== "completed" && flow.status !== "failed") {
            await client.providers.authCancel({ flowId: flow.flowId }).catch(() => {});
        }
        await loadConnections();
    };

    const handleLogoutConnection = async (conn: ProviderUpstreamConnection) => {
        if (!driverId) return;
        await run(async () => {
            const res = await client.providers.authLogout({
                driverInstanceId: driverId,
                targetProvider: conn.providerId,
                ...(conn.credentialId ? { credentialId: conn.credentialId } : {}),
            });
            if (!res.ok) throw new Error(res.detail || "Sign out failed.");
            await loadConnections();
        }, t("Signed out"));
    };

    const handleSwitchConnection = async (conn: ProviderUpstreamConnection) => {
        if (!driverId) return;
        await run(async () => {
            const res = await client.providers.authSwitch({
                driverInstanceId: driverId,
                targetProvider: conn.providerId,
                ...(conn.credentialId ? { credentialId: conn.credentialId } : {}),
            });
            if (!res.ok) throw new Error(res.detail || "Account switch failed.");
            await loadConnections();
        }, t("Switched account"));
    };

    const catalog = data?.supportedProviders ?? [];
    const connections = data?.connections ?? [];
    const selectOptions = [
        ...catalog.map((p) => ({ value: p.id, label: `${p.name} (${p.id})` })),
        { value: CUSTOM_PROVIDER_VALUE, label: t("Custom provider ID...") },
    ];

    return (
        <div className={styles.providerSection}>
            <div className="h-between" style={{ flexWrap: "wrap", gap: 8 }}>
                <div className={styles.row} style={{ gap: 6 }}>
                    <span className={styles.providerSectionTitle}>
                        {t("Connected Upstream Providers")}
                    </span>
                    <Tag variant="neutral">{connections.length}</Tag>
                    <IconBtn
                        label={t("Refresh")}
                        disabled={loading || busy}
                        onClick={() => void loadConnections()}
                    >
                        <RefreshIcon size={12} />
                    </IconBtn>
                </div>
                <div className={styles.row}>
                    <Btn
                        size="xs"
                        variant={showApiKeyForm ? "primary" : "ghost"}
                        disabled={busy}
                        onClick={() => setShowApiKeyForm((v) => !v)}
                    >
                        {t("Add API Key")}
                    </Btn>
                    <Btn
                        size="xs"
                        variant="primary"
                        disabled={busy || Boolean(terminalFlow)}
                        onClick={() => void handleOpenTerminal()}
                    >
                        {t("Interactive Terminal Login")}
                    </Btn>
                </div>
            </div>

            {showApiKeyForm && (
                <div className={styles.providerInlinePanel}>
                    <div className={styles.settingsGrid2}>
                        <Field label={t("Upstream Provider")}>
                            <SelectMenu
                                value={selectedProvider}
                                ariaLabel={t("Upstream Provider")}
                                options={selectOptions}
                                onChange={setSelectedProvider}
                            />
                        </Field>
                        {selectedProvider === CUSTOM_PROVIDER_VALUE ? (
                            <Field label={t("Custom Provider ID")}>
                                <Input
                                    placeholder="e.g. my-provider"
                                    value={customProviderId}
                                    onChange={(e) => setCustomProviderId(e.target.value)}
                                />
                            </Field>
                        ) : (
                            <Field label={t("Label (optional)")}>
                                <Input
                                    placeholder={t("API key")}
                                    value={keyLabel}
                                    onChange={(e) => setKeyLabel(e.target.value)}
                                />
                            </Field>
                        )}
                    </div>
                    <div className={styles.row}>
                        <Input
                            type="password"
                            placeholder="sk-..."
                            value={apiKeyValue}
                            onChange={(e) => setApiKeyValue(e.target.value)}
                        />
                        <Btn
                            size="xs"
                            variant="primary"
                            disabled={
                                busy ||
                                !apiKeyValue.trim() ||
                                (selectedProvider === CUSTOM_PROVIDER_VALUE &&
                                    !customProviderId.trim())
                            }
                            onClick={() => void handleSaveApiKey()}
                        >
                            {t("Save Key")}
                        </Btn>
                    </div>
                </div>
            )}

            {terminalFlow && (
                <Suspense fallback={null}>
                    <AuthTerminalView
                        flowId={terminalFlow.flowId}
                        instructions={terminalFlow.instructions}
                        onClose={() => void handleCloseTerminal()}
                        onExited={() => void loadConnections()}
                    />
                </Suspense>
            )}

            {connections.length === 0 ? (
                <span className={styles.muted}>
                    {loading
                        ? t("Loading connected providers...")
                        : t(
                              "No upstream providers connected yet. Add an API key or use Interactive Terminal Login for OAuth / subscriptions.",
                          )}
                </span>
            ) : (
                <div style={{ display: "flex", flexDirection: "column" }}>
                    {connections.map((conn) => (
                        <div
                            key={conn.id}
                            className="h-between"
                            style={{
                                padding: "7px 0",
                                borderBottom: "1px solid var(--border-hairline)",
                                gap: 8,
                                flexWrap: "wrap",
                            }}
                        >
                            <div className={styles.row} style={{ gap: 6, flexWrap: "wrap" }}>
                                <span style={{ fontWeight: 500, fontSize: 12.5 }}>
                                    {conn.providerName}
                                </span>
                                {conn.providerName !== conn.providerId && (
                                    <span className={styles.muted}>{conn.providerId}</span>
                                )}
                                <Tag
                                    variant={
                                        conn.method === "oauth"
                                            ? "blue"
                                            : conn.source === "env"
                                              ? "neutral"
                                              : "emerald"
                                    }
                                    mono={conn.source === "env"}
                                >
                                    {conn.label || conn.method}
                                </Tag>
                                {conn.active && <Tag variant="emerald">{t("Active")}</Tag>}
                            </div>
                            <div className={styles.row} style={{ gap: 6 }}>
                                {data?.supportsSwitch &&
                                    conn.source === "credential" &&
                                    !conn.active && (
                                        <Btn
                                            size="xs"
                                            variant="ghost"
                                            disabled={busy}
                                            onClick={() => void handleSwitchConnection(conn)}
                                        >
                                            {t("Switch")}
                                        </Btn>
                                    )}
                                {conn.source !== "env" ? (
                                    <ConfirmButton
                                        label={t("Sign out")}
                                        confirmLabel={t("Confirm Sign out")}
                                        onConfirm={() => void handleLogoutConnection(conn)}
                                    />
                                ) : (
                                    <span className={styles.muted}>{t("From env")}</span>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
