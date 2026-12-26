import { timingSafeEqual } from "node:crypto";

import type {
    ApprovalDecision,
    ApprovalProfile,
    BotAdapterDescriptor,
    BotConfigRecord,
    BotDeliveryRecord,
    BotEventSubscription,
    BotRuntimeStatus,
    BotStatusEntry,
    ChannelAdapterStatus,
    ChannelKind,
    ChannelSendResult,
    ExecutionMode,
    HarnessCommand,
    InteractMode,
    JsonValue,
    ScheduleRecord,
    StoredEventEnvelope,
} from "@portable-devshell/harness-contracts";

import type { EffectWorker } from "./EffectWorker.js";
import type { EventStore } from "./EventStore.js";

const OUTBOUND_WEBHOOK_TIMEOUT_MS = 10_000;
const BOT_TEST_TIMEOUT_MS = 5_000;
const MAX_RECENT_DELIVERIES = 20;
const DEFAULT_TELEGRAM_API_BASE_URL = "https://api.telegram.org";
const DEFAULT_TELEGRAM_POLL_TIMEOUT_SECONDS = 25;
const TELEGRAM_MIN_BACKOFF_MS = 1_000;
const TELEGRAM_MAX_BACKOFF_MS = 15_000;
const TELEGRAM_MAX_MESSAGE_CHARS = 3_800;
const RAW_TELEGRAM_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/u;

export const BUILTIN_BOT_ADAPTERS: readonly BotAdapterDescriptor[] = [
    {
        kind: "webhook",
        label: "Webhook",
        description: "HTTP inbound & outbound webhook adapter with shared secret verification",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [],
    },
    {
        kind: "telegram",
        label: "Telegram Bot",
        description: "Telegram Bot API long-polling adapter with inline approval buttons",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "botTokenRef",
                label: "Bot Token (env var or token)",
                placeholder: "TELEGRAM_BOT_TOKEN",
                secret: true,
                required: true,
            },
            {
                key: "apiBaseUrl",
                label: "API Base URL (optional)",
                placeholder: "https://api.telegram.org",
            },
        ],
    },
    {
        kind: "discord",
        label: "Discord Bot",
        description: "Discord Gateway / interactions adapter slot",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "botTokenRef",
                label: "Bot Token (env var)",
                placeholder: "DISCORD_BOT_TOKEN",
                secret: true,
                required: true,
            },
            {
                key: "guildId",
                label: "Guild ID",
                placeholder: "123456789012345678",
            },
        ],
    },
    {
        kind: "feishu",
        label: "Feishu / Lark Bot",
        description: "Feishu event callback / card approval adapter slot",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "appId",
                label: "App ID",
                placeholder: "cli_xxxxxxxxxxxx",
                required: true,
            },
            {
                key: "appSecretRef",
                label: "App Secret (env var)",
                placeholder: "FEISHU_APP_SECRET",
                secret: true,
                required: true,
            },
        ],
    },
    {
        kind: "qq",
        label: "QQ / OneBot v11",
        description: "OneBot v11 WebSocket / HTTP adapter slot",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: false,
        configFields: [
            {
                key: "endpointUrl",
                label: "Endpoint URL",
                placeholder: "ws://127.0.0.1:3001",
                required: true,
            },
            {
                key: "accessTokenRef",
                label: "Access Token (env var)",
                placeholder: "ONEBOT_ACCESS_TOKEN",
                secret: true,
            },
        ],
    },
];

export interface ChannelAdapterMetrics {
    readonly messagesIn: number;
    readonly messagesOut: number;
    readonly lastActivityAt?: string;
    readonly lastError?: string;
    readonly recentDeliveries?: readonly BotDeliveryRecord[];
}

export interface InboundChannelMessageInput {
    readonly channelId: string;
    readonly chatId?: string;
    readonly sender?: string;
    readonly text: string;
    readonly mode?: InteractMode;
    readonly rawPayload?: JsonValue;
}

export interface InboundChannelMessageRouteResult {
    readonly handled: boolean;
    readonly threadId?: string;
    readonly bindingId?: string;
    readonly result?: JsonValue;
}

export interface AdapterOutboundSendResult {
    readonly ok: boolean;
    readonly targetChatId?: string;
    readonly detail: string;
}

export interface ChannelAdapterHost {
    readonly store: EventStore;
    dispatchCommand(command: HarnessCommand): Promise<JsonValue>;
    onInboundChannelMessage?(
        input: InboundChannelMessageInput,
    ): Promise<InboundChannelMessageRouteResult>;
}

