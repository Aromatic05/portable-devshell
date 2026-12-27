import stringWidth from "string-width";
import { DEFAULT_GLOBAL_SETTINGS, parseAgentPath } from "@portable-devshell/harness-contracts";
import type * as K from "@portable-devshell/harness-contracts";
import * as CR from "@portable-devshell/harness-client-runtime";

import { splitComposerGraphemes } from "../interaction/ComposerState.js";
import { wrapAnsi } from "../terminal/MarkdownRenderer.js";

export const formatExecutionModeLabel = CR.formatExecutionModeLabel;
export const isAbortableRunState = CR.isThreadActiveRunState;
export type DetailTab = "transcript" | "approvals" | "memory" | "diff";
export const DETAIL_TABS: readonly DetailTab[] = ["transcript", "approvals", "memory", "diff"];
export const EXECUTION_MODES: readonly K.ExecutionMode[] = [
    "local-hybrid",
    "devshell-strict",
    "devshell-disabled",
];
export const APPROVAL_DECISION_PAST_TENSE: Readonly<Record<K.ApprovalDecision, string>> = {
    approve: "approved",
    approve_session: "approved for session",
    approve_rule: "approved with rule",
    approve_project_rule: "approved with project rule",
    deny: "denied",
};
export interface NewThreadDefaults {
    projectId?: string;
    driverInstanceId?: string;
    approvalProfile: K.ApprovalProfile;
    executionMode: K.ExecutionMode;
    worktree: boolean;
}
export type TreeRow =
    | {
          kind: "project";
          key: string;
          projectId: string;
          name: string;
          instance: string;
          targetLabel: string;
          threadCount: number;
          pendingApprovalCount: number;
      }
    | {
          kind: "thread";
          key: string;
          threadId: string;
          projectId: string;
          sid: string;
          path: string;
          parentThreadId?: string;
          depth: number;
          label: string;
          title: string;
          driverTag: string;
          driverKind: K.DriverKind;
          executionMode: K.ExecutionMode;
          runState: K.RunState;
          lifecycle: K.ThreadLifecycle;
          statusGlyph: string;
          pendingApprovalCount: number;
          childCount: number;
          collapsed: boolean;
          selected: boolean;
          isBot: boolean;
          botPersonaName?: string;
          isSideChat?: boolean;
          isSnoozed?: boolean;
          channelBindingCount: number;
          activeTriggerCount: number;
      };

type TR = K.ThreadRecord;
type PR = K.ProjectRecord;
type DS = K.DriverStatusEntry;
type BS = K.BotStatusEntry;
type CS = CR.HarnessClientState;

export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const ws = (s: string) => s.replace(/\s+/gu, " ").trim();
export const prev = (s: string, max = 120) => {
    const n = ws(s);
    return n.length <= max ? n : `${n.slice(0, Math.max(1, max - 1))}…`;
};
export const prevJson = (v: K.JsonValue, max = 80) => {
    try {
        return prev(JSON.stringify(v), max);
    } catch {
        return "";
    }
};
export const isObj = (v: K.JsonValue | undefined): v is K.JsonObject =>
    typeof v === "object" && v !== null && !Array.isArray(v);
export const fmtDur = (ms: number) =>
    !Number.isFinite(ms) || ms < 0
        ? "0ms"
        : ms < 1000
          ? CR.formatDurationMs(ms)
          : CR.formatElapsedDuration(ms).replace(/\s+/gu, "");
export const aliasMap = <V extends string>(spec: readonly (readonly [V, string])[]) => {
    const out: Record<string, V> = {};
    for (const [val, keys] of spec) for (const k of keys.split(" ")) out[k] = val;
    return out;
};
export const fmtMatchers = (arr: readonly unknown[], max: number, sep: string) => {
    const one = (m: unknown) =>
        isObj(m as K.JsonValue) ? formatEventMatcherSummary(m as K.JsonObject) : String(m);
    const tail = arr.length > max ? `${sep === ", " ? ", " : ""}+${arr.length - max}` : "";
    return `${arr.slice(0, max).map(one).join(sep)}${tail}`;
};
const pushSec = <T>(
    out: string[],
    hdr: string,
    xs: readonly T[],
    empty: string,
    fn: (x: T) => void,
) => {
    out.push(hdr);
    if (!xs.length) out.push(`  ${empty}`);
    else xs.forEach(fn);
};

