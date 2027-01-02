import type { InboundEnvelope } from "../adapters/ChannelAdapter.js";

export interface DebouncedBatch<TMeta = unknown> {
    readonly key: string;
    readonly memoryScopeId: string;
    readonly firstEnvelope: InboundEnvelope;
    readonly envelopes: readonly InboundEnvelope[];
    readonly metas: readonly TMeta[];
    readonly messageIds: readonly string[];
    readonly mergedText: string;
    readonly mergedAttachments: readonly NonNullable<InboundEnvelope["attachments"]>[number][];
}

export interface InboundDebouncerOptions<TMeta = unknown> {
    readonly windowMs?: number;
    readonly maxBatchSize?: number;
    readonly onFlush: (batch: DebouncedBatch<TMeta>) => void | Promise<void>;
    readonly onError?: (err: unknown) => void;
}

interface PendingItem<TMeta> {
    readonly envelope: InboundEnvelope;
    readonly meta: TMeta;
}

interface PendingBucket<TMeta> {
    readonly key: string;
    readonly memoryScopeId: string;
    readonly botId: string;
    readonly senderId: string;
    readonly items: PendingItem<TMeta>[];
    timer: NodeJS.Timeout;
}

const DEFAULT_DEBOUNCE_WINDOW_MS = 1_200;
const DEFAULT_MAX_BATCH_SIZE = 10;

function isCommandText(text: string): boolean {
    return /^\s*\/[a-zA-Z0-9_]+/u.test(text);
}

function buildDebounceKey(memoryScopeId: string, env: InboundEnvelope): string {
    return [
        memoryScopeId,
        env.botId,
        env.chatType,
        env.externalChatId,
        env.topicId,
        env.senderId,
        env.mediaGroupId ? `mg:${env.mediaGroupId}` : "",
    ].join("\0");
}

/**
 * Inbound debouncer strictly partitioned by:
 * (memoryScopeId, botId, externalChatId, topicId, senderId[, mediaGroupId]).
 *
 * - Slash commands and standalone attachments (without mediaGroupId) bypass debouncing immediately.
 * - Multi-photo media groups (same mediaGroupId) are coalesced into a single batch so albums
 *   trigger one multi-attachment turn instead of N separate turns.
 */
export class InboundDebouncer<TMeta = undefined> {
    private readonly windowMs: number;
    private readonly maxBatchSize: number;
    private readonly onFlush: (batch: DebouncedBatch<TMeta>) => void | Promise<void>;
    private readonly onError?: (err: unknown) => void;
    private readonly buckets = new Map<string, PendingBucket<TMeta>>();

    constructor(options: InboundDebouncerOptions<TMeta>) {
        this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_DEBOUNCE_WINDOW_MS);
        this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
        this.onFlush = options.onFlush;
        this.onError = options.onError;
    }

    push(memoryScopeId: string, envelope: InboundEnvelope, meta: TMeta): void {
        const key = buildDebounceKey(memoryScopeId, envelope);
        const isAlbumPart = Boolean(envelope.mediaGroupId);
        const bypass =
            isCommandText(envelope.text) ||
            (!isAlbumPart && (this.windowMs === 0 || Boolean(envelope.attachments?.length)));

        if (bypass) {
            if (this.buckets.has(key)) {
                this.flushKey(key);
            }
            this.emitBatch(key, memoryScopeId, [{ envelope, meta }]);
            return;
        }

        const effectiveWindow = isAlbumPart ? Math.max(this.windowMs, 1_000) : this.windowMs;
        const existing = this.buckets.get(key);
        if (existing) {
            clearTimeout(existing.timer);
            existing.items.push({ envelope, meta });
            if (existing.items.length >= this.maxBatchSize) {
                this.flushKey(key);
                return;
            }
            existing.timer = this.scheduleFlush(key, effectiveWindow);
            return;
        }

        const bucket: PendingBucket<TMeta> = {
            key,
            memoryScopeId,
            botId: envelope.botId,
            senderId: envelope.senderId,
            items: [{ envelope, meta }],
            timer: this.scheduleFlush(key, effectiveWindow),
        };
        this.buckets.set(key, bucket);
    }

    flushKey(key: string): void {
        const bucket = this.buckets.get(key);
        if (!bucket) return;
        clearTimeout(bucket.timer);
        this.buckets.delete(key);
        this.emitBatch(bucket.key, bucket.memoryScopeId, bucket.items);
    }

    flushAll(): void {
        for (const key of Array.from(this.buckets.keys())) {
            this.flushKey(key);
        }
    }

    /**
     * Drop all buffered items belonging to a revoked sender and return their metadata.
     */
    dropBySender(botId: string, senderId: string): TMeta[] {
        const dropped: TMeta[] = [];
        for (const [key, bucket] of Array.from(this.buckets.entries())) {
            if (bucket.botId === botId && bucket.senderId === senderId) {
                clearTimeout(bucket.timer);
                this.buckets.delete(key);
                for (const item of bucket.items) dropped.push(item.meta);
            }
        }
        return dropped;
    }

    dispose(): TMeta[] {
        const dropped: TMeta[] = [];
        for (const bucket of this.buckets.values()) {
            clearTimeout(bucket.timer);
            for (const item of bucket.items) dropped.push(item.meta);
        }
        this.buckets.clear();
        return dropped;
    }

    private scheduleFlush(key: string, delayMs = this.windowMs): NodeJS.Timeout {
        const timer = setTimeout(() => this.flushKey(key), delayMs);
        timer.unref();
        return timer;
    }

    private emitBatch(
        key: string,
        memoryScopeId: string,
        items: readonly PendingItem<TMeta>[],
    ): void {
        if (items.length === 0) return;
        const envelopes = items.map((i) => i.envelope);
        const metas = items.map((i) => i.meta);
        const messageIds = envelopes
            .map((e) => e.messageId)
            .filter((id): id is string => Boolean(id));
        const mergedText = envelopes
            .map((e) => e.text.trim())
            .filter((t) => t.length > 0)
            .join("\n");
        const mergedAttachments = envelopes.flatMap((e) => e.attachments ?? []);
        void Promise.resolve(
            this.onFlush({
                key,
                memoryScopeId,
                firstEnvelope: envelopes[0],
                envelopes,
                metas,
                messageIds,
                mergedText,
                mergedAttachments,
            }),
        ).catch((err) => {
            this.onError?.(err);
        });
    }
}
