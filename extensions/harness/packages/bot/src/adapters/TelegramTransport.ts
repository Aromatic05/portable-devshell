import {
    compactObject,
    type BotPlatform,
    type BotRecord,
    type ChannelChatType,
    type JsonObject,
} from "@portable-devshell/harness-contracts";

import { isInteractionCallbackData } from "../egress/InteractionBridge.js";
import { chunkMarkdownFenceSafe } from "../formatting/FenceSafeChunker.js";
import { formatForPlatform } from "../formatting/MarkdownFormatter.js";
import { normalizeChatType, normalizeTopicId } from "../policy/BotPermissionPolicy.js";
import { readResponseBytesCapped, type InboundAttachment } from "./ChannelAdapter.js";
import { acquireTelegramPollerLock } from "./TelegramAdapter.js";

const asObj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
const rawStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const TELEGRAM_POLL_TIMEOUT_SEC = 25;
const TELEGRAM_HTTP_TIMEOUT_MS = 35_000;
const TELEGRAM_RETRY_BASE_MS = 2_000;
const TELEGRAM_RETRY_MAX_MS = 60_000;
const TELEGRAM_MAX_TEXT = 4_096;

export type ChannelFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TelegramInboundMessage {
    readonly externalChatId: string;
    readonly chatType?: ChannelChatType;
    readonly topicId?: string;
    readonly text: string;
    readonly senderId?: string;
    readonly senderName?: string;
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
}

export interface TelegramInlineButton {
    readonly text: string;
    readonly callback_data?: string;
    readonly url?: string;
}

export interface TelegramBotAdapter {
    readonly sendMessage: (
        chatId: string,
        text: string,
        opts?: {
            readonly topicId?: string;
            readonly replyToMessageId?: string;
            readonly silent?: boolean;
            readonly inlineKeyboard?: readonly (readonly TelegramInlineButton[])[];
        },
    ) => Promise<readonly string[]>;
    readonly editMessageText?: (
        chatId: string,
        messageId: string,
        text: string,
        opts?: {
            readonly parseMode?: "HTML";
            readonly inlineKeyboard?: readonly (readonly TelegramInlineButton[])[];
        },
    ) => Promise<boolean>;
    readonly sendDocument?: (
        chatId: string,
        file: { readonly data: Uint8Array; readonly fileName: string; readonly mimeType: string },
        opts?: {
            readonly caption?: string;
            readonly topicId?: string;
            readonly replyToMessageId?: string;
            readonly silent?: boolean;
        },
    ) => Promise<string | undefined>;
    readonly downloadFile?: (
        fileId: string,
        maxBytes?: number,
    ) => Promise<{ readonly data: Uint8Array; readonly filePath?: string } | undefined>;
    readonly setMessageReaction?: (
        chatId: string,
        messageId: string,
        emoji: string,
        remove?: boolean,
    ) => Promise<void>;
    readonly setMyCommands?: (
        commands: readonly { readonly command: string; readonly description: string }[],
    ) => Promise<void>;
    readonly sendChatAction?: (chatId: string, action: "typing", topicId?: string) => Promise<void>;
    readonly answerCallbackQuery?: (callbackQueryId: string, text?: string) => Promise<void>;
    readonly getBotUsername?: () => Promise<string | undefined>;
    readonly startPolling?: (
        onMessage: (msg: TelegramInboundMessage) => Promise<void>,
    ) => void | Promise<void>;
    readonly stop: () => Promise<void>;
}

export type TelegramAdapterFactory = (bot: BotRecord, token: string) => TelegramBotAdapter;

export function readConfigStr(config: JsonObject, keys: readonly string[]): string | undefined {
    for (const k of keys) {
        const val = optStr(config[k]);
        if (val) return val;
    }
    return undefined;
}

export function resolveSecretRef(raw?: string): string | undefined {
    if (!raw) return undefined;
    if (raw.startsWith("$")) {
        const envName = raw.slice(1);
        if (/^[A-Z][A-Z0-9_]+$/u.test(envName)) {
            return process.env[envName]?.trim() || undefined;
        }
    }
    if (/^[A-Z][A-Z0-9_]+$/u.test(raw) && process.env[raw]?.trim()) {
        return process.env[raw]!.trim();
    }
    return raw;
}

export function resolveTelegramToken(config: JsonObject): string | undefined {
    return resolveSecretRef(readConfigStr(config, ["botTokenRef", "token", "botToken"]));
}