export const formatReadOnlyThreadMessage = (t: Pick<TR, "lifecycle">): string =>
    `Thread is ${t.lifecycle === "archived" ? "archived" : "terminated"} (read-only).`;
const RUN_GLYPHS = aliasMap<string>([
    ["●", "running starting settling"],
    ["◔", "queued"],
    ["!", "waiting_approval"],
    ["✗", "failed"],
    ["⊘", "aborted interrupted"],
    ["✓", "completed"],
    ["○", "idle"],
]);
export const getThreadRunStatusGlyph = (rs: K.RunState, lc: K.ThreadLifecycle, pend: number) =>
    lc === "terminated"
        ? "×"
        : lc === "archived"
          ? "◌"
          : pend > 0
            ? "!"
            : lc === "settled"
              ? "✓"
              : (RUN_GLYPHS[rs] ?? "○");
export const isReadOnlyThread = (t: Pick<TR, "lifecycle">) =>
    t.lifecycle === "terminated" || t.lifecycle === "archived";

const MODE_ALIASES = aliasMap<K.ExecutionMode>([
    ["local-hybrid", "local-hybrid hybrid"],
    ["devshell-strict", "devshell-strict strict full full-devshell"],
    ["devshell-disabled", "devshell-disabled off disabled none no-devshell"],
]);
const APPROVAL_ALIASES = aliasMap<K.ApprovalProfile>([
    ["plan", "plan"],
    ["supervised", "supervised ask"],
    ["workspace-auto", "workspace-auto workspace auto"],
    ["full-auto", "full-auto full yolo"],
]);
export const parseExecutionModeInput = (raw: string) => MODE_ALIASES[raw.trim().toLowerCase()];
export const parseApprovalProfileInput = (raw: string) =>
    APPROVAL_ALIASES[raw.trim().toLowerCase()];
export const getAvailableExecutionModes = (drv?: Pick<DS, "capabilities">) =>
    drv && !drv.capabilities.disableBuiltinTools
        ? (["local-hybrid", "devshell-disabled"] as const)
        : EXECUTION_MODES;
export function cycleExecutionMode(cur: K.ExecutionMode, drv?: Pick<DS, "capabilities">) {
    const avail = getAvailableExecutionModes(drv);
    const start = Math.max(0, EXECUTION_MODES.indexOf(cur));
    for (let s = 1; s <= EXECUTION_MODES.length; s += 1) {
        const next = EXECUTION_MODES[(start + s) % EXECUTION_MODES.length];
        if (avail.includes(next)) return next;
    }
    return avail[0] ?? "local-hybrid";
}

function resolveSetting<KN extends "defaultApprovalProfile" | "defaultExecutionMode">(
    st: CS,
    key: KN,
    tv: K.GlobalSettings[KN] | undefined,
    t?: TR,
    p?: PR,
    d?: DS,
) {
    const proj = p ?? (t ? st.projects[t.projectId] : undefined);
    const drv = d ?? (t ? st.drivers.find((x) => x.config.id === t.driverInstanceId) : undefined);
    return (tv ??
        proj?.[key] ??
        drv?.config[key] ??
        (st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS)[key]) as K.GlobalSettings[KN];
}
export const resolveEffectiveApprovalProfile = (st: CS, t?: TR, p?: PR, d?: DS) =>
    resolveSetting(st, "defaultApprovalProfile", t?.approvalProfile, t, p, d);
export const resolveEffectiveExecutionMode = (st: CS, t?: TR, p?: PR, d?: DS) =>
    resolveSetting(st, "defaultExecutionMode", t?.executionMode, t, p, d);

export function resolveNewThreadDefaults(st: CS, proj?: PR, drv?: DS): NewThreadDefaults {
    const o = st.activeThreadId ? st.threads[st.activeThreadId] : undefined;
    const p =
        proj ??
        (o ? st.projects[o.projectId] : undefined) ??
        Object.values(st.projects).sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id))[0];
    const d =
        drv ??
        (p?.defaultDriverInstanceId
            ? st.drivers.find((x) => x.config.id === p.defaultDriverInstanceId)
            : undefined) ??
        st.drivers.find((x) => x.config.enabled && x.available) ??
        st.drivers[0];
    const gs = st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    let executionMode =
        p?.defaultExecutionMode ?? d?.config.defaultExecutionMode ?? gs.defaultExecutionMode;
    if (executionMode === "devshell-strict" && d && !d.capabilities.disableBuiltinTools)
        executionMode = "local-hybrid";
    return {
        ...(p ? { projectId: p.id } : {}),
        ...(d ? { driverInstanceId: d.config.id } : {}),
        approvalProfile:
            p?.defaultApprovalProfile ??
            d?.config.defaultApprovalProfile ??
            gs.defaultApprovalProfile,
        executionMode,
        worktree: p?.gitWorktreeDefault ?? gs.defaultWorktree,
    };
}

