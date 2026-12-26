import type * as C from "@portable-devshell/harness-contracts";
import {
    asString,
    compactObj,
    constantTimeEqual,
    formatErrorMessage,
    isRecord,
} from "@portable-devshell/harness-driver-core";

import type { EffectWorker } from "./EffectWorker.js";
import type { EventStore } from "./EventStore.js";

const OUTBOUND_TIMEOUT_MS = 10_000;
const BOT_TEST_TIMEOUT_MS = 5_000;
const MAX_RECENT_DELIVERIES = 20;
const DEFAULT_TG_API_BASE = "https://api.telegram.org";
const DEFAULT_TG_POLL_SECONDS = 25;
const TG_MIN_BACKOFF_MS = 1_000;
const TG_MAX_BACKOFF_MS = 15_000;
const TG_MAX_CHARS = 3_800;
const RAW_TG_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/u;
const DEFAULT_SUBSCRIPTIONS: readonly C.BotEventSubscription[] = [
    "turn.completed",
    "approval.requested",
];
type CfgFieldTuple = readonly [string, string, string, boolean?, boolean?];
const ADAPTER_SPECS: ReadonlyArray<
    readonly [C.ChannelKind, string, string, boolean, boolean, readonly CfgFieldTuple[]]
> = [
    [
        "webhook",
        "Webhook",
        "HTTP inbound & outbound webhook adapter with shared secret verification",
        true,
        true,
        [],
    ],
    [
        "telegram",
        "Telegram Bot",
        "Telegram Bot API long-polling adapter with inline approval buttons",
        true,
        true,
        [
            ["botTokenRef", "Bot Token (env var or token)", "TELEGRAM_BOT_TOKEN", true, true],
            ["apiBaseUrl", "API Base URL (optional)", "https://api.telegram.org"],
        ],
    ],
    [
        "discord",
        "Discord Bot",
        "Discord Gateway / interactions adapter slot",
        false,
        true,
        [
            ["botTokenRef", "Bot Token (env var)", "DISCORD_BOT_TOKEN", true, true],
            ["guildId", "Guild ID", "123456789012345678"],
        ],
    ],
    [
        "feishu",
        "Feishu / Lark Bot",
        "Feishu event callback / card approval adapter slot",
        false,
        true,
        [
            ["appId", "App ID", "cli_xxxxxxxxxxxx", false, true],
            ["appSecretRef", "App Secret (env var)", "FEISHU_APP_SECRET", true, true],
        ],
    ],
    [
        "qq",
        "QQ / OneBot v11",
        "OneBot v11 WebSocket / HTTP adapter slot",
        false,
        false,
        [
            ["endpointUrl", "Endpoint URL", "ws://127.0.0.1:3001", false, true],
            ["accessTokenRef", "Access Token (env var)", "ONEBOT_ACCESS_TOKEN", true],
        ],
    ],
];
export const BUILTIN_BOT_ADAPTERS: readonly C.BotAdapterDescriptor[] = ADAPTER_SPECS.map(
    ([kind, label, description, implemented, supportsApprovals, fields]) => ({
        kind,
        label,
        description,
        implemented,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals,
        configFields: fields.map(([key, fl, placeholder, secret, required]) => ({
            key,
            label: fl,
            placeholder,
            ...(secret ? { secret: true } : {}),
            ...(required ? { required: true } : {}),
        })),
    }),
);
export interface ChannelAdapterMetrics {
    readonly messagesIn: number;
    readonly messagesOut: number;
    readonly lastActivityAt?: string;
    readonly lastError?: string;
    readonly recentDeliveries?: readonly C.BotDeliveryRecord[];
}
export interface InboundChannelMessageInput {
    readonly channelId: string;
    readonly chatId?: string;
    readonly sender?: string;
    readonly text: string;
    readonly mode?: C.InteractMode;
    readonly rawPayload?: C.JsonValue;
}
export interface InboundChannelMessageRouteResult {
    readonly handled: boolean;
    readonly threadId?: string;
    readonly bindingId?: string;
    readonly result?: C.JsonValue;
}
export interface AdapterOutboundSendResult {
    readonly ok: boolean;
    readonly targetChatId?: string;
    readonly detail: string;
}
export interface ChannelAdapterHost {
    readonly store: EventStore;
    dispatchCommand(command: C.HarnessCommand): Promise<C.JsonValue>;
    onInboundChannelMessage?(
        input: InboundChannelMessageInput,
    ): Promise<InboundChannelMessageRouteResult>;
}
export interface ChannelAdapter {
    readonly id: string;
    readonly kind: C.ChannelKind;
    readonly name: string;
    start(host: ChannelAdapterHost): Promise<void>;
    stop(): Promise<void>;
    onEvent?(envelope: C.StoredEventEnvelope): void | Promise<void>;
    sendMessage?(
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<AdapterOutboundSendResult>;
    getStatus(): C.ChannelAdapterStatus;
    getRuntimeStatus?(): C.BotRuntimeStatus;
    getMetrics?(): ChannelAdapterMetrics;
    test?(): Promise<BotTestResult>;
    handleWebhook?(
        payload: C.JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<C.JsonValue>;
}
interface AdapterDefaults {
    readonly projectId?: string;
    readonly driverInstanceId?: string;
    readonly approvalProfile?: C.ApprovalProfile;
    readonly executionMode?: C.ExecutionMode;
}
interface BaseAdapterOptions {
    readonly id: string;
    readonly name: string;
    readonly secretRef?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly defaultProjectId?: string;
    readonly defaultDriverInstanceId?: string;
    readonly defaultApprovalProfile?: C.ApprovalProfile;
    readonly defaultExecutionMode?: C.ExecutionMode;
    readonly eventSubscriptions?: readonly C.BotEventSubscription[];
    readonly fetch?: typeof fetch;
}
export interface WebhookChannelAdapterOptions extends BaseAdapterOptions {
    readonly outboundUrl?: string;
    readonly secret?: string;
}
export type BotAdapterFactory = (config: C.BotConfigRecord) => ChannelAdapter;
export interface BotTestResult {
    readonly ok: boolean;
    readonly detail: string;
    readonly status: C.BotRuntimeStatus;
}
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
export interface ChannelManagerOptions {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof fetch;
    readonly disableTelegramPolling?: boolean;
    readonly onInboundChannelMessage?: (
        input: InboundChannelMessageInput,
    ) => Promise<InboundChannelMessageRouteResult>;
}

class MetricsTracker {
    messagesIn = 0;
    messagesOut = 0;
    lastActivityAt?: string;
    lastError?: string;
    readonly deliveries: C.BotDeliveryRecord[] = [];
    record(
        direction: "in" | "out",
        ok: boolean,
        summary: string,
        statusCode?: number,
        updateActivity = true,
    ): void {
        const timestamp = new Date().toISOString();
        if (updateActivity) this.lastActivityAt = timestamp;
        if (ok) {
            if (direction === "in") this.messagesIn += 1;
            else this.messagesOut += 1;
            this.lastError = undefined;
        } else this.lastError = summary;
        this.deliveries.push({ timestamp, direction, ok, summary, ...compactObj({ statusCode }) });
        if (this.deliveries.length > MAX_RECENT_DELIVERIES)
            this.deliveries.splice(0, this.deliveries.length - MAX_RECENT_DELIVERIES);
    }
    snapshot(): ChannelAdapterMetrics {
        return {
            messagesIn: this.messagesIn,
            messagesOut: this.messagesOut,
            recentDeliveries: [...this.deliveries],
            ...compactObj({ lastActivityAt: this.lastActivityAt, lastError: this.lastError }),
        };
    }
}
const resolveSecret = (
    secret: string | undefined,
    secretRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined =>
    secret?.trim() ||
    (secretRef?.trim() ? env[secretRef.trim()]?.trim() || secretRef.trim() : undefined);
const resolveTelegramToken = (
    tokenRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined => {
    const ref = tokenRef?.trim();
    return ref ? env[ref]?.trim() || (RAW_TG_TOKEN_RE.test(ref) ? ref : undefined) : undefined;
};
const constantTimeMatch = constantTimeEqual;
async function createFallbackThread(
    host: ChannelAdapterHost,
    defaults: AdapterDefaults,
    projectIdOverride: string | undefined,
    title: string,
    label: string,
): Promise<string> {
    const projectId = projectIdOverride ?? defaults.projectId ?? host.store.listProjects()[0]?.id;
    if (!projectId) throw new Error(`No target project available for ${label}.`);
    const created = await host.dispatchCommand({
        type: "thread.create",
        projectId,
        origin: "bot",
        title,
        ...compactObj({
            driverInstanceId: defaults.driverInstanceId,
            approvalProfile: defaults.approvalProfile,
            executionMode: defaults.executionMode,
        }),
    });
    const threadId = isRecord(created)
        ? typeof created.threadId === "string"
            ? created.threadId
            : isRecord(created.thread) && typeof created.thread.id === "string"
              ? created.thread.id
              : undefined
        : undefined;
    if (!threadId) throw new Error(`Failed to create thread for ${label}.`);
    return threadId;
}
const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
    ms <= 0 || signal.aborted
        ? Promise.resolve()
        : new Promise<void>((res) => {
              const onAbort = (): void => {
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
const pickDefaults = (opts: {
    defaultProjectId?: string;
    defaultDriverInstanceId?: string;
    defaultApprovalProfile?: C.ApprovalProfile;
    defaultExecutionMode?: C.ExecutionMode;
}): AdapterDefaults =>
    compactObj({
        projectId: opts.defaultProjectId,
        driverInstanceId: opts.defaultDriverInstanceId,
        approvalProfile: opts.defaultApprovalProfile,
        executionMode: opts.defaultExecutionMode,
    });

export class WebhookChannelAdapter implements ChannelAdapter {
    readonly id: string;
    readonly kind: C.ChannelKind = "webhook";
    readonly name: string;
    readonly #outboundUrl?: string;
    readonly #secret?: string;
    readonly #defaults: AdapterDefaults;
    readonly #subs: ReadonlySet<C.BotEventSubscription>;
    readonly #fetch: typeof fetch;
    readonly #metrics = new MetricsTracker();
    #host?: ChannelAdapterHost;
    #connected = false;
    constructor(opts: WebhookChannelAdapterOptions) {
        this.id = opts.id;
        this.name = opts.name;
        this.#outboundUrl = opts.outboundUrl?.trim() || undefined;
        this.#secret = resolveSecret(opts.secret, opts.secretRef, opts.env ?? process.env);
        this.#defaults = pickDefaults(opts);
        this.#subs = new Set(opts.eventSubscriptions ?? DEFAULT_SUBSCRIPTIONS);
        this.#fetch = opts.fetch ?? globalThis.fetch;
    }
    async start(host: ChannelAdapterHost): Promise<void> {
        this.#host = host;
        this.#connected = true;
    }
    async stop(): Promise<void> {
        this.#connected = false;
        this.#host = undefined;
    }
    getMetrics = (): ChannelAdapterMetrics => this.#metrics.snapshot();
    getStatus(): C.ChannelAdapterStatus {
        return {
            id: this.id,
            kind: this.kind,
            name: this.name,
            connected: this.#connected,
            detail: this.#outboundUrl
                ? `Outbound: ${this.#outboundUrl}`
                : this.#secret
                  ? "Inbound webhook ready (authenticated)"
                  : "Inbound webhook disabled (secret unset)",
        };
    }
    #webhookHeaders = (): Record<string, string> => ({
        "content-type": "application/json",
        ...(this.#secret ? { "x-webhook-secret": this.#secret } : {}),
    });
    async test(): Promise<BotTestResult> {
        const st: C.BotRuntimeStatus = this.#connected ? "running" : "stopped";
        if (this.#outboundUrl) {
            try {
                const res = await this.#fetch(this.#outboundUrl, {
                    method: "POST",
                    headers: this.#webhookHeaders(),
                    body: JSON.stringify({
                        type: "ping",
                        channelId: this.id,
                        botName: this.name,
                        timestamp: new Date().toISOString(),
                    }),
                    signal: AbortSignal.timeout(BOT_TEST_TIMEOUT_MS),
                });
                return res.ok
                    ? {
                          ok: true,
                          detail: `Outbound webhook ping succeeded (HTTP ${res.status}).`,
                          status: st,
                      }
                    : {
                          ok: false,
                          detail: `Outbound webhook returned HTTP ${res.status}.`,
                          status: "error",
                      };
            } catch (error) {
                return {
                    ok: false,
                    detail: `Outbound webhook ping failed: ${formatErrorMessage(error)}`,
                    status: "error",
                };
            }
        }
        return this.#secret
            ? { ok: true, detail: "Inbound webhook ready (secret configured).", status: st }
            : {
                  ok: false,
                  detail: "Webhook requires a secret (secretRef) for inbound requests or an outboundUrl for outbound delivery.",
                  status: "unconfigured",
              };
    }
    async handleWebhook(
        payload: C.JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<C.JsonValue> {
        try {
            if (!this.#host) throw new Error(`Webhook adapter "${this.id}" is not started.`);
            if (!this.#secret)
                throw new Error("Webhook secret is not configured; inbound requests are disabled.");
            const provided = headers["x-webhook-secret"] ?? headers["x-harness-webhook-secret"];
            if (!provided || !constantTimeMatch(this.#secret, provided))
                throw new Error("Invalid webhook secret.");
            if (!isRecord(payload)) throw new Error("Webhook payload must be a JSON object.");
            const approvalId = asString(payload.approvalId);
            const decision = asString(payload.decision) as C.ApprovalDecision | undefined;
            if (
                approvalId &&
                [
                    "approve",
                    "approve_session",
                    "approve_rule",
                    "approve_project_rule",
                    "deny",
                ].includes(decision ?? "")
            ) {
                const res = await this.#host.dispatchCommand({
                    type: "approval.resolve",
                    approvalId,
                    decision: decision!,
                    ...compactObj({ reason: asString(payload.reason) }),
                });
                this.#metrics.record("in", true, `Resolved approval ${approvalId} (${decision})`);
                return res;
            }
            const message = asString(payload.message)?.trim();
            if (!message)
                throw new Error(
                    "Webhook payload requires 'message' or ('approvalId' + 'decision').",
                );
            let threadId = asString(payload.threadId);
            const chatId = asString(payload.chatId)?.trim() || undefined;
            const sender =
                asString(payload.from)?.trim() || asString(payload.sender)?.trim() || chatId;
            const mode = (asString(payload.mode) as C.InteractMode | undefined) ?? "followUp";
            if (!threadId && this.#host.onInboundChannelMessage) {
                const routed = await this.#host.onInboundChannelMessage({
                    channelId: this.id,
                    text: message,
                    mode,
                    rawPayload: payload,
                    ...compactObj({ chatId, sender }),
                });
                if (routed.handled) {
                    this.#metrics.record(
                        "in",
                        true,
                        `Routed bound message to thread ${routed.threadId ?? "unknown"}`,
                    );
                    return routed.result ?? { ok: true, threadId: routed.threadId ?? null };
                }
            }
            if (!threadId) {
                threadId = await createFallbackThread(
                    this.#host,
                    this.#defaults,
                    asString(payload.projectId),
                    asString(payload.title) ?? `Webhook: ${message.slice(0, 48)}`,
                    "inbound webhook",
                );
            }
            const res = await this.#host.dispatchCommand({
                type: "thread.send",
                threadId,
                message,
                mode,
            });
            this.#metrics.record("in", true, `Dispatched message to thread ${threadId}`);
            return res;
        } catch (error) {
            this.#metrics.record("in", false, formatErrorMessage(error), undefined, false);
            throw error;
        }
    }
    async sendMessage(
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<AdapterOutboundSendResult> {
        if (!this.#outboundUrl) {
            return {
                ok: false,
                detail: `Webhook channel "${this.id}" has no outboundUrl configured.`,
                ...compactObj({ targetChatId }),
            };
        }
        return await this.#postOutbound(
            {
                type: "channel.message",
                channelId: this.id,
                text,
                timestamp: new Date().toISOString(),
                ...compactObj({ chatId: targetChatId, parseMode }),
            },
            `Sent outbound message${targetChatId ? ` (${targetChatId})` : ""}`,
            targetChatId,
        );
    }
    async onEvent(envelope: C.StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#outboundUrl) return;
        const ev = envelope.event;
        if (
            ev.type === "turn.completed" &&
            this.#host?.store.listChannelBindings({
                threadId: ev.turn.threadId,
                channelId: this.id,
            }).length
        )
            return;
        const matched =
            (ev.type === "turn.completed" &&
                (this.#subs.has("turn.completed") ||
                    (ev.turn.state === "failed" && this.#subs.has("turn.failed")))) ||
            ((ev.type === "approval.requested" || ev.type === "question.requested") &&
                this.#subs.has("approval.requested"));
        if (matched)
            await this.#postOutbound(
                { channelId: this.id, seq: envelope.seq, timestamp: envelope.timestamp, event: ev },
                `Delivered ${ev.type}`,
            );
    }
    async #postOutbound(
        body: unknown,
        okSummary: string,
        targetChatId?: string,
    ): Promise<AdapterOutboundSendResult> {
        try {
            const res = await this.#fetch(this.#outboundUrl!, {
                method: "POST",
                headers: this.#webhookHeaders(),
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
            });
            if (res.ok) {
                this.#metrics.record("out", true, okSummary, res.status);
                return {
                    ok: true,
                    detail: `Delivered outbound webhook message (HTTP ${res.status}).`,
                    ...compactObj({ targetChatId }),
                };
            }
            const detail = `Outbound webhook returned HTTP ${res.status}`;
            this.#metrics.record("out", false, detail, res.status);
            return { ok: false, detail, ...compactObj({ targetChatId }) };
        } catch (error) {
            const detail = formatErrorMessage(error);
            this.#metrics.record("out", false, detail, undefined, false);
            return { ok: false, detail, ...compactObj({ targetChatId }) };
        }
    }
}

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
            if (res.ok && body?.ok) {
                return {
                    ok: true,
                    detail: body.result?.username
                        ? `@${body.result.username}`
                        : (body.result?.first_name ?? "Telegram Bot"),
                    status: this.#connected ? "running" : "stopped",
                };
            }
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
            if (chatId) {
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
            }
        } else if (ev.type === "question.requested" && this.#subs.has("approval.requested")) {
            const q = ev.question;
            const chatId = this.#resolveChat(q.threadId);
            if (chatId) {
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

interface ManagedBotRuntime {
    config?: C.BotConfigRecord;
    adapter?: ChannelAdapter;
    manual?: boolean;
    status: C.BotRuntimeStatus;
    detail?: string;
    lastError?: string;
}

export class ChannelManager {
    readonly #store: EventStore;
    readonly #effects: EffectWorker;
    readonly #runtimes = new Map<string, ManagedBotRuntime>();
    readonly #descriptors = new Map<C.ChannelKind, C.BotAdapterDescriptor>();
    readonly #factories = new Map<C.ChannelKind, BotAdapterFactory>();
    #host?: ChannelAdapterHost;
    #unsubscribeStore?: () => void;
    constructor(
        store: EventStore,
        effects: EffectWorker,
        dispatchCommand: (command: C.HarnessCommand) => Promise<C.JsonValue>,
        options: ChannelManagerOptions = {},
    ) {
        this.#store = store;
        this.#effects = effects;
        const env = options.env ?? process.env;
        const fetchImpl = options.fetch ?? globalThis.fetch;
        const disableTelegramPolling = options.disableTelegramPolling === true;
        for (const d of BUILTIN_BOT_ADAPTERS) this.#descriptors.set(d.kind, d);
        const common = (c: C.BotConfigRecord) => ({
            id: c.id,
            name: c.name,
            env,
            eventSubscriptions: c.eventSubscriptions,
            ...compactObj({
                defaultProjectId: c.defaultProjectId,
                defaultDriverInstanceId: c.defaultDriverInstanceId,
                defaultApprovalProfile: c.defaultApprovalProfile,
                defaultExecutionMode: c.defaultExecutionMode,
            }),
        });
        this.#factories.set(
            "webhook",
            (c) =>
                new WebhookChannelAdapter({
                    ...common(c),
                    fetch: fetchImpl,
                    ...compactObj({
                        outboundUrl: c.outboundUrl ?? c.config?.outboundUrl,
                        secretRef: c.secretRef ?? c.config?.secretRef,
                    }),
                }),
        );
        this.#factories.set(
            "telegram",
            (c) =>
                new TelegramChannelAdapter({
                    ...common(c),
                    fetchImpl,
                    disablePolling: disableTelegramPolling,
                    ...compactObj({
                        botTokenRef: c.config?.botTokenRef ?? c.secretRef,
                        secretRef: c.secretRef,
                        apiBaseUrl: c.config?.apiBaseUrl,
                        allowedChatIds: c.allowedChatIds,
                    }),
                }),
        );
        this.#host = {
            store,
            dispatchCommand,
            ...compactObj({ onInboundChannelMessage: options.onInboundChannelMessage }),
        };
    }
    setInboundMessageHandler(
        handler: (input: InboundChannelMessageInput) => Promise<InboundChannelMessageRouteResult>,
    ): void {
        if (this.#host) this.#host = { ...this.#host, onInboundChannelMessage: handler };
    }
    registerAdapter = (adapter: ChannelAdapter): void => {
        this.#runtimes.set(adapter.id, { adapter, manual: true, status: "stopped" });
    };
    getAdapter = (id: string): ChannelAdapter | undefined => this.#runtimes.get(id)?.adapter;
    listAdapterDescriptors = (): C.BotAdapterDescriptor[] => [...this.#descriptors.values()];
    #unimplementedDetail(kind: C.ChannelKind): string {
        const d = this.#descriptors.get(kind);
        return d
            ? `${d.label} adapter is a framework slot and not yet implemented.`
            : `Adapter kind "${kind}" is not registered.`;
    }
    #createAdapter(config: C.BotConfigRecord): ChannelAdapter | undefined {
        const d = this.#descriptors.get(config.kind);
        const f = this.#factories.get(config.kind);
        return d?.implemented && f ? f(config) : undefined;
    }
    async sendOutboundMessage(
        channelId: string,
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<C.ChannelSendResult> {
        const adapter = this.getAdapter(channelId);
        if (!adapter) {
            const cfg = this.#store.getBotConfig(channelId);
            return {
                ok: false,
                channelId,
                detail: cfg
                    ? `Channel "${channelId}" is not currently running (enabled=${cfg.enabled}).`
                    : `Channel "${channelId}" not found.`,
                ...compactObj({ targetChatId }),
            };
        }
        if (!adapter.sendMessage) {
            return {
                ok: false,
                channelId,
                detail: `Channel "${channelId}" (${adapter.kind}) does not support outbound messages.`,
                ...compactObj({ targetChatId }),
            };
        }
        const res = await adapter.sendMessage(targetChatId, text, parseMode);
        return {
            ok: res.ok,
            channelId,
            detail: res.detail,
            ...compactObj({ targetChatId: res.targetChatId ?? targetChatId }),
        };
    }
    async loadFromStore(host?: ChannelAdapterHost): Promise<void> {
        if (host) this.#host = host;
        const configs = this.#store.listBotConfigs();
        const activeIds = new Set(configs.map((c) => c.id));
        for (const [id, rt] of [...this.#runtimes.entries()]) {
            if (!rt.manual && !activeIds.has(id)) await this.removeBot(id);
        }
        for (const c of configs) await this.syncBot(c);
    }
    async syncBot(config: C.BotConfigRecord): Promise<C.BotStatusEntry> {
        await this.#runtimes
            .get(config.id)
            ?.adapter?.stop()
            .catch(() => undefined);
        const setRt = (rt: ManagedBotRuntime): C.BotStatusEntry => {
            this.#runtimes.set(config.id, rt);
            return this.#toEntry(rt, config);
        };
        const d = this.#descriptors.get(config.kind);
        const f = this.#factories.get(config.kind);
        if (!d?.implemented || !f)
            return setRt({
                config,
                status: "unconfigured",
                detail: this.#unimplementedDetail(config.kind),
            });
        if (!config.enabled) return setRt({ config, status: "stopped", detail: "Disabled" });
        try {
            const adapter = f(config);
            if (this.#host) await adapter.start(this.#host);
            const st = adapter.getStatus();
            return setRt({
                config,
                adapter,
                status: adapter.getRuntimeStatus?.() ?? (st.connected ? "running" : "stopped"),
                ...compactObj({ detail: st.detail }),
            });
        } catch (error) {
            const msg = formatErrorMessage(error);
            return setRt({ config, status: "error", detail: msg, lastError: msg });
        }
    }
    async removeBot(botId: string): Promise<void> {
        const rt = this.#runtimes.get(botId);
        if (!rt || rt.manual) return;
        await rt.adapter?.stop().catch(() => undefined);
        this.#runtimes.delete(botId);
    }
    async testBot(botId: string): Promise<BotTestResult> {
        const cfg = this.#store.getBotConfig(botId) ?? this.#runtimes.get(botId)?.config;
        if (!cfg) return { ok: false, detail: `Bot "${botId}" not found.`, status: "error" };
        if (!this.#descriptors.get(cfg.kind)?.implemented)
            return {
                ok: false,
                detail: this.#unimplementedDetail(cfg.kind),
                status: "unconfigured",
            };
        const rt = this.#runtimes.get(botId);
        const adapter = rt?.adapter ?? this.#createAdapter(cfg);
        if (adapter?.test) return await adapter.test();
        if (rt?.adapter) {
            const st = rt.adapter.getStatus();
            return {
                ok: st.connected,
                detail: st.detail ?? (st.connected ? "Connected" : "Stopped"),
                status: st.connected ? "running" : rt.status,
            };
        }
        return {
            ok: false,
            detail: rt?.lastError ?? rt?.detail ?? "Bot is not running.",
            status: rt?.status ?? "stopped",
        };
    }
    listBotStatuses(): C.BotStatusEntry[] {
        return this.#store.listBotConfigs().map((config) => {
            const rt = this.#runtimes.get(config.id);
            if (rt && !rt.manual) return this.#toEntry(rt, config);
            if (!this.#descriptors.get(config.kind)?.implemented)
                return {
                    config,
                    status: "unconfigured",
                    connected: false,
                    detail: this.#unimplementedDetail(config.kind),
                };
            return {
                config,
                status: "stopped",
                connected: false,
                detail: config.enabled ? "Not started" : "Disabled",
            };
        });
    }
    onEvent(envelope: C.StoredEventEnvelope): void {
        if (envelope.event.type === "item.delta") return;
        for (const rt of this.#runtimes.values()) {
            const adapter = rt.adapter;
            if (!adapter?.onEvent) continue;
            const fn = adapter.onEvent.bind(adapter);
            void this.#effects
                .enqueue("channel", adapter.id, async () => fn(envelope))
                .catch(() => undefined);
        }
    }
    async start(): Promise<void> {
        if (!this.#host) return;
        for (const rt of this.#runtimes.values()) {
            if (rt.manual && rt.adapter) await rt.adapter.start(this.#host);
        }
        await this.loadFromStore(this.#host);
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = this.#store.subscribe((env) => this.onEvent(env));
    }
    async stop(): Promise<void> {
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        await Promise.allSettled(
            [...this.#runtimes.values()]
                .filter((rt) => rt.adapter)
                .map(async (rt) => {
                    await rt.adapter!.stop();
                    rt.status = "stopped";
                }),
        );
    }
    listStatuses(): C.ChannelAdapterStatus[] {
        const map = new Map<string, C.ChannelAdapterStatus>();
        for (const rt of this.#runtimes.values()) {
            if (rt.manual && rt.adapter) map.set(rt.adapter.id, rt.adapter.getStatus());
        }
        for (const e of this.listBotStatuses()) {
            map.set(e.config.id, {
                id: e.config.id,
                kind: e.config.kind,
                name: e.config.name,
                connected: e.connected,
                ...compactObj({ detail: e.detail }),
            });
        }
        return [...map.values()];
    }
    async handleInboundWebhook(
        channelId: string,
        payload: C.JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<C.JsonValue> {
        const adapter = this.getAdapter(channelId);
        if (!adapter?.handleWebhook) throw new Error(`Webhook channel "${channelId}" not found.`);
        return await adapter.handleWebhook(payload, headers);
    }
    #toEntry(rt: ManagedBotRuntime, config: C.BotConfigRecord): C.BotStatusEntry {
        const st = rt.adapter?.getStatus();
        const metrics = rt.adapter?.getMetrics?.();
        const connected = st?.connected ?? false;
        const status: C.BotRuntimeStatus =
            rt.adapter?.getRuntimeStatus?.() ??
            (rt.status === "unconfigured" || rt.status === "error"
                ? rt.status
                : connected
                  ? "running"
                  : "stopped");
        return {
            config,
            status,
            connected,
            ...compactObj({
                detail: st?.detail ?? rt.detail,
                lastError: metrics?.lastError ?? rt.lastError,
                lastActivityAt: metrics?.lastActivityAt,
                messagesIn: metrics?.messagesIn,
                messagesOut: metrics?.messagesOut,
                recentDeliveries: metrics?.recentDeliveries,
            }),
        };
    }
}