export function resolveWebhookSecret(
    config: JsonObject,
    includeSecretToken = false,
): string | undefined {
    return resolveSecretRef(
        readConfigStr(
            config,
            includeSecretToken
                ? ["secretRef", "secret", "webhookSecret", "secretToken"]
                : ["secretRef", "secret", "webhookSecret"],
        ),
    );
}

function parseTelegramTopicId(topicId?: string): number | undefined {
    if (!topicId || topicId === "1") return undefined;
    const threadId = Number(topicId);
    if (!Number.isInteger(threadId) || threadId <= 0) {
        throw new Error(
            `Invalid Telegram message_thread_id "${topicId}" (refusing fallback to General)`,
        );
    }
    return threadId;
}

function extractTelegramSender(from?: {
    readonly first_name?: unknown;
    readonly last_name?: unknown;
    readonly username?: unknown;
}): string | undefined {
    if (!from) return undefined;
    return (
        [from.first_name, from.last_name].map(optStr).filter(Boolean).join(" ") ||
        optStr(from.username)
    );
}

function extractTelegramAttachments(msg: Record<string, unknown>): InboundAttachment[] {
    const out: InboundAttachment[] = [];
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const largest = asObj(msg.photo[msg.photo.length - 1]);
        if (typeof largest?.file_id === "string") {
            out.push({
                kind: "image",
                fileId: largest.file_id,
                mimeType: "image/jpeg",
                ...(typeof largest.file_size === "number" ? { sizeBytes: largest.file_size } : {}),
            });
        }
    }
    const doc = asObj(msg.document);
    if (typeof doc?.file_id === "string") {
        out.push({
            kind: "file",
            fileId: doc.file_id,
            ...(typeof doc.file_name === "string" ? { fileName: doc.file_name } : {}),
            ...(typeof doc.mime_type === "string" ? { mimeType: doc.mime_type } : {}),
            ...(typeof doc.file_size === "number" ? { sizeBytes: doc.file_size } : {}),
        });
    }
    const voice = asObj(msg.voice) ?? asObj(msg.audio);
    if (typeof voice?.file_id === "string") {
        out.push({
            kind: "audio",
            fileId: voice.file_id,
            ...(typeof voice.mime_type === "string" ? { mimeType: voice.mime_type } : {}),
            ...(typeof voice.file_size === "number" ? { sizeBytes: voice.file_size } : {}),
        });
    }
    const video = asObj(msg.video);
    if (typeof video?.file_id === "string") {
        out.push({
            kind: "video",
            fileId: video.file_id,
            ...(typeof video.mime_type === "string" ? { mimeType: video.mime_type } : {}),
            ...(typeof video.file_size === "number" ? { sizeBytes: video.file_size } : {}),
        });
    }
    return out;
}

function isTelegramBotMentioned(msg: Record<string, unknown>, botUsername?: string): boolean {
    if (!botUsername) return false;
    const clean = botUsername.replace(/^@/u, "").toLowerCase();
    const text = String(msg.text ?? msg.caption ?? "");
    const entities = (msg.entities ?? msg.caption_entities) as
        readonly Record<string, unknown>[] | undefined;
    if (Array.isArray(entities)) {
        for (const ent of entities) {
            if (ent.type === "mention" || ent.type === "bot_command") {
                const off = Number(ent.offset);
                const len = Number(ent.length);
                if (Number.isInteger(off) && Number.isInteger(len) && len > 0) {
                    const slice = text.slice(off, off + len).toLowerCase();
                    if (slice === `@${clean}` || slice.endsWith(`@${clean}`)) return true;
                }
            }
        }
    }
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    if (new RegExp(`(?:^|[^\\w])@${escaped}(?=$|[^\\w])`, "iu").test(text)) return true;
    const reply = asObj(msg.reply_to_message);
    const replyFrom = asObj(reply?.from);
    return (
        replyFrom?.is_bot === true &&
        typeof replyFrom.username === "string" &&
        replyFrom.username.replace(/^@/u, "").toLowerCase() === clean
    );
}

