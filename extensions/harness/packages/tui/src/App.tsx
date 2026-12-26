import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useStdout } from "ink";
import stringWidth from "string-width";
import type {
    ApprovalDecision,
    ApprovalRecord,
    BoardPostRecord,
    DiffCommentRecord,
    DiffFileRecord,
    InstanceStatusEntry,
    MemoryRecord,
    ProjectRecord,
    ThreadRecord,
    ThreadSearchHit,
} from "@portable-devshell/harness-contracts";
import type {
    ConnectionState,
    HarnessClient,
    HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import {
    composerBackspace,
    composerDeleteForward,
    composerDeleteWordBackward,
    composerHistoryNext,
    composerHistoryPrev,
    composerInsertNewline,
    composerInsertText,
    composerKillLineBefore,
    composerMoveDown,
    composerMoveLeft,
    composerMoveLineEnd,
    composerMoveLineStart,
    composerMoveRight,
    composerMoveUp,
    composerPushHistory,
    createComposerState,
    layoutComposerLines,
    splitComposerGraphemes,
    type ComposerBufferState,
} from "./ComposerState.js";
import { VtInputParser, type TuiInputEvent } from "./InputParser.js";
import { renderMarkdownLines, renderUnifiedDiffLines } from "./MarkdownRenderer.js";
import {
    copyToClipboardOsc52,
    type DiffStdoutStream,
    type TerminalScreenSession,
} from "./TerminalScreen.js";
import {
    APPROVAL_DECISION_PAST_TENSE,
    DETAIL_TABS,
    buildTreeRows,
    computeDetailScrollWindow,
    computeTreeWindow,
    cycleDetailTab,
    extractAtMentionContext,
    filterSlashSuggestions,
    formatApprovalInputPreview,
    formatBotsPanelLines,
    formatCollapsedStepSummary,
    formatCompactTokenCount,
    formatExecutionModeLabel,
    formatExpandedStepLines,
    formatFriendlyModelLabel,
    formatPlanProgressBadge,
    formatPlanProgressLine,
    formatStepLine,
    formatTelemetryFooter,
    formatToolLiveTailLines,
    formatTriggersPanelLines,
    getAllPendingApprovals,
    getChannelBindingsForThread,
    getEffectivePlanSteps,
    getModelPickerOptions,
    getPendingApprovalsForThread,
    getPendingQuestionsForThread,
    getSelectableThreadRows,
    getSelectableTreeRows,
    getTriggersForThread,
    getVisibleMemories,
    isAbortableRunState,
    isBotSessionThread,
    isReadOnlyThread,
    parseTuiSlashCommand,
    resolveEffectiveApprovalProfile,
    resolveEffectiveExecutionMode,
    resolveNewThreadDefaults,
    resolvePendingQuestionComposerInput,
    resolveSendMode,
    truncateToWidth,
    wrapLinesToWidth,
    type DetailTab,
    type ModelPickerOption,
    type StepTone,
    type TreeRow,
    type TuiSlashSuggestion,
} from "./ViewModel.js";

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

type ActiveOverlay =
    | null
    | { readonly kind: "palette" }
    | { readonly kind: "model_picker" }
    | { readonly kind: "triggers" }
    | { readonly kind: "bots" }
    | { readonly kind: "help" };

interface DisplayLine {
    readonly key: string;
    readonly text: string;
    readonly tone: StepTone;
    readonly bold?: boolean;
    readonly preformatted?: boolean;
}

interface PaletteItem {
    readonly key: string;
    readonly label: string;
    readonly detail: string;
    readonly category: "action" | "thread";
    readonly action?: () => void;
    readonly threadId?: string;
}

const STREAM_THROTTLE_MS = 33;
const BARE_ESCAPE_TIMEOUT_MS = 25;
const DOUBLE_ESC_ABORT_MS = 1200;
const DOUBLE_CTRL_C_QUIT_MS = 1500;
const SIDEBAR_AUTO_OPEN_COLUMNS = 105;

function isStructuralClientChange(prev: HarnessClientState, next: HarnessClientState): boolean {
    if (
        prev.activeThreadId !== next.activeThreadId ||
        prev.connectionState !== next.connectionState ||
        prev.connectionError !== next.connectionError ||
        prev.shellHydrated !== next.shellHydrated ||
        prev.drivers.length !== next.drivers.length ||
        prev.instances.length !== next.instances.length ||
        prev.bots.length !== next.bots.length ||
        prev.triggers.length !== next.triggers.length ||
        prev.channelBindings.length !== next.channelBindings.length
    ) {
        return true;
    }
    if (
        Object.keys(prev.pendingApprovals).length !== Object.keys(next.pendingApprovals).length ||
        prev.pendingQuestions.length !== next.pendingQuestions.length ||
        Object.keys(prev.projects).length !== Object.keys(next.projects).length ||
        Object.keys(prev.threads).length !== Object.keys(next.threads).length
    ) {
        return true;
    }
    const activeId = next.activeThreadId;
    if (activeId !== undefined) {
        const prevThread = prev.threads[activeId];
        const nextThread = next.threads[activeId];
        const prevDetail = prev.threadDetails[activeId];
        const nextDetail = next.threadDetails[activeId];
        if (
            prevThread?.runState !== nextThread?.runState ||
            prevThread?.model !== nextThread?.model ||
            prevThread?.executionMode !== nextThread?.executionMode ||
            prevThread?.approvalProfile !== nextThread?.approvalProfile ||
            prevThread?.pendingApprovalCount !== nextThread?.pendingApprovalCount ||
            prevThread?.isBot !== nextThread?.isBot ||
            prevThread?.planSteps !== nextThread?.planSteps ||
            prevDetail?.planSteps !== nextDetail?.planSteps ||
            prevDetail?.triggers !== nextDetail?.triggers ||
            prevDetail?.channelBindings !== nextDetail?.channelBindings
        ) {
            return true;
        }
    }
    return false;
}

function useThrottledClientState(client: HarnessClient): HarnessClientState {
    const [snapshot, setSnapshot] = useState<HarnessClientState>(() => client.getSnapshot());
    const lastDisplayedRef = useRef<HarnessClientState>(snapshot);
    const lastEmitMsRef = useRef<number>(Date.now());
    const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        const flush = (): void => {
            if (pendingTimerRef.current !== null) {
                clearTimeout(pendingTimerRef.current);
                pendingTimerRef.current = null;
            }
            const latest = client.getSnapshot();
            lastDisplayedRef.current = latest;
            lastEmitMsRef.current = Date.now();
            setSnapshot(latest);
        };

        const unsubscribe = client.subscribe(() => {
            const latest = client.getSnapshot();
            const now = Date.now();
            const elapsed = now - lastEmitMsRef.current;

            if (
                elapsed >= STREAM_THROTTLE_MS ||
                isStructuralClientChange(lastDisplayedRef.current, latest)
            ) {
                flush();
                return;
            }

            if (pendingTimerRef.current === null) {
                pendingTimerRef.current = setTimeout(
                    flush,
                    Math.max(1, STREAM_THROTTLE_MS - elapsed),
                );
            }
        });

        // Catch any state emitted between initial render and effect subscription.
        const current = client.getSnapshot();
        if (current !== lastDisplayedRef.current) {
            flush();
        }

        return () => {
            unsubscribe();
            if (pendingTimerRef.current !== null) {
                clearTimeout(pendingTimerRef.current);
                pendingTimerRef.current = null;
            }
        };
    }, [client]);

    return snapshot;
}

function connectionGlyphColor(connectionState: ConnectionState): string {
    switch (connectionState) {
        case "connected":
            return "green";
        case "connecting":
        case "reconnecting":
            return "yellow";
        case "auth_failed":
            return "red";
        case "disconnected":
            return "gray";
    }
}

function toneColor(tone: StepTone): string | undefined {
    switch (tone) {
        case "accent":
            return "cyan";
        case "muted":
            return "gray";
        case "success":
            return "green";
        case "warning":
            return "yellow";
        case "error":
            return "red";
        case "default":
            return undefined;
    }
}

function formatReadOnlyNotice(thread: Pick<ThreadRecord, "lifecycle">): string {
    return thread.lifecycle === "archived"
        ? "Thread is archived (read-only)."
        : "Thread is terminated (read-only).";
}

function tabDisplayLabel(tab: DetailTab, pendingCount: number, compact: boolean): string {
    switch (tab) {
        case "transcript":
            return "Chat";
        case "approvals":
            return pendingCount > 0 ? `Appr(${pendingCount})` : compact ? "Appr" : "Approvals";
        case "memory":
            return compact ? "Board" : "Board/Mem";
        case "diff":
            return "Diff";
    }
}

function pushWrappedLines(
    target: DisplayLine[],
    keyPrefix: string,
    lines: readonly string[],
    width: number,
    tone: StepTone,
    bold?: boolean,
): void {
    const wrapped = wrapLinesToWidth(lines, width);
    for (let i = 0; i < wrapped.length; i += 1) {
        target.push({
            key: `${keyPrefix}:${i}`,
            text: wrapped[i],
            tone,
            bold,
        });
    }
}

function buildTranscriptLines(
    state: HarnessClientState,
    activeThread: ThreadRecord | undefined,
    width: number,
    initialThreadId: string | undefined,
    expandedSteps: boolean,
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (activeThread === undefined) {
        if (initialThreadId !== undefined && state.shellHydrated) {
            pushWrappedLines(
                result,
                "missing-initial",
                [
                    `Thread "${initialThreadId}" not found. Press Ctrl+B or Ctrl+K to choose a thread.`,
                ],
                width,
                "warning",
            );
            return result;
        }
        pushWrappedLines(
            result,
            "no-thread",
            [
                "No thread selected. Press Ctrl+B to open Projects & Threads, Ctrl+K for Command Palette, or type /new.",
            ],
            width,
            "muted",
        );
        return result;
    }

    const detail = state.threadDetails[activeThread.id];
    if (detail === undefined) {
        pushWrappedLines(
            result,
            "loading",
            [`Loading thread ${activeThread.path}…`],
            width,
            "muted",
        );
        return result;
    }

    if (
        detail.items.length === 0 &&
        detail.queuedTurns.length === 0 &&
        !detail.turns.some((turn) => turn.state === "failed" && Boolean(turn.error))
    ) {
        pushWrappedLines(
            result,
            "empty",
            [`Ready on ${activeThread.path}. Type a prompt below or / for commands.`],
            width,
            "muted",
        );
        return result;
    }

    const mdWidth = Math.max(8, width - 2);
    const failedTurnsById = new Map<string, string>();
    for (const turn of detail.turns) {
        if (turn.state === "failed" && turn.error && turn.error.trim().length > 0) {
            failedTurnsById.set(turn.id, turn.error.trim());
        }
    }
    const renderedFailedTurnIds = new Set<string>();
    const lastItemIndexByTurn = new Map<string, number>();
    for (let i = 0; i < detail.items.length; i += 1) {
        const turnId = detail.items[i].turnId;
        if (turnId !== undefined) {
            lastItemIndexByTurn.set(turnId, i);
        }
    }

    for (let itemIdx = 0; itemIdx < detail.items.length; itemIdx += 1) {
        const item = detail.items[itemIdx];
        if (item.kind === "user_message") {
            const attachSuffix =
                item.attachments !== undefined && item.attachments.length > 0
                    ? ` (${item.attachments.length} file${item.attachments.length === 1 ? "" : "s"})`
                    : "";
            const rawLines = item.text.split(/\r?\n/u);
            const firstWrapped = wrapLinesToWidth([`❯ ${rawLines[0] ?? ""}${attachSuffix}`], width);
            for (let i = 0; i < firstWrapped.length; i += 1) {
                result.push({
                    key: `${item.id}:u0:${i}`,
                    text: firstWrapped[i],
                    tone: "accent",
                    bold: i === 0,
                });
            }
            if (rawLines.length > 1) {
                const restWrapped = wrapLinesToWidth(rawLines.slice(1), Math.max(4, width - 2));
                for (let i = 0; i < restWrapped.length; i += 1) {
                    result.push({
                        key: `${item.id}:u1:${i}`,
                        text: `  ${restWrapped[i]}`,
                        tone: "accent",
                    });
                }
            }
        } else if (item.kind === "assistant_message") {
            const hdr = item.streaming ? "◆ assistant…" : "◆ assistant";
            result.push({
                key: `${item.id}:ahdr`,
                text: hdr,
                tone: "muted",
                bold: true,
            });
            const renderedMd = renderMarkdownLines(item.text, mdWidth, {
                cacheKey: item,
            });
            for (let i = 0; i < renderedMd.length; i += 1) {
                result.push({
                    key: `${item.id}:md:${i}`,
                    text: renderedMd[i].length > 0 ? `  ${renderedMd[i]}` : "",
                    tone: "default",
                    preformatted: true,
                });
            }
        } else if (item.kind === "thinking" || item.kind === "tool_call") {
            const tone: StepTone =
                item.kind === "thinking"
                    ? "muted"
                    : item.status === "failed"
                      ? "error"
                      : item.status === "completed"
                        ? "success"
                        : "warning";
            if (!expandedSteps) {
                const summary = formatCollapsedStepSummary(item);
                pushWrappedLines(result, `${item.id}:col`, [summary], width, tone);
                if (item.kind === "tool_call") {
                    const liveTail = formatToolLiveTailLines(item, width);
                    for (let i = 0; i < liveTail.length; i += 1) {
                        result.push({
                            key: `${item.id}:tail:${i}`,
                            text: liveTail[i],
                            tone: "muted",
                        });
                    }
                }
            } else {
                const expanded = formatExpandedStepLines(item, width);
                for (let i = 0; i < expanded.length; i += 1) {
                    result.push({
                        key: `${item.id}:exp:${i}`,
                        text: expanded[i],
                        tone:
                            i === 0
                                ? tone
                                : item.kind === "tool_call" && item.error
                                  ? "error"
                                  : "muted",
                    });
                }
            }
        } else {
            const formatted = formatStepLine(item);
            pushWrappedLines(result, item.id, [formatted.line], width, formatted.tone);
        }

        const itemTurnId = item.turnId;
        if (
            itemTurnId !== undefined &&
            lastItemIndexByTurn.get(itemTurnId) === itemIdx &&
            failedTurnsById.has(itemTurnId)
        ) {
            const turnError = failedTurnsById.get(itemTurnId)!;
            renderedFailedTurnIds.add(itemTurnId);
            pushWrappedLines(
                result,
                `turn-err:${itemTurnId}`,
                [`✗ [turn:failed] ${turnError}`],
                width,
                "error",
                true,
            );
        }
    }

    for (const [turnId, turnError] of failedTurnsById) {
        if (!renderedFailedTurnIds.has(turnId)) {
            pushWrappedLines(
                result,
                `turn-err:${turnId}`,
                [`✗ [turn:failed] ${turnError}`],
                width,
                "error",
                true,
            );
        }
    }

    for (const queued of detail.queuedTurns) {
        const preview = queued.inputText.replace(/\s+/gu, " ").trim();
        pushWrappedLines(
            result,
            `queued:${queued.id}`,
            [`◔ [queued:${queued.mode}] ${preview}`],
            width,
            "warning",
        );
    }

    return result;
}

