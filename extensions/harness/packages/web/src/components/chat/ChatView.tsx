import type {
    ConnectionState,
    TerminalExecResponse,
    ThreadDetailState,
} from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import * as Fmt from "../../lib/format.js";
import { ThreadDetailsCard } from "../inspector/ThreadDetailsCard.js";
import * as Ic from "../ui/Icons.js";
import { Btn, IconBtn, Monogram, useCopyFeedback, useDraftState } from "../ui/Primitives.js";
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
    activeThread?: C.ThreadRecord;
    activeProject?: C.ProjectRecord;
    projects: readonly C.ProjectRecord[];
    threadDetail?: ThreadDetailState;
    toolSurfaceStats?: C.ThreadToolSurfaceStats;
    globalSettings?: C.GlobalSettings;
    allThreads: readonly C.ThreadRecord[];
    drivers: readonly C.DriverStatusEntry[];
    instances: readonly C.InstanceStatusEntry[];
    favoriteModels: readonly C.FavoriteModelRef[];
    skills: readonly C.SlashCommandDescriptor[];
    pendingApprovals: readonly C.ApprovalRecord[];
    pendingQuestions?: readonly C.UserQuestionRecord[];
    diffFiles: readonly C.DiffFileRecord[];
    vcsStatus?: C.VcsStatusResponse;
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
        mode: C.InteractMode,
        executionMode: C.ExecutionMode,
        attachments?: readonly C.AttachmentRecord[],
    ) => void;
    onLaunchpadSend: (input: {
        projectId?: string;
        driverInstanceId?: string;
        model?: string;
        reasoningEffort?: C.ReasoningEffort;
        approvalProfile?: C.ApprovalProfile;
        executionMode: C.ExecutionMode;
        message: string;
        attachments?: readonly C.AttachmentRecord[];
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
    onChangeReasoningEffort: (threadId: string, effort: C.ReasoningEffort) => void;
    onChangeApprovalProfile: (threadId: string, profile: C.ApprovalProfile) => void;
    onChangeExecutionMode: (threadId: string, mode: C.ExecutionMode) => void;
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
    }) => Promise<C.AttachmentRecord>;
    onRunTerminalCommand: (threadId: string, command: string) => Promise<TerminalExecResponse>;
    onRunScript: (script: C.ProjectScriptRecord) => void;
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

const isRemote = (
    name: string | undefined,
    instances: readonly C.InstanceStatusEntry[],
): boolean => {
    if (!name) return false;
    const found = instances.find((i) => i.name === name);
    return found ? Boolean(found.kind && found.kind !== "local") : name !== "local";
};

function filterByVisibility(items: readonly C.StepItem[], vis: C.ToolCallVisibility): C.StepItem[] {
    if (vis === "showAll") return [...items];
    return items.filter((item) =>
        vis === "hideSuccessful"
            ? !(item.kind === "tool_call" && item.status === "completed")
            : vis === "hideAll"
              ? item.kind !== "tool_call"
              : item.kind !== "tool_call" &&
                item.kind !== "thinking" &&
                item.kind !== "agent_event" &&
                !(item.kind === "system_notice" && item.level === "info"),
    );
}

