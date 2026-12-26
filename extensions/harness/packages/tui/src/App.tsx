import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useStdout } from "ink";
import stringWidth from "string-width";
import type * as K from "@portable-devshell/harness-contracts";
import type {
    ConnectionState,
    HarnessClient,
    HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import * as C from "./ComposerState.js";
import { VtInputParser, type TuiInputEvent } from "./InputParser.js";
import { renderMarkdownLines, renderUnifiedDiffLines } from "./MarkdownRenderer.js";
import {
    copyToClipboardOsc52,
    type DiffStdoutStream,
    type TerminalScreenSession,
} from "./TerminalScreen.js";
import * as VM from "./ViewModel.js";

export interface HarnessTuiAppProps {
    readonly client: HarnessClient;
    readonly initialThreadId?: string;
    readonly onQuit?: () => void;
    readonly screenSession?: TerminalScreenSession;
    readonly diffStdout?: DiffStdoutStream;
    readonly inlineMode?: boolean;
    readonly stdin?: NodeJS.ReadStream;
}

type FocusArea = "composer" | "sidebar";
type OverlayKind = "palette" | "model_picker" | "triggers" | "bots" | "help";
type DisplayLine = {
    key: string;
    text: string;
    tone: VM.StepTone;
    bold?: boolean;
    preformatted?: boolean;
};
type PaletteItem = {
    key: string;
    label: string;
    detail: string;
    actId?: string;
    threadId?: string;
};
type PanelRow = { key: string; text: string; color?: string; bold?: boolean };
type DetailOpts = {
    initId?: string;
    expandedTools: boolean;
    approvals: readonly K.ApprovalRecord[];
    approvalIdx: number;
    memories: readonly K.MemoryRecord[];
    loadingMemory: boolean;
    diffIdx: number;
};
type SlashCmdOf<Kind extends VM.TuiSlashCommand["kind"]> = VM.TuiSlashCommand extends infer U
    ? U extends { kind: infer UK }
        ? Kind extends UK
            ? U
            : never
        : never
    : never;
type SlashDispatch = { [Kind in VM.TuiSlashCommand["kind"]]: (cmd: SlashCmdOf<Kind>) => void };

type TxtProps = { c?: string; b?: boolean; inv?: boolean; children: string };

const COL = { flexDirection: "column" } as const;
const SIDEBAR_BOX = {
    ...COL,
    borderStyle: "single",
    borderTop: false,
    borderBottom: false,
    borderLeft: false,
    paddingX: 1,
} as const;
const CONN_COLOR: Partial<Record<ConnectionState, string>> = {
    connected: "green",
    auth_failed: "red",
    disconnected: "gray",
};
const TONE_COLOR: Partial<Record<VM.StepTone, string>> = {
    accent: "cyan",
    muted: "gray",
    success: "green",
    warning: "yellow",
    error: "red",
};
const SB_DELTA: Record<string, -1 | 1> = { j: 1, down: 1, k: -1, up: -1 };
const SB_FOLD: Record<string, "c" | "e" | "t"> = {
    h: "c",
    left: "c",
    l: "e",
    right: "e",
    " ": "t",
    space: "t",
};
const APPR_KEYS: Record<string, K.ApprovalDecision> = {
    y: "approve",
    r: "approve_rule",
    s: "approve_session",
    d: "deny",
};
const EDITORS: Record<string, (s: C.ComposerBufferState) => C.ComposerBufferState> = {
    left: C.composerMoveLeft,
    right: C.composerMoveRight,
    home: C.composerMoveLineStart,
    "^a": C.composerMoveLineStart,
    end: C.composerMoveLineEnd,
    "^e": C.composerMoveLineEnd,
    "^w": C.composerDeleteWordBackward,
    "M-bs": C.composerDeleteWordBackward,
    "^u": C.composerKillLineBefore,
    backspace: C.composerBackspace,
    delete: C.composerDeleteForward,
    space: (s) => C.composerInsertText(s, " "),
};
const HELP_LINES: readonly string[] = [
    "NAVIGATION & LAYOUT",
    "  Ctrl+B          Toggle / focus Projects & Threads sidebar (0-thread hosts supported)",
    "  Ctrl+K          Command & Thread Palette (fuzzy search + quick actions)",
    "  Alt+1..4 / Tab  Switch tabs: Chat, Approvals, Board/Mem, Diff",
    "  PgUp/PgDn       Scroll active pane (Alt+M toggles SGR mouse wheel)",
    "  Ctrl+O          Expand / collapse tool calls & thinking steps",
    "COMPOSER & EDITING",
    "  Enter           Send prompt (Shift+Enter / Alt+Enter / Ctrl+J for newline)",
    "  Ctrl+A/E/W/U    Line start / end / delete word / kill before cursor",
    "  Ctrl+G          Open prompt in external $EDITOR",
    "  /  and  @       Slash command autocomplete & workspace @file mentions",
    "  Esc Esc         Double-Esc aborts an active run · Ctrl+C clears draft / quits",
    "APPROVALS, DIFF & CLIPBOARD",
    "  Ctrl+Y/R/S/D    Approve / Suggested Rule / Session / Deny (safe while typing!)",
    "  Alt+S / Alt+Y   Stage All changes (Diff tab) / OSC 52 Copy reply or diff",
    "  Slash commands  /model /mode /approval /new /compact /fork /side /settle /snooze /title /clear /rollback /bots /triggers /host /quit",
];

const trunc = VM.truncateToWidth;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const planColor = (s: readonly { status: string }[]) =>
    s.every((x) => x.status === "done")
        ? "green"
        : s.some((x) => x.status === "blocked")
          ? "yellow"
          : "cyan";
const wrapIdx = (cur: number, delta: number, len: number) => (cur + delta + len) % len;
const recField = (v: unknown, k: string) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)[k]
        : undefined;
const Txt = ({ c, b, inv, children }: TxtProps) => (
    <Text color={c} bold={b} inverse={inv} wrap="truncate">
        {children}
    </Text>
);

function structChanged(a: HarnessClientState, b: HarnessClientState): boolean {
    const id = a.activeThreadId;
    if (id !== b.activeThreadId) return true;
    const sig = (s: HarnessClientState) => {
        const t = id ? s.threads[id] : undefined;
        return `${s.connectionState}|${s.connectionError ?? ""}|${s.shellHydrated}|${s.drivers.length}|${s.instances.length}|${s.bots.length}|${s.triggers.length}|${s.channelBindings.length}|${s.pendingQuestions.length}|${Object.keys(s.pendingApprovals).length}|${Object.keys(s.projects).length}|${Object.keys(s.threads).length}|${t?.runState ?? ""}|${t?.lifecycle ?? ""}|${t?.model ?? ""}|${t?.executionMode ?? ""}|${t?.approvalProfile ?? ""}|${t?.pendingApprovalCount ?? 0}|${t?.isBot ?? false}|${t?.isSideChat ?? false}|${t?.snoozedUntil ?? ""}|${t?.promptCacheExpiresAt ?? ""}`;
    };
    if (sig(a) !== sig(b)) return true;
    if (!id) return false;
    const [da, db] = [a.threadDetails[id], b.threadDetails[id]];
    return (
        a.threads[id]?.planSteps !== b.threads[id]?.planSteps ||
        da?.planSteps !== db?.planSteps ||
        da?.triggers !== db?.triggers ||
        da?.channelBindings !== db?.channelBindings
    );
}

function useThrottledClientState(client: HarnessClient): HarnessClientState {
    const [snap, setSnap] = useState(() => client.getSnapshot());
    const [lastRef, emitRef, timerRef] = [
        useRef(snap),
        useRef(Date.now()),
        useRef<ReturnType<typeof setTimeout> | null>(null),
    ];
    useEffect(() => {
        const flush = () => {
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = null;
            lastRef.current = client.getSnapshot();
            emitRef.current = Date.now();
            setSnap(lastRef.current);
        };
        const unsub = client.subscribe(() => {
            const dt = Date.now() - emitRef.current;
            if (dt >= 33 || structChanged(lastRef.current, client.getSnapshot())) flush();
            else if (!timerRef.current) timerRef.current = setTimeout(flush, Math.max(1, 33 - dt));
        });
        if (client.getSnapshot() !== lastRef.current) flush();
        return () => {
            unsub();
            if (timerRef.current) clearTimeout(timerRef.current);
        };
    }, [client]);
    return snap;
}

