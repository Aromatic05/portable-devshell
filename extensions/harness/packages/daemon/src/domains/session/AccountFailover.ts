import type {
    AttachmentRef,
    DriverInstanceConfig,
    DriverQuotaSnapshot,
    Session,
    Turn,
} from "@portable-devshell/harness-contracts";
import type { TurnOutcome } from "@portable-devshell/harness-driver-core";

import type { ProviderDomain } from "../provider/ProviderDomain.js";
import type { EraHandoffResult } from "./EraHandoff.js";
import { ev, newId, type SessionStore } from "./SessionStore.js";

const USAGE_LIMIT_ERR_RE =
    /(?:(?:http(?:\s+status)?|status(?:[\s_]?code)?|response)[\s:=]+429\b|\(429\)|\[429\]|\b429\s+too\s+many\s+requests\b|\b(?:rate[-_\s]?limit(?:ed)?|usage[-_\s]?limit(?:ed)?|quota\s+(?:exceeded|exhausted)|too\s+many\s+requests|hit\s+your\s+(?:usage|rate)\s+limit|out\s+of\s+quota)\b)/iu;

const UNAUTH_STATUSES = new Set([
    "unauthenticated",
    "missing_api_key",
    "logged_out",
    "expired",
    "error",
]);

export interface UsageLimitFailoverDeps {
    readonly s: SessionStore;
    readonly providers: ProviderDomain;
    readonly switchDriver: (
        sessionId: string,
        targetDriverInstanceId: string,
        targetModel?: string,
    ) => Promise<Session>;
    readonly materializePendingSwitch: (sessionId: string) => Promise<EraHandoffResult | undefined>;
    readonly redispatchTurn: (
        threadId: string,
        input: {
            readonly prompt: string;
            readonly attachments?: readonly AttachmentRef[];
            readonly eraHandoff?: EraHandoffResult;
            readonly failoverHops: number;
            readonly triedDriverInstanceIds: readonly string[];
        },
    ) => Promise<unknown>;
}

export interface UsageLimitFailoverInput {
    readonly sessionId: string;
    readonly threadId: string;
    readonly turn: Turn;
    readonly outcome: TurnOutcome;
    readonly failoverHops: number;
    readonly triedDriverInstanceIds: readonly string[];
}

/** Returns true when a failed turn outcome was caused by a provider usage/rate/quota limit. */
export function isUsageLimitFailure(outcome: TurnOutcome): boolean {
    if (outcome.status !== "failed") return false;
    return (
        Boolean(outcome.usageLimitResetAt) ||
        (typeof outcome.error === "string" && USAGE_LIMIT_ERR_RE.test(outcome.error))
    );
}

function candidateUsagePct(
    driver: DriverInstanceConfig,
    snapshots: readonly DriverQuotaSnapshot[],
    nowMs: number,
): number {
    if (driver.authIdentity !== undefined && !driver.authIdentity.authenticated) return 100;
    if (
        driver.authIdentity === undefined &&
        driver.authStatus !== undefined &&
        UNAUTH_STATUSES.has(driver.authStatus.trim().toLowerCase())
    ) {
        return 100;
    }
    let maxPct = 0;
    for (const snap of snapshots) {
        if (!snap.authenticated) return 100;
        for (const win of snap.windows) {
            const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
            if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
            if (win.usedPct > maxPct) maxPct = win.usedPct;
        }
    }
    return maxPct;
}

/**
 * Selects the healthiest sibling account of the same `driver.kind` that is enabled,
 * authenticated, not rate-limited in QuotaCache, and not in `triedInstanceIds`.
 */
export function selectFailoverAccount(
    providers: ProviderDomain,
    currentDriverInstanceId: string,
    triedInstanceIds: ReadonlySet<string>,
    nowMs = Date.now(),
): DriverInstanceConfig | undefined {
    const current = providers.getDriverInstance(currentDriverInstanceId);
    if (!current) return undefined;

    let best: DriverInstanceConfig | undefined;
    let bestUsage = 100;
    for (const candidate of providers.listDrivers()) {
        if (
            candidate.id === current.id ||
            triedInstanceIds.has(candidate.id) ||
            candidate.kind !== current.kind ||
            !candidate.enabled ||
            candidate.available === false
        ) {
            continue;
        }
        const usage = candidateUsagePct(candidate, providers.getDriverQuotas(candidate.id), nowMs);
        if (usage < bestUsage) {
            best = candidate;
            bestUsage = usage;
        }
    }
    return best;
}

