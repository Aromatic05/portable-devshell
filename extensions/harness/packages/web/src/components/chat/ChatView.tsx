import type {
    ConnectionState,
    TerminalExecResponse,
    ThreadDetailState,
} from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalProfile,
    type ApprovalRecord,
    type AttachmentRecord,
    type DiffFileRecord,
    type DriverStatusEntry,
    type ExecutionMode,
    type FavoriteModelRef,
    type GlobalSettings,
    type InstanceStatusEntry,
    type InteractMode,
    type ProjectRecord,
    type ProjectScriptRecord,
    type ReasoningEffort,
    type SlashCommandDescriptor,
    type StepItem,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type ToolCallVisibility,
    type UserQuestionRecord,
    type VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import {
    getMonogramTone,
    getProjectMonogram,
    getStepItemSearchableText,
    groupTranscriptBlocks,
    isThreadActiveRunState,
    pickBestDefaultDriverId,
} from "../../lib/format.js";
import { ThreadDetailsCard } from "../inspector/ThreadDetailsCard.js";
import { Button } from "../ui/Button.js";
import {
    ArrowDownIcon,
    CheckIcon,
    CommandIcon,
    CopyIcon,
    ListDetailsIcon,
    MenuIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    SparklesIcon,
    StopIcon,
} from "../ui/Icons.js";
import { BranchToolbar } from "./BranchToolbar.js";
import { ChatComposer } from "./ChatComposer.js";
import { ComposerBanner, type ResolveApprovalPayload } from "./ComposerBanner.js";
import type { TriggerSuggestion } from "./ComposerTriggerPopover.js";
import { FindBar } from "./FindBar.js";
import { InboxPopover } from "./InboxPopover.js";
import { QuestionBanner, type AnswerQuestionPayload } from "./QuestionBanner.js";
import { StepItemView, TurnWorkGroup } from "./StepItemView.js";

const LazyTerminalDrawer = lazy(() =>
    import("../inspector/TerminalDrawer.js").then((m) => ({ default: m.TerminalDrawer })),
);

export interface ChatViewProps {
    connectionState: ConnectionState;
    connectionError?: string;
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    projects: readonly ProjectRecord[];
    threadDetail?: ThreadDetailState;
    toolSurfaceStats?: ThreadToolSurfaceStats;
    globalSettings?: GlobalSettings;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    favoriteModels: readonly FavoriteModelRef[];
    skills: readonly SlashCommandDescriptor[];
    pendingApprovals: readonly ApprovalRecord[];
    pendingQuestions?: readonly UserQuestionRecord[];
    diffFiles: readonly DiffFileRecord[];
    vcsStatus?: VcsStatusResponse;
    vcsLoading?: boolean;
    terminalWsUrl?: string;
    terminalToken?: string;
    sidebarCollapsed: boolean;
    detailsOpen: boolean;
    terminalOpen: boolean;
    sheetOpen: boolean;
    pendingScriptCommand?: string;
    findOpen: boolean;
    onCloseFind: () => void;
    onSelectThread: (threadId: string) => void;
    onSendMessage: (
        threadId: string,
        message: string,
        mode: InteractMode,
        executionMode: ExecutionMode,
        attachments?: readonly AttachmentRecord[],
    ) => void;
    onLaunchpadSend: (input: {
        projectId?: string;
        driverInstanceId?: string;
        model?: string;
        reasoningEffort?: ReasoningEffort;
        approvalProfile?: ApprovalProfile;
        executionMode: ExecutionMode;
        message: string;
        attachments?: readonly AttachmentRecord[];
    }) => void;
    onOpenScratchSession: (instance?: string) => void | Promise<void>;
    onAbortThread: (threadId: string) => void;
    onRollbackTurn: (threadId: string, turnId: string) => void;
    onCompactThread: (threadId: string) => void;
    onClearThread: (threadId: string) => void;
    onForkThread: (threadId: string) => void;
    onSelectModel: (threadId: string, driverInstanceId: string, model?: string) => void;
    onToggleFavoriteModel: (driverInstanceId: string, model: string) => void;
    onRefreshDriverModels: (driverInstanceId: string) => void | Promise<void>;
    onRefreshDriverUsage: (driverInstanceId: string) => Promise<void>;
    onChangeReasoningEffort: (threadId: string, effort: ReasoningEffort) => void;
    onChangeApprovalProfile: (threadId: string, profile: ApprovalProfile) => void;
    onChangeExecutionMode: (threadId: string, mode: ExecutionMode) => void;
    onSteerQueuedTurn: (threadId: string, turnId: string, message: string) => void;
    onEditQueuedTurn: (threadId: string, turnId: string, message: string) => void;
    onCancelQueuedTurn: (threadId: string, turnId: string) => void;
    onResolveApproval: (payload: ResolveApprovalPayload) => Promise<void>;
    onAnswerQuestion?: (payload: AnswerQuestionPayload) => Promise<void>;
    onSearchWorkspaceFiles: (threadId: string, query: string) => Promise<string[]>;
    onUploadAttachment: (input: {
        name: string;
        mimeType: string;
        dataBase64: string;
    }) => Promise<AttachmentRecord>;
    onRunTerminalCommand: (threadId: string, command: string) => Promise<TerminalExecResponse>;
    onRunScript: (script: ProjectScriptRecord) => void;
    onConsumePendingScript: () => void;
    onSwitchBranch: (branch: string, options?: { create?: boolean }) => Promise<void>;
    onRefreshVcs: () => void;
    onSwitchInstance: (instanceName: string) => void;
    onToggleWorktree: (useWorktree: boolean) => void;
    onOpenFile: (path: string, line?: number) => void;
    onRunCommand: (command: string) => void;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
    onOpenSpawnModal: () => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string, tab?: "general" | "automation") => void;
    onOpenSettings: (tab: "general" | "providers" | "memory") => void;
    onOpenCommandPalette: () => void;
    onToggleSidebarCollapse: () => void;
    onToggleDetails: () => void;
    onCloseDetails?: () => void;
    onToggleTerminal: () => void;
    onToggleSheet: () => void;
    onOpenDiffSheet: () => void;
    onOpenSubagentsSheet: () => void;
    onToggleMobileSidebar: () => void;
    onCopyPath: (path: string) => void;
}

