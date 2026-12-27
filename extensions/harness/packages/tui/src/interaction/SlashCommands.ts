import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as K from "@portable-devshell/harness-contracts";
import * as CR from "@portable-devshell/harness-client-runtime";

import * as VM from "../state/ViewModel.js";

type CS = CR.HarnessClientState;

export interface TuiSlashSuggestion {
    name: string;
    description: string;
    argumentHint?: string;
    source: "builtin" | "harness" | "provider" | "skill";
}

const SLASH_SPEC = `
/model|Open driver & model picker|[filter]
/driver|Switch driver instance & model|[filter]
/mode|Set execution mode|[hybrid|strict|off]
/approval|Set approval profile|[plan|supervised|workspace-auto|full-auto]
/new|Create a new thread in active project|[title]
/compact|Compact conversation context|
/fork|Fork current thread|[turnId|title]
/side|Ask a side question in a forked side chat|<question>
/btw|Alias for /side (forked side chat)|<question>
/settle|Mark current thread settled (or reopen)|[reopen]
/snooze|Snooze thread for N minutes or clear|<mins|off>
/title|Regenerate title for current thread|
/clear|Clear current thread history|
/rollback|Roll back last completed turn checkpoint|[--keep-files]
/diff|Switch to Diff viewer tab|
/approvals|Switch to global Approvals inbox|
/board|Switch to Swarm Board, Memories & Hosts|
/memory|Switch to Memories & Swarm Board|
/host|Inspect DevShell remote hosts & environments|
/bots|Show bot sessions & global channel adapters|
/triggers|Show active triggers & bound channels for current thread|
/copy|Copy latest assistant reply or diff (OSC 52)|
/mouse|Toggle SGR mouse wheel scrolling|[on|off]
/help|Show shortcuts and command reference|
/quit|Exit Harness TUI|
`;

export const BUILTIN_TUI_SLASH_COMMANDS: readonly TuiSlashSuggestion[] = SLASH_SPEC.trim()
    .split("\n")
    .map((line) => {
        const [name, description, argumentHint] = line.split("|");
        return {
            name,
            description,
            ...(argumentHint ? { argumentHint } : {}),
            source: "builtin" as const,
        };
    });

export type TuiSlashCommand =
    | { kind: "bots" | "help"; summary: string }
    | { kind: "triggers"; summary: string; threadId?: string }
    | { kind: "set_execution_mode"; threadId: string; executionMode: K.ExecutionMode }
    | { kind: "set_approval_profile"; threadId: string; approvalProfile: K.ApprovalProfile }
    | (VM.NewThreadDefaults & { kind: "create_thread"; projectId: string; title?: string })
    | { kind: "open_model_picker"; query?: string }
    | { kind: "compact_thread" | "clear_thread" | "regenerate_title"; threadId: string }
    | { kind: "rollback_thread"; threadId: string; restoreFiles?: boolean }
    | { kind: "fork_thread"; threadId: string; title?: string; fromTurnId?: string }
    | { kind: "side_chat"; threadId: string; question: string }
    | { kind: "settle_thread"; threadId: string; unsettle: boolean }
    | { kind: "snooze_thread"; threadId: string; minutes: number | null }
    | { kind: "switch_tab"; tab: VM.DetailTab; notice?: string }
    | { kind: "copy_latest" | "quit" }
    | { kind: "toggle_mouse"; enabled?: boolean }
    | { kind: "unknown"; command: string; message: string }
    | { kind: "error"; message: string };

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
        merged.push({
            name,
            description: e.description,
            ...(e.argumentHint ? { argumentHint: e.argumentHint } : {}),
            source: e.source,
        });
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
    const bots = VM.formatBotsStatusBadge(st.bots);
    return [
        "Commands: /model /mode /approval /new /compact /fork /side /settle /snooze /title /diff /approvals /board /copy /bots /triggers /help /quit",
        `Defaults: ${mode}, ${gs.defaultApprovalProfile}, wt:${gs.defaultWorktree ? "on" : "off"}`,
        ...(bots ? [bots] : []),
    ].join(" · ");
}