export function resolveSendMode(st: CS, act?: TR): K.InteractMode {
    if (!act || !CR.isThreadActiveRunState(act.runState)) return "followUp";
    if ((st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS).followUpBehavior === "queue")
        return "followUp";
    return st.drivers.find((x) => x.config.id === act.driverInstanceId)?.capabilities.steer
        ? "steer"
        : "followUp";
}
export const isBotSessionThread = (t?: Pick<TR, "isBot" | "origin">) =>
    Boolean(t && (t.isBot || t.origin === "bot"));
export const getEffectivePlanSteps = (
    t?: Pick<TR, "planSteps">,
    d?: Pick<CR.ThreadDetailState, "planSteps">,
) => (d?.planSteps?.length ? d.planSteps : t?.planSteps?.length ? t.planSteps : []);
export const formatPlanProgressBadge = (steps?: readonly K.ThreadPlanStep[]) =>
    steps?.length ? `Tasks ${steps.filter((s) => s.status === "done").length}/${steps.length}` : "";
export function formatPlanProgressLine(steps?: readonly K.ThreadPlanStep[], maxW?: number) {
    if (!steps?.length) return "";
    const done = steps.filter((s) => s.status === "done").length;
    const f = (s: string) => steps.find((x) => x.status === s);
    const [act, blk, pnd] = [f("in_progress"), f("blocked"), f("pending")];
    const suf = act
        ? ` · ▶ ${ws(act.title)}`
        : blk
          ? ` · ! blocked: ${ws(blk.title)}`
          : done === steps.length
            ? " · ✓ all done"
            : pnd
              ? ` · ○ ${ws(pnd.title)}`
              : "";
    const line = `Tasks ${done}/${steps.length}${suf}`;
    return maxW !== undefined ? truncateToWidth(line, maxW) : line;
}

const threadList = <T extends { threadId: string }>(
    tid: string | undefined,
    det: readonly T[] | undefined,
    all: readonly T[],
    sortFn: (a: T, b: T) => number,
): readonly T[] => (tid ? [...(det ?? all.filter((x) => x.threadId === tid))].sort(sortFn) : []);
export const getTriggersForThread = (st: CS, tid?: string) =>
    threadList(
        tid,
        tid ? st.threadDetails[tid]?.triggers : undefined,
        st.triggers,
        (a, b) => Number(b.enabled) - Number(a.enabled) || cmp(a.label, b.label) || cmp(a.id, b.id),
    );
export const getChannelBindingsForThread = (st: CS, tid?: string) =>
    threadList(
        tid,
        tid ? st.threadDetails[tid]?.channelBindings : undefined,
        st.channelBindings,
        (a, b) => cmp(a.channelId, b.channelId) || cmp(a.id, b.id),
    );
const botName = (t: TR) => t.botPersona?.name?.trim() || t.title || t.path;
export const getBotSessionThreads = (st: CS): TR[] =>
    Object.values(st.threads)
        .filter(isBotSessionThread)
        .sort((a, b) => cmp(botName(a), botName(b)) || cmp(a.path, b.path) || cmp(a.id, b.id));

export function formatEventMatcherSummary(matcher: K.EventMatcher | K.JsonObject): string {
    const r = matcher as Record<string, unknown>;
    if (r.kind === "timer" && typeof r.afterMs === "number" && !r.cron)
        return `timer:${fmtDur(r.afterMs)}`;
    return CR.formatEventMatcherSummary(matcher);
}

const chLabel = (st: CS, b: K.SessionChannelBinding) => {
    if (b.label?.trim()) return b.label.trim();
    const bot = st.bots.find((e) => e.config.id === b.channelId);
    if (bot) return `${bot.config.name}[${bot.config.kind}]`;
    const ch = st.channels.find((e) => e.id === b.channelId);
    return ch ? `${ch.name}[${ch.kind}]` : b.channelId;
};
const chFlags = (b: K.SessionChannelBinding) =>
    `${[b.inboundEnabled && "in", b.outboundEnabled && "out"].filter(Boolean).join("/") || "off"}${b.replyMode === "explicit_only" ? ",explicit" : ""}`;
