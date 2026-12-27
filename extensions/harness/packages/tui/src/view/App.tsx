import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useStdout } from "ink";
import stringWidth from "string-width";
import type * as K from "@portable-devshell/harness-contracts";
import type { ConnectionState, HarnessClient } from "@portable-devshell/harness-client-runtime";

import * as AA from "../interaction/AppActions.js";
import * as C from "../interaction/ComposerState.js";
import type { TuiInputEvent } from "../interaction/InputParser.js";
import * as SC from "../interaction/SlashCommands.js";
import { useDebouncedList, useRawVtInput, useThrottledClientState } from "../state/Hooks.js";
import type { StepTone } from "../state/StepFormatting.js";
import * as VM from "../state/ViewModel.js";
import type { DiffStdoutStream, TerminalScreenSession } from "../terminal/TerminalScreen.js";
import { buildDetailLines, buildPaletteItems, fitTreeWindow } from "./DetailLines.js";
import {
    COL,
    renderBanner,
    renderOverlayView,
    renderPopupView,
    renderSidebarView,
    Txt,
    type OverlayKind,
} from "./Overlays.js";

export interface HarnessTuiAppProps {
    readonly client: HarnessClient;
    readonly initialThreadId?: string;
    readonly onQuit?: () => void;
    readonly screenSession?: TerminalScreenSession;
    readonly diffStdout?: DiffStdoutStream;
    readonly inlineMode?: boolean;
    readonly stdin?: NodeJS.ReadStream;
}

