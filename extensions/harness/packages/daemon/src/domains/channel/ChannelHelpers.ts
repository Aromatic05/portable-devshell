import {
    isGroupChatType,
    normalizeBindingPolicy,
    normalizeChatType,
    normalizeSessionBotPolicy,
    resolveMatrixConfig,
    resolveOneBotConfig,
    resolveTelegramToken,
    UNTRUSTED_CHAT_SYSTEM_GUARD,
    type AccessPolicyConfig,
    type InteractionButton,
    type TelegramInlineButton,
} from "@portable-devshell/harness-bot";
import {
    compactObject,
    type BindingPolicy,
    type BotOutboxStatus,
    type BotPlatform,
    type BotPrincipalCapabilities,
    type BotPrincipalRecord,
    type BotPrincipalRole,
    type BotProfile,
    type BotRecord,
    type BotRuntimeStatus,
    type ChannelBinding,
    type ChannelReplyMode,
    type JsonObject,
    type JsonValue,
    type SessionBotPolicy,
    type SessionPersona,
} from "@portable-devshell/harness-contracts";

import { colStr } from "../../base/index.js";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
export const SUPPORTED_PLATFORMS = new Set<BotPlatform>([
    "telegram",
    "matrix",
    "onebot",
    "webhook",
]);

export const UPSERT_BOT_SQL = `INSERT INTO bots (id, name, platform, profile_id, enabled, config_json, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, profile_id = excluded.profile_id, enabled = excluded.enabled,
    config_json = excluded.config_json, updated_at = excluded.updated_at`;

export const UPSERT_PERSONA_SQL = `INSERT INTO session_personas (session_id, name, description, system_prompt, avatar, policy_json, enabled, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
    name = excluded.name, description = excluded.description, system_prompt = excluded.system_prompt,
    avatar = excluded.avatar, policy_json = excluded.policy_json, enabled = excluded.enabled, updated_at = excluded.updated_at`;

export const BOT_SECRET_KEYS = new Set([
    "token",
    "botToken",
    "secret",
    "webhookSecret",
    "secretToken",
    "accessToken",
    "matrixAccessToken",
    "sttApiKey",
]);

export const BOT_SECRET_REF_KEYS = new Set([
    "botTokenRef",
    "secretRef",
    "accessTokenRef",
    "tokenRef",
    "sttApiKeyRef",
]);

export const SECRET_ALIAS_GROUPS: Readonly<Record<string, readonly string[]>> = {
    botTokenRef: ["token", "botToken"],
    secretRef: ["secret", "webhookSecret", "secretToken"],
    accessTokenRef: ["accessToken", "matrixAccessToken", "token", "secret"],
    tokenRef: ["accessToken", "matrixAccessToken", "token"],
    sttApiKeyRef: ["sttApiKey"],
};

export interface ChannelDeliveryResult {
    readonly bindingId: string;
    readonly botId: string;
    readonly platform: BotPlatform;
    readonly externalChatId: string;
    readonly ok: boolean;
    readonly status?: BotOutboxStatus;
    readonly platformMessageId?: string;
    readonly messageIds?: readonly string[];
    readonly error?: string;
}

export interface WebhookHandleResult {
    readonly ok: boolean;
    readonly status: number;
    readonly botId?: string;
    readonly bindingId?: string;
    readonly sessionId?: string;
    readonly externalChatId?: string;
    readonly error?: string;
}

export interface BotRuntimeStats {
    messagesIn: number;
    messagesOut: number;
    lastError?: string;
}

export const toInlineKeyboard = (
    buttons: readonly (readonly InteractionButton[])[],
): readonly (readonly TelegramInlineButton[])[] =>
    buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData })));

export const failWebhook = (
    status: number,
    error: string,
    extra: Partial<WebhookHandleResult> = {},
): WebhookHandleResult => ({ ok: false, status, error, ...extra });

export const failDelivery = (
    b: ChannelBinding,
    platform: BotPlatform,
    error: string,
    status: BotOutboxStatus = "failed",
): ChannelDeliveryResult => ({
    bindingId: b.id,
    botId: b.botId,
    platform,
    externalChatId: b.externalChatId,
    ok: false,
    status,
    error,
});

export function readPosInt(v: unknown): number | undefined {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
}

export function readStrList(raw: unknown): readonly string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const list = (raw as readonly unknown[]).map(String).filter(Boolean);
    return list.length ? list : undefined;
}

export function utcMidnightIso(now = new Date()): string {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    ).toISOString();
}

export function sanitizeBot(bot: BotRecord): BotRecord {
    const cleanConfig: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(bot.config)) {
        if (
            (BOT_SECRET_KEYS.has(key) || BOT_SECRET_REF_KEYS.has(key)) &&
            typeof val === "string" &&
            !/^\$?[A-Z][A-Z0-9_]+$/u.test(val)
        ) {
            continue;
        }
        cleanConfig[key] = val;
    }
    return { ...bot, config: cleanConfig };
}

