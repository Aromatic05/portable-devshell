import {
    BUILTIN_SLASH_COMMANDS,
    filterSlashCommands,
    isMainEraThread,
    selectActiveSession,
    selectActiveThread,
    selectGroupedSessions,
    selectPendingInteractionsForSession,
    selectSessionSubagents,
    selectSessionTimeline,
    selectThreadContext,
    selectThreadDraft,
    selectThreadPath,
    selectThreadTimeline,
    selectTurnTps,
    selectVisibleModels,
    shouldShowSlashMenu,
    type ClientState,
    type HarnessClient,
    type ProcessStep,
    type SessionListItem,
    type SubagentNode,
    type TimelineBlock,
    type VisibleModelEntry,
} from "@portable-devshell/harness-client-runtime";
import type {
    Interaction,
    Project,
    StepItem,
    Thread,
    ThreadContextState,
} from "@portable-devshell/harness-contracts";
import { Box, Text, useInput, useStdout } from "ink";
import React, {
    useEffect,
    useMemo,
    useReducer,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import wrapAnsi from "wrap-ansi";

import {
    REASONING_EFFORTS,
    SGR_MOUSE_OFF,
    dispatchComposerSubmit,
    handleEscapeKey,
    resolvePendingInteraction,
    selectOverlayInteraction,
    selectOverlayModel,
    selectOverlaySession,
    selectOverlaySubagent,
    type CommandContext,
} from "../interaction/Commands.js";
import {
    GLOBAL_DRAFT_KEY,
    createInitialTuiState,
    reduceTuiState,
    type TuiState,
} from "../state/TuiState.js";
import { ANSI as A, renderMarkdownToAnsi } from "./Markdown.js";

const OVERLAY_WINDOW = 16;
const SLASH_WINDOW = 6;
const OUTPUT_MAX_LINES = 5;
const TUI_SLASH_COMMANDS = BUILTIN_SLASH_COMMANDS.filter((c) => c.surfaces !== "web");

const STATUS_ICON: Readonly<Record<string, string>> = {
    completed: `${A.grn}✓${A.r}`,
    failed: `${A.red}✗${A.r}`,
    cancelled: `${A.gry}⊘${A.r}`,
    in_progress: `${A.yel}▸${A.r}`,
    running: `${A.yel}⠋${A.r}`,
    pending: `${A.gry}○${A.r}`,
};
const CONN_BADGE = {
    connected: { text: "● connected", color: "green" },
    reconnecting: { text: "↻ reconnecting", color: "yellow" },
    connecting: { text: "◐ connecting", color: "cyan" },
    disconnected: { text: "○ disconnected", color: "red" },
} as const;
const APPROVAL_KEYS: Readonly<
    Record<string, "allow" | "allow_session" | "allow_project" | "deny">
> = {
    a: "allow",
    s: "allow_session",
    p: "allow_project",
    d: "deny",
};
const ESC = String.fromCharCode(0x1b);
const SGR_MOUSE_RE = new RegExp(`(?:${ESC})?\\[<(\\d+);(\\d+);(\\d+)([Mm])`, "gu");

export interface ParsedSgrMouseChunk {
    readonly buttons: readonly number[];
    readonly remainder: string;
}

/** Consumes all SGR mouse frames in a stdin chunk so fast wheel bursts never leak into text input. */
export function parseSgrMouseChunk(input: string): ParsedSgrMouseChunk {
    const buttons: number[] = [];
    let matched = false;
    const remainder = input.replace(SGR_MOUSE_RE, (_frame, btnStr: string) => {
        matched = true;
        buttons.push(Number.parseInt(btnStr, 10));
        return "";
    });
    return matched ? { buttons, remainder } : { buttons, remainder: input };
}

export interface TerminalScreenProps {
    readonly client: HarnessClient;
    readonly onQuit: () => void;
}

const fmtTok = (n?: number): string =>
    n === undefined || !Number.isFinite(n)
        ? "0"
        : n >= 1e6
          ? `${(n / 1e6).toFixed(1)}M`
          : n >= 1e3
            ? `${(n / 1e3).toFixed(1)}k`
            : String(Math.round(n));

const fmtDur = (ms: number): string => {
    if (!Number.isFinite(ms) || ms <= 0) return "0s";
    const s = Math.floor(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

function sliceWindow<T>(items: readonly T[], active: number, maxRows: number) {
    if (items.length <= maxRows) return { start: 0, slice: items };
    const start = Math.max(0, Math.min(items.length - maxRows, active - Math.floor(maxRows / 2)));
    return { start, slice: items.slice(start, start + maxRows) };
}

function contextBar(ctx: ThreadContextState | undefined): string {
    const input = ctx?.inputTokens ?? 0;
    const win = ctx?.window;
    if (!win || win <= 0) return input > 0 ? `ctx ${fmtTok(input)}` : "ctx --";
    const pct = Math.max(0, Math.min(100, Math.round((input / win) * 100)));
    const fill = Math.round((pct / 100) * 8);
    return `[${"█".repeat(fill)}${"░".repeat(8 - fill)}] ${pct}% (${fmtTok(input)}/${fmtTok(win)})`;
}

const flattenSubagents = (nodes: readonly SubagentNode[]): SubagentNode[] =>
    nodes.flatMap((n) => [n, ...flattenSubagents(n.children)]);
const wrapPrefixed = (text: string, width: number, prefix = "  "): string[] =>
    wrapAnsi(text, width, { hard: true })
        .split("\n")
        .map((l) => `${prefix}${l}`);

function summarizeStep(step: ProcessStep): string {
    if (step.kind === "tool") {
        const dur = step.call.durationMs ? ` ${A.d}(${fmtDur(step.call.durationMs)})${A.r}` : "";
        return `${STATUS_ICON[step.call.status] ?? STATUS_ICON.running!} ${A.cyn}${step.call.toolName}${A.r}${dur}`;
    }
    const { item } = step;
    if (item.kind === "plan_update") {
        return `${A.blu}☰ Plan (${item.steps.filter((s) => s.status === "completed").length}/${item.steps.length})${A.r}`;
    }
    const text = item.kind === "tool_result" ? `${item.toolName}: ${item.output ?? ""}` : item.text;
    return `${A.d}${item.kind === "reasoning" ? "💭 " : "↳ "}${text.replace(/\s+/gu, " ").slice(0, 72)}${text.length > 72 ? "…" : ""}${A.r}`;
}

const foldMd = (hdr: string, md: string, width: number, open: boolean): string[] =>
    open
        ? [
              "",
              hdr,
              ...renderMarkdownToAnsi(md, width)
                  .split("\n")
                  .map((l) => `  ${l}`),
              "",
          ]
        : ["", hdr, ""];

function renderItemLines(
    item: StepItem,
    width: number,
    isStreaming: boolean,
    expanded: ReadonlySet<string>,
): string[] {
    const w = Math.max(20, width - 2);
    switch (item.kind) {
        case "user_message": {
            const tags =
                (item.steer ? ` ${A.yel}[steer]${A.r}` : "") +
                (item.attachments?.length
                    ? ` ${A.d}[${item.attachments.length} file(s)]${A.r}`
                    : "");
            return [`${A.b}${A.blu}▸ You${A.r}${tags}`, ...wrapPrefixed(item.text, w), ""];
        }
        case "assistant_message": {
            const md = renderMarkdownToAnsi(item.text, w, { isStreaming });
            return [
                `${A.b}${A.grn}◆ Assistant${A.r}${isStreaming ? ` ${A.yel}●${A.r}` : ""}`,
                ...(md ? md.split("\n").map((l) => `  ${l}`) : []),
                "",
            ];
        }
        case "reasoning":
            return expanded.has(item.id)
                ? [
                      `${A.d}▾ Reasoning:${A.r}`,
                      ...wrapPrefixed(item.text, w - 2, `  ${A.d}`).map((l) => `${l}${A.r}`),
                  ]
                : [
                      `${A.d}▸ Reasoning: ${item.text.replace(/\s+/gu, " ").slice(0, 68)}… (Ctrl+O)${A.r}`,
                  ];
        case "compaction": {
            const delta =
                item.tokensBefore !== undefined && item.tokensAfter !== undefined
                    ? ` (${fmtTok(item.tokensBefore)} → ${fmtTok(item.tokensAfter)})`
                    : "";
            const open = expanded.has(item.id);
            return foldMd(
                `${A.mag}──────── ✦ 上下文已压缩${delta} ${open ? "▾" : "▸"} [Ctrl+O] ────────${A.r}`,
                item.summary,
                w - 2,
                open,
            );
        }
        case "handoff": {
            const open = expanded.has(item.id);
            return foldMd(
                `${A.cyn}──────── ↪ Era Handoff (${item.handoff.reason}) ${open ? "▾" : "▸"} [Ctrl+O] ────────${A.r}`,
                item.handoff.summary,
                w - 2,
                open,
            );
        }
        case "diff_summary":
            return [
                `${A.cyn}± Diff:${A.r} ${item.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(", ") || "(empty)"}`,
            ];
        case "plan_update":
            return [
                `${A.blu}☰ Plan:${A.r}`,
                ...item.steps.map(
                    (s) => `  ${STATUS_ICON[s.status] ?? STATUS_ICON.pending} ${s.title}`,
                ),
            ];
        case "ui_render":
            return [`${A.mag}▣ UI Card:${A.r} ${item.title ?? "(rendered component)"}`];
        case "status_note":
            return [`${item.level === "warning" ? A.yel : A.d}ℹ ${item.text}${A.r}`];
        case "error":
            return [`${A.red}✖ Error${item.code ? ` [${item.code}]` : ""}: ${item.message}${A.r}`];
        case "tool_call":
            return [summarizeStep({ kind: "tool", call: item })];
        case "tool_result":
            return [
                `${item.isError ? A.red : A.d}  ↳ ${item.toolName}: ${(item.output ?? "").slice(0, 120)}${A.r}`,
            ];
    }
}

function renderBlock(
    block: TimelineBlock,
    width: number,
    expanded: ReadonlySet<string>,
    collapsibles: string[],
): string[] {
    if (block.kind === "item") {
        if (
            block.item.kind === "compaction" ||
            block.item.kind === "handoff" ||
            block.item.kind === "reasoning"
        )
            collapsibles.push(block.item.id);
        return renderItemLines(block.item, width, Boolean(block.isStreaming), expanded);
    }
    if (block.kind === "single_tool") {
        collapsibles.push(block.call.id);
        const head = summarizeStep({
            kind: "tool",
            call: block.call,
            ...(block.result ? { result: block.result } : {}),
        });
        return !expanded.has(block.call.id) || !block.result?.output
            ? [head]
            : [
                  head,
                  ...block.result.output
                      .split("\n")
                      .slice(0, 8)
                      .map((l) => `    ${A.d}${l}${A.r}`),
              ];
    }
    collapsibles.push(block.id);
    const open = expanded.has(block.id);
    const hdr = `${block.isRunning ? `${A.yel}⠋${A.r}` : `${A.gry}✓${A.r}`} ${A.d}${open ? "▾" : "▸"} Process (${block.toolCount} tools, ${block.steps.length} steps) [Ctrl+O]${A.r}`;
    return open ? [hdr, ...block.steps.map((s) => `  ${summarizeStep(s)}`)] : [hdr];
}

function buildTranscript(
    state: ClientState,
    sessionId: string | undefined,
    thread: Thread | undefined,
    width: number,
    expanded: ReadonlySet<string>,
    loadingOlder: boolean,
) {
    if (!sessionId || !thread) {
        return {
            lines: [
                `${A.d}No active session. Run /sessions to pick one or /new to create one.${A.r}`,
            ],
            collapsibles: [] as string[],
            waitingText: undefined as string | undefined,
            hasMore: false,
            oldestSeq: undefined as number | undefined,
            olderThreadId: undefined as string | undefined,
            isUnloadedEra: false,
        };
    }
    const lines: string[] = [];
    const collapsibles: string[] = [];
    const isMain = isMainEraThread(thread);
    const tl = isMain
        ? selectSessionTimeline(state, sessionId)
        : selectThreadTimeline(state, thread.id);

    if (!isMain)
        lines.push(
            `${A.cyn}── Viewing ${thread.role}: ${selectThreadPath(state, thread.id) ?? thread.segment} ──${A.r}`,
            "",
        );
    if (tl.hasMore) {
        lines.push(
            `${A.d}${loadingOlder ? "⠋ Loading earlier history..." : "↑ Scroll up (PgUp) to load earlier history"}${A.r}`,
            "",
        );
    }
    for (const seg of tl.segments) {
        if (seg.userMessage)
            lines.push(...renderItemLines(seg.userMessage, width, false, expanded));
        for (const block of seg.blocks)
            lines.push(...renderBlock(block, width, expanded, collapsibles));
    }

    const waitingText = tl.isCompacting
        ? "✦ Compacting context..."
        : tl.startupPhase
          ? `⠋ ${tl.startupPhase.phase}`
          : thread.status === "running"
            ? thread.activeTool
                ? `⠋ Running tool: ${thread.activeTool}`
                : thread.role === "subagent"
                  ? "⠋ Subagent running..."
                  : "⠋ Assistant is working..."
            : undefined;
    if (lines.length === 0)
        lines.push(`${A.d}Empty transcript. Type a prompt below or /help.${A.r}`);
    const unloadedEraId =
        tl.oldestSeq === undefined && isMain ? tl.unloadedEraThreadIds.at(-1) : undefined;
    const olderThreadId = unloadedEraId ?? tl.oldestThreadId ?? thread.id;
    return {
        lines,
        collapsibles,
        waitingText,
        hasMore: tl.hasMore,
        oldestSeq: tl.oldestSeq,
        olderThreadId,
        isUnloadedEra: unloadedEraId !== undefined,
    };
}

function InteractionBar({
    interaction,
    step,
    selectedValues,
}: {
    readonly interaction: Interaction;
    readonly step: number;
    readonly selectedValues: readonly string[];
}) {
    if (interaction.kind === "approval") {
        const preview = interaction.toolInput
            ? JSON.stringify(interaction.toolInput).slice(0, 90)
            : "";
        return (
            <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
                <Text color="yellow" bold>
                    Approval: {interaction.toolName ?? interaction.title ?? "tool"}
                </Text>
                {preview ? <Text dimColor>{preview}</Text> : null}
                <Text>[Alt+A] Allow [Alt+S] Allow session [Alt+P] Allow project [Alt+D] Deny</Text>
            </Box>
        );
    }
    const questions = interaction.questions ?? [];
    const q = questions[step] ?? questions[0];
    const prefix = questions.length > 1 ? `Question ${step + 1}/${questions.length}` : "Question";
    return (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
            <Text color="cyan" bold>
                {prefix}: {q?.question ?? interaction.title ?? "Input required"}
            </Text>
            {q?.options?.map((o, i) => {
                const val = o.value ?? o.label;
                const mark = q.multiSelect ? (selectedValues.includes(val) ? "[x] " : "[ ] ") : "";
                return (
                    <Text key={`${o.value ?? o.label}-${i}`}>
                        [{i + 1}] {mark}
                        {o.label}
                        {o.description ? ` — ${o.description}` : ""}
                    </Text>
                );
            })}
            <Text dimColor>
                {q?.multiSelect
                    ? "Press 1-9 to toggle options, Enter to confirm, or type a free-text answer"
                    : "Press 1-9 for an option or type a free-text answer below"}
            </Text>
        </Box>
    );
}

type SessionRow = { readonly project: Project; readonly item: SessionListItem };

function OverlayView(props: {
    readonly tui: TuiState;
    readonly sessions: readonly SessionRow[];
    readonly models: readonly VisibleModelEntry[];
    readonly subagents: readonly SubagentNode[];
    readonly approvals: readonly Interaction[];
    readonly state: ClientState;
}) {
    const { tui, sessions, models, subagents, approvals, state } = props;
    const cfg =
        tui.overlay === "sessions"
            ? {
                  title: "Sessions (↑/↓ move, Enter switch, Esc close)",
                  empty: "No sessions yet. Run /new to create one.",
                  rows: sessions.map(({ project, item }) => ({
                      key: item.session.id,
                      text: `${item.pinned ? "★ " : "  "}[${project.name}] ${item.session.title}${item.isRunning ? " ●" : ""}${item.unread ? " (unread)" : ""}${item.pendingInteractionCount > 0 ? ` [${item.pendingInteractionCount}]` : ""}`,
                  })),
              }
            : tui.overlay === "models"
              ? {
                    title: "Models (↑/↓ browse, Enter switch, r cycle reasoning, Esc close)",
                    empty: "No enabled models found.",
                    rows: models.map((e) => ({
                        key: `${e.driverInstanceId}:${e.model.id}`,
                        text: `${e.isFavorite ? "★ " : "  "}[${state.server.drivers[e.driverInstanceId]?.name ?? e.driverInstanceId}] ${e.model.id}${e.model.contextWindow ? ` (${fmtTok(e.model.contextWindow)})` : ""}`,
                    })),
                }
              : tui.overlay === "subagents"
                ? {
                      title: "Subagents — createdAt ASC (Enter inspect, m main, Esc close)",
                      empty: "No subagents in this session.",
                      rows: subagents.map((n) => ({
                          key: n.thread.id,
                          text: `${"  ".repeat(n.depth)}├─ ${n.thread.displayName ?? n.thread.segment} (${n.backingKind}) [${n.thread.status}] ${fmtDur(n.elapsedMs)} · ${n.path}`,
                      })),
                  }
                : tui.overlay === "approvals"
                  ? {
                        title: "Approvals (↑/↓ move, a/s/p/d decide, Enter open, Esc close)",
                        empty: "No pending approvals or questions.",
                        rows: approvals.map((item) => {
                            const thr = state.server.threads[item.threadId];
                            const sess = thr ? state.server.sessions[thr.sessionId] : undefined;
                            const label =
                                item.kind === "approval"
                                    ? (item.toolName ?? item.title ?? "tool")
                                    : (item.questions?.[0]?.question ?? item.title ?? "question");
                            const detail =
                                item.kind === "approval" && item.toolInput
                                    ? ` — ${JSON.stringify(item.toolInput).slice(0, 48)}`
                                    : "";
                            return {
                                key: item.id,
                                text: `[${item.kind}] [${sess?.title ?? thr?.sessionId ?? "?"}] ${label}${detail}`,
                            };
                        }),
                    }
                  : {
                        title: "Help — Slash Commands (↑/↓ scroll, Esc close)",
                        empty: "",
                        rows: TUI_SLASH_COMMANDS.map((c) => ({
                            key: c.name,
                            text: `${c.usage.padEnd(36)} ${c.description}`,
                        })),
                    };

    const { start, slice } = sliceWindow(cfg.rows, tui.overlayIndex, OVERLAY_WINDOW);
    const range =
        cfg.rows.length > OVERLAY_WINDOW
            ? ` (${start + 1}-${start + slice.length}/${cfg.rows.length})`
            : "";
    return (
        <>
            <Text color="cyan" bold>
                {cfg.title}
                {range}
            </Text>
            {cfg.rows.length === 0 ? (
                <Text dimColor>{cfg.empty}</Text>
            ) : (
                slice.map((r, i) => (
                    <Text key={r.key} inverse={start + i === tui.overlayIndex}>
                        {r.text}
                    </Text>
                ))
            )}
        </>
    );
}

export const TerminalScreen: React.FC<TerminalScreenProps> = ({ client, onQuit }) => {
    const state = useSyncExternalStore(client.store.subscribe, client.store.getState);
    const [tui, dispatchTui] = useReducer(reduceTuiState, undefined, createInitialTuiState);
    const { stdout } = useStdout();
    const [size, setSize] = useState(() => ({
        columns: stdout?.columns ?? 100,
        rows: stdout?.rows ?? 30,
    }));
    const [nowMs, setNowMs] = useState(() => Date.now());
    const mouseEnabledRef = useRef(false);
    mouseEnabledRef.current = tui.mouseEnabled;
    const [loadingOlder, setLoadingOlder] = useState(false);
    const loadingOlderRef = useRef(false);
    const [qState, setQState] = useState<{
        readonly id?: string;
        readonly step: number;
        readonly answers: Readonly<Record<string, string>>;
        readonly multi: Readonly<Record<string, readonly string[]>>;
    }>({ step: 0, answers: {}, multi: {} });

    useEffect(() => {
        if (!stdout) return;
        const onResize = () => setSize({ columns: stdout.columns ?? 100, rows: stdout.rows ?? 30 });
        stdout.on("resize", onResize);
        return () => void stdout.off("resize", onResize);
    }, [stdout]);

    useEffect(
        () => () => {
            if (mouseEnabledRef.current) stdout?.write(SGR_MOUSE_OFF);
        },
        [stdout],
    );

    const activeSession = selectActiveSession(state);
    const activeThread = selectActiveThread(state);
    const activeSessionId = activeSession?.id;
    const activeThreadId = activeThread?.id;
    const activeIsMainEra = activeThread ? isMainEraThread(activeThread) : false;
    const subscribedThreadKey = useMemo(() => {
        if (!activeSessionId || !activeThreadId) return "";
        if (!activeIsMainEra) return activeThreadId;
        const ids = Object.values(state.server.threads)
            .filter((t) => t.sessionId === activeSessionId && isMainEraThread(t))
            .map((t) => t.id)
            .sort();
        if (!ids.includes(activeThreadId)) ids.push(activeThreadId);
        return ids.join("\0");
    }, [activeSessionId, activeThreadId, activeIsMainEra, state.server.threads]);
    const prevSubscribedRef = useRef<readonly string[]>([]);

    useEffect(() => {
        const next = subscribedThreadKey ? subscribedThreadKey.split("\0") : [];
        const nextSet = new Set(next);
        for (const prevId of prevSubscribedRef.current) {
            if (!nextSet.has(prevId)) client.unsubscribeThread(prevId);
        }
        for (const id of next) client.subscribeThread(id);
        prevSubscribedRef.current = next;
    }, [client, subscribedThreadKey]);

    useEffect(
        () => () => {
            for (const id of prevSubscribedRef.current) client.unsubscribeThread(id);
            prevSubscribedRef.current = [];
        },
        [client],
    );

    const draftKey = activeThread?.id ?? GLOBAL_DRAFT_KEY;
    const draftText = selectThreadDraft(state, draftKey).text;

    const flatSubagents = useMemo(
        () =>
            activeSession
                ? flattenSubagents(selectSessionSubagents(state, activeSession.id, nowMs))
                : [],
        [state, activeSession, nowMs],
    );
    const isRunning =
        activeThread?.status === "running" ||
        flatSubagents.some((n) => n.thread.status === "running");

    useEffect(() => {
        if (!isRunning) return;
        const t = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(t);
    }, [isRunning]);

    const flatSessions = useMemo(
        () =>
            selectGroupedSessions(state, nowMs).flatMap((g) =>
                g.sessions.map((item) => ({ project: g.project, item })),
            ),
        [state, nowMs],
    );
    const allModels = useMemo(
        () =>
            Object.values(state.server.drivers)
                .filter((d) => d.enabled)
                .sort((a, b) => a.name.localeCompare(b.name))
                .flatMap((d) => selectVisibleModels(state, d.id)),
        [state],
    );
    const pendingApprovals = useMemo(() => {
        const current = activeSession
            ? selectPendingInteractionsForSession(state, activeSession.id)
            : [];
        const seen = new Set(current.map((i) => i.id));
        const rest = Object.values(state.server.pendingInteractions)
            .filter((i) => i.status === "pending" && !seen.has(i.id))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return [...current, ...rest];
    }, [state, activeSession]);
    const activeInteraction = useMemo(
        () =>
            activeSession
                ? selectPendingInteractionsForSession(state, activeSession.id)[0]
                : undefined,
        [state, activeSession],
    );
    const expandedSet = useMemo(() => new Set(tui.expandedIds), [tui.expandedIds]);
    const { lines, collapsibles, waitingText, hasMore, oldestSeq, olderThreadId, isUnloadedEra } =
        useMemo(
            () =>
                buildTranscript(
                    state,
                    activeSession?.id,
                    activeThread,
                    Math.max(40, size.columns - 2),
                    expandedSet,
                    loadingOlder,
                ),
            [state, activeSession?.id, activeThread, size.columns, expandedSet, loadingOlder],
        );

    const slashOpen =
        tui.overlay === "none" && shouldShowSlashMenu(draftText, tui.slashMenuDismissed);
    const slashMatches = useMemo(
        () => (slashOpen ? filterSlashCommands(draftText, "tui", state.server.skills) : []),
        [slashOpen, draftText, state.server.skills],
    );
    const slashWindow = sliceWindow(slashMatches, tui.slashMenuIndex, SLASH_WINDOW);

    const outputAll = tui.commandOutput ? tui.commandOutput.body.split("\n") : [];
    const outputShown = outputAll.slice(0, OUTPUT_MAX_LINES);
    const outputHidden = Math.max(0, outputAll.length - outputShown.length);
    const activeQStep = qState.id === activeInteraction?.id ? qState.step : 0;
    const activeQAnswers = qState.id === activeInteraction?.id ? qState.answers : {};
    const activeQMulti = qState.id === activeInteraction?.id ? qState.multi : {};
    const activeQuestions = activeInteraction?.questions ?? [];
    const currentQuestion = activeQuestions[activeQStep] ?? activeQuestions[0];
    const interactionRows = activeInteraction
        ? activeInteraction.kind === "approval"
            ? 5
            : 4 + (currentQuestion?.options?.length ?? 0)
        : 0;
    const chromeRows =
        7 +
        Number(Boolean(waitingText)) +
        interactionRows +
        Number(Boolean(tui.notice)) +
        (tui.commandOutput ? 3 + outputShown.length + Number(outputHidden > 0) : 0) +
        (slashOpen ? 2 + Math.max(1, slashWindow.slice.length) : 0);
    const viewportH = Math.max(6, size.rows - chromeRows);
    const maxOffset = Math.max(0, lines.length - viewportH);
    const offset = Math.min(tui.scrollOffset, maxOffset);
    const startIdx = Math.max(0, lines.length - offset - viewportH);
    const visibleLines = lines.slice(startIdx, lines.length - offset);
    const ctx: CommandContext = useMemo(
        () => ({
            client,
            dispatchTui,
            onQuit,
            writeTerminal: (seq) => void stdout?.write(seq),
            getMouseEnabled: () => mouseEnabledRef.current,
        }),
        [client, onQuit, stdout],
    );

    const setDraft = (text: string, cursor: number) => {
        client.setDraftText(draftKey, text);
        dispatchTui({ type: "composer_text_changed", cursor });
    };

    const loadOlderHistory = () => {
        if (!hasMore || !olderThreadId || loadingOlderRef.current) return;
        loadingOlderRef.current = true;
        setLoadingOlder(true);
        void client
            .loadThreadTranscript(
                olderThreadId,
                !isUnloadedEra && oldestSeq !== undefined ? { beforeSeq: oldestSeq } : {},
            )
            .catch(() => {})
            .finally(() => {
                loadingOlderRef.current = false;
                setLoadingOlder(false);
            });
    };

    const commitQuestionAnswer = (answerText: string, clearDraftText = false) => {
        if (!activeInteraction) return;
        if (!currentQuestion) {
            void resolvePendingInteraction(activeInteraction, { text: answerText }, ctx).then(
                (ok) => ok && clearDraftText && setDraft("", 0),
            );
            return;
        }
        const nextAnswers = { ...activeQAnswers, [currentQuestion.id]: answerText };
        if (activeQStep + 1 < activeQuestions.length) {
            setQState({
                id: activeInteraction.id,
                step: activeQStep + 1,
                answers: nextAnswers,
                multi: activeQMulti,
            });
            if (clearDraftText) setDraft("", 0);
            return;
        }
        void resolvePendingInteraction(
            activeInteraction,
            { answers: nextAnswers, ...(activeQuestions.length === 1 ? { text: answerText } : {}) },
            ctx,
        ).then((ok) => {
            if (ok) {
                setQState({ step: 0, answers: {}, multi: {} });
                if (clearDraftText) setDraft("", 0);
            }
        });
    };

    useInput((rawInput, key) => {
        let input = rawInput;
        if (tui.mouseEnabled && input) {
            const parsedMouse = parseSgrMouseChunk(input);
            if (parsedMouse.buttons.length > 0) {
                let delta = 0;
                for (const btn of parsedMouse.buttons) {
                    if (btn === 64) delta += 3;
                    else if (btn === 65) delta -= 3;
                }
                if (delta > 0 && offset + delta >= maxOffset) loadOlderHistory();
                if (delta !== 0) dispatchTui({ type: "scroll_by", delta, maxOffset });
                input = parsedMouse.remainder;
                if (!input) return;
            }
        }
        if (key.ctrl && input === "c") return onQuit();
        if (key.escape) return void handleEscapeKey(tui, draftText, dispatchTui);

        if (tui.overlay !== "none") {
            const count = {
                sessions: flatSessions.length,
                models: allModels.length,
                subagents: flatSubagents.length,
                approvals: pendingApprovals.length,
                help: TUI_SLASH_COMMANDS.length,
            }[tui.overlay];
            if (key.upArrow || key.downArrow)
                return dispatchTui({
                    type: "move_overlay_index",
                    delta: key.upArrow ? -1 : 1,
                    count,
                });
            if (tui.overlay === "models" && input === "r" && activeThread) {
                const next =
                    REASONING_EFFORTS[
                        (REASONING_EFFORTS.indexOf(activeThread.reasoningEffort ?? "max") + 1) %
                            REASONING_EFFORTS.length
                    ]!;
                void client.threads
                    .setConfig({ threadId: activeThread.id, reasoningEffort: next })
                    .then(() =>
                        dispatchTui({ type: "set_notice", text: `Reasoning effort -> ${next}` }),
                    )
                    .catch((e) =>
                        dispatchTui({ type: "set_notice", text: String(e), level: "error" }),
                    );
                return;
            }
            if (tui.overlay === "subagents" && input === "m" && activeSession?.activeThreadId) {
                client.navigate({
                    view: "chat",
                    sessionId: activeSession.id,
                    threadId: activeSession.activeThreadId,
                });
                return dispatchTui({ type: "close_overlay" });
            }
            if (tui.overlay === "approvals") {
                const selected = pendingApprovals[tui.overlayIndex];
                if (selected?.kind === "approval") {
                    const decision = APPROVAL_KEYS[input.toLowerCase()];
                    if (decision)
                        return void resolvePendingInteraction(selected, { decision }, ctx);
                }
            }
            if (key.return) {
                if (tui.overlay === "sessions" && flatSessions[tui.overlayIndex])
                    void selectOverlaySession(flatSessions[tui.overlayIndex]!.item.session.id, ctx);
                else if (tui.overlay === "models" && allModels[tui.overlayIndex])
                    void selectOverlayModel(allModels[tui.overlayIndex]!, ctx);
                else if (tui.overlay === "subagents" && flatSubagents[tui.overlayIndex])
                    void selectOverlaySubagent(flatSubagents[tui.overlayIndex]!, ctx);
                else if (tui.overlay === "approvals" && pendingApprovals[tui.overlayIndex])
                    void selectOverlayInteraction(pendingApprovals[tui.overlayIndex]!, ctx);
                else dispatchTui({ type: "close_overlay" });
            }
            return;
        }

        const step = Math.max(3, Math.floor(viewportH / 2));
        if (key.pageUp || (key.ctrl && input === "u")) {
            if (offset + step >= maxOffset) loadOlderHistory();
            return dispatchTui({ type: "scroll_by", delta: step, maxOffset });
        }
        if (key.pageDown || (key.ctrl && input === "d"))
            return dispatchTui({ type: "scroll_by", delta: -step, maxOffset });
        if (key.ctrl && input === "o") {
            const last = collapsibles.at(-1);
            if (last) dispatchTui({ type: "toggle_expanded", id: last });
            return;
        }

        if (activeInteraction?.kind === "approval" && key.meta && !key.ctrl) {
            const decision = APPROVAL_KEYS[input.toLowerCase()];
            if (decision)
                return void resolvePendingInteraction(activeInteraction, { decision }, ctx);
        }

        if (activeInteraction?.kind === "question" && !draftText && !key.ctrl && !key.meta) {
            if (/^[1-9]$/u.test(input)) {
                const opt = currentQuestion?.options?.[Number.parseInt(input, 10) - 1];
                if (currentQuestion && opt) {
                    const val = opt.value ?? opt.label;
                    if (currentQuestion.multiSelect) {
                        const prev = activeQMulti[currentQuestion.id] ?? [];
                        const next = prev.includes(val)
                            ? prev.filter((v) => v !== val)
                            : [...prev, val];
                        setQState({
                            id: activeInteraction.id,
                            step: activeQStep,
                            answers: activeQAnswers,
                            multi: { ...activeQMulti, [currentQuestion.id]: next },
                        });
                    } else {
                        commitQuestionAnswer(val);
                    }
                    return;
                }
            }
        }

        if (slashOpen && slashMatches.length > 0) {
            if (key.upArrow || key.downArrow)
                return dispatchTui({
                    type: "move_slash_menu_index",
                    delta: key.upArrow ? -1 : 1,
                    count: slashMatches.length,
                });
            if (key.tab) {
                const picked = slashMatches[tui.slashMenuIndex] ?? slashMatches[0];
                if (picked) setDraft(`${picked.command} `, picked.command.length + 1);
                return;
            }
            if (key.return) {
                const picked = slashMatches[tui.slashMenuIndex] ?? slashMatches[0];
                if (picked) {
                    if (draftText.trim() !== picked.command && /^\/\S+\s+</u.test(picked.usage)) {
                        setDraft(`${picked.command} `, picked.command.length + 1);
                        return;
                    }
                    return void dispatchComposerSubmit(picked.command, ctx);
                }
            }
        }

        if (key.return) {
            if (activeInteraction?.kind === "question" && !draftText.trim().startsWith("/")) {
                const text = draftText.trim();
                if (text) {
                    commitQuestionAnswer(text, true);
                    return;
                }
                if (currentQuestion?.multiSelect) {
                    const picked = activeQMulti[currentQuestion.id] ?? [];
                    if (picked.length > 0) {
                        commitQuestionAnswer(picked.join(", "));
                        return;
                    }
                }
            }
            return void dispatchComposerSubmit(draftText, ctx);
        }

        const cur = Math.min(tui.composerCursor, draftText.length);
        if (key.leftArrow || key.rightArrow)
            return dispatchTui({
                type: "set_composer_cursor",
                cursor: Math.max(0, Math.min(draftText.length, cur + (key.leftArrow ? -1 : 1))),
            });
        if (key.ctrl && (input === "a" || input === "e"))
            return dispatchTui({
                type: "set_composer_cursor",
                cursor: input === "a" ? 0 : draftText.length,
            });
        if (key.backspace || key.delete) {
            if (cur > 0) setDraft(draftText.slice(0, cur - 1) + draftText.slice(cur), cur - 1);
            return;
        }
        if (input && !key.ctrl && !key.meta)
            setDraft(draftText.slice(0, cur) + input + draftText.slice(cur), cur + input.length);
    });

    const project = activeSession ? state.server.projects[activeSession.projectId] : undefined;
    const threadPath = activeThread ? selectThreadPath(state, activeThread.id) : undefined;
    const driver = activeThread ? state.server.drivers[activeThread.driverInstanceId] : undefined;
    const tps = selectTurnTps(
        [...(activeThread ? (state.server.turnsByThread[activeThread.id] ?? []) : [])]
            .reverse()
            .find((t) => selectTurnTps(t) !== undefined),
    );
    const conn = CONN_BADGE[state.server.connectionState];
    const curPos = Math.min(tui.composerCursor, draftText.length);
    const modeHint =
        activeThread?.status === "running"
            ? "Enter: Steer | /abort | Ctrl+O: Fold | PgUp/Dn: Scroll | Ctrl+C: Quit"
            : "Enter: Send | /help | /sessions | /model | /subagents | Ctrl+C: Quit";

    return (
        <Box flexDirection="column" height={size.rows} width={size.columns}>
            <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
                <Box justifyContent="space-between">
                    <Text>
                        <Text bold color="cyan">
                            {project?.name ?? "Harness"}
                        </Text>
                        <Text dimColor> · </Text>
                        <Text bold>{activeSession?.title ?? "(no session)"}</Text>
                        {threadPath ? <Text color="magenta"> {threadPath}</Text> : null}
                    </Text>
                    <Text color={conn.color}>{conn.text}</Text>
                </Box>
                <Box justifyContent="space-between">
                    <Text dimColor>
                        {driver?.name ?? activeThread?.driverKind ?? "--"} /{" "}
                        {activeThread?.model ?? "--"}
                        {activeThread?.reasoningEffort ? ` (${activeThread.reasoningEffort})` : ""}
                        {activeSession?.pendingSwitch
                            ? ` → pending: ${state.server.drivers[activeSession.pendingSwitch.targetDriverInstanceId]?.name ?? activeSession.pendingSwitch.targetDriverInstanceId}`
                            : ""}
                    </Text>
                    <Text dimColor>
                        {contextBar(selectThreadContext(state, activeThread?.id))}
                        {tps !== undefined ? ` · ${tps.toFixed(1)} tok/s` : ""}
                        {offset > 0 ? ` · ↑${offset}` : ""}
                    </Text>
                </Box>
            </Box>

            {tui.overlay !== "none" ? (
                <Box
                    flexDirection="column"
                    flexGrow={1}
                    borderStyle="round"
                    borderColor="cyan"
                    paddingX={1}
                >
                    <OverlayView
                        tui={tui}
                        sessions={flatSessions}
                        models={allModels}
                        subagents={flatSubagents}
                        approvals={pendingApprovals}
                        state={state}
                    />
                </Box>
            ) : (
                <Box flexDirection="column" flexGrow={1} paddingX={1}>
                    {visibleLines.map((line, i) => (
                        <Text key={startIdx + i}>{line}</Text>
                    ))}
                </Box>
            )}

            {tui.commandOutput ? (
                <Box flexDirection="column" borderStyle="round" borderColor="blue" paddingX={1}>
                    <Text color="blue" bold>
                        {tui.commandOutput.title} (Esc to close)
                    </Text>
                    {outputShown.map((l, i) => (
                        <Text key={i}>{l}</Text>
                    ))}
                    {outputHidden > 0 ? <Text dimColor>... (+{outputHidden} more)</Text> : null}
                </Box>
            ) : null}
            {waitingText ? (
                <Box paddingX={1}>
                    <Text color="yellow">{waitingText}</Text>
                </Box>
            ) : null}
            {activeInteraction ? (
                <InteractionBar
                    interaction={activeInteraction}
                    step={activeQStep}
                    selectedValues={currentQuestion ? (activeQMulti[currentQuestion.id] ?? []) : []}
                />
            ) : null}
            {slashOpen ? (
                <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
                    {slashMatches.length === 0 ? (
                        <Text dimColor>No matching commands (press Esc to close)</Text>
                    ) : (
                        slashWindow.slice.map((c, i) => (
                            <Text
                                key={`${c.kind}:${c.name}`}
                                inverse={slashWindow.start + i === tui.slashMenuIndex}
                            >
                                {c.usage.padEnd(36)} {c.description}
                            </Text>
                        ))
                    )}
                </Box>
            ) : null}
            {tui.notice ? (
                <Box paddingX={1}>
                    <Text color={tui.notice.level === "error" ? "red" : "green"}>
                        {tui.notice.text}
                    </Text>
                </Box>
            ) : null}

            <Box
                flexDirection="column"
                borderStyle="round"
                borderColor={activeThread?.status === "running" ? "yellow" : "cyan"}
                paddingX={1}
            >
                <Text>
                    <Text color="cyan" bold>
                        {activeThread?.status === "running" ? "⚡ " : "❯ "}
                    </Text>
                    <Text>{draftText.slice(0, curPos)}</Text>
                    <Text inverse>{draftText[curPos] ?? " "}</Text>
                    <Text>{draftText.slice(curPos + 1)}</Text>
                </Text>
                <Text dimColor>{modeHint}</Text>
            </Box>
        </Box>
    );
};