export interface ChannelAdapter {
    readonly id: string;
    readonly kind: ChannelKind;
    readonly name: string;
    start(host: ChannelAdapterHost): Promise<void>;
    stop(): Promise<void>;
    onEvent?(envelope: StoredEventEnvelope): void | Promise<void>;
    sendMessage?(
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<AdapterOutboundSendResult>;
    getStatus(): ChannelAdapterStatus;
    getRuntimeStatus?(): BotRuntimeStatus;
    getMetrics?(): ChannelAdapterMetrics;
    test?(): Promise<BotTestResult>;
    handleWebhook?(
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue>;
}

export interface WebhookChannelAdapterOptions {
    readonly id: string;
    readonly name: string;
    readonly outboundUrl?: string;
    readonly secret?: string;
    readonly secretRef?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly defaultProjectId?: string;
    readonly defaultDriverInstanceId?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly eventSubscriptions?: readonly BotEventSubscription[];
    readonly fetch?: typeof fetch;
}

export type BotAdapterFactory = (config: BotConfigRecord) => ChannelAdapter;

export interface BotTestResult {
    readonly ok: boolean;
    readonly detail: string;
    readonly status: BotRuntimeStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function resolveSecretValue(
    secret: string | undefined,
    secretRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    if (secret && secret.trim().length > 0) {
        return secret.trim();
    }
    const ref = secretRef?.trim();
    if (!ref) {
        return undefined;
    }
    const fromEnv = env[ref];
    if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
        return fromEnv.trim();
    }
    return ref;
}

function constantTimeSecretMatch(expected: string, provided: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function formatErrorMessage(error: unknown): string {
    return error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : String(error);
}

function pushDeliveryRecord(ring: BotDeliveryRecord[], record: BotDeliveryRecord): void {
    ring.push(record);
    if (ring.length > MAX_RECENT_DELIVERIES) {
        ring.splice(0, ring.length - MAX_RECENT_DELIVERIES);
    }
}

function resolveTelegramToken(
    tokenRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined {
    const ref = tokenRef?.trim();
    if (!ref) return undefined;
    const fromEnv = env[ref];
    if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
        return fromEnv.trim();
    }
    if (RAW_TELEGRAM_TOKEN_PATTERN.test(ref)) {
        return ref;
    }
    return undefined;
}

function normalizeTelegramApiBaseUrl(rawUrl?: string): string {
    const trimmed = rawUrl?.trim().replace(/\/+$/u, "");
    return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_TELEGRAM_API_BASE_URL;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) {
        return Promise.resolve();
    }
    return new Promise<void>((resolveSleep) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            resolveSleep();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolveSleep();
        }, ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function extractCreatedThreadId(created: JsonValue): string | undefined {
    if (isRecord(created) && typeof created.threadId === "string") {
        return created.threadId;
    }
    if (isRecord(created) && isRecord(created.thread) && typeof created.thread.id === "string") {
        return created.thread.id;
    }
    return undefined;
}

const DEFAULT_WEBHOOK_EVENT_SUBSCRIPTIONS: readonly BotEventSubscription[] = [
    "turn.completed",
    "approval.requested",
];

export class WebhookChannelAdapter implements ChannelAdapter {
    readonly id: string;
    readonly kind: ChannelKind = "webhook";
    readonly name: string;

    readonly #outboundUrl?: string;
    readonly #secret?: string;
    readonly #defaultProjectId?: string;
    readonly #defaultDriverInstanceId?: string;
    readonly #defaultApprovalProfile?: ApprovalProfile;
    readonly #defaultExecutionMode?: ExecutionMode;
    readonly #eventSubscriptions: ReadonlySet<BotEventSubscription>;
    readonly #fetch: typeof fetch;
    #host?: ChannelAdapterHost;
    #connected = false;
    #messagesIn = 0;
    #messagesOut = 0;
    #lastActivityAt?: string;
    #lastError?: string;
    readonly #recentDeliveries: BotDeliveryRecord[] = [];

    constructor(options: WebhookChannelAdapterOptions) {
        this.id = options.id;
        this.name = options.name;
        this.#outboundUrl =
            options.outboundUrl && options.outboundUrl.trim().length > 0
                ? options.outboundUrl.trim()
                : undefined;
        this.#secret = resolveSecretValue(
            options.secret,
            options.secretRef,
            options.env ?? process.env,
        );
        this.#defaultProjectId = options.defaultProjectId;
        this.#defaultDriverInstanceId = options.defaultDriverInstanceId;
        this.#defaultApprovalProfile = options.defaultApprovalProfile;
        this.#defaultExecutionMode = options.defaultExecutionMode;
        this.#eventSubscriptions = new Set(
            options.eventSubscriptions ?? DEFAULT_WEBHOOK_EVENT_SUBSCRIPTIONS,
        );
        this.#fetch = options.fetch ?? globalThis.fetch;
    }

    async start(host: ChannelAdapterHost): Promise<void> {
        this.#host = host;
        this.#connected = true;
    }

    async stop(): Promise<void> {
        this.#connected = false;
        this.#host = undefined;
    }

    getStatus(): ChannelAdapterStatus {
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

    getMetrics(): ChannelAdapterMetrics {
        return {
            messagesIn: this.#messagesIn,
            messagesOut: this.#messagesOut,
            ...(this.#lastActivityAt !== undefined ? { lastActivityAt: this.#lastActivityAt } : {}),
            ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
            recentDeliveries: [...this.#recentDeliveries],
        };
    }

    async handleWebhook(
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue> {
        try {
            if (!this.#host) {
                throw new Error(`Webhook adapter "${this.id}" is not started.`);
            }
            // Fail closed when no secret is configured (B-1: prevents unauthenticated CSRF/RCE)
            if (!this.#secret) {
                throw new Error("Webhook secret is not configured; inbound requests are disabled.");
            }
            const provided = headers["x-webhook-secret"] ?? headers["x-harness-webhook-secret"];
            if (!provided || !constantTimeSecretMatch(this.#secret, provided)) {
                throw new Error("Invalid webhook secret.");
            }
            if (!isRecord(payload)) {
                throw new Error("Webhook payload must be a JSON object.");
            }

            const approvalId = asString(payload.approvalId);
            const decision = asString(payload.decision) as ApprovalDecision | undefined;
            if (
                approvalId &&
                (decision === "approve" ||
                    decision === "approve_session" ||
                    decision === "approve_rule" ||
                    decision === "approve_project_rule" ||
                    decision === "deny")
            ) {
                const res = await this.#host.dispatchCommand({
                    type: "approval.resolve",
                    approvalId,
                    decision,
                    ...(asString(payload.reason) !== undefined
                        ? { reason: asString(payload.reason) }
                        : {}),
                });
                const timestamp = new Date().toISOString();
                this.#messagesIn += 1;
                this.#lastActivityAt = timestamp;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "in",
                    ok: true,
                    summary: `Resolved approval ${approvalId} (${decision})`,
                });
                return res;
            }

            const message = asString(payload.message)?.trim();
            if (!message) {
                throw new Error(
                    "Webhook payload requires 'message' or ('approvalId' + 'decision').",
                );
            }

            let threadId = asString(payload.threadId);
            const inboundChatId = asString(payload.chatId)?.trim() || undefined;
            const inboundSender =
                asString(payload.from)?.trim() || asString(payload.sender)?.trim() || inboundChatId;
            const mode = (asString(payload.mode) as InteractMode | undefined) ?? "followUp";

            // Session-first routing: check SessionChannelBindings before legacy fallback
            if (!threadId && this.#host.onInboundChannelMessage) {
                const routed = await this.#host.onInboundChannelMessage({
                    channelId: this.id,
                    ...(inboundChatId !== undefined ? { chatId: inboundChatId } : {}),
                    ...(inboundSender !== undefined ? { sender: inboundSender } : {}),
                    text: message,
                    mode,
                    rawPayload: payload,
                });
                if (routed.handled) {
                    const timestamp = new Date().toISOString();
                    this.#messagesIn += 1;
                    this.#lastActivityAt = timestamp;
                    this.#lastError = undefined;
                    pushDeliveryRecord(this.#recentDeliveries, {
                        timestamp,
                        direction: "in",
                        ok: true,
                        summary: `Routed bound message to thread ${routed.threadId ?? "unknown"}`,
                    });
                    return routed.result ?? { ok: true, threadId: routed.threadId ?? null };
                }
            }

            if (!threadId) {
                const projectId =
                    asString(payload.projectId) ??
                    this.#defaultProjectId ??
                    this.#host.store.listProjects()[0]?.id;
                if (!projectId) {
                    throw new Error("No target project available for inbound webhook.");
                }
                const created = await this.#host.dispatchCommand({
                    type: "thread.create",
                    projectId,
                    origin: "bot",
                    title: asString(payload.title) ?? `Webhook: ${message.slice(0, 48)}`,
                    ...(this.#defaultDriverInstanceId !== undefined
                        ? { driverInstanceId: this.#defaultDriverInstanceId }
                        : {}),
                    ...(this.#defaultApprovalProfile !== undefined
                        ? { approvalProfile: this.#defaultApprovalProfile }
                        : {}),
                    ...(this.#defaultExecutionMode !== undefined
                        ? { executionMode: this.#defaultExecutionMode }
                        : {}),
                });
                if (isRecord(created) && typeof created.threadId === "string") {
                    threadId = created.threadId;
                } else if (
                    isRecord(created) &&
                    isRecord(created.thread) &&
                    typeof created.thread.id === "string"
                ) {
                    threadId = created.thread.id;
                } else {
                    throw new Error("Failed to create thread for inbound webhook.");
                }
            }

            const res = await this.#host.dispatchCommand({
                type: "thread.send",
                threadId,
                message,
                mode,
            });
            const timestamp = new Date().toISOString();
            this.#messagesIn += 1;
            this.#lastActivityAt = timestamp;
            this.#lastError = undefined;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp,
                direction: "in",
                ok: true,
                summary: `Dispatched message to thread ${threadId}`,
            });
            return res;
        } catch (error: unknown) {
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "in",
                ok: false,
                summary: errMessage,
            });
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
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                detail: `Webhook channel "${this.id}" has no outboundUrl configured.`,
            };
        }
        try {
            const response = await this.#fetch(this.#outboundUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(this.#secret ? { "x-webhook-secret": this.#secret } : {}),
                },
                body: JSON.stringify({
                    type: "channel.message",
                    channelId: this.id,
                    ...(targetChatId !== undefined ? { chatId: targetChatId } : {}),
                    text,
                    ...(parseMode !== undefined ? { parseMode } : {}),
                    timestamp: new Date().toISOString(),
                }),
                signal: AbortSignal.timeout(OUTBOUND_WEBHOOK_TIMEOUT_MS),
            });
            const timestamp = new Date().toISOString();
            this.#lastActivityAt = timestamp;
            if (response.ok) {
                this.#messagesOut += 1;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "out",
                    ok: true,
                    summary: `Sent outbound message${targetChatId ? ` (${targetChatId})` : ""}`,
                    statusCode: response.status,
                });
                return {
                    ok: true,
                    ...(targetChatId !== undefined ? { targetChatId } : {}),
                    detail: `Delivered outbound webhook message (HTTP ${response.status}).`,
                };
            }
            const detail = `Outbound webhook returned HTTP ${response.status}`;
            this.#lastError = detail;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp,
                direction: "out",
                ok: false,
                summary: detail,
                statusCode: response.status,
            });
            return {
                ok: false,
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                detail,
            };
        } catch (error: unknown) {
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "out",
                ok: false,
                summary: errMessage,
            });
            return {
                ok: false,
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                detail: errMessage,
            };
        }
    }

    async onEvent(envelope: StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#outboundUrl) return;
        const event = envelope.event;
        // Session-first bindings own turn.completed reply semantics (avoid duplicate auto-send)
        if (
            event.type === "turn.completed" &&
            this.#host &&
            this.#host.store.listChannelBindings({
                threadId: event.turn.threadId,
                channelId: this.id,
            }).length > 0
        ) {
            return;
        }
        const matched =
            (event.type === "turn.completed" &&
                (this.#eventSubscriptions.has("turn.completed") ||
                    (event.turn.state === "failed" &&
                        this.#eventSubscriptions.has("turn.failed")))) ||
            ((event.type === "approval.requested" || event.type === "question.requested") &&
                this.#eventSubscriptions.has("approval.requested")) ||
            (event.type === "schedules.updated" &&
                this.#eventSubscriptions.has("schedule.triggered"));
        if (!matched) {
            return;
        }
        try {
            const response = await this.#fetch(this.#outboundUrl, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    ...(this.#secret ? { "x-webhook-secret": this.#secret } : {}),
                },
                body: JSON.stringify({
                    channelId: this.id,
                    seq: envelope.seq,
                    timestamp: envelope.timestamp,
                    event,
                }),
                signal: AbortSignal.timeout(OUTBOUND_WEBHOOK_TIMEOUT_MS),
            });
            const timestamp = new Date().toISOString();
            this.#lastActivityAt = timestamp;
            if (response.ok) {
                this.#messagesOut += 1;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "out",
                    ok: true,
                    summary: `Delivered ${event.type}`,
                    statusCode: response.status,
                });
            } else {
                const detail = `Outbound webhook returned HTTP ${response.status}`;
                this.#lastError = detail;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "out",
                    ok: false,
                    summary: detail,
                    statusCode: response.status,
                });
            }
        } catch (error: unknown) {
            // Outbound webhook delivery failures must never crash the daemon.
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "out",
                ok: false,
                summary: errMessage,
            });
        }
    }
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