const TAB_CMDS = VM.aliasMap<VM.DetailTab>([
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

    if (cmd === "/bots") return { kind: "bots", summary: VM.formatBotsAndSessionsSummary(st) };
    if (cmd === "/triggers")
        return {
            kind: "triggers",
            summary: VM.formatTriggersSummary(st),
            ...(st.activeThreadId ? { threadId: st.activeThreadId } : {}),
        };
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
        const notice = st.instances.length
            ? `Hosts (${ready}/${st.instances.length} ready): ${st.instances.map((i) => `${i.name}${i.ready ? "●" : "○"}`).join(", ")}`
            : "No DevShell instances reported.";
        return { kind: "switch_tab", tab: "memory", notice };
    }
    if (cmd === "/new") {
        const d = VM.resolveNewThreadDefaults(st);
        return d.projectId
            ? { kind: "create_thread", ...d, projectId: d.projectId, ...titleOpt }
            : err("No project available to create a thread.");
    }

    const act = st.activeThreadId ? st.threads[st.activeThreadId] : undefined;
    const chk = (l: string) =>
        !act
            ? err(`Select a thread before ${l}.`)
            : VM.isReadOnlyThread(act)
              ? err(VM.formatReadOnlyThreadMessage(act))
              : null;
    if (cmd === "/mode") {
        const e = chk("changing execution mode");
        if (e) return e;
        const drv = st.drivers.find((d) => d.config.id === act!.driverInstanceId);
        const mode = arg
            ? VM.parseExecutionModeInput(arg)
            : VM.cycleExecutionMode(act!.executionMode, drv);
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
        const p = VM.parseApprovalProfileInput(arg);
        return p
            ? { kind: "set_approval_profile", threadId: act!.id, approvalProfile: p }
            : err(
                  'Unknown approval profile. Use: "plan", "supervised", "workspace-auto", or "full-auto".',
              );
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
    return {
        kind: "unknown",
        command: cmd,
        message: `Unknown slash command "${cmd}". Type /help or / to see available commands.`,
    };
}

export function extractAtMentionContext(text: string, cursor: number) {
    const g = VM.splitGraphemes(text);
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

export const formatKeybindingHelpLine = (mode: VM.TuiMode, cols: number) =>
    VM.truncateToWidth(
        mode === "compose"
            ? cols < 96
                ? "COMPOSE: Enter send · /mode /new /bots /help · Esc cancel · Ctrl+C quit"
                : "COMPOSE: Enter submit · /mode /new /bots /help · Esc cancel · Backspace delete · Ctrl+C quit"
            : cols < 112
              ? "j/k nav · i msg · n new · m mode · a/r/s/d ok · x stop · Tab · q quit"
              : "BROWSE: j/k nav · Space/h/l fold · i compose · n new · m mode · a/r/s/d approve · x abort · Tab view · q quit",
        Math.max(10, cols - 4),
    );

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
    mode: VM.TuiMode,
    st: { client: CS; detailTab: VM.DetailTab; collapsedThreadIds?: ReadonlySet<string> },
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
            tab: VM.cycleDetailTab(st.detailTab, Boolean(key.shift)),
        };
    const activeId = st.client.activeThreadId;
    const act = activeId ? st.client.threads[activeId] : undefined;
    const list = () =>
        VM.getSelectableThreadRows(VM.buildTreeRows(st.client, st.collapsedThreadIds));
    if (key.return || k === "i")
        return act && VM.isReadOnlyThread(act)
            ? { type: "notify" as const, message: VM.formatReadOnlyThreadMessage(act) }
            : { type: "set_mode" as const, mode: "compose" as const };
    if (k === "j" || key.downArrow || k === "k" || key.upArrow) {
        const rows = list();
        if (!rows.length) return noop;
        const idx = rows.findIndex((r) => r.threadId === activeId);
        const nxt =
            rows[
                idx === -1
                    ? 0
                    : k === "j" || key.downArrow
                      ? Math.min(rows.length - 1, idx + 1)
                      : Math.max(0, idx - 1)
            ];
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
        const top = VM.getPendingApprovalsForThread(st.client, activeId)[0];
        if (!top) return noop;
        if (k !== "r")
            return {
                type: "resolve_approval" as const,
                approvalId: top.id,
                decision: BROWSE_APPR[k],
            };
        const sr = top.suggestedRule;
        return sr
            ? {
                  type: "resolve_approval" as const,
                  approvalId: top.id,
                  decision: "approve_rule" as const,
                  ...(sr.pattern ? { rulePattern: sr.pattern } : {}),
                  ...(sr.label ? { ruleLabel: sr.label } : {}),
              }
            : noop;
    }
    if (k === "m" && act) {
        if (VM.isReadOnlyThread(act))
            return { type: "notify" as const, message: VM.formatReadOnlyThreadMessage(act) };
        const drv = st.client.drivers.find((d) => d.config.id === act.driverInstanceId);
        const next = VM.cycleExecutionMode(act.executionMode, drv);
        return next === act.executionMode
            ? noop
            : { type: "set_execution_mode" as const, threadId: act.id, executionMode: next };
    }
    if (k === "n") {
        const d = VM.resolveNewThreadDefaults(st.client);
        return d.projectId
            ? { type: "create_thread" as const, ...d, projectId: d.projectId }
            : { type: "notify" as const, message: "No project available to create a thread." };
    }
    return k === "x" && act && CR.isThreadActiveRunState(act.runState)
        ? { type: "abort_thread" as const, threadId: act.id }
        : noop;
}
