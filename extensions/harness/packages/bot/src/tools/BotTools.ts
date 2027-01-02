import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";

import {
    compactObject,
    type BotLongMessageMode,
    type BotRecord,
    type BotToolProfile,
    type CapabilityBoundary,
    type ChannelBinding,
    type ChannelChatType,
    type JsonValue,
} from "@portable-devshell/harness-contracts";

import { isGroupChatType } from "../policy/BotPermissionPolicy.js";

import { MATRIX_CAPABILITIES } from "../adapters/MatrixAdapter.js";
import { ONEBOT_CAPABILITIES } from "../adapters/OneBotAdapter.js";
import { TELEGRAM_CAPABILITIES } from "../adapters/TelegramAdapter.js";
import { WEBHOOK_CAPABILITIES } from "../adapters/WebhookAdapter.js";
import {
    resolveDeliveryMode,
    shouldSuppressDefaultReply,
    type ChatDeliveryMode,
} from "../egress/DeliveryPolicy.js";
import {
    buildCardCaption,
    renderMarkdownCardPng,
    shouldAutoRenderCard,
} from "../egress/MarkdownCardRenderer.js";

export const CHAT_CHANNELS_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {
        includeDisabled: { type: "boolean" },
    },
};

export const CHAT_SEND_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {
        text: { type: "string" },
        caption: { type: "string" },
        asImage: { type: "boolean" },
        asForward: { type: "boolean" },
        mediaRef: { type: "string" },
        mediaPath: { type: "string" },
        instance: { type: "string" },
        deliveryMode: { type: "string", enum: ["supplement", "final"] },
        bindingId: { type: "string" },
        replyToMessageId: { type: "string" },
        threadId: { type: "string" },
        silent: { type: "boolean" },
        buttons: {
            type: "array",
            items: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["text"],
                    properties: {
                        text: { type: "string" },
                        url: { type: "string" },
                        callbackData: { type: "string" },
                    },
                },
            },
        },
    },
};

export const CHAT_REACT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["emoji"],
    properties: {
        emoji: { type: "string" },
        messageId: { type: "string" },
        bindingId: { type: "string" },
        remove: { type: "boolean" },
    },
};

export interface BotToolScope {
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly workspacePath?: string;
    readonly memoryScopeId?: string;
    readonly boundary?: CapabilityBoundary;
}

export interface BotToolResult {
    readonly output: string;
    readonly structured?: JsonValue;
    readonly isError?: true;
}

export interface BotTurnOriginInfo {
    readonly turnId?: string;
    readonly bindingId?: string;
    readonly chatType?: ChannelChatType;
    readonly topicId?: string;
    readonly messageId?: string;
    readonly canCrossChannelSend?: boolean;
    readonly toolProfile?: BotToolProfile;
    readonly longMessageMode?: BotLongMessageMode;
}

export interface BotMediaFile {
    readonly data: Uint8Array;
    readonly fileName: string;
    readonly mimeType: string;
}

export interface BotToolsHost {
    readonly listBindings: (filter: {
        readonly sessionId: string;
        readonly enabled?: boolean;
    }) => readonly ChannelBinding[];
    readonly getBinding: (bindingId: string) => ChannelBinding | undefined;
    readonly getBot: (botId: string) => BotRecord | undefined;
    readonly readTurnOrigin: (sessionId: string, threadId?: string) => BotTurnOriginInfo;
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
    readonly sendMedia: (input: {
        readonly bot: BotRecord;
        readonly binding: ChannelBinding;
        readonly targetTopicId: string;
        readonly text: string;
        readonly file: BotMediaFile;
        readonly replyToMessageId?: string;
        readonly silent?: boolean;
    }) => Promise<{
        readonly status: "delivered" | "uncertain" | "failed";
        readonly messageIds: readonly string[];
        readonly chunkCount: number;
        readonly error?: string;
    }>;
    readonly sendForward?: (input: {
        readonly bot: BotRecord;
        readonly binding: ChannelBinding;
        readonly text: string;
        readonly senderName?: string;
    }) => Promise<{
        readonly status: "delivered" | "uncertain" | "failed";
        readonly messageIds: readonly string[];
        readonly chunkCount: number;
        readonly error?: string;
    }>;
    readonly sendText: (input: {
        readonly binding: ChannelBinding;
        readonly sessionId: string;
        readonly text: string;
        readonly operationId: string;
        readonly replyToMessageId?: string;
        readonly silent?: boolean;
        readonly mode: ChatDeliveryMode;
        readonly buttons?: readonly (readonly {
            readonly text: string;
            readonly url?: string;
            readonly callbackData?: string;
        }[])[];
    }) => Promise<{
        readonly ok: boolean;
        readonly status?: string;
        readonly platformMessageId?: string;
        readonly messageIds?: readonly string[];
        readonly error?: string;
    }>;
    readonly sendReaction: (input: {
        readonly bot: BotRecord;
        readonly binding: ChannelBinding;
        readonly messageId: string;
        readonly emoji: string;
        readonly remove: boolean;
    }) => Promise<{ readonly ok: boolean; readonly unsupportedPlatform?: boolean }>;
    readonly markExplicitSent: (key: string, bindingId: string, topicId: string) => void;
}

