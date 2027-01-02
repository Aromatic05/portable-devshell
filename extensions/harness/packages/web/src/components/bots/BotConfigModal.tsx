import type {
    ApprovalProfile,
    BindingPolicy,
    BotEndpointInfo,
    BotOutboxRecord,
    BotPairingChallenge,
    BotPlatform,
    BotPrincipalRecord,
    BotPrincipalRole,
    BotProfile,
    BotRecord,
    BotTestResult,
    BotToolProfile,
    ChannelBinding,
    ChannelChatType,
    ChannelReplyMode,
    JsonObject,
    JsonValue,
    SessionBotPolicy,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { collectDriverModels, formatApprovalProfileLabel } from "../../lib/format.js";
import overlays from "../../styles/Overlays.module.css";
import shell from "../../styles/Shell.module.css";
import { Dialog } from "../ui/Dialog.js";
import { MessageSquareIcon, PlusIcon, TrashIcon } from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    CopyButton,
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
import { BindingIsolationBadges, BindingPolicyEditor } from "./BindingPolicyEditor.js";
import { ChannelAuditAndQuotaPanel, MatrixE2eePanel } from "./BotOpsPanels.js";
import {
    BotsSettingsChrome,
    type SettingsSearchEntry,
    type SettingsTabDef,
} from "./BotsSettingsChrome.js";
import { BotTriggersPanel } from "./BotTriggersPanel.js";
import { ChannelChatsPanel } from "./ChannelChatsPanel.js";
import { ChannelPeoplePanel } from "./ChannelPeoplePanel.js";
import { SessionMemoryPanel } from "./SessionMemoryPanel.js";

export interface BotConfigIntent {
    readonly kind: "session" | "channel";
    readonly id: string | null;
    readonly subTab?: string;
}

type SessionSubTab = "overview" | "memory" | "capabilities" | "bindings" | "triggers";
type ChannelSubTab = "connection" | "chats" | "access" | "limits" | "logs";

interface SessionDraft {
    readonly name: string;
    readonly projectId: string;
    readonly driverId: string;
    readonly model: string;
    readonly approval: ApprovalProfile;
    readonly prompt: string;
    readonly toolProfile: BotToolProfile;
    readonly allowProjectMemory: boolean;
    readonly allowCrossChannelSend: boolean;
    readonly queueMode: "followup" | "steer" | "interrupt" | "collect";
    readonly maxPendingQueue: string;
    readonly queueDropPolicy: "drop_oldest" | "drop_newest";
}

interface ChannelDraft {
    readonly name: string;
    readonly platform: BotPlatform;
    readonly token: string;
    readonly apiBaseUrl: string;
    readonly outboundUrl: string;
    readonly secret: string;
    readonly homeserverUrl: string;
    readonly userId: string;
    readonly deviceId: string;
    readonly accessToken: string;
    readonly onebotMode: "reverse_ws" | "forward_ws";
    readonly wsUrl: string;
    readonly allowPrivateNetwork: boolean;
    readonly selfId: string;
    readonly dmPolicy: "pairing" | "allowlist" | "blocklist" | "open" | "disabled";
    readonly groupPolicy: "disabled" | "allowlist" | "blocklist" | "open";
    readonly newChatRouting: "auto_session" | "manual_only" | "shared_dm_session";
    readonly allowPairing: boolean;
    readonly maxTurnsPerDay: string;
    readonly maxTurnsPerSenderPerDay: string;
    readonly maxTokensPerDay: string;
    readonly maxTokensPerSenderPerDay: string;
    readonly rateLimitMaxEvents: string;
    readonly rateLimitWindowSec: string;
    readonly debounceMs: string;
    readonly sttUrl: string;
    readonly sttModel: string;
    readonly sttApiKey: string;
    readonly sessionId: string;
    readonly enabled: boolean;
}

const EMPTY_SESSION_DRAFT: SessionDraft = {
    name: "",
    projectId: "",
    driverId: "",
    model: "",
    approval: "workspace-auto",
    prompt: "",
    toolProfile: "workspace",
    allowProjectMemory: false,
    allowCrossChannelSend: false,
    queueMode: "followup",
    maxPendingQueue: "20",
    queueDropPolicy: "drop_oldest",
};

const EMPTY_CHANNEL_DRAFT: ChannelDraft = {
    name: "",
    platform: "telegram",
    token: "",
    apiBaseUrl: "",
    outboundUrl: "",
    secret: "",
    homeserverUrl: "",
    userId: "",
    deviceId: "",
    accessToken: "",
    onebotMode: "reverse_ws",
    wsUrl: "",
    allowPrivateNetwork: true,
    selfId: "",
    dmPolicy: "pairing",
    groupPolicy: "disabled",
    newChatRouting: "auto_session",
    allowPairing: true,
    maxTurnsPerDay: "",
    maxTurnsPerSenderPerDay: "",
    maxTokensPerDay: "",
    maxTokensPerSenderPerDay: "",
    rateLimitMaxEvents: "",
    rateLimitWindowSec: "",
    debounceMs: "",
    sttUrl: "",
    sttModel: "",
    sttApiKey: "",
    sessionId: "",
    enabled: true,
};

const SESSION_SEARCH_INDEX: readonly SettingsSearchEntry<SessionSubTab>[] = [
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

const CHANNEL_SEARCH_INDEX: readonly SettingsSearchEntry<ChannelSubTab>[] = [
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

function cfgStr(cfg: JsonObject | undefined, ...keys: string[]): string {
    for (const k of keys) {
        const v = cfg?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
}

function cfgList(cfg: JsonObject | undefined, key: string): string[] {
    const v = cfg?.[key];
    return Array.isArray(v) ? (v as readonly unknown[]).map(String).filter(Boolean) : [];
}

function cfgNumStr(cfg: JsonObject | undefined, key: string): string {
    const v = cfg?.[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return String(Math.floor(v));
    if (typeof v === "string" && /^\d+$/u.test(v.trim())) return v.trim();
    return "";
}

function botToDraft(bot: BotRecord): ChannelDraft {
    const rawMode = cfgStr(bot.config, "mode", "wsMode");
    const wsUrl = cfgStr(bot.config, "wsUrl", "url");
    const onebotMode: "reverse_ws" | "forward_ws" =
        rawMode === "forward_ws" || (rawMode !== "reverse_ws" && Boolean(wsUrl))
            ? "forward_ws"
            : "reverse_ws";
    const fallbackPolicy = bot.config.allowAllChats === true ? "open" : "allowlist";
    const dmPolicy: ChannelDraft["dmPolicy"] =
        bot.config.dmPolicy === "open" ||
        bot.config.dmPolicy === "allowlist" ||
        bot.config.dmPolicy === "pairing" ||
        bot.config.dmPolicy === "blocklist" ||
        bot.config.dmPolicy === "disabled"
            ? bot.config.dmPolicy
            : fallbackPolicy;
    const groupPolicy: ChannelDraft["groupPolicy"] =
        bot.config.groupPolicy === "open" ||
        bot.config.groupPolicy === "allowlist" ||
        bot.config.groupPolicy === "blocklist" ||
        bot.config.groupPolicy === "disabled"
            ? bot.config.groupPolicy
            : bot.config.allowAllChats === true
              ? "open"
              : "disabled";
    const sessionId = cfgStr(bot.config, "sessionId", "defaultSessionId");
    const newChatRouting: ChannelDraft["newChatRouting"] =
        bot.config.newChatRouting === "manual_only" ||
        bot.config.newChatRouting === "shared_dm_session" ||
        bot.config.newChatRouting === "auto_session"
            ? bot.config.newChatRouting
            : sessionId
              ? "shared_dm_session"
              : "auto_session";
    return {
        name: bot.name,
        platform: bot.platform,
        token: "",
        apiBaseUrl: cfgStr(bot.config, "apiBaseUrl", "apiRoot"),
        outboundUrl: cfgStr(bot.config, "url", "webhookUrl", "outboundUrl"),
        secret: "",
        homeserverUrl: cfgStr(bot.config, "homeserverUrl", "homeserver", "url"),
        userId: cfgStr(bot.config, "userId", "matrixUserId"),
        deviceId: cfgStr(bot.config, "deviceId"),
        accessToken: "",
        onebotMode,
        wsUrl,
        allowPrivateNetwork: bot.config.allowPrivateNetwork === true,
        selfId: cfgStr(bot.config, "selfId", "self_id", "qq"),
        dmPolicy,
        groupPolicy,
        newChatRouting,
        allowPairing:
            typeof bot.config.allowPairing === "boolean"
                ? bot.config.allowPairing
                : cfgList(bot.config, "ownerUserIds").length === 0,
        maxTurnsPerDay: cfgNumStr(bot.config, "maxTurnsPerDay"),
        maxTurnsPerSenderPerDay: cfgNumStr(bot.config, "maxTurnsPerSenderPerDay"),
        maxTokensPerDay: cfgNumStr(bot.config, "maxTokensPerDay"),
        maxTokensPerSenderPerDay: cfgNumStr(bot.config, "maxTokensPerSenderPerDay"),
        rateLimitMaxEvents: cfgNumStr(bot.config, "rateLimitMaxEvents"),
        rateLimitWindowSec: (() => {
            const ms = bot.config.rateLimitWindowMs;
            return typeof ms === "number" && Number.isFinite(ms) && ms >= 1000
                ? String(Math.round(ms / 1000))
                : "";
        })(),
        debounceMs: cfgNumStr(bot.config, "debounceMs"),
        sttUrl: cfgStr(bot.config, "sttUrl"),
        sttModel: cfgStr(bot.config, "sttModel"),
        sttApiKey: "",
        sessionId,
        enabled: bot.enabled,
    };
}

function botDotStatus(bot: BotRecord): string {
    if (!bot.enabled) return "idle";
    if (bot.status === "error" || bot.lastError) return "failed";
    if (bot.status === "unconfigured") return "waiting";
    return "completed";
}

function platformLabel(platform: BotPlatform): string {
    if (platform === "telegram") return "Telegram";
    if (platform === "matrix") return "Matrix";
    if (platform === "onebot") return "OneBot v11";
    return "Webhook";
}

function chatTypeLabel(chatType: string | undefined, t: (k: string) => string): string {
    if (
        chatType === "group" ||
        chatType === "supergroup" ||
        chatType === "room" ||
        chatType === "channel"
    ) {
        return t("Group");
    }
    if (chatType === "dm" || chatType === "private") return t("Private Chat");
    return t("Chat");
}

function buildDirectWebhookUrl(id: string, info: BotEndpointInfo | null): string {
    const base =
        info?.directBaseUrl ||
        (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1");
    return `${base.replace(/\/+$/u, "")}/api/webhooks/${encodeURIComponent(id)}`;
}

function buildDirectOneBotWsUrl(id: string, info: BotEndpointInfo | null): string {
    if (info?.directWsBaseUrl) {
        return `${info.directWsBaseUrl.replace(/\/+$/u, "")}/api/ws/onebot/${encodeURIComponent(id)}`;
    }
    if (typeof window === "undefined") return `/api/ws/onebot/${encodeURIComponent(id)}`;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/api/ws/onebot/${encodeURIComponent(id)}`;
}

function normalizeSessionTab(raw?: string): SessionSubTab {
    return raw === "memory" ||
        raw === "capabilities" ||
        raw === "bindings" ||
        raw === "triggers" ||
        raw === "overview"
        ? raw
        : "overview";
}

function normalizeChannelTab(raw?: string): ChannelSubTab {
    return raw === "chats" ||
        raw === "access" ||
        raw === "limits" ||
        raw === "logs" ||
        raw === "connection"
        ? raw
        : "connection";
}

export function BotConfigModal({
    intent,
    onClose,
}: {
    readonly intent: BotConfigIntent;
    readonly onClose: () => void;
}) {
    const { client, notify } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    const slice = useHarnessSelector(
        (st) => ({
            projects: st.server.projects,
            drivers: st.server.drivers,
            sessions: st.server.sessions,
            threads: st.server.threads,
            channelRevision: st.server.channelRevision,
        }),
        (a, b) =>
            a.projects === b.projects &&
            a.drivers === b.drivers &&
            a.sessions === b.sessions &&
            a.threads === b.threads &&
            a.channelRevision === b.channelRevision,
    );

    const [bots, setBots] = useState<readonly BotRecord[]>([]);
    const [bindings, setBindings] = useState<readonly ChannelBinding[]>([]);
    const [profiles, setProfiles] = useState<readonly BotProfile[]>([]);
    const [allPairings, setAllPairings] = useState<readonly BotPairingChallenge[]>([]);
    const [triggers, setTriggers] = useState<readonly TriggerRecord[]>([]);
    const [endpointInfo, setEndpointInfo] = useState<BotEndpointInfo | null>(null);
    const [sessTab, setSessTab] = useState<SessionSubTab>(normalizeSessionTab(intent.subTab));
    const [chanTab, setChanTab] = useState<ChannelSubTab>(normalizeChannelTab(intent.subTab));
    const [sessDraft, setSessDraft] = useState<SessionDraft>(EMPTY_SESSION_DRAFT);
    const [sessBaseline, setSessBaseline] = useState<SessionDraft>(EMPTY_SESSION_DRAFT);
    const [chanDraft, setChanDraft] = useState<ChannelDraft>(EMPTY_CHANNEL_DRAFT);
    const [chanBaseline, setChanBaseline] = useState<ChannelDraft>(EMPTY_CHANNEL_DRAFT);
    const [testResult, setTestResult] = useState<BotTestResult | null>(null);
    const [testing, setTesting] = useState(false);
    const [savedNotice, setSavedNotice] = useState(false);
    const [outbox, setOutbox] = useState<readonly BotOutboxRecord[]>([]);
    const [outboxLoading, setOutboxLoading] = useState(false);
    const [outboxError, setOutboxError] = useState<string | null>(null);
    const [redeliveringId, setRedeliveringId] = useState<string | null>(null);
    const [principals, setPrincipals] = useState<readonly BotPrincipalRecord[]>([]);
    const [accessLoading, setAccessLoading] = useState(false);
    const [pairingFeedback, setPairingFeedback] = useState<string | null>(null);
    const [addBindOpen, setAddBindOpen] = useState(false);
    const [navStack, setNavStack] = useState<readonly BotConfigIntent[]>([]);
    const navStackRef = useRef(navStack);
    navStackRef.current = navStack;
    const internalNavRef = useRef(false);

    const navigateIntent = useCallback(
        (next: BotConfigIntent) => {
            const current: BotConfigIntent = {
                kind: intent.kind,
                id: intent.id,
                subTab: intent.kind === "session" ? sessTab : chanTab,
            };
            internalNavRef.current = true;
            setNavStack((prev) => [...prev.slice(-7), current]);
            client.setBotsIntent(next);
        },
        [client, intent.kind, intent.id, sessTab, chanTab],
    );

    const goBackIntent = useCallback(() => {
        const stack = navStackRef.current;
        if (stack.length === 0) return;
        const target = stack[stack.length - 1]!;
        internalNavRef.current = true;
        setNavStack(stack.slice(0, -1));
        client.setBotsIntent(target);
    }, [client]);

    const botsRef = useRef(bots);
    botsRef.current = bots;

    const projects = useMemo(
        () => Object.values(slice.projects).filter((p) => !p.isScratch),
        [slice.projects],
    );
    const drivers = useMemo(
        () => Object.values(slice.drivers).filter((d) => d.enabled),
        [slice.drivers],
    );
    const aliveSessions = useMemo(
        () =>
            Object.values(slice.sessions)
                .filter((s) => s.lifecycle === "alive")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        [slice.sessions],
    );
    const sessionTitles = useMemo(
        () => Object.fromEntries(aliveSessions.map((s) => [s.id, s.title])),
        [aliveSessions],
    );
    const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

    const reloadChannelState = useCallback(async () => {
        const [nextBots, nextBindings, nextPairings, nextProfiles, nextTriggers, epInfo] =
            await Promise.all([
                client.channels.listBots().catch(() => [] as BotRecord[]),
                client.channels.listBindings().catch(() => [] as ChannelBinding[]),
                client.channels.listPairings({}).catch(() => [] as BotPairingChallenge[]),
                client.channels.listProfiles().catch(() => [] as BotProfile[]),
                client.automation.listTriggers().catch(() => [] as TriggerRecord[]),
                client.channels.endpointInfo().catch(() => null),
            ]);
        setBots(nextBots);
        setBindings(nextBindings);
        setAllPairings(nextPairings);
        setProfiles(nextProfiles);
        setTriggers(nextTriggers);
        if (epInfo) setEndpointInfo(epInfo);
        return { nextBots, nextBindings };
    }, [client]);

    const loadOutbox = useCallback(
        async (botId: string) => {
            setOutboxLoading(true);
            setOutboxError(null);
            try {
                setOutbox(await client.channels.listOutbox({ botId, limit: 25 }));
            } catch (err) {
                setOutbox([]);
                setOutboxError(err instanceof Error ? err.message : String(err));
            } finally {
                setOutboxLoading(false);
            }
        },
        [client],
    );

    const loadAccessState = useCallback(
        async (botId: string) => {
            setAccessLoading(true);
            try {
                const [nextPairings, nextPrincipals] = await Promise.all([
                    client.channels.listPairings({}).catch(() => [] as BotPairingChallenge[]),
                    client.channels
                        .listPrincipals({ botId })
                        .catch(() => [] as BotPrincipalRecord[]),
                ]);
                setAllPairings(nextPairings);
                setPrincipals(nextPrincipals);
            } finally {
                setAccessLoading(false);
            }
        },
        [client],
    );

    // Sync modal tabs & hydrate drafts whenever intent changes
    useEffect(() => {
        let alive = true;
        if (internalNavRef.current) {
            internalNavRef.current = false;
        } else {
            setNavStack([]);
        }
        setSavedNotice(false);
        setTestResult(null);
        setPairingFeedback(null);
        setAddBindOpen(false);
        if (intent.kind === "session") {
            setSessTab(normalizeSessionTab(intent.subTab));
            if (intent.id === null) {
                const d = { ...EMPTY_SESSION_DRAFT, driverId: drivers[0]?.id ?? "" };
                setSessDraft(d);
                setSessBaseline(d);
                void reloadChannelState();
                return () => {
                    alive = false;
                };
            }
            const sid = intent.id;
            void Promise.all([
                reloadChannelState(),
                client.channels.getPersona({ sessionId: sid }).catch(() => null),
            ]).then(([{ nextBindings }, persona]) => {
                if (!alive) return;
                const sess = slice.sessions[sid];
                if (!sess) return;
                const proj = slice.projects[sess.projectId];
                const thread = sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined;
                const sp = persona?.policy;
                const sessBinds = nextBindings.filter((b) => b.sessionId === sid && b.enabled);
                const hasGroupBind = sessBinds.some(
                    (b) =>
                        b.chatType === "group" ||
                        b.chatType === "supergroup" ||
                        b.chatType === "room" ||
                        b.chatType === "channel",
                );
                const approval =
                    thread?.backing.kind === "owned"
                        ? (thread.backing.approvalProfile ?? "workspace-auto")
                        : "workspace-auto";
                const draft: SessionDraft = {
                    name: sess.title,
                    projectId: proj?.isScratch ? "" : sess.projectId,
                    driverId: thread?.driverInstanceId ?? "",
                    model: thread?.model ?? "",
                    approval,
                    prompt: persona?.systemPrompt ?? "",
                    toolProfile: sp?.toolProfile ?? (hasGroupBind ? "none" : "full"),
                    allowProjectMemory: sp?.allowProjectMemory === true,
                    allowCrossChannelSend:
                        sp?.allowCrossChannelSend ?? (!hasGroupBind && sessBinds.length > 0),
                    queueMode: sp?.queueMode ?? "followup",
                    maxPendingQueue: String(sp?.maxPendingQueue ?? 20),
                    queueDropPolicy: sp?.queueDropPolicy ?? "drop_oldest",
                };
                setSessDraft(draft);
                setSessBaseline(draft);
            });
        } else {
            setChanTab(normalizeChannelTab(intent.subTab));
            if (intent.id === null) {
                setChanDraft(EMPTY_CHANNEL_DRAFT);
                setChanBaseline(EMPTY_CHANNEL_DRAFT);
                setPrincipals([]);
                setOutbox([]);
                void reloadChannelState();
                return () => {
                    alive = false;
                };
            }
            const bid = intent.id;
            void Promise.all([reloadChannelState(), loadOutbox(bid), loadAccessState(bid)]).then(
                ([{ nextBots }]) => {
                    if (!alive) return;
                    const found = nextBots.find((b) => b.id === bid);
                    if (found) {
                        const d = botToDraft(found);
                        setChanDraft(d);
                        setChanBaseline(d);
                    }
                },
            );
        }
        return () => {
            alive = false;
        };
    }, [intent.kind, intent.id, intent.subTab]);

    // Auto-refresh on live channel ChangeBus revisions
    useEffect(() => {
        if (slice.channelRevision === 0) return;
        void reloadChannelState();
        if (intent.kind === "channel" && intent.id) {
            void loadAccessState(intent.id);
            void loadOutbox(intent.id);
        }
    }, [
        slice.channelRevision,
        intent.kind,
        intent.id,
        reloadChannelState,
        loadAccessState,
        loadOutbox,
    ]);

    const editingChannel =
        intent.kind === "channel" && intent.id ? botById.get(intent.id) : undefined;
    const editingSession =
        intent.kind === "session" && intent.id ? slice.sessions[intent.id] : undefined;

    const sessDirty = useMemo(
        () => JSON.stringify(sessDraft) !== JSON.stringify(sessBaseline),
        [sessDraft, sessBaseline],
    );
    const chanDirty = useMemo(
        () => JSON.stringify(chanDraft) !== JSON.stringify(chanBaseline),
        [chanDraft, chanBaseline],
    );

    // Sync server-mutated channel fields (e.g. allowPairing / groupPolicy) when form is clean
    useEffect(() => {
        if (!editingChannel || chanDirty) return;
        const synced = botToDraft(editingChannel);
        const effAllowPairing =
            typeof editingChannel.config.allowPairing === "boolean"
                ? editingChannel.config.allowPairing
                : !(
                      principals.some(
                          (p) => p.botId === editingChannel.id && p.role === "owner" && p.enabled,
                      ) || cfgList(editingChannel.config, "ownerUserIds").length > 0
                  );
        const next = { ...synced, allowPairing: effAllowPairing };
        setChanDraft(next);
        setChanBaseline(next);
    }, [editingChannel, principals, chanDirty]);

    const openChatAndClose = (sessionId: string) => {
        const sess = slice.sessions[sessionId];
        if (!sess) return;
        if (sess.activeThreadId) {
            void client.loadThreadTranscript(sess.activeThreadId).catch(() => {});
        }
        onClose();
        client.navigate({
            view: "chat",
            sessionId: sess.id,
            ...(sess.activeThreadId ? { threadId: sess.activeThreadId } : {}),
        });
    };

    const buildSessionPolicy = (d: SessionDraft): SessionBotPolicy => {
        const maxQ = Number.parseInt(d.maxPendingQueue.trim(), 10);
        return {
            toolProfile: d.toolProfile,
            allowProjectMemory: d.allowProjectMemory,
            allowCrossChannelSend: d.allowCrossChannelSend,
            queueMode: d.queueMode,
            maxPendingQueue: Number.isFinite(maxQ) && maxQ >= 1 ? Math.min(100, maxQ) : 20,
            queueDropPolicy: d.queueDropPolicy,
        };
    };

    const saveSession = () => {
        const name = sessDraft.name.trim();
        if (!name) return;
        const policy = buildSessionPolicy(sessDraft);
        void run(async () => {
            if (intent.id === null) {
                const projectId =
                    sessDraft.toolProfile !== "none" && sessDraft.projectId
                        ? sessDraft.projectId
                        : (await client.projects.openScratch()).id;
                const { session } = await client.sessions.create({
                    projectId,
                    title: name,
                    ...(sessDraft.driverId ? { driverInstanceId: sessDraft.driverId } : {}),
                    ...(sessDraft.model ? { model: sessDraft.model } : {}),
                    approvalProfile: sessDraft.approval,
                });
                await client.channels.setPersona({
                    sessionId: session.id,
                    name,
                    ...(sessDraft.prompt.trim() ? { systemPrompt: sessDraft.prompt.trim() } : {}),
                    policy,
                });
                setSessBaseline(sessDraft);
                setSavedNotice(true);
                client.setBotsIntent({ kind: "session", id: session.id, subTab: sessTab });
                return;
            }
            const sess = slice.sessions[intent.id];
            if (!sess) return;
            const proj = slice.projects[sess.projectId];
            const thread = sess.activeThreadId ? slice.threads[sess.activeThreadId] : undefined;
            if (name !== sess.title) {
                await client.sessions.update({ sessionId: sess.id, title: name });
            }
            const curProjectId = proj?.isScratch ? "" : sess.projectId;
            const targetProjectId = sessDraft.toolProfile === "none" ? "" : sessDraft.projectId;
            if (targetProjectId !== curProjectId) {
                const nextProjectId = targetProjectId || (await client.projects.openScratch()).id;
                await client.sessions.moveProject({ sessionId: sess.id, projectId: nextProjectId });
            }
            if (sessDraft.driverId && sessDraft.driverId !== thread?.driverInstanceId) {
                await client.sessions.switchDriver({
                    sessionId: sess.id,
                    targetDriverInstanceId: sessDraft.driverId,
                    ...(sessDraft.model ? { targetModel: sessDraft.model } : {}),
                });
            }
            const curApproval =
                thread?.backing.kind === "owned" ? thread.backing.approvalProfile : undefined;
            if (
                thread &&
                (sessDraft.model !== (thread.model ?? "") || sessDraft.approval !== curApproval)
            ) {
                await client.threads.setConfig({
                    threadId: thread.id,
                    ...(sessDraft.model ? { model: sessDraft.model } : {}),
                    approvalProfile: sessDraft.approval,
                });
            }
            await client.channels.setPersona({
                sessionId: sess.id,
                name,
                systemPrompt: sessDraft.prompt.trim(),
                policy,
            });
            setSessBaseline(sessDraft);
            setSavedNotice(true);
        });
    };

    const deleteSession = (sessionId: string) => {
        void run(async () => {
            await client.sessions.delete({ sessionId });
            onClose();
        });
    };

    const buildChannelConfig = (draft: ChannelDraft, existingConfig?: JsonObject): JsonObject => {
        const cfg: Record<string, JsonValue> = existingConfig ? { ...existingConfig } : {};
        for (const k of [
            "apiBaseUrl",
            "homeserverUrl",
            "userId",
            "deviceId",
            "mode",
            "wsUrl",
            "allowPrivateNetwork",
            "selfId",
            "url",
            "dmPolicy",
            "groupPolicy",
            "newChatRouting",
            "allowPairing",
            "maxTurnsPerDay",
            "maxTurnsPerSenderPerDay",
            "debounceMs",
            "sessionId",
        ]) {
            delete cfg[k];
        }
        if (draft.platform === "telegram") {
            if (draft.token.trim()) cfg.botTokenRef = draft.token.trim();
            if (draft.apiBaseUrl.trim()) cfg.apiBaseUrl = draft.apiBaseUrl.trim();
        } else if (draft.platform === "matrix") {
            if (draft.homeserverUrl.trim()) cfg.homeserverUrl = draft.homeserverUrl.trim();
            if (draft.userId.trim()) cfg.userId = draft.userId.trim();
            if (draft.deviceId.trim()) cfg.deviceId = draft.deviceId.trim();
            if (draft.accessToken.trim()) cfg.accessTokenRef = draft.accessToken.trim();
        } else if (draft.platform === "onebot") {
            cfg.mode = draft.onebotMode;
            if (draft.onebotMode === "forward_ws" && draft.wsUrl.trim()) {
                cfg.wsUrl = draft.wsUrl.trim();
            }
            if (draft.onebotMode === "forward_ws" && draft.allowPrivateNetwork) {
                cfg.allowPrivateNetwork = true;
            }
            if (draft.selfId.trim()) cfg.selfId = draft.selfId.trim();
            if (draft.accessToken.trim()) cfg.accessTokenRef = draft.accessToken.trim();
        } else {
            if (draft.outboundUrl.trim()) cfg.url = draft.outboundUrl.trim();
            if (draft.secret.trim()) cfg.secretRef = draft.secret.trim();
        }
        cfg.dmPolicy = draft.dmPolicy;
        cfg.groupPolicy = draft.groupPolicy;
        cfg.newChatRouting = draft.newChatRouting;
        cfg.allowPairing = draft.allowPairing;
        const botQuota = Number.parseInt(draft.maxTurnsPerDay.trim(), 10);
        if (Number.isFinite(botQuota) && botQuota >= 1) cfg.maxTurnsPerDay = botQuota;
        else delete cfg.maxTurnsPerDay;
        const senderQuota = Number.parseInt(draft.maxTurnsPerSenderPerDay.trim(), 10);
        if (Number.isFinite(senderQuota) && senderQuota >= 1) {
            cfg.maxTurnsPerSenderPerDay = senderQuota;
        } else delete cfg.maxTurnsPerSenderPerDay;
        const botTokQuota = Number.parseInt(draft.maxTokensPerDay.trim(), 10);
        if (Number.isFinite(botTokQuota) && botTokQuota >= 1) cfg.maxTokensPerDay = botTokQuota;
        else delete cfg.maxTokensPerDay;
        const senderTokQuota = Number.parseInt(draft.maxTokensPerSenderPerDay.trim(), 10);
        if (Number.isFinite(senderTokQuota) && senderTokQuota >= 1) {
            cfg.maxTokensPerSenderPerDay = senderTokQuota;
        } else delete cfg.maxTokensPerSenderPerDay;
        const rlMax = Number.parseInt(draft.rateLimitMaxEvents.trim(), 10);
        if (Number.isFinite(rlMax) && rlMax >= 1) cfg.rateLimitMaxEvents = rlMax;
        else delete cfg.rateLimitMaxEvents;
        const rlWinSec = Number.parseInt(draft.rateLimitWindowSec.trim(), 10);
        if (Number.isFinite(rlWinSec) && rlWinSec >= 1) cfg.rateLimitWindowMs = rlWinSec * 1000;
        else delete cfg.rateLimitWindowMs;
        const debounce = Number.parseInt(draft.debounceMs.trim(), 10);
        if (Number.isFinite(debounce) && debounce >= 0) cfg.debounceMs = debounce;
        else delete cfg.debounceMs;
        if (draft.sttUrl.trim()) cfg.sttUrl = draft.sttUrl.trim();
        else delete cfg.sttUrl;
        if (draft.sttModel.trim()) cfg.sttModel = draft.sttModel.trim();
        else delete cfg.sttModel;
        if (draft.sttApiKey.trim()) cfg.sttApiKeyRef = draft.sttApiKey.trim();
        if (draft.newChatRouting === "shared_dm_session" && draft.sessionId) {
            cfg.sessionId = draft.sessionId;
        }
        return cfg;
    };

    const saveChannel = () => {
        const name = chanDraft.name.trim();
        if (!name) return;
        void run(async () => {
            const currentBot = intent.id ? botById.get(intent.id) : undefined;
            const config = buildChannelConfig(chanDraft, currentBot?.config);
            if (intent.id === null) {
                const created = await client.channels.createBot({
                    name,
                    platform: chanDraft.platform,
                    enabled: chanDraft.enabled,
                    config,
                });
                const nextDraft = {
                    ...chanDraft,
                    token: "",
                    secret: "",
                    accessToken: "",
                    sttApiKey: "",
                };
                await reloadChannelState();
                setChanDraft(nextDraft);
                setChanBaseline(nextDraft);
                setSavedNotice(true);
                client.setBotsIntent({ kind: "channel", id: created.id, subTab: chanTab });
                return;
            }
            await client.channels.updateBot({
                botId: intent.id,
                name,
                enabled: chanDraft.enabled,
                config,
            });
            const nextDraft = {
                ...chanDraft,
                token: "",
                secret: "",
                accessToken: "",
                sttApiKey: "",
            };
            await reloadChannelState();
            setChanDraft(nextDraft);
            setChanBaseline(nextDraft);
            setSavedNotice(true);
        });
    };

    const patchBotConfig = (
        bot: BotRecord,
        mutator: (cfg: Record<string, JsonValue>) => void,
        toast?: string,
    ) => {
        void run(async () => {
            const latest = botsRef.current.find((b) => b.id === bot.id) ?? bot;
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            mutator(nextCfg);
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([reloadChannelState(), loadAccessState(latest.id)]);
        }, toast);
    };

    const toggleBlockedChat = (bot: BotRecord, chatId: string, block: boolean) => {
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
    };

    const countOwners = (bot: BotRecord): Set<string> => {
        const latest = botsRef.current.find((b) => b.id === bot.id) ?? bot;
        const set = new Set<string>(cfgList(latest.config, "ownerUserIds"));
        for (const p of principals) {
            if (p.botId === latest.id && p.enabled && p.role === "owner") {
                set.add(p.platformUserId);
            }
        }
        return set;
    };

    const upsertPersonStatus = (
        bot: BotRecord,
        userId: string,
        status: BotPrincipalRole | "blocked",
    ) => {
        const ownerSet = countOwners(bot);
        if (status !== "owner" && ownerSet.has(userId) && ownerSet.size <= 1) {
            notify(t("Cannot demote or block the sole Owner of this channel."), "error");
            return;
        }
        void run(async () => {
            const latest = botsRef.current.find((b) => b.id === bot.id) ?? bot;
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            const owners = new Set(cfgList(nextCfg, "ownerUserIds"));
            const allowed = new Set(cfgList(nextCfg, "allowedUserIds"));
            const blocked = new Set(cfgList(nextCfg, "blockedUserIds"));
            owners.delete(userId);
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
            nextCfg.ownerUserIds = Array.from(owners);
            nextCfg.allowedUserIds = Array.from(allowed);
            nextCfg.blockedUserIds = Array.from(blocked);
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([reloadChannelState(), loadAccessState(latest.id)]);
        }, t("Updated user access"));
    };

    const removePerson = (
        bot: BotRecord,
        person: { readonly userId: string; readonly principalId?: string },
    ) => {
        const ownerSet = countOwners(bot);
        if (ownerSet.has(person.userId) && ownerSet.size <= 1) {
            notify(t("Cannot remove the sole Owner of this channel."), "error");
            return;
        }
        void run(async () => {
            const latest = botsRef.current.find((b) => b.id === bot.id) ?? bot;
            if (person.principalId) {
                await client.channels.deletePrincipal({ principalId: person.principalId });
            }
            const nextCfg: Record<string, JsonValue> = { ...latest.config };
            for (const key of ["ownerUserIds", "allowedUserIds", "blockedUserIds"] as const) {
                nextCfg[key] = cfgList(nextCfg, key).filter((id) => id !== person.userId);
            }
            await client.channels.updateBot({ botId: latest.id, config: nextCfg });
            await Promise.all([reloadChannelState(), loadAccessState(latest.id)]);
        });
    };

    const updateBindingField = (
        bindingId: string,
        patch: {
            readonly sessionId?: string;
            readonly chatType?: ChannelChatType;
            readonly replyMode?: ChannelReplyMode;
            readonly inboundEnabled?: boolean;
            readonly outboundEnabled?: boolean;
            readonly profileId?: string | null;
            readonly policy?: BindingPolicy;
        },
    ) => {
        void run(async () => {
            await client.channels.updateBinding({ bindingId, ...patch });
            await reloadChannelState();
        }, t("Saved"));
    };

    const removeBinding = (bindingId: string) => {
        void run(async () => {
            await client.channels.deleteBinding({ bindingId });
            await reloadChannelState();
        });
    };

    const deleteChannel = (botId: string) => {
        void run(async () => {
            await client.channels.deleteBot({ botId });
            onClose();
        });
    };

    const testChannel = (botId: string) => {
        setTesting(true);
        setTestResult(null);
        void run(async () => {
            try {
                const res = await client.channels.testBot({ botId });
                setTestResult(res);
                await reloadChannelState();
            } finally {
                setTesting(false);
            }
        });
    };

    const redeliverEntry = (botId: string, outboxId: string) => {
        if (redeliveringId === outboxId) return;
        setRedeliveringId(outboxId);
        void run(async () => {
            try {
                await client.channels.redeliverOutbox({ outboxId });
                await Promise.all([loadOutbox(botId), reloadChannelState()]);
            } finally {
                setRedeliveringId(null);
            }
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
            if (!res.ok) {
                setPairingFeedback(res.error ?? t("Invalid or expired pairing code"));
            } else {
                setPairingFeedback(
                    t("Approved {user} as {role}", {
                        user: res.principal?.displayName || res.principal?.platformUserId || clean,
                        role: res.principal?.role ?? role,
                    }),
                );
            }
            await Promise.all([loadAccessState(botId), reloadChannelState()]);
        });
    };

    const revokePairingCode = (botId: string, code: string) => {
        void run(async () => {
            await client.channels.revokePairing({ code });
            await loadAccessState(botId);
        });
    };

    const selectedDriver = useMemo(
        () => drivers.find((d) => d.id === sessDraft.driverId),
        [drivers, sessDraft.driverId],
    );
    const modelOptions = useMemo<SelectMenuOption<string>[]>(() => {
        const list = collectDriverModels(selectedDriver);
        return [
            { value: "", label: t("Driver default") },
            ...list.map((m) => ({ value: m.id, label: m.name?.trim() || m.id })),
        ];
    }, [selectedDriver, t]);
    const projectOptions = useMemo<SelectMenuOption<string>[]>(
        () => [
            { value: "", label: t("Auto (Scratch)") },
            ...projects.map((p) => ({ value: p.id, label: p.name })),
        ],
        [projects, t],
    );
    const driverOptions = useMemo<SelectMenuOption<string>[]>(
        () => drivers.map((d) => ({ value: d.id, label: d.name })),
        [drivers],
    );
    const approvalOptions = useMemo<SelectMenuOption<ApprovalProfile>[]>(
        () => [
            {
                value: "workspace-auto",
                label: `${formatApprovalProfileLabel("workspace-auto")} (${t("Recommended")})`,
            },
            { value: "ask", label: formatApprovalProfileLabel("ask") },
            { value: "plan", label: formatApprovalProfileLabel("plan") },
            { value: "auto", label: formatApprovalProfileLabel("auto") },
        ],
        [t],
    );
    const sessionChoices = useMemo<SelectMenuOption<string>[]>(
        () =>
            aliveSessions.map((s) => {
                const p = slice.projects[s.projectId];
                const suffix = p ? (p.isScratch ? "Scratch" : p.name) : "";
                return { value: s.id, label: suffix ? `${s.title} (${suffix})` : s.title };
            }),
        [aliveSessions, slice.projects],
    );
    const defaultSessionOptions = useMemo<SelectMenuOption<string>[]>(
        () => [{ value: "", label: t("Auto-create new session") }, ...sessionChoices],
        [sessionChoices, t],
    );
    const replyModeOptions = useMemo<SelectMenuOption<ChannelReplyMode>[]>(
        () => [
            { value: "explicit_only", label: t("Explicit tool calls only") },
            { value: "fallback", label: t("Fallback (auto reply if no channel tool call)") },
            { value: "auto", label: t("Always auto-reply") },
        ],
        [t],
    );

    const channelPairings = useMemo(
        () => (editingChannel ? allPairings.filter((p) => p.botId === editingChannel.id) : []),
        [allPairings, editingChannel],
    );
    const channelBindings = useMemo(
        () => (editingChannel ? bindings.filter((b) => b.botId === editingChannel.id) : []),
        [bindings, editingChannel],
    );
    const sessionBindings = useMemo(
        () => (editingSession ? bindings.filter((b) => b.sessionId === editingSession.id) : []),
        [bindings, editingSession],
    );
    const sessionTriggersCount = useMemo(
        () =>
            editingSession ? triggers.filter((tr) => tr.sessionId === editingSession.id).length : 0,
        [triggers, editingSession],
    );
    const hasConfiguredOwner =
        principals.some((p) => p.role === "owner" && p.enabled) ||
        (editingChannel ? cfgList(editingChannel.config, "ownerUserIds").length > 0 : false);

    const sessionTabs = useMemo<readonly SettingsTabDef<SessionSubTab>[]>(
        () => [
            { id: "overview", label: t("Overview & Persona") },
            ...(editingSession ? [{ id: "memory" as const, label: t("Session Memory") }] : []),
            { id: "capabilities", label: t("Capabilities & Queue") },
            ...(editingSession
                ? [
                      {
                          id: "bindings" as const,
                          label: t("Bound Channels"),
                          badge: sessionBindings.length,
                      },
                      {
                          id: "triggers" as const,
                          label: t("Scheduled Triggers"),
                          badge: sessionTriggersCount,
                      },
                  ]
                : []),
        ],
        [t, editingSession, sessionBindings.length, sessionTriggersCount],
    );

    const channelTabs = useMemo<readonly SettingsTabDef<ChannelSubTab>[]>(
        () => [
            { id: "connection", label: t("Connection & Security") },
            ...(editingChannel
                ? [
                      {
                          id: "chats" as const,
                          label: t("Groups & Friends"),
                          badge: channelBindings.length,
                      },
                      {
                          id: "access" as const,
                          label: t("People & Access"),
                          badge: channelPairings.length || undefined,
                      },
                      { id: "limits" as const, label: t("Quotas & Voice STT") },
                      { id: "logs" as const, label: t("Audit & Outbox") },
                  ]
                : []),
        ],
        [t, editingChannel, channelBindings.length, channelPairings.length],
    );

    const editingSessionProject = editingSession
        ? slice.projects[editingSession.projectId]
        : undefined;
    const editingSessionNonScratchProject =
        editingSessionProject && !editingSessionProject.isScratch
            ? editingSessionProject.name
            : undefined;
    const editingSessionHasGroupBinding = sessionBindings.some(
        (b) =>
            b.enabled &&
            (b.chatType === "group" ||
                b.chatType === "supergroup" ||
                b.chatType === "room" ||
                b.chatType === "channel" ||
                b.chatType === "unknown"),
    );

    const modalTitle =
        intent.kind === "session"
            ? editingSession
                ? `${t("Bot Settings")} · ${editingSession.title}`
                : t("New Session")
            : editingChannel
              ? `${platformLabel(editingChannel.platform)} · ${editingChannel.name}`
              : t("New Channel");

    return (
        <Dialog
            open
            bare
            size="xl"
            title={modalTitle}
            onClose={onClose}
            className={overlays.settingsDialog}
            testId="bot-config-modal"
        >
            {intent.kind === "session" ? (
                <BotsSettingsChrome
                    key={editingSession?.id ?? "new-session"}
                    title={modalTitle}
                    headerActions={
                        editingSession && (
                            <Btn
                                variant="secondary"
                                size="xs"
                                icon={<MessageSquareIcon size={12} />}
                                onClick={() => openChatAndClose(editingSession.id)}
                            >
                                {t("Open Chat")}
                            </Btn>
                        )
                    }
                    tabs={sessionTabs}
                    activeTab={sessTab}
                    onSelectTab={setSessTab}
                    searchIndex={SESSION_SEARCH_INDEX}
                    searchPlaceholder={t("Search session settings...")}
                    onBack={navStack.length > 0 ? goBackIntent : undefined}
                    onClose={onClose}
                    footer={
                        <>
                            <div className={shell.botsInlineRow}>
                                <Btn
                                    variant="primary"
                                    size="sm"
                                    disabled={!sessDraft.name.trim()}
                                    onClick={saveSession}
                                >
                                    {t(editingSession ? "Save" : "Create")}
                                </Btn>
                                {sessDirty && (
                                    <span className={shell.botsUnsaved}>
                                        {t("Unsaved changes")}
                                    </span>
                                )}
                                {savedNotice && !sessDirty && (
                                    <span className={shell.botsSaved}>{t("Saved")}</span>
                                )}
                            </div>
                            {editingSession && (
                                <ConfirmButton
                                    variant="danger"
                                    size="xs"
                                    icon={<TrashIcon size={12} />}
                                    label={t("Delete Session")}
                                    onConfirm={() => deleteSession(editingSession.id)}
                                />
                            )}
                        </>
                    }
                >
                    {sessTab === "overview" && (
                        <>
                            <div className={shell.botsFormGrid}>
                                <Field
                                    label={t("Name")}
                                    hint={t("Display name shown in the Bots list and sidebar.")}
                                >
                                    <Input
                                        value={sessDraft.name}
                                        placeholder={t("Release Monitor Bot")}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, name: e.target.value }));
                                        }}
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
                                                ...profiles.map((p) => ({
                                                    value: p.id,
                                                    label: p.name,
                                                })),
                                            ]}
                                            onChange={(pid) => {
                                                const prof = profiles.find((x) => x.id === pid);
                                                if (!prof) return;
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({
                                                    ...p,
                                                    prompt: prof.systemPrompt ?? p.prompt,
                                                }));
                                            }}
                                        />
                                    </Field>
                                )}
                                <Field label={t("Driver")}>
                                    <SelectMenu
                                        value={sessDraft.driverId}
                                        options={driverOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({
                                                ...p,
                                                driverId: v,
                                                model: "",
                                            }));
                                        }}
                                    />
                                </Field>
                                <Field label={t("Default Model")}>
                                    <SelectMenu
                                        value={sessDraft.model}
                                        options={modelOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, model: v }));
                                        }}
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
                                        value={sessDraft.prompt}
                                        placeholder={t(
                                            "You are an autonomous assistant monitoring repository health...",
                                        )}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, prompt: e.target.value }));
                                        }}
                                    />
                                </Field>
                                <span className={`${shell.botsFlatMeta} h-mono`}>
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: sessDraft.prompt.length,
                                        tokens: Math.ceil(sessDraft.prompt.length / 4),
                                    })}
                                </span>
                            </div>
                        </>
                    )}

                    {sessTab === "memory" && editingSession && (
                        <SessionMemoryPanel
                            key={editingSession.id}
                            sessionId={editingSession.id}
                            memoryScopeId={editingSession.memoryScopeId}
                            projectName={
                                editingSessionHasGroupBinding
                                    ? undefined
                                    : editingSessionNonScratchProject
                            }
                            allowProjectMemory={sessDraft.allowProjectMemory}
                            onToggleAllowProjectMemory={(next) => {
                                setSessDraft((p) => ({ ...p, allowProjectMemory: next }));
                                setSessBaseline((p) => ({ ...p, allowProjectMemory: next }));
                                void run(async () => {
                                    await client.channels.setPersona({
                                        sessionId: editingSession.id,
                                        name: sessDraft.name.trim() || editingSession.title,
                                        policy: {
                                            ...buildSessionPolicy(sessDraft),
                                            allowProjectMemory: next,
                                        },
                                    });
                                }, t("Saved"));
                            }}
                        />
                    )}

                    {sessTab === "capabilities" && (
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
                                            className={`${shell.botsCapCard}${sessDraft.toolProfile === card.id ? ` ${shell.botsCapCardActive}` : ""}`}
                                            onClick={() => {
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({
                                                    ...p,
                                                    toolProfile: card.id,
                                                }));
                                            }}
                                        >
                                            <span className={shell.botsFlatTitle}>
                                                {t(card.title)}
                                            </span>
                                            <span className={shell.botsFlatMeta}>
                                                {t(card.desc)}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className={shell.botsFormGrid}>
                                <Field label={t("Permission Profile")}>
                                    <SelectMenu
                                        value={sessDraft.approval}
                                        options={approvalOptions}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({ ...p, approval: v }));
                                        }}
                                    />
                                </Field>
                                {sessDraft.toolProfile !== "none" && (
                                    <Field
                                        label={t("Workspace")}
                                        hint={t(
                                            "Project directory accessible to this bot session.",
                                        )}
                                    >
                                        <SelectMenu
                                            value={sessDraft.projectId}
                                            options={projectOptions}
                                            onChange={(v) => {
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({ ...p, projectId: v }));
                                            }}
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
                                        checked={sessDraft.allowCrossChannelSend}
                                        label={t("Allow cross-binding send")}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setSessDraft((p) => ({
                                                ...p,
                                                allowCrossChannelSend: v,
                                            }));
                                        }}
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
                                            value={sessDraft.queueMode}
                                            options={[
                                                {
                                                    value: "followup",
                                                    label: t("Queue sequentially (Recommended)"),
                                                },
                                                {
                                                    value: "steer",
                                                    label: t("Steer same-chat turn"),
                                                },
                                                {
                                                    value: "interrupt",
                                                    label: t("Interrupt active turn"),
                                                },
                                            ]}
                                            onChange={(v) => {
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({
                                                    ...p,
                                                    queueMode: v as SessionDraft["queueMode"],
                                                }));
                                            }}
                                        />
                                    </Field>
                                    <Field label={t("Max Pending Queue")}>
                                        <Input
                                            type="number"
                                            min={1}
                                            max={100}
                                            dir="ltr"
                                            value={sessDraft.maxPendingQueue}
                                            onChange={(e) => {
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({
                                                    ...p,
                                                    maxPendingQueue: e.target.value,
                                                }));
                                            }}
                                        />
                                    </Field>
                                    <Field label={t("Overflow Strategy")}>
                                        <SelectMenu
                                            value={sessDraft.queueDropPolicy}
                                            options={[
                                                {
                                                    value: "drop_oldest",
                                                    label: t("Drop oldest queued"),
                                                },
                                                {
                                                    value: "drop_newest",
                                                    label: t("Reject new when full"),
                                                },
                                            ]}
                                            onChange={(v) => {
                                                setSavedNotice(false);
                                                setSessDraft((p) => ({
                                                    ...p,
                                                    queueDropPolicy:
                                                        v as SessionDraft["queueDropPolicy"],
                                                }));
                                            }}
                                        />
                                    </Field>
                                </div>
                            </div>
                        </>
                    )}

                    {sessTab === "bindings" && editingSession && (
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
                                        await reloadChannelState();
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
                                                        <Tag>
                                                            {ch
                                                                ? platformLabel(ch.platform)
                                                                : b.botId}
                                                        </Tag>
                                                        <span className={shell.botsFlatTitle}>
                                                            {ch?.name ?? b.botId}
                                                        </span>
                                                        <Tag variant="blue">
                                                            {chatTypeLabel(b.chatType, t)}
                                                        </Tag>
                                                        <span
                                                            className={`${shell.botsFlatMeta} h-mono`}
                                                        >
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
                                                                    navigateIntent({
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
                                                <div className={shell.botsBindRow}>
                                                    <div className={shell.botsBindSelect}>
                                                        <SelectMenu
                                                            value={b.replyMode ?? "explicit_only"}
                                                            options={replyModeOptions}
                                                            onChange={(v) =>
                                                                updateBindingField(b.id, {
                                                                    replyMode: v,
                                                                })
                                                            }
                                                        />
                                                    </div>
                                                </div>
                                                <BindingPolicyEditor
                                                    key={`${b.id}:${b.bindingVersion ?? 1}`}
                                                    binding={b}
                                                    platform={ch?.platform}
                                                    profiles={profiles}
                                                    onSave={(patch) =>
                                                        updateBindingField(b.id, patch)
                                                    }
                                                />
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    )}

                    {sessTab === "triggers" && editingSession && (
                        <BotTriggersPanel
                            sessionId={editingSession.id}
                            bindings={sessionBindings}
                        />
                    )}
                </BotsSettingsChrome>
            ) : (
                <BotsSettingsChrome
                    key={editingChannel?.id ?? "new-channel"}
                    title={modalTitle}
                    headerActions={
                        editingChannel && (
                            <Btn
                                variant="secondary"
                                size="xs"
                                disabled={testing}
                                onClick={() => testChannel(editingChannel.id)}
                            >
                                {t(testing ? "Testing..." : "Test Connection")}
                            </Btn>
                        )
                    }
                    tabs={channelTabs}
                    activeTab={chanTab}
                    onSelectTab={setChanTab}
                    searchIndex={CHANNEL_SEARCH_INDEX}
                    searchPlaceholder={t("Search channel settings...")}
                    onBack={navStack.length > 0 ? goBackIntent : undefined}
                    onClose={onClose}
                    footer={
                        <>
                            <div className={shell.botsInlineRow}>
                                <Btn
                                    variant="primary"
                                    size="sm"
                                    disabled={!chanDraft.name.trim()}
                                    onClick={saveChannel}
                                >
                                    {t(editingChannel ? "Save" : "Create")}
                                </Btn>
                                {chanDirty && (
                                    <span className={shell.botsUnsaved}>
                                        {t("Unsaved changes")}
                                    </span>
                                )}
                                {savedNotice && !chanDirty && (
                                    <span className={shell.botsSaved}>{t("Saved")}</span>
                                )}
                            </div>
                            {editingChannel && (
                                <ConfirmButton
                                    variant="danger"
                                    size="xs"
                                    icon={<TrashIcon size={12} />}
                                    label={t("Delete Channel")}
                                    onConfirm={() => deleteChannel(editingChannel.id)}
                                />
                            )}
                        </>
                    }
                >
                    {testResult && (
                        <div className={testResult.ok ? shell.botsTestOk : shell.botsTestFail}>
                            {testResult.detail}
                        </div>
                    )}

                    {chanTab === "connection" && (
                        <>
                            <div className={shell.botsFormGrid}>
                                <Field label={t("Name")}>
                                    <Input
                                        value={chanDraft.name}
                                        placeholder={platformLabel(chanDraft.platform)}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({ ...p, name: e.target.value }));
                                        }}
                                    />
                                </Field>
                                <Field label={t("Platform")}>
                                    <SelectMenu
                                        value={chanDraft.platform}
                                        disabled={Boolean(editingChannel)}
                                        options={[
                                            { value: "telegram", label: "Telegram" },
                                            { value: "matrix", label: "Matrix (E2EE)" },
                                            { value: "onebot", label: "OneBot v11 (QQ)" },
                                            { value: "webhook", label: "HTTP Webhook" },
                                        ]}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({
                                                ...p,
                                                platform: v as BotPlatform,
                                            }));
                                        }}
                                    />
                                </Field>
                                <Field label={t("Enable channel")}>
                                    <Switch
                                        checked={chanDraft.enabled}
                                        label={t("Enable channel")}
                                        onChange={(v) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({ ...p, enabled: v }));
                                        }}
                                    />
                                </Field>

                                {chanDraft.platform === "telegram" && (
                                    <>
                                        <Field label={t("Bot Token")}>
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.token}
                                                placeholder={
                                                    editingChannel
                                                        ? cfgStr(
                                                              editingChannel.config,
                                                              "botTokenRef",
                                                          ) || t("Leave blank to keep current")
                                                        : "123456:ABC..."
                                                }
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        token: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label={t("API Base URL (optional)")}>
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.apiBaseUrl}
                                                placeholder="https://api.telegram.org"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        apiBaseUrl: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                )}

                                {chanDraft.platform === "matrix" && (
                                    <>
                                        <Field label="Homeserver URL">
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.homeserverUrl}
                                                placeholder="https://matrix.org"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        homeserverUrl: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label="Access Token">
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.accessToken}
                                                placeholder={
                                                    editingChannel
                                                        ? t("Leave blank to keep current")
                                                        : "syt_..."
                                                }
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        accessToken: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label="Matrix User ID">
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.userId}
                                                placeholder="@bot:matrix.org"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        userId: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label="Device ID">
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.deviceId}
                                                placeholder={t("Auto-detected")}
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        deviceId: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                )}

                                {chanDraft.platform === "onebot" && (
                                    <>
                                        <Field label={t("Connection Mode")}>
                                            <SelectMenu
                                                value={chanDraft.onebotMode}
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
                                                onChange={(v) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        onebotMode: v as
                                                            "reverse_ws" | "forward_ws",
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        {chanDraft.onebotMode === "forward_ws" && (
                                            <>
                                                <Field label="OneBot WS URL">
                                                    <Input
                                                        dir="ltr"
                                                        value={chanDraft.wsUrl}
                                                        placeholder="ws://127.0.0.1:3001"
                                                        onChange={(e) => {
                                                            setSavedNotice(false);
                                                            setChanDraft((p) => ({
                                                                ...p,
                                                                wsUrl: e.target.value,
                                                            }));
                                                        }}
                                                    />
                                                </Field>
                                                <Field label={t("Allow Local / Private WS")}>
                                                    <Switch
                                                        checked={chanDraft.allowPrivateNetwork}
                                                        label={t("Allow private network")}
                                                        onChange={(v) => {
                                                            setSavedNotice(false);
                                                            setChanDraft((p) => ({
                                                                ...p,
                                                                allowPrivateNetwork: v,
                                                            }));
                                                        }}
                                                    />
                                                </Field>
                                            </>
                                        )}
                                        <Field label="Access Token">
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.accessToken}
                                                placeholder={t("Leave blank to keep current")}
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        accessToken: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label="Self ID (QQ)">
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.selfId}
                                                placeholder="123456789"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        selfId: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                )}

                                {chanDraft.platform === "webhook" && (
                                    <>
                                        <Field label={t("Outbound Webhook URL")}>
                                            <Input
                                                dir="ltr"
                                                value={chanDraft.outboundUrl}
                                                placeholder="https://example.com/hook"
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        outboundUrl: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                        <Field label={t("Webhook Secret")}>
                                            <Input
                                                type="password"
                                                dir="ltr"
                                                value={chanDraft.secret}
                                                placeholder={t("Leave blank to keep current")}
                                                onChange={(e) => {
                                                    setSavedNotice(false);
                                                    setChanDraft((p) => ({
                                                        ...p,
                                                        secret: e.target.value,
                                                    }));
                                                }}
                                            />
                                        </Field>
                                    </>
                                )}
                            </div>

                            {editingChannel && editingChannel.platform === "webhook" && (
                                <div className={shell.botsInlineRow}>
                                    <span className={shell.botsSectionLabel}>
                                        {t("Inbound Webhook URL")}
                                    </span>
                                    <code className={shell.botsMonoUrl} dir="ltr">
                                        {buildDirectWebhookUrl(editingChannel.id, endpointInfo)}
                                    </code>
                                    <CopyButton
                                        text={buildDirectWebhookUrl(
                                            editingChannel.id,
                                            endpointInfo,
                                        )}
                                        label={t("Copy URL")}
                                    />
                                </div>
                            )}

                            {editingChannel &&
                                editingChannel.platform === "onebot" &&
                                chanDraft.onebotMode === "reverse_ws" && (
                                    <div className={shell.botsInlineRow}>
                                        <span className={shell.botsSectionLabel}>
                                            {t("Reverse WS Endpoint")}
                                        </span>
                                        <code className={shell.botsMonoUrl} dir="ltr">
                                            {buildDirectOneBotWsUrl(
                                                editingChannel.id,
                                                endpointInfo,
                                            )}
                                        </code>
                                        <CopyButton
                                            text={buildDirectOneBotWsUrl(
                                                editingChannel.id,
                                                endpointInfo,
                                            )}
                                            label={t("Copy URL")}
                                        />
                                    </div>
                                )}

                            {editingChannel && editingChannel.platform === "matrix" && (
                                <MatrixE2eePanel
                                    botId={editingChannel.id}
                                    channelRevision={slice.channelRevision}
                                />
                            )}
                        </>
                    )}

                    {chanTab === "chats" && editingChannel && (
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
                            onUpdateBinding={updateBindingField}
                            onDeleteBinding={removeBinding}
                            onOpenSession={(sid) =>
                                navigateIntent({
                                    kind: "session",
                                    id: sid,
                                    subTab: "overview",
                                })
                            }
                            onOpenChat={openChatAndClose}
                            onReload={async () => {
                                await reloadChannelState();
                            }}
                        />
                    )}

                    {chanTab === "access" && editingChannel && (
                        <ChannelPeoplePanel
                            key={editingChannel.id}
                            bot={editingChannel}
                            principals={principals}
                            pairings={channelPairings}
                            accessLoading={accessLoading}
                            pairingFeedback={pairingFeedback}
                            hasConfiguredOwner={hasConfiguredOwner}
                            dmPolicy={chanDraft.dmPolicy}
                            groupPolicy={chanDraft.groupPolicy}
                            newChatRouting={chanDraft.newChatRouting}
                            defaultSessionId={chanDraft.sessionId}
                            defaultSessionOptions={defaultSessionOptions}
                            ownerUserIds={cfgList(editingChannel.config, "ownerUserIds")}
                            allowedUserIds={cfgList(editingChannel.config, "allowedUserIds")}
                            blockedUserIds={cfgList(editingChannel.config, "blockedUserIds")}
                            onChangeGate={(patch) => {
                                setSavedNotice(false);
                                setChanDraft((p) => ({
                                    ...p,
                                    ...(patch.dmPolicy ? { dmPolicy: patch.dmPolicy } : {}),
                                    ...(patch.groupPolicy
                                        ? { groupPolicy: patch.groupPolicy }
                                        : {}),
                                    ...(patch.newChatRouting
                                        ? { newChatRouting: patch.newChatRouting }
                                        : {}),
                                    ...(patch.defaultSessionId !== undefined
                                        ? { sessionId: patch.defaultSessionId }
                                        : {}),
                                }));
                            }}
                            onTogglePairing={(v) => {
                                setChanDraft((p) => ({ ...p, allowPairing: v }));
                                setChanBaseline((p) => ({ ...p, allowPairing: v }));
                                patchBotConfig(editingChannel, (cfg) => {
                                    cfg.allowPairing = v;
                                });
                            }}
                            onRefreshAccess={() => void loadAccessState(editingChannel.id)}
                            onApprovePairing={(code, role, sid) =>
                                approvePairingCode(editingChannel.id, code, role, sid)
                            }
                            onRevokePairing={(code) => revokePairingCode(editingChannel.id, code)}
                            onUpsertPerson={(uid, status) =>
                                upsertPersonStatus(editingChannel, uid, status)
                            }
                            onRemovePerson={(person) => removePerson(editingChannel, person)}
                            onReloadAccess={() => loadAccessState(editingChannel.id)}
                        />
                    )}

                    {chanTab === "limits" && editingChannel && (
                        <div className={shell.botsFormGrid}>
                            <Field
                                label={t("Daily Turn Quota (Bot)")}
                                hint={t(
                                    "Optional max inbound turns per UTC day across this channel.",
                                )}
                            >
                                <Input
                                    type="number"
                                    min={1}
                                    dir="ltr"
                                    value={chanDraft.maxTurnsPerDay}
                                    placeholder={t("Unlimited")}
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            maxTurnsPerDay: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Daily Turn Quota (Per User)")}
                                hint={t("Optional max inbound turns per sender per UTC day.")}
                            >
                                <Input
                                    type="number"
                                    min={1}
                                    dir="ltr"
                                    value={chanDraft.maxTurnsPerSenderPerDay}
                                    placeholder={t("Unlimited")}
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            maxTurnsPerSenderPerDay: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Daily Token Quota (Bot)")}
                                hint={t(
                                    "Optional max total tokens per UTC day across this channel.",
                                )}
                            >
                                <Input
                                    type="number"
                                    min={1000}
                                    step={1000}
                                    dir="ltr"
                                    value={chanDraft.maxTokensPerDay}
                                    placeholder={t("Unlimited")}
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            maxTokensPerDay: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Daily Token Quota (Per User)")}
                                hint={t("Optional max total tokens per sender per UTC day.")}
                            >
                                <Input
                                    type="number"
                                    min={1000}
                                    step={1000}
                                    dir="ltr"
                                    value={chanDraft.maxTokensPerSenderPerDay}
                                    placeholder={t("Unlimited")}
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            maxTokensPerSenderPerDay: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Burst Rate Limit (Events)")}
                                hint={t(
                                    "Max messages per user in the sliding burst window (default 20).",
                                )}
                            >
                                <Input
                                    type="number"
                                    min={1}
                                    dir="ltr"
                                    value={chanDraft.rateLimitMaxEvents}
                                    placeholder="20"
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            rateLimitMaxEvents: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Burst Window (Seconds)")}
                                hint={t(
                                    "Sliding rate-limit window duration in seconds (default 60).",
                                )}
                            >
                                <Input
                                    type="number"
                                    min={1}
                                    dir="ltr"
                                    value={chanDraft.rateLimitWindowSec}
                                    placeholder="60"
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            rateLimitWindowSec: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Inbound Debounce (ms)")}
                                hint={t(
                                    "Merge rapid consecutive messages from the same user (0 disables debounce).",
                                )}
                            >
                                <Input
                                    type="number"
                                    min={0}
                                    dir="ltr"
                                    value={chanDraft.debounceMs}
                                    placeholder="1200"
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({
                                            ...p,
                                            debounceMs: e.target.value,
                                        }));
                                    }}
                                />
                            </Field>
                            <Field
                                label={t("Voice STT Endpoint (optional)")}
                                hint={t(
                                    "OpenAI-compatible /v1/audio/transcriptions URL to auto-transcribe voice messages.",
                                )}
                            >
                                <Input
                                    dir="ltr"
                                    value={chanDraft.sttUrl}
                                    placeholder="https://api.openai.com/v1/audio/transcriptions"
                                    onChange={(e) => {
                                        setSavedNotice(false);
                                        setChanDraft((p) => ({ ...p, sttUrl: e.target.value }));
                                    }}
                                />
                            </Field>
                            <Field label={t("STT Model / API Key")}>
                                <div className={shell.botsInlineRow}>
                                    <Input
                                        dir="ltr"
                                        value={chanDraft.sttModel}
                                        placeholder="whisper-1"
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({
                                                ...p,
                                                sttModel: e.target.value,
                                            }));
                                        }}
                                    />
                                    <Input
                                        dir="ltr"
                                        type="password"
                                        value={chanDraft.sttApiKey}
                                        placeholder={t("API Key (optional)")}
                                        onChange={(e) => {
                                            setSavedNotice(false);
                                            setChanDraft((p) => ({
                                                ...p,
                                                sttApiKey: e.target.value,
                                            }));
                                        }}
                                    />
                                </div>
                            </Field>
                        </div>
                    )}

                    {chanTab === "logs" && editingChannel && (
                        <ChannelAuditAndQuotaPanel
                            botId={editingChannel.id}
                            channelRevision={slice.channelRevision}
                            outbox={outbox}
                            outboxLoading={outboxLoading}
                            outboxError={outboxError}
                            redeliveringId={redeliveringId}
                            blockedUserIds={[
                                ...cfgList(editingChannel.config, "blockedUserIds"),
                                ...Array.from(countOwners(editingChannel)),
                            ]}
                            onBlockUser={(uid) =>
                                upsertPersonStatus(editingChannel, uid, "blocked")
                            }
                            onReloadOutbox={() => void loadOutbox(editingChannel.id)}
                            onRedeliver={(id) => redeliverEntry(editingChannel.id, id)}
                        />
                    )}
                </BotsSettingsChrome>
            )}
        </Dialog>
    );
}
