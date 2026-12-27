import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, formatErrorMessage } from "@portable-devshell/harness-driver-core";
import type { ApiClientOptions, Bot, InlineKeyboard } from "grammy";

import * as W from "./WebhookAdapter.js";

const DEFAULT_TG_API_BASE = "https://api.telegram.org";
const DEFAULT_TG_POLL_SECONDS = 25;
const TG_MAX_CHARS = 4_000;
const TG_MAX_429_RETRIES = 2;
const TG_MAX_RETRY_AFTER_MS = 60_000;
const TG_STOP_GRACE_MS = 500;
const RAW_TG_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/u;

type GrammyModule = typeof import("grammy");
type GrammyAbortSignal = Parameters<Bot["api"]["getMe"]>[0];
let grammyPromise: Promise<GrammyModule> | undefined;
const loadGrammy = (): Promise<GrammyModule> => (grammyPromise ??= import("grammy"));
const timeoutSignal = (ms: number): GrammyAbortSignal =>
    AbortSignal.timeout(ms) as unknown as GrammyAbortSignal;

export interface TelegramChat {
    readonly id: number | string;
    readonly type?: string;
}
export interface TelegramUser {
    readonly id: number | string;
    readonly username?: string;
    readonly first_name?: string;
}
export interface TelegramMessage {
    readonly message_id?: number;
    readonly chat?: TelegramChat;
    readonly from?: TelegramUser;
    readonly text?: string;
}
export interface TelegramCallbackQuery {
    readonly id: string;
    readonly from?: TelegramUser;
    readonly message?: TelegramMessage;
    readonly data?: string;
}
export interface TelegramUpdate {
    readonly update_id?: number;
    readonly message?: TelegramMessage;
    readonly callback_query?: TelegramCallbackQuery;
}
export interface TelegramChannelAdapterOptions extends W.BaseAdapterOptions {
    readonly botTokenRef?: string;
    readonly apiBaseUrl?: string;
    readonly allowedChatIds?: readonly string[];
    readonly fetchImpl?: typeof fetch;
    readonly disablePolling?: boolean;
    readonly pollTimeoutSeconds?: number;
}

const resolveTelegramToken = (
    tokenRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined => {
    const ref = tokenRef?.trim();
    return ref ? env[ref]?.trim() || (RAW_TG_TOKEN_RE.test(ref) ? ref : undefined) : undefined;
};

const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> =>
    ms <= 0 || signal?.aborted
        ? Promise.resolve()
        : new Promise<void>((res) => {
              const onAbort = () => {
                  clearTimeout(t);
                  res();
              };
              const t = setTimeout(() => {
                  signal?.removeEventListener("abort", onAbort);
                  res();
              }, ms);
              t.unref?.();
              signal?.addEventListener("abort", onAbort, { once: true });
          });

export function splitTelegramMessage(text: string, maxChars = TG_MAX_CHARS): string[] {
    if (text.length <= maxChars) return [text];
    const chunks: string[] = [];
    const minSplit = Math.floor(maxChars * 0.5);
    let remaining = text;
    while (remaining.length > maxChars) {
        const window = remaining.slice(0, maxChars);
        let splitAt = window.lastIndexOf("\n\n");
        if (splitAt < minSplit) splitAt = window.lastIndexOf("\n");
        if (splitAt < minSplit) splitAt = window.lastIndexOf(" ");
        if (splitAt < minSplit) {
            splitAt = maxChars;
            const code = remaining.charCodeAt(splitAt - 1);
            if (code >= 0xd800 && code <= 0xdbff) splitAt -= 1;
        }
        const piece = remaining.slice(0, splitAt).trimEnd();
        if (piece) chunks.push(piece);
        remaining = remaining.slice(splitAt).replace(/^\n+/u, "");
        if (remaining.startsWith(" ")) remaining = remaining.slice(1);
    }
    if (remaining) chunks.push(remaining);
    return chunks.length ? chunks : [text.slice(0, maxChars)];
}

const escapeHtml = (value: string): string =>
    value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

export function markdownToTelegramHtml(input: string): string {
    const tokens: string[] = [];
    const stash = (html: string): string => {
        const idx = tokens.push(html) - 1;
        return `\uE000TG${idx}\uE001`;
    };
    let text = input.replace(
        /```([A-Za-z0-9_+-]*)\r?\n([\s\S]*?)```/gu,
        (_m, lang: string, code: string) => {
            const escaped = escapeHtml(code.replace(/\r?\n$/u, ""));
            const cls = lang ? ` class="language-${lang}"` : "";
            return stash(`<pre><code${cls}>${escaped}</code></pre>`);
        },
    );
    text = text.replace(/`([^`\n]+)`/gu, (_m, code: string) =>
        stash(`<code>${escapeHtml(code)}</code>`),
    );
    text = escapeHtml(text);
    text = text.replace(
        /\[([^\]\n]+)\]\(((?:https?|tg):\/\/[^\s)]+|mailto:[^\s)]+)\)/gu,
        (_m, label: string, href: string) =>
            stash(`<a href="${href.replace(/"/gu, "&quot;")}">${label}</a>`),
    );
    text = text.replace(/\*\*([^*\n]+?)\*\*/gu, "<b>$1</b>");
    text = text.replace(/~~([^~\n]+?)~~/gu, "<s>$1</s>");
    text = text.replace(
        /(?<![\p{L}\p{N}_*])\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*(?![\p{L}\p{N}_*])/gu,
        "<i>$1</i>",
    );
    text = text.replace(
        /(?<![\p{L}\p{N}_])_([^_\s\n](?:[^_\n]*?[^_\s\n])?)_(?![\p{L}\p{N}_])/gu,
        "<i>$1</i>",
    );
    return text.replace(/\uE000TG(\d+)\uE001/gu, (_m, idx: string) => tokens[Number(idx)] ?? "");
}