export interface TelegramChannelAdapterOptions {
    readonly id: string;
    readonly name: string;
    readonly botTokenRef?: string;
    readonly secretRef?: string;
    readonly apiBaseUrl?: string;
    readonly allowedChatIds?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly defaultProjectId?: string;
    readonly defaultDriverInstanceId?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly eventSubscriptions?: readonly BotEventSubscription[];
    readonly fetchImpl?: typeof fetch;
    readonly fetch?: typeof fetch;
    readonly disablePolling?: boolean;
    readonly pollTimeoutSeconds?: number;
}

export class TelegramChannelAdapter implements ChannelAdapter {
    readonly id: string;
    readonly kind: ChannelKind = "telegram";
    readonly name: string;

    readonly #token?: string;
    readonly #apiBaseUrl: string;
    readonly #allowedChatIdList: readonly string[];
    readonly #allowedChatIds: ReadonlySet<string>;
    readonly #defaultProjectId?: string;
    readonly #defaultDriverInstanceId?: string;
    readonly #defaultApprovalProfile?: ApprovalProfile;
    readonly #defaultExecutionMode?: ExecutionMode;
    readonly #eventSubscriptions: ReadonlySet<BotEventSubscription>;
    readonly #fetch: typeof fetch;
    readonly #disablePolling: boolean;
    readonly #pollTimeoutSeconds: number;

    readonly #chatToThread = new Map<string, string>();
    readonly #threadToChat = new Map<string, string>();
    readonly #recentDeliveries: BotDeliveryRecord[] = [];

    #host?: ChannelAdapterHost;
    #connected = false;
    #runtimeStatus: BotRuntimeStatus = "stopped";
    #detail?: string;
    #abortController?: AbortController;
    #pollPromise?: Promise<void>;
    #updateOffset = 0;
    #messagesIn = 0;
    #messagesOut = 0;
    #lastActivityAt?: string;
    #lastError?: string;