export function ChatView(p: ChatViewProps) {
    const {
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
    } = p;

    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const { copied: copiedPath, copy: markCopiedPath } = useCopyFeedback(1400);
    const [inboxOpen, setInboxOpen] = useState(false);
    const [terminalMounted, setTerminalMounted] = useState(terminalOpen);
    const [findQuery, setFindQuery] = useState("");
    const [findIndex, setFindIndex] = useState(0);
    const [isAtBottom, setIsAtBottom] = useState(true);

    const transcriptRef = useRef<HTMLDivElement | null>(null);
    const innerRef = useRef<HTMLDivElement | null>(null);
    const stickyRef = useRef(true);
    const touched = useRef({ profile: false, mode: false });

    const [launch, patchLaunch] = useDraftState(() => {
        const p0 = projects[0];
        const dId =
            p0?.defaultDriverInstanceId ??
            (Fmt.pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
        const drv = drivers.find((d) => d.config.id === dId);
        return {
            projectId: p0?.id ?? "",
            driverId: dId,
            model: p0?.defaultModel ?? drv?.config.model,
            effort: p0?.defaultReasoningEffort ?? drv?.config.defaultReasoningEffort,
            profile:
                p0?.defaultApprovalProfile ??
                drv?.config.defaultApprovalProfile ??
                gs.defaultApprovalProfile,
            mode:
                p0?.defaultExecutionMode ??
                drv?.config.defaultExecutionMode ??
                gs.defaultExecutionMode,
        };
    });

    useEffect(() => {
        if (terminalOpen) setTerminalMounted(true);
    }, [terminalOpen]);
    useEffect(() => {
        if (detailsOpen) setInboxOpen(false);
    }, [detailsOpen]);

    useEffect(() => {
        const proj = projects.find((pr) => pr.id === launch.projectId) ?? projects[0];
        const drv = drivers.find((d) => d.config.id === launch.driverId);
        const upd: Partial<typeof launch> = {};
        if (!touched.current.profile)
            upd.profile =
                proj?.defaultApprovalProfile ??
                drv?.config.defaultApprovalProfile ??
                gs.defaultApprovalProfile;
        if (!touched.current.mode)
            upd.mode =
                proj?.defaultExecutionMode ??
                drv?.config.defaultExecutionMode ??
                gs.defaultExecutionMode;
        if (Object.keys(upd).length) patchLaunch(upd);
    }, [
        gs.defaultApprovalProfile,
        gs.defaultExecutionMode,
        projects,
        drivers,
        launch.projectId,
        launch.driverId,
    ]);

    const selectLaunchProj = useStableCallback((proj: C.ProjectRecord) => {
        const dId =
            proj.defaultDriverInstanceId ??
            (Fmt.pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
        const drv = drivers.find((d) => d.config.id === dId);
        touched.current = { profile: false, mode: false };
        patchLaunch({
            projectId: proj.id,
            driverId: dId,
            model: proj.defaultModel ?? drv?.config.model,
            effort: proj.defaultReasoningEffort ?? drv?.config.defaultReasoningEffort,
            profile:
                proj.defaultApprovalProfile ??
                drv?.config.defaultApprovalProfile ??
                gs.defaultApprovalProfile,
            mode:
                proj.defaultExecutionMode ??
                drv?.config.defaultExecutionMode ??
                gs.defaultExecutionMode,
        });
    });

    useEffect(() => {
        if (!launch.projectId && projects[0]) selectLaunchProj(projects[0]);
    }, [launch.projectId, projects, selectLaunchProj]);
    useEffect(() => {
        if (!launch.driverId && drivers[0]) {
            const pref =
                drivers.find(
                    (d) =>
                        d.config.id ===
                        (Fmt.pickBestDefaultDriverId(drivers) || drivers[0].config.id),
                ) ?? drivers[0];
            patchLaunch({ driverId: pref.config.id, model: launch.model ?? pref.config.model });
        }
    }, [launch.driverId, drivers]);

    const activeId = activeThread?.id;
    useEffect(() => {
        stickyRef.current = true;
        setIsAtBottom(true);
        setFindQuery("");
        setFindIndex(0);
    }, [activeId]);
    useEffect(() => {
        if (!findOpen) {
            setFindQuery("");
            setFindIndex(0);
        }
    }, [findOpen]);

    const items = useMemo(() => threadDetail?.items ?? [], [threadDetail?.items]);
    const turns = useMemo(() => threadDetail?.turns ?? [], [threadDetail?.turns]);
    const queuedTurns = useMemo(() => threadDetail?.queuedTurns ?? [], [threadDetail?.queuedTurns]);
    const isRunning = Boolean(activeThread && Fmt.isThreadActiveRunState(activeThread.runState));
    const visibleItems = useMemo(
        () => filterByVisibility(items, gs.toolCallVisibility),
        [items, gs.toolCallVisibility],
    );
    const blocks = useMemo(
        () => Fmt.groupTranscriptBlocks(visibleItems, turns, isRunning),
        [visibleItems, turns, isRunning],
    );

    const matchIds = useMemo(() => {
        const q = findQuery.trim().toLowerCase();
        return findOpen && q
            ? visibleItems
                  .filter((i) => Fmt.getStepItemSearchableText(i).toLowerCase().includes(q))
                  .map((i) => i.id)
            : [];
    }, [findOpen, findQuery, visibleItems]);
    const safeFindIdx = matchIds.length ? findIndex % matchIds.length : 0;
    const activeMatchId = matchIds[safeFindIdx];

    useEffect(() => {
        if (activeMatchId)
            transcriptRef.current
                ?.querySelector<HTMLElement>(`[data-item-id="${activeMatchId}"]`)
                ?.scrollIntoView?.({ block: "center" });
    }, [activeMatchId]);

    const last = items[items.length - 1];
    const lastLen = last
        ? "text" in last
            ? last.text.length
            : last.kind === "tool_call"
              ? (last.output?.length ?? 0)
              : 0
        : 0;

    useLayoutEffect(() => {
        if (transcriptRef.current && stickyRef.current)
            transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }, [items.length, lastLen, activeId]);

    useEffect(() => {
        const inner = innerRef.current;
        if (!inner || typeof ResizeObserver === "undefined") return undefined;
        const obs = new ResizeObserver(() => {
            if (stickyRef.current && transcriptRef.current)
                transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
        });
        obs.observe(inner);
        return () => obs.disconnect();
    }, [activeId]);

    const threadByPath = useMemo(() => new Map(allThreads.map((t) => [t.path, t])), [allThreads]);
    const activeDriver = useMemo(
        () =>
            activeThread
                ? drivers.find((d) => d.config.id === activeThread.driverInstanceId)
                : undefined,
        [activeThread, drivers],
    );
    const effExecMode =
        activeThread?.executionMode ??
        activeProject?.defaultExecutionMode ??
        activeDriver?.config.defaultExecutionMode ??
        gs.defaultExecutionMode;
    const effApproval =
        activeThread?.approvalProfile ??
        activeProject?.defaultApprovalProfile ??
        activeDriver?.config.defaultApprovalProfile ??
        gs.defaultApprovalProfile;
    const canSteer = activeDriver?.capabilities.steer ?? true;
    const canRollback = activeDriver?.capabilities.rollbackConversation === true;

    const onInboxChange = useStableCallback((next: boolean) => {
        setInboxOpen(next);
        if (next && detailsOpen) (onCloseDetails ?? onToggleDetails)();
    });

    const onSlashAction = useStableCallback((action: NonNullable<TriggerSuggestion["action"]>) => {
        if (action === "compact" && activeThread) onCompactThread(activeThread.id);
        else if (action === "spawn") onOpenSpawnModal();
        else if (action === "diff") onOpenDiffSheet();
        else if (action === "memory") onOpenSettings("memory");
        else if (action === "clear" && activeThread) onClearThread(activeThread.id);
        else if (action === "fork" && activeThread) onForkThread(activeThread.id);
        else if (action === "usage") onOpenSettings("providers");
        else if (action === "settings") onOpenSettings("general");
        else if (action === "rollback" && activeThread) {
            const cp = [...turns].reverse().find((t) => t.checkpointRef);
            if (cp) onRollbackTurn(activeThread.id, cp.id);
        }
    });

    const jumpPath = useStableCallback((path: string) => {
        const m = threadByPath.get(path);
        if (m) onSelectThread(m.id);
    });

    const connPill =
        connectionState === "connected" ? null : (
            <button
                type="button"
                className={`connection-status-pill ${connectionState === "reconnecting" || connectionState === "connecting" ? "connection-status-pill--reconnecting" : "connection-status-pill--disconnected"}`}
                role="status"
                aria-live="polite"
                data-testid="connection-status-pill"
                onClick={connectionState === "auth_failed" ? undefined : onResync}
            >
                <span
                    className={`connection-status-dot${connectionState === "reconnecting" || connectionState === "connecting" ? " connection-status-dot--pulse" : ""}`}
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

    const sidebarBtns = (
        <>
            <IconBtn label="Open sidebar" className="mobile-only" onClick={onToggleMobileSidebar}>
                <Ic.MenuIcon size={16} />
            </IconBtn>
            {sidebarCollapsed && (
                <IconBtn
                    label="Expand sidebar"
                    className="desktop-only"
                    onClick={onToggleSidebarCollapse}
                >
                    <Ic.PanelLeftIcon size={16} />
                </IconBtn>
            )}
        </>
    );

    if (!activeThread) {
        const selProj = projects.find((pr) => pr.id === launch.projectId) ?? projects[0];
        return (
            <main className="chat-workspace">
                <header className="chat-topbar">
                    <div className="chat-topbar-left">
                        {sidebarBtns}
                        <span className="topbar-thread-title">New Session</span>
                    </div>
                    <div className="chat-topbar-right">
                        <InboxPopover
                            pendingApprovals={pendingApprovals}
                            pendingQuestions={pendingQuestions}
                            threads={allThreads}
                            open={inboxOpen}
                            onOpenChange={onInboxChange}
                            onResolveApproval={onResolveApproval}
                            onAnswerQuestion={onAnswerQuestion}
                            onSelectThread={onSelectThread}
                        />
                        <IconBtn
                            label="Command palette"
                            title="Command palette (⌘K)"
                            onClick={onOpenCommandPalette}
                        >
                            <Ic.CommandIcon size={15} />
                        </IconBtn>
                        <IconBtn
                            label="Toggle workspace sheet"
                            variant={sheetOpen ? "secondary" : "ghost"}
                            onClick={onToggleSheet}
                        >
                            <Ic.PanelRightIcon size={16} />
                        </IconBtn>
                    </div>
                </header>
                <div className="launchpad-view">
                    {connPill}
                    <div className="launchpad-container">
                        <h1 className="launchpad-headline">
                            {selProj
                                ? `What would you like to build in ${selProj.name}?`
                                : "What would you like to build?"}
                        </h1>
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
                        {projects.length > 1 && (
                            <div className="launchpad-project-row">
                                {projects.map((pr) => (
                                    <button
                                        key={pr.id}
                                        type="button"
                                        className={`launchpad-project-pill${pr.id === selProj?.id ? " launchpad-project-pill--active" : ""}`}
                                        onClick={() => selectLaunchProj(pr)}
                                    >
                                        <Monogram name={pr.name} />
                                        <span>{pr.name}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                        <ChatComposer
                            draftKey="launchpad"
                            historyScopeKey={selProj ? `project:${selProj.id}` : "launchpad"}
                            disabled={false}
                            isRunning={false}
                            canSteer={false}
                            drivers={drivers}
                            favoriteModels={favoriteModels}
                            selectedDriverId={launch.driverId}
                            selectedModel={launch.model}
                            reasoningEffort={launch.effort}
                            approvalProfile={launch.profile}
                            executionMode={launch.mode}
                            globalSettings={gs}
                            isRemoteWorkspace={isRemote(selProj?.target.instance, instances)}
                            instanceName={selProj?.target.instance ?? "local"}
                            leftActionLabel="New project"
                            skills={skills}
                            onLeftAction={onOpenNewProject}
                            onSelectModel={(driverId, model) => patchLaunch({ driverId, model })}
                            onToggleFavoriteModel={onToggleFavoriteModel}
                            onRefreshModels={onRefreshDriverModels}
                            onOpenUsage={() => onOpenSettings("providers")}
                            onChangeReasoningEffort={(effort) => patchLaunch({ effort })}
                            onChangeApprovalProfile={(profile) => {
                                touched.current.profile = true;
                                patchLaunch({ profile });
                            }}
                            onChangeExecutionMode={(mode) => {
                                touched.current.mode = true;
                                patchLaunch({ mode });
                            }}
                            onOpenProvidersSettings={() => onOpenSettings("providers")}
                            onSlashAction={onSlashAction}
                            onUploadAttachment={onUploadAttachment}
                            onSend={(message, _m, attachments) =>
                                onLaunchpadSend({
                                    projectId: selProj?.id,
                                    driverInstanceId: launch.driverId || undefined,
                                    model: launch.model,
                                    reasoningEffort: launch.effort,
                                    approvalProfile: launch.profile,
                                    executionMode: launch.mode,
                                    message,
                                    attachments,
                                })
                            }
                            onAbort={() => {}}
                        />
                        <div style={{ display: "flex", justifyContent: "center" }}>
                            <Btn
                                variant="ghost"
                                testId="launchpad-scratch-cta"
                                icon={<Ic.SparklesIcon size={12} />}
                                onClick={() => void onOpenScratchSession()}
                            >
                                Or start without a project
                            </Btn>
                        </div>
                    </div>
                </div>
            </main>
        );
    }

    const threadApprovals = pendingApprovals.filter(
        (a) => a.threadId === activeThread.id || a.threadPath.startsWith(`/${activeThread.sid}/`),
    );
    const threadQuestions = pendingQuestions.filter(
        (q) => q.threadId === activeThread.id && q.status === "pending",
    );
    const projName = activeProject?.name ?? "Workspace";
    const planSteps = threadDetail?.planSteps?.length
        ? threadDetail.planSteps
        : activeThread.planSteps;
    let lastWorkIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i -= 1)
        if (blocks[i].kind === "work_group") {
            lastWorkIdx = i;
            break;
        }

    return (
        <main className="chat-workspace">
            <header className="chat-topbar">
                <div className="chat-topbar-left">
                    {sidebarBtns}
                    {activeProject ? (
                        <button
                            type="button"
                            className="topbar-project-btn"
                            title={`Open Project Settings for ${projName}`}
                            onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                        >
                            <Monogram name={projName} />
                            <span className="topbar-project-name">{projName}</span>
                        </button>
                    ) : (
                        <Monogram name={projName} />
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
                        onClick={() => {
                            onCopyPath(activeThread.path);
                            markCopiedPath(activeThread.path);
                        }}
                    >
                        {copiedPath ? <Ic.CheckIcon size={13} /> : <Ic.CopyIcon size={13} />}
                    </button>
                </div>

                <div className="chat-topbar-right">
                    {isRunning && (
                        <Btn
                            variant="danger"
                            aria-label="Stop run"
                            icon={<Ic.StopIcon size={11} />}
                            onClick={() => onAbortThread(activeThread.id)}
                        >
                            Stop
                        </Btn>
                    )}
                    <InboxPopover
                        pendingApprovals={pendingApprovals}
                        pendingQuestions={pendingQuestions}
                        threads={allThreads}
                        activeThreadId={activeThread.id}
                        open={inboxOpen}
                        onOpenChange={onInboxChange}
                        onResolveApproval={onResolveApproval}
                        onAnswerQuestion={onAnswerQuestion}
                        onSelectThread={onSelectThread}
                    />
                    <IconBtn
                        label="Command palette"
                        title="Command palette (⌘K)"
                        onClick={onOpenCommandPalette}
                    >
                        <Ic.CommandIcon size={15} />
                    </IconBtn>
                    <div
                        className="topbar-surface-trio"
                        role="toolbar"
                        aria-label="Workspace surfaces"
                    >
                        <IconBtn
                            label="Toggle thread details"
                            title="Thread details"
                            variant={detailsOpen ? "secondary" : "ghost"}
                            aria-pressed={detailsOpen}
                            onClick={() => {
                                if (!detailsOpen) setInboxOpen(false);
                                onToggleDetails();
                            }}
                        >
                            <Ic.ListDetailsIcon size={15} />
                        </IconBtn>
                        <IconBtn
                            label="Toggle terminal drawer"
                            title="Terminal drawer"
                            variant={terminalOpen ? "secondary" : "ghost"}
                            aria-pressed={terminalOpen}
                            onClick={onToggleTerminal}
                        >
                            <Ic.PanelBottomIcon size={15} />
                        </IconBtn>
                        <IconBtn
                            label="Toggle workspace sheet"
                            title="Workspace sheet (Diff, Files, Tools)"
                            variant={sheetOpen ? "secondary" : "ghost"}
                            className="topbar-context-btn"
                            aria-pressed={sheetOpen}
                            onClick={onToggleSheet}
                        >
                            <Ic.PanelRightIcon size={15} />
                            {diffFiles.length > 0 && (
                                <span className="topbar-diff-dot" aria-hidden="true" />
                            )}
                        </IconBtn>
                    </div>
                </div>
            </header>

            <div className={`chat-stage${detailsOpen ? " chat-stage--details-open" : ""}`}>
                {connPill}
                <FindBar
                    open={findOpen}
                    query={findQuery}
                    matchCount={matchIds.length}
                    activeMatchIndex={safeFindIdx}
                    onChangeQuery={(q) => {
                        setFindQuery(q);
                        setFindIndex(0);
                    }}
                    onNext={() =>
                        setFindIndex((i) => (matchIds.length ? (i + 1) % matchIds.length : 0))
                    }
                    onPrev={() =>
                        setFindIndex((i) =>
                            matchIds.length ? (i - 1 + matchIds.length) % matchIds.length : 0,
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
                    autoCompactThresholdPct={gs.autoCompactThresholdPct}
                    toolSurfaceStats={toolSurfaceStats ?? threadDetail?.toolSurfaceStats}
                    executionMode={effExecMode}
                    enableProgrammaticToolCalling={gs.enableProgrammaticToolCalling === true}
                    onChangeExecutionMode={(m) => onChangeExecutionMode(activeThread.id, m)}
                />

                <section
                    ref={transcriptRef}
                    className="chat-transcript"
                    aria-label="Conversation transcript"
                    onScroll={() => {
                        const el = transcriptRef.current;
                        if (!el) return;
                        const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                        stickyRef.current = near;
                        setIsAtBottom(near);
                    }}
                >
                    <div ref={innerRef} className="chat-transcript-inner">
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
                            blocks.map((b, bi) =>
                                b.kind === "work_group" ? (
                                    <TurnWorkGroup
                                        key={b.id}
                                        groupId={b.id}
                                        items={b.items}
                                        isLive={b.isLive}
                                        turn={b.turn}
                                        planSteps={bi === lastWorkIdx ? planSteps : undefined}
                                        toolCallVisibility={gs.toolCallVisibility}
                                        timestampFormat={gs.timestampFormat}
                                        forceExpanded={Boolean(
                                            activeMatchId &&
                                            b.items.some((e) => e.id === activeMatchId),
                                        )}
                                        highlightedItemId={activeMatchId}
                                        onJumpToPath={jumpPath}
                                        onOpenDiffTab={onOpenDiffSheet}
                                        onOpenFile={onOpenFile}
                                        onRunCommand={onRunCommand}
                                    />
                                ) : (
                                    <StepItemView
                                        key={b.item.id}
                                        item={b.item}
                                        turn={b.turn}
                                        showTurnFooter={b.showTurnFooter}
                                        canRollback={canRollback}
                                        highlighted={activeMatchId === b.item.id}
                                        timestampFormat={gs.timestampFormat}
                                        onJumpToPath={jumpPath}
                                        onOpenDiffTab={onOpenDiffSheet}
                                        onRollbackTurn={(turnId) =>
                                            onRollbackTurn(activeThread.id, turnId)
                                        }
                                        onOpenFile={onOpenFile}
                                        onRunCommand={onRunCommand}
                                    />
                                ),
                            )
                        )}
                        {turns
                            .filter(
                                (t) =>
                                    t.state === "failed" &&
                                    t.error?.trim() &&
                                    !items.some(
                                        (e) =>
                                            e.kind === "system_notice" &&
                                            e.level === "error" &&
                                            e.turnId === t.id,
                                    ),
                            )
                            .map((t) => (
                                <div
                                    key={`turn-error-${t.id}`}
                                    className="step-notice step-notice--error"
                                    role="alert"
                                >
                                    <span>Turn failed: {t.error}</span>
                                </div>
                            ))}
                    </div>
                </section>

                {!isAtBottom && items.length > 0 && (
                    <button
                        type="button"
                        className="scroll-bottom-pill"
                        onClick={() => {
                            if (transcriptRef.current)
                                transcriptRef.current.scrollTop =
                                    transcriptRef.current.scrollHeight;
                            stickyRef.current = true;
                            setIsAtBottom(true);
                        }}
                    >
                        <Ic.ArrowDownIcon size={13} />
                        <span>Scroll to bottom</span>
                    </button>
                )}
            </div>

            <div className="composer-dock">
                <div className="composer-dock-inner">
                    <ComposerBanner
                        connectionState={connectionState}
                        connectionError={connectionError}
                        pendingApprovals={threadApprovals}
                        queuedTurns={queuedTurns}
                        onResolveApproval={onResolveApproval}
                        onSteerQueuedTurn={(tid, msg) =>
                            onSteerQueuedTurn(activeThread.id, tid, msg)
                        }
                        onEditQueuedTurn={(tid, msg) => onEditQueuedTurn(activeThread.id, tid, msg)}
                        onCancelQueuedTurn={(tid) => onCancelQueuedTurn(activeThread.id, tid)}
                        onResync={onResync}
                        onApplyToken={onApplyToken}
                        onClearToken={onClearToken}
                    />
                    {onAnswerQuestion && threadQuestions.length > 0 && (
                        <QuestionBanner
                            pendingQuestions={threadQuestions}
                            onAnswerQuestion={onAnswerQuestion}
                        />
                    )}
                    <ChatComposer
                        draftKey={activeThread.id}
                        historyScopeKey={
                            activeProject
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
                        approvalProfile={effApproval}
                        executionMode={effExecMode}
                        globalSettings={gs}
                        isRemoteWorkspace={isRemote(activeThread.target.instance, instances)}
                        instanceName={activeThread.target.instance}
                        worktreeBranch={activeThread.target.worktree?.branch}
                        leftActionLabel="Spawn subagent"
                        availableCommands={threadDetail?.availableCommands ?? []}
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
                        onSelectModel={(did, m) => onSelectModel(activeThread.id, did, m)}
                        onToggleFavoriteModel={onToggleFavoriteModel}
                        onRefreshModels={onRefreshDriverModels}
                        onOpenUsage={() => onOpenSettings("providers")}
                        onClearThread={() => onClearThread(activeThread.id)}
                        onForkThread={() => onForkThread(activeThread.id)}
                        onChangeReasoningEffort={(e) => onChangeReasoningEffort(activeThread.id, e)}
                        onChangeApprovalProfile={(pr) =>
                            onChangeApprovalProfile(activeThread.id, pr)
                        }
                        onChangeExecutionMode={(m) => onChangeExecutionMode(activeThread.id, m)}
                        onOpenProvidersSettings={() => onOpenSettings("providers")}
                        onSlashAction={onSlashAction}
                        onSearchWorkspaceFiles={(q) => onSearchWorkspaceFiles(activeThread.id, q)}
                        onUploadAttachment={onUploadAttachment}
                        onSend={(msg, mode, atts) => {
                            stickyRef.current = true;
                            setIsAtBottom(true);
                            onSendMessage(activeThread.id, msg, mode, effExecMode, atts);
                        }}
                        onAbort={() => onAbortThread(activeThread.id)}
                    />
                </div>
            </div>

            {terminalMounted && (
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
            )}
        </main>
    );
}
