import stringWidth from "string-width";
import {
    DEFAULT_GLOBAL_SETTINGS,
    evalUiExpr,
    evalUiVisible,
    interpolateUiText,
    parseAgentPath,
} from "@portable-devshell/harness-contracts";
import type * as K from "@portable-devshell/harness-contracts";
import * as CR from "@portable-devshell/harness-client-runtime";
import { splitComposerGraphemes } from "./ComposerState.js";
import { wrapAnsi } from "./MarkdownRenderer.js";

export const formatExecutionModeLabel = CR.formatExecutionModeLabel;
export const isAbortableRunState = CR.isThreadActiveRunState;
export type TuiMode = "browse" | "compose";
export type DetailTab = "transcript" | "approvals" | "memory" | "diff";
export type StepTone = "default" | "accent" | "muted" | "success" | "warning" | "error";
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
export interface TuiSlashSuggestion {
    name: string;
    description: string;
    argumentHint?: string;
    source: "builtin" | "harness" | "provider" | "skill";
}
export const BUILTIN_TUI_SLASH_COMMANDS: readonly TuiSlashSuggestion[] = (
    [
        ["/model", "Open driver & model picker", "[filter]"],
        ["/driver", "Switch driver instance & model", "[filter]"],
        ["/mode", "Set execution mode", "[hybrid|strict|off]"],
        ["/approval", "Set approval profile", "[plan|supervised|workspace-auto|full-auto]"],
        ["/new", "Create a new thread in active project", "[title]"],
        ["/compact", "Compact conversation context"],
        ["/fork", "Fork current thread", "[turnId|title]"],
        ["/side", "Ask a side question in a forked side chat", "<question>"],
        ["/btw", "Alias for /side (forked side chat)", "<question>"],
        ["/settle", "Mark current thread settled (or reopen)", "[reopen]"],
        ["/snooze", "Snooze thread for N minutes or clear", "<mins|off>"],
        ["/title", "Regenerate title for current thread"],
        ["/clear", "Clear current thread history"],
        ["/rollback", "Roll back last completed turn checkpoint", "[--keep-files]"],
        ["/diff", "Switch to Diff viewer tab"],
        ["/approvals", "Switch to global Approvals inbox"],
        ["/board", "Switch to Swarm Board, Memories & Hosts"],
        ["/memory", "Switch to Memories & Swarm Board"],
        ["/host", "Inspect DevShell remote hosts & environments"],
        ["/bots", "Show bot sessions & global channel adapters"],
        ["/triggers", "Show active triggers & bound channels for current thread"],
        ["/copy", "Copy latest assistant reply or diff (OSC 52)"],
        ["/mouse", "Toggle SGR mouse wheel scrolling", "[on|off]"],
        ["/help", "Show shortcuts and command reference"],
        ["/quit", "Exit Harness TUI"],
    ] as const
).map(([name, description, h]) => ({
    name,
    description,
    ...(h ? { argumentHint: h } : {}),
    source: "builtin",
}));

export type TuiSlashCommand =
    | { kind: "bots" | "help"; summary: string }
    | { kind: "triggers"; summary: string; threadId?: string }
    | { kind: "set_execution_mode"; threadId: string; executionMode: K.ExecutionMode }
    | { kind: "set_approval_profile"; threadId: string; approvalProfile: K.ApprovalProfile }
    | (NewThreadDefaults & { kind: "create_thread"; projectId: string; title?: string })
    | { kind: "open_model_picker"; query?: string }
    | { kind: "compact_thread" | "clear_thread" | "regenerate_title"; threadId: string }
    | { kind: "rollback_thread"; threadId: string; restoreFiles?: boolean }
    | { kind: "fork_thread"; threadId: string; title?: string; fromTurnId?: string }
    | { kind: "side_chat"; threadId: string; question: string }
    | { kind: "settle_thread"; threadId: string; unsettle: boolean }
    | { kind: "snooze_thread"; threadId: string; minutes: number | null }
    | { kind: "switch_tab"; tab: DetailTab; notice?: string }
    | { kind: "copy_latest" | "quit" }
    | { kind: "toggle_mouse"; enabled?: boolean }
    | { kind: "unknown"; command: string; message: string }
    | { kind: "error"; message: string };