    constructor(options: TelegramChannelAdapterOptions) {
        this.id = options.id;
        this.name = options.name;
        const env = options.env ?? process.env;
        this.#token = resolveTelegramToken(options.botTokenRef ?? options.secretRef, env);
        this.#apiBaseUrl = normalizeTelegramApiBaseUrl(options.apiBaseUrl);
        this.#allowedChatIdList = (options.allowedChatIds ?? [])
            .map((id) => id.trim())
            .filter((id) => id.length > 0);
        this.#allowedChatIds = new Set(this.#allowedChatIdList);
        this.#defaultProjectId = options.defaultProjectId;
        this.#defaultDriverInstanceId = options.defaultDriverInstanceId;
        this.#defaultApprovalProfile = options.defaultApprovalProfile;
        this.#defaultExecutionMode = options.defaultExecutionMode;
        this.#eventSubscriptions = new Set(
            options.eventSubscriptions ?? DEFAULT_WEBHOOK_EVENT_SUBSCRIPTIONS,
        );
        this.#fetch = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
        this.#disablePolling = options.disablePolling === true;
        this.#pollTimeoutSeconds =
            options.pollTimeoutSeconds ?? DEFAULT_TELEGRAM_POLL_TIMEOUT_SECONDS;
        if (!this.#token) {
            this.#runtimeStatus = "unconfigured";
            this.#detail = "Telegram bot token is not configured.";
        }
    }

    getMappedThreadId(chatId: string): string | undefined {
        return this.#chatToThread.get(chatId);
    }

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
            this.#abortController?.abort();
            const controller = new AbortController();
            this.#abortController = controller;
            this.#pollPromise = this.#runPollLoop(controller.signal).catch(() => undefined);
        }
    }

    async stop(): Promise<void> {
        this.#connected = false;
        if (this.#runtimeStatus === "running") {
            this.#runtimeStatus = "stopped";
            this.#detail = "Stopped";
        }
        this.#abortController?.abort();
        this.#abortController = undefined;
        const pending = this.#pollPromise;
        this.#pollPromise = undefined;
        if (pending) {
            await pending.catch(() => undefined);
        }
        this.#host = undefined;
    }

    getStatus(): ChannelAdapterStatus {
        return {
            id: this.id,
            kind: this.kind,
            name: this.name,
            connected: this.#connected,
            ...(this.#detail !== undefined ? { detail: this.#detail } : {}),
        };
    }

    getRuntimeStatus(): BotRuntimeStatus {
        return this.#runtimeStatus;
    }

    getMetrics(): ChannelAdapterMetrics {
        return {
            messagesIn: this.#messagesIn,
            messagesOut: this.#messagesOut,
            ...(this.#lastActivityAt !== undefined ? { lastActivityAt: this.#lastActivityAt } : {}),
            ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
            recentDeliveries: [...this.#recentDeliveries],
        };
    }

    async test(): Promise<BotTestResult> {
        if (!this.#token) {
            return {
                ok: false,
                detail: "Telegram bot token is not configured (set botTokenRef or env var).",
                status: "unconfigured",
            };
        }
        try {
            const response = await this.#fetch(`${this.#apiBaseUrl}/bot${this.#token}/getMe`, {
                method: "GET",
                signal: AbortSignal.timeout(BOT_TEST_TIMEOUT_MS),
            });
            const body = (await response.json().catch(() => undefined)) as
                | {
                      ok?: boolean;
                      result?: { username?: string; first_name?: string };
                      description?: string;
                  }
                | undefined;
            if (response.ok && body?.ok) {
                const username = body.result?.username
                    ? `@${body.result.username}`
                    : (body.result?.first_name ?? "Telegram Bot");
                return {
                    ok: true,
                    detail: username,
                    status: this.#connected ? "running" : "stopped",
                };
            }
            const errText = body?.description ?? `Telegram API returned HTTP ${response.status}`;
            return {
                ok: false,
                detail: errText,
                status: "error",
            };
        } catch (error: unknown) {
            return {
                ok: false,
                detail: formatErrorMessage(error),
                status: "error",
            };
        }
    }

    async handleTelegramUpdate(update: TelegramUpdate): Promise<void> {
        if (!this.#host) {
            return;
        }
        if (update.callback_query) {
            await this.#handleCallbackQuery(update.callback_query);
            return;
        }
        if (update.message) {
            await this.#handleMessage(update.message);
        }
    }

    async sendMessage(
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<AdapterOutboundSendResult> {
        const chatId = targetChatId?.trim() || this.#allowedChatIdList[0];
        if (!chatId) {
            return {
                ok: false,
                detail: `No target chatId available for Telegram channel "${this.id}".`,
            };
        }
        if (!this.#token) {
            return {
                ok: false,
                targetChatId: chatId,
                detail: "Telegram bot token is not configured.",
            };
        }
        const clipped =
            text.length > TELEGRAM_MAX_MESSAGE_CHARS
                ? `${text.slice(0, TELEGRAM_MAX_MESSAGE_CHARS)}...`
                : text;
        const ok = await this.#sendTelegramMessage(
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
                : (this.#lastError ?? `Failed to send Telegram message to chat ${chatId}.`),
        };
    }

    async onEvent(envelope: StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#token) return;
        const event = envelope.event;

        if (event.type === "turn.completed") {
            // Session-first bindings own turn.completed reply semantics (avoid duplicate auto-send)
            if (
                this.#host &&
                this.#host.store.listChannelBindings({
                    threadId: event.turn.threadId,
                    channelId: this.id,
                }).length > 0
            ) {
                return;
            }
            const isFailed = event.turn.state === "failed";
            const subscribed = isFailed
                ? this.#eventSubscriptions.has("turn.failed") ||
                  this.#eventSubscriptions.has("turn.completed")
                : this.#eventSubscriptions.has("turn.completed");
            if (!subscribed) return;

            const threadId = event.turn.threadId;
            const chatId = this.#resolveOutboundChatId(threadId);
            if (!chatId) return;

            let text: string;
            if (isFailed) {
                text = `Turn failed (${threadId}): ${event.turn.error ?? "unknown error"}`;
            } else {
                const items = this.#host?.store.listItems(threadId) ?? [];
                let replyText: string | undefined;
                for (let i = items.length - 1; i >= 0; i -= 1) {
                    const item = items[i];
                    if (
                        item.kind === "assistant_message" &&
                        item.turnId === event.turn.id &&
                        item.text.trim().length > 0
                    ) {
                        replyText = item.text.trim();
                        break;
                    }
                }
                text = replyText ?? `Turn completed (${threadId})`;
            }
            if (text.length > TELEGRAM_MAX_MESSAGE_CHARS) {
                text = `${text.slice(0, TELEGRAM_MAX_MESSAGE_CHARS)}...`;
            }
            await this.#sendTelegramMessage(chatId, text, undefined, `Sent ${event.type}`);
            return;
        }

        if (event.type === "approval.requested") {
            if (!this.#eventSubscriptions.has("approval.requested")) return;
            const approval = event.approval;
            const chatId = this.#resolveOutboundChatId(approval.threadId);
            if (!chatId) return;

            const text = [
                `Approval requested for ${approval.toolName}`,
                approval.summary,
                `ID: ${approval.id}`,
            ].join("\n");
            const replyMarkup = {
                inline_keyboard: [
                    [
                        { text: "✅ Approve", callback_data: `approve:${approval.id}` },
                        { text: "✅ Session", callback_data: `approve_session:${approval.id}` },
                        { text: "❌ Deny", callback_data: `deny:${approval.id}` },
                    ],
                ],
            };
            await this.#sendTelegramMessage(
                chatId,
                text,
                replyMarkup,
                `Sent approval request ${approval.id}`,
            );
            return;
        }

        if (event.type === "question.requested") {
            if (!this.#eventSubscriptions.has("approval.requested")) return;
            const question = event.question;
            const chatId = this.#resolveOutboundChatId(question.threadId);
            if (!chatId) return;

            const optionLines =
                question.options && question.options.length > 0
                    ? question.options.map((opt) => `- ${opt.label} (${opt.id})`)
                    : [];
            const text = [
                question.header ? `Question (${question.header})` : "Question from agent",
                question.prompt,
                ...optionLines,
                `ID: ${question.id}`,
            ].join("\n");
            await this.#sendTelegramMessage(
                chatId,
                text,
                undefined,
                `Sent question request ${question.id}`,
            );
            return;
        }

        if (event.type === "schedules.updated") {
            if (!this.#eventSubscriptions.has("schedule.triggered")) return;
            const chatId = this.#allowedChatIdList[0];
            if (!chatId) return;
            const recent = [...event.schedules]
                .filter((s) => s.lastRunAt !== undefined)
                .sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? ""))[0];
            const text = recent ? `Schedule triggered: ${recent.name}` : "Schedule triggered";
            await this.#sendTelegramMessage(chatId, text, undefined, "Sent schedule.triggered");
        }
    }

    #isChatAllowed(chatId: string): boolean {
        if (this.#allowedChatIds.size === 0) return true;
        return this.#allowedChatIds.has(chatId);
    }

    #resolveOutboundChatId(threadId: string): string | undefined {
        return this.#threadToChat.get(threadId) ?? this.#allowedChatIdList[0];
    }

    async #handleCallbackQuery(cq: TelegramCallbackQuery): Promise<void> {
        if (!this.#host) return;
        const chatId = cq.message?.chat?.id !== undefined ? String(cq.message.chat.id) : undefined;
        if (chatId !== undefined && !this.#isChatAllowed(chatId)) {
            const summary = `Rejected callback_query from unauthorized chat ${chatId}`;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "in",
                ok: false,
                summary,
            });
            await this.#answerCallbackQuery(cq.id, "Unauthorized chat");
            return;
        }

        const data = cq.data?.trim() ?? "";
        const match = /^(approve|approve_session|deny):(.+)$/u.exec(data);
        if (!match) {
            await this.#answerCallbackQuery(cq.id, "Unsupported action");
            return;
        }
        const decision = match[1] as ApprovalDecision;
        const approvalId = match[2].trim();

        try {
            await this.#host.dispatchCommand({
                type: "approval.resolve",
                approvalId,
                decision,
            });
            const timestamp = new Date().toISOString();
            this.#messagesIn += 1;
            this.#lastActivityAt = timestamp;
            this.#lastError = undefined;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp,
                direction: "in",
                ok: true,
                summary: `Resolved approval ${approvalId} (${decision})`,
            });
            await this.#answerCallbackQuery(cq.id, decision === "deny" ? "Denied" : "Approved");
        } catch (error: unknown) {
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "in",
                ok: false,
                summary: errMessage,
            });
            await this.#answerCallbackQuery(cq.id, `Failed: ${errMessage.slice(0, 120)}`);
        }
    }

    async #handleMessage(msg: TelegramMessage): Promise<void> {
        if (!this.#host) return;
        const chatId = msg.chat?.id !== undefined ? String(msg.chat.id) : undefined;
        const text = msg.text?.trim();
        if (!chatId || !text) return;

        if (!this.#isChatAllowed(chatId)) {
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "in",
                ok: false,
                summary: `Rejected message from unauthorized chat ${chatId}`,
            });
            return;
        }

        try {
            if (/^\/new(?:@\S+)?$/iu.test(text)) {
                const prevThread = this.#chatToThread.get(chatId);
                this.#chatToThread.delete(chatId);
                if (prevThread) {
                    this.#threadToChat.delete(prevThread);
                }
                const timestamp = new Date().toISOString();
                this.#messagesIn += 1;
                this.#lastActivityAt = timestamp;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "in",
                    ok: true,
                    summary: `Reset session for chat ${chatId} (/new)`,
                });
                await this.#sendTelegramMessage(
                    chatId,
                    "Started a fresh session for this chat.",
                    undefined,
                    "Replied to /new",
                );
                return;
            }

            if (/^\/status(?:@\S+)?$/iu.test(text)) {
                const mappedThreadId = this.#chatToThread.get(chatId);
                const thread = mappedThreadId
                    ? this.#host.store.getThread(mappedThreadId)
                    : undefined;
                const statusText = thread
                    ? `Thread: ${thread.id} (${thread.runState})`
                    : "No active session for this chat. Send a message to start one.";
                const timestamp = new Date().toISOString();
                this.#messagesIn += 1;
                this.#lastActivityAt = timestamp;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "in",
                    ok: true,
                    summary: `Handled /status for chat ${chatId}`,
                });
                await this.#sendTelegramMessage(
                    chatId,
                    statusText,
                    undefined,
                    "Replied to /status",
                );
                return;
            }

            const approvalCmdMatch = /^\/(approve_session|approve|deny)(?:@\S+)?\s+(\S+)$/iu.exec(
                text,
            );
            if (approvalCmdMatch) {
                const decision = approvalCmdMatch[1].toLowerCase() as ApprovalDecision;
                const approvalId = approvalCmdMatch[2].trim();
                await this.#host.dispatchCommand({
                    type: "approval.resolve",
                    approvalId,
                    decision,
                });
                const timestamp = new Date().toISOString();
                this.#messagesIn += 1;
                this.#lastActivityAt = timestamp;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "in",
                    ok: true,
                    summary: `Resolved approval ${approvalId} (${decision}) via command`,
                });
                await this.#sendTelegramMessage(
                    chatId,
                    `Approval ${approvalId}: ${decision}`,
                    undefined,
                    `Replied to /${decision}`,
                );
                return;
            }

            // Session-first routing: check SessionChannelBindings before legacy #chatToThread fallback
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
                    const timestamp = new Date().toISOString();
                    this.#messagesIn += 1;
                    this.#lastActivityAt = timestamp;
                    this.#lastError = undefined;
                    pushDeliveryRecord(this.#recentDeliveries, {
                        timestamp,
                        direction: "in",
                        ok: true,
                        summary: `Routed message from chat ${chatId} to bound thread ${routed.threadId ?? "unknown"}`,
                    });
                    return;
                }
            }

            let threadId = this.#chatToThread.get(chatId);
            if (threadId) {
                const existing = this.#host.store.getThread(threadId);
                if (!existing || existing.lifecycle !== "alive") {
                    this.#chatToThread.delete(chatId);
                    this.#threadToChat.delete(threadId);
                    threadId = undefined;
                }
            }

            if (!threadId) {
                const projectId = this.#defaultProjectId ?? this.#host.store.listProjects()[0]?.id;
                if (!projectId) {
                    throw new Error("No target project available for Telegram bot.");
                }
                const created = await this.#host.dispatchCommand({
                    type: "thread.create",
                    projectId,
                    origin: "bot",
                    title: `Telegram (${chatId}): ${text.slice(0, 48)}`,
                    ...(this.#defaultDriverInstanceId !== undefined
                        ? { driverInstanceId: this.#defaultDriverInstanceId }
                        : {}),
                    ...(this.#defaultApprovalProfile !== undefined
                        ? { approvalProfile: this.#defaultApprovalProfile }
                        : {}),
                    ...(this.#defaultExecutionMode !== undefined
                        ? { executionMode: this.#defaultExecutionMode }
                        : {}),
                });
                threadId = extractCreatedThreadId(created);
                if (!threadId) {
                    throw new Error("Failed to create thread for Telegram message.");
                }
                this.#chatToThread.set(chatId, threadId);
                this.#threadToChat.set(threadId, chatId);
            }

            await this.#host.dispatchCommand({
                type: "thread.send",
                threadId,
                message: text,
                mode: "followUp",
            });
            const timestamp = new Date().toISOString();
            this.#messagesIn += 1;
            this.#lastActivityAt = timestamp;
            this.#lastError = undefined;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp,
                direction: "in",
                ok: true,
                summary: `Dispatched message from chat ${chatId} to thread ${threadId}`,
            });
        } catch (error: unknown) {
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "in",
                ok: false,
                summary: errMessage,
            });
        }
    }

    async #sendTelegramMessage(
        chatId: string,
        text: string,
        replyMarkup?: Record<string, unknown>,
        summaryLabel = "Sent Telegram message",
        parseMode?: "plain" | "markdown",
    ): Promise<boolean> {
        if (!this.#token) return false;
        try {
            const response = await this.#fetch(
                `${this.#apiBaseUrl}/bot${this.#token}/sendMessage`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        chat_id: chatId,
                        text,
                        ...(parseMode === "markdown" ? { parse_mode: "Markdown" } : {}),
                        ...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
                    }),
                    signal: AbortSignal.timeout(OUTBOUND_WEBHOOK_TIMEOUT_MS),
                },
            );
            const timestamp = new Date().toISOString();
            this.#lastActivityAt = timestamp;
            if (response.ok) {
                this.#messagesOut += 1;
                this.#lastError = undefined;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "out",
                    ok: true,
                    summary: `${summaryLabel} (chat ${chatId})`,
                    statusCode: response.status,
                });
                return true;
            } else {
                const detail = `Telegram sendMessage returned HTTP ${response.status}`;
                this.#lastError = detail;
                pushDeliveryRecord(this.#recentDeliveries, {
                    timestamp,
                    direction: "out",
                    ok: false,
                    summary: detail,
                    statusCode: response.status,
                });
                return false;
            }
        } catch (error: unknown) {
            const errMessage = formatErrorMessage(error);
            this.#lastError = errMessage;
            pushDeliveryRecord(this.#recentDeliveries, {
                timestamp: new Date().toISOString(),
                direction: "out",
                ok: false,
                summary: errMessage,
            });
            return false;
        }
    }

    async #answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
        if (!this.#token) return;
        try {
            await this.#fetch(`${this.#apiBaseUrl}/bot${this.#token}/answerCallbackQuery`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    callback_query_id: callbackQueryId,
                    ...(text !== undefined ? { text } : {}),
                }),
                signal: AbortSignal.timeout(BOT_TEST_TIMEOUT_MS),
            });
        } catch {
            // Best-effort callback query acknowledgement
        }
    }

    async #runPollLoop(signal: AbortSignal): Promise<void> {
        let backoffMs = TELEGRAM_MIN_BACKOFF_MS;
        while (!signal.aborted && this.#connected && this.#token) {
            try {
                const url = `${this.#apiBaseUrl}/bot${this.#token}/getUpdates?timeout=${this.#pollTimeoutSeconds}&offset=${this.#updateOffset}`;
                const response = await this.#fetch(url, {
                    method: "GET",
                    signal,
                });
                if (signal.aborted) break;
                if (!response.ok) {
                    this.#lastError = `Telegram getUpdates returned HTTP ${response.status}`;
                    await sleepWithAbort(backoffMs, signal);
                    backoffMs = Math.min(backoffMs * 2, TELEGRAM_MAX_BACKOFF_MS);
                    continue;
                }
                const payload = (await response.json().catch(() => undefined)) as
                    { ok?: boolean; result?: TelegramUpdate[]; description?: string } | undefined;
                if (!payload?.ok || !Array.isArray(payload.result)) {
                    this.#lastError =
                        payload?.description ?? "Invalid Telegram getUpdates response";
                    await sleepWithAbort(backoffMs, signal);
                    backoffMs = Math.min(backoffMs * 2, TELEGRAM_MAX_BACKOFF_MS);
                    continue;
                }
                backoffMs = TELEGRAM_MIN_BACKOFF_MS;
                for (const update of payload.result) {
                    if (typeof update.update_id === "number") {
                        this.#updateOffset = Math.max(this.#updateOffset, update.update_id + 1);
                    }
                    try {
                        await this.handleTelegramUpdate(update);
                    } catch {
                        // Isolate per-update errors
                    }
                }
            } catch (error: unknown) {
                if (signal.aborted) break;
                this.#lastError = formatErrorMessage(error);
                await sleepWithAbort(backoffMs, signal);
                backoffMs = Math.min(backoffMs * 2, TELEGRAM_MAX_BACKOFF_MS);
            }
        }
    }
}

