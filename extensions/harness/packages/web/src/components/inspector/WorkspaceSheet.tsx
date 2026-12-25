import type {
    TerminalExecResponse,
    WorkspaceFileContentResponse,
} from "@portable-devshell/harness-client-runtime";
import type {
    DiffCommentRecord,
    DiffFileRecord,
    DriverStatusEntry,
    InstanceStatusEntry,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
    buildThreadTree,
    flattenThreadTree,
    formatDriverLabel,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { inferLanguageFromPath } from "../../lib/syntax.js";
import { HighlightedCode } from "../chat/MarkdownView.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    BotIcon,
    FileDiffIcon,
    FileIcon,
    GlobeIcon,
    MaximizeIcon,
    MessageSquareIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    SmartphoneIcon,
    StopIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { DiffPanel } from "./DiffPanel.js";
import { TerminalDrawer } from "./TerminalDrawer.js";

export type WorkspacePanelKind =
    "launcher" | "browser" | "terminal" | "files" | "diff" | "devices" | "subagents" | "side-chat";

export interface WorkspaceTab {
    id: string;
    kind: WorkspacePanelKind;
}

export interface WorkspaceSheetProps {
    open: boolean;
    tabs: readonly WorkspaceTab[];
    activeTabId: string;
    wide: boolean;
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    controlConnected: boolean;
    diffFiles: readonly DiffFileRecord[];
    diffComments: readonly DiffCommentRecord[];
    onSelectTab: (tabId: string) => void;
    onAddLauncherTab: () => void;
    onOpenPanelInActiveTab: (kind: Exclude<WorkspacePanelKind, "launcher">) => void;
    onCloseTab: (tabId: string) => void;
    onToggleWide: () => void;
    onCloseSheet: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenSpawnModal: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onAbortThread: (threadId: string) => void;
    onTerminateThread: (threadId: string) => void;
    onAddDiffComment: (
        threadId: string,
        filePath: string,
        line: number,
        body: string,
        sendToAgent: boolean,
    ) => void;
    onResolveDiffComment: (threadId: string, commentId: string, resolved: boolean) => void;
    onRefreshDiff: (threadId: string) => void;
    onListWorkspaceFiles: (threadId: string, query?: string) => Promise<string[]>;
    onReadWorkspaceFile: (threadId: string, path: string) => Promise<WorkspaceFileContentResponse>;
    onRunTerminalCommand: (threadId: string, command: string) => Promise<TerminalExecResponse>;
}

interface LauncherEntry {
    kind: Exclude<WorkspacePanelKind, "launcher">;
    label: string;
    shortcut: string;
    icon: ReactNode;
    muted?: boolean;
}

function getTabMeta(kind: WorkspacePanelKind): { label: string; icon: ReactNode } {
    switch (kind) {
        case "launcher":
            return { label: "New Tab", icon: <PlusIcon size={12} /> };
        case "browser":
            return { label: "Browser", icon: <GlobeIcon size={12} /> };
        case "terminal":
            return { label: "Terminal", icon: <TerminalIcon size={12} /> };
        case "files":
            return { label: "Files", icon: <FileIcon size={12} /> };
        case "diff":
            return { label: "Diff", icon: <FileDiffIcon size={12} /> };
        case "devices":
            return { label: "Devices", icon: <SmartphoneIcon size={12} /> };
        case "subagents":
            return { label: "Subagents", icon: <BotIcon size={12} /> };
        case "side-chat":
            return { label: "Side Chat", icon: <MessageSquareIcon size={12} /> };
    }
}

function FilesTabContent({
    threadId,
    onListWorkspaceFiles,
    onReadWorkspaceFile,
}: {
    threadId?: string;
    onListWorkspaceFiles: (threadId: string, query?: string) => Promise<string[]>;
    onReadWorkspaceFile: (threadId: string, path: string) => Promise<WorkspaceFileContentResponse>;
}) {
    const [query, setQuery] = useState("");
    const [files, setFiles] = useState<string[]>([]);
    const [loadingList, setLoadingList] = useState(false);
    const [selectedFile, setSelectedFile] = useState<string | undefined>(undefined);
    const [fileContent, setFileContent] = useState<WorkspaceFileContentResponse | undefined>(
        undefined,
    );
    const [loadingFile, setLoadingFile] = useState(false);
    const [fileError, setFileError] = useState<string | undefined>(undefined);

    useEffect(() => {
        if (threadId === undefined) {
            setFiles([]);
            return undefined;
        }
        let cancelled = false;
        setLoadingList(true);
        const timer = setTimeout(() => {
            void onListWorkspaceFiles(threadId, query.trim().length > 0 ? query.trim() : undefined)
                .then((list) => {
                    if (!cancelled) {
                        setFiles(list);
                    }
                })
                .catch(() => {
                    if (!cancelled) {
                        setFiles([]);
                    }
                })
                .finally(() => {
                    if (!cancelled) {
                        setLoadingList(false);
                    }
                });
        }, 120);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [threadId, query, onListWorkspaceFiles]);

    const handleOpenFile = (path: string): void => {
        if (threadId === undefined) {
            return;
        }
        setSelectedFile(path);
        setLoadingFile(true);
        setFileError(undefined);
        void onReadWorkspaceFile(threadId, path)
            .then((res) => {
                setFileContent(res);
            })
            .catch((err: unknown) => {
                setFileContent(undefined);
                setFileError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                setLoadingFile(false);
            });
    };

    if (threadId === undefined) {
        return (
            <div className="empty-panel-state">
                <FileIcon size={16} />
                <span>Select a session to browse workspace files.</span>
            </div>
        );
    }

    return (
        <div className="sheet-files-panel" data-testid="sheet-files-panel">
            <div className="sheet-files-search">
                <SearchIcon size={13} className="sheet-files-search-icon" />
                <input
                    type="search"
                    className="ui-input ui-input--sm sheet-files-input"
                    aria-label="Filter workspace files"
                    placeholder="Filter workspace files..."
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                />
            </div>

            <div className="sheet-files-list" role="listbox" aria-label="Workspace files">
                {loadingList && files.length === 0 ? (
                    <div className="sheet-muted-note">Loading workspace files...</div>
                ) : files.length === 0 ? (
                    <div className="sheet-muted-note">No matching files found.</div>
                ) : (
                    files.map((filePath) => (
                        <button
                            key={filePath}
                            type="button"
                            role="option"
                            aria-selected={selectedFile === filePath}
                            className={`sheet-file-row${selectedFile === filePath ? " sheet-file-row--active" : ""}`}
                            onClick={() => handleOpenFile(filePath)}
                        >
                            <FileIcon size={12} />
                            <span className="mono" dir="ltr">
                                {filePath}
                            </span>
                        </button>
                    ))
                )}
            </div>

            {selectedFile !== undefined ? (
                <div className="sheet-file-viewer" data-testid="sheet-file-viewer">
                    <div className="sheet-file-viewer-head">
                        <span className="mono" dir="ltr">
                            {selectedFile}
                        </span>
                        {fileContent?.truncated === true ? (
                            <Badge variant="amber" size="xs">
                                truncated
                            </Badge>
                        ) : null}
                    </div>
                    {loadingFile ? (
                        <div className="sheet-muted-note">Reading file...</div>
                    ) : fileError !== undefined ? (
                        <div className="form-error">{fileError}</div>
                    ) : fileContent !== undefined ? (
                        <pre className="sheet-file-code mono" dir="ltr">
                            <code>
                                <HighlightedCode
                                    content={fileContent.content}
                                    lang={inferLanguageFromPath(fileContent.path)}
                                />
                            </code>
                        </pre>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

export function WorkspaceSheet({
    open,
    tabs,
    activeTabId,
    wide,
    activeThread,
    activeProject,
    allThreads,
    drivers,
    instances,
    controlConnected,
    diffFiles,
    diffComments,
    onSelectTab,
    onAddLauncherTab,
    onOpenPanelInActiveTab,
    onCloseTab,
    onToggleWide,
    onCloseSheet,
    onSelectThread,
    onOpenSpawnModal,
    onOpenNewThread,
    onAbortThread,
    onTerminateThread,
    onAddDiffComment,
    onResolveDiffComment,
    onRefreshDiff,
    onListWorkspaceFiles,
    onReadWorkspaceFile,
    onRunTerminalCommand,
}: WorkspaceSheetProps) {
    const [sideNotes, setSideNotes] = useState("");
    const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

    const sessionNodes = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const family = allThreads.filter((thread) => thread.sid === activeThread.sid);
        return flattenThreadTree(buildThreadTree(family));
    }, [activeThread, allThreads]);

    const hasSubagents = sessionNodes.some((n) => n.thread.parentThreadId !== undefined);

    // Single-key shortcuts (B/T/F/D/M/A/S) when Open Panel launcher is active
    useEffect(() => {
        if (!open || activeTab?.kind !== "launcher") {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                event.isComposing ||
                event.keyCode === 229
            ) {
                return;
            }
            const target = event.target as HTMLElement | null;
            if (
                target !== null &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.isContentEditable)
            ) {
                return;
            }
            const key = event.key.toUpperCase();
            const map: Record<string, Exclude<WorkspacePanelKind, "launcher">> = {
                B: "browser",
                T: "terminal",
                F: "files",
                D: "diff",
                M: "devices",
                A: "subagents",
                S: "side-chat",
            };
            const panelKind = map[key];
            if (panelKind !== undefined) {
                event.preventDefault();
                onOpenPanelInActiveTab(panelKind);
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [open, activeTab?.kind, onOpenPanelInActiveTab]);

    if (!open || activeTab === undefined) {
        return null;
    }

    const launcherEntries: LauncherEntry[] = [
        { kind: "browser", label: "Browser", shortcut: "B", icon: <GlobeIcon size={15} /> },
        { kind: "terminal", label: "Terminal", shortcut: "T", icon: <TerminalIcon size={15} /> },
        { kind: "files", label: "Files", shortcut: "F", icon: <FileIcon size={15} /> },
        { kind: "diff", label: "Diff", shortcut: "D", icon: <FileDiffIcon size={15} /> },
        { kind: "devices", label: "Devices", shortcut: "M", icon: <SmartphoneIcon size={15} /> },
        {
            kind: "subagents",
            label: "Subagents",
            shortcut: "A",
            icon: <BotIcon size={15} />,
            muted: !hasSubagents,
        },
        {
            kind: "side-chat",
            label: "Side Chat",
            shortcut: "S",
            icon: <MessageSquareIcon size={15} />,
        },
    ];

    const driverById = new Map(drivers.map((d) => [d.config.id, d]));

    return (
        <>
            <div
                className="drawer-backdrop drawer-backdrop--context"
                role="presentation"
                data-testid="sheet-backdrop"
                onClick={onCloseSheet}
            />

            <aside
                className={`workspace-sheet${wide ? " workspace-sheet--wide" : ""}`}
                aria-label="Workspace sheet"
                data-testid="workspace-sheet"
            >
                <div className="sheet-topbar">
                    <div className="sheet-tabs-strip" role="tablist" aria-label="Workspace tabs">
                        <button
                            type="button"
                            className="sheet-add-tab-btn"
                            aria-label="Open new panel tab"
                            title="New tab"
                            onClick={onAddLauncherTab}
                        >
                            <PlusIcon size={14} />
                        </button>

                        {tabs.map((tab) => {
                            const meta = getTabMeta(tab.kind);
                            const isActive = tab.id === activeTab.id;
                            return (
                                <div
                                    key={tab.id}
                                    className={`sheet-tab-pill${isActive ? " sheet-tab-pill--active" : ""}`}
                                >
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={isActive}
                                        className="sheet-tab-select"
                                        onClick={() => onSelectTab(tab.id)}
                                    >
                                        {meta.icon}
                                        <span>{meta.label}</span>
                                    </button>
                                    <button
                                        type="button"
                                        className="sheet-tab-close"
                                        aria-label={`Close ${meta.label} tab`}
                                        onClick={() => onCloseTab(tab.id)}
                                    >
                                        <XIcon size={11} />
                                    </button>
                                </div>
                            );
                        })}
                    </div>

                    <div className="sheet-topbar-actions">
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={wide ? "Restore sheet width" : "Expand sheet width"}
                            title={wide ? "Restore width" : "Expand width"}
                            onClick={onToggleWide}
                        >
                            <MaximizeIcon size={13} />
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Close workspace sheet"
                            title="Close workspace sheet"
                            onClick={onCloseSheet}
                        >
                            <XIcon size={14} />
                        </Button>
                    </div>
                </div>

                <div className="sheet-body">
                    {activeTab.kind === "launcher" ? (
                        <div className="sheet-launcher" data-testid="sheet-open-panel">
                            <h3 className="sheet-launcher-title">Open Panel</h3>
                            <div className="sheet-launcher-list">
                                {launcherEntries.map((entry) => (
                                    <button
                                        key={entry.kind}
                                        type="button"
                                        className={`sheet-launcher-item${entry.muted === true ? " sheet-launcher-item--muted" : ""}`}
                                        onClick={() => onOpenPanelInActiveTab(entry.kind)}
                                    >
                                        <span className="sheet-launcher-item-left">
                                            {entry.icon}
                                            <span>{entry.label}</span>
                                        </span>
                                        <kbd className="kbd">{entry.shortcut}</kbd>
                                    </button>
                                ))}
                            </div>
                        </div>
                    ) : null}

                    {activeTab.kind === "diff" ? (
                        <div className="sheet-pane-scroll">
                            <DiffPanel
                                threadId={activeThread?.id}
                                files={diffFiles}
                                comments={diffComments}
                                onAddComment={onAddDiffComment}
                                onResolveComment={onResolveDiffComment}
                                onRefreshDiff={onRefreshDiff}
                            />
                        </div>
                    ) : null}

                    {activeTab.kind === "files" ? (
                        <FilesTabContent
                            threadId={activeThread?.id}
                            onListWorkspaceFiles={onListWorkspaceFiles}
                            onReadWorkspaceFile={onReadWorkspaceFile}
                        />
                    ) : null}

                    {activeTab.kind === "terminal" ? (
                        <TerminalDrawer
                            open
                            embedded
                            activeThread={activeThread}
                            scripts={activeProject?.scripts}
                            onRunCommand={onRunTerminalCommand}
                            onClose={onCloseSheet}
                        />
                    ) : null}

                    {activeTab.kind === "subagents" ? (
                        <div className="sheet-pane-scroll" data-testid="sheet-subagents-panel">
                            <div className="sheet-pane-head">
                                <span className="settings-subhead">
                                    Session Tree ({sessionNodes.length})
                                </span>
                                <Button
                                    variant="secondary"
                                    size="xs"
                                    disabled={activeThread === undefined}
                                    onClick={onOpenSpawnModal}
                                >
                                    <PlusIcon size={12} />
                                    <span>Spawn Subagent</span>
                                </Button>
                            </div>

                            {sessionNodes.length === 0 ? (
                                <div className="empty-panel-state">
                                    <BotIcon size={16} />
                                    <span>Select a session to view its subagent tree.</span>
                                </div>
                            ) : (
                                <div className="context-subagent-list">
                                    {sessionNodes.map(({ thread, depth }) => {
                                        const isCurrent = thread.id === activeThread?.id;
                                        const running = isThreadActiveRunState(thread.runState);
                                        const drv = driverById.get(thread.driverInstanceId);
                                        const hint =
                                            drv !== undefined
                                                ? `${drv.config.name} ${drv.config.command ?? ""}`
                                                : "";
                                        return (
                                            <div
                                                key={thread.id}
                                                className={`context-subagent-row${isCurrent ? " context-subagent-row--active" : ""}`}
                                                style={{ paddingLeft: 8 + depth * 14 }}
                                            >
                                                <button
                                                    type="button"
                                                    className="context-subagent-btn"
                                                    dir="ltr"
                                                    onClick={() => onSelectThread(thread.id)}
                                                >
                                                    <span
                                                        className={getRunStateDotClass(
                                                            thread.runState,
                                                        )}
                                                    />
                                                    <ProviderGlyph
                                                        driver={thread.driverKind}
                                                        hint={hint}
                                                        size={13}
                                                    />
                                                    <span className="context-subagent-path mono">
                                                        {thread.path}
                                                    </span>
                                                    <span className="context-subagent-driver">
                                                        {formatDriverLabel(thread.driverKind)}
                                                    </span>
                                                </button>

                                                <div className="context-subagent-actions">
                                                    {running ? (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Interrupt ${thread.path}`}
                                                            title={`Interrupt ${thread.path}`}
                                                            onClick={() => onAbortThread(thread.id)}
                                                        >
                                                            <StopIcon size={11} />
                                                        </Button>
                                                    ) : null}
                                                    {thread.lifecycle === "alive" &&
                                                    thread.parentThreadId !== undefined ? (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Terminate ${thread.path}`}
                                                            title={`Terminate ${thread.path}`}
                                                            onClick={() =>
                                                                onTerminateThread(thread.id)
                                                            }
                                                        >
                                                            <TrashIcon size={12} />
                                                        </Button>
                                                    ) : null}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    ) : null}

                    {activeTab.kind === "devices" ? (
                        <div className="sheet-pane-scroll" data-testid="sheet-devices-panel">
                            <div className="sheet-pane-head">
                                <span className="settings-subhead">DevShell Control IPC</span>
                                <Badge variant={controlConnected ? "emerald" : "amber"} size="xs">
                                    {controlConnected ? "Connected" : "Standalone"}
                                </Badge>
                            </div>
                            <div className="settings-list">
                                {instances.length === 0 ? (
                                    <div className="sheet-muted-note">
                                        No DevShell worker instances reported.
                                    </div>
                                ) : (
                                    instances.map((inst) => (
                                        <div key={inst.name} className="settings-card">
                                            <div className="settings-card-row">
                                                <div className="settings-card-left">
                                                    <span
                                                        className={`status-dot ${inst.ready ? "status-dot--completed" : "status-dot--failed"}`}
                                                    />
                                                    <span className="settings-card-name mono">
                                                        {inst.name}
                                                    </span>
                                                    {inst.kind !== undefined ? (
                                                        <Badge variant="neutral" size="xs" mono>
                                                            {inst.kind}
                                                        </Badge>
                                                    ) : null}
                                                </div>
                                                <Badge
                                                    variant={inst.ready ? "emerald" : "rose"}
                                                    size="xs"
                                                >
                                                    {inst.ready ? "Ready" : "Offline"}
                                                </Badge>
                                            </div>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>
                    ) : null}

                    {activeTab.kind === "browser" ? (
                        <div className="sheet-pane-scroll" data-testid="sheet-browser-panel">
                            <div className="settings-card">
                                <div className="settings-card-row">
                                    <div className="settings-card-left">
                                        <GlobeIcon size={15} />
                                        <span className="settings-card-name">
                                            DevShell Browser Bridge
                                        </span>
                                    </div>
                                    <Badge
                                        variant={controlConnected ? "emerald" : "neutral"}
                                        size="xs"
                                    >
                                        {controlConnected ? "Available" : "Local"}
                                    </Badge>
                                </div>
                                <p className="sheet-muted-note" style={{ marginTop: 8 }}>
                                    Attach browser previews or inspect live dev servers exposed by
                                    your active DevShell workspace instance (
                                    <code className="mono">
                                        {activeThread?.target.instance ?? "local"}
                                    </code>
                                    ).
                                </p>
                                {activeThread !== undefined ? (
                                    <div style={{ marginTop: 8 }}>
                                        <Button
                                            variant="secondary"
                                            size="xs"
                                            onClick={() => onRefreshDiff(activeThread.id)}
                                        >
                                            <RefreshIcon size={12} />
                                            <span>Sync Workspace State</span>
                                        </Button>
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    ) : null}

                    {activeTab.kind === "side-chat" ? (
                        <div className="sheet-pane-scroll" data-testid="sheet-sidechat-panel">
                            <div className="sheet-pane-head">
                                <span className="settings-subhead">
                                    Scratchpad &amp; Side Thread
                                </span>
                                <Button
                                    variant="secondary"
                                    size="xs"
                                    onClick={() => onOpenNewThread(activeProject?.id)}
                                >
                                    <PlusIcon size={12} />
                                    <span>New Session</span>
                                </Button>
                            </div>
                            <textarea
                                className="ui-textarea sheet-scratchpad"
                                rows={12}
                                aria-label="Side chat scratchpad"
                                placeholder="Jot down quick prompts, test cases, or side-thread ideas..."
                                value={sideNotes}
                                onChange={(event) => setSideNotes(event.target.value)}
                            />
                        </div>
                    ) : null}
                </div>
            </aside>
        </>
    );
}
