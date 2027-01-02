import type { OutboundDeliveryStatus } from "../adapters/ChannelAdapter.js";

export type ChatDeliveryMode = "supplement" | "final";

const SILENT_CONTROL_WORDS = ["NO_REPLY", "HEARTBEAT_OK"] as const;

export function isSilentControlWord(text: string): boolean {
    const trimmed = text.trim();
    return (SILENT_CONTROL_WORDS as readonly string[]).includes(trimmed);
}

export function resolveDeliveryMode(input: {
    readonly hasMedia: boolean;
    readonly requested?: ChatDeliveryMode;
}): ChatDeliveryMode {
    if (input.requested === "supplement" || input.requested === "final") {
        return input.requested;
    }
    return input.hasMedia ? "supplement" : "final";
}

/**
 * Default final reply is suppressed ONLY when an explicit `chat_send` used
 * `deliveryMode === "final"`, reached `"delivered"`, and targeted the exact
 * originating binding and topic.
 */
export function shouldSuppressDefaultReply(input: {
    readonly deliveryMode: ChatDeliveryMode;
    readonly status: OutboundDeliveryStatus | "queued";
    readonly targetBindingId: string;
    readonly originBindingId?: string;
    readonly targetTopicId?: string;
    readonly originTopicId?: string;
}): boolean {
    if (input.deliveryMode !== "final" || input.status !== "delivered") return false;
    if (!input.originBindingId || input.targetBindingId !== input.originBindingId) return false;
    return (input.targetTopicId ?? "") === (input.originTopicId ?? "");
}