type TR = K.ThreadRecord;
type PR = K.ProjectRecord;
type DS = K.DriverStatusEntry;
type BS = K.BotStatusEntry;
type CS = CR.HarnessClientState;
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
type ToolKind = "shell" | "event_wait" | "trigger_manage" | "channel" | "other";

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ws = (s: string) => s.replace(/\s+/gu, " ").trim();
const prev = (s: string, max = 120) => {
    const n = ws(s);
    return n.length <= max ? n : `${n.slice(0, Math.max(1, max - 1))}…`;
};
const prevJson = (v: K.JsonValue, max = 80) => {
    try {
        return prev(JSON.stringify(v), max);
    } catch {
        return "";
    }
};
const isObj = (v: K.JsonValue | undefined): v is K.JsonObject =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const field = (o: K.JsonObject | undefined, ...ks: string[]) => {
    for (const k of ks) {
        const v = o?.[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
};
const fmtDur = (ms: number) =>
    !Number.isFinite(ms) || ms < 0
        ? "0ms"
        : ms < 1000
          ? CR.formatDurationMs(ms)
          : CR.formatElapsedDuration(ms).replace(/\s+/gu, "");
const aliasMap = <V extends string>(spec: readonly (readonly [V, string])[]) => {
    const out: Record<string, V> = {};
    for (const [val, keys] of spec) for (const k of keys.split(" ")) out[k] = val;
    return out;
};
const fmtMatchers = (arr: readonly unknown[], max: number, sep: string) => {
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
const roMsg = formatReadOnlyThreadMessage;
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
    const gs = st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    return (tv ?? proj?.[key] ?? drv?.config[key] ?? gs[key]) as K.GlobalSettings[KN];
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
    const defId = p?.defaultDriverInstanceId;
    const d =
        drv ??
        (defId ? st.drivers.find((x) => x.config.id === defId) : undefined) ??
        st.drivers.find((x) => x.config.enabled && x.available) ??
        st.drivers[0];
    const gs = st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    let executionMode =
        p?.defaultExecutionMode ?? d?.config.defaultExecutionMode ?? gs.defaultExecutionMode;
    if (executionMode === "devshell-strict" && d && !d.capabilities.disableBuiltinTools)
        executionMode = "local-hybrid";
    const approvalProfile =
        p?.defaultApprovalProfile ?? d?.config.defaultApprovalProfile ?? gs.defaultApprovalProfile;
    const ids = {
        ...(p ? { projectId: p.id } : {}),
        ...(d ? { driverInstanceId: d.config.id } : {}),
    };
    return {
        ...ids,
        approvalProfile,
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
    let suf = "";
    if (act) suf = ` · ▶ ${ws(act.title)}`;
    else if (blk) suf = ` · ! blocked: ${ws(blk.title)}`;
    else if (done === steps.length) suf = " · ✓ all done";
    else if (pnd) suf = ` · ○ ${ws(pnd.title)}`;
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
    const kind = typeof r.kind === "string" ? r.kind : "event";
    const s = (k: string) => (typeof r[k] === "string" ? r[k].trim() || undefined : undefined);
    const on = s("on") ? `(${s("on")})` : "";
    if (kind === "task") return `task:${s("taskId") ?? "?"}${on}`;
    if (kind === "agent") return `agent:${s("agent") ?? s("threadId") ?? "any"}${on}`;
    if (kind === "timer") {
        if (s("cron")) return `cron:${s("cron")}`;
        if (typeof r.afterMs === "number") return `timer:${fmtDur(r.afterMs)}`;
        return s("at") ? `at:${s("at")}` : "timer";
    }
    if (kind === "callback") return `callback:${s("callbackId") ?? "auto"}`;
    if (kind === "channel")
        return `channel:${s("channelId") ?? s("bindingId") ?? "any"}${s("from") ? ` from:${s("from")}` : ""}`;
    return kind === "board" ? `board${s("topic") ? `:${s("topic")}` : ""}` : kind;
}

const chLabel = (st: CS, b: K.SessionChannelBinding) => {
    if (b.label?.trim()) return b.label.trim();
    const bot = st.bots.find((e) => e.config.id === b.channelId);
    if (bot) return `${bot.config.name}[${bot.config.kind}]`;
    const ch = st.channels.find((e) => e.id === b.channelId);
    return ch ? `${ch.name}[${ch.kind}]` : b.channelId;
};
const chFlags = (b: K.SessionChannelBinding) => {
    const dir = [b.inboundEnabled && "in", b.outboundEnabled && "out"].filter(Boolean).join("/");
    return `${dir || "off"}${b.replyMode === "explicit_only" ? ",explicit" : ""}`;
};
const actTrgs = (trgs: readonly K.TriggerRecord[]) => trgs.filter((t) => t.enabled).length;
const connStr = (bots: readonly BS[]) => `${countConnectedBots(bots)}/${bots.length} connected`;

export function formatTriggersSummary(st: CS, threadId?: string): string {
    const tid = threadId ?? st.activeThreadId;
    if (!tid)
        return !st.triggers.length && !st.channelBindings.length
            ? "No active thread selected (no triggers or bound channels)."
            : `Global: Triggers (${actTrgs(st.triggers)}/${st.triggers.length} active) · Bound Channels (${st.channelBindings.length})`;
    const [trgs, binds] = [getTriggersForThread(st, tid), getChannelBindingsForThread(st, tid)];
    if (!trgs.length && !binds.length) return "No triggers or bound channels for this thread.";
    const parts: string[] = [];
    if (trgs.length) {
        const f = (t: K.TriggerRecord) =>
            `${t.label}[${fmtMatchers(t.matchers, 2, ",")}:${t.enabled ? "on" : "off"}${t.once ? ",once" : ""}]`;
        parts.push(`Triggers (${actTrgs(trgs)}/${trgs.length} active): ${trgs.map(f).join(", ")}`);
    }
    if (binds.length) {
        const f = (b: K.SessionChannelBinding) =>
            `${chLabel(st, b)}${b.targetChatId ? `@${b.targetChatId}` : ""}[${chFlags(b)}]`;
        parts.push(`Channels (${binds.length} bound): ${binds.map(f).join(", ")}`);
    }
    return parts.join(" · ");
}

export function formatTriggersPanelLines(st: CS, threadId?: string): string[] {
    const tid = threadId ?? st.activeThreadId;
    const t = tid ? st.threads[tid] : undefined;
    const trgs = tid ? getTriggersForThread(st, tid) : st.triggers;
    const binds = tid ? getChannelBindingsForThread(st, tid) : st.channelBindings;
    const pn = t?.botPersona?.name ? ` (${t.botPersona.name})` : "";
    const sess = t
        ? `${isBotSessionThread(t) ? "[BOT] " : ""}${t.path}${pn}`
        : "(no active thread — showing global state)";
    const lines = [`SESSION: ${sess}`];
    const fmtTrg = (x: K.TriggerRecord) => {
        const fl = [
            x.once ? "once" : "repeat",
            x.deliveryMode,
            x.contextMode === "isolated" && "isolated",
            x.triggerCount > 0 && `fired:${x.triggerCount}`,
        ].filter(Boolean);
        const ms = x.matchers.map(formatEventMatcherSummary).join(", ") || "none";
        lines.push(`  ${x.enabled ? "●" : "○"} ${x.label} [${ms}] (${fl.join(", ")})`);
        if (x.nextFireAt) lines.push(`    next: ${x.nextFireAt}`);
        if (x.lastError) lines.push(`    error: ${prev(x.lastError, 80)}`);
    };
    const fmtBind = (b: K.SessionChannelBinding) => {
        const c = b.targetChatId ? ` · chat:${b.targetChatId}` : "";
        const a = b.allowedChatIds?.length ? ` · allow:${b.allowedChatIds.length}` : "";
        lines.push(`  ▪ ${chLabel(st, b)} [${chFlags(b)}]${c}${a}`);
    };
    const actTrgH = `TRIGGERS (${actTrgs(trgs)}/${trgs.length} active)`;
    pushSec(lines, actTrgH, trgs, "No triggers registered for this session.", fmtTrg);
    const chH = `MOUNTED CHANNELS (${binds.length})`;
    pushSec(lines, chH, binds, "No channels mounted to this session.", fmtBind);
    return lines;
}

export const countConnectedBots = (bots: readonly BS[]) => bots.filter((b) => b.connected).length;
export const formatBotsStatusBadge = (bots: readonly BS[]) =>
    bots.length ? `Bots:${countConnectedBots(bots)}/${bots.length}` : "";
const botEntry = (b: BS) =>
    `${b.config.name}[${b.config.kind}:${b.connected ? "connected" : b.status}]`;
export const formatBotsSummary = (bots: readonly BS[]) =>
    bots.length
        ? `Bots (${connStr(bots)}): ${bots.map(botEntry).join(", ")}`
        : "No bots configured.";

export function formatBotsAndSessionsSummary(st: CS): string {
    const sessions = getBotSessionThreads(st);
    if (!sessions.length) return formatBotsSummary(st.bots);
    const sessStr = sessions
        .map((t) => {
            const [ch, trgs] = [
                getChannelBindingsForThread(st, t.id).length,
                getTriggersForThread(st, t.id),
            ];
            const act = actTrgs(trgs);
            return `${botName(t)}[ch:${ch},trg:${act === trgs.length ? trgs.length : `${act}/${trgs.length}`}]`;
        })
        .join(", ");
    const chStr = st.bots.length
        ? `Channels (${connStr(st.bots)}): ${st.bots.map(botEntry).join(", ")}`
        : "Channels: none";
    return `Bot Sessions (${sessions.length}): ${sessStr} · ${chStr}`;
}

export function formatBotsPanelLines(st: CS): string[] {
    const sessions = getBotSessionThreads(st);
    const lines: string[] = [];
    const fmtSess = (t: TR) => {
        const g = getThreadRunStatusGlyph(t.runState, t.lifecycle, t.pendingApprovalCount);
        const ch = getChannelBindingsForThread(st, t.id).length;
        const trgs = getTriggersForThread(st, t.id);
        const tag = st.activeThreadId === t.id ? " [active]" : "";
        lines.push(
            `  ${g} ${botName(t)} (${t.path}) · ch:${ch} · trg:${actTrgs(trgs)}/${trgs.length}${tag}`,
        );
    };
    const fmtBot = (b: BS) => {
        const g = b.connected ? "●" : b.status === "error" ? "✗" : "○";
        const ex = b.lastError || b.detail;
        lines.push(
            `  ${g} ${b.config.name} [${b.config.kind}:${b.connected ? "connected" : b.status}]${ex ? ` — ${prev(ex, 60)}` : ""}`,
        );
    };
    pushSec(
        lines,
        `BOT SESSIONS (${sessions.length})`,
        sessions,
        "No bot sessions found.",
        fmtSess,
    );
    const gcH = `GLOBAL CHANNELS (${connStr(st.bots)})`;
    pushSec(lines, gcH, st.bots, "No global channel adapters configured.", fmtBot);
    return lines;
}

const normSlash = (n: string) => {
    const t = n.trim();
    return !t ? "" : t.startsWith("/") ? t : `/${t}`;
};
const KNOWN_BUILTINS = new Set([
    ...BUILTIN_TUI_SLASH_COMMANDS.map((c) => c.name.toLowerCase()),
    "/exit",
]);
const slashToken = (text: string) => {
    const t = text.trim();
    if (!t.startsWith("/")) return undefined;
    const sp = t.search(/\s/u);
    const tok = sp === -1 ? t : t.slice(0, sp);
    return /^\/[A-Za-z0-9_:-]+$/u.test(tok) ? tok.toLowerCase() : undefined;
};

export function filterSlashSuggestions(
    query: string,
    cmds?: readonly K.SlashCommandDescriptor[],
    skills?: readonly K.SlashCommandDescriptor[],
): TuiSlashSuggestion[] {
    const merged: TuiSlashSuggestion[] = [...BUILTIN_TUI_SLASH_COMMANDS];
    const seen = new Set(KNOWN_BUILTINS);
    for (const e of [...(cmds ?? []), ...(skills ?? [])]) {
        const name = normSlash(e.name);
        if (name.length <= 1 || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const h = e.argumentHint ? { argumentHint: e.argumentHint } : {};
        merged.push({ name, description: e.description, ...h, source: e.source });
    }
    const word = query.trim().toLowerCase().replace(/^\//u, "").split(/\s+/u)[0] ?? "";
    if (!word) return merged;
    const [pre, sub]: [TuiSlashSuggestion[], TuiSlashSuggestion[]] = [[], []];
    for (const it of merged) {
        const bare = it.name.slice(1).toLowerCase();
        if (bare.startsWith(word)) pre.push(it);
        else if (bare.includes(word) || it.description.toLowerCase().includes(word)) sub.push(it);
    }
    return [...pre, ...sub];
}
export const isUnknownSlashCommand = (
    text: string,
    cmds?: readonly K.SlashCommandDescriptor[],
    skills?: readonly K.SlashCommandDescriptor[],
) => {
    const tok = slashToken(text);
    return Boolean(
        tok &&
        !KNOWN_BUILTINS.has(tok) &&
        ![...(cmds ?? []), ...(skills ?? [])].some((e) => normSlash(e.name).toLowerCase() === tok),
    );
};
export function formatTuiHelpSummary(st: CS): string {
    const gs = st.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const mode = CR.formatExecutionModeLabel(gs.defaultExecutionMode, "compact");
    const bots = formatBotsStatusBadge(st.bots);
    return [
        "Commands: /model /mode /approval /new /compact /fork /side /settle /snooze /title /diff /approvals /board /copy /bots /triggers /help /quit",
        `Defaults: ${mode}, ${gs.defaultApprovalProfile}, wt:${gs.defaultWorktree ? "on" : "off"}`,
        ...(bots ? [bots] : []),
    ].join(" · ");
}

const TAB_CMDS = aliasMap<DetailTab>([
    ["diff", "/diff"],
    ["approvals", "/approvals"],
    ["memory", "/board /memory"],
]);
const WRITABLE_CMDS = {
    "/compact": ["compacting context", "compact_thread"],
    "/clear": ["clearing history", "clear_thread"],
    "/title": ["regenerating title", "regenerate_title"],
} as const;
const BOOL_ON = new Set(["on", "enable", "true"]);
const BOOL_OFF = new Set(["off", "disable", "false"]);
const REOPEN_WORDS = new Set(["reopen", "unsettle", "open"]);
const SNOOZE_OFF = new Set(["off", "clear", "none", "0"]);

export function parseTuiSlashCommand(raw: string, st: CS): TuiSlashCommand | undefined {
    const trimmed = raw.trim();
    const cmd = slashToken(trimmed);
    if (!cmd) return undefined;
    const sp = trimmed.search(/\s/u);
    const arg = sp === -1 ? "" : trimmed.slice(sp).trim();
    const err = (message: string): TuiSlashCommand => ({ kind: "error", message });
    const titleOpt = arg ? { title: arg } : {};

    if (cmd === "/bots") return { kind: "bots", summary: formatBotsAndSessionsSummary(st) };
    if (cmd === "/triggers") {
        const tid = st.activeThreadId ? { threadId: st.activeThreadId } : {};
        return { kind: "triggers", summary: formatTriggersSummary(st), ...tid };
    }
    if (cmd === "/help") return { kind: "help", summary: formatTuiHelpSummary(st) };
    if (cmd === "/quit" || cmd === "/exit") return { kind: "quit" };
    if (cmd === "/copy") return { kind: "copy_latest" };
    if (cmd === "/model" || cmd === "/driver")
        return { kind: "open_model_picker", ...(arg ? { query: arg } : {}) };
    if (TAB_CMDS[cmd]) return { kind: "switch_tab", tab: TAB_CMDS[cmd] };
    if (cmd === "/mouse") {
        const low = arg.toLowerCase();
        const enabled = BOOL_ON.has(low) ? true : BOOL_OFF.has(low) ? false : undefined;
        return enabled === undefined ? { kind: "toggle_mouse" } : { kind: "toggle_mouse", enabled };
    }
    if (cmd === "/host") {
        const ready = st.instances.filter((i) => i.ready).length;
        const list = st.instances.map((i) => `${i.name}${i.ready ? "●" : "○"}`).join(", ");
        const notice = st.instances.length
            ? `Hosts (${ready}/${st.instances.length} ready): ${list}`
            : "No DevShell instances reported.";
        return { kind: "switch_tab", tab: "memory", notice };
    }
    if (cmd === "/new") {
        const d = resolveNewThreadDefaults(st);
        return d.projectId
            ? { kind: "create_thread", ...d, projectId: d.projectId, ...titleOpt }
            : err("No project available to create a thread.");
    }

    const act = st.activeThreadId ? st.threads[st.activeThreadId] : undefined;
    const chk = (l: string) =>
        !act ? err(`Select a thread before ${l}.`) : isReadOnlyThread(act) ? err(roMsg(act)) : null;
    if (cmd === "/mode") {
        const e = chk("changing execution mode");
        if (e) return e;
        const drv = st.drivers.find((d) => d.config.id === act!.driverInstanceId);
        const mode = arg
            ? parseExecutionModeInput(arg)
            : cycleExecutionMode(act!.executionMode, drv);
        if (!mode) return err('Unknown mode. Use: "hybrid", "strict", or "off".');
        if (mode === "devshell-strict" && drv && !drv.capabilities.disableBuiltinTools)
            return err(
                `Driver "${drv.config.name}" does not support Full DevShell (devshell-strict).`,
            );
        return { kind: "set_execution_mode", threadId: act!.id, executionMode: mode };
    }
    if (cmd === "/approval") {
        const e = chk("changing approval profile");
        if (e) return e;
        const p = parseApprovalProfileInput(arg);
        const m =
            'Unknown approval profile. Use: "plan", "supervised", "workspace-auto", or "full-auto".';
        return p ? { kind: "set_approval_profile", threadId: act!.id, approvalProfile: p } : err(m);
    }
    if (cmd in WRITABLE_CMDS) {
        const [label, kind] = WRITABLE_CMDS[cmd as keyof typeof WRITABLE_CMDS];
        return chk(label) ?? { kind, threadId: act!.id };
    }
    if (cmd === "/rollback")
        return (
            chk("rolling back") ?? {
                kind: "rollback_thread",
                threadId: act!.id,
                ...(arg.split(/\s+/u).includes("--keep-files") ? { restoreFiles: false } : {}),
            }
        );
    if (cmd === "/side" || cmd === "/btw")
        return !act
            ? err("Select a thread before starting a side chat.")
            : arg
              ? { kind: "side_chat", threadId: act.id, question: arg }
              : err("Usage: /side <question> (or /btw <question>)");
    if (cmd === "/settle") {
        const low = arg.toLowerCase();
        return (
            chk("settling thread") ??
            (low && !REOPEN_WORDS.has(low)
                ? err("Usage: /settle [reopen]")
                : { kind: "settle_thread", threadId: act!.id, unsettle: REOPEN_WORDS.has(low) })
        );
    }
    if (cmd === "/snooze") {
        const e = chk("snoozing thread");
        if (e) return e;
        const low = arg.toLowerCase();
        if (SNOOZE_OFF.has(low)) return { kind: "snooze_thread", threadId: act!.id, minutes: null };
        const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr)?$/iu.exec(low);
        const minutes = m ? Math.round(Number(m[1]) * (m[2]?.startsWith("h") ? 60 : 1)) : 0;
        return minutes > 0
            ? { kind: "snooze_thread", threadId: act!.id, minutes }
            : err("Usage: /snooze <mins> or /snooze off");
    }
    const det = st.activeThreadId ? st.threadDetails[st.activeThreadId] : undefined;
    if (cmd === "/fork") {
        if (!act) return err("Select a thread before forking.");
        const isTurn =
            Boolean(arg) &&
            (Boolean(det?.turns.some((t) => t.id === arg)) ||
                /^turn[_-][A-Za-z0-9_-]+$/iu.test(arg));
        return {
            kind: "fork_thread",
            threadId: act.id,
            ...(isTurn ? { fromTurnId: arg } : titleOpt),
        };
    }
    if (!isUnknownSlashCommand(trimmed, det?.availableCommands, st.skills)) return undefined;
    const message = `Unknown slash command "${cmd}". Type /help or / to see available commands.`;
    return { kind: "unknown", command: cmd, message };
}

export const formatKeybindingHelpLine = (mode: TuiMode, cols: number) =>
    truncateToWidth(
        mode === "compose"
            ? cols < 96
                ? "COMPOSE: Enter send · /mode /new /bots /help · Esc cancel · Ctrl+C quit"
                : "COMPOSE: Enter submit · /mode /new /bots /help · Esc cancel · Backspace delete · Ctrl+C quit"
            : cols < 112
              ? "j/k nav · i msg · n new · m mode · a/r/s/d ok · x stop · Tab · q quit"
              : "BROWSE: j/k nav · Space/h/l fold · i compose · n new · m mode · a/r/s/d approve · x abort · Tab view · q quit",
        Math.max(10, cols - 4),
    );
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
    const mapDriver = (d: DS) => {
        const { id: did, name: dname, driver: dkind, model: dmod } = d.config;
        const models = d.models?.length
            ? d.models
            : [{ id: dmod, label: dmod ?? dname, isDefault: true }];
        return models.map((m) => {
            const key = `${did}::${m.id ?? ""}`;
            const cur =
                act?.driverInstanceId === did &&
                (!d.models?.length || act.model === m.id || (!act.model && m.isDefault === true));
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
    };
    const bd = (a: boolean, b: boolean) => Number(b) - Number(a);
    return st.drivers
        .filter((d) => d.config.enabled)
        .flatMap(mapDriver)
        .sort(
            (a, b) =>
                bd(a.isCurrent, b.isCurrent) ||
                bd(a.isFavorite, b.isFavorite) ||
                bd(a.available, b.available) ||
                cmp(a.driverName, b.driverName) ||
                cmp(a.modelLabel, b.modelLabel),
        );
}

export function extractAtMentionContext(text: string, cursor: number) {
    const g = splitGraphemes(text);
    const pos = Math.max(0, Math.min(g.length, Math.floor(cursor)));
    for (let i = pos - 1; i >= 0; i -= 1) {
        if (g[i] === "@")
            return i === 0 || /\s/u.test(g[i - 1])
                ? { query: g.slice(i + 1, pos).join(""), startGrapheme: i, endGrapheme: pos }
                : null;
        if (/\s/u.test(g[i])) return null;
    }
    return null;
}

const ANSI_ESC_RE = new RegExp(
    `\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[@-Z\\\\-_])`,
    "gu",
);
const SUBKIND_TOOLS = aliasMap<ToolKind>([
    ["trigger_manage", "trigger_manage"],
    ["channel", "channel send_channel bot_send"],
]);
export const classifyTuiToolKind = (toolName: string): ToolKind => {
    const sem = CR.classifySemanticTool(toolName);
    if (sem === "shell" || sem === "event_wait") return sem;
    return sem === "trigger" || sem === "channel"
        ? (SUBKIND_TOOLS[CR.normalizeToolBaseName(toolName)] ?? "other")
        : "other";
};
function sanitizeOutput(raw: string): string[] {
    const lines = raw
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map((l) => (l.includes("\r") ? (l.split("\r").reverse().find(Boolean) ?? "") : l))
        .map((l) => l.replace(ANSI_ESC_RE, "").replace(/\t/gu, "    "));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
}
const tailPrev = (out?: string) => {
    const last = out?.trim()
        ? sanitizeOutput(out)
              .reverse()
              .find((l) => l.trim())
        : undefined;
    return last ? prev(last, 64) : "";
};
const TOOL_GLYPH = { completed: "✓", failed: "✗", cancelled: "⊘", running: "●" } as const;
const WAIT_VERB = {
    running: "waiting for",
    completed: "waited for",
    cancelled: "cancelled wait for",
    failed: "wait failed for",
} as const;

export function formatCollapsedStepSummary(item: K.ToolCallStepItem | K.ThinkingStepItem): string {
    if (item.kind === "thinking") {
        const p = prev(item.text, 72);
        return `~ ${item.streaming ? "thinking…" : "thinking"}${p ? ` · ${p}` : ""}`;
    }
    const g = TOOL_GLYPH[item.status] ?? "●";
    const meta = [
        item.durationMs !== undefined && `${item.durationMs}ms`,
        item.exitCode && `exit ${item.exitCode}`,
    ].filter(Boolean);
    const mStr = meta.length ? ` (${meta.join(", ")})` : "";
    const inp = isObj(item.input) ? item.input : undefined;
    const err = item.error?.trim() ? prev(item.error, 64) : "";
    const outDet = err || (item.status === "running" ? "" : tailPrev(item.output));
    const listTail = err || tailPrev(item.output);
    const done = (base: string, d = err) => (d ? `${base} — ${d}` : base);
    const kind = classifyTuiToolKind(item.toolName);
    const pfx = `${g} ${kind}${mStr} · `;
    if (kind === "shell") {
        const cmd = ws(CR.extractShellCommand(item.input));
        if (cmd) return done(`${g} $ ${prev(cmd, 72)}${mStr}`, outDet);
    }
    if (kind === "event_wait") {
        const mode = field(inp, "match") ?? "any";
        const arr = Array.isArray(inp?.events) ? inp.events : [];
        const clause = arr.length ? `${mode} (${fmtMatchers(arr, 3, ", ")})` : mode;
        const to = typeof inp?.timeoutMs === "number" ? ` [timeout ${fmtDur(inp.timeoutMs)}]` : "";
        return done(`${pfx}${WAIT_VERB[item.status]} ${clause}${to}`, outDet);
    }
    if (kind === "trigger_manage") {
        const act = field(inp, "action") ?? "list";
        if (act === "list")
            return done(`${g} trigger_manage:list${mStr} · list triggers`, listTail);
        if (act === "delete") {
            const tid = field(inp, "triggerId", "id");
            return done(
                `${g} trigger_manage:delete${mStr} · delete trigger${tid ? ` ${tid}` : ""}`,
            );
        }
        const lbl = field(inp, "label");
        const ms = Array.isArray(inp?.matchers) ? inp.matchers : [];
        const cron = field(inp, "cronExpr");
        const tags = [
            ms.length ? fmtMatchers(ms, 2, ",") : cron ? `cron:${cron}` : "",
            field(inp, "deliveryMode"),
            inp?.once === true && "once",
            inp?.enabled === false && "disabled",
        ].filter(Boolean);
        const head = lbl ? `"${prev(lbl, 48)}"` : "trigger";
        return done(
            `${g} trigger_manage:${act}${mStr} · ${head}${tags.length ? ` [${tags.join(", ")}]` : ""}`,
        );
    }
    if (kind === "channel") {
        const act = field(inp, "action") ?? "send";
        if (act === "list") return done(`${g} channel:list${mStr} · list bound channels`, listTail);
        if (act === "reply") {
            const msg = field(inp, "text", "message");
            return done(`${g} channel:reply${mStr} · reply${msg ? `: "${prev(msg, 60)}"` : ""}`);
        }
        const tgt = field(inp, "channelId", "bindingId") ?? "channel";
        const c = field(inp, "chatId");
        const msg = field(inp, "text", "message");
        return done(
            `${g} channel:${act}${mStr} · -> ${tgt}${c ? ` (${c})` : ""}${msg ? `: "${prev(msg, 56)}"` : ""}`,
        );
    }
    const ip = prevJson(item.input, 60);
    const tail = err || (item.output?.trim() ? prev(item.output, 64) : ip !== "{}" ? ip : "");
    return done(`${g} ${item.toolName}${mStr}`, tail);
}

export function formatToolLiveTailLines(item: K.ToolCallStepItem, width: number, maxLines = 4) {
    if (item.status !== "running" || !item.output) return [];
    const kind = classifyTuiToolKind(item.toolName);
    if (kind !== "shell" && kind !== "event_wait") return [];
    const clean = sanitizeOutput(item.output);
    if (!clean.length) return [];
    const [cap, w] = [
        Math.max(1, Math.min(8, Math.floor(maxLines))),
        Math.max(8, Math.floor(width)),
    ];
    const omit = Math.max(0, clean.length - cap);
    const hdr = omit
        ? [truncateToWidth(`  │ … (+${omit} earlier ${omit === 1 ? "line" : "lines"})`, w)]
        : [];
    return [...hdr, ...clean.slice(-cap).map((l) => truncateToWidth(`  │ ${l}`, w))];
}

export function formatExpandedStepLines(
    item: K.ToolCallStepItem | K.ThinkingStepItem,
    width: number,
) {
    const bw = Math.max(8, Math.floor(width) - 2);
    if (item.kind === "thinking")
        return [
            item.streaming ? "~ [thinking…]" : "~ [thinking]",
            ...wrapLinesToWidth(item.text.split(/\r?\n/u), bw).map((l) => `  ${l}`),
        ];
    const out = [formatCollapsedStepSummary(item)];
    const sec = (title: string, raw: readonly string[]) =>
        out.push(title, ...wrapLinesToWidth(raw, bw - 2).map((l) => `    ${l}`));
    try {
        const p = JSON.stringify(item.input, null, 2);
        if (p && p !== "{}") sec("  args:", p.split(/\r?\n/u));
    } catch {
        // ignore
    }
    if (item.output?.trim()) {
        const clean = sanitizeOutput(item.output);
        const omit = Math.max(0, clean.length - 60);
        out.push("  output:");
        if (omit) out.push(`    … (${omit} earlier ${omit === 1 ? "line" : "lines"} omitted)`);
        out.push(
            ...wrapLinesToWidth(omit ? clean.slice(-60) : clean, bw - 2).map((l) => `    ${l}`),
        );
    }
    if (item.error?.trim()) sec("  error:", item.error.split(/\r?\n/u));
    return out;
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
        const pendingApprovalCount = threads.reduce((s, t) => s + pendFor(t), 0);
        rows.push({
            kind: "project",
            key: `project:${id}`,
            projectId: id,
            name,
            instance,
            targetLabel,
            threadCount: threads.length,
            pendingApprovalCount,
        });
        const prep = [...threads]
            .sort((a, b) => Number(a.lifecycle === "alive") - Number(b.lifecycle === "alive"))
            .map(prepTreeThread);
        const visit = (node: CR.ThreadTreeNode) => {
            const { thread: t, depth } = node;
            const pend = pendFor(t);
            const childCount = CR.countDescendants(node);
            const collapsed = childCount > 0 && Boolean(collapsedIds?.has(t.id));
            const persona = t.botPersona?.name?.trim();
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
                channelBindingCount: getChannelBindingsForThread(st, t.id).length,
                activeTriggerCount: actTrgs(getTriggersForThread(st, t.id)),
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
    const [hasAbove, hasBelow] = [startIndex > 0, maxLines > 0 && endIndex < total];
    return {
        items: items.slice(startIndex, endIndex),
        startIndex,
        endIndex,
        total,
        maxOffset,
        clampedOffset,
        hasAbove,
        hasBelow,
    };
}
export const formatApprovalInputPreview = (input: K.JsonValue | undefined, maxChars = 80) => {
    const p = input === undefined ? "" : prevJson(input, maxChars);
    return p === "{}" ? "" : p;
};

const STEP_TONES = aliasMap<StepTone>([
    ["error", "failed denied error"],
    ["success", "completed approved"],
    ["warning", "pending interrupted warning running cancelled"],
]);
export function formatStepLine(item: K.StepItem) {
    const mk = (
        prefix: string,
        header: string,
        tone: StepTone,
        body?: string,
        sum = body,
        sep = " ",
    ) => ({
        id: item.id,
        kind: item.kind,
        prefix,
        header,
        ...(body !== undefined ? { body } : {}),
        line: sum ? `${prefix} ${header}${sep}${sum}` : `${prefix} ${header}`,
        tone,
    });
    if (item.kind === "user_message") {
        const n = item.attachments?.length ?? 0;
        const h = `[user]${n ? ` (${n} attachment${n === 1 ? "" : "s"})` : ""}`;
        return mk(">", h, "accent", item.text, prev(item.text));
    }
    if (item.kind === "assistant_message")
        return mk(
            "<",
            item.streaming ? "[assistant…]" : "[assistant]",
            "default",
            item.text,
            prev(item.text),
        );
    if (item.kind === "thinking")
        return mk(
            "~",
            item.streaming ? "[thinking…]" : "[thinking]",
            "muted",
            prev(item.text, 100),
        );
    if (item.kind === "tool_call") {
        const raw = item.error
            ? prev(item.error, 100)
            : item.output
              ? prev(item.output, 100)
              : prevJson(item.input, 80);
        const d = raw && raw !== "{}" ? raw : undefined;
        const dur = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : "";
        const h = `[tool:${item.source}:${item.status}] ${item.toolName}${dur}`;
        return mk("*", h, STEP_TONES[item.status] ?? "warning", d, d, " — ");
    }
    if (item.kind === "agent_event") {
        const s = prev(item.summary, 100);
        const h = `[agent:${item.eventKind}] ${item.targetPath}`;
        return mk("@", h, STEP_TONES[item.eventKind] ?? "accent", s, s, " — ");
    }
    if (item.kind === "diff_summary") {
        const add = item.files.reduce((s, f) => s + f.additions, 0);
        const del = item.files.reduce((s, f) => s + f.deletions, 0);
        const cp = item.checkpointRef ? ` [${item.checkpointRef}]` : "";
        const h = `[diff] ${item.files.length} file${item.files.length === 1 ? "" : "s"} (+${add} -${del})${cp}`;
        const ns = item.files
            .slice(0, 4)
            .map((f) => f.path)
            .join(", ");
        const b =
            (item.files.length > 4 ? `${ns}, +${item.files.length - 4} more` : ns) || undefined;
        return mk("±", h, "accent", b, b, ": ");
    }
    if (item.kind === "approval") {
        const dec = item.decision ? ` (${item.decision})` : "";
        const s = prev(item.summary, 100);
        const h = `[approval:${item.status}] ${item.source}:${item.toolName}${dec}`;
        return mk("!", h, STEP_TONES[item.status] ?? "error", s, s, " — ");
    }
    if (item.kind === "ui_render") {
        const title = item.spec.title?.trim() || item.spec.summary?.trim() || "Interactive UI";
        const b = item.plainText ? prev(item.plainText, 100) : undefined;
        return mk("◈", `[ui] ${title}`, "accent", b, b, " — ");
    }
    const t = STEP_TONES[item.level] ?? "muted";
    return mk("#", `[notice:${item.level}]`, t, item.text, prev(item.text, 120));
}

const SPARK = "▁▂▃▄▅▆▇█";
const TREND = { up: "▲", down: "▼", flat: "▸" } as const;
const spark = (vs: readonly number[]) => {
    if (!vs.length) return "";
    const [lo, hi] = [Math.min(...vs), Math.max(...vs)];
    return vs
        .map((v) => SPARK[Math.min(7, Math.max(0, Math.round(((v - lo) / (hi - lo || 1)) * 7)))])
        .join("");
};
const bar = (ratio: number, len = 10) => {
    const k = Math.round(Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0)) * len);
    return `[${"█".repeat(k)}${"░".repeat(len - k)}]`;
};

export function renderUiSpecLines(spec: K.UiRenderSpec, width: number): string[] {
    const [st, w, out] = [spec.state ?? {}, Math.max(16, Math.floor(width)), [] as string[]];
    const t = (v?: string | number | boolean | null) =>
        v == null ? "" : interpolateUiText(String(v), st);
    const emit = (s: string, d = 0): void =>
        void out.push(truncateToWidth(`${"  ".repeat(d)}${s}`, w));
    if (spec.title || spec.summary)
        emit(`◈ ${t(spec.title ?? "UI")}${spec.summary ? ` — ${t(spec.summary)}` : ""}`);
    const walk = (n: K.UiNode, d: number): void => {
        if (d > 10 || !evalUiVisible(n.visible, st)) return;
        const rule = "─".repeat(Math.max(4, Math.min(w - d * 2 - 2, 48)));
        if (n.type === "box" || n.type === "grid") {
            const b = n.type === "box" && Boolean(n.border);
            if (b) emit(`┌${rule}`, d);
            n.children?.forEach((c) => walk(c, d + (b ? 1 : 0)));
            return void (b && emit(`└${rule}`, d));
        }
        if (n.type === "tabs" || n.type === "collapsible") {
            const act =
                n.type === "tabs"
                    ? (n.tabs.find((x) => x.id === n.defaultTab) ?? n.tabs[0])
                    : undefined;
            emit(
                n.type === "tabs"
                    ? n.tabs.map((x) => (x === act ? `[${t(x.label)}]` : t(x.label))).join(" | ")
                    : `${n.defaultOpen ? "▾" : "▸"} ${t(n.title)}`,
                d,
            );
            return void (n.type === "tabs" ? act?.children : n.children)?.forEach((c) =>
                walk(c, d + 1),
            );
        }
        if (n.type === "text")
            return void t(n.text)
                .split(/\r?\n/u)
                .forEach((l) => emit(l, d));
        if (n.type === "code")
            return void [
                `\`\`\`${n.language ?? ""}`,
                ...n.code
                    .split(/\r?\n/u)
                    .slice(0, 12)
                    .map((l) => `  ${l}`),
                "```",
            ].forEach((l) => emit(l, d));
        if (n.type === "table") {
            const rows = n.rows.slice(0, 20).map((r) => n.columns.map((c) => t(r[c.key] ?? "")));
            const cw = n.columns.map((c, i) =>
                Math.min(24, Math.max(t(c.label).length, ...rows.map((r) => r[i].length))),
            );
            const fmt = (cs: string[]) =>
                cs.map((v, i) => v.slice(0, cw[i]).padEnd(cw[i])).join(" | ");
            return void [
                fmt(n.columns.map((c) => t(c.label))),
                cw.map((k) => "─".repeat(k)).join("─┼─"),
                ...rows.map(fmt),
            ].forEach((l) => emit(l, d));
        }
        if (n.type === "chart") {
            if (n.title) emit(`📊 ${t(n.title)}`, d);
            const [u, maxV] = [
                n.unit ?? "",
                Math.max(1, ...n.series.flatMap((s) => s.values).map(Math.abs)),
            ];
            return n.series.length === 1 && n.labels?.length
                ? void n.series[0].values
                      .slice(0, 12)
                      .forEach((v, i) =>
                          emit(
                              `${(n.labels?.[i] ?? `#${i + 1}`).slice(0, 10).padEnd(10)} ${bar(v / maxV, 12)} ${v}${u}`,
                              d + 1,
                          ),
                      )
                : void n.series.forEach((s) =>
                      emit(
                          `${s.name}: ${spark(s.values)} (${s.values
                              .slice(0, 6)
                              .map((v) => `${v}${u}`)
                              .join(", ")})`,
                          d + 1,
                      ),
                  );
        }
        const line = (() => {
            switch (n.type) {
                case "heading":
                    return `${"#".repeat(n.level ?? 2)} ${t(n.text)}${n.subtitle ? ` — ${t(n.subtitle)}` : ""}`;
                case "badge":
                    return `[${t(n.text)}]`;
                case "callout":
                    return `┃ ${n.title ? `${t(n.title)}: ` : ""}${t(n.text)}`;
                case "image":
                    return `[image: ${t(n.alt ?? n.caption ?? n.src)}]`;
                case "divider":
                    return rule;
                case "checkbox":
                    return `[${st[n.bind] ? "x" : " "}] ${t(n.label)} (${n.bind})`;
                case "button":
                    return `[btn: ${t(n.label)}]`;
                case "metric": {
                    const tr = n.trend ? TREND[n.trend] : "";
                    const dl = n.delta ? ` (${tr}${t(n.delta)})` : tr ? ` ${tr}` : "";
                    return `${t(n.label)}: ${t(n.value)}${dl}${n.sparkline?.length ? ` ${spark(n.sparkline)}` : ""}`;
                }
                case "progress": {
                    const rv =
                        typeof n.value === "number"
                            ? n.value
                            : Number(evalUiExpr(n.value.replace(/^\{\{|\}\}$/gu, ""), st)) || 0;
                    const ratio = rv / (n.max && n.max > 0 ? n.max : 100);
                    return `${n.label ? `${t(n.label)} ` : ""}${bar(ratio, 10)} ${Math.max(0, Math.min(100, Math.round(ratio * 100)))}%`;
                }
                case "slider":
                case "input":
                case "select": {
                    const val =
                        n.type === "slider"
                            ? `${st[n.bind] ?? n.min}${n.unit ?? ""} (${n.min}..${n.max})`
                            : n.type === "input"
                              ? `${st[n.bind] ?? n.placeholder ?? ""}`
                              : ((cur) => n.options.find((o) => o.value === cur)?.label ?? cur)(
                                    String(st[n.bind] ?? n.options[0]?.value ?? ""),
                                );
                    return `[${n.type} ${n.bind}] ${n.label ? `${t(n.label)}: ` : ""}${val}`;
                }
                default: {
                    const plain = ws(n.content.replace(/<[^>]+>/gu, " "));
                    return `[${n.type}${n.title ? `: ${t(n.title)}` : ""}] ${plain ? prev(plain, 64) : "(view in Web UI)"}`;
                }
            }
        })();
        emit(line, d);
    };
    walk(spec.root, 0);
    return out;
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

export function resolvePendingQuestionComposerInput(question: K.UserQuestionRecord, raw: string) {
    const t = raw.trim();
    const err = (message: string) => ({ kind: "error" as const, message });
    const ans = (payload: Record<string, unknown>, summary: string) => ({
        kind: "answer" as const,
        payload,
        summary,
    });
    if (t === "/cancel" || t === "/dismiss")
        return ans({ cancelled: true }, "Dismissing question…");
    const text = t.startsWith("/answer ") ? t.slice(8).trim() : t;
    if (t === "/answer" || (t.startsWith("/answer ") && !text))
        return err("Usage: /answer <option number or reply> (or /cancel to dismiss).");
    const opts = question.options ?? [];
    if (opts.length) {
        const toks = question.multiSelect ? text.split(/[\s,]+/u).filter(Boolean) : [text];
        if (toks.length && toks.every((x) => /^\d+$/u.test(x))) {
            const ids: string[] = [];
            for (const tok of toks) {
                const idx = Number.parseInt(tok, 10) - 1;
                if (idx < 0 || idx >= opts.length)
                    return err(`Option number out of range (1–${opts.length}).`);
                if (!ids.includes(opts[idx].id)) ids.push(opts[idx].id);
            }
            const sum = question.multiSelect
                ? `Sending ${ids.length} selection${ids.length === 1 ? "" : "s"}…`
                : `Selected "${opts[Number.parseInt(toks[0], 10) - 1].label}"…`;
            return ans({ selectedOptionIds: ids }, sum);
        }
        if (question.allowFreeText === false)
            return err(`Enter an option number (1–${opts.length}) or /cancel to dismiss.`);
    }
    return ans({ answer: text }, "Submitting answer…");
}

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

const BROWSE_APPR: Record<string, K.ApprovalDecision> = {
    a: "approve",
    s: "approve_session",
    d: "deny",
};
type KeyFlags =
    | "upArrow"
    | "downArrow"
    | "pageUp"
    | "pageDown"
    | "return"
    | "escape"
    | "tab"
    | "ctrl"
    | "meta"
    | "shift";
export function resolveKeyAction(
    key: Partial<Record<KeyFlags, boolean>> & { input?: string },
    mode: TuiMode,
    st: { client: CS; detailTab: DetailTab; collapsedThreadIds?: ReadonlySet<string> },
) {
    const noop = { type: "noop" as const };
    const k = key.input;
    if (key.ctrl && k === "c") return { type: "quit" as const };
    if (mode === "compose")
        return key.escape ? { type: "set_mode" as const, mode: "browse" as const } : noop;
    if (key.pageUp || (key.ctrl && k === "u"))
        return { type: "scroll_detail" as const, direction: "up" as const };
    if (key.pageDown || (key.ctrl && k === "d"))
        return { type: "scroll_detail" as const, direction: "down" as const };
    if (key.ctrl || key.meta) return noop;
    if (k === "q") return { type: "quit" as const };
    if (key.tab)
        return {
            type: "set_detail_tab" as const,
            tab: cycleDetailTab(st.detailTab, Boolean(key.shift)),
        };
    const activeId = st.client.activeThreadId;
    const act = activeId ? st.client.threads[activeId] : undefined;
    const list = () => getSelectableThreadRows(buildTreeRows(st.client, st.collapsedThreadIds));
    if (key.return || k === "i")
        return act && isReadOnlyThread(act)
            ? { type: "notify" as const, message: roMsg(act) }
            : { type: "set_mode" as const, mode: "compose" as const };
    if (k === "j" || key.downArrow || k === "k" || key.upArrow) {
        const rows = list();
        if (!rows.length) return noop;
        const idx = rows.findIndex((r) => r.threadId === activeId);
        const dn = k === "j" || Boolean(key.downArrow);
        const nextIdx =
            idx === -1 ? 0 : dn ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1);
        const nxt = rows[nextIdx];
        return nxt.threadId === activeId
            ? noop
            : { type: "select_thread" as const, threadId: nxt.threadId };
    }
    if (k === " " || k === "h" || k === "l") {
        const row = activeId ? list().find((r) => r.threadId === activeId) : undefined;
        if (!row?.childCount) return noop;
        const collapsed = k === " " ? !row.collapsed : k === "h";
        return collapsed === row.collapsed
            ? noop
            : { type: "set_thread_collapsed" as const, threadId: row.threadId, collapsed };
    }
    if (k === "r" || (k && BROWSE_APPR[k])) {
        const top = getPendingApprovalsForThread(st.client, activeId)[0];
        if (!top) return noop;
        if (k !== "r")
            return {
                type: "resolve_approval" as const,
                approvalId: top.id,
                decision: BROWSE_APPR[k],
            };
        const sr = top.suggestedRule;
        if (!sr) return noop;
        return {
            type: "resolve_approval" as const,
            approvalId: top.id,
            decision: "approve_rule" as const,
            ...(sr.pattern ? { rulePattern: sr.pattern } : {}),
            ...(sr.label ? { ruleLabel: sr.label } : {}),
        };
    }
    if (k === "m" && act) {
        if (isReadOnlyThread(act)) return { type: "notify" as const, message: roMsg(act) };
        const drv = st.client.drivers.find((d) => d.config.id === act.driverInstanceId);
        const next = cycleExecutionMode(act.executionMode, drv);
        return next === act.executionMode
            ? noop
            : { type: "set_execution_mode" as const, threadId: act.id, executionMode: next };
    }
    if (k === "n") {
        const d = resolveNewThreadDefaults(st.client);
        return d.projectId
            ? { type: "create_thread" as const, ...d, projectId: d.projectId }
            : { type: "notify" as const, message: "No project available to create a thread." };
    }
    return k === "x" && act && CR.isThreadActiveRunState(act.runState)
        ? { type: "abort_thread" as const, threadId: act.id }
        : noop;
}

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
