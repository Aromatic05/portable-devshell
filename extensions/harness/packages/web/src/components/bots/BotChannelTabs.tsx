import type {
    BotEndpointInfo,
    BotOutboxRecord,
    BotPairingChallenge,
    BotPlatform,
    BotPrincipalRecord,
    BotPrincipalRole,
    BotProfile,
    BotRecord,
    BotTestResult,
    ChannelBinding,
    ChannelReplyMode,
    JsonValue,
} from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import {
    CopyButton,
    Field,
    Input,
    SelectMenu,
    Switch,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import {
    buildDirectOneBotWsUrl,
    buildDirectWebhookUrl,
    cfgList,
    cfgStr,
    countChannelOwners,
    platformLabel,
    type BotConfigIntent,
    type ChannelDraft,
    type ChannelSubTab,
    type PersonStatus,
} from "./botConfigUtils.js";
import { ChannelAuditAndQuotaPanel, MatrixE2eePanel } from "./BotOpsPanels.js";
import type { SettingsSearchEntry } from "./BotsSettingsChrome.js";
import { ChannelChatsPanel } from "./ChannelChatsPanel.js";
import { ChannelPeoplePanel } from "./ChannelPeoplePanel.js";
import { useBindingActions } from "./useChannelState.js";

export const CHANNEL_SEARCH_INDEX: readonly SettingsSearchEntry<ChannelSubTab>[] = [
    {
        tab: "connection",
        title: "Credentials & Endpoint",
        keywords: "token secret url ws homeserver device 凭证 令牌 连接 地址 测试",
    },
    {
        tab: "connection",
        title: "Matrix E2EE & Device Verification",
        keywords: "matrix e2ee sas emoji verify 加密 验证 表情 绿盾",
    },
    {
        tab: "chats",
        title: "Groups & Friends Discovery",
        keywords: "group friend room discover connect bind 群聊 好友 房间 接入 绑定 合并转发",
    },
    {
        tab: "chats",
        title: "Group Blacklist",
        keywords: "block group mute blacklist 拉黑 屏蔽 群黑名单",
    },
    {
        tab: "access",
        title: "DM & Group Access Policy",
        keywords: "dm group policy allowlist blocklist pairing 准入 白名单 黑名单 配对",
    },
    {
        tab: "access",
        title: "New Chat Auto-Routing",
        keywords: "routing auto session manual shared 路由 新会话 自动建会话",
    },
    {
        tab: "access",
        title: "Authorized Users & Blacklist",
        keywords: "owner trusted member block user principal 主人 成员 人员 黑名单 拉黑 授权",
    },
    {
        tab: "limits",
        title: "Daily Quotas, Tokens & Rate Limits",
        keywords: "quota token limit rate burst debounce 配额 限流 防抖 令牌 用量",
    },
    { tab: "limits", title: "Voice STT Endpoint", keywords: "stt voice audio whisper 语音 转写" },
    {
        tab: "logs",
        title: "Today's Quota & Inbound Audit",
        keywords: "audit inbox log block 审计 入站 日志 今日用量",
    },
    {
        tab: "logs",
        title: "Delivery Outbox",
        keywords: "outbox retry failed redeliver 出站 队列 重试",
    },
];

type StringDraftKey = {
    [K in keyof ChannelDraft]: ChannelDraft[K] extends string ? K : never;
}[keyof ChannelDraft];

const LIMIT_FIELDS: readonly [
    StringDraftKey,
    string,
    string,
    number,
    number | undefined,
    string,
    boolean,
][] = [
    [
        "maxTurnsPerDay",
        "Daily Turn Quota (Bot)",
        "Optional max inbound turns per UTC day across this channel.",
        1,
        undefined,
        "Unlimited",
        true,
    ],
    [
        "maxTurnsPerSenderPerDay",
        "Daily Turn Quota (Per User)",
        "Optional max inbound turns per sender per UTC day.",
        1,
        undefined,
        "Unlimited",
        true,
    ],
    [
        "maxTokensPerDay",
        "Daily Token Quota (Bot)",
        "Optional max total tokens per UTC day across this channel.",
        1000,
        1000,
        "Unlimited",
        true,
    ],
    [
        "maxTokensPerSenderPerDay",
        "Daily Token Quota (Per User)",
        "Optional max total tokens per sender per UTC day.",
        1000,
        1000,
        "Unlimited",
        true,
    ],
    [
        "rateLimitMaxEvents",
        "Burst Rate Limit (Events)",
        "Max messages per user in the sliding burst window (default 20).",
        1,
        undefined,
        "20",
        false,
    ],
    [
        "rateLimitWindowSec",
        "Burst Window (Seconds)",
        "Sliding rate-limit window duration in seconds (default 60).",
        1,
        undefined,
        "60",
        false,
    ],
    [
        "debounceMs",
        "Inbound Debounce (ms)",
        "Merge rapid consecutive messages from the same user (0 disables debounce).",
        0,
        undefined,
        "1200",
        false,
    ],
];

export function BotChannelTabs({
    tab,
    draft,
    patchDraft,
    syncAllowPairing,
    editingChannel,
    bots,
    endpointInfo,
    channelRevision,
    testResult,
    channelBindings,
    channelPairings,
    principals,
    profiles,
    sessionChoices,
    sessionTitles,
    defaultSessionOptions,
    replyModeOptions,
    accessLoading,
    outbox,
    outboxLoading,
    outboxError,
    onReloadChannels,
    onReloadAccess,
    onReloadOutbox,
    onOpenSession,
    onOpenChat,
}: {
    readonly tab: ChannelSubTab;
    readonly draft: ChannelDraft;
    readonly patchDraft: (patch: Partial<ChannelDraft>) => void;
    readonly syncAllowPairing: (allow: boolean) => void;
    readonly editingChannel?: BotRecord;
    readonly bots: readonly BotRecord[];
    readonly endpointInfo: BotEndpointInfo | null;
    readonly channelRevision: number;
    readonly testResult: BotTestResult | null;
    readonly channelBindings: readonly ChannelBinding[];
    readonly channelPairings: readonly BotPairingChallenge[];
    readonly principals: readonly BotPrincipalRecord[];
    readonly profiles: readonly BotProfile[];
    readonly sessionChoices: readonly SelectMenuOption<string>[];
    readonly sessionTitles: Readonly<Record<string, string>>;
    readonly defaultSessionOptions: readonly SelectMenuOption<string>[];
    readonly replyModeOptions: readonly SelectMenuOption<ChannelReplyMode>[];
    readonly accessLoading: boolean;
    readonly outbox: readonly BotOutboxRecord[];
    readonly outboxLoading: boolean;
    readonly outboxError: string | null;
    readonly onReloadChannels: () => Promise<unknown>;
    readonly onReloadAccess: (botId: string) => Promise<void>;
    readonly onReloadOutbox: (botId: string) => Promise<void>;
    readonly onOpenSession: (intent: BotConfigIntent) => void;
    readonly onOpenChat: (sessionId: string) => void;
}) {
    const { client, notify } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();
    const { updateBinding, removeBinding } = useBindingActions(onReloadChannels);

    const [redeliveringId, setRedeliveringId] = useState<string | null>(null);
    const [pairingFeedback, setPairingFeedback] = useState<string | null>(null);
    const botsRef = useRef(bots);
    botsRef.current = bots;

    useEffect(() => {
        setPairingFeedback(null);
    }, [editingChannel?.id]);

    const latestBot = (bot: BotRecord) => botsRef.current.find((b) => b.id === bot.id) ?? bot;

    const patchBotConfig = (
        bot: BotRecord,
        mutator: (cfg: Record<string, JsonValue>) => void,
        toast?: string,
    ) => {
        void run(async () => {
            const latest = latestBot(bot);
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            mutator(nextCfg);
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([onReloadChannels(), onReloadAccess(latest.id)]);
        }, toast);
    };

    const toggleBlockedChat = (bot: BotRecord, chatId: string, block: boolean) =>
        patchBotConfig(
            bot,
            (cfg) => {
                const blocked = new Set(cfgList(cfg, "blockedChatIds"));
                const allowed = new Set(cfgList(cfg, "allowedChatIds"));
                if (block) {
                    blocked.add(chatId);
                    allowed.delete(chatId);
                } else {
                    blocked.delete(chatId);
                }
                cfg.blockedChatIds = Array.from(blocked);
                cfg.allowedChatIds = Array.from(allowed);
            },
            t(block ? "Group added to channel blacklist" : "Group removed from blacklist"),
        );

    const upsertPersonStatus = (bot: BotRecord, userId: string, status: PersonStatus) => {
        const latest = latestBot(bot);
        const owners = countChannelOwners(latest, principals);
        if (status !== "owner" && owners.has(userId) && owners.size <= 1) {
            notify(t("Cannot demote or block the sole Owner of this channel."), "error");
            return;
        }
        void run(async () => {
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            const ownerSet = new Set(cfgList(nextCfg, "ownerUserIds"));
            const allowed = new Set(cfgList(nextCfg, "allowedUserIds"));
            const blocked = new Set(cfgList(nextCfg, "blockedUserIds"));
            ownerSet.delete(userId);
            allowed.delete(userId);
            if (status === "blocked") {
                blocked.add(userId);
                const existingPr = principals.find((p) => p.platformUserId === userId);
                if (existingPr) {
                    await client.channels.upsertPrincipal({
                        botId: latest.id,
                        platformUserId: userId,
                        role: existingPr.role,
                        enabled: false,
                    });
                }
            } else {
                blocked.delete(userId);
                await client.channels.upsertPrincipal({
                    botId: latest.id,
                    platformUserId: userId,
                    role: status,
                    enabled: true,
                });
            }
            nextCfg.ownerUserIds = Array.from(ownerSet);
            nextCfg.allowedUserIds = Array.from(allowed);
            nextCfg.blockedUserIds = Array.from(blocked);
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([onReloadChannels(), onReloadAccess(latest.id)]);
        }, t("Updated user access"));
    };

    const removePerson = (
        bot: BotRecord,
        person: { readonly userId: string; readonly principalId?: string },
    ) => {
        const latest = latestBot(bot);
        const owners = countChannelOwners(latest, principals);
        if (owners.has(person.userId) && owners.size <= 1) {
            notify(t("Cannot remove the sole Owner of this channel."), "error");
            return;
        }
        void run(async () => {
            if (person.principalId)
                await client.channels.deletePrincipal({ principalId: person.principalId });
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            for (const key of ["ownerUserIds", "allowedUserIds", "blockedUserIds"] as const) {
                nextCfg[key] = cfgList(nextCfg, key).filter((id) => id !== person.userId);
            }
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([onReloadChannels(), onReloadAccess(latest.id)]);
        });
    };

    const approvePairingCode = (
        botId: string,
        code: string,
        role: BotPrincipalRole,
        sessionId?: string,
    ) => {
        const clean = code.trim();
        if (!clean) return;
        setPairingFeedback(null);
        void run(async () => {
            const res = await client.channels.approvePairing({
                code: clean,
                role,
                ...(sessionId ? { sessionId } : {}),
            });
            setPairingFeedback(
                res.ok
                    ? t("Approved {user} as {role}", {
                          user:
                              res.principal?.displayName || res.principal?.platformUserId || clean,
                          role: res.principal?.role ?? role,
                      })
                    : (res.error ?? t("Invalid or expired pairing code")),
            );
            await Promise.all([onReloadAccess(botId), onReloadChannels()]);
        });
    };

    const redeliverEntry = (botId: string, outboxId: string) => {
        if (redeliveringId === outboxId) return;
        setRedeliveringId(outboxId);
        void run(async () => {
            try {
                await client.channels.redeliverOutbox({ outboxId });
                await Promise.all([onReloadOutbox(botId), onReloadChannels()]);
            } finally {
                setRedeliveringId(null);
            }
        });
    };

    const banner = testResult && (
        <div className={testResult.ok ? shell.botsTestOk : shell.botsTestFail}>
            {testResult.detail}
        </div>
    );

    const textField = (
        key: StringDraftKey,
        label: string,
        placeholder: string,
        password = false,
    ) => (
        <Field label={label}>
            <Input
                type={password ? "password" : undefined}
                dir="ltr"
                value={draft[key]}
                placeholder={placeholder}
                onChange={(e) => patchDraft({ [key]: e.target.value })}
            />
        </Field>
    );

    if (tab === "connection") {
        const keepHint = t("Leave blank to keep current");
        const directWebhook =
            editingChannel?.platform === "webhook"
                ? buildDirectWebhookUrl(editingChannel.id, endpointInfo)
                : null;
        const directOneBot =
            editingChannel?.platform === "onebot" && draft.onebotMode === "reverse_ws"
                ? buildDirectOneBotWsUrl(editingChannel.id, endpointInfo)
                : null;

        return (
            <>
                {banner}
                <div className={shell.botsFormGrid}>
                    <Field label={t("Name")}>
                        <Input
                            value={draft.name}
                            placeholder={platformLabel(draft.platform)}
                            onChange={(e) => patchDraft({ name: e.target.value })}
                        />
                    </Field>
                    <Field label={t("Platform")}>
                        <SelectMenu
                            value={draft.platform}
                            disabled={Boolean(editingChannel)}
                            options={[
                                { value: "telegram", label: "Telegram" },
                                { value: "matrix", label: "Matrix (E2EE)" },
                                { value: "onebot", label: "OneBot v11 (QQ)" },
                                { value: "webhook", label: "HTTP Webhook" },
                            ]}
                            onChange={(v) => patchDraft({ platform: v as BotPlatform })}
                        />
                    </Field>
                    <Field label={t("Enable channel")}>
                        <Switch
                            checked={draft.enabled}
                            label={t("Enable channel")}
                            onChange={(v) => patchDraft({ enabled: v })}
                        />
                    </Field>

                    {draft.platform === "telegram" && (
                        <>
                            {textField(
                                "token",
                                t("Bot Token"),
                                editingChannel
                                    ? cfgStr(editingChannel.config, "botTokenRef") || keepHint
                                    : "123456:ABC...",
                                true,
                            )}
                            {textField(
                                "apiBaseUrl",
                                t("API Base URL (optional)"),
                                "https://api.telegram.org",
                            )}
                        </>
                    )}

                    {draft.platform === "matrix" && (
                        <>
                            {textField("homeserverUrl", "Homeserver URL", "https://matrix.org")}
                            {textField(
                                "accessToken",
                                "Access Token",
                                editingChannel ? keepHint : "syt_...",
                                true,
                            )}
                            {textField("userId", "Matrix User ID", "@bot:matrix.org")}
                            {textField("deviceId", "Device ID", t("Auto-detected"))}
                        </>
                    )}

                    {draft.platform === "onebot" && (
                        <>
                            <Field label={t("Connection Mode")}>
                                <SelectMenu
                                    value={draft.onebotMode}
                                    options={[
                                        {
                                            value: "forward_ws",
                                            label: t("Forward WebSocket (Client)"),
                                        },
                                        {
                                            value: "reverse_ws",
                                            label: t("Reverse WebSocket (Server)"),
                                        },
                                    ]}
                                    onChange={(v) =>
                                        patchDraft({ onebotMode: v as "reverse_ws" | "forward_ws" })
                                    }
                                />
                            </Field>
                            {draft.onebotMode === "forward_ws" && (
                                <>
                                    {textField("wsUrl", "OneBot WS URL", "ws://127.0.0.1:3001")}
                                    <Field label={t("Allow Local / Private WS")}>
                                        <Switch
                                            checked={draft.allowPrivateNetwork}
                                            label={t("Allow private network")}
                                            onChange={(v) => patchDraft({ allowPrivateNetwork: v })}
                                        />
                                    </Field>
                                </>
                            )}
                            {textField("accessToken", "Access Token", keepHint, true)}
                            {textField("selfId", "Self ID (QQ)", "123456789")}
                        </>
                    )}

                    {draft.platform === "webhook" && (
                        <>
                            {textField(
                                "outboundUrl",
                                t("Outbound Webhook URL"),
                                "https://example.com/hook",
                            )}
                            {textField("secret", t("Webhook Secret"), keepHint, true)}
                        </>
                    )}
                </div>

                {(directWebhook || directOneBot) && (
                    <div className={shell.botsInlineRow}>
                        <span className={shell.botsSectionLabel}>
                            {t(directWebhook ? "Inbound Webhook URL" : "Reverse WS Endpoint")}
                        </span>
                        <code className={shell.botsMonoUrl} dir="ltr">
                            {directWebhook ?? directOneBot}
                        </code>
                        <CopyButton text={(directWebhook ?? directOneBot)!} label={t("Copy URL")} />
                    </div>
                )}

                {editingChannel?.platform === "matrix" && (
                    <MatrixE2eePanel botId={editingChannel.id} channelRevision={channelRevision} />
                )}
            </>
        );
    }

    if (!editingChannel) return banner;

    if (tab === "chats") {
        return (
            <>
                {banner}
                <ChannelChatsPanel
                    key={editingChannel.id}
                    bot={editingChannel}
                    bindings={channelBindings}
                    blockedChatIds={cfgList(editingChannel.config, "blockedChatIds")}
                    profiles={profiles}
                    sessionChoices={sessionChoices}
                    sessionTitles={sessionTitles}
                    replyModeOptions={replyModeOptions}
                    onToggleBlockedChat={(cid, block) =>
                        toggleBlockedChat(editingChannel, cid, block)
                    }
                    onUpdateBinding={updateBinding}
                    onDeleteBinding={removeBinding}
                    onOpenSession={(sid) =>
                        onOpenSession({ kind: "session", id: sid, subTab: "overview" })
                    }
                    onOpenChat={onOpenChat}
                    onReload={async () => {
                        await onReloadChannels();
                    }}
                />
            </>
        );
    }

    if (tab === "access") {
        const hasConfiguredOwner =
            principals.some((p) => p.role === "owner" && p.enabled) ||
            cfgList(editingChannel.config, "ownerUserIds").length > 0;
        return (
            <>
                {banner}
                <ChannelPeoplePanel
                    key={editingChannel.id}
                    bot={editingChannel}
                    principals={principals}
                    pairings={channelPairings}
                    accessLoading={accessLoading}
                    pairingFeedback={pairingFeedback}
                    hasConfiguredOwner={hasConfiguredOwner}
                    dmPolicy={draft.dmPolicy}
                    groupPolicy={draft.groupPolicy}
                    newChatRouting={draft.newChatRouting}
                    defaultSessionId={draft.sessionId}
                    defaultSessionOptions={defaultSessionOptions}
                    ownerUserIds={cfgList(editingChannel.config, "ownerUserIds")}
                    allowedUserIds={cfgList(editingChannel.config, "allowedUserIds")}
                    blockedUserIds={cfgList(editingChannel.config, "blockedUserIds")}
                    onChangeGate={(patch) =>
                        patchDraft({
                            ...(patch.dmPolicy ? { dmPolicy: patch.dmPolicy } : {}),
                            ...(patch.groupPolicy ? { groupPolicy: patch.groupPolicy } : {}),
                            ...(patch.newChatRouting
                                ? { newChatRouting: patch.newChatRouting }
                                : {}),
                            ...(patch.defaultSessionId !== undefined
                                ? { sessionId: patch.defaultSessionId }
                                : {}),
                        })
                    }
                    onTogglePairing={(v) => {
                        syncAllowPairing(v);
                        patchBotConfig(editingChannel, (cfg) => {
                            cfg.allowPairing = v;
                        });
                    }}
                    onRefreshAccess={() => void onReloadAccess(editingChannel.id)}
                    onApprovePairing={(code, role, sid) =>
                        approvePairingCode(editingChannel.id, code, role, sid)
                    }
                    onRevokePairing={(code) =>
                        void run(async () => {
                            await client.channels.revokePairing({ code });
                            await onReloadAccess(editingChannel.id);
                        })
                    }
                    onUpsertPerson={(uid, status) =>
                        upsertPersonStatus(editingChannel, uid, status)
                    }
                    onRemovePerson={(person) => removePerson(editingChannel, person)}
                    onReloadAccess={() => onReloadAccess(editingChannel.id)}
                />
            </>
        );
    }

    if (tab === "limits") {
        return (
            <>
                {banner}
                <div className={shell.botsFormGrid}>
                    {LIMIT_FIELDS.map(([key, label, hint, min, step, placeholder, translatePh]) => (
                        <Field key={key} label={t(label)} hint={t(hint)}>
                            <Input
                                type="number"
                                min={min}
                                step={step}
                                dir="ltr"
                                value={draft[key]}
                                placeholder={translatePh ? t(placeholder) : placeholder}
                                onChange={(e) => patchDraft({ [key]: e.target.value })}
                            />
                        </Field>
                    ))}
                    <Field
                        label={t("Voice STT Endpoint (optional)")}
                        hint={t(
                            "OpenAI-compatible /v1/audio/transcriptions URL to auto-transcribe voice messages.",
                        )}
                    >
                        <Input
                            dir="ltr"
                            value={draft.sttUrl}
                            placeholder="https://api.openai.com/v1/audio/transcriptions"
                            onChange={(e) => patchDraft({ sttUrl: e.target.value })}
                        />
                    </Field>
                    <Field label={t("STT Model / API Key")}>
                        <div className={shell.botsInlineRow}>
                            <Input
                                dir="ltr"
                                value={draft.sttModel}
                                placeholder="whisper-1"
                                onChange={(e) => patchDraft({ sttModel: e.target.value })}
                            />
                            <Input
                                dir="ltr"
                                type="password"
                                value={draft.sttApiKey}
                                placeholder={t("API Key (optional)")}
                                onChange={(e) => patchDraft({ sttApiKey: e.target.value })}
                            />
                        </div>
                    </Field>
                </div>
            </>
        );
    }

    return (
        <>
            {banner}
            <ChannelAuditAndQuotaPanel
                botId={editingChannel.id}
                channelRevision={channelRevision}
                outbox={outbox}
                outboxLoading={outboxLoading}
                outboxError={outboxError}
                redeliveringId={redeliveringId}
                blockedUserIds={[
                    ...cfgList(editingChannel.config, "blockedUserIds"),
                    ...Array.from(countChannelOwners(editingChannel, principals)),
                ]}
                onBlockUser={(uid) => upsertPersonStatus(editingChannel, uid, "blocked")}
                onReloadOutbox={() => void onReloadOutbox(editingChannel.id)}
                onRedeliver={(id) => redeliverEntry(editingChannel.id, id)}
            />
        </>
    );
}