export function extractInboundFromPayload(
    platform: BotPlatform,
    body: unknown,
    botUsername?: string,
): {
    readonly externalChatId?: string;
    readonly chatType?: ChannelChatType;
    readonly topicId?: string;
    readonly text?: string;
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
    readonly migrateToChatId?: string;
} {
    const obj = asObj(body);
    if (!obj) return {};
    if (platform === "telegram") {
        const updateId = typeof obj.update_id === "number" ? obj.update_id : undefined;
        const cb = asObj(obj.callback_query);
        if (cb) {
            const cbMsg = asObj(cb.message);
            const chat = asObj(cbMsg?.chat);
            const from = asObj(cb.from);
            const topicId = normalizeTopicId(cbMsg?.message_thread_id);
            const cbData = rawStr(cb.data);
            return compactObject({
                externalChatId: chat?.id != null ? String(chat.id) : undefined,
                chatType: normalizeChatType(chat?.type),
                topicId: topicId || undefined,
                text: cbData,
                senderId: from?.id != null ? String(from.id) : undefined,
                senderName: extractTelegramSender(from),
                messageId: cbMsg?.message_id != null ? String(cbMsg.message_id) : undefined,
                platformEventId:
                    updateId !== undefined ? `tg_upd_${updateId}` : `tg_cb_${String(cb.id ?? "")}`,
                updateId,
                isBotSelf: from?.is_bot === true ? true : undefined,
                callbackQueryId: optStr(cb.id),
                callbackData: cbData,
            });
        }
        // Ignore edited_message so typo edits do not launch duplicate LLM turns.
        const msg = asObj(obj.message);
        if (msg) {
            const chat = asObj(msg.chat);
            const from = asObj(msg.from);
            const topicId = normalizeTopicId(msg.message_thread_id);
            const replyMsg = asObj(msg.reply_to_message);
            const rawText = rawStr(msg.text) ?? rawStr(msg.caption);
            const replyQuote = rawStr(replyMsg?.text) ?? rawStr(replyMsg?.caption);
            const replySender = extractTelegramSender(asObj(replyMsg?.from));
            const text =
                rawText && replyQuote && !rawText.trim().startsWith("/")
                    ? `> [${replySender ?? "quoted"}: ${replyQuote.replace(/\s+/gu, " ").trim().slice(0, 200)}]\n${rawText}`
                    : rawText;
            const migrateTo =
                msg.migrate_to_chat_id !== undefined ? String(msg.migrate_to_chat_id) : undefined;
            const attachments = extractTelegramAttachments(msg);
            return compactObject({
                externalChatId: chat?.id != null ? String(chat.id) : undefined,
                chatType: normalizeChatType(chat?.type),
                topicId: topicId || undefined,
                text,
                senderId: from?.id != null ? String(from.id) : undefined,
                senderName: extractTelegramSender(from),
                messageId: msg.message_id != null ? String(msg.message_id) : undefined,
                replyToMessageId:
                    replyMsg?.message_id != null ? String(replyMsg.message_id) : undefined,
                platformEventId:
                    updateId !== undefined
                        ? `tg_upd_${updateId}`
                        : msg.message_id != null
                          ? `tg_msg_${String(chat?.id ?? "")}_${String(msg.message_id)}`
                          : undefined,
                updateId,
                mediaGroupId: optStr(msg.media_group_id),
                isMention: isTelegramBotMentioned(msg, botUsername) ? true : undefined,
                isBotSelf: from?.is_bot === true ? true : undefined,
                attachments: attachments.length > 0 ? attachments : undefined,
                migrateToChatId: migrateTo,
            });
        }
    }
    const rawChat = obj.externalChatId ?? obj.chatId ?? obj.channelId ?? obj.senderId;
    const rawSenderId = obj.senderId ?? obj.userId;
    const topicId = normalizeTopicId(obj.topicId ?? obj.threadId);
    return compactObject({
        externalChatId:
            typeof rawChat === "string" || typeof rawChat === "number"
                ? String(rawChat).trim() || undefined
                : undefined,
        chatType: obj.chatType !== undefined ? normalizeChatType(obj.chatType) : undefined,
        topicId: topicId || undefined,
        text: rawStr(obj.text ?? obj.message ?? obj.content),
        senderId:
            typeof rawSenderId === "string" || typeof rawSenderId === "number"
                ? String(rawSenderId).trim() || undefined
                : undefined,
        senderName: optStr(obj.senderName ?? obj.sender ?? obj.user ?? obj.from),
        sessionId: optStr(obj.sessionId),
        messageId: optStr(obj.messageId),
        platformEventId: optStr(obj.eventId) ?? optStr(obj.id) ?? optStr(obj.messageId),
        isMention: obj.isMention === true ? true : undefined,
        isBotSelf: obj.isBotSelf === true ? true : undefined,
    });
}

