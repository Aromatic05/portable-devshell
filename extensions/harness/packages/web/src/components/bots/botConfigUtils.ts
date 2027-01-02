import type {
    ApprovalProfile,
    BindingPolicy,
    BotEndpointInfo,
    BotPlatform,
    BotPrincipalRecord,
    BotPrincipalRole,
    BotRecord,
    BotToolProfile,
    ChannelBinding,
    ChannelChatType,
    ChannelReplyMode,
    JsonObject,
    JsonValue,
    Project,
    Session,
    SessionBotPolicy,
    SessionPersona,
    Thread,
} from "@portable-devshell/harness-contracts";
import type { HarnessClient } from "@portable-devshell/harness-client-runtime";

import type { BadgeVariant, SelectMenuOption } from "../ui/Primitives.js";

export interface BotConfigIntent {
    readonly kind: "session" | "channel";
    readonly id: string | null;
    readonly subTab?: string;
}

export type SessionSubTab = "overview" | "memory" | "capabilities" | "bindings" | "triggers";
export type ChannelSubTab = "connection" | "chats" | "access" | "limits" | "logs";
export type BindingPresetId = "group_chat" | "group_readonly" | "group_notify" | "dm_owner";
export type PersonStatus = BotPrincipalRole | "blocked";
export type DmPolicy = "pairing" | "allowlist" | "blocklist" | "open" | "disabled";
export type GroupPolicy = "disabled" | "allowlist" | "blocklist" | "open";
export type NewChatRouting = "auto_session" | "manual_only" | "shared_dm_session";

export interface BindingPatch {
    readonly sessionId?: string;
    readonly chatType?: ChannelChatType;
    readonly replyMode?: ChannelReplyMode;
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly profileId?: string | null;
    readonly policy?: BindingPolicy;
}

