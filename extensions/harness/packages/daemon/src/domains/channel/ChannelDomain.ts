import { randomUUID } from "node:crypto";

import {
    compactObject,
    type BotDeliveryRecord,
    type BotPlatform,
    type BotRecord,
    type BotRuntimeStatus,
    type BotTestResult,
    type ChangeEventEnvelope,
    type ChannelBinding,
    type ChannelReplyMode,
    type JsonObject,
    type JsonValue,
    type SessionPersona,
} from "@portable-devshell/harness-contracts";
import { assertSafeUrl, Errors } from "@portable-devshell/shared";

import {
    asObj,
    colStr,
    commitDomainTx,
    optStr,
    pickNullable,
    rawStr,
    reqStr,
    safeTokenEquals,
    toolError,
    toolJson,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import type {
    ToolCallContext,
    ToolDomainRegistration,
    ToolExecutionResult,
} from "../../gateways/mcp/ToolRegistry.js";

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

const CHANNEL_TOOL_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
        action: { type: "string", enum: ["send", "list_bindings", "set_persona"] },
        text: { type: "string" },
        bindingId: { type: "string" },
        name: { type: "string" },
        systemPrompt: { type: "string" },
        avatar: { type: "string" },
    },
};

const UPSERT_BOT_SQL = `INSERT INTO bots (id, name, platform, enabled, config_json, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, enabled = excluded.enabled,
    config_json = excluded.config_json, updated_at = excluded.updated_at`;

const UPSERT_PERSONA_SQL = `INSERT INTO session_personas (session_id, name, description, system_prompt, avatar, enabled, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_id) DO UPDATE SET
    name = excluded.name, description = excluded.description, system_prompt = excluded.system_prompt,
    avatar = excluded.avatar, enabled = excluded.enabled, updated_at = excluded.updated_at`;

export interface ChannelInboundDispatchInput {
    readonly botId: string;
    readonly bindingId: string;
    readonly sessionId: string;
    readonly text: string;
    readonly externalChatId: string;
    readonly senderName?: string;
}

export type ChannelDispatchInboundFn = (
    input: ChannelInboundDispatchInput,
) => void | Promise<unknown>;

export type ChannelResolveSessionFn = (input: {
    readonly bot: BotRecord;
    readonly externalChatId: string;
    readonly senderName?: string;
}) => string | undefined | Promise<string | undefined>;

export type ChannelFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ListBotsFilter {
    readonly platform?: BotPlatform;
    readonly enabled?: boolean;
}

export interface ListBindingsFilter {
    readonly botId?: string;
    readonly sessionId?: string;
    readonly enabled?: boolean;
}

export interface TelegramInboundMessage {
    readonly externalChatId: string;
    readonly text: string;
    readonly senderName?: string;
}

export interface TelegramBotAdapter {
    readonly sendMessage: (chatId: string, text: string) => Promise<void>;
    readonly startPolling?: (
        onMessage: (msg: TelegramInboundMessage) => Promise<void>,
    ) => void | Promise<void>;
    readonly stop: () => Promise<void>;
}

export type TelegramAdapterFactory = (bot: BotRecord, token: string) => TelegramBotAdapter;

export interface ChannelDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly dispatchInbound?: ChannelDispatchInboundFn;
    readonly resolveOrCreateSession?: ChannelResolveSessionFn;
    readonly fetchImpl?: ChannelFetchLike;
    readonly createTelegramAdapter?: TelegramAdapterFactory;
    readonly webhookTimeoutMs?: number;
    readonly onError?: (error: unknown, context: string) => void;
    readonly now?: () => number;
}

export interface CreateBotInput {
    readonly id?: string;
    readonly name: string;
    readonly platform: BotPlatform;
    readonly enabled?: boolean;
    readonly config?: JsonObject;
}

export interface UpdateBotInput {
    readonly name?: string;
    readonly enabled?: boolean;
    readonly config?: JsonObject;
}

export interface UpsertPersonaInput {
    readonly sessionId: string;
    readonly name: string;
    readonly description?: string | null;
    readonly systemPrompt?: string | null;
    readonly avatar?: string | null;
    readonly enabled?: boolean;
}

export interface CreateBindingInput {
    readonly id?: string;
    readonly botId: string;
    readonly sessionId: string;
    readonly externalChatId: string;
    readonly label?: string;
    readonly replyMode?: ChannelReplyMode;
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly enabled?: boolean;
}

export interface ChannelDeliveryResult {
    readonly bindingId: string;
    readonly botId: string;
    readonly platform: BotPlatform;
    readonly externalChatId: string;
    readonly ok: boolean;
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
): ChannelDeliveryResult => ({
    bindingId: b.id,
    botId: b.botId,
    platform,
    externalChatId: b.externalChatId,
    ok: false,
    error,
});

const rowToBot = (r: Record<string, unknown>): BotRecord => ({
    id: String(r.id),
    name: String(r.name),
    platform: r.platform as BotPlatform,
    enabled: Boolean(r.enabled),
    config: r.config_json ? (JSON.parse(String(r.config_json)) as JsonObject) : {},
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
});

const BOT_SECRET_KEYS = new Set(["token", "botToken", "secret", "webhookSecret", "secretToken"]);