function isInstanceRemote(
    instanceName: string | undefined,
    instances: readonly InstanceStatusEntry[],
): boolean {
    if (instanceName === undefined || instanceName.length === 0) {
        return false;
    }
    const found = instances.find((entry) => entry.name === instanceName);
    if (found !== undefined) {
        return found.kind !== undefined && found.kind !== "local";
    }
    return instanceName !== "local";
}

function filterItemsByToolVisibility(
    items: readonly StepItem[],
    visibility: ToolCallVisibility,
): StepItem[] {
    if (visibility === "showAll") {
        return [...items];
    }
    return items.filter((item) => {
        if (visibility === "hideSuccessful") {
            return !(item.kind === "tool_call" && item.status === "completed");
        }
        if (visibility === "hideAll") {
            return item.kind !== "tool_call";
        }
        // zen mode: keep conversational messages, approvals, diff summaries, and error/warning notices
        if (item.kind === "tool_call" || item.kind === "thinking" || item.kind === "agent_event") {
            return false;
        }
        if (item.kind === "system_notice" && item.level === "info") {
            return false;
        }
        return true;
    });
}

export function ChatView({
    connectionState,
    connectionError,
    activeThread,
    activeProject,
    projects,
    threadDetail,
    toolSurfaceStats,
    globalSettings,
    allThreads,
    drivers,
    instances,
    favoriteModels,
    skills,
    pendingApprovals,
    pendingQuestions = [],
    diffFiles,
    vcsStatus,
    vcsLoading = false,
    terminalWsUrl,
    terminalToken,
    sidebarCollapsed,
    detailsOpen,
    terminalOpen,
    sheetOpen,
    pendingScriptCommand,
    findOpen,
    onCloseFind,
    onSelectThread,
    onSendMessage,
    onLaunchpadSend,
    onOpenScratchSession,
    onAbortThread,
    onRollbackTurn,
    onCompactThread,
    onClearThread,
    onForkThread,
    onSelectModel,
    onToggleFavoriteModel,
    onRefreshDriverModels,
    onRefreshDriverUsage,
    onChangeReasoningEffort,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    onSteerQueuedTurn,
    onEditQueuedTurn,
    onCancelQueuedTurn,
    onResolveApproval,
    onAnswerQuestion,
    onSearchWorkspaceFiles,
    onUploadAttachment,
    onRunTerminalCommand,
    onRunScript,
    onConsumePendingScript,
    onSwitchBranch,
    onRefreshVcs,
    onSwitchInstance,
    onToggleWorktree,
    onOpenFile,
    onRunCommand,
    onResync,
    onApplyToken,
    onClearToken,
    onOpenSpawnModal,
    onOpenNewProject,
    onOpenProjectSettings,
    onOpenSettings,
    onOpenCommandPalette,
    onToggleSidebarCollapse,
    onToggleDetails,
    onCloseDetails,
    onToggleTerminal,
    onToggleSheet,
    onOpenDiffSheet,
    onOpenSubagentsSheet,
    onToggleMobileSidebar,
    onCopyPath,
}: ChatViewProps) {
    const [copiedPath, setCopiedPath] = useState(false);
    const copiedPathTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [inboxOpen, setInboxOpen] = useState(false);
    const [terminalMounted, setTerminalMounted] = useState(terminalOpen);

    useEffect(() => {
        if (terminalOpen) {
            setTerminalMounted(true);
        }
    }, [terminalOpen]);

    useEffect(() => {
        if (detailsOpen) {
            setInboxOpen(false);
        }
    }, [detailsOpen]);

    const handleInboxOpenChange = useStableCallback((nextOpen: boolean): void => {
        setInboxOpen(nextOpen);
        if (nextOpen && detailsOpen) {
            if (onCloseDetails !== undefined) {
                onCloseDetails();
            } else {
                onToggleDetails();
            }
        }
    });

    const handleToggleDetailsClick = useStableCallback((): void => {
        if (!detailsOpen) {
            setInboxOpen(false);
        }
        onToggleDetails();
    });

    useEffect(() => {
        return () => {
            if (copiedPathTimerRef.current !== undefined) {
                clearTimeout(copiedPathTimerRef.current);
                copiedPathTimerRef.current = undefined;
            }
        };
    }, []);

    const effectiveGlobalSettings = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;

    // Launchpad state (synced from selected project -> driver -> globalSettings defaults)
    const initialLaunchProject = projects[0];
    const initialLaunchDriverId =
        initialLaunchProject?.defaultDriverInstanceId ??
        (pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
    const initialLaunchDriver = drivers.find((d) => d.config.id === initialLaunchDriverId);

    const [launchProjectId, setLaunchProjectId] = useState<string>(initialLaunchProject?.id ?? "");
    const [launchDriverId, setLaunchDriverId] = useState<string>(initialLaunchDriverId);
    const [launchModel, setLaunchModel] = useState<string | undefined>(
        initialLaunchProject?.defaultModel ?? initialLaunchDriver?.config.model,
    );
    const [launchEffort, setLaunchEffort] = useState<ReasoningEffort | undefined>(
        initialLaunchProject?.defaultReasoningEffort ??
            initialLaunchDriver?.config.defaultReasoningEffort,
    );
    const [launchProfile, setLaunchProfile] = useState<ApprovalProfile>(
        initialLaunchProject?.defaultApprovalProfile ??
            initialLaunchDriver?.config.defaultApprovalProfile ??
            effectiveGlobalSettings.defaultApprovalProfile,
    );
    const [launchMode, setLaunchMode] = useState<ExecutionMode>(
        initialLaunchProject?.defaultExecutionMode ??
            initialLaunchDriver?.config.defaultExecutionMode ??
            effectiveGlobalSettings.defaultExecutionMode,
    );

    const launchTouchedProfileRef = useRef(false);
    const launchTouchedModeRef = useRef(false);

    useEffect(() => {
        const selectedProj = projects.find((p) => p.id === launchProjectId) ?? projects[0];
        const selectedDrv = drivers.find((d) => d.config.id === launchDriverId);
        if (!launchTouchedProfileRef.current) {
            setLaunchProfile(
                selectedProj?.defaultApprovalProfile ??
                    selectedDrv?.config.defaultApprovalProfile ??
                    effectiveGlobalSettings.defaultApprovalProfile,
            );
        }
        if (!launchTouchedModeRef.current) {
            setLaunchMode(
                selectedProj?.defaultExecutionMode ??
                    selectedDrv?.config.defaultExecutionMode ??
                    effectiveGlobalSettings.defaultExecutionMode,
            );
        }
    }, [
        effectiveGlobalSettings.defaultApprovalProfile,
        effectiveGlobalSettings.defaultExecutionMode,
        projects,
        drivers,
        launchProjectId,
        launchDriverId,
    ]);

    const applyLaunchProjectDefaults = useStableCallback((project: ProjectRecord): void => {
        setLaunchProjectId(project.id);
        const preferredDriverId =
            project.defaultDriverInstanceId ??
            (pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
        const matchedDriver = drivers.find((d) => d.config.id === preferredDriverId);
        setLaunchDriverId(preferredDriverId);
        setLaunchModel(project.defaultModel ?? matchedDriver?.config.model);
        setLaunchEffort(
            project.defaultReasoningEffort ?? matchedDriver?.config.defaultReasoningEffort,
        );
        launchTouchedProfileRef.current = false;
        launchTouchedModeRef.current = false;
        setLaunchProfile(
            project.defaultApprovalProfile ??
                matchedDriver?.config.defaultApprovalProfile ??
                effectiveGlobalSettings.defaultApprovalProfile,
        );
        setLaunchMode(
            project.defaultExecutionMode ??
                matchedDriver?.config.defaultExecutionMode ??
                effectiveGlobalSettings.defaultExecutionMode,
        );
    });

    // In-thread find state
    const [findQuery, setFindQuery] = useState("");
    const [findIndex, setFindIndex] = useState(0);

    // Sticky auto-scroll state
    const transcriptRef = useRef<HTMLDivElement | null>(null);
    const transcriptInnerRef = useRef<HTMLDivElement | null>(null);
    const stickyRef = useRef(true);
    const [isAtBottom, setIsAtBottom] = useState(true);

    const activeThreadId = activeThread?.id;

    useEffect(() => {
        if (launchProjectId.length === 0 && projects[0] !== undefined) {
            applyLaunchProjectDefaults(projects[0]);
        }
    }, [launchProjectId, projects, applyLaunchProjectDefaults]);

    useEffect(() => {
        if (launchDriverId.length === 0 && drivers[0] !== undefined) {
            const preferredId = pickBestDefaultDriverId(drivers) || drivers[0].config.id;
            const preferred = drivers.find((d) => d.config.id === preferredId) ?? drivers[0];
            setLaunchDriverId(preferred.config.id);
            setLaunchModel((prev) => prev ?? preferred.config.model);
        }
    }, [launchDriverId, drivers]);

    useEffect(() => {
        stickyRef.current = true;
        setIsAtBottom(true);
        setFindQuery("");
        setFindIndex(0);
    }, [activeThreadId]);

    useEffect(() => {
        if (!findOpen) {
            setFindQuery("");
            setFindIndex(0);
        }
    }, [findOpen]);

    const items = useMemo(() => threadDetail?.items ?? [], [threadDetail?.items]);
    const turns = useMemo(() => threadDetail?.turns ?? [], [threadDetail?.turns]);
    const queuedTurns = useMemo(() => threadDetail?.queuedTurns ?? [], [threadDetail?.queuedTurns]);
    const availableCommands = useMemo(
        () => threadDetail?.availableCommands ?? [],
        [threadDetail?.availableCommands],
    );

    const isRunning = activeThread !== undefined && isThreadActiveRunState(activeThread.runState);
    const visibleItems = useMemo(
        () => filterItemsByToolVisibility(items, effectiveGlobalSettings.toolCallVisibility),
        [items, effectiveGlobalSettings.toolCallVisibility],
    );

    const transcriptBlocks = useMemo(
        () => groupTranscriptBlocks(visibleItems, turns, isRunning),
        [visibleItems, turns, isRunning],
    );

    const matchingItemIds = useMemo(() => {
        const needle = findQuery.trim().toLowerCase();
        if (!findOpen || needle.length === 0) {
            return [];
        }
        const ids: string[] = [];
        for (const item of visibleItems) {
            if (getStepItemSearchableText(item).toLowerCase().includes(needle)) {
                ids.push(item.id);
            }
        }
        return ids;
    }, [findOpen, findQuery, visibleItems]);

    const safeFindIndex = matchingItemIds.length === 0 ? 0 : findIndex % matchingItemIds.length;
    const activeMatchItemId =
        matchingItemIds.length > 0 ? matchingItemIds[safeFindIndex] : undefined;

    useEffect(() => {
        if (activeMatchItemId === undefined) {
            return;
        }
        const el = transcriptRef.current?.querySelector<HTMLElement>(
            `[data-item-id="${activeMatchItemId}"]`,
        );
        if (el !== null && el !== undefined && typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "center" });
        }
    }, [activeMatchItemId]);

    const scrollToBottom = useStableCallback((): void => {
        const el = transcriptRef.current;
        if (el === null) {
            return;
        }
        el.scrollTop = el.scrollHeight;
        stickyRef.current = true;
        setIsAtBottom(true);
    });

    const handleTranscriptScroll = useStableCallback((): void => {
        const el = transcriptRef.current;
        if (el === null) {
            return;
        }
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nearBottom = distance < 64;
        stickyRef.current = nearBottom;
        setIsAtBottom(nearBottom);
    });

    const lastItem = items.length > 0 ? items[items.length - 1] : undefined;
    const lastItemLen =
        lastItem !== undefined
            ? "text" in lastItem
                ? lastItem.text.length
                : lastItem.kind === "tool_call"
                  ? (lastItem.output?.length ?? 0)
                  : 0
            : 0;

    useLayoutEffect(() => {
        const el = transcriptRef.current;
        if (el === null || !stickyRef.current) {
            return;
        }
        el.scrollTop = el.scrollHeight;
    }, [items.length, lastItemLen, activeThreadId]);

    useEffect(() => {
        const inner = transcriptInnerRef.current;
        if (inner === null || typeof ResizeObserver === "undefined") {
            return undefined;
        }
        const observer = new ResizeObserver(() => {
            if (stickyRef.current && transcriptRef.current !== null) {
                transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
            }
        });
        observer.observe(inner);
        return () => observer.disconnect();
    }, [activeThreadId]);

    const threadByPath = useMemo(() => {
        const map = new Map<string, ThreadRecord>();
        for (const thread of allThreads) {
            map.set(thread.path, thread);
        }
        return map;
    }, [allThreads]);

    const activeDriverEntry = useMemo(
        () =>
            activeThread === undefined
                ? undefined
                : drivers.find((entry) => entry.config.id === activeThread.driverInstanceId),
        [activeThread, drivers],
    );

    const effectiveExecutionMode: ExecutionMode =
        activeThread?.executionMode ??
        activeProject?.defaultExecutionMode ??
        activeDriverEntry?.config.defaultExecutionMode ??
        effectiveGlobalSettings.defaultExecutionMode;
    const effectiveApprovalProfile: ApprovalProfile =
        activeThread?.approvalProfile ??
        activeProject?.defaultApprovalProfile ??
        activeDriverEntry?.config.defaultApprovalProfile ??
        effectiveGlobalSettings.defaultApprovalProfile;
    const canSteer = activeDriverEntry?.capabilities.steer ?? true;
    const canRollback = activeDriverEntry?.capabilities.rollbackConversation === true;

    const handleSend = useStableCallback(
        (message: string, mode: InteractMode, attachments?: readonly AttachmentRecord[]): void => {
            if (activeThread === undefined) {
                return;
            }
            stickyRef.current = true;
            setIsAtBottom(true);
            onSendMessage(activeThread.id, message, mode, effectiveExecutionMode, attachments);
        },
    );

    const handleAbort = useStableCallback((): void => {
        if (activeThread !== undefined) {
            onAbortThread(activeThread.id);
        }
    });

    const handleJumpToPath = useStableCallback((path: string): void => {
        const match = threadByPath.get(path);
        if (match !== undefined) {
            onSelectThread(match.id);
        }
    });

    const handleCopyActivePath = useStableCallback((): void => {
        if (activeThread === undefined) {
            return;
        }
        onCopyPath(activeThread.path);
        setCopiedPath(true);
        if (copiedPathTimerRef.current !== undefined) {
            clearTimeout(copiedPathTimerRef.current);
        }
        copiedPathTimerRef.current = setTimeout(() => {
            setCopiedPath(false);
            copiedPathTimerRef.current = undefined;
        }, 1400);
    });

    const handleRollback = useStableCallback((turnId: string): void => {
        if (activeThread !== undefined) {
            onRollbackTurn(activeThread.id, turnId);
        }
    });

    const handleSlashAction = useStableCallback(
        (action: NonNullable<TriggerSuggestion["action"]>): void => {
            switch (action) {
                case "compact":
                    if (activeThread !== undefined) {
                        onCompactThread(activeThread.id);
                    }
                    break;
                case "spawn":
                    onOpenSpawnModal();
                    break;
                case "diff":
                    onOpenDiffSheet();
                    break;
                case "memory":
                    onOpenSettings("memory");
                    break;
                case "clear":
                    if (activeThread !== undefined) {
                        onClearThread(activeThread.id);
                    }
                    break;
                case "fork":
                    if (activeThread !== undefined) {
                        onForkThread(activeThread.id);
                    }
                    break;
                case "usage":
                    onOpenSettings("providers");
                    break;
                case "settings":
                    onOpenSettings("general");
                    break;
                case "rollback": {
                    if (activeThread !== undefined) {
                        const lastCheckpointTurn = [...turns]
                            .reverse()
                            .find((t) => t.checkpointRef !== undefined);
                        if (lastCheckpointTurn !== undefined) {
                            onRollbackTurn(activeThread.id, lastCheckpointTurn.id);
                        }
                    }
                    break;
                }
            }
        },
    );

    const connectionStatusPill =
        connectionState === "connected" ? null : (
            <button
                type="button"
                className={`connection-status-pill${
                    connectionState === "reconnecting" || connectionState === "connecting"
                        ? " connection-status-pill--reconnecting"
                        : " connection-status-pill--disconnected"
                }`}
                role="status"
                aria-live="polite"
                data-testid="connection-status-pill"
                title={
                    connectionState === "auth_failed"
                        ? "Authentication required"
                        : connectionState === "reconnecting" || connectionState === "connecting"
                          ? "Reconnecting to daemon — click to retry"
                          : "Disconnected from daemon — click to reconnect"
                }
                onClick={connectionState === "auth_failed" ? undefined : onResync}
            >
                <span
                    className={`connection-status-dot${
                        connectionState === "reconnecting" || connectionState === "connecting"
                            ? " connection-status-dot--pulse"
                            : ""
                    }`}
                    aria-hidden="true"
                />
                <span>
                    {connectionState === "reconnecting"
                        ? "Reconnecting..."
                        : connectionState === "connecting"
                          ? "Connecting..."
                          : connectionState === "auth_failed"
                            ? "Auth required"
                            : "Disconnected · Reconnect"}
                </span>
            </button>
        );

    // Empty / New Session Launchpad
    if (activeThread === undefined) {
        const selectedLaunchProject = projects.find((p) => p.id === launchProjectId) ?? projects[0];
        const headline =
            selectedLaunchProject !== undefined
                ? `What would you like to build in ${selectedLaunchProject.name}?`
                : "What would you like to build?";

        return (
            <main className="chat-workspace">
                <header className="chat-topbar">
                    <div className="chat-topbar-left">
                        <Button
                            variant="ghost"
                            size="icon"
                            className="mobile-only"
                            aria-label="Open sidebar"
                            title="Open sidebar"
                            onClick={onToggleMobileSidebar}
                        >
                            <MenuIcon size={16} />
                        </Button>
                        {sidebarCollapsed ? (
                            <Button
                                variant="ghost"
                                size="icon"
                                className="desktop-only"
                                aria-label="Expand sidebar"
                                title="Expand sidebar"
                                onClick={onToggleSidebarCollapse}
                            >
                                <PanelLeftIcon size={16} />
                            </Button>
                        ) : null}
                        <span className="topbar-thread-title">New Session</span>
                    </div>

                    <div className="chat-topbar-right">
                        <InboxPopover
                            pendingApprovals={pendingApprovals}
                            pendingQuestions={pendingQuestions}
                            threads={allThreads}
                            open={inboxOpen}
                            onOpenChange={handleInboxOpenChange}
                            onResolveApproval={onResolveApproval}
                            onAnswerQuestion={onAnswerQuestion}
                            onSelectThread={onSelectThread}
                        />
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Command palette"
                            title="Command palette (⌘K)"
                            onClick={onOpenCommandPalette}
                        >
                            <CommandIcon size={15} />
                        </Button>
                        <Button
                            variant={sheetOpen ? "secondary" : "ghost"}
                            size="icon"
                            aria-label="Toggle workspace sheet"
                            title="Toggle workspace sheet"
                            onClick={onToggleSheet}
                        >
                            <PanelRightIcon size={16} />
                        </Button>
                    </div>
                </header>

                <div className="launchpad-view">
                    {connectionStatusPill}
                    <div className="launchpad-container">
                        <h1 className="launchpad-headline">{headline}</h1>

                        <ComposerBanner
                            connectionState={connectionState}
                            connectionError={connectionError}
                            pendingApprovals={pendingApprovals}
                            queuedTurns={[]}
                            onResolveApproval={onResolveApproval}
                            onResync={onResync}
                            onApplyToken={onApplyToken}
                            onClearToken={onClearToken}
                        />

                        {projects.length > 1 ? (
                            <div className="launchpad-project-row">
                                {projects.map((proj) => {
                                    const selected = proj.id === selectedLaunchProject?.id;
                                    const tone = getMonogramTone(proj.name);
                                    return (
                                        <button
                                            key={proj.id}
                                            type="button"
                                            className={`launchpad-project-pill${selected ? " launchpad-project-pill--active" : ""}`}
                                            onClick={() => applyLaunchProjectDefaults(proj)}
                                        >
                                            <span
                                                className={`project-monogram project-monogram--${tone}`}
                                                aria-hidden="true"
                                            >
                                                {getProjectMonogram(proj.name)}
                                            </span>
                                            <span>{proj.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}

                        <ChatComposer
                            draftKey="launchpad"
                            historyScopeKey={
                                selectedLaunchProject !== undefined
                                    ? `project:${selectedLaunchProject.id}`
                                    : "launchpad"
                            }
                            disabled={false}
                            isRunning={false}
                            canSteer={false}
                            drivers={drivers}
                            favoriteModels={favoriteModels}
                            selectedDriverId={launchDriverId}
                            selectedModel={launchModel}
                            reasoningEffort={launchEffort}
                            approvalProfile={launchProfile}
                            executionMode={launchMode}
                            globalSettings={effectiveGlobalSettings}
                            isRemoteWorkspace={isInstanceRemote(
                                selectedLaunchProject?.target.instance,
                                instances,
                            )}
                            instanceName={selectedLaunchProject?.target.instance ?? "local"}
                            leftActionLabel="New project"
                            skills={skills}
                            onLeftAction={onOpenNewProject}
                            onSelectModel={(driverId, model) => {
                                setLaunchDriverId(driverId);
                                setLaunchModel(model);
                            }}
                            onToggleFavoriteModel={onToggleFavoriteModel}
                            onRefreshModels={onRefreshDriverModels}
                            onOpenUsage={() => onOpenSettings("providers")}
                            onChangeReasoningEffort={setLaunchEffort}
                            onChangeApprovalProfile={(profile) => {
                                launchTouchedProfileRef.current = true;
                                setLaunchProfile(profile);
                            }}
                            onChangeExecutionMode={(mode) => {
                                launchTouchedModeRef.current = true;
                                setLaunchMode(mode);
                            }}
                            onOpenProvidersSettings={() => onOpenSettings("providers")}
                            onSlashAction={handleSlashAction}
                            onUploadAttachment={onUploadAttachment}
                            onSend={(message, _mode, attachments) => {
                                onLaunchpadSend({
                                    projectId: selectedLaunchProject?.id,
                                    driverInstanceId:
                                        launchDriverId.length > 0 ? launchDriverId : undefined,
                                    model: launchModel,
                                    reasoningEffort: launchEffort,
                                    approvalProfile: launchProfile,
                                    executionMode: launchMode,
                                    message,
                                    attachments,
                                });
                            }}
                            onAbort={() => undefined}
                        />

                        <div style={{ display: "flex", justifyContent: "center" }}>
                            <Button
                                variant="ghost"
                                size="xs"
                                data-testid="launchpad-scratch-cta"
                                onClick={() => void onOpenScratchSession()}
                            >
                                <SparklesIcon size={12} />
                                <span>Or start without a project</span>
                            </Button>
                        </div>
                    </div>
                </div>
            </main>
        );
    }

    const threadPendingApprovals = pendingApprovals.filter(
        (approval) =>
            approval.threadId === activeThread.id ||
            approval.threadPath.startsWith(`/${activeThread.sid}/`),
    );
    const threadPendingQuestions = pendingQuestions.filter(
        (question) => question.threadId === activeThread.id && question.status === "pending",
    );

    const projectName = activeProject?.name ?? "Workspace";
    const monogramTone = getMonogramTone(projectName);

    return (
        <main className="chat-workspace">
            <header className="chat-topbar">
                <div className="chat-topbar-left">
                    <Button
                        variant="ghost"
                        size="icon"
                        className="mobile-only"
                        aria-label="Open sidebar"
                        title="Open sidebar"
                        onClick={onToggleMobileSidebar}
                    >
                        <MenuIcon size={16} />
                    </Button>

                    {sidebarCollapsed ? (
                        <Button
                            variant="ghost"
                            size="icon"
                            className="desktop-only"
                            aria-label="Expand sidebar"
                            title="Expand sidebar"
                            onClick={onToggleSidebarCollapse}
                        >
                            <PanelLeftIcon size={16} />
                        </Button>
                    ) : null}

                    {activeProject !== undefined ? (
                        <button
                            type="button"
                            className="topbar-project-btn"
                            title={`Open Project Settings for ${projectName}`}
                            onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                        >
                            <span
                                className={`project-monogram project-monogram--${monogramTone}`}
                                aria-hidden="true"
                            >
                                {getProjectMonogram(projectName)}
                            </span>
                            <span className="topbar-project-name">{projectName}</span>
                        </button>
                    ) : (
                        <span
                            className={`project-monogram project-monogram--${monogramTone}`}
                            aria-hidden="true"
                        >
                            {getProjectMonogram(projectName)}
                        </span>
                    )}

                    <div className="topbar-title-group" title={activeThread.path}>
                        <span className="topbar-sep" aria-hidden="true">
                            /
                        </span>
                        <span className="topbar-thread-title" dir="auto">
                            {activeThread.title}
                        </span>
                    </div>

                    <button
                        type="button"
                        className="topbar-copy-path-btn"
                        aria-label={`Copy path ${activeThread.path}`}
                        title={
                            copiedPath ? `Copied ${activeThread.path}` : `Copy ${activeThread.path}`
                        }
                        onClick={handleCopyActivePath}
                    >
                        {copiedPath ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                    </button>
                </div>

                <div className="chat-topbar-right">
                    {isRunning ? (
                        <Button
                            variant="danger"
                            size="xs"
                            aria-label="Stop run"
                            title="Stop active run"
                            onClick={handleAbort}
                        >
                            <StopIcon size={11} />
                            <span>Stop</span>
                        </Button>
                    ) : null}

                    <InboxPopover
                        pendingApprovals={pendingApprovals}
                        pendingQuestions={pendingQuestions}
                        threads={allThreads}
                        activeThreadId={activeThread.id}
                        open={inboxOpen}
                        onOpenChange={handleInboxOpenChange}
                        onResolveApproval={onResolveApproval}
                        onAnswerQuestion={onAnswerQuestion}
                        onSelectThread={onSelectThread}
                    />

                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Command palette"
                        title="Command palette (⌘K)"
                        onClick={onOpenCommandPalette}
                    >
                        <CommandIcon size={15} />
                    </Button>

                    {/* 3-Surface Spatial Toggle Trio: ≡ Details / ▭ Terminal / ◫ Workspace Sheet */}
                    <div
                        className="topbar-surface-trio"
                        role="toolbar"
                        aria-label="Workspace surfaces"
                    >
                        <Button
                            variant={detailsOpen ? "secondary" : "ghost"}
                            size="icon"
                            aria-label="Toggle thread details"
                            aria-pressed={detailsOpen}
                            title="Thread details"
                            onClick={handleToggleDetailsClick}
                        >
                            <ListDetailsIcon size={15} />
                        </Button>

                        <Button
                            variant={terminalOpen ? "secondary" : "ghost"}
                            size="icon"
                            aria-label="Toggle terminal drawer"
                            aria-pressed={terminalOpen}
                            title="Terminal drawer"
                            onClick={onToggleTerminal}
                        >
                            <PanelBottomIcon size={15} />
                        </Button>

                        <Button
                            variant={sheetOpen ? "secondary" : "ghost"}
                            size="icon"
                            className="topbar-context-btn"
                            aria-label="Toggle workspace sheet"
                            aria-pressed={sheetOpen}
                            title="Workspace sheet (Diff, Files, Tools)"
                            onClick={onToggleSheet}
                        >
                            <PanelRightIcon size={15} />
                            {diffFiles.length > 0 ? (
                                <span className="topbar-diff-dot" aria-hidden="true" />
                            ) : null}
                        </Button>
                    </div>
                </div>
            </header>

            <div className={`chat-stage${detailsOpen ? " chat-stage--details-open" : ""}`}>
                {connectionStatusPill}
                <FindBar
                    open={findOpen}
                    query={findQuery}
                    matchCount={matchingItemIds.length}
                    activeMatchIndex={safeFindIndex}
                    onChangeQuery={(q) => {
                        setFindQuery(q);
                        setFindIndex(0);
                    }}
                    onNext={() =>
                        setFindIndex((prev) =>
                            matchingItemIds.length === 0 ? 0 : (prev + 1) % matchingItemIds.length,
                        )
                    }
                    onPrev={() =>
                        setFindIndex((prev) =>
                            matchingItemIds.length === 0
                                ? 0
                                : (prev - 1 + matchingItemIds.length) % matchingItemIds.length,
                        )
                    }
                    onClose={onCloseFind}
                />

                <ThreadDetailsCard
                    open={detailsOpen}
                    activeThread={activeThread}
                    activeProject={activeProject}
                    allThreads={allThreads}
                    drivers={drivers}
                    turns={turns}
                    diffFiles={diffFiles}
                    vcsStatus={vcsStatus}
                    vcsLoading={vcsLoading}
                    instances={instances}
                    onOpenProjectSettings={onOpenProjectSettings}
                    onOpenDiffSheet={onOpenDiffSheet}
                    onOpenSubagentsSheet={onOpenSubagentsSheet}
                    onRunScript={onRunScript}
                    onCompactContext={() => onCompactThread(activeThread.id)}
                    onSwitchBranch={onSwitchBranch}
                    onRefreshVcs={onRefreshVcs}
                    onSwitchInstance={onSwitchInstance}
                    onToggleWorktree={onToggleWorktree}
                    onCopyPath={onCopyPath}
                    onRefreshDriverUsage={onRefreshDriverUsage}
                    autoCompactThresholdPct={effectiveGlobalSettings.autoCompactThresholdPct}
                    toolSurfaceStats={toolSurfaceStats ?? threadDetail?.toolSurfaceStats}
                    executionMode={effectiveExecutionMode}
                    enableProgrammaticToolCalling={
                        effectiveGlobalSettings.enableProgrammaticToolCalling === true
                    }
                    onChangeExecutionMode={(mode) => onChangeExecutionMode(activeThread.id, mode)}
                />

                <section
                    ref={transcriptRef}
                    className="chat-transcript"
                    aria-label="Conversation transcript"
                    onScroll={handleTranscriptScroll}
                >
                    <div ref={transcriptInnerRef} className="chat-transcript-inner">
                        {items.length === 0 ? (
                            <div className="transcript-empty">
                                <h2 className="transcript-empty-title" dir="auto">
                                    {activeThread.title}
                                </h2>
                                <span className="mono transcript-empty-path" dir="ltr">
                                    {activeThread.path} · {activeThread.target.instance}:
                                    {activeThread.target.path}
                                </span>
                            </div>
                        ) : (
                            (() => {
                                const effectivePlanSteps =
                                    threadDetail?.planSteps !== undefined &&
                                    threadDetail.planSteps.length > 0
                                        ? threadDetail.planSteps
                                        : activeThread.planSteps;
                                let lastWorkGroupIdx = -1;
                                for (let i = transcriptBlocks.length - 1; i >= 0; i -= 1) {
                                    if (transcriptBlocks[i].kind === "work_group") {
                                        lastWorkGroupIdx = i;
                                        break;
                                    }
                                }
                                return transcriptBlocks.map((block, blockIdx) => {
                                    if (block.kind === "work_group") {
                                        const containsMatch =
                                            activeMatchItemId !== undefined &&
                                            block.items.some(
                                                (entry) => entry.id === activeMatchItemId,
                                            );
                                        return (
                                            <TurnWorkGroup
                                                key={block.id}
                                                groupId={block.id}
                                                items={block.items}
                                                isLive={block.isLive}
                                                turn={block.turn}
                                                planSteps={
                                                    blockIdx === lastWorkGroupIdx
                                                        ? effectivePlanSteps
                                                        : undefined
                                                }
                                                toolCallVisibility={
                                                    effectiveGlobalSettings.toolCallVisibility
                                                }
                                                timestampFormat={
                                                    effectiveGlobalSettings.timestampFormat
                                                }
                                                forceExpanded={containsMatch}
                                                highlightedItemId={activeMatchItemId}
                                                onJumpToPath={handleJumpToPath}
                                                onOpenDiffTab={onOpenDiffSheet}
                                                onOpenFile={onOpenFile}
                                                onRunCommand={onRunCommand}
                                            />
                                        );
                                    }
                                    return (
                                        <StepItemView
                                            key={block.item.id}
                                            item={block.item}
                                            turn={block.turn}
                                            showTurnFooter={block.showTurnFooter}
                                            canRollback={canRollback}
                                            highlighted={activeMatchItemId === block.item.id}
                                            timestampFormat={
                                                effectiveGlobalSettings.timestampFormat
                                            }
                                            onJumpToPath={handleJumpToPath}
                                            onOpenDiffTab={onOpenDiffSheet}
                                            onRollbackTurn={handleRollback}
                                            onOpenFile={onOpenFile}
                                            onRunCommand={onRunCommand}
                                        />
                                    );
                                });
                            })()
                        )}
                        {turns
                            .filter(
                                (turn) =>
                                    turn.state === "failed" &&
                                    typeof turn.error === "string" &&
                                    turn.error.trim().length > 0 &&
                                    !items.some(
                                        (entry) =>
                                            entry.kind === "system_notice" &&
                                            entry.level === "error" &&
                                            entry.turnId === turn.id,
                                    ),
                            )
                            .map((turn) => (
                                <div
                                    key={`turn-error-${turn.id}`}
                                    className="step-notice step-notice--error"
                                    role="alert"
                                >
                                    <span>Turn failed: {turn.error}</span>
                                </div>
                            ))}
                    </div>
                </section>

                {!isAtBottom && items.length > 0 ? (
                    <button type="button" className="scroll-bottom-pill" onClick={scrollToBottom}>
                        <ArrowDownIcon size={13} />
                        <span>Scroll to bottom</span>
                    </button>
                ) : null}
            </div>

            <div className="composer-dock">
                <div className="composer-dock-inner">
                    <ComposerBanner
                        connectionState={connectionState}
                        connectionError={connectionError}
                        pendingApprovals={threadPendingApprovals}
                        queuedTurns={queuedTurns}
                        onResolveApproval={onResolveApproval}
                        onSteerQueuedTurn={(turnId, message) =>
                            onSteerQueuedTurn(activeThread.id, turnId, message)
                        }
                        onEditQueuedTurn={(turnId, message) =>
                            onEditQueuedTurn(activeThread.id, turnId, message)
                        }
                        onCancelQueuedTurn={(turnId) => onCancelQueuedTurn(activeThread.id, turnId)}
                        onResync={onResync}
                        onApplyToken={onApplyToken}
                        onClearToken={onClearToken}
                    />

                    {onAnswerQuestion !== undefined && threadPendingQuestions.length > 0 ? (
                        <QuestionBanner
                            pendingQuestions={threadPendingQuestions}
                            onAnswerQuestion={onAnswerQuestion}
                        />
                    ) : null}

                    <ChatComposer
                        draftKey={activeThread.id}
                        historyScopeKey={
                            activeProject !== undefined
                                ? `project:${activeProject.id}`
                                : `thread:${activeThread.id}`
                        }
                        disabled={activeThread.lifecycle === "terminated"}
                        isRunning={isRunning}
                        canSteer={canSteer}
                        canRollback={canRollback}
                        drivers={drivers}
                        favoriteModels={favoriteModels}
                        selectedDriverId={activeThread.driverInstanceId}
                        selectedModel={activeThread.model}
                        reasoningEffort={activeThread.reasoningEffort}
                        approvalProfile={effectiveApprovalProfile}
                        executionMode={effectiveExecutionMode}
                        globalSettings={effectiveGlobalSettings}
                        isRemoteWorkspace={isInstanceRemote(
                            activeThread.target.instance,
                            instances,
                        )}
                        instanceName={activeThread.target.instance}
                        worktreeBranch={activeThread.target.worktree?.branch}
                        leftActionLabel="Spawn subagent"
                        availableCommands={availableCommands}
                        skills={skills}
                        branchSlot={
                            <BranchToolbar
                                instanceName={activeThread.target.instance}
                                workspacePath={activeThread.target.path}
                                isWorktree={activeThread.target.worktree !== undefined}
                                worktreeBranch={activeThread.target.worktree?.branch}
                                vcsStatus={vcsStatus}
                                vcsLoading={vcsLoading}
                                instances={instances}
                                disabled={activeThread.lifecycle === "terminated"}
                                popoverPlacement="top"
                                onSwitchBranch={onSwitchBranch}
                                onRefreshVcs={onRefreshVcs}
                                onChangeInstance={onSwitchInstance}
                                onToggleWorktree={onToggleWorktree}
                                onCopyPath={onCopyPath}
                            />
                        }
                        onLeftAction={onOpenSpawnModal}
                        onSelectModel={(driverId, model) =>
                            onSelectModel(activeThread.id, driverId, model)
                        }
                        onToggleFavoriteModel={onToggleFavoriteModel}
                        onRefreshModels={onRefreshDriverModels}
                        onOpenUsage={() => onOpenSettings("providers")}
                        onClearThread={() => onClearThread(activeThread.id)}
                        onForkThread={() => onForkThread(activeThread.id)}
                        onChangeReasoningEffort={(effort) =>
                            onChangeReasoningEffort(activeThread.id, effort)
                        }
                        onChangeApprovalProfile={(profile) =>
                            onChangeApprovalProfile(activeThread.id, profile)
                        }
                        onChangeExecutionMode={(mode) =>
                            onChangeExecutionMode(activeThread.id, mode)
                        }
                        onOpenProvidersSettings={() => onOpenSettings("providers")}
                        onSlashAction={handleSlashAction}
                        onSearchWorkspaceFiles={(query) =>
                            onSearchWorkspaceFiles(activeThread.id, query)
                        }
                        onUploadAttachment={onUploadAttachment}
                        onSend={handleSend}
                        onAbort={handleAbort}
                    />
                </div>
            </div>

            {terminalMounted ? (
                <Suspense fallback={null}>
                    <LazyTerminalDrawer
                        open={terminalOpen}
                        activeThread={activeThread}
                        scripts={activeProject?.scripts}
                        pendingScriptCommand={pendingScriptCommand}
                        onConsumePendingScript={onConsumePendingScript}
                        onRunCommand={onRunTerminalCommand}
                        onClose={onToggleTerminal}
                        terminalWsUrl={terminalWsUrl}
                        terminalToken={terminalToken}
                    />
                </Suspense>
            ) : null}
        </main>
    );
}