export interface SessionDraft {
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

export interface ChannelDraft {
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
    readonly dmPolicy: DmPolicy;
    readonly groupPolicy: GroupPolicy;
    readonly newChatRouting: NewChatRouting;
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

export interface BindingPresetDef {
    readonly id: BindingPresetId;
    readonly label: string;
    readonly chatType: ChannelChatType;
    readonly replyMode: ChannelReplyMode;
    readonly inboundEnabled: boolean;
    readonly outboundEnabled: boolean;
    readonly bindingPolicy: BindingPolicy;
    readonly sessionPolicy: SessionBotPolicy;
}

export const EMPTY_SESSION_DRAFT: SessionDraft = {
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

export const EMPTY_CHANNEL_DRAFT: ChannelDraft = {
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

export const BINDING_PRESETS: readonly BindingPresetDef[] = [
    {
        id: "group_chat",
        label: "Group Chat (0 tools, @mention)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        bindingPolicy: {
            toolProfile: "none",
            approvalProfile: "ask",
            requireMention: true,
            longMessageMode: "auto",
            enableGroupContext: true,
        },
        sessionPolicy: { toolProfile: "none", allowProjectMemory: false },
    },
    {
        id: "group_readonly",
        label: "Dev Q&A Group (read-only)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        bindingPolicy: {
            toolProfile: "readonly",
            approvalProfile: "ask",
            requireMention: true,
            longMessageMode: "forward",
            enableGroupContext: true,
        },
        sessionPolicy: { toolProfile: "readonly", allowProjectMemory: false },
    },
    {
        id: "group_notify",
        label: "Alert Group (outbound only)",
        chatType: "group",
        replyMode: "explicit_only",
        inboundEnabled: false,
        outboundEnabled: true,
        bindingPolicy: {
            toolProfile: "none",
            approvalProfile: "ask",
            requireMention: true,
            longMessageMode: "card",
            enableGroupContext: false,
        },
        sessionPolicy: { toolProfile: "none", allowProjectMemory: false },
    },
    {
        id: "dm_owner",
        label: "Owner Private DM (workspace)",
        chatType: "dm",
        replyMode: "explicit_only",
        inboundEnabled: true,
        outboundEnabled: true,
        bindingPolicy: {
            toolProfile: "workspace",
            approvalProfile: "workspace-auto",
            longMessageMode: "auto",
        },
        sessionPolicy: { toolProfile: "full", allowCrossChannelSend: true },
    },
];

export const REPLY_MODE_OPTIONS: readonly {
    readonly value: ChannelReplyMode;
    readonly label: string;
}[] = [
    { value: "explicit_only", label: "Explicit tool calls only" },
    { value: "fallback", label: "Fallback (auto reply if no channel tool call)" },
    { value: "auto", label: "Always auto-reply" },
];

export const getReplyModeOptions = (
    t: (key: string) => string,
): SelectMenuOption<ChannelReplyMode>[] =>
    REPLY_MODE_OPTIONS.map((o) => ({ value: o.value, label: t(o.label) }));

export const platformLabel = (platform: BotPlatform): string =>
    platform === "telegram"
        ? "Telegram"
        : platform === "matrix"
          ? "Matrix"
          : platform === "onebot"
            ? "OneBot v11"
            : "Webhook";

export function botDotStatus(bot: BotRecord): string {
    if (!bot.enabled) return "idle";
    if (bot.status === "error" || bot.lastError) return "failed";
    return bot.status === "unconfigured" ? "waiting" : "completed";
}

export const isGroupChat = (chatType?: string): boolean =>
    chatType === "group" ||
    chatType === "supergroup" ||
    chatType === "room" ||
    chatType === "channel";

export function chatTypeLabel(chatType: string | undefined, t: (k: string) => string): string {
    if (chatType === "dm" || chatType === "private") return t("Private Chat");
    if (chatType === "room") return t("Room");
    return isGroupChat(chatType) ? t("Group") : t("Chat");
}

export function toolProfileMeta(tp: BotToolProfile): {
    readonly label: string;
    readonly variant: BadgeVariant;
} {
    if (tp === "none") return { label: "Chat only (0 tools)", variant: "emerald" };
    if (tp === "readonly") return { label: "Read-only tools", variant: "blue" };
    if (tp === "workspace") return { label: "Workspace tools", variant: "amber" };
    return { label: "Full tools", variant: "rose" };
}

export const sanitizeBindingPolicy = (
    policy: BindingPolicy,
    platform?: BotPlatform,
): BindingPolicy =>
    platform !== "onebot" && policy.longMessageMode === "forward"
        ? { ...policy, longMessageMode: "auto" }
        : policy;

export function cfgStr(cfg: JsonObject | undefined, ...keys: string[]): string {
    for (const k of keys) {
        const v = cfg?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
}

export const cfgList = (cfg: JsonObject | undefined, key: string): string[] => {
    const v = cfg?.[key];
    return Array.isArray(v) ? (v as readonly unknown[]).map(String).filter(Boolean) : [];
};

export function cfgNumStr(cfg: JsonObject | undefined, key: string): string {
    const v = cfg?.[key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return String(Math.floor(v));
    return typeof v === "string" && /^\d+$/u.test(v.trim()) ? v.trim() : "";
}

export function readNum(raw: string, min = 1, max?: number): number | undefined {
    const s = raw.trim();
    if (!s) return undefined;
    const n = Number(s);
    if (!Number.isFinite(n) || n < min) return undefined;
    const floored = Math.floor(n);
    return max !== undefined ? Math.min(max, floored) : floored;
}

export const parseIdList = (raw: string): string[] =>
    raw
        .split(/[\s,，\n]+/u)
        .map((s) => s.trim())
        .filter(Boolean);

export function countChannelOwners(
    bot: BotRecord,
    principals: readonly BotPrincipalRecord[],
): Set<string> {
    const set = new Set<string>(cfgList(bot.config, "ownerUserIds"));
    for (const p of principals) {
        if (p.botId === bot.id && p.enabled && p.role === "owner") set.add(p.platformUserId);
    }
    return set;
}

export function sessionToDraft(
    sess: Session,
    proj: Project | undefined,
    thread: Thread | undefined,
    persona: SessionPersona | null,
    bindings: readonly ChannelBinding[],
): SessionDraft {
    const sp = persona?.policy;
    const sessBinds = bindings.filter((b) => b.sessionId === sess.id && b.enabled);
    const hasGroupBind = sessBinds.some((b) => isGroupChat(b.chatType));
    const approval =
        thread?.backing.kind === "owned"
            ? (thread.backing.approvalProfile ?? "workspace-auto")
            : "workspace-auto";
    return {
        name: sess.title,
        projectId: proj?.isScratch ? "" : sess.projectId,
        driverId: thread?.driverInstanceId ?? "",
        model: thread?.model ?? "",
        approval,
        prompt: persona?.systemPrompt ?? "",
        toolProfile: sp?.toolProfile ?? (hasGroupBind ? "none" : "full"),
        allowProjectMemory: sp?.allowProjectMemory === true,
        allowCrossChannelSend: sp?.allowCrossChannelSend ?? (!hasGroupBind && sessBinds.length > 0),
        queueMode: sp?.queueMode ?? "followup",
        maxPendingQueue: String(sp?.maxPendingQueue ?? 20),
        queueDropPolicy: sp?.queueDropPolicy ?? "drop_oldest",
    };
}

const DM_POLICIES = new Set<string>(["pairing", "allowlist", "blocklist", "open", "disabled"]);
const GROUP_POLICIES = new Set<string>(["disabled", "allowlist", "blocklist", "open"]);
const ROUTING_MODES = new Set<string>(["auto_session", "manual_only", "shared_dm_session"]);

export function botToDraft(bot: BotRecord): ChannelDraft {
    const c = bot.config;
    const rawMode = cfgStr(c, "mode", "wsMode");
    const wsUrl = cfgStr(c, "wsUrl", "url");
    const onebotMode =
        rawMode === "forward_ws" || (rawMode !== "reverse_ws" && Boolean(wsUrl))
            ? "forward_ws"
            : "reverse_ws";
    const dmPolicy =
        typeof c.dmPolicy === "string" && DM_POLICIES.has(c.dmPolicy)
            ? (c.dmPolicy as DmPolicy)
            : c.allowAllChats === true
              ? "open"
              : "allowlist";
    const groupPolicy =
        typeof c.groupPolicy === "string" && GROUP_POLICIES.has(c.groupPolicy)
            ? (c.groupPolicy as GroupPolicy)
            : c.allowAllChats === true
              ? "open"
              : "disabled";
    const sessionId = cfgStr(c, "sessionId", "defaultSessionId");
    const newChatRouting =
        typeof c.newChatRouting === "string" && ROUTING_MODES.has(c.newChatRouting)
            ? (c.newChatRouting as NewChatRouting)
            : sessionId
              ? "shared_dm_session"
              : "auto_session";
    const rlMs = c.rateLimitWindowMs;
    return {
        name: bot.name,
        platform: bot.platform,
        token: "",
        apiBaseUrl: cfgStr(c, "apiBaseUrl", "apiRoot"),
        outboundUrl: cfgStr(c, "url", "webhookUrl", "outboundUrl"),
        secret: "",
        homeserverUrl: cfgStr(c, "homeserverUrl", "homeserver", "url"),
        userId: cfgStr(c, "userId", "matrixUserId"),
        deviceId: cfgStr(c, "deviceId"),
        accessToken: "",
        onebotMode,
        wsUrl,
        allowPrivateNetwork: c.allowPrivateNetwork === true,
        selfId: cfgStr(c, "selfId", "self_id", "qq"),
        dmPolicy,
        groupPolicy,
        newChatRouting,
        allowPairing:
            typeof c.allowPairing === "boolean"
                ? c.allowPairing
                : cfgList(c, "ownerUserIds").length === 0,
        maxTurnsPerDay: cfgNumStr(c, "maxTurnsPerDay"),
        maxTurnsPerSenderPerDay: cfgNumStr(c, "maxTurnsPerSenderPerDay"),
        maxTokensPerDay: cfgNumStr(c, "maxTokensPerDay"),
        maxTokensPerSenderPerDay: cfgNumStr(c, "maxTokensPerSenderPerDay"),
        rateLimitMaxEvents: cfgNumStr(c, "rateLimitMaxEvents"),
        rateLimitWindowSec:
            typeof rlMs === "number" && Number.isFinite(rlMs) && rlMs >= 1000
                ? String(Math.round(rlMs / 1000))
                : "",
        debounceMs: cfgNumStr(c, "debounceMs"),
        sttUrl: cfgStr(c, "sttUrl"),
        sttModel: cfgStr(c, "sttModel"),
        sttApiKey: "",
        sessionId,
        enabled: bot.enabled,
    };
}

export const buildSessionPolicy = (d: SessionDraft): SessionBotPolicy => ({
    toolProfile: d.toolProfile,
    allowProjectMemory: d.allowProjectMemory,
    allowCrossChannelSend: d.allowCrossChannelSend,
    queueMode: d.queueMode,
    maxPendingQueue: readNum(d.maxPendingQueue, 1, 100) ?? 20,
    queueDropPolicy: d.queueDropPolicy,
});

const CHANNEL_RESET_KEYS = [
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
    "maxTokensPerDay",
    "maxTokensPerSenderPerDay",
    "rateLimitMaxEvents",
    "rateLimitWindowMs",
    "debounceMs",
    "sttUrl",
    "sttModel",
    "sessionId",
    // Legacy alias keys cleaned up on save
    "apiRoot",
    "webhookUrl",
    "outboundUrl",
    "homeserver",
    "matrixUserId",
    "wsMode",
    "self_id",
    "qq",
    "defaultSessionId",
] as const;

export function buildChannelConfig(draft: ChannelDraft, existingConfig?: JsonObject): JsonObject {
    const cfg: Record<string, JsonValue> = existingConfig ? { ...existingConfig } : {};
    for (const k of CHANNEL_RESET_KEYS) delete cfg[k];

    const setStr = (key: string, val: string) => {
        const s = val.trim();
        if (s) cfg[key] = s;
    };
    const setNum = (key: string, raw: string, min = 1, scale = 1) => {
        const n = readNum(raw, min);
        if (n !== undefined) cfg[key] = n * scale;
    };

    if (draft.platform === "telegram") {
        setStr("botTokenRef", draft.token);
        setStr("apiBaseUrl", draft.apiBaseUrl);
    } else if (draft.platform === "matrix") {
        setStr("homeserverUrl", draft.homeserverUrl);
        setStr("userId", draft.userId);
        setStr("deviceId", draft.deviceId);
        setStr("accessTokenRef", draft.accessToken);
    } else if (draft.platform === "onebot") {
        cfg.mode = draft.onebotMode;
        if (draft.onebotMode === "forward_ws") {
            setStr("wsUrl", draft.wsUrl);
            if (draft.allowPrivateNetwork) cfg.allowPrivateNetwork = true;
        }
        setStr("selfId", draft.selfId);
        setStr("accessTokenRef", draft.accessToken);
    } else {
        setStr("url", draft.outboundUrl);
        setStr("secretRef", draft.secret);
    }

    cfg.dmPolicy = draft.dmPolicy;
    cfg.groupPolicy = draft.groupPolicy;
    cfg.newChatRouting = draft.newChatRouting;
    cfg.allowPairing = draft.allowPairing;
    setNum("maxTurnsPerDay", draft.maxTurnsPerDay, 1);
    setNum("maxTurnsPerSenderPerDay", draft.maxTurnsPerSenderPerDay, 1);
    setNum("maxTokensPerDay", draft.maxTokensPerDay, 1);
    setNum("maxTokensPerSenderPerDay", draft.maxTokensPerSenderPerDay, 1);
    setNum("rateLimitMaxEvents", draft.rateLimitMaxEvents, 1);
    setNum("rateLimitWindowMs", draft.rateLimitWindowSec, 1, 1000);
    setNum("debounceMs", draft.debounceMs, 0);
    setStr("sttUrl", draft.sttUrl);
    setStr("sttModel", draft.sttModel);
    setStr("sttApiKeyRef", draft.sttApiKey);
    if (draft.newChatRouting === "shared_dm_session" && draft.sessionId)
        cfg.sessionId = draft.sessionId;
    return cfg;
}

export function buildDirectWebhookUrl(id: string, info: BotEndpointInfo | null): string {
    const base =
        info?.directBaseUrl ||
        (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1");
    return `${base.replace(/\/+$/u, "")}/api/webhooks/${encodeURIComponent(id)}`;
}

export function buildDirectOneBotWsUrl(id: string, info: BotEndpointInfo | null): string {
    if (info?.directWsBaseUrl)
        return `${info.directWsBaseUrl.replace(/\/+$/u, "")}/api/ws/onebot/${encodeURIComponent(id)}`;
    if (typeof window === "undefined") return `/api/ws/onebot/${encodeURIComponent(id)}`;
    return `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/api/ws/onebot/${encodeURIComponent(id)}`;
}

export const normalizeSessionTab = (raw?: string): SessionSubTab =>
    raw === "memory" ||
    raw === "capabilities" ||
    raw === "bindings" ||
    raw === "triggers" ||
    raw === "overview"
        ? raw
        : "overview";

export const normalizeChannelTab = (raw?: string): ChannelSubTab =>
    raw === "chats" ||
    raw === "access" ||
    raw === "limits" ||
    raw === "logs" ||
    raw === "connection"
        ? raw
        : "connection";

export function openSessionChat(
    client: HarnessClient,
    sess: Session | undefined,
    onBeforeNavigate?: () => void,
): void {
    if (!sess) return;
    if (sess.activeThreadId) void client.loadThreadTranscript(sess.activeThreadId).catch(() => {});
    onBeforeNavigate?.();
    client.navigate({
        view: "chat",
        sessionId: sess.id,
        ...(sess.activeThreadId ? { threadId: sess.activeThreadId } : {}),
    });
}