/** Preserves the current model on the failover target when supported, otherwise falls back. */
export function resolveFailoverModel(
    targetDriver: DriverInstanceConfig,
    currentModel?: string,
): string | undefined {
    if (currentModel) {
        const known = [...targetDriver.models, ...(targetDriver.customModels ?? [])];
        if (known.length === 0 || known.some((m) => m.id === currentModel)) return currentModel;
    }
    return targetDriver.defaultModel ?? targetDriver.models[0]?.id ?? currentModel;
}

/** Human-readable account label for status_note emission. */
export function formatAccountLabel(
    driver: DriverInstanceConfig | undefined,
    fallbackId: string,
): string {
    if (!driver) return fallbackId;
    const tag = driver.accountTag?.trim();
    return tag ? `${driver.name} (${tag})` : driver.name;
}

/**
 * Attempts at most 1 automatic cross-account failover hop per user prompt when a main-thread turn
 * hits a usage/rate limit, reusing EraHandoff (`switchDriver` + `materializePendingSwitch`).
 */
export async function attemptUsageLimitFailover(
    deps: UsageLimitFailoverDeps,
    input: UsageLimitFailoverInput,
): Promise<boolean> {
    if (input.failoverHops >= 1 || !isUsageLimitFailure(input.outcome)) return false;

    const thread = deps.s.getThread(input.threadId);
    const session = deps.s.getSession(input.sessionId);
    if (!thread || !session || thread.role !== "main" || session.activeThreadId !== thread.id) {
        return false;
    }

    const tried = new Set<string>([...input.triedDriverInstanceIds, thread.driverInstanceId]);
    const target = selectFailoverAccount(
        deps.providers,
        thread.driverInstanceId,
        tried,
        deps.s.nowFn().getTime(),
    );
    if (!target) return false;

    let era: EraHandoffResult | undefined;
    try {
        await deps.switchDriver(session.id, target.id, resolveFailoverModel(target, thread.model));
        era = await deps.materializePendingSwitch(session.id);
    } catch {
        era = undefined;
    }

    if (!era) {
        const cur = deps.s.getSession(session.id);
        if (cur?.pendingSwitch?.targetDriverInstanceId === target.id) {
            deps.s.commitEvents(() => {
                deps.s.run(
                    "UPDATE sessions SET pending_switch_json = NULL, revision = ?, updated_at = ? WHERE id = ?",
                    cur.revision + 1,
                    deps.s.nowIso(),
                    session.id,
                );
                const fresh = deps.s.getSession(session.id);
                return {
                    result: undefined,
                    events: fresh ? [ev("session.updated", { session: fresh })] : [],
                };
            });
        }
        return false;
    }

    const fromLabel = formatAccountLabel(
        deps.providers.getDriverInstance(thread.driverInstanceId),
        thread.driverInstanceId,
    );
    const toLabel = formatAccountLabel(target, target.id);
    deps.s.commitEvents(() => ({
        result: undefined,
        events: [
            deps.s.appendItemInTx({
                id: newId("itm"),
                threadId: thread.id,
                turnId: input.turn.id,
                seq: deps.s.store.nextItemSeq(thread.id),
                kind: "status_note",
                text: `Auto-switching account: ${fromLabel} -> ${toLabel}`,
                level: "info",
                createdAt: deps.s.nowIso(),
            }).event,
        ],
    }));

    await deps.redispatchTurn(era.newThread.id, {
        prompt: input.turn.prompt,
        ...(input.turn.attachments?.length ? { attachments: input.turn.attachments } : {}),
        eraHandoff: era,
        failoverHops: input.failoverHops + 1,
        triedDriverInstanceIds: [...tried, target.id],
    });
    return true;
}
