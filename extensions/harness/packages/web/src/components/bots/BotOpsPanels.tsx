import type {
    BotInboxRecord,
    BotOutboxRecord,
    BotOutboxStatus,
    BotPrincipalCapabilities,
    BotPrincipalRecord,
    BotProfile,
    BotQuotaUsage,
    MatrixE2eeStatus,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useState } from "react";

import { useHarness, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { PlusIcon, RefreshIcon, TrashIcon } from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Field,
    Input,
    Switch,
    Tag,
    Textarea,
    type BadgeVariant,
} from "../ui/Primitives.js";

function fmtTok(n?: number): string {
    const v = n ?? 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
    return String(v);
}

function statusVariant(status: string): BadgeVariant {
    if (status === "delivered" || status === "completed") return "emerald";
    if (status === "failed") return "rose";
    if (status === "uncertain") return "amber";
    return "blue";
}

export function BotProfilesPanel({
    profiles,
    onReload,
}: {
    readonly profiles: readonly BotProfile[];
    readonly onReload: () => Promise<void>;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    const [editingId, setEditingId] = useState<string | null>(null);
    const [openForm, setOpenForm] = useState(false);
    const [name, setName] = useState("");
    const [desc, setDesc] = useState("");
    const [prompt, setPrompt] = useState("");

    const startNew = () => {
        setEditingId(null);
        setName("");
        setDesc("");
        setPrompt("");
        setOpenForm(true);
    };

    const startEdit = (p: BotProfile) => {
        setEditingId(p.id);
        setName(p.name);
        setDesc(p.description ?? "");
        setPrompt(p.systemPrompt ?? "");
        setOpenForm(true);
    };

    const save = () => {
        if (!name.trim()) return;
        void run(async () => {
            await client.channels.upsertProfile({
                ...(editingId ? { id: editingId } : {}),
                name: name.trim(),
                description: desc.trim() || null,
                systemPrompt: prompt.trim() || null,
                enabled: true,
            });
            setOpenForm(false);
            await onReload();
        }, t("Persona profile saved"));
    };

    return (
        <div className={shell.botsDetailSection} data-testid="bot-profiles-panel">
            <div className={shell.botsInlineRow}>
                <span className={shell.botsSectionLabel}>
                    {`${t("Persona Profiles")} (${profiles.length})`}
                </span>
                <Btn
                    variant="ghost"
                    size="xs"
                    icon={<PlusIcon size={12} />}
                    onClick={() => (openForm ? setOpenForm(false) : startNew())}
                >
                    {t("New Profile")}
                </Btn>
            </div>
            {openForm && (
                <div className={shell.botsBindingCard}>
                    <div className={shell.botsFormGrid}>
                        <Field label={t("Profile Name")}>
                            <Input
                                value={name}
                                placeholder={t("e.g. Friendly Group Assistant")}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </Field>
                        <Field label={t("Description")}>
                            <Input
                                value={desc}
                                placeholder={t("Short note")}
                                onChange={(e) => setDesc(e.target.value)}
                            />
                        </Field>
                    </div>
                    <Field label={t("System Prompt")}>
                        <Textarea
                            rows={3}
                            value={prompt}
                            placeholder={t(
                                "Persona instructions injected for bindings using this profile...",
                            )}
                            onChange={(e) => setPrompt(e.target.value)}
                        />
                    </Field>
                    <div className={shell.botsInlineRow}>
                        <Btn variant="primary" size="xs" disabled={!name.trim()} onClick={save}>
                            {t("Save")}
                        </Btn>
                        <Btn variant="ghost" size="xs" onClick={() => setOpenForm(false)}>
                            {t("Cancel")}
                        </Btn>
                    </div>
                </div>
            )}
            {profiles.length === 0 ? (
                <span className={shell.botsFlatMeta}>
                    {t(
                        "No reusable persona profiles yet. Create one to share across channels and groups.",
                    )}
                </span>
            ) : (
                <div className={shell.botsFlatList}>
                    {profiles.map((p) => (
                        <div key={p.id} className={shell.botsFlatRow}>
                            <div className={shell.botsFlatMain}>
                                <div className={shell.botsFlatTitleRow}>
                                    <span className={shell.botsFlatTitle}>{p.name}</span>
                                </div>
                                <span className={shell.botsFlatMeta}>
                                    {p.description || p.systemPrompt?.slice(0, 80) || "-"}
                                </span>
                            </div>
                            <div className={shell.botsFlatRight}>
                                <Btn variant="ghost" size="xs" onClick={() => startEdit(p)}>
                                    {t("Edit")}
                                </Btn>
                                <ConfirmButton
                                    iconOnly
                                    size="xs"
                                    variant="ghost"
                                    icon={<TrashIcon size={12} />}
                                    onConfirm={() =>
                                        void run(async () => {
                                            await client.channels.deleteProfile({
                                                profileId: p.id,
                                            });
                                            await onReload();
                                        })
                                    }
                                />
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

const CAP_KEYS: readonly [keyof BotPrincipalCapabilities, string][] = [
    ["workspace", "Workspace tools"],
    ["approvals", "Approve tools"],
    ["stopOthers", "Stop others' turns"],
    ["switchModel", "Switch model"],
    ["automations", "Manage triggers"],
    ["crossChannelSend", "Cross-channel send"],
    ["writeLongTermMemory", "Write memory"],
];

export function PrincipalCapabilitiesEditor({
    principal,
    onUpdated,
}: {
    readonly principal: BotPrincipalRecord;
    readonly onUpdated: () => Promise<void>;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    if (principal.role === "owner") return null;

    const toggleCap = (key: keyof BotPrincipalCapabilities, val: boolean) => {
        void run(async () => {
            await client.channels.upsertPrincipal({
                id: principal.id,
                botId: principal.botId,
                platformUserId: principal.platformUserId,
                role: principal.role,
                displayName: principal.displayName ?? null,
                enabled: principal.enabled,
                capabilities: {
                    ...(principal.capabilities ?? {}),
                    [key]: val,
                },
            });
            await onUpdated();
        });
    };

    return (
        <div className={shell.botsInlineRow} style={{ flexWrap: "wrap", gap: 8, marginTop: 6 }}>
            {CAP_KEYS.map(([key, label]) => (
                <Switch
                    key={key}
                    checked={Boolean(principal.capabilities?.[key])}
                    label={t(label)}
                    onChange={(v) => toggleCap(key, v)}
                />
            ))}
        </div>
    );
}

export function ChannelAuditAndQuotaPanel({
    botId,
    channelRevision,
    outbox,
    outboxLoading,
    outboxError,
    redeliveringId,
    blockedUserIds,
    onBlockUser,
    onReloadOutbox,
    onRedeliver,
}: {
    readonly botId: string;
    readonly channelRevision?: number;
    readonly outbox: readonly BotOutboxRecord[];
    readonly outboxLoading: boolean;
    readonly outboxError: string | null;
    readonly redeliveringId: string | null;
    readonly blockedUserIds?: readonly string[];
    readonly onBlockUser?: (senderId: string) => void;
    readonly onReloadOutbox: () => void;
    readonly onRedeliver: (outboxId: string) => void;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const [tab, setTab] = useState<"inbox" | "outbox">("inbox");
    const [inbox, setInbox] = useState<readonly BotInboxRecord[]>([]);
    const [quota, setQuota] = useState<BotQuotaUsage | null>(null);
    const [loading, setLoading] = useState(false);

    const loadAudit = useCallback(async () => {
        setLoading(true);
        try {
            const [inRows, q] = await Promise.all([
                client.channels.listInbox({ botId, limit: 30 }),
                client.channels.getQuotaUsage({ botId }),
            ]);
            setInbox(inRows);
            setQuota(q);
        } finally {
            setLoading(false);
        }
    }, [botId, client]);

    useEffect(() => {
        void loadAudit();
    }, [loadAudit, channelRevision]);

    return (
        <div className={shell.botsDetailSection} data-testid="channel-audit-quota-panel">
            {quota && (
                <div className={shell.botsBindingCard}>
                    <div className={shell.botsInlineRow}>
                        <span className={shell.botsSectionLabel}>{t("Today's Usage (UTC)")}</span>
                        <span className={`${shell.botsFlatMeta} h-mono`}>
                            {`${t("Turns")}: ${quota.botUsed}${quota.botLimit ? ` / ${quota.botLimit}` : ` (${t("Unlimited")})`}`}
                        </span>
                    </div>
                    <div className={shell.botsInlineRow} style={{ flexWrap: "wrap", gap: 8 }}>
                        <span className={`${shell.botsFlatMeta} h-mono`}>
                            {`${t("Tokens")}: ${fmtTok(quota.botTokensUsed)}${quota.botTokenLimit ? ` / ${fmtTok(quota.botTokenLimit)}` : ` (${t("Unlimited")})`}`}
                        </span>
                        <span className={`${shell.botsFlatMeta} h-mono`}>
                            {`in ${fmtTok(quota.botInputTokens)} · out ${fmtTok(quota.botOutputTokens)}${quota.botCachedTokens ? ` · cached ${fmtTok(quota.botCachedTokens)}` : ""}`}
                        </span>
                    </div>
                    {typeof quota.botTokenLimit === "number" && quota.botTokenLimit > 0 && (
                        <div
                            style={{
                                height: 4,
                                borderRadius: 99,
                                background: "var(--surface-3, rgba(128,128,128,0.2))",
                                overflow: "hidden",
                            }}
                        >
                            <div
                                style={{
                                    height: "100%",
                                    width: `${Math.min(100, Math.round(((quota.botTokensUsed ?? 0) / quota.botTokenLimit) * 100))}%`,
                                    background:
                                        (quota.botTokensUsed ?? 0) >= quota.botTokenLimit
                                            ? "var(--status-error, #e5484d)"
                                            : "var(--accent, #3b82f6)",
                                }}
                            />
                        </div>
                    )}
                    {quota.byChat.length > 0 && (
                        <div className={shell.botsInlineRow} style={{ flexWrap: "wrap", gap: 6 }}>
                            {quota.byChat.slice(0, 6).map((c) => (
                                <Tag key={c.externalChatId} mono>
                                    {`${c.externalChatId}: ${c.used}${c.limit ? `/${c.limit}` : ""}t · ${fmtTok(c.tokensUsed)}${c.tokenLimit ? `/${fmtTok(c.tokenLimit)}` : ""}`}
                                </Tag>
                            ))}
                        </div>
                    )}
                </div>
            )}

            <div className={shell.botsInlineRow}>
                <div className={shell.botsInlineRow}>
                    <Btn
                        size="xs"
                        variant={tab === "inbox" ? "primary" : "ghost"}
                        onClick={() => setTab("inbox")}
                    >
                        {`${t("Inbound Audit")} (${inbox.length})`}
                    </Btn>
                    <Btn
                        size="xs"
                        variant={tab === "outbox" ? "primary" : "ghost"}
                        onClick={() => setTab("outbox")}
                    >
                        {`${t("Delivery Outbox")} (${outbox.length})`}
                    </Btn>
                </div>
                <Btn
                    variant="ghost"
                    size="xs"
                    icon={<RefreshIcon size={12} />}
                    disabled={loading || outboxLoading}
                    onClick={() => {
                        void loadAudit();
                        onReloadOutbox();
                    }}
                >
                    {t("Refresh")}
                </Btn>
            </div>

            {tab === "inbox" ? (
                inbox.length === 0 ? (
                    <span className={shell.botsFlatMeta}>
                        {t("No inbound events recorded yet.")}
                    </span>
                ) : (
                    <div className={shell.botsFlatList}>
                        {inbox.map((row) => (
                            <div key={row.id} className={shell.botsFlatRow}>
                                <div className={shell.botsFlatMain}>
                                    <div className={shell.botsFlatTitleRow}>
                                        <Tag variant={statusVariant(row.status)}>{row.status}</Tag>
                                        <Tag variant="neutral">{row.chatType}</Tag>
                                        <span className={`${shell.botsFlatMeta} h-mono`}>
                                            {row.externalChatId}
                                        </span>
                                        {row.senderId && (
                                            <span className={`${shell.botsFlatMeta} h-mono`}>
                                                {`by ${row.senderId}`}
                                            </span>
                                        )}
                                    </div>
                                    <span className={shell.botsFlatMeta}>
                                        {row.rejectReason ||
                                            row.lastError ||
                                            row.createdAt.slice(0, 19)}
                                    </span>
                                </div>
                                {row.senderId &&
                                    onBlockUser &&
                                    !blockedUserIds?.includes(row.senderId) && (
                                        <div className={shell.botsFlatRight}>
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() => onBlockUser(row.senderId!)}
                                            >
                                                {t("Block User")}
                                            </Btn>
                                        </div>
                                    )}
                            </div>
                        ))}
                    </div>
                )
            ) : (
                <>
                    {outboxError && <div className={shell.botsTestFail}>{outboxError}</div>}
                    {outbox.length === 0 && !outboxError ? (
                        <span className={shell.botsFlatMeta}>
                            {t("No outbox deliveries recorded yet.")}
                        </span>
                    ) : (
                        <div className={shell.botsFlatList}>
                            {outbox.map((entry) => (
                                <div key={entry.id} className={shell.botsFlatRow}>
                                    <div className={shell.botsFlatMain}>
                                        <div className={shell.botsFlatTitleRow}>
                                            <Tag
                                                variant={statusVariant(
                                                    entry.status as BotOutboxStatus,
                                                )}
                                            >
                                                {entry.status}
                                            </Tag>
                                            <span className={`${shell.botsFlatMeta} h-mono`}>
                                                {`${entry.operationId} #${entry.chunkIndex}`}
                                            </span>
                                        </div>
                                        <span className={shell.botsFlatMeta}>
                                            {`attempts ${entry.attempts}`}
                                            {entry.errorMessage
                                                ? ` · ${entry.errorMessage}`
                                                : entry.platformMessageId
                                                  ? ` · msg ${entry.platformMessageId}`
                                                  : ""}
                                        </span>
                                    </div>
                                    <div className={shell.botsFlatRight}>
                                        {(entry.status === "failed" ||
                                            entry.status === "retryable") && (
                                            <Btn
                                                variant="secondary"
                                                size="xs"
                                                disabled={redeliveringId === entry.id}
                                                onClick={() => onRedeliver(entry.id)}
                                            >
                                                {t("Redeliver")}
                                            </Btn>
                                        )}
                                        {entry.status === "uncertain" && (
                                            <ConfirmButton
                                                variant="warning"
                                                size="xs"
                                                label={t("Redeliver")}
                                                confirmLabel={t("Confirm (may duplicate)")}
                                                onConfirm={() => onRedeliver(entry.id)}
                                            />
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}

export function MatrixE2eePanel({
    botId,
    channelRevision,
}: {
    readonly botId: string;
    readonly channelRevision?: number;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();
    const [status, setStatus] = useState<MatrixE2eeStatus | null>(null);
    const [loading, setLoading] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            setStatus(await client.channels.getE2eeStatus({ botId }));
        } finally {
            setLoading(false);
        }
    }, [botId, client]);

    useEffect(() => {
        void load();
    }, [load, channelRevision]);

    const resolve = (transactionId: string, accept: boolean) => {
        void run(
            async () => {
                await client.channels.resolveVerification({ botId, transactionId, accept });
                await load();
            },
            t(accept ? "Verification confirmed" : "Verification cancelled"),
        );
    };

    if (!status) return null;

    return (
        <div className={shell.botsDetailSection} data-testid="matrix-e2ee-panel">
            <div className={shell.botsInlineRow}>
                <span className={shell.botsSectionLabel}>
                    {t("Matrix E2EE & Device Verification")}
                </span>
                <Btn
                    variant="ghost"
                    size="xs"
                    icon={<RefreshIcon size={12} />}
                    disabled={loading}
                    onClick={() => void load()}
                >
                    {t("Refresh")}
                </Btn>
            </div>
            <div className={shell.botsBindingCard}>
                <div className={shell.botsInlineRow} style={{ flexWrap: "wrap", gap: 8 }}>
                    <Tag variant={status.ready ? "emerald" : status.enabled ? "amber" : "neutral"}>
                        {t(
                            status.ready
                                ? "E2EE Ready"
                                : status.enabled
                                  ? "Initializing"
                                  : "Disabled",
                        )}
                    </Tag>
                    {status.deviceId && <Tag mono>{`Device: ${status.deviceId}`}</Tag>}
                    <Tag variant="blue">
                        {t("{n} encrypted rooms", { n: status.encryptedRoomCount })}
                    </Tag>
                </div>
                {status.pendingVerifications.length === 0 ? (
                    <span className={shell.botsFlatMeta}>
                        {t(
                            "No pending SAS emoji verifications. Start verification in Element to display the 7 emojis here for confirmation.",
                        )}
                    </span>
                ) : (
                    <div className={shell.botsFlatList}>
                        {status.pendingVerifications.map((v) => (
                            <div key={v.transactionId} className={shell.botsFlatRow}>
                                <div className={shell.botsFlatMain}>
                                    <div className={shell.botsFlatTitleRow}>
                                        <Tag variant="amber">{t("Pending SAS Verification")}</Tag>
                                        <span className={shell.botsFlatTitle}>{v.otherUserId}</span>
                                    </div>
                                    <span className={shell.botsFlatMeta}>
                                        {v.emojis
                                            .map((e) => `${e.symbol} ${e.description}`)
                                            .join(" · ")}
                                    </span>
                                </div>
                                <div className={shell.botsFlatRight}>
                                    <Btn
                                        variant="primary"
                                        size="xs"
                                        onClick={() => resolve(v.transactionId, true)}
                                    >
                                        {t("They Match")}
                                    </Btn>
                                    <Btn
                                        variant="ghost"
                                        size="xs"
                                        onClick={() => resolve(v.transactionId, false)}
                                    >
                                        {t("Cancel")}
                                    </Btn>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
