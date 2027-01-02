import type { ChangeEventEnvelope, SessionInboxState } from "@portable-devshell/harness-contracts";

import {
    asObj,
    commitDomainTx,
    optStr,
    pickNullable,
    type ChangeBus,
    type Store,
} from "../../base/index.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface InboxDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly now?: () => number;
    readonly isSessionActive?: (sessionId: string) => boolean;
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
    private readonly isSessionActive?: (sessionId: string) => boolean;
    private readonly snoozeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private unsubscribeBus?: () => void;
    private closed = false;

    constructor(options: InboxDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.nowFn = options.now ?? (() => Date.now());
        this.isSessionActive = options.isSessionActive;
        this.rebuildSnoozeTimers();
    }

    start(): void {
        if (this.closed) return;
        this.rebuildSnoozeTimers();
        if (!this.unsubscribeBus) {
            this.unsubscribeBus = this.bus.subscribeTopic("session", (event) =>
                this.onSessionEvent(event),
            );
        }
    }

    stop(): void {
        this.closed = true;
        this.unsubscribeBus?.();
        this.unsubscribeBus = undefined;
        this.clearAllTimers();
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
        this.stop();
    }

    private onSessionEvent(event: ChangeEventEnvelope): void {
        if (this.closed) return;
        if (event.kind !== "turn.completed" && event.kind !== "interaction.created") return;
        const payload = asObj(event.payload);
        if (!payload) return;

        let sessionId: string | undefined;
        if (event.kind === "turn.completed") {
            const turn = asObj(payload.turn);
            if (!turn || turn.state !== "completed") return;
            const thread = asObj(payload.thread);
            sessionId = optStr(thread?.sessionId) ?? optStr(payload.sessionId);
            if (!sessionId && typeof turn.threadId === "string") {
                const row = this.store
                    .stmt("SELECT session_id FROM threads WHERE id = ?")
                    .get(turn.threadId) as { session_id: string } | undefined;
                sessionId = row?.session_id;
            }
        } else {
            const interaction = asObj(payload.interaction);
            const threadId = optStr(interaction?.threadId) ?? optStr(payload.threadId);
            if (threadId) {
                const row = this.store
                    .stmt("SELECT session_id FROM threads WHERE id = ?")
                    .get(threadId) as { session_id: string } | undefined;
                sessionId = row?.session_id;
            }
        }
        if (!sessionId || this.isSessionActive?.(sessionId)) return;
        const sess = this.store
            .stmt("SELECT lifecycle FROM sessions WHERE id = ?")
            .get(sessionId) as { lifecycle: string } | undefined;
        if (!sess || sess.lifecycle === "archived") return;
        if (this.get(sessionId)?.unread) return;
        try {
            this.patch(sessionId, { unread: true });
        } catch {
            // ignore races with session deletion
        }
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
