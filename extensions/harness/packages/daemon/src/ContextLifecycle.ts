import { extractUiPlainText } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";

const DEFAULT_HANDOFF_TOKENS = 16_000,
    MIN_HANDOFF_TOKENS = 1_024,
    MAX_HANDOFF_TOKENS = 64_000;
const CHARS_PER_TOKEN = 4,
    IDLE_COMPACT_LEAD_MS = 2 * 60_000,
    BG_COMPACT_RATIO = 0.65,
    FALLBACK_IDLE_TTL_MS = 15 * 60_000,
    FALLBACK_CLAUDE_IDLE_TTL_MS = 60 * 60_000;

const isHandoffNoticeItem = (item: C.StepItem): boolean =>
    item.kind === "system_notice" &&
    (item.handoff !== undefined || item.id.startsWith("notice:handoff:"));

export function evaluateCacheExpiryHandoff(
    thread: C.ThreadRecord,
    turns: readonly C.TurnRecord[],
    items: readonly C.StepItem[],
    settings: C.GlobalSettings,
    nowMs = Date.now(),
): C.ThreadPendingHandoff | undefined {
    if (!settings.autoHandoffOnCacheExpiry || thread.lifecycle !== "alive") return undefined;
    const latest = items.at(-1);
    const latestSeq = latest?.seq ?? 0;
    if (latestSeq <= 0 || !latest || isHandoffNoticeItem(latest)) return undefined;
    if ((thread.latestInputTokens ?? 0) < settings.handoffMinTokens) return undefined;

    const expiresMs = thread.promptCacheExpiresAt ? Date.parse(thread.promptCacheExpiresAt) : NaN;
    if (Number.isFinite(expiresMs)) {
        if (expiresMs > nowMs) return undefined;
    } else {
        let lastFinishedMs = NaN;
        for (let i = turns.length - 1; i >= 0; i -= 1) {
            const ts = turns[i]!.finishedAt ?? turns[i]!.startedAt;
            const ms = ts ? Date.parse(ts) : NaN;
            if (Number.isFinite(ms)) {
                lastFinishedMs = ms;
                break;
            }
        }
        const fallbackTtl =
            thread.driverKind === "claude" ? FALLBACK_CLAUDE_IDLE_TTL_MS : FALLBACK_IDLE_TTL_MS;
        if (!Number.isFinite(lastFinishedMs) || nowMs - lastFinishedMs < fallbackTtl) {
            return undefined;
        }
    }

    return {
        reason: "cache_expired",
        fromDriverInstanceId: thread.driverInstanceId,
        fromDriverKind: thread.driverKind,
        ...(thread.model ? { fromModel: thread.model } : {}),
        sourceSeq: latestSeq,
        createdAt: new Date(nowMs).toISOString(),
    };
}

export interface PortableHandoffOptions {
    readonly tokenCap?: number;
    readonly priorSummary?: string;
    readonly diffComments?: readonly C.DiffCommentRecord[];
    readonly sourceLabel?: string;
}
export interface PreparedCompaction {
    readonly sourceSeq: number;
    readonly driverInstanceId: string;
    readonly model?: string;
    readonly summary: string;
    readonly compactedUpToSeq: number;
    readonly createdAt: string;
}
type CacheThreadRef = Pick<
    C.ThreadRecord,
    "id" | "driverInstanceId" | "model" | "compactedUpToSeq"
>;

const clip = (s: string, max: number): string =>
    s.length <= max ? s : `${s.slice(0, Math.max(0, max - 3))}...`;
const oneLine = (s: string, max: number): string => clip(s.trim().replace(/\s+/gu, " "), max);
const formatMsg = (i: C.StepItem): string | undefined => {
    if (i.kind === "user_message") return i.text.trim() ? `User: ${i.text.trim()}` : undefined;
    if (i.kind === "assistant_message")
        return i.text.trim()
            ? `Assistant${i.streaming ? " (interrupted)" : ""}: ${i.text.trim()}`
            : undefined;
    if (i.kind === "ui_render") {
        const t = (i.plainText ?? extractUiPlainText(i.spec)).trim();
        return t ? `UI[${i.spec.title ?? "panel"}]: ${t}` : undefined;
    }
    return undefined;
};
const formatTool = (i: C.ToolCallStepItem): string =>
    `- ${i.toolName} (${i.status}): ${i.error?.trim() ? `error=${oneLine(i.error, 180)}` : i.output?.trim() ? oneLine(i.output, 180) : i.status}`;

