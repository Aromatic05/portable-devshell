import type {
    ConnectionState,
    HarnessClient,
    ThreadDetailState,
} from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Btn, copyClip, Monogram, useDraftState } from "../ui/Primitives.js";
import { BranchToolbar } from "./BranchToolbar.js";
import { ChatComposer } from "./ChatComposer.js";
import { ChatHeader, ConnectionStatusPill } from "./ChatHeader.js";
import { ComposerBanner, type ResolveApprovalPayload } from "./ComposerBanner.js";
import type { TriggerSuggestion } from "./ComposerTriggerPopover.js";
import { FindBar } from "./FindBar.js";
import {
    computeFailedTurnMaps,
    filterByVisibility,
    groupTurnSections,
    isRemoteInstance,
    resolveLaunchDefaults,
} from "./groupTurnSections.js";
import { HandoffInlineBar, HandoffTargetPicker } from "./HandoffInlineBar.js";
import { QuestionBanner, type AnswerQuestionPayload } from "./QuestionBanner.js";
import { StepItemView, TurnWorkGroup } from "./StepItemView.js";
import { TurnMinimap, type TurnMinimapEntry } from "./TurnMinimap.js";
import { useTranscriptScroll } from "./useTranscriptScroll.js";

const LazyTerminalDrawer = lazy(() =>
    import("../inspector/TerminalDrawer.js").then((m) => ({ default: m.TerminalDrawer })),
);
const LazyThreadDetailsCard = lazy(() =>
    import("../inspector/ThreadDetailsCard.js").then((m) => ({ default: m.ThreadDetailsCard })),
);

export interface ChatViewProps {
    client?: HarnessClient;
    onSafe?: <T>(p: Promise<T>) => Promise<T | void>;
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
    initialLaunchProjectId?: string;
    onCloseFind: () => void;
    onSelectThread: (threadId: string) => void;
    onLaunchpadSend: (input: {
        projectId?: string;
        driverInstanceId?: string;
        model?: string;
        reasoningEffort?: C.ReasoningEffort;
        approvalProfile?: C.ApprovalProfile;
        executionMode: C.ExecutionMode;
        worktree?: boolean;
        message: string;
        attachments?: readonly C.AttachmentRecord[];
    }) => void;
    onOpenParallelModal?: (projectId?: string) => void;
    onOpenScratchSession: (instance?: string) => void | Promise<void>;
    onAbortThread?: (threadId: string) => void;
    onEditAndResend?: (input: {
        threadId: string;
        turnId: string;
        message: string;
        restoreFiles?: boolean;
        attachments?: readonly C.AttachmentRecord[];
    }) => void;
    onHandoffThread?: (
        threadId: string,
        opts?: { targetDriverInstanceId?: string; targetModel?: string; cancel?: boolean },
    ) => void;
    onForkThread: (
        threadId: string,
        opts?: {
            fromTurnId?: string;
            sideChat?: boolean;
            initialPrompt?: string;
            prefillDraft?: string;
        },
    ) => void;
    onSettleThread?: (threadId: string, unsettle?: boolean) => void;
    onSnoozeThread?: (threadId: string, snoozedUntil: string | null) => void;
    onLoadOlderItems?: (threadId: string, beforeSeq: number) => Promise<void> | void;
    onToggleAutoResume?: (threadId: string, enabled: boolean) => void;
    externalDraft?: { text: string; mode?: "replace" | "append"; nonce: number };
    externalFiles?: { files: File[]; nonce: number };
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
    onOpenFilesSheet?: () => void;
    onOpenBrowserSheet?: () => void;
    onOpenSubagentsSheet: () => void;
    onToggleMobileSidebar: () => void;
    onCopyPath?: (path: string) => void;
}