export class TelegramChannelAdapter implements W.ChannelAdapter {
    readonly id: string;
    readonly kind: C.ChannelKind = "telegram";
    readonly name: string;
    readonly #token?: string;
    readonly #apiBase: string;
    readonly #allowedList: readonly string[];
    readonly #allowedSet: ReadonlySet<string>;
    readonly #defaults: W.AdapterDefaults;
    readonly #subs: ReadonlySet<C.BotEventSubscription>;
    readonly #fetch: typeof fetch;
    readonly #disablePolling: boolean;
    readonly #pollTimeoutSeconds: number;
    readonly #chatToThread = new Map<string, string>();
    readonly #threadToChat = new Map<string, string>();
    readonly #metrics = new W.MetricsTracker();
    #host?: W.ChannelAdapterHost;
    #connected = false;
    #runtimeStatus: C.BotRuntimeStatus = "stopped";
    #detail?: string;
    #bot?: Bot;
    #stopCtrl?: AbortController;
    #pollPromise?: Promise<void>;

    constructor(opts: TelegramChannelAdapterOptions) {
        this.id = opts.id;
        this.name = opts.name;
        this.#token = resolveTelegramToken(
            opts.botTokenRef ?? opts.secretRef,
            opts.env ?? process.env,
        );
        this.#apiBase = opts.apiBaseUrl?.trim().replace(/\/+$/u, "") || DEFAULT_TG_API_BASE;
        this.#allowedList = (opts.allowedChatIds ?? []).map((x) => x.trim()).filter(Boolean);
        this.#allowedSet = new Set(this.#allowedList);
        this.#defaults = W.pickDefaults(opts);
        this.#subs = new Set(opts.eventSubscriptions ?? W.DEFAULT_SUBSCRIPTIONS);
        this.#fetch = opts.fetchImpl ?? opts.fetch ?? globalThis.fetch;
        this.#disablePolling = opts.disablePolling === true;
        this.#pollTimeoutSeconds = opts.pollTimeoutSeconds ?? DEFAULT_TG_POLL_SECONDS;
        if (!this.#token) {
            this.#runtimeStatus = "unconfigured";
            this.#detail = "Telegram bot token is not configured.";
        }
    }

    getMappedThreadId = (chatId: string): string | undefined => this.#chatToThread.get(chatId);
    getRuntimeStatus = (): C.BotRuntimeStatus => this.#runtimeStatus;
    getMetrics = (): W.ChannelAdapterMetrics => this.#metrics.snapshot();
    getStatus = (): C.ChannelAdapterStatus => ({
        id: this.id,
        kind: this.kind,
        name: this.name,
        connected: this.#connected,
        ...compactObj({ detail: this.#detail }),
    });

    async #ensureBot(): Promise<Bot> {
        if (this.#bot) return this.#bot;
        if (!this.#token) throw new Error("Telegram bot token is not configured.");
        const { Bot: GrammyBot } = await loadGrammy();
        const wrappedFetch = async (input: string | URL, init?: RequestInit) => {
            const res = await this.#fetch(input, init);
            if (!res.ok) {
                const raw = await res.text().catch(() => "");
                let parsed: Record<string, unknown> | undefined;
                try {
                    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
                } catch {
                    parsed = undefined;
                }
                if (parsed && typeof parsed === "object" && parsed.ok === false) {
                    if (typeof parsed.error_code !== "number") parsed.error_code = res.status;
                    return new Response(JSON.stringify(parsed), {
                        status: res.status,
                        headers: { "content-type": "application/json" },
                    });
                }
                return new Response(
                    JSON.stringify({
                        ok: false,
                        error_code: res.status,
                        description: raw || `Telegram API returned HTTP ${res.status}`,
                    }),
                    { status: res.status, headers: { "content-type": "application/json" } },
                );
            }
            return res;
        };
        const bot = new GrammyBot(this.#token, {
            client: {
                apiRoot: this.#apiBase,
                fetch: wrappedFetch as unknown as NonNullable<ApiClientOptions["fetch"]>,
                timeoutSeconds: Math.max(15, this.#pollTimeoutSeconds + 15),
            },
        });
        bot.on("message:text", async (ctx) => {
            await this.#handleMessage(ctx.message);
        });
        bot.on("callback_query", async (ctx) => {
            await this.#handleCallbackQuery(ctx.callbackQuery);
        });
        bot.catch((err) => {
            this.#metrics.record("in", false, formatErrorMessage(err.error), undefined, false);
        });
        this.#bot = bot;
        return bot;
    }

    async start(host: W.ChannelAdapterHost): Promise<void> {
        this.#host = host;
        if (!this.#token) {
            this.#connected = false;
            this.#runtimeStatus = "unconfigured";
            this.#detail = "Telegram bot token is not configured.";
            return;
        }
        this.#stopCtrl?.abort();
        this.#stopCtrl = new AbortController();
        this.#connected = true;
        this.#runtimeStatus = "running";
        this.#detail = this.#disablePolling
            ? "Telegram adapter ready (polling disabled)"
            : "Telegram long-polling active";
        if (!this.#disablePolling) {
            const bot = await this.#ensureBot();
            this.#pollPromise = bot
                .start({
                    timeout: this.#pollTimeoutSeconds,
                    allowed_updates: ["message", "callback_query"],
                })
                .catch((error) => {
                    if (this.#connected) {
                        this.#metrics.lastError = formatErrorMessage(error);
                    }
                });
        }
    }

    async stop(): Promise<void> {
        this.#connected = false;
        if (this.#runtimeStatus === "running") {
            this.#runtimeStatus = "stopped";
            this.#detail = "Stopped";
        }
        this.#stopCtrl?.abort();
        this.#stopCtrl = undefined;
        const bot = this.#bot;
        this.#bot = undefined;
        if (bot?.isRunning()) {
            await Promise.race([
                bot.stop().catch(() => undefined),
                sleepAbortable(TG_STOP_GRACE_MS),
            ]);
        }
        if (this.#pollPromise) {
            await Promise.race([
                this.#pollPromise.catch(() => undefined),
                sleepAbortable(TG_STOP_GRACE_MS),
            ]);
            this.#pollPromise = undefined;
        }
        this.#host = undefined;
    }

    async test(): Promise<W.BotTestResult> {
        if (!this.#token)
            return {
                ok: false,
                detail: "Telegram bot token is not configured (set botTokenRef or env var).",
                status: "unconfigured",
            };
        try {
            const { GrammyError } = await loadGrammy();
            const bot = await this.#ensureBot();
            try {
                const me = await bot.api.getMe(timeoutSignal(W.BOT_TEST_TIMEOUT_MS));
                return {
                    ok: true,
                    detail: me.username ? `@${me.username}` : (me.first_name ?? "Telegram Bot"),
                    status: this.#connected ? "running" : "stopped",
                };
            } catch (error) {
                if (error instanceof GrammyError) {
                    return {
                        ok: false,
                        detail:
                            error.description || `Telegram API returned HTTP ${error.error_code}`,
                        status: "error",
                    };
                }
                throw error;
            }
        } catch (error) {
            return { ok: false, detail: formatErrorMessage(error), status: "error" };
        }
    }

    async handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
        if (!this.#host) return;
        if (update.callback_query) await this.#handleCallbackQuery(update.callback_query);
        else if (update.message) await this.#handleMessage(update.message);
    }

    async sendMessage(
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<W.AdapterOutboundSendResult> {
        const chatId = targetChatId?.trim() || this.#allowedList[0];
        if (!chatId)
            return {
                ok: false,
                detail: `No target chatId available for Telegram channel "${this.id}".`,
            };
        if (!this.#token)
            return {
                ok: false,
                targetChatId: chatId,
                detail: "Telegram bot token is not configured.",
            };
        const ok = await this.#sendTg(chatId, text, undefined, "Sent outbound message", parseMode);
        return {
            ok,
            targetChatId: chatId,
            detail: ok
                ? `Delivered Telegram message to chat ${chatId}.`
                : (this.#metrics.lastError ?? `Failed to send Telegram message to chat ${chatId}.`),
        };
    }

    async onEvent(envelope: C.StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#token) return;
        const ev = envelope.event;
        if (ev.type === "turn.completed") {
            if (
                this.#host?.store.listChannelBindings({
                    threadId: ev.turn.threadId,
                    channelId: this.id,
                }).length
            )
                return;
            const failed = ev.turn.state === "failed";
            if (
                !(failed
                    ? this.#subs.has("turn.failed") || this.#subs.has("turn.completed")
                    : this.#subs.has("turn.completed"))
            )
                return;
            const chatId = this.#resolveChat(ev.turn.threadId);
            if (!chatId) return;
            let text: string;
            if (failed)
                text = `Turn failed (${ev.turn.threadId}): ${ev.turn.error ?? "unknown error"}`;
            else {
                const last = [...(this.#host?.store.listItems(ev.turn.threadId) ?? [])]
                    .reverse()
                    .find(
                        (i) =>
                            i.kind === "assistant_message" &&
                            i.turnId === ev.turn.id &&
                            i.text.trim(),
                    );
                text =
                    last?.kind === "assistant_message"
                        ? last.text.trim()
                        : `Turn completed (${ev.turn.threadId})`;
            }
            await this.#sendTg(chatId, text, undefined, `Sent ${ev.type}`);
        } else if (ev.type === "approval.requested" && this.#subs.has("approval.requested")) {
            const a = ev.approval;
            const chatId = this.#resolveChat(a.threadId);
            if (chatId) {
                const { InlineKeyboard: GrammyInlineKeyboard } = await loadGrammy();
                const keyboard = new GrammyInlineKeyboard()
                    .text("✅ Approve", `approve:${a.id}`)
                    .text("✅ Session", `approve_session:${a.id}`)
                    .text("❌ Deny", `deny:${a.id}`);
                await this.#sendTg(
                    chatId,
                    `Approval requested for ${a.toolName}\n${a.summary}\nID: ${a.id}`,
                    keyboard,
                    `Sent approval request ${a.id}`,
                );
            }
        } else if (ev.type === "question.requested" && this.#subs.has("approval.requested")) {
            const q = ev.question;
            const chatId = this.#resolveChat(q.threadId);
            if (chatId)
                await this.#sendTg(
                    chatId,
                    [
                        q.header ? `Question (${q.header})` : "Question from agent",
                        q.prompt,
                        ...(q.options ?? []).map((o) => `- ${o.label} (${o.id})`),
                        `ID: ${q.id}`,
                    ].join("\n"),
                    undefined,
                    `Sent question request ${q.id}`,
                );
        }
    }

    #isAllowed = (chatId: string): boolean =>
        this.#allowedSet.size === 0 || this.#allowedSet.has(chatId);
    #resolveChat = (threadId: string): string | undefined =>
        this.#threadToChat.get(threadId) ?? this.#allowedList[0];

    async #handleCallbackQuery(cq: TelegramCallbackQuery): Promise<void> {
        if (!this.#host) return;
        const chatId = cq.message?.chat?.id !== undefined ? String(cq.message.chat.id) : undefined;
        if (chatId && !this.#isAllowed(chatId)) {
            this.#metrics.record(
                "in",
                false,
                `Rejected callback_query from unauthorized chat ${chatId}`,
                undefined,
                false,
            );
            return await this.#answerCallback(cq.id, "Unauthorized chat");
        }
        const m = /^(approve|approve_session|deny):(.+)$/u.exec(cq.data?.trim() ?? "");
        if (!m) return await this.#answerCallback(cq.id, "Unsupported action");
        const decision = m[1] as C.ApprovalDecision;
        const approvalId = m[2]!.trim();
        try {
            await this.#host.dispatchCommand({ type: "approval.resolve", approvalId, decision });
            this.#metrics.record("in", true, `Resolved approval ${approvalId} (${decision})`);
            await this.#answerCallback(cq.id, decision === "deny" ? "Denied" : "Approved");
        } catch (error) {
            const msg = formatErrorMessage(error);
            this.#metrics.record("in", false, msg, undefined, false);
            await this.#answerCallback(cq.id, `Failed: ${msg.slice(0, 120)}`);
        }
    }

    async #handleMessage(msg: TelegramMessage): Promise<void> {
        if (!this.#host) return;
        const chatId = msg.chat?.id !== undefined ? String(msg.chat.id) : undefined;
        const text = msg.text?.trim();
        if (!chatId || !text) return;
        if (!this.#isAllowed(chatId))
            return this.#metrics.record(
                "in",
                false,
                `Rejected message from unauthorized chat ${chatId}`,
                undefined,
                false,
            );
        try {
            if (/^\/new(?:@\S+)?$/iu.test(text)) {
                const prev = this.#chatToThread.get(chatId);
                this.#chatToThread.delete(chatId);
                if (prev) this.#threadToChat.delete(prev);
                this.#metrics.record("in", true, `Reset session for chat ${chatId} (/new)`);
                await this.#sendTg(
                    chatId,
                    "Started a fresh session for this chat.",
                    undefined,
                    "Replied to /new",
                );
                return;
            }
            if (/^\/status(?:@\S+)?$/iu.test(text)) {
                const tid = this.#chatToThread.get(chatId);
                const th = tid ? this.#host.store.getThread(tid) : undefined;
                this.#metrics.record("in", true, `Handled /status for chat ${chatId}`);
                await this.#sendTg(
                    chatId,
                    th
                        ? `Thread: ${th.id} (${th.runState})`
                        : "No active session for this chat. Send a message to start one.",
                    undefined,
                    "Replied to /status",
                );
                return;
            }
            const appr = /^\/(approve_session|approve|deny)(?:@\S+)?\s+(\S+)$/iu.exec(text);
            if (appr) {
                const decision = appr[1]!.toLowerCase() as C.ApprovalDecision;
                const approvalId = appr[2]!.trim();
                await this.#host.dispatchCommand({
                    type: "approval.resolve",
                    approvalId,
                    decision,
                });
                this.#metrics.record(
                    "in",
                    true,
                    `Resolved approval ${approvalId} (${decision}) via command`,
                );
                await this.#sendTg(
                    chatId,
                    `Approval ${approvalId}: ${decision}`,
                    undefined,
                    `Replied to /${decision}`,
                );
                return;
            }
            if (this.#host.onInboundChannelMessage) {
                const sender = msg.from?.username
                    ? `@${msg.from.username}`
                    : (msg.from?.first_name ??
                      (msg.from?.id !== undefined ? String(msg.from.id) : chatId));
                const routed = await this.#host.onInboundChannelMessage({
                    channelId: this.id,
                    chatId,
                    sender,
                    text,
                    mode: "followUp",
                });
                if (routed.handled) {
                    this.#metrics.record(
                        "in",
                        true,
                        `Routed message from chat ${chatId} to bound thread ${routed.threadId ?? "unknown"}`,
                    );
                    return;
                }
            }
            let threadId = this.#chatToThread.get(chatId);
            if (threadId && this.#host.store.getThread(threadId)?.lifecycle !== "alive") {
                this.#chatToThread.delete(chatId);
                this.#threadToChat.delete(threadId);
                threadId = undefined;
            }
            if (!threadId) {
                threadId = await W.createFallbackThread(
                    this.#host,
                    this.#defaults,
                    undefined,
                    `Telegram (${chatId}): ${text.slice(0, 48)}`,
                    "Telegram bot",
                );
                this.#chatToThread.set(chatId, threadId);
                this.#threadToChat.set(threadId, chatId);
            }
            await this.#host.dispatchCommand({
                type: "thread.send",
                threadId,
                message: text,
                mode: "followUp",
            });
            this.#metrics.record(
                "in",
                true,
                `Dispatched message from chat ${chatId} to thread ${threadId}`,
            );
        } catch (error) {
            this.#metrics.record("in", false, formatErrorMessage(error), undefined, false);
        }
    }

    async #callWith429Retry<T>(fn: () => Promise<T>): Promise<T> {
        const { GrammyError } = await loadGrammy();
        for (let attempt = 0; ; attempt += 1) {
            try {
                return await fn();
            } catch (error) {
                if (
                    error instanceof GrammyError &&
                    error.error_code === 429 &&
                    attempt < TG_MAX_429_RETRIES &&
                    !this.#stopCtrl?.signal.aborted
                ) {
                    const retryAfterSec = error.parameters?.retry_after;
                    const delayMs =
                        typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec)
                            ? Math.min(Math.max(0, retryAfterSec) * 1_000, TG_MAX_RETRY_AFTER_MS)
                            : 1_000;
                    await sleepAbortable(delayMs, this.#stopCtrl?.signal);
                    if (this.#stopCtrl?.signal.aborted) throw error;
                    continue;
                }
                throw error;
            }
        }
    }

    async #sendTg(
        chatId: string,
        text: string,
        replyMarkup?: InlineKeyboard,
        label = "Sent Telegram message",
        parseMode?: "plain" | "markdown",
    ): Promise<boolean> {
        if (!this.#token) return false;
        const { GrammyError } = await loadGrammy();
        const bot = await this.#ensureBot();
        const chunks = splitTelegramMessage(text, TG_MAX_CHARS);
        try {
            for (let i = 0; i < chunks.length; i += 1) {
                const rawChunk = chunks[i]!;
                const isLast = i === chunks.length - 1;
                const markup = isLast && replyMarkup ? { reply_markup: replyMarkup } : {};
                if (parseMode === "markdown") {
                    const htmlChunk = markdownToTelegramHtml(rawChunk);
                    try {
                        await this.#callWith429Retry(() =>
                            bot.api.sendMessage(
                                chatId,
                                htmlChunk,
                                { parse_mode: "HTML", ...markup },
                                timeoutSignal(W.OUTBOUND_TIMEOUT_MS),
                            ),
                        );
                    } catch (error) {
                        if (error instanceof GrammyError && error.error_code === 400) {
                            await this.#callWith429Retry(() =>
                                bot.api.sendMessage(
                                    chatId,
                                    rawChunk,
                                    markup,
                                    timeoutSignal(W.OUTBOUND_TIMEOUT_MS),
                                ),
                            );
                        } else {
                            throw error;
                        }
                    }
                } else {
                    await this.#callWith429Retry(() =>
                        bot.api.sendMessage(
                            chatId,
                            rawChunk,
                            markup,
                            timeoutSignal(W.OUTBOUND_TIMEOUT_MS),
                        ),
                    );
                }
            }
            this.#metrics.record("out", true, `${label} (chat ${chatId})`, 200);
            return true;
        } catch (error) {
            const status = error instanceof GrammyError ? error.error_code : undefined;
            const summary =
                error instanceof GrammyError
                    ? error.description || `Telegram sendMessage returned HTTP ${error.error_code}`
                    : formatErrorMessage(error);
            this.#metrics.record("out", false, summary, status, status !== undefined);
            return false;
        }
    }

    async #answerCallback(callbackQueryId: string, text?: string): Promise<void> {
        if (!this.#token) return;
        const bot = await this.#ensureBot();
        await this.#callWith429Retry(() =>
            bot.api.answerCallbackQuery(
                callbackQueryId,
                compactObj({ text }),
                timeoutSignal(W.BOT_TEST_TIMEOUT_MS),
            ),
        ).catch(() => undefined);
    }
}
