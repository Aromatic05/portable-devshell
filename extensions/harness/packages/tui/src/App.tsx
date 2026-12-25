import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import type {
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
    DETAIL_TABS,
    buildTreeRows,
    formatStepLine,
    getAllPendingApprovals,
    getPendingApprovalsForThread,
    getSelectableThreadRows,
    getVisibleMemories,
    isAbortableRunState,
    resolveKeyAction,
    truncateToWidth,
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

function renderTreeRow(row: TreeRow, width: number): React.ReactElement {
    if (row.kind === "project") {
        const badge = row.pendingApprovalCount > 0 ? ` [!${row.pendingApprovalCount}]` : "";
        const label = truncateToWidth(`▸ ${row.name} (${row.threadCount})${badge}`, width);
        return (
            <Text key={row.key} bold color="blue">
                {label}
            </Text>
        );
    }

    const indent = "  ".repeat(row.depth);
    const cursor = row.selected ? ">" : " ";
    const approvalSuffix = row.pendingApprovalCount > 0 ? ` [!${row.pendingApprovalCount}]` : "";
    const text = truncateToWidth(
        `${cursor}${indent}${row.statusGlyph} ${row.label} ${row.driverTag}${approvalSuffix}`,
        width,
    );
    const color = row.selected
        ? "cyan"
        : row.pendingApprovalCount > 0
          ? "yellow"
          : row.runState === "failed"
            ? "red"
            : row.lifecycle === "terminated"
              ? "gray"
              : undefined;
    return (
        <Text key={row.key} bold={row.selected} color={color}>
            {text}
        </Text>
    );
}

function renderTranscriptPane(
    state: HarnessClientState,
    activeThread: ThreadRecord | undefined,
    width: number,
    maxLines: number,
): React.ReactElement {
    if (activeThread === undefined) {
        return <Text color="gray">No thread selected. Use j/k or Up/Down to pick a thread.</Text>;
    }
    const detail = state.threadDetails[activeThread.id];
    if (detail === undefined) {
        return <Text color="gray">Loading thread {activeThread.path}…</Text>;
    }
    if (detail.items.length === 0) {
        return (
            <Text color="gray">
                Thread {activeThread.path} has no steps yet. Press i or Enter to send a message.
            </Text>
        );
    }

    const formatted = detail.items.map((item) => formatStepLine(item));
    const visible = formatted.slice(-Math.max(1, maxLines));
    return (
        <Box flexDirection="column">
            {visible.map((entry) => (
                <Text key={entry.id} color={toneColor(entry.tone)}>
                    {truncateToWidth(entry.line, width)}
                </Text>
            ))}
        </Box>
    );
}

function renderApprovalsPane(
    activeApprovals: readonly ApprovalRecord[],
    allApprovals: readonly ApprovalRecord[],
    activeThread: ThreadRecord | undefined,
    width: number,
    maxLines: number,
): React.ReactElement {
    if (allApprovals.length === 0) {
        return <Text color="green">No pending approvals across any thread.</Text>;
    }

    const rows: React.ReactElement[] = [];
    if (activeThread !== undefined) {
        rows.push(
            <Text key="active-hdr" bold color="yellow">
                {truncateToWidth(
                    `Active thread (${activeThread.path}): ${activeApprovals.length} pending`,
                    width,
                )}
            </Text>,
        );
        for (const approval of activeApprovals.slice(0, Math.max(1, maxLines - 2))) {
            rows.push(
                <Text key={approval.id} color="yellow">
                    {truncateToWidth(
                        `! [${approval.source}] ${approval.toolName} — ${approval.summary}`,
                        width,
                    )}
                </Text>,
            );
        }
    }

    const otherApprovals = allApprovals.filter(
        (approval) => approval.threadId !== activeThread?.id,
    );
    if (otherApprovals.length > 0 && rows.length < maxLines) {
        rows.push(
            <Text key="other-hdr" bold color="gray">
                {truncateToWidth(`Other threads: ${otherApprovals.length} pending`, width)}
            </Text>,
        );
        for (const approval of otherApprovals.slice(0, Math.max(0, maxLines - rows.length))) {
            rows.push(
                <Text key={approval.id} color="gray">
                    {truncateToWidth(
                        `  ${approval.threadPath} [${approval.source}] ${approval.toolName} — ${approval.summary}`,
                        width,
                    )}
                </Text>,
            );
        }
    }

    return <Box flexDirection="column">{rows}</Box>;
}

function renderMemoryPane(
    memories: readonly MemoryRecord[],
    loading: boolean,
    width: number,
    maxLines: number,
): React.ReactElement {
    if (loading && memories.length === 0) {
        return <Text color="gray">Loading shared memories…</Text>;
    }
    if (memories.length === 0) {
        return <Text color="gray">No memories recorded for this scope.</Text>;
    }
    return (
        <Box flexDirection="column">
            {memories.slice(0, Math.max(1, maxLines)).map((memory) => (
                <Text key={memory.id}>
                    {truncateToWidth(
                        `[${memory.scope}] ${memory.key}: ${memory.title} — ${memory.content.replace(/\s+/gu, " ").trim()}`,
                        width,
                    )}
                </Text>
            ))}
        </Box>
    );
}

function renderDiffPane(
    files: readonly DiffFileRecord[],
    commentCount: number,
    activeThread: ThreadRecord | undefined,
    width: number,
    maxLines: number,
): React.ReactElement {
    if (activeThread === undefined) {
        return <Text color="gray">Select a thread to inspect working tree diffs.</Text>;
    }
    if (files.length === 0) {
        return <Text color="gray">No uncommitted diff recorded for {activeThread.path}.</Text>;
    }
    const totalAdd = files.reduce((sum, file) => sum + file.additions, 0);
    const totalDel = files.reduce((sum, file) => sum + file.deletions, 0);
    return (
        <Box flexDirection="column">
            <Text bold color="cyan">
                {truncateToWidth(
                    `${files.length} file${files.length === 1 ? "" : "s"} (+${totalAdd} -${totalDel}) · ${commentCount} comment${commentCount === 1 ? "" : "s"}`,
                    width,
                )}
            </Text>
            {files.slice(0, Math.max(1, maxLines - 1)).map((file) => (
                <Text
                    key={file.path}
                    color={
                        file.status === "deleted"
                            ? "red"
                            : file.status === "added"
                              ? "green"
                              : "yellow"
                    }
                >
                    {truncateToWidth(
                        `[${file.status[0]?.toUpperCase() ?? "M"}] ${file.path} (+${file.additions} -${file.deletions})`,
                        width,
                    )}
                </Text>
            ))}
        </Box>
    );
}

export function HarnessTuiApp({
    client,
    initialThreadId,
    onQuit,
}: HarnessTuiAppProps): React.ReactElement {
    const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
    const { exit } = useApp();
    const { stdout } = useStdout();

    const [mode, setMode] = useState<TuiMode>("browse");
    const [detailTab, setDetailTab] = useState<DetailTab>("transcript");
    const [draft, setDraft] = useState("");
    const [statusNotice, setStatusNotice] = useState<string | undefined>(undefined);
    const [fetchedMemories, setFetchedMemories] = useState<MemoryRecord[]>([]);
    const [loadingMemories, setLoadingMemories] = useState(false);

    const initialSelectedRef = useRef(false);

    const columns = stdout.columns ?? 100;
    const rows = stdout.rows ?? 30;
    const leftWidth = Math.max(26, Math.min(38, Math.floor(columns * 0.34)));
    const mainWidth = Math.max(30, columns - leftWidth - 4);
    const bodyHeight = Math.max(6, rows - 9);

    const treeRows = useMemo(() => buildTreeRows(state), [state]);
    const selectableThreads = useMemo(() => getSelectableThreadRows(treeRows), [treeRows]);

    const activeThread =
        state.activeThreadId !== undefined ? state.threads[state.activeThreadId] : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;

    const activePendingApprovals = useMemo(
        () => getPendingApprovalsForThread(state, state.activeThreadId),
        [state],
    );
    const allPendingApprovals = useMemo(() => getAllPendingApprovals(state), [state]);
    const topApproval = activePendingApprovals[0];

    const mergedMemories = useMemo(() => {
        const byId = new Map<string, MemoryRecord>();
        for (const memory of fetchedMemories) {
            byId.set(memory.id, memory);
        }
        for (const memory of Object.values(state.memories)) {
            byId.set(memory.id, memory);
        }
        return getVisibleMemories(Array.from(byId.values()), activeThread);
    }, [fetchedMemories, state.memories, activeThread]);

    // Auto-select initial thread (by ID or canonical path) or first available thread.
    useEffect(() => {
        if (state.activeThreadId !== undefined || selectableThreads.length === 0) {
            return;
        }
        if (initialThreadId !== undefined && !initialSelectedRef.current) {
            const matched = selectableThreads.find(
                (row) => row.threadId === initialThreadId || row.path === initialThreadId,
            );
            if (matched !== undefined) {
                initialSelectedRef.current = true;
                client.selectThread(matched.threadId);
                return;
            }
        }
        if (initialThreadId === undefined) {
            client.selectThread(selectableThreads[0].threadId);
        }
    }, [client, initialThreadId, selectableThreads, state.activeThreadId]);

    // Fetch memories on demand when viewing the memory tab.
    useEffect(() => {
        if (detailTab !== "memory" || state.connectionState !== "connected") {
            return;
        }
        let cancelled = false;
        setLoadingMemories(true);
        void client
            .listMemories(
                activeThread !== undefined
                    ? { projectId: activeThread.projectId, limit: 50 }
                    : { limit: 50 },
            )
            .then((records) => {
                if (!cancelled) {
                    setFetchedMemories(records);
                }
            })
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
    }, [client, detailTab, state.connectionState, activeThread?.projectId]);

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
                setDraft((prev) => prev.slice(0, -1));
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
            { client: state, detailTab },
        );

        switch (action.type) {
            case "select_thread": {
                setStatusNotice(undefined);
                client.selectThread(action.threadId);
                return;
            }
            case "set_mode": {
                setMode(action.mode);
                return;
            }
            case "set_detail_tab": {
                setDetailTab(action.tab);
                return;
            }
            case "resolve_approval": {
                setStatusNotice(`Resolving approval (${action.decision})…`);
                void client
                    .resolveApproval(action.approvalId, action.decision)
                    .then(() => {
                        setStatusNotice(`Approval ${action.decision}d.`);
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

    const activePathLabel = activeThread?.path ?? "(no thread)";
    const activeDriverLabel =
        activeThread !== undefined
            ? `${activeThread.driverKind}${activeThread.model ? `/${activeThread.model}` : ""} · ${activeThread.executionMode}`
            : "no driver";
    const sendModeHint = resolveSendMode(state, activeThread);
    const contentLines = Math.max(3, bodyHeight - (topApproval !== undefined ? 4 : 2));

    return (
        <Box flexDirection="column" width={columns}>
            {/* Top Status Bar */}
            <Box borderStyle="single" paddingX={1} justifyContent="space-between">
                <Box gap={2}>
                    <Text bold color="cyan">
                        DevShell Harness TUI
                    </Text>
                    <Text color={connectionColor(state.connectionState)}>
                        [{state.connectionState} #{state.shellSeq}]
                    </Text>
                    <Text color={state.controlConnected ? "green" : "gray"}>
                        {state.controlConnected ? "IPC:ok" : "IPC:off"}
                    </Text>
                </Box>
                <Box gap={2}>
                    <Text bold>{truncateToWidth(activePathLabel, Math.floor(columns * 0.28))}</Text>
                    <Text color="magenta">
                        {truncateToWidth(activeDriverLabel, Math.floor(columns * 0.25))}
                    </Text>
                </Box>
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
                    <Text bold color="gray">
                        {truncateToWidth(`THREADS (${selectableThreads.length})`, leftWidth - 4)}
                    </Text>
                    {treeRows.length === 0 ? (
                        <Text color="gray">No projects/threads</Text>
                    ) : (
                        treeRows
                            .slice(0, Math.max(1, bodyHeight - 1))
                            .map((row) => renderTreeRow(row, leftWidth - 4))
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
                        <Box gap={2} marginBottom={0}>
                            {DETAIL_TABS.map((tab) => {
                                const isCurrent = tab === detailTab;
                                const suffix =
                                    tab === "approvals" && allPendingApprovals.length > 0
                                        ? `(${allPendingApprovals.length})`
                                        : "";
                                return (
                                    <Text
                                        key={tab}
                                        bold={isCurrent}
                                        inverse={isCurrent}
                                        color={isCurrent ? "cyan" : "gray"}
                                    >
                                        {` ${tab}${suffix} `}
                                    </Text>
                                );
                            })}
                        </Box>

                        <Box flexDirection="column" marginTop={1}>
                            {detailTab === "transcript"
                                ? renderTranscriptPane(
                                      state,
                                      activeThread,
                                      mainWidth - 4,
                                      contentLines,
                                  )
                                : detailTab === "approvals"
                                  ? renderApprovalsPane(
                                        activePendingApprovals,
                                        allPendingApprovals,
                                        activeThread,
                                        mainWidth - 4,
                                        contentLines,
                                    )
                                  : detailTab === "memory"
                                    ? renderMemoryPane(
                                          mergedMemories,
                                          loadingMemories,
                                          mainWidth - 4,
                                          contentLines,
                                      )
                                    : renderDiffPane(
                                          activeDetail?.diff ?? [],
                                          activeDetail?.diffComments.length ?? 0,
                                          activeThread,
                                          mainWidth - 4,
                                          contentLines,
                                      )}
                        </Box>
                    </Box>

                    {topApproval !== undefined ? (
                        <Box borderStyle="round" borderColor="yellow" paddingX={1}>
                            <Text color="yellow" bold>
                                {truncateToWidth(
                                    `APPROVAL [${topApproval.source}:${topApproval.toolName}] ${topApproval.summary}  |  [a] Approve  [d] Deny`,
                                    mainWidth - 6,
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
                    <Text color={mode === "compose" ? "green" : "gray"}>
                        {mode === "compose"
                            ? truncateToWidth(`[${sendModeHint}] > ${draft}_`, columns - 6)
                            : truncateToWidth(
                                  statusNotice ??
                                      state.connectionError ??
                                      "Press i or Enter to compose a message…",
                                  columns - 6,
                              )}
                    </Text>
                </Box>
                <Text color="gray">
                    {truncateToWidth(
                        mode === "compose"
                            ? "COMPOSE: Enter submit · Esc cancel · Backspace delete · Ctrl+C quit"
                            : "BROWSE: j/k or ↑/↓ nav · i/Enter compose · a/d approve/deny · x abort · Tab view · q quit",
                        columns - 4,
                    )}
                </Text>
            </Box>
        </Box>
    );
}
