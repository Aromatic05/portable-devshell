import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, formatErrorMessage } from "@portable-devshell/harness-driver-core";

import {
    BOT_TEST_TIMEOUT_MS,
    createFallbackThread,
    DEFAULT_SUBSCRIPTIONS,
    MetricsTracker,
    OUTBOUND_TIMEOUT_MS,
    pickDefaults,
    type AdapterDefaults,
    type AdapterOutboundSendResult,
    type BaseAdapterOptions,
    type BotTestResult,
    type ChannelAdapter,
    type ChannelAdapterHost,
    type ChannelAdapterMetrics,
} from "./WebhookAdapter.js";

const DEFAULT_TG_API_BASE = "https://api.telegram.org";
const DEFAULT_TG_POLL_SECONDS = 25;
const TG_MIN_BACKOFF_MS = 1_000;
const TG_MAX_BACKOFF_MS = 15_000;
const TG_MAX_CHARS = 3_800;
const RAW_TG_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/u;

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
export interface TelegramChannelAdapterOptions extends BaseAdapterOptions {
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

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
    ms <= 0 || signal.aborted
        ? Promise.resolve()
        : new Promise<void>((res) => {
              const onAbort = () => {
                  clearTimeout(t);
                  res();
              };
              const t = setTimeout(() => {
                  signal.removeEventListener("abort", onAbort);
                  res();
              }, ms);
              t.unref?.();
              signal.addEventListener("abort", onAbort, { once: true });
          });

export class TelegramChannelAdapter implements ChannelAdapter {
    readonly id: string;
    readonly kind: C.ChannelKind = "telegram";
    readonly name: string;
    readonly #token?: string;
    readonly #apiBase: string;
    readonly #allowedList: readonly string[];
    readonly #allowedSet: ReadonlySet<string>;
    readonly #defaults: AdapterDefaults;
    readonly #subs: ReadonlySet<C.BotEventSubscription>;
    readonly #fetch: typeof fetch;
    readonly #disablePolling: boolean;
    readonly #pollTimeoutSeconds: number;
    readonly #chatToThread = new Map<string, string>();
    readonly #threadToChat = new Map<string, string>();
    readonly #metrics = new MetricsTracker();
    #host?: ChannelAdapterHost;
    #connected = false;
    #runtimeStatus: C.BotRuntimeStatus = "stopped";
    #detail?: string;
    #abortCtrl?: AbortController;
    #pollPromise?: Promise<void>;
    #offset = 0;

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
        this.#defaults = pickDefaults(opts);
        this.#subs = new Set(opts.eventSubscriptions ?? DEFAULT_SUBSCRIPTIONS);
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
    getMetrics = (): ChannelAdapterMetrics => this.#metrics.snapshot();
    getStatus = (): C.ChannelAdapterStatus => ({
        id: this.id,
        kind: this.kind,
        name: this.name,
        connected: this.#connected,
        ...compactObj({ detail: this.#detail }),
    });

    async start(host: ChannelAdapterHost): Promise<void> {
        this.#host = host;
        if (!this.#token) {
            this.#connected = false;
            this.#runtimeStatus = "unconfigured";
            this.#detail = "Telegram bot token is not configured.";
            return;
        }
        this.#connected = true;
        this.#runtimeStatus = "running";
        this.#detail = this.#disablePolling
            ? "Telegram adapter ready (polling disabled)"
            : "Telegram long-polling active";
        if (!this.#disablePolling) {
            this.#abortCtrl?.abort();
            this.#abortCtrl = new AbortController();
            this.#pollPromise = this.#runPollLoop(this.#abortCtrl.signal).catch(() => undefined);
        }
    }

    async stop(): Promise<void> {
        this.#connected = false;
        if (this.#runtimeStatus === "running") {
            this.#runtimeStatus = "stopped";
            this.#detail = "Stopped";
        }
        this.#abortCtrl?.abort();
        this.#abortCtrl = undefined;
        await this.#pollPromise?.catch(() => undefined);
        this.#pollPromise = undefined;
        this.#host = undefined;
    }

    async test(): Promise<BotTestResult> {
        if (!this.#token)
            return {
                ok: false,
                detail: "Telegram bot token is not configured (set botTokenRef or env var).",
                status: "unconfigured",
            };
        try {
            const res = await this.#fetch(`${this.#apiBase}/bot${this.#token}/getMe`, {
                method: "GET",
                signal: AbortSignal.timeout(BOT_TEST_TIMEOUT_MS),
            });
            const body = (await res.json().catch(() => undefined)) as
                | {
                      ok?: boolean;
                      result?: { username?: string; first_name?: string };
                      description?: string;
                  }
                | undefined;
            if (res.ok && body?.ok)
                return {
                    ok: true,
                    detail: body.result?.username
                        ? `@${body.result.username}`
                        : (body.result?.first_name ?? "Telegram Bot"),
                    status: this.#connected ? "running" : "stopped",
                };
            return {
                ok: false,
                detail: body?.description ?? `Telegram API returned HTTP ${res.status}`,
                status: "error",
            };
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
    ): Promise<AdapterOutboundSendResult> {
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
        const clipped = text.length > TG_MAX_CHARS ? `${text.slice(0, TG_MAX_CHARS)}...` : text;
        const ok = await this.#sendTg(
            chatId,
            clipped,
            undefined,
            "Sent outbound message",
            parseMode,
        );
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
            await this.#sendTg(
                chatId,
                text.length > TG_MAX_CHARS ? `${text.slice(0, TG_MAX_CHARS)}...` : text,
                undefined,
                `Sent ${ev.type}`,
            );
        } else if (ev.type === "approval.requested" && this.#subs.has("approval.requested")) {
            const a = ev.approval;
            const chatId = this.#resolveChat(a.threadId);
            if (chatId)
                await this.#sendTg(
                    chatId,
                    `Approval requested for ${a.toolName}\n${a.summary}\nID: ${a.id}`,
                    {
                        inline_keyboard: [
                            [
                                { text: "✅ Approve", callback_data: `approve:${a.id}` },
                                { text: "✅ Session", callback_data: `approve_session:${a.id}` },
                                { text: "❌ Deny", callback_data: `deny:${a.id}` },
                            ],
                        ],
                    },
                    `Sent approval request ${a.id}`,
                );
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
                threadId = await createFallbackThread(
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

    async #sendTg(
        chatId: string,
        text: string,
        replyMarkup?: Record<string, unknown>,
        label = "Sent Telegram message",
        parseMode?: "plain" | "markdown",
    ): Promise<boolean> {
        if (!this.#token) return false;
        const clipped = text.length > TG_MAX_CHARS ? `${text.slice(0, TG_MAX_CHARS)}...` : text;
        try {
            const res = await this.#tgPost(
                "sendMessage",
                {
                    chat_id: chatId,
                    text: clipped,
                    ...(parseMode === "markdown" ? { parse_mode: "Markdown" } : {}),
                    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                },
                OUTBOUND_TIMEOUT_MS,
            );
            this.#metrics.record(
                "out",
                res.ok,
                res.ok
                    ? `${label} (chat ${chatId})`
                    : `Telegram sendMessage returned HTTP ${res.status}`,
                res.status,
            );
            return res.ok;
        } catch (error) {
            this.#metrics.record("out", false, formatErrorMessage(error), undefined, false);
            return false;
        }
    }