export function mergeBotConfigPatch(existing: JsonObject, patch: JsonObject): JsonObject {
    const supersededAliases = new Set<string>();
    for (const [refKey, aliases] of Object.entries(SECRET_ALIAS_GROUPS)) {
        if (refKey in patch) {
            for (const alias of aliases) supersededAliases.add(alias);
        }
    }
    return {
        ...Object.fromEntries(
            Object.entries(existing).filter(
                ([k]) =>
                    (BOT_SECRET_KEYS.has(k) || BOT_SECRET_REF_KEYS.has(k)) &&
                    !(k in patch) &&
                    !supersededAliases.has(k),
            ),
        ),
        ...patch,
    };
}

function parseJsonPolicy<T extends object>(
    raw: unknown,
    normalize: (val: unknown) => T,
): T | undefined {
    if (typeof raw !== "string" || !raw.trim() || raw.trim() === "{}") return undefined;
    try {
        const parsed = normalize(JSON.parse(raw));
        return Object.keys(parsed).length > 0 ? parsed : undefined;
    } catch {
        return undefined;
    }
}

export const rowToBot = (r: Record<string, unknown>): BotRecord =>
    compactObject({
        id: String(r.id),
        name: String(r.name),
        platform: r.platform as BotPlatform,
        profileId: colStr(r.profile_id),
        enabled: Boolean(r.enabled),
        config: r.config_json ? (JSON.parse(String(r.config_json)) as JsonObject) : {},
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as BotRecord;

export const rowToBotProfile = (r: Record<string, unknown>): BotProfile =>
    compactObject({
        id: String(r.id),
        name: String(r.name),
        description: colStr(r.description),
        systemPrompt: colStr(r.system_prompt),
        avatar: colStr(r.avatar),
        defaultMemoryScopeId: colStr(r.default_memory_scope_id),
        enabled: r.enabled === undefined ? true : Boolean(r.enabled),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as BotProfile;

export const rowToBotPrincipal = (r: Record<string, unknown>): BotPrincipalRecord =>
    compactObject({
        id: String(r.id),
        botId: String(r.bot_id),
        platformUserId: String(r.platform_user_id),
        displayName: colStr(r.display_name),
        role: (colStr(r.role) as BotPrincipalRole | undefined) ?? "member",
        capabilities: r.capabilities_json
            ? (JSON.parse(String(r.capabilities_json)) as BotPrincipalCapabilities)
            : undefined,
        enabled: r.enabled === undefined ? true : Boolean(r.enabled),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as BotPrincipalRecord;

export const rowToPersona = (r: Record<string, unknown>): SessionPersona =>
    compactObject({
        sessionId: String(r.session_id),
        name: String(r.name),
        description: colStr(r.description),
        systemPrompt: colStr(r.system_prompt),
        avatar: colStr(r.avatar),
        policy: parseJsonPolicy<SessionBotPolicy>(r.policy_json, normalizeSessionBotPolicy),
        enabled: r.enabled === undefined ? true : Boolean(r.enabled),
        updatedAt: String(r.updated_at),
    }) as SessionPersona;

export const rowToBinding = (r: Record<string, unknown>): ChannelBinding =>
    compactObject({
        id: String(r.id),
        botId: String(r.bot_id),
        sessionId: String(r.session_id),
        chatType: normalizeChatType(r.chat_type),
        externalChatId: String(r.external_chat_id),
        topicId: colStr(r.topic_id),
        bindingVersion: Number(r.binding_version ?? 1),
        memoryScopeId: colStr(r.memory_scope_id),
        profileId: colStr(r.profile_id),
        label: colStr(r.label),
        replyMode: (colStr(r.reply_mode) as ChannelReplyMode | undefined) ?? "fallback",
        inboundEnabled: r.inbound_enabled === undefined ? true : Boolean(r.inbound_enabled),
        outboundEnabled: r.outbound_enabled === undefined ? true : Boolean(r.outbound_enabled),
        policy: parseJsonPolicy<BindingPolicy>(r.policy_json, normalizeBindingPolicy),
        enabled: Boolean(r.enabled),
        createdAt: String(r.created_at),
    }) as ChannelBinding;

const DM_POLICIES = new Set(["open", "allowlist", "pairing", "blocklist", "disabled"]);
const GROUP_POLICIES = new Set(["open", "allowlist", "blocklist", "disabled"]);

export function buildAccessPolicy(
    bot: BotRecord,
    hasOwners: boolean,
    bindingPolicy?: BindingPolicy,
): AccessPolicyConfig {
    const allowAll = bot.config.allowAllChats === true;
    const dmPolicy =
        typeof bot.config.dmPolicy === "string" && DM_POLICIES.has(bot.config.dmPolicy)
            ? (bot.config.dmPolicy as AccessPolicyConfig["dmPolicy"])
            : allowAll
              ? "open"
              : "allowlist";
    const groupPolicy =
        typeof bot.config.groupPolicy === "string" && GROUP_POLICIES.has(bot.config.groupPolicy)
            ? (bot.config.groupPolicy as AccessPolicyConfig["groupPolicy"])
            : allowAll
              ? "open"
              : "disabled";
    const requireMentionInGroup =
        bindingPolicy?.requireMention !== undefined
            ? bindingPolicy.requireMention
            : typeof bot.config.requireMentionInGroup === "boolean"
              ? bot.config.requireMentionInGroup
              : true;
    const allowPairing =
        typeof bot.config.allowPairing === "boolean" ? bot.config.allowPairing : !hasOwners;
    return compactObject({
        dmPolicy,
        groupPolicy,
        requireMentionInGroup,
        allowPairing,
        allowedChatIds: readStrList(bot.config.allowedChatIds),
        allowedUserIds: readStrList(bot.config.allowedUserIds),
        blockedChatIds: readStrList(bot.config.blockedChatIds),
        blockedUserIds: readStrList(bot.config.blockedUserIds),
        triggerKeywords: bindingPolicy?.triggerKeywords?.length
            ? bindingPolicy.triggerKeywords
            : readStrList(bot.config.triggerKeywords),
        pairingTtlMs:
            typeof bot.config.pairingTtlMs === "number" ? bot.config.pairingTtlMs : undefined,
        rateLimitWindowMs:
            typeof bot.config.rateLimitWindowMs === "number"
                ? bot.config.rateLimitWindowMs
                : undefined,
        rateLimitMaxEvents:
            typeof bot.config.rateLimitMaxEvents === "number"
                ? bot.config.rateLimitMaxEvents
                : undefined,
    }) as AccessPolicyConfig;
}

export function enrichBotRecord(bot: BotRecord, stats?: BotRuntimeStats): BotRecord {
    const hasCred =
        bot.platform === "telegram"
            ? Boolean(resolveTelegramToken(bot.config))
            : bot.platform === "matrix"
              ? Boolean(resolveMatrixConfig(bot.config))
              : bot.platform === "onebot"
                ? (() => {
                      const cfg = resolveOneBotConfig(bot.config);
                      return cfg.mode === "reverse_ws" || Boolean(cfg.wsUrl);
                  })()
                : true;
    const status: BotRuntimeStatus = !bot.enabled
        ? "stopped"
        : stats?.lastError
          ? "error"
          : hasCred
            ? "running"
            : "unconfigured";
    return {
        ...bot,
        status,
        messagesIn: stats?.messagesIn ?? 0,
        messagesOut: stats?.messagesOut ?? 0,
        ...(stats?.lastError ? { lastError: stats.lastError } : {}),
    };
}

export function buildBotContextText(input: {
    readonly persona?: SessionPersona;
    readonly profile?: BotProfile;
    readonly bindings: readonly ChannelBinding[];
    readonly getBot: (botId: string) => BotRecord | undefined;
}): string | undefined {
    const parts: string[] = [];
    if (input.profile?.enabled !== false && input.profile?.systemPrompt?.trim()) {
        parts.push(input.profile.systemPrompt.trim());
    }
    if (input.persona?.enabled !== false && input.persona?.systemPrompt?.trim()) {
        parts.push(input.persona.systemPrompt.trim());
    }
    if (input.bindings.length > 0) {
        const lines = input.bindings.map((b) => {
            const bot = input.getBot(b.botId);
            const label = bot ? `${bot.platform}:${bot.name}` : b.botId;
            const tp = b.policy?.toolProfile ?? (isGroupChatType(b.chatType) ? "none" : "full");
            return `- bindingId=${b.id} (${label}, type=${b.chatType ?? "unknown"}, chat=${b.externalChatId}, replyMode=${b.replyMode ?? "explicit_only"}, toolProfile=${tp})`;
        });
        parts.push(
            [
                "## Connected Messaging Channels & IM Etiquette",
                ...lines,
                UNTRUSTED_CHAT_SYSTEM_GUARD,
                "Rules for external chat replies:",
                "1. Always deliver user-facing messages via `chat_send`. Your final assistant text stays in the internal Harness transcript (for `explicit_only` bindings it is NOT sent to chat), so keep your final assistant text minimal (e.g. 'Sent.') and never leak raw tool logs or meta-commentary into `chat_send`.",
                "2. Write like a real person in an IM app: concise, direct, natural (1–4 short sentences by default). Avoid walls of text, unnecessary Markdown headings, or long bullet lists unless explicitly asked.",
                "3. For multi-step progress or natural pacing, send short separate `chat_send` messages (`deliveryMode: 'supplement'`) rather than one giant dump.",
                "4. When detailed structured content is genuinely needed (long reports, tables, diffs, multi-block code), pass `asImage: true` with a 1–2 line `caption` in `chat_send` so it renders cleanly as a PNG card instead of flooding the chat (on OneBot QQ you may also pass `asForward: true` for copyable forwarded nodes; use `asImage: false` only for short raw snippets).",
                "5. Use `chat_react` for lightweight acknowledgments (e.g. 👍/👀), and stay silent in noisy group chats when no reply is needed.",
                "6. After spawning background subagents, NEVER sleep or poll in bash — end your turn immediately so Harness wakes you automatically when each subagent completes.",
            ].join("\n"),
        );
    }
    return parts.length > 0 ? parts.join("\n\n") : undefined;
}
