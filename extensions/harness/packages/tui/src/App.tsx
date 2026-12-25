import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import stringWidth from "string-width";
import type {
    ApprovalProfile,
    ApprovalRecord,
    DiffFileRecord,
    InteractMode,
    MemoryRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    ConnectionState,
    HarnessClient,
    HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import {
    APPROVAL_DECISION_PAST_TENSE,
    DETAIL_TABS,
    buildTreeRows,
    computeDetailScrollWindow,
    computeTreeWindow,
    deleteLastGrapheme,
    formatApprovalInputPreview,
    formatStepLine,
    formatThreadContextSummary,
    getAllPendingApprovals,
    getPendingApprovalsForThread,
    getSelectableThreadRows,
    getVisibleMemories,
    isAbortableRunState,
    isReadOnlyThread,
    resolveKeyAction,
    truncateHeadToWidth,
    truncateToWidth,
    wrapLinesToWidth,
    type DetailTab,
    type StepTone,
    type TreeRow,
    type TuiMode,
} from "./ViewModel.js";

export interface HarnessTuiAppProps {
    readonly client: HarnessClient;
    readonly initialThreadId?: string;
    readonly onQuit?: () => void;
}

interface DisplayLine {
    readonly key: string;
    readonly text: string;
    readonly tone: StepTone;
    readonly bold?: boolean;
}

function connectionColor(connectionState: ConnectionState): string {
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

function resolveSendMode(state: HarnessClientState, activeThread?: ThreadRecord): InteractMode {
    if (activeThread === undefined || !isAbortableRunState(activeThread.runState)) {
        return "followUp";
    }
    const driverEntry = state.drivers.find(
        (entry) => entry.config.id === activeThread.driverInstanceId,
    );
    return driverEntry?.capabilities.steer === true ? "steer" : "followUp";
}

function formatReadOnlyNotice(thread: Pick<ThreadRecord, "lifecycle">): string {
    return thread.lifecycle === "archived"
        ? "Thread is archived (read-only)."
        : "Thread is terminated (read-only).";
}

function formatComposeInputLine(sendMode: InteractMode, draft: string, maxWidth: number): string {
    const prefix = `[${sendMode}] > `;
    const suffix = "_";
    const full = `${prefix}${draft}${suffix}`;
    if (stringWidth(full) <= maxWidth) {
        return full;
    }
    const chromeWidth = stringWidth(prefix) + stringWidth(suffix);
    if (maxWidth <= chromeWidth + 1) {
        return truncateHeadToWidth(full, maxWidth);
    }
    const draftBudget = maxWidth - chromeWidth;
    return `${prefix}${truncateHeadToWidth(draft, draftBudget)}${suffix}`;
}

function approvalProfileColor(profile: ApprovalProfile): string {
    switch (profile) {
        case "plan":
            return "blue";
        case "supervised":
            return "yellow";
        case "workspace-auto":
            return "green";
        case "full-auto":
            return "red";
    }
}

function renderTreeRow(row: TreeRow, width: number): React.ReactElement {
    if (row.kind === "project") {
        const badge = row.pendingApprovalCount > 0 ? ` [!${row.pendingApprovalCount}]` : "";
        const label = truncateToWidth(`▸ ${row.name} (${row.threadCount})${badge}`, width);
        return (
            <Text key={row.key} bold color="blue" wrap="truncate">
                {label}
            </Text>
        );
    }

    const indent = "  ".repeat(row.depth);
    const cursor = row.selected ? ">" : " ";
    const foldIndicator =
        row.childCount > 0 ? ` [${row.collapsed ? "▸" : "▾"} ${row.childCount}]` : "";
    const approvalSuffix = row.pendingApprovalCount > 0 ? ` [!${row.pendingApprovalCount}]` : "";
    const text = truncateToWidth(
        `${cursor}${indent}${row.statusGlyph} ${row.label}${foldIndicator} ${row.driverTag}${approvalSuffix}`,
        width,
    );
    const color = row.selected
        ? "cyan"
        : row.pendingApprovalCount > 0
          ? "yellow"
          : row.runState === "failed"
            ? "red"
            : row.lifecycle === "terminated" || row.lifecycle === "archived"
              ? "gray"
              : undefined;
    return (
        <Text key={row.key} bold={row.selected} color={color} wrap="truncate">
            {text}
        </Text>
    );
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
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (activeThread === undefined) {
        if (initialThreadId !== undefined && state.shellHydrated) {
            pushWrappedLines(
                result,
                "missing-initial",
                [`Thread "${initialThreadId}" not found. Use j/k or ↑/↓ to select a thread.`],
                width,
                "warning",
            );
            return result;
        }
        pushWrappedLines(
            result,
            "no-thread",
            ["No thread selected. Use j/k or Up/Down to pick a thread."],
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
            [`Thread ${activeThread.path} has no steps yet. Press i or Enter to send a message.`],
            width,
            "muted",
        );
        return result;
    }

    const bodyWidth = Math.max(1, width - 2);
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
        const formatted = formatStepLine(item);
        if (
            item.kind === "user_message" ||
            item.kind === "assistant_message" ||
            item.kind === "thinking" ||
            item.kind === "system_notice"
        ) {
            if (item.text.includes("\n")) {
                pushWrappedLines(
                    result,
                    `${item.id}:hdr`,
                    [`${formatted.prefix} ${formatted.header}`],
                    width,
                    formatted.tone,
                    item.kind !== "thinking",
                );
                const bodyWrapped = wrapLinesToWidth(item.text.split(/\r?\n/u), bodyWidth);
                for (let i = 0; i < bodyWrapped.length; i += 1) {
                    result.push({
                        key: `${item.id}:body:${i}`,
                        text: bodyWrapped[i].length > 0 ? `  ${bodyWrapped[i]}` : "",
                        tone: formatted.tone,
                    });
                }
            } else {
                const singleText = item.text.trim();
                const fullLine =
                    singleText.length > 0
                        ? `${formatted.prefix} ${formatted.header} ${singleText}`
                        : `${formatted.prefix} ${formatted.header}`;
                pushWrappedLines(result, item.id, [fullLine], width, formatted.tone);
            }
        } else if (item.kind === "tool_call") {
            pushWrappedLines(result, item.id, [formatted.line], width, formatted.tone);
            if (item.error !== undefined && item.error.includes("\n")) {
                const errWrapped = wrapLinesToWidth(item.error.split(/\r?\n/u), bodyWidth);
                for (let i = 0; i < errWrapped.length; i += 1) {
                    result.push({
                        key: `${item.id}:err:${i}`,
                        text: `  ${errWrapped[i]}`,
                        tone: "error",
                    });
                }
            }
        } else {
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

function buildApprovalsLines(
    activeApprovals: readonly ApprovalRecord[],
    allApprovals: readonly ApprovalRecord[],
    activeThread: ThreadRecord | undefined,
    width: number,
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (allApprovals.length === 0) {
        pushWrappedLines(
            result,
            "no-approvals",
            ["No pending approvals across any thread."],
            width,
            "success",
        );
        return result;
    }

    if (activeThread !== undefined) {
        pushWrappedLines(
            result,
            "active-hdr",
            [`Active thread (${activeThread.path}): ${activeApprovals.length} pending`],
            width,
            "warning",
            true,
        );
        for (const approval of activeApprovals) {
            const inputPreview = formatApprovalInputPreview(approval.input, 120);
            const detail =
                inputPreview.length > 0
                    ? `${approval.summary} · ${inputPreview}`
                    : approval.summary;
            pushWrappedLines(
                result,
                approval.id,
                [`! [${approval.source}] ${approval.toolName} — ${detail}`],
                width,
                "warning",
            );
        }
    }

    const otherApprovals = allApprovals.filter(
        (approval) => approval.threadId !== activeThread?.id,
    );
    if (otherApprovals.length > 0) {
        pushWrappedLines(
            result,
            "other-hdr",
            [`Other threads: ${otherApprovals.length} pending`],
            width,
            "muted",
            true,
        );
        for (const approval of otherApprovals) {
            const inputPreview = formatApprovalInputPreview(approval.input, 100);
            const detail =
                inputPreview.length > 0
                    ? `${approval.summary} · ${inputPreview}`
                    : approval.summary;
            pushWrappedLines(
                result,
                approval.id,
                [`  ${approval.threadPath} [${approval.source}] ${approval.toolName} — ${detail}`],
                width,
                "muted",
            );
        }
    }

    return result;
}

function buildMemoryLines(
    memories: readonly MemoryRecord[],
    loading: boolean,
    width: number,
): DisplayLine[] {
    const result: DisplayLine[] = [];
    if (loading && memories.length === 0) {
        pushWrappedLines(result, "loading-mem", ["Loading shared memories…"], width, "muted");
        return result;
    }
    if (memories.length === 0) {
        pushWrappedLines(
            result,
            "no-mem",
            ["No memories recorded for this scope."],
            width,
            "muted",
        );
        return result;
    }

    for (const memory of memories) {
        const summary = `[${memory.scope}] ${memory.key}: ${memory.title} — ${memory.content.replace(/\s+/gu, " ").trim()}`;
        pushWrappedLines(result, memory.id, [summary], width, "default");
    }
    return result;
}

function diffPatchLineTone(line: string): StepTone {
    if (line.startsWith("+++") || line.startsWith("---")) {
        return "muted";
    }
    if (line.startsWith("@@")) {
        return "accent";
    }
    if (line.startsWith("+")) {
        return "success";
    }
    if (line.startsWith("-")) {
        return "error";
    }
    return "default";
}

function buildDiffLines(
    files: readonly DiffFileRecord[],
    commentCount: number,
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

    const totalAdd = files.reduce((sum, file) => sum + file.additions, 0);
    const totalDel = files.reduce((sum, file) => sum + file.deletions, 0);
    pushWrappedLines(
        result,
        "diff-summary",
        [
            `${files.length} file${files.length === 1 ? "" : "s"} (+${totalAdd} -${totalDel}) · ${commentCount} comment${commentCount === 1 ? "" : "s"}`,
        ],
        width,
        "accent",
        true,
    );

    for (const file of files) {
        const fileTone: StepTone =
            file.status === "deleted" ? "error" : file.status === "added" ? "success" : "warning";
        pushWrappedLines(
            result,
            `file:${file.path}`,
            [
                `[${file.status[0]?.toUpperCase() ?? "M"}] ${file.path} (+${file.additions} -${file.deletions})`,
            ],
            width,
            fileTone,
            true,
        );

        if (file.patch.trim().length > 0) {
            const patchLines = file.patch.split(/\r?\n/u);
            for (let i = 0; i < patchLines.length; i += 1) {
                const patchLine = patchLines[i];
                pushWrappedLines(
                    result,
                    `patch:${file.path}:${i}`,
                    [patchLine],
                    width,
                    diffPatchLineTone(patchLine),
                );
            }
        }
    }

    return result;
}

export function HarnessTuiApp({
    client,
    initialThreadId,
    onQuit,
}: HarnessTuiAppProps): React.ReactElement {
    const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
    const { exit } = useApp();
    const { stdout } = useStdout();

    const [dimensions, setDimensions] = useState(() => ({
        columns: stdout.columns ?? 100,
        rows: stdout.rows ?? 30,
    }));
    const [mode, setMode] = useState<TuiMode>("browse");
    const [detailTab, setDetailTab] = useState<DetailTab>("transcript");
    const [draft, setDraft] = useState("");
    const [scrollOffset, setScrollOffset] = useState(0);
    const [collapsedThreadIds, setCollapsedThreadIds] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [statusNotice, setStatusNotice] = useState<string | undefined>(undefined);
    const [loadingMemories, setLoadingMemories] = useState(false);

    const initialSelectedRef = useRef(false);
    const missingInitialThreadNotifiedRef = useRef(false);

    useEffect(() => {
        const handleResize = (): void => {
            setDimensions({
                columns: stdout.columns ?? 100,
                rows: stdout.rows ?? 30,
            });
        };
        handleResize();
        stdout.on("resize", handleResize);
        return () => {
            stdout.off("resize", handleResize);
        };
    }, [stdout]);

    const { columns, rows } = dimensions;
    const leftWidth = Math.max(22, Math.min(38, Math.floor(columns * 0.34)));
    const rightOuterWidth = Math.max(24, columns - leftWidth);
    const leftInnerWidth = Math.max(12, leftWidth - 4);
    const rightInnerWidth = Math.max(16, rightOuterWidth - 4);
    const approvalInnerWidth = Math.max(12, rightInnerWidth - 4);
    const bodyHeight = Math.max(6, rows - 9);

    const treeRows = useMemo(
        () => buildTreeRows(state, collapsedThreadIds),
        [state, collapsedThreadIds],
    );
    const selectableThreads = useMemo(() => getSelectableThreadRows(treeRows), [treeRows]);

    const activeThread =
        state.activeThreadId !== undefined ? state.threads[state.activeThreadId] : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;
    const activeProjectId = activeThread?.projectId;
    const activeProject =
        activeProjectId !== undefined ? state.projects[activeProjectId] : undefined;
    const activeApprovalProfile =
        activeThread?.approvalProfile ?? activeProject?.defaultApprovalProfile;

    const activePendingApprovals = useMemo(
        () => getPendingApprovalsForThread(state, state.activeThreadId),
        [state],
    );
    const allPendingApprovals = useMemo(() => getAllPendingApprovals(state), [state]);
    const topApproval = activePendingApprovals[0];

    const visibleMemories = useMemo(
        () => getVisibleMemories(Object.values(state.memories), activeThread),
        [state.memories, activeThread],
    );

    const contentLines = Math.max(2, bodyHeight - (topApproval !== undefined ? 6 : 2));
    const detailAnchor: "bottom" | "top" = detailTab === "transcript" ? "bottom" : "top";

    const detailLines = useMemo(() => {
        switch (detailTab) {
            case "transcript":
                return buildTranscriptLines(state, activeThread, rightInnerWidth, initialThreadId);
            case "approvals":
                return buildApprovalsLines(
                    activePendingApprovals,
                    allPendingApprovals,
                    activeThread,
                    rightInnerWidth,
                );
            case "memory":
                return buildMemoryLines(visibleMemories, loadingMemories, rightInnerWidth);
            case "diff":
                return buildDiffLines(
                    activeDetail?.diff ?? [],
                    activeDetail?.diffComments.length ?? 0,
                    activeThread,
                    rightInnerWidth,
                );
        }
    }, [
        detailTab,
        state,
        activeThread,
        rightInnerWidth,
        initialThreadId,
        activePendingApprovals,
        allPendingApprovals,
        visibleMemories,
        loadingMemories,
        activeDetail,
    ]);

    const detailWindow = useMemo(
        () => computeDetailScrollWindow(detailLines, contentLines, scrollOffset, detailAnchor),
        [detailLines, contentLines, scrollOffset, detailAnchor],
    );

    // Compute scrollable left-pane tree window with space reserved for ↑/↓ more indicators.
    const treeAvailableLines = Math.max(1, bodyHeight - 1);
    const treeWindow = useMemo(() => {
        if (treeRows.length <= treeAvailableLines) {
            return computeTreeWindow(treeRows, state.activeThreadId, treeAvailableLines);
        }
        const probe = computeTreeWindow(treeRows, state.activeThreadId, treeAvailableLines);
        const probeIndicators = (probe.hasAbove ? 1 : 0) + (probe.hasBelow ? 1 : 0);
        const adjustedBudget = Math.max(1, treeAvailableLines - probeIndicators);
        const refined = computeTreeWindow(treeRows, state.activeThreadId, adjustedBudget);
        const refinedIndicators = (refined.hasAbove ? 1 : 0) + (refined.hasBelow ? 1 : 0);
        if (refinedIndicators > probeIndicators && adjustedBudget > 1) {
            return computeTreeWindow(
                treeRows,
                state.activeThreadId,
                Math.max(1, treeAvailableLines - refinedIndicators),
            );
        }
        return refined;
    }, [treeRows, state.activeThreadId, treeAvailableLines]);

    const showTreeAbove = treeWindow.hasAbove && treeAvailableLines >= 2;
    const showTreeBelow = treeWindow.hasBelow && treeAvailableLines >= (showTreeAbove ? 3 : 2);

    // Reset detail scroll offset whenever active thread or tab changes.
    useEffect(() => {
        setScrollOffset(0);
    }, [state.activeThreadId, detailTab]);

    // Clamp scroll offset whenever content shrinks (e.g., rollback, clear, or resize).
    useEffect(() => {
        if (scrollOffset > detailWindow.maxOffset) {
            setScrollOffset(detailWindow.maxOffset);
        }
    }, [scrollOffset, detailWindow.maxOffset]);

    // Auto-select initial thread (by ID or canonical path) or first available thread.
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
                        `Thread "${initialThreadId}" not found. Use j/k or ↑/↓ to select a thread.`,
                    );
                }
            }
            return;
        }
        if (selectableThreads.length > 0) {
            client.selectThread(selectableThreads[0].threadId);
        }
    }, [client, initialThreadId, selectableThreads, state.activeThreadId, state.shellHydrated]);

    // Refresh memories directly into client state (single source of truth) when viewing memory tab.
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

    useInput((input, key) => {
        if (mode === "compose") {
            if (key.ctrl && input === "c") {
                onQuit?.();
                exit();
                return;
            }
            if (key.escape) {
                setDraft("");
                setMode("browse");
                return;
            }
            if (key.return) {
                const message = draft.trim();
                setDraft("");
                setMode("browse");
                if (message.length === 0) {
                    return;
                }
                if (state.activeThreadId === undefined) {
                    setStatusNotice("Select a thread before sending a message.");
                    return;
                }
                if (activeThread !== undefined && isReadOnlyThread(activeThread)) {
                    setStatusNotice(formatReadOnlyNotice(activeThread));
                    return;
                }
                const sendMode = resolveSendMode(state, activeThread);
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
                return;
            }
            if (key.backspace || key.delete) {
                setDraft((prev) => deleteLastGrapheme(prev));
                return;
            }
            if (!key.ctrl && !key.meta && input.length > 0) {
                setDraft((prev) => prev + input);
            }
            return;
        }

        const action = resolveKeyAction(
            {
                input,
                upArrow: key.upArrow,
                downArrow: key.downArrow,
                pageUp: key.pageUp,
                pageDown: key.pageDown,
                return: key.return,
                escape: key.escape,
                tab: key.tab,
                ctrl: key.ctrl,
                meta: key.meta,
                shift: key.shift,
                backspace: key.backspace,
                delete: key.delete,
            },
            mode,
            { client: state, detailTab, collapsedThreadIds },
        );

        switch (action.type) {
            case "select_thread": {
                setStatusNotice(undefined);
                client.selectThread(action.threadId);
                return;
            }
            case "set_thread_collapsed": {
                setCollapsedThreadIds((prev) => {
                    const next = new Set(prev);
                    if (action.collapsed) {
                        next.add(action.threadId);
                    } else {
                        next.delete(action.threadId);
                    }
                    return next;
                });
                return;
            }
            case "set_mode": {
                setMode(action.mode);
                return;
            }
            case "notify": {
                setStatusNotice(action.message);
                return;
            }
            case "scroll_detail": {
                const pageStep = Math.max(1, Math.floor(contentLines / 2));
                const maxOffset = detailWindow.maxOffset;
                if (detailAnchor === "bottom") {
                    setScrollOffset((prev) =>
                        action.direction === "up"
                            ? Math.min(maxOffset, prev + pageStep)
                            : Math.max(0, prev - pageStep),
                    );
                } else {
                    setScrollOffset((prev) =>
                        action.direction === "down"
                            ? Math.min(maxOffset, prev + pageStep)
                            : Math.max(0, prev - pageStep),
                    );
                }
                return;
            }
            case "set_detail_tab": {
                setDetailTab(action.tab);
                return;
            }
            case "resolve_approval": {
                setStatusNotice(`Resolving approval (${action.decision})…`);
                const resolveOptions =
                    action.rulePattern !== undefined || action.ruleLabel !== undefined
                        ? {
                              ...(action.rulePattern !== undefined
                                  ? { rulePattern: action.rulePattern }
                                  : {}),
                              ...(action.ruleLabel !== undefined
                                  ? { ruleLabel: action.ruleLabel }
                                  : {}),
                          }
                        : undefined;
                void client
                    .resolveApproval(action.approvalId, action.decision, undefined, resolveOptions)
                    .then(() => {
                        setStatusNotice(
                            `Approval ${APPROVAL_DECISION_PAST_TENSE[action.decision]}.`,
                        );
                    })
                    .catch((error: unknown) => {
                        const msg = error instanceof Error ? error.message : String(error);
                        setStatusNotice(`Approval failed: ${msg}`);
                    });
                return;
            }
            case "abort_thread": {
                setStatusNotice("Aborting active run…");
                void client
                    .abortThread(action.threadId)
                    .then(() => {
                        setStatusNotice("Abort requested.");
                    })
                    .catch((error: unknown) => {
                        const msg = error instanceof Error ? error.message : String(error);
                        setStatusNotice(`Abort failed: ${msg}`);
                    });
                return;
            }
            case "quit": {
                onQuit?.();
                exit();
                return;
            }
            case "noop":
                return;
        }
    });

    // Strict top-bar width budgeting so header never wraps on 80-col terminals.
    const isCompactHeader = columns < 92;
    const headerInnerWidth = Math.max(20, columns - 4);
    const headerGap = isCompactHeader ? 1 : 2;
    const titleText = isCompactHeader ? "Harness" : "DevShell Harness TUI";
    const rawConnText = `[${state.connectionState} #${state.shellSeq}]`;
    const connText = truncateToWidth(
        rawConnText,
        Math.max(4, headerInnerWidth - stringWidth(titleText) - headerGap),
    );
    const ipcText = isCompactHeader ? "" : state.controlConnected ? "IPC:ok" : "IPC:off";

    const leftHeaderWidth =
        stringWidth(titleText) +
        headerGap +
        stringWidth(connText) +
        (ipcText.length > 0 ? headerGap + stringWidth(ipcText) : 0);
    const rightHeaderBudget = Math.max(0, headerInnerWidth - leftHeaderWidth - 2);

    const activePathLabel = activeThread?.path ?? "(no thread)";
    const activeDriverEntry =
        activeThread !== undefined
            ? state.drivers.find((entry) => entry.config.id === activeThread.driverInstanceId)
            : undefined;
    const activeDriverDisplayName =
        activeDriverEntry?.config.name ?? activeThread?.driverKind ?? "no driver";
    const activeEffortSuffix =
        activeThread?.reasoningEffort !== undefined ? ` (${activeThread.reasoningEffort})` : "";
    const activeContextSummary =
        activeThread !== undefined ? formatThreadContextSummary(activeThread) : "";
    const activeQuotaSummary = activeDriverEntry?.quotaSummary ?? "";
    const activeDriverLabel =
        activeThread !== undefined
            ? [
                  `${activeDriverDisplayName}${activeThread.model ? `/${activeThread.model}` : ""}${activeEffortSuffix}`,
                  activeThread.executionMode,
                  ...(activeContextSummary.length > 0 ? [activeContextSummary] : []),
                  ...(activeQuotaSummary.length > 0 ? [activeQuotaSummary] : []),
              ].join(" · ")
            : "no driver";
    const approvalProfileText =
        activeApprovalProfile !== undefined ? `[${activeApprovalProfile}]` : "";
    const approvalProfileWidth = stringWidth(approvalProfileText);
    const showApprovalProfileInHeader =
        approvalProfileText.length > 0 &&
        rightHeaderBudget >= approvalProfileWidth + headerGap + 12;
    const remainingAfterProfile = showApprovalProfileInHeader
        ? rightHeaderBudget - approvalProfileWidth - headerGap
        : rightHeaderBudget;

    const showDriverInHeader = !isCompactHeader && remainingAfterProfile >= 24;
    const pathHeaderBudget = showDriverInHeader
        ? Math.floor((remainingAfterProfile - headerGap) * 0.52)
        : remainingAfterProfile;
    const driverHeaderBudget = showDriverInHeader
        ? Math.max(0, remainingAfterProfile - headerGap - pathHeaderBudget)
        : 0;

    const sendModeHint = resolveSendMode(state, activeThread);
    const composeInnerWidth = Math.max(10, columns - 6);

    const tabGap = rightInnerWidth < 52 ? 1 : 2;
    const tabLabels = DETAIL_TABS.map((tab) => {
        const suffix =
            tab === "approvals" && allPendingApprovals.length > 0
                ? `(${allPendingApprovals.length})`
                : "";
        return { tab, label: ` ${tab}${suffix} ` };
    });
    const tabsTotalWidth =
        tabLabels.reduce((sum, item) => sum + stringWidth(item.label), 0) +
        tabGap * Math.max(0, tabLabels.length - 1);
    const scrollBadge =
        detailWindow.hasAbove || detailWindow.hasBelow
            ? `${detailWindow.hasAbove ? "↑" : ""}${detailWindow.hasBelow ? "↓" : ""} ${detailWindow.startIndex + 1}-${detailWindow.endIndex}/${detailWindow.total}`
            : "";
    const showScrollBadge =
        scrollBadge.length > 0 && tabsTotalWidth + 2 + stringWidth(scrollBadge) <= rightInnerWidth;

    const approvalHeadline =
        topApproval !== undefined
            ? (() => {
                  const inputPreview = formatApprovalInputPreview(
                      topApproval.input,
                      Math.max(20, approvalInnerWidth),
                  );
                  const detail =
                      inputPreview.length > 0
                          ? `${topApproval.summary} · ${inputPreview}`
                          : topApproval.summary;
                  return `APPROVAL [${topApproval.source}:${topApproval.toolName}] ${detail}`;
              })()
            : "";

    return (
        <Box flexDirection="column" width={columns}>
            {/* Top Status Bar */}
            <Box borderStyle="single" paddingX={1} justifyContent="space-between">
                <Box gap={headerGap}>
                    <Text bold color="cyan" wrap="truncate">
                        {titleText}
                    </Text>
                    <Text color={connectionColor(state.connectionState)} wrap="truncate">
                        {connText}
                    </Text>
                    {ipcText.length > 0 ? (
                        <Text color={state.controlConnected ? "green" : "gray"} wrap="truncate">
                            {ipcText}
                        </Text>
                    ) : null}
                </Box>
                {rightHeaderBudget > 0 ? (
                    <Box gap={headerGap}>
                        <Text bold wrap="truncate">
                            {truncateToWidth(activePathLabel, pathHeaderBudget)}
                        </Text>
                        {showApprovalProfileInHeader && activeApprovalProfile !== undefined ? (
                            <Text
                                color={approvalProfileColor(activeApprovalProfile)}
                                wrap="truncate"
                            >
                                {approvalProfileText}
                            </Text>
                        ) : null}
                        {showDriverInHeader && driverHeaderBudget > 0 ? (
                            <Text color="magenta" wrap="truncate">
                                {truncateToWidth(activeDriverLabel, driverHeaderBudget)}
                            </Text>
                        ) : null}
                    </Box>
                ) : null}
            </Box>

            {/* Split Main Area: Left Tree Pane + Right Detail Pane */}
            <Box flexDirection="row" height={bodyHeight + 2}>
                <Box
                    flexDirection="column"
                    width={leftWidth}
                    borderStyle="single"
                    borderColor={mode === "browse" ? "cyan" : "gray"}
                    paddingX={1}
                >
                    <Text bold color="gray" wrap="truncate">
                        {truncateToWidth(`THREADS (${selectableThreads.length})`, leftInnerWidth)}
                    </Text>
                    {treeRows.length === 0 ? (
                        <Text color="gray" wrap="truncate">
                            {truncateToWidth("No projects/threads", leftInnerWidth)}
                        </Text>
                    ) : (
                        <>
                            {showTreeAbove ? (
                                <Text color="gray" wrap="truncate">
                                    {truncateToWidth("↑ more", leftInnerWidth)}
                                </Text>
                            ) : null}
                            {treeWindow.rows.map((row) => renderTreeRow(row, leftInnerWidth))}
                            {showTreeBelow ? (
                                <Text color="gray" wrap="truncate">
                                    {truncateToWidth("↓ more", leftInnerWidth)}
                                </Text>
                            ) : null}
                        </>
                    )}
                </Box>

                <Box
                    flexDirection="column"
                    flexGrow={1}
                    borderStyle="single"
                    paddingX={1}
                    justifyContent="space-between"
                >
                    <Box flexDirection="column">
                        <Box justifyContent="space-between">
                            <Box gap={tabGap}>
                                {tabLabels.map(({ tab, label }) => {
                                    const isCurrent = tab === detailTab;
                                    return (
                                        <Text
                                            key={tab}
                                            bold={isCurrent}
                                            inverse={isCurrent}
                                            color={isCurrent ? "cyan" : "gray"}
                                            wrap="truncate"
                                        >
                                            {label}
                                        </Text>
                                    );
                                })}
                            </Box>
                            {showScrollBadge ? (
                                <Text color="gray" wrap="truncate">
                                    {scrollBadge}
                                </Text>
                            ) : null}
                        </Box>

                        <Box flexDirection="column" marginTop={1}>
                            {detailWindow.items.map((line) => (
                                <Text
                                    key={line.key}
                                    bold={line.bold}
                                    color={toneColor(line.tone)}
                                    wrap="truncate"
                                >
                                    {line.text}
                                </Text>
                            ))}
                        </Box>
                    </Box>

                    {topApproval !== undefined ? (
                        <Box
                            flexDirection="column"
                            borderStyle="round"
                            borderColor="yellow"
                            paddingX={1}
                        >
                            <Text color="yellow" bold wrap="truncate">
                                {truncateToWidth(approvalHeadline, approvalInnerWidth)}
                            </Text>
                            <Text color="yellow" wrap="truncate">
                                {truncateToWidth(
                                    topApproval.suggestedRule !== undefined
                                        ? approvalInnerWidth >= 66
                                            ? `[a] Approve  [r] ${topApproval.suggestedRule.label}  [s] Session  [d] Deny`
                                            : approvalInnerWidth >= 46
                                              ? "[a] Approve  [r] Allow Rule  [s] Session  [d] Deny"
                                              : "[a] Ok [r] Rule [s] Sess [d] Deny"
                                        : approvalInnerWidth >= 42
                                          ? "[a] Approve  [s] Approve Session  [d] Deny"
                                          : "[a] Approve  [s] Session  [d] Deny",
                                    approvalInnerWidth,
                                )}
                            </Text>
                        </Box>
                    ) : null}
                </Box>
            </Box>

            {/* Bottom Composer & Keybinding Bar */}
            <Box
                flexDirection="column"
                borderStyle="single"
                borderColor={mode === "compose" ? "green" : "gray"}
                paddingX={1}
            >
                <Box justifyContent="space-between">
                    <Text color={mode === "compose" ? "green" : "gray"} wrap="truncate">
                        {mode === "compose"
                            ? formatComposeInputLine(sendModeHint, draft, composeInnerWidth)
                            : truncateToWidth(
                                  statusNotice ??
                                      state.connectionError ??
                                      "Press i or Enter to compose a message…",
                                  composeInnerWidth,
                              )}
                    </Text>
                </Box>
                <Text color="gray" wrap="truncate">
                    {truncateToWidth(
                        mode === "compose"
                            ? "COMPOSE: Enter submit · Esc cancel · Backspace delete · Ctrl+C quit"
                            : "BROWSE: j/k nav · Space/h/l fold · PgUp/Dn scroll · i compose · a/r/s/d approve · x abort · Tab view · q quit",
                        columns - 4,
                    )}
                </Text>
            </Box>
        </Box>
    );
}
