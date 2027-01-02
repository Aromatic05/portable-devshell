import { randomUUID } from "node:crypto";

import {
    assertSafeWebhookUrl,
    CHAT_CHANNELS_SCHEMA,
    CHAT_REACT_SCHEMA,
    CHAT_SEND_SCHEMA,
    createBotToolHandlers,
    readConfigStr,
    resolveWebhookSecret,
    signWebhookPayload,
    type BotTurnOriginInfo,
    type ChannelFetchLike,
    type ChatDeliveryMode,
    type OutboundPayload,
    type OutboundSendResult,
    type TelegramInlineButton,
} from "@portable-devshell/harness-bot";
import {
    compactObject,
    type BotOutboxRecord,
    type BotOutboxStatus,
    type BotRecord,
    type ChannelBinding,
    type ChannelChatType,
    type SessionPersona,
} from "@portable-devshell/harness-contracts";
import { assertSafeUrl, Errors } from "@portable-devshell/shared";

import type { ToolDomainRegistration } from "../../gateways/mcp/ToolRegistry.js";
import type { BotPersistenceStore } from "./BotPersistenceStore.js";
import type { ChannelAdapterManager } from "./ChannelAdapterManager.js";
import { failDelivery, type ChannelDeliveryResult } from "./ChannelHelpers.js";

export interface ChannelDeliveryHost {
    readonly isClosed: () => boolean;
    readonly botPersistence?: BotPersistenceStore;
    readonly adapters: ChannelAdapterManager;
    readonly fetchImpl: ChannelFetchLike;
    readonly webhookTimeoutMs: number;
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
    readonly nowFn: () => number;
    readonly nowIso: () => string;
    readonly getBot: (botId: string) => BotRecord | undefined;
    readonly getBinding: (bindingId: string) => ChannelBinding | undefined;
    readonly listBindings: (filter?: {
        readonly botId?: string;
        readonly sessionId?: string;
        readonly enabled?: boolean;
    }) => ChannelBinding[];
    readonly getPersona: (sessionId: string) => SessionPersona | undefined;
    readonly readThreadMeta: (
        threadId: string,
    ) => { readonly sessionId: string; readonly role: string } | undefined;
    readonly readTurnOrigin: (sessionId: string, threadId?: string) => BotTurnOriginInfo;
    readonly isBotSession: (sessionId?: string) => boolean;
    readonly explicitSentBySession: Map<string, Set<string>>;
    readonly recordDelivery: (
        botId: string,
        entry: {
            readonly direction: "in" | "out";
            readonly ok: boolean;
            readonly summary?: string;
        },
    ) => void;
    readonly fireAsync: (fn: () => unknown, context: string) => void;
    readonly reportError: (error: unknown, context: string) => void;
}

interface PlatformSendOutcome {
    readonly status: BotOutboxStatus;
    readonly statusCode?: number;
    readonly platformMessageId?: string;
    readonly messageIds?: readonly string[];
    readonly errorCode?: string;
    readonly errorMessage?: string;
}

interface StreamingDraft {
    readonly botId: string;
    readonly binding: ChannelBinding;
    text: string;
    messageId?: string;
    lastSentText: string;
    timer?: ReturnType<typeof setTimeout>;
    inFlight: boolean;
    pendingFinal?: boolean;
}

export class ChannelDelivery {
    private readonly activeTyping = new Map<string, ReturnType<typeof setInterval>>();
    private readonly pendingAckReaction = new Map<
        string,
        { readonly botId: string; readonly chatId: string; readonly messageId: string }
    >();
    private readonly streamingDrafts = new Map<string, StreamingDraft>();

    constructor(private readonly host: ChannelDeliveryHost) {}

    close(): void {
        for (const timer of this.activeTyping.values()) clearInterval(timer);
        this.activeTyping.clear();
        for (const draft of this.streamingDrafts.values()) {
            if (draft.timer) clearTimeout(draft.timer);
        }
        this.streamingDrafts.clear();
    }

    hasStreamingDraft(turnId: string): boolean {
        return this.streamingDrafts.has(turnId);
    }