export function buildPortableHandoff(
    items: readonly C.StepItem[],
    opts: PortableHandoffOptions = {},
): string {
    const budget =
        Math.min(
            MAX_HANDOFF_TOKENS,
            Math.max(MIN_HANDOFF_TOKENS, Math.floor(opts.tokenCap ?? DEFAULT_HANDOFF_TOKENS)),
        ) * CHARS_PER_TOKEN;
    const unresolved = (opts.diffComments ?? []).filter((c) => !c.resolved);
    const prior = opts.priorSummary?.trim() || "";
    if (!items.length && !unresolved.length && !prior) return "";

    const firstGoal = items.find(
        (i): i is C.UserMessageStepItem => i.kind === "user_message" && Boolean(i.text.trim()),
    );
    const header = opts.sourceLabel ? `Portable Handoff (${opts.sourceLabel})` : "Portable Handoff";
    const sections = [header];
    let used = header.length + 2;
    const push = (text: string): void => {
        if (text && used + text.length + 2 <= budget) {
            sections.push(text);
            used += text.length + 2;
        }
    };

    if (firstGoal)
        push(
            `Original Goal:\n${clip(firstGoal.text.trim(), Math.max(512, Math.floor(budget * 0.25)))}`,
        );
    if (unresolved.length) {
        const lines: string[] = [];
        const maxC = Math.max(512, Math.floor((budget - used) * 0.3));
        for (let cUsed = 28, idx = 0; idx < unresolved.length; idx += 1) {
            const c = unresolved[idx]!;
            const line = `- ${c.filePath}:${c.line}: ${clip(c.body.trim(), 240)}`;
            if (cUsed + line.length + 1 > maxC) break;
            lines.push(line);
            cUsed += line.length + 1;
        }
        if (lines.length) push(`Unresolved Diff Comments:\n${lines.join("\n")}`);
    }

    const rest = firstGoal ? items.filter((i) => i.id !== firstGoal.id) : items;
    const avail = Math.max(0, budget - used - 100);
    const msgCap = Math.max(400, Math.floor(avail * 0.45));
    const msgEntries = rest.flatMap((i) => {
        const t = formatMsg(i);
        return t ? [{ seq: i.seq, text: clip(t, msgCap) }] : [];
    });
    const toolEntries = rest
        .filter((i): i is C.ToolCallStepItem => i.kind === "tool_call")
        .map((i) => ({ seq: i.seq, text: formatTool(i) }));
    const toolReserve = toolEntries.length ? Math.min(Math.floor(avail * 0.22), 2_400) : 0;
    const included = new Set<number>(firstGoal ? [firstGoal.seq] : []);
    const pickRecent = (
        entries: readonly { seq: number; text: string }[],
        cap: number,
    ): [string[], number] => {
        const out: string[] = [];
        let rem = cap;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            const { seq, text } = entries[i]!;
            if (text.length + 1 > rem) continue;
            out.push(text);
            included.add(seq);
            rem -= text.length + 1;
        }
        return [out.reverse(), rem];
    };

    const [chosenMsgs, leftover] = pickRecent(msgEntries, Math.max(0, avail - toolReserve));
    const [chosenTools] = pickRecent(toolEntries, toolReserve + leftover);
    const omitted = rest.filter((i) => !included.has(i.seq)).map((i) => i.seq);
    if (omitted.length)
        push(
            `[Earlier history seq ${Math.min(...omitted)}..${Math.max(...omitted)} omitted — call agent_inspect(view="transcript") to inspect on demand]`,
        );
    if (prior && used + 64 < budget) {
        const pAvail = Math.min(Math.floor(budget * 0.2), budget - used - 20);
        if (pAvail > 48) push(`Prior Summary:\n${clip(prior, pAvail)}`);
    }
    if (chosenMsgs.length) push(`Recent Turns:\n${chosenMsgs.join("\n")}`);
    if (chosenTools.length) push(`Key Tool Outcomes:\n${chosenTools.join("\n")}`);
    return sections.join("\n\n").trim();
}

export function computeIdleCompactionDelayMs(
    thread: C.ThreadRecord,
    turns: readonly C.TurnRecord[],
    settings: C.GlobalSettings,
    hasPendingWork: boolean,
    nowMs = Date.now(),
): number | undefined {
    const expiresMs = thread.promptCacheExpiresAt ? Date.parse(thread.promptCacheExpiresAt) : NaN;
    if (
        settings.idleCompactionMode !== "before_cache_expiry" ||
        (thread.latestInputTokens ?? 0) < settings.idleCompactionMinTokens ||
        !Number.isFinite(expiresMs) ||
        expiresMs <= nowMs ||
        turns.at(-1)?.isCompaction === true ||
        hasPendingWork ||
        thread.lifecycle !== "alive"
    )
        return undefined;
    return Math.max(0, expiresMs - IDLE_COMPACT_LEAD_MS - nowMs);
}

export class BackgroundCompactionCache {
    readonly #entries = new Map<string, PreparedCompaction>();
    shouldPrepare(
        thread: C.ThreadRecord,
        settings: C.GlobalSettings,
        contextWindow?: number,
    ): boolean {
        const cw = contextWindow ?? thread.contextWindow;
        return Boolean(
            settings.backgroundCompactionEnabled &&
            thread.lifecycle === "alive" &&
            cw &&
            cw > 0 &&
            (thread.latestInputTokens ?? 0) >=
                cw * (settings.autoCompactThresholdPct / 100) * BG_COMPACT_RATIO,
        );
    }
    set = (threadId: string, entry: PreparedCompaction): void => {
        this.#entries.set(threadId, entry);
    };
    invalidate = (threadId: string): void => {
        this.#entries.delete(threadId);
    };
    clear = (): void => {
        this.#entries.clear();
    };
    hasValid = (thread: CacheThreadRef): boolean => {
        const e = this.#entries.get(thread.id);
        return Boolean(e && this.#matches(e, thread));
    };
    takeIfValid(thread: CacheThreadRef): PreparedCompaction | undefined {
        const e = this.#entries.get(thread.id);
        this.#entries.delete(thread.id);
        return e && this.#matches(e, thread) ? e : undefined;
    }
    #matches = (e: PreparedCompaction, t: Omit<CacheThreadRef, "id">): boolean =>
        e.driverInstanceId === t.driverInstanceId &&
        (e.model ?? undefined) === (t.model ?? undefined) &&
        e.sourceSeq >= (t.compactedUpToSeq ?? 0);
}

export function formatRestartNote(lostRunsOrChildren: readonly string[]): string | undefined {
    const items = lostRunsOrChildren.map((s) => s.trim()).filter(Boolean);
    return items.length
        ? [
              "[Daemon Restart Notice] The daemon restarted while active work was in progress:",
              ...items.map((i) => `- ${i}`),
              "Inspect workspace state before continuing.",
          ].join("\n")
        : undefined;
}
