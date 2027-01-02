import type {
    BindingPolicy,
    BotProfile,
    BotRecord,
    ChannelChatType,
    ChannelReplyMode,
    DiscoveredChat,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import { useHarness, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { RefreshIcon } from "../ui/Icons.js";
import { Btn, Input, SelectMenu, Tag, type SelectMenuOption } from "../ui/Primitives.js";

type BindingPresetId = "group_chat" | "group_readonly" | "group_notify" | "dm_owner";

const PRESETS: readonly {
    readonly id: BindingPresetId;
    readonly label: string;
    readonly chatType: ChannelChatType;
    readonly replyMode: ChannelReplyMode;
    readonly inboundEnabled: boolean;
    readonly outboundEnabled: boolean;
    readonly policy: BindingPolicy;
}[] = [
    {
        id: "group_chat",
        label: "Group Chat (0 tools, @mention)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        policy: {
            toolProfile: "none",
            approvalProfile: "ask",
            requireMention: true,
            longMessageMode: "auto",
            enableGroupContext: true,
        },
    },
    {
        id: "group_readonly",
        label: "Dev Q&A Group (read-only)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        policy: {
            toolProfile: "readonly",
            approvalProfile: "ask",
            requireMention: true,
            longMessageMode: "forward",
            enableGroupContext: true,
        },
    },
    {
        id: "group_notify",
        label: "Alert Group (outbound only)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: false,
        outboundEnabled: true,
        policy: {
            toolProfile: "none",
            requireMention: true,
        },
    },
    {
        id: "dm_owner",
        label: "Owner Private DM (workspace)",
        chatType: "dm",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        policy: {
            toolProfile: "workspace",
            approvalProfile: "workspace-auto",
            longMessageMode: "auto",
        },
    },
];

