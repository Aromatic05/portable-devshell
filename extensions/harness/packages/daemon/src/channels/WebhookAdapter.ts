import type * as C from "@portable-devshell/harness-contracts";
import {
    asString,
    compactObj,
    constantTimeEqual,
    formatErrorMessage,
    isRecord,
} from "@portable-devshell/harness-driver-core";
import type { EventStore } from "../storage/EventStore.js";
export const OUTBOUND_TIMEOUT_MS = 10_000;
export const BOT_TEST_TIMEOUT_MS = 5_000;
const MAX_RECENT_DELIVERIES = 20;
export const DEFAULT_SUBSCRIPTIONS: readonly C.BotEventSubscription[] = [
    "turn.completed",
    "approval.requested",
];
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
export interface AdapterDefaults {
    readonly projectId?: string;
    readonly driverInstanceId?: string;
    readonly approvalProfile?: C.ApprovalProfile;
    readonly executionMode?: C.ExecutionMode;
}
export interface BaseAdapterOptions {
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
export class MetricsTracker {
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
export const pickDefaults = (opts: {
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
export async function createFallbackThread(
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
export function shouldDeliverChannelEvent(
    ev: C.HarnessEvent,
    subs: ReadonlySet<C.BotEventSubscription>,
    channelId: string,
    host?: ChannelAdapterHost,
): boolean {
    if (ev.type === "turn.completed") {
        if (host?.store.listChannelBindings({ threadId: ev.turn.threadId, channelId }).length)
            return false;
        return (
            subs.has("turn.completed") || (ev.turn.state === "failed" && subs.has("turn.failed"))
        );
    }
    return (
        (ev.type === "approval.requested" || ev.type === "question.requested") &&
        subs.has("approval.requested")
    );
}
const resolveSecret = (
    secret: string | undefined,
    secretRef: string | undefined,
    env: Readonly<Record<string, string | undefined>>,
): string | undefined =>
    secret?.trim() ||
    (secretRef?.trim() ? env[secretRef.trim()]?.trim() || secretRef.trim() : undefined);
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
            if (!provided || !constantTimeEqual(this.#secret, provided))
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
            if (!threadId)
                threadId = await createFallbackThread(
                    this.#host,
                    this.#defaults,
                    asString(payload.projectId),
                    asString(payload.title) ?? `Webhook: ${message.slice(0, 48)}`,
                    "inbound webhook",
                );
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
        if (!this.#outboundUrl)
            return {
                ok: false,
                detail: `Webhook channel "${this.id}" has no outboundUrl configured.`,
                ...compactObj({ targetChatId }),
            };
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
        if (
            !this.#connected ||
            !this.#outboundUrl ||
            !shouldDeliverChannelEvent(envelope.event, this.#subs, this.id, this.#host)
        )
            return;
        await this.#postOutbound(
            {
                channelId: this.id,
                seq: envelope.seq,
                timestamp: envelope.timestamp,
                event: envelope.event,
            },
            `Delivered ${envelope.event.type}`,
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
