import type * as C from "@portable-devshell/harness-contracts";

const MAX_CRON_SEARCH_MINUTES = 527_040;

function matchCronField(expr: string, value: number, isDow = false): boolean {
    const t = expr.trim();
    if (t === "*") return true;
    const norm = isDow && value === 7 ? 0 : value;
    for (const raw of t.split(",")) {
        const piece = raw.trim();
        if (!piece) continue;
        const [rangePart, stepPart] = piece.split("/");
        const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
        if (!Number.isInteger(step) || step <= 0) continue;
        if (rangePart === "*") {
            if (norm % step === 0) return true;
            continue;
        }
        const rm = /^(\d+)-(\d+)$/u.exec(rangePart ?? "");
        if (rm) {
            const start = Number.parseInt(rm[1]!, 10);
            const end = Number.parseInt(rm[2]!, 10);
            const check = isDow && end === 7 && norm === 0 ? 7 : norm;
            if (check >= start && check <= end && (check - start) % step === 0) return true;
            continue;
        }
        const exact = Number.parseInt(rangePart ?? "", 10);
        if (Number.isInteger(exact) && (isDow && exact === 7 ? 0 : exact) === norm) return true;
    }
    return false;
}

export function computeNextCronFireAt(cronExpr: string, afterMs: number): number | undefined {
    const expr = cronExpr.trim();
    if (!expr) return undefined;
    const every = /^@every\s+(\d+)(ms|s|m|h)$/iu.exec(expr);
    if (every) {
        const amount = Number.parseInt(every[1]!, 10);
        return Number.isInteger(amount) && amount > 0
            ? afterMs +
                  amount * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[every[2]!.toLowerCase()]!
            : undefined;
    }
    const parts = expr.split(/\s+/u);
    if (parts.length !== 5) return undefined;
    const [minE, hourE, domE, monthE, dowE] = parts as [string, string, string, string, string];
    const c = new Date(afterMs);
    c.setSeconds(0, 0);
    c.setMinutes(c.getMinutes() + 1);
    for (let steps = 0; steps < MAX_CRON_SEARCH_MINUTES;) {
        if (!matchCronField(monthE, c.getMonth() + 1)) {
            c.setMonth(c.getMonth() + 1, 1);
            c.setHours(0, 0, 0, 0);
            steps += 1440;
            continue;
        }
        if (!matchCronField(domE, c.getDate()) || !matchCronField(dowE, c.getDay(), true)) {
            c.setDate(c.getDate() + 1);
            c.setHours(0, 0, 0, 0);
            steps += 1440;
            continue;
        }
        if (!matchCronField(hourE, c.getHours())) {
            c.setHours(c.getHours() + 1, 0, 0, 0);
            steps += 60;
            continue;
        }
        if (matchCronField(minE, c.getMinutes())) return c.getTime();
        c.setMinutes(c.getMinutes() + 1, 0, 0);
        steps += 1;
    }
    return undefined;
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
