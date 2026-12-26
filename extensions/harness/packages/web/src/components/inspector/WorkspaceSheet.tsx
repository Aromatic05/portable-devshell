import type {
    TerminalExecResponse,
    WorkspaceFileContentResponse,
} from "@portable-devshell/harness-client-runtime";
import type {
    DiffCommentRecord,
    DiffFileRecord,
    DriverStatusEntry,
    GlobalSettings,
    InstanceStatusEntry,
    ProjectRecord,
    ThreadRecord,
    VcsBranchInfo,
    VcsMutationResult,
} from "@portable-devshell/harness-contracts";
import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import {
    buildThreadTree,
    flattenThreadTree,
    formatDriverLabel,
    formatRelativeTime,
    formatTimeShort,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { inferLanguageFromPath } from "../../lib/syntax.js";
import "../../styles/panels.css";
import { HighlightedCode } from "../chat/MarkdownView.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    ArrowUpRightIcon,
    BotIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ClockIcon,
    FileDiffIcon,
    FileIcon,
    FolderIcon,
    GlobeIcon,
    MaximizeIcon,
    MessageSquareIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    SendIcon,
    ShieldAlertIcon,
    SmartphoneIcon,
    StopIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { Textarea } from "../ui/Input.js";

const LazyDiffPanel = lazy(() => import("./DiffPanel.js").then((m) => ({ default: m.DiffPanel })));
const LazyTerminalDrawer = lazy(() =>
    import("./TerminalDrawer.js").then((m) => ({ default: m.TerminalDrawer })),
);

export type WorkspacePanelKind =
    "launcher" | "browser" | "terminal" | "files" | "diff" | "devices" | "subagents" | "side-chat";

export interface WorkspaceTab {
    id: string;
    kind: WorkspacePanelKind;
}

export interface SideChatMessage {
    readonly id: string;
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly createdAt?: string;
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
    // Optional Wave 4B enhancements
    terminalWsUrl?: string;
    terminalToken?: string;
    vcsBranches?: readonly VcsBranchInfo[];
    compareBaseRef?: string;
    onChangeCompareBaseRef?: (baseRef: string | undefined) => void;
    onEditDiffComment?: (threadId: string, commentId: string, body: string) => void;
    onDeleteDiffComment?: (threadId: string, commentId: string) => void;
    sideThreads?: readonly ThreadRecord[];
    sideChatMessages?: readonly SideChatMessage[];
    onSendSideChat?: (message: string, sideThreadId?: string) => Promise<void>;
    requestedFilePath?: string;
    onConsumeRequestedFile?: () => void;
    // Optional Wave B1/B2 Diff Review Loop & GlobalSettings wiring
    globalSettings?: GlobalSettings;
    diffIgnoreWhitespace?: boolean;
    onToggleDiffIgnoreWhitespace?: (ignore: boolean) => void;
    onSendReviewToAgent?: (threadId: string, reviewPrompt: string) => void;
    onStageChanges?: (threadId: string, paths?: readonly string[]) => Promise<VcsMutationResult>;
    onUnstageChanges?: (threadId: string, paths?: readonly string[]) => Promise<VcsMutationResult>;
    onDiscardChanges?: (threadId: string, paths: readonly string[]) => Promise<VcsMutationResult>;
    onCommitChanges?: (
        threadId: string,
        message: string,
        stageAll?: boolean,
    ) => Promise<VcsMutationResult>;
}

interface LauncherEntry {
    kind: Exclude<WorkspacePanelKind, "launcher">;
    label: string;
    shortcut: string;
    icon: ReactNode;
    muted?: boolean;
}

interface FileTreeDirNode {
    kind: "dir";
    name: string;
    fullPath: string;
    depth: number;
    fileCount: number;
    children: FileTreeNode[];
}

interface FileTreeFileNode {
    kind: "file";
    name: string;
    fullPath: string;
    depth: number;
}

type FileTreeNode = FileTreeDirNode | FileTreeFileNode;

function buildFileTree(paths: readonly string[]): {
    nodes: FileTreeNode[];
    allDirPaths: string[];
    deepDirPaths: string[];
} {
    interface MutableDir {
        name: string;
        fullPath: string;
        depth: number;
        dirs: Map<string, MutableDir>;
        files: { name: string; fullPath: string; depth: number }[];
    }

    const root: MutableDir = {
        name: "",
        fullPath: "",
        depth: -1,
        dirs: new Map(),
        files: [],
    };

    for (const rawPath of paths) {
        const cleanPath = rawPath.replace(/^\/+/u, "");
        const parts = cleanPath.split("/").filter((part) => part.length > 0);
        if (parts.length === 0) {
            continue;
        }
        let cursor = root;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const segment = parts[i] ?? "";
            const dirPath = parts.slice(0, i + 1).join("/");
            let child = cursor.dirs.get(segment);
            if (child === undefined) {
                child = {
                    name: segment,
                    fullPath: dirPath,
                    depth: i,
                    dirs: new Map(),
                    files: [],
                };
                cursor.dirs.set(segment, child);
            }
            cursor = child;
        }
        const leafName = parts[parts.length - 1] ?? cleanPath;
        cursor.files.push({
            name: leafName,
            fullPath: rawPath,
            depth: parts.length - 1,
        });
    }

    const allDirPaths: string[] = [];
    const deepDirPaths: string[] = [];

    const finalize = (dir: MutableDir): { nodes: FileTreeNode[]; count: number } => {
        const sortedDirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
        const sortedFiles = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
        const out: FileTreeNode[] = [];
        let count = sortedFiles.length;

        for (const sub of sortedDirs) {
            const subResult = finalize(sub);
            allDirPaths.push(sub.fullPath);
            if (sub.depth >= 2) {
                deepDirPaths.push(sub.fullPath);
            }
            count += subResult.count;
            out.push({
                kind: "dir",
                name: sub.name,
                fullPath: sub.fullPath,
                depth: sub.depth,
                fileCount: subResult.count,
                children: subResult.nodes,
            });
        }

        for (const file of sortedFiles) {
            out.push({
                kind: "file",
                name: file.name,
                fullPath: file.fullPath,
                depth: file.depth,
            });
        }

        return { nodes: out, count };
    };

    const { nodes } = finalize(root);
    return { nodes, allDirPaths, deepDirPaths };
}