const CONN_COLOR: Partial<Record<ConnectionState, string>> = {
    connected: "green",
    auth_failed: "red",
    disconnected: "gray",
};
const TONE_COLOR: Partial<Record<StepTone, string>> = {
    accent: "cyan",
    muted: "gray",
    success: "green",
    warning: "yellow",
    error: "red",
};
const trunc = VM.truncateToWidth;
const planColor = (s: readonly { status: string }[]) =>
    s.every((x) => x.status === "done")
        ? "green"
        : s.some((x) => x.status === "blocked")
          ? "yellow"
          : "cyan";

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
    const [focus, setFocus] = useState<"composer" | "sidebar">("composer");
    const [sidebarOpen, setSidebarOpen] = useState(
        () => (diffStdout?.columns ?? stdout.columns ?? 100) >= 105,
    );
    const [sidebarKey, setSidebarKey] = useState<string | undefined>();
    const [tab, setTab] = useState<VM.DetailTab>("transcript");
    const [expandedTools, setExpandedTools] = useState(false);
    const [mouse, setMouse] = useState(() => screenSession?.mouseEnabled ?? false);
    const [composer, setComposer] = useState(() => C.createComposerState(""));
    const [scroll, setScroll] = useState(0);
    const [diffIdx, setDiffIdx] = useState(-1);
    const [approvalIdx, setApprovalIdx] = useState(0);
    const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
    const [notice, setNotice] = useState<string | undefined>();
    const [loadingMemory, setLoadingMemory] = useState(false);
    const [ovState, setOvState] = useState<{
        kind: OverlayKind;
        query: string;
        idx: number;
    } | null>(null);
    const [dismissed, setDismissed] = useState<string | null>(null);
    const [popIdx, setPopIdx] = useState(0);
    const editorRef = useRef(false);
    const miscRef = useRef({
        init: false,
        miss: false,
        escAt: 0,
        ctrlCAt: 0,
        fileCache: new Map<string, readonly string[]>(),
    });

    const overlay = ovState?.kind ?? null;
    const ovQuery = ovState?.query ?? "";
    const ovIdx = ovState?.idx ?? 0;
    const isFilterOv = overlay === "palette" || overlay === "model_picker";
    const openOv = (kind: OverlayKind | null, query = "") =>
        setOvState(kind ? { kind, query, idx: 0 } : null);
    const setOvQ = (fn: (q: string) => string) =>
        setOvState((p) => (p ? { ...p, query: fn(p.query), idx: 0 } : null));
    const run = <R,>(
        pend: string | undefined,
        p: Promise<R>,
        ok: string | ((r: R) => string | undefined),
        err: string,
    ) => {
        if (pend !== undefined) setNotice(pend);
        void p.then(
            (r) => setNotice(typeof ok === "function" ? ok(r) : ok),
            (e: unknown) => setNotice(`${err}: ${AA.errMsg(e)}`),
        );
    };
    const setComposerText = (text: string, cursor = C.splitComposerGraphemes(text).length) =>
        setComposer((p) => ({ ...p, text, cursor, historyIndex: -1, savedDraft: "" }));
    const selectFocus = (tid: string) => (
        client.selectThread(tid),
        setTab("transcript"),
        setFocus("composer")
    );

    useEffect(() => {
        const target = diffStdout ?? stdout;
        const onResize = () => setDims({ columns: target.columns ?? 100, rows: target.rows ?? 30 });
        onResize();
        target.on("resize", onResize);
        return () => void (target.off("resize", onResize), diffStdout?.clearHardwareCursor());
    }, [diffStdout, stdout]);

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
        void client
            .refreshMemories(
                act?.projectId ? { projectId: act.projectId, limit: 50 } : { limit: 50 },
            )
            .catch((e: unknown) => !dead && setNotice(`Memory load failed: ${AA.errMsg(e)}`))
            .finally(() => !dead && setLoadingMemory(false));
        return () => void (dead = true);
    }, [client, tab, state.connectionState, act?.projectId]);
    useEffect(() => (setScroll(0), setDiffIdx(-1)), [state.activeThreadId, tab]);

    const isSlash =
        overlay === null &&
        focus === "composer" &&
        composer.text.startsWith("/") &&
        !/[\s\n]/u.test(composer.text) &&
        dismissed !== composer.text;
    const slash = isSlash
        ? SC.filterSlashSuggestions(composer.text, detail?.availableCommands, state.skills)
        : [];
    const atCtx =
        overlay === null && focus === "composer" && !isSlash && dismissed !== composer.text
            ? SC.extractAtMentionContext(composer.text, composer.cursor)
            : null;
    const atFiles = useDebouncedList<string>(
        atCtx && act ? `${act.id}::${atCtx.query}` : null,
        () => client.listWorkspaceFiles(act!.id, atCtx!.query, 20).then((r) => r.files),
        miscRef.current.fileCache,
    );
    const searchQ =
        overlay === "palette" && state.connectionState === "connected" ? ovQuery.trim() : "";
    const hits = useDebouncedList<K.ThreadSearchHit>(searchQ.length >= 2 ? searchQ : null, () =>
        client.searchThreads({ query: searchQ, limit: 12 }),
    );
    const popKind: "slash" | "mention" | null = slash.length
        ? "slash"
        : atCtx && atFiles.length
          ? "mention"
          : null;
    useEffect(() => setPopIdx(0), [popKind, composer.text]);

    const quit = () => (onQuit?.(), exit());
    const toggleMouse = (explicit?: boolean) => {
        const next = explicit ?? !mouse;
        setMouse(next);
        screenSession?.setMouseEnabled(next);
        setNotice(`Mouse wheel scrolling ${next ? "enabled" : "disabled"} (Alt+M).`);
    };
    const copyLatest = () => setNotice(AA.copyLatestToClipboard(tab, detail, diffIdx));
    const newThread = (p?: K.ProjectRecord, title?: string) => {
        const d = VM.resolveNewThreadDefaults(state, p);
        if (!d.projectId) return setNotice("No project available to create a thread.");
        const mode = VM.formatExecutionModeLabel(d.executionMode, "compact");
        run(
            `Creating thread in ${state.projects[d.projectId]?.name ?? d.projectId} (${mode})…`,
            client.createThread({ ...d, projectId: d.projectId, ...(title ? { title } : {}) }),
            (res) => {
                const [tid, path] = [AA.recField(res, "threadId"), AA.recField(res, "path")];
                if (typeof tid !== "string") return "Thread created.";
                selectFocus(tid);
                return `Created ${typeof path === "string" ? path : tid} (${mode}, ${d.approvalProfile}).`;
            },
            "Create thread failed",
        );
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
        run(
            `Resolving approval (${dec})…`,
            client.resolveApproval(a.id, dec, undefined, opts),
            `Approval ${VM.APPROVAL_DECISION_PAST_TENSE[dec]}.`,
            "Approval failed",
        );
    };
    const openEditor = () => {
        editorRef.current = true;
        const res = AA.runExternalPromptEditor(composer.text, screenSession, diffStdout);
        editorRef.current = false;
        if (res.text !== undefined) setComposerText(res.text);
        setNotice(res.notice);
    };

    const qLow = ovQuery.trim().toLowerCase();
    const modelOpts =
        overlay === "model_picker"
            ? VM.getModelPickerOptions(state, act).filter(
                  (o) =>
                      !qLow ||
                      `${o.modelLabel} ${o.modelId ?? ""} ${o.driverName} ${o.driverKind}`
                          .toLowerCase()
                          .includes(qLow),
              )
            : [];
    const paletteItems =
        overlay === "palette"
            ? buildPaletteItems(
                  state,
                  ovQuery,
                  hits,
                  sidebarOpen,
                  expandedTools,
                  mouse,
                  allAppr.length,
              )
            : [];

    const dispatchSlash = (cmd: SC.TuiSlashCommand) => {
        if (AA.runThreadSlashMutation(cmd, client, detail, selectFocus, run, setNotice)) return;
        if (cmd.kind === "bots" || cmd.kind === "triggers" || cmd.kind === "help")
            return (openOv(cmd.kind), setNotice(cmd.summary));
        if (cmd.kind === "quit") return quit();
        if (cmd.kind === "unknown" || cmd.kind === "error") return setNotice(cmd.message);
        if (cmd.kind === "open_model_picker") return openOv("model_picker", cmd.query ?? "");
        if (cmd.kind === "switch_tab")
            return (setTab(cmd.tab), cmd.notice ? setNotice(cmd.notice) : undefined);
        if (cmd.kind === "copy_latest") return copyLatest();
        if (cmd.kind === "toggle_mouse") return toggleMouse(cmd.enabled);
        if (cmd.kind === "create_thread")
            return newThread(state.projects[cmd.projectId], cmd.title);
    };
    const submitText = (raw: string) => {
        const msg = raw.trim();
        if (!msg) return;
        setComposer((p) => C.composerPushHistory(p, raw));
        setDismissed(null);
        if (
            question &&
            (["/cancel", "/dismiss", "/answer"].includes(msg) ||
                msg.startsWith("/answer ") ||
                !msg.startsWith("/"))
        ) {
            const res = SC.resolvePendingQuestionComposerInput(question, msg);
            return res.kind === "error"
                ? setNotice(res.message)
                : run(
                      res.summary,
                      client.answerQuestion(question.id, res.payload),
                      res.payload.cancelled ? "Question dismissed." : "Answer submitted.",
                      "Answer failed",
                  );
        }
        const cmd = SC.parseTuiSlashCommand(msg, state);
        if (cmd) return dispatchSlash(cmd);
        if (!state.activeThreadId)
            return setNotice("No active thread. Type /new or press Ctrl+B to pick a project.");
        if (act && VM.isReadOnlyThread(act)) return setNotice(VM.formatReadOnlyThreadMessage(act));
        const mode = VM.resolveSendMode(state, act);
        setTab("transcript");
        setScroll(0);
        run(
            `Sending (${mode})…`,
            client.sendMessage({ threadId: state.activeThreadId, message: msg, mode }),
            () => undefined,
            "Send failed",
        );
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
    const detailWin = VM.computeDetailScrollWindow(
        buildDetailLines(tab, state, act, contentW, {
            initId: initialThreadId,
            expandedTools,
            approvals: allAppr,
            approvalIdx,
            memories,
            loadingMemory,
            diffIdx,
        }),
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
    const scrollBy = (dir: "up" | "down", step: number) =>
        setScroll((p) =>
            (anchor === "bottom") === (dir === "up")
                ? Math.min(detailWin.maxOffset, p + step)
                : Math.max(0, p - step),
        );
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
        setSidebarKey(
            selRows[
                d > 0
                    ? cur === -1
                        ? 0
                        : Math.min(selRows.length - 1, cur + 1)
                    : Math.max(0, cur - 1)
            ].key,
        );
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

    const handlerRef = useRef<(ev: TuiInputEvent) => void>(() => {});
    handlerRef.current = (ev: TuiInputEvent) => {
        if (editorRef.current) return;
        if (ev.kind === "mouse")
            return void (
                (ev.action === "wheel_up" || ev.action === "wheel_down") &&
                scrollBy(ev.action === "wheel_up" ? "up" : "down", 3)
            );
        if (ev.kind === "paste") {
            if (isFilterOv) setOvQ((p) => p + ev.text.replace(/\r?\n/gu, " "));
            else if (overlay === null)
                (setFocus("composer"), setComposer((p) => C.composerInsertText(p, ev.text)));
            return;
        }
        if (ev.kind === "text") {
            const t = ev.text;
            if (isFilterOv) return setOvQ((p) => p + t);
            if (overlay !== null) return t === "?" || t === "q" ? openOv(null) : undefined;
            if (focus === "sidebar") {
                if (AA.SB_DELTA[t]) moveSb(AA.SB_DELTA[t]);
                else if (AA.SB_FOLD[t]) foldSb(AA.SB_FOLD[t]);
                else if (t === "n")
                    newThread(
                        state.projects[selRows.find((x) => x.key === sidebarKey)?.projectId ?? ""],
                    );
                else if (t === "?") openOv("help");
                return;
            }
            if (!composer.text.length) {
                if (t === "?") return openOv("help");
                if (tab === "diff" && (t === "]" || t === "[")) return stepDiff(t === "]" ? 1 : -1);
            }
            return setComposer((p) => C.composerInsertText(p, t));
        }

        const { name, ctrl, alt, shift } = ev;
        const [pCtrl, pAlt] = [ctrl && !alt, alt && !ctrl];
        if (pCtrl && name === "c") {
            if (overlay !== null) return openOv(null);
            const now = Date.now();
            if (composer.text.length && now - miscRef.current.ctrlCAt > 1500) {
                miscRef.current.ctrlCAt = now;
                setComposerText("", 0);
                return setNotice("Draft cleared. Press Ctrl+C again to quit.");
            }
            return quit();
        }
        if (pCtrl && name === "k") return openOv(overlay === "palette" ? null : "palette");
        if (pCtrl && name === "o") {
            const next = !expandedTools;
            setExpandedTools(next);
            return setNotice(
                `${next ? "Expanded" : "Collapsed"} tool calls & thinking (Ctrl+O to ${next ? "collapse" : "expand"}).`,
            );
        }
        if (pAlt && name === "m") return toggleMouse();
        if (pAlt && name === "y") return copyLatest();
        if (pAlt && ["1", "2", "3", "4"].includes(name))
            return (openOv(null), setTab(VM.DETAIL_TABS[Number(name) - 1]));
        if (name === "pageup" || name === "pagedown")
            return scrollBy(
                name === "pageup" ? "up" : "down",
                Math.max(1, Math.floor(contentH / 2)),
            );

        if (overlay !== null) {
            if (name === "escape" || (!isFilterOv && (name === "enter" || name === "space")))
                return openOv(null);
            if (!isFilterOv) return;
            const len = overlay === "palette" ? paletteItems.length : modelOpts.length;
            const d =
                name === "up" || (ctrl && name === "p")
                    ? -1
                    : name === "down" || (ctrl && name === "n")
                      ? 1
                      : 0;
            if (d && len) setOvState((p) => (p ? { ...p, idx: AA.wrapIdx(p.idx, d, len) } : null));
            else if (name === "backspace") setOvQ(VM.deleteLastGrapheme);
            else if (name === "enter" && len) {
                const idx = Math.max(0, Math.min(len - 1, ovIdx));
                openOv(null);
                if (overlay === "palette") {
                    const ch = paletteItems[idx];
                    if (ch.actId === "sidebar") setSidebarOpen((p) => !p);
                    else if (ch.actId === "tools") setExpandedTools((p) => !p);
                    else if (ch.actId) {
                        const cmd = SC.parseTuiSlashCommand(`/${ch.actId}`, state);
                        if (cmd) dispatchSlash(cmd);
                    } else if (ch.threadId) selectFocus(ch.threadId);
                } else {
                    const ch = modelOpts[idx];
                    if (!act) return setNotice("Select a thread before switching driver/model.");
                    if (VM.isReadOnlyThread(act))
                        return setNotice(VM.formatReadOnlyThreadMessage(act));
                    run(
                        `Switching to ${ch.driverName} / ${ch.modelLabel}…`,
                        client.switchDriver(act.id, ch.driverInstanceId, ch.modelId),
                        `Active model: ${ch.modelLabel} (${ch.driverName}).`,
                        "Model switch failed",
                    );
                }
            }
            return;
        }

        if (pCtrl && name === "b") {
            const open = !sidebarOpen || focus === "composer";
            return (setSidebarOpen(open), setFocus(open ? "sidebar" : "composer"));
        }
        if (pCtrl && topAppr && AA.APPR_KEYS[name]) return resolveAppr(topAppr, AA.APPR_KEYS[name]);
        if (tab === "diff") {
            if (pAlt && name === "s" && act)
                return run(
                    "Staging all changes…",
                    client
                        .stageThreadChanges(act.id)
                        .then(
                            async (r) => (
                                await client.refreshDiff(act.id),
                                r.summary || "Changes staged."
                            ),
                        ),
                    (m) => m,
                    "Stage failed",
                );
            if (pCtrl && (name === "n" || name === "p")) return stepDiff(name === "n" ? 1 : -1);
        }
        if (tab === "approvals" && allAppr.length && pCtrl && (name === "n" || name === "p"))
            return setApprovalIdx((p) => AA.wrapIdx(p, name === "n" ? 1 : -1, allAppr.length));

        if (focus === "sidebar") {
            if (name === "escape" || name === "tab") return setFocus("composer");
            if (AA.SB_DELTA[name]) return moveSb(AA.SB_DELTA[name]);
            if (AA.SB_FOLD[name]) return foldSb(AA.SB_FOLD[name]);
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
            if (question && !composer.text.length)
                return run(
                    "Dismissing question…",
                    client.answerQuestion(question.id, { cancelled: true }),
                    "Question dismissed.",
                    "Dismiss failed",
                );
            if (act && VM.isAbortableRunState(act.runState)) {
                const now = Date.now();
                if (now - miscRef.current.escAt <= 1200) {
                    miscRef.current.escAt = 0;
                    run(
                        "Aborting active run…",
                        client.abortThread(act.id),
                        "Abort requested.",
                        "Abort failed",
                    );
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
                return setPopIdx((p) => AA.wrapIdx(p, name === "down" ? 1 : -1, cnt));
            if (name === "tab" || (name === "enter" && !shift && !alt)) {
                const idx = Math.max(0, Math.min(cnt - 1, popIdx));
                if (popKind === "slash") {
                    const ch = slash[idx];
                    if (!ch) return;
                    if (
                        name === "enter" &&
                        (composer.text.trim().toLowerCase() === ch.name.toLowerCase() ||
                            !ch.argumentHint)
                    )
                        return submitText(ch.name);
                    setComposerText(ch.argumentHint ? `${ch.name} ` : ch.name);
                } else if (atCtx && atFiles[idx]) {
                    const [g, ins] = [
                        C.splitComposerGraphemes(composer.text),
                        C.splitComposerGraphemes(`@${atFiles[idx]} `),
                    ];
                    setComposerText(
                        [
                            ...g.slice(0, atCtx.startGrapheme),
                            ...ins,
                            ...g.slice(atCtx.endGrapheme),
                        ].join(""),
                        atCtx.startGrapheme + ins.length,
                    );
                }
                return;
            }
        }
        if (name === "tab" && !composer.text.length)
            return setTab((p) => VM.cycleDetailTab(p, shift));
        if ((name === "enter" && (shift || alt)) || (pCtrl && name === "j"))
            return setComposer(C.composerInsertNewline);
        if (name === "enter" && !shift && !alt && !ctrl) {
            if (!composer.text.length && tab === "approvals" && topAppr)
                return (
                    client.selectThread(topAppr.threadId),
                    setTab("transcript"),
                    setNotice(`Jumped to ${topAppr.threadPath}.`)
                );
            return submitText(composer.text);
        }
        if (name === "up" || name === "down") {
            if (!composer.text.length && tab === "approvals" && allAppr.length)
                return setApprovalIdx((p) =>
                    AA.wrapIdx(p, name === "down" ? 1 : -1, allAppr.length),
                );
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
        if (AA.EDITORS[ek]) setComposer(AA.EDITORS[ek]);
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
    const pills = VM.DETAIL_TABS.map((t) => ({
        t,
        label:
            t === "transcript"
                ? "Chat"
                : t === "approvals"
                  ? allAppr.length
                      ? `Appr(${allAppr.length})`
                      : compactTop
                        ? "Appr"
                        : "Approvals"
                  : t === "memory"
                    ? compactTop
                        ? "Board"
                        : "Board/Mem"
                    : "Diff",
    }));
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
    const subHdr = showSub
        ? AA.buildSubHeader(
              tab,
              detail,
              diffIdx,
              cols,
              allAppr.length,
              plan,
              scroll,
              detailWin,
              planColor,
          )
        : null;
    const apprLines = showAppr ? AA.buildApprovalBannerLines(actApprs[0], contentW) : [];
    const qLines = showQ ? AA.buildQuestionBannerLines(question) : [];
    const placeholder = question
        ? question.options?.length
            ? "Enter option number or custom reply (/cancel or Esc to dismiss)…"
            : "Type answer and press Enter (/cancel or Esc to dismiss)…"
        : "Message agent, / for commands, @ for files, Ctrl+K palette…";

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
                {sidebarOpen &&
                    renderSidebarView(
                        focus === "sidebar",
                        sidebarW,
                        sidebarInW,
                        sidebarKey,
                        mainH,
                        treeRows,
                        selThreads.length,
                        treeWin.rows,
                        treeUp,
                        treeDn,
                    )}
                {overlay !== null ? (
                    <Box {...COL} flexGrow={1} width={paneW} height={mainH}>
                        {renderOverlayView(
                            overlay,
                            ovQuery,
                            ovIdx,
                            state,
                            act,
                            modelOpts,
                            paletteItems,
                            mainH,
                            contentW,
                        )}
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
                )}
            </Box>
            {renderPopupView(
                popKind,
                popCnt,
                popRows,
                popIdx,
                cols,
                slash,
                atFiles,
                atCtx?.query ?? "",
            )}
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
