import type * as K from "@portable-devshell/harness-contracts";
import type { HarnessClientState } from "@portable-devshell/harness-client-runtime";

import * as SF from "../state/StepFormatting.js";
import * as VM from "../state/ViewModel.js";
import { renderMarkdownLines, renderUnifiedDiffLines } from "../terminal/MarkdownRenderer.js";

export type DisplayLine = {
    key: string;
    text: string;
    tone: SF.StepTone;
    bold?: boolean;
    preformatted?: boolean;
};
export type PaletteItem = {
    key: string;
    label: string;
    detail: string;
    actId?: string;
    threadId?: string;
};
export type DetailOpts = {
    initId?: string;
    expandedTools: boolean;
    approvals: readonly K.ApprovalRecord[];
    approvalIdx: number;
    memories: readonly K.MemoryRecord[];
    loadingMemory: boolean;
    diffIdx: number;
};

export const HELP_LINES: readonly string[] = `
NAVIGATION & LAYOUT
  Ctrl+B          Toggle / focus Projects & Threads sidebar (0-thread hosts supported)
  Ctrl+K          Command & Thread Palette (fuzzy search + quick actions)
  Alt+1..4 / Tab  Switch tabs: Chat, Approvals, Board/Mem, Diff
  PgUp/PgDn       Scroll active pane (Alt+M toggles SGR mouse wheel)
  Ctrl+O          Expand / collapse tool calls & thinking steps
COMPOSER & EDITING
  Enter           Send prompt (Shift+Enter / Alt+Enter / Ctrl+J for newline)
  Ctrl+A/E/W/U    Line start / end / delete word / kill before cursor
  Ctrl+G          Open prompt in external $EDITOR
  /  and  @       Slash command autocomplete & workspace @file mentions
  Esc Esc         Double-Esc aborts an active run · Ctrl+C clears draft / quits
APPROVALS, DIFF & CLIPBOARD
  Ctrl+Y/R/S/D    Approve / Suggested Rule / Session / Deny (safe while typing!)
  Alt+S / Alt+Y   Stage All changes (Diff tab) / OSC 52 Copy reply or diff
  Slash commands  /model /mode /approval /new /compact /fork /side /settle /snooze /title /clear /rollback /bots /triggers /host /quit
`
    .trim()
    .split("\n");

const PALETTE_STATIC = `
model|Switch Driver / Model|Model & driver picker (/model)
new|New Thread|Create thread in active project (/new)
copy|Copy Latest Reply / Diff|Copy via OSC 52 (Alt+Y)
diff|Open Diff Viewer|Working tree diff & comments (/diff)
board|Swarm Board, Memories & Hosts|Board, memories & hosts (/board)
compact|Compact Thread Context|Compact active thread (/compact)
fork|Fork Active Thread|Branch current thread (/fork)
triggers|Triggers & Bound Channels|Inspect triggers (/triggers)
bots|Bot Sessions & Channels|Inspect bots & adapters (/bots)
help|Keyboard Shortcuts & Help|Shortcut cheat sheet (?)
`
    .trim()
    .split("\n")
    .map((l) => l.split("|") as [string, string, string]);

