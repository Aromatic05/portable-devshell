import type {
    ApprovalProfile,
    BotLongMessageMode,
    BotPlatform,
    BotProfile,
    BotToolProfile,
    ChannelBinding,
    ChannelChatType,
    ChannelReplyMode,
} from "@portable-devshell/harness-contracts";
import { useState } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import { buildApprovalProfileOptions } from "../../lib/format.js";
import shell from "../../styles/Shell.module.css";
import {
    Btn,
    Field,
    Input,
    SelectMenu,
    Switch,
    Tag,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import {
    chatTypeLabel,
    isGroupChat,
    parseIdList,
    readNum,
    sanitizeBindingPolicy,
    toolProfileMeta,
    type BindingPatch,
} from "./botConfigUtils.js";

export function ChatIdentityRow({
    chatType,
    title,
    memberCount,
    encrypted,
    blocked,
    externalChatId,
    binding,
}: {
    readonly chatType: ChannelChatType;
    readonly title: string;
    readonly memberCount?: number;
    readonly encrypted?: boolean;
    readonly blocked?: boolean;
    readonly externalChatId?: string;
    readonly binding?: ChannelBinding;
}) {
    const { t } = useI18n();
    return (
        <div className={shell.botsFlatTitleRow}>
            <Tag variant={chatType === "dm" ? "blue" : "amber"}>{chatTypeLabel(chatType, t)}</Tag>
            <span className={shell.botsFlatTitle}>{title}</span>
            {memberCount !== undefined && (
                <span className={shell.botsFlatMeta}>{`${memberCount}人`}</span>
            )}
            {encrypted && <Tag variant="emerald">E2EE</Tag>}
            {blocked && <Tag variant="rose">{t("Blacklisted")}</Tag>}
            {externalChatId && (
                <span className={`${shell.botsFlatMeta} h-mono`}>{externalChatId}</span>
            )}
            {binding && <BindingIsolationBadges binding={binding} />}
        </div>
    );
}

export function BindingControls({
    binding,
    platform,
    profiles,
    replyModeOptions,
    sessionChoices,
    onUpdate,
}: {
    readonly binding: ChannelBinding;
    readonly platform?: BotPlatform;
    readonly profiles: readonly BotProfile[];
    readonly replyModeOptions: readonly SelectMenuOption<ChannelReplyMode>[];
    readonly sessionChoices?: readonly SelectMenuOption<string>[];
    readonly onUpdate: (patch: BindingPatch) => void;
}) {
    return (
        <>
            <div className={shell.botsBindRow}>
                {sessionChoices && (
                    <div className={shell.botsBindSelect}>
                        <SelectMenu
                            value={binding.sessionId}
                            options={[...sessionChoices]}
                            onChange={(v) => onUpdate({ sessionId: v })}
                        />
                    </div>
                )}
                <div className={shell.botsBindSelect}>
                    <SelectMenu
                        value={binding.replyMode ?? "explicit_only"}
                        options={[...replyModeOptions]}
                        onChange={(v) => onUpdate({ replyMode: v })}
                    />
                </div>
            </div>
            <BindingPolicyEditor
                key={`${binding.id}:${binding.bindingVersion ?? 1}`}
                binding={binding}
                platform={platform}
                profiles={profiles}
                onSave={onUpdate}
            />
        </>
    );
}

export function BindingIsolationBadges({ binding }: { readonly binding: ChannelBinding }) {
    const { t } = useI18n();
    const tp: BotToolProfile =
        binding.policy?.toolProfile ?? (isGroupChat(binding.chatType) ? "none" : "full");
    const meta = toolProfileMeta(tp);
    return (
        <>
            <Tag variant={meta.variant}>{t(meta.label)}</Tag>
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
    readonly onSave: (patch: BindingPatch) => void;
}) {
    const { t } = useI18n();
    const initialGroup = isGroupChat(binding.chatType);
    const p = binding.policy;
    const [form, setForm] = useState({
        chatType: (binding.chatType ?? "unknown") as ChannelChatType,
        toolProfile: (p?.toolProfile ?? (initialGroup ? "none" : "full")) as BotToolProfile,
        approvalProfile: (p?.approvalProfile ??
            (initialGroup ? "ask" : "workspace-auto")) as ApprovalProfile,
        longMode: (p?.longMessageMode ?? "auto") as BotLongMessageMode,
        requireMention: p?.requireMention ?? true,
        enableGroupContext: p?.enableGroupContext ?? true,
        streamingEdit: p?.streamingEdit ?? false,
        enableNoticeEvents: p?.enableNoticeEvents ?? false,
        inboundEnabled: binding.inboundEnabled !== false,
        outboundEnabled: binding.outboundEnabled !== false,
        keywords: (p?.triggerKeywords ?? []).join(", "),
        maxTurns: p?.maxTurnsPerDay ? String(p.maxTurnsPerDay) : "",
        maxTokens: p?.maxTokensPerDay ? String(p.maxTokensPerDay) : "",
        profileId: binding.profileId ?? "",
    });
    const set = (patch: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...patch }));

    const isGroup = isGroupChat(form.chatType);
    const longModeOptions: { value: BotLongMessageMode; label: string }[] = [
        { value: "auto", label: t("Auto (smart card / split)") },
        ...(platform === "onebot"
            ? [{ value: "forward" as const, label: t("Forward Nodes (QQ)") }]
            : []),
        { value: "card", label: t("PNG Card Image") },
        { value: "text", label: t("Plain Text Chunks") },
    ];

    const apply = () => {
        const kw = parseIdList(form.keywords);
        const maxNum = readNum(form.maxTurns, 1);
        const maxTok = readNum(form.maxTokens, 1);
        onSave({
            chatType: form.chatType,
            inboundEnabled: form.inboundEnabled,
            outboundEnabled: form.outboundEnabled,
            profileId: form.profileId || null,
            policy: sanitizeBindingPolicy(
                {
                    toolProfile: form.toolProfile,
                    approvalProfile: form.approvalProfile,
                    longMessageMode: form.longMode,
                    ...(isGroup
                        ? {
                              requireMention: form.requireMention,
                              enableGroupContext: form.enableGroupContext,
                          }
                        : {}),
                    ...(platform === "telegram" || platform === "matrix"
                        ? { streamingEdit: form.streamingEdit }
                        : {}),
                    ...(platform === "onebot"
                        ? { enableNoticeEvents: form.enableNoticeEvents }
                        : {}),
                    ...(isGroup && kw.length ? { triggerKeywords: kw } : {}),
                    ...(maxNum !== undefined ? { maxTurnsPerDay: maxNum } : {}),
                    ...(maxTok !== undefined ? { maxTokensPerDay: maxTok } : {}),
                },
                platform,
            ),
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
                            value={form.chatType}
                            options={[
                                ...(form.chatType === "unknown"
                                    ? [{ value: "unknown" as const, label: t("Unknown") }]
                                    : []),
                                { value: "dm", label: t("Private Chat") },
                                { value: "group", label: t("Group") },
                                { value: "supergroup", label: t("Supergroup") },
                                { value: "room", label: t("Room") },
                                { value: "channel", label: t("Channel") },
                            ]}
                            onChange={(v) => set({ chatType: v as ChannelChatType })}
                        />
                    </Field>
                    <Field
                        label={t("Window Tool Ceiling")}
                        hint={t("Cannot exceed the session capability ceiling or sender role.")}
                    >
                        <SelectMenu
                            value={form.toolProfile}
                            options={[
                                { value: "none", label: t("Chat only (0 tools)") },
                                { value: "readonly", label: t("Read-only tools") },
                                { value: "workspace", label: t("Workspace tools") },
                                { value: "full", label: t("Full tools (Owner only)") },
                            ]}
                            onChange={(v) => set({ toolProfile: v as BotToolProfile })}
                        />
                    </Field>
                    <Field label={t("Approval Policy")}>
                        <SelectMenu
                            value={form.approvalProfile}
                            options={buildApprovalProfileOptions(t, { style: "binding" })}
                            onChange={(v) => set({ approvalProfile: v as ApprovalProfile })}
                        />
                    </Field>
                    <Field label={t("Long Message Style")}>
                        <SelectMenu
                            value={
                                platform !== "onebot" && form.longMode === "forward"
                                    ? "auto"
                                    : form.longMode
                            }
                            options={longModeOptions}
                            onChange={(v) => set({ longMode: v as BotLongMessageMode })}
                        />
                    </Field>
                    {isGroup && (
                        <Field label={t("Group Trigger Keywords")}>
                            <Input
                                value={form.keywords}
                                placeholder={t("Optional")}
                                onChange={(e) => set({ keywords: e.target.value })}
                            />
                        </Field>
                    )}
                    <Field label={t("Per-Chat Daily Quota")}>
                        <Input
                            type="number"
                            min={1}
                            dir="ltr"
                            value={form.maxTurns}
                            placeholder={t("Unlimited")}
                            onChange={(e) => set({ maxTurns: e.target.value })}
                        />
                    </Field>
                    <Field label={t("Per-Chat Daily Token Quota")}>
                        <Input
                            type="number"
                            min={1000}
                            step={1000}
                            dir="ltr"
                            value={form.maxTokens}
                            placeholder={t("Unlimited")}
                            onChange={(e) => set({ maxTokens: e.target.value })}
                        />
                    </Field>
                    {profiles.length > 0 && (
                        <Field label={t("Persona Override")}>
                            <SelectMenu
                                value={form.profileId}
                                options={[
                                    { value: "", label: t("Inherit session persona") },
                                    ...profiles.map((prof) => ({
                                        value: prof.id,
                                        label: prof.name,
                                    })),
                                ]}
                                onChange={(profileId) => set({ profileId })}
                            />
                        </Field>
                    )}
                </div>
                <div className={shell.botsBindRow}>
                    <Switch
                        checked={form.inboundEnabled}
                        label={t("Allow Inbound")}
                        onChange={(inboundEnabled) => set({ inboundEnabled })}
                    />
                    <Switch
                        checked={form.outboundEnabled}
                        label={t("Allow Outbound")}
                        onChange={(outboundEnabled) => set({ outboundEnabled })}
                    />
                    {isGroup && (
                        <>
                            <Switch
                                checked={form.requireMention}
                                label={t("Require @mention")}
                                onChange={(requireMention) => set({ requireMention })}
                            />
                            <Switch
                                checked={form.enableGroupContext}
                                label={t("Group Context Buffer")}
                                onChange={(enableGroupContext) => set({ enableGroupContext })}
                            />
                        </>
                    )}
                    {(platform === "telegram" || platform === "matrix") && (
                        <Switch
                            checked={form.streamingEdit}
                            label={t("Streaming Edit")}
                            onChange={(streamingEdit) => set({ streamingEdit })}
                        />
                    )}
                    {platform === "onebot" && (
                        <Switch
                            checked={form.enableNoticeEvents}
                            label={t("Poke / Welcome Events")}
                            onChange={(enableNoticeEvents) => set({ enableNoticeEvents })}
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
