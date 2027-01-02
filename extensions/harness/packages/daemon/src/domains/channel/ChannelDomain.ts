import { createHash, randomUUID } from "node:crypto";

import {
    AccessControl,
    createDefaultTelegramAdapter,
    extractInboundFromPayload,
    InboundDebouncer,
    InteractionBridge,
    isExplicitApprovalShortIdCommand,
    isGroupChatType,
    isInteractionCallbackData,
    isSilentControlWord,
    normalizeBindingPolicy,
    normalizeChatType,
    normalizeSessionBotPolicy,
    normalizeTopicId,
    parseSlashCommand,
    readConfigStr,
    resolveEffectiveTurnPolicy,
    resolveMatrixConfig,
    resolveOneBotConfig,
    resolveWebhookSecret,
    routeSlashCommand,
    testBotConnection,
    verifyWebhookSignature,
    wrapUntrustedChatMessage,
    type BotTurnOriginInfo,
    type ChannelFetchLike,
    type DebouncedBatch,
    type InboundAttachment,
    type InboundEnvelope,
    type InteractionResolutionPayload,
    type OneBotPlatformEvent,
    type OneBotSocketLike,
    type SlashCommandHandlers,
    type TelegramAdapterFactory,
    type TelegramBotAdapter,
    type TelegramInboundMessage,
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
    optStr,
    pickNullable,
    reqStr,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import type { ToolDomainRegistration } from "../../gateways/mcp/ToolRegistry.js";
import type { BotPersistenceStore, UpdateInboxPatch } from "./BotPersistenceStore.js";
import type { BotStore } from "./BotStore.js";
import { ChannelAdapterManager } from "./ChannelAdapterManager.js";
import { ChannelDelivery } from "./ChannelDelivery.js";
import {
    buildAccessPolicy,
    buildBotContextText,
    DEFAULT_WEBHOOK_TIMEOUT_MS,
    enrichBotRecord,
    failWebhook,
    mergeBotConfigPatch,
    readPosInt,
    readStrList,
    rowToBinding,
    rowToBot,
    rowToBotPrincipal,
    rowToBotProfile,
    rowToPersona,
    sanitizeBot,
    SUPPORTED_PLATFORMS,
    toInlineKeyboard,
    UPSERT_BOT_SQL,
    UPSERT_PERSONA_SQL,
    utcMidnightIso,
    type BotRuntimeStats,
    type ChannelDeliveryResult,
    type WebhookHandleResult,
} from "./ChannelHelpers.js";
import { downloadInboundAttachments } from "./ChannelMediaHydrator.js";

export type {
    ChannelFetchLike,
    TelegramAdapterFactory,
    TelegramBotAdapter,
    TelegramInboundMessage,
};
export { sanitizeBot, type ChannelDeliveryResult, type WebhookHandleResult };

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

interface DebouncedDispatchMeta {
    readonly botId: string;
    readonly bindingId: string;
    readonly sessionId: string;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
    readonly inboxId?: string;
}

type InboundMessageInput = TelegramInboundMessage & {
    readonly sessionId?: string;
    readonly inboxId?: string;
};

export class ChannelDomain {
    private readonly opts: ChannelDomainOptions;
    private readonly store: Store;
    private readonly botStore: BotStore;
    private readonly bus: ChangeBus;
    private readonly botPersistence?: BotPersistenceStore;
    private readonly interactionBridge: InteractionBridge;
    private readonly fetchImpl: ChannelFetchLike;
    private readonly webhookTimeoutMs: number;
    private readonly nowFn: () => number;
    private readonly accessControl: AccessControl;
    private readonly debouncer: InboundDebouncer<DebouncedDispatchMeta>;
    private readonly adapters: ChannelAdapterManager;
    private readonly delivery: ChannelDelivery;
    private readonly botStats = new Map<string, BotRuntimeStats>();
    private readonly sessionOrigin = new Map<string, string>();
    private readonly explicitSentBySession = new Map<string, Set<string>>();
    private readonly quotaNoticeCooldown = new Map<string, number>();
    private readonly groupContextBuffer = new Map<
        string,
        { readonly sender: string; readonly text: string; readonly at: number }[]
    >();
    private readonly platformEventCooldown = new Map<string, number>();
    private readonly unsubscribeBus: () => void;
    private readonly unsubscribeTransient: () => void;
    private outboxRetryTimer?: ReturnType<typeof setInterval>;
    private started = false;
    private closed = false;

    constructor(options: ChannelDomainOptions) {
        this.opts = options;
        this.store = options.store;
        this.botStore = options.botStore;
        this.bus = options.bus;
        this.botPersistence = options.botPersistence;
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
        this.webhookTimeoutMs = Math.max(
            500,
            Math.trunc(options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS),
        );
        this.nowFn = options.now ?? (() => Date.now());
        this.accessControl = new AccessControl(this.nowFn);

        const createTelegramAdapter: TelegramAdapterFactory =
            options.createTelegramAdapter ??
            ((bot, token) => {
                const parsedCursor = Number(
                    this.botPersistence?.getSyncCursor(bot.id, "telegram_update_id")?.cursorValue ??
                        0,
                );
                const initialOffset =
                    Number.isInteger(parsedCursor) && parsedCursor > 0 ? parsedCursor + 1 : 0;
                return createDefaultTelegramAdapter(
                    bot,
                    token,
                    this.fetchImpl,
                    (err, ctx) => {
                        const st = this.botStats.get(bot.id) ?? { messagesIn: 0, messagesOut: 0 };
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

        const sharedHost = {
            isClosed: () => this.closed,
            isStarted: () => this.started,
            getBot: (id: string) => this.getBot(id),
            ...(this.botPersistence ? { botPersistence: this.botPersistence } : {}),
            fetchImpl: this.fetchImpl,
            nowFn: this.nowFn,
            nowIso: this.nowIso,
            fireAsync: (fn: () => unknown, ctx: string) => this.fireAsync(fn, ctx),
            reportError: (err: unknown, ctx: string) => this.reportError(err, ctx),
        };

        this.adapters = new ChannelAdapterManager({
            ...sharedHost,
            createTelegramAdapter,
            ...(options.cryptoStoreDir ? { cryptoStoreDir: options.cryptoStoreDir } : {}),
            isEffectiveOwner: (bot, userId) => this.isEffectiveOwner(bot, userId),
            onTelegramInbound: async (bot, msg) => {
                await this.processInboundMessage(bot, msg);
            },
            onEnvelopeInbound: async (bot, env) => {
                await this.processInboundMessage(bot, this.envelopeToInbound(env));
            },
            onOneBotPlatformEvent: (ev) => this.handleOneBotPlatformEvent(ev),
        });

        this.delivery = new ChannelDelivery({
            ...sharedHost,
            adapters: this.adapters,
            webhookTimeoutMs: this.webhookTimeoutMs,
            ...(options.resolveAttachment ? { resolveAttachment: options.resolveAttachment } : {}),
            getBinding: (id) => this.getBinding(id),
            listBindings: (f) => this.listBindings(f),
            getPersona: (sid) => this.getPersona(sid),
            readThreadMeta: (tid) => this.readThreadMeta(tid),
            readTurnOrigin: (sid, tid) => this.readTurnOrigin(sid, tid),
            isBotSession: (sid) => this.isBotSession(sid),
            explicitSentBySession: this.explicitSentBySession,
            recordDelivery: (botId, entry) => this.recordDelivery(botId, entry),
        });

        this.interactionBridge = new InteractionBridge({
            now: options.now,
            onResolve: async (interactionId, resolution) => {
                if (!this.opts.resolveInteraction) {
                    throw new Error("Interaction resolution is not configured");
                }
                await this.opts.resolveInteraction(interactionId, resolution);
            },
            onUpdateCard: async (card) => {
                const bot = this.getBot(card.botId);
                if (!bot) return;
                if (bot.platform === "telegram") {
                    await this.adapters
                        .tryTelegramAdapter(bot)
                        ?.editMessageText?.(card.externalChatId, card.messageId, card.text, {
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
                        await this.delivery.deliverToBinding(
                            binding,
                            card.text,
                            this.getPersona(binding.sessionId),
                        );
                    }
                }
            },
        });

        this.debouncer = new InboundDebouncer<DebouncedDispatchMeta>({
            windowMs: 1_200,
            onFlush: (batch) => this.handleDebouncedBatch(batch),
            onError: (err) => this.reportError(err, "inbound:debouncer"),
        });

        this.unsubscribeBus = this.bus.subscribeChanges((event) => this.onBusEvent(event));
        this.unsubscribeTransient = this.bus.subscribeTransient((frame) => {
            if (
                frame.kind === "item.delta" &&
                frame.itemKind === "assistant_message" &&
                frame.delta &&
                frame.turnId &&
                frame.threadId
            ) {
                this.delivery.handleStreamingDelta(frame.turnId, frame.threadId, frame.delta);
            }
        });
    }

    start(): void {
        if (this.closed) return;
        this.started = true;
        for (const bot of this.listBots({ enabled: true })) this.adapters.reconcileBot(bot);
        if (this.botPersistence) {
            this.fireAsync(() => this.recoverPendingInbox(), "inbox:startup_recovery");
            if (!this.outboxRetryTimer) {
                this.outboxRetryTimer = setInterval(() => {
                    this.fireAsync(
                        () => this.delivery.processRetryableOutbox(),
                        "outbox:retry_sweep",
                    );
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
        this.delivery.close();
        for (const meta of this.debouncer.dispose()) {
            this.markInbox(meta.inboxId, { status: "failed", rejectReason: "shutdown" });
        }
        this.unsubscribeBus();
        this.unsubscribeTransient();
        await this.adapters.closeAll();
    }

    // ─── Bots CRUD ───────────────────────────────────────────────────────────

    listBots(filter: ListBotsFilter = {}): BotRecord[] {
        return this.queryList(
            "bots",
            [
                ["platform", filter.platform],
                ["enabled", filter.enabled === undefined ? undefined : filter.enabled ? 1 : 0],
            ],
            (row) => enrichBotRecord(rowToBot(row), this.botStats.get(String(row.id))),
        );
    }

    getBot(id: string): BotRecord | undefined {
        const bot = this.queryOne("SELECT * FROM bots WHERE id = ?", [id], rowToBot);
        return bot ? enrichBotRecord(bot, this.botStats.get(bot.id)) : undefined;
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
        const nextConfig: JsonObject = patch.config
            ? mergeBotConfigPatch(ex.config, patch.config)
            : ex.config;
        const prevBlocked = new Set(readStrList(ex.config.blockedUserIds) ?? []);
        for (const uid of readStrList(nextConfig.blockedUserIds) ?? []) {
            if (!prevBlocked.has(uid)) this.debouncer.dropBySender(id, uid);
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
        this.adapters.stopBot(id);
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
        const check = this.adapters.getOrCreateOneBotAdapter(bot).validateReverseHeaders(headers);
        if (!check.ok) return { ok: false, status: 401, reason: check.reason ?? "Unauthorized" };
        return { ok: true, status: 200, ...(check.selfId ? { selfId: check.selfId } : {}) };
    }

    attachOneBotReverseWs(botId: string, socket: OneBotSocketLike, selfId?: string): void {
        const bot = this.getBot(botId);
        if (!bot || !bot.enabled || bot.platform !== "onebot") {
            socket.close(1008, "Bot unavailable");
            return;
        }
        this.adapters.getOrCreateOneBotAdapter(bot).attachReverseSocket(socket, selfId);
    }

    listOutbox(filter?: {
        readonly botId?: string;
        readonly status?: BotOutboxStatus;
        readonly turnId?: string;
        readonly limit?: number;
    }): BotOutboxRecord[] {
        return this.botPersistence?.listOutbox(filter) ?? [];
    }

    redeliverOutbox(outboxId: string): Promise<{
        readonly ok: boolean;
        readonly status: BotOutboxStatus | "not_found";
        readonly error?: string;
    }> {
        return this.delivery.redeliverOutbox(outboxId);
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
                    const adapter = this.adapters.getOrCreateMatrixAdapter(targetBot);
                    if (!adapter) throw new Error("Failed to initialize Matrix adapter");
                    return adapter.whoami(combinedSignal);
                },
                isOneBotConnected: (id) =>
                    this.adapters.getOneBotAdapter(id)?.isConnected() ?? false,
                timeoutMs: this.webhookTimeoutMs,
            },
            signal,
        );
    }

    // ─── Session Persona, Bindings, Profiles, Principals & Pairings ──────────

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
        this.opts.ensureSessionMemoryScope?.(sessionId);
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

    listProfiles(): BotProfile[] {
        return this.queryList("bot_profiles", [], rowToBotProfile);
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
                        name = excluded.name, description = excluded.description,
                        system_prompt = excluded.system_prompt, avatar = excluded.avatar,
                        default_memory_scope_id = excluded.default_memory_scope_id,
                        enabled = excluded.enabled, updated_at = excluded.updated_at`,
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
        return this.queryList(
            "bot_principals",
            [
                ["bot_id", filter.botId],
                ["role", filter.role],
            ],
            rowToBotPrincipal,
        );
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
                        display_name = excluded.display_name, role = excluded.role,
                        capabilities_json = excluded.capabilities_json,
                        enabled = excluded.enabled, updated_at = excluded.updated_at`,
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
            if (!principal.enabled) this.debouncer.dropBySender(botId, platformUserId);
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
        if (!pending) return { ok: false, error: "Invalid, expired, or already used pairing code" };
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
        if (bot) {
            const nextCfg: Record<string, JsonValue> = { ...bot.config };
            let changed = false;
            if (role === "owner" && bot.config.allowPairing === undefined) {
                nextCfg.allowPairing = false;
                changed = true;
            }
            if (challenge.chatType !== "dm") {
                const curAllowed = readStrList(bot.config.allowedChatIds) ?? [];
                if (!curAllowed.includes(challenge.externalChatId)) {
                    if (bot.config.groupPolicy === "disabled") nextCfg.groupPolicy = "allowlist";
                    nextCfg.allowedChatIds = [...curAllowed, challenge.externalChatId];
                    changed = true;
                }
            }
            if (changed) this.updateBot(bot.id, { config: nextCfg });
        }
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
                // Default session was incompatible; skip auto-bind safely.
            }
        }
        this.publishChannelNotice("bot_pairing.updated", { botId: challenge.botId });
        if (bot?.enabled) {
            this.fireAsync(
                () =>
                    this.delivery.sendDirectReply(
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
            if (exact || chatType === "unknown") return exact;
            return this.queryOne(
                "SELECT * FROM channel_bindings WHERE bot_id = ? AND chat_type = 'unknown' AND external_chat_id = ? AND topic_id = ? ORDER BY created_at ASC, id ASC LIMIT 1",
                [botId, externalChatId, normTopic],
                rowToBinding,
            );
        }
        return this.queryOne(
            "SELECT * FROM channel_bindings WHERE bot_id = ? AND external_chat_id = ? AND topic_id = ? ORDER BY CASE WHEN chat_type = 'unknown' THEN 1 ELSE 0 END, created_at ASC, id ASC LIMIT 1",
            [botId, externalChatId, normTopic],
            rowToBinding,
        );
    }

    private resolveEffectivePrincipal(
        bot: BotRecord,
        userId?: string,
    ): {
        readonly role: BotPrincipalRole;
        readonly capabilities?: BotPrincipalCapabilities;
        readonly enabled: boolean;
    } | null {
        const uid = userId?.trim();
        if (!uid) return null;
        const pr = this.getPrincipalByUser(bot.id, uid);
        if (pr) return { role: pr.role, capabilities: pr.capabilities, enabled: pr.enabled };
        return readStrList(bot.config.ownerUserIds)?.includes(uid)
            ? { role: "owner", enabled: true }
            : null;
    }

    private isEffectiveOwner(bot: BotRecord, userId: string): boolean {
        if (readStrList(bot.config.blockedUserIds)?.includes(userId)) return false;
        const pr = this.resolveEffectivePrincipal(bot, userId);
        return Boolean(pr?.enabled && pr.role === "owner");
    }

    private isEffectiveApprover(bot: BotRecord, userId: string): boolean {
        if (readStrList(bot.config.blockedUserIds)?.includes(userId)) return false;
        const pr = this.resolveEffectivePrincipal(bot, userId);
        return Boolean(pr?.enabled && (pr.role === "owner" || pr.capabilities?.approvals === true));
    }

    private resolveDmPeerUserId(
        botId: string,
        externalChatId: string,
        explicitSenderId?: string,
    ): string {
        if (explicitSenderId?.trim()) return explicitSenderId.trim();
        const bot = this.getBot(botId);
        if (bot?.platform === "matrix") {
            const peer = this.adapters.getMatrixAdapter(botId)?.getDirectPeer(externalChatId);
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
        return Boolean(
            bot &&
            this.isEffectiveOwner(
                bot,
                this.resolveDmPeerUserId(botId, externalChatId, explicitSenderId),
            ),
        );
    }

    /** Returns true only when the session has zero enabled group/unknown bindings and zero non-owner DM bindings. */
    isOwnerOnlySession(sessionId: string): boolean {
        for (const b of this.listBindings({ sessionId, enabled: true })) {
            if (!b.chatType || b.chatType === "unknown" || isGroupChatType(b.chatType))
                return false;
            if (!this.isOwnerExternalUser(b.botId, b.externalChatId)) return false;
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
        if (!existing.length) return;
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
        const memoryScopeId =
            this.opts.ensureSessionMemoryScope?.(sessionId) ?? `session:${sessionId}`;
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
                this.opts.ensureSessionMemoryScope?.(nextSessionId) ?? `session:${nextSessionId}`;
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
            return (
                this.adapters.getOneBotAdapter(bot.id) ??
                this.adapters.getOrCreateOneBotAdapter(bot)
            ).listChats();
        }
        if (bot.platform === "matrix") {
            const adapter =
                this.adapters.getMatrixAdapter(bot.id) ??
                this.adapters.getOrCreateMatrixAdapter(bot);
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

    private readDailyTokenUsage(botId: string, sinceIso: string) {
        const rows = this.store
            .stmt(
                `SELECT origin_json, usage_json FROM turns
                 WHERE created_at >= ? AND origin_json IS NOT NULL AND usage_json IS NOT NULL
                   AND json_valid(origin_json) AND json_extract(origin_json, '$.botId') = ?`,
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
                const tot = nonNeg(u.totalTokens) || inp + out;
                input += inp;
                output += out;
                cached += nonNeg(u.cachedTokens);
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
        const windowStartUtc = utcMidnightIso();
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
        const limitByChat = new Map<string, number>();
        const tokenLimitByChat = new Map<string, number>();
        for (const b of this.listBindings({ botId })) {
            if (b.policy?.maxTurnsPerDay)
                limitByChat.set(b.externalChatId, b.policy.maxTurnsPerDay);
            if (b.policy?.maxTokensPerDay)
                tokenLimitByChat.set(b.externalChatId, b.policy.maxTokensPerDay);
        }
        const chatMap = new Map(breakdown.byChat.map((c) => [c.externalChatId, c.used]));
        for (const cid of tok.byChat.keys()) if (!chatMap.has(cid)) chatMap.set(cid, 0);
        const senderMap = new Map(breakdown.bySender.map((s) => [s.senderId, s.used]));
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
            byChat: Array.from(chatMap, ([externalChatId, used]) =>
                compactObject({
                    externalChatId,
                    used,
                    limit: limitByChat.get(externalChatId),
                    tokensUsed: tok.byChat.get(externalChatId) ?? 0,
                    tokenLimit: tokenLimitByChat.get(externalChatId),
                }),
            ),
            bySender: Array.from(senderMap, ([senderId, used]) =>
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
        const adapter = this.adapters.getMatrixAdapter(bot.id);
        if (adapter) return adapter.getE2eeStatus();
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
        const adapter = this.adapters.getMatrixAdapter(botId);
        if (!adapter) return { ok: false, detail: "Matrix adapter is not currently running" };
        const res = await adapter.resolveSasVerification(transactionId, accept);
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
                            cfg.allowedChatIds = Array.from(
                                new Set(ids.map((id) => (id === oldChatId ? newChatId : id))),
                            );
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
            const verified = verifyWebhookSignature({
                rawBody: rawBody ?? Buffer.from(JSON.stringify(body ?? {}), "utf8"),
                headers: headers ?? {},
                secret: expectedSecret,
                authMode,
                ...(typeof bot.config.replayWindowSec === "number"
                    ? { replayWindowSec: bot.config.replayWindowSec }
                    : {}),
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
        const extracted = extractInboundFromPayload(
            bot.platform,
            body,
            readConfigStr(bot.config, ["botUsername", "username"]),
        );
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
            const adapter = this.adapters.tryTelegramAdapter(bot);
            if (adapter?.answerCallbackQuery) {
                this.fireAsync(
                    () => adapter.answerCallbackQuery!(extracted.callbackQueryId!),
                    `callback:${bot.id}`,
                );
            }
        }
        if (!extracted.externalChatId) {
            return failWebhook(400, "Missing externalChatId", { botId: bot.id });
        }

        let inboxId: string | undefined;
        if (this.botPersistence) {
            const fallbackEventId = createHash("sha256")
                .update(rawBody ?? Buffer.from(JSON.stringify(body ?? {}), "utf8"))
                .digest("hex")
                .slice(0, 24);
            const platformEventId = extracted.platformEventId ?? `wh_${fallbackEventId}`;
            const recorded = this.botPersistence.recordInboxEvent({
                envelope: this.buildEnvelope(bot, {
                    ...extracted,
                    externalChatId: extracted.externalChatId,
                    platformEventId,
                    messageId: extracted.messageId ?? platformEventId,
                    text: extracted.text ?? "",
                }),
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

        const inboundPayload = {
            ...compactObject({
                ...extracted,
                sessionId:
                    bot.config.allowPayloadSessionId === true ? extracted.sessionId : undefined,
                inboxId,
            }),
            externalChatId: extracted.externalChatId,
            text: extracted.text ?? "",
        };
        if (this.botPersistence && inboxId) {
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
        return Promise.all(targets.map((b) => this.delivery.deliverToBinding(b, text, persona)));
    }

    getToolRegistration(): ToolDomainRegistration {
        return this.delivery.createToolRegistration();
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
        return buildBotContextText({
            ...(persona ? { persona } : {}),
            ...(profileId ? { profile: this.getProfile(profileId) } : {}),
            bindings,
            getBot: (id) => this.getBot(id),
        });
    }

    // ─── Internal Helpers ────────────────────────────────────────────────────

    private readThreadMeta(
        threadId: string,
    ): { readonly sessionId: string; readonly role: string } | undefined {
        const row = this.store
            .stmt("SELECT session_id, role FROM threads WHERE id = ?")
            .get(threadId) as { session_id?: string; role?: string } | undefined;
        return row?.session_id && row.role
            ? { sessionId: row.session_id, role: row.role }
            : undefined;
    }

    private parseTurnOriginJson(raw?: string | null): Record<string, unknown> | undefined {
        if (!raw) return undefined;
        try {
            return asObj(JSON.parse(raw));
        } catch {
            return undefined;
        }
    }

    private readTurnOrigin(sessionId: string, threadId?: string): BotTurnOriginInfo {
        if (threadId) {
            const row = this.store
                .stmt(
                    `SELECT id, origin_json FROM turns
                     WHERE thread_id = ?
                     ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT 1`,
                )
                .get(threadId) as { id?: string; origin_json?: string | null } | undefined;
            if (row) {
                const parsed = this.parseTurnOriginJson(row.origin_json);
                if (!parsed) return compactObject({ turnId: optStr(row.id) });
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
            }
        }
        return compactObject({ bindingId: this.sessionOrigin.get(sessionId) });
    }

    private envelopeToInbound(
        env: Partial<InboundEnvelope> & { readonly externalChatId: string; readonly text: string },
        inboxId?: string,
    ): InboundMessageInput {
        return compactObject({
            externalChatId: env.externalChatId,
            chatType: env.chatType,
            topicId: env.topicId || undefined,
            text: env.text,
            senderId: env.senderId,
            senderName: env.senderDisplayName,
            messageId: env.messageId,
            replyToMessageId: env.replyToMessageId,
            platformEventId: env.platformEventId,
            mediaGroupId: env.mediaGroupId,
            isMention: env.isMention ? true : undefined,
            isBotSelf: env.isBotSelf ? true : undefined,
            attachments: env.attachments,
            inboxId,
        }) as InboundMessageInput;
    }

    private buildEnvelope(
        bot: BotRecord,
        input: TelegramInboundMessage & { readonly platformEventId: string },
    ): InboundEnvelope {
        return compactObject({
            platform: bot.platform,
            botId: bot.id,
            platformEventId: input.platformEventId,
            chatType: normalizeChatType(input.chatType),
            externalChatId: input.externalChatId,
            topicId: normalizeTopicId(input.topicId),
            senderId: input.senderId?.trim() || input.externalChatId,
            senderDisplayName: input.senderName,
            messageId: input.messageId ?? input.platformEventId,
            text: input.text,
            attachments: input.attachments,
            mediaGroupId: input.mediaGroupId,
            isMention: input.isMention,
            isBotSelf: input.isBotSelf,
            receivedAt: this.nowIso(),
        }) as InboundEnvelope;
    }

    private markInbox(inboxId: string | undefined, patch: UpdateInboxPatch): void {
        if (inboxId) this.botPersistence?.updateInboxStatus(inboxId, patch);
    }

    private markInboxAll(inboxIds: readonly string[], patch: UpdateInboxPatch): void {
        for (const id of inboxIds) this.botPersistence?.updateInboxStatus(id, patch);
    }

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
        this.adapters.reconcileBot(record);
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
        table: "bots" | "channel_bindings" | "bot_profiles" | "bot_principals",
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
            const interaction = asObj(asObj(event.payload)?.interaction) as unknown as
                Interaction | undefined;
            if (interaction?.id && interaction.threadId) {
                this.fireAsync(
                    () => this.deliverInteractionCard(interaction),
                    `interaction:create:${interaction.id}`,
                );
            }
            return;
        }
        if (event.kind === "interaction.resolved" || event.kind === "interaction.cancelled") {
            const interaction = asObj(asObj(event.payload)?.interaction) as unknown as
                Interaction | undefined;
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
                this.delivery.finalizeStreamingDraft(turnId, event.kind === "turn.completed");
                this.explicitSentBySession.delete(turnId);
            }
            const threadId = optStr(turn?.threadId) ?? optStr(payload?.threadId);
            const meta = threadId ? this.readThreadMeta(threadId) : undefined;
            if (meta && (meta.role === "main" || meta.role === "automation")) {
                this.delivery.stopTypingHeartbeat(meta.sessionId);
                if (event.kind === "turn.failed") {
                    const shortErr = (
                        optStr(turn?.error) ??
                        optStr(payload?.error) ??
                        "请求处理失败"
                    )
                        .split(/\r?\n/u)[0]!
                        .replace(/^Error:\s*/iu, "")
                        .trim()
                        .slice(0, 140);
                    const originBid = this.readTurnOrigin(meta.sessionId, threadId).bindingId;
                    const target = originBid ? this.getBinding(originBid) : undefined;
                    if (target?.enabled && target.outboundEnabled !== false) {
                        this.fireAsync(
                            () =>
                                this.delivery.deliverToBinding(
                                    target,
                                    `⚠️ 处理出错，请稍后再试（${shortErr}）`,
                                    this.getPersona(meta.sessionId),
                                ),
                            `turn_failed:${meta.sessionId}`,
                        );
                    }
                }
                if (meta.role === "main") this.sessionOrigin.delete(meta.sessionId);
                this.explicitSentBySession.delete(meta.sessionId);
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
            if (typeof item.threadId === "string" && item.threadId.trim()) {
                const meta = this.readThreadMeta(item.threadId);
                if (!meta || (meta.role !== "main" && meta.role !== "automation")) return;
                isAutomationThread = meta.role === "automation";
                sessionId = meta.sessionId;
            }
            if (!sessionId) return;

            const turnId = optStr(item.turnId);
            const turnOrigin = turnId
                ? this.parseTurnOriginJson(
                      (
                          this.store
                              .stmt("SELECT origin_json FROM turns WHERE id = ?")
                              .get(turnId) as { origin_json?: string } | undefined
                      )?.origin_json,
                  )
                : undefined;
            if (turnOrigin?.silentWhenOk === true && isSilentControlWord(text)) return;
            const originBindingId =
                optStr(turnOrigin?.bindingId) ??
                (isAutomationThread ? undefined : this.sessionOrigin.get(sessionId));
            const originBindingVersion =
                typeof turnOrigin?.bindingVersion === "number"
                    ? turnOrigin.bindingVersion
                    : undefined;
            if (isAutomationThread && !originBindingId) return;
            if (turnId && this.delivery.hasStreamingDraft(turnId)) return;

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
                        bindings.map((b) => this.delivery.deliverToBinding(b, text, persona)),
                    ),
                `forward:${sessionId}`,
            );
        } catch (error) {
            this.reportError(error, `bus:${event.kind}`);
        }
    }

    private updateBotListConfig(
        botId: string,
        mutate: (
            lists: {
                allowedChats: Set<string>;
                blockedChats: Set<string>;
                blockedUsers: Set<string>;
            },
            bot: BotRecord,
        ) => Record<string, JsonValue> | undefined | void,
    ): boolean {
        const cur = this.getBot(botId);
        if (!cur) return false;
        const lists = {
            allowedChats: new Set(readStrList(cur.config.allowedChatIds) ?? []),
            blockedChats: new Set(readStrList(cur.config.blockedChatIds) ?? []),
            blockedUsers: new Set(readStrList(cur.config.blockedUserIds) ?? []),
        };
        const extra = mutate(lists, cur) ?? {};
        this.updateBot(cur.id, {
            config: {
                ...cur.config,
                ...extra,
                allowedChatIds: Array.from(lists.allowedChats),
                blockedChatIds: Array.from(lists.blockedChats),
                blockedUserIds: Array.from(lists.blockedUsers),
            },
        });
        return true;
    }

    private allowExternalChat(botId: string, externalChatId: string): boolean {
        return this.updateBotListConfig(botId, ({ allowedChats, blockedChats }, cur) => {
            allowedChats.add(externalChatId);
            blockedChats.delete(externalChatId);
            return cur.config.groupPolicy === "disabled" ? { groupPolicy: "allowlist" } : undefined;
        });
    }

    private buildSlashHandlers(): SlashCommandHandlers {
        return {
            ...(this.opts.getSessionStatus
                ? { status: (c) => this.opts.getSessionStatus!(c.sessionId) }
                : {}),
            ...(this.opts.abortSession
                ? {
                      stop: async (c, canStopOthers) =>
                          !canStopOthers
                              ? "Permission denied: /stop requires owner or stopOthers capability."
                              : (await this.opts.abortSession!(c.sessionId))
                                ? "Stopped the active turn."
                                : "No active turn to stop.",
                  }
                : {}),
            allowChat: (c) =>
                this.allowExternalChat(c.botId, c.externalChatId)
                    ? `已放行当前群/聊天 (${c.externalChatId})，@我即可对话。`
                    : "Bot not found.",
            muteChat: (c) =>
                this.updateBotListConfig(c.botId, ({ allowedChats, blockedChats }) => {
                    allowedChats.delete(c.externalChatId);
                    blockedChats.add(c.externalChatId);
                })
                    ? `已屏蔽当前群/聊天 (${c.externalChatId})。`
                    : "Bot not found.",
            banUser: (c, uid) =>
                this.updateBotListConfig(c.botId, ({ blockedUsers }) => {
                    blockedUsers.add(uid);
                })
                    ? `已拉黑用户 ${uid}。`
                    : "Bot not found.",
            unbanUser: (c, uid) =>
                this.updateBotListConfig(c.botId, ({ blockedUsers }) => {
                    blockedUsers.delete(uid);
                })
                    ? `已解除拉黑用户 ${uid}。`
                    : "Bot not found.",
            ...this.opts.slashHandlers,
        };
    }

    private async processInboundMessage(
        bot: BotRecord,
        msg: InboundMessageInput,
    ): Promise<WebhookHandleResult> {
        const chatType = normalizeChatType(msg.chatType);
        const topicId = normalizeTopicId(msg.topicId);
        const meta = { botId: bot.id, externalChatId: msg.externalChatId };
        if (this.closed) return failWebhook(503, "Channel domain is closed", { botId: bot.id });
        const rawText = msg.text.trim();
        if (!rawText && !msg.attachments?.length) {
            return failWebhook(400, "Missing inbound text", { botId: bot.id });
        }
        const text =
            rawText ||
            (msg.attachments ?? [])
                .map((a) => `[Attachment: ${a.kind}${a.fileName ? ` ${a.fileName}` : ""}]`)
                .join(" ");

        const senderId = msg.senderId?.trim() || msg.externalChatId;
        const envelope = this.buildEnvelope(bot, {
            ...msg,
            chatType,
            topicId,
            senderId,
            text,
            platformEventId:
                msg.platformEventId ??
                (msg.updateId !== undefined
                    ? `tg_upd_${msg.updateId}`
                    : `inb_${randomUUID().slice(0, 12)}`),
            messageId: msg.messageId ?? msg.platformEventId ?? `msg_${randomUUID().slice(0, 8)}`,
        });

        const hasOwners =
            Boolean(readStrList(bot.config.ownerUserIds)?.length) ||
            this.listPrincipals({ botId: bot.id, role: "owner" }).length > 0;
        const existingBinding = this.findBindingByExternalChat(
            bot.id,
            msg.externalChatId,
            chatType,
            topicId,
        );
        const policy = buildAccessPolicy(bot, hasOwners, existingBinding?.policy);
        const effectivePrincipal = this.resolveEffectivePrincipal(bot, msg.senderId);

        const tryResolveText = (
            who: {
                readonly role: BotPrincipalRole;
                readonly capabilities?: BotPrincipalCapabilities;
            },
            candidateText: string,
        ) =>
            this.interactionBridge.tryResolveFreeText({
                botId: bot.id,
                externalChatId: msg.externalChatId,
                chatType,
                ...(topicId ? { topicId } : {}),
                ...(msg.replyToMessageId ? { replyToMessageId: msg.replyToMessageId } : {}),
                role: who.role,
                ...(who.capabilities ? { capabilities: who.capabilities } : {}),
                text: candidateText,
            });

        if (
            rawText &&
            effectivePrincipal?.enabled &&
            !policy.blockedUserIds?.includes(senderId) &&
            isExplicitApprovalShortIdCommand(rawText) &&
            (await tryResolveText(effectivePrincipal, rawText))
        ) {
            return { ok: true, status: 200, ...meta };
        }

        if (
            effectivePrincipal?.enabled &&
            effectivePrincipal.role === "owner" &&
            chatType !== "dm" &&
            /^\/allow(?:@\S+)?(?:\s|$)/iu.test(rawText)
        ) {
            this.allowExternalChat(bot.id, msg.externalChatId);
            await this.delivery.sendDirectReply(
                bot,
                { chatType, externalChatId: msg.externalChatId, topicId },
                `已放行当前群/聊天 (${msg.externalChatId})，默认纯聊天隔离模式（0 工具 + 独立记忆域），@我即可对话。`,
            );
            return { ok: true, status: 200, ...meta };
        }

        const decision = this.accessControl.evaluateInbound(envelope, policy, effectivePrincipal);
        if (!decision.allowed) {
            if (msg.updateId !== undefined) {
                this.botPersistence?.setSyncCursor(
                    bot.id,
                    "telegram_update_id",
                    String(msg.updateId),
                );
            }
            if (decision.reason === "mention_required" && chatType !== "dm") {
                const summary = [
                    rawText,
                    ...(msg.attachments ?? []).map((a) =>
                        a.kind === "image"
                            ? "[图片]"
                            : `[${a.kind}${a.fileName ? `: ${a.fileName}` : ""}]`,
                    ),
                ]
                    .filter(Boolean)
                    .join(" ")
                    .trim();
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
                return { ok: true, status: 200, ...meta };
            }
            const notifyPairingCode = (code: string, context: string): void => {
                this.fireAsync(
                    () =>
                        this.delivery.sendDirectReply(
                            bot,
                            { chatType, externalChatId: msg.externalChatId, topicId },
                            `Waiting for owner approval in Harness Web UI (code: ${code}).`,
                        ),
                    context,
                );
            };
            if (
                decision.reason === "pairing_required" &&
                decision.pairingChallenge &&
                chatType === "dm"
            ) {
                this.publishChannelNotice("bot_pairing.updated", { botId: bot.id });
                notifyPairingCode(decision.pairingChallenge.code, `pairing:${bot.id}`);
                this.recordDelivery(bot.id, {
                    direction: "in",
                    ok: false,
                    summary: `Pending approval for ${msg.senderName ?? senderId}`,
                });
                return failWebhook(403, "Pairing required", meta);
            }
            if (
                decision.reason === "user_not_allowed" &&
                chatType === "dm" &&
                policy.allowPairing
            ) {
                const challenge = this.accessControl.issueOrGetPairing(envelope);
                this.publishChannelNotice("bot_pairing.updated", { botId: bot.id });
                if (!hasOwners) notifyPairingCode(challenge.code, `pairing:discover:${bot.id}`);
            }
            return failWebhook(
                decision.reason === "rate_limited" ? 429 : 403,
                `Access denied (${decision.reason})`,
                meta,
            );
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
            if (recorded.duplicate) return { ok: true, status: 200, ...meta };
            inboxId = recorded.record.id;
        }
        const principal = { role: decision.role, capabilities: decision.capabilities };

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
                this.markInbox(inboxId, {
                    status: "failed",
                    rejectReason: "manual_binding_required",
                });
                return failWebhook(
                    404,
                    "Chat is not bound and channel requires manual binding",
                    meta,
                );
            }
            const canUseDefaultSession =
                newChatRouting === "shared_dm_session" &&
                Boolean(boundSessionId) &&
                chatType === "dm" &&
                this.isOwnerExternalUser(bot.id, msg.externalChatId, msg.senderId) &&
                this.isOwnerOnlySession(boundSessionId!);
            const targetSessionId =
                msg.sessionId ??
                (canUseDefaultSession ? boundSessionId : undefined) ??
                (await this.opts.resolveOrCreateSession?.(
                    compactObject({
                        bot,
                        chatType,
                        externalChatId: msg.externalChatId,
                        topicId: topicId || undefined,
                        senderId: msg.senderId,
                        senderName: msg.senderName,
                        memoryScopeId: "auto:session",
                        profileId: bot.profileId,
                        role: principal.role,
                        capabilities: principal.capabilities,
                    }) as Parameters<ChannelResolveSessionFn>[0],
                ));
            if (this.closed) {
                this.markInbox(inboxId, { status: "failed", rejectReason: "channel_closed" });
                return failWebhook(503, "Channel domain is closed", { botId: bot.id });
            }
            if (!targetSessionId) {
                this.markInbox(inboxId, { status: "failed", rejectReason: "no_session" });
                return failWebhook(404, "No session resolved for inbound channel message", meta);
            }
            const sessionScopeId =
                this.opts.ensureSessionMemoryScope?.(targetSessionId) ??
                `session:${targetSessionId}`;
            try {
                binding = this.createBinding({
                    ...meta,
                    chatType,
                    ...(topicId ? { topicId } : {}),
                    sessionId: targetSessionId,
                    memoryScopeId: sessionScopeId,
                    ...(bot.profileId ? { profileId: bot.profileId } : {}),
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
            this.markInbox(inboxId, { status: "failed", rejectReason: "binding_disabled" });
            return failWebhook(409, "Channel binding is disabled", {
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
            });
        }
        const okMeta = { ...meta, bindingId: binding.id, sessionId: binding.sessionId };
        this.recordDelivery(bot.id, {
            direction: "in",
            ok: true,
            summary: `${msg.externalChatId}: ${text.slice(0, 60)}`,
        });
        if (bot.platform === "telegram") {
            const adapter = this.adapters.tryTelegramAdapter(bot);
            if (adapter?.sendChatAction) {
                this.fireAsync(
                    () =>
                        adapter.sendChatAction!(msg.externalChatId, "typing", topicId || undefined),
                    `typing:${bot.id}`,
                );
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
                void this.adapters
                    .tryTelegramAdapter(bot)
                    ?.answerCallbackQuery?.(msg.callbackQueryId, cbResult.toast)
                    .catch(() => undefined);
            }
            this.markInbox(inboxId, { status: "completed" });
            return { ok: true, status: 200, ...okMeta };
        }

        const parsedSlash = parseSlashCommand(
            text,
            readConfigStr(bot.config, ["botUsername", "username"]),
        );
        if (parsedSlash) {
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
                    this.buildSlashHandlers(),
                );
                await this.delivery.deliverToBinding(
                    binding,
                    reply,
                    this.getPersona(binding.sessionId),
                );
                this.markInbox(inboxId, { status: "completed", rejectReason: "slash_command" });
                return { ok: true, status: 200, ...okMeta };
            } catch (err) {
                const errMsg = Errors.message(err);
                this.reportError(err, `slash:${bot.id}:${parsedSlash.command}`);
                await this.delivery
                    .deliverToBinding(
                        binding,
                        `Command /${parsedSlash.command} failed: ${errMsg}`,
                        this.getPersona(binding.sessionId),
                    )
                    .catch(() => undefined);
                this.markInbox(inboxId, { status: "failed", rejectReason: errMsg });
                return failWebhook(500, errMsg, okMeta);
            }
        }

        if (text && (await tryResolveText(principal, text))) {
            this.markInbox(inboxId, { status: "completed" });
            return { ok: true, status: 200, ...okMeta };
        }

        if (this.opts.dispatchInbound) {
            const memoryScopeId =
                this.opts.ensureSessionMemoryScope?.(binding.sessionId) ??
                `session:${binding.sessionId}`;
            if (bot.config.debounceMs === 0) {
                const quotaErr = this.reserveBotDailyQuota(
                    bot,
                    msg.senderId,
                    inboxId,
                    undefined,
                    binding,
                );
                if (quotaErr) {
                    this.markInbox(inboxId, { status: "failed", rejectReason: "quota_exceeded" });
                    this.maybeNotifyQuotaExceeded(bot.id, binding, quotaErr);
                    return { ok: false, status: 429, ...okMeta, error: quotaErr };
                }
                this.fireAsync(
                    () =>
                        this.dispatchHydratedInbound({
                            bot,
                            botId: bot.id,
                            binding,
                            memoryScopeId,
                            text,
                            externalChatId: msg.externalChatId,
                            chatType,
                            ...(topicId ? { topicId } : {}),
                            ...(msg.senderId ? { senderId: msg.senderId } : {}),
                            ...(msg.senderName ? { senderName: msg.senderName } : {}),
                            messageId: envelope.messageId,
                            rawAttachments: envelope.attachments,
                            role: principal.role,
                            ...(principal.capabilities
                                ? { capabilities: principal.capabilities }
                                : {}),
                            inboxIds: inboxId ? [inboxId] : [],
                            rethrow: true,
                        }),
                    `inbound:${bot.id}:${binding.id}`,
                );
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
        } else {
            this.markInbox(inboxId, { status: "completed", rejectReason: "no_dispatcher" });
        }
        return { ok: true, status: 202, ...okMeta };
    }

    private async handleDebouncedBatch(
        batch: DebouncedBatch<DebouncedDispatchMeta>,
    ): Promise<void> {
        const latestMeta = batch.metas[batch.metas.length - 1];
        const inboxIds = batch.metas
            .map((m) => m.inboxId)
            .filter((id): id is string => Boolean(id));
        if (!latestMeta || !this.opts.dispatchInbound || this.closed) return;
        const first = batch.firstEnvelope;
        const currentBinding = this.getBinding(latestMeta.bindingId);
        if (
            this.isUserAccessRevoked(latestMeta.botId, first.senderId) ||
            !currentBinding?.enabled ||
            currentBinding.inboundEnabled === false
        ) {
            this.markInboxAll(inboxIds, { status: "failed", rejectReason: "revoked_or_disabled" });
            return;
        }
        const currentBot = this.getBot(latestMeta.botId);
        const quotaErr = currentBot
            ? this.reserveBotDailyQuota(
                  currentBot,
                  first.senderId,
                  inboxIds[0],
                  inboxIds.slice(1),
                  currentBinding,
              )
            : undefined;
        if (quotaErr) {
            this.markInboxAll(inboxIds, { status: "failed", rejectReason: "quota_exceeded" });
            this.maybeNotifyQuotaExceeded(latestMeta.botId, currentBinding, quotaErr);
            return;
        }
        if (!currentBot) {
            this.markInboxAll(inboxIds, { status: "processing", incrementAttempts: true });
        }
        await this.dispatchHydratedInbound({
            ...(currentBot ? { bot: currentBot } : {}),
            botId: latestMeta.botId,
            binding: currentBinding,
            memoryScopeId: batch.memoryScopeId,
            text: batch.mergedText,
            externalChatId: first.externalChatId,
            chatType: first.chatType,
            ...(first.topicId ? { topicId: first.topicId } : {}),
            senderId: first.senderId,
            ...(first.senderDisplayName ? { senderName: first.senderDisplayName } : {}),
            messageId: batch.messageIds[batch.messageIds.length - 1] ?? first.messageId,
            typingMessageId: batch.envelopes[batch.envelopes.length - 1]?.messageId,
            rawAttachments: batch.envelopes.flatMap((e) => e.attachments ?? []),
            role: latestMeta.role,
            ...(latestMeta.capabilities ? { capabilities: latestMeta.capabilities } : {}),
            inboxIds,
            errorContext: `inbound:debounced:${latestMeta.botId}:${currentBinding.id}`,
        });
    }

    private async dispatchHydratedInbound(input: {
        readonly bot?: BotRecord;
        readonly botId: string;
        readonly binding: ChannelBinding;
        readonly memoryScopeId: string;
        readonly text: string;
        readonly externalChatId: string;
        readonly chatType: ChannelChatType;
        readonly topicId?: string;
        readonly senderId?: string;
        readonly senderName?: string;
        readonly messageId: string;
        readonly typingMessageId?: string;
        readonly rawAttachments?: readonly InboundAttachment[];
        readonly role: BotPrincipalRole;
        readonly capabilities?: BotPrincipalCapabilities;
        readonly inboxIds: readonly string[];
        readonly rethrow?: boolean;
        readonly errorContext?: string;
    }): Promise<void> {
        this.sessionOrigin.set(input.binding.sessionId, input.binding.id);
        this.explicitSentBySession.delete(input.binding.sessionId);
        if (input.bot) {
            this.delivery.startTypingHeartbeat(
                input.bot,
                input.binding,
                input.typingMessageId ?? input.messageId,
            );
        }
        try {
            const dl = input.bot
                ? await downloadInboundAttachments({
                      bot: input.bot,
                      raw: input.rawAttachments,
                      sessionId: input.binding.sessionId,
                      memoryScopeId: input.memoryScopeId,
                      fetchImpl: this.fetchImpl,
                      ...(this.opts.saveAttachment
                          ? { saveAttachment: this.opts.saveAttachment }
                          : {}),
                      downloadTelegramFile: async (bot, fileId) =>
                          (await this.adapters.tryTelegramAdapter(bot)?.downloadFile?.(fileId))
                              ?.data,
                      downloadMatrixMedia: async (bot, url, fileId) =>
                          this.adapters.getOrCreateMatrixAdapter(bot)?.downloadMedia(url, fileId),
                      reportError: (err, ctx) => this.reportError(err, ctx),
                  })
                : { attachments: [], transcripts: [] };
            const effPolicy = resolveEffectiveTurnPolicy({
                role: input.role,
                capabilities: input.capabilities,
                chatType: input.chatType,
                botConfig: input.bot?.config,
                bindingPolicy: input.binding.policy,
            });
            const groupCtx = effPolicy.allowGroupContext
                ? this.consumeGroupContext(input.botId, input.externalChatId)
                : undefined;
            const textWithStt = dl.transcripts.length
                ? `${input.text}\n\n[语音转写]\n${dl.transcripts.join("\n")}`
                : input.text;
            const payload = compactObject({
                botId: input.botId,
                bindingId: input.binding.id,
                sessionId: input.binding.sessionId,
                text: groupCtx ? `${groupCtx}\n\n${textWithStt}` : textWithStt,
                externalChatId: input.externalChatId,
                chatType: input.chatType,
                topicId: input.topicId || undefined,
                senderId: input.senderId,
                senderName: input.senderName,
                messageId: input.messageId,
                attachments: dl.attachments.length > 0 ? dl.attachments : undefined,
                role: input.role,
                capabilities: input.capabilities,
            }) as ChannelInboundDispatchInput;
            await this.opts.dispatchInbound!(payload);
            this.markInboxAll(input.inboxIds, { status: "completed" });
        } catch (err) {
            this.delivery.stopTypingHeartbeat(input.binding.sessionId);
            this.markInboxAll(input.inboxIds, { status: "failed", lastError: Errors.message(err) });
            if (input.rethrow) throw err;
            this.reportError(
                err,
                input.errorContext ?? `inbound:${input.botId}:${input.binding.id}`,
            );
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
        const utcMidnight = utcMidnightIso();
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
        if (now - (this.quotaNoticeCooldown.get(key) ?? 0) < 60_000) return;
        this.quotaNoticeCooldown.set(key, now);
        this.fireAsync(
            () => this.delivery.deliverToBinding(binding, msg, this.getPersona(binding.sessionId)),
            `quota:${botId}:${binding.id}`,
        );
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
            this.publishChannelNotice(eventKind, out.payload);
        }
        return out.result;
    }

    private async deliverInteractionCard(interaction: Interaction): Promise<void> {
        const meta = this.readThreadMeta(interaction.threadId);
        if (!meta) return;
        const origin = this.readTurnOrigin(meta.sessionId, interaction.threadId);
        const all = this.listBindings({ sessionId: meta.sessionId, enabled: true }).filter(
            (b) => b.outboundEnabled !== false,
        );
        const originTarget = origin.bindingId
            ? all.find((b) => b.id === origin.bindingId)
            : meta.role === "main"
              ? all.find((b) => b.chatType === "dm")
              : undefined;
        if (!originTarget) return;
        const bot = this.getBot(originTarget.botId);
        if (!bot?.enabled) return;

        let target = originTarget;
        let cardInteraction = interaction;
        if (interaction.kind === "approval") {
            const originPeer = this.resolveDmPeerUserId(bot.id, originTarget.externalChatId);
            if (!(originTarget.chatType === "dm" && this.isEffectiveApprover(bot, originPeer))) {
                const ownerDm = this.listBindings({ botId: bot.id, enabled: true }).find(
                    (b) =>
                        b.chatType === "dm" &&
                        b.outboundEnabled !== false &&
                        this.isEffectiveOwner(
                            bot,
                            this.resolveDmPeerUserId(bot.id, b.externalChatId),
                        ),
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
        const delivered = await this.delivery.deliverToBinding(
            target,
            rendered.text,
            this.getPersona(meta.sessionId),
            bot.platform === "telegram"
                ? { inlineKeyboard: toInlineKeyboard(rendered.buttons) }
                : undefined,
        );
        if (delivered.platformMessageId) {
            this.interactionBridge.attachMessageId(interaction.id, delivered.platformMessageId);
        }
    }

    private async recoverPendingInbox(): Promise<void> {
        if (!this.botPersistence || this.closed) return;
        for (const row of this.botPersistence.listRecoverableInbox(50)) {
            if (this.closed) return;
            const bot = this.getBot(row.botId);
            if (!bot?.enabled) {
                this.markInbox(row.id, {
                    status: "failed",
                    rejectReason: "bot_unavailable_on_recovery",
                });
                continue;
            }
            let env: Partial<InboundEnvelope> | undefined;
            try {
                env = JSON.parse(row.payloadJson) as Partial<InboundEnvelope>;
            } catch {
                this.markInbox(row.id, { status: "failed", rejectReason: "corrupt_inbox_payload" });
                continue;
            }
            try {
                await this.processInboundMessage(
                    bot,
                    this.envelopeToInbound(
                        {
                            ...env,
                            externalChatId: env.externalChatId ?? row.externalChatId,
                            chatType: env.chatType ?? row.chatType,
                            topicId: env.topicId ?? row.topicId,
                            text: env.text ?? "",
                            ...((env.senderId ?? row.senderId)
                                ? { senderId: env.senderId ?? row.senderId }
                                : {}),
                            ...((env.messageId ?? row.messageId)
                                ? { messageId: env.messageId ?? row.messageId }
                                : {}),
                            platformEventId: env.platformEventId ?? row.platformEventId,
                        },
                        row.id,
                    ),
                );
            } catch (err) {
                this.markInbox(row.id, { status: "failed", lastError: Errors.message(err) });
                this.reportError(err, `inbox:recover:${row.id}`);
            }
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
        if (!list.length) return undefined;
        return wrapUntrustedChatMessage({
            senderName: "group_context_buffer",
            role: "stranger",
            chatType: "group",
            text: ["[Recent Group Messages]", ...list.map((e) => `- ${e.sender}: ${e.text}`)].join(
                "\n",
            ),
        });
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
            const target = this.listBindings({ botId: bot.id, enabled: true }).find(
                (b) =>
                    b.chatType === "dm" &&
                    b.outboundEnabled !== false &&
                    this.isEffectiveOwner(bot, b.externalChatId),
            );
            if (target) {
                await this.delivery
                    .deliverToBinding(
                        target,
                        `🔔 [QQ 通知] ${ev.summary}`,
                        this.getPersona(target.sessionId),
                    )
                    .catch(() => undefined);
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

    private fireAsync(fn: () => unknown, context: string): void {
        try {
            void Promise.resolve(fn()).catch((err) => this.reportError(err, context));
        } catch (err) {
            this.reportError(err, context);
        }
    }

    private reportError(error: unknown, context: string): void {
        try {
            this.opts.onError?.(error, context);
        } catch {
            // Isolate error-reporter failures
        }
    }
}