export class BotAdapterRegistry {
    readonly #descriptors = new Map<ChannelKind, BotAdapterDescriptor>();
    readonly #factories = new Map<ChannelKind, BotAdapterFactory>();
    readonly #env: Readonly<Record<string, string | undefined>>;
    readonly #fetch: typeof fetch;
    readonly #disableTelegramPolling: boolean;

    constructor(
        options: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly fetch?: typeof fetch;
            readonly disableTelegramPolling?: boolean;
        } = {},
    ) {
        this.#env = options.env ?? process.env;
        this.#fetch = options.fetch ?? globalThis.fetch;
        this.#disableTelegramPolling = options.disableTelegramPolling === true;

        for (const descriptor of BUILTIN_BOT_ADAPTERS) {
            this.#descriptors.set(descriptor.kind, descriptor);
        }

        const webhookDescriptor = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "webhook")!;
        this.register(webhookDescriptor, (config) => {
            const outboundUrl = config.outboundUrl ?? config.config?.outboundUrl;
            const secretRef = config.secretRef ?? config.config?.secretRef;
            return new WebhookChannelAdapter({
                id: config.id,
                name: config.name,
                ...(outboundUrl !== undefined ? { outboundUrl } : {}),
                ...(secretRef !== undefined ? { secretRef } : {}),
                env: this.#env,
                ...(config.defaultProjectId !== undefined
                    ? { defaultProjectId: config.defaultProjectId }
                    : {}),
                ...(config.defaultDriverInstanceId !== undefined
                    ? { defaultDriverInstanceId: config.defaultDriverInstanceId }
                    : {}),
                ...(config.defaultApprovalProfile !== undefined
                    ? { defaultApprovalProfile: config.defaultApprovalProfile }
                    : {}),
                ...(config.defaultExecutionMode !== undefined
                    ? { defaultExecutionMode: config.defaultExecutionMode }
                    : {}),
                eventSubscriptions: config.eventSubscriptions,
                fetch: this.#fetch,
            });
        });

        const telegramDescriptor = BUILTIN_BOT_ADAPTERS.find((d) => d.kind === "telegram")!;
        this.register(telegramDescriptor, (config) => {
            const botTokenRef = config.config?.botTokenRef ?? config.secretRef;
            const apiBaseUrl = config.config?.apiBaseUrl;
            return new TelegramChannelAdapter({
                id: config.id,
                name: config.name,
                ...(botTokenRef !== undefined ? { botTokenRef } : {}),
                ...(config.secretRef !== undefined ? { secretRef: config.secretRef } : {}),
                ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
                ...(config.allowedChatIds !== undefined
                    ? { allowedChatIds: config.allowedChatIds }
                    : {}),
                env: this.#env,
                ...(config.defaultProjectId !== undefined
                    ? { defaultProjectId: config.defaultProjectId }
                    : {}),
                ...(config.defaultDriverInstanceId !== undefined
                    ? { defaultDriverInstanceId: config.defaultDriverInstanceId }
                    : {}),
                ...(config.defaultApprovalProfile !== undefined
                    ? { defaultApprovalProfile: config.defaultApprovalProfile }
                    : {}),
                ...(config.defaultExecutionMode !== undefined
                    ? { defaultExecutionMode: config.defaultExecutionMode }
                    : {}),
                eventSubscriptions: config.eventSubscriptions,
                fetchImpl: this.#fetch,
                disablePolling: this.#disableTelegramPolling,
            });
        });
    }

    register(descriptor: BotAdapterDescriptor, factory?: BotAdapterFactory): void {
        this.#descriptors.set(descriptor.kind, descriptor);
        if (factory) {
            this.#factories.set(descriptor.kind, factory);
        } else {
            this.#factories.delete(descriptor.kind);
        }
    }

    getDescriptor(kind: ChannelKind): BotAdapterDescriptor | undefined {
        return this.#descriptors.get(kind);
    }

    getFactory(kind: ChannelKind): BotAdapterFactory | undefined {
        return this.#factories.get(kind);
    }

    createAdapter(config: BotConfigRecord): ChannelAdapter | undefined {
        const descriptor = this.#descriptors.get(config.kind);
        const factory = this.#factories.get(config.kind);
        if (!descriptor?.implemented || !factory) {
            return undefined;
        }
        return factory(config);
    }

    listDescriptors(): BotAdapterDescriptor[] {
        return [...this.#descriptors.values()];
    }
}

