import { randomUUID } from "node:crypto";

import type {
    BotInboxRecord,
    BotInboxStatus,
    BotOutboxRecord,
    BotOutboxStatus,
    BotPlatform,
    BotSyncCursorRecord,
    ChannelChatType,
} from "@portable-devshell/harness-contracts";
import { compactObject } from "@portable-devshell/harness-contracts";
import type { InboundEnvelope, OutboundPayload } from "@portable-devshell/harness-bot";

import { colStr } from "../../base/index.js";
import type { BotStore } from "./BotStore.js";

export interface SyncCursorUpdate {
    readonly cursorKey: string;
    readonly cursorValue: string;
}

export interface RecordInboxInput {
    readonly envelope: InboundEnvelope;
    readonly syncCursor?: SyncCursorUpdate;
}

export interface RecordInboxResult {
    readonly accepted: boolean;
    readonly duplicate: boolean;
    readonly record: BotInboxRecord;
}

export interface UpdateInboxPatch {
    readonly status: BotInboxStatus;
    readonly turnId?: string;
    readonly rejectReason?: string;
    readonly lastError?: string;
    readonly incrementAttempts?: boolean;
}

export interface EnqueueOutboxInput {
    readonly operationId: string;
    readonly botId: string;
    readonly bindingId: string;
    readonly bindingVersion: number;
    readonly topicId: string;
    readonly chunkIndex: number;
    readonly turnId?: string;
    readonly payload: OutboundPayload;
    readonly initialStatus?: "pending" | "sending";
}

export interface EnqueueOutboxResult {
    readonly inserted: boolean;
    readonly record: BotOutboxRecord;
}

export interface OutboxResultPatch {
    readonly status: BotOutboxStatus;
    readonly platformMessageId?: string;
    readonly nextAttemptAt?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
}

type Row = Record<string, unknown>;

const newId = (prefix: string): string => `${prefix}_${randomUUID().slice(0, 12)}`;