function useDebouncedList<TItem>(
    key: string | null,
    fetchFn: () => Promise<readonly TItem[]>,
    cache?: Map<string, readonly TItem[]>,
): readonly TItem[] {
    const [items, setItems] = useState<readonly TItem[]>([]);
    const fnRef = useRef(fetchFn);
    fnRef.current = fetchFn;
    useEffect(() => {
        if (!key) return setItems([]);
        const hit = cache?.get(key);
        if (hit) return setItems(hit);
        let dead = false;
        const timer = setTimeout(() => {
            void fnRef.current().then(
                (r) => {
                    if (dead) return;
                    cache?.set(key, r);
                    setItems(r);
                },
                () => !dead && setItems([]),
            );
        }, 120);
        return () => {
            dead = true;
            clearTimeout(timer);
        };
    }, [key, cache]);
    return items;
}

function useRawVtInput(
    stdinProp: NodeJS.ReadStream | undefined,
    editorRef: React.MutableRefObject<boolean>,
    handlerRef: React.MutableRefObject<(ev: TuiInputEvent) => void>,
) {
    useEffect(() => {
        const stream = stdinProp ?? process.stdin;
        if (!stream) return;
        const parser = new VtInputParser();
        let escTimer: ReturnType<typeof setTimeout> | null = null;
        let enabledRaw = false;
        if (stream.isTTY && typeof stream.setRawMode === "function" && !stream.isRaw) {
            try {
                stream.setRawMode(true);
                enabledRaw = true;
            } catch {
                // ignore
            }
        }
        stream.resume?.();
        const onData = (chunk: Buffer | string) => {
            if (editorRef.current) return;
            if (escTimer) clearTimeout(escTimer);
            escTimer = null;
            for (const ev of parser.feed(chunk)) handlerRef.current(ev);
            if (parser.hasPendingEscape) {
                escTimer = setTimeout(() => {
                    escTimer = null;
                    for (const ev of parser.flushPendingEscape()) handlerRef.current(ev);
                }, 25);
            }
        };
        stream.on("data", onData);
        return () => {
            stream.off("data", onData);
            if (escTimer) clearTimeout(escTimer);
            try {
                if (enabledRaw && stream.isTTY) stream.setRawMode?.(false);
                stream.pause?.();
            } catch {
                // ignore
            }
        };
    }, [stdinProp, editorRef, handlerRef]);
}