function matchCronField(expr: string, value: number): boolean {
    const trimmed = expr.trim();
    if (trimmed === "*") return true;
    for (const part of trimmed.split(",")) {
        const piece = part.trim();
        if (piece.startsWith("*/")) {
            const step = Number.parseInt(piece.slice(2), 10);
            if (Number.isInteger(step) && step > 0 && value % step === 0) {
                return true;
            }
            continue;
        }
        const rangeMatch = /^(\d+)-(\d+)$/u.exec(piece);
        if (rangeMatch) {
            const start = Number.parseInt(rangeMatch[1], 10);
            const end = Number.parseInt(rangeMatch[2], 10);
            if (value >= start && value <= end) return true;
            continue;
        }
        const exact = Number.parseInt(piece, 10);
        if (Number.isInteger(exact) && exact === value) {
            return true;
        }
    }
    return false;
}

export function isScheduleDue(schedule: ScheduleRecord, now: Date): boolean {
    if (!schedule.enabled) return false;
    const expr = schedule.cronExpr.trim();

    const intervalMatch = /^@every\s+(\d+)(s|m|h)$/iu.exec(expr);
    if (intervalMatch) {
        const amount = Number.parseInt(intervalMatch[1], 10);
        const unit = intervalMatch[2].toLowerCase();
        const intervalMs =
            unit === "s" ? amount * 1000 : unit === "m" ? amount * 60_000 : amount * 3_600_000;
        if (!schedule.lastRunAt) return true;
        const lastMs = Date.parse(schedule.lastRunAt);
        return Number.isNaN(lastMs) || now.getTime() - lastMs >= intervalMs;
    }

    const parts = expr.split(/\s+/u);
    if (parts.length !== 5) return false;

    const matches =
        matchCronField(parts[0], now.getMinutes()) &&
        matchCronField(parts[1], now.getHours()) &&
        matchCronField(parts[2], now.getDate()) &&
        matchCronField(parts[3], now.getMonth() + 1) &&
        matchCronField(parts[4], now.getDay());

    if (!matches) return false;
    if (!schedule.lastRunAt) return true;
    const last = new Date(schedule.lastRunAt);
    return (
        last.getFullYear() !== now.getFullYear() ||
        last.getMonth() !== now.getMonth() ||
        last.getDate() !== now.getDate() ||
        last.getHours() !== now.getHours() ||
        last.getMinutes() !== now.getMinutes()
    );
}

export interface ScheduleRunnerOptions {
    readonly tickIntervalMs?: number;
    readonly autoStartTimer?: boolean;
}

export class ScheduleRunner {
    readonly #store: EventStore;
    readonly #dispatchCommand: (command: HarnessCommand) => Promise<JsonValue>;
    readonly #tickIntervalMs: number;
    readonly #autoStartTimer: boolean;
    #timer?: ReturnType<typeof setInterval>;
    #ticking = false;

    constructor(
        store: EventStore,
        dispatchCommand: (command: HarnessCommand) => Promise<JsonValue>,
        options: ScheduleRunnerOptions = {},
    ) {
        this.#store = store;
        this.#dispatchCommand = dispatchCommand;
        this.#tickIntervalMs = options.tickIntervalMs ?? 30_000;
        this.#autoStartTimer = options.autoStartTimer ?? true;
    }

    start(): void {
        if (!this.#autoStartTimer || this.#timer) return;
        this.#timer = setInterval(() => {
            void this.tick(new Date());
        }, this.#tickIntervalMs);
        this.#timer.unref();
    }

    stop(): void {
        if (this.#timer) {
            clearInterval(this.#timer);
            this.#timer = undefined;
        }
    }

    async tick(now = new Date()): Promise<string[]> {
        if (this.#ticking) {
            return [];
        }
        this.#ticking = true;
        try {
            const triggered: string[] = [];
            for (const schedule of this.#store.listSchedules()) {
                if (isScheduleDue(schedule, now)) {
                    try {
                        await this.triggerSchedule(schedule.id);
                        triggered.push(schedule.id);
                    } catch {
                        // Schedule errors are isolated per schedule entry.
                    }
                }
            }
            return triggered;
        } finally {
            this.#ticking = false;
        }
    }

    async triggerSchedule(scheduleId: string): Promise<JsonValue> {
        const schedule = this.#store.getSchedule(scheduleId);
        if (!schedule) {
            throw new Error(`Schedule "${scheduleId}" not found.`);
        }

        let threadId = schedule.reuseThreadId;
        if (threadId) {
            const existing = this.#store.getThread(threadId);
            if (!existing || existing.lifecycle !== "alive") {
                threadId = undefined;
            }
        }

        if (!threadId) {
            const created = await this.#dispatchCommand({
                type: "thread.create",
                projectId: schedule.projectId,
                origin: "schedule",
                title: `[Schedule] ${schedule.name}`,
                ...(schedule.driverInstanceId !== undefined
                    ? { driverInstanceId: schedule.driverInstanceId }
                    : {}),
            });
            if (isRecord(created) && typeof created.threadId === "string") {
                threadId = created.threadId;
            } else {
                throw new Error(`Failed to create thread for schedule "${scheduleId}".`);
            }
        }