function buildDiffLines(
    files: readonly DiffFileRecord[],
    comments: readonly DiffCommentRecord[],
    selectedFileIndex: number,
    activeThread: ThreadRecord | undefined,
    width: number,
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (activeThread === undefined) {
        pushWrappedLines(
            result,
            "diff-no-thread",
            ["Select a thread to inspect working tree diffs."],
            width,
            "muted",
        );
        return result;
    }
    if (files.length === 0) {
        pushWrappedLines(
            result,
            "diff-empty",
            [`No uncommitted diff recorded for ${activeThread.path}.`],
            width,
            "muted",
        );
        return result;
    }

    const visibleFiles =
        selectedFileIndex >= 0 && selectedFileIndex < files.length
            ? [files[selectedFileIndex]]
            : files;

    const commentsByPath = new Map<string, DiffCommentRecord[]>();
    for (const comment of comments) {
        let list = commentsByPath.get(comment.filePath);
        if (list === undefined) {
            list = [];
            commentsByPath.set(comment.filePath, list);
        }
        list.push(comment);
    }

    for (const file of visibleFiles) {
        const fileTone: StepTone =
            file.status === "deleted" ? "error" : file.status === "added" ? "success" : "warning";
        const stagedBadge = file.staged ? " [staged]" : "";
        pushWrappedLines(
            result,
            `file:${file.path}`,
            [
                `[${file.status[0]?.toUpperCase() ?? "M"}] ${file.path} (+${file.additions} -${file.deletions})${stagedBadge}`,
            ],
            width,
            fileTone,
            true,
        );

        const fileComments = commentsByPath.get(file.path) ?? [];
        for (const comment of fileComments) {
            const stateTag = comment.resolved ? "resolved" : "comment";
            pushWrappedLines(
                result,
                `cmt:${comment.id}`,
                [`  💬 L${comment.line} (${stateTag}): ${comment.body}`],
                width,
                comment.resolved ? "muted" : "accent",
            );
        }

        if (file.patch.trim().length > 0) {
            const rendered = renderUnifiedDiffLines(file.patch, width);
            for (let i = 0; i < rendered.length; i += 1) {
                result.push({
                    key: `patch:${file.path}:${i}`,
                    text: rendered[i],
                    tone: "default",
                    preformatted: true,
                });
            }
        }
    }

    return result;
}

function buildApprovalsLines(
    allApprovals: readonly ApprovalRecord[],
    selectedIndex: number,
    projects: Readonly<Record<string, ProjectRecord>>,
    threads: Readonly<Record<string, ThreadRecord>>,
    width: number,
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (allApprovals.length === 0) {
        pushWrappedLines(
            result,
            "no-approvals",
            ["No pending approvals across any project or thread."],
            width,
            "success",
        );
        return result;
    }

    const safeIdx = Math.max(0, Math.min(allApprovals.length - 1, selectedIndex));
    for (let idx = 0; idx < allApprovals.length; idx += 1) {
        const approval = allApprovals[idx];
        const isSelected = idx === safeIdx;
        const thread = threads[approval.threadId];
        const project = thread !== undefined ? projects[thread.projectId] : undefined;
        const scopeLabel =
            project !== undefined
                ? `${project.name} › ${approval.threadPath}`
                : approval.threadPath;
        const marker = isSelected ? "❯" : " ";
        pushWrappedLines(
            result,
            `apr-hdr:${approval.id}`,
            [`${marker} [${approval.source}] ${approval.toolName} · ${scopeLabel}`],
            width,
            isSelected ? "warning" : "default",
            isSelected,
        );
        pushWrappedLines(
            result,
            `apr-sum:${approval.id}`,
            [`  ${approval.summary}`],
            width,
            isSelected ? "default" : "muted",
        );

        if (isSelected) {
            if (approval.input !== undefined) {
                try {
                    const pretty = JSON.stringify(approval.input, null, 2);
                    if (pretty && pretty !== "{}") {
                        const inputLines = pretty.split(/\r?\n/u).slice(0, 12);
                        for (let i = 0; i < inputLines.length; i += 1) {
                            pushWrappedLines(
                                result,
                                `apr-in:${approval.id}:${i}`,
                                [`    ${inputLines[i]}`],
                                width,
                                "muted",
                            );
                        }
                    }
                } catch {
                    // ignore unserializable input
                }
            }
            if (approval.suggestedRule !== undefined) {
                pushWrappedLines(
                    result,
                    `apr-rule:${approval.id}`,
                    [`  Suggested rule (^R): ${approval.suggestedRule.label}`],
                    width,
                    "accent",
                );
            }
        }
    }

    return result;
}

function buildBoardAndMemoryLines(
    memories: readonly MemoryRecord[],
    boardPostsBySid: Readonly<Record<string, readonly BoardPostRecord[]>>,
    instances: readonly InstanceStatusEntry[],
    activeThread: ThreadRecord | undefined,
    loadingMemories: boolean,
    width: number,
): DisplayLine[] {
    const result: DisplayLine[] = [];

    // 1. Remote DevShell Environments
    pushWrappedLines(
        result,
        "sec-hosts",
        [`DEVSHELL ENVIRONMENTS (${instances.length})`],
        width,
        "accent",
        true,
    );
    if (instances.length === 0) {
        pushWrappedLines(
            result,
            "hosts-empty",
            ["  No DevShell instances reported (local default)."],
            width,
            "muted",
        );
    } else {
        for (const inst of instances) {
            const glyph = inst.ready ? "●" : "○";
            const meta = [
                inst.ready ? "ready" : "offline",
                ...(inst.kind ? [inst.kind] : []),
                ...(inst.homeDirectory ? [inst.homeDirectory] : []),
            ].join(" · ");
            pushWrappedLines(
                result,
                `host:${inst.name}`,
                [`  ${glyph} ${inst.name} — ${meta}`],
                width,
                inst.ready ? "success" : "muted",
            );
        }
    }

    result.push({ key: "sp-1", text: "", tone: "default" });

    // 2. Swarm Board
    const activeSid = activeThread?.sid;
    const allPosts: BoardPostRecord[] =
        activeSid !== undefined && boardPostsBySid[activeSid] !== undefined
            ? [...boardPostsBySid[activeSid]]
            : Object.values(boardPostsBySid).flat();
    allPosts.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

    pushWrappedLines(
        result,
        "sec-board",
        [`SWARM BOARD (${allPosts.length}${activeSid ? ` · /${activeSid}` : ""})`],
        width,
        "accent",
        true,
    );
    if (allPosts.length === 0) {
        pushWrappedLines(result, "board-empty", ["  No swarm board posts yet."], width, "muted");
    } else {
        for (const post of allPosts.slice(0, 20)) {
            pushWrappedLines(
                result,
                `post-h:${post.id}`,
                [`  ▪ ${post.title} (${post.authorPath})`],
                width,
                "warning",
                true,
            );
            const rendered = renderMarkdownLines(post.content, Math.max(8, width - 4), {
                cacheKey: post,
            });
            for (let i = 0; i < rendered.length; i += 1) {
                result.push({
                    key: `post-b:${post.id}:${i}`,
                    text: `    ${rendered[i]}`,
                    tone: "default",
                    preformatted: true,
                });
            }
        }
    }

    result.push({ key: "sp-2", text: "", tone: "default" });

    // 3. Memories
    pushWrappedLines(result, "sec-mem", [`MEMORIES (${memories.length})`], width, "accent", true);
    if (loadingMemories && memories.length === 0) {
        pushWrappedLines(result, "loading-mem", ["  Loading shared memories…"], width, "muted");
    } else if (memories.length === 0) {
        pushWrappedLines(
            result,
            "no-mem",
            ["  No memories recorded for this scope."],
            width,
            "muted",
        );
    } else {
        for (const memory of memories) {
            const summary = `  [${memory.scope}] ${memory.key}: ${memory.title} — ${memory.content.replace(/\s+/gu, " ").trim()}`;
            pushWrappedLines(result, `mem:${memory.id}`, [summary], width, "default");
        }
    }

    return result;
}

