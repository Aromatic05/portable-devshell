import { randomUUID } from "node:crypto";

import type { Store } from "./Store.js";

export interface PendingEffectRecord {
    readonly id: string;
    readonly kind: string;
    readonly payload: Record<string, unknown>;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly nextRunAt: string;
    readonly lastError?: string;
    readonly createdAt: string;
}

export type PendingEffectHandler = (
    payload: Record<string, unknown>,
    signal: AbortSignal,
) => Promise<void> | void;

export interface PendingEffectsOptions {
    readonly pollIntervalMs?: number;
    readonly baseBackoffMs?: number;
    readonly maxBackoffMs?: number;
    readonly now?: () => Date;
    readonly onError?: (error: unknown, effect: PendingEffectRecord) => void;
}

export interface PendingEffectsDrainResult {
    readonly processed: number;
    readonly succeeded: number;
    readonly failed: number;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const EXHAUSTED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function rowToEffect(row: Record<string, unknown>): PendingEffectRecord {
    let payload: Record<string, unknown> = {};
    try {
        const parsed = JSON.parse(String(row.payload_json));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
        }
    } catch {
        // Keep empty payload on corrupt JSON
    }
    return {
        id: String(row.id),
        kind: String(row.kind),
        payload,
        attempts: Number(row.attempts ?? 0),
        maxAttempts: Number(row.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        nextRunAt: String(row.next_run_at),
        ...(row.last_error ? { lastError: String(row.last_error) } : {}),
        createdAt: String(row.created_at),
    };
}

/**
 * Lightweight SQLite transactional outbox for crash-safe background side effects.
 * Enqueue inside or alongside mutations; handlers drain asynchronously with exponential backoff.
 */
export class PendingEffects {
    private readonly handlers = new Map<string, PendingEffectHandler>();
    private readonly pollIntervalMs: number;
    private readonly baseBackoffMs: number;
    private readonly maxBackoffMs: number;
    private readonly nowFn: () => Date;
    private readonly onError?: (error: unknown, effect: PendingEffectRecord) => void;
    private abortCtrl = new AbortController();
    private pollTimer?: NodeJS.Timeout;
    private soonTimer?: NodeJS.Timeout;
    private drainPromise?: Promise<PendingEffectsDrainResult>;
    private started = false;
    private lastPruneAtMs = 0;