function rowToInbox(r: Row): BotInboxRecord {
    return compactObject({
        id: String(r.id),
        platform: r.platform as BotPlatform,
        botId: String(r.bot_id),
        platformEventId: String(r.platform_event_id),
        chatType: (colStr(r.chat_type) ?? "unknown") as ChannelChatType,
        externalChatId: String(r.external_chat_id),
        topicId: String(r.topic_id ?? ""),
        senderId: colStr(r.sender_id),
        messageId: colStr(r.message_id),
        mediaGroupId: colStr(r.media_group_id),
        payloadJson: String(r.payload_json),
        status: r.status as BotInboxStatus,
        attempts: Number(r.attempts ?? 0),
        turnId: colStr(r.turn_id),
        rejectReason: colStr(r.reject_reason),
        lastError: colStr(r.last_error),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as BotInboxRecord;
}

function rowToOutbox(r: Row): BotOutboxRecord {
    return compactObject({
        id: String(r.id),
        operationId: String(r.operation_id),
        botId: String(r.bot_id),
        bindingId: String(r.binding_id),
        bindingVersion: Number(r.binding_version ?? 1),
        topicId: String(r.topic_id ?? ""),
        chunkIndex: Number(r.chunk_index ?? 0),
        turnId: colStr(r.turn_id),
        payloadJson: String(r.payload_json),
        status: r.status as BotOutboxStatus,
        attempts: Number(r.attempts ?? 0),
        nextAttemptAt: colStr(r.next_attempt_at),
        platformMessageId: colStr(r.platform_message_id),
        errorCode: colStr(r.error_code),
        errorMessage: colStr(r.error_message),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    }) as BotOutboxRecord;
}

function rowToCursor(r: Row): BotSyncCursorRecord {
    return {
        botId: String(r.bot_id),
        cursorKey: String(r.cursor_key),
        cursorValue: String(r.cursor_value),
        updatedAt: String(r.updated_at),
    };
}

export class BotPersistenceStore {
    private readonly nowFn: () => Date;

    constructor(
        private readonly store: BotStore,
        now?: () => Date,
    ) {
        this.nowFn = now ?? (() => new Date());
    }

    private nowIso(): string {
        return this.nowFn().toISOString();
    }

    /**
     * Atomically record an inbound event (deduplicated by platform + bot_id + platform_event_id)
     * and optionally advance the bot's sync cursor in the exact same SQLite transaction.
     */
    recordInboxEvent(input: RecordInboxInput): RecordInboxResult {
        const { envelope, syncCursor } = input;
        const now = this.nowIso();
        const id = newId("inb");
        const payloadJson = JSON.stringify(envelope);

        const result = this.store.transaction(() => {
            const info = this.store
                .stmt(
                    `INSERT OR IGNORE INTO bot_inbox (
                        id, platform, bot_id, platform_event_id, chat_type, external_chat_id,
                        topic_id, sender_id, message_id, media_group_id, payload_json,
                        status, attempts, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
                )
                .run(
                    id,
                    envelope.platform,
                    envelope.botId,
                    envelope.platformEventId,
                    envelope.chatType,
                    envelope.externalChatId,
                    envelope.topicId,
                    envelope.senderId || null,
                    envelope.messageId || null,
                    envelope.mediaGroupId ?? null,
                    payloadJson,
                    now,
                    now,
                );

            if (syncCursor) {
                const inserted = Number(info.changes ?? 0) > 0;
                const current = this.store
                    .stmt(
                        "SELECT cursor_value FROM bot_sync_cursors WHERE bot_id = ? AND cursor_key = ?",
                    )
                    .get(envelope.botId, syncCursor.cursorKey) as
                    { cursor_value?: string } | undefined;
                const curVal = current?.cursor_value;
                const isNumeric =
                    /^\d+$/u.test(syncCursor.cursorValue) &&
                    (curVal === undefined || /^\d+$/u.test(curVal));
                const shouldAdvance = isNumeric
                    ? curVal === undefined || BigInt(syncCursor.cursorValue) > BigInt(curVal)
                    : inserted || curVal === undefined;
                if (shouldAdvance) {
                    this.store
                        .stmt(
                            `INSERT INTO bot_sync_cursors (bot_id, cursor_key, cursor_value, updated_at)
                             VALUES (?, ?, ?, ?)
                             ON CONFLICT(bot_id, cursor_key) DO UPDATE SET
                                 cursor_value = excluded.cursor_value,
                                 updated_at = excluded.updated_at`,
                        )
                        .run(envelope.botId, syncCursor.cursorKey, syncCursor.cursorValue, now);
                }
            }

            const existing = this.store
                .stmt(
                    `SELECT * FROM bot_inbox
                     WHERE platform = ? AND bot_id = ? AND platform_event_id = ?`,
                )
                .get(envelope.platform, envelope.botId, envelope.platformEventId) as
                Row | undefined;

            if (!existing) {
                throw new Error(
                    `Failed to persist inbox event (${envelope.platform}/${envelope.botId}/${envelope.platformEventId})`,
                );
            }

            const inserted = Number(info.changes ?? 0) > 0;
            return {
                accepted: inserted,
                duplicate: !inserted,
                record: rowToInbox(existing),
            };
        });

        if (result.accepted || input.syncCursor) this.store.noteWrite();
        return result;
    }

    updateInboxStatus(inboxId: string, patch: UpdateInboxPatch): BotInboxRecord | null {
        const existing = this.store.stmt("SELECT * FROM bot_inbox WHERE id = ?").get(inboxId) as
            Row | undefined;
        if (!existing) return null;
        if (existing.status === "completed" || existing.status === "failed") {
            return rowToInbox(existing);
        }

        const now = this.nowIso();
        const nextAttempts = Number(existing.attempts ?? 0) + (patch.incrementAttempts ? 1 : 0);
        const info = this.store
            .stmt(
                `UPDATE bot_inbox
                 SET status = ?,
                     attempts = ?,
                     turn_id = COALESCE(?, turn_id),
                     reject_reason = COALESCE(?, reject_reason),
                     last_error = COALESCE(?, last_error),
                     updated_at = ?
                 WHERE id = ? AND status NOT IN ('completed', 'failed')`,
            )
            .run(
                patch.status,
                nextAttempts,
                patch.turnId ?? null,
                patch.rejectReason ?? null,
                patch.lastError ?? null,
                now,
                inboxId,
            );
        if (Number(info.changes ?? 0) > 0) this.store.noteWrite();
        const updated = this.store.stmt("SELECT * FROM bot_inbox WHERE id = ?").get(inboxId) as
            Row | undefined;
        return updated ? rowToInbox(updated) : null;
    }

    /** Count inbound events accepted for processing/completion since `sinceIso` (for daily quota checks). */
    countActiveInboxSince(
        botId: string,
        sinceIso: string,
        filter?: { readonly senderId?: string; readonly externalChatId?: string },
    ): number {
        const clauses = [
            "bot_id = ?",
            "created_at >= ?",
            "status IN ('processing', 'completed')",
            "reject_reason IS NULL",
        ];
        const params: Array<string | number> = [botId, sinceIso];
        if (filter?.senderId) {
            clauses.push("sender_id = ?");
            params.push(filter.senderId);
        }
        if (filter?.externalChatId) {
            clauses.push("external_chat_id = ?");
            params.push(filter.externalChatId);
        }
        const row = this.store
            .stmt(`SELECT COUNT(*) AS cnt FROM bot_inbox WHERE ${clauses.join(" AND ")}`)
            .get(...params) as { cnt: number } | undefined;
        return Number(row?.cnt ?? 0);
    }

    /**
     * Atomically verify daily bot/chat/sender turn quotas and (when allowed) transition the leader
     * inbox row to `processing` in one SQLite transaction, eliminating TOCTOU races.
     */
    tryReserveDailyQuota(input: {
        readonly botId: string;
        readonly sinceIso: string;
        readonly externalChatId?: string;
        readonly senderId?: string;
        readonly maxPerDay?: number;
        readonly maxPerChat?: number;
        readonly maxPerSender?: number;
        readonly leaderInboxId?: string;
        readonly mergedInboxIds?: readonly string[];
    }): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
        const result = this.store.transaction(() => {
            if (input.maxPerDay) {
                const botCount = this.countActiveInboxSince(input.botId, input.sinceIso);
                if (botCount >= input.maxPerDay) {
                    return {
                        allowed: false as const,
                        reason: `Daily turn quota reached for this bot (${botCount}/${input.maxPerDay}). Please try again tomorrow (UTC).`,
                    };
                }
            }
            if (input.maxPerChat && input.externalChatId) {
                const chatCount = this.countActiveInboxSince(input.botId, input.sinceIso, {
                    externalChatId: input.externalChatId,
                });
                if (chatCount >= input.maxPerChat) {
                    return {
                        allowed: false as const,
                        reason: `Daily turn quota reached for this chat (${chatCount}/${input.maxPerChat}). Please try again tomorrow (UTC).`,
                    };
                }
            }
            if (input.maxPerSender && input.senderId) {
                const senderCount = this.countActiveInboxSince(input.botId, input.sinceIso, {
                    senderId: input.senderId,
                    ...(input.maxPerChat && input.externalChatId
                        ? { externalChatId: input.externalChatId }
                        : {}),
                });
                if (senderCount >= input.maxPerSender) {
                    return {
                        allowed: false as const,
                        reason: `Your daily turn quota has been reached (${senderCount}/${input.maxPerSender}). Please try again tomorrow (UTC).`,
                    };
                }
            }
            const now = this.nowIso();
            if (input.leaderInboxId) {
                this.store
                    .stmt(
                        `UPDATE bot_inbox
                         SET status = 'processing', attempts = attempts + 1, updated_at = ?
                         WHERE id = ? AND status NOT IN ('completed', 'failed')`,
                    )
                    .run(now, input.leaderInboxId);
            }
            for (const mergedId of input.mergedInboxIds ?? []) {
                if (mergedId === input.leaderInboxId) continue;
                this.store
                    .stmt(
                        `UPDATE bot_inbox
                         SET status = 'processing', attempts = attempts + 1,
                             reject_reason = 'debounced_merged', updated_at = ?
                         WHERE id = ? AND status NOT IN ('completed', 'failed')`,
                    )
                    .run(now, mergedId);
            }
            return { allowed: true as const };
        });
        if (result.allowed && (input.leaderInboxId || (input.mergedInboxIds?.length ?? 0) > 0)) {
            this.store.noteWrite();
        }
        return result;
    }

    getSyncCursor(botId: string, cursorKey: string): BotSyncCursorRecord | null {
        const row = this.store
            .stmt("SELECT * FROM bot_sync_cursors WHERE bot_id = ? AND cursor_key = ?")
            .get(botId, cursorKey) as Row | undefined;
        return row ? rowToCursor(row) : null;
    }

    setSyncCursor(botId: string, cursorKey: string, cursorValue: string): BotSyncCursorRecord {
        const now = this.nowIso();
        this.store
            .stmt(
                `INSERT INTO bot_sync_cursors (bot_id, cursor_key, cursor_value, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(bot_id, cursor_key) DO UPDATE SET
                     cursor_value = excluded.cursor_value,
                     updated_at = excluded.updated_at`,
            )
            .run(botId, cursorKey, cursorValue, now);
        this.store.noteWrite();
        return { botId, cursorKey, cursorValue, updatedAt: now };
    }

    enqueueOutbox(input: EnqueueOutboxInput): EnqueueOutboxResult {
        const now = this.nowIso();
        const id = newId("out");
        const topicId = input.topicId ?? "";
        const payloadJson = JSON.stringify(input.payload);
        const initialStatus = input.initialStatus ?? "pending";
        const initialAttempts = initialStatus === "sending" ? 1 : 0;

        const result = this.store.transaction(() => {
            const info = this.store
                .stmt(
                    `INSERT OR IGNORE INTO bot_outbox (
                        id, operation_id, bot_id, binding_id, binding_version, topic_id,
                        chunk_index, turn_id, payload_json, status, attempts, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    input.operationId,
                    input.botId,
                    input.bindingId,
                    input.bindingVersion,
                    topicId,
                    input.chunkIndex,
                    input.turnId ?? null,
                    payloadJson,
                    initialStatus,
                    initialAttempts,
                    now,
                    now,
                );

            const row = this.store
                .stmt(
                    `SELECT * FROM bot_outbox
                     WHERE operation_id = ? AND binding_id = ? AND topic_id = ? AND chunk_index = ?`,
                )
                .get(input.operationId, input.bindingId, topicId, input.chunkIndex) as
                Row | undefined;

            if (!row) {
                throw new Error(
                    `Failed to enqueue outbox (${input.operationId}/${input.bindingId}/${topicId}/${input.chunkIndex})`,
                );
            }

            return {
                inserted: Number(info.changes ?? 0) > 0,
                record: rowToOutbox(row),
            };
        });

        if (result.inserted) this.store.noteWrite();
        return result;
    }

    markOutboxResult(outboxId: string, patch: OutboxResultPatch): BotOutboxRecord | null {
        const existing = this.store.stmt("SELECT * FROM bot_outbox WHERE id = ?").get(outboxId) as
            Row | undefined;
        if (!existing) return null;
        if (existing.status === "delivered" && patch.status !== "delivered") {
            return rowToOutbox(existing);
        }

        const now = this.nowIso();
        const info = this.store
            .stmt(
                `UPDATE bot_outbox
                 SET status = ?,
                     platform_message_id = COALESCE(?, platform_message_id),
                     next_attempt_at = ?,
                     error_code = ?,
                     error_message = ?,
                     updated_at = ?
                 WHERE id = ? AND (status != 'delivered' OR ? = 'delivered')`,
            )
            .run(
                patch.status,
                patch.platformMessageId ?? null,
                patch.nextAttemptAt ?? null,
                patch.errorCode ?? null,
                patch.errorMessage ?? null,
                now,
                outboxId,
                patch.status,
            );
        if (Number(info.changes ?? 0) > 0) this.store.noteWrite();
        const updated = this.store.stmt("SELECT * FROM bot_outbox WHERE id = ?").get(outboxId) as
            Row | undefined;
        return updated ? rowToOutbox(updated) : null;
    }

    /**
     * On daemon startup, any rows left in `sending` were interrupted mid-flight.
     * Mark them `uncertain` so they are never blindly re-sent without verification.
     */
    recoverInterruptedSendingOnStartup(): number {
        const now = this.nowIso();
        const info = this.store
            .stmt(
                `UPDATE bot_outbox
                 SET status = 'uncertain',
                     error_code = 'interrupted_sending',
                     error_message = 'Daemon restarted while outbound delivery was in flight',
                     updated_at = ?
                 WHERE status = 'sending'`,
            )
            .run(now);
        const changed = Number(info.changes ?? 0);
        if (changed > 0) this.store.noteWrite();
        return changed;
    }

    listOutbox(filter?: {
        readonly botId?: string;
        readonly status?: BotOutboxStatus;
        readonly turnId?: string;
        readonly limit?: number;
    }): BotOutboxRecord[] {
        const clauses: string[] = [];
        const params: Array<string | number> = [];
        if (filter?.botId) {
            clauses.push("bot_id = ?");
            params.push(filter.botId);
        }
        if (filter?.status) {
            clauses.push("status = ?");
            params.push(filter.status);
        }
        if (filter?.turnId) {
            clauses.push("turn_id = ?");
            params.push(filter.turnId);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const capped = Math.max(1, Math.min(filter?.limit ?? 100, 500));
        const rows = this.store
            .stmt(`SELECT * FROM bot_outbox ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
            .all(...params, capped) as Row[];
        return rows.map(rowToOutbox);
    }

    /**
     * Explicit operator/user-approved requeue for a `failed`, `uncertain`, or `retryable` outbox entry.
     */
    requeueOutbox(outboxId: string): BotOutboxRecord | null {
        const now = this.nowIso();
        const info = this.store
            .stmt(
                `UPDATE bot_outbox
                 SET status = 'sending',
                     attempts = attempts + 1,
                     next_attempt_at = NULL,
                     error_code = NULL,
                     error_message = NULL,
                     updated_at = ?
                 WHERE id = ? AND status IN ('failed', 'uncertain', 'retryable')`,
            )
            .run(now, outboxId);
        if (Number(info.changes ?? 0) === 0) {
            const existing = this.store
                .stmt("SELECT status FROM bot_outbox WHERE id = ?")
                .get(outboxId) as { status?: string } | undefined;
            if (!existing) return null;
            throw new Error(
                `Only failed, uncertain, or retryable outbox entries can be requeued (status=${String(existing.status)})`,
            );
        }
        this.store.noteWrite();
        const updated = this.store.stmt("SELECT * FROM bot_outbox WHERE id = ?").get(outboxId) as
            Row | undefined;
        return updated ? rowToOutbox(updated) : null;
    }

    listDueRetryableOutbox(nowIso: string, maxAttempts = 5, limit = 20): BotOutboxRecord[] {
        const capped = Math.max(1, Math.min(limit, 100));
        const rows = this.store
            .stmt(
                `SELECT * FROM bot_outbox
                 WHERE status = 'retryable'
                   AND attempts < ?
                   AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
                 ORDER BY next_attempt_at ASC, created_at ASC
                 LIMIT ?`,
            )
            .all(maxAttempts, nowIso, capped) as Row[];
        return rows.map(rowToOutbox);
    }

    claimRetryableOutbox(outboxId: string, maxAttempts = 5): BotOutboxRecord | null {
        const now = this.nowIso();
        const info = this.store
            .stmt(
                `UPDATE bot_outbox
                 SET status = 'sending',
                     attempts = attempts + 1,
                     next_attempt_at = NULL,
                     updated_at = ?
                 WHERE id = ? AND status = 'retryable' AND attempts < ?`,
            )
            .run(now, outboxId, maxAttempts);
        if (Number(info.changes ?? 0) === 0) return null;
        this.store.noteWrite();
        const updated = this.store.stmt("SELECT * FROM bot_outbox WHERE id = ?").get(outboxId) as
            Row | undefined;
        return updated ? rowToOutbox(updated) : null;
    }

    listInbox(filter?: {
        readonly botId?: string;
        readonly status?: BotInboxStatus;
        readonly limit?: number;
    }): BotInboxRecord[] {
        const clauses: string[] = [];
        const params: Array<string | number> = [];
        if (filter?.botId) {
            clauses.push("bot_id = ?");
            params.push(filter.botId);
        }
        if (filter?.status) {
            clauses.push("status = ?");
            params.push(filter.status);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const capped = Math.max(1, Math.min(filter?.limit ?? 50, 200));
        const rows = this.store
            .stmt(`SELECT * FROM bot_inbox ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
            .all(...params, capped) as Row[];
        return rows.map(rowToInbox);
    }

    getDailyQuotaBreakdown(
        botId: string,
        sinceIso: string,
    ): {
        readonly botUsed: number;
        readonly byChat: readonly { readonly externalChatId: string; readonly used: number }[];
        readonly bySender: readonly { readonly senderId: string; readonly used: number }[];
    } {
        const botUsed = this.countActiveInboxSince(botId, sinceIso);
        const byChatRows = this.store
            .stmt(
                `SELECT external_chat_id, COUNT(*) AS cnt FROM bot_inbox
                 WHERE bot_id = ? AND created_at >= ?
                   AND status IN ('processing', 'completed') AND reject_reason IS NULL
                 GROUP BY external_chat_id ORDER BY cnt DESC LIMIT 50`,
            )
            .all(botId, sinceIso) as { external_chat_id: string; cnt: number }[];
        const bySenderRows = this.store
            .stmt(
                `SELECT sender_id, COUNT(*) AS cnt FROM bot_inbox
                 WHERE bot_id = ? AND created_at >= ? AND sender_id IS NOT NULL
                   AND status IN ('processing', 'completed') AND reject_reason IS NULL
                 GROUP BY sender_id ORDER BY cnt DESC LIMIT 50`,
            )
            .all(botId, sinceIso) as { sender_id: string; cnt: number }[];
        return {
            botUsed,
            byChat: byChatRows.map((r) => ({
                externalChatId: String(r.external_chat_id),
                used: Number(r.cnt ?? 0),
            })),
            bySender: bySenderRows.map((r) => ({
                senderId: String(r.sender_id),
                used: Number(r.cnt ?? 0),
            })),
        };
    }

    listRecoverableInbox(limit = 50): BotInboxRecord[] {
        const capped = Math.max(1, Math.min(limit, 200));
        const rows = this.store
            .stmt(
                `SELECT * FROM bot_inbox
                 WHERE status IN ('pending', 'processing')
                 ORDER BY created_at ASC, rowid ASC
                 LIMIT ?`,
            )
            .all(capped) as Row[];
        return rows.map(rowToInbox);
    }
}