function renderSidebarTreeRow(
    row: TreeRow,
    width: number,
    isHighlighted: boolean,
    sidebarFocused: boolean,
): React.ReactElement {
    if (row.kind === "project") {
        const badge = row.pendingApprovalCount > 0 ? ` !${row.pendingApprovalCount}` : "";
        const hostSuffix = row.instance && row.instance !== "local" ? ` [${row.instance}]` : "";
        const cursor = isHighlighted && sidebarFocused ? "❯" : "▸";
        const label = truncateToWidth(
            `${cursor} ${row.name} (${row.threadCount})${hostSuffix}${badge}`,
            width,
        );
        return (
            <Text
                key={row.key}
                bold
                inverse={isHighlighted && sidebarFocused}
                color={isHighlighted && sidebarFocused ? "cyan" : "blue"}
                wrap="truncate"
            >
                {label}
            </Text>
        );
    }

    const indent = "  ".repeat(row.depth);
    const cursor = isHighlighted && sidebarFocused ? "❯" : row.selected ? "▸" : " ";
    const botBadge = row.isBot ? "[BOT] " : "";
    const metaParts: string[] = [];
    if (row.channelBindingCount > 0) {
        metaParts.push(`ch:${row.channelBindingCount}`);
    }
    if (row.activeTriggerCount > 0) {
        metaParts.push(`trg:${row.activeTriggerCount}`);
    }
    const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(",")})` : "";
    const foldIndicator =
        row.childCount > 0 ? ` [${row.collapsed ? "▸" : "▾"}${row.childCount}]` : "";
    const approvalSuffix = row.pendingApprovalCount > 0 ? ` !${row.pendingApprovalCount}` : "";
    const text = truncateToWidth(
        `${cursor}${indent}${row.statusGlyph} ${botBadge}${row.label}${metaSuffix}${foldIndicator}${approvalSuffix}`,
        width,
    );
    const color =
        isHighlighted && sidebarFocused
            ? "cyan"
            : row.selected
              ? "cyan"
              : row.pendingApprovalCount > 0
                ? "yellow"
                : row.runState === "failed"
                  ? "red"
                  : row.lifecycle === "terminated" || row.lifecycle === "archived"
                    ? "gray"
                    : undefined;
    return (
        <Text
            key={row.key}
            bold={row.selected || (isHighlighted && sidebarFocused)}
            inverse={isHighlighted && sidebarFocused}
            color={color}
            wrap="truncate"
        >
            {text}
        </Text>
    );
}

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

    const [dimensions, setDimensions] = useState(() => ({
        columns: diffStdout?.columns ?? stdout.columns ?? 100,
        rows: diffStdout?.rows ?? stdout.rows ?? 30,
    }));
    const [focusArea, setFocusArea] = useState<FocusArea>("composer");
    const [sidebarOpen, setSidebarOpen] = useState<boolean>(
        () => (diffStdout?.columns ?? stdout.columns ?? 100) >= SIDEBAR_AUTO_OPEN_COLUMNS,
    );
    const [sidebarSelectedKey, setSidebarSelectedKey] = useState<string | undefined>(undefined);
    const [detailTab, setDetailTab] = useState<DetailTab>("transcript");
    const [expandedSteps, setExpandedSteps] = useState<boolean>(false);
    const [mouseEnabled, setMouseEnabled] = useState<boolean>(
        () => screenSession?.mouseEnabled ?? false,
    );
    const [composer, setComposer] = useState<ComposerBufferState>(() => createComposerState(""));
    const [scrollOffset, setScrollOffset] = useState<number>(0);
    const [selectedDiffFileIdx, setSelectedDiffFileIdx] = useState<number>(-1);
    const [selectedApprovalIdx, setSelectedApprovalIdx] = useState<number>(0);
    const [collapsedThreadIds, setCollapsedThreadIds] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [statusNotice, setStatusNotice] = useState<string | undefined>(undefined);
    const [loadingMemories, setLoadingMemories] = useState<boolean>(false);

    // Overlays & popups
    const [overlay, setOverlay] = useState<ActiveOverlay>(null);
    const [overlayQuery, setOverlayQuery] = useState<string>("");
    const [overlaySelectedIdx, setOverlaySelectedIdx] = useState<number>(0);
    const [remoteSearchHits, setRemoteSearchHits] = useState<readonly ThreadSearchHit[]>([]);
    const [popupDismissedText, setPopupDismissedText] = useState<string | null>(null);
    const [popupSelectedIdx, setPopupSelectedIdx] = useState<number>(0);
    const [atFiles, setAtFiles] = useState<readonly string[]>([]);

    const initialSelectedRef = useRef(false);
    const missingInitialThreadNotifiedRef = useRef(false);
    const lastEscAbortAtRef = useRef<number>(0);
    const lastCtrlCAtRef = useRef<number>(0);
    const externalEditorOpenRef = useRef<boolean>(false);
    const workspaceFileCacheRef = useRef<Map<string, readonly string[]>>(new Map());

    // Resize listener
    useEffect(() => {
        const target = diffStdout ?? stdout;
        const handleResize = (): void => {
            setDimensions({
                columns: target.columns ?? 100,
                rows: target.rows ?? 30,
            });
        };
        handleResize();
        target.on("resize", handleResize);
        return () => {
            target.off("resize", handleResize);
        };
    }, [diffStdout, stdout]);

    // Clean up hardware cursor on unmount
    useEffect(() => {
        return () => {
            diffStdout?.clearHardwareCursor();
        };
    }, [diffStdout]);

    const { columns, rows } = dimensions;

    const treeRows = useMemo(
        () => buildTreeRows(state, collapsedThreadIds),
        [state, collapsedThreadIds],
    );
    const selectableThreads = useMemo(() => getSelectableThreadRows(treeRows), [treeRows]);
    const selectableTreeRows = useMemo(() => getSelectableTreeRows(treeRows), [treeRows]);

    const activeThread =
        state.activeThreadId !== undefined ? state.threads[state.activeThreadId] : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;
    const activeProjectId = activeThread?.projectId;
    const activeProject =
        activeProjectId !== undefined ? state.projects[activeProjectId] : undefined;
    const activeDriverEntry =
        activeThread !== undefined
            ? state.drivers.find((entry) => entry.config.id === activeThread.driverInstanceId)
            : undefined;
    const activeApprovalProfile = resolveEffectiveApprovalProfile(
        state,
        activeThread,
        activeProject,
        activeDriverEntry,
    );
    const activeExecutionMode = resolveEffectiveExecutionMode(
        state,
        activeThread,
        activeProject,
        activeDriverEntry,
    );

    const activePendingApprovals = useMemo(
        () => getPendingApprovalsForThread(state, state.activeThreadId),
        [state],
    );
    const activePendingQuestions = useMemo(
        () => getPendingQuestionsForThread(state, state.activeThreadId),
        [state],
    );
    const activePendingQuestion = activePendingQuestions[0];
    const activePlanSteps = useMemo(
        () => getEffectivePlanSteps(activeThread, activeDetail),
        [activeThread, activeDetail],
    );
    const activePlanBadge = useMemo(
        () => formatPlanProgressBadge(activePlanSteps),
        [activePlanSteps],
    );
    const activeTriggers = useMemo(
        () => getTriggersForThread(state, state.activeThreadId),
        [state],
    );
    const activeTriggerCount = useMemo(
        () => activeTriggers.filter((trigger) => trigger.enabled).length,
        [activeTriggers],
    );
    const activeChannelBindings = useMemo(
        () => getChannelBindingsForThread(state, state.activeThreadId),
        [state],
    );
    const allPendingApprovals = useMemo(() => getAllPendingApprovals(state), [state]);
    const topApproval =
        detailTab === "approvals"
            ? allPendingApprovals[
                  Math.max(0, Math.min(allPendingApprovals.length - 1, selectedApprovalIdx))
              ]
            : activePendingApprovals[0];

    const visibleMemories = useMemo(
        () => getVisibleMemories(Object.values(state.memories), activeThread),
        [state.memories, activeThread],
    );

    // Sync sidebar selection key with active thread when sidebar isn't manually positioned
    useEffect(() => {
        if (sidebarSelectedKey !== undefined) {
            const exists = selectableTreeRows.some((r) => r.key === sidebarSelectedKey);
            if (exists) {
                return;
            }
        }
        if (state.activeThreadId !== undefined) {
            setSidebarSelectedKey(`thread:${state.activeThreadId}`);
        } else if (selectableTreeRows.length > 0) {
            setSidebarSelectedKey(selectableTreeRows[0].key);
        }
    }, [selectableTreeRows, sidebarSelectedKey, state.activeThreadId]);

    // Auto-select initial thread or first available thread
    useEffect(() => {
        if (state.activeThreadId !== undefined) {
            return;
        }
        if (initialThreadId !== undefined) {
            if (!initialSelectedRef.current) {
                const matched = selectableThreads.find(
                    (row) => row.threadId === initialThreadId || row.path === initialThreadId,
                );
                if (matched !== undefined) {
                    initialSelectedRef.current = true;
                    setStatusNotice(undefined);
                    client.selectThread(matched.threadId);
                    return;
                }
                if (state.shellHydrated && !missingInitialThreadNotifiedRef.current) {
                    missingInitialThreadNotifiedRef.current = true;
                    setStatusNotice(
                        `Thread "${initialThreadId}" not found. Press Ctrl+B or Ctrl+K to pick a thread.`,
                    );
                }
            }
            return;
        }
        if (selectableThreads.length > 0) {
            client.selectThread(selectableThreads[0].threadId);
        }
    }, [client, initialThreadId, selectableThreads, state.activeThreadId, state.shellHydrated]);

    // Refresh memories when viewing Board/Memory tab
    useEffect(() => {
        if (detailTab !== "memory" || state.connectionState !== "connected") {
            return;
        }
        let cancelled = false;
        setLoadingMemories(true);
        void client
            .refreshMemories(
                activeProjectId !== undefined
                    ? { projectId: activeProjectId, limit: 50 }
                    : { limit: 50 },
            )
            .catch((error: unknown) => {
                if (!cancelled) {
                    const message = error instanceof Error ? error.message : String(error);
                    setStatusNotice(`Memory load failed: ${message}`);
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setLoadingMemories(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [client, detailTab, state.connectionState, activeProjectId]);

    // Reset scroll & diff file index on thread or tab change
    useEffect(() => {
        setScrollOffset(0);
        setSelectedDiffFileIdx(-1);
    }, [state.activeThreadId, detailTab]);

    // Slash autocomplete context
    const isSingleLineSlash =
        overlay === null &&
        focusArea === "composer" &&
        composer.text.startsWith("/") &&
        !composer.text.includes("\n") &&
        !/\s/u.test(composer.text) &&
        popupDismissedText !== composer.text;

    const slashSuggestions: readonly TuiSlashSuggestion[] = useMemo(() => {
        if (!isSingleLineSlash) {
            return [];
        }
        return filterSlashSuggestions(composer.text, activeDetail?.availableCommands, state.skills);
    }, [isSingleLineSlash, composer.text, activeDetail?.availableCommands, state.skills]);

    // @ File mention context
    const atMentionCtx = useMemo(() => {
        if (
            overlay !== null ||
            focusArea !== "composer" ||
            isSingleLineSlash ||
            popupDismissedText === composer.text
        ) {
            return null;
        }
        return extractAtMentionContext(composer.text, composer.cursor);
    }, [overlay, focusArea, isSingleLineSlash, popupDismissedText, composer.text, composer.cursor]);

    // Debounced @ file listing backed by client.listWorkspaceFiles
    useEffect(() => {
        if (atMentionCtx === null || activeThread === undefined) {
            setAtFiles([]);
            return;
        }
        const cacheKey = `${activeThread.id}::${atMentionCtx.query}`;
        const cached = workspaceFileCacheRef.current.get(cacheKey);
        if (cached !== undefined) {
            setAtFiles(cached);
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            void client
                .listWorkspaceFiles(activeThread.id, atMentionCtx.query, 20)
                .then((res) => {
                    if (!cancelled) {
                        workspaceFileCacheRef.current.set(cacheKey, res.files);
                        setAtFiles(res.files);
                    }
                })
                .catch(() => {
                    if (!cancelled) {
                        setAtFiles([]);
                    }
                });
        }, 120);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [client, atMentionCtx, activeThread]);

    // Debounced remote thread search when Ctrl+K palette is open
    useEffect(() => {
        if (overlay?.kind !== "palette") {
            setRemoteSearchHits([]);
            return;
        }
        const q = overlayQuery.trim();
        if (q.length < 2 || state.connectionState !== "connected") {
            setRemoteSearchHits([]);
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            void client
                .searchThreads({ query: q, limit: 12 })
                .then((hits) => {
                    if (!cancelled) {
                        setRemoteSearchHits(hits);
                    }
                })
                .catch(() => {
                    if (!cancelled) {
                        setRemoteSearchHits([]);
                    }
                });
        }, 120);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [client, overlay?.kind, overlayQuery, state.connectionState]);

    const activePopupKind: "slash" | "mention" | null =
        slashSuggestions.length > 0
            ? "slash"
            : atMentionCtx !== null && atFiles.length > 0
              ? "mention"
              : null;

    // Reset popup selection when popup content changes
    useEffect(() => {
        setPopupSelectedIdx(0);
    }, [activePopupKind, composer.text]);

    // Reset overlay selection when query changes
    useEffect(() => {
        setOverlaySelectedIdx(0);
    }, [overlay?.kind, overlayQuery]);

    // Helpers for actions
    const performQuit = useCallback((): void => {
        onQuit?.();
        exit();
    }, [onQuit, exit]);

    const toggleMouseMode = useCallback(
        (explicit?: boolean): void => {
            const next = explicit !== undefined ? explicit : !mouseEnabled;
            setMouseEnabled(next);
            screenSession?.setMouseEnabled(next);
            setStatusNotice(`Mouse wheel scrolling ${next ? "enabled" : "disabled"} (Alt+M).`);
        },
        [mouseEnabled, screenSession],
    );

    const copyLatestContent = useCallback((): void => {
        if (detailTab === "diff") {
            const files = activeDetail?.diff ?? [];
            const targetFiles =
                selectedDiffFileIdx >= 0 && selectedDiffFileIdx < files.length
                    ? [files[selectedDiffFileIdx]]
                    : files;
            const patchText = targetFiles
                .map((f) => f.patch)
                .filter((p) => p.length > 0)
                .join("\n");
            if (patchText.length === 0) {
                setStatusNotice("Nothing in diff to copy.");
                return;
            }
            const ok = copyToClipboardOsc52(patchText);
            setStatusNotice(
                ok
                    ? `Copied ${targetFiles.length} diff file${targetFiles.length === 1 ? "" : "s"} to clipboard (OSC 52).`
                    : "Clipboard copy failed.",
            );
            return;
        }

        const items = activeDetail?.items ?? [];
        for (let i = items.length - 1; i >= 0; i -= 1) {
            const item = items[i];
            if (item.kind === "assistant_message" && item.text.trim().length > 0) {
                const ok = copyToClipboardOsc52(item.text);
                setStatusNotice(
                    ok
                        ? `Copied latest assistant response (${item.text.length} chars) via OSC 52.`
                        : "Clipboard copy failed.",
                );
                return;
            }
        }
        setStatusNotice("No assistant message available to copy.");
    }, [detailTab, activeDetail, selectedDiffFileIdx]);

    const createNewThreadForProject = useCallback(
        (projectOverride?: ProjectRecord, title?: string): void => {
            const defaults = resolveNewThreadDefaults(state, projectOverride);
            if (defaults.projectId === undefined) {
                setStatusNotice("No project available to create a thread.");
                return;
            }
            const modeLabel = formatExecutionModeLabel(defaults.executionMode, "compact");
            const projName = state.projects[defaults.projectId]?.name ?? defaults.projectId;
            setStatusNotice(`Creating thread in ${projName} (${modeLabel})…`);
            void client
                .createThread({
                    projectId: defaults.projectId,
                    ...(defaults.driverInstanceId !== undefined
                        ? { driverInstanceId: defaults.driverInstanceId }
                        : {}),
                    executionMode: defaults.executionMode,
                    approvalProfile: defaults.approvalProfile,
                    worktree: defaults.worktree,
                    ...(title !== undefined && title.length > 0 ? { title } : {}),
                })
                .then((result) => {
                    if (
                        typeof result === "object" &&
                        result !== null &&
                        !Array.isArray(result) &&
                        typeof (result as Record<string, unknown>).threadId === "string"
                    ) {
                        const rec = result as Record<string, unknown>;
                        const newId = rec.threadId as string;
                        const pathLabel = typeof rec.path === "string" ? rec.path : newId;
                        client.selectThread(newId);
                        setDetailTab("transcript");
                        setFocusArea("composer");
                        setStatusNotice(
                            `Created ${pathLabel} (${modeLabel}, ${defaults.approvalProfile}).`,
                        );
                    } else {
                        setStatusNotice("Thread created.");
                    }
                })
                .catch((error: unknown) => {
                    const msg = error instanceof Error ? error.message : String(error);
                    setStatusNotice(`Create thread failed: ${msg}`);
                });
        },
        [client, state],
    );

    const resolveApprovalAction = useCallback(
        (approval: ApprovalRecord | undefined, decision: ApprovalDecision): void => {
            if (approval === undefined) {
                return;
            }
            if (decision === "approve_rule" && approval.suggestedRule === undefined) {
                setStatusNotice("No suggested rule available for this approval.");
                return;
            }
            setStatusNotice(`Resolving approval (${decision})…`);
            const resolveOptions =
                decision === "approve_rule" && approval.suggestedRule !== undefined
                    ? {
                          ...(approval.suggestedRule.pattern !== undefined
                              ? { rulePattern: approval.suggestedRule.pattern }
                              : {}),
                          ...(approval.suggestedRule.label !== undefined
                              ? { ruleLabel: approval.suggestedRule.label }
                              : {}),
                      }
                    : undefined;
            void client
                .resolveApproval(approval.id, decision, undefined, resolveOptions)
                .then(() => {
                    setStatusNotice(`Approval ${APPROVAL_DECISION_PAST_TENSE[decision]}.`);
                })
                .catch((error: unknown) => {
                    const msg = error instanceof Error ? error.message : String(error);
                    setStatusNotice(`Approval failed: ${msg}`);
                });
        },
        [client],
    );

    const openExternalEditor = useCallback((): void => {
        const editorCmd = (process.env.VISUAL || process.env.EDITOR || "vi").trim();
        const parts = editorCmd.split(/\s+/u).filter((p) => p.length > 0);
        const cmd = parts[0] ?? "vi";
        const args = parts.slice(1);
        const tmpDir = mkdtempSync(join(tmpdir(), "devshell-tui-edit-"));
        const tmpFile = join(tmpDir, "prompt.md");

        try {
            writeFileSync(tmpFile, composer.text, "utf8");
            externalEditorOpenRef.current = true;
            screenSession?.pauseForExternalEditor();
            const res = spawnSync(cmd, [...args, tmpFile], { stdio: "inherit" });
            if (res.error) {
                setStatusNotice(`Editor "${cmd}" failed: ${res.error.message}`);
            } else {
                const updated = readFileSync(tmpFile, "utf8").replace(/\r?\n$/u, "");
                setComposer((prev) => ({
                    ...prev,
                    text: updated,
                    cursor: splitComposerGraphemes(updated).length,
                    historyIndex: -1,
                    savedDraft: "",
                }));
                setStatusNotice(`Loaded prompt from ${cmd}.`);
            }
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            setStatusNotice(`External editor error: ${msg}`);
        } finally {
            externalEditorOpenRef.current = false;
            screenSession?.resumeAfterExternalEditor();
            diffStdout?.resetDiff();
            try {
                rmSync(tmpDir, { recursive: true, force: true });
            } catch {
                // ignore temp dir cleanup failure
            }
        }
    }, [composer.text, screenSession, diffStdout]);

    // Model picker options
    const modelPickerOptions: readonly ModelPickerOption[] = useMemo(() => {
        const all = getModelPickerOptions(state, activeThread);
        const q = overlayQuery.trim().toLowerCase();
        if (q.length === 0) {
            return all;
        }
        return all.filter(
            (opt) =>
                opt.modelLabel.toLowerCase().includes(q) ||
                (opt.modelId?.toLowerCase().includes(q) ?? false) ||
                opt.driverName.toLowerCase().includes(q) ||
                opt.driverKind.toLowerCase().includes(q),
        );
    }, [state, activeThread, overlayQuery]);

    // Command & Thread Palette items
    const paletteItems: readonly PaletteItem[] = useMemo(() => {
        const q = overlayQuery.trim().toLowerCase();
        const actions: PaletteItem[] = [
            {
                key: "act:model",
                label: "Switch Driver / Model",
                detail: "Open model & driver picker (/model)",
                category: "action",
                action: () => {
                    setOverlay({ kind: "model_picker" });
                    setOverlayQuery("");
                    setOverlaySelectedIdx(0);
                },
            },
            {
                key: "act:new",
                label: "New Thread",
                detail: "Create thread in active project (/new)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    createNewThreadForProject();
                },
            },
            {
                key: "act:sidebar",
                label: sidebarOpen ? "Hide Projects Sidebar" : "Show Projects Sidebar",
                detail: "Toggle thread & remote host tree (Ctrl+B)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    setSidebarOpen((prev) => !prev);
                },
            },
            {
                key: "act:tools",
                label: expandedSteps
                    ? "Collapse Tool & Thinking Steps"
                    : "Expand Tool & Thinking Steps",
                detail: "Toggle detailed tool args & outputs (Ctrl+O)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    setExpandedSteps((prev) => !prev);
                },
            },
            {
                key: "act:mouse",
                label: mouseEnabled
                    ? "Disable Mouse Wheel Scrolling"
                    : "Enable Mouse Wheel Scrolling",
                detail: "Toggle SGR mouse tracking (Alt+M)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    toggleMouseMode();
                },
            },
            {
                key: "act:copy",
                label: "Copy Latest Reply / Diff",
                detail: "Copy via OSC 52 clipboard (Alt+Y)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    copyLatestContent();
                },
            },
            {
                key: "act:diff",
                label: "Open Diff Viewer",
                detail: "Inspect working tree diff & comments (/diff)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    setDetailTab("diff");
                },
            },
            {
                key: "act:approvals",
                label: `Open Global Approvals Inbox (${allPendingApprovals.length})`,
                detail: "Review pending approvals across all projects (/approvals)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    setDetailTab("approvals");
                },
            },
            {
                key: "act:board",
                label: "Open Swarm Board, Memories & Remote Hosts",
                detail: "View board posts, memories & DevShell instances (/board)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    setDetailTab("memory");
                },
            },
            {
                key: "act:compact",
                label: "Compact Thread Context",
                detail: "Summarize & compact active thread (/compact)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    if (activeThread !== undefined) {
                        setStatusNotice("Compacting context…");
                        void client
                            .compactThread(activeThread.id)
                            .then(() => setStatusNotice("Context compacted."))
                            .catch((e: unknown) =>
                                setStatusNotice(
                                    `Compact failed: ${e instanceof Error ? e.message : String(e)}`,
                                ),
                            );
                    }
                },
            },
            {
                key: "act:fork",
                label: "Fork Active Thread",
                detail: "Branch current thread into a new thread (/fork)",
                category: "action",
                action: () => {
                    setOverlay(null);
                    if (activeThread !== undefined) {
                        setStatusNotice("Forking thread…");
                        void client
                            .forkThread(activeThread.id)
                            .then(() => setStatusNotice("Thread forked."))
                            .catch((e: unknown) =>
                                setStatusNotice(
                                    `Fork failed: ${e instanceof Error ? e.message : String(e)}`,
                                ),
                            );
                    }
                },
            },
            {
                key: "act:triggers",
                label: "Inspect Triggers & Bound Channels",
                detail: "View active schedules, callbacks & mounted channels (/triggers)",
                category: "action",
                action: () => {
                    setOverlay({ kind: "triggers" });
                },
            },
            {
                key: "act:bots",
                label: "Show Bot Sessions & Global Channels",
                detail: "Inspect bot sessions, mounted channels & adapters (/bots)",
                category: "action",
                action: () => {
                    setOverlay({ kind: "bots" });
                },
            },
            {
                key: "act:help",
                label: "Show Keyboard Shortcuts & Help",
                detail: "Open shortcut cheat sheet (?)",
                category: "action",
                action: () => {
                    setOverlay({ kind: "help" });
                },
            },
        ];

        const seenThreadIds = new Set<string>();
        const threadItems: PaletteItem[] = [];

        for (const hit of remoteSearchHits) {
            seenThreadIds.add(hit.id);
            const proj = state.projects[hit.projectId];
            const botPrefix = isBotSessionThread(hit) ? "[BOT] " : "";
            threadItems.push({
                key: `thr:${hit.id}`,
                label: `${botPrefix}${proj ? `${proj.name} › ` : ""}${hit.path}`,
                detail: hit.matchExcerpt ?? hit.title,
                category: "thread",
                threadId: hit.id,
            });
        }

        for (const thread of Object.values(state.threads)) {
            if (seenThreadIds.has(thread.id)) {
                continue;
            }
            const proj = state.projects[thread.projectId];
            const botPrefix = isBotSessionThread(thread) ? "[BOT] " : "";
            const hay =
                `${botPrefix}${proj?.name ?? ""} ${thread.path} ${thread.title} ${thread.botPersona?.name ?? ""} ${thread.target.instance}`.toLowerCase();
            if (q.length === 0 || hay.includes(q)) {
                threadItems.push({
                    key: `thr:${thread.id}`,
                    label: `${botPrefix}${proj ? `${proj.name} › ` : ""}${thread.path}`,
                    detail: `${thread.title} [${thread.target.instance}]`,
                    category: "thread",
                    threadId: thread.id,
                });
            }
        }

        const filteredActions =
            q.length === 0
                ? actions
                : actions.filter(
                      (a) =>
                          a.label.toLowerCase().includes(q) || a.detail.toLowerCase().includes(q),
                  );

        return [...filteredActions, ...threadItems.slice(0, 20)];
    }, [
        overlayQuery,
        sidebarOpen,
        expandedSteps,
        mouseEnabled,
        allPendingApprovals.length,
        activeThread,
        client,
        remoteSearchHits,
        state.projects,
        state.threads,
        createNewThreadForProject,
        toggleMouseMode,
        copyLatestContent,
    ]);

    // Submit composer text (handles slash commands, unknown slash guard, and chat send)
    const submitComposerText = useCallback(
        (rawText: string): void => {
            const message = rawText.trim();
            if (message.length === 0) {
                return;
            }
            setComposer((prev) => composerPushHistory(prev, rawText));
            setPopupDismissedText(null);

            if (
                activePendingQuestion !== undefined &&
                (message === "/cancel" ||
                    message === "/dismiss" ||
                    message === "/answer" ||
                    message.startsWith("/answer ") ||
                    !message.startsWith("/"))
            ) {
                const resolved = resolvePendingQuestionComposerInput(
                    activePendingQuestion,
                    message,
                );
                if (resolved.kind === "error") {
                    setStatusNotice(resolved.message);
                    return;
                }
                setStatusNotice(resolved.summary);
                void client
                    .answerQuestion(activePendingQuestion.id, resolved.payload)
                    .then(() => {
                        setStatusNotice(
                            resolved.payload.cancelled === true
                                ? "Question dismissed."
                                : "Answer submitted.",
                        );
                    })
                    .catch((error: unknown) => {
                        const msg = error instanceof Error ? error.message : String(error);
                        setStatusNotice(`Answer failed: ${msg}`);
                    });
                return;
            }

            const slashCommand = parseTuiSlashCommand(message, state);
            if (slashCommand !== undefined) {
                switch (slashCommand.kind) {
                    case "bots": {
                        setOverlay({ kind: "bots" });
                        setStatusNotice(slashCommand.summary);
                        return;
                    }
                    case "triggers": {
                        setOverlay({ kind: "triggers" });
                        setStatusNotice(slashCommand.summary);
                        return;
                    }
                    case "help": {
                        setOverlay({ kind: "help" });
                        setStatusNotice(slashCommand.summary);
                        return;
                    }
                    case "quit": {
                        performQuit();
                        return;
                    }
                    case "unknown":
                    case "error": {
                        setStatusNotice(slashCommand.message);
                        return;
                    }
                    case "open_model_picker": {
                        setOverlay({ kind: "model_picker" });
                        setOverlayQuery(slashCommand.query ?? "");
                        setOverlaySelectedIdx(0);
                        return;
                    }
                    case "switch_tab": {
                        setDetailTab(slashCommand.tab);
                        if (slashCommand.notice !== undefined) {
                            setStatusNotice(slashCommand.notice);
                        }
                        return;
                    }
                    case "copy_latest": {
                        copyLatestContent();
                        return;
                    }
                    case "toggle_mouse": {
                        toggleMouseMode(slashCommand.enabled);
                        return;
                    }
                    case "set_execution_mode": {
                        const modeLabel = formatExecutionModeLabel(
                            slashCommand.executionMode,
                            "long",
                        );
                        setStatusNotice(`Setting execution mode (${modeLabel})…`);
                        void client
                            .updateThread({
                                threadId: slashCommand.threadId,
                                executionMode: slashCommand.executionMode,
                            })
                            .then(() => {
                                setStatusNotice(
                                    `Execution mode: ${modeLabel} (${slashCommand.executionMode}).`,
                                );
                            })
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Mode update failed: ${msg}`);
                            });
                        return;
                    }
                    case "set_approval_profile": {
                        setStatusNotice(
                            `Setting approval profile (${slashCommand.approvalProfile})…`,
                        );
                        void client
                            .updateThread({
                                threadId: slashCommand.threadId,
                                approvalProfile: slashCommand.approvalProfile,
                            })
                            .then(() => {
                                setStatusNotice(
                                    `Approval profile: ${slashCommand.approvalProfile}.`,
                                );
                            })
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Approval update failed: ${msg}`);
                            });
                        return;
                    }
                    case "compact_thread": {
                        setStatusNotice("Compacting conversation context…");
                        void client
                            .compactThread(slashCommand.threadId)
                            .then(() => setStatusNotice("Context compacted."))
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Compact failed: ${msg}`);
                            });
                        return;
                    }
                    case "fork_thread": {
                        setStatusNotice("Forking thread…");
                        void client
                            .forkThread(slashCommand.threadId, slashCommand.title)
                            .then((res) => {
                                if (
                                    typeof res === "object" &&
                                    res !== null &&
                                    !Array.isArray(res) &&
                                    typeof (res as Record<string, unknown>).threadId === "string"
                                ) {
                                    client.selectThread(
                                        (res as Record<string, unknown>).threadId as string,
                                    );
                                }
                                setStatusNotice("Thread forked.");
                            })
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Fork failed: ${msg}`);
                            });
                        return;
                    }
                    case "clear_thread": {
                        setStatusNotice("Clearing thread history…");
                        void client
                            .clearThread(slashCommand.threadId)
                            .then(() => setStatusNotice("Thread history cleared."))
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Clear failed: ${msg}`);
                            });
                        return;
                    }
                    case "rollback_thread": {
                        const turns = activeDetail?.turns ?? [];
                        const lastTurn = turns[turns.length - 1];
                        if (lastTurn === undefined) {
                            setStatusNotice("No turns available to roll back.");
                            return;
                        }
                        setStatusNotice(`Rolling back turn ${lastTurn.id}…`);
                        void client
                            .rollbackThread(slashCommand.threadId, lastTurn.id)
                            .then(() => setStatusNotice("Rolled back last turn."))
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Rollback failed: ${msg}`);
                            });
                        return;
                    }
                    case "create_thread": {
                        const targetProject = state.projects[slashCommand.projectId];
                        createNewThreadForProject(targetProject, slashCommand.title);
                        return;
                    }
                }
            }

            if (state.activeThreadId === undefined) {
                setStatusNotice("No active thread. Type /new or press Ctrl+B to pick a project.");
                return;
            }
            if (activeThread !== undefined && isReadOnlyThread(activeThread)) {
                setStatusNotice(formatReadOnlyNotice(activeThread));
                return;
            }
            const sendMode = resolveSendMode(state, activeThread);
            setDetailTab("transcript");
            setScrollOffset(0);
            setStatusNotice(`Sending (${sendMode})…`);
            void client
                .sendMessage({
                    threadId: state.activeThreadId,
                    message,
                    mode: sendMode,
                })
                .then(() => {
                    setStatusNotice(undefined);
                })
                .catch((error: unknown) => {
                    const msg = error instanceof Error ? error.message : String(error);
                    setStatusNotice(`Send failed: ${msg}`);
                });
        },
        [
            state,
            activeThread,
            activeDetail,
            activePendingQuestion,
            client,
            performQuit,
            copyLatestContent,
            toggleMouseMode,
            createNewThreadForProject,
        ],
    );

    // Layout geometry calculations (100% deterministic row budget matching terminal height)
    const sendModeHint = resolveSendMode(state, activeThread);
    const promptPrefix =
        activePendingQuestion !== undefined
            ? "[answer] ❯ "
            : activeThread !== undefined && isAbortableRunState(activeThread.runState)
              ? `[${sendModeHint}] ❯ `
              : "❯ ";
    const promptPrefixWidth = stringWidth(promptPrefix);
    const composerInnerWidth = Math.max(8, columns - promptPrefixWidth - 1);

    const maxComposerRows = Math.max(1, Math.min(5, rows - 10));
    const composerLayout = useMemo(
        () => layoutComposerLines(composer, composerInnerWidth, maxComposerRows),
        [composer, composerInnerWidth, maxComposerRows],
    );
    const composerVisibleRows = Math.max(1, Math.min(maxComposerRows, composerLayout.lines.length));

    const popupItemsCount =
        activePopupKind === "slash"
            ? Math.min(6, slashSuggestions.length)
            : activePopupKind === "mention"
              ? Math.min(6, atFiles.length)
              : 0;
    const popupRows = popupItemsCount > 0 ? popupItemsCount + 1 : 0; // 1 header + N items

    // Total vertical budget: 1 (top bar) + mainHeight + popupRows + 1 (divider) + composerVisibleRows + 1 (footer) = rows
    const mainHeight = Math.max(4, rows - 3 - popupRows - composerVisibleRows);

    const sidebarWidth = sidebarOpen ? Math.max(24, Math.min(34, Math.floor(columns * 0.28))) : 0;
    const sidebarInnerWidth = Math.max(12, sidebarWidth - 2);
    const mainPaneWidth = Math.max(20, columns - sidebarWidth - (sidebarOpen ? 1 : 0));
    const contentWidth = Math.max(16, mainPaneWidth - 2);

    const showInlineApprovalBanner =
        overlay === null && detailTab !== "approvals" && activePendingApprovals.length > 0;
    const inlineApprovalBannerRows = showInlineApprovalBanner ? 2 : 0;

    const showInlineQuestionBanner = overlay === null && activePendingQuestion !== undefined;
    const inlineQuestionBannerRows = showInlineQuestionBanner
        ? activePendingQuestion.options !== undefined && activePendingQuestion.options.length > 0
            ? 3
            : 2
        : 0;

    const showSubHeader =
        overlay === null &&
        (detailTab === "diff" ||
            detailTab === "approvals" ||
            (detailTab === "transcript" && activePlanSteps.length > 0) ||
            scrollOffset > 0);
    const subHeaderRows = showSubHeader ? 1 : 0;

    const contentHeight = Math.max(
        2,
        mainHeight - subHeaderRows - inlineApprovalBannerRows - inlineQuestionBannerRows,
    );
    const detailAnchor: "bottom" | "top" = detailTab === "transcript" ? "bottom" : "top";

    const detailLines = useMemo(() => {
        switch (detailTab) {
            case "transcript":
                return buildTranscriptLines(
                    state,
                    activeThread,
                    contentWidth,
                    initialThreadId,
                    expandedSteps,
                );
            case "approvals":
                return buildApprovalsLines(
                    allPendingApprovals,
                    selectedApprovalIdx,
                    state.projects,
                    state.threads,
                    contentWidth,
                );
            case "memory":
                return buildBoardAndMemoryLines(
                    visibleMemories,
                    state.boardPosts,
                    state.instances,
                    activeThread,
                    loadingMemories,
                    contentWidth,
                );
            case "diff":
                return buildDiffLines(
                    activeDetail?.diff ?? [],
                    activeDetail?.diffComments ?? [],
                    selectedDiffFileIdx,
                    activeThread,
                    contentWidth,
                );
        }
    }, [
        detailTab,
        state,
        activeThread,
        contentWidth,
        initialThreadId,
        expandedSteps,
        allPendingApprovals,
        selectedApprovalIdx,
        visibleMemories,
        loadingMemories,
        activeDetail,
        selectedDiffFileIdx,
    ]);

    const detailWindow = useMemo(
        () => computeDetailScrollWindow(detailLines, contentHeight, scrollOffset, detailAnchor),
        [detailLines, contentHeight, scrollOffset, detailAnchor],
    );

    // Clamp scroll offset whenever content shrinks
    useEffect(() => {
        if (scrollOffset > detailWindow.maxOffset) {
            setScrollOffset(detailWindow.maxOffset);
        }
    }, [scrollOffset, detailWindow.maxOffset]);

    // Compute sidebar tree window
    const treeAvailableLines = Math.max(1, mainHeight - 1);
    const treeAnchorKey =
        focusArea === "sidebar" && sidebarSelectedKey !== undefined
            ? sidebarSelectedKey
            : state.activeThreadId;
    const treeWindow = useMemo(() => {
        if (treeRows.length <= treeAvailableLines) {
            return computeTreeWindow(treeRows, treeAnchorKey, treeAvailableLines);
        }
        const probe = computeTreeWindow(treeRows, treeAnchorKey, treeAvailableLines);
        const probeIndicators = (probe.hasAbove ? 1 : 0) + (probe.hasBelow ? 1 : 0);
        const adjustedBudget = Math.max(1, treeAvailableLines - probeIndicators);
        const refined = computeTreeWindow(treeRows, treeAnchorKey, adjustedBudget);
        const refinedIndicators = (refined.hasAbove ? 1 : 0) + (refined.hasBelow ? 1 : 0);
        if (refinedIndicators > probeIndicators && adjustedBudget > 1) {
            return computeTreeWindow(
                treeRows,
                treeAnchorKey,
                Math.max(1, treeAvailableLines - refinedIndicators),
            );
        }
        return refined;
    }, [treeRows, treeAnchorKey, treeAvailableLines]);

    const showTreeAbove = treeWindow.hasAbove && treeAvailableLines >= 2;
    const showTreeBelow = treeWindow.hasBelow && treeAvailableLines >= (showTreeAbove ? 3 : 2);

    const scrollDetailBy = useCallback(
        (direction: "up" | "down", step: number): void => {
            const maxOffset = detailWindow.maxOffset;
            if (detailAnchor === "bottom") {
                setScrollOffset((prev) =>
                    direction === "up"
                        ? Math.min(maxOffset, prev + step)
                        : Math.max(0, prev - step),
                );
            } else {
                setScrollOffset((prev) =>
                    direction === "down"
                        ? Math.min(maxOffset, prev + step)
                        : Math.max(0, prev - step),
                );
            }
        },
        [detailWindow.maxOffset, detailAnchor],
    );

    // Synchronous hardware cursor positioning so DiffStdoutStream anchors CJK IME on this exact frame!
    const composerTopRow = rows - composerVisibleRows;
    if (diffStdout !== undefined) {
        if (overlay === null && focusArea === "composer") {
            diffStdout.setHardwareCursor(
                composerTopRow + composerLayout.cursorRow,
                promptPrefixWidth + composerLayout.cursorCol + 1,
            );
        } else {
            diffStdout.clearHardwareCursor();
        }
    }

    // Raw VT Input Event Handler
    const handleInputEvent = useCallback(
        (event: TuiInputEvent): void => {
            if (externalEditorOpenRef.current) {
                return;
            }

            // Mouse wheel scrolling
            if (event.kind === "mouse") {
                if (event.action === "wheel_up") {
                    scrollDetailBy("up", 3);
                } else if (event.action === "wheel_down") {
                    scrollDetailBy("down", 3);
                }
                return;
            }

            // Bracketed paste -> always insert cleanly into active input (overlay query or composer)
            if (event.kind === "paste") {
                if (overlay?.kind === "palette" || overlay?.kind === "model_picker") {
                    const clean = event.text.replace(/\r?\n/gu, " ");
                    setOverlayQuery((prev) => prev + clean);
                    return;
                }
                if (overlay === null) {
                    setFocusArea("composer");
                    setComposer((prev) => composerInsertText(prev, event.text));
                }
                return;
            }

            // Global key shortcuts
            if (event.kind === "key") {
                // Ctrl+C: close overlay -> clear non-empty draft -> quit cleanly
                if (event.ctrl && !event.alt && event.name === "c") {
                    if (overlay !== null) {
                        setOverlay(null);
                        return;
                    }
                    const now = Date.now();
                    if (
                        composer.text.length > 0 &&
                        now - lastCtrlCAtRef.current > DOUBLE_CTRL_C_QUIT_MS
                    ) {
                        lastCtrlCAtRef.current = now;
                        setComposer((prev) => ({
                            ...prev,
                            text: "",
                            cursor: 0,
                            historyIndex: -1,
                            savedDraft: "",
                        }));
                        setStatusNotice("Draft cleared. Press Ctrl+C again to quit.");
                        return;
                    }
                    performQuit();
                    return;
                }

                // Ctrl+K: Command & Thread Palette
                if (event.ctrl && !event.alt && event.name === "k") {
                    if (overlay?.kind === "palette") {
                        setOverlay(null);
                    } else {
                        setOverlay({ kind: "palette" });
                        setOverlayQuery("");
                        setOverlaySelectedIdx(0);
                    }
                    return;
                }

                // Ctrl+O: Toggle collapsible tools & thinking
                if (event.ctrl && !event.alt && event.name === "o") {
                    setExpandedSteps((prev) => {
                        const next = !prev;
                        setStatusNotice(
                            next
                                ? "Expanded tool calls & thinking (Ctrl+O to collapse)."
                                : "Collapsed tool calls & thinking (Ctrl+O to expand).",
                        );
                        return next;
                    });
                    return;
                }

                // Alt+M: Toggle SGR mouse tracking
                if (event.alt && !event.ctrl && event.name === "m") {
                    toggleMouseMode();
                    return;
                }

                // Alt+Y: Copy latest reply or diff via OSC 52
                if (event.alt && !event.ctrl && event.name === "y") {
                    copyLatestContent();
                    return;
                }

                // Alt+1..4: Jump directly to tabs
                if (event.alt && !event.ctrl) {
                    if (event.name === "1") {
                        setOverlay(null);
                        setDetailTab("transcript");
                        return;
                    }
                    if (event.name === "2") {
                        setOverlay(null);
                        setDetailTab("approvals");
                        return;
                    }
                    if (event.name === "3") {
                        setOverlay(null);
                        setDetailTab("memory");
                        return;
                    }
                    if (event.name === "4") {
                        setOverlay(null);
                        setDetailTab("diff");
                        return;
                    }
                }

                // PageUp / PageDown: scroll active pane
                if (event.name === "pageup") {
                    scrollDetailBy("up", Math.max(1, Math.floor(contentHeight / 2)));
                    return;
                }
                if (event.name === "pagedown") {
                    scrollDetailBy("down", Math.max(1, Math.floor(contentHeight / 2)));
                    return;
                }

                // Overlay handling
                if (overlay !== null) {
                    if (event.name === "escape") {
                        setOverlay(null);
                        return;
                    }
                    if (
                        overlay.kind === "help" ||
                        overlay.kind === "triggers" ||
                        overlay.kind === "bots"
                    ) {
                        if (event.name === "enter" || event.name === "space") {
                            setOverlay(null);
                        }
                        return;
                    }
                    const listLen =
                        overlay.kind === "palette"
                            ? paletteItems.length
                            : modelPickerOptions.length;
                    if (event.name === "up" || (event.ctrl && event.name === "p")) {
                        if (listLen > 0) {
                            setOverlaySelectedIdx((prev) => (prev - 1 + listLen) % listLen);
                        }
                        return;
                    }
                    if (event.name === "down" || (event.ctrl && event.name === "n")) {
                        if (listLen > 0) {
                            setOverlaySelectedIdx((prev) => (prev + 1) % listLen);
                        }
                        return;
                    }
                    if (event.name === "backspace") {
                        setOverlayQuery((prev) => {
                            const g = splitComposerGraphemes(prev);
                            return g.slice(0, -1).join("");
                        });
                        return;
                    }
                    if (event.name === "enter") {
                        if (overlay.kind === "palette" && paletteItems.length > 0) {
                            const safeIdx = Math.max(
                                0,
                                Math.min(paletteItems.length - 1, overlaySelectedIdx),
                            );
                            const chosen = paletteItems[safeIdx];
                            if (chosen.action) {
                                chosen.action();
                            } else if (chosen.threadId) {
                                setOverlay(null);
                                client.selectThread(chosen.threadId);
                                setDetailTab("transcript");
                                setFocusArea("composer");
                            }
                            return;
                        }
                        if (overlay.kind === "model_picker" && modelPickerOptions.length > 0) {
                            const safeIdx = Math.max(
                                0,
                                Math.min(modelPickerOptions.length - 1, overlaySelectedIdx),
                            );
                            const chosen = modelPickerOptions[safeIdx];
                            setOverlay(null);
                            if (activeThread === undefined) {
                                setStatusNotice("Select a thread before switching driver/model.");
                                return;
                            }
                            if (isReadOnlyThread(activeThread)) {
                                setStatusNotice(formatReadOnlyNotice(activeThread));
                                return;
                            }
                            setStatusNotice(
                                `Switching to ${chosen.driverName} / ${chosen.modelLabel}…`,
                            );
                            void client
                                .switchDriver(
                                    activeThread.id,
                                    chosen.driverInstanceId,
                                    chosen.modelId,
                                )
                                .then(() => {
                                    setStatusNotice(
                                        `Active model: ${chosen.modelLabel} (${chosen.driverName}).`,
                                    );
                                })
                                .catch((error: unknown) => {
                                    const msg =
                                        error instanceof Error ? error.message : String(error);
                                    setStatusNotice(`Model switch failed: ${msg}`);
                                });
                            return;
                        }
                        return;
                    }
                    return;
                }

                // Ctrl+B: Toggle / focus sidebar
                if (event.ctrl && !event.alt && event.name === "b") {
                    if (!sidebarOpen) {
                        setSidebarOpen(true);
                        setFocusArea("sidebar");
                    } else if (focusArea === "composer") {
                        setFocusArea("sidebar");
                    } else {
                        setSidebarOpen(false);
                        setFocusArea("composer");
                    }
                    return;
                }

                // Safe Inline Approval shortcuts (Ctrl+Y / Ctrl+R / Ctrl+S / Ctrl+D)
                if (event.ctrl && !event.alt && topApproval !== undefined) {
                    if (event.name === "y") {
                        resolveApprovalAction(topApproval, "approve");
                        return;
                    }
                    if (event.name === "r") {
                        resolveApprovalAction(topApproval, "approve_rule");
                        return;
                    }
                    if (event.name === "s") {
                        resolveApprovalAction(topApproval, "approve_session");
                        return;
                    }
                    if (event.name === "d") {
                        resolveApprovalAction(topApproval, "deny");
                        return;
                    }
                }

                // Diff tab shortcuts: Alt+S Stage All, Ctrl+N / Ctrl+P file switcher
                if (detailTab === "diff") {
                    if (event.alt && !event.ctrl && event.name === "s") {
                        if (activeThread !== undefined) {
                            setStatusNotice("Staging all changes…");
                            void client
                                .stageThreadChanges(activeThread.id)
                                .then((res) => {
                                    setStatusNotice(res.summary || "Changes staged.");
                                    return client.refreshDiff(activeThread.id);
                                })
                                .catch((error: unknown) => {
                                    const msg =
                                        error instanceof Error ? error.message : String(error);
                                    setStatusNotice(`Stage failed: ${msg}`);
                                });
                        }
                        return;
                    }
                    const diffFiles = activeDetail?.diff ?? [];
                    if (diffFiles.length > 0 && event.ctrl && !event.alt) {
                        if (event.name === "n") {
                            setSelectedDiffFileIdx((prev) =>
                                prev >= diffFiles.length - 1 ? -1 : prev + 1,
                            );
                            setScrollOffset(0);
                            return;
                        }
                        if (event.name === "p") {
                            setSelectedDiffFileIdx((prev) =>
                                prev <= -1 ? diffFiles.length - 1 : prev - 1,
                            );
                            setScrollOffset(0);
                            return;
                        }
                    }
                }

                // Approvals tab Ctrl+N / Ctrl+P selection
                if (detailTab === "approvals" && allPendingApprovals.length > 0) {
                    if (event.ctrl && !event.alt && event.name === "n") {
                        setSelectedApprovalIdx((prev) => (prev + 1) % allPendingApprovals.length);
                        return;
                    }
                    if (event.ctrl && !event.alt && event.name === "p") {
                        setSelectedApprovalIdx(
                            (prev) =>
                                (prev - 1 + allPendingApprovals.length) %
                                allPendingApprovals.length,
                        );
                        return;
                    }
                }

                // Sidebar Focus Mode
                if (focusArea === "sidebar") {
                    if (event.name === "escape" || event.name === "tab") {
                        setFocusArea("composer");
                        return;
                    }
                    const currentIdx = selectableTreeRows.findIndex(
                        (r) => r.key === sidebarSelectedKey,
                    );
                    if (event.name === "down") {
                        if (selectableTreeRows.length > 0) {
                            const nextIdx =
                                currentIdx === -1
                                    ? 0
                                    : Math.min(selectableTreeRows.length - 1, currentIdx + 1);
                            setSidebarSelectedKey(selectableTreeRows[nextIdx].key);
                        }
                        return;
                    }
                    if (event.name === "up") {
                        if (selectableTreeRows.length > 0) {
                            const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
                            setSidebarSelectedKey(selectableTreeRows[prevIdx].key);
                        }
                        return;
                    }
                    if (event.name === "left" || event.name === "right" || event.name === "space") {
                        const row = currentIdx >= 0 ? selectableTreeRows[currentIdx] : undefined;
                        if (row?.kind === "thread" && row.childCount > 0) {
                            setCollapsedThreadIds((prev) => {
                                const next = new Set(prev);
                                const shouldCollapse =
                                    event.name === "left"
                                        ? true
                                        : event.name === "right"
                                          ? false
                                          : !row.collapsed;
                                if (shouldCollapse) {
                                    next.add(row.threadId);
                                } else {
                                    next.delete(row.threadId);
                                }
                                return next;
                            });
                        }
                        return;
                    }
                    if (event.name === "enter") {
                        const row = currentIdx >= 0 ? selectableTreeRows[currentIdx] : undefined;
                        if (row?.kind === "thread") {
                            client.selectThread(row.threadId);
                            setDetailTab("transcript");
                            setFocusArea("composer");
                        } else if (row?.kind === "project") {
                            const firstThread = selectableThreads.find(
                                (t) => t.projectId === row.projectId,
                            );
                            if (firstThread !== undefined) {
                                client.selectThread(firstThread.threadId);
                                setDetailTab("transcript");
                                setFocusArea("composer");
                            } else {
                                const proj = state.projects[row.projectId];
                                createNewThreadForProject(proj);
                            }
                        }
                        return;
                    }
                    return;
                }

                // Composer Focus Mode
                if (event.name === "escape") {
                    if (activePopupKind !== null) {
                        setPopupDismissedText(composer.text);
                        return;
                    }
                    if (activePendingQuestion !== undefined && composer.text.length === 0) {
                        setStatusNotice("Dismissing question…");
                        void client
                            .answerQuestion(activePendingQuestion.id, { cancelled: true })
                            .then(() => setStatusNotice("Question dismissed."))
                            .catch((error: unknown) => {
                                const msg = error instanceof Error ? error.message : String(error);
                                setStatusNotice(`Dismiss failed: ${msg}`);
                            });
                        return;
                    }
                    if (activeThread !== undefined && isAbortableRunState(activeThread.runState)) {
                        const now = Date.now();
                        if (now - lastEscAbortAtRef.current <= DOUBLE_ESC_ABORT_MS) {
                            lastEscAbortAtRef.current = 0;
                            setStatusNotice("Aborting active run…");
                            void client
                                .abortThread(activeThread.id)
                                .then(() => setStatusNotice("Abort requested."))
                                .catch((error: unknown) => {
                                    const msg =
                                        error instanceof Error ? error.message : String(error);
                                    setStatusNotice(`Abort failed: ${msg}`);
                                });
                        } else {
                            lastEscAbortAtRef.current = now;
                            setStatusNotice("Press Esc again within 1.2s to abort active run.");
                        }
                    }
                    return;
                }

                // Ctrl+G: External $EDITOR
                if (event.ctrl && !event.alt && event.name === "g") {
                    openExternalEditor();
                    return;
                }

                // Slash / @ Mention Popup Navigation
                if (activePopupKind !== null) {
                    const count =
                        activePopupKind === "slash" ? slashSuggestions.length : atFiles.length;
                    if (event.name === "up") {
                        setPopupSelectedIdx((prev) => (prev - 1 + count) % count);
                        return;
                    }
                    if (event.name === "down") {
                        setPopupSelectedIdx((prev) => (prev + 1) % count);
                        return;
                    }
                    if (
                        event.name === "tab" ||
                        (event.name === "enter" && !event.shift && !event.alt)
                    ) {
                        const safeIdx = Math.max(0, Math.min(count - 1, popupSelectedIdx));
                        if (activePopupKind === "slash") {
                            const chosen = slashSuggestions[safeIdx];
                            if (chosen !== undefined) {
                                const exactMatch =
                                    composer.text.trim().toLowerCase() ===
                                    chosen.name.toLowerCase();
                                if (
                                    event.name === "enter" &&
                                    (exactMatch || chosen.argumentHint === undefined)
                                ) {
                                    submitComposerText(chosen.name);
                                } else {
                                    const filled =
                                        chosen.argumentHint !== undefined
                                            ? `${chosen.name} `
                                            : chosen.name;
                                    setComposer((prev) => ({
                                        ...prev,
                                        text: filled,
                                        cursor: splitComposerGraphemes(filled).length,
                                        historyIndex: -1,
                                        savedDraft: "",
                                    }));
                                }
                            }
                            return;
                        }
                        if (activePopupKind === "mention" && atMentionCtx !== null) {
                            const chosenFile = atFiles[safeIdx];
                            if (chosenFile !== undefined) {
                                const graphemes = splitComposerGraphemes(composer.text);
                                const insertion = splitComposerGraphemes(`@${chosenFile} `);
                                const nextGraphemes = [
                                    ...graphemes.slice(0, atMentionCtx.startGrapheme),
                                    ...insertion,
                                    ...graphemes.slice(atMentionCtx.endGrapheme),
                                ];
                                setComposer((prev) => ({
                                    ...prev,
                                    text: nextGraphemes.join(""),
                                    cursor: atMentionCtx.startGrapheme + insertion.length,
                                    historyIndex: -1,
                                    savedDraft: "",
                                }));
                            }
                            return;
                        }
                    }
                }

                // Tab: cycle detail tabs when composer draft is empty
                if (event.name === "tab" && composer.text.length === 0) {
                    setDetailTab((prev) => cycleDetailTab(prev, event.shift));
                    return;
                }

                // Multiline newline insertion: Shift+Enter, Alt+Enter, Ctrl+J
                if (
                    (event.name === "enter" && (event.shift || event.alt)) ||
                    (event.ctrl && !event.alt && event.name === "j")
                ) {
                    setComposer((prev) => composerInsertNewline(prev));
                    return;
                }

                // Enter: jump to thread on Approvals tab if draft empty, otherwise submit
                if (event.name === "enter" && !event.shift && !event.alt && !event.ctrl) {
                    if (
                        composer.text.length === 0 &&
                        detailTab === "approvals" &&
                        topApproval !== undefined
                    ) {
                        client.selectThread(topApproval.threadId);
                        setDetailTab("transcript");
                        setStatusNotice(`Jumped to ${topApproval.threadPath}.`);
                        return;
                    }
                    submitComposerText(composer.text);
                    return;
                }

                // Vertical movement / History recall (or approval inbox navigation when draft empty)
                if (event.name === "up") {
                    if (
                        composer.text.length === 0 &&
                        detailTab === "approvals" &&
                        allPendingApprovals.length > 0
                    ) {
                        setSelectedApprovalIdx(
                            (prev) =>
                                (prev - 1 + allPendingApprovals.length) %
                                allPendingApprovals.length,
                        );
                        return;
                    }
                    setComposer((prev) => {
                        const moved = composerMoveUp(prev);
                        return moved.moved ? moved.state : composerHistoryPrev(prev);
                    });
                    return;
                }
                if (event.name === "down") {
                    if (
                        composer.text.length === 0 &&
                        detailTab === "approvals" &&
                        allPendingApprovals.length > 0
                    ) {
                        setSelectedApprovalIdx((prev) => (prev + 1) % allPendingApprovals.length);
                        return;
                    }
                    setComposer((prev) => {
                        const moved = composerMoveDown(prev);
                        return moved.moved ? moved.state : composerHistoryNext(prev);
                    });
                    return;
                }

                // Horizontal & Readline Editing
                if (event.name === "left") {
                    setComposer((prev) => composerMoveLeft(prev));
                    return;
                }
                if (event.name === "right") {
                    setComposer((prev) => composerMoveRight(prev));
                    return;
                }
                if (event.name === "home" || (event.ctrl && !event.alt && event.name === "a")) {
                    setComposer((prev) => composerMoveLineStart(prev));
                    return;
                }
                if (event.name === "end" || (event.ctrl && !event.alt && event.name === "e")) {
                    setComposer((prev) => composerMoveLineEnd(prev));
                    return;
                }
                if (
                    (event.ctrl && !event.alt && event.name === "w") ||
                    (event.alt && event.name === "backspace")
                ) {
                    setComposer((prev) => composerDeleteWordBackward(prev));
                    return;
                }
                if (event.ctrl && !event.alt && event.name === "u") {
                    setComposer((prev) => composerKillLineBefore(prev));
                    return;
                }
                if (event.name === "backspace") {
                    setComposer((prev) => composerBackspace(prev));
                    return;
                }
                if (
                    event.name === "delete" ||
                    (event.ctrl && !event.alt && event.name === "d" && topApproval === undefined)
                ) {
                    setComposer((prev) => composerDeleteForward(prev));
                    return;
                }
                if (event.name === "space" && !event.ctrl && !event.alt) {
                    setComposer((prev) => composerInsertText(prev, " "));
                    return;
                }
                return;
            }

            // Text events
            if (event.kind === "text") {
                if (overlay?.kind === "palette" || overlay?.kind === "model_picker") {
                    setOverlayQuery((prev) => prev + event.text);
                    return;
                }
                if (
                    overlay?.kind === "help" ||
                    overlay?.kind === "triggers" ||
                    overlay?.kind === "bots"
                ) {
                    if (event.text === "?" || event.text === "q") {
                        setOverlay(null);
                    }
                    return;
                }
                if (focusArea === "sidebar") {
                    const currentIdx = selectableTreeRows.findIndex(
                        (r) => r.key === sidebarSelectedKey,
                    );
                    if (event.text === "j") {
                        if (selectableTreeRows.length > 0) {
                            const nextIdx =
                                currentIdx === -1
                                    ? 0
                                    : Math.min(selectableTreeRows.length - 1, currentIdx + 1);
                            setSidebarSelectedKey(selectableTreeRows[nextIdx].key);
                        }
                        return;
                    }
                    if (event.text === "k") {
                        if (selectableTreeRows.length > 0) {
                            const prevIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
                            setSidebarSelectedKey(selectableTreeRows[prevIdx].key);
                        }
                        return;
                    }
                    if (event.text === "n") {
                        const row = currentIdx >= 0 ? selectableTreeRows[currentIdx] : undefined;
                        const projId = row?.projectId;
                        const proj = projId !== undefined ? state.projects[projId] : undefined;
                        createNewThreadForProject(proj);
                        return;
                    }
                    if (event.text === "h" || event.text === "l" || event.text === " ") {
                        const row = currentIdx >= 0 ? selectableTreeRows[currentIdx] : undefined;
                        if (row?.kind === "thread" && row.childCount > 0) {
                            setCollapsedThreadIds((prev) => {
                                const next = new Set(prev);
                                const shouldCollapse =
                                    event.text === "h"
                                        ? true
                                        : event.text === "l"
                                          ? false
                                          : !row.collapsed;
                                if (shouldCollapse) {
                                    next.add(row.threadId);
                                } else {
                                    next.delete(row.threadId);
                                }
                                return next;
                            });
                        }
                        return;
                    }
                    if (event.text === "?") {
                        setOverlay({ kind: "help" });
                        return;
                    }
                    return;
                }

                // Composer empty-draft quick triggers
                if (composer.text.length === 0) {
                    if (event.text === "?") {
                        setOverlay({ kind: "help" });
                        return;
                    }
                    if (detailTab === "diff") {
                        const diffFiles = activeDetail?.diff ?? [];
                        if (diffFiles.length > 0 && event.text === "]") {
                            setSelectedDiffFileIdx((prev) =>
                                prev >= diffFiles.length - 1 ? -1 : prev + 1,
                            );
                            setScrollOffset(0);
                            return;
                        }
                        if (diffFiles.length > 0 && event.text === "[") {
                            setSelectedDiffFileIdx((prev) =>
                                prev <= -1 ? diffFiles.length - 1 : prev - 1,
                            );
                            setScrollOffset(0);
                            return;
                        }
                    }
                }

                setComposer((prev) => composerInsertText(prev, event.text));
            }
        },
        [
            overlay,
            overlaySelectedIdx,
            paletteItems,
            modelPickerOptions,
            focusArea,
            sidebarOpen,
            sidebarSelectedKey,
            selectableTreeRows,
            selectableThreads,
            composer.text,
            detailTab,
            activeThread,
            activeDetail,
            topApproval,
            allPendingApprovals.length,
            activePopupKind,
            slashSuggestions,
            atFiles,
            atMentionCtx,
            popupSelectedIdx,
            contentHeight,
            state.projects,
            client,
            performQuit,
            toggleMouseMode,
            copyLatestContent,
            resolveApprovalAction,
            createNewThreadForProject,
            openExternalEditor,
            submitComposerText,
            scrollDetailBy,
        ],
    );

    const handleInputEventRef = useRef(handleInputEvent);
    handleInputEventRef.current = handleInputEvent;

    // Attach VtInputParser directly to raw stdin (replaces Ink useInput completely!)
    useEffect(() => {
        const inputStream = stdinProp ?? process.stdin;
        if (!inputStream) {
            return;
        }
        const parser = new VtInputParser();
        let escapeTimer: ReturnType<typeof setTimeout> | null = null;
        let enabledRawMode = false;

        if (inputStream.isTTY && typeof inputStream.setRawMode === "function") {
            if (!inputStream.isRaw) {
                try {
                    inputStream.setRawMode(true);
                    enabledRawMode = true;
                } catch {
                    // ignore non-raw fallback
                }
            }
        }
        if (typeof inputStream.resume === "function") {
            inputStream.resume();
        }

        const onData = (chunk: Buffer | string): void => {
            if (externalEditorOpenRef.current) {
                return;
            }
            if (escapeTimer !== null) {
                clearTimeout(escapeTimer);
                escapeTimer = null;
            }
            const events = parser.feed(chunk);
            for (const ev of events) {
                handleInputEventRef.current(ev);
            }
            if (parser.hasPendingEscape) {
                escapeTimer = setTimeout(() => {
                    escapeTimer = null;
                    for (const ev of parser.flushPendingEscape()) {
                        handleInputEventRef.current(ev);
                    }
                }, BARE_ESCAPE_TIMEOUT_MS);
            }
        };

        inputStream.on("data", onData);
        return () => {
            inputStream.off("data", onData);
            if (escapeTimer !== null) {
                clearTimeout(escapeTimer);
                escapeTimer = null;
            }
            if (
                enabledRawMode &&
                inputStream.isTTY &&
                typeof inputStream.setRawMode === "function"
            ) {
                try {
                    inputStream.setRawMode(false);
                } catch {
                    // ignore restore errors
                }
            }
            if (typeof inputStream.pause === "function") {
                try {
                    inputStream.pause();
                } catch {
                    // ignore pause errors
                }
            }
        };
    }, [stdinProp]);

    // ---- Top Bar Formatting (1-line borderless, strictly budgeted for 80..160+ cols) ----
    const compactTop = columns < 100;
    const connDot = state.connectionState === "connected" ? "●" : "◌";
    const hostTag =
        activeThread?.target.instance && activeThread.target.instance !== "local"
            ? ` [${activeThread.target.instance}]`
            : activeProject?.target.instance && activeProject.target.instance !== "local"
              ? ` [${activeProject.target.instance}]`
              : "";
    const botBreadcrumbPrefix = isBotSessionThread(activeThread) ? "[BOT] " : "";
    const breadcrumb =
        activeThread !== undefined
            ? `${botBreadcrumbPrefix}${activeProject?.name ?? "project"} › ${activeThread.path}${hostTag}`
            : activeProject !== undefined
              ? `${activeProject.name}${hostTag}`
              : "DevShell Harness";
    const friendlyModel = formatFriendlyModelLabel(activeThread, activeDriverEntry);

    const tabPills = DETAIL_TABS.map((tab) => ({
        tab,
        label: tabDisplayLabel(tab, allPendingApprovals.length, compactTop),
    }));
    const tabsWidth =
        tabPills.reduce((sum, item) => sum + stringWidth(item.label) + 2, 0) +
        Math.max(0, tabPills.length - 1);
    const approvalAlertText =
        allPendingApprovals.length > 0 && detailTab !== "approvals"
            ? `!${allPendingApprovals.length}`
            : "";
    const alertWidth = approvalAlertText.length > 0 ? stringWidth(approvalAlertText) + 1 : 0;

    const remainingForLeftAndModel = Math.max(8, columns - tabsWidth - alertWidth - 4);
    const planBadgeWidth =
        activePlanBadge.length > 0 && remainingForLeftAndModel >= 44
            ? stringWidth(activePlanBadge) + 2
            : 0;
    const modelBudget =
        remainingForLeftAndModel - planBadgeWidth >= 36
            ? Math.min(28, Math.floor((remainingForLeftAndModel - planBadgeWidth) * 0.42))
            : 0;
    const breadcrumbBudget = Math.max(
        6,
        remainingForLeftAndModel - planBadgeWidth - (modelBudget > 0 ? modelBudget + 2 : 0),
    );

    // ---- Hairline Divider / Status Notice ----
    const noticeText = statusNotice ?? state.connectionError;
    const dividerLabel = noticeText
        ? ` ${truncateToWidth(noticeText, Math.max(8, columns - 6))} `
        : "";
    const dividerFillCount = Math.max(0, columns - stringWidth(dividerLabel) - 2);
    const dividerLine =
        dividerLabel.length > 0
            ? `──${dividerLabel}${"─".repeat(dividerFillCount)}`
            : "─".repeat(columns);

    // ---- Telemetry Footer ----
    const telemetryFooter = formatTelemetryFooter({
        columns,
        thread: activeThread,
        project: activeProject,
        driver: activeDriverEntry,
        executionMode: activeExecutionMode,
        approvalProfile: activeApprovalProfile,
        toolSurfaceStats: activeDetail?.toolSurfaceStats,
        bots: state.bots,
        planSteps: activePlanSteps,
        activeTriggerCount,
        channelBindingCount: activeChannelBindings.length,
        mouseEnabled,
        inlineMode,
    });

    // ---- Sub-header inside Main Pane ----
    const renderSubHeader = (): React.ReactElement | null => {
        if (!showSubHeader) {
            return null;
        }
        if (detailTab === "diff") {
            const files = activeDetail?.diff ?? [];
            const totalAdd = files.reduce((sum, f) => sum + f.additions, 0);
            const totalDel = files.reduce((sum, f) => sum + f.deletions, 0);
            const filterLabel =
                selectedDiffFileIdx >= 0 && selectedDiffFileIdx < files.length
                    ? `file ${selectedDiffFileIdx + 1}/${files.length}: ${files[selectedDiffFileIdx].path}`
                    : `all ${files.length} file${files.length === 1 ? "" : "s"}`;
            const hint =
                columns >= 95 ? " · [/] ^N/^P file · Alt+S stage · Alt+Y copy" : " · [/] Alt+S";
            const line = truncateToWidth(
                `Diff (${filterLabel}, +${totalAdd} -${totalDel})${hint}`,
                contentWidth,
            );
            return (
                <Text color="cyan" bold wrap="truncate">
                    {line}
                </Text>
            );
        }
        if (detailTab === "approvals") {
            const line = truncateToWidth(
                `Global Approvals (${allPendingApprovals.length}) · ^Y ok · ^R rule · ^S sess · ^D deny · Enter jump`,
                contentWidth,
            );
            return (
                <Text color="yellow" bold wrap="truncate">
                    {line}
                </Text>
            );
        }
        if (detailTab === "transcript" && activePlanSteps.length > 0) {
            const allDone = activePlanSteps.every((step) => step.status === "done");
            const hasBlocked = activePlanSteps.some((step) => step.status === "blocked");
            const scrollSuffix =
                scrollOffset > 0
                    ? ` · ${detailWindow.hasAbove ? "↑" : ""}${detailWindow.hasBelow ? "↓" : ""} ${detailWindow.startIndex + 1}-${detailWindow.endIndex}/${detailWindow.total}`
                    : "";
            const planLine = `${formatPlanProgressLine(activePlanSteps)}${scrollSuffix}`;
            return (
                <Text
                    color={allDone ? "green" : hasBlocked ? "yellow" : "cyan"}
                    bold
                    wrap="truncate"
                >
                    {truncateToWidth(planLine, contentWidth)}
                </Text>
            );
        }
        const scrollText = `${detailWindow.hasAbove ? "↑" : ""}${detailWindow.hasBelow ? "↓" : ""} lines ${detailWindow.startIndex + 1}-${detailWindow.endIndex}/${detailWindow.total} (PgUp/PgDn)`;
        return (
            <Text color="gray" wrap="truncate">
                {truncateToWidth(scrollText, contentWidth)}
            </Text>
        );
    };

    // ---- Overlay Renderer (strictly bounded within mainHeight!) ----
    const renderOverlay = (): React.ReactElement => {
        const innerW = Math.max(16, contentWidth - 2);
        const listBudget = Math.max(1, mainHeight - 3);

        if (overlay?.kind === "triggers") {
            const panelLines = formatTriggersPanelLines(state, activeThread?.id).slice(
                0,
                Math.max(1, mainHeight - 2),
            );
            return (
                <Box flexDirection="column" height={mainHeight} paddingX={1}>
                    <Text bold color="cyan" wrap="truncate">
                        {truncateToWidth(
                            "TRIGGERS & MOUNTED CHANNELS (Esc / Enter / q to close)",
                            innerW,
                        )}
                    </Text>
                    {panelLines.map((line, i) => (
                        <Text
                            key={`trg:${i}`}
                            bold={!line.startsWith(" ")}
                            color={
                                !line.startsWith(" ")
                                    ? "yellow"
                                    : line.trimStart().startsWith("error:")
                                      ? "red"
                                      : line.trimStart().startsWith("●")
                                        ? "green"
                                        : undefined
                            }
                            wrap="truncate"
                        >
                            {truncateToWidth(line, innerW)}
                        </Text>
                    ))}
                </Box>
            );
        }

        if (overlay?.kind === "bots") {
            const panelLines = formatBotsPanelLines(state).slice(0, Math.max(1, mainHeight - 2));
            return (
                <Box flexDirection="column" height={mainHeight} paddingX={1}>
                    <Text bold color="cyan" wrap="truncate">
                        {truncateToWidth(
                            "BOT SESSIONS & GLOBAL CHANNELS (Esc / Enter / q to close)",
                            innerW,
                        )}
                    </Text>
                    {panelLines.map((line, i) => (
                        <Text
                            key={`bot:${i}`}
                            bold={!line.startsWith(" ")}
                            color={
                                !line.startsWith(" ")
                                    ? "yellow"
                                    : line.trimStart().startsWith("✗")
                                      ? "red"
                                      : line.trimStart().startsWith("●")
                                        ? "green"
                                        : undefined
                            }
                            wrap="truncate"
                        >
                            {truncateToWidth(line, innerW)}
                        </Text>
                    ))}
                </Box>
            );
        }

        if (overlay?.kind === "help") {
            const helpLines = [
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
                "  Slash commands  /model /mode /approval /new /compact /fork /clear /rollback /bots /triggers /host /quit",
            ].slice(0, mainHeight - 2);
            return (
                <Box flexDirection="column" height={mainHeight} paddingX={1}>
                    <Text bold color="cyan" wrap="truncate">
                        {truncateToWidth("HELP — KEYBOARD SHORTCUTS (Esc to close)", innerW)}
                    </Text>
                    {helpLines.map((line, i) => (
                        <Text
                            key={`help:${i}`}
                            bold={!line.startsWith(" ")}
                            color={!line.startsWith(" ") ? "yellow" : undefined}
                            wrap="truncate"
                        >
                            {truncateToWidth(line, innerW)}
                        </Text>
                    ))}
                </Box>
            );
        }

        if (overlay?.kind === "model_picker") {
            const safeIdx = Math.max(
                0,
                Math.min(modelPickerOptions.length - 1, overlaySelectedIdx),
            );
            const start = Math.max(
                0,
                Math.min(
                    Math.max(0, modelPickerOptions.length - listBudget),
                    safeIdx - Math.floor(listBudget / 2),
                ),
            );
            const slice = modelPickerOptions.slice(start, start + listBudget);
            return (
                <Box flexDirection="column" height={mainHeight} paddingX={1}>
                    <Text bold color="cyan" wrap="truncate">
                        {truncateToWidth(
                            `MODEL & DRIVER PICKER (${modelPickerOptions.length}) · ↑↓ select · Enter apply · Esc close`,
                            innerW,
                        )}
                    </Text>
                    <Text color="green" wrap="truncate">
                        {truncateToWidth(`Filter: ${overlayQuery || "(type to filter)"}`, innerW)}
                    </Text>
                    {slice.length === 0 ? (
                        <Text color="gray" wrap="truncate">
                            No matching enabled drivers or models.
                        </Text>
                    ) : (
                        slice.map((opt, idx) => {
                            const absIdx = start + idx;
                            const sel = absIdx === safeIdx;
                            const star = opt.isFavorite ? "★ " : "  ";
                            const cur = opt.isCurrent ? " [active]" : "";
                            const ctx =
                                opt.contextWindow !== undefined
                                    ? ` · ${formatCompactTokenCount(opt.contextWindow)}`
                                    : "";
                            const quota = opt.quotaSummary ? ` · ${opt.quotaSummary}` : "";
                            const status = opt.available ? "" : " (unavailable)";
                            const rowText = truncateToWidth(
                                `${sel ? "❯" : " "} ${star}${opt.modelLabel} — ${opt.driverName}${ctx}${quota}${cur}${status}`,
                                innerW,
                            );
                            return (
                                <Text
                                    key={opt.key}
                                    bold={sel || opt.isCurrent}
                                    inverse={sel}
                                    color={sel ? "cyan" : opt.available ? undefined : "gray"}
                                    wrap="truncate"
                                >
                                    {rowText}
                                </Text>
                            );
                        })
                    )}
                </Box>
            );
        }

        // Command & Thread Palette
        const safeIdx = Math.max(0, Math.min(paletteItems.length - 1, overlaySelectedIdx));
        const start = Math.max(
            0,
            Math.min(
                Math.max(0, paletteItems.length - listBudget),
                safeIdx - Math.floor(listBudget / 2),
            ),
        );
        const slice = paletteItems.slice(start, start + listBudget);
        return (
            <Box flexDirection="column" height={mainHeight} paddingX={1}>
                <Text bold color="cyan" wrap="truncate">
                    {truncateToWidth(
                        `COMMAND & THREAD PALETTE (${paletteItems.length}) · ↑↓ select · Enter run · Esc close`,
                        innerW,
                    )}
                </Text>
                <Text color="green" wrap="truncate">
                    {truncateToWidth(
                        `Search: ${overlayQuery || "(type action or thread…)"}`,
                        innerW,
                    )}
                </Text>
                {slice.length === 0 ? (
                    <Text color="gray" wrap="truncate">
                        No matching commands or threads.
                    </Text>
                ) : (
                    slice.map((item, idx) => {
                        const absIdx = start + idx;
                        const sel = absIdx === safeIdx;
                        const tag = item.category === "action" ? "⌘" : "↳";
                        const rowText = truncateToWidth(
                            `${sel ? "❯" : " "} ${tag} ${item.label} — ${item.detail}`,
                            innerW,
                        );
                        return (
                            <Text
                                key={item.key}
                                bold={sel}
                                inverse={sel}
                                color={
                                    sel ? "cyan" : item.category === "action" ? "yellow" : undefined
                                }
                                wrap="truncate"
                            >
                                {rowText}
                            </Text>
                        );
                    })
                )}
            </Box>
        );
    };

    // ---- Popup Renderer (/ slash or @ mention above composer) ----
    const renderComposerPopup = (): React.ReactElement | null => {
        if (activePopupKind === null || popupItemsCount === 0) {
            return null;
        }
        const innerW = Math.max(12, columns - 2);
        if (activePopupKind === "slash") {
            const safeIdx = Math.max(0, Math.min(slashSuggestions.length - 1, popupSelectedIdx));
            const start = Math.max(
                0,
                Math.min(
                    Math.max(0, slashSuggestions.length - popupItemsCount),
                    safeIdx - Math.floor(popupItemsCount / 2),
                ),
            );
            const slice = slashSuggestions.slice(start, start + popupItemsCount);
            return (
                <Box flexDirection="column" paddingX={1} height={popupRows}>
                    <Text color="cyan" bold wrap="truncate">
                        {truncateToWidth(
                            `Commands (${slashSuggestions.length}) · Tab complete · Enter run · Esc close`,
                            innerW,
                        )}
                    </Text>
                    {slice.map((cmd, idx) => {
                        const sel = start + idx === safeIdx;
                        const hint = cmd.argumentHint ? ` ${cmd.argumentHint}` : "";
                        const src = cmd.source !== "builtin" ? ` [${cmd.source}]` : "";
                        return (
                            <Text
                                key={cmd.name}
                                inverse={sel}
                                bold={sel}
                                color={sel ? "cyan" : undefined}
                                wrap="truncate"
                            >
                                {truncateToWidth(
                                    `${sel ? "❯" : " "} ${cmd.name}${hint} — ${cmd.description}${src}`,
                                    innerW,
                                )}
                            </Text>
                        );
                    })}
                </Box>
            );
        }

        const safeIdx = Math.max(0, Math.min(atFiles.length - 1, popupSelectedIdx));
        const start = Math.max(
            0,
            Math.min(
                Math.max(0, atFiles.length - popupItemsCount),
                safeIdx - Math.floor(popupItemsCount / 2),
            ),
        );
        const slice = atFiles.slice(start, start + popupItemsCount);
        return (
            <Box flexDirection="column" paddingX={1} height={popupRows}>
                <Text color="cyan" bold wrap="truncate">
                    {truncateToWidth(
                        `Files matching @${atMentionCtx?.query ?? ""} (${atFiles.length}) · Tab/Enter insert · Esc close`,
                        innerW,
                    )}
                </Text>
                {slice.map((filePath, idx) => {
                    const sel = start + idx === safeIdx;
                    return (
                        <Text
                            key={filePath}
                            inverse={sel}
                            bold={sel}
                            color={sel ? "cyan" : undefined}
                            wrap="truncate"
                        >
                            {truncateToWidth(`${sel ? "❯" : " "} @${filePath}`, innerW)}
                        </Text>
                    );
                })}
            </Box>
        );
    };

    // ---- Inline Approval Banner (compact 2 lines, safe Ctrl+Y/R/S/D bindings) ----
    const renderInlineApprovalBanner = (): React.ReactElement | null => {
        if (!showInlineApprovalBanner || activePendingApprovals.length === 0) {
            return null;
        }
        const pending = activePendingApprovals[0];
        const preview = formatApprovalInputPreview(pending.input, Math.max(20, contentWidth - 28));
        const headline = preview.length > 0 ? `${pending.summary} · ${preview}` : pending.summary;
        const ruleHint =
            pending.suggestedRule !== undefined ? ` · ^R ${pending.suggestedRule.label}` : "";
        const actionsLine =
            contentWidth >= 60
                ? `┃ Ctrl+Y Approve${ruleHint} · Ctrl+S Session · Ctrl+D Deny`
                : `┃ ^Y Approve${pending.suggestedRule ? " · ^R Rule" : ""} · ^S Sess · ^D Deny`;
        return (
            <Box flexDirection="column" height={2}>
                <Text color="yellow" bold wrap="truncate">
                    {truncateToWidth(
                        `┃ ! APPROVAL [${pending.source}:${pending.toolName}] ${headline}`,
                        contentWidth,
                    )}
                </Text>
                <Text color="yellow" wrap="truncate">
                    {truncateToWidth(actionsLine, contentWidth)}
                </Text>
            </Box>
        );
    };

    // ---- Inline Question Banner (compact 2-3 lines in cyan above composer) ----
    const renderInlineQuestionBanner = (): React.ReactElement | null => {
        if (!showInlineQuestionBanner || activePendingQuestion === undefined) {
            return null;
        }
        const options = activePendingQuestion.options ?? [];
        const hasOptions = options.length > 0;
        const headerPrefix =
            activePendingQuestion.header !== undefined && activePendingQuestion.header.length > 0
                ? `[${activePendingQuestion.header}] `
                : "";
        const promptLine = `┃ ? QUESTION ${headerPrefix}${activePendingQuestion.prompt.replace(/\s+/gu, " ").trim()}`;
        const optionsLine = hasOptions
            ? `┃ ${options.map((opt, idx) => `[${idx + 1}] ${opt.label}`).join("  ")}`
            : undefined;
        const hintLine = hasOptions
            ? activePendingQuestion.multiSelect === true
                ? `┃ Enter numbers (e.g. 1,2)${activePendingQuestion.allowFreeText !== false ? " or custom reply" : ""} · /cancel or Esc to dismiss`
                : `┃ Enter number${activePendingQuestion.allowFreeText !== false ? " or custom reply" : ""} · /cancel or Esc to dismiss`
            : "┃ Type answer and press Enter · /cancel or Esc to dismiss";
        return (
            <Box flexDirection="column" height={inlineQuestionBannerRows}>
                <Text color="cyan" bold wrap="truncate">
                    {truncateToWidth(promptLine, contentWidth)}
                </Text>
                {optionsLine !== undefined ? (
                    <Text color="cyan" wrap="truncate">
                        {truncateToWidth(optionsLine, contentWidth)}
                    </Text>
                ) : null}
                <Text color="cyan" wrap="truncate">
                    {truncateToWidth(hintLine, contentWidth)}
                </Text>
            </Box>
        );
    };

    const composerIndent = " ".repeat(promptPrefixWidth);

    return (
        <Box flexDirection="column" width={columns} height={rows}>
            {/* Row 1: 1-line Borderless Top Bar */}
            <Box justifyContent="space-between" width={columns} height={1} paddingX={1}>
                <Box gap={1}>
                    <Text color={connectionGlyphColor(state.connectionState)}>{connDot}</Text>
                    <Text bold wrap="truncate">
                        {truncateToWidth(breadcrumb, breadcrumbBudget)}
                    </Text>
                    {modelBudget > 0 ? (
                        <Text color="magenta" wrap="truncate">
                            {truncateToWidth(friendlyModel, modelBudget)}
                        </Text>
                    ) : null}
                    {planBadgeWidth > 0 ? (
                        <Text
                            bold
                            color={
                                activePlanSteps.every((step) => step.status === "done")
                                    ? "green"
                                    : activePlanSteps.some((step) => step.status === "blocked")
                                      ? "yellow"
                                      : "cyan"
                            }
                            wrap="truncate"
                        >
                            {activePlanBadge}
                        </Text>
                    ) : null}
                </Box>
                <Box gap={1}>
                    {approvalAlertText.length > 0 ? (
                        <Text bold color="yellow">
                            {approvalAlertText}
                        </Text>
                    ) : null}
                    {tabPills.map(({ tab, label }) => {
                        const active = tab === detailTab && overlay === null;
                        return (
                            <Text
                                key={tab}
                                bold={active}
                                inverse={active}
                                color={active ? "cyan" : "gray"}
                            >
                                {` ${label} `}
                            </Text>
                        );
                    })}
                </Box>
            </Box>

            {/* Main Body: Optional Sidebar + Main Content Pane */}
            <Box flexDirection="row" width={columns} height={mainHeight}>
                {sidebarOpen ? (
                    <Box
                        flexDirection="column"
                        width={sidebarWidth}
                        height={mainHeight}
                        borderStyle="single"
                        borderTop={false}
                        borderBottom={false}
                        borderLeft={false}
                        borderColor={focusArea === "sidebar" ? "cyan" : "gray"}
                        paddingLeft={1}
                        paddingRight={1}
                    >
                        <Text
                            bold
                            color={focusArea === "sidebar" ? "cyan" : "gray"}
                            wrap="truncate"
                        >
                            {truncateToWidth(
                                focusArea === "sidebar"
                                    ? `TREE (${selectableThreads.length}) · n new`
                                    : `PROJECTS (${selectableThreads.length})`,
                                sidebarInnerWidth,
                            )}
                        </Text>
                        {treeRows.length === 0 ? (
                            <Text color="gray" wrap="truncate">
                                {truncateToWidth("No projects", sidebarInnerWidth)}
                            </Text>
                        ) : (
                            <>
                                {showTreeAbove ? (
                                    <Text color="gray" wrap="truncate">
                                        {truncateToWidth("↑ more", sidebarInnerWidth)}
                                    </Text>
                                ) : null}
                                {treeWindow.rows.map((row) =>
                                    renderSidebarTreeRow(
                                        row,
                                        sidebarInnerWidth,
                                        row.key === sidebarSelectedKey,
                                        focusArea === "sidebar",
                                    ),
                                )}
                                {showTreeBelow ? (
                                    <Text color="gray" wrap="truncate">
                                        {truncateToWidth("↓ more", sidebarInnerWidth)}
                                    </Text>
                                ) : null}
                            </>
                        )}
                    </Box>
                ) : null}

                {overlay !== null ? (
                    <Box
                        flexDirection="column"
                        flexGrow={1}
                        width={mainPaneWidth}
                        height={mainHeight}
                    >
                        {renderOverlay()}
                    </Box>
                ) : (
                    <Box
                        flexDirection="column"
                        flexGrow={1}
                        width={mainPaneWidth}
                        height={mainHeight}
                        paddingX={1}
                        justifyContent="space-between"
                    >
                        <Box flexDirection="column">
                            {renderSubHeader()}
                            {detailWindow.items.map((line) => (
                                <Text
                                    key={line.key}
                                    bold={line.bold}
                                    color={line.preformatted ? undefined : toneColor(line.tone)}
                                    wrap="truncate"
                                >
                                    {line.text}
                                </Text>
                            ))}
                        </Box>
                        <Box flexDirection="column">
                            {renderInlineApprovalBanner()}
                            {renderInlineQuestionBanner()}
                        </Box>
                    </Box>
                )}
            </Box>

            {/* Optional Slash / @Mention Popup */}
            {renderComposerPopup()}

            {/* 1-line Hairline Divider / Status Notice */}
            <Box width={columns} height={1}>
                <Text
                    color={
                        state.connectionError !== undefined
                            ? "red"
                            : statusNotice !== undefined
                              ? "yellow"
                              : "gray"
                    }
                    wrap="truncate"
                >
                    {dividerLine}
                </Text>
            </Box>

            {/* Multiline Prompt-First Composer (1..5 rows) */}
            <Box flexDirection="column" width={columns} height={composerVisibleRows}>
                {composerLayout.lines.map((lineText, idx) => {
                    const isFirst = idx === 0;
                    const prefix = isFirst ? promptPrefix : composerIndent;
                    const showPlaceholder =
                        isFirst &&
                        composer.text.length === 0 &&
                        focusArea === "composer" &&
                        overlay === null;
                    return (
                        <Box key={`cmp:${idx}`} width={columns} height={1}>
                            <Text bold={isFirst} color={focusArea === "composer" ? "cyan" : "gray"}>
                                {prefix}
                            </Text>
                            {showPlaceholder ? (
                                <Text color="gray" wrap="truncate">
                                    {truncateToWidth(
                                        activePendingQuestion !== undefined
                                            ? activePendingQuestion.options &&
                                              activePendingQuestion.options.length > 0
                                                ? "Enter option number or custom reply (/cancel or Esc to dismiss)…"
                                                : "Type answer and press Enter (/cancel or Esc to dismiss)…"
                                            : "Message agent, / for commands, @ for files, Ctrl+K palette…",
                                        composerInnerWidth,
                                    )}
                                </Text>
                            ) : (
                                <Text wrap="truncate">{lineText}</Text>
                            )}
                        </Box>
                    );
                })}
            </Box>

            {/* 1-line DeepSeek Telemetry Footer */}
            <Box width={columns} height={1} paddingX={1}>
                <Text color="gray" wrap="truncate">
                    {telemetryFooter}
                </Text>
            </Box>
        </Box>
    );
}