const actTrgs = (trgs: readonly K.TriggerRecord[]) => trgs.filter((t) => t.enabled).length;
export const getThreadAutomations = (st: CS, tid?: string) => {
    const triggers = tid ? getTriggersForThread(st, tid) : st.triggers;
    const bindings = tid ? getChannelBindingsForThread(st, tid) : st.channelBindings;
    return { triggers, bindings, activeTriggers: actTrgs(triggers) };
};
const connStr = (bots: readonly BS[]) => `${countConnectedBots(bots)}/${bots.length} connected`;
const botStatus = (b: BS) => (b.connected ? "connected" : b.status);
const botEntry = (b: BS) => `${b.config.name}[${b.config.kind}:${botStatus(b)}]`;
const fmtBotList = (label: string, bots: readonly BS[]) =>
    `${label} (${connStr(bots)}): ${bots.map(botEntry).join(", ")}`;

export function formatTriggersSummary(st: CS, threadId?: string): string {
    const tid = threadId ?? st.activeThreadId;
    const { triggers: trgs, bindings: binds, activeTriggers: act } = getThreadAutomations(st, tid);
    if (!tid)
        return !trgs.length && !binds.length
            ? "No active thread selected (no triggers or bound channels)."
            : `Global: Triggers (${act}/${trgs.length} active) · Bound Channels (${binds.length})`;
    if (!trgs.length && !binds.length) return "No triggers or bound channels for this thread.";
    return [
        trgs.length &&
            `Triggers (${act}/${trgs.length} active): ${trgs.map((t) => `${t.label}[${fmtMatchers(t.matchers, 2, ",")}:${t.enabled ? "on" : "off"}${t.once ? ",once" : ""}]`).join(", ")}`,
        binds.length &&
            `Channels (${binds.length} bound): ${binds.map((b) => `${chLabel(st, b)}${b.targetChatId ? `@${b.targetChatId}` : ""}[${chFlags(b)}]`).join(", ")}`,
    ]
        .filter(Boolean)
        .join(" · ");
}

export function formatTriggersPanelLines(st: CS, threadId?: string): string[] {
    const tid = threadId ?? st.activeThreadId;
    const t = tid ? st.threads[tid] : undefined;
    const { triggers: trgs, bindings: binds, activeTriggers: act } = getThreadAutomations(st, tid);
    const sess = t
        ? `${isBotSessionThread(t) ? "[BOT] " : ""}${t.path}${t.botPersona?.name ? ` (${t.botPersona.name})` : ""}`
        : "(no active thread — showing global state)";
    const lines = [`SESSION: ${sess}`];
    pushSec(
        lines,
        `TRIGGERS (${act}/${trgs.length} active)`,
        trgs,
        "No triggers registered for this session.",
        (x) => {
            const fl = [
                x.once ? "once" : "repeat",
                x.deliveryMode,
                x.contextMode === "isolated" && "isolated",
                x.triggerCount > 0 && `fired:${x.triggerCount}`,
            ].filter(Boolean);
            lines.push(
                `  ${x.enabled ? "●" : "○"} ${x.label} [${x.matchers.map(formatEventMatcherSummary).join(", ") || "none"}] (${fl.join(", ")})`,
            );
            if (x.nextFireAt) lines.push(`    next: ${x.nextFireAt}`);
            if (x.lastError) lines.push(`    error: ${prev(x.lastError, 80)}`);
        },
    );
    pushSec(
        lines,
        `MOUNTED CHANNELS (${binds.length})`,
        binds,
        "No channels mounted to this session.",
        (b) =>
            lines.push(
                `  ▪ ${chLabel(st, b)} [${chFlags(b)}]${b.targetChatId ? ` · chat:${b.targetChatId}` : ""}${b.allowedChatIds?.length ? ` · allow:${b.allowedChatIds.length}` : ""}`,
            ),
    );
    return lines;
}

export const countConnectedBots = (bots: readonly BS[]) => bots.filter((b) => b.connected).length;
export const formatBotsStatusBadge = (bots: readonly BS[]) =>
    bots.length ? `Bots:${countConnectedBots(bots)}/${bots.length}` : "";
export const formatBotsSummary = (bots: readonly BS[]) =>
    bots.length ? fmtBotList("Bots", bots) : "No bots configured.";