export function sanitizeBot(bot: BotRecord): BotRecord {
    const cleanConfig: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(bot.config)) {
        if (
            BOT_SECRET_KEYS.has(key) &&
            typeof val === "string" &&
            !/^[A-Z][A-Z0-9_]+$/u.test(val)
        ) {
            continue;
        }
        cleanConfig[key] = val;
    }
    return { ...bot, config: cleanConfig };
}

const rowToPersona = (r: Record<string, unknown>): SessionPersona =>
    compactObject({
        sessionId: String(r.session_id),
        name: String(r.name),
        description: colStr(r.description),
        systemPrompt: colStr(r.system_prompt),
        avatar: colStr(r.avatar),
        enabled: r.enabled === undefined ? true : Boolean(r.enabled),
        updatedAt: String(r.updated_at),
    }) as SessionPersona;

const rowToBinding = (r: Record<string, unknown>): ChannelBinding =>
    compactObject({
        id: String(r.id),
        botId: String(r.bot_id),
        sessionId: String(r.session_id),
        externalChatId: String(r.external_chat_id),
        label: colStr(r.label),
        replyMode: (colStr(r.reply_mode) as ChannelReplyMode | undefined) ?? "fallback",
        inboundEnabled: r.inbound_enabled === undefined ? true : Boolean(r.inbound_enabled),
        outboundEnabled: r.outbound_enabled === undefined ? true : Boolean(r.outbound_enabled),
        enabled: Boolean(r.enabled),
        createdAt: String(r.created_at),
    }) as ChannelBinding;

function readConfigStr(config: JsonObject, keys: readonly string[]): string | undefined {
    for (const k of keys) {
        const val = optStr(config[k]);
        if (val) return val;
    }
    return undefined;
}

function resolveSecretRef(raw?: string): string | undefined {
    if (!raw) return undefined;
    if (/^[A-Z][A-Z0-9_]+$/u.test(raw) && process.env[raw]?.trim()) return process.env[raw]!.trim();
    return raw;
}

interface BotRuntimeStats {
    messagesIn: number;
    messagesOut: number;
    lastError?: string;
    recentDeliveries: BotDeliveryRecord[];
}

function readHeaderSecret(
    headers?: Record<string, string | readonly string[] | undefined>,
): string | undefined {
    const norm: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
        const val = Array.isArray(v) ? v[0] : v;
        if (typeof val === "string") norm[k.toLowerCase()] = val;
    }
    return (
        norm["x-webhook-secret"] ??
        norm["x-telegram-bot-api-secret-token"] ??
        norm["x-harness-secret"] ??
        norm.authorization?.match(/^bearer\s+(.+)$/i)?.[1]?.trim()
    );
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

function extractInboundFromPayload(
    platform: BotPlatform,
    body: unknown,
): {
    readonly externalChatId?: string;
    readonly text?: string;
    readonly senderName?: string;
    readonly sessionId?: string;
} {
    const obj = asObj(body);
    if (!obj) return {};
    if (platform === "telegram") {
        const msg = asObj(obj.message) ?? asObj(obj.edited_message);
        if (msg) {
            const chat = asObj(msg.chat);
            return compactObject({
                externalChatId: chat?.id != null ? String(chat.id) : undefined,
                text: rawStr(msg.text) ?? rawStr(msg.caption),
                senderName: extractTelegramSender(asObj(msg.from)),
            });
        }
    }
    const rawChat = obj.externalChatId ?? obj.chatId ?? obj.channelId ?? obj.senderId;
    return compactObject({
        externalChatId:
            typeof rawChat === "string" || typeof rawChat === "number"
                ? String(rawChat).trim() || undefined
                : undefined,
        text: rawStr(obj.text ?? obj.message ?? obj.content),
        senderName: optStr(obj.senderName ?? obj.sender ?? obj.user ?? obj.from),
        sessionId: optStr(obj.sessionId),
    });
}

function splitTelegramText(text: string): string[] {
    if (text.length <= TELEGRAM_MAX_TEXT) return [text];
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += TELEGRAM_MAX_TEXT) {
        chunks.push(text.slice(i, i + TELEGRAM_MAX_TEXT));
    }
    return chunks;
}

function resolveAllowPrivateHosts(bot: BotRecord, rawUrl: string): readonly string[] | undefined {
    const out: string[] = [];
    if (
        bot.config.allowPrivateNetwork === true ||
        process.env.HARNESS_ALLOW_PRIVATE_WEBHOOKS === "1"
    ) {
        try {
            out.push(new URL(rawUrl).hostname);
        } catch {
            // Invalid URL will be rejected by assertSafeUrl
        }
    }
    if (Array.isArray(bot.config.allowPrivateHosts)) {
        for (const item of bot.config.allowPrivateHosts) {
            if (typeof item === "string" && item.trim()) out.push(item.trim());
        }
    }
    return out.length > 0 ? out : undefined;
}

async function validateBotUrl(bot: BotRecord, rawUrl: string): Promise<URL> {
    const allowPrivateHosts = resolveAllowPrivateHosts(bot, rawUrl);
    return (await assertSafeUrl(rawUrl, allowPrivateHosts ? { allowPrivateHosts } : undefined)).url;
}