        this.#store.updateScheduleLastRun(schedule.id, new Date().toISOString());
        this.#store.appendEvent({
            type: "schedules.updated",
            schedules: this.#store.listSchedules(),
        });
        const sendResult = await this.#dispatchCommand({
            type: "thread.send",
            threadId,
            message: schedule.prompt,
            mode: "followUp",
        });

        return {
            scheduleId: schedule.id,
            threadId,
            sendResult,
        };
    }
}

export interface ChannelManagerOptions extends ScheduleRunnerOptions {
    readonly registry?: BotAdapterRegistry;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof fetch;
    readonly disableTelegramPolling?: boolean;
    readonly onInboundChannelMessage?: (
        input: InboundChannelMessageInput,
    ) => Promise<InboundChannelMessageRouteResult>;
}

interface ManagedBotRuntime {
    config: BotConfigRecord;
    adapter?: ChannelAdapter;
    status: BotRuntimeStatus;
    detail?: string;
    lastError?: string;
}

export class ChannelManager {
    readonly #store: EventStore;
    readonly #effects: EffectWorker;
    readonly #adapters = new Map<string, ChannelAdapter>();
    readonly #botRuntimes = new Map<string, ManagedBotRuntime>();
    readonly #registry: BotAdapterRegistry;
    readonly #env: Readonly<Record<string, string | undefined>>;
    readonly #fetch: typeof fetch;
    readonly #scheduleRunner: ScheduleRunner;
    #host?: ChannelAdapterHost;
    #unsubscribeStore?: () => void;