function buildDetailLines(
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
        tone: VM.StepTone,
        bold = false,
        preformatted = false,
    ) => out.push({ key, text, tone, bold, preformatted });
    const add = (key: string, text: string, tone: VM.StepTone, bold = false) =>
        wrap([text], width).forEach((t, i) => push(`${key}:${i}`, t, tone, bold));
    const single = (key: string, msg: string, tone: VM.StepTone) => (add(key, msg, tone), out);
    const pushAll = (
        key: string,
        ls: readonly string[],
        tone: VM.StepTone,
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
            const msg = miss
                ? `Thread "${o.initId}" not found. Press Ctrl+B or Ctrl+K to choose a thread.`
                : "No thread selected. Press Ctrl+B to open Projects & Threads, Ctrl+K for Command Palette, or type /new.";
            return single(miss ? "missing" : "no-thread", msg, miss ? "warning" : "muted");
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
        const mdW = Math.max(8, width - 2);
        const bodyW = Math.max(4, width - 2);
        const tTones: Record<string, VM.StepTone> = { failed: "error", completed: "success" };
        det.items.forEach((it, idx) => {
            if (it.kind === "user_message") {
                const n = it.attachments?.length ?? 0;
                const raw = it.text.split(/\r?\n/u);
                const head = `❯ ${raw[0] ?? ""}${n ? ` (${n} file${n === 1 ? "" : "s"})` : ""}`;
                pushAll(`${it.id}:u0`, wrap([head], width), "accent", "", "accent", true);
                if (raw.length > 1)
                    pushAll(`${it.id}:u1`, wrap(raw.slice(1), bodyW), "accent", "  ");
            } else if (it.kind === "assistant_message") {
                push(`${it.id}:ahdr`, it.streaming ? "◆ assistant…" : "◆ assistant", "muted", true);
                pre(`${it.id}:md`, renderMarkdownLines(it.text, mdW, { cacheKey: it }), "  ");
            } else if (it.kind === "thinking" || it.kind === "tool_call") {
                const tone: VM.StepTone =
                    it.kind === "thinking" ? "muted" : (tTones[it.status] ?? "warning");
                if (!o.expandedTools) {
                    add(`${it.id}:col`, VM.formatCollapsedStepSummary(it), tone);
                    if (it.kind === "tool_call")
                        pushAll(`${it.id}:tail`, VM.formatToolLiveTailLines(it, width), "muted");
                } else {
                    const sub: VM.StepTone =
                        it.kind === "tool_call" && it.error ? "error" : "muted";
                    pushAll(`${it.id}:exp`, VM.formatExpandedStepLines(it, width), tone, "", sub);
                }
            } else if (it.kind === "ui_render") {
                pushAll(
                    `${it.id}:ui`,
                    VM.renderUiSpecLines(it.spec, width),
                    "accent",
                    "",
                    "default",
                    true,
                );
            } else {
                const f = VM.formatStepLine(it);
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
            add(
                `queued:${q.id}`,
                `◔ [queued:${q.mode}] ${q.inputText.replace(/\s+/gu, " ").trim()}`,
                "warning",
            );
        return out;
    }

    if (tab === "diff") {
        const files = det?.diff ?? [];
        const comments = det?.diffComments ?? [];
        if (!act || !files.length) {
            const msg = act
                ? `No uncommitted diff recorded for ${act.path}.`
                : "Select a thread to inspect working tree diffs.";
            return single("diff-empty", msg, "muted");
        }
        const visible = o.diffIdx >= 0 && o.diffIdx < files.length ? [files[o.diffIdx]] : files;
        const dTones: Record<string, VM.StepTone> = { deleted: "error", added: "success" };
        for (const f of visible) {
            const tag = `[${f.status[0]?.toUpperCase() ?? "M"}] ${f.path} (+${f.additions} -${f.deletions})${f.staged ? " [staged]" : ""}`;
            add(`file:${f.path}`, tag, dTones[f.status] ?? "warning", true);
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
            const thr = st.threads[a.threadId];
            const p = thr ? st.projects[thr.projectId] : undefined;
            const hdr = `${sel ? "❯" : " "} [${a.source}] ${a.toolName} · ${p ? `${p.name} › ` : ""}${a.threadPath}`;
            add(`apr-hdr:${a.id}`, hdr, sel ? "warning" : "default", sel);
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
                // ignore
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

    const sec = <T,>(k: string, h: string, xs: readonly T[], empty: string, fn: (x: T) => void) => {
        add(`sec-${k}`, h, "accent", true);
        if (!xs.length) add(`${k}-empty`, `  ${empty}`, "muted");
        else xs.forEach(fn);
    };
    const hostRow = (inst: (typeof st.instances)[number]) => {
        const meta = [inst.ready ? "ready" : "offline", inst.kind ?? "", inst.homeDirectory ?? ""]
            .filter(Boolean)
            .join(" · ");
        add(
            `host:${inst.name}`,
            `  ${inst.ready ? "●" : "○"} ${inst.name} — ${meta}`,
            inst.ready ? "success" : "muted",
        );
    };
    sec(
        "hosts",
        `DEVSHELL ENVIRONMENTS (${st.instances.length})`,
        st.instances,
        "No DevShell instances reported (local default).",
        hostRow,
    );
    push("sp-1", "", "default");
    const sid = act?.sid;
    const rawPosts =
        sid && st.boardPosts[sid] ? st.boardPosts[sid] : Object.values(st.boardPosts).flat();
    const posts = [...rawPosts].sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
    const postW = Math.max(8, width - 4);
    const postRow = (p: K.BoardPostRecord) => {
        add(`post-h:${p.id}`, `  ▪ ${p.title} (${p.authorPath})`, "warning", true);
        pre(`post-b:${p.id}`, renderMarkdownLines(p.content, postW, { cacheKey: p }), "    ");
    };
    sec(
        "board",
        `SWARM BOARD (${posts.length}${sid ? ` · /${sid}` : ""})`,
        posts.slice(0, 20),
        "No swarm board posts yet.",
        postRow,
    );
    push("sp-2", "", "default");
    const memEmpty = o.loadingMemory
        ? "Loading shared memories…"
        : "No memories recorded for this scope.";
    const memRow = (m: K.MemoryRecord) =>
        add(
            `mem:${m.id}`,
            `  [${m.scope}] ${m.key}: ${m.title} — ${m.content.replace(/\s+/gu, " ").trim()}`,
            "default",
        );
    sec("mem", `MEMORIES (${o.memories.length})`, o.memories, memEmpty, memRow);
    return out;
}

function buildPaletteItems(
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
        ["model", "Switch Driver / Model", "Model & driver picker (/model)"],
        ["new", "New Thread", "Create thread in active project (/new)"],
        ["sidebar", `${sbOpen ? "Hide" : "Show"} Projects Sidebar`, "Toggle thread tree (Ctrl+B)"],
        ["tools", `${exp ? "Collapse" : "Expand"} Tool Steps`, "Toggle tool args/output (Ctrl+O)"],
        ["mouse", `${mouse ? "Disable" : "Enable"} Mouse Wheel`, "Toggle SGR mouse (Alt+M)"],
        ["copy", "Copy Latest Reply / Diff", "Copy via OSC 52 (Alt+Y)"],
        ["diff", "Open Diff Viewer", "Working tree diff & comments (/diff)"],
        ["approvals", `Global Approvals (${apprs})`, "Review approvals (/approvals)"],
        ["board", "Swarm Board, Memories & Hosts", "Board, memories & hosts (/board)"],
        ["compact", "Compact Thread Context", "Compact active thread (/compact)"],
        ["fork", "Fork Active Thread", "Branch current thread (/fork)"],
        ["triggers", "Triggers & Bound Channels", "Inspect triggers (/triggers)"],
        ["bots", "Bot Sessions & Channels", "Inspect bots & adapters (/bots)"],
        ["help", "Keyboard Shortcuts & Help", "Shortcut cheat sheet (?)"],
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
        const label = `${VM.isBotSessionThread(t) ? "[BOT] " : ""}${p ? `${p.name} › ` : ""}${t.path}`;
        threads.push({ key: `thr:${t.id}`, label, detail, threadId: t.id });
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

function fitTreeWindow(rows: readonly VM.TreeRow[], anchor: string | undefined, avail: number) {
    const first = VM.computeTreeWindow(rows, anchor, avail);
    if (rows.length <= avail) return first;
    const ind1 = Number(first.hasAbove) + Number(first.hasBelow);
    const second = VM.computeTreeWindow(rows, anchor, Math.max(1, avail - ind1));
    const ind2 = Number(second.hasAbove) + Number(second.hasBelow);
    return ind2 > ind1 && avail - ind1 > 1
        ? VM.computeTreeWindow(rows, anchor, Math.max(1, avail - ind2))
        : second;
}

function renderPanel(
    title: string,
    rows: readonly PanelRow[],
    height: number,
    width: number,
    o?: { filter?: string; empty?: string; selIdx?: number; budget?: number },
) {
    const budget = o?.budget ?? Math.max(1, height - (o?.filter !== undefined ? 3 : 2));
    const selMode = o?.selIdx !== undefined;
    const safe = selMode ? Math.max(0, Math.min(rows.length - 1, o!.selIdx!)) : -1;
    const start = selMode
        ? Math.max(0, Math.min(Math.max(0, rows.length - budget), safe - Math.floor(budget / 2)))
        : 0;
    const slice = rows.slice(start, start + budget);
    return (
        <Box {...COL} height={height} paddingX={1}>
            <Txt b c="cyan">
                {trunc(title, width)}
            </Txt>
            {o?.filter !== undefined && <Txt c="green">{trunc(o.filter, width)}</Txt>}
            {!slice.length && o?.empty ? (
                <Txt c="gray">{o.empty}</Txt>
            ) : (
                slice.map((r, i) => {
                    const sel = selMode && start + i === safe;
                    const txt = trunc(selMode ? `${sel ? "❯" : " "} ${r.text}` : r.text, width);
                    return (
                        <Txt key={r.key} b={sel || r.bold} inv={sel} c={sel ? "cyan" : r.color}>
                            {txt}
                        </Txt>
                    );
                })
            )}
        </Box>
    );
}

const renderBanner = (
    lines: readonly string[],
    color: string,
    height: number,
    width: number,
    pfx: string,
) =>
    lines.length ? (
        <Box {...COL} height={height}>
            {lines.map((l, i) => (
                <Txt key={`${pfx}:${i}`} c={color} b={i === 0}>
                    {trunc(l, width)}
                </Txt>
            ))}
        </Box>
    ) : null;

export function HarnessTuiApp({
    client,
    initialThreadId,
    onQuit,
    screenSession,
    diffStdout,
    inlineMode = false,
    stdin: stdinProp,
}: HarnessTuiAppProps): React.ReactElement {
    const state = useThrottledClientState(client);
    const { exit } = useApp();
    const { stdout } = useStdout();
    const [dims, setDims] = useState(() => ({
        columns: diffStdout?.columns ?? stdout.columns ?? 100,
        rows: diffStdout?.rows ?? stdout.rows ?? 30,
    }));
    const [focus, setFocus] = useState<FocusArea>("composer");
    const [sidebarOpen, setSidebarOpen] = useState(
        () => (diffStdout?.columns ?? stdout.columns ?? 100) >= 105,
    );
    const [sidebarKey, setSidebarKey] = useState<string | undefined>(undefined);
    const [tab, setTab] = useState<VM.DetailTab>("transcript");
    const [expandedTools, setExpandedTools] = useState(false);
    const [mouse, setMouse] = useState(() => screenSession?.mouseEnabled ?? false);
    const [composer, setComposer] = useState<C.ComposerBufferState>(() =>
        C.createComposerState(""),
    );
    const [scroll, setScroll] = useState(0);
    const [diffIdx, setDiffIdx] = useState(-1);
    const [approvalIdx, setApprovalIdx] = useState(0);
    const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [loadingMemory, setLoadingMemory] = useState(false);
    const [overlayState, setOverlayState] = useState<{
        kind: OverlayKind;
        query: string;
        idx: number;
    } | null>(null);
    const [dismissed, setDismissed] = useState<string | null>(null);
    const [popIdx, setPopIdx] = useState(0);
    const editorRef = useRef(false);
    const ctrlCRef = useRef(0);
    const miscRef = useRef({
        init: false,
        miss: false,
        escAt: 0,
        fileCache: new Map<string, readonly string[]>(),
    });

    const overlay = overlayState?.kind ?? null;
    const overlayQuery = overlayState?.query ?? "";
    const overlayIdx = overlayState?.idx ?? 0;
    const isFilterOverlay = overlay === "palette" || overlay === "model_picker";
    const openOverlay = (kind: OverlayKind | null, query = "") =>
        setOverlayState(kind ? { kind, query, idx: 0 } : null);
    const setOverlayQuery = (fn: (q: string) => string) =>
        setOverlayState((p) => (p ? { ...p, query: fn(p.query), idx: 0 } : null));
    const run = <R,>(
        pend: string | undefined,
        p: Promise<R>,
        ok: string | ((r: R) => string | undefined),
        err: string,
    ) => {
        if (pend !== undefined) setNotice(pend);
        void p.then(
            (r) => setNotice(typeof ok === "function" ? ok(r) : ok),
            (e: unknown) => setNotice(`${err}: ${errMsg(e)}`),
        );
    };
    const setComposerText = (text: string, cursor = C.splitComposerGraphemes(text).length) =>
        setComposer((p) => ({ ...p, text, cursor, historyIndex: -1, savedDraft: "" }));
    const selectFocus = (tid: string) => {
        client.selectThread(tid);
        setTab("transcript");
        setFocus("composer");
    };

    useEffect(() => {
        const target = diffStdout ?? stdout;
        const onResize = () => setDims({ columns: target.columns ?? 100, rows: target.rows ?? 30 });
        onResize();
        target.on("resize", onResize);
        return () => void target.off("resize", onResize);
    }, [diffStdout, stdout]);
    useEffect(() => () => diffStdout?.clearHardwareCursor(), [diffStdout]);

    const { columns: cols, rows } = dims;
    const treeRows = useMemo(() => VM.buildTreeRows(state, collapsedIds), [state, collapsedIds]);
    const selThreads = VM.getSelectableThreadRows(treeRows);
    const selRows = VM.getSelectableTreeRows(treeRows);
    const act = state.activeThreadId ? state.threads[state.activeThreadId] : undefined;
    const detail = act ? state.threadDetails[act.id] : undefined;
    const proj = act?.projectId ? state.projects[act.projectId] : undefined;
    const drv = act ? state.drivers.find((d) => d.config.id === act.driverInstanceId) : undefined;
    const actApprs = VM.getPendingApprovalsForThread(state, state.activeThreadId);
    const question = VM.getPendingQuestionsForThread(state, state.activeThreadId)[0];
    const plan = VM.getEffectivePlanSteps(act, detail);
    const planBadge = VM.formatPlanProgressBadge(plan);
    const allAppr = VM.getAllPendingApprovals(state);
    const topAppr =
        tab === "approvals"
            ? allAppr[Math.max(0, Math.min(allAppr.length - 1, approvalIdx))]
            : actApprs[0];
    const memories = VM.getVisibleMemories(Object.values(state.memories), act);

    useEffect(() => {
        if (sidebarKey && selRows.some((r) => r.key === sidebarKey)) return;
        if (state.activeThreadId) setSidebarKey(`thread:${state.activeThreadId}`);
        else if (selRows.length) setSidebarKey(selRows[0].key);
    }, [selRows, sidebarKey, state.activeThreadId]);
    useEffect(() => {
        if (state.activeThreadId) return;
        if (initialThreadId) {
            if (miscRef.current.init) return;
            const m = selThreads.find(
                (r) => r.threadId === initialThreadId || r.path === initialThreadId,
            );
            if (m) {
                miscRef.current.init = true;
                setNotice(undefined);
                client.selectThread(m.threadId);
            } else if (state.shellHydrated && !miscRef.current.miss) {
                miscRef.current.miss = true;
                setNotice(
                    `Thread "${initialThreadId}" not found. Press Ctrl+B or Ctrl+K to pick a thread.`,
                );
            }
            return;
        }
        if (selThreads.length) client.selectThread(selThreads[0].threadId);
    }, [client, initialThreadId, selThreads, state.activeThreadId, state.shellHydrated]);
    useEffect(() => {
        if (tab !== "memory" || state.connectionState !== "connected") return;
        let dead = false;
        setLoadingMemory(true);
        const q = act?.projectId ? { projectId: act.projectId, limit: 50 } : { limit: 50 };
        void client
            .refreshMemories(q)
            .catch((e: unknown) => !dead && setNotice(`Memory load failed: ${errMsg(e)}`))
            .finally(() => !dead && setLoadingMemory(false));
        return () => void (dead = true);
    }, [client, tab, state.connectionState, act?.projectId]);
    useEffect(() => {
        setScroll(0);
        setDiffIdx(-1);
    }, [state.activeThreadId, tab]);

    const isSlash =
        overlay === null &&
        focus === "composer" &&
        composer.text.startsWith("/") &&
        !/[\s\n]/u.test(composer.text) &&
        dismissed !== composer.text;
    const slash = isSlash
        ? VM.filterSlashSuggestions(composer.text, detail?.availableCommands, state.skills)
        : [];
    const atCtx =
        overlay === null && focus === "composer" && !isSlash && dismissed !== composer.text
            ? VM.extractAtMentionContext(composer.text, composer.cursor)
            : null;
    const atFiles = useDebouncedList<string>(
        atCtx && act ? `${act.id}::${atCtx.query}` : null,
        () => client.listWorkspaceFiles(act!.id, atCtx!.query, 20).then((r) => r.files),
        miscRef.current.fileCache,
    );
    const searchQ =
        overlay === "palette" && state.connectionState === "connected" ? overlayQuery.trim() : "";
    const hits = useDebouncedList<K.ThreadSearchHit>(searchQ.length >= 2 ? searchQ : null, () =>
        client.searchThreads({ query: searchQ, limit: 12 }),
    );
    const popKind: "slash" | "mention" | null = slash.length
        ? "slash"
        : atCtx && atFiles.length
          ? "mention"
          : null;
    useEffect(() => setPopIdx(0), [popKind, composer.text]);

    const quit = () => {
        onQuit?.();
        exit();
    };
    const toggleMouse = (explicit?: boolean) => {
        const next = explicit ?? !mouse;
        setMouse(next);
        screenSession?.setMouseEnabled(next);
        setNotice(`Mouse wheel scrolling ${next ? "enabled" : "disabled"} (Alt+M).`);
    };
    const copyLatest = () => {
        const copyOrFail = (text: string, okMsg: string) =>
            setNotice(copyToClipboardOsc52(text) ? okMsg : "Clipboard copy failed.");
        if (tab === "diff") {
            const files = detail?.diff ?? [];
            const tgt = diffIdx >= 0 && diffIdx < files.length ? [files[diffIdx]] : files;
            const patch = tgt
                .map((f) => f.patch)
                .filter(Boolean)
                .join("\n");
            const ok = `Copied ${tgt.length} diff file${tgt.length === 1 ? "" : "s"} to clipboard (OSC 52).`;
            return patch ? copyOrFail(patch, ok) : setNotice("Nothing in diff to copy.");
        }
        const items = detail?.items ?? [];
        const last = [...items]
            .reverse()
            .find((it) => it.kind === "assistant_message" && it.text.trim());
        if (!last || last.kind !== "assistant_message")
            return setNotice("No assistant message available to copy.");
        copyOrFail(
            last.text,
            `Copied latest assistant response (${last.text.length} chars) via OSC 52.`,
        );
    };
    const newThread = (p?: K.ProjectRecord, title?: string) => {
        const d = VM.resolveNewThreadDefaults(state, p);
        if (!d.projectId) return setNotice("No project available to create a thread.");
        const mode = VM.formatExecutionModeLabel(d.executionMode, "compact");
        const pName = state.projects[d.projectId]?.name ?? d.projectId;
        const pr = client.createThread({
            ...d,
            projectId: d.projectId,
            ...(title ? { title } : {}),
        });
        const onOk = (res: unknown) => {
            const [tid, path] = [recField(res, "threadId"), recField(res, "path")];
            if (typeof tid !== "string") return "Thread created.";
            selectFocus(tid);
            return `Created ${typeof path === "string" ? path : tid} (${mode}, ${d.approvalProfile}).`;
        };
        run(`Creating thread in ${pName} (${mode})…`, pr, onOk, "Create thread failed");
    };
    const resolveAppr = (a: K.ApprovalRecord | undefined, dec: K.ApprovalDecision) => {
        if (!a) return;
        const sr = a.suggestedRule;
        if (dec === "approve_rule" && !sr)
            return setNotice("No suggested rule available for this approval.");
        const opts =
            dec === "approve_rule" && sr
                ? {
                      ...(sr.pattern ? { rulePattern: sr.pattern } : {}),
                      ...(sr.label ? { ruleLabel: sr.label } : {}),
                  }
                : undefined;
        const pr = client.resolveApproval(a.id, dec, undefined, opts);
        run(
            `Resolving approval (${dec})…`,
            pr,
            `Approval ${VM.APPROVAL_DECISION_PAST_TENSE[dec]}.`,
            "Approval failed",
        );
    };
    const openEditor = () => {
        const [cmd = "vi", ...args] = (process.env.VISUAL || process.env.EDITOR || "vi")
            .trim()
            .split(/\s+/u)
            .filter(Boolean);
        const dir = mkdtempSync(join(tmpdir(), "devshell-tui-edit-"));
        const file = join(dir, "prompt.md");
        try {
            writeFileSync(file, composer.text, "utf8");
            editorRef.current = true;
            screenSession?.pauseForExternalEditor();
            const r = spawnSync(cmd, [...args, file], { stdio: "inherit" });
            if (r.error) setNotice(`Editor "${cmd}" failed: ${r.error.message}`);
            else {
                setComposerText(readFileSync(file, "utf8").replace(/\r?\n$/u, ""));
                setNotice(`Loaded prompt from ${cmd}.`);
            }
        } catch (e: unknown) {
            setNotice(`External editor error: ${errMsg(e)}`);
        } finally {
            editorRef.current = false;
            screenSession?.resumeAfterExternalEditor();
            diffStdout?.resetDiff();
            rmSync(dir, { recursive: true, force: true });
        }
    };

    const queryLow = overlayQuery.trim().toLowerCase();
    const modelOpts =
        overlay === "model_picker"
            ? VM.getModelPickerOptions(state, act).filter((o) => {
                  const hay = `${o.modelLabel} ${o.modelId ?? ""} ${o.driverName} ${o.driverKind}`;
                  return !queryLow || hay.toLowerCase().includes(queryLow);
              })
            : [];
    const paletteItems =
        overlay === "palette"
            ? buildPaletteItems(
                  state,
                  overlayQuery,
                  hits,
                  sidebarOpen,
                  expandedTools,
                  mouse,
                  allAppr.length,
              )
            : [];

    const openInfo = (c: { kind: "bots" | "triggers" | "help"; summary: string }) => {
        openOverlay(c.kind);
        setNotice(c.summary);
    };
    const slashHandlers: SlashDispatch = {
        bots: openInfo,
        triggers: openInfo,
        help: openInfo,
        quit,
        unknown: (c) => setNotice(c.message),
        error: (c) => setNotice(c.message),
        open_model_picker: (c) => openOverlay("model_picker", c.query ?? ""),
        switch_tab: (c) => {
            setTab(c.tab);
            if (c.notice) setNotice(c.notice);
        },
        copy_latest: copyLatest,
        toggle_mouse: (c) => toggleMouse(c.enabled),
        create_thread: (c) => newThread(state.projects[c.projectId], c.title),
        compact_thread: (c) => {
            const p = client.compactThread(c.threadId);
            run("Compacting context…", p, "Context compacted.", "Compact failed");
        },
        fork_thread: (c) => {
            const opts = c.fromTurnId
                ? { fromTurnId: c.fromTurnId }
                : c.title
                  ? { title: c.title }
                  : undefined;
            run(
                "Forking thread…",
                client.forkThread(c.threadId, opts),
                (res) => {
                    const id = recField(res, "threadId");
                    if (typeof id === "string") client.selectThread(id);
                    return "Thread forked.";
                },
                "Fork failed",
            );
        },
        side_chat: (c) =>
            run(
                "Starting side chat…",
                client.forkThread(c.threadId, { sideChat: true }).then(async (res) => {
                    const id = recField(res, "threadId");
                    if (typeof id !== "string") return "Side chat forked.";
                    selectFocus(id);
                    await client.sendMessage({ threadId: id, message: c.question });
                    return "Side chat started.";
                }),
                (m) => m,
                "Side chat failed",
            ),
        settle_thread: (c) =>
            run(
                c.unsettle ? "Reopening thread…" : "Settling thread…",
                client.settleThread(c.threadId, c.unsettle),
                c.unsettle ? "Thread reopened." : "Thread settled.",
                "Settle failed",
            ),
        snooze_thread: (c) => {
            const snoozedUntil = c.minutes
                ? new Date(Date.now() + c.minutes * 60_000).toISOString()
                : null;
            run(
                c.minutes ? `Snoozing for ${c.minutes}m…` : "Clearing snooze…",
                client.updateThread({ threadId: c.threadId, snoozedUntil }),
                c.minutes ? `Snoozed for ${c.minutes}m.` : "Snooze cleared.",
                "Snooze failed",
            );
        },
        regenerate_title: (c) =>
            run(
                "Regenerating title…",
                client.regenerateTitle(c.threadId),
                "Title regenerated.",
                "Title regeneration failed",
            ),
        clear_thread: (c) => {
            const p = client.clearThread(c.threadId);
            run("Clearing history…", p, "Thread history cleared.", "Clear failed");
        },
        set_execution_mode: (c) => {
            const l = VM.formatExecutionModeLabel(c.executionMode, "long");
            const p = client.updateThread({ threadId: c.threadId, executionMode: c.executionMode });
            run(
                `Setting execution mode (${l})…`,
                p,
                `Execution mode: ${l} (${c.executionMode}).`,
                "Mode update failed",
            );
        },
        set_approval_profile: (c) => {
            const ap = c.approvalProfile;
            const p = client.updateThread({ threadId: c.threadId, approvalProfile: ap });
            run(
                `Setting approval profile (${ap})…`,
                p,
                `Approval profile: ${ap}.`,
                "Approval update failed",
            );
        },
        rollback_thread: (c) => {
            const last = detail?.turns[detail.turns.length - 1];
            if (!last) return setNotice("No turns available to roll back.");
            const p = client.rollbackThread(
                c.threadId,
                last.id,
                c.restoreFiles === false ? { restoreFiles: false } : undefined,
            );
            run(`Rolling back turn ${last.id}…`, p, "Rolled back last turn.", "Rollback failed");
        },
    };
    const dispatchSlash = (cmd: VM.TuiSlashCommand) =>
        (slashHandlers[cmd.kind] as (c: VM.TuiSlashCommand) => void)(cmd);
    const runPaletteAction = (id: string) => {
        openOverlay(null);
        if (id === "sidebar") return setSidebarOpen((p) => !p);
        if (id === "tools") return setExpandedTools((p) => !p);
        const cmd = VM.parseTuiSlashCommand(`/${id}`, state);
        if (cmd) dispatchSlash(cmd);
    };

    const submitText = (raw: string) => {
        const msg = raw.trim();
        if (!msg) return;
        setComposer((p) => C.composerPushHistory(p, raw));
        setDismissed(null);
        const isAnswer =
            question &&
            (["/cancel", "/dismiss", "/answer"].includes(msg) ||
                msg.startsWith("/answer ") ||
                !msg.startsWith("/"));
        if (isAnswer) {
            const res = VM.resolvePendingQuestionComposerInput(question, msg);
            if (res.kind === "error") return setNotice(res.message);
            const ok = res.payload.cancelled ? "Question dismissed." : "Answer submitted.";
            const p = client.answerQuestion(question.id, res.payload);
            return run(res.summary, p, ok, "Answer failed");
        }
        const cmd = VM.parseTuiSlashCommand(msg, state);
        if (cmd) return dispatchSlash(cmd);
        if (!state.activeThreadId)
            return setNotice("No active thread. Type /new or press Ctrl+B to pick a project.");
        if (act && VM.isReadOnlyThread(act)) return setNotice(VM.formatReadOnlyThreadMessage(act));
        const mode = VM.resolveSendMode(state, act);
        setTab("transcript");
        setScroll(0);
        const p = client.sendMessage({ threadId: state.activeThreadId, message: msg, mode });
        run(`Sending (${mode})…`, p, () => undefined, "Send failed");
    };

    const sendMode = VM.resolveSendMode(state, act);
    const pfx = question
        ? "[answer] ❯ "
        : act && VM.isAbortableRunState(act.runState)
          ? `[${sendMode}] ❯ `
          : "❯ ";
    const pfxW = stringWidth(pfx);
    const composerW = Math.max(8, cols - pfxW - 1);
    const maxComposerRows = Math.max(1, Math.min(5, rows - 10));
    const composerLayout = C.layoutComposerLines(composer, composerW, maxComposerRows);
    const composerRows = Math.max(1, Math.min(maxComposerRows, composerLayout.lines.length));
    const popCnt =
        popKind === "slash"
            ? Math.min(6, slash.length)
            : popKind === "mention"
              ? Math.min(6, atFiles.length)
              : 0;
    const popRows = popCnt ? popCnt + 1 : 0;
    const mainH = Math.max(4, rows - 3 - popRows - composerRows);
    const sidebarW = sidebarOpen ? Math.max(24, Math.min(34, Math.floor(cols * 0.28))) : 0;
    const sidebarInW = Math.max(12, sidebarW - 2);
    const paneW = Math.max(20, cols - sidebarW - (sidebarOpen ? 1 : 0));
    const contentW = Math.max(16, paneW - 2);
    const showAppr = overlay === null && tab !== "approvals" && actApprs.length > 0;
    const showQ = overlay === null && question !== undefined;
    const qRows = showQ ? (question.options?.length ? 3 : 2) : 0;
    const showSub =
        overlay === null &&
        (tab === "diff" ||
            tab === "approvals" ||
            (tab === "transcript" && plan.length > 0) ||
            scroll > 0);
    const contentH = Math.max(2, mainH - (showSub ? 1 : 0) - (showAppr ? 2 : 0) - qRows);
    const anchor: "bottom" | "top" = tab === "transcript" ? "bottom" : "top";
    const detailOpts: DetailOpts = {
        initId: initialThreadId,
        expandedTools,
        approvals: allAppr,
        approvalIdx,
        memories,
        loadingMemory,
        diffIdx,
    };
    const detailWin = VM.computeDetailScrollWindow(
        buildDetailLines(tab, state, act, contentW, detailOpts),
        contentH,
        scroll,
        anchor,
    );
    useEffect(() => {
        if (scroll > detailWin.maxOffset) setScroll(detailWin.maxOffset);
    }, [scroll, detailWin.maxOffset]);

    const treeAvail = Math.max(1, mainH - 1);
    const treeWin = fitTreeWindow(
        treeRows,
        focus === "sidebar" && sidebarKey ? sidebarKey : state.activeThreadId,
        treeAvail,
    );
    const treeUp = treeWin.hasAbove && treeAvail >= 2;
    const treeDn = treeWin.hasBelow && treeAvail >= (treeUp ? 3 : 2);
    const scrollBy = (dir: "up" | "down", step: number) => {
        const inc = (anchor === "bottom") === (dir === "up");
        setScroll((p) => (inc ? Math.min(detailWin.maxOffset, p + step) : Math.max(0, p - step)));
    };
    if (diffStdout) {
        if (overlay === null && focus === "composer")
            diffStdout.setHardwareCursor(
                rows - composerRows + composerLayout.cursorRow,
                pfxW + composerLayout.cursorCol + 1,
            );
        else diffStdout.clearHardwareCursor();
    }

    const moveSb = (d: -1 | 1) => {
        if (!selRows.length) return;
        const cur = selRows.findIndex((r) => r.key === sidebarKey);
        const next =
            d > 0 ? (cur === -1 ? 0 : Math.min(selRows.length - 1, cur + 1)) : Math.max(0, cur - 1);
        setSidebarKey(selRows[next].key);
    };
    const foldSb = (mode: "c" | "e" | "t") => {
        const row = selRows.find((r) => r.key === sidebarKey);
        if (row?.kind !== "thread" || !row.childCount) return;
        setCollapsedIds((prev) => {
            const next = new Set(prev);
            if (mode === "c" || (mode === "t" && !row.collapsed)) next.add(row.threadId);
            else next.delete(row.threadId);
            return next;
        });
    };
    const stepDiff = (d: -1 | 1) => {
        const len = detail?.diff.length ?? 0;
        if (!len) return;
        setDiffIdx((p) => (d > 0 ? (p >= len - 1 ? -1 : p + 1) : p <= -1 ? len - 1 : p - 1));
        setScroll(0);
    };
    const applyOverlayEnter = (len: number) => {
        const idx = Math.max(0, Math.min(len - 1, overlayIdx));
        if (overlay === "palette") {
            const ch = paletteItems[idx];
            if (ch.actId) return runPaletteAction(ch.actId);
            if (ch.threadId) {
                openOverlay(null);
                selectFocus(ch.threadId);
            }
            return;
        }
        const ch = modelOpts[idx];
        openOverlay(null);
        if (!act) return setNotice("Select a thread before switching driver/model.");
        if (VM.isReadOnlyThread(act)) return setNotice(VM.formatReadOnlyThreadMessage(act));
        const p = client.switchDriver(act.id, ch.driverInstanceId, ch.modelId);
        run(
            `Switching to ${ch.driverName} / ${ch.modelLabel}…`,
            p,
            `Active model: ${ch.modelLabel} (${ch.driverName}).`,
            "Model switch failed",
        );
    };
    const applyPopupSelect = (name: string, cnt: number) => {
        const idx = Math.max(0, Math.min(cnt - 1, popIdx));
        if (popKind === "slash") {
            const ch = slash[idx];
            if (!ch) return;
            const exact = composer.text.trim().toLowerCase() === ch.name.toLowerCase();
            if (name === "enter" && (exact || !ch.argumentHint)) return submitText(ch.name);
            setComposerText(ch.argumentHint ? `${ch.name} ` : ch.name);
        } else if (atCtx && atFiles[idx]) {
            const [g, ins] = [
                C.splitComposerGraphemes(composer.text),
                C.splitComposerGraphemes(`@${atFiles[idx]} `),
            ];
            const next = [
                ...g.slice(0, atCtx.startGrapheme),
                ...ins,
                ...g.slice(atCtx.endGrapheme),
            ].join("");
            setComposerText(next, atCtx.startGrapheme + ins.length);
        }
    };

    const handlerRef = useRef<(ev: TuiInputEvent) => void>(() => {});
    handlerRef.current = (ev: TuiInputEvent) => {
        if (editorRef.current) return;
        if (ev.kind === "mouse") {
            if (ev.action === "wheel_up" || ev.action === "wheel_down")
                scrollBy(ev.action === "wheel_up" ? "up" : "down", 3);
            return;
        }
        if (ev.kind === "paste") {
            if (isFilterOverlay) setOverlayQuery((p) => p + ev.text.replace(/\r?\n/gu, " "));
            else if (overlay === null) {
                setFocus("composer");
                setComposer((p) => C.composerInsertText(p, ev.text));
            }
            return;
        }
        if (ev.kind === "text") {
            const t = ev.text;
            if (isFilterOverlay) return setOverlayQuery((p) => p + t);
            if (overlay !== null) return t === "?" || t === "q" ? openOverlay(null) : undefined;
            if (focus === "sidebar") {
                const [d, f] = [SB_DELTA[t], SB_FOLD[t]];
                if (d) moveSb(d);
                else if (f) foldSb(f);
                else if (t === "n") {
                    const r = selRows.find((x) => x.key === sidebarKey);
                    newThread(r ? state.projects[r.projectId] : undefined);
                } else if (t === "?") openOverlay("help");
                return;
            }
            if (!composer.text.length) {
                if (t === "?") return openOverlay("help");
                if (tab === "diff" && (t === "]" || t === "[")) return stepDiff(t === "]" ? 1 : -1);
            }
            return setComposer((p) => C.composerInsertText(p, t));
        }

        const { name, ctrl, alt, shift } = ev;
        const [pCtrl, pAlt] = [ctrl && !alt, alt && !ctrl];
        if (pCtrl && name === "c") {
            if (overlay !== null) return openOverlay(null);
            const now = Date.now();
            if (composer.text.length && now - ctrlCRef.current > 1500) {
                ctrlCRef.current = now;
                setComposerText("", 0);
                return setNotice("Draft cleared. Press Ctrl+C again to quit.");
            }
            return quit();
        }
        if (pCtrl && name === "k") return openOverlay(overlay === "palette" ? null : "palette");
        if (pCtrl && name === "o") {
            const next = !expandedTools;
            setExpandedTools(next);
            const [v, t] = next ? ["Expanded", "collapse"] : ["Collapsed", "expand"];
            return setNotice(`${v} tool calls & thinking (Ctrl+O to ${t}).`);
        }
        if (pAlt && name === "m") return toggleMouse();
        if (pAlt && name === "y") return copyLatest();
        if (pAlt && ["1", "2", "3", "4"].includes(name)) {
            openOverlay(null);
            return setTab(VM.DETAIL_TABS[Number(name) - 1]);
        }
        if (name === "pageup" || name === "pagedown")
            return scrollBy(
                name === "pageup" ? "up" : "down",
                Math.max(1, Math.floor(contentH / 2)),
            );

        if (overlay !== null) {
            if (name === "escape" || (!isFilterOverlay && (name === "enter" || name === "space")))
                return openOverlay(null);
            if (!isFilterOverlay) return;
            const len = overlay === "palette" ? paletteItems.length : modelOpts.length;
            const d =
                name === "up" || (ctrl && name === "p")
                    ? -1
                    : name === "down" || (ctrl && name === "n")
                      ? 1
                      : 0;
            if (d && len)
                setOverlayState((p) => (p ? { ...p, idx: wrapIdx(p.idx, d, len) } : null));
            else if (name === "backspace") setOverlayQuery(VM.deleteLastGrapheme);
            else if (name === "enter" && len) applyOverlayEnter(len);
            return;
        }

        if (pCtrl && name === "b") {
            const open = !sidebarOpen || focus === "composer";
            setSidebarOpen(open);
            return setFocus(open ? "sidebar" : "composer");
        }
        if (pCtrl && topAppr && APPR_KEYS[name]) return resolveAppr(topAppr, APPR_KEYS[name]);
        if (tab === "diff") {
            if (pAlt && name === "s" && act) {
                const p = client.stageThreadChanges(act.id).then(async (r) => {
                    await client.refreshDiff(act.id);
                    return r.summary || "Changes staged.";
                });
                return run("Staging all changes…", p, (m) => m, "Stage failed");
            }
            if (pCtrl && (name === "n" || name === "p")) return stepDiff(name === "n" ? 1 : -1);
        }
        if (tab === "approvals" && allAppr.length && pCtrl && (name === "n" || name === "p"))
            return setApprovalIdx((p) => wrapIdx(p, name === "n" ? 1 : -1, allAppr.length));

        if (focus === "sidebar") {
            if (name === "escape" || name === "tab") return setFocus("composer");
            const [d, f] = [SB_DELTA[name], SB_FOLD[name]];
            if (d) return moveSb(d);
            if (f) return foldSb(f);
            if (name === "enter") {
                const r = selRows.find((x) => x.key === sidebarKey);
                if (r?.kind === "thread") selectFocus(r.threadId);
                else if (r?.kind === "project") {
                    const first = selThreads.find((t) => t.projectId === r.projectId);
                    if (first) selectFocus(first.threadId);
                    else newThread(state.projects[r.projectId]);
                }
            }
            return;
        }

        if (name === "escape") {
            if (popKind) return setDismissed(composer.text);
            if (question && !composer.text.length) {
                const p = client.answerQuestion(question.id, { cancelled: true });
                return run("Dismissing question…", p, "Question dismissed.", "Dismiss failed");
            }
            if (act && VM.isAbortableRunState(act.runState)) {
                const now = Date.now();
                if (now - miscRef.current.escAt <= 1200) {
                    miscRef.current.escAt = 0;
                    const p = client.abortThread(act.id);
                    run("Aborting active run…", p, "Abort requested.", "Abort failed");
                } else {
                    miscRef.current.escAt = now;
                    setNotice("Press Esc again within 1.2s to abort active run.");
                }
            }
            return;
        }
        if (pCtrl && name === "g") return openEditor();
        if (popKind) {
            const cnt = popKind === "slash" ? slash.length : atFiles.length;
            if (name === "up" || name === "down")
                return setPopIdx((p) => wrapIdx(p, name === "down" ? 1 : -1, cnt));
            if (name === "tab" || (name === "enter" && !shift && !alt))
                return applyPopupSelect(name, cnt);
        }
        if (name === "tab" && !composer.text.length)
            return setTab((p) => VM.cycleDetailTab(p, shift));
        if ((name === "enter" && (shift || alt)) || (pCtrl && name === "j"))
            return setComposer(C.composerInsertNewline);
        if (name === "enter" && !shift && !alt && !ctrl) {
            if (!composer.text.length && tab === "approvals" && topAppr) {
                client.selectThread(topAppr.threadId);
                setTab("transcript");
                return setNotice(`Jumped to ${topAppr.threadPath}.`);
            }
            return submitText(composer.text);
        }
        if (name === "up" || name === "down") {
            if (!composer.text.length && tab === "approvals" && allAppr.length)
                return setApprovalIdx((p) => wrapIdx(p, name === "down" ? 1 : -1, allAppr.length));
            return setComposer((p) => {
                const m = name === "up" ? C.composerMoveUp(p) : C.composerMoveDown(p);
                return m.moved
                    ? m.state
                    : name === "up"
                      ? C.composerHistoryPrev(p)
                      : C.composerHistoryNext(p);
            });
        }
        const ek = pCtrl
            ? `^${name}`
            : alt && name === "backspace"
              ? "M-bs"
              : !ctrl && !alt
                ? name
                : "";
        if (ek === "^d" && !topAppr) return setComposer(C.composerDeleteForward);
        if (EDITORS[ek]) setComposer(EDITORS[ek]);
    };

    useRawVtInput(stdinProp, editorRef, handlerRef);

    const compactTop = cols < 100;
    const hostInst = act?.target.instance ?? proj?.target.instance;
    const hostTag = hostInst && hostInst !== "local" ? ` [${hostInst}]` : "";
    const crumb = act
        ? `${VM.isBotSessionThread(act) ? "[BOT] " : ""}${proj?.name ?? "project"} › ${act.path}${hostTag}`
        : proj
          ? `${proj.name}${hostTag}`
          : "DevShell Harness";
    const modelLbl = VM.formatFriendlyModelLabel(act, drv);
    const tabLabels: Record<VM.DetailTab, string> = {
        transcript: "Chat",
        approvals: allAppr.length ? `Appr(${allAppr.length})` : compactTop ? "Appr" : "Approvals",
        memory: compactTop ? "Board" : "Board/Mem",
        diff: "Diff",
    };
    const pills = VM.DETAIL_TABS.map((t) => ({ t, label: tabLabels[t] }));
    const tabsW =
        pills.reduce((s, p) => s + stringWidth(p.label) + 2, 0) + Math.max(0, pills.length - 1);
    const alertTxt = allAppr.length > 0 && tab !== "approvals" ? `!${allAppr.length}` : "";
    const remW = Math.max(8, cols - tabsW - (alertTxt ? stringWidth(alertTxt) + 1 : 0) - 4);
    const planW = planBadge && remW >= 44 ? stringWidth(planBadge) + 2 : 0;
    const modelBud = remW - planW >= 36 ? Math.min(28, Math.floor((remW - planW) * 0.42)) : 0;
    const crumbBud = Math.max(6, remW - planW - (modelBud ? modelBud + 2 : 0));
    const nTxt = notice ?? state.connectionError;
    const divLbl = nTxt ? ` ${trunc(nTxt, Math.max(8, cols - 6))} ` : "";
    const divider = divLbl
        ? `──${divLbl}${"─".repeat(Math.max(0, cols - stringWidth(divLbl) - 2))}`
        : "─".repeat(cols);

    const footer = VM.formatTelemetryFooter({
        columns: cols,
        thread: act,
        project: proj,
        driver: drv,
        executionMode: VM.resolveEffectiveExecutionMode(state, act, proj, drv),
        approvalProfile: VM.resolveEffectiveApprovalProfile(state, act, proj, drv),
        toolSurfaceStats: detail?.toolSurfaceStats,
        bots: state.bots,
        planSteps: plan,
        activeTriggerCount: VM.getTriggersForThread(state, state.activeThreadId).filter(
            (t) => t.enabled,
        ).length,
        channelBindingCount: VM.getChannelBindingsForThread(state, state.activeThreadId).length,
        mouseEnabled: mouse,
        inlineMode,
    });

    const subHdr = (() => {
        if (!showSub) return null;
        if (tab === "diff") {
            const fs = detail?.diff ?? [];
            const [add, del] = [
                fs.reduce((s, f) => s + f.additions, 0),
                fs.reduce((s, f) => s + f.deletions, 0),
            ];
            const flt =
                diffIdx >= 0 && diffIdx < fs.length
                    ? `file ${diffIdx + 1}/${fs.length}: ${fs[diffIdx].path}`
                    : `all ${fs.length} file${fs.length === 1 ? "" : "s"}`;
            const hint =
                cols >= 95 ? " · [/] ^N/^P file · Alt+S stage · Alt+Y copy" : " · [/] Alt+S";
            return { text: `Diff (${flt}, +${add} -${del})${hint}`, color: "cyan", bold: true };
        }
        if (tab === "approvals")
            return {
                text: `Global Approvals (${allAppr.length}) · ^Y ok · ^R rule · ^S sess · ^D deny · Enter jump`,
                color: "yellow",
                bold: true,
            };
        const arr = `${detailWin.hasAbove ? "↑" : ""}${detailWin.hasBelow ? "↓" : ""}`;
        const rng = `${detailWin.startIndex + 1}-${detailWin.endIndex}/${detailWin.total}`;
        return tab === "transcript" && plan.length
            ? {
                  text: `${VM.formatPlanProgressLine(plan)}${scroll ? ` · ${arr} ${rng}` : ""}`,
                  color: planColor(plan),
                  bold: true,
              }
            : { text: `${arr} lines ${rng} (PgUp/PgDn)`, color: "gray" };
    })();

    const renderOverlay = () => {
        const w = Math.max(16, contentW - 2);
        const mkFilter = (title: string, filter: string, empty: string, pRows: PanelRow[]) =>
            renderPanel(title, pRows, mainH, w, { filter, empty, selIdx: overlayIdx });
        if (overlay === "model_picker") {
            const pRows: PanelRow[] = modelOpts.map((o) => {
                const cw = o.contextWindow
                    ? ` · ${VM.formatCompactTokenCount(o.contextWindow)}`
                    : "";
                const qs = o.quotaSummary ? ` · ${o.quotaSummary}` : "";
                const st = `${o.isCurrent ? " [active]" : ""}${o.available ? "" : " (unavailable)"}`;
                const text = `${o.isFavorite ? "★ " : "  "}${o.modelLabel} — ${o.driverName}${cw}${qs}${st}`;
                return {
                    key: o.key,
                    text,
                    color: o.available ? undefined : "gray",
                    bold: o.isCurrent,
                };
            });
            const t = `MODEL & DRIVER PICKER (${modelOpts.length}) · ↑↓ select · Enter apply · Esc close`;
            const f = `Filter: ${overlayQuery || "(type to filter)"}`;
            return mkFilter(t, f, "No matching enabled drivers or models.", pRows);
        }
        if (overlay === "palette") {
            const pRows: PanelRow[] = paletteItems.map((it) => ({
                key: it.key,
                text: `${it.actId ? "⌘" : "↳"} ${it.label} — ${it.detail}`,
                color: it.actId ? "yellow" : undefined,
            }));
            const t = `COMMAND & THREAD PALETTE (${paletteItems.length}) · ↑↓ select · Enter run · Esc close`;
            const f = `Search: ${overlayQuery || "(type action or thread…)"}`;
            return mkFilter(t, f, "No matching commands or threads.", pRows);
        }
        const [isT, isB] = [overlay === "triggers", overlay === "bots"];
        const title = isT
            ? "TRIGGERS & MOUNTED CHANNELS (Esc / Enter / q to close)"
            : isB
              ? "BOT SESSIONS & GLOBAL CHANNELS (Esc / Enter / q to close)"
              : "HELP — KEYBOARD SHORTCUTS (Esc to close)";
        const lines = isT
            ? VM.formatTriggersPanelLines(state, act?.id)
            : isB
              ? VM.formatBotsPanelLines(state)
              : HELP_LINES;
        const pRows: PanelRow[] = lines.map((l, i) => {
            const t = l.trimStart();
            const err = (isT && t.startsWith("error:")) || (isB && t.startsWith("✗"));
            const ok = (isT || isB) && t.startsWith("●");
            const color = !l.startsWith(" ") ? "yellow" : err ? "red" : ok ? "green" : undefined;
            return { key: `${overlay}:${i}`, text: l, bold: !l.startsWith(" "), color };
        });
        return renderPanel(title, pRows, mainH, w);
    };

    const topPend = actApprs[0];
    const apprLines: string[] = [];
    if (showAppr && topPend) {
        const preview = VM.formatApprovalInputPreview(topPend.input, Math.max(20, contentW - 28));
        const sum = preview ? `${topPend.summary} · ${preview}` : topPend.summary;
        const rH = topPend.suggestedRule ? ` · ^R ${topPend.suggestedRule.label}` : "";
        const actL =
            contentW >= 60
                ? `┃ Ctrl+Y Approve${rH} · Ctrl+S Session · Ctrl+D Deny`
                : `┃ ^Y Approve${topPend.suggestedRule ? " · ^R Rule" : ""} · ^S Sess · ^D Deny`;
        apprLines.push(`┃ ! APPROVAL [${topPend.source}:${topPend.toolName}] ${sum}`, actL);
    }
    const qOpts = question?.options ?? [];
    const qLines: string[] = [];
    if (showQ && question) {
        qLines.push(
            `┃ ? QUESTION ${question.header ? `[${question.header}] ` : ""}${question.prompt.replace(/\s+/gu, " ").trim()}`,
        );
        if (qOpts.length)
            qLines.push(`┃ ${qOpts.map((o, i) => `[${i + 1}] ${o.label}`).join("  ")}`);
        const free = question.allowFreeText !== false ? " or custom reply" : "";
        const kind = question.multiSelect ? "numbers (e.g. 1,2)" : "number";
        qLines.push(
            qOpts.length
                ? `┃ Enter ${kind}${free} · /cancel or Esc to dismiss`
                : "┃ Type answer and press Enter · /cancel or Esc to dismiss",
        );
    }
    const placeholder = question
        ? qOpts.length
            ? "Enter option number or custom reply (/cancel or Esc to dismiss)…"
            : "Type answer and press Enter (/cancel or Esc to dismiss)…"
        : "Message agent, / for commands, @ for files, Ctrl+K palette…";
    const popupEl =
        !popKind || !popCnt
            ? null
            : (() => {
                  const isS = popKind === "slash";
                  const title = isS
                      ? `Commands (${slash.length}) · Tab complete · Enter run · Esc close`
                      : `Files matching @${atCtx?.query ?? ""} (${atFiles.length}) · Tab/Enter insert · Esc close`;
                  const pRows: PanelRow[] = isS
                      ? slash.map((c) => ({
                            key: c.name,
                            text: `${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""} — ${c.description}${c.source !== "builtin" ? ` [${c.source}]` : ""}`,
                        }))
                      : atFiles.map((f) => ({ key: f, text: `@${f}` }));
                  return renderPanel(title, pRows, popRows, Math.max(12, cols - 2), {
                      selIdx: popIdx,
                      budget: popCnt,
                  });
              })();

    const sbFocused = focus === "sidebar";
    const sbHdr = trunc(
        `${sbFocused ? "TREE" : "PROJECTS"} (${selThreads.length})${sbFocused ? " · n new" : ""}`,
        sidebarInW,
    );
    const renderSidebarRow = (r: VM.TreeRow) => {
        const inv = r.key === sidebarKey && sbFocused;
        const pend = r.pendingApprovalCount ? ` !${r.pendingApprovalCount}` : "";
        if (r.kind === "project") {
            const host = r.instance && r.instance !== "local" ? ` [${r.instance}]` : "";
            const txt = trunc(
                `${inv ? "❯" : "▸"} ${r.name} (${r.threadCount})${host}${pend}`,
                sidebarInW,
            );
            return (
                <Txt key={r.key} b inv={inv} c={inv ? "cyan" : "blue"}>
                    {txt}
                </Txt>
            );
        }
        const meta = [
            r.lifecycle === "settled" && "settled",
            r.isSnoozed && "snoozed",
            r.channelBindingCount && `ch:${r.channelBindingCount}`,
            r.activeTriggerCount && `trg:${r.activeTriggerCount}`,
        ].filter(Boolean);
        const fold = r.childCount ? ` [${r.collapsed ? "▸" : "▾"}${r.childCount}]` : "";
        const mStr = meta.length ? ` (${meta.join(",")})` : "";
        const mark = inv ? "❯" : r.selected ? "▸" : " ";
        const pfxTag = `${r.isBot ? "[BOT] " : ""}${r.isSideChat ? "[SIDE] " : ""}`;
        const raw = `${mark}${"  ".repeat(r.depth)}${r.statusGlyph} ${pfxTag}${r.label}${mStr}${fold}${pend}`;
        const color =
            inv || r.selected
                ? "cyan"
                : r.pendingApprovalCount
                  ? "yellow"
                  : r.runState === "failed"
                    ? "red"
                    : VM.isReadOnlyThread(r)
                      ? "gray"
                      : undefined;
        return (
            <Txt key={r.key} b={r.selected || inv} inv={inv} c={color}>
                {trunc(raw, sidebarInW)}
            </Txt>
        );
    };

    const sidebarEl = sidebarOpen && (
        <Box
            {...SIDEBAR_BOX}
            width={sidebarW}
            height={mainH}
            borderColor={sbFocused ? "cyan" : "gray"}
        >
            <Txt b c={sbFocused ? "cyan" : "gray"}>
                {sbHdr}
            </Txt>
            {!treeRows.length ? (
                <Txt c="gray">{trunc("No projects", sidebarInW)}</Txt>
            ) : (
                <>
                    {treeUp && <Txt c="gray">{trunc("↑ more", sidebarInW)}</Txt>}
                    {treeWin.rows.map(renderSidebarRow)}
                    {treeDn && <Txt c="gray">{trunc("↓ more", sidebarInW)}</Txt>}
                </>
            )}
        </Box>
    );

    const paneEl =
        overlay !== null ? (
            <Box {...COL} flexGrow={1} width={paneW} height={mainH}>
                {renderOverlay()}
            </Box>
        ) : (
            <Box
                {...COL}
                flexGrow={1}
                width={paneW}
                height={mainH}
                paddingX={1}
                justifyContent="space-between"
            >
                <Box {...COL}>
                    {subHdr && (
                        <Txt c={subHdr.color} b={subHdr.bold}>
                            {trunc(subHdr.text, contentW)}
                        </Txt>
                    )}
                    {detailWin.items.map((l) => (
                        <Txt
                            key={l.key}
                            b={l.bold}
                            c={l.preformatted ? undefined : TONE_COLOR[l.tone]}
                        >
                            {l.text}
                        </Txt>
                    ))}
                </Box>
                <Box {...COL}>
                    {renderBanner(apprLines, "yellow", 2, contentW, "ap")}
                    {renderBanner(qLines, "cyan", qRows, contentW, "q")}
                </Box>
            </Box>
        );

    return (
        <Box {...COL} width={cols} height={rows}>
            <Box justifyContent="space-between" width={cols} height={1} paddingX={1}>
                <Box gap={1}>
                    <Text color={CONN_COLOR[state.connectionState] ?? "yellow"}>
                        {state.connectionState === "connected" ? "●" : "◌"}
                    </Text>
                    <Txt b>{trunc(crumb, crumbBud)}</Txt>
                    {modelBud > 0 && <Txt c="magenta">{trunc(modelLbl, modelBud)}</Txt>}
                    {planW > 0 && (
                        <Txt b c={planColor(plan)}>
                            {planBadge}
                        </Txt>
                    )}
                </Box>
                <Box gap={1}>
                    {Boolean(alertTxt) && (
                        <Text bold color="yellow">
                            {alertTxt}
                        </Text>
                    )}
                    {pills.map(({ t, label }) => {
                        const on = t === tab && overlay === null;
                        return (
                            <Text
                                key={t}
                                bold={on}
                                inverse={on}
                                color={on ? "cyan" : "gray"}
                            >{` ${label} `}</Text>
                        );
                    })}
                </Box>
            </Box>
            <Box flexDirection="row" width={cols} height={mainH}>
                {sidebarEl}
                {paneEl}
            </Box>
            {popupEl}
            <Box width={cols} height={1}>
                <Txt c={state.connectionError ? "red" : notice ? "yellow" : "gray"}>{divider}</Txt>
            </Box>
            <Box {...COL} width={cols} height={composerRows}>
                {composerLayout.lines.map((line, i) => {
                    const isFirst = i === 0;
                    const showPh =
                        isFirst &&
                        !composer.text.length &&
                        focus === "composer" &&
                        overlay === null;
                    return (
                        <Box key={`cmp:${i}`} width={cols} height={1}>
                            <Text bold={isFirst} color={focus === "composer" ? "cyan" : "gray"}>
                                {isFirst ? pfx : " ".repeat(pfxW)}
                            </Text>
                            {showPh ? (
                                <Txt c="gray">{trunc(placeholder, composerW)}</Txt>
                            ) : (
                                <Txt>{line}</Txt>
                            )}
                        </Box>
                    );
                })}
            </Box>
            <Box width={cols} height={1} paddingX={1}>
                <Txt c="gray">{footer}</Txt>
            </Box>
        </Box>
    );
}