    constructor(
        private readonly store: Store,
        options: PendingEffectsOptions = {},
    ) {
        this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 5_000);
        this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? 1_000);
        this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
        this.nowFn = options.now ?? (() => new Date());
        this.onError = options.onError;
    }

    registerHandler(kind: string, handler: PendingEffectHandler): void {
        this.handlers.set(kind, handler);
    }

    enqueue(
        kind: string,
        payload: Record<string, unknown>,
        opts: { readonly maxAttempts?: number; readonly delayMs?: number } = {},
    ): string {
        const id = `eff_${randomUUID().slice(0, 12)}`;
        const nowMs = this.nowFn().getTime();
        const delayMs = Math.max(0, opts.delayMs ?? 0);
        this.store
            .stmt(
                `INSERT INTO pending_effects (id, kind, payload_json, attempts, max_attempts, next_run_at, created_at)
                 VALUES (?, ?, ?, 0, ?, ?, ?)`,
            )
            .run(
                id,
                kind,
                JSON.stringify(payload),
                Math.max(1, Math.trunc(opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)),
                new Date(nowMs + delayMs).toISOString(),
                new Date(nowMs).toISOString(),
            );
        this.store.noteWrite();
        if (this.started && delayMs === 0) {
            this.store.onAfterCommit(() => this.scheduleSoon());
        }
        return id;
    }

    listPending(opts: { readonly includeExhausted?: boolean } = {}): PendingEffectRecord[] {
        const where = opts.includeExhausted ? "" : " WHERE attempts < max_attempts";
        return (
            this.store
                .stmt(
                    `SELECT * FROM pending_effects${where} ORDER BY next_run_at ASC, created_at ASC`,
                )
                .all() as Record<string, unknown>[]
        ).map(rowToEffect);
    }

    pruneExhausted(): number {
        const nowMs = this.nowFn().getTime();
        const cutoff = new Date(nowMs - EXHAUSTED_RETENTION_MS).toISOString();
        const info = this.store
            .stmt("DELETE FROM pending_effects WHERE attempts >= max_attempts AND created_at < ?")
            .run(cutoff);
        const deleted = Number(info.changes);
        if (deleted > 0) this.store.noteWrite();
        this.lastPruneAtMs = nowMs;
        return deleted;
    }

    start(): void {
        if (this.started) return;
        this.started = true;
        this.abortCtrl = new AbortController();
        this.pruneExhausted();
        this.pollTimer = setInterval(() => void this.drain().catch(() => {}), this.pollIntervalMs);
        this.pollTimer.unref();
        void this.drain().catch(() => {});
    }

    async stop(timeoutMs = 2_000): Promise<void> {
        this.started = false;
        if (this.pollTimer) clearInterval(this.pollTimer);
        if (this.soonTimer) clearTimeout(this.soonTimer);
        this.pollTimer = undefined;
        this.soonTimer = undefined;
        this.abortCtrl.abort();
        const active = this.drainPromise;
        if (!active) return;
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                active.catch(() => {}),
                new Promise<void>((res) => {
                    timer = setTimeout(res, Math.max(50, timeoutMs));
                    timer.unref();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async drain(opts: { readonly limit?: number } = {}): Promise<PendingEffectsDrainResult> {
        const limit = Math.max(1, Math.trunc(opts.limit ?? 50));
        if (this.drainPromise) {
            await this.drainPromise.catch(() => {});
            if (this.abortCtrl.signal.aborted) return { processed: 0, succeeded: 0, failed: 0 };
        }
        if (this.drainPromise) return this.drainPromise;
        const run = this.#drainInternal(limit).finally(() => {
            if (this.drainPromise === run) this.drainPromise = undefined;
        });
        this.drainPromise = run;
        return run;
    }

    private scheduleSoon(): void {
        if (!this.started || this.soonTimer) return;
        this.soonTimer = setTimeout(() => {
            this.soonTimer = undefined;
            if (this.started) void this.drain().catch(() => {});
        }, 0);
        this.soonTimer.unref();
    }

    async #drainInternal(limit: number): Promise<PendingEffectsDrainResult> {
        const nowMs = this.nowFn().getTime();
        if (this.lastPruneAtMs === 0 || nowMs - this.lastPruneAtMs >= PRUNE_INTERVAL_MS) {
            this.pruneExhausted();
        }
        const registeredKinds = Array.from(this.handlers.keys());
        if (registeredKinds.length === 0) {
            return { processed: 0, succeeded: 0, failed: 0 };
        }
        const placeholders = registeredKinds.map(() => "?").join(", ");
        const rows = this.store
            .stmt(
                `SELECT * FROM pending_effects
                 WHERE attempts < max_attempts AND next_run_at <= ? AND kind IN (${placeholders})
                 ORDER BY next_run_at ASC, created_at ASC
                 LIMIT ?`,
            )
            .all(new Date(nowMs).toISOString(), ...registeredKinds, limit) as Record<
            string,
            unknown
        >[];

        let processed = 0;
        let succeeded = 0;
        let failed = 0;

        for (const row of rows) {
            if (this.abortCtrl.signal.aborted) break;
            const effect = rowToEffect(row);
            const handler = this.handlers.get(effect.kind);
            if (!handler) continue;

            processed += 1;
            try {
                await handler(effect.payload, this.abortCtrl.signal);
                if (this.abortCtrl.signal.aborted) break;
                this.store.stmt("DELETE FROM pending_effects WHERE id = ?").run(effect.id);
                this.store.noteWrite();
                succeeded += 1;
            } catch (err) {
                if (this.abortCtrl.signal.aborted) break;
                failed += 1;
                const nextAttempts = effect.attempts + 1;
                const delayMs = Math.min(
                    this.maxBackoffMs,
                    this.baseBackoffMs * 2 ** (nextAttempts - 1),
                );
                const nextRunAt = new Date(this.nowFn().getTime() + delayMs).toISOString();
                const lastError = err instanceof Error ? err.message : String(err);
                this.store
                    .stmt(
                        "UPDATE pending_effects SET attempts = ?, next_run_at = ?, last_error = ? WHERE id = ?",
                    )
                    .run(nextAttempts, nextRunAt, lastError.slice(0, 1000), effect.id);
                this.store.noteWrite();
                this.onError?.(err, { ...effect, attempts: nextAttempts, nextRunAt, lastError });
            }
        }
        return { processed, succeeded, failed };
    }
}