    constructor(
        store: EventStore,
        effects: EffectWorker,
        dispatchCommand: (command: HarnessCommand) => Promise<JsonValue>,
        options: ChannelManagerOptions = {},
    ) {
        this.#store = store;
        this.#effects = effects;
        this.#env = options.env ?? process.env;
        this.#fetch = options.fetch ?? globalThis.fetch;
        this.#registry =
            options.registry ??
            new BotAdapterRegistry({
                env: this.#env,
                fetch: this.#fetch,
                ...(options.disableTelegramPolling !== undefined
                    ? { disableTelegramPolling: options.disableTelegramPolling }
                    : {}),
            });
        this.#scheduleRunner = new ScheduleRunner(store, dispatchCommand, options);
        this.#host = {
            store,
            dispatchCommand,
            ...(options.onInboundChannelMessage !== undefined
                ? { onInboundChannelMessage: options.onInboundChannelMessage }
                : {}),
        };
    }

    setInboundMessageHandler(
        handler: (input: InboundChannelMessageInput) => Promise<InboundChannelMessageRouteResult>,
    ): void {
        if (this.#host) {
            this.#host = {
                ...this.#host,
                onInboundChannelMessage: handler,
            };
        }
    }

    async sendOutboundMessage(
        channelId: string,
        targetChatId: string | undefined,
        text: string,
        parseMode?: "plain" | "markdown",
    ): Promise<ChannelSendResult> {
        const adapter = this.getAdapter(channelId);
        if (!adapter) {
            const config = this.#store.getBotConfig(channelId);
            return {
                ok: false,
                channelId,
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                detail: config
                    ? `Channel "${channelId}" is not currently running (enabled=${config.enabled}).`
                    : `Channel "${channelId}" not found.`,
            };
        }
        if (!adapter.sendMessage) {
            return {
                ok: false,
                channelId,
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                detail: `Channel "${channelId}" (${adapter.kind}) does not support outbound messages.`,
            };
        }
        const res = await adapter.sendMessage(targetChatId, text, parseMode);
        return {
            ok: res.ok,
            channelId,
            ...(res.targetChatId !== undefined
                ? { targetChatId: res.targetChatId }
                : targetChatId !== undefined
                  ? { targetChatId }
                  : {}),
            detail: res.detail,
        };
    }

    get registry(): BotAdapterRegistry {
        return this.#registry;
    }

    registerAdapter(adapter: ChannelAdapter): void {
        this.#adapters.set(adapter.id, adapter);
    }

    register(adapter: ChannelAdapter): void {
        this.registerAdapter(adapter);
    }

    getAdapter(id: string): ChannelAdapter | undefined {
        return this.#botRuntimes.get(id)?.adapter ?? this.#adapters.get(id);
    }

    async loadFromStore(host?: ChannelAdapterHost): Promise<void> {
        if (host) {
            this.#host = host;
        }
        const configs = this.#store.listBotConfigs();
        const activeIds = new Set(configs.map((config) => config.id));

        for (const existingId of [...this.#botRuntimes.keys()]) {
            if (!activeIds.has(existingId)) {
                await this.removeBot(existingId);
            }
        }

        for (const config of configs) {
            await this.syncBot(config);
        }
    }

    async syncBot(config: BotConfigRecord): Promise<BotStatusEntry> {
        const previous = this.#botRuntimes.get(config.id);
        if (previous?.adapter) {
            await previous.adapter.stop().catch(() => undefined);
        }

        const descriptor = this.#registry.getDescriptor(config.kind);
        const factory = this.#registry.getFactory(config.kind);

        if (!descriptor || !descriptor.implemented || !factory) {
            const detail = descriptor
                ? `${descriptor.label} adapter is a framework slot and not yet implemented.`
                : `Adapter kind "${config.kind}" is not registered.`;
            const runtime: ManagedBotRuntime = {
                config,
                status: "unconfigured",
                detail,
            };
            this.#botRuntimes.set(config.id, runtime);
            return this.#toBotStatusEntry(runtime);
        }

        if (!config.enabled) {
            const runtime: ManagedBotRuntime = {
                config,
                status: "stopped",
                detail: "Disabled",
            };
            this.#botRuntimes.set(config.id, runtime);
            return this.#toBotStatusEntry(runtime);
        }

        try {
            const adapter = factory(config);
            if (this.#host) {
                await adapter.start(this.#host);
            }
            const adapterStatus = adapter.getStatus();
            const runtimeStatus: BotRuntimeStatus =
                adapter.getRuntimeStatus?.() ?? (adapterStatus.connected ? "running" : "stopped");
            const runtime: ManagedBotRuntime = {
                config,
                adapter,
                status: runtimeStatus,
                detail: adapterStatus.detail,
            };
            this.#botRuntimes.set(config.id, runtime);
            return this.#toBotStatusEntry(runtime);
        } catch (error: unknown) {
            const message = formatErrorMessage(error);
            const runtime: ManagedBotRuntime = {
                config,
                status: "error",
                detail: message,
                lastError: message,
            };
            this.#botRuntimes.set(config.id, runtime);
            return this.#toBotStatusEntry(runtime);
        }
    }

    async removeBot(botId: string): Promise<void> {
        const existing = this.#botRuntimes.get(botId);
        if (!existing) return;
        if (existing.adapter) {
            await existing.adapter.stop().catch(() => undefined);
        }
        this.#botRuntimes.delete(botId);
    }

    async testBot(botId: string): Promise<BotTestResult> {
        const config = this.#store.getBotConfig(botId) ?? this.#botRuntimes.get(botId)?.config;
        if (!config) {
            return {
                ok: false,
                detail: `Bot "${botId}" not found.`,
                status: "error",
            };
        }

        const descriptor = this.#registry.getDescriptor(config.kind);
        if (!descriptor || !descriptor.implemented) {
            return {
                ok: false,
                detail: descriptor
                    ? `${descriptor.label} adapter is a framework slot and not yet implemented.`
                    : `Adapter kind "${config.kind}" is not registered.`,
                status: "unconfigured",
            };
        }

        const runtime = this.#botRuntimes.get(botId);
        if (config.kind === "webhook") {
            const outboundUrl = (config.outboundUrl ?? config.config?.outboundUrl)?.trim();
            const secret = resolveSecretValue(
                undefined,
                config.secretRef ?? config.config?.secretRef,
                this.#env,
            );

            if (outboundUrl && outboundUrl.length > 0) {
                try {
                    const response = await this.#fetch(outboundUrl, {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            ...(secret ? { "x-webhook-secret": secret } : {}),
                        },
                        body: JSON.stringify({
                            type: "ping",
                            channelId: config.id,
                            botName: config.name,
                            timestamp: new Date().toISOString(),
                        }),
                        signal: AbortSignal.timeout(BOT_TEST_TIMEOUT_MS),
                    });
                    const baseStatus: BotRuntimeStatus =
                        runtime?.status ?? (config.enabled ? "running" : "stopped");
                    if (response.ok) {
                        return {
                            ok: true,
                            detail: `Outbound webhook ping succeeded (HTTP ${response.status}).`,
                            status: baseStatus,
                        };
                    }
                    return {
                        ok: false,
                        detail: `Outbound webhook returned HTTP ${response.status}.`,
                        status: "error",
                    };
                } catch (error: unknown) {
                    return {
                        ok: false,
                        detail: `Outbound webhook ping failed: ${formatErrorMessage(error)}`,
                        status: "error",
                    };
                }
            }

            if (secret) {
                return {
                    ok: true,
                    detail: "Inbound webhook ready (secret configured).",
                    status: runtime?.status ?? (config.enabled ? "running" : "stopped"),
                };
            }

            return {
                ok: false,
                detail: "Webhook requires a secret (secretRef) for inbound requests or an outboundUrl for outbound delivery.",
                status: "unconfigured",
            };
        }

        if (runtime?.adapter?.test) {
            return await runtime.adapter.test();
        }

        if (config.kind === "telegram") {
            const tempAdapter = new TelegramChannelAdapter({
                id: config.id,
                name: config.name,
                ...(config.config?.botTokenRef !== undefined
                    ? { botTokenRef: config.config.botTokenRef }
                    : {}),
                ...(config.secretRef !== undefined ? { secretRef: config.secretRef } : {}),
                ...(config.config?.apiBaseUrl !== undefined
                    ? { apiBaseUrl: config.config.apiBaseUrl }
                    : {}),
                env: this.#env,
                fetchImpl: this.#fetch,
                disablePolling: true,
            });
            return await tempAdapter.test();
        }

        if (runtime?.adapter) {
            const adapterStatus = runtime.adapter.getStatus();
            return {
                ok: adapterStatus.connected,
                detail: adapterStatus.detail ?? (adapterStatus.connected ? "Connected" : "Stopped"),
                status: adapterStatus.connected ? "running" : runtime.status,
            };
        }

        return {
            ok: false,
            detail: runtime?.lastError ?? runtime?.detail ?? "Bot is not running.",
            status: runtime?.status ?? (config.enabled ? "stopped" : "stopped"),
        };
    }

    listBotStatuses(): BotStatusEntry[] {
        const configs = this.#store.listBotConfigs();
        return configs.map((config) => {
            const runtime = this.#botRuntimes.get(config.id);
            if (runtime) {
                return this.#toBotStatusEntry({ ...runtime, config });
            }
            const descriptor = this.#registry.getDescriptor(config.kind);
            if (!descriptor || !descriptor.implemented) {
                return {
                    config,
                    status: "unconfigured",
                    connected: false,
                    detail: descriptor
                        ? `${descriptor.label} adapter is a framework slot and not yet implemented.`
                        : `Adapter kind "${config.kind}" is not registered.`,
                };
            }
            return {
                config,
                status: "stopped",
                connected: false,
                detail: config.enabled ? "Not started" : "Disabled",
            };
        });
    }

    listAdapterDescriptors(): BotAdapterDescriptor[] {
        return this.#registry.listDescriptors();
    }

    onEvent(envelope: StoredEventEnvelope): void {
        // Avoid flooding the channel lane with high-frequency streaming item deltas (B-10)
        if (envelope.event.type === "item.delta") {
            return;
        }
        const seenIds = new Set<string>();
        const dispatchTo = (adapter: ChannelAdapter): void => {
            if (seenIds.has(adapter.id) || !adapter.onEvent) return;
            seenIds.add(adapter.id);
            const listener = adapter.onEvent.bind(adapter);
            void this.#effects
                .enqueue("channel", adapter.id, async () => {
                    await listener(envelope);
                })
                .catch(() => undefined);
        };

        for (const runtime of this.#botRuntimes.values()) {
            if (runtime.adapter) {
                dispatchTo(runtime.adapter);
            }
        }
        for (const adapter of this.#adapters.values()) {
            dispatchTo(adapter);
        }
    }

    async start(): Promise<void> {
        if (!this.#host) return;
        for (const adapter of this.#adapters.values()) {
            await adapter.start(this.#host);
        }
        await this.loadFromStore(this.#host);
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = this.#store.subscribe((envelope) => {
            this.onEvent(envelope);
        });
        this.#scheduleRunner.start();
    }

    async startAll(): Promise<void> {
        await this.start();
    }

    async stop(): Promise<void> {
        this.#scheduleRunner.stop();
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        const stopPromises: Promise<unknown>[] = [
            ...[...this.#adapters.values()].map(async (adapter) => adapter.stop()),
            ...[...this.#botRuntimes.values()]
                .filter((runtime) => runtime.adapter !== undefined)
                .map(async (runtime) => {
                    await runtime.adapter!.stop();
                    runtime.status = "stopped";
                }),
        ];
        await Promise.allSettled(stopPromises);
    }

    async stopAll(): Promise<void> {
        await this.stop();
    }

    listStatuses(): ChannelAdapterStatus[] {
        const statuses = new Map<string, ChannelAdapterStatus>();
        for (const adapter of this.#adapters.values()) {
            statuses.set(adapter.id, adapter.getStatus());
        }
        for (const entry of this.listBotStatuses()) {
            statuses.set(entry.config.id, {
                id: entry.config.id,
                kind: entry.config.kind,
                name: entry.config.name,
                connected: entry.connected,
                ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
            });
        }
        return [...statuses.values()];
    }

    async handleInboundWebhook(
        channelId: string,
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue> {
        const adapter = this.getAdapter(channelId);
        if (!adapter || !adapter.handleWebhook) {
            throw new Error(`Webhook channel "${channelId}" not found.`);
        }
        return await adapter.handleWebhook(payload, headers);
    }

    async handleWebhook(
        channelId: string,
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue> {
        return await this.handleInboundWebhook(channelId, payload, headers);
    }

    async triggerSchedule(scheduleId: string): Promise<JsonValue> {
        return await this.#scheduleRunner.triggerSchedule(scheduleId);
    }

    #toBotStatusEntry(runtime: ManagedBotRuntime): BotStatusEntry {
        const adapterStatus = runtime.adapter?.getStatus();
        const adapterRuntimeStatus = runtime.adapter?.getRuntimeStatus?.();
        const metrics = runtime.adapter?.getMetrics?.();
        const connected = adapterStatus?.connected ?? false;
        const status: BotRuntimeStatus =
            adapterRuntimeStatus ??
            (runtime.status === "unconfigured" || runtime.status === "error"
                ? runtime.status
                : connected
                  ? "running"
                  : "stopped");
        const detail = adapterStatus?.detail ?? runtime.detail;
        const lastError = metrics?.lastError ?? runtime.lastError;
        return {
            config: runtime.config,
            status,
            connected,
            ...(detail !== undefined ? { detail } : {}),
            ...(lastError !== undefined ? { lastError } : {}),
            ...(metrics?.lastActivityAt !== undefined
                ? { lastActivityAt: metrics.lastActivityAt }
                : {}),
            ...(metrics !== undefined ? { messagesIn: metrics.messagesIn } : {}),
            ...(metrics !== undefined ? { messagesOut: metrics.messagesOut } : {}),
            ...(metrics?.recentDeliveries !== undefined
                ? { recentDeliveries: metrics.recentDeliveries }
                : {}),
        };
    }
}