    async sendPlatformText(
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
    ): Promise<PlatformSendOutcome> {
        const chunkIndex = opts.chunkIndex ?? 0;
        try {
            if (bot.platform === "telegram") {
                const sendOpts = compactObject({
                    topicId: binding.topicId || undefined,
                    replyToMessageId: opts.replyToMessageId,
                    silent: opts.silent,
                    inlineKeyboard: opts.inlineKeyboard,
                });
                const ids = await this.host.adapters
                    .requireTelegramAdapter(bot)
                    .sendMessage(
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
                    const reconciled = await (
                        await this.host.adapters.requireMatrixAdapter(bot)
                    ).reconcileUncertain(payload);
                    if (reconciled) return this.fromSendResult(reconciled);
                }
                return this.fromSendResult(
                    await this.host.adapters.sendViaChannelAdapter(bot, payload),
                );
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
                    timestamp: this.host.nowIso(),
                }),
            );
            const signed = secret
                ? signWebhookPayload(Buffer.from(bodyStr, "utf8"), secret, this.host.nowFn())
                : undefined;
            const res = await this.host.fetchImpl(url, {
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
                signal: AbortSignal.timeout(this.host.webhookTimeoutMs),
            });
            return res.ok
                ? { status: "delivered", statusCode: res.status }
                : {
                      status: "failed",
                      statusCode: res.status,
                      errorCode: `http_${res.status}`,
                      errorMessage: `Webhook POST failed with HTTP ${res.status}`,
                  };
        } catch (error) {
            return { status: "failed", errorMessage: Errors.message(error) };
        }
    }

    async deliverToBinding(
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
        if (this.host.isClosed())
            return failDelivery(binding, "webhook", "Channel domain is closed");
        const bot = this.host.getBot(binding.botId);
        if (!bot?.enabled) {
            return failDelivery(binding, bot?.platform ?? "webhook", "Bot not found or disabled");
        }
        const operationId = opts?.operationId ?? `op_${randomUUID().slice(0, 12)}`;
        const topicId = bot.platform === "onebot" ? "" : (binding.topicId ?? "");
        const enqueued = this.host.botPersistence?.enqueueOutbox({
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
            return enqueued.record.status === "delivered"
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
        const res = await this.sendPlatformText(bot, binding, text, persona, {
            operationId,
            ...(opts?.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
            ...(opts?.silent !== undefined ? { silent: opts.silent } : {}),
            ...(opts?.mode ? { mode: opts.mode } : {}),
            ...(opts?.inlineKeyboard ? { inlineKeyboard: opts.inlineKeyboard } : {}),
        });
        if (enqueued?.record.id) this.recordOutboxOutcome(enqueued.record.id, res, 0);
        if (res.status === "delivered") {
            this.host.recordDelivery(bot.id, { direction: "out", ok: true });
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
        this.host.recordDelivery(bot.id, { direction: "out", ok: false, summary: msg });
        this.host.reportError(new Error(msg), `deliver:${bot.id}:${binding.id}`);
        return failDelivery(binding, bot.platform, msg, res.status);
    }

    async executeClaimedOutbox(
        claimed: BotOutboxRecord,
        maxAttempts?: number,
    ): Promise<{
        readonly ok: boolean;
        readonly status: BotOutboxStatus;
        readonly error?: string;
    }> {
        const failOutbox = (errorCode: string, errorMessage: string) => {
            this.host.botPersistence?.markOutboxResult(claimed.id, {
                status: "failed",
                errorCode,
                errorMessage,
            });
            return { ok: false, status: "failed" as const, error: errorMessage };
        };
        const binding = this.host.getBinding(claimed.bindingId);
        if (!binding) return failOutbox("binding_missing", "Binding no longer exists");
        if ((binding.bindingVersion ?? 1) !== claimed.bindingVersion) {
            return failOutbox(
                "binding_version_mismatch",
                "Binding changed since message was queued",
            );
        }
        const bot = this.host.getBot(claimed.botId);
        if (!bot?.enabled) return failOutbox("bot_disabled", "Bot not found or disabled");

        let parsed: Record<string, unknown> = {};
        try {
            parsed = JSON.parse(claimed.payloadJson) as Record<string, unknown>;
        } catch {
            // ignore
        }
        const effectiveBinding: ChannelBinding =
            claimed.topicId !== (binding.topicId ?? "")
                ? { ...binding, topicId: claimed.topicId }
                : binding;
        const res = await this.sendPlatformText(
            bot,
            effectiveBinding,
            typeof parsed.text === "string" ? parsed.text : "",
            this.host.getPersona(binding.sessionId),
            {
                operationId: claimed.operationId,
                chunkIndex: claimed.chunkIndex,
                reconcileFirst: true,
                ...(typeof parsed.replyToMessageId === "string"
                    ? { replyToMessageId: parsed.replyToMessageId }
                    : {}),
                ...(typeof parsed.silent === "boolean" ? { silent: parsed.silent } : {}),
                ...(parsed.mode === "supplement" || parsed.mode === "final"
                    ? { mode: parsed.mode }
                    : {}),
            },
        );
        const finalStatus = this.recordOutboxOutcome(
            claimed.id,
            res,
            claimed.attempts,
            maxAttempts,
        );
        this.host.recordDelivery(bot.id, {
            direction: "out",
            ok: finalStatus === "delivered",
            ...(res.errorMessage ? { summary: res.errorMessage } : {}),
        });
        return {
            ok: finalStatus === "delivered",
            status: finalStatus,
            ...(res.errorMessage ? { error: res.errorMessage } : {}),
        };
    }

    async redeliverOutbox(outboxId: string): Promise<{
        readonly ok: boolean;
        readonly status: BotOutboxStatus | "not_found";
        readonly error?: string;
    }> {
        if (!this.host.botPersistence) {
            return { ok: false, status: "not_found", error: "Outbox persistence not configured" };
        }
        let requeued: BotOutboxRecord | null;
        try {
            requeued = this.host.botPersistence.requeueOutbox(outboxId);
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
        return this.executeClaimedOutbox(requeued);
    }

    async processRetryableOutbox(): Promise<void> {
        if (!this.host.botPersistence || this.host.isClosed()) return;
        const maxAttempts = 5;
        for (const row of this.host.botPersistence.listDueRetryableOutbox(
            this.host.nowIso(),
            maxAttempts,
            20,
        )) {
            if (this.host.isClosed()) return;
            const claimed = this.host.botPersistence.claimRetryableOutbox(row.id, maxAttempts);
            if (claimed) await this.executeClaimedOutbox(claimed, maxAttempts);
        }
    }

    async sendDirectReply(
        bot: BotRecord,
        target: {
            readonly chatType: ChannelChatType;
            readonly externalChatId: string;
            readonly topicId: string;
        },
        text: string,
    ): Promise<void> {
        await this.sendPlatformText(
            bot,
            {
                id: `direct_${bot.id}`,
                botId: bot.id,
                sessionId: "",
                chatType: target.chatType,
                externalChatId: target.externalChatId,
                topicId: target.topicId,
                enabled: true,
                createdAt: this.host.nowIso(),
            },
            text,
            undefined,
            { operationId: `dir_${randomUUID().slice(0, 12)}` },
        );
    }

    handleStreamingDelta(turnId: string, threadId: string, delta: string): void {
        let draft = this.streamingDrafts.get(turnId);
        if (!draft) {
            const meta = this.host.readThreadMeta(threadId);
            if (!meta || meta.role !== "main") return;
            const origin = this.host.readTurnOrigin(meta.sessionId, threadId);
            const binding = origin.bindingId ? this.host.getBinding(origin.bindingId) : undefined;
            if (
                !binding?.enabled ||
                binding.outboundEnabled === false ||
                binding.policy?.streamingEdit !== true ||
                binding.replyMode === "explicit_only"
            ) {
                return;
            }
            const bot = this.host.getBot(binding.botId);
            if (!bot?.enabled || (bot.platform !== "telegram" && bot.platform !== "matrix")) return;
            draft = { botId: bot.id, binding, text: "", lastSentText: "", inFlight: false };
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

    finalizeStreamingDraft(turnId: string, completed: boolean): void {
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
            this.host.fireAsync(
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

    startTypingHeartbeat(bot: BotRecord, binding: ChannelBinding, messageId?: string): void {
        this.stopTypingHeartbeat(binding.sessionId);
        if (bot.config.ackReaction !== false && messageId) {
            if (bot.platform === "telegram") {
                const adapter = this.host.adapters.tryTelegramAdapter(bot);
                if (adapter?.setMessageReaction) {
                    this.pendingAckReaction.set(binding.sessionId, {
                        botId: bot.id,
                        chatId: binding.externalChatId,
                        messageId,
                    });
                    this.host.fireAsync(
                        () => adapter.setMessageReaction!(binding.externalChatId, messageId, "👀"),
                        `ack:react:${bot.id}`,
                    );
                }
            } else if (bot.platform === "matrix") {
                const adapter = this.host.adapters.getOrCreateMatrixAdapter(bot);
                if (adapter) {
                    this.host.fireAsync(
                        () => adapter.sendReadReceipt(binding.externalChatId, messageId),
                        `ack:read:${bot.id}`,
                    );
                    this.host.fireAsync(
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
            if (this.host.isClosed()) {
                this.stopTypingHeartbeat(binding.sessionId);
                return;
            }
            if (bot.platform === "telegram") {
                const adapter = this.host.adapters.tryTelegramAdapter(bot);
                if (adapter?.sendChatAction) {
                    this.host.fireAsync(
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
                const adapter = this.host.adapters.getOrCreateMatrixAdapter(bot);
                if (adapter) {
                    this.host.fireAsync(
                        () => adapter.sendTyping(binding.externalChatId, true, 22_000),
                        `typing:hb:${bot.id}`,
                    );
                }
            }
        };
        const startedAt = this.host.nowFn();
        beat();
        const timer = setInterval(() => {
            if (this.host.nowFn() - startedAt > 180_000) {
                this.stopTypingHeartbeat(binding.sessionId);
                return;
            }
            beat();
        }, intervalMs);
        timer.unref?.();
        this.activeTyping.set(binding.sessionId, timer);
    }

    stopTypingHeartbeat(sessionId: string): void {
        const timer = this.activeTyping.get(sessionId);
        if (timer) {
            clearInterval(timer);
            this.activeTyping.delete(sessionId);
        }
        const ack = this.pendingAckReaction.get(sessionId);
        if (!ack) return;
        this.pendingAckReaction.delete(sessionId);
        const bot = this.host.getBot(ack.botId);
        const adapter =
            bot?.platform === "telegram" ? this.host.adapters.tryTelegramAdapter(bot) : undefined;
        if (adapter?.setMessageReaction) {
            this.host.fireAsync(
                () => adapter.setMessageReaction!(ack.chatId, ack.messageId, "👀", true),
                `ack:clear:${ack.botId}`,
            );
        }
    }

    createToolRegistration(): ToolDomainRegistration {
        const toSingleResult = (botId: string, res: OutboundSendResult) => {
            const ok = res.status === "delivered";
            this.host.recordDelivery(botId, {
                direction: "out",
                ok,
                ...(res.errorMessage ? { summary: res.errorMessage } : {}),
            });
            return {
                status: ok
                    ? ("delivered" as const)
                    : res.status === "uncertain"
                      ? ("uncertain" as const)
                      : ("failed" as const),
                messageIds: res.platformMessageId ? [res.platformMessageId] : [],
                chunkCount: ok ? 1 : 0,
                ...(res.errorMessage ? { error: res.errorMessage } : {}),
            };
        };

        const handlers = createBotToolHandlers({
            listBindings: (f) => this.host.listBindings(f),
            getBinding: (id) => this.host.getBinding(id),
            getBot: (id) => this.host.getBot(id),
            readTurnOrigin: (sid, tid) => this.host.readTurnOrigin(sid, tid),
            ...(this.host.resolveAttachment
                ? { resolveAttachment: this.host.resolveAttachment }
                : {}),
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
                        const adapter = await this.host.adapters.requireMatrixAdapter(bot);
                        return toSingleResult(
                            bot.id,
                            await adapter.sendMedia({
                                externalChatId: binding.externalChatId,
                                ...(targetTopicId ? { topicId: targetTopicId } : {}),
                                file,
                                ...(text ? { caption: text } : {}),
                                ...(replyToMessageId ? { replyToMessageId } : {}),
                                operationId: `media_${randomUUID().slice(0, 12)}`,
                            }),
                        );
                    }
                    if (bot.platform === "onebot") {
                        return toSingleResult(
                            bot.id,
                            await this.host.adapters.getOrCreateOneBotAdapter(bot).sendMedia({
                                chatType: binding.chatType ?? "unknown",
                                externalChatId: binding.externalChatId,
                                file,
                                ...(text ? { caption: text } : {}),
                                ...(replyToMessageId ? { replyToMessageId } : {}),
                            }),
                        );
                    }
                    const adapter = this.host.adapters.requireTelegramAdapter(bot);
                    if (!adapter.sendDocument)
                        throw new Error("Telegram adapter does not support media");
                    const sendOpts = compactObject({
                        topicId: targetTopicId || undefined,
                        replyToMessageId,
                        silent,
                    });
                    const mid = await adapter.sendDocument(binding.externalChatId, file, {
                        ...sendOpts,
                        ...(text ? { caption: text.slice(0, 1024) } : {}),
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
                    this.host.recordDelivery(bot.id, { direction: "out", ok: true });
                    return { status: "delivered", messageIds, chunkCount };
                } catch (err) {
                    const error = Errors.message(err);
                    this.host.recordDelivery(bot.id, {
                        direction: "out",
                        ok: false,
                        summary: error,
                    });
                    return {
                        status: messageIds.length > 0 ? "uncertain" : "failed",
                        messageIds,
                        chunkCount: messageIds.length,
                        error,
                    };
                }
            },
            sendForward: async ({ bot, binding, text, senderName }) =>
                bot.platform !== "onebot"
                    ? {
                          status: "failed",
                          messageIds: [],
                          chunkCount: 0,
                          error: `Platform "${bot.platform}" does not support forward nodes`,
                      }
                    : toSingleResult(
                          bot.id,
                          await this.host.adapters.getOrCreateOneBotAdapter(bot).sendForward({
                              chatType: binding.chatType ?? "unknown",
                              externalChatId: binding.externalChatId,
                              text,
                              ...(senderName ? { senderName } : {}),
                          }),
                      ),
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
                this.deliverToBinding(binding, text, this.host.getPersona(sessionId), {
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
                    await this.host.adapters.getOrCreateOneBotAdapter(bot).react({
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
                    await (
                        await this.host.adapters.requireMatrixAdapter(bot)
                    ).react({
                        externalChatId: binding.externalChatId,
                        topicId: binding.topicId ?? "",
                        messageId,
                        emoji,
                    });
                    return { ok: true };
                }
                const adapter = this.host.adapters.requireTelegramAdapter(bot);
                if (!adapter.setMessageReaction) return { ok: false, unsupportedPlatform: true };
                await adapter.setMessageReaction(binding.externalChatId, messageId, emoji, remove);
                return { ok: true };
            },
            markExplicitSent: (key, bindingId, topicId) =>
                this.markExplicitSent(key, bindingId, topicId),
        });

        return {
            domain: "channel",
            available: (scope) => this.host.isBotSession(scope.sessionId),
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

    private markExplicitSent(key: string, bindingId: string, topicId: string): void {
        let sent = this.host.explicitSentBySession.get(key);
        if (!sent) {
            sent = new Set<string>();
            this.host.explicitSentBySession.set(key, sent);
        }
        sent.add(`${bindingId}\0${topicId}`);
    }

    private recordOutboxOutcome(
        outboxId: string,
        res: PlatformSendOutcome,
        attempts: number,
        maxAttempts?: number,
    ): BotOutboxStatus {
        const exhausted =
            maxAttempts !== undefined && res.status === "retryable" && attempts >= maxAttempts;
        const finalStatus: BotOutboxStatus = exhausted ? "failed" : res.status;
        this.host.botPersistence?.markOutboxResult(outboxId, {
            status: finalStatus,
            ...(finalStatus === "retryable"
                ? {
                      nextAttemptAt: new Date(
                          this.host.nowFn() +
                              Math.min(120_000, 10_000 * 2 ** Math.min(attempts, 4)),
                      ).toISOString(),
                  }
                : {}),
            ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        });
        return finalStatus;
    }

    private fromSendResult(res: OutboundSendResult): PlatformSendOutcome {
        return {
            status: res.status,
            ...(res.platformMessageId ? { platformMessageId: res.platformMessageId } : {}),
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        };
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
        const bot = this.host.getBot(draft.botId);
        if (!bot?.enabled) return;
        draft.inFlight = true;
        let shouldReFlushFinal = false;
        try {
            const previewText = final ? text : `${text.slice(0, 3800)} ▌`;
            if (!draft.messageId) {
                const res = await this.deliverToBinding(
                    draft.binding,
                    previewText,
                    this.host.getPersona(draft.binding.sessionId),
                    { operationId: `stream_${turnId}` },
                );
                if (res.platformMessageId) {
                    draft.messageId = res.platformMessageId;
                    draft.lastSentText = text;
                }
            } else if (bot.platform === "telegram") {
                const ok = await this.host.adapters
                    .tryTelegramAdapter(bot)
                    ?.editMessageText?.(draft.binding.externalChatId, draft.messageId, previewText);
                if (ok) draft.lastSentText = text;
            } else if (bot.platform === "matrix") {
                const adapter = this.host.adapters.getOrCreateMatrixAdapter(bot);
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
                this.markExplicitSent(turnId, draft.binding.id, draft.binding.topicId ?? "");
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
}