export function formatBotsAndSessionsSummary(st: CS): string {
    const sessions = getBotSessionThreads(st);
    if (!sessions.length) return formatBotsSummary(st.bots);
    const sessStr = sessions
        .map((t) => {
            const { bindings, triggers, activeTriggers: act } = getThreadAutomations(st, t.id);
            return `${botName(t)}[ch:${bindings.length},trg:${act === triggers.length ? triggers.length : `${act}/${triggers.length}`}]`;
        })
        .join(", ");
    return `Bot Sessions (${sessions.length}): ${sessStr} · ${st.bots.length ? fmtBotList("Channels", st.bots) : "Channels: none"}`;
}

export function formatBotsPanelLines(st: CS): string[] {
    const sessions = getBotSessionThreads(st);
    const lines: string[] = [];
    pushSec(lines, `BOT SESSIONS (${sessions.length})`, sessions, "No bot sessions found.", (t) => {
        const g = getThreadRunStatusGlyph(t.runState, t.lifecycle, t.pendingApprovalCount);
        const { bindings, triggers, activeTriggers: act } = getThreadAutomations(st, t.id);
        lines.push(
            `  ${g} ${botName(t)} (${t.path}) · ch:${bindings.length} · trg:${act}/${triggers.length}${st.activeThreadId === t.id ? " [active]" : ""}`,
        );
    });
    pushSec(
        lines,
        `GLOBAL CHANNELS (${connStr(st.bots)})`,
        st.bots,
        "No global channel adapters configured.",
        (b) => {
            const ex = b.lastError || b.detail;
            lines.push(
                `  ${b.connected ? "●" : b.status === "error" ? "✗" : "○"} ${b.config.name} [${b.config.kind}:${botStatus(b)}]${ex ? ` — ${prev(ex, 60)}` : ""}`,
            );
        },
    );
    return lines;
}

export const formatCompactTokenCount = (n: number): string =>
    !Number.isFinite(n) || n < 0
        ? "0"
        : n >= 1_000 && n < 1_000_000
          ? `${(n / 1_000).toFixed(1)}k`
          : CR.formatCompactNumber(Math.round(n));
export function formatFriendlyModelLabel(t?: TR, d?: DS): string {
    const dName = d?.config.name?.trim();
    let base =
        t?.model || d?.config.model || d?.models?.length
            ? CR.resolveFriendlyModelLabel(d, t?.model, t?.driverKind)
            : dName && dName.toUpperCase() !== "ACP"
              ? dName
              : t?.driverKind === "acp"
                ? "Agent"
                : (t?.driverKind ?? "no model");
    if (base.toUpperCase() === "ACP") base = "Agent";
    return `${base}${t?.reasoningEffort && t.reasoningEffort !== "none" ? ` (${t.reasoningEffort})` : ""}`;
}
export const formatCacheHitRate = (t?: Pick<TR, "latestInputTokens" | "latestCachedTokens">) => {
    const pct = CR.computeCacheHitPct(t?.latestInputTokens, t?.latestCachedTokens);
    return pct !== undefined ? `cache ${pct}%` : "";
};
export const formatThreadStatusBadges = (
    t?: Pick<TR, "lifecycle" | "isSideChat" | "snoozedUntil" | "promptCacheExpiresAt">,
    nowMs = Date.now(),
): string[] => {
    if (!t) return [];
    const due = (iso: string | undefined, lbl: string) => {
        const ms = iso ? Date.parse(iso) - nowMs : 0;
        return ms > 0 ? `${lbl} ${fmtDur(ms)}` : "";
    };
    return [
        t.isSideChat && "side",
        t.lifecycle === "settled" && "settled",
        due(t.snoozedUntil, "snoozed"),
        due(t.promptCacheExpiresAt, "cache TTL"),
    ].filter((x): x is string => Boolean(x));
};
export const formatToolSurfaceSummary = (s?: K.ThreadToolSurfaceStats) =>
    s ? `tools ${s.directCount}c/${s.searchableCount}d` : "";
export function formatThreadContextSummary(t: TR): string {
    const [inp, win] = [t.latestInputTokens, t.contextWindow];
    if (inp !== undefined && win && win > 0)
        return `ctx ${formatCompactTokenCount(inp)}/${formatCompactTokenCount(win)} (${Math.min(100, Math.round((inp / win) * 100))}%)`;
    if (inp !== undefined) return `ctx ${formatCompactTokenCount(inp)}`;
    return t.totalTokens && t.totalTokens > 0
        ? `${formatCompactTokenCount(t.totalTokens)} tok`
        : "";
}

