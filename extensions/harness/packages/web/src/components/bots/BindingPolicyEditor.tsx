import type {
    ApprovalProfile,
    BindingPolicy,
    BotLongMessageMode,
    BotPlatform,
    BotProfile,
    BotToolProfile,
    ChannelBinding,
    ChannelChatType,
} from "@portable-devshell/harness-contracts";
import { useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { Btn, Field, Input, SelectMenu, Switch, Tag } from "../ui/Primitives.js";

function parseList(raw: string): string[] {
    return raw
        .split(/[\s,，\n]+/u)
        .map((s) => s.trim())
        .filter(Boolean);
}

function isGroupChat(chatType?: ChannelChatType): boolean {
    return (
        chatType === "group" ||
        chatType === "supergroup" ||
        chatType === "room" ||
        chatType === "channel"
    );
}

export function BindingIsolationBadges({ binding }: { readonly binding: ChannelBinding }) {
    const { t } = useI18n();
    const isGroup = isGroupChat(binding.chatType);
    const tp: BotToolProfile = binding.policy?.toolProfile ?? (isGroup ? "none" : "full");
    const tpLabel =
        tp === "none"
            ? t("Chat only (0 tools)")
            : tp === "readonly"
              ? t("Read-only tools")
              : tp === "workspace"
                ? t("Workspace tools")
                : t("Full tools");
    const tpVariant =
        tp === "none"
            ? "emerald"
            : tp === "readonly"
              ? "blue"
              : tp === "workspace"
                ? "amber"
                : "rose";
    return (
        <>
            <Tag variant={tpVariant}>{tpLabel}</Tag>
            {binding.inboundEnabled === false && <Tag variant="amber">{t("Outbound only")}</Tag>}
            {binding.outboundEnabled === false && <Tag variant="neutral">{t("Inbound only")}</Tag>}
            {binding.policy?.streamingEdit && <Tag variant="blue">{t("Streaming edit")}</Tag>}
        </>
    );
}

export function BindingPolicyEditor({
    binding,
    platform,
    profiles,
    defaultOpen = false,
    onSave,
}: {
    readonly binding: ChannelBinding;
    readonly platform?: BotPlatform;
    readonly profiles: readonly BotProfile[];
    readonly defaultOpen?: boolean;
    readonly onSave: (patch: {
        readonly chatType?: ChannelChatType;
        readonly inboundEnabled?: boolean;
        readonly outboundEnabled?: boolean;
        readonly profileId?: string | null;
        readonly policy?: BindingPolicy;
    }) => void;
}) {
    const { t } = useI18n();
    const initialGroup = isGroupChat(binding.chatType);
    const [chatType, setChatType] = useState<ChannelChatType>(binding.chatType ?? "unknown");
    const [toolProfile, setToolProfile] = useState<BotToolProfile>(
        binding.policy?.toolProfile ?? (initialGroup ? "none" : "full"),
    );
    const [approvalProfile, setApprovalProfile] = useState<ApprovalProfile>(
        binding.policy?.approvalProfile ?? (initialGroup ? "ask" : "workspace-auto"),
    );
    const [longMode, setLongMode] = useState<BotLongMessageMode>(
        binding.policy?.longMessageMode ?? "auto",
    );
    const [requireMention, setRequireMention] = useState<boolean>(
        binding.policy?.requireMention ?? true,
    );
    const [enableGroupContext, setEnableGroupContext] = useState<boolean>(
        binding.policy?.enableGroupContext ?? true,
    );
    const [streamingEdit, setStreamingEdit] = useState<boolean>(
        binding.policy?.streamingEdit ?? false,
    );
    const [enableNoticeEvents, setEnableNoticeEvents] = useState<boolean>(
        binding.policy?.enableNoticeEvents ?? false,
    );
    const [inboundEnabled, setInboundEnabled] = useState<boolean>(binding.inboundEnabled !== false);
    const [outboundEnabled, setOutboundEnabled] = useState<boolean>(
        binding.outboundEnabled !== false,
    );
    const [keywords, setKeywords] = useState<string>(
        (binding.policy?.triggerKeywords ?? []).join(", "),
    );
    const [maxTurns, setMaxTurns] = useState<string>(
        binding.policy?.maxTurnsPerDay ? String(binding.policy.maxTurnsPerDay) : "",
    );
    const [maxTokens, setMaxTokens] = useState<string>(
        binding.policy?.maxTokensPerDay ? String(binding.policy.maxTokensPerDay) : "",
    );
    const [profileId, setProfileId] = useState<string>(binding.profileId ?? "");

    const isGroup = isGroupChat(chatType);
    const longModeOptions: { value: BotLongMessageMode; label: string }[] = [
        { value: "auto", label: t("Auto (smart card / split)") },
        ...(platform === "onebot"
            ? [{ value: "forward" as const, label: t("Forward Nodes (QQ)") }]
            : []),
        { value: "card", label: t("PNG Card Image") },
        { value: "text", label: t("Plain Text Chunks") },
    ];

    const apply = () => {
        const kw = parseList(keywords);
        const maxNum = Number(maxTurns.trim());
        const maxTok = Number(maxTokens.trim());
        onSave({
            chatType,
            inboundEnabled,
            outboundEnabled,
            profileId: profileId || null,
            policy: {
                toolProfile,
                approvalProfile,
                longMessageMode:
                    platform !== "onebot" && longMode === "forward" ? "auto" : longMode,
                ...(isGroup ? { requireMention, enableGroupContext } : {}),
                ...(platform === "telegram" || platform === "matrix" ? { streamingEdit } : {}),
                ...(platform === "onebot" ? { enableNoticeEvents } : {}),
                ...(isGroup && kw.length ? { triggerKeywords: kw } : {}),
                ...(Number.isFinite(maxNum) && maxNum >= 1
                    ? { maxTurnsPerDay: Math.floor(maxNum) }
                    : {}),
                ...(Number.isFinite(maxTok) && maxTok >= 1
                    ? { maxTokensPerDay: Math.floor(maxTok) }
                    : {}),
            },
        });
    };

    return (
        <details className={shell.botsDetails} open={defaultOpen || undefined}>
            <summary className={shell.botsDetailsSummary}>
                {t("Per-Chat Window Policy & Overrides")}
            </summary>
            <div className={shell.botsDetailsBody}>
                <div className={shell.botsFormGrid}>
                    <Field label={t("Chat Type")}>
                        <SelectMenu
                            value={chatType}
                            options={[
                                ...(chatType === "unknown"
                                    ? [{ value: "unknown" as const, label: t("Unknown") }]
                                    : []),
                                { value: "dm", label: t("Private Chat") },
                                { value: "group", label: t("Group") },
                                { value: "supergroup", label: t("Supergroup") },
                                { value: "room", label: t("Room") },
                                { value: "channel", label: t("Channel") },
                            ]}
                            onChange={(v) => setChatType(v as ChannelChatType)}
                        />
                    </Field>
                    <Field
                        label={t("Window Tool Ceiling")}
                        hint={t("Cannot exceed the session capability ceiling or sender role.")}
                    >
                        <SelectMenu
                            value={toolProfile}
                            options={[
                                { value: "none", label: t("Chat only (0 tools)") },
                                { value: "readonly", label: t("Read-only tools") },
                                { value: "workspace", label: t("Workspace tools") },
                                { value: "full", label: t("Full tools (Owner only)") },
                            ]}
                            onChange={(v) => setToolProfile(v as BotToolProfile)}
                        />
                    </Field>
                    <Field label={t("Approval Policy")}>
                        <SelectMenu
                            value={approvalProfile}
                            options={[
                                { value: "ask", label: t("Ask before actions") },
                                { value: "workspace-auto", label: t("Workspace Auto") },
                                { value: "plan", label: t("Plan only") },
                                { value: "auto", label: t("Full Access") },
                            ]}
                            onChange={(v) => setApprovalProfile(v as ApprovalProfile)}
                        />
                    </Field>
                    <Field label={t("Long Message Style")}>
                        <SelectMenu
                            value={
                                platform !== "onebot" && longMode === "forward" ? "auto" : longMode
                            }
                            options={longModeOptions}
                            onChange={(v) => setLongMode(v as BotLongMessageMode)}
                        />
                    </Field>
                    {isGroup && (
                        <Field label={t("Group Trigger Keywords")}>
                            <Input
                                value={keywords}
                                placeholder={t("Optional")}
                                onChange={(e) => setKeywords(e.target.value)}
                            />
                        </Field>
                    )}
                    <Field label={t("Per-Chat Daily Quota")}>
                        <Input
                            type="number"
                            min={1}
                            dir="ltr"
                            value={maxTurns}
                            placeholder={t("Unlimited")}
                            onChange={(e) => setMaxTurns(e.target.value)}
                        />
                    </Field>
                    <Field label={t("Per-Chat Daily Token Quota")}>
                        <Input
                            type="number"
                            min={1000}
                            step={1000}
                            dir="ltr"
                            value={maxTokens}
                            placeholder={t("Unlimited")}
                            onChange={(e) => setMaxTokens(e.target.value)}
                        />
                    </Field>
                    {profiles.length > 0 && (
                        <Field label={t("Persona Override")}>
                            <SelectMenu
                                value={profileId}
                                options={[
                                    { value: "", label: t("Inherit session persona") },
                                    ...profiles.map((p) => ({ value: p.id, label: p.name })),
                                ]}
                                onChange={(v) => setProfileId(v)}
                            />
                        </Field>
                    )}
                </div>
                <div className={shell.botsBindRow}>
                    <Switch
                        checked={inboundEnabled}
                        label={t("Allow Inbound")}
                        onChange={setInboundEnabled}
                    />
                    <Switch
                        checked={outboundEnabled}
                        label={t("Allow Outbound")}
                        onChange={setOutboundEnabled}
                    />
                    {isGroup && (
                        <>
                            <Switch
                                checked={requireMention}
                                label={t("Require @mention")}
                                onChange={setRequireMention}
                            />
                            <Switch
                                checked={enableGroupContext}
                                label={t("Group Context Buffer")}
                                onChange={setEnableGroupContext}
                            />
                        </>
                    )}
                    {(platform === "telegram" || platform === "matrix") && (
                        <Switch
                            checked={streamingEdit}
                            label={t("Streaming Edit")}
                            onChange={setStreamingEdit}
                        />
                    )}
                    {platform === "onebot" && (
                        <Switch
                            checked={enableNoticeEvents}
                            label={t("Poke / Welcome Events")}
                            onChange={setEnableNoticeEvents}
                        />
                    )}
                </div>
                <div>
                    <Btn variant="secondary" size="xs" onClick={apply}>
                        {t("Save Policy")}
                    </Btn>
                </div>
            </div>
        </details>
    );
}
