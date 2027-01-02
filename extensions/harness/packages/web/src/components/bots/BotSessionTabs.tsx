import type {
    ApprovalProfile,
    BotProfile,
    BotRecord,
    BotToolProfile,
    ChannelBinding,
    ChannelReplyMode,
    Session,
} from "@portable-devshell/harness-contracts";
import { useEffect, useState } from "react";

import { useHarnessClient, useI18n, useRunAction } from "../../context/HarnessContext.js";
import { formatCharTokenEstimate } from "../../lib/format.js";
import shell from "../../styles/Shell.module.css";
import { MemoryPanel } from "../overlays/settings/MemoryPanel.js";
import { PlusIcon } from "../ui/Icons.js";
import {
    Btn,
    Dot,
    Field,
    Input,
    SelectMenu,
    Switch,
    Tag,
    Textarea,
    type SelectMenuOption,
} from "../ui/Primitives.js";
import { BindingCreatorForm } from "./BindingCreatorForm.js";
import { BindingControls, BindingIsolationBadges } from "./BindingPolicyEditor.js";
import {
    botDotStatus,
    buildSessionPolicy,
    chatTypeLabel,
    platformLabel,
    type BotConfigIntent,
    type SessionDraft,
    type SessionSubTab,
} from "./botConfigUtils.js";
import type { SettingsSearchEntry } from "./BotsSettingsChrome.js";
import { BotTriggersPanel } from "./BotTriggersPanel.js";
import { useBindingActions } from "./useChannelState.js";

export const SESSION_SEARCH_INDEX: readonly SettingsSearchEntry<SessionSubTab>[] = [
    { tab: "overview", title: "Name", keywords: "name title 名称 标题" },
    {
        tab: "overview",
        title: "Apply Persona Template",
        keywords: "persona profile template 人设 模板",
    },
    { tab: "overview", title: "System Prompt", keywords: "prompt system instructions 提示词 角色" },
    {
        tab: "overview",
        title: "Driver & Default Model",
        keywords: "driver model provider 驱动 模型",
    },
    { tab: "memory", title: "Session Memory", keywords: "memory active notes 记忆 主动记忆" },
    {
        tab: "memory",
        title: "Passive Archive",
        keywords: "passive timeline compact archive 被动归档 时间线 压缩",
    },
    {
        tab: "memory",
        title: "Linked Project Memory",
        keywords: "project memory scope 项目记忆 开关",
    },
    {
        tab: "capabilities",
        title: "Session Capability Ceiling",
        keywords: "tool isolation none readonly workspace full 工具 隔离 权限",
    },
    {
        tab: "capabilities",
        title: "Permission Profile",
        keywords: "approval ask auto plan 审批 策略",
    },
    {
        tab: "capabilities",
        title: "Workspace",
        keywords: "project workspace directory 工作区 目录",
    },
    {
        tab: "capabilities",
        title: "Cross-Binding Send",
        keywords: "cross channel binding send 跨通道 跨群 互发",
    },
    {
        tab: "capabilities",
        title: "Concurrency & Queue Policy",
        keywords: "queue steer followup interrupt drop 排队 插话 打断 并发",
    },
    {
        tab: "bindings",
        title: "Bound Channels",
        keywords:
            "binding channel qq telegram matrix group dm 通道 绑定 群聊 私聊 合并转发 流式 戳一戳",
    },
    {
        tab: "triggers",
        title: "Scheduled Triggers",
        keywords: "trigger cron interval schedule callback 定时 任务 触发器",
    },
];

const CAPABILITY_CARDS: readonly {
    readonly id: BotToolProfile;
    readonly title: string;
    readonly desc: string;
}[] = [
    {
        id: "none",
        title: "Chat only (0 tools)",
        desc: "Pure conversation and session memory. Cannot access files or shell.",
    },
    {
        id: "readonly",
        title: "Read-only tools",
        desc: "Can read/search workspace files and memory, cannot modify files or run shell.",
    },
    {
        id: "workspace",
        title: "Workspace tools",
        desc: "Can read/edit files and run tasks in the linked workspace under approval rules.",
    },
    {
        id: "full",
        title: "Full tools (Owner only)",
        desc: "Full operational access for Owner private DMs (including subagents & automation).",
    },
];

