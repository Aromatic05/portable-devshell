import { timingSafeEqual } from "node:crypto";

import type {
    ApprovalDecision,
    ChannelAdapterStatus,
    ChannelKind,
    HarnessCommand,
    InteractMode,
    JsonValue,
    ScheduleRecord,
    StoredEventEnvelope,
} from "@portable-devshell/harness-contracts";

import type { EffectWorker } from "./EffectWorker.js";
import type { EventStore } from "./EventStore.js";

const OUTBOUND_WEBHOOK_TIMEOUT_MS = 10_000;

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
    readonly defaultProjectId?: string;
    readonly fetch?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function constantTimeSecretMatch(expected: string, provided: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(provided, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

export class WebhookChannelAdapter implements ChannelAdapter {
    readonly id: string;
    readonly kind: ChannelKind = "webhook";
    readonly name: string;

    readonly #outboundUrl?: string;
    readonly #secret?: string;
    readonly #defaultProjectId?: string;
    readonly #fetch: typeof fetch;
    #host?: ChannelAdapterHost;
    #connected = false;

    constructor(options: WebhookChannelAdapterOptions) {
        this.id = options.id;
        this.name = options.name;
        this.#outboundUrl = options.outboundUrl;
        this.#secret =
            options.secret && options.secret.trim().length > 0 ? options.secret.trim() : undefined;
        this.#defaultProjectId = options.defaultProjectId;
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

    async handleWebhook(
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue> {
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
            return await this.#host.dispatchCommand({
                type: "approval.resolve",
                approvalId,
                decision,
                ...(asString(payload.reason) !== undefined
                    ? { reason: asString(payload.reason) }
                    : {}),
            });
        }

        const message = asString(payload.message)?.trim();
        if (!message) {
            throw new Error("Webhook payload requires 'message' or ('approvalId' + 'decision').");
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
        return await this.#host.dispatchCommand({
            type: "thread.send",
            threadId,
            message,
            mode,
        });
    }

    async onEvent(envelope: StoredEventEnvelope): Promise<void> {
        if (!this.#connected || !this.#outboundUrl) return;
        const event = envelope.event;
        if (event.type !== "turn.completed" && event.type !== "approval.requested") {
            return;
        }
        try {
            await this.#fetch(this.#outboundUrl, {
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
        } catch {
            // Outbound webhook delivery failures must never crash the daemon.
        }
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

export class ChannelManager {
    readonly #store: EventStore;
    readonly #effects: EffectWorker;
    readonly #adapters = new Map<string, ChannelAdapter>();
    readonly #scheduleRunner: ScheduleRunner;
    #host?: ChannelAdapterHost;
    #unsubscribeStore?: () => void;

    constructor(
        store: EventStore,
        effects: EffectWorker,
        dispatchCommand: (command: HarnessCommand) => Promise<JsonValue>,
        options: ScheduleRunnerOptions = {},
    ) {
        this.#store = store;
        this.#effects = effects;
        this.#scheduleRunner = new ScheduleRunner(store, dispatchCommand, options);
        this.#host = { store, dispatchCommand };
    }

    registerAdapter(adapter: ChannelAdapter): void {
        this.#adapters.set(adapter.id, adapter);
    }

    getAdapter(id: string): ChannelAdapter | undefined {
        return this.#adapters.get(id);
    }

    async start(): Promise<void> {
        if (!this.#host) return;
        for (const adapter of this.#adapters.values()) {
            await adapter.start(this.#host);
        }
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = this.#store.subscribe((envelope) => {
            // Avoid flooding the channel lane with high-frequency streaming item deltas (B-10)
            if (envelope.event.type === "item.delta") {
                return;
            }
            for (const adapter of this.#adapters.values()) {
                if (!adapter.onEvent) continue;
                const listener = adapter.onEvent.bind(adapter);
                void this.#effects
                    .enqueue("channel", adapter.id, async () => {
                        await listener(envelope);
                    })
                    .catch(() => undefined);
            }
        });
        this.#scheduleRunner.start();
    }

    async stop(): Promise<void> {
        this.#scheduleRunner.stop();
        this.#unsubscribeStore?.();
        this.#unsubscribeStore = undefined;
        await Promise.allSettled(
            [...this.#adapters.values()].map(async (adapter) => adapter.stop()),
        );
    }

    listStatuses(): ChannelAdapterStatus[] {
        return [...this.#adapters.values()].map((adapter) => adapter.getStatus());
    }

    async handleInboundWebhook(
        channelId: string,
        payload: JsonValue,
        headers: Readonly<Record<string, string | undefined>>,
    ): Promise<JsonValue> {
        const adapter = this.#adapters.get(channelId);
        if (!adapter || !adapter.handleWebhook) {
            throw new Error(`Webhook channel "${channelId}" not found.`);
        }
        return await adapter.handleWebhook(payload, headers);
    }

    async triggerSchedule(scheduleId: string): Promise<JsonValue> {
        return await this.#scheduleRunner.triggerSchedule(scheduleId);
    }
}