function formatElapsedSince(iso: string | undefined, nowMs: number): string {
    if (iso === undefined || iso.length === 0) {
        return "0s";
    }
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
        return "0s";
    }
    const sec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
    if (sec < 60) {
        return `${sec}s`;
    }
    const mins = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (mins < 60) {
        return `${mins}m ${String(remSec).padStart(2, "0")}s`;
    }
    const hrs = Math.floor(mins / 60);
    const remMin = mins % 60;
    return `${hrs}h ${String(remMin).padStart(2, "0")}m`;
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
    requestedFilePath,
    onConsumeRequestedFile,
    onListWorkspaceFiles,
    onReadWorkspaceFile,
}: {
    threadId?: string;
    requestedFilePath?: string;
    onConsumeRequestedFile?: () => void;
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
    const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
    const fileReadReqRef = useRef(0);

    useEffect(() => {
        return () => {
            fileReadReqRef.current += 1;
        };
    }, []);

    useEffect(() => {
        fileReadReqRef.current += 1;
        setQuery("");
        setSelectedFile(undefined);
        setFileContent(undefined);
        setFileError(undefined);
        setLoadingFile(false);
        setCollapsedDirs(new Set());
    }, [threadId]);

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

    const fileTree = useMemo(() => buildFileTree(files), [files]);

    // Auto-collapse only deep directories (>= depth 2) when the file list is large;
    // keep shallow directories (depth 0 & 1) auto-expanded so top-level & src/* files are immediately accessible.
    useEffect(() => {
        if (files.length > 30 && fileTree.deepDirPaths.length > 0) {
            setCollapsedDirs(new Set(fileTree.deepDirPaths));
        } else {
            setCollapsedDirs(new Set());
        }
    }, [files.length, fileTree.deepDirPaths]);

    const handleOpenFile = useCallback(
        (path: string): void => {
            if (threadId === undefined) {
                return;
            }
            fileReadReqRef.current += 1;
            const reqId = fileReadReqRef.current;
            setSelectedFile(path);
            setLoadingFile(true);
            setFileError(undefined);
            void onReadWorkspaceFile(threadId, path)
                .then((res) => {
                    if (fileReadReqRef.current === reqId) {
                        setFileContent(res);
                    }
                })
                .catch((err: unknown) => {
                    if (fileReadReqRef.current === reqId) {
                        setFileContent(undefined);
                        setFileError(err instanceof Error ? err.message : String(err));
                    }
                })
                .finally(() => {
                    if (fileReadReqRef.current === reqId) {
                        setLoadingFile(false);
                    }
                });
        },
        [threadId, onReadWorkspaceFile],
    );

    useEffect(() => {
        if (
            requestedFilePath === undefined ||
            requestedFilePath.length === 0 ||
            threadId === undefined
        ) {
            return;
        }
        handleOpenFile(requestedFilePath);
        onConsumeRequestedFile?.();
    }, [requestedFilePath, threadId, handleOpenFile, onConsumeRequestedFile]);

    const toggleDir = (dirPath: string): void => {
        setCollapsedDirs((prev) => {
            const next = new Set(prev);
            if (next.has(dirPath)) {
                next.delete(dirPath);
            } else {
                next.add(dirPath);
            }
            return next;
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

    const isSearching = query.trim().length > 0;
    const allDirsCollapsed =
        fileTree.allDirPaths.length > 0 && collapsedDirs.size >= fileTree.allDirPaths.length;

    const renderTreeNodes = (nodes: readonly FileTreeNode[]): ReactNode =>
        nodes.map((node) => {
            if (node.kind === "dir") {
                const isCollapsed = collapsedDirs.has(node.fullPath);
                return (
                    <div key={`dir:${node.fullPath}`}>
                        <button
                            type="button"
                            className="sheet-dir-row"
                            style={{ paddingLeft: 6 + node.depth * 12 }}
                            aria-expanded={!isCollapsed}
                            onClick={() => toggleDir(node.fullPath)}
                        >
                            {isCollapsed ? (
                                <ChevronRightIcon size={11} className="sheet-dir-chevron" />
                            ) : (
                                <ChevronDownIcon size={11} className="sheet-dir-chevron" />
                            )}
                            <FolderIcon size={12} className="sheet-dir-chevron" />
                            <span className="sheet-dir-name mono" dir="ltr">
                                {node.name}
                            </span>
                            <span className="sheet-dir-count tabular-nums">{node.fileCount}</span>
                        </button>
                        {!isCollapsed ? renderTreeNodes(node.children) : null}
                    </div>
                );
            }

            const isSelected = selectedFile === node.fullPath;
            return (
                <button
                    key={node.fullPath}
                    type="button"
                    role="option"
                    aria-label={node.fullPath}
                    title={node.fullPath}
                    aria-selected={isSelected}
                    className={`sheet-file-row${isSelected ? " sheet-file-row--active" : ""}`}
                    style={{ paddingLeft: 10 + node.depth * 12 }}
                    onClick={() => handleOpenFile(node.fullPath)}
                >
                    <FileIcon size={12} />
                    <span className="sheet-file-path mono" dir="ltr">
                        {node.name}
                    </span>
                </button>
            );
        });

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

            {!isSearching && fileTree.allDirPaths.length > 0 ? (
                <div className="sheet-files-toolbar">
                    <span className="tabular-nums">
                        {files.length} {files.length === 1 ? "file" : "files"}
                    </span>
                    <button
                        type="button"
                        className="sheet-files-tree-toggle"
                        onClick={() =>
                            setCollapsedDirs(
                                allDirsCollapsed ? new Set() : new Set(fileTree.allDirPaths),
                            )
                        }
                    >
                        {allDirsCollapsed ? "Expand all" : "Collapse all"}
                    </button>
                </div>
            ) : null}

            <div className="sheet-files-list" role="listbox" aria-label="Workspace files">
                {loadingList && files.length === 0 ? (
                    <div className="sheet-muted-note">Loading workspace files...</div>
                ) : files.length === 0 ? (
                    <div className="sheet-muted-note">No matching files found.</div>
                ) : isSearching ? (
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
                            <span className="sheet-file-path mono" dir="ltr">
                                {filePath}
                            </span>
                        </button>
                    ))
                ) : (
                    renderTreeNodes(fileTree.nodes)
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

function SideChatTabContent({
    activeThread,
    activeProject,
    sideThreads,
    sideChatMessages,
    onSendSideChat,
    onSelectThread,
    onOpenNewThread,
}: {
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    sideThreads: readonly ThreadRecord[];
    sideChatMessages?: readonly SideChatMessage[];
    onSendSideChat?: (message: string, sideThreadId?: string) => Promise<void>;
    onSelectThread: (threadId: string) => void;
    onOpenNewThread: (projectId?: string) => void;
}) {
    const [selectedSideId, setSelectedSideId] = useState<string | undefined>(sideThreads[0]?.id);
    const [draft, setDraft] = useState("");
    const [sending, setSending] = useState(false);
    const [sendError, setSendError] = useState<string | undefined>(undefined);
    const [localMessages, setLocalMessages] = useState<SideChatMessage[]>([]);

    useEffect(() => {
        if (sideThreads.length === 0) {
            setSelectedSideId(undefined);
            return;
        }
        if (selectedSideId === undefined || !sideThreads.some((t) => t.id === selectedSideId)) {
            setSelectedSideId(sideThreads[0]?.id);
        }
    }, [sideThreads, selectedSideId]);

    useEffect(() => {
        setDraft("");
        setSendError(undefined);
        setLocalMessages([]);
    }, [activeThread?.id, selectedSideId]);

    const activeSideThread = sideThreads.find((t) => t.id === selectedSideId);
    const combinedMessages = useMemo(
        () => [...(sideChatMessages ?? []), ...localMessages],
        [sideChatMessages, localMessages],
    );

    const handleSubmit = async (): Promise<void> => {
        const trimmed = draft.trim();
        if (trimmed.length === 0 || sending) {
            return;
        }
        setDraft("");
        setSendError(undefined);
        const createdAt = new Date().toISOString();

        if (onSendSideChat !== undefined) {
            setSending(true);
            if (sideChatMessages === undefined) {
                setLocalMessages((prev) => [
                    ...prev,
                    {
                        id: `side-u-${Date.now()}`,
                        role: "user",
                        text: trimmed,
                        createdAt,
                    },
                ]);
            }
            try {
                await onSendSideChat(trimmed, activeSideThread?.id);
            } catch (err: unknown) {
                setSendError(err instanceof Error ? err.message : String(err));
            } finally {
                setSending(false);
            }
            return;
        }

        // Graceful offline/unwired mode: keep quick prompt history and point user to New Session
        setLocalMessages((prev) => [
            ...prev,
            {
                id: `side-u-${Date.now()}`,
                role: "user",
                text: trimmed,
                createdAt,
            },
            {
                id: `side-s-${Date.now() + 1}`,
                role: "system",
                text: "No live side-chat runner attached. Click New Session to start a dedicated side thread.",
            },
        ]);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void handleSubmit();
        }
    };

    return (
        <div className="sidechat-panel" data-testid="sheet-sidechat-panel">
            <div className="sheet-pane-head">
                <span className="settings-subhead">Side Chat</span>
                <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => onOpenNewThread(activeProject?.id)}
                >
                    <PlusIcon size={12} />
                    <span>New Session</span>
                </Button>
            </div>

            {sideThreads.length > 0 ? (
                <div className="sidechat-threads-bar" role="tablist" aria-label="Side threads">
                    {sideThreads.map((thread) => {
                        const isSelected = thread.id === activeSideThread?.id;
                        return (
                            <button
                                key={thread.id}
                                type="button"
                                role="tab"
                                aria-selected={isSelected}
                                className={`sidechat-thread-chip${isSelected ? " sidechat-thread-chip--active" : ""}`}
                                onClick={() => setSelectedSideId(thread.id)}
                            >
                                <span className={getRunStateDotClass(thread.runState)} />
                                <span className="sidechat-thread-chip-title" dir="auto">
                                    {thread.title}
                                </span>
                            </button>
                        );
                    })}
                </div>
            ) : null}

            <div className="sidechat-status-bar">
                <span className="sidechat-status-title" dir="auto">
                    {activeSideThread !== undefined
                        ? `Linked: ${activeSideThread.title}`
                        : activeThread !== undefined
                          ? "No side thread yet — send a prompt to start one."
                          : "Select a project session to start a side chat."}
                </span>
                {activeSideThread !== undefined ? (
                    <Button
                        variant="ghost"
                        size="xs"
                        title="Open in main view"
                        onClick={() => onSelectThread(activeSideThread.id)}
                    >
                        <span>Open</span>
                        <ArrowUpRightIcon size={11} />
                    </Button>
                ) : null}
            </div>

            <div className="sidechat-messages" aria-label="Side chat transcript">
                {combinedMessages.length === 0 ? (
                    <div className="sidechat-empty">
                        <MessageSquareIcon size={16} />
                        <span>
                            Ask a quick side question, test an idea, or inspect code without
                            interrupting your main thread.
                        </span>
                    </div>
                ) : (
                    combinedMessages.map((msg) => (
                        <div key={msg.id} className={`sidechat-msg sidechat-msg--${msg.role}`}>
                            {msg.role !== "system" ? (
                                <div className="sidechat-msg-meta">
                                    <span>{msg.role === "user" ? "You" : "Assistant"}</span>
                                    {msg.createdAt !== undefined ? (
                                        <span>{formatTimeShort(msg.createdAt)}</span>
                                    ) : null}
                                </div>
                            ) : null}
                            <div dir="auto">{msg.text}</div>
                        </div>
                    ))
                )}
            </div>

            {sendError !== undefined ? (
                <div className="sidechat-error" role="alert">
                    {sendError}
                </div>
            ) : null}

            <div className="sidechat-composer">
                <Textarea
                    rows={3}
                    aria-label="Side chat message"
                    placeholder={
                        activeSideThread !== undefined
                            ? `Message ${activeSideThread.title}... (Enter to send)`
                            : "Ask a side question... (Enter to start side chat)"
                    }
                    disabled={sending}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={handleKeyDown}
                />
                <div className="sidechat-composer-actions">
                    <span className="sidechat-hint">Shift+Enter for newline</span>
                    <Button
                        variant="primary"
                        size="xs"
                        disabled={sending || draft.trim().length === 0}
                        onClick={() => void handleSubmit()}
                    >
                        <SendIcon size={11} />
                        <span>{sending ? "Sending..." : "Send"}</span>
                    </Button>
                </div>
            </div>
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
    terminalWsUrl,
    terminalToken,
    vcsBranches,
    compareBaseRef,
    onChangeCompareBaseRef,
    onEditDiffComment,
    onDeleteDiffComment,
    sideThreads,
    sideChatMessages,
    onSendSideChat,
    requestedFilePath,
    onConsumeRequestedFile,
    globalSettings,
    diffIgnoreWhitespace,
    onToggleDiffIgnoreWhitespace,
    onSendReviewToAgent,
    onStageChanges,
    onUnstageChanges,
    onDiscardChanges,
    onCommitChanges,
}: WorkspaceSheetProps) {
    const [nowMs, setNowMs] = useState(() => Date.now());
    const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

    const sessionNodes = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const family = allThreads.filter((thread) => thread.sid === activeThread.sid);
        return flattenThreadTree(buildThreadTree(family));
    }, [activeThread, allThreads]);

    const hasSubagents = sessionNodes.some((n) => n.thread.parentThreadId !== undefined);
    const hasRunningSubagent = sessionNodes.some((n) => isThreadActiveRunState(n.thread.runState));

    const effectiveSideThreads = useMemo(() => {
        if (sideThreads !== undefined) {
            return sideThreads;
        }
        if (activeThread === undefined) {
            return [];
        }
        return allThreads.filter(
            (t) =>
                t.projectId === activeThread.projectId &&
                t.id !== activeThread.id &&
                t.parentThreadId === undefined &&
                t.lifecycle === "alive",
        );
    }, [sideThreads, activeThread, allThreads]);

    // Live elapsed timer ONLY when Subagents tab is open and at least one thread is actively running
    useEffect(() => {
        if (!open || activeTab?.kind !== "subagents" || !hasRunningSubagent) {
            return undefined;
        }
        setNowMs(Date.now());
        const timer = setInterval(() => {
            setNowMs(Date.now());
        }, 1_000);
        return () => clearInterval(timer);
    }, [open, activeTab?.kind, hasRunningSubagent]);

    // Escape closes WorkspaceSheet when not composing, no dialog is open, and focus is outside text inputs
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleEscape = (event: globalThis.KeyboardEvent): void => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey
            ) {
                return;
            }
            if (document.querySelector(".ui-dialog") !== null) {
                return;
            }
            const target = event.target as HTMLElement | null;
            if (
                target !== null &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable)
            ) {
                return;
            }
            event.preventDefault();
            onCloseSheet();
        };
        window.addEventListener("keydown", handleEscape);
        return () => window.removeEventListener("keydown", handleEscape);
    }, [open, onCloseSheet]);

    // Single-key shortcuts (B/T/F/D/M/A/S) when Open Panel launcher is active
    useEffect(() => {
        if (!open || activeTab?.kind !== "launcher") {
            return undefined;
        }
        const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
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
                            <Suspense fallback={null}>
                                <LazyDiffPanel
                                    threadId={activeThread?.id}
                                    files={diffFiles}
                                    comments={diffComments}
                                    onAddComment={onAddDiffComment}
                                    onResolveComment={onResolveDiffComment}
                                    onRefreshDiff={onRefreshDiff}
                                    vcsBranches={vcsBranches}
                                    compareBaseRef={compareBaseRef}
                                    onChangeCompareBaseRef={onChangeCompareBaseRef}
                                    onEditComment={onEditDiffComment}
                                    onDeleteComment={onDeleteDiffComment}
                                    globalSettings={globalSettings}
                                    diffIgnoreWhitespace={diffIgnoreWhitespace}
                                    onToggleDiffIgnoreWhitespace={onToggleDiffIgnoreWhitespace}
                                    onSendReviewToAgent={onSendReviewToAgent}
                                    onStageChanges={onStageChanges}
                                    onUnstageChanges={onUnstageChanges}
                                    onDiscardChanges={onDiscardChanges}
                                    onCommitChanges={onCommitChanges}
                                />
                            </Suspense>
                        </div>
                    ) : null}

                    {activeTab.kind === "files" ? (
                        <FilesTabContent
                            threadId={activeThread?.id}
                            requestedFilePath={requestedFilePath}
                            onConsumeRequestedFile={onConsumeRequestedFile}
                            onListWorkspaceFiles={onListWorkspaceFiles}
                            onReadWorkspaceFile={onReadWorkspaceFile}
                        />
                    ) : null}

                    {activeTab.kind === "terminal" ? (
                        <Suspense fallback={null}>
                            <LazyTerminalDrawer
                                open
                                embedded
                                activeThread={activeThread}
                                scripts={activeProject?.scripts}
                                onRunCommand={onRunTerminalCommand}
                                onClose={onCloseSheet}
                                terminalWsUrl={terminalWsUrl}
                                terminalToken={terminalToken}
                            />
                        </Suspense>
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
                                        const modelLabel = thread.model ?? drv?.config.model;
                                        const activityIso = thread.lastActivity ?? thread.updatedAt;
                                        const relActivity = formatRelativeTime(activityIso, nowMs);
                                        const elapsedText = running
                                            ? formatElapsedSince(
                                                  thread.updatedAt || thread.createdAt,
                                                  nowMs,
                                              )
                                            : undefined;

                                        return (
                                            <div
                                                key={thread.id}
                                                className={`context-subagent-row context-subagent-row--rich${isCurrent ? " context-subagent-row--active" : ""}`}
                                                style={{ paddingLeft: 8 + depth * 14 }}
                                            >
                                                <button
                                                    type="button"
                                                    className="context-subagent-btn context-subagent-btn--rich"
                                                    dir="ltr"
                                                    onClick={() => onSelectThread(thread.id)}
                                                >
                                                    <div className="context-subagent-top">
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
                                                        {relActivity.length > 0 ? (
                                                            <span
                                                                className="context-subagent-time tabular-nums"
                                                                title={formatTimeShort(activityIso)}
                                                            >
                                                                {relActivity}
                                                            </span>
                                                        ) : null}
                                                    </div>

                                                    <div className="context-subagent-meta">
                                                        <Badge variant="neutral" size="xs" mono>
                                                            {formatDriverLabel(thread.driverKind)}
                                                            {modelLabel !== undefined &&
                                                            modelLabel.length > 0
                                                                ? ` · ${modelLabel}`
                                                                : ""}
                                                        </Badge>
                                                        {elapsedText !== undefined ? (
                                                            <Badge variant="blue" size="xs" mono>
                                                                <span className="context-subagent-elapsed tabular-nums">
                                                                    <ClockIcon size={10} />
                                                                    {elapsedText}
                                                                </span>
                                                            </Badge>
                                                        ) : null}
                                                        {thread.pendingApprovalCount > 0 ? (
                                                            <Badge variant="amber" size="xs" mono>
                                                                <span className="context-subagent-approval tabular-nums">
                                                                    <ShieldAlertIcon size={10} />
                                                                    {
                                                                        thread.pendingApprovalCount
                                                                    }{" "}
                                                                    {thread.pendingApprovalCount ===
                                                                    1
                                                                        ? "approval"
                                                                        : "approvals"}
                                                                </span>
                                                            </Badge>
                                                        ) : null}
                                                    </div>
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
                        <SideChatTabContent
                            activeThread={activeThread}
                            activeProject={activeProject}
                            sideThreads={effectiveSideThreads}
                            sideChatMessages={sideChatMessages}
                            onSendSideChat={onSendSideChat}
                            onSelectThread={onSelectThread}
                            onOpenNewThread={onOpenNewThread}
                        />
                    ) : null}
                </div>
            </aside>
        </>
    );
}
