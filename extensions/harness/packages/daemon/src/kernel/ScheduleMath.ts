import type * as C from "@portable-devshell/harness-contracts";
import { Cron } from "croner";

const EVERY_RE = /^@every\s+(\d+)(ms|s|m|h|d)$/iu;
const EVERY_MULTIPLIERS: Readonly<Record<string, number>> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
};
const LEADING_SLASH_FIELD_RE = /(?:^|[\s,])\//u;

export function computeNextCronFireAt(
    cronExpr: string,
    afterMs: number,
    timezone?: string,
): number | undefined {
    if (!Number.isFinite(afterMs)) return undefined;
    const expr = cronExpr.trim();
    if (!expr) return undefined;
    const every = EVERY_RE.exec(expr);
    if (every) {
        const amount = Number.parseInt(every[1]!, 10);
        const unit = every[2]!.toLowerCase();
        const mult = EVERY_MULTIPLIERS[unit];
        return Number.isInteger(amount) && amount > 0 && mult !== undefined
            ? afterMs + amount * mult
            : undefined;
    }
    if (LEADING_SLASH_FIELD_RE.test(expr)) return undefined;
    if (!expr.startsWith("@") && expr.split(/\s+/u).length < 5) return undefined;
    try {
        const tz = timezone?.trim();
        const job = new Cron(expr, {
            paused: true,
            sloppyRanges: true,
            ...(tz ? { timezone: tz } : {}),
        });
        const next = job.nextRun(new Date(afterMs));
        return next ? next.getTime() : undefined;
    } catch {
        return undefined;
    }
}

export function computeTimerMatcherFireAt(
    m: C.TimerEventMatcher,
    nowMs = Date.now(),
): number | undefined {
    if (typeof m.afterMs === "number" && Number.isFinite(m.afterMs))
        return nowMs + Math.max(0, m.afterMs);
    if (typeof m.at === "string" && m.at.trim()) {
        const ts = Date.parse(m.at);
        return Number.isNaN(ts) ? undefined : ts;
    }
    return typeof m.cron === "string" && m.cron.trim()
        ? computeNextCronFireAt(m.cron, nowMs)
        : undefined;
}

function earliestTimerIso(
    matchers: readonly C.EventMatcher[],
    calc: (m: C.TimerEventMatcher) => number | undefined,
): string | undefined {
    let earliest: number | undefined;
    for (const m of matchers) {
        if (m.kind !== "timer") continue;
        const ts = calc(m);
        if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
    }
    return earliest !== undefined ? new Date(earliest).toISOString() : undefined;
}

export const computeTriggerInitialNextFireAt = (
    matchers: readonly C.EventMatcher[],
    nowMs = Date.now(),
): string | undefined => earliestTimerIso(matchers, (m) => computeTimerMatcherFireAt(m, nowMs));

export const computeTriggerRecurringNextFireAt = (
    trigger: C.TriggerRecord,
    nowMs = Date.now(),
): string | undefined =>
    trigger.once
        ? undefined
        : earliestTimerIso(trigger.matchers, (m) =>
              m.cron
                  ? computeNextCronFireAt(m.cron, nowMs)
                  : typeof m.afterMs === "number" && Number.isFinite(m.afterMs) && m.afterMs > 0
                    ? nowMs + m.afterMs
                    : undefined,
          );