const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

const asObj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
const rawStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const optBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

const okJson = (data: unknown): BotToolResult => ({
    output: JSON.stringify(data),
    structured: data as JsonValue,
});

const errJson = (err: unknown): BotToolResult => ({
    output: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
    isError: true,
});

export function createBotToolHandlers(host: BotToolsHost): {
    readonly handleChatChannels: (input: JsonValue, scope: BotToolScope) => BotToolResult;
    readonly handleChatSend: (input: JsonValue, scope: BotToolScope) => Promise<BotToolResult>;
    readonly handleChatReact: (input: JsonValue, scope: BotToolScope) => Promise<BotToolResult>;
} {
    const resolveOutbound = (
        scope: BotToolScope,
        requestedBindingId: string | undefined,
    ):
        | {
              readonly ok: true;
              readonly origin: BotTurnOriginInfo;
              readonly binding: ChannelBinding;
              readonly bot: BotRecord;
          }
        | { readonly ok: false; readonly error: string } => {
        const sessionId = scope.sessionId!;
        const origin = host.readTurnOrigin(sessionId, scope.threadId);
        const targetBindingId = requestedBindingId ?? origin.bindingId;
        if (!targetBindingId) {
            return { ok: false, error: "No target bindingId provided and no origin channel found" };
        }
        const binding = host.getBinding(targetBindingId);
        if (!binding || binding.sessionId !== sessionId) {
            return {
                ok: false,
                error: `Channel binding "${targetBindingId}" not found in current session`,
            };
        }
        const isCrossBinding = Boolean(
            (origin.bindingId && binding.id !== origin.bindingId) ||
            (!origin.bindingId && requestedBindingId && scope.boundary),
        );
        if (isCrossBinding) {
            if (isGroupChatType(origin.chatType) && binding.chatType === "dm") {
                return {
                    ok: false,
                    error: "Permission denied: a group chat turn cannot send messages to a private DM binding",
                };
            }
            if (origin.canCrossChannelSend !== true) {
                return {
                    ok: false,
                    error: "Permission denied: cross-channel messaging is not enabled for this turn",
                };
            }
        }
        if (!binding.enabled || binding.outboundEnabled === false) {
            return {
                ok: false,
                error: `Channel binding "${targetBindingId}" is disabled for outbound delivery`,
            };
        }
        const bot = host.getBot(binding.botId);
        if (!bot?.enabled) {
            return { ok: false, error: `Bot "${binding.botId}" not found or disabled` };
        }
        return { ok: true, origin, binding, bot };
    };

    const handleChatChannels = (input: JsonValue, scope: BotToolScope): BotToolResult => {
        const args = asObj(input);
        const sessionId = scope.sessionId;
        if (!args || !sessionId) {
            return errJson(!args ? "chat_channels input must be an object" : "sessionId required");
        }
        const includeDisabled = optBool(args.includeDisabled) ?? false;
        const origin = host.readTurnOrigin(sessionId, scope.threadId);
        const allBindings = host.listBindings({
            sessionId,
            ...(includeDisabled ? {} : { enabled: true }),
        });
        const bindings =
            origin.bindingId && origin.canCrossChannelSend !== true
                ? allBindings.filter((b) => b.id === origin.bindingId)
                : allBindings;
        const channels = bindings.map((b) => {
            const bot = host.getBot(b.botId);
            const caps =
                bot?.platform === "telegram"
                    ? TELEGRAM_CAPABILITIES
                    : bot?.platform === "matrix"
                      ? MATRIX_CAPABILITIES
                      : bot?.platform === "onebot"
                        ? ONEBOT_CAPABILITIES
                        : WEBHOOK_CAPABILITIES;
            return compactObject({
                bindingId: b.id,
                platform: bot?.platform ?? "webhook",
                botName: bot?.name ?? b.botId,
                chatType: b.chatType ?? "unknown",
                chatId: b.externalChatId,
                topicId: b.topicId || undefined,
                replyMode: b.replyMode ?? "fallback",
                enabled: b.enabled,
                outboundEnabled: b.outboundEnabled !== false,
                capabilities: {
                    media: caps.supportsAttachments,
                    buttons: caps.supportsButtons,
                    reactions: caps.supportsReactions,
                    editStreaming: caps.supportsStreamingEdit,
                    threads: caps.supportsTopics,
                    maxTextChars: caps.maxMessageLength,
                },
            });
        });
        const originBot = origin.bindingId
            ? host.getBot(host.getBinding(origin.bindingId)?.botId ?? "")
            : undefined;
        const rawPolicy = asObj(originBot?.config.queuePolicy);
        const queueMode = optStr(rawPolicy?.defaultMode) ?? "followup";
        return okJson({
            originBindingId: origin.bindingId ?? null,
            queueMode,
            channels,
        });
    };

    const handleChatSend = async (
        input: JsonValue,
        scope: BotToolScope,
    ): Promise<BotToolResult> => {
        const args = asObj(input);
        const sessionId = scope.sessionId;
        if (!args || !sessionId) {
            return errJson(!args ? "chat_send input must be an object" : "sessionId required");
        }
        const text = rawStr(args.text)?.trim() ?? "";
        const mediaRef = optStr(args.mediaRef);
        const mediaPath = optStr(args.mediaPath);
        if (!text && !mediaRef && !mediaPath) {
            return errJson("chat_send requires at least one of text, mediaRef, or mediaPath");
        }
        try {
            const resolved = resolveOutbound(scope, optStr(args.bindingId));
            if (!resolved.ok) return errJson(resolved.error);
            const { origin, binding, bot } = resolved;

            if (
                (mediaRef || mediaPath) &&
                bot.platform !== "telegram" &&
                bot.platform !== "matrix" &&
                bot.platform !== "onebot"
            ) {
                return errJson(
                    `Platform "${bot.platform}" does not support file attachments in chat_send`,
                );
            }

            let file: BotMediaFile | undefined;
            if (mediaRef) {
                if (origin.toolProfile === "none") {
                    return errJson(
                        "Permission denied: sending stored attachments via mediaRef is disabled in chat-only mode",
                    );
                }
                if (!host.resolveAttachment) {
                    return errJson("Attachment store is not configured for mediaRef resolution");
                }
                const att = await host.resolveAttachment(mediaRef, {
                    sessionId,
                    ...(scope.threadId ? { threadId: scope.threadId } : {}),
                    ...(scope.memoryScopeId ? { memoryScopeId: scope.memoryScopeId } : {}),
                });
                if (!att) return errJson(`Attachment "${mediaRef}" not found`);
                const attSize = statSync(att.filePath).size;
                if (attSize > MAX_MEDIA_BYTES) {
                    return errJson(
                        `Attachment "${mediaRef}" exceeds 50 MiB limit (${attSize} bytes)`,
                    );
                }
                file = {
                    data: readFileSync(att.filePath),
                    fileName: att.name,
                    mimeType: att.mimeType,
                };
            } else if (mediaPath) {
                if (
                    origin.toolProfile === "none" ||
                    origin.toolProfile === "readonly" ||
                    scope.boundary?.readOnly ||
                    (scope.boundary !== undefined && origin.toolProfile === undefined)
                ) {
                    return errJson(
                        "Permission denied: sending local workspace files via mediaPath requires workspace or full toolProfile",
                    );
                }
                const instance = optStr(args.instance);
                if (instance && instance !== "local") {
                    return errJson(
                        `Unsupported mediaPath instance "${instance}" (only "local" is supported)`,
                    );
                }
                const wsRoot = scope.workspacePath;
                if (!wsRoot) return errJson("Workspace path is required to send mediaPath");
                let realRoot: string;
                let resolvedFile: string;
                try {
                    realRoot = realpathSync(resolve(wsRoot));
                    resolvedFile = realpathSync(resolve(realRoot, mediaPath));
                } catch {
                    return errJson(`mediaPath "${mediaPath}" does not exist or is inaccessible`);
                }
                if (resolvedFile === realRoot || !resolvedFile.startsWith(realRoot + sep)) {
                    return errJson("Refusing mediaPath outside current workspace");
                }
                const st = lstatSync(resolvedFile);
                if (!st.isFile()) return errJson("mediaPath must refer to a regular file");
                if (st.size > MAX_MEDIA_BYTES) {
                    return errJson(`mediaPath exceeds 50 MiB limit (${st.size} bytes)`);
                }
                file = {
                    data: readFileSync(resolvedFile),
                    fileName: basename(resolvedFile),
                    mimeType: "application/octet-stream",
                };
            }

            let renderedAsCard = false;
            let mediaText = optStr(args.caption) ?? text;
            const supportsMedia =
                bot.platform === "telegram" ||
                bot.platform === "matrix" ||
                bot.platform === "onebot";
            const longMode = origin.longMessageMode ?? binding.policy?.longMessageMode ?? "auto";
            const isLongContent = Boolean(text) && shouldAutoRenderCard(text);
            const wantsForward =
                bot.platform === "onebot" &&
                Boolean(host.sendForward) &&
                !file &&
                Boolean(text) &&
                (args.asForward === true ||
                    (args.asForward !== false &&
                        args.asImage !== true &&
                        longMode === "forward" &&
                        isLongContent));
            const shouldRenderCard =
                !file &&
                !wantsForward &&
                Boolean(text) &&
                supportsMedia &&
                (args.asImage === true ||
                    (args.asImage !== false &&
                        longMode !== "text" &&
                        (longMode === "card" ? text.length >= 240 : isLongContent)));
            if (shouldRenderCard) {
                const png = await renderMarkdownCardPng(text, bot.name);
                if (png) {
                    file = {
                        data: png,
                        fileName: "reply-card.png",
                        mimeType: "image/png",
                    };
                    mediaText = buildCardCaption(text, optStr(args.caption));
                    renderedAsCard = true;
                }
            }

            const deliveryMode = resolveDeliveryMode({
                hasMedia: Boolean(file) && !renderedAsCard,
                requested: optStr(args.deliveryMode) as ChatDeliveryMode | undefined,
            });
            const targetTopicId = optStr(args.threadId) ?? binding.topicId ?? "";
            const operationId = `op_${randomUUID().slice(0, 12)}`;
            // In group/room chats, default to quoting the originating user message so replies stay anchored.
            const replyToMessageId =
                optStr(args.replyToMessageId) ??
                (binding.id === origin.bindingId && binding.chatType !== "dm"
                    ? origin.messageId
                    : undefined);
            const silent = optBool(args.silent);

            let messageIds: string[] = [];
            let chunkCount = 0;
            let status: "delivered" | "uncertain" | "failed" = "delivered";
            let sendError: string | undefined;

            if (wantsForward && host.sendForward) {
                const fwdRes = await host.sendForward({
                    bot,
                    binding,
                    text,
                    senderName: bot.name,
                });
                messageIds = [...fwdRes.messageIds];
                chunkCount = fwdRes.chunkCount;
                status = fwdRes.status;
                sendError = fwdRes.error;
            } else if (file) {
                const mediaRes = await host.sendMedia({
                    bot,
                    binding,
                    targetTopicId,
                    text: mediaText,
                    file,
                    ...(replyToMessageId ? { replyToMessageId } : {}),
                    ...(silent !== undefined ? { silent } : {}),
                });
                status = mediaRes.status;
                messageIds = [...mediaRes.messageIds];
                chunkCount = mediaRes.chunkCount;
                sendError = mediaRes.error;
            } else {
                const effectiveBinding =
                    targetTopicId !== (binding.topicId ?? "")
                        ? { ...binding, topicId: targetTopicId }
                        : binding;
                const parsedButtons = Array.isArray(args.buttons)
                    ? (args.buttons as unknown[])
                          .filter(Array.isArray)
                          .map((row) =>
                              (row as unknown[])
                                  .map((btn) => asObj(btn))
                                  .filter((b): b is Record<string, unknown> =>
                                      Boolean(b && optStr(b.text)),
                                  )
                                  .map((b) => ({
                                      text: optStr(b.text)!,
                                      ...(optStr(b.url) ? { url: optStr(b.url)! } : {}),
                                      ...(optStr(b.callbackData)
                                          ? { callbackData: optStr(b.callbackData)! }
                                          : {}),
                                  })),
                          )
                          .filter((row) => row.length > 0)
                    : undefined;
                const res = await host.sendText({
                    binding: effectiveBinding,
                    sessionId,
                    text,
                    operationId,
                    ...(replyToMessageId ? { replyToMessageId } : {}),
                    ...(silent !== undefined ? { silent } : {}),
                    ...(parsedButtons?.length ? { buttons: parsedButtons } : {}),
                    mode: deliveryMode,
                });
                status =
                    res.status === "delivered"
                        ? "delivered"
                        : res.status === "uncertain"
                          ? "uncertain"
                          : "failed";
                if (res.messageIds?.length) messageIds.push(...res.messageIds);
                else if (res.platformMessageId) messageIds.push(res.platformMessageId);
                if (!res.ok) sendError = res.error ?? "Delivery failed";
                chunkCount = res.ok ? Math.max(1, messageIds.length) : 0;
            }

            const suppressedDefaultReply = shouldSuppressDefaultReply({
                deliveryMode,
                status,
                targetBindingId: binding.id,
                originBindingId: origin.bindingId,
                targetTopicId,
                originTopicId: origin.topicId ?? "",
            });
            if (suppressedDefaultReply) {
                host.markExplicitSent(origin.turnId ?? sessionId, binding.id, targetTopicId);
            }
            const payload = {
                operationId,
                status,
                deliveryMode,
                bindingId: binding.id,
                platform: bot.platform,
                messageIds,
                chunkCount,
                suppressedDefaultReply,
                ...(sendError ? { error: sendError } : {}),
            };
            return {
                output: JSON.stringify(payload),
                structured: payload,
                ...(status === "failed" ? { isError: true } : {}),
            };
        } catch (error) {
            return errJson(error);
        }
    };

    const handleChatReact = async (
        input: JsonValue,
        scope: BotToolScope,
    ): Promise<BotToolResult> => {
        const args = asObj(input);
        const sessionId = scope.sessionId;
        if (!args || !sessionId) {
            return errJson(!args ? "chat_react input must be an object" : "sessionId required");
        }
        const emoji = optStr(args.emoji);
        if (!emoji) return errJson("chat_react requires a non-empty emoji");
        try {
            const resolved = resolveOutbound(scope, optStr(args.bindingId));
            if (!resolved.ok) return errJson(resolved.error);
            const { origin, binding, bot } = resolved;
            if (
                bot.platform !== "telegram" &&
                bot.platform !== "matrix" &&
                bot.platform !== "onebot"
            ) {
                return okJson({
                    ok: false,
                    unsupportedPlatform: true,
                    platform: bot.platform,
                });
            }
            const messageId = optStr(args.messageId) ?? origin.messageId;
            if (!messageId) return errJson("chat_react requires messageId when origin has none");
            const res = await host.sendReaction({
                bot,
                binding,
                messageId,
                emoji,
                remove: optBool(args.remove) ?? false,
            });
            if (res.unsupportedPlatform) {
                return okJson({ ok: false, unsupportedPlatform: true, platform: bot.platform });
            }
            return okJson({ ok: res.ok, bindingId: binding.id, platform: bot.platform, messageId });
        } catch (error) {
            return errJson(error);
        }
    };

    return { handleChatChannels, handleChatSend, handleChatReact };
}
