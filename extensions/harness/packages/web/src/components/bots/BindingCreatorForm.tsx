import type {
    BindingPolicy,
    BotProfile,
    BotRecord,
    ChannelChatType,
    ChannelReplyMode,
    DiscoveredChat,
} from "@portable-devshell/harness-contracts";
import { useMemo, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { RefreshIcon } from "../ui/Icons.js";
import { Btn, Input, SelectMenu, type SelectMenuOption } from "../ui/Primitives.js";
import { ChatIdentityRow } from "./BindingPolicyEditor.js";
import {
    BINDING_PRESETS,
    getReplyModeOptions,
    sanitizeBindingPolicy,
    type BindingPresetId,
} from "./botConfigUtils.js";
import { useDiscoveredChats } from "./useChannelState.js";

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
    const { client } = useHarnessClient();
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
    const [filter, setFilter] = useState("");

    const activeBotId = fixedBotId || botId;
    const activeBot = bots.find((b) => b.id === activeBotId);
    const canDiscover = activeBot?.platform === "onebot" || activeBot?.platform === "matrix";

    const {
        discovered,
        loading: discovering,
        reload: reloadDiscovered,
    } = useDiscoveredChats(activeBotId, canDiscover);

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
        const p = BINDING_PRESETS.find((x) => x.id === id);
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
        const preset = BINDING_PRESETS.find((p) => p.id === presetId);
        const rawPolicy: BindingPolicy = preset?.bindingPolicy ?? {
            toolProfile: chatType === "dm" ? "workspace" : "none",
            requireMention: chatType !== "dm",
        };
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
                policy: sanitizeBindingPolicy(rawPolicy, activeBot?.platform),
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
                            onChange={setBotId}
                        />
                    </div>
                )}
                {!fixedSessionId && (
                    <div className={shell.botsBindSelect}>
                        <SelectMenu
                            value={sessionId}
                            options={[...sessionChoices]}
                            onChange={setSessionId}
                        />
                    </div>
                )}
                <div className={shell.botsBindSelect}>
                    <SelectMenu
                        value={presetId}
                        options={BINDING_PRESETS.map((p) => ({ value: p.id, label: t(p.label) }))}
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
                            onClick={() => void reloadDiscovered()}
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
                                        <ChatIdentityRow
                                            chatType={c.chatType}
                                            title={c.title}
                                            memberCount={c.memberCount}
                                            encrypted={c.encrypted}
                                        />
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
                        options={getReplyModeOptions(t)}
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
                            onChange={setProfileId}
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