export function buildDetailLines(
    tab: VM.DetailTab,
    st: HarnessClientState,
    act: K.ThreadRecord | undefined,
    width: number,
    o: DetailOpts,
): DisplayLine[] {
    const out: DisplayLine[] = [];
    const wrap = VM.wrapLinesToWidth;
    const push = (
        key: string,
        text: string,
        tone: SF.StepTone,
        bold = false,
        preformatted = false,
    ) => out.push({ key, text, tone, bold, preformatted });
    const add = (key: string, text: string, tone: SF.StepTone, bold = false) =>
        wrap([text], width).forEach((t, i) => push(`${key}:${i}`, t, tone, bold));
    const single = (key: string, msg: string, tone: SF.StepTone) => (add(key, msg, tone), out);
    const pushAll = (
        key: string,
        ls: readonly string[],
        tone: SF.StepTone,
        pfx = "",
        sub = tone,
        b0 = false,
    ) => ls.forEach((l, i) => push(`${key}:${i}`, `${pfx}${l}`, i ? sub : tone, b0 && !i));
    const pre = (key: string, ls: readonly string[], pfx = "") =>
        ls.forEach((l, i) => push(`${key}:${i}`, l ? `${pfx}${l}` : "", "default", false, true));
    const det = act ? st.threadDetails[act.id] : undefined;

    if (tab === "transcript") {
        if (!act) {
            const miss = Boolean(o.initId && st.shellHydrated);
            return single(
                miss ? "missing" : "no-thread",
                miss
                    ? `Thread "${o.initId}" not found. Press Ctrl+B or Ctrl+K to choose a thread.`
                    : "No thread selected. Press Ctrl+B to open Projects & Threads, Ctrl+K for Command Palette, or type /new.",
                miss ? "warning" : "muted",
            );
        }
        if (!det) return single("loading", `Loading thread ${act.path}…`, "muted");
        const failed = new Map(
            det.turns
                .filter((t) => t.state === "failed" && t.error?.trim())
                .map((t) => [t.id, t.error!.trim()]),
        );
        if (!det.items.length && !det.queuedTurns.length && !failed.size)
            return single(
                "empty",
                `Ready on ${act.path}. Type a prompt below or / for commands.`,
                "muted",
            );
        const lastIdx = new Map<string, number>();
        det.items.forEach((it, i) => it.turnId && lastIdx.set(it.turnId, i));
        const shownErr = new Set<string>();
        const [mdW, bodyW] = [Math.max(8, width - 2), Math.max(4, width - 2)];
        const tTones: Record<string, SF.StepTone> = { failed: "error", completed: "success" };
        det.items.forEach((it, idx) => {
            if (it.kind === "user_message") {
                const n = it.attachments?.length ?? 0;
                const raw = it.text.split(/\r?\n/u);
                pushAll(
                    `${it.id}:u0`,
                    wrap(
                        [`❯ ${raw[0] ?? ""}${n ? ` (${n} file${n === 1 ? "" : "s"})` : ""}`],
                        width,
                    ),
                    "accent",
                    "",
                    "accent",
                    true,
                );
                if (raw.length > 1)
                    pushAll(`${it.id}:u1`, wrap(raw.slice(1), bodyW), "accent", "  ");
            } else if (it.kind === "assistant_message") {
                push(`${it.id}:ahdr`, it.streaming ? "◆ assistant…" : "◆ assistant", "muted", true);
                pre(`${it.id}:md`, renderMarkdownLines(it.text, mdW, { cacheKey: it }), "  ");
            } else if (it.kind === "thinking" || it.kind === "tool_call") {
                const tone: SF.StepTone =
                    it.kind === "thinking" ? "muted" : (tTones[it.status] ?? "warning");
                if (!o.expandedTools) {
                    add(`${it.id}:col`, SF.formatCollapsedStepSummary(it), tone);
                    if (it.kind === "tool_call")
                        pushAll(`${it.id}:tail`, SF.formatToolLiveTailLines(it, width), "muted");
                } else {
                    pushAll(
                        `${it.id}:exp`,
                        SF.formatExpandedStepLines(it, width),
                        tone,
                        "",
                        it.kind === "tool_call" && it.error ? "error" : "muted",
                    );
                }
            } else if (it.kind === "ui_render") {
                pushAll(
                    `${it.id}:ui`,
                    SF.renderUiSpecLines(it.spec, width),
                    "accent",
                    "",
                    "default",
                    true,
                );
            } else {
                const f = SF.formatStepLine(it);
                add(it.id, f.line, f.tone);
            }
            if (it.turnId && lastIdx.get(it.turnId) === idx && failed.has(it.turnId)) {
                shownErr.add(it.turnId);
                add(
                    `turn-err:${it.turnId}`,
                    `✗ [turn:failed] ${failed.get(it.turnId)}`,
                    "error",
                    true,
                );
            }
        });
        for (const [tid, e] of failed)
            if (!shownErr.has(tid)) add(`turn-err:${tid}`, `✗ [turn:failed] ${e}`, "error", true);
        for (const q of det.queuedTurns)
            add(`queued:${q.id}`, `◔ [queued:${q.mode}] ${VM.ws(q.inputText)}`, "warning");
        return out;
    }

    if (tab === "diff") {
        const [files, comments] = [det?.diff ?? [], det?.diffComments ?? []];
        if (!act || !files.length)
            return single(
                "diff-empty",
                act
                    ? `No uncommitted diff recorded for ${act.path}.`
                    : "Select a thread to inspect working tree diffs.",
                "muted",
            );
        const visible = o.diffIdx >= 0 && o.diffIdx < files.length ? [files[o.diffIdx]] : files;
        const dTones: Record<string, SF.StepTone> = { deleted: "error", added: "success" };
        for (const f of visible) {
            add(
                `file:${f.path}`,
                `[${f.status[0]?.toUpperCase() ?? "M"}] ${f.path} (+${f.additions} -${f.deletions})${f.staged ? " [staged]" : ""}`,
                dTones[f.status] ?? "warning",
                true,
            );
            for (const c of comments.filter((x) => x.filePath === f.path))
                add(
                    `cmt:${c.id}`,
                    `  💬 L${c.line} (${c.resolved ? "resolved" : "comment"}): ${c.body}`,
                    c.resolved ? "muted" : "accent",
                );
            if (f.patch.trim()) pre(`patch:${f.path}`, renderUnifiedDiffLines(f.patch, width));
        }
        return out;
    }

    if (tab === "approvals") {
        if (!o.approvals.length)
            return single(
                "no-approvals",
                "No pending approvals across any project or thread.",
                "success",
            );
        const safe = Math.max(0, Math.min(o.approvals.length - 1, o.approvalIdx));
        o.approvals.forEach((a, idx) => {
            const sel = idx === safe;
            const p = st.threads[a.threadId]
                ? st.projects[st.threads[a.threadId].projectId]
                : undefined;
            add(
                `apr-hdr:${a.id}`,
                `${sel ? "❯" : " "} [${a.source}] ${a.toolName} · ${p ? `${p.name} › ` : ""}${a.threadPath}`,
                sel ? "warning" : "default",
                sel,
            );
            add(`apr-sum:${a.id}`, `  ${a.summary}`, sel ? "default" : "muted");
            if (!sel) return;
            try {
                const pretty = a.input !== undefined ? JSON.stringify(a.input, null, 2) : "";
                if (pretty && pretty !== "{}")
                    pretty
                        .split(/\r?\n/u)
                        .slice(0, 12)
                        .forEach((l, i) => add(`apr-in:${a.id}:${i}`, `    ${l}`, "muted"));
            } catch {
                /* ignore */
            }
            if (a.suggestedRule)
                add(
                    `apr-rule:${a.id}`,
                    `  Suggested rule (^R): ${a.suggestedRule.label}`,
                    "accent",
                );
        });
        return out;
    }

    const sec = <T>(k: string, h: string, xs: readonly T[], empty: string, fn: (x: T) => void) => {
        add(`sec-${k}`, h, "accent", true);
        if (!xs.length) add(`${k}-empty`, `  ${empty}`, "muted");
        else xs.forEach(fn);
    };
    sec(
        "hosts",
        `DEVSHELL ENVIRONMENTS (${st.instances.length})`,
        st.instances,
        "No DevShell instances reported (local default).",
        (inst) =>
            add(
                `host:${inst.name}`,
                `  ${inst.ready ? "●" : "○"} ${inst.name} — ${[inst.ready ? "ready" : "offline", inst.kind ?? "", inst.homeDirectory ?? ""].filter(Boolean).join(" · ")}`,
                inst.ready ? "success" : "muted",
            ),
    );
    push("sp-1", "", "default");
    const sid = act?.sid;
    const rawPosts =
        sid && st.boardPosts[sid] ? st.boardPosts[sid] : Object.values(st.boardPosts).flat();
    const posts = [...rawPosts].sort((a, b) => VM.cmp(b.createdAt, a.createdAt));
    sec(
        "board",
        `SWARM BOARD (${posts.length}${sid ? ` · /${sid}` : ""})`,
        posts.slice(0, 20),
        "No swarm board posts yet.",
        (p) => {
            add(`post-h:${p.id}`, `  ▪ ${p.title} (${p.authorPath})`, "warning", true);
            pre(
                `post-b:${p.id}`,
                renderMarkdownLines(p.content, Math.max(8, width - 4), { cacheKey: p }),
                "    ",
            );
        },
    );
    push("sp-2", "", "default");
    sec(
        "mem",
        `MEMORIES (${o.memories.length})`,
        o.memories,
        o.loadingMemory ? "Loading shared memories…" : "No memories recorded for this scope.",
        (m) =>
            add(
                `mem:${m.id}`,
                `  [${m.scope}] ${m.key}: ${m.title} — ${VM.ws(m.content)}`,
                "default",
            ),
    );
    return out;
}

