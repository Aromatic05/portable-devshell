import { timingSafeEqual } from "node:crypto";

import type {
    ApprovalDecision,
    ApprovalProfile,
    BotAdapterDescriptor,
    BotConfigRecord,
    BotEventSubscription,
    BotRuntimeStatus,
    BotStatusEntry,
    ChannelAdapterStatus,
    ChannelKind,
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

export const BUILTIN_BOT_ADAPTERS: readonly BotAdapterDescriptor[] = [
    {
        kind: "webhook",
        label: "Webhook",
        description: "HTTP inbound & outbound webhook adapter with shared secret verification",
        implemented: true,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "outboundUrl",
                label: "Outbound URL",
                placeholder: "https://example.com/harness-webhook",
            },
            {
                key: "secretRef",
                label: "Secret (env var or value)",
                placeholder: "HARNESS_WEBHOOK_SECRET",
                secret: true,
                required: true,
            },
        ],
    },
    {
        kind: "telegram",
        label: "Telegram Bot",
        description: "Bot API long-polling / webhook adapter slot",
        implemented: false,
        supportsInbound: true,
        supportsOutbound: true,
        supportsApprovals: true,
        configFields: [
            {
                key: "botTokenRef",
                label: "Bot Token (env var)",
                placeholder: "TELEGRAM_BOT_TOKEN",
                secret: true,
                required: true,
            },
            {
                key: "allowedChatIds",
                label: "Allowed Chat IDs",
                placeholder: "123456789,-100987654321",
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
}

export interface ChannelAdapterHost {
    readonly store: EventStore;
    dispatchCommand(command: HarnessCommand): Promise<JsonValue>;
}

export interface ChannelAdapter {
    readonly id: string;
    readonly kind: ChannelKind;
    readonly name: string;
    start(host: ChannelAdapterHost): Promise<void>;
    stop(): Promise<void>;
    onEvent?(envelope: StoredEventEnvelope): void | Promise<void>;
    getStatus(): ChannelAdapterStatus;
    getMetrics?(): ChannelAdapterMetrics;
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
                this.#messagesIn += 1;
                this.#lastActivityAt = new Date().toISOString();
                this.#lastError = undefined;
                return res;
            }

            const message = asString(payload.message)?.trim();
            if (!message) {
                throw new Error(
                    "Webhook payload requires 'message' or ('approvalId' + 'decision').",
                );
            }

            let threadId = asString(payload.threadId);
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

            const mode = (asString(payload.mode) as InteractMode | undefined) ?? "followUp";
            const res = await this.#host.dispatchCommand({
                type: "thread.send",
                threadId,
                message,
                mode,
            });
            this.#messagesIn += 1;
            this.#lastActivityAt = new Date().toISOString();
            this.#lastError = undefined;
            return res;
        } catch (error: unknown) {
            this.#lastError = formatErrorMessage(error);
            throw error;
        }
    }

    async onEvent(envelope: StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#outboundUrl) return;
        const event = envelope.event;
        const matched =
            (event.type === "turn.completed" &&
                (this.#eventSubscriptions.has("turn.completed") ||
                    (event.turn.state === "failed" &&
                        this.#eventSubscriptions.has("turn.failed")))) ||
            (event.type === "approval.requested" &&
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
            this.#lastActivityAt = new Date().toISOString();
            if (response.ok) {
                this.#messagesOut += 1;
                this.#lastError = undefined;
            } else {
                this.#lastError = `Outbound webhook returned HTTP ${response.status}`;
            }
        } catch (error: unknown) {
            // Outbound webhook delivery failures must never crash the daemon.
            this.#lastError = formatErrorMessage(error);
        }
    }
}

export class BotAdapterRegistry {
    readonly #descriptors = new Map<ChannelKind, BotAdapterDescriptor>();
    readonly #factories = new Map<ChannelKind, BotAdapterFactory>();
    readonly #env: Readonly<Record<string, string | undefined>>;
    readonly #fetch: typeof fetch;

    constructor(
        options: {
            readonly env?: Readonly<Record<string, string | undefined>>;
            readonly fetch?: typeof fetch;
        } = {},
    ) {
        this.#env = options.env ?? process.env;
        this.#fetch = options.fetch ?? globalThis.fetch;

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
            });
        this.#scheduleRunner = new ScheduleRunner(store, dispatchCommand, options);
        this.#host = { store, dispatchCommand };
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
            const runtime: ManagedBotRuntime = {
                config,
                adapter,
                status: adapterStatus.connected ? "running" : "stopped",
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
        const metrics = runtime.adapter?.getMetrics?.();
        const connected = adapterStatus?.connected ?? false;
        const status: BotRuntimeStatus =
            runtime.status === "unconfigured" || runtime.status === "error"
                ? runtime.status
                : connected
                  ? "running"
                  : "stopped";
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
        };
    }
}
