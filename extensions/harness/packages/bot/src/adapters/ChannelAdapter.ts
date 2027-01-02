import type {
    BotPlatform,
    ChannelChatType,
    DiscoveredChat,
} from "@portable-devshell/harness-contracts";

export type AdapterFormatMode = "telegram_html" | "matrix_html" | "plain";

export interface AdapterCapabilities {
    readonly supportsTopics: boolean;
    readonly supportsStreamingEdit: boolean;
    readonly supportsButtons: boolean;
    readonly supportsReactions: boolean;
    readonly supportsAttachments: boolean;
    readonly supportsTyping: boolean;
    readonly typingIntervalMs?: number;
    readonly maxMessageLength: number;
    readonly formatMode: AdapterFormatMode;
}

export interface InboundAttachment {
    readonly kind: "image" | "audio" | "video" | "file";
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly sizeBytes?: number;
    readonly url?: string;
    readonly fileId?: string;
    readonly mediaId?: string;
    readonly sha256?: string;
}

export interface InboundEnvelope {
    readonly platform: BotPlatform;
    readonly botId: string;
    readonly platformEventId: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId: string;
    readonly senderId: string;
    readonly senderDisplayName?: string;
    readonly messageId: string;
    readonly replyToMessageId?: string;
    readonly text: string;
    readonly attachments?: readonly InboundAttachment[];
    readonly mediaGroupId?: string;
    readonly isMention?: boolean;
    readonly isBotSelf?: boolean;
    readonly receivedAt: string;
    readonly rawPayload?: unknown;
}

export interface OutboundPayload {
    readonly operationId: string;
    readonly bindingId: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId: string;
    readonly chunkIndex: number;
    readonly totalChunks?: number;
    readonly text: string;
    readonly formattedText?: string;
    readonly replyToMessageId?: string;
    readonly mode?: "supplement" | "final" | "preview";
    readonly inlineKeyboard?: readonly (readonly {
        readonly text: string;
        readonly callbackData?: string;
        readonly url?: string;
    }[])[];
}

export type OutboundDeliveryStatus = "delivered" | "retryable" | "uncertain" | "failed";

export interface OutboundSendResult {
    readonly status: OutboundDeliveryStatus;
    readonly platformMessageId?: string;
    readonly retryAfterMs?: number;
    readonly errorCode?: string;
    readonly errorMessage?: string;
}

export interface ChannelAdapter {
    readonly botId: string;
    readonly platform: BotPlatform;
    readonly capabilities: AdapterCapabilities;
    start(): Promise<void>;
    stop(): Promise<void>;
    send(payload: OutboundPayload): Promise<OutboundSendResult>;
    editMessage?(target: {
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly text: string;
        readonly formattedText?: string;
    }): Promise<void>;
    listChats?(): Promise<readonly DiscoveredChat[]>;
    react?(target: {
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly emoji: string;
    }): Promise<void>;
    reconcileUncertain?(payload: OutboundPayload): Promise<OutboundSendResult | null>;
}

/** Stream an HTTP response body up to `maxBytes` without buffering unbounded payloads in RAM. */
export async function readResponseBytesCapped(
    res: Response,
    maxBytes: number,
): Promise<Uint8Array | undefined> {
    const cl = Number(res.headers.get("content-length"));
    if (Number.isFinite(cl) && cl > maxBytes) return undefined;
    if (!res.body) {
        const buf = new Uint8Array(await res.arrayBuffer());
        return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : undefined;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return undefined;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    if (total === 0) return undefined;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

/** Abort-aware timer sleep shared across long-polling adapters. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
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
}