export function buildPaletteItems(
    st: HarnessClientState,
    rawQuery: string,
    hits: readonly K.ThreadSearchHit[],
    sbOpen: boolean,
    exp: boolean,
    mouse: boolean,
    apprs: number,
): PaletteItem[] {
    const q = rawQuery.trim().toLowerCase();
    const specs: readonly (readonly [string, string, string])[] = [
        PALETTE_STATIC[0],
        PALETTE_STATIC[1],
        ["sidebar", `${sbOpen ? "Hide" : "Show"} Projects Sidebar`, "Toggle thread tree (Ctrl+B)"],
        ["tools", `${exp ? "Collapse" : "Expand"} Tool Steps`, "Toggle tool args/output (Ctrl+O)"],
        ["mouse", `${mouse ? "Disable" : "Enable"} Mouse Wheel`, "Toggle SGR mouse (Alt+M)"],
        PALETTE_STATIC[2],
        PALETTE_STATIC[3],
        ["approvals", `Global Approvals (${apprs})`, "Review approvals (/approvals)"],
        ...PALETTE_STATIC.slice(4),
    ];
    const actions: PaletteItem[] = specs
        .filter(([, l, d]) => !q || `${l} ${d}`.toLowerCase().includes(q))
        .map(([actId, label, detail]) => ({ key: `act:${actId}`, label, detail, actId }));
    const seen = new Set<string>();
    const threads: PaletteItem[] = [];
    const addT = (t: K.ThreadRecord | K.ThreadSearchHit, detail: string) => {
        if (seen.has(t.id)) return;
        seen.add(t.id);
        const p = st.projects[t.projectId];
        threads.push({
            key: `thr:${t.id}`,
            label: `${VM.isBotSessionThread(t) ? "[BOT] " : ""}${p ? `${p.name} › ` : ""}${t.path}`,
            detail,
            threadId: t.id,
        });
    };
    for (const h of hits) addT(h, h.matchExcerpt ?? h.title);
    for (const t of Object.values(st.threads)) {
        const p = st.projects[t.projectId];
        const hay =
            `${VM.isBotSessionThread(t) ? "[BOT] " : ""}${p?.name ?? ""} ${t.path} ${t.title} ${t.botPersona?.name ?? ""} ${t.target.instance}`.toLowerCase();
        if (!q || hay.includes(q)) addT(t, `${t.title} [${t.target.instance}]`);
    }
    return [...actions, ...threads.slice(0, 20)];
}

export function fitTreeWindow(
    rows: readonly VM.TreeRow[],
    anchor: string | undefined,
    avail: number,
) {
    const first = VM.computeTreeWindow(rows, anchor, avail);
    if (rows.length <= avail) return first;
    const ind1 = Number(first.hasAbove) + Number(first.hasBelow);
    const second = VM.computeTreeWindow(rows, anchor, Math.max(1, avail - ind1));
    const ind2 = Number(second.hasAbove) + Number(second.hasBelow);
    return ind2 > ind1 && avail - ind1 > 1
        ? VM.computeTreeWindow(rows, anchor, Math.max(1, avail - ind2))
        : second;
}
