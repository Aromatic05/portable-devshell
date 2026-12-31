import type { SessionInboxState } from "@portable-devshell/harness-contracts";

import { commitDomainTx, pickNullable, type ChangeBus, type Store } from "../../base/index.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface InboxDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly now?: () => number;
}

export interface PatchInboxInput {
    readonly pinned?: boolean;
    readonly unread?: boolean;
    readonly groupId?: string | null;
    readonly groupName?: string | null;
    readonly snoozedUntil?: string | null;
}

function rowToInboxState(row: Record<string, unknown>): SessionInboxState {
    return {
        sessionId: String(row.session_id),
        pinned: Boolean(row.pinned),
        unread: Boolean(row.unread),
        ...(row.group_id ? { groupId: String(row.group_id) } : {}),
        ...(row.group_name ? { groupName: String(row.group_name) } : {}),
        ...(row.snoozed_until ? { snoozedUntil: String(row.snoozed_until) } : {}),
        updatedAt: String(row.updated_at),
    };
}

export class InboxDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly nowFn: () => number;
    private readonly snoozeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private closed = false;

    constructor(options: InboxDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.nowFn = options.now ?? (() => Date.now());
        this.rebuildSnoozeTimers();
    }

    list(): SessionInboxState[] {
        const rows = this.store
            .stmt(
                `SELECT * FROM session_inbox
                 ORDER BY pinned DESC, updated_at DESC, session_id ASC`,
            )
            .all() as Record<string, unknown>[];
        return rows.map(rowToInboxState);
    }

    get(sessionId: string): SessionInboxState | undefined {
        const row = this.store
            .stmt("SELECT * FROM session_inbox WHERE session_id = ?")
            .get(sessionId) as Record<string, unknown> | undefined;
        return row ? rowToInboxState(row) : undefined;
    }

    patch(sessionId: string, patch: PatchInboxInput): SessionInboxState {
        const cleanSessionId = sessionId.trim();
        if (!cleanSessionId) throw new Error("Inbox sessionId must not be empty");
        if (
            patch.snoozedUntil !== undefined &&
            patch.snoozedUntil !== null &&
            Number.isNaN(Date.parse(patch.snoozedUntil))
        ) {
            throw new Error(`Invalid snoozedUntil timestamp: "${patch.snoozedUntil}"`);
        }

        const nowIso = () => new Date(this.nowFn()).toISOString();
        const state = commitDomainTx(
            this.store,
            this.bus,
            "inbox",
            "inbox.updated",
            () => {
                const existing = this.get(cleanSessionId);
                this.store
                    .stmt(
                        `INSERT INTO session_inbox (
                            session_id, pinned, unread, group_id, group_name, snoozed_until, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(session_id) DO UPDATE SET
                            pinned = excluded.pinned,
                            unread = excluded.unread,
                            group_id = excluded.group_id,
                            group_name = excluded.group_name,
                            snoozed_until = excluded.snoozed_until,
                            updated_at = excluded.updated_at`,
                    )
                    .run(
                        cleanSessionId,
                        (patch.pinned ?? existing?.pinned ?? false) ? 1 : 0,
                        (patch.unread ?? existing?.unread ?? false) ? 1 : 0,
                        pickNullable(patch.groupId, existing?.groupId),
                        pickNullable(patch.groupName, existing?.groupName),
                        pickNullable(patch.snoozedUntil, existing?.snoozedUntil),
                        nowIso(),
                    );
                const updated = this.get(cleanSessionId)!;
                return { result: updated, payload: { inbox: updated } };
            },
            nowIso,
        );

        if (state.snoozedUntil) {
            this.scheduleSnoozeTimer(cleanSessionId, state.snoozedUntil);
        } else {
            this.clearSnoozeTimer(cleanSessionId);
        }
        return state;
    }

    rebuildSnoozeTimers(): void {
        if (this.closed) return;
        this.clearAllTimers();

        const rows = this.store
            .stmt(
                `SELECT session_id, snoozed_until FROM session_inbox
                 WHERE snoozed_until IS NOT NULL`,
            )
            .all() as { session_id: string; snoozed_until: string }[];

        const currentMs = this.nowFn();
        for (const row of rows) {
            const targetMs = Date.parse(row.snoozed_until);
            if (Number.isNaN(targetMs) || targetMs <= currentMs) {
                this.expireSnooze(row.session_id);
            } else {
                this.scheduleSnoozeTimer(row.session_id, row.snoozed_until);
            }
        }
    }

    activeTimerCount(): number {
        return this.snoozeTimers.size;
    }

    close(): void {
        this.closed = true;
        this.clearAllTimers();
    }

    private scheduleSnoozeTimer(sessionId: string, snoozedUntil: string): void {
        this.clearSnoozeTimer(sessionId);
        if (this.closed) return;

        const targetMs = Date.parse(snoozedUntil);
        if (Number.isNaN(targetMs)) return;

        const delayMs = Math.min(Math.max(0, targetMs - this.nowFn()), MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            this.snoozeTimers.delete(sessionId);
            if (this.closed) return;
            if (this.nowFn() < targetMs) {
                this.scheduleSnoozeTimer(sessionId, snoozedUntil);
                return;
            }
            this.expireSnooze(sessionId);
        }, delayMs);
        timer.unref?.();
        this.snoozeTimers.set(sessionId, timer);
    }

    private expireSnooze(sessionId: string): void {
        if (this.closed) return;
        this.clearSnoozeTimer(sessionId);

        const nowIso = () => new Date(this.nowFn()).toISOString();
        commitDomainTx(
            this.store,
            this.bus,
            "inbox",
            "inbox.updated",
            () => {
                const existing = this.get(sessionId);
                if (!existing?.snoozedUntil) {
                    return { result: undefined, payload: null, skipPublish: true };
                }
                const targetMs = Date.parse(existing.snoozedUntil);
                if (!Number.isNaN(targetMs) && targetMs > this.nowFn()) {
                    return { result: undefined, payload: null, skipPublish: true };
                }

                this.store
                    .stmt(
                        `UPDATE session_inbox
                         SET snoozed_until = NULL, unread = 1, updated_at = ?
                         WHERE session_id = ?`,
                    )
                    .run(nowIso(), sessionId);
                const updated = this.get(sessionId);
                if (!updated) return { result: undefined, payload: null, skipPublish: true };
                return {
                    result: updated,
                    payload: { inbox: updated, snoozeExpired: true },
                };
            },
            nowIso,
        );
    }

    private clearSnoozeTimer(sessionId: string): void {
        const existing = this.snoozeTimers.get(sessionId);
        if (existing) {
            clearTimeout(existing);
            this.snoozeTimers.delete(sessionId);
        }
    }

    private clearAllTimers(): void {
        for (const timer of this.snoozeTimers.values()) clearTimeout(timer);
        this.snoozeTimers.clear();
    }
}