export function formatTelemetryFooter(o: {
    columns: number;
    thread?: TR;
    project?: PR;
    driver?: DS;
    executionMode: K.ExecutionMode;
    approvalProfile: K.ApprovalProfile;
    toolSurfaceStats?: K.ThreadToolSurfaceStats;
    bots: readonly BS[];
    planSteps?: readonly K.ThreadPlanStep[];
    activeTriggerCount?: number;
    channelBindingCount?: number;
    mouseEnabled?: boolean;
    inlineMode?: boolean;
    nowMs?: number;
}): string {
    const [budget, wide] = [Math.max(10, Math.floor(o.columns) - 2), o.columns >= 112];
    const host = o.thread?.target.instance ?? o.project?.target.instance;
    const segs = [
        o.thread && formatThreadContextSummary(o.thread),
        formatCacheHitRate(o.thread),
        ...formatThreadStatusBadges(o.thread, o.nowMs),
        formatPlanProgressBadge(o.planSteps),
        CR.formatExecutionModeLabel(o.executionMode, wide ? "long" : "compact"),
        o.approvalProfile,
        host && `[${host}]`,
        formatToolSurfaceSummary(o.toolSurfaceStats),
        o.channelBindingCount && `ch:${o.channelBindingCount}`,
        o.activeTriggerCount && `trg:${o.activeTriggerCount}`,
        o.bots.length && `Bots ${countConnectedBots(o.bots)}/${o.bots.length}`,
        o.mouseEnabled && "mouse",
        wide ? "^B sidebar · ^K palette · ^O tools · ? help" : "^B tree ^K pal ? help",
    ].filter((x): x is string => Boolean(x));
    const chosen: string[] = [];
    for (let used = 0, i = 0; i < segs.length; i += 1) {
        const need = (chosen.length ? 3 : 0) + stringWidth(segs[i]);
        if (used + need <= budget) {
            chosen.push(segs[i]);
            used += need;
        }
    }
    return chosen.length ? chosen.join(" · ") : segs[0] ? truncateToWidth(segs[0], budget) : "";
}

export function getModelPickerOptions(st: CS, act?: TR) {
    const favs = new Set(st.favoriteModels.map((f) => `${f.driverInstanceId}::${f.model}`));
    const bd = (a: boolean, b: boolean) => Number(b) - Number(a);
    return st.drivers
        .filter((d) => d.config.enabled)
        .flatMap((d) => {
            const { id: did, name: dname, driver: dkind, model: dmod } = d.config;
            const models = d.models?.length
                ? d.models
                : [{ id: dmod, label: dmod ?? dname, isDefault: true }];
            return models.map((m) => {
                const key = `${did}::${m.id ?? ""}`;
                const cur =
                    act?.driverInstanceId === did &&
                    (!d.models?.length ||
                        act.model === m.id ||
                        (!act.model && m.isDefault === true));
                const rl =
                    "reasoningLevels" in m
                        ? (m.reasoningLevels ?? d.reasoningLevels)
                        : d.reasoningLevels;
                const cw = "contextWindow" in m ? m.contextWindow : undefined;
                return {
                    key,
                    driverInstanceId: did,
                    driverName: dname,
                    driverKind: dkind,
                    ...(m.id !== undefined ? { modelId: m.id } : {}),
                    modelLabel: m.label?.trim() || m.id || dname,
                    isFavorite: m.id !== undefined && favs.has(key),
                    isCurrent: Boolean(cur),
                    available: d.available,
                    ...(cw !== undefined ? { contextWindow: cw } : {}),
                    ...(d.quotaSummary ? { quotaSummary: d.quotaSummary } : {}),
                    ...(rl ? { reasoningLevels: rl } : {}),
                };
            });
        })
        .sort(
            (a, b) =>
                bd(a.isCurrent, b.isCurrent) ||
                bd(a.isFavorite, b.isFavorite) ||
                bd(a.available, b.available) ||
                cmp(a.driverName, b.driverName) ||
                cmp(a.modelLabel, b.modelLabel),
        );
}

const threadLabel = (path: string, depth: number) => {
    if (depth === 0) return path;
    try {
        return parseAgentPath(path).name;
    } catch {
        return path.slice(path.lastIndexOf("/") + 1);
    }
};
const prepTreeThread = (t: TR): TR => {
    const selfP = t.parentThreadId === t.id;
    if (!selfP && (t.parentThreadId || t.parentPath)) return t;
    let pp: string | undefined;
    try {
        if (!t.parentPath) pp = parseAgentPath(t.path).parentPath;
    } catch {
        pp = undefined;
    }
    return {
        ...t,
        ...(selfP ? { parentThreadId: undefined } : {}),
        ...(pp ? { parentPath: pp } : {}),
    };
};