function createDefaultTelegramAdapter(
    botRecord: BotRecord,
    token: string,
    fetchImpl: ChannelFetchLike,
    onError: (error: unknown, context: string) => void,
    onConnected: () => void,
): TelegramBotAdapter {
    const rawBase =
        readConfigStr(botRecord.config, ["apiBaseUrl", "apiRoot"]) || "https://api.telegram.org";
    let stopped = false;
    let running = false;
    let pollAbort: AbortController | undefined;
    let pollLoop: Promise<void> | undefined;

    const tgCall = async <T>(
        method: string,
        body?: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<T> => {
        const safeBase = (await validateBotUrl(botRecord, rawBase)).toString().replace(/\/+$/u, "");
        const apiBase = `${safeBase}/bot${encodeURIComponent(token)}`;
        const timeoutSig = AbortSignal.timeout(TELEGRAM_HTTP_TIMEOUT_MS);
        const res = await fetchImpl(`${apiBase}/${method}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body ?? {}),
            redirect: "manual",
            signal: signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig,
        });
        if (res.status >= 300 && res.status < 400) {
            throw new Error(
                `Telegram ${method} returned redirect HTTP ${res.status} (redirects are blocked)`,
            );
        }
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
        sendMessage: async (chatId, text) => {
            for (const chunk of splitTelegramText(text)) {
                await tgCall("sendMessage", { chat_id: chatId, text: chunk });
            }
        },
        startPolling: (onMessage) => {
            if (stopped || running) return;
            running = true;
            pollAbort = new AbortController();
            const signal = pollAbort.signal;
            pollLoop = (async () => {
                let offset = 0;
                let retryMs = TELEGRAM_RETRY_BASE_MS;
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
                                allowed_updates: ["message"],
                            },
                            signal,
                        );
                        retryMs = TELEGRAM_RETRY_BASE_MS;
                        onConnected();
                        for (const upd of updates ?? []) {
                            const uid =
                                typeof upd.update_id === "number" ? upd.update_id : undefined;
                            if (uid !== undefined && uid >= offset) offset = uid + 1;
                            const extracted = extractInboundFromPayload("telegram", upd);
                            if (!extracted.externalChatId || !extracted.text) continue;
                            await onMessage(
                                compactObject({
                                    externalChatId: extracted.externalChatId,
                                    text: extracted.text,
                                    senderName: extracted.senderName,
                                }) as TelegramInboundMessage,
                            );
                        }
                    } catch (error) {
                        if (stopped || signal.aborted) break;
                        onError(error, `telegram:poll:${botRecord.id}`);
                        await sleepAbortable(retryMs, signal);
                        retryMs = Math.min(TELEGRAM_RETRY_MAX_MS, retryMs * 2);
                    }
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

export class ChannelDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly dispatchInbound?: ChannelDispatchInboundFn;
    private readonly resolveOrCreateSession?: ChannelResolveSessionFn;
    private readonly fetchImpl: ChannelFetchLike;
    private readonly createTelegramAdapter: TelegramAdapterFactory;
    private readonly webhookTimeoutMs: number;
    private readonly onError?: (error: unknown, context: string) => void;
    private readonly nowFn: () => number;
    private readonly telegramAdapters = new Map<
        string,
        { readonly token: string; readonly adapter: TelegramBotAdapter; pollingStarted: boolean }
    >();
    private readonly stoppingAdapters = new Map<string, Promise<void>>();
    private readonly botGen = new Map<string, number>();
    private readonly botStats = new Map<string, BotRuntimeStats>();
    private readonly explicitSentBindings = new Map<string, Set<string>>();
    private readonly unsubscribeBus: () => void;
    private started = false;
    private closed = false;

    constructor(options: ChannelDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.dispatchInbound = options.dispatchInbound;
        this.resolveOrCreateSession = options.resolveOrCreateSession;
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
        this.createTelegramAdapter =
            options.createTelegramAdapter ??
            ((bot, token) =>
                createDefaultTelegramAdapter(
                    bot,
                    token,
                    this.fetchImpl,
                    (err, ctx) => {
                        const st = this.botStats.get(bot.id) ?? {
                            messagesIn: 0,
                            messagesOut: 0,
                            recentDeliveries: [],
                        };
                        st.lastError = Errors.message(err);
                        this.botStats.set(bot.id, st);
                        this.reportError(err, ctx);
                    },
                    () => {
                        const st = this.botStats.get(bot.id);
                        if (st?.lastError) st.lastError = undefined;
                    },
                ));
        this.webhookTimeoutMs = Math.max(
            500,
            Math.trunc(options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS),
        );
        this.onError = options.onError;
        this.nowFn = options.now ?? (() => Date.now());
        // Pure async ChangeBus subscription (never blocks write hot path, R29).
        this.unsubscribeBus = this.bus.subscribeChanges((event) => this.onBusEvent(event));
    }

    start(): void {
        if (this.closed) return;
        this.started = true;
        for (const bot of this.listBots({ platform: "telegram", enabled: true })) {
            this.reconcileTelegramBot(bot);
        }
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.started = false;
        this.unsubscribeBus();
        for (const id of this.telegramAdapters.keys()) this.bumpBotGen(id);
        const stops = [
            ...Array.from(this.telegramAdapters.values(), (e) => e.adapter.stop()),
            ...this.stoppingAdapters.values(),
        ];
        this.telegramAdapters.clear();
        this.stoppingAdapters.clear();
        await Promise.allSettled(stops);
    }

    activeTelegramAdapterCount(): number {
        return this.telegramAdapters.size;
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
        if (input.platform !== "telegram" && input.platform !== "webhook") {
            throw new Error(`Unsupported bot platform: "${String(input.platform)}"`);
        }
        return this.saveBot(
            "bot.created",
            input.id?.trim() || `bot_${randomUUID().slice(0, 12)}`,
            reqStr(input.name, "Bot name"),
            input.platform,
            input.enabled ?? true,
            input.config ?? {},
        );
    }

    updateBot(id: string, patch: UpdateBotInput): BotRecord {
        const ex = this.getBot(id);
        if (!ex) throw new Error(`Bot "${id}" not found`);
        const nextConfig: JsonObject = patch.config
            ? {
                  ...Object.fromEntries(
                      Object.entries(ex.config).filter(
                          ([k]) =>
                              (BOT_SECRET_KEYS.has(k) ||
                                  k === "botTokenRef" ||
                                  k === "secretRef") &&
                              !(k in patch.config!),
                      ),
                  ),
                  ...patch.config,
              }
            : ex.config;
        const prevSid = readConfigStr(ex.config, ["sessionId", "defaultSessionId"]);
        const nextSid = readConfigStr(nextConfig, ["sessionId", "defaultSessionId"]);
        const updated = this.saveBot(
            "bot.updated",
            id,
            patch.name !== undefined ? reqStr(patch.name, "Bot name") : ex.name,
            ex.platform,
            patch.enabled ?? ex.enabled,
            nextConfig,
            ex.createdAt,
        );
        if (patch.config !== undefined && prevSid !== nextSid) {
            if (nextSid) {
                this.store
                    .stmt("UPDATE channel_bindings SET session_id = ? WHERE bot_id = ?")
                    .run(nextSid, id);
            } else if (prevSid) {
                this.store.stmt("DELETE FROM channel_bindings WHERE bot_id = ?").run(id);
            }
        }
        return updated;
    }

    deleteBot(id: string): boolean {
        this.stopTelegramAdapterAsync(id);
        return this.deleteSimple("DELETE FROM bots WHERE id = ?", id, "bot.deleted", { id });
    }

    async testBot(botId: string, signal?: AbortSignal): Promise<BotTestResult> {
        const bot = this.getBot(botId);
        if (!bot) throw new Error(`Bot "${botId}" not found`);
        const timeoutSig = AbortSignal.timeout(this.webhookTimeoutMs);
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

        if (bot.platform === "telegram") {
            const token = resolveSecretRef(
                readConfigStr(bot.config, ["botTokenRef", "token", "botToken"]),
            );
            if (!token) {
                return {
                    botId: bot.id,
                    ok: false,
                    detail: "Missing Telegram bot token",
                    status: "missing_token",
                };
            }
            const rawApiBase =
                readConfigStr(bot.config, ["apiBaseUrl", "apiRoot"]) || "https://api.telegram.org";
            let parsedBase: URL;
            try {
                parsedBase = await validateBotUrl(bot, rawApiBase);
            } catch (error) {
                return {
                    botId: bot.id,
                    ok: false,
                    detail: Errors.message(error),
                    status: "invalid_url",
                };
            }
            const baseStr = parsedBase.toString().replace(/\/+$/u, "");
            try {
                const res = await this.fetchImpl(
                    `${baseStr}/bot${encodeURIComponent(token)}/getMe`,
                    {
                        method: "GET",
                        redirect: "manual",
                        signal: combinedSignal,
                    },
                );
                const body = (await res.json().catch(() => undefined)) as
                    | {
                          readonly ok?: boolean;
                          readonly description?: string;
                          readonly result?: {
                              readonly id?: number;
                              readonly username?: string;
                              readonly first_name?: string;
                          };
                      }
                    | undefined;
                if (res.ok && body?.ok) {
                    const label = body.result?.username
                        ? `@${body.result.username}`
                        : (body.result?.first_name ?? String(body.result?.id ?? "ok"));
                    return {
                        botId: bot.id,
                        ok: true,
                        detail: `Connected to Telegram bot ${label}`,
                        status: "connected",
                    };
                }
                return {
                    botId: bot.id,
                    ok: false,
                    detail: body?.description || `Telegram API returned HTTP ${res.status}`,
                    status: `http_${res.status}`,
                };
            } catch (error) {
                return {
                    botId: bot.id,
                    ok: false,
                    detail: Errors.message(error),
                    status: "error",
                };
            }
        }

        const url = readConfigStr(bot.config, ["webhookUrl", "outboundUrl", "url"]);
        if (!url) {
            return {
                botId: bot.id,
                ok: false,
                detail: "Missing webhookUrl in bot config",
                status: "missing_url",
            };
        }
        let safeUrl: URL;
        try {
            safeUrl = await validateBotUrl(bot, url);
        } catch (error) {
            return {
                botId: bot.id,
                ok: false,
                detail: Errors.message(error),
                status: "invalid_url",
            };
        }

        const secret = resolveSecretRef(
            readConfigStr(bot.config, ["secretRef", "secret", "webhookSecret"]),
        );
        try {
            const res = await this.fetchImpl(safeUrl.toString(), {
                method: "HEAD",
                redirect: "manual",
                headers: secret ? { "x-webhook-secret": secret } : {},
                signal: combinedSignal,
            });
            if (res.status >= 300 && res.status < 400) {
                return {
                    botId: bot.id,
                    ok: false,
                    detail: `Webhook endpoint returned redirect HTTP ${res.status} (redirects are blocked)`,
                    status: String(res.status),
                };
            }
            const reachable = res.ok || res.status === 405;
            return {
                botId: bot.id,
                ok: reachable,
                detail: reachable
                    ? `Webhook endpoint reachable (HTTP ${res.status})`
                    : `Webhook endpoint responded with HTTP ${res.status}`,
                status: String(res.status),
            };
        } catch (error) {
            return {
                botId: bot.id,
                ok: false,
                detail: Errors.message(error),
                status: "unreachable",
            };
        }
    }

    // ─── Session Persona (1:1 per sessionId, independent of bindings) ────────

    getPersona(sessionId: string): SessionPersona | undefined {
        return this.queryOne(
            "SELECT * FROM session_personas WHERE session_id = ?",
            [sessionId],
            rowToPersona,
        );
    }

    getActivePersona(sessionId: string): SessionPersona | undefined {
        const persona = this.getPersona(sessionId);
        return persona && persona.enabled !== false ? persona : undefined;
    }

    upsertPersona(input: UpsertPersonaInput): SessionPersona {
        const sessionId = reqStr(input.sessionId, "Persona sessionId");
        const name = reqStr(input.name, "Persona name");
        return this.tx("persona.upserted", () => {
            const ex = this.getPersona(sessionId);
            this.store
                .stmt(UPSERT_PERSONA_SQL)
                .run(
                    sessionId,
                    name,
                    pickNullable(input.description, ex?.description),
                    pickNullable(input.systemPrompt, ex?.systemPrompt),
                    pickNullable(input.avatar, ex?.avatar),
                    (input.enabled ?? ex?.enabled ?? true) ? 1 : 0,
                    this.nowIso(),
                );
            const persona = this.getPersona(sessionId)!;
            return { result: persona, payload: { persona } };
        });
    }

    deletePersona(sessionId: string): boolean {
        return this.deleteSimple(
            "DELETE FROM session_personas WHERE session_id = ?",
            sessionId,
            "persona.deleted",
            { sessionId },
        );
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

    findBindingByExternalChat(botId: string, externalChatId: string): ChannelBinding | undefined {
        return this.queryOne(
            "SELECT * FROM channel_bindings WHERE bot_id = ? AND external_chat_id = ? LIMIT 1",
            [botId, externalChatId],
            rowToBinding,
        );
    }

    createBinding(input: CreateBindingInput): ChannelBinding {
        const botId = reqStr(input.botId, "Channel binding botId");
        const sessionId = reqStr(input.sessionId, "Channel binding sessionId");
        const externalChatId = reqStr(input.externalChatId, "Channel binding externalChatId");
        const id = input.id?.trim() || `bnd_${randomUUID().slice(0, 12)}`;
        return this.tx("channel_binding.created", () => {
            this.store
                .stmt(
                    "INSERT INTO channel_bindings (id, bot_id, session_id, external_chat_id, label, reply_mode, inbound_enabled, outbound_enabled, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .run(
                    id,
                    botId,
                    sessionId,
                    externalChatId,
                    optStr(input.label) ?? null,
                    input.replyMode ?? "fallback",
                    (input.inboundEnabled ?? true) ? 1 : 0,
                    (input.outboundEnabled ?? true) ? 1 : 0,
                    (input.enabled ?? true) ? 1 : 0,
                    this.nowIso(),
                );
            const binding = this.getBinding(id)!;
            return { result: binding, payload: { binding } };
        });
    }

    updateBinding(
        bindingId: string,
        patch: {
            readonly label?: string | null;
            readonly replyMode?: ChannelReplyMode;
            readonly inboundEnabled?: boolean;
            readonly outboundEnabled?: boolean;
            readonly enabled?: boolean;
        },
    ): ChannelBinding {
        return this.tx("channel_binding.updated", () => {
            const cur = this.getBinding(bindingId);
            if (!cur) throw new Error(`Channel binding "${bindingId}" not found`);
            this.store
                .stmt(
                    "UPDATE channel_bindings SET label = ?, reply_mode = ?, inbound_enabled = ?, outbound_enabled = ?, enabled = ? WHERE id = ?",
                )
                .run(
                    pickNullable(patch.label, cur.label),
                    patch.replyMode ?? cur.replyMode ?? "fallback",
                    (patch.inboundEnabled ?? cur.inboundEnabled ?? true) ? 1 : 0,
                    (patch.outboundEnabled ?? cur.outboundEnabled ?? true) ? 1 : 0,
                    (patch.enabled ?? cur.enabled) ? 1 : 0,
                    bindingId,
                );
            const updated = this.getBinding(bindingId)!;
            return { result: updated, payload: { binding: updated } };
        });
    }

    deleteBinding(id: string, expectedSessionId?: string): boolean {
        return this.tx("channel_binding.deleted", () => {
            const del = this.store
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

    // ─── Inbound Webhook, Outbound Forwarding & MCP Tool ─────────────────────

    async handleWebhook(
        botId: string,
        body: unknown,
        headers?: Record<string, string | readonly string[] | undefined>,
    ): Promise<WebhookHandleResult> {
        if (this.closed) return failWebhook(503, "Channel domain is closed");
        const bot = this.getBot(botId);
        if (!bot) return failWebhook(404, `Bot "${botId}" not found`);
        if (!bot.enabled) return failWebhook(409, "Bot is disabled", { botId: bot.id });

        const expectedSecret = resolveSecretRef(
            readConfigStr(bot.config, ["secretRef", "secret", "webhookSecret", "secretToken"]),
        );
        const allowUnauthenticated =
            bot.config.allowUnauthenticatedWebhook === true ||
            process.env.HARNESS_ALLOW_UNAUTHENTICATED_WEBHOOKS === "1";
        if (!expectedSecret) {
            if (!allowUnauthenticated) {
                this.recordDelivery(bot.id, {
                    timestamp: this.nowIso(),
                    direction: "in",
                    ok: false,
                    statusCode: 401,
                    summary: "Webhook secret is not configured",
                });
                return failWebhook(
                    401,
                    "Webhook secret is required; configure a bot secret or opt in explicitly",
                    { botId: bot.id },
                );
            }
        } else {
            const provided = readHeaderSecret(headers);
            if (!provided || !safeTokenEquals(expectedSecret, provided)) {
                this.recordDelivery(bot.id, {
                    timestamp: this.nowIso(),
                    direction: "in",
                    ok: false,
                    statusCode: 401,
                    summary: "Invalid webhook secret",
                });
                return failWebhook(401, "Invalid webhook secret", { botId: bot.id });
            }
        }
        const extracted = extractInboundFromPayload(bot.platform, body);
        if (!extracted.externalChatId) {
            return failWebhook(400, "Missing externalChatId", { botId: bot.id });
        }
        const allowPayloadSid =
            Boolean(expectedSecret) || bot.config.allowPayloadSessionId === true;
        return this.processInboundMessage(bot, {
            externalChatId: extracted.externalChatId,
            text: extracted.text ?? "",
            ...compactObject({
                senderName: extracted.senderName,
                sessionId: allowPayloadSid ? extracted.sessionId : undefined,
            }),
        });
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
        const persona = this.getActivePersona(input.sessionId);
        const results = await Promise.all(
            targets.map((b) => this.deliverToBinding(b, text, persona)),
        );
        let sentSet = this.explicitSentBindings.get(input.sessionId);
        for (const r of results) {
            if (!r.ok) continue;
            if (!sentSet) {
                sentSet = new Set();
                this.explicitSentBindings.set(input.sessionId, sentSet);
            }
            sentSet.add(r.bindingId);
        }
        return results;
    }

    getToolRegistration(): ToolDomainRegistration {
        return {
            domain: "channel",
            capabilityHint:
                "Use `channel` to send messages to bound external channels (Telegram/Webhook), list bindings, or configure the session persona.",
            tools: [
                {
                    name: "channel",
                    description:
                        "Send messages to bound external channels, list active channel bindings, or set the session persona.",
                    tier: "deferred",
                    inputSchema: CHANNEL_TOOL_SCHEMA,
                    execute: (input, ctx) => this.handleChannelTool(input, ctx),
                },
            ],
        };
    }

    private async handleChannelTool(
        input: JsonValue,
        ctx: ToolCallContext,
    ): Promise<ToolExecutionResult> {
        const args = asObj(input);
        const sessionId = ctx.scope.sessionId;
        if (!args || !sessionId) {
            return toolError(!args ? "channel input must be an object" : "sessionId required");
        }
        const action = String(args.action ?? "");
        try {
            if (action === "send") {
                return toolJson({
                    deliveries: await this.sendMessage({
                        sessionId,
                        text: rawStr(args.text) ?? "",
                        ...compactObject({ bindingId: optStr(args.bindingId) }),
                    }),
                });
            }
            if (action === "list_bindings") {
                return toolJson({
                    bindings: this.listBindings({ sessionId }),
                    persona: this.getPersona(sessionId) ?? null,
                });
            }
            if (action === "set_persona") {
                return toolJson({
                    persona: this.upsertPersona({
                        sessionId,
                        name: rawStr(args.name) ?? "",
                        ...compactObject({
                            systemPrompt: rawStr(args.systemPrompt),
                            avatar: rawStr(args.avatar),
                        }),
                    }),
                });
            }
            return toolError(`Unsupported channel action "${action}"`);
        } catch (error) {
            return toolError(error);
        }
    }

    // ─── Internal Helpers ────────────────────────────────────────────────────

    private saveBot(
        eventKind: "bot.created" | "bot.updated",
        id: string,
        name: string,
        platform: BotPlatform,
        enabled: boolean,
        config: JsonObject,
        createdAt?: string,
    ): BotRecord {
        if (!asObj(config)) throw new Error("Bot config must be a JSON object");
        const record = this.tx(eventKind, () => {
            const now = this.nowIso();
            this.store
                .stmt(UPSERT_BOT_SQL)
                .run(
                    id,
                    name,
                    platform,
                    enabled ? 1 : 0,
                    JSON.stringify(config),
                    createdAt ?? now,
                    now,
                );
            const bot = this.getBot(id)!;
            return { result: bot, payload: { bot } };
        });
        this.reconcileTelegramBot(record);
        return record;
    }

    private queryOne<T>(
        sql: string,
        params: readonly string[],
        mapRow: (row: Record<string, unknown>) => T,
    ): T | undefined {
        const row = this.store.stmt(sql).get(...params) as Record<string, unknown> | undefined;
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
        const rows = this.store
            .stmt(`SELECT * FROM ${table} ${where} ORDER BY created_at ASC, id ASC`)
            .all(...params) as Record<string, unknown>[];
        return rows.map(mapRow);
    }

    private deleteSimple(sql: string, key: string, eventKind: string, payload: JsonValue): boolean {
        return this.tx(eventKind, () =>
            this.store.stmt(sql).run(key).changes === 0
                ? { result: false, payload: null, skipPublish: true }
                : { result: true, payload },
        );
    }

    private onBusEvent(event: ChangeEventEnvelope): void {
        if (this.closed) return;
        if (event.kind === "turn.started" || event.kind === "turn.completed") {
            const payload = asObj(event.payload);
            const thread = asObj(payload?.thread);
            const sid = optStr(thread?.sessionId) ?? optStr(payload?.sessionId);
            if (sid) this.explicitSentBindings.delete(sid);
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
            // P1-1: ALWAYS verify threads.role === "main" whenever item.threadId is present.
            if (typeof item.threadId === "string" && item.threadId.trim()) {
                const row = this.store
                    .stmt("SELECT session_id, role FROM threads WHERE id = ?")
                    .get(item.threadId) as { session_id: string; role: string } | undefined;
                if (!row || row.role !== "main") return;
                sessionId = row.session_id;
            }
            if (!sessionId) return;

            const alreadySent = this.explicitSentBindings.get(sessionId);
            const bindings = this.listBindings({ sessionId, enabled: true }).filter((b) => {
                if (b.outboundEnabled === false || b.replyMode === "explicit_only") return false;
                if ((b.replyMode ?? "fallback") === "fallback" && alreadySent?.has(b.id)) {
                    return false;
                }
                return true;
            });
            if (!bindings.length) return;
            const persona = this.getActivePersona(sessionId);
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

    private async deliverToBinding(
        binding: ChannelBinding,
        text: string,
        persona?: SessionPersona,
    ): Promise<ChannelDeliveryResult> {
        if (this.closed) return failDelivery(binding, "webhook", "Channel domain is closed");
        const bot = this.getBot(binding.botId);
        if (!bot?.enabled) {
            return failDelivery(binding, bot?.platform ?? "webhook", "Bot not found or disabled");
        }
        try {
            let statusCode: number | undefined;
            if (bot.platform === "telegram") {
                const token = resolveSecretRef(
                    readConfigStr(bot.config, ["botTokenRef", "token", "botToken"]),
                );
                if (!token) throw new Error(`Telegram bot "${bot.id}" is missing token`);
                await this.getOrCreateTelegramAdapter(bot, token).sendMessage(
                    binding.externalChatId,
                    text,
                );
            } else {
                const url = readConfigStr(bot.config, ["webhookUrl", "outboundUrl", "url"]);
                if (!url) throw new Error(`Webhook bot "${bot.id}" is missing outbound webhookUrl`);
                const safeUrl = await validateBotUrl(bot, url);
                const secret = resolveSecretRef(
                    readConfigStr(bot.config, ["secretRef", "secret", "webhookSecret"]),
                );
                const res = await this.fetchImpl(safeUrl.toString(), {
                    method: "POST",
                    redirect: "manual",
                    headers: {
                        "content-type": "application/json",
                        ...(secret ? { "x-webhook-secret": secret } : {}),
                    },
                    body: JSON.stringify(
                        compactObject({
                            botId: bot.id,
                            bindingId: binding.id,
                            sessionId: binding.sessionId,
                            externalChatId: binding.externalChatId,
                            text,
                            persona,
                            timestamp: this.nowIso(),
                        }),
                    ),
                    signal: AbortSignal.timeout(this.webhookTimeoutMs),
                });
                statusCode = res.status;
                if (res.status >= 300 && res.status < 400) {
                    throw new Error(
                        `Webhook POST returned redirect HTTP ${res.status} (redirects are blocked)`,
                    );
                }
                if (!res.ok) throw new Error(`Webhook POST failed with HTTP ${res.status}`);
            }
            this.recordDelivery(bot.id, {
                timestamp: this.nowIso(),
                direction: "out",
                ok: true,
                ...(statusCode !== undefined ? { statusCode } : {}),
                summary: `Sent to ${binding.externalChatId}: ${text.slice(0, 60)}`,
            });
            return {
                bindingId: binding.id,
                botId: bot.id,
                platform: bot.platform,
                externalChatId: binding.externalChatId,
                ok: true,
            };
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.recordDelivery(bot.id, {
                timestamp: this.nowIso(),
                direction: "out",
                ok: false,
                summary: msg,
            });
            this.reportError(error, `deliver:${bot.id}:${binding.id}`);
            return failDelivery(binding, bot.platform, msg);
        }
    }

    private async processInboundMessage(
        bot: BotRecord,
        msg: {
            readonly externalChatId: string;
            readonly text: string;
            readonly senderName?: string;
            readonly sessionId?: string;
        },
    ): Promise<WebhookHandleResult> {
        const meta = { botId: bot.id, externalChatId: msg.externalChatId };
        if (this.closed) return failWebhook(503, "Channel domain is closed", { botId: bot.id });
        const text = msg.text.trim();
        if (!text) return failWebhook(400, "Missing inbound text", { botId: bot.id });

        const allowed = Array.isArray(bot.config.allowedChatIds)
            ? (bot.config.allowedChatIds as readonly unknown[]).map(String).filter(Boolean)
            : [];
        if (allowed.length > 0 && !allowed.includes(msg.externalChatId)) {
            this.recordDelivery(bot.id, {
                timestamp: this.nowIso(),
                direction: "in",
                ok: false,
                statusCode: 403,
                summary: `Chat ${msg.externalChatId} not in allowedChatIds`,
            });
            return failWebhook(403, "Chat ID not allowed", meta);
        }
        let binding = this.findBindingByExternalChat(bot.id, msg.externalChatId);
        const boundSessionId = readConfigStr(bot.config, ["sessionId", "defaultSessionId"]);
        if (binding && boundSessionId && binding.sessionId !== boundSessionId) {
            this.store
                .stmt("UPDATE channel_bindings SET session_id = ? WHERE id = ?")
                .run(boundSessionId, binding.id);
            binding = this.getBinding(binding.id) ?? binding;
        }
        if (!binding) {
            const targetSessionId =
                msg.sessionId ??
                boundSessionId ??
                (await this.resolveOrCreateSession?.(
                    compactObject({
                        bot,
                        externalChatId: msg.externalChatId,
                        senderName: msg.senderName,
                    }) as Parameters<ChannelResolveSessionFn>[0],
                ));
            if (this.closed) return failWebhook(503, "Channel domain is closed", { botId: bot.id });
            if (!targetSessionId) {
                return failWebhook(404, "No session resolved for inbound channel message", meta);
            }
            try {
                binding = this.createBinding({
                    ...meta,
                    sessionId: targetSessionId,
                    ...compactObject({ label: msg.senderName }),
                });
            } catch (error) {
                const raced = this.findBindingByExternalChat(bot.id, msg.externalChatId);
                if (!raced) throw error;
                binding = raced;
            }
        }
        if (!binding.enabled || binding.inboundEnabled === false) {
            return failWebhook(409, "Channel binding is disabled", {
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
            });
        }
        this.recordDelivery(bot.id, {
            timestamp: this.nowIso(),
            direction: "in",
            ok: true,
            statusCode: 202,
            summary: `${msg.externalChatId}: ${text.slice(0, 60)}`,
        });
        if (this.dispatchInbound) {
            const payload = compactObject({
                ...meta,
                bindingId: binding.id,
                sessionId: binding.sessionId,
                text,
                senderName: msg.senderName,
            }) as ChannelInboundDispatchInput;
            this.fireAsync(() => this.dispatchInbound!(payload), `inbound:${bot.id}:${binding.id}`);
        }
        return {
            ok: true,
            status: 202,
            ...meta,
            bindingId: binding.id,
            sessionId: binding.sessionId,
        };
    }

    private enrichBot(bot: BotRecord): BotRecord {
        const st = this.botStats.get(bot.id);
        const hasCred =
            bot.platform === "telegram"
                ? Boolean(
                      resolveSecretRef(
                          readConfigStr(bot.config, ["botTokenRef", "token", "botToken"]),
                      ),
                  )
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
            ...(st?.recentDeliveries.length ? { recentDeliveries: [...st.recentDeliveries] } : {}),
        };
    }

    private recordDelivery(botId: string, entry: BotDeliveryRecord): void {
        const st = this.botStats.get(botId) ?? {
            messagesIn: 0,
            messagesOut: 0,
            recentDeliveries: [],
        };
        if (entry.direction === "in") st.messagesIn += 1;
        else st.messagesOut += 1;
        st.lastError = entry.ok ? undefined : entry.summary;
        st.recentDeliveries.unshift(entry);
        if (st.recentDeliveries.length > 10) st.recentDeliveries.length = 10;
        this.botStats.set(botId, st);
    }

    private pollingToken(bot: BotRecord): string | undefined {
        return bot.enabled &&
            bot.platform === "telegram" &&
            bot.config.mode !== "webhook" &&
            bot.config.polling !== false
            ? resolveSecretRef(readConfigStr(bot.config, ["botTokenRef", "token", "botToken"]))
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

    private reconcileTelegramBot(bot: BotRecord): void {
        if (bot.platform !== "telegram") return;
        const token = resolveSecretRef(
            readConfigStr(bot.config, ["botTokenRef", "token", "botToken"]),
        );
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
        if (!this.started || this.closed || !pollToken) return;

        const launch = (target: BotRecord): void => {
            const t = this.pollingToken(target);
            if (this.closed || !this.started || !t) return;
            this.getOrCreateTelegramAdapter(target, t);
            const entry = this.telegramAdapters.get(target.id);
            if (!entry || entry.pollingStarted || !entry.adapter.startPolling) return;
            entry.pollingStarted = true;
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
        return commitDomainTx(this.store, this.bus, "channel", eventKind, fn, this.nowIso);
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
const TELEGRAM_POLL_TIMEOUT_SEC = 25;
const TELEGRAM_HTTP_TIMEOUT_MS = 35_000;
const TELEGRAM_RETRY_BASE_MS = 2_000;
const TELEGRAM_RETRY_MAX_MS = 60_000;
const TELEGRAM_MAX_TEXT = 4_096;
