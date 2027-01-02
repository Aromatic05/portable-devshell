import type {
    BotProfile,
    BotRecord,
    ChannelBinding,
    ChannelChatType,
    ChannelReplyMode,
} from "@portable-devshell/harness-contracts";
import { useMemo, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { MessageSquareIcon, PlusIcon, RefreshIcon } from "../ui/Icons.js";
import { Btn, SearchBox, SelectMenu, type SelectMenuOption } from "../ui/Primitives.js";
import { BindingCreatorForm } from "./BindingCreatorForm.js";
import { BindingControls, ChatIdentityRow } from "./BindingPolicyEditor.js";
import {
    BINDING_PRESETS,
    cfgList,
    sanitizeBindingPolicy,
    type BindingPatch,
    type BindingPresetId,
} from "./botConfigUtils.js";
import { useDiscoveredChats } from "./useChannelState.js";

type FilterKind = "all" | "connected" | "unconnected" | "blocked";

interface UnifiedChatItem {
    readonly key: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly title: string;
    readonly memberCount?: number;
    readonly encrypted?: boolean;
    readonly binding?: ChannelBinding;
    readonly blocked: boolean;
}

export function ChannelChatsPanel({
    bot,
    bindings,
    blockedChatIds,
    profiles,
    sessionChoices,
    sessionTitles,
    replyModeOptions,
    onToggleBlockedChat,
    onUpdateBinding,
    onDeleteBinding,
    onOpenSession,
    onOpenChat,
    onReload,
}: {
    readonly bot: BotRecord;
    readonly bindings: readonly ChannelBinding[];
    readonly blockedChatIds: readonly string[];
    readonly profiles: readonly BotProfile[];
    readonly sessionChoices: readonly SelectMenuOption<string>[];
    readonly sessionTitles: Readonly<Record<string, string>>;
    readonly replyModeOptions: readonly SelectMenuOption<ChannelReplyMode>[];
    readonly onToggleBlockedChat: (chatId: string, block: boolean) => void;
    readonly onUpdateBinding: (bindingId: string, patch: BindingPatch) => void;
    readonly onDeleteBinding: (bindingId: string) => void;
    readonly onOpenSession: (sessionId: string) => void;
    readonly onOpenChat: (sessionId: string) => void;
    readonly onReload: () => Promise<void>;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<FilterKind>("all");
    const [connectingKey, setConnectingKey] = useState<string | null>(null);
    const [connectMode, setConnectMode] = useState<"new_session" | "existing_session">(
        "new_session",
    );
    const [targetSessionId, setTargetSessionId] = useState<string>(sessionChoices[0]?.value ?? "");
    const [presetId, setPresetId] = useState<BindingPresetId>("group_chat");
    const [profileId, setProfileId] = useState<string>("");
    const [manualOpen, setManualOpen] = useState(false);

    const canDiscover = bot.platform === "onebot" || bot.platform === "matrix";
    const { discovered, loading, reload: loadDiscovered } = useDiscoveredChats(bot.id, canDiscover);

    const blockedSet = useMemo(() => new Set(blockedChatIds), [blockedChatIds]);

    const unified = useMemo<readonly UnifiedChatItem[]>(() => {
        const map = new Map<string, UnifiedChatItem>();
        const makeKey = (ct: ChannelChatType, extId: string, topicId = "") =>
            `${ct === "dm" ? "dm" : "group"}:${extId}:${topicId}`;
        for (const b of bindings) {
            const ct = b.chatType ?? "unknown";
            const key = makeKey(ct, b.externalChatId, b.topicId ?? "");
            map.set(key, {
                key,
                chatType: ct,
                externalChatId: b.externalChatId,
                title: b.label || b.externalChatId,
                binding: b,
                blocked: blockedSet.has(b.externalChatId),
            });
        }
        for (const c of discovered) {
            const key = makeKey(c.chatType, c.externalChatId, "");
            const prev = map.get(key);
            map.set(
                key,
                prev
                    ? {
                          ...prev,
                          title: c.title || prev.title,
                          memberCount: c.memberCount,
                          encrypted: c.encrypted,
                      }
                    : {
                          key,
                          chatType: c.chatType,
                          externalChatId: c.externalChatId,
                          title: c.title || c.externalChatId,
                          memberCount: c.memberCount,
                          encrypted: c.encrypted,
                          blocked: blockedSet.has(c.externalChatId),
                      },
            );
        }
        for (const cid of blockedChatIds) {
            const defaultType: ChannelChatType = bot.platform === "matrix" ? "room" : "group";
            const key = makeKey(defaultType, cid, "");
            if (!map.has(key)) {
                map.set(key, {
                    key,
                    chatType: defaultType,
                    externalChatId: cid,
                    title: cid,
                    blocked: true,
                });
            }
        }
        return Array.from(map.values()).sort((a, b) => {
            const rank = (x: UnifiedChatItem) => (x.binding ? 0 : x.blocked ? 2 : 1);
            return rank(a) - rank(b) || a.title.localeCompare(b.title);
        });
    }, [bindings, discovered, blockedChatIds, blockedSet, bot.platform]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        return unified.filter((item) => {
            if (filter === "connected" && !item.binding) return false;
            if (filter === "unconnected" && (item.binding || item.blocked)) return false;
            if (filter === "blocked" && !item.blocked) return false;
            if (!q) return true;
            return `${item.title} ${item.externalChatId} ${item.binding ? (sessionTitles[item.binding.sessionId] ?? "") : ""}`
                .toLowerCase()
                .includes(q);
        });
    }, [unified, filter, query, sessionTitles]);

    const startConnect = (item: UnifiedChatItem) => {
        setConnectingKey(item.key);
        setConnectMode("new_session");
        setTargetSessionId(sessionChoices[0]?.value ?? "");
        setPresetId(item.chatType === "dm" ? "dm_owner" : "group_chat");
        setProfileId("");
    };

    const confirmConnect = (item: UnifiedChatItem) => {
        const preset = BINDING_PRESETS.find((p) => p.id === presetId) ?? BINDING_PRESETS[0]!;
        void run(async () => {
            let sid = targetSessionId;
            let createdSessionId: string | null = null;
            if (connectMode === "new_session" || !sid) {
                const scratch = await client.projects.openScratch();
                const created = await client.sessions.create({
                    projectId: scratch.id,
                    title: item.title || `${bot.name} (${item.externalChatId})`,
                    approvalProfile: preset.bindingPolicy.approvalProfile ?? "ask",
                });
                sid = created.session.id;
                createdSessionId = sid;
                const prof = profileId ? profiles.find((p) => p.id === profileId) : undefined;
                await client.channels.setPersona({
                    sessionId: sid,
                    name: item.title || bot.name,
                    ...(prof?.systemPrompt ? { systemPrompt: prof.systemPrompt } : {}),
                    policy: preset.sessionPolicy,
                });
            }
            try {
                // Validate & create binding FIRST so channel allowlist is never mutated on a rejected bind.
                await client.channels.createBinding({
                    botId: bot.id,
                    sessionId: sid,
                    chatType: item.chatType,
                    externalChatId: item.externalChatId,
                    label: item.title,
                    replyMode: preset.replyMode,
                    inboundEnabled: preset.inboundEnabled,
                    outboundEnabled: preset.outboundEnabled,
                    ...(profileId ? { profileId } : {}),
                    policy: sanitizeBindingPolicy(preset.bindingPolicy, bot.platform),
                });
            } catch (err) {
                if (createdSessionId) {
                    await client.sessions.delete({ sessionId: createdSessionId }).catch(() => {});
                }
                throw err;
            }
            if (item.chatType !== "dm") {
                const curAllowed = cfgList(bot.config, "allowedChatIds");
                const curBlocked = cfgList(bot.config, "blockedChatIds");
                if (
                    !curAllowed.includes(item.externalChatId) ||
                    curBlocked.includes(item.externalChatId) ||
                    bot.config.groupPolicy === "disabled"
                ) {
                    await client.channels.updateBot({
                        botId: bot.id,
                        config: {
                            ...bot.config,
                            ...(bot.config.groupPolicy === "disabled"
                                ? { groupPolicy: "allowlist" }
                                : {}),
                            allowedChatIds: Array.from(
                                new Set([...curAllowed, item.externalChatId]),
                            ),
                            blockedChatIds: curBlocked.filter((id) => id !== item.externalChatId),
                        },
                    });
                }
            } else if (bot.platform === "onebot") {
                const existingPrincipals = await client.channels
                    .listPrincipals({ botId: bot.id })
                    .catch(() => []);
                if (!existingPrincipals.some((p) => p.platformUserId === item.externalChatId)) {
                    await client.channels.upsertPrincipal({
                        botId: bot.id,
                        platformUserId: item.externalChatId,
                        displayName: item.title,
                        role: "member",
                        enabled: true,
                    });
                }
            }
            setConnectingKey(null);
            await onReload();
        }, t("Connected chat to bot session"));
    };

    const counts = useMemo(
        () => ({
            all: unified.length,
            connected: unified.filter((x) => Boolean(x.binding)).length,
            unconnected: unified.filter((x) => !x.binding && !x.blocked).length,
            blocked: unified.filter((x) => x.blocked).length,
        }),
        [unified],
    );

    return (
        <div className={shell.botsDetailSection} data-testid="channel-chats-panel">
            <div className={shell.botsBindingTop}>
                <div className={shell.botsFilterBar}>
                    {(
                        [
                            ["all", t("All"), counts.all],
                            ["connected", t("Connected Chats"), counts.connected],
                            ["unconnected", t("Available Chats"), counts.unconnected],
                            ["blocked", t("Blacklisted"), counts.blocked],
                        ] as const
                    ).map(([id, lbl, cnt]) => (
                        <Btn
                            key={id}
                            size="xs"
                            variant={filter === id ? "primary" : "ghost"}
                            onClick={() => setFilter(id)}
                        >
                            {`${lbl} (${cnt})`}
                        </Btn>
                    ))}
                </div>
                <div className={shell.botsInlineRow}>
                    {canDiscover && (
                        <Btn
                            size="xs"
                            variant="ghost"
                            icon={<RefreshIcon size={12} />}
                            disabled={loading}
                            onClick={() => void loadDiscovered()}
                        >
                            {t(loading ? "Loading..." : "Refresh List")}
                        </Btn>
                    )}
                    <Btn
                        size="xs"
                        variant="secondary"
                        icon={<PlusIcon size={12} />}
                        onClick={() => setManualOpen((v) => !v)}
                    >
                        {t("Manual Binding")}
                    </Btn>
                </div>
            </div>

            <SearchBox
                value={query}
                onChange={setQuery}
                placeholder={t("Search QQ groups, friends, Matrix rooms, or session name...")}
            />

            {manualOpen && (
                <BindingCreatorForm
                    fixedBotId={bot.id}
                    bots={[bot]}
                    sessionChoices={sessionChoices}
                    profiles={profiles}
                    onCreated={async () => {
                        setManualOpen(false);
                        await onReload();
                    }}
                />
            )}

            {filtered.length === 0 ? (
                <span className={shell.botsFlatMeta}>
                    {t("No chats match this filter. Click Manual Binding to bind any chat ID.")}
                </span>
            ) : (
                <div className={shell.botsFlatList}>
                    {filtered.map((item) => {
                        const b = item.binding;
                        const isConnecting = connectingKey === item.key;
                        return (
                            <div key={item.key} className={shell.botsBindingCard}>
                                <div className={shell.botsBindingTop}>
                                    <ChatIdentityRow
                                        chatType={item.chatType}
                                        title={item.title}
                                        memberCount={item.memberCount}
                                        encrypted={item.encrypted}
                                        blocked={item.blocked}
                                        externalChatId={item.externalChatId}
                                        binding={b}
                                    />
                                    <div className={shell.botsInlineRow}>
                                        {b ? (
                                            <>
                                                <Btn
                                                    size="xs"
                                                    variant="secondary"
                                                    icon={<MessageSquareIcon size={12} />}
                                                    onClick={() => onOpenChat(b.sessionId)}
                                                >
                                                    {sessionTitles[b.sessionId] ?? b.sessionId}
                                                </Btn>
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    onClick={() => onOpenSession(b.sessionId)}
                                                >
                                                    {t("Settings")}
                                                </Btn>
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    onClick={() => onDeleteBinding(b.id)}
                                                >
                                                    {t("Unbind")}
                                                </Btn>
                                            </>
                                        ) : (
                                            !item.blocked && (
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    onClick={() =>
                                                        isConnecting
                                                            ? setConnectingKey(null)
                                                            : startConnect(item)
                                                    }
                                                >
                                                    {t(isConnecting ? "Cancel" : "Connect")}
                                                </Btn>
                                            )
                                        )}
                                        {item.chatType !== "dm" && (
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() =>
                                                    onToggleBlockedChat(
                                                        item.externalChatId,
                                                        !item.blocked,
                                                    )
                                                }
                                            >
                                                {t(item.blocked ? "Unblock" : "Block Group")}
                                            </Btn>
                                        )}
                                    </div>
                                </div>

                                {isConnecting && !b && (
                                    <div className={shell.botsDetailSection}>
                                        <div className={shell.botsBindRow}>
                                            <div className={shell.botsBindSelect}>
                                                <SelectMenu
                                                    value={connectMode}
                                                    options={[
                                                        {
                                                            value: "new_session",
                                                            label: t(
                                                                "Create dedicated Bot Session (Recommended)",
                                                            ),
                                                        },
                                                        ...(sessionChoices.length > 0
                                                            ? [
                                                                  {
                                                                      value: "existing_session" as const,
                                                                      label: t(
                                                                          "Attach to existing Bot Session",
                                                                      ),
                                                                  },
                                                              ]
                                                            : []),
                                                    ]}
                                                    onChange={(v) =>
                                                        setConnectMode(
                                                            v as "new_session" | "existing_session",
                                                        )
                                                    }
                                                />
                                            </div>
                                            {connectMode === "existing_session" && (
                                                <div className={shell.botsBindSelect}>
                                                    <SelectMenu
                                                        value={targetSessionId}
                                                        options={[...sessionChoices]}
                                                        onChange={setTargetSessionId}
                                                    />
                                                </div>
                                            )}
                                            <div className={shell.botsBindSelect}>
                                                <SelectMenu
                                                    value={presetId}
                                                    options={BINDING_PRESETS.filter((p) =>
                                                        item.chatType === "dm"
                                                            ? p.id === "dm_owner" ||
                                                              p.id === "group_chat"
                                                            : p.id !== "dm_owner",
                                                    ).map((p) => ({
                                                        value: p.id,
                                                        label: t(p.label),
                                                    }))}
                                                    onChange={(v) =>
                                                        setPresetId(v as BindingPresetId)
                                                    }
                                                />
                                            </div>
                                            {profiles.length > 0 && (
                                                <div className={shell.botsBindSelect}>
                                                    <SelectMenu
                                                        value={profileId}
                                                        options={[
                                                            {
                                                                value: "",
                                                                label: t("No persona template"),
                                                            },
                                                            ...profiles.map((p) => ({
                                                                value: p.id,
                                                                label: p.name,
                                                            })),
                                                        ]}
                                                        onChange={setProfileId}
                                                    />
                                                </div>
                                            )}
                                            <Btn
                                                size="xs"
                                                variant="primary"
                                                onClick={() => confirmConnect(item)}
                                            >
                                                {t("Confirm Connect")}
                                            </Btn>
                                        </div>
                                    </div>
                                )}

                                {b && (
                                    <BindingControls
                                        binding={b}
                                        platform={bot.platform}
                                        profiles={profiles}
                                        replyModeOptions={replyModeOptions}
                                        sessionChoices={sessionChoices}
                                        onUpdate={(patch) => onUpdateBinding(b.id, patch)}
                                    />
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