export function createDefaultTelegramAdapter(
    botRecord: BotRecord,
    token: string,
    fetchImpl: ChannelFetchLike,
    onError: (error: unknown, context: string) => void,
    onConnected: () => void,
    initialOffset = 0,
    onChatMigrated?: (oldChatId: string, newChatId: string) => void,
): TelegramBotAdapter {
    const rawBase =
        readConfigStr(botRecord.config, ["apiBaseUrl", "apiRoot"]) || "https://api.telegram.org";
    const apiBase = `${rawBase.replace(/\/+$/u, "")}/bot${encodeURIComponent(token)}`;
    let botUsername = readConfigStr(botRecord.config, ["botUsername", "username"]);
    let stopped = false;
    let running = false;
    let pollAbort: AbortController | undefined;
    let pollLoop: Promise<void> | undefined;

    const tgCall = async <T>(
        method: string,
        body?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<T> => {
        const timeoutSig = AbortSignal.timeout(TELEGRAM_HTTP_TIMEOUT_MS);
        const res = await fetchImpl(`${apiBase}/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body ?? {}),
            redirect: "manual",
            signal: signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig,
        });
        const json = (await res.json().catch(() => undefined)) as
            | { readonly ok?: boolean; readonly result?: T; readonly description?: string }
            | undefined;
        if (!res.ok || !json?.ok) {
            throw new Error(
                json?.description || `Telegram ${method} failed with HTTP ${res.status}`,
            );
        }
        return json.result as T;
    };

    const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
        new Promise((resolve) => {
            if (signal.aborted) return resolve();
            const timer = setTimeout(() => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            signal.addEventListener("abort", onAbort, { once: true });
        });

    return {
        sendMessage: async (chatId, text, opts) => {
            const threadId = parseTelegramTopicId(opts?.topicId);
            const replyTo = opts?.replyToMessageId ? Number(opts.replyToMessageId) : undefined;
            const chunks = chunkMarkdownFenceSafe(text, TELEGRAM_MAX_TEXT);
            const messageIds: string[] = [];
            for (let i = 0; i < chunks.length; i++) {
                const chunk = chunks[i]!;
                const isLast = i === chunks.length - 1;
                const basePayload = {
                    chat_id: chatId,
                    ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
                    ...(i === 0 && replyTo !== undefined && Number.isInteger(replyTo) && replyTo > 0
                        ? { reply_parameters: { message_id: replyTo } }
                        : {}),
                    ...(opts?.silent ? { disable_notification: true } : {}),
                    ...(isLast && opts?.inlineKeyboard
                        ? { reply_markup: { inline_keyboard: opts.inlineKeyboard } }
                        : {}),
                };
                let sent: Record<string, unknown> | undefined;
                try {
                    sent = await tgCall<Record<string, unknown>>("sendMessage", {
                        ...basePayload,
                        text: formatForPlatform(chunk, "telegram_html"),
                        parse_mode: "HTML",
                    });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (!/can't parse entities|unsupported start tag|can't find end/iu.test(msg)) {
                        throw err;
                    }
                    sent = await tgCall<Record<string, unknown>>("sendMessage", {
                        ...basePayload,
                        text: formatForPlatform(chunk, "plain"),
                    });
                }
                if (sent?.message_id != null) messageIds.push(String(sent.message_id));
            }
            return messageIds;
        },
        editMessageText: async (chatId, messageId, text, opts) => {
            const mid = Number(messageId);
            if (!Number.isInteger(mid) || mid <= 0) return false;
            const keyboard =
                opts?.inlineKeyboard !== undefined
                    ? { reply_markup: { inline_keyboard: opts.inlineKeyboard } }
                    : {};
            const formatted = opts?.parseMode ? text : formatForPlatform(text, "telegram_html");
            const parseMode = opts?.parseMode ?? "HTML";
            try {
                await tgCall("editMessageText", {
                    chat_id: chatId,
                    message_id: mid,
                    text: formatted,
                    parse_mode: parseMode,
                    ...keyboard,
                });
                return true;
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (/message is not modified/iu.test(msg)) return true;
                if (/can't parse entities|unsupported start tag|can't find end/iu.test(msg)) {
                    try {
                        await tgCall("editMessageText", {
                            chat_id: chatId,
                            message_id: mid,
                            text: formatForPlatform(text, "plain"),
                            ...keyboard,
                        });
                        return true;
                    } catch (fallbackErr) {
                        const fMsg =
                            fallbackErr instanceof Error
                                ? fallbackErr.message
                                : String(fallbackErr);
                        return /message is not modified/iu.test(fMsg);
                    }
                }
                return false;
            }
        },
        sendDocument: async (chatId, file, opts) => {
            const threadId = parseTelegramTopicId(opts?.topicId);
            const upload = async (isPhoto: boolean) => {
                const form = new FormData();
                form.set("chat_id", chatId);
                if (threadId !== undefined) form.set("message_thread_id", String(threadId));
                if (opts?.caption) form.set("caption", opts.caption.slice(0, 1024));
                if (opts?.silent) form.set("disable_notification", "true");
                if (opts?.replyToMessageId && /^\d+$/u.test(opts.replyToMessageId)) {
                    form.set(
                        "reply_parameters",
                        JSON.stringify({ message_id: Number(opts.replyToMessageId) }),
                    );
                }
                form.set(
                    isPhoto ? "photo" : "document",
                    new Blob([Buffer.from(file.data)], {
                        type: file.mimeType || "application/octet-stream",
                    }),
                    file.fileName,
                );
                const endpoint = isPhoto ? "sendPhoto" : "sendDocument";
                const res = await fetchImpl(`${apiBase}/${endpoint}`, {
                    method: "POST",
                    body: form,
                    signal: AbortSignal.timeout(30_000),
                });
                const raw = await res.text();
                let parsed:
                    | { ok?: boolean; result?: { message_id?: number }; description?: string }
                    | undefined;
                try {
                    parsed = JSON.parse(raw) as typeof parsed;
                } catch {
                    parsed = undefined;
                }
                return { ok: res.ok && Boolean(parsed?.ok), status: res.status, parsed };
            };
            const tryPhoto =
                file.mimeType.startsWith("image/") && file.data.byteLength <= 10 * 1024 * 1024;
            let result = await upload(tryPhoto);
            // Telegram sendPhoto rejects extreme aspect-ratio tall images; fall back to sendDocument cleanly.
            if (!result.ok && tryPhoto) {
                result = await upload(false);
            }
            if (!result.ok) {
                throw new Error(
                    `Telegram sendDocument failed: ${result.parsed?.description ?? `HTTP ${result.status}`}`,
                );
            }
            return result.parsed?.result?.message_id != null
                ? String(result.parsed.result.message_id)
                : undefined;
        },
        downloadFile: async (fileId, maxBytes = 15 * 1024 * 1024) => {
            const info = await tgCall<{ readonly file_path?: string; readonly file_size?: number }>(
                "getFile",
                { file_id: fileId },
            );
            if (!info?.file_path || (info.file_size && info.file_size > maxBytes)) return undefined;
            const fileUrl = `${rawBase.replace(/\/+$/u, "")}/file/bot${encodeURIComponent(token)}/${info.file_path.replace(/^\/+/u, "")}`;
            const res = await fetchImpl(fileUrl, {
                method: "GET",
                redirect: "manual",
                signal: AbortSignal.timeout(30_000),
            });
            if (!res.ok) return undefined;
            const buf = await readResponseBytesCapped(res, maxBytes);
            if (!buf) return undefined;
            return { data: buf, filePath: info.file_path };
        },
        setMessageReaction: async (chatId, messageId, emoji, remove) => {
            const mid = Number(messageId);
            if (!Number.isInteger(mid) || mid <= 0) {
                throw new Error(`Invalid Telegram messageId "${messageId}"`);
            }
            await tgCall("setMessageReaction", {
                chat_id: chatId,
                message_id: mid,
                reaction: remove ? [] : [{ type: "emoji", emoji }],
            });
        },
        setMyCommands: async (commands) => {
            await tgCall("setMyCommands", { commands });
        },
        getBotUsername: async () => {
            if (botUsername) return botUsername;
            try {
                const me = await tgCall<{ readonly username?: string }>("getMe");
                if (typeof me?.username === "string" && me.username.trim()) {
                    botUsername = me.username.trim();
                }
            } catch {
                // ignore
            }
            return botUsername;
        },
        sendChatAction: async (chatId, action, topicId) => {
            const threadId = topicId && topicId !== "1" ? Number(topicId) : undefined;
            if (topicId && topicId !== "1" && (!Number.isInteger(threadId) || threadId! <= 1)) {
                return;
            }
            await tgCall("sendChatAction", {
                chat_id: chatId,
                action,
                ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
            });
        },
        answerCallbackQuery: async (callbackQueryId, text) => {
            await tgCall("answerCallbackQuery", {
                callback_query_id: callbackQueryId,
                ...(text ? { text: text.slice(0, 200) } : {}),
            });
        },
        startPolling: (onMessage) => {
            if (stopped || running) return;
            running = true;
            pollAbort = new AbortController();
            const signal = pollAbort.signal;
            pollLoop = (async () => {
                const releasePoller = await acquireTelegramPollerLock(token);
                try {
                    let offset = Math.max(0, initialOffset);
                    let retryMs = TELEGRAM_RETRY_BASE_MS;
                    if (!botUsername) {
                        try {
                            const me = await tgCall<{ readonly username?: string }>(
                                "getMe",
                                undefined,
                                signal,
                            );
                            if (typeof me?.username === "string" && me.username.trim()) {
                                botUsername = me.username.trim();
                            }
                        } catch {
                            // non-fatal: mention detection will remain inactive until configured
                        }
                    }
                    if (botRecord.config.dropPendingUpdates) {
                        try {
                            await tgCall("deleteWebhook", { drop_pending_updates: true }, signal);
                        } catch (error) {
                            if (!stopped) onError(error, `telegram:init:${botRecord.id}`);
                        }
                    }
                    while (!stopped && !signal.aborted) {
                        try {
                            const updates = await tgCall<readonly Record<string, unknown>[]>(
                                "getUpdates",
                                {
                                    offset,
                                    timeout: TELEGRAM_POLL_TIMEOUT_SEC,
                                    allowed_updates: ["message", "callback_query"],
                                },
                                signal,
                            );
                            retryMs = TELEGRAM_RETRY_BASE_MS;
                            onConnected();
                            for (const upd of updates ?? []) {
                                const uid =
                                    typeof upd.update_id === "number" ? upd.update_id : undefined;
                                const extracted = extractInboundFromPayload(
                                    "telegram",
                                    upd,
                                    botUsername,
                                );
                                if (extracted.migrateToChatId && extracted.externalChatId) {
                                    onChatMigrated?.(
                                        extracted.externalChatId,
                                        extracted.migrateToChatId,
                                    );
                                    if (uid !== undefined && uid >= offset) offset = uid + 1;
                                    continue;
                                }
                                if (
                                    extracted.callbackQueryId &&
                                    !isInteractionCallbackData(extracted.callbackData)
                                ) {
                                    void tgCall("answerCallbackQuery", {
                                        callback_query_id: extracted.callbackQueryId,
                                    }).catch(() => undefined);
                                }
                                if (
                                    !extracted.externalChatId ||
                                    (!extracted.text && !extracted.attachments?.length)
                                ) {
                                    if (uid !== undefined && uid >= offset) offset = uid + 1;
                                    continue;
                                }
                                await onMessage(
                                    compactObject({
                                        externalChatId: extracted.externalChatId,
                                        chatType: extracted.chatType,
                                        topicId: extracted.topicId,
                                        text: extracted.text ?? "",
                                        senderId: extracted.senderId,
                                        senderName: extracted.senderName,
                                        messageId: extracted.messageId,
                                        replyToMessageId: extracted.replyToMessageId,
                                        platformEventId: extracted.platformEventId,
                                        updateId: uid,
                                        mediaGroupId: extracted.mediaGroupId,
                                        isMention: extracted.isMention,
                                        isBotSelf: extracted.isBotSelf,
                                        attachments: extracted.attachments,
                                        callbackQueryId: extracted.callbackQueryId,
                                        callbackData: extracted.callbackData,
                                    }) as TelegramInboundMessage,
                                );
                                if (uid !== undefined && uid >= offset) offset = uid + 1;
                            }
                        } catch (error) {
                            if (stopped || signal.aborted) break;
                            onError(error, `telegram:poll:${botRecord.id}`);
                            await sleepAbortable(retryMs, signal);
                            retryMs = Math.min(TELEGRAM_RETRY_MAX_MS, retryMs * 2);
                        }
                    }
                } finally {
                    releasePoller();
                }
                running = false;
            })();
            return pollLoop;
        },
        stop: async () => {
            stopped = true;
            pollAbort?.abort();
            await pollLoop?.catch(() => undefined);
            running = false;
        },
    };
}