export function buildTreeRows(st: CS, collapsedIds?: ReadonlySet<string>): TreeRow[] {
    const byProj = new Map<string, TR[]>();
    for (const t of Object.values(st.threads))
        (byProj.get(t.projectId) ?? byProj.set(t.projectId, []).get(t.projectId)!).push(t);
    const pendMap = new Map<string, number>();
    for (const a of Object.values(st.pendingApprovals))
        if (a.status === "pending") pendMap.set(a.threadId, (pendMap.get(a.threadId) ?? 0) + 1);
    const pendFor = (t: TR) => Math.max(pendMap.get(t.id) ?? 0, t.pendingApprovalCount);
    const groups: (readonly [string, string, string, string])[] = Object.values(st.projects)
        .sort((a, b) => cmp(a.name, b.name) || cmp(a.id, b.id))
        .map((p) => [p.id, p.name, p.target.instance, `${p.target.instance}:${p.target.path}`]);
    for (const id of [...byProj.keys()].filter((k) => !st.projects[k]).sort(cmp)) {
        const tg = byProj.get(id)?.[0]?.target;
        groups.push([id, id, tg?.instance ?? "local", tg ? `${tg.instance}:${tg.path}` : ""]);
    }
    const sortNodes = (list: readonly CR.ThreadTreeNode[], byPath: boolean) =>
        [...list].sort(({ thread: a }, { thread: b }) =>
            byPath
                ? cmp(a.path, b.path) || cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id)
                : cmp(a.createdAt, b.createdAt) || cmp(a.path, b.path) || cmp(a.id, b.id),
        );
    const rows: TreeRow[] = [];
    for (const [id, name, instance, targetLabel] of groups) {
        const threads = byProj.get(id) ?? [];
        rows.push({
            kind: "project",
            key: `project:${id}`,
            projectId: id,
            name,
            instance,
            targetLabel,
            threadCount: threads.length,
            pendingApprovalCount: threads.reduce((s, t) => s + pendFor(t), 0),
        });
        const prep = [...threads]
            .sort((a, b) => Number(a.lifecycle === "alive") - Number(b.lifecycle === "alive"))
            .map(prepTreeThread);
        const visit = (node: CR.ThreadTreeNode) => {
            const { thread: t, depth } = node;
            const [pend, childCount] = [pendFor(t), CR.countDescendants(node)];
            const collapsed = childCount > 0 && Boolean(collapsedIds?.has(t.id));
            const persona = t.botPersona?.name?.trim();
            const { bindings, activeTriggers } = getThreadAutomations(st, t.id);
            rows.push({
                kind: "thread",
                key: `thread:${t.id}`,
                threadId: t.id,
                projectId: t.projectId,
                sid: t.sid,
                path: t.path,
                parentThreadId: t.parentThreadId,
                depth,
                label: threadLabel(t.path, depth),
                title: t.title,
                driverTag: `[${t.driverKind}]`,
                driverKind: t.driverKind,
                executionMode: t.executionMode,
                runState: t.runState,
                lifecycle: t.lifecycle,
                statusGlyph: getThreadRunStatusGlyph(t.runState, t.lifecycle, pend),
                pendingApprovalCount: pend,
                childCount,
                collapsed,
                selected: st.activeThreadId === t.id,
                isBot: isBotSessionThread(t),
                ...(persona ? { botPersonaName: persona } : {}),
                ...(t.isSideChat ? { isSideChat: true } : {}),
                ...(t.snoozedUntil && Date.parse(t.snoozedUntil) > Date.now()
                    ? { isSnoozed: true }
                    : {}),
                channelBindingCount: bindings.length,
                activeTriggerCount: activeTriggers,
            });
            if (!collapsed) for (const c of sortNodes(node.children, true)) visit(c);
        };
        for (const root of sortNodes(CR.buildThreadTree(prep), false)) visit(root);
    }
    return rows;
}

export const getSelectableThreadRows = (rows: readonly TreeRow[]) =>
    rows.filter((r): r is Extract<TreeRow, { kind: "thread" }> => r.kind === "thread");
export const getSelectableTreeRows = (rows: readonly TreeRow[]): TreeRow[] => [...rows];