    #tgPost = (method: string, body: unknown, timeoutMs: number) =>
        this.#fetch(`${this.#apiBase}/bot${this.#token}/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });

    async #answerCallback(callbackQueryId: string, text?: string): Promise<void> {
        if (!this.#token) return;
        await this.#tgPost(
            "answerCallbackQuery",
            { callback_query_id: callbackQueryId, ...compactObj({ text }) },
            BOT_TEST_TIMEOUT_MS,
        ).catch(() => undefined);
    }

    async #runPollLoop(signal: AbortSignal): Promise<void> {
        let backoff = TG_MIN_BACKOFF_MS;
        while (!signal.aborted && this.#connected && this.#token) {
            try {
                const res = await this.#fetch(
                    `${this.#apiBase}/bot${this.#token}/getUpdates?timeout=${this.#pollTimeoutSeconds}&offset=${this.#offset}`,
                    { method: "GET", signal },
                );
                if (signal.aborted) break;
                const payload = res.ok
                    ? ((await res.json().catch(() => undefined)) as
                          | { ok?: boolean; result?: TelegramUpdate[]; description?: string }
                          | undefined)
                    : undefined;
                if (!res.ok || !payload?.ok || !Array.isArray(payload.result)) {
                    this.#metrics.lastError = res.ok
                        ? (payload?.description ?? "Invalid Telegram getUpdates response")
                        : `Telegram getUpdates returned HTTP ${res.status}`;
                    await sleepAbortable(backoff, signal);
                    backoff = Math.min(backoff * 2, TG_MAX_BACKOFF_MS);
                    continue;
                }
                backoff = TG_MIN_BACKOFF_MS;
                for (const u of payload.result) {
                    if (typeof u.update_id === "number")
                        this.#offset = Math.max(this.#offset, u.update_id + 1);
                    await this.handleTelegramUpdate(u).catch(() => undefined);
                }
            } catch (error) {
                if (signal.aborted) break;
                this.#metrics.lastError = formatErrorMessage(error);
                await sleepAbortable(backoff, signal);
                backoff = Math.min(backoff * 2, TG_MAX_BACKOFF_MS);
            }
        }
    }
}
