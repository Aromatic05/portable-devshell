import { createHash, randomUUID } from "node:crypto";

import {
    AccessControl,
    assertSafeWebhookUrl,
    BOT_SLASH_COMMANDS,
    CHAT_CHANNELS_SCHEMA,
    CHAT_REACT_SCHEMA,
    CHAT_SEND_SCHEMA,
    createBotToolHandlers,
    createDefaultTelegramAdapter,
    extractInboundFromPayload,
    InboundDebouncer,
    InteractionBridge,
    isExplicitApprovalShortIdCommand,
    isGroupChatType,
    isInteractionCallbackData,
    isSilentControlWord,
    MatrixAdapter,
    normalizeBindingPolicy,
    normalizeChatType,
    normalizeSessionBotPolicy,
    normalizeTopicId,
    OneBotAdapter,
    parseSlashCommand,
    readConfigStr,
    readResponseBytesCapped,
    resolveEffectiveTurnPolicy,
    resolveMatrixConfig,
    resolveOneBotConfig,
    resolveSecretRef,
    resolveTelegramToken,
    resolveWebhookSecret,
    routeSlashCommand,
    signWebhookPayload,
    testBotConnection,
    UNTRUSTED_CHAT_SYSTEM_GUARD,
    verifyWebhookSignature,
    wrapUntrustedChatMessage,
    type AccessPolicyConfig,
    type ChannelFetchLike,
    type ChatDeliveryMode,
    type DebouncedBatch,
    type InboundAttachment,
    type InboundEnvelope,
    type InteractionButton,
    type InteractionResolutionPayload,
    type OneBotPlatformEvent,
    type OneBotSocketLike,
    type OutboundPayload,
    type SlashCommandHandlers,
    type TelegramAdapterFactory,
    type TelegramBotAdapter,
    type TelegramInboundMessage,
    type TelegramInlineButton,
} from "@portable-devshell/harness-bot";

import {
    compactObject,
    type AttachmentRef,
    type BindingPolicy,
    type BotInboxRecord,
    type BotInboxStatus,
    type BotLongMessageMode,
    type BotOutboxRecord,
    type BotOutboxStatus,
    type BotPairingChallenge,
    type BotPlatform,
    type BotPrincipalCapabilities,
    type BotPrincipalRecord,
    type BotPrincipalRole,
    type BotProfile,
    type BotQuotaUsage,
    type BotRecord,
    type BotRuntimeStatus,
    type BotTestResult,
    type BotToolProfile,
    type ChangeEventEnvelope,
    type ChannelBinding,
    type ChannelChatType,
    type ChannelReplyMode,
    type DiscoveredChat,
    type Interaction,
    type JsonObject,
    type JsonValue,
    type MatrixE2eeStatus,
    type SessionBotPolicy,
    type SessionPersona,
} from "@portable-devshell/harness-contracts";
import { assertSafeUrl, Errors } from "@portable-devshell/shared";

import {
    asObj,
    colStr,
    optStr,
    pickNullable,
    reqStr,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import type { ToolDomainRegistration } from "../../gateways/mcp/ToolRegistry.js";
import type { BotPersistenceStore } from "./BotPersistenceStore.js";
import type { BotStore } from "./BotStore.js";
import { connectOneBotForwardWs } from "./PlatformAdapters.js";

export type {
    ChannelFetchLike,
    TelegramAdapterFactory,
    TelegramBotAdapter,
    TelegramInboundMessage,
};

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

const toInlineKeyboard = (
    buttons: readonly (readonly InteractionButton[])[],
): readonly (readonly TelegramInlineButton[])[] =>
    buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData })));

const SUPPORTED_PLATFORMS = new Set<BotPlatform>(["telegram", "matrix", "onebot", "webhook"]);

const UPSERT_BOT_SQL = `INSERT INTO bots (id, name, platform, profile_id, enabled, config_json, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, profile_id = excluded.profile_id, enabled = excluded.enabled,
    config_json = excluded.config_json, updated_at = excluded.updated_at`;

const UPSERT_PERSONA_SQL = `INSERT INTO session_personas (session_id, name, description, system_prompt, avatar, policy_json, enabled, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
    name = excluded.name, description = excluded.description, system_prompt = excluded.system_prompt,
    avatar = excluded.avatar, policy_json = excluded.policy_json, enabled = excluded.enabled, updated_at = excluded.updated_at`;

export interface ChannelInboundDispatchInput {
    readonly botId: string;
    readonly bindingId: string;
    readonly sessionId: string;
    readonly text: string;
    readonly externalChatId: string;
    readonly chatType?: ChannelChatType;
    readonly topicId?: string;
    readonly senderId?: string;
    readonly senderName?: string;
    readonly messageId?: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
}

export type ChannelDispatchInboundFn = (
    input: ChannelInboundDispatchInput,
) => void | Promise<unknown>;

export type ChannelResolveSessionFn = (input: {
    readonly bot: BotRecord;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId?: string;
    readonly senderId?: string;
    readonly senderName?: string;
    readonly memoryScopeId: string;
    readonly profileId?: string;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
}) => string | undefined | Promise<string | undefined>;

export interface ListBotsFilter {
    readonly platform?: BotPlatform;
    readonly enabled?: boolean;
}

export interface ListBindingsFilter {
    readonly botId?: string;
    readonly sessionId?: string;
    readonly enabled?: boolean;
}

export interface ChannelDomainOptions {
    readonly store: Store;
    readonly botStore: BotStore;
    readonly bus: ChangeBus;
    readonly botPersistence?: BotPersistenceStore;
    readonly dispatchInbound?: ChannelDispatchInboundFn;
    readonly resolveOrCreateSession?: ChannelResolveSessionFn;
    readonly ensureSessionMemoryScope?: (sessionId: string) => string | undefined;
    readonly abortSession?: (sessionId: string) => Promise<boolean> | boolean;
    readonly getSessionStatus?: (sessionId: string) => string;
    readonly slashHandlers?: SlashCommandHandlers;
    readonly resolveInteraction?: (
        interactionId: string,
        resolution: InteractionResolutionPayload,
    ) => Promise<void>;
    readonly fetchImpl?: ChannelFetchLike;
    readonly createTelegramAdapter?: TelegramAdapterFactory;
    readonly cryptoStoreDir?: string;
    readonly saveAttachment?: (input: {
        readonly name: string;
        readonly mimeType?: string;
        readonly data: Uint8Array;
        readonly ownerSessionId?: string;
        readonly ownerMemoryScopeId?: string;
    }) => Promise<AttachmentRef>;
    readonly resolveAttachment?: (
        attachmentId: string,
        scope: {
            readonly sessionId: string;
            readonly threadId?: string;
            readonly memoryScopeId?: string;
        },
    ) => Promise<
        { readonly filePath: string; readonly name: string; readonly mimeType: string } | undefined
    >;
    readonly webhookTimeoutMs?: number;
    readonly onError?: (error: unknown, context: string) => void;
    readonly now?: () => number;
}

export interface CreateBotInput {
    readonly id?: string;
    readonly name: string;
    readonly platform: BotPlatform;
    readonly profileId?: string;
    readonly enabled?: boolean;
    readonly config?: JsonObject;
}

export interface UpdateBotInput {
    readonly name?: string;
    readonly profileId?: string | null;
    readonly enabled?: boolean;
    readonly config?: JsonObject;
}

export interface UpsertPersonaInput {
    readonly sessionId: string;
    readonly name: string;
    readonly description?: string | null;
    readonly systemPrompt?: string | null;
    readonly avatar?: string | null;
    readonly policy?: SessionBotPolicy | null;
    readonly enabled?: boolean;
}

export interface CreateBindingInput {
    readonly id?: string;
    readonly botId: string;
    readonly sessionId: string;
    readonly chatType?: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId?: string;
    readonly memoryScopeId?: string;
    readonly profileId?: string;
    readonly label?: string;
    readonly replyMode?: ChannelReplyMode;
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly policy?: BindingPolicy;
    readonly enabled?: boolean;
}

export interface UpdateBindingInput {
    readonly sessionId?: string;
    readonly chatType?: ChannelChatType;
    readonly label?: string | null;
    readonly replyMode?: ChannelReplyMode;
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly policy?: BindingPolicy | null;
    readonly enabled?: boolean;
    readonly memoryScopeId?: string | null;
    readonly profileId?: string | null;
}

export interface UpsertBotProfileInput {
    readonly id?: string;
    readonly name: string;
    readonly description?: string | null;
    readonly systemPrompt?: string | null;
    readonly avatar?: string | null;
    readonly defaultMemoryScopeId?: string | null;
    readonly enabled?: boolean;
}

export interface UpsertBotPrincipalInput {
    readonly id?: string;
    readonly botId: string;
    readonly platformUserId: string;
    readonly displayName?: string | null;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities | null;
    readonly enabled?: boolean;
}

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

const failWebhook = (
    status: number,
    error: string,
    extra: Partial<WebhookHandleResult> = {},
): WebhookHandleResult => ({ ok: false, status, error, ...extra });
const failDelivery = (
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

const rowToBot = (r: Record<string, unknown>): BotRecord =>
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

const rowToBotProfile = (r: Record<string, unknown>): BotProfile =>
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

const rowToBotPrincipal = (r: Record<string, unknown>): BotPrincipalRecord =>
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

const BOT_SECRET_KEYS = new Set([
    "token",
    "botToken",
    "secret",
    "webhookSecret",
    "secretToken",
    "accessToken",
    "matrixAccessToken",
    "sttApiKey",
]);
const BOT_SECRET_REF_KEYS = new Set([
    "botTokenRef",
    "secretRef",
    "accessTokenRef",
    "tokenRef",
    "sttApiKeyRef",
]);
const SECRET_ALIAS_GROUPS: Readonly<Record<string, readonly string[]>> = {
    botTokenRef: ["token", "botToken"],
    secretRef: ["secret", "webhookSecret", "secretToken"],
    accessTokenRef: ["accessToken", "matrixAccessToken", "token", "secret"],
    tokenRef: ["accessToken", "matrixAccessToken", "token"],
    sttApiKeyRef: ["sttApiKey"],
};

function readPosInt(v: unknown): number | undefined {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;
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

const parseSessionPolicyJson = (raw: unknown): SessionBotPolicy | undefined => {
    if (typeof raw !== "string" || !raw.trim() || raw.trim() === "{}") return undefined;
    try {
        const parsed = normalizeSessionBotPolicy(JSON.parse(raw));
        return Object.keys(parsed).length > 0 ? parsed : undefined;
    } catch {
        return undefined;
    }
};

const rowToPersona = (r: Record<string, unknown>): SessionPersona =>
    compactObject({
        sessionId: String(r.session_id),
        name: String(r.name),
        description: colStr(r.description),
        systemPrompt: colStr(r.system_prompt),
        avatar: colStr(r.avatar),
        policy: parseSessionPolicyJson(r.policy_json),
        enabled: r.enabled === undefined ? true : Boolean(r.enabled),
        updatedAt: String(r.updated_at),
    }) as SessionPersona;

const parsePolicyJson = (raw: unknown): BindingPolicy | undefined => {
    if (typeof raw !== "string" || !raw.trim() || raw.trim() === "{}") return undefined;
    try {
        const parsed = normalizeBindingPolicy(JSON.parse(raw));
        return Object.keys(parsed).length > 0 ? parsed : undefined;
    } catch {
        return undefined;
    }
};

const rowToBinding = (r: Record<string, unknown>): ChannelBinding =>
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
        policy: parsePolicyJson(r.policy_json),
        enabled: Boolean(r.enabled),
        createdAt: String(r.created_at),
    }) as ChannelBinding;

interface BotRuntimeStats {
    messagesIn: number;
    messagesOut: number;
    lastError?: string;
}

function readStrList(raw: unknown): readonly string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const list = (raw as readonly unknown[]).map(String).filter(Boolean);
    return list.length ? list : undefined;
}

