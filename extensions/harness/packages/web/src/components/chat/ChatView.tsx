import type { ConnectionState, ThreadDetailState } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalDecision,
    ApprovalRecord,
    DriverStatusEntry,
    ExecutionMode,
    InteractMode,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import {
    getMonogramTone,
    getProjectMonogram,
    getStepItemSearchableText,
    groupTranscriptBlocks,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { Button } from "../ui/Button.js";
import {
    ArrowDownIcon,
    CheckIcon,
    CommandIcon,
    CopyIcon,
    MenuIcon,
    PanelLeftIcon,
    PanelRightIcon,
    PlusIcon,
    StopIcon,
} from "../ui/Icons.js";
import { ChatComposer } from "./ChatComposer.js";
import { ComposerBanner } from "./ComposerBanner.js";
import { FindBar } from "./FindBar.js";
import { StepItemView, TurnWorkGroup } from "./StepItemView.js";

export interface ChatViewProps {
    connectionState: ConnectionState;
    connectionError?: string;
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    projects: readonly ProjectRecord[];
    threadDetail?: ThreadDetailState;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    pendingApprovals: readonly ApprovalRecord[];
    sidebarCollapsed: boolean;
    contextOpen: boolean;
    diffCount: number;
    findOpen: boolean;
    onCloseFind: () => void;
    onSelectThread: (threadId: string) => void;
    onSendMessage: (
        threadId: string,
        message: string,
        mode: InteractMode,
        executionMode: ExecutionMode,
    ) => void;
    onLaunchpadSend: (input: {
        projectId: string;
        driverInstanceId?: string;
        executionMode: ExecutionMode;
        message: string;
    }) => void;
    onAbortThread: (threadId: string) => void;
    onRollbackTurn: (threadId: string, turnId: string) => void;
    onSwitchDriver: (threadId: string, driverInstanceId: string) => void;
    onResolveApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
    onResync: () => void;
    onApplyToken: (token: string) => void;
    onClearToken: () => void;
    onOpenSpawnModal: () => void;
    onOpenNewProject: () => void;
    onOpenCommandPalette: () => void;
    onToggleSidebarCollapse: () => void;
    onToggleContextCard: () => void;
    onOpenDiffCard: () => void;
    onToggleMobileSidebar: () => void;
    onCopyPath: (path: string) => void;
}

export function ChatView({
    connectionState,
    connectionError,
    activeThread,
    activeProject,
    projects,
    threadDetail,
    allThreads,
    drivers,
    pendingApprovals,
    sidebarCollapsed,
    contextOpen,
    diffCount,
    findOpen,
    onCloseFind,
    onSelectThread,
    onSendMessage,
    onLaunchpadSend,
    onAbortThread,
    onRollbackTurn,
    onSwitchDriver,
    onResolveApproval,
    onResync,
    onApplyToken,
    onClearToken,
    onOpenSpawnModal,
    onOpenNewProject,
    onOpenCommandPalette,
    onToggleSidebarCollapse,
    onToggleContextCard,
    onOpenDiffCard,
    onToggleMobileSidebar,
    onCopyPath,
}: ChatViewProps) {
    const [modeOverride, setModeOverride] = useState<ExecutionMode | undefined>(undefined);
    const [queuedFollowUps, setQueuedFollowUps] = useState<string[]>([]);
    const [copiedPath, setCopiedPath] = useState(false);

    // Launchpad state
    const [launchProjectId, setLaunchProjectId] = useState<string>(projects[0]?.id ?? "");
    const [launchDriverId, setLaunchDriverId] = useState<string>(drivers[0]?.config.id ?? "");
    const [launchMode, setLaunchMode] = useState<ExecutionMode>("local-hybrid");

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
            setLaunchProjectId(projects[0].id);
        }
    }, [launchProjectId, projects]);

    useEffect(() => {
        if (launchDriverId.length === 0 && drivers[0] !== undefined) {
            setLaunchDriverId(drivers[0].config.id);
        }
    }, [launchDriverId, drivers]);

    useEffect(() => {
        setModeOverride(undefined);
        setQueuedFollowUps([]);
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

    const isRunning = activeThread !== undefined && isThreadActiveRunState(activeThread.runState);

    const transcriptBlocks = useMemo(
        () => groupTranscriptBlocks(items, turns, isRunning),
        [items, turns, isRunning],
    );

    // Find matches across transcript items
    const matchingItemIds = useMemo(() => {
        const needle = findQuery.trim().toLowerCase();
        if (!findOpen || needle.length === 0) {
            return [];
        }
        const ids: string[] = [];
        for (const item of items) {
            if (getStepItemSearchableText(item).toLowerCase().includes(needle)) {
                ids.push(item.id);
            }
        }
        return ids;
    }, [findOpen, findQuery, items]);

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

    const lastItemLen =
        items.length > 0 && "text" in items[items.length - 1]
            ? (items[items.length - 1] as { text: string }).text.length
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
        modeOverride ?? activeThread?.executionMode ?? "local-hybrid";
    const canSteer = activeDriverEntry?.capabilities.steer ?? true;
    const canRollback = activeDriverEntry?.capabilities.rollbackConversation === true;

    const handleSend = useStableCallback((message: string, mode: InteractMode): void => {
        if (activeThread === undefined) {
            return;
        }
        stickyRef.current = true;
        setIsAtBottom(true);
        if (isRunning && mode === "followUp") {
            setQueuedFollowUps((prev) => [...prev, message]);
        }
        onSendMessage(activeThread.id, message, mode, effectiveExecutionMode);
    });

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
        setTimeout(() => setCopiedPath(false), 1400);
    });

    const handleRollback = useStableCallback((turnId: string): void => {
        if (activeThread !== undefined) {
            onRollbackTurn(activeThread.id, turnId);
        }
    });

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
                            variant="ghost"
                            size="icon"
                            aria-label="Toggle context card"
                            title="Toggle context card"
                            onClick={onToggleContextCard}
                        >
                            <PanelRightIcon size={16} />
                        </Button>
                    </div>
                </header>

                <div className="launchpad-view">
                    <div className="launchpad-container">
                        <h1 className="launchpad-headline">{headline}</h1>

                        <ComposerBanner
                            connectionState={connectionState}
                            connectionError={connectionError}
                            pendingApprovals={pendingApprovals}
                            queuedFollowUps={[]}
                            onResolveApproval={onResolveApproval}
                            onResync={onResync}
                            onApplyToken={onApplyToken}
                            onClearToken={onClearToken}
                            onClearQueue={() => undefined}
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
                                            onClick={() => setLaunchProjectId(proj.id)}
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
                            disabled={false}
                            isRunning={false}
                            canSteer={false}
                            drivers={drivers}
                            selectedDriverId={launchDriverId}
                            executionMode={launchMode}
                            instanceName={selectedLaunchProject?.target.instance ?? "local"}
                            leftActionLabel="New project"
                            onLeftAction={onOpenNewProject}
                            onChangeDriver={setLaunchDriverId}
                            onChangeExecutionMode={setLaunchMode}
                            onSend={(message) => {
                                if (selectedLaunchProject === undefined) {
                                    onOpenNewProject();
                                    return;
                                }
                                onLaunchpadSend({
                                    projectId: selectedLaunchProject.id,
                                    driverInstanceId:
                                        launchDriverId.length > 0 ? launchDriverId : undefined,
                                    executionMode: launchMode,
                                    message,
                                });
                            }}
                            onAbort={() => undefined}
                        />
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

                    <span
                        className={`project-monogram project-monogram--${monogramTone}`}
                        aria-hidden="true"
                    >
                        {getProjectMonogram(projectName)}
                    </span>

                    <div className="topbar-title-group" title={activeThread.path}>
                        <span className="topbar-project-name">{projectName}</span>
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
                        variant="ghost"
                        size="icon"
                        aria-label="Spawn subagent"
                        title="Spawn subagent"
                        onClick={onOpenSpawnModal}
                    >
                        <PlusIcon size={16} />
                    </Button>

                    <Button
                        variant={contextOpen ? "secondary" : "ghost"}
                        size="icon"
                        className="topbar-context-btn"
                        aria-label="Toggle context card"
                        title="Toggle context card"
                        onClick={onToggleContextCard}
                    >
                        <PanelRightIcon size={16} />
                        {diffCount > 0 ? (
                            <span className="topbar-diff-dot" aria-hidden="true" />
                        ) : null}
                    </Button>
                </div>
            </header>

            <div className="chat-stage">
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
                            transcriptBlocks.map((block) => {
                                if (block.kind === "work_group") {
                                    const containsMatch =
                                        activeMatchItemId !== undefined &&
                                        block.items.some((entry) => entry.id === activeMatchItemId);
                                    return (
                                        <TurnWorkGroup
                                            key={block.id}
                                            groupId={block.id}
                                            items={block.items}
                                            isLive={block.isLive}
                                            forceExpanded={containsMatch}
                                            highlightedItemId={activeMatchItemId}
                                            onJumpToPath={handleJumpToPath}
                                            onOpenDiffTab={onOpenDiffCard}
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
                                        onJumpToPath={handleJumpToPath}
                                        onOpenDiffTab={onOpenDiffCard}
                                        onRollbackTurn={handleRollback}
                                    />
                                );
                            })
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
                        queuedFollowUps={queuedFollowUps}
                        onResolveApproval={onResolveApproval}
                        onResync={onResync}
                        onApplyToken={onApplyToken}
                        onClearToken={onClearToken}
                        onClearQueue={() => setQueuedFollowUps([])}
                    />

                    <ChatComposer
                        draftKey={activeThread.id}
                        disabled={activeThread.lifecycle === "terminated"}
                        isRunning={isRunning}
                        canSteer={canSteer}
                        drivers={drivers}
                        selectedDriverId={activeThread.driverInstanceId}
                        selectedModel={activeThread.model}
                        executionMode={effectiveExecutionMode}
                        instanceName={activeThread.target.instance}
                        worktreeBranch={activeThread.target.worktree?.branch}
                        leftActionLabel="Spawn subagent"
                        onLeftAction={onOpenSpawnModal}
                        onChangeDriver={(driverId) => onSwitchDriver(activeThread.id, driverId)}
                        onChangeExecutionMode={setModeOverride}
                        onSend={handleSend}
                        onAbort={handleAbort}
                    />
                </div>
            </div>
        </main>
    );
}