export function BotSessionTabs({
    tab,
    draft,
    patchDraft,
    syncAllowProjectMemory,
    editingSession,
    projectName,
    bots,
    botById,
    profiles,
    sessionBindings,
    driverOptions,
    modelOptions,
    approvalOptions,
    projectOptions,
    sessionChoices,
    replyModeOptions,
    onReloadChannels,
    onOpenChannel,
}: {
    readonly tab: SessionSubTab;
    readonly draft: SessionDraft;
    readonly patchDraft: (patch: Partial<SessionDraft>) => void;
    readonly syncAllowProjectMemory: (next: boolean) => void;
    readonly editingSession?: Session;
    readonly projectName?: string;
    readonly bots: readonly BotRecord[];
    readonly botById: ReadonlyMap<string, BotRecord>;
    readonly profiles: readonly BotProfile[];
    readonly sessionBindings: readonly ChannelBinding[];
    readonly driverOptions: readonly SelectMenuOption<string>[];
    readonly modelOptions: readonly SelectMenuOption<string>[];
    readonly approvalOptions: readonly SelectMenuOption<ApprovalProfile>[];
    readonly projectOptions: readonly SelectMenuOption<string>[];
    readonly sessionChoices: readonly SelectMenuOption<string>[];
    readonly replyModeOptions: readonly SelectMenuOption<ChannelReplyMode>[];
    readonly onReloadChannels: () => Promise<unknown>;
    readonly onOpenChannel: (intent: BotConfigIntent) => void;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();
    const { updateBinding, removeBinding } = useBindingActions(onReloadChannels);
    const [addBindOpen, setAddBindOpen] = useState(false);

    useEffect(() => {
        setAddBindOpen(false);
    }, [editingSession?.id]);

    if (tab === "overview") {
        return (
            <>
                <div className={shell.botsFormGrid}>
                    <Field
                        label={t("Name")}
                        hint={t("Display name shown in the Bots list and sidebar.")}
                    >
                        <Input
                            value={draft.name}
                            placeholder={t("Release Monitor Bot")}
                            onChange={(e) => patchDraft({ name: e.target.value })}
                        />
                    </Field>
                    {profiles.length > 0 && (
                        <Field
                            label={t("Apply Persona Template")}
                            hint={t("Populate system prompt from a reusable template.")}
                        >
                            <SelectMenu
                                value=""
                                options={[
                                    { value: "", label: t("Choose a template...") },
                                    ...profiles.map((p) => ({ value: p.id, label: p.name })),
                                ]}
                                onChange={(pid) => {
                                    const prof = profiles.find((x) => x.id === pid);
                                    if (prof)
                                        patchDraft({ prompt: prof.systemPrompt ?? draft.prompt });
                                }}
                            />
                        </Field>
                    )}
                    <Field label={t("Driver")}>
                        <SelectMenu
                            value={draft.driverId}
                            options={[...driverOptions]}
                            onChange={(v) => patchDraft({ driverId: v, model: "" })}
                        />
                    </Field>
                    <Field label={t("Default Model")}>
                        <SelectMenu
                            value={draft.model}
                            options={[...modelOptions]}
                            onChange={(v) => patchDraft({ model: v })}
                        />
                    </Field>
                </div>
                <div className={shell.botsDetailSection}>
                    <Field
                        label={t("System Prompt")}
                        hint={t(
                            "Persona and instructions injected on every turn of this bot session.",
                        )}
                    >
                        <Textarea
                            className={shell.botsPromptEditor}
                            value={draft.prompt}
                            placeholder={t(
                                "You are an autonomous assistant monitoring repository health...",
                            )}
                            onChange={(e) => patchDraft({ prompt: e.target.value })}
                        />
                    </Field>
                    <span className={`${shell.botsFlatMeta} h-mono`}>
                        {formatCharTokenEstimate(draft.prompt, t)}
                    </span>
                </div>
            </>
        );
    }

    if (tab === "memory" && editingSession) {
        return (
            <MemoryPanel
                key={editingSession.id}
                scope="session"
                variant="bots"
                testId="session-memory-panel"
                sessionId={editingSession.id}
                memoryScopeId={editingSession.memoryScopeId}
                headerSlot={
                    <>
                        <div className={shell.botsBanner}>
                            {t(
                                "Memories here belong exclusively to this bot session (not tied to any project). Both active notes and compacted passive timelines stay isolated to this session.",
                            )}
                        </div>
                        {projectName && (
                            <div className={shell.botsInlineRow}>
                                <Switch
                                    checked={draft.allowProjectMemory}
                                    label={t("Also read linked project memories ({name})", {
                                        name: projectName,
                                    })}
                                    onChange={(next) => {
                                        syncAllowProjectMemory(next);
                                        void run(async () => {
                                            await client.channels.setPersona({
                                                sessionId: editingSession.id,
                                                name: draft.name.trim() || editingSession.title,
                                                policy: {
                                                    ...buildSessionPolicy(draft),
                                                    allowProjectMemory: next,
                                                },
                                            });
                                        }, t("Saved"));
                                    }}
                                />
                            </div>
                        )}
                    </>
                }
            />
        );
    }

    if (tab === "capabilities") {
        return (
            <>
                <div className={shell.botsDetailSection}>
                    <span className={shell.botsSectionLabel}>
                        {t("Session Capability Ceiling")}
                    </span>
                    <div className={shell.botsCapGrid}>
                        {CAPABILITY_CARDS.map((card) => (
                            <button
                                key={card.id}
                                type="button"
                                className={`${shell.botsCapCard}${draft.toolProfile === card.id ? ` ${shell.botsCapCardActive}` : ""}`}
                                onClick={() => patchDraft({ toolProfile: card.id })}
                            >
                                <span className={shell.botsFlatTitle}>{t(card.title)}</span>
                                <span className={shell.botsFlatMeta}>{t(card.desc)}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className={shell.botsFormGrid}>
                    <Field label={t("Permission Profile")}>
                        <SelectMenu
                            value={draft.approval}
                            options={[...approvalOptions]}
                            onChange={(v) => patchDraft({ approval: v })}
                        />
                    </Field>
                    {draft.toolProfile !== "none" && (
                        <Field
                            label={t("Workspace")}
                            hint={t("Project directory accessible to this bot session.")}
                        >
                            <SelectMenu
                                value={draft.projectId}
                                options={[...projectOptions]}
                                onChange={(v) => patchDraft({ projectId: v })}
                            />
                        </Field>
                    )}
                    <Field
                        label={t("Cross-Binding Send")}
                        hint={t(
                            "Allow this session to send messages across its own bound chats (group to DM is always blocked).",
                        )}
                    >
                        <Switch
                            checked={draft.allowCrossChannelSend}
                            label={t("Allow cross-binding send")}
                            onChange={(v) => patchDraft({ allowCrossChannelSend: v })}
                        />
                    </Field>
                </div>
                <div className={shell.botsDetailSection}>
                    <span className={shell.botsSectionLabel}>
                        {t("Concurrency & Queue Policy")}
                    </span>
                    <div className={shell.botsFormGrid}>
                        <Field
                            label={t("When Busy")}
                            hint={t(
                                "Cross-chat messages always queue independently so replies never mix across chats.",
                            )}
                        >
                            <SelectMenu
                                value={draft.queueMode}
                                options={[
                                    {
                                        value: "followup",
                                        label: t("Queue sequentially (Recommended)"),
                                    },
                                    { value: "steer", label: t("Steer same-chat turn") },
                                    { value: "interrupt", label: t("Interrupt active turn") },
                                ]}
                                onChange={(v) =>
                                    patchDraft({ queueMode: v as SessionDraft["queueMode"] })
                                }
                            />
                        </Field>
                        <Field label={t("Max Pending Queue")}>
                            <Input
                                type="number"
                                min={1}
                                max={100}
                                dir="ltr"
                                value={draft.maxPendingQueue}
                                onChange={(e) => patchDraft({ maxPendingQueue: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Overflow Strategy")}>
                            <SelectMenu
                                value={draft.queueDropPolicy}
                                options={[
                                    { value: "drop_oldest", label: t("Drop oldest queued") },
                                    { value: "drop_newest", label: t("Reject new when full") },
                                ]}
                                onChange={(v) =>
                                    patchDraft({
                                        queueDropPolicy: v as SessionDraft["queueDropPolicy"],
                                    })
                                }
                            />
                        </Field>
                    </div>
                </div>
            </>
        );
    }

    if (tab === "bindings" && editingSession) {
        return (
            <div className={shell.botsDetailSection}>
                <div className={shell.botsBindingTop}>
                    <span className={shell.botsSectionLabel}>
                        {`${t("Bound Channels")} (${sessionBindings.length})`}
                    </span>
                    {bots.length > 0 && (
                        <Btn
                            variant="secondary"
                            size="xs"
                            icon={<PlusIcon size={12} />}
                            onClick={() => setAddBindOpen((v) => !v)}
                        >
                            {t("Add Binding")}
                        </Btn>
                    )}
                </div>
                <div className={shell.botsBanner}>
                    {t(
                        "A session can mount multiple chats (e.g. your TG + QQ + Matrix DMs, or multiple group chats sharing one brain). Mixing Owner personal DMs with groups or non-owner DMs is automatically blocked.",
                    )}
                </div>
                {addBindOpen && bots.length > 0 && (
                    <BindingCreatorForm
                        fixedSessionId={editingSession.id}
                        bots={bots}
                        sessionChoices={sessionChoices}
                        profiles={profiles}
                        onCreated={async () => {
                            setAddBindOpen(false);
                            await onReloadChannels();
                        }}
                    />
                )}
                {sessionBindings.length === 0 ? (
                    <span className={shell.botsFlatMeta}>
                        {t(
                            "No channels bound yet. Click Add Binding above or connect directly from a Channel's Groups & Friends tab.",
                        )}
                    </span>
                ) : (
                    <div className={shell.botsFlatList}>
                        {sessionBindings.map((b) => {
                            const ch = botById.get(b.botId);
                            return (
                                <div key={b.id} className={shell.botsBindingCard}>
                                    <div className={shell.botsBindingTop}>
                                        <div className={shell.botsFlatTitleRow}>
                                            {ch && <Dot status={botDotStatus(ch)} />}
                                            <Tag>{ch ? platformLabel(ch.platform) : b.botId}</Tag>
                                            <span className={shell.botsFlatTitle}>
                                                {ch?.name ?? b.botId}
                                            </span>
                                            <Tag variant="blue">{chatTypeLabel(b.chatType, t)}</Tag>
                                            <span className={`${shell.botsFlatMeta} h-mono`}>
                                                {b.label
                                                    ? `${b.label} (${b.externalChatId})`
                                                    : b.externalChatId}
                                            </span>
                                            <BindingIsolationBadges binding={b} />
                                        </div>
                                        <div className={shell.botsInlineRow}>
                                            {ch && (
                                                <Btn
                                                    variant="ghost"
                                                    size="xs"
                                                    onClick={() =>
                                                        onOpenChannel({
                                                            kind: "channel",
                                                            id: ch.id,
                                                            subTab: "chats",
                                                        })
                                                    }
                                                >
                                                    {t("Open Channel")}
                                                </Btn>
                                            )}
                                            <Btn
                                                variant="ghost"
                                                size="xs"
                                                onClick={() => removeBinding(b.id)}
                                            >
                                                {t("Unbind")}
                                            </Btn>
                                        </div>
                                    </div>
                                    <BindingControls
                                        binding={b}
                                        platform={ch?.platform}
                                        profiles={profiles}
                                        replyModeOptions={replyModeOptions}
                                        onUpdate={(patch) => updateBinding(b.id, patch)}
                                    />
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        );
    }

    if (tab === "triggers" && editingSession) {
        return <BotTriggersPanel sessionId={editingSession.id} bindings={sessionBindings} />;
    }

    return null;
}