function buildAccessPolicy(
    bot: BotRecord,
    hasOwners: boolean,
    bindingPolicy?: BindingPolicy,
): AccessPolicyConfig {
    const allowAll = bot.config.allowAllChats === true;
    const dmPolicy =
        bot.config.dmPolicy === "open" ||
        bot.config.dmPolicy === "allowlist" ||
        bot.config.dmPolicy === "pairing" ||
        bot.config.dmPolicy === "blocklist" ||
        bot.config.dmPolicy === "disabled"
            ? bot.config.dmPolicy
            : allowAll
              ? "open"
              : "allowlist";
    const groupPolicy =
        bot.config.groupPolicy === "open" ||
        bot.config.groupPolicy === "allowlist" ||
        bot.config.groupPolicy === "blocklist" ||
        bot.config.groupPolicy === "disabled"
            ? bot.config.groupPolicy
            : allowAll
              ? "open"
              : "disabled";
    const requireMentionInGroup =
        bindingPolicy?.requireMention !== undefined
            ? bindingPolicy.requireMention
            : typeof bot.config.requireMentionInGroup === "boolean"
              ? bot.config.requireMentionInGroup
              : true;
    // Once at least one Owner exists, pairing is auto-locked unless explicitly re-enabled by the owner.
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
        pairingMaxAttempts:
            typeof bot.config.pairingMaxAttempts === "number"
                ? bot.config.pairingMaxAttempts
                : undefined,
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

interface DebouncedDispatchMeta {
    readonly botId: string;
    readonly bindingId: string;
    readonly sessionId: string;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
    readonly inboxId?: string;
}

export class ChannelDomain {
    private readonly store: Store;
    private readonly botStore: BotStore;
    private readonly bus: ChangeBus;
    private readonly botPersistence?: BotPersistenceStore;
    private readonly dispatchInbound?: ChannelDispatchInboundFn;
    private readonly resolveOrCreateSession?: ChannelResolveSessionFn;
    private readonly ensureSessionMemoryScope?: (sessionId: string) => string | undefined;
    private readonly abortSession?: (sessionId: string) => Promise<boolean> | boolean;
    private readonly getSessionStatus?: (sessionId: string) => string;
    private readonly slashHandlers?: SlashCommandHandlers;
    private readonly resolveInteraction?: ChannelDomainOptions["resolveInteraction"];
    private readonly interactionBridge: InteractionBridge;
    private readonly fetchImpl: ChannelFetchLike;
    private readonly createTelegramAdapter: TelegramAdapterFactory;
    private readonly cryptoStoreDir?: string;
    private readonly saveAttachment?: ChannelDomainOptions["saveAttachment"];
    private readonly resolveAttachment?: ChannelDomainOptions["resolveAttachment"];
    private readonly webhookTimeoutMs: number;
    private readonly onError?: (error: unknown, context: string) => void;
    private readonly nowFn: () => number;
    private readonly accessControl: AccessControl;
    private readonly debouncer: InboundDebouncer<DebouncedDispatchMeta>;
    private readonly telegramAdapters = new Map<
        string,
        { readonly token: string; readonly adapter: TelegramBotAdapter; pollingStarted: boolean }
    >();
    private readonly matrixAdapters = new Map<
        string,
        { readonly key: string; readonly adapter: MatrixAdapter }
    >();
    private readonly onebotAdapters = new Map<
        string,
        { readonly key: string; readonly adapter: OneBotAdapter }
    >();
    private readonly stoppingAdapters = new Map<string, Promise<void>>();
    private readonly botGen = new Map<string, number>();
    private readonly botStats = new Map<string, BotRuntimeStats>();
    private readonly sessionOrigin = new Map<string, string>();
    private readonly explicitSentBySession = new Map<string, Set<string>>();
    private readonly quotaNoticeCooldown = new Map<string, number>();
    private readonly activeTyping = new Map<string, ReturnType<typeof setInterval>>();
    private readonly pendingAckReaction = new Map<
        string,
        { readonly botId: string; readonly chatId: string; readonly messageId: string }
    >();
    private readonly groupContextBuffer = new Map<
        string,
        { readonly sender: string; readonly text: string; readonly at: number }[]
    >();
    private readonly streamingDrafts = new Map<
        string,
        {
            readonly botId: string;
            readonly binding: ChannelBinding;
            text: string;
            messageId?: string;
            lastSentText: string;
            timer?: ReturnType<typeof setTimeout>;
            inFlight: boolean;
            pendingFinal?: boolean;
        }
    >();
    private readonly platformEventCooldown = new Map<string, number>();
    private readonly unsubscribeBus: () => void;
    private readonly unsubscribeTransient: () => void;
    private outboxRetryTimer?: ReturnType<typeof setInterval>;
    private started = false;
    private closed = false;

    constructor(options: ChannelDomainOptions) {
        this.store = options.store;
        this.botStore = options.botStore;
        this.bus = options.bus;
        this.botPersistence = options.botPersistence;
        this.dispatchInbound = options.dispatchInbound;
        this.resolveOrCreateSession = options.resolveOrCreateSession;
        this.ensureSessionMemoryScope = options.ensureSessionMemoryScope;
        this.abortSession = options.abortSession;
        this.getSessionStatus = options.getSessionStatus;
        this.slashHandlers = options.slashHandlers;
        this.resolveInteraction = options.resolveInteraction;
        this.interactionBridge = new InteractionBridge({
            now: options.now,
            onResolve: async (interactionId, resolution) => {
                if (!this.resolveInteraction) {
                    throw new Error("Interaction resolution is not configured");
                }
                await this.resolveInteraction(interactionId, resolution);
            },
            onUpdateCard: async (card) => {
                const bot = this.getBot(card.botId);
                if (!bot) return;
                if (bot.platform === "telegram") {
                    const token = resolveTelegramToken(bot.config);
                    if (!token) return;
                    const adapter = this.getOrCreateTelegramAdapter(bot, token);
                    if (!adapter.editMessageText) return;
                    await adapter.editMessageText(card.externalChatId, card.messageId, card.text, {
                        inlineKeyboard: toInlineKeyboard(card.buttons),
                    });
                    return;
                }
                if (!/\n\n\[[^\]]+\]$/u.test(card.text)) {
                    const binding = this.findBindingByExternalChat(
                        bot.id,
                        card.externalChatId,
                        undefined,
                        card.topicId,
                    );
                    if (binding) {
                        await this.deliverToBinding(
                            binding,
                            card.text,
                            this.getPersona(binding.sessionId),
                        );
                    }
                }
            },
        });
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
        this.cryptoStoreDir = options.cryptoStoreDir;
        this.saveAttachment = options.saveAttachment;
        this.resolveAttachment = options.resolveAttachment;
        this.createTelegramAdapter =
            options.createTelegramAdapter ??
            ((bot, token) => {
                const savedCursor = this.botPersistence?.getSyncCursor(
                    bot.id,
                    "telegram_update_id",
                );
                const parsedCursor = savedCursor ? Number(savedCursor.cursorValue) : 0;
                const initialOffset =
                    Number.isInteger(parsedCursor) && parsedCursor > 0 ? parsedCursor + 1 : 0;
                return createDefaultTelegramAdapter(
                    bot,
                    token,
                    this.fetchImpl,
                    (err, ctx) => {
                        const st = this.botStats.get(bot.id) ?? {
                            messagesIn: 0,
                            messagesOut: 0,
                        };
                        st.lastError = Errors.message(err);
                        this.botStats.set(bot.id, st);
                        this.reportError(err, ctx);
                    },
                    () => {
                        const st = this.botStats.get(bot.id);
                        if (st?.lastError) st.lastError = undefined;
                    },
                    initialOffset,
                    (oldChatId, newChatId) => {
                        try {
                            this.migrateChatId(bot.id, oldChatId, newChatId);
                        } catch (error) {
                            this.reportError(error, `telegram:migrate:${bot.id}`);
                        }
                    },
                );
            });
        this.webhookTimeoutMs = Math.max(
            500,
            Math.trunc(options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS),
        );
        this.onError = options.onError;
        this.nowFn = options.now ?? (() => Date.now());
        this.accessControl = new AccessControl(this.nowFn);
        this.debouncer = new InboundDebouncer<DebouncedDispatchMeta>({
            windowMs: 1_200,
            onFlush: (batch) => this.handleDebouncedBatch(batch),
            onError: (err) => this.reportError(err, "inbound:debouncer"),
        });
        // Pure async ChangeBus subscription (never blocks write hot path, R29).
        this.unsubscribeBus = this.bus.subscribeChanges((event) => this.onBusEvent(event));
        this.unsubscribeTransient = this.bus.subscribeTransient((frame) => {
            if (
                frame.kind === "item.delta" &&
                frame.itemKind === "assistant_message" &&
                frame.delta &&
                frame.turnId &&
                frame.threadId
            ) {
                this.handleStreamingDelta(frame.turnId, frame.threadId, frame.delta);
            }
        });
    }

    start(): void {
        if (this.closed) return;
        this.started = true;
        for (const bot of this.listBots({ enabled: true })) {
            this.reconcileBot(bot);
        }
        if (this.botPersistence) {
            this.fireAsync(() => this.recoverPendingInbox(), "inbox:startup_recovery");
            if (!this.outboxRetryTimer) {
                this.outboxRetryTimer = setInterval(() => {
                    this.fireAsync(() => this.processRetryableOutbox(), "outbox:retry_sweep");
                }, 10_000);
                this.outboxRetryTimer.unref?.();
            }
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.started = false;
        if (this.outboxRetryTimer) {
            clearInterval(this.outboxRetryTimer);
            this.outboxRetryTimer = undefined;
        }
        for (const timer of this.activeTyping.values()) clearInterval(timer);
        this.activeTyping.clear();
        for (const draft of this.streamingDrafts.values()) {
            if (draft.timer) clearTimeout(draft.timer);
        }
        this.streamingDrafts.clear();
        const dropped = this.debouncer.dispose();
        for (const meta of dropped) {
            if (meta.inboxId && this.botPersistence) {
                this.botPersistence.updateInboxStatus(meta.inboxId, {
                    status: "failed",
                    rejectReason: "shutdown",
                });
            }
        }
        this.unsubscribeBus();
        this.unsubscribeTransient();
        for (const id of this.telegramAdapters.keys()) this.bumpBotGen(id);
        for (const id of this.matrixAdapters.keys()) this.bumpBotGen(id);
        for (const id of this.onebotAdapters.keys()) this.bumpBotGen(id);
        const stops = [
            ...Array.from(this.telegramAdapters.values(), (e) => e.adapter.stop()),
            ...Array.from(this.matrixAdapters.values(), (e) => e.adapter.stop()),
            ...Array.from(this.onebotAdapters.values(), (e) => e.adapter.stop()),
            ...this.stoppingAdapters.values(),
        ];
        this.telegramAdapters.clear();
        this.matrixAdapters.clear();
        this.onebotAdapters.clear();
        this.stoppingAdapters.clear();
        await Promise.allSettled(stops);
    }

    // ─── Bots CRUD ───────────────────────────────────────────────────────────

    listBots(filter: ListBotsFilter = {}): BotRecord[] {
        return this.queryList(
            "bots",
            [
                ["platform", filter.platform],
                ["enabled", filter.enabled === undefined ? undefined : filter.enabled ? 1 : 0],
            ],
            (row) => this.enrichBot(rowToBot(row)),
        );
    }

    getBot(id: string): BotRecord | undefined {
        const bot = this.queryOne("SELECT * FROM bots WHERE id = ?", [id], rowToBot);
        return bot ? this.enrichBot(bot) : undefined;
    }

    createBot(input: CreateBotInput): BotRecord {
        if (!SUPPORTED_PLATFORMS.has(input.platform)) {
            throw new Error(`Unsupported bot platform: "${String(input.platform)}"`);
        }
        return this.saveBot(
            "bot.created",
            input.id?.trim() || `bot_${randomUUID().slice(0, 12)}`,
            reqStr(input.name, "Bot name"),
            input.platform,
            optStr(input.profileId) ?? null,
            input.enabled ?? true,
            input.config ?? {},
        );
    }

    updateBot(id: string, patch: UpdateBotInput): BotRecord {
        const ex = this.getBot(id);
        if (!ex) throw new Error(`Bot "${id}" not found`);
        const supersededAliases = new Set<string>();
        if (patch.config) {
            for (const [refKey, aliases] of Object.entries(SECRET_ALIAS_GROUPS)) {
                if (refKey in patch.config) {
                    for (const alias of aliases) supersededAliases.add(alias);
                }
            }
        }
        const nextConfig: JsonObject = patch.config
            ? {
                  ...Object.fromEntries(
                      Object.entries(ex.config).filter(
                          ([k]) =>
                              (BOT_SECRET_KEYS.has(k) || BOT_SECRET_REF_KEYS.has(k)) &&
                              !(k in patch.config!) &&
                              !supersededAliases.has(k),
                      ),
                  ),
                  ...patch.config,
              }
            : ex.config;
        const prevBlocked = new Set(readStrList(ex.config.blockedUserIds) ?? []);
        const nextBlocked = readStrList(nextConfig.blockedUserIds) ?? [];
        for (const uid of nextBlocked) {
            if (!prevBlocked.has(uid)) {
                this.debouncer.dropBySender(id, uid);
            }
        }
        return this.saveBot(
            "bot.updated",
            id,
            patch.name !== undefined ? reqStr(patch.name, "Bot name") : ex.name,
            ex.platform,
            pickNullable(patch.profileId, ex.profileId),
            patch.enabled ?? ex.enabled,
            nextConfig,
            ex.createdAt,
        );
    }

    deleteBot(id: string): boolean {
        this.stopTelegramAdapterAsync(id);
        this.stopMatrixAdapterAsync(id);
        this.stopOneBotAdapterAsync(id);
        return this.deleteSimple("DELETE FROM bots WHERE id = ?", id, "bot.deleted", { id });
    }

    validateOneBotReverseWs(
        botId: string,
        headers: Record<string, string | undefined>,
    ): {
        readonly ok: boolean;
        readonly status: number;
        readonly reason?: string;
        readonly selfId?: string;
    } {
        const bot = this.getBot(botId);
        if (!bot || !bot.enabled || bot.platform !== "onebot") {
            return { ok: false, status: 404, reason: "OneBot bot not found or disabled" };
        }
        const cfg = resolveOneBotConfig(bot.config);
        if (!cfg.accessToken && !cfg.allowUnauthenticatedWs) {
            return {
                ok: false,
                status: 401,
                reason: "OneBot reverse WS requires accessToken (or explicit allowUnauthenticatedWs)",
            };
        }
        const adapter = this.getOrCreateOneBotAdapter(bot);
        const check = adapter.validateReverseHeaders(headers);
        if (!check.ok) {
            return { ok: false, status: 401, reason: check.reason ?? "Unauthorized" };
        }
        return { ok: true, status: 200, ...(check.selfId ? { selfId: check.selfId } : {}) };
    }

    attachOneBotReverseWs(botId: string, socket: OneBotSocketLike, selfId?: string): void {
        const bot = this.getBot(botId);
        if (!bot || !bot.enabled || bot.platform !== "onebot") {
            socket.close(1008, "Bot unavailable");
            return;
        }
        const adapter = this.getOrCreateOneBotAdapter(bot);
        adapter.attachReverseSocket(socket, selfId);
    }

    listOutbox(filter?: {
        readonly botId?: string;
        readonly status?: BotOutboxStatus;
        readonly turnId?: string;
        readonly limit?: number;
    }): BotOutboxRecord[] {
        return this.botPersistence?.listOutbox(filter) ?? [];
    }

    /** Controlled operator/user-approved redelivery for failed or uncertain outbox entries. */
    async redeliverOutbox(outboxId: string): Promise<{
        readonly ok: boolean;
        readonly status: BotOutboxStatus | "not_found";
        readonly error?: string;
    }> {
        if (!this.botPersistence) {
            return { ok: false, status: "not_found", error: "Outbox persistence not configured" };
        }
        let requeued: BotOutboxRecord | null;
        try {
            requeued = this.botPersistence.requeueOutbox(outboxId);
        } catch (err) {
            return { ok: false, status: "not_found", error: Errors.message(err) };
        }
        if (!requeued) {
            return {
                ok: false,
                status: "not_found",
                error: "Outbox entry not found or not in failed/uncertain status",
            };
        }
        const binding = this.getBinding(requeued.bindingId);
        if (!binding) {
            this.botPersistence.markOutboxResult(outboxId, {
                status: "failed",
                errorCode: "binding_missing",
                errorMessage: "Binding no longer exists",
            });
            return { ok: false, status: "failed", error: "Binding no longer exists" };
        }
        const bot = this.getBot(requeued.botId);
        if (!bot?.enabled) {
            this.botPersistence.markOutboxResult(outboxId, {
                status: "failed",
                errorCode: "bot_disabled",
                errorMessage: "Bot not found or disabled",
            });
            return { ok: false, status: "failed", error: "Bot not found or disabled" };
        }
        let parsed: Record<string, unknown> = {};
        try {
            parsed = JSON.parse(requeued.payloadJson) as Record<string, unknown>;
        } catch {
            // ignore
        }
        const text = typeof parsed.text === "string" ? parsed.text : "";
        const replyToMessageId =
            typeof parsed.replyToMessageId === "string" ? parsed.replyToMessageId : undefined;
        const silent = typeof parsed.silent === "boolean" ? parsed.silent : undefined;
        const mode =
            parsed.mode === "supplement" || parsed.mode === "final" ? parsed.mode : undefined;
        const effectiveBinding: ChannelBinding =
            requeued.topicId !== (binding.topicId ?? "")
                ? { ...binding, topicId: requeued.topicId }
                : binding;
        const res = await this.sendPlatformText(
            bot,
            effectiveBinding,
            text,
            this.getPersona(binding.sessionId),
            {
                operationId: requeued.operationId,
                chunkIndex: requeued.chunkIndex,
                reconcileFirst: true,
                ...(replyToMessageId ? { replyToMessageId } : {}),
                ...(silent !== undefined ? { silent } : {}),
                ...(mode ? { mode } : {}),
            },
        );
        this.botPersistence.markOutboxResult(outboxId, {
            status: res.status,
            ...(res.status === "retryable"
                ? {
                      nextAttemptAt: new Date(
                          this.nowFn() +
                              Math.min(120_000, 10_000 * 2 ** Math.min(requeued.attempts, 4)),
                      ).toISOString(),
                  }
                : {}),
            ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        });
        this.recordDelivery(bot.id, {
            direction: "out",
            ok: res.status === "delivered",
            ...(res.errorMessage ? { summary: res.errorMessage } : {}),
        });
        return {
            ok: res.status === "delivered",
            status: res.status,
            ...(res.errorMessage ? { error: res.errorMessage } : {}),
        };
    }

    async testBot(botId: string, signal?: AbortSignal): Promise<BotTestResult> {
        const bot = this.getBot(botId);
        if (!bot) throw new Error(`Bot "${botId}" not found`);
        return testBotConnection(
            bot,
            {
                fetchImpl: this.fetchImpl,
                assertSafeUrl,
                getMatrixWhoami: async (targetBot, combinedSignal) => {
                    const adapter = this.getOrCreateMatrixAdapter(targetBot);
                    if (!adapter) throw new Error("Failed to initialize Matrix adapter");
                    return adapter.whoami(combinedSignal);
                },
                isOneBotConnected: (id) =>
                    this.onebotAdapters.get(id)?.adapter.isConnected() ?? false,
                timeoutMs: this.webhookTimeoutMs,
            },
            signal,
        );
    }

    // ─── Session Persona (1:1 per sessionId, independent of bindings) ────────

    getPersona(sessionId: string): SessionPersona | undefined {
        return this.queryOne(
            "SELECT * FROM session_personas WHERE session_id = ?",
            [sessionId],
            rowToPersona,
        );
    }

    upsertPersona(input: UpsertPersonaInput): SessionPersona {
        const sessionId = reqStr(input.sessionId, "Persona sessionId");
        const name = reqStr(input.name, "Persona name");
        this.ensureSessionMemoryScope?.(sessionId);
        return this.tx("persona.upserted", () => {
            const ex = this.getPersona(sessionId);
            const nextPolicy =
                input.policy === null
                    ? {}
                    : input.policy !== undefined
                      ? normalizeSessionBotPolicy(input.policy)
                      : (ex?.policy ?? {});
            this.botStore
                .stmt(UPSERT_PERSONA_SQL)
                .run(
                    sessionId,
                    name,
                    pickNullable(input.description, ex?.description),
                    pickNullable(input.systemPrompt, ex?.systemPrompt),
                    pickNullable(input.avatar, ex?.avatar),
                    JSON.stringify(nextPolicy),
                    (input.enabled ?? ex?.enabled ?? true) ? 1 : 0,
                    this.nowIso(),
                );
            const persona = this.getPersona(sessionId)!;
            return { result: persona, payload: { persona } };
        });
    }

    // ─── Channel Bindings CRUD ───────────────────────────────────────────────

    listBindings(filter: ListBindingsFilter = {}): ChannelBinding[] {
        return this.queryList(
            "channel_bindings",
            [
                ["bot_id", filter.botId],
                ["session_id", filter.sessionId],
                ["enabled", filter.enabled === undefined ? undefined : filter.enabled ? 1 : 0],
            ],
            rowToBinding,
        );
    }

    getBinding(id: string): ChannelBinding | undefined {
        return this.queryOne("SELECT * FROM channel_bindings WHERE id = ?", [id], rowToBinding);
    }

    // ─── Bot Profiles & Principals (Phase 0 Domain Identity & 4-Tier Auth) ──

    listProfiles(): BotProfile[] {
        const rows = this.botStore
            .stmt("SELECT * FROM bot_profiles ORDER BY created_at ASC, id ASC")
            .all() as Record<string, unknown>[];
        return rows.map(rowToBotProfile);
    }

    getProfile(id: string): BotProfile | undefined {
        return this.queryOne("SELECT * FROM bot_profiles WHERE id = ?", [id], rowToBotProfile);
    }

    upsertProfile(input: UpsertBotProfileInput): BotProfile {
        const name = reqStr(input.name, "Bot profile name");
        const id = input.id?.trim() || `prof_${randomUUID().slice(0, 12)}`;
        return this.tx("bot_profile.upserted", () => {
            const existing = this.getProfile(id);
            const now = this.nowIso();
            this.botStore
                .stmt(
                    `INSERT INTO bot_profiles (
                        id, name, description, system_prompt, avatar, default_memory_scope_id,
                        enabled, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        name = excluded.name,
                        description = excluded.description,
                        system_prompt = excluded.system_prompt,
                        avatar = excluded.avatar,
                        default_memory_scope_id = excluded.default_memory_scope_id,
                        enabled = excluded.enabled,
                        updated_at = excluded.updated_at`,
                )
                .run(
                    id,
                    name,
                    pickNullable(input.description, existing?.description),
                    pickNullable(input.systemPrompt, existing?.systemPrompt),
                    pickNullable(input.avatar, existing?.avatar),
                    pickNullable(input.defaultMemoryScopeId, existing?.defaultMemoryScopeId),
                    (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
                    existing?.createdAt ?? now,
                    now,
                );
            const profile = this.getProfile(id)!;
            return { result: profile, payload: { profile } };
        });
    }

    deleteProfile(id: string): boolean {
        return this.deleteSimple(
            "DELETE FROM bot_profiles WHERE id = ?",
            id,
            "bot_profile.deleted",
            {
                id,
            },
        );
    }

    listPrincipals(
        filter: { readonly botId?: string; readonly role?: BotPrincipalRole } = {},
    ): BotPrincipalRecord[] {
        const clauses: string[] = [];
        const params: string[] = [];
        if (filter.botId) {
            clauses.push("bot_id = ?");
            params.push(filter.botId);
        }
        if (filter.role) {
            clauses.push("role = ?");
            params.push(filter.role);
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.botStore
            .stmt(`SELECT * FROM bot_principals ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as Record<string, unknown>[];
        return rows.map(rowToBotPrincipal);
    }

    getPrincipalByUser(botId: string, platformUserId: string): BotPrincipalRecord | undefined {
        return this.queryOne(
            "SELECT * FROM bot_principals WHERE bot_id = ? AND platform_user_id = ? LIMIT 1",
            [botId, platformUserId],
            rowToBotPrincipal,
        );
    }

    upsertPrincipal(input: UpsertBotPrincipalInput): BotPrincipalRecord {
        const botId = reqStr(input.botId, "Principal botId");
        const platformUserId = reqStr(input.platformUserId, "Principal platformUserId");
        if (input.role !== "owner" && input.role !== "trusted" && input.role !== "member") {
            throw new Error(`Invalid principal role: "${String(input.role)}"`);
        }
        return this.tx("bot_principal.upserted", () => {
            const existing =
                (input.id
                    ? this.queryOne(
                          "SELECT * FROM bot_principals WHERE id = ?",
                          [input.id],
                          rowToBotPrincipal,
                      )
                    : undefined) ?? this.getPrincipalByUser(botId, platformUserId);
            const id = existing?.id ?? (input.id?.trim() || `prn_${randomUUID().slice(0, 12)}`);
            const now = this.nowIso();
            const nextCaps =
                input.capabilities === null
                    ? {}
                    : (input.capabilities ?? existing?.capabilities ?? {});
            this.botStore
                .stmt(
                    `INSERT INTO bot_principals (
                        id, bot_id, platform_user_id, display_name, role, capabilities_json,
                        enabled, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(bot_id, platform_user_id) DO UPDATE SET
                        display_name = excluded.display_name,
                        role = excluded.role,
                        capabilities_json = excluded.capabilities_json,
                        enabled = excluded.enabled,
                        updated_at = excluded.updated_at`,
                )
                .run(
                    id,
                    botId,
                    platformUserId,
                    pickNullable(input.displayName, existing?.displayName),
                    input.role,
                    JSON.stringify(nextCaps),
                    (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
                    existing?.createdAt ?? now,
                    now,
                );
            const principal = this.getPrincipalByUser(botId, platformUserId)!;
            if (!principal.enabled) {
                this.debouncer.dropBySender(botId, platformUserId);
            }
            return { result: principal, payload: { principal } };
        });
    }

    deletePrincipal(id: string): boolean {
        return this.deleteSimple(
            "DELETE FROM bot_principals WHERE id = ?",
            id,
            "bot_principal.deleted",
            { id },
        );
    }

    listPendingPairings(botId?: string): BotPairingChallenge[] {
        return this.accessControl.listPendingPairings(botId).map(
            (ch) =>
                compactObject({
                    code: ch.code,
                    botId: ch.botId,
                    platformUserId: ch.platformUserId,
                    displayName: ch.displayName,
                    chatType: ch.chatType,
                    externalChatId: ch.externalChatId,
                    topicId: ch.topicId,
                    lastText: ch.lastText,
                    createdAt: ch.createdAt,
                    expiresAt: ch.expiresAt,
                    status: ch.status,
                }) as BotPairingChallenge,
        );
    }

    approvePairing(input: {
        readonly code: string;
        readonly role?: BotPrincipalRole;
        readonly displayName?: string;
        readonly sessionId?: string;
    }): {
        readonly ok: boolean;
        readonly principal?: BotPrincipalRecord;
        readonly binding?: ChannelBinding;
        readonly error?: string;
    } {
        const cleanCode = input.code.trim().toUpperCase();
        const pending = this.accessControl
            .listPendingPairings()
            .find((ch) => ch.code.toUpperCase() === cleanCode);
        if (!pending) {
            return { ok: false, error: "Invalid, expired, or already used pairing code" };
        }
        const explicitSid = input.sessionId?.trim();
        if (explicitSid) {
            const existing = this.findBindingByExternalChat(
                pending.botId,
                pending.externalChatId,
                pending.chatType,
                pending.topicId,
            );
            try {
                this.assertNoMixedChatBinding(
                    explicitSid,
                    pending.botId,
                    pending.externalChatId,
                    pending.chatType,
                    existing?.id,
                    pending.platformUserId,
                );
            } catch (err) {
                return { ok: false, error: Errors.message(err) };
            }
        }
        const challenge = this.accessControl.approvePairing(input.code);
        if (!challenge) {
            return { ok: false, error: "Invalid, expired, or already used pairing code" };
        }
        const bot = this.getBot(challenge.botId);
        const existingOwners = this.listPrincipals({ botId: challenge.botId, role: "owner" });
        const role: BotPrincipalRole =
            input.role ?? (existingOwners.length === 0 ? "owner" : "member");
        const principal = this.upsertPrincipal({
            botId: challenge.botId,
            platformUserId: challenge.platformUserId,
            ...((input.displayName ?? challenge.displayName)
                ? { displayName: input.displayName ?? challenge.displayName }
                : {}),
            role,
            enabled: true,
        });
        // Auto-lock pairing once the first Owner is approved (unless owner explicitly re-enables it later).
        if (bot) {
            const nextCfg: Record<string, JsonValue> = { ...bot.config };
            let changed = false;
            if (role === "owner" && bot.config.allowPairing === undefined) {
                nextCfg.allowPairing = false;
                changed = true;
            }
            if (challenge.chatType !== "dm") {
                const curAllowed = Array.isArray(bot.config.allowedChatIds)
                    ? (bot.config.allowedChatIds as readonly unknown[]).map(String).filter(Boolean)
                    : [];
                if (!curAllowed.includes(challenge.externalChatId)) {
                    if (bot.config.groupPolicy === "disabled") nextCfg.groupPolicy = "allowlist";
                    nextCfg.allowedChatIds = [...curAllowed, challenge.externalChatId];
                    changed = true;
                }
            }
            if (changed) {
                this.updateBot(bot.id, { config: nextCfg });
            }
        }
        // Optionally bind this discovered chat directly to the selected (or compatible default) session.
        let binding: ChannelBinding | undefined;
        const targetSid =
            explicitSid ||
            (bot && challenge.chatType === "dm"
                ? readConfigStr(bot.config, ["sessionId", "defaultSessionId"])
                : undefined);
        if (targetSid) {
            const existing = this.findBindingByExternalChat(
                challenge.botId,
                challenge.externalChatId,
                challenge.chatType,
                challenge.topicId,
            );
            try {
                binding = existing
                    ? this.updateBinding(existing.id, { sessionId: targetSid, enabled: true })
                    : this.createBinding({
                          botId: challenge.botId,
                          sessionId: targetSid,
                          chatType: challenge.chatType,
                          externalChatId: challenge.externalChatId,
                          ...(challenge.topicId ? { topicId: challenge.topicId } : {}),
                          ...(challenge.displayName ? { label: challenge.displayName } : {}),
                      });
            } catch {
                // Default session was incompatible (e.g. Owner Hub vs non-owner); skip auto-bind safely.
            }
        }
        this.publishChannelNotice("bot_pairing.updated", { botId: challenge.botId });
        if (bot?.enabled) {
            this.fireAsync(
                () =>
                    this.sendDirectReply(
                        bot,
                        {
                            chatType: challenge.chatType,
                            externalChatId: challenge.externalChatId,
                            topicId: challenge.topicId,
                        },
                        `Access approved as ${role}. You can now chat with this bot.`,
                    ),
                `pairing:approved:${bot.id}`,
            );
        }
        return { ok: true, principal, ...(binding ? { binding } : {}) };
    }

    revokePairing(code: string): boolean {
        const revoked = this.accessControl.revokePairing(code);
        if (revoked) this.publishChannelNotice("bot_pairing.updated", { code });
        return revoked;
    }

    findBindingByExternalChat(
        botId: string,
        externalChatId: string,
        chatType?: ChannelChatType,
        topicId?: string,
    ): ChannelBinding | undefined {
        const normTopic = normalizeTopicId(topicId);
        if (chatType) {
            const exact = this.queryOne(
                "SELECT * FROM channel_bindings WHERE bot_id = ? AND chat_type = ? AND external_chat_id = ? AND topic_id = ? LIMIT 1",
                [botId, chatType, externalChatId, normTopic],
                rowToBinding,
            );
            if (exact) return exact;
            if (chatType !== "unknown") {
                return this.queryOne(
                    "SELECT * FROM channel_bindings WHERE bot_id = ? AND chat_type = 'unknown' AND external_chat_id = ? AND topic_id = ? ORDER BY created_at ASC, id ASC LIMIT 1",
                    [botId, externalChatId, normTopic],
                    rowToBinding,
                );
            }
            return undefined;
        }
        return this.queryOne(
            "SELECT * FROM channel_bindings WHERE bot_id = ? AND external_chat_id = ? AND topic_id = ? ORDER BY CASE WHEN chat_type = 'unknown' THEN 1 ELSE 0 END, created_at ASC, id ASC LIMIT 1",
            [botId, externalChatId, normTopic],
            rowToBinding,
        );
    }

    private resolveDmPeerUserId(
        botId: string,
        externalChatId: string,
        explicitSenderId?: string,
    ): string {
        if (explicitSenderId?.trim()) return explicitSenderId.trim();
        const bot = this.getBot(botId);
        if (bot?.platform === "matrix") {
            const peer = this.matrixAdapters.get(botId)?.adapter.getDirectPeer(externalChatId);
            if (peer) return peer;
        }
        return externalChatId;
    }

    private isOwnerExternalUser(
        botId: string,
        externalChatId: string,
        explicitSenderId?: string,
    ): boolean {
        const bot = this.getBot(botId);
        const peerId = this.resolveDmPeerUserId(botId, externalChatId, explicitSenderId);
        const ownerIds = bot ? (readStrList(bot.config.ownerUserIds) ?? []) : [];
        if (ownerIds.includes(peerId)) return true;
        const pr = this.getPrincipalByUser(botId, peerId);
        return Boolean(pr?.enabled && pr.role === "owner");
    }

    /** Returns true only when the session has zero enabled group/unknown bindings and zero non-owner DM bindings. */
    isOwnerOnlySession(sessionId: string): boolean {
        const active = this.listBindings({ sessionId, enabled: true });
        for (const b of active) {
            if (!b.chatType || b.chatType === "unknown" || isGroupChatType(b.chatType)) {
                return false;
            }
            if (!this.isOwnerExternalUser(b.botId, b.externalChatId)) {
                return false;
            }
        }
        return true;
    }

    private assertNoMixedChatBinding(
        sessionId: string,
        botId: string,
        externalChatId: string,
        nextChatType: ChannelChatType,
        excludeBindingId?: string,
        explicitSenderId?: string,
    ): void {
        const existing = this.listBindings({ sessionId, enabled: true }).filter(
            (b) => b.id !== excludeBindingId,
        );
        if (existing.length === 0) return;
        if (
            nextChatType === "unknown" ||
            existing.some((b) => !b.chatType || b.chatType === "unknown")
        ) {
            throw new Error(
                "Cannot combine an unclassified (unknown) chat with other bindings on the same session. Set Chat Type explicitly first.",
            );
        }
        const nextIsGroup = isGroupChatType(nextChatType);
        if (existing.some((b) => isGroupChatType(b.chatType) !== nextIsGroup)) {
            throw new Error(
                "Cannot mix private DM and group/room bindings on the same session for security isolation. Create a dedicated session for group chats.",
            );
        }
        if (nextChatType === "dm") {
            const nextIsOwner = this.isOwnerExternalUser(botId, externalChatId, explicitSenderId);
            if (
                existing.some(
                    (b) =>
                        b.chatType === "dm" &&
                        this.isOwnerExternalUser(b.botId, b.externalChatId) !== nextIsOwner,
                )
            ) {
                throw new Error(
                    "Cannot mix an Owner personal DM with a non-Owner DM on the same session for privacy isolation. Use a dedicated session for non-owner users.",
                );
            }
        }
    }

    createBinding(input: CreateBindingInput): ChannelBinding {
        const botId = reqStr(input.botId, "Channel binding botId");
        const sessionId = reqStr(input.sessionId, "Channel binding sessionId");
        const externalChatId = reqStr(input.externalChatId, "Channel binding externalChatId");
        const chatType = normalizeChatType(input.chatType);
        const topicId = normalizeTopicId(input.topicId);
        const enabled = input.enabled ?? true;
        if (enabled) this.assertNoMixedChatBinding(sessionId, botId, externalChatId, chatType);
        // Bot memory is strictly bound to the session (`session:<sessionId>`).
        const memoryScopeId = this.ensureSessionMemoryScope?.(sessionId) ?? `session:${sessionId}`;
        const policy = normalizeBindingPolicy(
            input.policy ?? (isGroupChatType(chatType) ? { toolProfile: "none" } : {}),
        );
        const id = input.id?.trim() || `bnd_${randomUUID().slice(0, 12)}`;
        return this.tx("channel_binding.created", () => {
            this.botStore
                .stmt(
                    `INSERT INTO channel_bindings (
                        id, bot_id, session_id, chat_type, external_chat_id, topic_id,
                        binding_version, memory_scope_id, profile_id, label, reply_mode,
                        inbound_enabled, outbound_enabled, policy_json, enabled, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    botId,
                    sessionId,
                    chatType,
                    externalChatId,
                    topicId,
                    memoryScopeId ?? null,
                    optStr(input.profileId) ?? null,
                    optStr(input.label) ?? null,
                    input.replyMode ?? "explicit_only",
                    (input.inboundEnabled ?? true) ? 1 : 0,
                    (input.outboundEnabled ?? true) ? 1 : 0,
                    JSON.stringify(policy),
                    enabled ? 1 : 0,
                    this.nowIso(),
                );
            const binding = this.getBinding(id)!;
            return { result: binding, payload: { binding } };
        });
    }

    updateBinding(bindingId: string, patch: UpdateBindingInput): ChannelBinding {
        return this.tx("channel_binding.updated", () => {
            const cur = this.getBinding(bindingId);
            if (!cur) throw new Error(`Channel binding "${bindingId}" not found`);
            const nextSessionId =
                patch.sessionId !== undefined
                    ? reqStr(patch.sessionId, "Channel binding sessionId")
                    : cur.sessionId;
            const nextChatType =
                patch.chatType !== undefined
                    ? normalizeChatType(patch.chatType)
                    : normalizeChatType(cur.chatType);
            const nextEnabled = patch.enabled ?? cur.enabled;
            if (nextEnabled) {
                this.assertNoMixedChatBinding(
                    nextSessionId,
                    cur.botId,
                    cur.externalChatId,
                    nextChatType,
                    bindingId,
                );
            }
            const nextPolicy =
                patch.policy === null
                    ? {}
                    : patch.policy !== undefined
                      ? normalizeBindingPolicy(patch.policy)
                      : (cur.policy ?? {});
            const nextScope =
                this.ensureSessionMemoryScope?.(nextSessionId) ?? `session:${nextSessionId}`;
            this.botStore
                .stmt(
                    `UPDATE channel_bindings
                     SET session_id = ?, chat_type = ?, label = ?, reply_mode = ?, inbound_enabled = ?,
                         outbound_enabled = ?, policy_json = ?, enabled = ?, memory_scope_id = ?, profile_id = ?,
                         binding_version = binding_version + 1
                     WHERE id = ?`,
                )
                .run(
                    nextSessionId,
                    nextChatType,
                    pickNullable(patch.label, cur.label),
                    patch.replyMode ?? cur.replyMode ?? "fallback",
                    (patch.inboundEnabled ?? cur.inboundEnabled ?? true) ? 1 : 0,
                    (patch.outboundEnabled ?? cur.outboundEnabled ?? true) ? 1 : 0,
                    JSON.stringify(nextPolicy),
                    nextEnabled ? 1 : 0,
                    nextScope,
                    pickNullable(patch.profileId, cur.profileId),
                    bindingId,
                );
            const updated = this.getBinding(bindingId)!;
            return { result: updated, payload: { binding: updated } };
        });
    }

    async discoverChats(botId: string): Promise<readonly DiscoveredChat[]> {
        const bot = this.getBot(botId);
        if (!bot) throw new Error(`Bot "${botId}" not found`);
        if (bot.platform === "onebot") {
            const adapter =
                this.onebotAdapters.get(bot.id)?.adapter ?? this.getOrCreateOneBotAdapter(bot);
            return adapter.listChats();
        }
        if (bot.platform === "matrix") {
            const adapter =
                this.matrixAdapters.get(bot.id)?.adapter ?? this.getOrCreateMatrixAdapter(bot);
            return adapter ? adapter.listChats() : [];
        }
        return this.listBindings({ botId }).map(
            (b) =>
                compactObject({
                    chatType: b.chatType ?? "unknown",
                    externalChatId: b.externalChatId,
                    title: b.label || b.externalChatId,
                }) as DiscoveredChat,
        );
    }

    listInbox(filter?: {
        readonly botId?: string;
        readonly status?: BotInboxStatus;
        readonly limit?: number;
    }): BotInboxRecord[] {
        return this.botPersistence?.listInbox(filter) ?? [];
    }

    private readDailyTokenUsage(
        botId: string,
        sinceIso: string,
    ): {
        readonly total: number;
        readonly input: number;
        readonly output: number;
        readonly cached: number;
        readonly byChat: Map<string, number>;
        readonly bySender: Map<string, number>;
    } {
        const rows = this.store
            .stmt(
                `SELECT origin_json, usage_json FROM turns
                 WHERE created_at >= ?
                   AND origin_json IS NOT NULL
                   AND usage_json IS NOT NULL
                   AND json_valid(origin_json)
                   AND json_extract(origin_json, '$.botId') = ?`,
            )
            .all(sinceIso, botId) as { origin_json: string; usage_json: string }[];
        const nonNeg = (v: unknown): number => {
            const n = Number(v);
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
        };
        let total = 0;
        let input = 0;
        let output = 0;
        let cached = 0;
        const byChat = new Map<string, number>();
        const bySender = new Map<string, number>();
        for (const r of rows) {
            try {
                const origin = JSON.parse(r.origin_json) as {
                    externalChatId?: string;
                    senderId?: string;
                };
                const u = JSON.parse(r.usage_json) as {
                    inputTokens?: number;
                    outputTokens?: number;
                    cachedTokens?: number;
                    totalTokens?: number;
                };
                const inp = nonNeg(u.inputTokens);
                const out = nonNeg(u.outputTokens);
                const cac = nonNeg(u.cachedTokens);
                const tot = nonNeg(u.totalTokens) || inp + out;
                input += inp;
                output += out;
                cached += cac;
                total += tot;
                if (origin.externalChatId) {
                    byChat.set(
                        origin.externalChatId,
                        (byChat.get(origin.externalChatId) ?? 0) + tot,
                    );
                }
                if (origin.senderId) {
                    bySender.set(origin.senderId, (bySender.get(origin.senderId) ?? 0) + tot);
                }
            } catch {
                // ignore malformed rows
            }
        }
        return { total, input, output, cached, byChat, bySender };
    }

    getQuotaUsage(botId: string): BotQuotaUsage {
        const bot = this.getBot(botId);
        const now = new Date();
        const windowStartUtc = new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
        ).toISOString();
        const botLimit = readPosInt(bot?.config.maxTurnsPerDay);
        const senderLimit = readPosInt(bot?.config.maxTurnsPerSenderPerDay);
        const botTokenLimit = readPosInt(bot?.config.maxTokensPerDay);
        const senderTokenLimit = readPosInt(bot?.config.maxTokensPerSenderPerDay);
        const breakdown = this.botPersistence?.getDailyQuotaBreakdown(botId, windowStartUtc) ?? {
            botUsed: 0,
            byChat: [],
            bySender: [],
        };
        const tok = this.readDailyTokenUsage(botId, windowStartUtc);
        const bindings = this.listBindings({ botId });
        const limitByChat = new Map<string, number>();
        const tokenLimitByChat = new Map<string, number>();
        for (const b of bindings) {
            if (b.policy?.maxTurnsPerDay)
                limitByChat.set(b.externalChatId, b.policy.maxTurnsPerDay);
            if (b.policy?.maxTokensPerDay) {
                tokenLimitByChat.set(b.externalChatId, b.policy.maxTokensPerDay);
            }
        }
        const chatMap = new Map<string, number>();
        for (const c of breakdown.byChat) chatMap.set(c.externalChatId, c.used);
        for (const cid of tok.byChat.keys()) if (!chatMap.has(cid)) chatMap.set(cid, 0);
        const senderMap = new Map<string, number>();
        for (const s of breakdown.bySender) senderMap.set(s.senderId, s.used);
        for (const sid of tok.bySender.keys()) if (!senderMap.has(sid)) senderMap.set(sid, 0);

        return compactObject({
            botId,
            windowStartUtc,
            botUsed: breakdown.botUsed,
            botLimit,
            senderLimit,
            botTokensUsed: tok.total,
            botInputTokens: tok.input,
            botOutputTokens: tok.output,
            botCachedTokens: tok.cached,
            botTokenLimit,
            senderTokenLimit,
            byChat: Array.from(chatMap.entries()).map(([externalChatId, used]) =>
                compactObject({
                    externalChatId,
                    used,
                    limit: limitByChat.get(externalChatId),
                    tokensUsed: tok.byChat.get(externalChatId) ?? 0,
                    tokenLimit: tokenLimitByChat.get(externalChatId),
                }),
            ),
            bySender: Array.from(senderMap.entries()).map(([senderId, used]) =>
                compactObject({
                    senderId,
                    used,
                    limit: senderLimit,
                    tokensUsed: tok.bySender.get(senderId) ?? 0,
                    tokenLimit: senderTokenLimit,
                }),
            ),
        }) as BotQuotaUsage;
    }

    getMatrixE2eeStatus(botId: string): MatrixE2eeStatus {
        const bot = this.getBot(botId);
        if (!bot || bot.platform !== "matrix") {
            return {
                botId,
                enabled: false,
                ready: false,
                encryptedRoomCount: 0,
                pendingVerifications: [],
                lastError: "Not a Matrix channel",
            };
        }
        const entry = this.matrixAdapters.get(bot.id);
        if (entry) return entry.adapter.getE2eeStatus();
        const cfg = resolveMatrixConfig(bot.config);
        return compactObject({
            botId,
            enabled: bot.config.enableE2ee !== false,
            ready: false,
            userId: cfg?.userId,
            deviceId: cfg?.deviceId,
            encryptedRoomCount: 0,
            pendingVerifications: [],
        }) as MatrixE2eeStatus;
    }

    async resolveMatrixVerification(
        botId: string,
        transactionId: string,
        accept: boolean,
    ): Promise<{ readonly ok: boolean; readonly detail: string }> {
        const entry = this.matrixAdapters.get(botId);
        if (!entry) return { ok: false, detail: "Matrix adapter is not currently running" };
        const res = await entry.adapter.resolveSasVerification(transactionId, accept);
        this.publishChannelNotice("bot_e2ee.updated", { botId, transactionId, accept });
        return res;
    }

    deleteBinding(id: string, expectedSessionId?: string): boolean {
        return this.tx("channel_binding.deleted", () => {
            const del = this.botStore
                .stmt(
                    "DELETE FROM channel_bindings WHERE id = ? AND (? IS NULL OR session_id = ?) RETURNING session_id, bot_id",
                )
                .get(id, expectedSessionId ?? null, expectedSessionId ?? null) as
                { session_id: string; bot_id: string } | undefined;
            return del
                ? { result: true, payload: { id, sessionId: del.session_id, botId: del.bot_id } }
                : { result: false, payload: null, skipPublish: true };
        });
    }

    cleanupDeletedSession(sessionId: string): void {
        this.botStore.deleteSessionData(sessionId);
        this.sessionOrigin.delete(sessionId);
        this.explicitSentBySession.delete(sessionId);
    }

    // ─── Inbound Webhook, Outbound Forwarding & MCP Tool ─────────────────────

    isUserAccessRevoked(botId: string, platformUserId: string): boolean {
        if (this.accessControl.isUserRevoked(botId, platformUserId)) return true;
        const bot = this.getBot(botId);
        if (bot && readStrList(bot.config.blockedUserIds)?.includes(platformUserId)) return true;
        const existing = this.getPrincipalByUser(botId, platformUserId);
        return Boolean(existing && !existing.enabled);
    }

    /**
     * TG-8: Migrate external_chat_id across bindings when a Telegram group upgrades to supergroup,
     * incrementing binding_version so stale outbound tasks fail closed.
     * Handles UNIQUE conflicts if a binding for newChatId already exists and syncs allowedChatIds.
     */
    migrateChatId(botId: string, oldChatId: string, newChatId: string, updateId?: number): number {
        if (!oldChatId || !newChatId || oldChatId === newChatId) return 0;
        const migrated = this.tx("channel_binding.migrated", () => {
            const oldRows = this.botStore
                .stmt(
                    "SELECT id, topic_id FROM channel_bindings WHERE bot_id = ? AND external_chat_id = ?",
                )
                .all(botId, oldChatId) as { id: string; topic_id: string }[];
            let changes = 0;
            for (const row of oldRows) {
                const conflict = this.botStore
                    .stmt(
                        `SELECT id FROM channel_bindings
                         WHERE bot_id = ? AND chat_type = 'supergroup' AND external_chat_id = ? AND topic_id = ?`,
                    )
                    .get(botId, newChatId, row.topic_id) as { id: string } | undefined;
                if (conflict) {
                    this.botStore
                        .stmt(
                            `UPDATE channel_bindings
                             SET enabled = 0, inbound_enabled = 0, outbound_enabled = 0, binding_version = binding_version + 1
                             WHERE id = ?`,
                        )
                        .run(row.id);
                    this.botStore
                        .stmt(
                            "UPDATE channel_bindings SET binding_version = binding_version + 1 WHERE id = ?",
                        )
                        .run(conflict.id);
                } else {
                    this.botStore
                        .stmt(
                            `UPDATE channel_bindings
                             SET external_chat_id = ?, chat_type = 'supergroup', binding_version = binding_version + 1
                             WHERE id = ?`,
                        )
                        .run(newChatId, row.id);
                }
                changes += 1;
            }
            const botRow = this.botStore
                .stmt("SELECT config_json FROM bots WHERE id = ?")
                .get(botId) as { config_json?: string } | undefined;
            if (botRow?.config_json) {
                try {
                    const cfg = JSON.parse(botRow.config_json) as Record<string, unknown>;
                    if (Array.isArray(cfg.allowedChatIds)) {
                        const ids = cfg.allowedChatIds.map(String);
                        if (ids.includes(oldChatId)) {
                            const next = Array.from(
                                new Set(ids.map((id) => (id === oldChatId ? newChatId : id))),
                            );
                            cfg.allowedChatIds = next;
                            this.botStore
                                .stmt(
                                    "UPDATE bots SET config_json = ?, updated_at = ? WHERE id = ?",
                                )
                                .run(JSON.stringify(cfg), this.nowIso(), botId);
                        }
                    }
                } catch {
                    // ignore malformed config_json
                }
            }
            return changes > 0
                ? { result: changes, payload: { botId, oldChatId, newChatId, count: changes } }
                : { result: 0, payload: null, skipPublish: true };
        });
        if (updateId !== undefined && this.botPersistence) {
            this.botPersistence.setSyncCursor(botId, "telegram_update_id", String(updateId));
        }
        return migrated;
    }

    async handleWebhook(
        botId: string,
        body: unknown,
        headers?: Record<string, string | readonly string[] | undefined>,
        rawBody?: Buffer,
    ): Promise<WebhookHandleResult> {
        if (this.closed) return failWebhook(503, "Channel domain is closed");
        const bot = this.getBot(botId);
        if (!bot) return failWebhook(404, `Bot "${botId}" not found`);
        if (!bot.enabled) return failWebhook(409, "Bot is disabled", { botId: bot.id });

        const expectedSecret = resolveWebhookSecret(bot.config, true);
        if (!expectedSecret && bot.config.allowUnauthenticatedWebhook !== true) {
            this.recordDelivery(bot.id, {
                direction: "in",
                ok: false,
                summary: "Webhook secret is not configured (fail-closed)",
            });
            return failWebhook(401, "Webhook secret is required", { botId: bot.id });
        }
        if (expectedSecret) {
            const authMode =
                bot.platform === "telegram" || bot.config.webhookAuthMode === "secret"
                    ? "secret"
                    : "hmac";
            if (authMode === "hmac" && !rawBody) {
                return failWebhook(400, "Raw request body is required for HMAC verification", {
                    botId: bot.id,
                });
            }
            const rawBuf = rawBody ?? Buffer.from(JSON.stringify(body ?? {}), "utf8");
            const replayWindowSec =
                typeof bot.config.replayWindowSec === "number"
                    ? bot.config.replayWindowSec
                    : undefined;
            const verified = verifyWebhookSignature({
                rawBody: rawBuf,
                headers: headers ?? {},
                secret: expectedSecret,
                authMode,
                ...(replayWindowSec !== undefined ? { replayWindowSec } : {}),
                nowMs: this.nowFn(),
            });
            if (!verified.ok) {
                this.recordDelivery(bot.id, {
                    direction: "in",
                    ok: false,
                    summary: verified.reason ?? "Invalid webhook signature",
                });
                return failWebhook(
                    verified.statusCode,
                    verified.reason ?? "Invalid webhook signature",
                    { botId: bot.id },
                );
            }
        }
        const botUsername = readConfigStr(bot.config, ["botUsername", "username"]);
        const extracted = extractInboundFromPayload(bot.platform, body, botUsername);
        if (bot.platform === "telegram" && extracted.migrateToChatId && extracted.externalChatId) {
            this.migrateChatId(
                bot.id,
                extracted.externalChatId,
                extracted.migrateToChatId,
                extracted.updateId,
            );
            return {
                ok: true,
                status: 200,
                botId: bot.id,
                externalChatId: extracted.migrateToChatId,
            };
        }
        if (
            bot.platform === "telegram" &&
            extracted.callbackQueryId &&
            !isInteractionCallbackData(extracted.callbackData)
        ) {
            const token = resolveTelegramToken(bot.config);
            if (token) {
                const adapter = this.getOrCreateTelegramAdapter(bot, token);
                if (adapter.answerCallbackQuery) {
                    this.fireAsync(
                        () => adapter.answerCallbackQuery!(extracted.callbackQueryId!),
                        `callback:${bot.id}`,
                    );
                }
            }
        }
        if (!extracted.externalChatId) {
            return failWebhook(400, "Missing externalChatId", { botId: bot.id });
        }

        // TG-2: Persist inbound event into bot_inbox BEFORE returning webhook ACK
        let inboxId: string | undefined;
        if (this.botPersistence) {
            const chatType = normalizeChatType(extracted.chatType);
            const topicId = normalizeTopicId(extracted.topicId);
            const fallbackEventId = createHash("sha256")
                .update(rawBody ?? Buffer.from(JSON.stringify(body ?? {}), "utf8"))
                .digest("hex")
                .slice(0, 24);
            const platformEventId = extracted.platformEventId ?? `wh_${fallbackEventId}`;
            const envelope: InboundEnvelope = compactObject({
                platform: bot.platform,
                botId: bot.id,
                platformEventId,
                chatType,
                externalChatId: extracted.externalChatId,
                topicId,
                senderId: extracted.senderId ?? extracted.externalChatId,
                senderDisplayName: extracted.senderName,
                messageId: extracted.messageId ?? platformEventId,
                text: extracted.text ?? "",
                attachments: extracted.attachments,
                mediaGroupId: extracted.mediaGroupId,
                isMention: extracted.isMention,
                isBotSelf: extracted.isBotSelf,
                receivedAt: this.nowIso(),
            }) as InboundEnvelope;
            const recorded = this.botPersistence.recordInboxEvent({
                envelope,
                ...(extracted.updateId !== undefined
                    ? {
                          syncCursor: {
                              cursorKey: "telegram_update_id",
                              cursorValue: String(extracted.updateId),
                          },
                      }
                    : {}),
            });
            if (recorded.duplicate) {
                return {
                    ok: true,
                    status: 200,
                    botId: bot.id,
                    externalChatId: extracted.externalChatId,
                };
            }
            inboxId = recorded.record.id;
        }

        const allowPayloadSid = bot.config.allowPayloadSessionId === true;
        const inboundPayload = {
            externalChatId: extracted.externalChatId,
            text: extracted.text ?? "",
            ...compactObject({
                chatType: extracted.chatType,
                topicId: extracted.topicId,
                senderId: extracted.senderId,
                senderName: extracted.senderName,
                sessionId: allowPayloadSid ? extracted.sessionId : undefined,
                messageId: extracted.messageId,
                replyToMessageId: extracted.replyToMessageId,
                platformEventId: extracted.platformEventId,
                updateId: extracted.updateId,
                mediaGroupId: extracted.mediaGroupId,
                isMention: extracted.isMention,
                isBotSelf: extracted.isBotSelf,
                attachments: extracted.attachments,
                callbackQueryId: extracted.callbackQueryId,
                callbackData: extracted.callbackData,
                inboxId,
            }),
        };
        if (this.botPersistence && inboxId) {
            // TG-2: Return ACK immediately after durable bot_inbox commit; process asynchronously.
            this.fireAsync(
                () => this.processInboundMessage(bot, inboundPayload),
                `webhook:${bot.id}:${inboxId}`,
            );
            return {
                ok: true,
                status: 202,
                botId: bot.id,
                externalChatId: extracted.externalChatId,
            };
        }
        return this.processInboundMessage(bot, inboundPayload);
    }

    async sendMessage(input: {
        readonly sessionId: string;
        readonly text: string;
        readonly bindingId?: string;
    }): Promise<ChannelDeliveryResult[]> {
        if (this.closed) return [];
        const text = reqStr(input.text, "Channel message text");
        const targets = input.bindingId
            ? (() => {
                  const found = this.getBinding(input.bindingId);
                  if (!found || found.sessionId !== input.sessionId) {
                      throw new Error(
                          `Channel binding "${input.bindingId}" not found in session "${input.sessionId}"`,
                      );
                  }
                  return found.enabled ? [found] : [];
              })()
            : this.listBindings({ sessionId: input.sessionId, enabled: true });
        if (!targets.length) return [];
        const persona = this.getPersona(input.sessionId);
        return Promise.all(targets.map((b) => this.deliverToBinding(b, text, persona)));
    }

    getToolRegistration(): ToolDomainRegistration {
        const handlers = createBotToolHandlers({
            listBindings: (filter) => this.listBindings(filter),
            getBinding: (id) => this.getBinding(id),
            getBot: (id) => this.getBot(id),
            readTurnOrigin: (sessionId, threadId) => this.readTurnOrigin(sessionId, threadId),
            ...(this.resolveAttachment ? { resolveAttachment: this.resolveAttachment } : {}),
            sendMedia: async ({
                bot,
                binding,
                targetTopicId,
                text,
                file,
                replyToMessageId,
                silent,
            }) => {
                const messageIds: string[] = [];
                try {
                    if (bot.platform === "matrix") {
                        const cfg = resolveMatrixConfig(bot.config);
                        if (!cfg) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
                        await assertSafeUrl(cfg.homeserverUrl);
                        const adapter = this.getOrCreateMatrixAdapter(bot);
                        if (!adapter)
                            throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
                        const res = await adapter.sendMedia({
                            externalChatId: binding.externalChatId,
                            ...(targetTopicId ? { topicId: targetTopicId } : {}),
                            file,
                            ...(text ? { caption: text } : {}),
                            ...(replyToMessageId ? { replyToMessageId } : {}),
                            operationId: `media_${randomUUID().slice(0, 12)}`,
                        });
                        if (res.platformMessageId) messageIds.push(res.platformMessageId);
                        const ok = res.status === "delivered";
                        this.recordDelivery(bot.id, {
                            direction: "out",
                            ok,
                            ...(res.errorMessage ? { summary: res.errorMessage } : {}),
                        });
                        return {
                            status: ok
                                ? "delivered"
                                : res.status === "uncertain"
                                  ? "uncertain"
                                  : "failed",
                            messageIds,
                            chunkCount: ok ? 1 : 0,
                            ...(res.errorMessage ? { error: res.errorMessage } : {}),
                        };
                    }
                    if (bot.platform === "onebot") {
                        const res = await this.getOrCreateOneBotAdapter(bot).sendMedia({
                            chatType: binding.chatType ?? "unknown",
                            externalChatId: binding.externalChatId,
                            file,
                            ...(text ? { caption: text } : {}),
                            ...(replyToMessageId ? { replyToMessageId } : {}),
                        });
                        if (res.platformMessageId) messageIds.push(res.platformMessageId);
                        const ok = res.status === "delivered";
                        this.recordDelivery(bot.id, {
                            direction: "out",
                            ok,
                            ...(res.errorMessage ? { summary: res.errorMessage } : {}),
                        });
                        return {
                            status: ok
                                ? "delivered"
                                : res.status === "uncertain"
                                  ? "uncertain"
                                  : "failed",
                            messageIds,
                            chunkCount: ok ? 1 : 0,
                            ...(res.errorMessage ? { error: res.errorMessage } : {}),
                        };
                    }
                    const token = resolveTelegramToken(bot.config);
                    if (!token) throw new Error(`Telegram bot "${bot.id}" is missing token`);
                    const adapter = this.getOrCreateTelegramAdapter(bot, token);
                    if (!adapter.sendDocument) {
                        throw new Error("Telegram adapter does not support media");
                    }
                    const sendOpts = compactObject({
                        topicId: targetTopicId || undefined,
                        replyToMessageId,
                        silent,
                    });
                    const caption = text ? text.slice(0, 1024) : undefined;
                    const mid = await adapter.sendDocument(binding.externalChatId, file, {
                        ...sendOpts,
                        ...(caption ? { caption } : {}),
                    });
                    if (mid) messageIds.push(mid);
                    let chunkCount = 1;
                    if (text.length > 1024) {
                        const extraIds = await adapter.sendMessage(
                            binding.externalChatId,
                            text.slice(1024),
                            sendOpts,
                        );
                        messageIds.push(...extraIds);
                        chunkCount += Math.max(1, extraIds.length);
                    }
                    this.recordDelivery(bot.id, { direction: "out", ok: true });
                    return { status: "delivered", messageIds, chunkCount };
                } catch (err) {
                    const error = err instanceof Error ? err.message : String(err);
                    this.recordDelivery(bot.id, { direction: "out", ok: false, summary: error });
                    return {
                        status: messageIds.length > 0 ? "uncertain" : "failed",
                        messageIds,
                        chunkCount: messageIds.length,
                        error,
                    };
                }
            },
            sendForward: async ({ bot, binding, text, senderName }) => {
                if (bot.platform !== "onebot") {
                    return {
                        status: "failed",
                        messageIds: [],
                        chunkCount: 0,
                        error: `Platform "${bot.platform}" does not support forward nodes`,
                    };
                }
                const res = await this.getOrCreateOneBotAdapter(bot).sendForward({
                    chatType: binding.chatType ?? "unknown",
                    externalChatId: binding.externalChatId,
                    text,
                    ...(senderName ? { senderName } : {}),
                });
                const ok = res.status === "delivered";
                this.recordDelivery(bot.id, {
                    direction: "out",
                    ok,
                    ...(res.errorMessage ? { summary: res.errorMessage } : {}),
                });
                return {
                    status: ok ? "delivered" : res.status === "uncertain" ? "uncertain" : "failed",
                    messageIds: res.platformMessageId ? [res.platformMessageId] : [],
                    chunkCount: ok ? 1 : 0,
                    ...(res.errorMessage ? { error: res.errorMessage } : {}),
                };
            },
            sendText: ({
                binding,
                sessionId,
                text,
                operationId,
                replyToMessageId,
                silent,
                mode,
                buttons,
            }) =>
                this.deliverToBinding(binding, text, this.getPersona(sessionId), {
                    operationId,
                    ...(replyToMessageId ? { replyToMessageId } : {}),
                    ...(silent !== undefined ? { silent } : {}),
                    ...(buttons?.length
                        ? {
                              inlineKeyboard: buttons.map((row) =>
                                  row.map(
                                      (b) =>
                                          compactObject({
                                              text: b.text,
                                              callback_data: b.callbackData,
                                              url: b.url,
                                          }) as TelegramInlineButton,
                                  ),
                              ),
                          }
                        : {}),
                    mode,
                }),
            sendReaction: async ({ bot, binding, messageId, emoji, remove }) => {
                if (bot.platform === "onebot") {
                    await this.getOrCreateOneBotAdapter(bot).react({
                        externalChatId: binding.externalChatId,
                        topicId: "",
                        messageId,
                        emoji,
                    });
                    return { ok: true };
                }
                if (bot.platform === "matrix") {
                    if (remove) {
                        throw new Error("Matrix does not support removing reactions in chat_react");
                    }
                    const cfg = resolveMatrixConfig(bot.config);
                    if (!cfg) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
                    await assertSafeUrl(cfg.homeserverUrl);
                    const adapter = this.getOrCreateMatrixAdapter(bot);
                    if (!adapter) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
                    await adapter.react({
                        externalChatId: binding.externalChatId,
                        topicId: binding.topicId ?? "",
                        messageId,
                        emoji,
                    });
                    return { ok: true };
                }
                const token = resolveTelegramToken(bot.config);
                if (!token) throw new Error(`Telegram bot "${bot.id}" is missing token`);
                const adapter = this.getOrCreateTelegramAdapter(bot, token);
                if (!adapter.setMessageReaction) {
                    return { ok: false, unsupportedPlatform: true };
                }
                await adapter.setMessageReaction(binding.externalChatId, messageId, emoji, remove);
                return { ok: true };
            },
            markExplicitSent: (key, bindingId, topicId) => {
                let sent = this.explicitSentBySession.get(key);
                if (!sent) {
                    sent = new Set<string>();
                    this.explicitSentBySession.set(key, sent);
                }
                sent.add(`${bindingId}\0${topicId}`);
            },
        });
        return {
            domain: "channel",
            available: (scope) => this.isBotSession(scope.sessionId),
            capabilityHint:
                "Use `chat_channels` to inspect bound external channels, `chat_send` to send messages or media, and `chat_react` to react to a message.",
            tools: [
                {
                    name: "chat_channels",
                    description:
                        "List bound external chat channels, capabilities, and the current turn's origin binding.",
                    readOnly: true,
                    tier: "direct",
                    inputSchema: CHAT_CHANNELS_SCHEMA,
                    execute: (input, ctx) => handlers.handleChatChannels(input, ctx.scope),
                },
                {
                    name: "chat_send",
                    description:
                        "Send a user-facing message or media to a bound external chat channel (Telegram/Matrix/OneBot/Webhook). Set asImage=true (with optional short caption) to render rich Markdown/tables/code as a crisp PNG card; on OneBot (QQ) set asForward=true to send copyable forwarded chat nodes; long messages auto-render as an image unless asImage=false.",
                    readOnly: false,
                    tier: "direct",
                    inputSchema: CHAT_SEND_SCHEMA,
                    execute: (input, ctx) => handlers.handleChatSend(input, ctx.scope),
                },
                {
                    name: "chat_react",
                    description:
                        "Add or remove an emoji reaction on a message in a bound chat channel.",
                    readOnly: false,
                    tier: "deferred",
                    inputSchema: CHAT_REACT_SCHEMA,
                    execute: (input, ctx) => handlers.handleChatReact(input, ctx.scope),
                },
            ],
        };
    }

    isBotSession(sessionId?: string): boolean {
        if (!sessionId) return false;
        if (this.listBindings({ sessionId, enabled: true }).length > 0) return true;
        return this.listBots().some(
            (b) =>
                b.enabled &&
                readConfigStr(b.config, ["sessionId", "defaultSessionId"]) === sessionId,
        );
    }

    buildBotContext(sessionId: string, originBindingId?: string): string | undefined {
        const persona = this.getPersona(sessionId);
        const bindings = this.listBindings({ sessionId, enabled: true });
        const originBinding = originBindingId
            ? bindings.find((b) => b.id === originBindingId)
            : bindings[0];
        const originBot = originBinding ? this.getBot(originBinding.botId) : undefined;
        const profileId = originBinding?.profileId ?? originBot?.profileId;
        const profile = profileId ? this.getProfile(profileId) : undefined;
        const parts: string[] = [];
        if (profile?.enabled !== false && profile?.systemPrompt?.trim()) {
            parts.push(profile.systemPrompt.trim());
        }
        if (persona?.enabled !== false && persona?.systemPrompt?.trim()) {
            parts.push(persona.systemPrompt.trim());
        }
        if (bindings.length > 0) {
            const lines = bindings.map((b) => {
                const bot = this.getBot(b.botId);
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

    private readTurnOrigin(
        sessionId: string,
        threadId?: string,
    ): {
        readonly turnId?: string;
        readonly bindingId?: string;
        readonly chatType?: ChannelChatType;
        readonly topicId?: string;
        readonly messageId?: string;
        readonly canCrossChannelSend?: boolean;
        readonly toolProfile?: BotToolProfile;
        readonly longMessageMode?: BotLongMessageMode;
    } {
        if (threadId) {
            // Prioritize the currently RUNNING turn so a newly queued turn from another binding
            // cannot hijack the active turn's origin binding.
            const row = this.store
                .stmt(
                    `SELECT id, origin_json FROM turns
                     WHERE thread_id = ?
                     ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT 1`,
                )
                .get(threadId) as { id?: string; origin_json?: string | null } | undefined;
            if (row) {
                if (!row.origin_json) return compactObject({ turnId: optStr(row.id) });
                try {
                    const parsed = JSON.parse(row.origin_json) as Record<string, unknown>;
                    return compactObject({
                        turnId: optStr(row.id),
                        bindingId: optStr(parsed.bindingId),
                        chatType: parsed.chatType ? normalizeChatType(parsed.chatType) : undefined,
                        topicId: optStr(parsed.topicId),
                        messageId: optStr(parsed.messageId),
                        canCrossChannelSend:
                            typeof parsed.canCrossChannelSend === "boolean"
                                ? parsed.canCrossChannelSend
                                : undefined,
                        toolProfile: optStr(parsed.toolProfile) as BotToolProfile | undefined,
                        longMessageMode: optStr(parsed.longMessageMode) as
                            BotLongMessageMode | undefined,
                    });
                } catch {
                    return compactObject({ turnId: optStr(row.id) });
                }
            }
        }
        return compactObject({ bindingId: this.sessionOrigin.get(sessionId) });
    }

    // ─── Internal Helpers ────────────────────────────────────────────────────

    private saveBot(
        eventKind: "bot.created" | "bot.updated",
        id: string,
        name: string,
        platform: BotPlatform,
        profileId: string | null,
        enabled: boolean,
        config: JsonObject,
        createdAt?: string,
    ): BotRecord {
        if (!asObj(config)) throw new Error("Bot config must be a JSON object");
        const record = this.tx(eventKind, () => {
            const now = this.nowIso();
            this.botStore
                .stmt(UPSERT_BOT_SQL)
                .run(
                    id,
                    name,
                    platform,
                    profileId,
                    enabled ? 1 : 0,
                    JSON.stringify(config),
                    createdAt ?? now,
                    now,
                );
            const bot = this.getBot(id)!;
            return { result: bot, payload: { bot: sanitizeBot(bot) } };
        });
        this.reconcileBot(record);
        return record;
    }

    private queryOne<T>(
        sql: string,
        params: readonly string[],
        mapRow: (row: Record<string, unknown>) => T,
    ): T | undefined {
        const row = this.botStore.stmt(sql).get(...params) as Record<string, unknown> | undefined;
        return row ? mapRow(row) : undefined;
    }

    private queryList<T>(
        table: "bots" | "channel_bindings",
        pairs: readonly [string, string | number | undefined][],
        mapRow: (row: Record<string, unknown>) => T,
    ): T[] {
        const clauses: string[] = [];
        const params: (string | number)[] = [];
        for (const [col, val] of pairs) {
            if (val !== undefined) {
                clauses.push(`${col} = ?`);
                params.push(val);
            }
        }
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.botStore
            .stmt(`SELECT * FROM ${table} ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as Record<string, unknown>[];
        return rows.map(mapRow);
    }

    private deleteSimple(sql: string, key: string, eventKind: string, payload: JsonValue): boolean {
        return this.tx(eventKind, () =>
            this.botStore.stmt(sql).run(key).changes === 0
                ? { result: false, payload: null, skipPublish: true }
                : { result: true, payload },
        );
    }

    private onBusEvent(event: ChangeEventEnvelope): void {
        if (this.closed) return;
        if (event.kind === "interaction.created") {
            const payload = asObj(event.payload);
            const interaction = asObj(payload?.interaction) as unknown as Interaction | undefined;
            if (interaction?.id && interaction.threadId) {
                this.fireAsync(
                    () => this.deliverInteractionCard(interaction),
                    `interaction:create:${interaction.id}`,
                );
            }
            return;
        }
        if (event.kind === "interaction.resolved" || event.kind === "interaction.cancelled") {
            const payload = asObj(event.payload);
            const interaction = asObj(payload?.interaction) as unknown as Interaction | undefined;
            if (interaction?.id) {
                const status = event.kind === "interaction.cancelled" ? "cancelled" : "resolved";
                const summary =
                    interaction.resolution?.decision ??
                    (interaction.resolution?.answers ? "answered" : undefined);
                this.fireAsync(
                    () => this.interactionBridge.markTerminal(interaction.id, status, summary),
                    `interaction:terminal:${interaction.id}`,
                );
            }
            return;
        }
        if (
            event.kind === "turn.completed" ||
            event.kind === "turn.failed" ||
            event.kind === "turn.aborted"
        ) {
            const payload = asObj(event.payload);
            const turn = asObj(payload?.turn);
            const turnId = optStr(turn?.id) ?? optStr(payload?.turnId);
            if (turnId) {
                this.finalizeStreamingDraft(turnId, event.kind === "turn.completed");
                this.explicitSentBySession.delete(turnId);
            }
            const threadId = optStr(turn?.threadId) ?? optStr(payload?.threadId);
            if (threadId) {
                const row = this.store
                    .stmt("SELECT session_id, role FROM threads WHERE id = ?")
                    .get(threadId) as { session_id: string; role: string } | undefined;
                if (row && (row.role === "main" || row.role === "automation")) {
                    this.stopTypingHeartbeat(row.session_id);
                    if (event.kind === "turn.failed") {
                        const rawErr =
                            optStr(turn?.error) ?? optStr(payload?.error) ?? "请求处理失败";
                        const shortErr = rawErr
                            .split(/\r?\n/u)[0]!
                            .replace(/^Error:\s*/iu, "")
                            .trim()
                            .slice(0, 140);
                        const originBid = this.readTurnOrigin(row.session_id, threadId).bindingId;
                        const target = originBid ? this.getBinding(originBid) : undefined;
                        if (target?.enabled && target.outboundEnabled !== false) {
                            this.fireAsync(
                                () =>
                                    this.deliverToBinding(
                                        target,
                                        `⚠️ 处理出错，请稍后再试（${shortErr}）`,
                                        this.getPersona(row.session_id),
                                    ),
                                `turn_failed:${row.session_id}`,
                            );
                        }
                    }
                    if (row.role === "main") this.sessionOrigin.delete(row.session_id);
                    this.explicitSentBySession.delete(row.session_id);
                }
            }
            return;
        }
        if (event.kind !== "item.created") return;
        try {
            const payload = asObj(event.payload);
            const item = asObj(payload?.item);
            if (!item || item.kind !== "assistant_message") return;
            const text = optStr(item.text);
            if (!text) return;

            let sessionId = optStr(payload?.sessionId);
            let isAutomationThread = false;
            // Verify threads.role is "main" or "automation" whenever item.threadId is present.
            if (typeof item.threadId === "string" && item.threadId.trim()) {
                const row = this.store
                    .stmt("SELECT session_id, role FROM threads WHERE id = ?")
                    .get(item.threadId) as { session_id: string; role: string } | undefined;
                if (!row || (row.role !== "main" && row.role !== "automation")) return;
                isAutomationThread = row.role === "automation";
                sessionId = row.session_id;
            }
            if (!sessionId) return;

            // Prefer persisted task-scoped turn.origin over volatile in-memory sessionOrigin (§1.2)
            let originBindingId: string | undefined;
            let originBindingVersion: number | undefined;
            let silentWhenOk = false;
            const turnId = optStr(item.turnId);
            if (turnId) {
                const turnRow = this.store
                    .stmt("SELECT origin_json FROM turns WHERE id = ?")
                    .get(turnId) as { origin_json?: string } | undefined;
                if (turnRow?.origin_json) {
                    try {
                        const parsed = JSON.parse(turnRow.origin_json) as {
                            bindingId?: string;
                            bindingVersion?: number;
                            silentWhenOk?: boolean;
                        };
                        if (parsed.silentWhenOk === true) silentWhenOk = true;
                        if (typeof parsed.bindingId === "string" && parsed.bindingId) {
                            originBindingId = parsed.bindingId;
                            if (typeof parsed.bindingVersion === "number") {
                                originBindingVersion = parsed.bindingVersion;
                            }
                        }
                    } catch {
                        // ignore malformed origin_json
                    }
                }
            }
            if (silentWhenOk && isSilentControlWord(text)) {
                return;
            }
            if (isAutomationThread && !originBindingId) return;
            if (!originBindingId) {
                originBindingId = this.sessionOrigin.get(sessionId);
            }
            if (turnId && this.streamingDrafts.has(turnId)) return;
            const sentSet =
                (turnId ? this.explicitSentBySession.get(turnId) : undefined) ??
                this.explicitSentBySession.get(sessionId);
            const wasExplicitlySent = (b: ChannelBinding): boolean =>
                Boolean(sentSet?.has(`${b.id}\0${b.topicId ?? ""}`));
            const allBindings = this.listBindings({ sessionId, enabled: true }).filter(
                (b) => b.outboundEnabled !== false && b.replyMode !== "explicit_only",
            );
            const bindings = originBindingId
                ? allBindings.filter(
                      (b) =>
                          ((b.id === originBindingId &&
                              (originBindingVersion === undefined ||
                                  (b.bindingVersion ?? 1) === originBindingVersion)) ||
                              b.replyMode === "auto") &&
                          !wasExplicitlySent(b),
                  )
                : allBindings.filter((b) => b.replyMode === "auto" && !wasExplicitlySent(b));
            if (!bindings.length) return;
            const persona = this.getPersona(sessionId);
            this.fireAsync(
                () =>
                    Promise.allSettled(
                        bindings.map((b) => this.deliverToBinding(b, text, persona)),
                    ),
                `forward:${sessionId}`,
            );
        } catch (error) {
            this.reportError(error, `bus:${event.kind}`);
        }
    }

    private async sendPlatformText(
        bot: BotRecord,
        binding: ChannelBinding,
        text: string,
        persona?: SessionPersona,
        opts: {
            readonly operationId: string;
            readonly chunkIndex?: number;
            readonly reconcileFirst?: boolean;
            readonly replyToMessageId?: string;
            readonly silent?: boolean;
            readonly mode?: ChatDeliveryMode;
            readonly inlineKeyboard?: readonly (readonly TelegramInlineButton[])[];
        } = { operationId: `op_${randomUUID().slice(0, 12)}` },
    ): Promise<{
        readonly status: BotOutboxStatus;
        readonly statusCode?: number;
        readonly platformMessageId?: string;
        readonly messageIds?: readonly string[];
        readonly errorCode?: string;
        readonly errorMessage?: string;
    }> {
        const chunkIndex = opts.chunkIndex ?? 0;
        try {
            if (bot.platform === "telegram") {
                const token = resolveTelegramToken(bot.config);
                if (!token) throw new Error(`Telegram bot "${bot.id}" is missing token`);
                const sendOpts = compactObject({
                    topicId: binding.topicId || undefined,
                    replyToMessageId: opts.replyToMessageId,
                    silent: opts.silent,
                    inlineKeyboard: opts.inlineKeyboard,
                });
                const ids = await this.getOrCreateTelegramAdapter(bot, token).sendMessage(
                    binding.externalChatId,
                    text,
                    Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
                );
                return {
                    status: "delivered",
                    ...(ids.length > 0
                        ? { platformMessageId: ids[ids.length - 1], messageIds: ids }
                        : {}),
                };
            }
            if (bot.platform === "matrix" || bot.platform === "onebot") {
                const payload: OutboundPayload = {
                    operationId: opts.operationId,
                    bindingId: binding.id,
                    chatType: binding.chatType ?? "unknown",
                    externalChatId: binding.externalChatId,
                    topicId: bot.platform === "matrix" ? (binding.topicId ?? "") : "",
                    chunkIndex,
                    text,
                    ...(opts.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
                    ...(opts.mode ? { mode: opts.mode } : {}),
                };
                if (bot.platform === "matrix" && opts.reconcileFirst) {
                    const cfg = resolveMatrixConfig(bot.config);
                    if (!cfg) {
                        return {
                            status: "failed",
                            errorCode: "missing_credentials",
                            errorMessage: "Matrix bot missing credentials",
                        };
                    }
                    await assertSafeUrl(cfg.homeserverUrl);
                    const adapter = this.getOrCreateMatrixAdapter(bot);
                    if (!adapter) {
                        return {
                            status: "failed",
                            errorCode: "missing_credentials",
                            errorMessage: "Matrix bot missing credentials",
                        };
                    }
                    const reconciled = await adapter.reconcileUncertain(payload);
                    if (reconciled) {
                        return {
                            status: reconciled.status,
                            ...(reconciled.platformMessageId
                                ? { platformMessageId: reconciled.platformMessageId }
                                : {}),
                            ...(reconciled.errorCode ? { errorCode: reconciled.errorCode } : {}),
                            ...(reconciled.errorMessage
                                ? { errorMessage: reconciled.errorMessage }
                                : {}),
                        };
                    }
                }
                const res = await this.sendViaChannelAdapter(bot, payload);
                return {
                    status: res.status,
                    ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
                    ...(res.errorCode ? { errorCode: res.errorCode } : {}),
                    ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
                };
            }
            const url = readConfigStr(bot.config, ["webhookUrl", "outboundUrl", "url"]);
            if (!url) throw new Error(`Webhook bot "${bot.id}" is missing outbound webhookUrl`);
            await assertSafeUrl(url);
            assertSafeWebhookUrl(url);
            const secret = resolveWebhookSecret(bot.config);
            const bodyStr = JSON.stringify(
                compactObject({
                    botId: bot.id,
                    bindingId: binding.id,
                    sessionId: binding.sessionId,
                    externalChatId: binding.externalChatId,
                    topicId: binding.topicId || undefined,
                    text,
                    persona,
                    timestamp: this.nowIso(),
                }),
            );
            const signed = secret
                ? signWebhookPayload(Buffer.from(bodyStr, "utf8"), secret, this.nowFn())
                : undefined;
            const res = await this.fetchImpl(url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(signed
                        ? {
                              "x-harness-timestamp": signed.timestamp,
                              "x-harness-signature-256": signed.signature,
                          }
                        : {}),
                },
                body: bodyStr,
                redirect: "manual",
                signal: AbortSignal.timeout(this.webhookTimeoutMs),
            });
            if (!res.ok) {
                return {
                    status: "failed",
                    statusCode: res.status,
                    errorCode: `http_${res.status}`,
                    errorMessage: `Webhook POST failed with HTTP ${res.status}`,
                };
            }
            return { status: "delivered", statusCode: res.status };
        } catch (error) {
            return { status: "failed", errorMessage: Errors.message(error) };
        }
    }

    private async deliverToBinding(
        binding: ChannelBinding,
        text: string,
        persona?: SessionPersona,
        opts?: {
            readonly operationId?: string;
            readonly replyToMessageId?: string;
            readonly silent?: boolean;
            readonly mode?: ChatDeliveryMode;
            readonly inlineKeyboard?: readonly (readonly TelegramInlineButton[])[];
        },
    ): Promise<ChannelDeliveryResult> {
        if (this.closed) return failDelivery(binding, "webhook", "Channel domain is closed");
        const bot = this.getBot(binding.botId);
        if (!bot?.enabled) {
            return failDelivery(binding, bot?.platform ?? "webhook", "Bot not found or disabled");
        }
        const operationId = opts?.operationId ?? `op_${randomUUID().slice(0, 12)}`;
        const topicId = bot.platform === "onebot" ? "" : (binding.topicId ?? "");
        const enqueued = this.botPersistence?.enqueueOutbox({
            operationId,
            botId: bot.id,
            bindingId: binding.id,
            bindingVersion: binding.bindingVersion ?? 1,
            topicId,
            chunkIndex: 0,
            initialStatus: "sending",
            payload: {
                operationId,
                bindingId: binding.id,
                chatType: binding.chatType ?? "unknown",
                externalChatId: binding.externalChatId,
                topicId,
                chunkIndex: 0,
                text,
                ...(opts?.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
                ...(opts?.silent !== undefined ? { silent: opts.silent } : {}),
                ...(opts?.mode ? { mode: opts.mode } : {}),
            },
        });
        if (enqueued && !enqueued.inserted) {
            const ok = enqueued.record.status === "delivered";
            return ok
                ? {
                      bindingId: binding.id,
                      botId: bot.id,
                      platform: bot.platform,
                      externalChatId: binding.externalChatId,
                      ok: true,
                      status: "delivered",
                      ...(enqueued.record.platformMessageId
                          ? { platformMessageId: enqueued.record.platformMessageId }
                          : {}),
                  }
                : failDelivery(
                      binding,
                      bot.platform,
                      enqueued.record.errorMessage ??
                          `Duplicate outbox entry (${enqueued.record.status})`,
                      enqueued.record.status,
                  );
        }
        const outboxId = enqueued?.record.id;

        const res = await this.sendPlatformText(bot, binding, text, persona, {
            operationId,
            ...(opts?.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
            ...(opts?.silent !== undefined ? { silent: opts.silent } : {}),
            ...(opts?.mode ? { mode: opts.mode } : {}),
            ...(opts?.inlineKeyboard ? { inlineKeyboard: opts.inlineKeyboard } : {}),
        });
        if (outboxId && this.botPersistence) {
            this.botPersistence.markOutboxResult(outboxId, {
                status: res.status,
                ...(res.status === "retryable"
                    ? {
                          nextAttemptAt: new Date(this.nowFn() + 10_000).toISOString(),
                      }
                    : {}),
                ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
                ...(res.errorCode ? { errorCode: res.errorCode } : {}),
                ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
            });
        }
        if (res.status === "delivered") {
            this.recordDelivery(bot.id, { direction: "out", ok: true });
            return {
                bindingId: binding.id,
                botId: bot.id,
                platform: bot.platform,
                externalChatId: binding.externalChatId,
                ok: true,
                status: "delivered",
                ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
                ...(res.messageIds ? { messageIds: res.messageIds } : {}),
            };
        }
        const msg = res.errorMessage ?? `${bot.platform} send ${res.status}`;
        this.recordDelivery(bot.id, { direction: "out", ok: false, summary: msg });
        this.reportError(new Error(msg), `deliver:${bot.id}:${binding.id}`);
        return failDelivery(binding, bot.platform, msg, res.status);
    }

    private async processInboundMessage(
        bot: BotRecord,
        msg: {
            readonly externalChatId: string;
            readonly chatType?: ChannelChatType;
            readonly topicId?: string;
            readonly text: string;
            readonly senderId?: string;
            readonly senderName?: string;
            readonly sessionId?: string;
            readonly messageId?: string;
            readonly replyToMessageId?: string;
            readonly platformEventId?: string;
            readonly updateId?: number;
            readonly mediaGroupId?: string;
            readonly isMention?: boolean;
            readonly isBotSelf?: boolean;
            readonly attachments?: readonly InboundAttachment[];
            readonly callbackQueryId?: string;
            readonly callbackData?: string;
            readonly inboxId?: string;
        },
    ): Promise<WebhookHandleResult> {
        const chatType = normalizeChatType(msg.chatType);
        const topicId = normalizeTopicId(msg.topicId);
        const meta = { botId: bot.id, externalChatId: msg.externalChatId };
        if (this.closed) return failWebhook(503, "Channel domain is closed", { botId: bot.id });
        const rawText = msg.text.trim();
        const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0);
        if (!rawText && !hasAttachments) {
            return failWebhook(400, "Missing inbound text", { botId: bot.id });
        }
        const text =
            rawText ||
            (msg.attachments ?? [])
                .map((a) => `[Attachment: ${a.kind}${a.fileName ? ` ${a.fileName}` : ""}]`)
                .join(" ");

        const senderId = msg.senderId?.trim() || msg.externalChatId;
        const envelope: InboundEnvelope = compactObject({
            platform: bot.platform,
            botId: bot.id,
            platformEventId:
                msg.platformEventId ??
                (msg.updateId !== undefined
                    ? `tg_upd_${msg.updateId}`
                    : `inb_${randomUUID().slice(0, 12)}`),
            chatType,
            externalChatId: msg.externalChatId,
            topicId,
            senderId,
            senderDisplayName: msg.senderName,
            messageId: msg.messageId ?? msg.platformEventId ?? `msg_${randomUUID().slice(0, 8)}`,
            text,
            attachments: msg.attachments,
            mediaGroupId: msg.mediaGroupId,
            isMention: msg.isMention,
            isBotSelf: msg.isBotSelf,
            receivedAt: this.nowIso(),
        }) as InboundEnvelope;

        const dbPrincipal = msg.senderId?.trim()
            ? this.getPrincipalByUser(bot.id, msg.senderId.trim())
            : undefined;
        const ownerIds = Array.isArray(bot.config.ownerUserIds)
            ? (bot.config.ownerUserIds as readonly unknown[]).map(String).filter(Boolean)
            : [];
        const hasOwners =
            ownerIds.length > 0 || this.listPrincipals({ botId: bot.id, role: "owner" }).length > 0;
        const existingBinding = this.findBindingByExternalChat(
            bot.id,
            msg.externalChatId,
            chatType,
            topicId,
        );
        const policy = buildAccessPolicy(bot, hasOwners, existingBinding?.policy);
        const effectivePrincipal = dbPrincipal
            ? {
                  role: dbPrincipal.role,
                  capabilities: dbPrincipal.capabilities,
                  enabled: dbPrincipal.enabled,
              }
            : msg.senderId?.trim() && ownerIds.includes(msg.senderId.trim())
              ? { role: "owner" as const, enabled: true }
              : null;

        // Allow authorized Owner/Trusted approval commands (`allow <shortId>` / `deny <shortId>`)
        // in groups without requiring @mention or tripping group access rules.
        if (
            rawText &&
            effectivePrincipal &&
            effectivePrincipal.enabled !== false &&
            !policy.blockedUserIds?.includes(senderId) &&
            isExplicitApprovalShortIdCommand(rawText) &&
            (await this.interactionBridge.tryResolveFreeText({
                botId: bot.id,
                externalChatId: msg.externalChatId,
                chatType,
                ...(topicId ? { topicId } : {}),
                ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}),
                role: effectivePrincipal.role,
                ...(effectivePrincipal.capabilities
                    ? { capabilities: effectivePrincipal.capabilities }
                    : {}),
                text: rawText,
            }))
        ) {
            return { ok: true, status: 200, ...meta };
        }

        const isOwnerGroupAllow =
            effectivePrincipal?.role === "owner" &&
            chatType !== "dm" &&
            /^\/allow(?:@\S+)?(?:\s|$)/iu.test(rawText);

        // Handle Owner `/allow` in a group BEFORE session creation so it never spawns an Owner-privileged session.
        if (isOwnerGroupAllow) {
            this.allowExternalChat(bot, msg.externalChatId);
            await this.sendDirectReply(
                bot,
                { chatType, externalChatId: msg.externalChatId, topicId },
                `已放行当前群/聊天 (${msg.externalChatId})，默认纯聊天隔离模式（0 工具 + 独立记忆域），@我即可对话。`,
            );
            return { ok: true, status: 200, ...meta };
        }

        const decision = this.accessControl.evaluateInbound(envelope, policy, effectivePrincipal);

        if (!decision.allowed) {
            if (msg.updateId !== undefined && this.botPersistence) {
                this.botPersistence.setSyncCursor(
                    bot.id,
                    "telegram_update_id",
                    String(msg.updateId),
                );
            }
            if (decision.reason === "mention_required" && chatType !== "dm") {
                const attTags = (msg.attachments ?? []).map((a) =>
                    a.kind === "image"
                        ? "[图片]"
                        : `[${a.kind}${a.fileName ? `: ${a.fileName}` : ""}]`,
                );
                const summary = [rawText, ...attTags].filter(Boolean).join(" ").trim();
                if (summary) {
                    this.recordGroupContext(
                        bot.id,
                        msg.externalChatId,
                        msg.senderName ?? senderId,
                        summary,
                    );
                }
            }
            if (
                decision.reason === "self_message" ||
                decision.reason === "mention_required" ||
                decision.reason === "blocked" ||
                decision.reason === "group_disabled" ||
                decision.reason === "chat_not_allowed" ||
                decision.reason === "dm_disabled"
            ) {
                // Silent drop: NEVER pollute bot_inbox, NEVER spam groups, NEVER trigger pairing from strangers in groups.
                return { ok: true, status: 200, ...meta };
            }
            if (
                decision.reason === "pairing_required" &&
                decision.pairingChallenge &&
                chatType === "dm"
            ) {
                const challenge = decision.pairingChallenge;
                this.publishChannelNotice("bot_pairing.updated", { botId: bot.id });
                const replyText = `Waiting for owner approval in Harness Web UI (code: ${challenge.code}).`;
                this.fireAsync(
                    () =>
                        this.sendDirectReply(
                            bot,
                            { chatType, externalChatId: msg.externalChatId, topicId },
                            replyText,
                        ),
                    `pairing:${bot.id}`,
                );
                this.recordDelivery(bot.id, {
                    direction: "in",
                    ok: false,
                    summary: `Pending approval for ${msg.senderName ?? senderId}`,
                });
                return failWebhook(403, "Pairing required", meta);
            }
            // Only allow discovery pairing in DM when explicitly permitted (or before any Owner exists).
            if (
                decision.reason === "user_not_allowed" &&
                chatType === "dm" &&
                policy.allowPairing
            ) {
                const challenge = this.accessControl.issueOrGetPairing(envelope);
                this.publishChannelNotice("bot_pairing.updated", { botId: bot.id });
                if (!hasOwners) {
                    this.fireAsync(
                        () =>
                            this.sendDirectReply(
                                bot,
                                { chatType, externalChatId: msg.externalChatId, topicId },
                                `Waiting for owner approval in Harness Web UI (code: ${challenge.code}).`,
                            ),
                        `pairing:discover:${bot.id}`,
                    );
                }
            }
            const statusCode = decision.reason === "rate_limited" ? 429 : 403;
            return failWebhook(statusCode, `Access denied (${decision.reason})`, meta);
        }

        let inboxId = msg.inboxId;
        if (!inboxId && this.botPersistence) {
            const recorded = this.botPersistence.recordInboxEvent({
                envelope,
                ...(msg.updateId !== undefined
                    ? {
                          syncCursor: {
                              cursorKey: "telegram_update_id",
                              cursorValue: String(msg.updateId),
                          },
                      }
                    : {}),
            });
            if (recorded.duplicate) {
                return { ok: true, status: 200, ...meta };
            }
            inboxId = recorded.record.id;
        }
        const principal = {
            role: decision.role,
            capabilities: decision.capabilities,
        };
        let binding = existingBinding;
        if (binding && binding.chatType === "unknown" && chatType !== "unknown") {
            binding = this.updateBinding(binding.id, { chatType });
        }
        const boundSessionId = readConfigStr(bot.config, ["sessionId", "defaultSessionId"]);
        const newChatRouting =
            bot.config.newChatRouting === "manual_only" ||
            bot.config.newChatRouting === "shared_dm_session" ||
            bot.config.newChatRouting === "auto_session"
                ? bot.config.newChatRouting
                : boundSessionId
                  ? "shared_dm_session"
                  : "auto_session";
        if (!binding) {
            if (newChatRouting === "manual_only" && !msg.sessionId) {
                if (inboxId && this.botPersistence) {
                    this.botPersistence.updateInboxStatus(inboxId, {
                        status: "failed",
                        rejectReason: "manual_binding_required",
                    });
                }
                return failWebhook(
                    404,
                    "Chat is not bound and channel requires manual binding",
                    meta,
                );
            }
            const profileId = bot.profileId;
            const senderIsOwner = this.isOwnerExternalUser(
                bot.id,
                msg.externalChatId,
                msg.senderId,
            );
            const canUseDefaultSession =
                newChatRouting === "shared_dm_session" &&
                Boolean(boundSessionId) &&
                chatType === "dm" &&
                senderIsOwner &&
                this.isOwnerOnlySession(boundSessionId!);
            const targetSessionId =
                msg.sessionId ??
                (canUseDefaultSession ? boundSessionId : undefined) ??
                (await this.resolveOrCreateSession?.(
                    compactObject({
                        bot,
                        chatType,
                        externalChatId: msg.externalChatId,
                        topicId: topicId || undefined,
                        senderId: msg.senderId,
                        senderName: msg.senderName,
                        memoryScopeId: "auto:session",
                        profileId,
                        role: principal.role,
                        capabilities: principal.capabilities,
                    }) as Parameters<ChannelResolveSessionFn>[0],
                ));
            if (this.closed) {
                if (inboxId && this.botPersistence) {
                    this.botPersistence.updateInboxStatus(inboxId, {
                        status: "failed",
                        rejectReason: "channel_closed",
                    });
                }
                return failWebhook(503, "Channel domain is closed", { botId: bot.id });
            }
            if (!targetSessionId) {
                if (inboxId && this.botPersistence) {
                    this.botPersistence.updateInboxStatus(inboxId, {
                        status: "failed",
                        rejectReason: "no_session",
                    });
                }
                return failWebhook(404, "No session resolved for inbound channel message", meta);
            }
            const sessionScopeId =
                this.ensureSessionMemoryScope?.(targetSessionId) ?? `session:${targetSessionId}`;
            try {
                binding = this.createBinding({
                    ...meta,
                    chatType,
                    ...(topicId ? { topicId } : {}),
                    sessionId: targetSessionId,
                    memoryScopeId: sessionScopeId,
                    ...(profileId ? { profileId } : {}),
                    ...compactObject({ label: msg.senderName }),
                });
            } catch (error) {
                const raced = this.findBindingByExternalChat(
                    bot.id,
                    msg.externalChatId,
                    chatType,
                    topicId,
                );
                if (!raced) throw error;
                binding = raced;
            }
        }
        if (!binding.enabled || binding.inboundEnabled === false) {
            if (inboxId && this.botPersistence) {
                this.botPersistence.updateInboxStatus(inboxId, {
                    status: "failed",
                    rejectReason: "binding_disabled",
                });
            }
            return failWebhook(409, "Channel binding is disabled", {
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
            });
        }
        this.recordDelivery(bot.id, {
            direction: "in",
            ok: true,
            summary: `${msg.externalChatId}: ${text.slice(0, 60)}`,
        });
        if (bot.platform === "telegram") {
            const token = resolveTelegramToken(bot.config);
            if (token) {
                const adapter = this.getOrCreateTelegramAdapter(bot, token);
                if (adapter.sendChatAction) {
                    this.fireAsync(
                        () =>
                            adapter.sendChatAction!(
                                msg.externalChatId,
                                "typing",
                                topicId || undefined,
                            ),
                        `typing:${bot.id}`,
                    );
                }
            }
        }
        if (msg.callbackData && isInteractionCallbackData(msg.callbackData)) {
            const cbResult = await this.interactionBridge.handleCallback({
                callbackData: msg.callbackData,
                botId: bot.id,
                externalChatId: msg.externalChatId,
                ...(topicId ? { topicId } : {}),
                role: principal.role,
                ...(principal.capabilities ? { capabilities: principal.capabilities } : {}),
            });
            if (bot.platform === "telegram" && msg.callbackQueryId) {
                const token = resolveTelegramToken(bot.config);
                if (token) {
                    const adapter = this.getOrCreateTelegramAdapter(bot, token);
                    void adapter
                        .answerCallbackQuery?.(msg.callbackQueryId, cbResult.toast)
                        .catch(() => undefined);
                }
            }
            if (inboxId && this.botPersistence) {
                this.botPersistence.updateInboxStatus(inboxId, { status: "completed" });
            }
            return {
                ok: true,
                status: 200,
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
            };
        }

        const botUsername = readConfigStr(bot.config, ["botUsername", "username"]);
        const parsedSlash = parseSlashCommand(text, botUsername);
        if (parsedSlash) {
            const mergedHandlers: SlashCommandHandlers = {
                ...(this.getSessionStatus
                    ? { status: (c) => this.getSessionStatus!(c.sessionId) }
                    : {}),
                ...(this.abortSession
                    ? {
                          stop: async (c, canStopOthers) => {
                              if (!canStopOthers) {
                                  return "Permission denied: /stop requires owner or stopOthers capability.";
                              }
                              const aborted = await this.abortSession!(c.sessionId);
                              return aborted
                                  ? "Stopped the active turn."
                                  : "No active turn to stop.";
                          },
                      }
                    : {}),
                allowChat: (c) => {
                    const cur = this.getBot(c.botId);
                    if (!cur) return "Bot not found.";
                    this.allowExternalChat(cur, c.externalChatId);
                    return `已放行当前群/聊天 (${c.externalChatId})，@我即可对话。`;
                },
                muteChat: (c) => {
                    const cur = this.getBot(c.botId);
                    if (!cur) return "Bot not found.";
                    const allowed = new Set(readStrList(cur.config.allowedChatIds) ?? []);
                    const blocked = new Set(readStrList(cur.config.blockedChatIds) ?? []);
                    allowed.delete(c.externalChatId);
                    blocked.add(c.externalChatId);
                    this.updateBot(cur.id, {
                        config: {
                            ...cur.config,
                            allowedChatIds: Array.from(allowed),
                            blockedChatIds: Array.from(blocked),
                        },
                    });
                    return `已屏蔽当前群/聊天 (${c.externalChatId})。`;
                },
                banUser: (c, uid) => {
                    const cur = this.getBot(c.botId);
                    if (!cur) return "Bot not found.";
                    const blocked = new Set(readStrList(cur.config.blockedUserIds) ?? []);
                    blocked.add(uid);
                    this.updateBot(cur.id, {
                        config: { ...cur.config, blockedUserIds: Array.from(blocked) },
                    });
                    return `已拉黑用户 ${uid}。`;
                },
                unbanUser: (c, uid) => {
                    const cur = this.getBot(c.botId);
                    if (!cur) return "Bot not found.";
                    const blocked = new Set(readStrList(cur.config.blockedUserIds) ?? []);
                    blocked.delete(uid);
                    this.updateBot(cur.id, {
                        config: { ...cur.config, blockedUserIds: Array.from(blocked) },
                    });
                    return `已解除拉黑用户 ${uid}。`;
                },
                ...this.slashHandlers,
            };
            try {
                const reply = await routeSlashCommand(
                    parsedSlash,
                    {
                        botId: bot.id,
                        bindingId: binding.id,
                        sessionId: binding.sessionId,
                        externalChatId: msg.externalChatId,
                        chatType,
                        ...(topicId ? { topicId } : {}),
                        ...(msg.senderId ? { senderId: msg.senderId } : {}),
                        ...(msg.senderName ? { senderName: msg.senderName } : {}),
                        role: principal.role,
                        ...(principal.capabilities ? { capabilities: principal.capabilities } : {}),
                        args: parsedSlash.args,
                    },
                    mergedHandlers,
                );
                await this.deliverToBinding(binding, reply, this.getPersona(binding.sessionId));
                if (inboxId && this.botPersistence) {
                    this.botPersistence.updateInboxStatus(inboxId, {
                        status: "completed",
                        rejectReason: "slash_command",
                    });
                }
                return {
                    ok: true,
                    status: 200,
                    ...meta,
                    bindingId: binding.id,
                    sessionId: binding.sessionId,
                };
            } catch (err) {
                const errMsg = Errors.message(err);
                this.reportError(err, `slash:${bot.id}:${parsedSlash.command}`);
                await this.deliverToBinding(
                    binding,
                    `Command /${parsedSlash.command} failed: ${errMsg}`,
                    this.getPersona(binding.sessionId),
                ).catch(() => undefined);
                if (inboxId && this.botPersistence) {
                    this.botPersistence.updateInboxStatus(inboxId, {
                        status: "failed",
                        rejectReason: errMsg,
                    });
                }
                return failWebhook(500, errMsg, {
                    ...meta,
                    bindingId: binding.id,
                    sessionId: binding.sessionId,
                });
            }
        }

        if (
            text &&
            (await this.interactionBridge.tryResolveFreeText({
                botId: bot.id,
                externalChatId: msg.externalChatId,
                chatType,
                ...(topicId ? { topicId } : {}),
                ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}),
                role: principal.role,
                ...(principal.capabilities ? { capabilities: principal.capabilities } : {}),
                text,
            }))
        ) {
            if (inboxId && this.botPersistence) {
                this.botPersistence.updateInboxStatus(inboxId, { status: "completed" });
            }
            return {
                ok: true,
                status: 200,
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
            };
        }
        if (this.dispatchInbound) {
            const memoryScopeId =
                this.ensureSessionMemoryScope?.(binding.sessionId) ??
                `session:${binding.sessionId}`;
            const debounceDisabled = bot.config.debounceMs === 0;
            if (debounceDisabled) {
                const quotaErr = this.reserveBotDailyQuota(
                    bot,
                    msg.senderId,
                    inboxId,
                    undefined,
                    binding,
                );
                if (quotaErr) {
                    if (inboxId && this.botPersistence) {
                        this.botPersistence.updateInboxStatus(inboxId, {
                            status: "failed",
                            rejectReason: "quota_exceeded",
                        });
                    }
                    this.maybeNotifyQuotaExceeded(bot.id, binding, quotaErr);
                    return {
                        ok: false,
                        status: 429,
                        ...meta,
                        bindingId: binding.id,
                        sessionId: binding.sessionId,
                        error: quotaErr,
                    };
                }
                this.sessionOrigin.set(binding.sessionId, binding.id);
                this.explicitSentBySession.delete(binding.sessionId);
                this.startTypingHeartbeat(bot, binding, envelope.messageId);
                this.fireAsync(async () => {
                    try {
                        const dl = await this.downloadInboundAttachments(
                            bot,
                            envelope.attachments,
                            binding.sessionId,
                            memoryScopeId,
                        );
                        const effPolicy = resolveEffectiveTurnPolicy({
                            role: principal.role,
                            capabilities: principal.capabilities,
                            chatType,
                            botConfig: bot.config,
                            bindingPolicy: binding.policy,
                        });
                        const groupCtx = effPolicy.allowGroupContext
                            ? this.consumeGroupContext(bot.id, msg.externalChatId)
                            : undefined;
                        const textWithStt = dl.transcripts.length
                            ? `${text}\n\n[语音转写]\n${dl.transcripts.join("\n")}`
                            : text;
                        const effectiveText = groupCtx
                            ? `${groupCtx}\n\n${textWithStt}`
                            : textWithStt;
                        const payload = compactObject({
                            ...meta,
                            bindingId: binding.id,
                            sessionId: binding.sessionId,
                            text: effectiveText,
                            chatType,
                            topicId: topicId || undefined,
                            senderId: msg.senderId,
                            senderName: msg.senderName,
                            messageId: envelope.messageId,
                            attachments: dl.attachments.length > 0 ? dl.attachments : undefined,
                            role: principal.role,
                            capabilities: principal.capabilities,
                        }) as ChannelInboundDispatchInput;
                        await this.dispatchInbound!(payload);
                        if (inboxId && this.botPersistence) {
                            this.botPersistence.updateInboxStatus(inboxId, {
                                status: "completed",
                            });
                        }
                    } catch (err) {
                        this.stopTypingHeartbeat(binding.sessionId);
                        if (inboxId && this.botPersistence) {
                            this.botPersistence.updateInboxStatus(inboxId, {
                                status: "failed",
                                lastError: Errors.message(err),
                            });
                        }
                        throw err;
                    }
                }, `inbound:${bot.id}:${binding.id}`);
            } else {
                this.debouncer.push(memoryScopeId, envelope, {
                    botId: bot.id,
                    bindingId: binding.id,
                    sessionId: binding.sessionId,
                    role: principal.role,
                    ...(principal.capabilities ? { capabilities: principal.capabilities } : {}),
                    ...(inboxId ? { inboxId } : {}),
                });
            }
        } else if (inboxId && this.botPersistence) {
            this.botPersistence.updateInboxStatus(inboxId, {
                status: "completed",
                rejectReason: "no_dispatcher",
            });
        }
        return {
            ok: true,
            status: 202,
            ...meta,
            bindingId: binding.id,
            sessionId: binding.sessionId,
        };
    }

    private async handleDebouncedBatch(
        batch: DebouncedBatch<DebouncedDispatchMeta>,
    ): Promise<void> {
        const latestMeta = batch.metas[batch.metas.length - 1];
        const inboxIds = batch.metas
            .map((m) => m.inboxId)
            .filter((id): id is string => Boolean(id));
        if (!latestMeta || !this.dispatchInbound || this.closed) return;
        const first = batch.firstEnvelope;
        // Re-verify revocation & binding state at dispatch time (P0-2)
        const currentBinding = this.getBinding(latestMeta.bindingId);
        if (
            this.isUserAccessRevoked(latestMeta.botId, first.senderId) ||
            !currentBinding?.enabled ||
            currentBinding.inboundEnabled === false
        ) {
            for (const id of inboxIds) {
                this.botPersistence?.updateInboxStatus(id, {
                    status: "failed",
                    rejectReason: "revoked_or_disabled",
                });
            }
            return;
        }
        const currentBot = this.getBot(latestMeta.botId);
        const leaderInboxId = inboxIds[0];
        const mergedInboxIds = inboxIds.slice(1);
        const quotaErr = currentBot
            ? this.reserveBotDailyQuota(
                  currentBot,
                  first.senderId,
                  leaderInboxId,
                  mergedInboxIds,
                  currentBinding,
              )
            : undefined;
        if (quotaErr) {
            for (const id of inboxIds) {
                this.botPersistence?.updateInboxStatus(id, {
                    status: "failed",
                    rejectReason: "quota_exceeded",
                });
            }
            this.maybeNotifyQuotaExceeded(latestMeta.botId, currentBinding, quotaErr);
            return;
        }
        this.sessionOrigin.set(currentBinding.sessionId, currentBinding.id);
        this.explicitSentBySession.delete(currentBinding.sessionId);
        if (currentBot) {
            this.startTypingHeartbeat(
                currentBot,
                currentBinding,
                batch.envelopes[batch.envelopes.length - 1]?.messageId,
            );
        }
        if (!currentBot) {
            for (const id of inboxIds) {
                this.botPersistence?.updateInboxStatus(id, {
                    status: "processing",
                    incrementAttempts: true,
                });
            }
        }
        const rawAtts = batch.envelopes.flatMap((e) => e.attachments ?? []);
        const dl = currentBot
            ? await this.downloadInboundAttachments(
                  currentBot,
                  rawAtts,
                  currentBinding.sessionId,
                  batch.memoryScopeId,
              )
            : { attachments: [], transcripts: [] };
        const effPolicy = resolveEffectiveTurnPolicy({
            role: latestMeta.role,
            capabilities: latestMeta.capabilities,
            chatType: first.chatType,
            botConfig: currentBot?.config,
            bindingPolicy: currentBinding.policy,
        });
        const groupCtx = effPolicy.allowGroupContext
            ? this.consumeGroupContext(latestMeta.botId, first.externalChatId)
            : undefined;
        const mergedWithStt = dl.transcripts.length
            ? `${batch.mergedText}\n\n[语音转写]\n${dl.transcripts.join("\n")}`
            : batch.mergedText;
        const payload = compactObject({
            botId: latestMeta.botId,
            bindingId: currentBinding.id,
            sessionId: currentBinding.sessionId,
            text: groupCtx ? `${groupCtx}\n\n${mergedWithStt}` : mergedWithStt,
            externalChatId: first.externalChatId,
            chatType: first.chatType,
            topicId: first.topicId || undefined,
            senderId: first.senderId,
            senderName: first.senderDisplayName,
            messageId: batch.messageIds[batch.messageIds.length - 1] ?? first.messageId,
            attachments: dl.attachments.length > 0 ? dl.attachments : undefined,
            role: latestMeta.role,
            capabilities: latestMeta.capabilities,
        }) as ChannelInboundDispatchInput;
        try {
            await this.dispatchInbound(payload);
            for (const id of inboxIds) {
                this.botPersistence?.updateInboxStatus(id, { status: "completed" });
            }
        } catch (err) {
            this.stopTypingHeartbeat(currentBinding.sessionId);
            for (const id of inboxIds) {
                this.botPersistence?.updateInboxStatus(id, {
                    status: "failed",
                    lastError: Errors.message(err),
                });
            }
            this.reportError(err, `inbound:debounced:${latestMeta.botId}:${currentBinding.id}`);
        }
    }

    private reserveBotDailyQuota(
        bot: BotRecord,
        senderId?: string,
        leaderInboxId?: string,
        mergedInboxIds?: readonly string[],
        binding?: ChannelBinding,
    ): string | undefined {
        if (!this.botPersistence) return undefined;
        const maxPerDay = readPosInt(bot.config.maxTurnsPerDay);
        const maxPerChat = binding?.policy?.maxTurnsPerDay;
        const maxPerSender =
            binding?.policy?.maxTurnsPerSenderPerDay ??
            readPosInt(bot.config.maxTurnsPerSenderPerDay);
        const maxTokensPerDay = readPosInt(bot.config.maxTokensPerDay);
        const maxTokensPerChat = binding?.policy?.maxTokensPerDay;
        const maxTokensPerSender =
            binding?.policy?.maxTokensPerSenderPerDay ??
            readPosInt(bot.config.maxTokensPerSenderPerDay);
        const now = new Date();
        const utcMidnight = new Date(
            Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
        ).toISOString();
        if (maxTokensPerDay || maxTokensPerChat || maxTokensPerSender) {
            const tok = this.readDailyTokenUsage(bot.id, utcMidnight);
            if (maxTokensPerDay && tok.total >= maxTokensPerDay) {
                return `Daily token quota reached for this bot (${tok.total.toLocaleString()}/${maxTokensPerDay.toLocaleString()}). Please try again tomorrow (UTC).`;
            }
            if (maxTokensPerChat && binding?.externalChatId) {
                const chatTok = tok.byChat.get(binding.externalChatId) ?? 0;
                if (chatTok >= maxTokensPerChat) {
                    return `Daily token quota reached for this chat (${chatTok.toLocaleString()}/${maxTokensPerChat.toLocaleString()}). Please try again tomorrow (UTC).`;
                }
            }
            if (maxTokensPerSender && senderId) {
                const senderTok = tok.bySender.get(senderId) ?? 0;
                if (senderTok >= maxTokensPerSender) {
                    return `Your daily token quota has been reached (${senderTok.toLocaleString()}/${maxTokensPerSender.toLocaleString()}). Please try again tomorrow (UTC).`;
                }
            }
        }
        const res = this.botPersistence.tryReserveDailyQuota({
            botId: bot.id,
            sinceIso: utcMidnight,
            ...(binding?.externalChatId ? { externalChatId: binding.externalChatId } : {}),
            ...(senderId ? { senderId } : {}),
            ...(maxPerDay ? { maxPerDay } : {}),
            ...(maxPerChat ? { maxPerChat } : {}),
            ...(maxPerSender ? { maxPerSender } : {}),
            ...(leaderInboxId ? { leaderInboxId } : {}),
            ...(mergedInboxIds?.length ? { mergedInboxIds } : {}),
        });
        return res.allowed ? undefined : res.reason;
    }

    private maybeNotifyQuotaExceeded(botId: string, binding: ChannelBinding, msg: string): void {
        const key = `${botId}:${binding.externalChatId}`;
        const now = Date.now();
        const last = this.quotaNoticeCooldown.get(key) ?? 0;
        if (now - last < 60_000) return;
        this.quotaNoticeCooldown.set(key, now);
        this.fireAsync(
            () => this.deliverToBinding(binding, msg, this.getPersona(binding.sessionId)),
            `quota:${botId}:${binding.id}`,
        );
    }

    private enrichBot(bot: BotRecord): BotRecord {
        const st = this.botStats.get(bot.id);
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
            : st?.lastError
              ? "error"
              : hasCred
                ? "running"
                : "unconfigured";
        return {
            ...bot,
            status,
            messagesIn: st?.messagesIn ?? 0,
            messagesOut: st?.messagesOut ?? 0,
            ...(st?.lastError ? { lastError: st.lastError } : {}),
        };
    }

    private recordDelivery(
        botId: string,
        entry: {
            readonly direction: "in" | "out";
            readonly ok: boolean;
            readonly summary?: string;
        },
    ): void {
        const st = this.botStats.get(botId) ?? { messagesIn: 0, messagesOut: 0 };
        if (entry.ok) {
            if (entry.direction === "in") st.messagesIn += 1;
            else st.messagesOut += 1;
        }
        st.lastError = entry.ok ? undefined : entry.summary;
        this.botStats.set(botId, st);
    }

    private pollingToken(bot: BotRecord): string | undefined {
        return bot.enabled &&
            bot.platform === "telegram" &&
            bot.config.mode !== "webhook" &&
            bot.config.polling !== false
            ? resolveTelegramToken(bot.config)
            : undefined;
    }

    private bumpBotGen(botId: string): number {
        const next = (this.botGen.get(botId) ?? 0) + 1;
        this.botGen.set(botId, next);
        return next;
    }

    private getOrCreateTelegramAdapter(bot: BotRecord, token: string): TelegramBotAdapter {
        if (this.closed) throw new Error("Channel domain is closed");
        const existing = this.telegramAdapters.get(bot.id);
        if (existing && existing.token === token) return existing.adapter;
        if (existing) this.stopTelegramAdapterAsync(bot.id);
        const adapter = this.createTelegramAdapter(bot, token);
        this.telegramAdapters.set(bot.id, { token, adapter, pollingStarted: false });
        return adapter;
    }

    private async sendViaChannelAdapter(bot: BotRecord, payload: OutboundPayload) {
        if (bot.platform === "matrix") {
            const cfg = resolveMatrixConfig(bot.config);
            if (!cfg) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
            await assertSafeUrl(cfg.homeserverUrl);
            const adapter = this.getOrCreateMatrixAdapter(bot);
            if (!adapter) throw new Error(`Matrix bot "${bot.id}" is missing credentials`);
            return adapter.send(payload);
        }
        const adapter = this.getOrCreateOneBotAdapter(bot);
        return adapter.send(payload);
    }

    private reconcileBot(bot: BotRecord): void {
        if (bot.platform === "telegram") this.reconcileTelegramBot(bot);
        else if (bot.platform === "matrix") this.reconcileMatrixBot(bot);
        else if (bot.platform === "onebot") this.reconcileOneBotBot(bot);
    }

    private getOrCreateMatrixAdapter(bot: BotRecord): MatrixAdapter | undefined {
        if (this.closed) return undefined;
        const cfg = resolveMatrixConfig(bot.config);
        if (!cfg) return undefined;
        const key = `${cfg.homeserverUrl}|${cfg.accessToken}|${cfg.userId ?? ""}`;
        const existing = this.matrixAdapters.get(bot.id);
        if (existing && existing.key === key) return existing.adapter;
        if (existing) this.stopMatrixAdapterAsync(bot.id);
        const savedCursor = this.botPersistence?.getSyncCursor(bot.id, "matrix_next_batch");
        const adapter = new MatrixAdapter({
            botId: bot.id,
            homeserverUrl: cfg.homeserverUrl,
            accessToken: cfg.accessToken,
            ...(cfg.userId ? { userId: cfg.userId } : {}),
            ...(cfg.deviceId ? { deviceId: cfg.deviceId } : {}),
            ...(this.cryptoStoreDir ? { cryptoStoreDir: this.cryptoStoreDir } : {}),
            ...(savedCursor?.cursorValue ? { initialSince: savedCursor.cursorValue } : {}),
            fetchImpl: this.fetchImpl,
            now: this.nowFn,
            isAllowedVerifier: (userId) => {
                const latest = this.getBot(bot.id);
                if (!latest) return false;
                const owners = readStrList(latest.config.ownerUserIds) ?? [];
                if (owners.includes(userId)) return true;
                const pr = this.getPrincipalByUser(latest.id, userId);
                return Boolean(pr?.enabled && pr.role === "owner");
            },
            onInbound: async (env) => {
                if (this.closed) return;
                const latest = this.getBot(bot.id);
                if (!latest?.enabled) return;
                await this.processInboundMessage(latest, {
                    externalChatId: env.externalChatId,
                    chatType: env.chatType,
                    ...(env.topicId ? { topicId: env.topicId } : {}),
                    text: env.text,
                    senderId: env.senderId,
                    ...(env.senderDisplayName ? { senderName: env.senderDisplayName } : {}),
                    messageId: env.messageId,
                    ...(env.replyToMessageId ? { replyToMessageId: env.replyToMessageId } : {}),
                    platformEventId: env.platformEventId,
                    ...(env.isMention ? { isMention: true } : {}),
                    ...(env.attachments ? { attachments: env.attachments } : {}),
                });
            },
            onSyncCursor: (nextBatch) => {
                this.botPersistence?.setSyncCursor(bot.id, "matrix_next_batch", nextBatch);
            },
            onError: (err, ctx) => this.reportError(err, ctx),
        });
        this.matrixAdapters.set(bot.id, { key, adapter });
        return adapter;
    }

    private reconcileMatrixBot(bot: BotRecord): void {
        const cfg = resolveMatrixConfig(bot.config);
        if (!bot.enabled || !cfg) {
            this.stopMatrixAdapterAsync(bot.id);
            return;
        }
        if (!this.started || this.closed) return;
        const gen = this.bumpBotGen(bot.id);
        const pendingStop = this.stoppingAdapters.get(bot.id) ?? Promise.resolve();
        this.fireAsync(async () => {
            await pendingStop;
            if (this.closed || !this.started || this.botGen.get(bot.id) !== gen) return;
            await assertSafeUrl(cfg.homeserverUrl);
            const latest = this.getBot(bot.id);
            if (!latest?.enabled || this.botGen.get(bot.id) !== gen) return;
            const adapter = this.getOrCreateMatrixAdapter(latest);
            if (adapter) await adapter.start();
        }, `matrix:start:${bot.id}`);
    }

    private stopMatrixAdapterAsync(botId: string): void {
        this.bumpBotGen(botId);
        const entry = this.matrixAdapters.get(botId);
        if (!entry) return;
        this.matrixAdapters.delete(botId);
        const prev = this.stoppingAdapters.get(botId) ?? Promise.resolve();
        const stopPromise = prev
            .then(() => entry.adapter.stop())
            .catch((err) => this.reportError(err, `matrix:stop:${botId}`))
            .finally(() => {
                if (this.stoppingAdapters.get(botId) === stopPromise) {
                    this.stoppingAdapters.delete(botId);
                }
            });
        this.stoppingAdapters.set(botId, stopPromise);
    }

    private getOrCreateOneBotAdapter(bot: BotRecord): OneBotAdapter {
        const cfg = resolveOneBotConfig(bot.config);
        const key = `${cfg.mode}|${cfg.wsUrl ?? ""}|${cfg.accessToken ?? ""}|${cfg.selfId ?? ""}|${cfg.allowPrivateNetwork ? "1" : "0"}`;
        const existing = this.onebotAdapters.get(bot.id);
        if (existing && existing.key === key) return existing.adapter;
        if (existing) this.stopOneBotAdapterAsync(bot.id);
        const adapter = new OneBotAdapter({
            botId: bot.id,
            mode: cfg.mode,
            ...(cfg.wsUrl ? { wsUrl: cfg.wsUrl } : {}),
            ...(cfg.accessToken ? { accessToken: cfg.accessToken } : {}),
            ...(cfg.selfId ? { selfId: cfg.selfId } : {}),
            connectForwardWs: (url, headers) =>
                connectOneBotForwardWs(url, headers, 15_000, cfg.allowPrivateNetwork === true),
            now: this.nowFn,
            onInbound: async (env) => {
                if (this.closed) return;
                const latest = this.getBot(bot.id);
                if (!latest?.enabled) return;
                await this.processInboundMessage(latest, {
                    externalChatId: env.externalChatId,
                    chatType: env.chatType,
                    text: env.text,
                    senderId: env.senderId,
                    ...(env.senderDisplayName ? { senderName: env.senderDisplayName } : {}),
                    messageId: env.messageId,
                    ...(env.replyToMessageId ? { replyToMessageId: env.replyToMessageId } : {}),
                    platformEventId: env.platformEventId,
                    ...(env.isMention ? { isMention: true } : {}),
                    ...(env.attachments ? { attachments: env.attachments } : {}),
                });
            },
            onPlatformEvent: (ev) => this.handleOneBotPlatformEvent(ev),
            onError: (err, ctx) => this.reportError(err, ctx),
        });
        this.onebotAdapters.set(bot.id, { key, adapter });
        return adapter;
    }

    private reconcileOneBotBot(bot: BotRecord): void {
        if (!bot.enabled) {
            this.stopOneBotAdapterAsync(bot.id);
            return;
        }
        if (!this.started || this.closed) return;
        const gen = this.bumpBotGen(bot.id);
        const pendingStop = this.stoppingAdapters.get(bot.id) ?? Promise.resolve();
        this.fireAsync(async () => {
            await pendingStop;
            if (this.closed || !this.started || this.botGen.get(bot.id) !== gen) return;
            const latest = this.getBot(bot.id);
            if (!latest?.enabled || this.botGen.get(bot.id) !== gen) return;
            await this.getOrCreateOneBotAdapter(latest).start();
        }, `onebot:start:${bot.id}`);
    }

    private stopOneBotAdapterAsync(botId: string): void {
        this.bumpBotGen(botId);
        const entry = this.onebotAdapters.get(botId);
        if (!entry) return;
        this.onebotAdapters.delete(botId);
        const prev = this.stoppingAdapters.get(botId) ?? Promise.resolve();
        const stopPromise = prev
            .then(() => entry.adapter.stop())
            .catch((err) => this.reportError(err, `onebot:stop:${botId}`))
            .finally(() => {
                if (this.stoppingAdapters.get(botId) === stopPromise) {
                    this.stoppingAdapters.delete(botId);
                }
            });
        this.stoppingAdapters.set(botId, stopPromise);
    }

    private reconcileTelegramBot(bot: BotRecord): void {
        if (bot.platform !== "telegram") return;
        const token = resolveTelegramToken(bot.config);
        const pollToken = this.pollingToken(bot);
        const existing = this.telegramAdapters.get(bot.id);
        if (
            !bot.enabled ||
            !token ||
            (existing && existing.token !== token) ||
            (existing?.pollingStarted && !pollToken)
        ) {
            this.stopTelegramAdapterAsync(bot.id);
        }
        if (!this.started || this.closed) return;
        // Webhook mode also needs getMe (for @mention username) and setMyCommands menu sync.
        if (!pollToken && bot.enabled && token) {
            const adapter = this.getOrCreateTelegramAdapter(bot, token);
            if (adapter.getBotUsername) {
                this.fireAsync(() => adapter.getBotUsername!(), `telegram:getMe:${bot.id}`);
            }
            if (adapter.setMyCommands) {
                this.fireAsync(
                    () => adapter.setMyCommands!(BOT_SLASH_COMMANDS),
                    `telegram:setMyCommands:${bot.id}`,
                );
            }
            return;
        }
        if (!pollToken) return;

        const launch = (target: BotRecord): void => {
            const t = this.pollingToken(target);
            if (this.closed || !this.started || !t) return;
            this.getOrCreateTelegramAdapter(target, t);
            const entry = this.telegramAdapters.get(target.id);
            if (!entry || entry.pollingStarted || !entry.adapter.startPolling) return;
            entry.pollingStarted = true;
            if (entry.adapter.setMyCommands) {
                this.fireAsync(
                    () => entry.adapter.setMyCommands!(BOT_SLASH_COMMANDS),
                    `telegram:setMyCommands:${target.id}`,
                );
            }
            const onFail = (error: unknown): void => {
                entry.pollingStarted = false;
                this.reportError(error, `telegram:start:${target.id}`);
                if (this.telegramAdapters.get(target.id) === entry) {
                    this.stopTelegramAdapterAsync(target.id);
                }
            };
            try {
                const res = entry.adapter.startPolling(async (msg) => {
                    if (this.closed) return;
                    const latest = this.getBot(target.id);
                    if (latest?.enabled) await this.processInboundMessage(latest, msg);
                });
                if (res && typeof (res as PromiseLike<unknown>).then === "function") {
                    void Promise.resolve(res)
                        .then(() => {
                            entry.pollingStarted = false;
                        })
                        .catch(onFail);
                }
            } catch (error) {
                onFail(error);
            }
        };

        const pendingStop = this.stoppingAdapters.get(bot.id);
        if (!pendingStop) {
            launch(bot);
            return;
        }
        const gen = this.bumpBotGen(bot.id);
        void pendingStop.finally(() => {
            if (this.botGen.get(bot.id) !== gen) return;
            const latest = this.getBot(bot.id);
            if (latest) launch(latest);
        });
    }

    private stopTelegramAdapterAsync(botId: string): void {
        this.bumpBotGen(botId);
        const entry = this.telegramAdapters.get(botId);
        if (!entry) return;
        this.telegramAdapters.delete(botId);
        const prev = this.stoppingAdapters.get(botId) ?? Promise.resolve();
        const stopPromise = prev
            .then(() => entry.adapter.stop())
            .catch((error) => this.reportError(error, `telegram:stop:${botId}`))
            .finally(() => {
                if (this.stoppingAdapters.get(botId) === stopPromise) {
                    this.stoppingAdapters.delete(botId);
                }
            });
        this.stoppingAdapters.set(botId, stopPromise);
    }

    private nowIso = (): string => new Date(this.nowFn()).toISOString();

    private tx<T>(
        eventKind: string,
        fn: () => {
            readonly result: T;
            readonly payload: JsonValue | object;
            readonly skipPublish?: boolean;
        },
    ): T {
        const out = this.botStore.transaction(fn);
        if (!out.skipPublish) {
            const revision = this.store.bumpRevision();
            this.bus.publishCommitted(
                revision,
                "channel",
                eventKind,
                out.payload as JsonValue,
                this.nowIso(),
            );
        }
        return out.result;
    }

    private async deliverInteractionCard(interaction: Interaction): Promise<void> {
        const threadRow = this.store
            .stmt("SELECT session_id, role FROM threads WHERE id = ?")
            .get(interaction.threadId) as { session_id?: string; role?: string } | undefined;
        const sessionId = threadRow?.session_id;
        if (!sessionId) return;
        const origin = this.readTurnOrigin(sessionId, interaction.threadId);
        const all = this.listBindings({ sessionId, enabled: true }).filter(
            (b) => b.outboundEnabled !== false,
        );
        const originTarget = origin.bindingId
            ? all.find((b) => b.id === origin.bindingId)
            : threadRow.role === "main"
              ? all.find((b) => b.chatType === "dm")
              : undefined;
        if (!originTarget) return;
        const bot = this.getBot(originTarget.botId);
        if (!bot?.enabled) return;

        // Security: NEVER broadcast approval prompts (tool names, raw JSON inputs, allow/deny)
        // into public group/room/unknown chats or non-approver DMs. Route approval cards strictly
        // to an enabled, unblocked Owner/approver DM binding on the same bot; otherwise Web UI only.
        let target = originTarget;
        let cardInteraction = interaction;
        if (interaction.kind === "approval") {
            const blocked = new Set(readStrList(bot.config.blockedUserIds) ?? []);
            const configOwners = new Set(readStrList(bot.config.ownerUserIds) ?? []);
            const principals = this.listPrincipals({ botId: bot.id });
            const principalByUser = new Map(principals.map((p) => [p.platformUserId, p]));
            const isEffectiveOwner = (uid: string): boolean => {
                if (blocked.has(uid)) return false;
                const pr = principalByUser.get(uid);
                if (pr) return pr.enabled && pr.role === "owner";
                return configOwners.has(uid);
            };
            const isEffectiveApprover = (uid: string): boolean => {
                if (blocked.has(uid)) return false;
                const pr = principalByUser.get(uid);
                if (pr) {
                    return (
                        pr.enabled && (pr.role === "owner" || pr.capabilities?.approvals === true)
                    );
                }
                return configOwners.has(uid);
            };
            const originPeer = this.resolveDmPeerUserId(bot.id, originTarget.externalChatId);
            const isApproverDm = originTarget.chatType === "dm" && isEffectiveApprover(originPeer);
            if (!isApproverDm) {
                const ownerDm = this.listBindings({ botId: bot.id, enabled: true }).find(
                    (b) =>
                        b.chatType === "dm" &&
                        b.outboundEnabled !== false &&
                        isEffectiveOwner(this.resolveDmPeerUserId(bot.id, b.externalChatId)),
                );
                if (!ownerDm) return;
                target = ownerDm;
                const srcLabel = originTarget.label || originTarget.externalChatId;
                const prefix = isGroupChatType(originTarget.chatType)
                    ? `[Group: ${srcLabel}]`
                    : `[Chat: ${srcLabel}]`;
                cardInteraction = {
                    ...interaction,
                    description: interaction.description
                        ? `${prefix} ${interaction.description}`
                        : prefix,
                };
            }
        }

        const rendered = this.interactionBridge.register({
            interaction: cardInteraction,
            botId: bot.id,
            externalChatId: target.externalChatId,
            ...(target.topicId ? { topicId: target.topicId } : {}),
            supportsButtons: bot.platform === "telegram",
        });
        if (bot.platform === "telegram") {
            const delivered = await this.deliverToBinding(
                target,
                rendered.text,
                this.getPersona(sessionId),
                { inlineKeyboard: toInlineKeyboard(rendered.buttons) },
            );
            if (delivered.platformMessageId) {
                this.interactionBridge.attachMessageId(interaction.id, delivered.platformMessageId);
            }
            return;
        }
        const delivered = await this.deliverToBinding(
            target,
            rendered.text,
            this.getPersona(sessionId),
        );
        if (delivered.platformMessageId) {
            this.interactionBridge.attachMessageId(interaction.id, delivered.platformMessageId);
        }
    }

    private async sendDirectReply(
        bot: BotRecord,
        target: {
            readonly chatType: ChannelChatType;
            readonly externalChatId: string;
            readonly topicId: string;
        },
        text: string,
    ): Promise<void> {
        const syntheticBinding: ChannelBinding = {
            id: `direct_${bot.id}`,
            botId: bot.id,
            sessionId: "",
            chatType: target.chatType,
            externalChatId: target.externalChatId,
            topicId: target.topicId,
            enabled: true,
            createdAt: this.nowIso(),
        };
        await this.sendPlatformText(bot, syntheticBinding, text, undefined, {
            operationId: `dir_${randomUUID().slice(0, 12)}`,
        });
    }

    private async recoverPendingInbox(): Promise<void> {
        if (!this.botPersistence || this.closed) return;
        const rows = this.botPersistence.listRecoverableInbox(50);
        for (const row of rows) {
            if (this.closed) return;
            const bot = this.getBot(row.botId);
            if (!bot?.enabled) {
                this.botPersistence.updateInboxStatus(row.id, {
                    status: "failed",
                    rejectReason: "bot_unavailable_on_recovery",
                });
                continue;
            }
            let env: Partial<InboundEnvelope> | undefined;
            try {
                env = JSON.parse(row.payloadJson) as Partial<InboundEnvelope>;
            } catch {
                this.botPersistence.updateInboxStatus(row.id, {
                    status: "failed",
                    rejectReason: "corrupt_inbox_payload",
                });
                continue;
            }
            try {
                await this.processInboundMessage(bot, {
                    externalChatId: env.externalChatId ?? row.externalChatId,
                    chatType: env.chatType ?? row.chatType,
                    topicId: env.topicId ?? row.topicId,
                    text: env.text ?? "",
                    ...((env.senderId ?? row.senderId)
                        ? { senderId: env.senderId ?? row.senderId }
                        : {}),
                    ...(env.senderDisplayName ? { senderName: env.senderDisplayName } : {}),
                    ...((env.messageId ?? row.messageId)
                        ? { messageId: env.messageId ?? row.messageId }
                        : {}),
                    ...(env.replyToMessageId ? { replyToMessageId: env.replyToMessageId } : {}),
                    platformEventId: env.platformEventId ?? row.platformEventId,
                    ...(env.mediaGroupId ? { mediaGroupId: env.mediaGroupId } : {}),
                    ...(env.isMention ? { isMention: true } : {}),
                    ...(env.isBotSelf ? { isBotSelf: true } : {}),
                    ...(env.attachments ? { attachments: env.attachments } : {}),
                    inboxId: row.id,
                });
            } catch (err) {
                this.botPersistence.updateInboxStatus(row.id, {
                    status: "failed",
                    lastError: Errors.message(err),
                });
                this.reportError(err, `inbox:recover:${row.id}`);
            }
        }
    }

    private async processRetryableOutbox(): Promise<void> {
        if (!this.botPersistence || this.closed) return;
        const maxAttempts = 5;
        const due = this.botPersistence.listDueRetryableOutbox(this.nowIso(), maxAttempts, 20);
        for (const row of due) {
            if (this.closed) return;
            const claimed = this.botPersistence.claimRetryableOutbox(row.id, maxAttempts);
            if (!claimed) continue;
            const binding = this.getBinding(claimed.bindingId);
            const bot = this.getBot(claimed.botId);
            if (!binding || !bot?.enabled) {
                this.botPersistence.markOutboxResult(claimed.id, {
                    status: "failed",
                    errorCode: !binding ? "binding_missing" : "bot_disabled",
                    errorMessage: !binding
                        ? "Binding no longer exists"
                        : "Bot not found or disabled",
                });
                continue;
            }
            let parsed: Record<string, unknown> = {};
            try {
                parsed = JSON.parse(claimed.payloadJson) as Record<string, unknown>;
            } catch {
                // ignore
            }
            const text = typeof parsed.text === "string" ? parsed.text : "";
            const replyToMessageId =
                typeof parsed.replyToMessageId === "string" ? parsed.replyToMessageId : undefined;
            const silent = typeof parsed.silent === "boolean" ? parsed.silent : undefined;
            const mode =
                parsed.mode === "supplement" || parsed.mode === "final" ? parsed.mode : undefined;
            const effectiveBinding: ChannelBinding =
                claimed.topicId !== (binding.topicId ?? "")
                    ? { ...binding, topicId: claimed.topicId }
                    : binding;
            const res = await this.sendPlatformText(
                bot,
                effectiveBinding,
                text,
                this.getPersona(binding.sessionId),
                {
                    operationId: claimed.operationId,
                    chunkIndex: claimed.chunkIndex,
                    reconcileFirst: true,
                    ...(replyToMessageId ? { replyToMessageId } : {}),
                    ...(silent !== undefined ? { silent } : {}),
                    ...(mode ? { mode } : {}),
                },
            );
            const exhausted = res.status === "retryable" && claimed.attempts >= maxAttempts;
            const finalStatus: BotOutboxStatus = exhausted ? "failed" : res.status;
            this.botPersistence.markOutboxResult(claimed.id, {
                status: finalStatus,
                ...(finalStatus === "retryable"
                    ? {
                          nextAttemptAt: new Date(
                              this.nowFn() +
                                  Math.min(120_000, 10_000 * 2 ** Math.min(claimed.attempts, 4)),
                          ).toISOString(),
                      }
                    : {}),
                ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
                ...(res.errorCode ? { errorCode: res.errorCode } : {}),
                ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
            });
            this.recordDelivery(bot.id, {
                direction: "out",
                ok: finalStatus === "delivered",
                ...(res.errorMessage ? { summary: res.errorMessage } : {}),
            });
        }
    }

    private publishChannelNotice(eventKind: string, payload: JsonValue | object): void {
        const revision = this.store.bumpRevision();
        this.bus.publishCommitted(
            revision,
            "channel",
            eventKind,
            payload as JsonValue,
            this.nowIso(),
        );
    }

    private recordGroupContext(
        botId: string,
        externalChatId: string,
        sender: string,
        text: string,
    ): void {
        const key = `${botId}\0${externalChatId}`;
        const now = this.nowFn();
        const list = (this.groupContextBuffer.get(key) ?? []).filter((e) => now - e.at < 1_800_000);
        list.push({ sender, text: text.replace(/\s+/gu, " ").trim().slice(0, 180), at: now });
        if (list.length > 15) list.splice(0, list.length - 15);
        this.groupContextBuffer.set(key, list);
        if (this.groupContextBuffer.size > 200) {
            const oldestKey = this.groupContextBuffer.keys().next().value;
            if (oldestKey) this.groupContextBuffer.delete(oldestKey);
        }
    }

    private consumeGroupContext(botId: string, externalChatId: string): string | undefined {
        const key = `${botId}\0${externalChatId}`;
        const now = this.nowFn();
        const list = (this.groupContextBuffer.get(key) ?? []).filter((e) => now - e.at < 1_800_000);
        this.groupContextBuffer.delete(key);
        if (list.length === 0) return undefined;
        return wrapUntrustedChatMessage({
            senderName: "group_context_buffer",
            role: "stranger",
            chatType: "group",
            text: ["[Recent Group Messages]", ...list.map((e) => `- ${e.sender}: ${e.text}`)].join(
                "\n",
            ),
        });
    }

    private handleStreamingDelta(turnId: string, threadId: string, delta: string): void {
        let draft = this.streamingDrafts.get(turnId);
        if (!draft) {
            const row = this.store
                .stmt("SELECT session_id, role FROM threads WHERE id = ?")
                .get(threadId) as { session_id?: string; role?: string } | undefined;
            if (!row?.session_id || row.role !== "main") return;
            const origin = this.readTurnOrigin(row.session_id, threadId);
            const binding = origin.bindingId ? this.getBinding(origin.bindingId) : undefined;
            if (!binding?.enabled || binding.outboundEnabled === false) return;
            if (binding.policy?.streamingEdit !== true || binding.replyMode === "explicit_only") {
                return;
            }
            const bot = this.getBot(binding.botId);
            if (!bot?.enabled || (bot.platform !== "telegram" && bot.platform !== "matrix")) {
                return;
            }
            draft = {
                botId: bot.id,
                binding,
                text: "",
                lastSentText: "",
                inFlight: false,
            };
            this.streamingDrafts.set(turnId, draft);
        }
        draft.text += delta;
        if (!draft.timer && draft.text.trim().length >= 16) {
            draft.timer = setTimeout(() => {
                draft!.timer = undefined;
                void this.flushStreamingDraft(turnId, false);
            }, 1_000);
            draft.timer.unref?.();
        }
    }

    private allowExternalChat(bot: BotRecord, externalChatId: string): void {
        const allowed = new Set(readStrList(bot.config.allowedChatIds) ?? []);
        const blocked = new Set(readStrList(bot.config.blockedChatIds) ?? []);
        allowed.add(externalChatId);
        blocked.delete(externalChatId);
        this.updateBot(bot.id, {
            config: {
                ...bot.config,
                ...(bot.config.groupPolicy === "disabled" ? { groupPolicy: "allowlist" } : {}),
                allowedChatIds: Array.from(allowed),
                blockedChatIds: Array.from(blocked),
            },
        });
    }

    private async flushStreamingDraft(turnId: string, final: boolean): Promise<void> {
        const draft = this.streamingDrafts.get(turnId);
        if (!draft) return;
        if (draft.inFlight) {
            if (final) draft.pendingFinal = true;
            return;
        }
        const text = draft.text.trim();
        if (!text || text === draft.lastSentText) return;
        const bot = this.getBot(draft.botId);
        if (!bot?.enabled) return;
        draft.inFlight = true;
        let shouldReFlushFinal = false;
        try {
            const previewText = final ? text : `${text.slice(0, 3800)} ▌`;
            if (!draft.messageId) {
                const res = await this.deliverToBinding(
                    draft.binding,
                    previewText,
                    this.getPersona(draft.binding.sessionId),
                    { operationId: `stream_${turnId}` },
                );
                if (res.platformMessageId) {
                    draft.messageId = res.platformMessageId;
                    draft.lastSentText = text;
                }
            } else if (bot.platform === "telegram") {
                const token = resolveTelegramToken(bot.config);
                if (token) {
                    const ok = await this.getOrCreateTelegramAdapter(bot, token).editMessageText?.(
                        draft.binding.externalChatId,
                        draft.messageId,
                        previewText,
                    );
                    if (ok) draft.lastSentText = text;
                }
            } else if (bot.platform === "matrix") {
                const adapter = this.getOrCreateMatrixAdapter(bot);
                if (adapter) {
                    await adapter.editMessage({
                        externalChatId: draft.binding.externalChatId,
                        topicId: draft.binding.topicId ?? "",
                        messageId: draft.messageId,
                        text: previewText,
                    });
                    draft.lastSentText = text;
                }
            }
            if (draft.messageId) {
                let sent = this.explicitSentBySession.get(turnId);
                if (!sent) {
                    sent = new Set<string>();
                    this.explicitSentBySession.set(turnId, sent);
                }
                sent.add(`${draft.binding.id}\0${draft.binding.topicId ?? ""}`);
            }
        } catch {
            // Best-effort draft edit
        } finally {
            draft.inFlight = false;
            if (draft.pendingFinal) {
                draft.pendingFinal = false;
                shouldReFlushFinal = true;
            }
        }
        if (shouldReFlushFinal) {
            await this.flushStreamingDraft(turnId, true);
            this.streamingDrafts.delete(turnId);
        }
    }

    private finalizeStreamingDraft(turnId: string, completed: boolean): void {
        const draft = this.streamingDrafts.get(turnId);
        if (!draft) return;
        if (draft.timer) {
            clearTimeout(draft.timer);
            draft.timer = undefined;
        }
        if (completed && draft.inFlight) {
            draft.pendingFinal = true;
            return;
        }
        if (completed && draft.messageId && draft.text.trim() !== draft.lastSentText) {
            this.fireAsync(
                () =>
                    this.flushStreamingDraft(turnId, true).finally(() =>
                        this.streamingDrafts.delete(turnId),
                    ),
                `stream:final:${turnId}`,
            );
            return;
        }
        this.streamingDrafts.delete(turnId);
    }

    private checkPlatformEventCooldown(key: string, windowMs: number): boolean {
        const now = this.nowFn();
        const prev = this.platformEventCooldown.get(key);
        if (prev !== undefined && now - prev < windowMs) return false;
        this.platformEventCooldown.set(key, now);
        if (this.platformEventCooldown.size > 256) {
            for (const [k, ts] of this.platformEventCooldown) {
                if (now - ts >= 60_000) this.platformEventCooldown.delete(k);
                if (this.platformEventCooldown.size <= 192) break;
            }
        }
        return true;
    }

    private async handleOneBotPlatformEvent(ev: OneBotPlatformEvent): Promise<void> {
        const bot = this.getBot(ev.botId);
        if (!bot?.enabled) return;
        if (ev.kind === "friend_request" || ev.kind === "group_request") {
            const cdKey = `${bot.id}:${ev.kind}:${ev.userId ?? ""}:${ev.externalChatId ?? ""}`;
            if (!this.checkPlatformEventCooldown(cdKey, 60_000)) return;
            const ownerIds = new Set<string>([
                ...(readStrList(bot.config.ownerUserIds) ?? []),
                ...this.listPrincipals({ botId: bot.id, role: "owner" })
                    .filter((p) => p.enabled)
                    .map((p) => p.platformUserId),
            ]);
            const ownerBindings = this.listBindings({ botId: bot.id, enabled: true }).filter(
                (b) =>
                    b.chatType === "dm" &&
                    b.outboundEnabled !== false &&
                    ownerIds.has(b.externalChatId),
            );
            const target = ownerBindings[0];
            if (target) {
                await this.deliverToBinding(
                    target,
                    `🔔 [QQ 通知] ${ev.summary}`,
                    this.getPersona(target.sessionId),
                ).catch(() => undefined);
            }
            return;
        }
        if (
            (ev.kind === "poke" || ev.kind === "group_increase") &&
            ev.externalChatId &&
            ev.chatType
        ) {
            const binding = this.findBindingByExternalChat(
                bot.id,
                ev.externalChatId,
                ev.chatType,
                "",
            );
            if (!binding?.enabled || binding.policy?.enableNoticeEvents !== true) return;
            const cdKey = `${bot.id}:${ev.kind}:${ev.externalChatId}:${ev.userId ?? ""}`;
            if (!this.checkPlatformEventCooldown(cdKey, 15_000)) return;
            await this.processInboundMessage(bot, {
                externalChatId: ev.externalChatId,
                chatType: ev.chatType,
                text: `[系统事件] ${ev.summary}`,
                ...(ev.userId ? { senderId: ev.userId } : {}),
                platformEventId: `ob_ev_${ev.kind}_${randomUUID().slice(0, 12)}`,
                isMention: true,
            });
        }
    }

    private startTypingHeartbeat(
        bot: BotRecord,
        binding: ChannelBinding,
        messageId?: string,
    ): void {
        this.stopTypingHeartbeat(binding.sessionId);
        const ackEnabled = bot.config.ackReaction !== false && Boolean(messageId);
        if (ackEnabled && messageId) {
            if (bot.platform === "telegram") {
                const token = resolveTelegramToken(bot.config);
                const adapter = token ? this.getOrCreateTelegramAdapter(bot, token) : undefined;
                if (adapter?.setMessageReaction) {
                    this.pendingAckReaction.set(binding.sessionId, {
                        botId: bot.id,
                        chatId: binding.externalChatId,
                        messageId,
                    });
                    this.fireAsync(
                        () => adapter.setMessageReaction!(binding.externalChatId, messageId, "👀"),
                        `ack:react:${bot.id}`,
                    );
                }
            } else if (bot.platform === "matrix") {
                const adapter = this.getOrCreateMatrixAdapter(bot);
                if (adapter) {
                    this.fireAsync(
                        () => adapter.sendReadReceipt(binding.externalChatId, messageId),
                        `ack:read:${bot.id}`,
                    );
                    this.fireAsync(
                        () =>
                            adapter.react({
                                externalChatId: binding.externalChatId,
                                topicId: binding.topicId ?? "",
                                messageId,
                                emoji: "👀",
                            }),
                        `ack:react:${bot.id}`,
                    );
                }
            }
        }
        const intervalMs =
            bot.platform === "telegram" ? 4_500 : bot.platform === "matrix" ? 18_000 : 0;
        if (intervalMs === 0) return;
        const beat = (): void => {
            if (this.closed) {
                this.stopTypingHeartbeat(binding.sessionId);
                return;
            }
            if (bot.platform === "telegram") {
                const token = resolveTelegramToken(bot.config);
                if (!token) return;
                const adapter = this.getOrCreateTelegramAdapter(bot, token);
                if (adapter.sendChatAction) {
                    this.fireAsync(
                        () =>
                            adapter.sendChatAction!(
                                binding.externalChatId,
                                "typing",
                                binding.topicId || undefined,
                            ),
                        `typing:hb:${bot.id}`,
                    );
                }
            } else if (bot.platform === "matrix") {
                const adapter = this.getOrCreateMatrixAdapter(bot);
                if (adapter) {
                    this.fireAsync(
                        () => adapter.sendTyping(binding.externalChatId, true, 22_000),
                        `typing:hb:${bot.id}`,
                    );
                }
            }
        };
        const startedAt = this.nowFn();
        beat();
        const timer = setInterval(() => {
            if (this.nowFn() - startedAt > 180_000) {
                this.stopTypingHeartbeat(binding.sessionId);
                return;
            }
            beat();
        }, intervalMs);
        timer.unref?.();
        this.activeTyping.set(binding.sessionId, timer);
    }

    private stopTypingHeartbeat(sessionId: string): void {
        const timer = this.activeTyping.get(sessionId);
        if (timer) {
            clearInterval(timer);
            this.activeTyping.delete(sessionId);
        }
        const ack = this.pendingAckReaction.get(sessionId);
        if (ack) {
            this.pendingAckReaction.delete(sessionId);
            const bot = this.getBot(ack.botId);
            const token =
                bot?.platform === "telegram" ? resolveTelegramToken(bot.config) : undefined;
            const adapter = bot && token ? this.getOrCreateTelegramAdapter(bot, token) : undefined;
            if (adapter?.setMessageReaction) {
                this.fireAsync(
                    () => adapter.setMessageReaction!(ack.chatId, ack.messageId, "👀", true),
                    `ack:clear:${ack.botId}`,
                );
            }
        }
    }

    private async transcribeAudioAttachment(
        bot: BotRecord,
        data: Uint8Array,
        fileName: string,
        mimeType: string,
    ): Promise<string | undefined> {
        const sttUrl = readConfigStr(bot.config, ["sttUrl"]);
        if (!sttUrl) return undefined;
        try {
            await assertSafeUrl(sttUrl);
            const apiKey = resolveSecretRef(
                readConfigStr(bot.config, ["sttApiKeyRef", "sttApiKey"]),
            );
            const model = readConfigStr(bot.config, ["sttModel"]) || "whisper-1";
            const form = new FormData();
            form.set("model", model);
            form.set(
                "file",
                new Blob([Buffer.from(data)], { type: mimeType || "audio/ogg" }),
                fileName,
            );
            const res = await this.fetchImpl(sttUrl, {
                method: "POST",
                headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
                body: form,
                redirect: "manual",
                signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) return undefined;
            const json = (await res.json().catch(() => undefined)) as { text?: string } | undefined;
            return typeof json?.text === "string" && json.text.trim()
                ? json.text.trim().slice(0, 2_000)
                : undefined;
        } catch {
            return undefined;
        }
    }

    private async downloadInboundAttachments(
        bot: BotRecord,
        raw: readonly InboundAttachment[] | undefined,
        sessionId: string,
        memoryScopeId: string,
    ): Promise<{ readonly attachments: AttachmentRef[]; readonly transcripts: string[] }> {
        if (!this.saveAttachment || !raw?.length) return { attachments: [], transcripts: [] };
        const saved: AttachmentRef[] = [];
        const transcripts: string[] = [];
        for (const att of raw.slice(0, 4)) {
            try {
                let data: Uint8Array | undefined;
                let dataMime: string | undefined;
                if (bot.platform === "telegram" && att.fileId) {
                    const token = resolveTelegramToken(bot.config);
                    if (token) {
                        const res = await this.getOrCreateTelegramAdapter(
                            bot,
                            token,
                        ).downloadFile?.(att.fileId);
                        data = res?.data;
                    }
                } else if (bot.platform === "matrix" && att.url) {
                    const adapter = this.getOrCreateMatrixAdapter(bot);
                    data = await adapter?.downloadMedia(att.url, att.fileId);
                } else if (bot.platform === "onebot" && att.url) {
                    const maxB64Len = Math.ceil((15 * 1024 * 1024 * 4) / 3) + 16;
                    if (/^https?:\/\//iu.test(att.url)) {
                        await assertSafeUrl(att.url);
                        const res = await this.fetchImpl(att.url, {
                            method: "GET",
                            redirect: "manual",
                            signal: AbortSignal.timeout(20_000),
                        });
                        if (res.ok) {
                            const buf = await readResponseBytesCapped(res, 15 * 1024 * 1024);
                            if (buf && buf.byteLength > 0) data = buf;
                        }
                    } else if (att.url.startsWith("base64://")) {
                        const b64 = att.url.slice("base64://".length);
                        if (b64.length > 0 && b64.length <= maxB64Len) {
                            const rawBuf = Buffer.from(b64, "base64");
                            if (rawBuf.byteLength > 0 && rawBuf.byteLength <= 15 * 1024 * 1024) {
                                data = rawBuf;
                            }
                        }
                    } else {
                        const dm = /^data:([^;,]+);base64,/iu.exec(att.url);
                        if (dm) {
                            dataMime = dm[1]?.trim().toLowerCase();
                            const b64 = att.url.slice(dm[0].length);
                            if (b64.length > 0 && b64.length <= maxB64Len) {
                                const rawBuf = Buffer.from(b64, "base64");
                                if (
                                    rawBuf.byteLength > 0 &&
                                    rawBuf.byteLength <= 15 * 1024 * 1024
                                ) {
                                    data = rawBuf;
                                }
                            }
                        }
                    }
                }
                if (!data?.byteLength) continue;
                const ext = att.kind === "image" ? ".jpg" : att.kind === "audio" ? ".ogg" : ".bin";
                const fileName = att.fileName || `${att.kind}_${randomUUID().slice(0, 6)}${ext}`;
                const inferMimeByName = (fn: string): string | undefined => {
                    const lower = fn.toLowerCase();
                    if (lower.endsWith(".png")) return "image/png";
                    if (lower.endsWith(".webp")) return "image/webp";
                    if (lower.endsWith(".gif")) return "image/gif";
                    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
                    if (lower.endsWith(".json")) return "application/json";
                    if (lower.endsWith(".md") || lower.endsWith(".markdown"))
                        return "text/markdown";
                    if (
                        lower.endsWith(".txt") ||
                        lower.endsWith(".log") ||
                        lower.endsWith(".csv")
                    ) {
                        return "text/plain";
                    }
                    if (lower.endsWith(".pdf")) return "application/pdf";
                    return undefined;
                };
                const mimeType =
                    att.mimeType ||
                    dataMime ||
                    inferMimeByName(fileName) ||
                    (att.kind === "image"
                        ? "image/jpeg"
                        : att.kind === "audio"
                          ? "audio/ogg"
                          : "application/octet-stream");
                if (att.kind === "audio") {
                    const text = await this.transcribeAudioAttachment(
                        bot,
                        data,
                        fileName,
                        mimeType,
                    );
                    if (text) transcripts.push(text);
                }
                const ref = await this.saveAttachment({
                    name: fileName,
                    mimeType,
                    data,
                    ownerSessionId: sessionId,
                    ownerMemoryScopeId: memoryScopeId,
                });
                saved.push(ref);
            } catch (err) {
                this.reportError(err, `attachment:download:${bot.id}`);
            }
        }
        return { attachments: saved, transcripts };
    }

    private fireAsync(fn: () => unknown, context: string): void {
        try {
            void Promise.resolve(fn()).catch((err) => this.reportError(err, context));
        } catch (err) {
            this.reportError(err, context);
        }
    }

    private reportError(error: unknown, context: string): void {
        try {
            this.onError?.(error, context);
        } catch {
            // Isolate error-reporter failures
        }
    }
}