export function BindingCreatorForm({
    fixedBotId,
    fixedSessionId,
    bots,
    sessionChoices,
    profiles,
    onCreated,
}: {
    readonly fixedBotId?: string;
    readonly fixedSessionId?: string;
    readonly bots: readonly BotRecord[];
    readonly sessionChoices: readonly SelectMenuOption<string>[];
    readonly profiles: readonly BotProfile[];
    readonly onCreated: () => Promise<void> | void;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    const [botId, setBotId] = useState(fixedBotId || bots[0]?.id || "");
    const [sessionId, setSessionId] = useState(fixedSessionId || sessionChoices[0]?.value || "");
    const [chatType, setChatType] = useState<ChannelChatType>("dm");
    const [chatId, setChatId] = useState("");
    const [label, setLabel] = useState("");
    const [replyMode, setReplyMode] = useState<ChannelReplyMode>("explicit_only");
    const [presetId, setPresetId] = useState<BindingPresetId>("dm_owner");
    const [profileId, setProfileId] = useState("");
    const [discovered, setDiscovered] = useState<readonly DiscoveredChat[]>([]);
    const [discovering, setDiscovering] = useState(false);
    const [filter, setFilter] = useState("");

    const activeBotId = fixedBotId || botId;
    const activeBot = bots.find((b) => b.id === activeBotId);
    const canDiscover = activeBot?.platform === "onebot" || activeBot?.platform === "matrix";

    const loadDiscovered = async (targetBotId: string) => {
        if (!targetBotId) return;
        setDiscovering(true);
        try {
            const list = await client.channels.discoverChats({ botId: targetBotId });
            setDiscovered(list);
        } catch {
            setDiscovered([]);
        } finally {
            setDiscovering(false);
        }
    };

    useEffect(() => {
        if (canDiscover && activeBotId) {
            void loadDiscovered(activeBotId);
        } else {
            setDiscovered([]);
        }
    }, [activeBotId, canDiscover]);

    const filteredChats = useMemo(() => {
        const q = filter.trim().toLowerCase();
        if (!q) return discovered.slice(0, 40);
        return discovered
            .filter(
                (c) =>
                    c.title.toLowerCase().includes(q) || c.externalChatId.toLowerCase().includes(q),
            )
            .slice(0, 40);
    }, [discovered, filter]);

    const applyPreset = (id: BindingPresetId) => {
        setPresetId(id);
        const p = PRESETS.find((x) => x.id === id);
        if (!p) return;
        setChatType(
            p.chatType === "group" && activeBot?.platform === "matrix" ? "room" : p.chatType,
        );
        setReplyMode(p.replyMode);
    };

    const pickChat = (c: DiscoveredChat) => {
        setChatId(c.externalChatId);
        setLabel(c.title);
        setChatType(c.chatType);
        setPresetId(c.chatType === "dm" ? "dm_owner" : "group_chat");
    };

    const handleSave = () => {
        const targetBot = fixedBotId || botId;
        const targetSession = fixedSessionId || sessionId;
        if (!targetBot || !targetSession || !chatId.trim()) return;
        const preset = PRESETS.find((p) => p.id === presetId);
        const rawPolicy: BindingPolicy = preset?.policy ?? {
            toolProfile: chatType === "dm" ? "workspace" : "none",
            requireMention: chatType !== "dm",
        };
        const effectivePolicy: BindingPolicy =
            activeBot?.platform !== "onebot" && rawPolicy.longMessageMode === "forward"
                ? { ...rawPolicy, longMessageMode: "auto" }
                : rawPolicy;
        void run(async () => {
            await client.channels.createBinding({
                botId: targetBot,
                sessionId: targetSession,
                chatType,
                externalChatId: chatId.trim(),
                ...(label.trim() ? { label: label.trim() } : {}),
                replyMode,
                inboundEnabled: preset?.inboundEnabled ?? true,
                outboundEnabled: preset?.outboundEnabled ?? true,
                policy: effectivePolicy,
                ...(profileId ? { profileId } : {}),
                enabled: true,
            });
            setChatId("");
            setLabel("");
            await onCreated();
        }, t("Binding created"));
    };

    return (
        <div className={shell.botsBindingCard} data-testid="binding-creator-form">
            <div className={shell.botsBindRow}>
                {!fixedBotId && (
                    <div className={shell.botsBindSelect}>
                        <SelectMenu
                            value={botId}
                            options={bots.map((b) => ({
                                value: b.id,
                                label: `${b.name} (${b.platform})`,
                            }))}
                            onChange={(v) => setBotId(v)}
                        />
                    </div>
                )}
                {!fixedSessionId && (
                    <div className={shell.botsBindSelect}>
                        <SelectMenu
                            value={sessionId}
                            options={[...sessionChoices]}
                            onChange={(v) => setSessionId(v)}
                        />
                    </div>
                )}
                <div className={shell.botsBindSelect}>
                    <SelectMenu
                        value={presetId}
                        options={PRESETS.map((p) => ({ value: p.id, label: t(p.label) }))}
                        onChange={(v) => applyPreset(v as BindingPresetId)}
                    />
                </div>
            </div>

            {canDiscover && (
                <div className={shell.botsDetailSection}>
                    <div className={shell.botsInlineRow}>
                        <Input
                            value={filter}
                            placeholder={t("Search QQ groups, friends, or Matrix rooms...")}
                            onChange={(e) => setFilter(e.target.value)}
                        />
                        <Btn
                            variant="ghost"
                            size="xs"
                            icon={<RefreshIcon size={12} />}
                            disabled={discovering}
                            onClick={() => void loadDiscovered(activeBotId)}
                        >
                            {t(discovering ? "Loading..." : "Refresh List")}
                        </Btn>
                    </div>
                    {filteredChats.length > 0 && (
                        <div
                            className={shell.botsFlatList}
                            style={{ maxHeight: 168, overflowY: "auto" }}
                        >
                            {filteredChats.map((c) => (
                                <button
                                    key={`${c.chatType}:${c.externalChatId}`}
                                    type="button"
                                    className={shell.botsFlatRow}
                                    style={{ textAlign: "left", cursor: "pointer" }}
                                    onClick={() => pickChat(c)}
                                >
                                    <div className={shell.botsFlatMain}>
                                        <div className={shell.botsFlatTitleRow}>
                                            <Tag variant={c.chatType === "dm" ? "blue" : "amber"}>
                                                {t(
                                                    c.chatType === "dm"
                                                        ? "Private Chat"
                                                        : c.chatType === "room"
                                                          ? "Room"
                                                          : "Group",
                                                )}
                                            </Tag>
                                            <span className={shell.botsFlatTitle}>{c.title}</span>
                                            {c.memberCount !== undefined && (
                                                <span className={shell.botsFlatMeta}>
                                                    {`${c.memberCount}人`}
                                                </span>
                                            )}
                                            {c.encrypted && <Tag variant="emerald">E2EE</Tag>}
                                        </div>
                                        <span className={`${shell.botsFlatMeta} h-mono`}>
                                            {c.externalChatId}
                                        </span>
                                    </div>
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            )}

            <div className={shell.botsBindRow}>
                <div className={shell.botsBindSelect} style={{ maxWidth: 130 }}>
                    <SelectMenu
                        value={chatType}
                        options={[
                            { value: "dm", label: t("Private Chat") },
                            { value: "group", label: t("Group") },
                            { value: "room", label: t("Room") },
                        ]}
                        onChange={(v) => setChatType(v as ChannelChatType)}
                    />
                </div>
                <Input
                    dir="ltr"
                    value={chatId}
                    placeholder={t("Chat / Group / Room ID")}
                    onChange={(e) => setChatId(e.target.value)}
                />
                <Input
                    value={label}
                    placeholder={t("Label (optional)")}
                    onChange={(e) => setLabel(e.target.value)}
                />
            </div>

            <div className={shell.botsBindRow}>
                <div className={shell.botsBindSelect}>
                    <SelectMenu
                        value={replyMode}
                        options={[
                            { value: "explicit_only", label: t("Explicit tool calls only") },
                            {
                                value: "fallback",
                                label: t("Fallback (auto reply if no channel tool call)"),
                            },
                            { value: "auto", label: t("Always auto-reply") },
                        ]}
                        onChange={(v) => setReplyMode(v as ChannelReplyMode)}
                    />
                </div>
                {profiles.length > 0 && (
                    <div className={shell.botsBindSelect}>
                        <SelectMenu
                            value={profileId}
                            options={[
                                { value: "", label: t("Default Persona") },
                                ...profiles.map((p) => ({ value: p.id, label: p.name })),
                            ]}
                            onChange={(v) => setProfileId(v)}
                        />
                    </div>
                )}
                <Btn
                    variant="primary"
                    size="xs"
                    disabled={
                        !chatId.trim() || !(fixedBotId || botId) || !(fixedSessionId || sessionId)
                    }
                    onClick={handleSave}
                >
                    {t("Save Binding")}
                </Btn>
            </div>
        </div>
    );
}
