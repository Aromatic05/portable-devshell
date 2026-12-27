import type { ApprovalProfile } from "../Permissions.js";
import type { ChannelKind, ExecutionMode, InteractMode, JsonValue } from "./Primitives.js";

export interface ChannelAdapterStatus {
    id: string;
    kind: ChannelKind;
    name: string;
    connected: boolean;
    detail?: string;
}

export type BotEventSubscription = "turn.completed" | "approval.requested" | "turn.failed";
export type BotRuntimeStatus = "running" | "stopped" | "error" | "unconfigured";

export interface BotAdapterConfigField {
    readonly key: string;
    readonly label: string;
    readonly placeholder?: string;
    readonly secret?: boolean;
    readonly required?: boolean;
}

export interface BotAdapterDescriptor {
    readonly kind: ChannelKind;
    readonly label: string;
    readonly description: string;
    readonly implemented: boolean;
    readonly supportsInbound: boolean;
    readonly supportsOutbound: boolean;
    readonly supportsApprovals: boolean;
    readonly configFields?: readonly BotAdapterConfigField[];
}

export interface BotConfigRecord {
    readonly id: string;
    readonly name: string;
    readonly kind: ChannelKind;
    readonly enabled: boolean;
    readonly defaultProjectId?: string;
    readonly defaultDriverInstanceId?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly outboundUrl?: string;
    readonly secretRef?: string;
    readonly allowedChatIds?: readonly string[];
    readonly eventSubscriptions: readonly BotEventSubscription[];
    readonly config?: Readonly<Record<string, string>>;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotDeliveryRecord {
    readonly timestamp: string;
    readonly direction: "in" | "out";
    readonly ok: boolean;
    readonly summary: string;
    readonly statusCode?: number;
}

export interface BotStatusEntry {
    readonly config: BotConfigRecord;
    readonly status: BotRuntimeStatus;
    readonly connected: boolean;
    readonly detail?: string;
    readonly lastError?: string;
    readonly lastActivityAt?: string;
    readonly messagesIn?: number;
    readonly messagesOut?: number;
    readonly recentDeliveries?: readonly BotDeliveryRecord[];
}

export type EventMatcherKind = "task" | "agent" | "timer" | "callback" | "channel" | "board";
export type EventWaitMatchMode = "any" | "all";
export type TriggerContextMode = "shared" | "isolated";
export type ChannelReplyMode = "fallback" | "explicit_only";

export interface TaskEventMatcher {
    readonly kind: "task";
    readonly taskId: string;
    readonly instance?: string;
    readonly on?: "exit" | "pattern";
    readonly pattern?: string;
}

export interface AgentEventMatcher {
    readonly kind: "agent";
    readonly agent?: string;
    readonly threadId?: string;
    readonly on?: "idle" | "completed" | "failed" | "message" | "approval_needed";
}

export interface TimerEventMatcher {
    readonly kind: "timer";
    readonly afterMs?: number;
    readonly at?: string;
    readonly cron?: string;
}

export interface CallbackEventMatcher {
    readonly kind: "callback";
    readonly callbackId: string;
}

export interface ChannelEventMatcher {
    readonly kind: "channel";
    readonly channelId?: string;
    readonly bindingId?: string;
    readonly from?: string;
}

export interface BoardEventMatcher {
    readonly kind: "board";
    readonly topic?: string;
}

export type EventMatcher =
    | TaskEventMatcher
    | AgentEventMatcher
    | TimerEventMatcher
    | CallbackEventMatcher
    | ChannelEventMatcher
    | BoardEventMatcher;

export interface HarnessEventMatch {
    readonly id: string;
    readonly kind: EventMatcherKind;
    readonly timestamp: string;
    readonly summary: string;
    readonly sourceId?: string;
    readonly payload?: JsonValue;
}

export interface TriggerRecord {
    readonly id: string;
    readonly threadId: string;
    readonly label: string;
    readonly enabled: boolean;
    readonly once: boolean;
    readonly match: EventWaitMatchMode;
    readonly matchers: readonly EventMatcher[];
    readonly deliveryMode: InteractMode;
    readonly contextMode: TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
    readonly nextFireAt?: string;
    readonly lastTriggeredAt?: string;
    readonly triggerCount: number;
    readonly lastError?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface SessionChannelBinding {
    readonly id: string;
    readonly threadId: string;
    readonly channelId: string;
    readonly label?: string;
    readonly targetChatId?: string;
    readonly allowedChatIds?: readonly string[];
    readonly inboundEnabled: boolean;
    readonly outboundEnabled: boolean;
    readonly replyMode: ChannelReplyMode;
    readonly createdAt: string;
    readonly updatedAt: string;
}

export interface BotPersona {
    readonly name?: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly enabled: boolean;
}