export function computeTreeWindow(
    rows: readonly TreeRow[],
    key: string | undefined,
    maxRows: number,
) {
    if (maxRows <= 0 || rows.length <= maxRows)
        return {
            rows: maxRows > 0 ? [...rows] : [],
            startIndex: 0,
            hasAbove: false,
            hasBelow: false,
        };
    const idx = key
        ? rows.findIndex(
              (r) => r.key === key || (r.kind === "thread" ? r.threadId : r.projectId) === key,
          )
        : -1;
    const startIndex = Math.max(
        0,
        Math.min(rows.length - maxRows, idx === -1 ? 0 : idx - Math.floor(maxRows / 2)),
    );
    const sliced = rows.slice(startIndex, startIndex + maxRows);
    return {
        rows: sliced,
        startIndex,
        hasAbove: startIndex > 0,
        hasBelow: startIndex + sliced.length < rows.length,
    };
}

export function computeDetailScrollWindow<T>(
    items: readonly T[],
    maxLines: number,
    offset: number,
    anchor: "bottom" | "top",
) {
    const total = items.length;
    const maxOffset = total && maxLines > 0 ? Math.max(0, total - maxLines) : 0;
    const clampedOffset = Math.max(0, Math.min(maxOffset, offset));
    const startIndex =
        maxLines > 0 ? (anchor === "bottom" ? maxOffset - clampedOffset : clampedOffset) : 0;
    const endIndex = maxLines > 0 ? Math.min(total, startIndex + maxLines) : 0;
    return {
        items: items.slice(startIndex, endIndex),
        startIndex,
        endIndex,
        total,
        maxOffset,
        clampedOffset,
        hasAbove: startIndex > 0,
        hasBelow: maxLines > 0 && endIndex < total,
    };
}

const byCreated = <T extends { createdAt: string; id: string }>(arr: T[]) =>
    arr.sort((a, b) => cmp(a.createdAt, b.createdAt) || cmp(a.id, b.id));
export const getAllPendingApprovals = (st: CS) =>
    byCreated(Object.values(st.pendingApprovals).filter((a) => a.status === "pending"));
export const getPendingApprovalsForThread = (st: CS, tid?: string) =>
    tid ? byCreated(getAllPendingApprovals(st).filter((a) => a.threadId === tid)) : [];
export const getPendingQuestionsForThread = (st: CS, tid?: string) =>
    tid
        ? byCreated(st.pendingQuestions.filter((q) => q.threadId === tid && q.status === "pending"))
        : [];
export const getVisibleMemories = (mems: readonly K.MemoryRecord[], act?: TR) =>
    mems
        .filter(
            (m) =>
                m.scope === "global" ||
                (act &&
                    (m.scope === "project"
                        ? m.projectId === act.projectId
                        : m.threadId === act.id)),
        )
        .sort((a, b) => cmp(b.updatedAt, a.updatedAt) || cmp(a.key, b.key));
export const cycleDetailTab = (cur: DetailTab, rev = false) =>
    DETAIL_TABS[
        (Math.max(0, DETAIL_TABS.indexOf(cur)) + (rev ? -1 : 1) + DETAIL_TABS.length) %
            DETAIL_TABS.length
    ];

export const splitGraphemes = splitComposerGraphemes;
export const deleteLastGrapheme = (text: string) => splitGraphemes(text).slice(0, -1).join("");
function truncateEdges(text: string, maxW: number, fromHead: boolean): string {
    if (maxW <= 0) return "";
    if (stringWidth(text) <= maxW) return text;
    if (maxW === 1) return "…";
    const segs = splitGraphemes(text);
    const kept: string[] = [];
    for (let used = 0, i = 0, xs = fromHead ? segs.reverse() : segs; i < xs.length; i += 1) {
        const w = stringWidth(xs[i]);
        if (used + w > maxW - 1) break;
        kept.push(xs[i]);
        used += w;
    }
    return fromHead ? `…${kept.reverse().join("")}` : `${kept.join("")}…`;
}
export const truncateToWidth = (text: string, maxW: number) => truncateEdges(text, maxW, false);
export const truncateHeadToWidth = (text: string, maxW: number) => truncateEdges(text, maxW, true);
export function wrapLinesToWidth(lines: readonly string[], maxW: number): string[] {
    if (maxW <= 0) return [];
    const out: string[] = [];
    for (const raw of lines)
        for (const logical of raw.split(/\r?\n/u)) out.push(...wrapAnsi(logical, maxW, false));
    return out;
}