export function ChatView(p: ChatViewProps) {
    const { t } = useI18n();
    const {
        client,
        activeThread,
        activeProject,
        projects,
        threadDetail,
        allThreads,
        drivers,
        instances,
        pendingApprovals,
        pendingQuestions = [],
        diffFiles,
        findOpen,
        initialLaunchProjectId,
    } = p;
    const gs = p.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const sv = (pr: Promise<unknown>) =>
        p.onSafe ? p.onSafe(pr).then(() => undefined) : pr.then(() => undefined);
    const upd = (
        threadId: string,
        patch: Omit<Extract<C.HarnessCommand, { type: "thread.update" }>, "type" | "threadId">,
    ) => client && void sv(client.updateThread({ threadId, ...patch }));
    const sendMsg = (
        threadId: string,
        message: string,
        mode: C.InteractMode,
        executionMode: C.ExecutionMode,
        attachments?: readonly C.AttachmentRecord[],
    ) =>
        client &&
        void sv(
            client.sendMessage({
                threadId,
                message,
                mode,
                executionMode,
                ...(attachments?.length ? { attachments } : {}),
            }),
        );
    const resolveApproval = (a: ResolveApprovalPayload) =>
        client
            ? sv(
                  client.resolveApproval(a.approvalId, a.decision, undefined, {
                      rulePattern: a.rulePattern,
                      ruleLabel: a.ruleLabel,
                  }),
              )
            : Promise.resolve();
    const answerQuestion = client
        ? (q: AnswerQuestionPayload) =>
              sv(
                  q.attachments?.length
                      ? client.sendCommand({
                            type: "question.answer",
                            questionId: q.questionId,
                            attachments: q.attachments,
                            ...(q.selectedOptionIds
                                ? { selectedOptionIds: q.selectedOptionIds }
                                : {}),
                            ...(q.answer ? { answer: q.answer } : {}),
                            ...(q.cancelled ? { cancelled: q.cancelled } : {}),
                        })
                      : client.answerQuestion(q.questionId, {
                            selectedOptionIds: q.selectedOptionIds,
                            answer: q.answer,
                            cancelled: q.cancelled,
                        }),
              )
        : undefined;
    const handoffThread =
        p.onHandoffThread ??
        (client
            ? (
                  threadId: string,
                  opts?: {
                      targetDriverInstanceId?: string;
                      targetModel?: string;
                      cancel?: boolean;
                  },
              ) =>
                  void sv(
                      client.sendCommand({
                          type: "thread.handoff",
                          threadId,
                          ...(opts?.targetDriverInstanceId
                              ? { targetDriverInstanceId: opts.targetDriverInstanceId }
                              : {}),
                          ...(opts?.targetModel ? { targetModel: opts.targetModel } : {}),
                          ...(opts?.cancel ? { cancel: true } : {}),
                      }),
                  )
            : undefined);
    const loadOlder =
        p.onLoadOlderItems ??
        (client ? (id: string, b: number) => sv(client.loadOlderItems(id, b)) : undefined);
    const editAndResend =
        p.onEditAndResend ??
        (client
            ? (input: Parameters<HarnessClient["editAndResend"]>[0]) =>
                  void sv(client.editAndResend(input))
            : undefined);
    const toggleAutoResume =
        p.onToggleAutoResume ??
        (client ? (id: string, v: boolean) => upd(id, { usageLimitAutoResume: v }) : undefined);
    const abortThread =
        p.onAbortThread ??
        ((threadId: string) => {
            if (client) void sv(client.abortThread(threadId));
        });
    const steerQueued = (threadId: string, turnId: string, message: string) => {
        if (!client) return;
        const executionMode =
            allThreads.find((th) => th.id === threadId)?.executionMode ?? gs.defaultExecutionMode;
        void sv(
            client
                .cancelQueuedTurn(threadId, turnId)
                .then(() =>
                    client.sendMessage({ threadId, message, mode: "steer", executionMode }),
                ),
        );
    };

    const [inboxOpen, setInboxOpen] = useState(false);
    const [terminalMounted, setTerminalMounted] = useState(p.terminalOpen);
    const [findQuery, setFindQuery] = useState("");
    const [findIndex, setFindIndex] = useState(0);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [editTarget, setEditTarget] = useState<{ turnId: string; restoreFiles: boolean }>();
    const [localDraft, setLocalDraft] = useState<{
        text: string;
        mode?: "replace" | "append";
        nonce: number;
    }>();
    const [selToolbar, setSelToolbar] = useState<{ text: string; top: number; left: number }>();
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [handoffPickerOpen, setHandoffPickerOpen] = useState(false);

    const stageRef = useRef<HTMLDivElement | null>(null);
    const touched = useRef({ profile: false, mode: false, worktree: false });
    const draftNonceRef = useRef(1);
    const prevInitProjRef = useRef<string | undefined>(initialLaunchProjectId);

    const pushLocalDraft = useStableCallback(
        (text: string, mode: "replace" | "append" = "replace") =>
            setLocalDraft({ text, mode, nonce: ++draftNonceRef.current }),
    );
    const mergedExternalDraft = useMemo(
        () =>
            !p.externalDraft
                ? localDraft
                : !localDraft || p.externalDraft.nonce >= localDraft.nonce
                  ? p.externalDraft
                  : localDraft,
        [p.externalDraft, localDraft],
    );

    const [launch, patchLaunch] = useDraftState(() => {
        const p0 =
            (initialLaunchProjectId
                ? projects.find((pr) => pr.id === initialLaunchProjectId)
                : undefined) ?? projects[0];
        return resolveLaunchDefaults(p0, drivers, gs);
    });

    useEffect(() => {
        if (p.terminalOpen) setTerminalMounted(true);
    }, [p.terminalOpen]);
    useEffect(() => {
        if (p.detailsOpen) setInboxOpen(false);
    }, [p.detailsOpen]);

    useEffect(() => {
        const proj = projects.find((pr) => pr.id === launch.projectId) ?? projects[0];
        const defs = resolveLaunchDefaults(proj, drivers, gs, launch.driverId || undefined);
        const upd: Partial<typeof launch> = {};
        if (!touched.current.profile) upd.profile = defs.profile;
        if (!touched.current.mode) upd.mode = defs.mode;
        if (!touched.current.worktree) upd.worktree = defs.worktree;
        if (!launch.driverId && defs.driverId) {
            upd.driverId = defs.driverId;
            upd.model = launch.model ?? defs.model;
        }
        if (Object.keys(upd).length) patchLaunch(upd);
    }, [
        gs.defaultApprovalProfile,
        gs.defaultExecutionMode,
        gs.defaultWorktree,
        projects,
        drivers,
        launch.projectId,
        launch.driverId,
    ]);

    const selectLaunchProj = useStableCallback((proj: C.ProjectRecord) => {
        touched.current = { profile: false, mode: false, worktree: false };
        patchLaunch(resolveLaunchDefaults(proj, drivers, gs));
    });

    useEffect(() => {
        if (!initialLaunchProjectId) {
            prevInitProjRef.current = undefined;
        } else if (initialLaunchProjectId !== prevInitProjRef.current) {
            const target = projects.find((pr) => pr.id === initialLaunchProjectId);
            if (target) {
                prevInitProjRef.current = initialLaunchProjectId;
                selectLaunchProj(target);
                return;
            }
        }
        if (!launch.projectId && projects[0]) selectLaunchProj(projects[0]);
    }, [initialLaunchProjectId, launch.projectId, projects, selectLaunchProj]);

    const activeId = activeThread?.id;
    useEffect(() => {
        setFindQuery("");
        setFindIndex(0);
        setEditTarget(undefined);
        setSelToolbar(undefined);
        setHandoffPickerOpen(false);
    }, [activeId]);
    useEffect(() => {
        if (!activeThread?.usageLimitResetAt) return undefined;
        setNowMs(Date.now());
        const id = window.setInterval(() => setNowMs(Date.now()), 1000);
        return () => window.clearInterval(id);
    }, [activeThread?.usageLimitResetAt]);
    useEffect(() => {
        if (!activeId) return undefined;
        const updateSel = () => {
            const sel = window.getSelection?.(),
                txt = sel?.toString().trim() ?? "";
            const range =
                sel && !sel.isCollapsed && txt && sel.rangeCount && stageRef.current
                    ? sel.getRangeAt(0)
                    : undefined;
            const el =
                range &&
                (range.commonAncestorContainer.nodeType === 1
                    ? (range.commonAncestorContainer as Element)
                    : range.commonAncestorContainer.parentElement);
            if (!range || !el?.closest(".step-assistant, .uir-card"))
                return setSelToolbar(undefined);
            const r = range.getBoundingClientRect(),
                st = stageRef.current!.getBoundingClientRect();
            setSelToolbar({
                text: txt.slice(0, 1200),
                top: Math.max(8, r.top - st.top - 36),
                left: Math.max(12, Math.min(st.width - 190, r.left - st.left)),
            });
        };
        document.addEventListener("mouseup", updateSel);
        document.addEventListener("keyup", updateSel);
        return () => {
            document.removeEventListener("mouseup", updateSel);
            document.removeEventListener("keyup", updateSel);
        };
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
    const turnSections = useMemo(
        () => groupTurnSections(blocks, t("Earlier messages")),
        [blocks, t],
    );
    const { failedTurnById, lastSectionIdxByTurnId, unanchoredFailedTurns } = useMemo(
        () => computeFailedTurnMaps(turns, items, turnSections),
        [turns, items, turnSections],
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

    const scroll = useTranscriptScroll({ activeId, items, turnSections, activeMatchId });
    const { collapsedTurnKeys, collapsedTurnKeySet } = scroll;

    const minimapEntries = useMemo<TurnMinimapEntry[]>(
        () =>
            turnSections.map((sec) => ({
                turnKey: sec.key,
                anchorItemId: sec.anchorItemId,
                userPrompt: sec.userPrompt,
                assistantPreview: sec.assistantPreview,
                collapsed: collapsedTurnKeySet.has(sec.key),
            })),
        [turnSections, collapsedTurnKeySet],
    );
    const { lastAssistantItemId, lastWorkGroupId } = useMemo(() => {
        let lastAssistant: string | undefined;
        let lastGroup: string | undefined;
        for (let i = blocks.length - 1; i >= 0 && (!lastAssistant || !lastGroup); i -= 1) {
            const b = blocks[i]!;
            if (!lastAssistant && b.kind === "item" && b.item.kind === "assistant_message")
                lastAssistant = b.item.id;
            else if (!lastGroup && b.kind === "work_group") lastGroup = b.id;
        }
        return { lastAssistantItemId: lastAssistant, lastWorkGroupId: lastGroup };
    }, [blocks]);

    const threadByPath = useMemo(
        () => new Map(allThreads.map((th) => [th.path, th])),
        [allThreads],
    );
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
        if (next && p.detailsOpen) (p.onCloseDetails ?? p.onToggleDetails)();
    });

    const onSlashAction = useStableCallback(
        (action: NonNullable<TriggerSuggestion["action"]>, arg?: string) => {
            const id = activeThread?.id;
            const openSide = () =>
                id &&
                p.onForkThread(id, { sideChat: true, ...(arg ? { initialPrompt: arg } : {}) });
            const handlers: Partial<Record<NonNullable<TriggerSuggestion["action"]>, () => void>> =
                {
                    diff: p.onOpenDiffSheet,
                    memory: () => p.onOpenSettings("memory"),
                    usage: () => p.onOpenSettings("providers"),
                    settings: () => p.onOpenSettings("general"),
                    ...(id && {
                        compact: () => client && void sv(client.compactThread(id)),
                        handoff: () => {
                            if (arg?.trim().toLowerCase() === "cancel") {
                                handoffThread?.(id, { cancel: true });
                                setHandoffPickerOpen(false);
                            } else setHandoffPickerOpen(true);
                        },
                        clear: () => client && void sv(client.clearThread(id)),
                        fork: () => p.onForkThread(id),
                        settle: () => p.onSettleThread?.(id, activeThread.lifecycle === "settled"),
                        title: () => client && void sv(client.regenerateTitle(id)),
                        snooze: () =>
                            p.onSnoozeThread?.(
                                id,
                                new Date(
                                    Date.now() +
                                        Math.max(1, Number.parseInt(arg ?? "60", 10) || 60) *
                                            60_000,
                                ).toISOString(),
                            ),
                        side: openSide,
                        btw: openSide,
                        rollback: () => {
                            const cp = [...turns].reverse().find((tr) => tr.checkpointRef);
                            if (cp && client) void sv(client.rollbackThread(id, cp.id));
                        },
                    }),
                };
            handlers[action]?.();
        },
    );

    const jumpPath = useStableCallback((path: string) => {
        const m = threadByPath.get(path);
        if (m) p.onSelectThread(m.id);
    });
    const stableOpenDiffSheet = useStableCallback(() => p.onOpenDiffSheet());
    const stableOpenFile = useStableCallback((path: string, line?: number) =>
        p.onOpenFile(path, line),
    );
    const stableRunCommand = useStableCallback((cmd: string) => p.onRunCommand(cmd));
    const handleRollbackTurn = useStableCallback(
        (tid: string) =>
            activeThread && client && void sv(client.rollbackThread(activeThread.id, tid)),
    );
    const handleForkFromTurn = useStableCallback(
        (tid: string) => activeThread && p.onForkThread(activeThread.id, { fromTurnId: tid }),
    );
    const handleEditFromTurn = useStableCallback(
        (turnId: string, text: string, restoreFiles: boolean) => {
            setEditTarget({ turnId, restoreFiles });
            pushLocalDraft(text);
        },
    );
    const handleSendPrompt = useStableCallback(
        (prompt: string) =>
            activeThread && sendMsg(activeThread.id, prompt, "followUp", effExecMode),
    );
    const handleLoadFullItem = useStableCallback(
        async (threadId: string, itemId: string): Promise<C.StepItem | undefined> => {
            if (!client || typeof client.getThreadItem !== "function") return undefined;
            try {
                return await client.getThreadItem(threadId, itemId);
            } catch {
                return undefined;
            }
        },
    );
    const handleLoadOlderItems = useStableCallback(() => {
        if (!activeThread || !loadOlder || !threadDetail?.hasMoreItems || loadingOlder) return;
        const beforeSeq = threadDetail.oldestItemSeq ?? items[0]?.seq ?? 0;
        if (!beforeSeq) return;
        scroll.preparePrependScroll(activeThread.id);
        setLoadingOlder(true);
        void Promise.resolve(loadOlder(activeThread.id, beforeSeq)).finally(() =>
            setLoadingOlder(false),
        );
    });

    const threadApprovals = activeThread
        ? pendingApprovals.filter(
              (a) =>
                  a.threadId === activeThread.id ||
                  a.threadPath.startsWith(`/${activeThread.sid}/`),
          )
        : [];
    const threadQuestions = activeThread
        ? pendingQuestions.filter((q) => q.threadId === activeThread.id && q.status === "pending")
        : [];

    const openProviders = () => p.onOpenSettings("providers");
    const sharedBanner = {
        connectionState: p.connectionState,
        connectionError: p.connectionError,
        onResolveApproval: resolveApproval,
        onResync: p.onResync,
        onApplyToken: p.onApplyToken,
        onClearToken: p.onClearToken,
    };
    const uploadAttachment = useMemo(
        () =>
            client
                ? (input: Parameters<HarnessClient["uploadAttachment"]>[0]) =>
                      client.uploadAttachment(input)
                : undefined,
        [client],
    );
    const sharedComposer = {
        drivers,
        favoriteModels: p.favoriteModels,
        globalSettings: gs,
        skills: p.skills,
        externalDraft: mergedExternalDraft,
        onToggleFavoriteModel: (driverInstanceId: string, model: string) => {
            if (client) void sv(client.toggleFavoriteModel(driverInstanceId, model));
        },
        onRefreshModels: client ? (id: string) => sv(client.refreshDriverModels(id)) : () => {},
        onOpenUsage: openProviders,
        onOpenProvidersSettings: openProviders,
        onSlashAction,
        onUploadAttachment: uploadAttachment,
    };

    const headerEl = (
        <ChatHeader
            chat={p}
            isRunning={isRunning}
            inboxOpen={inboxOpen}
            threadApprovalCount={threadApprovals.length}
            sheetActivityCount={diffFiles.length + threadApprovals.length + threadQuestions.length}
            onInboxChange={onInboxChange}
            onResolveApproval={resolveApproval}
            onAnswerQuestion={answerQuestion}
            onAbortThread={abortThread}
        />
    );

    if (!activeThread) {
        const selProj = projects.find((pr) => pr.id === launch.projectId) ?? projects[0];
        return (
            <main className="chat-workspace">
                {headerEl}
                <div className="launchpad-view">
                    <ConnectionStatusPill
                        connectionState={p.connectionState}
                        onResync={p.onResync}
                    />
                    <div className="launchpad-container">
                        <h1 className="launchpad-headline">
                            {selProj
                                ? t("What would you like to build in {name}?", {
                                      name: selProj.name,
                                  })
                                : t("What would you like to build?")}
                        </h1>
                        <ComposerBanner
                            {...sharedBanner}
                            pendingApprovals={pendingApprovals}
                            queuedTurns={[]}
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
                            {...sharedComposer}
                            draftKey="launchpad"
                            historyScopeKey={selProj ? `project:${selProj.id}` : "launchpad"}
                            disabled={false}
                            isRunning={false}
                            canSteer={false}
                            selectedDriverId={launch.driverId}
                            selectedModel={launch.model}
                            reasoningEffort={launch.effort}
                            approvalProfile={launch.profile}
                            executionMode={launch.mode}
                            isRemoteWorkspace={isRemoteInstance(
                                selProj?.target.instance,
                                instances,
                            )}
                            instanceName={selProj?.target.instance ?? "local"}
                            leftActionLabel={t("New project")}
                            branchSlot={
                                selProj ? (
                                    <div className="composer-env-meta" dir="ltr">
                                        <span>{selProj.target.instance}</span>
                                        <span className="meta-dot">·</span>
                                        <button
                                            type="button"
                                            className={`branch-toolbar-pill${launch.worktree ? " branch-toolbar-pill--active" : ""}`}
                                            data-testid="launchpad-worktree-toggle"
                                            aria-pressed={launch.worktree}
                                            title={t(
                                                launch.worktree
                                                    ? "Create isolated Git worktree for this session"
                                                    : "Run directly in local project copy",
                                            )}
                                            onClick={() => {
                                                touched.current.worktree = true;
                                                patchLaunch({ worktree: !launch.worktree });
                                            }}
                                        >
                                            {launch.worktree ? (
                                                <Ic.GitBranchIcon size={12} />
                                            ) : (
                                                <Ic.FolderIcon size={12} />
                                            )}
                                            <span>
                                                {t(launch.worktree ? "Git worktree" : "Local copy")}
                                            </span>
                                        </button>
                                    </div>
                                ) : undefined
                            }
                            onLeftAction={p.onOpenNewProject}
                            onSelectModel={(driverId, model) => patchLaunch({ driverId, model })}
                            onChangeReasoningEffort={(effort) => patchLaunch({ effort })}
                            onChangeApprovalProfile={(profile) => {
                                touched.current.profile = true;
                                patchLaunch({ profile });
                            }}
                            onChangeExecutionMode={(mode) => {
                                touched.current.mode = true;
                                patchLaunch({ mode });
                            }}
                            onSend={(message, _m, attachments) =>
                                p.onLaunchpadSend({
                                    projectId: selProj?.id,
                                    driverInstanceId: launch.driverId || undefined,
                                    model: launch.model,
                                    reasoningEffort: launch.effort,
                                    approvalProfile: launch.profile,
                                    executionMode: launch.mode,
                                    worktree: launch.worktree,
                                    message,
                                    attachments,
                                })
                            }
                            onAbort={() => {}}
                        />
                        <div className="launchpad-actions-row">
                            <Btn
                                variant="ghost"
                                testId="launchpad-scratch-cta"
                                icon={<Ic.SparklesIcon size={12} />}
                                onClick={() => void p.onOpenScratchSession()}
                            >
                                {t("Or start without a project")}
                            </Btn>
                            {p.onOpenParallelModal &&
                                selProj &&
                                drivers.filter((d) => d.config.enabled).length >= 2 && (
                                    <Btn
                                        variant="ghost"
                                        testId="launchpad-parallel-cta"
                                        icon={<Ic.UsersIcon size={12} />}
                                        onClick={() => p.onOpenParallelModal!(selProj.id)}
                                    >
                                        {t("Multi-model parallel")}
                                    </Btn>
                                )}
                        </div>
                    </div>
                </div>
            </main>
        );
    }

    const planSteps = threadDetail?.planSteps?.length
        ? threadDetail.planSteps
        : activeThread.planSteps;
    const childSideChats = allThreads.filter(
        (th) => th.parentThreadId === activeThread.id && th.isSideChat,
    );
    const parentThread =
        activeThread.isSideChat && activeThread.parentThreadId
            ? allThreads.find((th) => th.id === activeThread.parentThreadId)
            : undefined;
    const lastSideAnswer = activeThread.isSideChat
        ? [...items]
              .reverse()
              .find(
                  (i): i is C.AssistantMessageStepItem =>
                      i.kind === "assistant_message" && Boolean(i.text.trim()),
              )
        : undefined;
    const resetMs = activeThread.usageLimitResetAt
        ? Date.parse(activeThread.usageLimitResetAt)
        : Number.NaN;
    const resetSec = !Number.isNaN(resetMs)
        ? Math.max(0, Math.ceil((resetMs - nowMs) / 1000))
        : undefined;
    const hasWorktree = activeThread.target.worktree !== undefined;
    const useSelQuote = (side: boolean) => {
        if (!selToolbar) return;
        const quoted = `${selToolbar.text
            .split("\n")
            .map((l) => `> ${l}`)
            .join("\n")}\n\n`;
        if (side) p.onForkThread(activeThread.id, { sideChat: true, prefillDraft: quoted });
        else pushLocalDraft(quoted, "append");
        window.getSelection?.()?.removeAllRanges();
        setSelToolbar(undefined);
    };
    const effectiveActiveTurnKey =
        scroll.activeTurnKey && turnSections.some((sec) => sec.key === scroll.activeTurnKey)
            ? scroll.activeTurnKey
            : turnSections[turnSections.length - 1]?.key;
    const pendingHandoff =
        activeThread.pendingHandoff ??
        (threadDetail as { pendingHandoff?: C.ThreadPendingHandoff } | undefined)?.pendingHandoff;
    const tid = activeThread.id;
    const cancelHandoff = handoffThread
        ? () => {
              handoffThread(tid, { cancel: true });
              setHandoffPickerOpen(false);
          }
        : undefined;
    const renderTurnErr = (key: string, err?: string) => (
        <div key={key} className="step-notice step-notice--error" role="alert">
            <span>{t("Turn failed: {error}", { error: err ?? "" })}</span>
        </div>
    );

    return (
        <main className="chat-workspace">
            {headerEl}
            <div
                ref={stageRef}
                className={`chat-stage${p.detailsOpen ? " chat-stage--details-open" : ""}`}
            >
                <ConnectionStatusPill connectionState={p.connectionState} onResync={p.onResync} />
                {(childSideChats.length > 0 || parentThread) && (
                    <div className="side-chats-bar" data-testid="side-chats-bar">
                        {parentThread ? (
                            <>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    icon={
                                        <Ic.ChevronRightIcon
                                            size={11}
                                            style={{ transform: "rotate(180deg)" }}
                                        />
                                    }
                                    onClick={() => p.onSelectThread(parentThread.id)}
                                >
                                    {t("Back to {title}", { title: parentThread.title })}
                                </Btn>
                                {lastSideAnswer && (
                                    <Btn
                                        size="xs"
                                        variant="primary"
                                        testId="side-chat-add-to-parent"
                                        icon={<Ic.ArrowUpRightIcon size={11} />}
                                        onClick={() => {
                                            sendMsg(
                                                parentThread.id,
                                                `From side chat (${activeThread.title}):\n\n${lastSideAnswer.text}`,
                                                "followUp",
                                                parentThread.executionMode,
                                            );
                                            p.onSelectThread(parentThread.id);
                                        }}
                                    >
                                        {t("Add to chat")}
                                    </Btn>
                                )}
                            </>
                        ) : (
                            <>
                                <span className="side-chats-label">{t("Side chats:")}</span>
                                {childSideChats.map((sc) => (
                                    <button
                                        key={sc.id}
                                        type="button"
                                        className="side-chat-chip"
                                        onClick={() => p.onSelectThread(sc.id)}
                                    >
                                        <Ic.MessageSquareIcon size={11} />
                                        <span>{sc.title}</span>
                                    </button>
                                ))}
                            </>
                        )}
                    </div>
                )}
                {activeThread.usageLimitResetAt && resetSec !== undefined && (
                    <div
                        className="usage-limit-banner"
                        data-testid="usage-limit-banner"
                        role="status"
                    >
                        <div className="usage-limit-banner-copy">
                            <Ic.ClockIcon size={13} />
                            <span>
                                {t("Usage limit reached")} ·{" "}
                                <strong className="tabular-nums">
                                    {resetSec > 0
                                        ? t("resets in {min}m {sec}s", {
                                              min: Math.floor(resetSec / 60),
                                              sec: resetSec % 60,
                                          })
                                        : t("reset window reached")}
                                </strong>
                            </span>
                        </div>
                        {toggleAutoResume && (
                            <label className="usage-limit-toggle">
                                <input
                                    type="checkbox"
                                    checked={Boolean(activeThread.usageLimitAutoResume)}
                                    onChange={(e) =>
                                        toggleAutoResume(activeThread.id, e.target.checked)
                                    }
                                />
                                <span>{t("Auto-resume")}</span>
                            </label>
                        )}
                    </div>
                )}
                {selToolbar && (
                    <div
                        className="selection-toolbar"
                        data-testid="selection-toolbar"
                        style={{ top: selToolbar.top, left: selToolbar.left }}
                        onMouseDown={(e) => e.preventDefault()}
                    >
                        <button
                            type="button"
                            className="selection-toolbar-btn"
                            onClick={() => useSelQuote(false)}
                        >
                            {t("Cite")}
                        </button>
                        <button
                            type="button"
                            className="selection-toolbar-btn"
                            onClick={() => useSelQuote(true)}
                        >
                            {t("Ask in side chat")}
                        </button>
                    </div>
                )}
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
                    onClose={p.onCloseFind}
                />
                {p.detailsOpen && (
                    <Suspense fallback={null}>
                        <LazyThreadDetailsCard
                            open={p.detailsOpen}
                            activeThread={activeThread}
                            allThreads={allThreads}
                            drivers={drivers}
                            turns={turns}
                            queuedTurns={queuedTurns}
                            pendingApprovals={pendingApprovals}
                            pendingQuestions={pendingQuestions}
                            items={items}
                            planSteps={planSteps}
                            diffFiles={diffFiles}
                            onOpenDiffSheet={p.onOpenDiffSheet}
                            onOpenFilesSheet={p.onOpenFilesSheet}
                            onOpenBrowserSheet={p.onOpenBrowserSheet}
                            onToggleTerminal={p.onToggleTerminal}
                            onOpenSubagentsSheet={p.onOpenSubagentsSheet}
                            onClose={p.onCloseDetails}
                            onCompactContext={() =>
                                client && void sv(client.compactThread(activeThread.id))
                            }
                            onRefreshDriverUsage={
                                client ? (id) => sv(client.refreshDriverUsage(id)) : undefined
                            }
                            autoCompactThresholdPct={gs.autoCompactThresholdPct}
                            toolSurfaceStats={p.toolSurfaceStats ?? threadDetail?.toolSurfaceStats}
                            preparedCompactionReady={threadDetail?.preparedCompactionReady}
                            executionMode={effExecMode}
                            enableProgrammaticToolCalling={
                                gs.enableProgrammaticToolCalling === true
                            }
                            onChangeExecutionMode={(m) =>
                                upd(activeThread.id, { executionMode: m })
                            }
                            onSelectThread={p.onSelectThread}
                            onLoadThreadPorts={
                                client ? (id) => client.getThreadPorts(id) : undefined
                            }
                            onLoadThreadActivity={
                                client ? (id) => client.getThreadActivity(id) : undefined
                            }
                        />
                    </Suspense>
                )}

                <TurnMinimap
                    entries={minimapEntries}
                    activeTurnKey={effectiveActiveTurnKey}
                    hasOlderItems={Boolean(threadDetail?.hasMoreItems && loadOlder)}
                    loadingOlder={loadingOlder}
                    onLoadOlder={handleLoadOlderItems}
                    onSelectTurn={scroll.handleSelectMinimapTurn}
                />

                <section
                    ref={scroll.transcriptRef}
                    tabIndex={-1}
                    className="chat-transcript"
                    aria-label={t("Conversation transcript")}
                    onScroll={scroll.handleScroll}
                >
                    <div ref={scroll.innerRef} className="chat-transcript-inner">
                        {threadDetail?.hasMoreItems && loadOlder && (
                            <div className="load-older-bar">
                                <Btn
                                    size="xs"
                                    variant="secondary"
                                    testId="load-older-items-btn"
                                    disabled={loadingOlder}
                                    onClick={handleLoadOlderItems}
                                >
                                    {t(loadingOlder ? "Loading..." : "Load earlier messages")}
                                </Btn>
                            </div>
                        )}
                        {collapsedTurnKeys.length >= 2 && (
                            <div className="collapsed-turns-bar">
                                <button
                                    type="button"
                                    className="collapsed-turns-expand-all"
                                    data-testid="expand-all-old-turns-btn"
                                    onClick={() => scroll.expandTurns(collapsedTurnKeys)}
                                >
                                    <Ic.ChevronDownIcon size={12} />
                                    <span>
                                        {t("Expand all ({n} earlier turns)", {
                                            n: collapsedTurnKeys.length,
                                        })}
                                    </span>
                                </button>
                            </div>
                        )}
                        {threadDetail === undefined ? (
                            <div
                                className="transcript-loading"
                                data-testid="transcript-loading"
                                role="status"
                                aria-live="polite"
                                aria-label={t("Loading conversation...")}
                            >
                                <div className="transcript-loading-skeleton" aria-hidden="true">
                                    <span className="transcript-loading-line transcript-loading-line--short" />
                                    <span className="transcript-loading-line transcript-loading-line--long" />
                                    <span className="transcript-loading-line transcript-loading-line--med" />
                                </div>
                            </div>
                        ) : items.length === 0 ? (
                            <div className="transcript-empty" data-testid="transcript-empty">
                                <h2 className="transcript-empty-title" dir="auto">
                                    {activeThread.title}
                                </h2>
                                <span className="mono transcript-empty-path" dir="ltr">
                                    {activeThread.path} · {activeThread.target.instance}:
                                    {activeThread.target.path}
                                </span>
                            </div>
                        ) : (
                            turnSections.map((sec, secIdx) =>
                                collapsedTurnKeySet.has(sec.key) ? (
                                    <div
                                        key={sec.key}
                                        className="collapsed-turn-row"
                                        data-turn-key={sec.key}
                                        data-item-id={sec.anchorItemId}
                                        data-testid={`collapsed-turn-${sec.key}`}
                                    >
                                        <button
                                            type="button"
                                            className="collapsed-turn-btn"
                                            aria-expanded={false}
                                            onClick={() => scroll.expandTurns([sec.key])}
                                        >
                                            <Ic.ChevronRightIcon
                                                size={12}
                                                className="collapsed-turn-chevron"
                                            />
                                            <span className="collapsed-turn-prompt" dir="auto">
                                                {sec.userPrompt || t("Earlier messages")}
                                            </span>
                                            {sec.assistantPreview && (
                                                <span className="collapsed-turn-preview" dir="auto">
                                                    {sec.assistantPreview}
                                                </span>
                                            )}
                                            <span className="collapsed-turn-cta">
                                                {t("Expand turn")}
                                            </span>
                                        </button>
                                    </div>
                                ) : (
                                    <div
                                        key={sec.key}
                                        className="turn-section"
                                        data-turn-key={sec.key}
                                    >
                                        {sec.blocks.map((b) =>
                                            b.kind === "work_group" ? (
                                                <TurnWorkGroup
                                                    key={b.id}
                                                    groupId={b.id}
                                                    items={b.items}
                                                    isLive={b.isLive}
                                                    turn={b.turn}
                                                    planSteps={
                                                        b.id === lastWorkGroupId
                                                            ? planSteps
                                                            : undefined
                                                    }
                                                    toolCallVisibility={gs.toolCallVisibility}
                                                    timestampFormat={gs.timestampFormat}
                                                    forceExpanded={Boolean(
                                                        activeMatchId &&
                                                        b.items.some((e) => e.id === activeMatchId),
                                                    )}
                                                    highlightedItemId={activeMatchId}
                                                    onJumpToPath={jumpPath}
                                                    onOpenDiffTab={stableOpenDiffSheet}
                                                    onOpenFile={stableOpenFile}
                                                    onRunCommand={stableRunCommand}
                                                    onLoadFullItem={
                                                        client ? handleLoadFullItem : undefined
                                                    }
                                                />
                                            ) : (
                                                <StepItemView
                                                    key={b.item.id}
                                                    item={b.item}
                                                    turn={b.turn}
                                                    drivers={drivers}
                                                    showTurnFooter={b.showTurnFooter}
                                                    isLatestAssistant={
                                                        b.item.id === lastAssistantItemId
                                                    }
                                                    canRollback={canRollback}
                                                    hasWorktree={hasWorktree}
                                                    highlighted={activeMatchId === b.item.id}
                                                    timestampFormat={gs.timestampFormat}
                                                    onJumpToPath={jumpPath}
                                                    onOpenDiffTab={stableOpenDiffSheet}
                                                    onRollbackTurn={handleRollbackTurn}
                                                    onForkFromTurn={handleForkFromTurn}
                                                    onEditFromTurn={
                                                        editAndResend
                                                            ? handleEditFromTurn
                                                            : undefined
                                                    }
                                                    onSendPrompt={handleSendPrompt}
                                                    onOpenFile={stableOpenFile}
                                                    onRunCommand={stableRunCommand}
                                                    onLoadFullItem={
                                                        client ? handleLoadFullItem : undefined
                                                    }
                                                />
                                            ),
                                        )}
                                        {sec.turnId &&
                                            lastSectionIdxByTurnId.get(sec.turnId) === secIdx &&
                                            failedTurnById.get(sec.turnId) &&
                                            renderTurnErr(
                                                `turn-error-${sec.turnId}`,
                                                failedTurnById.get(sec.turnId)!.error,
                                            )}
                                    </div>
                                ),
                            )
                        )}
                        {unanchoredFailedTurns.map((turn) =>
                            renderTurnErr(`turn-error-${turn.id}`, turn.error),
                        )}
                        {pendingHandoff && !isRunning && (
                            <HandoffInlineBar
                                pendingHandoff={pendingHandoff}
                                activeThread={activeThread}
                                drivers={drivers}
                                onTogglePicker={() => setHandoffPickerOpen((v) => !v)}
                                onCancel={cancelHandoff}
                            />
                        )}
                    </div>
                </section>

                {!scroll.isAtBottom && items.length > 0 && (
                    <button
                        type="button"
                        className="scroll-bottom-pill"
                        onClick={() => scroll.scrollToBottom(true)}
                    >
                        <Ic.ArrowDownIcon size={13} />
                        <span>{t("Scroll to bottom")}</span>
                    </button>
                )}
            </div>

            <div className="composer-dock">
                <div className="composer-dock-inner">
                    <ComposerBanner
                        {...sharedBanner}
                        pendingApprovals={threadApprovals}
                        queuedTurns={queuedTurns}
                        onSteerQueuedTurn={(qid, msg) => steerQueued(tid, qid, msg)}
                        onEditQueuedTurn={(qid, msg) =>
                            client && void sv(client.editQueuedTurn(tid, qid, msg))
                        }
                        onCancelQueuedTurn={(qid) =>
                            client && void sv(client.cancelQueuedTurn(tid, qid))
                        }
                    />
                    {answerQuestion && threadQuestions.length > 0 && (
                        <QuestionBanner
                            pendingQuestions={threadQuestions}
                            onAnswerQuestion={answerQuestion}
                            onUploadAttachment={uploadAttachment}
                        />
                    )}
                    {editTarget && (
                        <div className="composer-edit-banner" data-testid="composer-edit-banner">
                            <span>
                                {t(
                                    editTarget.restoreFiles
                                        ? "Editing earlier message (will restore worktree files)"
                                        : "Editing earlier message (conversation only)",
                                )}
                            </span>
                            <Btn size="xs" variant="ghost" onClick={() => setEditTarget(undefined)}>
                                {t("Cancel")}
                            </Btn>
                        </div>
                    )}
                    {handoffPickerOpen && !isRunning && (
                        <HandoffTargetPicker
                            activeThread={activeThread}
                            activeDriver={activeDriver}
                            drivers={drivers}
                            pendingHandoff={pendingHandoff}
                            onClose={() => setHandoffPickerOpen(false)}
                            onPickTarget={(targetDriverInstanceId, targetModel) => {
                                if (handoffThread)
                                    handoffThread(activeThread.id, {
                                        targetDriverInstanceId,
                                        targetModel,
                                    });
                                else if (client)
                                    void sv(
                                        client.switchDriver(
                                            activeThread.id,
                                            targetDriverInstanceId,
                                            targetModel,
                                        ),
                                    );
                                setHandoffPickerOpen(false);
                            }}
                            onCancelHandoff={cancelHandoff}
                        />
                    )}
                    <ChatComposer
                        {...sharedComposer}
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
                        selectedDriverId={activeThread.driverInstanceId}
                        selectedModel={activeThread.model}
                        reasoningEffort={activeThread.reasoningEffort}
                        approvalProfile={effApproval}
                        executionMode={effExecMode}
                        isRemoteWorkspace={isRemoteInstance(
                            activeThread.target.instance,
                            instances,
                        )}
                        instanceName={activeThread.target.instance}
                        worktreeBranch={activeThread.target.worktree?.branch}
                        availableCommands={threadDetail?.availableCommands ?? []}
                        queuedTurns={queuedTurns}
                        suggestedPrompt={activeThread.suggestedPrompt}
                        externalFiles={p.externalFiles}
                        branchSlot={
                            <BranchToolbar
                                instanceName={activeThread.target.instance}
                                workspacePath={activeThread.target.path}
                                isWorktree={hasWorktree}
                                worktreeBranch={activeThread.target.worktree?.branch}
                                vcsStatus={p.vcsStatus}
                                vcsLoading={p.vcsLoading ?? false}
                                instances={instances}
                                disabled={activeThread.lifecycle === "terminated"}
                                popoverPlacement="top"
                                onSwitchBranch={p.onSwitchBranch}
                                onRefreshVcs={p.onRefreshVcs}
                                onChangeInstance={p.onSwitchInstance}
                                onToggleWorktree={p.onToggleWorktree}
                                onCopyPath={p.onCopyPath ?? copyClip}
                            />
                        }
                        onSelectModel={(did, m) =>
                            client && void sv(client.switchDriver(activeThread.id, did, m))
                        }
                        onClearThread={() => client && void sv(client.clearThread(activeThread.id))}
                        onForkThread={() => p.onForkThread(activeThread.id)}
                        onChangeReasoningEffort={(e) =>
                            upd(activeThread.id, { reasoningEffort: e })
                        }
                        onChangeApprovalProfile={(pr) =>
                            upd(activeThread.id, { approvalProfile: pr })
                        }
                        onChangeExecutionMode={(m) => upd(activeThread.id, { executionMode: m })}
                        onCancelQueuedTurn={(qid) =>
                            client && void sv(client.cancelQueuedTurn(activeThread.id, qid))
                        }
                        onSteerQueuedTurn={(qid, msg) => steerQueued(activeThread.id, qid, msg)}
                        onSearchWorkspaceFiles={async (q) =>
                            client
                                ? (await client.listWorkspaceFiles(activeThread.id, q, 60)).files
                                : []
                        }
                        onSend={(msg, mode, atts) => {
                            scroll.scrollToBottom(false);
                            if (editTarget && editAndResend) {
                                const { turnId, restoreFiles } = editTarget;
                                setEditTarget(undefined);
                                editAndResend({
                                    threadId: activeThread.id,
                                    turnId,
                                    message: msg,
                                    restoreFiles,
                                    ...(atts?.length ? { attachments: atts } : {}),
                                });
                                return;
                            }
                            sendMsg(activeThread.id, msg, mode, effExecMode, atts);
                        }}
                        onAbort={() => abortThread(activeThread.id)}
                    />
                </div>
            </div>

            {terminalMounted && (
                <Suspense fallback={null}>
                    <LazyTerminalDrawer
                        open={p.terminalOpen}
                        activeThread={activeThread}
                        scripts={activeProject?.scripts}
                        pendingScriptCommand={p.pendingScriptCommand}
                        onConsumePendingScript={p.onConsumePendingScript}
                        onRunCommand={
                            client
                                ? (id, cmd) => client.runTerminalCommand(id, cmd)
                                : async () => ({ stdout: "", stderr: "", exitCode: 1 })
                        }
                        onClose={p.onToggleTerminal}
                        terminalWsUrl={p.terminalWsUrl}
                        terminalToken={p.terminalToken}
                    />
                </Suspense>
            )}
        </main>
    );
}
