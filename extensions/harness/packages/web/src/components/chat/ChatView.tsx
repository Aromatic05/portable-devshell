import type {
    ConnectionState,
    TerminalExecResponse,
    ThreadDetailState,
    UploadAttachmentInput,
} from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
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
import { TurnMinimap, type TurnMinimapEntry } from "./TurnMinimap.js";

const LazyTerminalDrawer = lazy(() =>
    import("../inspector/TerminalDrawer.js").then((m) => ({ default: m.TerminalDrawer })),
);
const LazyThreadDetailsCard = lazy(() =>
    import("../inspector/ThreadDetailsCard.js").then((m) => ({ default: m.ThreadDetailsCard })),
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
    initialLaunchProjectId?: string;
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
        worktree?: boolean;
        message: string;
        attachments?: readonly C.AttachmentRecord[];
    }) => void;
    onOpenParallelModal?: (projectId?: string) => void;
    onOpenScratchSession: (instance?: string) => void | Promise<void>;
    onAbortThread: (threadId: string) => void;
    onRollbackTurn: (threadId: string, turnId: string) => void;
    onEditAndResend?: (input: {
        threadId: string;
        turnId: string;
        message: string;
        restoreFiles?: boolean;
        attachments?: readonly C.AttachmentRecord[];
    }) => void;
    onCompactThread: (threadId: string) => void;
    onHandoffThread?: (
        threadId: string,
        opts?: { targetDriverInstanceId?: string; targetModel?: string; cancel?: boolean },
    ) => void;
    onClearThread: (threadId: string) => void;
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
    onRegenerateTitle?: (threadId: string) => void;
    onLoadOlderItems?: (threadId: string, beforeSeq: number) => Promise<void> | void;
    onToggleAutoResume?: (threadId: string, enabled: boolean) => void;
    onLoadThreadPorts?: (threadId: string) => Promise<C.ListeningPortEntry[]>;
    onLoadThreadActivity?: (threadId: string) => Promise<C.ThreadActivitySnapshot>;
    externalDraft?: { text: string; mode?: "replace" | "append"; nonce: number };
    externalFiles?: { files: File[]; nonce: number };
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
    onUploadAttachment: (input: UploadAttachmentInput) => Promise<C.AttachmentRecord>;
    onRunTerminalCommand: (threadId: string, command: string) => Promise<TerminalExecResponse>;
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
                !(
                    item.kind === "system_notice" &&
                    item.level === "info" &&
                    !item.handoff &&
                    !item.id.startsWith("notice:handoff:")
                ),
    );
}

const PENDING_HANDOFF_LABELS: Record<C.HandoffReason, string> = {
    cache_expired: "Cache expired · Context handoff pending",
    driver_switch: "Provider switched · Context handoff pending",
    overflow: "Context overflow · Context handoff pending",
    fork: "Forked · Context handoff pending",
    manual: "Context handoff pending",
};

const AUTO_COLLAPSE_THRESHOLD = 6;
const KEEP_RECENT_TURNS = 5;

interface TurnSection {
    key: string;
    turnId?: string;
    anchorItemId: string;
    itemIds: string[];
    blocks: Fmt.TranscriptBlock[];
    userPrompt: string;
    assistantPreview: string;
}

const compactPreview = (raw: string, maxLen: number): string => {
    const clean = raw.replace(/\s+/gu, " ").trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
};

function groupTurnSections(
    blocks: readonly Fmt.TranscriptBlock[],
    fallbackLabel: string,
): TurnSection[] {
    const sections: TurnSection[] = [];
    const seenKeys = new Set<string>();
    const claimKey = (preferred: string, fallback: string): string => {
        const base = preferred || fallback;
        if (!seenKeys.has(base)) {
            seenKeys.add(base);
            return base;
        }
        let n = 2;
        while (seenKeys.has(`${base}-${n}`)) n += 1;
        const unique = `${base}-${n}`;
        seenKeys.add(unique);
        return unique;
    };

    let current: TurnSection | undefined;
    for (const block of blocks) {
        if (block.kind === "item" && block.item.kind === "user_message") {
            const item = block.item;
            current = {
                key: claimKey(item.turnId || item.id, item.id),
                turnId: item.turnId || undefined,
                anchorItemId: item.id,
                itemIds: [item.id],
                blocks: [block],
                userPrompt: compactPreview(item.text, 120),
                assistantPreview: "",
            };
            sections.push(current);
            continue;
        }
        if (!current) {
            const firstId =
                block.kind === "item" ? block.item.id : (block.items[0]?.id ?? block.id);
            const inferredTurnId =
                block.kind === "item"
                    ? "turnId" in block.item
                        ? block.item.turnId
                        : undefined
                    : block.turnId;
            current = {
                key: claimKey(firstId, block.kind === "work_group" ? block.id : firstId),
                turnId: inferredTurnId || undefined,
                anchorItemId: firstId,
                itemIds: [],
                blocks: [],
                userPrompt: fallbackLabel,
                assistantPreview: "",
            };
            sections.push(current);
        }
        current.blocks.push(block);
        if (block.kind === "item") {
            current.itemIds.push(block.item.id);
            if (block.item.kind === "assistant_message" && block.item.text.trim()) {
                current.assistantPreview = compactPreview(block.item.text, 220);
            } else if (block.item.kind === "ui_render") {
                const txt = Fmt.getStepItemSearchableText(block.item);
                if (txt.trim()) current.assistantPreview = compactPreview(txt, 220);
            }
        } else {
            for (const sub of block.items) current.itemIds.push(sub.id);
            if (!current.assistantPreview) {
                const summary = Fmt.summarizeWorkGroupSemantic(block.items);
                if (summary) current.assistantPreview = compactPreview(summary, 220);
            }
        }
    }
    return sections;
}

export function ChatView(p: ChatViewProps) {
    const { t } = useI18n();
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
        initialLaunchProjectId,
        onCloseFind,
        onSelectThread,
        onSendMessage,
        onLaunchpadSend,
        onOpenParallelModal,
        onOpenScratchSession,
        onAbortThread,
        onRollbackTurn,
        onEditAndResend,
        onCompactThread,
        onHandoffThread,
        onClearThread,
        onForkThread,
        onSettleThread,
        onSnoozeThread,
        onRegenerateTitle,
        onLoadOlderItems,
        onToggleAutoResume,
        onLoadThreadPorts,
        onLoadThreadActivity,
        externalDraft,
        externalFiles,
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
        onOpenFilesSheet,
        onOpenBrowserSheet,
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
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [editTarget, setEditTarget] = useState<{ turnId: string; restoreFiles: boolean }>();
    const [localDraft, setLocalDraft] = useState<{
        text: string;
        mode?: "replace" | "append";
        nonce: number;
    }>();
    const [selToolbar, setSelToolbar] = useState<{ text: string; top: number; left: number }>();
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [expandedOldTurns, setExpandedOldTurns] = useState<ReadonlySet<string>>(() => new Set());
    const [activeTurnKey, setActiveTurnKey] = useState<string | undefined>();
    const [handoffPickerOpen, setHandoffPickerOpen] = useState(false);
    const [handoffFilter, setHandoffFilter] = useState("");
    const handoffPickerRef = useRef<HTMLDivElement | null>(null);
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
    const mobileMenuRef = useRef<HTMLDivElement | null>(null);

    const stageRef = useRef<HTMLDivElement | null>(null);
    const transcriptRef = useRef<HTMLDivElement | null>(null);
    const innerRef = useRef<HTMLDivElement | null>(null);
    const stickyRef = useRef(true);
    const scrollRafRef = useRef<number | undefined>(undefined);
    const pendingJumpRef = useRef<{ turnKey: string; anchorItemId: string } | null>(null);
    const prependScrollRef = useRef<{
        threadId: string;
        scrollHeight: number;
        scrollTop: number;
    } | null>(null);
    const touched = useRef({ profile: false, mode: false, worktree: false });
    const draftNonceRef = useRef(1);

    const pushLocalDraft = useStableCallback(
        (text: string, mode: "replace" | "append" = "replace") =>
            setLocalDraft({ text, mode, nonce: ++draftNonceRef.current }),
    );
    const mergedExternalDraft = useMemo(
        () =>
            !externalDraft
                ? localDraft
                : !localDraft || externalDraft.nonce >= localDraft.nonce
                  ? externalDraft
                  : localDraft,
        [externalDraft, localDraft],
    );

    const [launch, patchLaunch] = useDraftState(() => {
        const p0 =
            (initialLaunchProjectId
                ? projects.find((pr) => pr.id === initialLaunchProjectId)
                : undefined) ?? projects[0];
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
            worktree: p0?.gitWorktreeDefault ?? gs.defaultWorktree,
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
        if (!touched.current.worktree)
            upd.worktree = proj?.gitWorktreeDefault ?? gs.defaultWorktree;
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
        const dId =
            proj.defaultDriverInstanceId ??
            (Fmt.pickBestDefaultDriverId(drivers) || (drivers[0]?.config.id ?? ""));
        const drv = drivers.find((d) => d.config.id === dId);
        touched.current = { profile: false, mode: false, worktree: false };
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
            worktree: proj.gitWorktreeDefault ?? gs.defaultWorktree,
        });
    });

    const prevInitProjRef = useRef<string | undefined>(initialLaunchProjectId);
    useEffect(() => {
        if (!initialLaunchProjectId) {
            prevInitProjRef.current = undefined;
            return;
        }
        if (initialLaunchProjectId === prevInitProjRef.current) return;
        const target = projects.find((pr) => pr.id === initialLaunchProjectId);
        if (target) {
            prevInitProjRef.current = initialLaunchProjectId;
            selectLaunchProj(target);
        }
    }, [initialLaunchProjectId, projects, selectLaunchProj]);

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
        prependScrollRef.current = null;
        pendingJumpRef.current = null;
        setIsAtBottom(true);
        setFindQuery("");
        setFindIndex(0);
        setEditTarget(undefined);
        setSelToolbar(undefined);
        setExpandedOldTurns(new Set());
        setActiveTurnKey(undefined);
        setHandoffPickerOpen(false);
        setHandoffFilter("");
        setMobileMenuOpen(false);
    }, [activeId]);
    useEffect(() => {
        if (!mobileMenuOpen) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                setMobileMenuOpen(false);
            }
        };
        const onDown = (e: MouseEvent) => {
            if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target as Node)) {
                setMobileMenuOpen(false);
            }
        };
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("mousedown", onDown);
        return () => {
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("mousedown", onDown);
        };
    }, [mobileMenuOpen]);
    useEffect(() => {
        if (!handoffPickerOpen) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                setHandoffPickerOpen(false);
            }
        };
        const onDown = (e: PointerEvent) => {
            if (handoffPickerRef.current && !e.composedPath().includes(handoffPickerRef.current)) {
                setHandoffPickerOpen(false);
            }
        };
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("pointerdown", onDown, true);
        return () => {
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("pointerdown", onDown, true);
        };
    }, [handoffPickerOpen]);
    useEffect(
        () => () => {
            if (scrollRafRef.current !== undefined) {
                cancelAnimationFrame(scrollRafRef.current);
                scrollRafRef.current = undefined;
            }
        },
        [],
    );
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
    const { failedTurnById, lastSectionIdxByTurnId, unanchoredFailedTurns } = useMemo(() => {
        const failed = new Map<string, C.TurnRecord>();
        for (const tr of turns) {
            if (
                tr.state === "failed" &&
                tr.error?.trim() &&
                !items.some(
                    (e) => e.kind === "system_notice" && e.level === "error" && e.turnId === tr.id,
                )
            ) {
                failed.set(tr.id, tr);
            }
        }
        const lastIdx = new Map<string, number>();
        turnSections.forEach((sec, idx) => {
            if (sec.turnId) lastIdx.set(sec.turnId, idx);
        });
        const latestTurnId = turns[turns.length - 1]?.id;
        const unanchored = [...failed.values()].filter(
            (tr) => !lastIdx.has(tr.id) && tr.id === latestTurnId,
        );
        return {
            failedTurnById: failed,
            lastSectionIdxByTurnId: lastIdx,
            unanchoredFailedTurns: unanchored,
        };
    }, [turns, items, turnSections]);
    const collapseCutoff =
        turnSections.length > AUTO_COLLAPSE_THRESHOLD ? turnSections.length - KEEP_RECENT_TURNS : 0;
    const collapsedTurnKeys = useMemo(
        () =>
            collapseCutoff > 0
                ? turnSections
                      .slice(0, collapseCutoff)
                      .filter((sec) => !expandedOldTurns.has(sec.key))
                      .map((sec) => sec.key)
                : [],
        [turnSections, collapseCutoff, expandedOldTurns],
    );
    const collapsedTurnKeySet = useMemo(() => new Set(collapsedTurnKeys), [collapsedTurnKeys]);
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
    const lastAssistantItemId = useMemo(() => {
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
            const b = blocks[i]!;
            if (b.kind === "item" && b.item.kind === "assistant_message") return b.item.id;
        }
        return undefined;
    }, [blocks]);
    const lastWorkGroupId = useMemo(() => {
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
            const b = blocks[i]!;
            if (b.kind === "work_group") return b.id;
        }
        return undefined;
    }, [blocks]);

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
        if (!activeMatchId) return;
        const hit = turnSections.find(
            (sec) => collapsedTurnKeySet.has(sec.key) && sec.itemIds.includes(activeMatchId),
        );
        if (hit) {
            setExpandedOldTurns((prev) => {
                if (prev.has(hit.key)) return prev;
                const next = new Set(prev);
                next.add(hit.key);
                return next;
            });
            return;
        }
        transcriptRef.current
            ?.querySelector<HTMLElement>(`[data-item-id="${activeMatchId}"]`)
            ?.scrollIntoView?.({ block: "center" });
    }, [activeMatchId, turnSections, collapsedTurnKeySet, expandedOldTurns]);

    const scrollToTurnAnchor = useStableCallback((turnKey: string, anchorItemId: string) => {
        const container = transcriptRef.current;
        if (!container) return;
        const target =
            container.querySelector<HTMLElement>(`[data-item-id="${anchorItemId}"]`) ??
            container.querySelector<HTMLElement>(`[data-turn-key="${turnKey}"]`);
        target?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });

    useEffect(() => {
        const pending = pendingJumpRef.current;
        if (!pending) return;
        if (collapsedTurnKeySet.has(pending.turnKey)) return;
        pendingJumpRef.current = null;
        scrollToTurnAnchor(pending.turnKey, pending.anchorItemId);
    }, [expandedOldTurns, collapsedTurnKeySet, scrollToTurnAnchor]);

    const handleSelectMinimapTurn = useStableCallback((turnKey: string, anchorItemId: string) => {
        stickyRef.current = false;
        setActiveTurnKey(turnKey);
        if (collapsedTurnKeySet.has(turnKey)) {
            pendingJumpRef.current = { turnKey, anchorItemId };
            setExpandedOldTurns((prev) => {
                if (prev.has(turnKey)) return prev;
                const next = new Set(prev);
                next.add(turnKey);
                return next;
            });
            return;
        }
        scrollToTurnAnchor(turnKey, anchorItemId);
    });

    const syncActiveTurnFromScroll = useStableCallback(() => {
        const container = transcriptRef.current;
        const inner = innerRef.current;
        if (!container || !inner || turnSections.length < 2) return;
        const probeY = container.getBoundingClientRect().top + 80;
        const nodes = inner.querySelectorAll<HTMLElement>("[data-turn-key]");
        let found: string | undefined;
        for (const el of nodes) {
            const top = el.getBoundingClientRect().top;
            if (top <= probeY) found = el.dataset.turnKey;
            else if (!found) {
                found = el.dataset.turnKey;
                break;
            }
        }
        if (found) setActiveTurnKey((prev) => (prev === found ? prev : found));
    });

    const last = items[items.length - 1];
    const lastLen = last
        ? "text" in last
            ? last.text.length
            : last.kind === "tool_call"
              ? (last.output?.length ?? 0)
              : 0
        : 0;

    const firstSeq = items[0]?.seq;
    useLayoutEffect(() => {
        const el = transcriptRef.current;
        if (!el) return;
        const prep = prependScrollRef.current;
        if (prep && prep.threadId === activeId && el.scrollHeight > prep.scrollHeight) {
            el.scrollTop = prep.scrollTop + (el.scrollHeight - prep.scrollHeight);
            prependScrollRef.current = null;
            return;
        }
        if (stickyRef.current) el.scrollTop = el.scrollHeight;
    }, [items.length, firstSeq, lastLen, activeId]);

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

    const onSlashAction = useStableCallback(
        (action: NonNullable<TriggerSuggestion["action"]>, arg?: string) => {
            const id = activeThread?.id;
            const handlers: Partial<Record<NonNullable<TriggerSuggestion["action"]>, () => void>> =
                {
                    diff: onOpenDiffSheet,
                    memory: () => onOpenSettings("memory"),
                    usage: () => onOpenSettings("providers"),
                    settings: () => onOpenSettings("general"),
                    ...(id && {
                        compact: () => onCompactThread(id),
                        handoff: () => {
                            if (arg?.trim().toLowerCase() === "cancel") {
                                onHandoffThread?.(id, { cancel: true });
                                setHandoffPickerOpen(false);
                            } else {
                                setHandoffFilter("");
                                setHandoffPickerOpen(true);
                            }
                        },
                        clear: () => onClearThread(id),
                        fork: () => onForkThread(id),
                        settle: () => onSettleThread?.(id, activeThread.lifecycle === "settled"),
                        title: () => onRegenerateTitle?.(id),
                        snooze: () =>
                            onSnoozeThread?.(
                                id,
                                new Date(
                                    Date.now() +
                                        Math.max(1, Number.parseInt(arg ?? "60", 10) || 60) *
                                            60_000,
                                ).toISOString(),
                            ),
                        side: () =>
                            onForkThread(id, {
                                sideChat: true,
                                ...(arg ? { initialPrompt: arg } : {}),
                            }),
                        btw: () =>
                            onForkThread(id, {
                                sideChat: true,
                                ...(arg ? { initialPrompt: arg } : {}),
                            }),
                        rollback: () => {
                            const cp = [...turns].reverse().find((t) => t.checkpointRef);
                            if (cp) onRollbackTurn(id, cp.id);
                        },
                    }),
                };
            handlers[action]?.();
        },
    );

    const jumpPath = useStableCallback((path: string) => {
        const m = threadByPath.get(path);
        if (m) onSelectThread(m.id);
    });
    const stableOpenDiffSheet = useStableCallback(() => onOpenDiffSheet());
    const stableOpenFile = useStableCallback((path: string, line?: number) =>
        onOpenFile(path, line),
    );
    const stableRunCommand = useStableCallback((command: string) => onRunCommand(command));
    const handleRollbackTurn = useStableCallback((turnId: string) => {
        if (activeThread) onRollbackTurn(activeThread.id, turnId);
    });
    const handleForkFromTurn = useStableCallback((turnId: string) => {
        if (activeThread) onForkThread(activeThread.id, { fromTurnId: turnId });
    });
    const handleEditFromTurn = useStableCallback(
        (turnId: string, text: string, restoreFiles: boolean) => {
            setEditTarget({ turnId, restoreFiles });
            pushLocalDraft(text);
        },
    );
    const handleSendPrompt = useStableCallback((prompt: string) => {
        if (activeThread) onSendMessage(activeThread.id, prompt, "followUp", effExecMode);
    });
    const handleLoadOlderItems = useStableCallback(() => {
        if (!activeThread || !onLoadOlderItems || !threadDetail?.hasMoreItems || loadingOlder)
            return;
        const beforeSeq = threadDetail.oldestItemSeq ?? items[0]?.seq ?? 0;
        if (!beforeSeq) return;
        if (transcriptRef.current) {
            stickyRef.current = false;
            prependScrollRef.current = {
                threadId: activeThread.id,
                scrollHeight: transcriptRef.current.scrollHeight,
                scrollTop: transcriptRef.current.scrollTop,
            };
        }
        setLoadingOlder(true);
        void Promise.resolve(onLoadOlderItems(activeThread.id, beforeSeq)).finally(() =>
            setLoadingOlder(false),
        );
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
                        ? t("Reconnecting...")
                        : connectionState === "connecting"
                          ? t("Connecting...")
                          : connectionState === "auth_failed"
                            ? t("Auth required")
                            : t("Disconnected · Reconnect")}
                </span>
            </button>
        );

    const sidebarBtns = (
        <>
            <IconBtn
                label={t("Open sidebar")}
                className="mobile-only topbar-sidebar-btn"
                onClick={onToggleMobileSidebar}
            >
                <Ic.MenuIcon size={16} className="topbar-menu-icon" />
                <Ic.ChevronLeftIcon size={17} className="topbar-back-icon" />
            </IconBtn>
            {sidebarCollapsed && (
                <IconBtn
                    label={t("Expand sidebar")}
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
                        <span className="topbar-thread-title">{t("New Session")}</span>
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
                            label={t("Command palette")}
                            title={t("Command palette (⌘K)")}
                            onClick={onOpenCommandPalette}
                        >
                            <Ic.CommandIcon size={15} />
                        </IconBtn>
                        <IconBtn
                            label={t("Toggle workspace sheet")}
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
                                ? t("What would you like to build in {name}?", {
                                      name: selProj.name,
                                  })
                                : t("What would you like to build?")}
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
                            leftActionLabel={t("New project")}
                            skills={skills}
                            externalDraft={mergedExternalDraft}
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
                                            title={
                                                launch.worktree
                                                    ? t(
                                                          "Create isolated Git worktree for this session",
                                                      )
                                                    : t("Run directly in local project copy")
                                            }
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
                                                {launch.worktree
                                                    ? t("Git worktree")
                                                    : t("Local copy")}
                                            </span>
                                        </button>
                                    </div>
                                ) : undefined
                            }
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
                                onClick={() => void onOpenScratchSession()}
                            >
                                {t("Or start without a project")}
                            </Btn>
                            {onOpenParallelModal &&
                                selProj &&
                                drivers.filter((d) => d.config.enabled).length >= 2 && (
                                    <Btn
                                        variant="ghost"
                                        testId="launchpad-parallel-cta"
                                        icon={<Ic.UsersIcon size={12} />}
                                        onClick={() => onOpenParallelModal(selProj.id)}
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

    const threadApprovals = pendingApprovals.filter(
        (a) => a.threadId === activeThread.id || a.threadPath.startsWith(`/${activeThread.sid}/`),
    );
    const threadQuestions = pendingQuestions.filter(
        (q) => q.threadId === activeThread.id && q.status === "pending",
    );
    const projName = activeProject?.name ?? t("Workspace");
    const planSteps = threadDetail?.planSteps?.length
        ? threadDetail.planSteps
        : activeThread.planSteps;
    const childSideChats = allThreads.filter(
        (t) => t.parentThreadId === activeThread.id && t.isSideChat,
    );
    const parentThread =
        activeThread.isSideChat && activeThread.parentThreadId
            ? allThreads.find((t) => t.id === activeThread.parentThreadId)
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
        if (side) onForkThread(activeThread.id, { sideChat: true, prefillDraft: quoted });
        else pushLocalDraft(quoted, "append");
        window.getSelection?.()?.removeAllRanges();
        setSelToolbar(undefined);
    };
    const effectiveActiveTurnKey =
        activeTurnKey && turnSections.some((sec) => sec.key === activeTurnKey)
            ? activeTurnKey
            : turnSections[turnSections.length - 1]?.key;
    const pendingHandoff =
        activeThread.pendingHandoff ??
        (threadDetail as { pendingHandoff?: C.ThreadPendingHandoff } | undefined)?.pendingHandoff;
    const pendingFromDriver = pendingHandoff
        ? drivers.find((d) => d.config.id === pendingHandoff.fromDriverInstanceId)
        : undefined;
    const pendingFromHint = pendingFromDriver
        ? `${pendingFromDriver.config.name} ${pendingFromDriver.config.command ?? ""}`
        : pendingHandoff?.fromDriverInstanceId;
    const pendingToHint = activeDriver
        ? `${activeDriver.config.name} ${activeDriver.config.command ?? ""}`
        : activeThread.driverInstanceId;
    const inboxPendingCount = pendingApprovals.length + pendingQuestions.length;
    const hasInboxAttention =
        inboxPendingCount > 0 ||
        allThreads.some(
            (th) => th.lifecycle !== "archived" && (th.runState === "failed" || th.unread === true),
        );
    const sheetActivityCount = diffFiles.length + threadApprovals.length + threadQuestions.length;
    const [mobileStatusLabel, mobileStatusDot]: [string, string | undefined] =
        connectionState === "connecting"
            ? [t("Connecting..."), "status-dot status-dot--waiting"]
            : connectionState === "reconnecting"
              ? [t("Reconnecting..."), "status-dot status-dot--waiting"]
              : connectionState === "auth_failed"
                ? [t("Auth required"), "status-dot status-dot--failed"]
                : connectionState !== "connected"
                  ? [t("Offline"), "status-dot status-dot--failed"]
                  : isRunning
                    ? [t("Running..."), "status-dot status-dot--running"]
                    : threadApprovals.length > 0
                      ? [
                            t("{count} pending", { count: threadApprovals.length }),
                            "status-dot status-dot--waiting",
                        ]
                      : [activeThread.target.instance, undefined];
    const mobileSubInner = (
        <>
            <span className="topbar-mobile-sub-proj">{projName}</span>
            {mobileStatusLabel && (
                <>
                    <span className="meta-dot" aria-hidden="true">
                        ·
                    </span>
                    {mobileStatusDot && <span className={mobileStatusDot} aria-hidden="true" />}
                    <span className="topbar-mobile-sub-status">{mobileStatusLabel}</span>
                </>
            )}
        </>
    );

    return (
        <main className="chat-workspace">
            <header className="chat-topbar">
                <div className="chat-topbar-left">
                    {sidebarBtns}
                    {activeProject ? (
                        <button
                            type="button"
                            className="topbar-project-btn"
                            title={t("Open Project Settings for {name}", { name: projName })}
                            onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                        >
                            <Monogram name={projName} />
                            <span className="topbar-project-name">{projName}</span>
                        </button>
                    ) : (
                        <span className="topbar-project-monogram-solo">
                            <Monogram name={projName} />
                        </span>
                    )}
                    <div className="topbar-title-group" title={activeThread.path}>
                        <span className="topbar-sep" aria-hidden="true">
                            /
                        </span>
                        <div className="topbar-title-stack">
                            <span className="topbar-thread-title" dir="auto">
                                {activeThread.title}
                            </span>
                            {activeProject ? (
                                <button
                                    type="button"
                                    className="topbar-mobile-sub"
                                    data-testid="topbar-mobile-sub"
                                    title={t("Open Project Settings for {name}", {
                                        name: projName,
                                    })}
                                    onClick={() =>
                                        onOpenProjectSettings(activeProject.id, "general")
                                    }
                                >
                                    {mobileSubInner}
                                </button>
                            ) : (
                                <span className="topbar-mobile-sub" data-testid="topbar-mobile-sub">
                                    {mobileSubInner}
                                </span>
                            )}
                        </div>
                    </div>
                    <button
                        type="button"
                        className="topbar-copy-path-btn"
                        aria-label={t("Copy path {path}", { path: activeThread.path })}
                        title={
                            copiedPath
                                ? t("Copied {path}", { path: activeThread.path })
                                : t("Copy {path}", { path: activeThread.path })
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
                            className="topbar-stop-btn"
                            aria-label={t("Stop run")}
                            icon={<Ic.StopIcon size={11} />}
                            onClick={() => onAbortThread(activeThread.id)}
                        >
                            {t("Stop")}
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
                        label={t("Command palette")}
                        title={t("Command palette (⌘K)")}
                        className="topbar-desktop-action"
                        onClick={onOpenCommandPalette}
                    >
                        <Ic.CommandIcon size={15} />
                    </IconBtn>
                    <div
                        className="topbar-surface-trio"
                        role="toolbar"
                        aria-label={t("Workspace surfaces")}
                    >
                        <IconBtn
                            label={t("Toggle thread details")}
                            title={t("Thread details")}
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
                            label={t("Toggle terminal drawer")}
                            title={t("Terminal drawer")}
                            variant={terminalOpen ? "secondary" : "ghost"}
                            aria-pressed={terminalOpen}
                            onClick={onToggleTerminal}
                        >
                            <Ic.PanelBottomIcon size={15} />
                        </IconBtn>
                        <IconBtn
                            label={t("Toggle workspace sheet")}
                            title={t("Workspace sheet (Diff, Files, Tools)")}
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
                    <div className="topbar-mobile-actions">
                        <button
                            type="button"
                            className={`topbar-mobile-sheet-pill${sheetOpen ? " topbar-mobile-sheet-pill--active" : ""}`}
                            data-testid="mobile-sheet-pill"
                            aria-label={t("Workspace activity")}
                            aria-pressed={sheetOpen}
                            onClick={onToggleSheet}
                        >
                            <Ic.LayersIcon size={15} />
                            {sheetActivityCount > 0 && (
                                <span className="topbar-mobile-sheet-count tabular-nums">
                                    {sheetActivityCount > 99 ? "99+" : sheetActivityCount}
                                </span>
                            )}
                        </button>
                        <div ref={mobileMenuRef} className="topbar-mobile-more-wrap">
                            <button
                                type="button"
                                className={`topbar-mobile-more-btn${mobileMenuOpen ? " topbar-mobile-more-btn--open" : ""}`}
                                data-testid="mobile-header-more-btn"
                                aria-label={t("More options")}
                                aria-expanded={mobileMenuOpen}
                                aria-haspopup="menu"
                                onClick={() => setMobileMenuOpen((prev) => !prev)}
                            >
                                <Ic.MoreVerticalIcon size={16} />
                                {hasInboxAttention && (
                                    <span
                                        className={`topbar-mobile-attention-dot${inboxPendingCount > 0 ? " topbar-mobile-attention-dot--pending" : ""}`}
                                        aria-hidden="true"
                                    />
                                )}
                            </button>
                            {mobileMenuOpen && (
                                <div
                                    className="topbar-mobile-menu"
                                    role="menu"
                                    aria-label={t("More options")}
                                    data-testid="mobile-header-menu"
                                >
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="topbar-mobile-menu-item"
                                        onClick={() => {
                                            setMobileMenuOpen(false);
                                            onInboxChange(!inboxOpen);
                                        }}
                                    >
                                        <Ic.ShieldAlertIcon size={14} />
                                        <span className="topbar-mobile-menu-label">
                                            {t("Inbox")}
                                        </span>
                                        {inboxPendingCount > 0 && (
                                            <span className="topbar-mobile-menu-badge tabular-nums">
                                                {inboxPendingCount}
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className={`topbar-mobile-menu-item${detailsOpen ? " topbar-mobile-menu-item--active" : ""}`}
                                        onClick={() => {
                                            setMobileMenuOpen(false);
                                            if (!detailsOpen) setInboxOpen(false);
                                            onToggleDetails();
                                        }}
                                    >
                                        <Ic.ListDetailsIcon size={14} />
                                        <span className="topbar-mobile-menu-label">
                                            {t("Thread details")}
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className={`topbar-mobile-menu-item${terminalOpen ? " topbar-mobile-menu-item--active" : ""}`}
                                        onClick={() => {
                                            setMobileMenuOpen(false);
                                            onToggleTerminal();
                                        }}
                                    >
                                        <Ic.PanelBottomIcon size={14} />
                                        <span className="topbar-mobile-menu-label">
                                            {t("Terminal drawer")}
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="topbar-mobile-menu-item"
                                        onClick={() => {
                                            setMobileMenuOpen(false);
                                            onOpenCommandPalette();
                                        }}
                                    >
                                        <Ic.CommandIcon size={14} />
                                        <span className="topbar-mobile-menu-label">
                                            {t("Command palette")}
                                        </span>
                                    </button>
                                    <div className="topbar-mobile-menu-divider" />
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="topbar-mobile-menu-item"
                                        onClick={() => {
                                            onCopyPath(activeThread.path);
                                            markCopiedPath(activeThread.path);
                                            setMobileMenuOpen(false);
                                        }}
                                    >
                                        {copiedPath ? (
                                            <Ic.CheckIcon size={14} />
                                        ) : (
                                            <Ic.CopyIcon size={14} />
                                        )}
                                        <span className="topbar-mobile-menu-label">
                                            {copiedPath ? t("Copied") : t("Copy Path")}
                                        </span>
                                    </button>
                                    {activeProject && (
                                        <button
                                            type="button"
                                            role="menuitem"
                                            className="topbar-mobile-menu-item"
                                            onClick={() => {
                                                setMobileMenuOpen(false);
                                                onOpenProjectSettings(activeProject.id, "general");
                                            }}
                                        >
                                            <Ic.SettingsIcon size={14} />
                                            <span className="topbar-mobile-menu-label">
                                                {t("Project Settings")}
                                            </span>
                                        </button>
                                    )}
                                    {isRunning && (
                                        <>
                                            <div className="topbar-mobile-menu-divider" />
                                            <button
                                                type="button"
                                                role="menuitem"
                                                className="topbar-mobile-menu-item topbar-mobile-menu-item--danger"
                                                onClick={() => {
                                                    setMobileMenuOpen(false);
                                                    onAbortThread(activeThread.id);
                                                }}
                                            >
                                                <Ic.StopIcon size={13} />
                                                <span className="topbar-mobile-menu-label">
                                                    {t("Stop run")}
                                                </span>
                                            </button>
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </header>

            <div
                ref={stageRef}
                className={`chat-stage${detailsOpen ? " chat-stage--details-open" : ""}`}
            >
                {connPill}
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
                                    onClick={() => onSelectThread(parentThread.id)}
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
                                            onSendMessage(
                                                parentThread.id,
                                                `From side chat (${activeThread.title}):\n\n${lastSideAnswer.text}`,
                                                "followUp",
                                                parentThread.executionMode,
                                            );
                                            onSelectThread(parentThread.id);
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
                                        onClick={() => onSelectThread(sc.id)}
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
                        {onToggleAutoResume && (
                            <label className="usage-limit-toggle">
                                <input
                                    type="checkbox"
                                    checked={Boolean(activeThread.usageLimitAutoResume)}
                                    onChange={(e) =>
                                        onToggleAutoResume(activeThread.id, e.target.checked)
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
                    onClose={onCloseFind}
                />
                {detailsOpen && (
                    <Suspense fallback={null}>
                        <LazyThreadDetailsCard
                            open={detailsOpen}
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
                            onOpenDiffSheet={onOpenDiffSheet}
                            onOpenFilesSheet={onOpenFilesSheet}
                            onOpenBrowserSheet={onOpenBrowserSheet}
                            onToggleTerminal={onToggleTerminal}
                            onOpenSubagentsSheet={onOpenSubagentsSheet}
                            onClose={onCloseDetails}
                            onCompactContext={() => onCompactThread(activeThread.id)}
                            onRefreshDriverUsage={onRefreshDriverUsage}
                            autoCompactThresholdPct={gs.autoCompactThresholdPct}
                            toolSurfaceStats={toolSurfaceStats ?? threadDetail?.toolSurfaceStats}
                            preparedCompactionReady={threadDetail?.preparedCompactionReady}
                            executionMode={effExecMode}
                            enableProgrammaticToolCalling={
                                gs.enableProgrammaticToolCalling === true
                            }
                            onChangeExecutionMode={(m) => onChangeExecutionMode(activeThread.id, m)}
                            onSelectThread={onSelectThread}
                            onLoadThreadPorts={onLoadThreadPorts}
                            onLoadThreadActivity={onLoadThreadActivity}
                        />
                    </Suspense>
                )}

                <TurnMinimap
                    entries={minimapEntries}
                    activeTurnKey={effectiveActiveTurnKey}
                    hasOlderItems={Boolean(threadDetail?.hasMoreItems && onLoadOlderItems)}
                    loadingOlder={loadingOlder}
                    onLoadOlder={handleLoadOlderItems}
                    onSelectTurn={handleSelectMinimapTurn}
                />

                <section
                    ref={transcriptRef}
                    tabIndex={-1}
                    className="chat-transcript"
                    aria-label={t("Conversation transcript")}
                    onScroll={() => {
                        const el = transcriptRef.current;
                        if (!el) return;
                        const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                        stickyRef.current = near;
                        setIsAtBottom(near);
                        if (scrollRafRef.current === undefined) {
                            scrollRafRef.current = requestAnimationFrame(() => {
                                scrollRafRef.current = undefined;
                                syncActiveTurnFromScroll();
                            });
                        }
                    }}
                >
                    <div ref={innerRef} className="chat-transcript-inner">
                        {threadDetail?.hasMoreItems && onLoadOlderItems && (
                            <div className="load-older-bar">
                                <Btn
                                    size="xs"
                                    variant="secondary"
                                    testId="load-older-items-btn"
                                    disabled={loadingOlder}
                                    onClick={handleLoadOlderItems}
                                >
                                    {loadingOlder ? t("Loading...") : t("Load earlier messages")}
                                </Btn>
                            </div>
                        )}
                        {collapsedTurnKeys.length >= 2 && (
                            <div className="collapsed-turns-bar">
                                <button
                                    type="button"
                                    className="collapsed-turns-expand-all"
                                    data-testid="expand-all-old-turns-btn"
                                    onClick={() =>
                                        setExpandedOldTurns((prev) => {
                                            const next = new Set(prev);
                                            for (const k of collapsedTurnKeys) next.add(k);
                                            return next;
                                        })
                                    }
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
                            turnSections.map((sec, secIdx) => {
                                if (collapsedTurnKeySet.has(sec.key)) {
                                    return (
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
                                                onClick={() =>
                                                    setExpandedOldTurns((prev) => {
                                                        const next = new Set(prev);
                                                        next.add(sec.key);
                                                        return next;
                                                    })
                                                }
                                            >
                                                <Ic.ChevronRightIcon
                                                    size={12}
                                                    className="collapsed-turn-chevron"
                                                />
                                                <span className="collapsed-turn-prompt" dir="auto">
                                                    {sec.userPrompt || t("Earlier messages")}
                                                </span>
                                                {sec.assistantPreview && (
                                                    <span
                                                        className="collapsed-turn-preview"
                                                        dir="auto"
                                                    >
                                                        {sec.assistantPreview}
                                                    </span>
                                                )}
                                                <span className="collapsed-turn-cta">
                                                    {t("Expand turn")}
                                                </span>
                                            </button>
                                        </div>
                                    );
                                }
                                return (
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
                                                        onEditAndResend
                                                            ? handleEditFromTurn
                                                            : undefined
                                                    }
                                                    onSendPrompt={handleSendPrompt}
                                                    onOpenFile={stableOpenFile}
                                                    onRunCommand={stableRunCommand}
                                                />
                                            ),
                                        )}
                                        {sec.turnId &&
                                            lastSectionIdxByTurnId.get(sec.turnId) === secIdx &&
                                            failedTurnById.get(sec.turnId) && (
                                                <div
                                                    key={`turn-error-${sec.turnId}`}
                                                    className="step-notice step-notice--error"
                                                    role="alert"
                                                >
                                                    <span>
                                                        {t("Turn failed: {error}", {
                                                            error:
                                                                failedTurnById.get(sec.turnId)!
                                                                    .error ?? "",
                                                        })}
                                                    </span>
                                                </div>
                                            )}
                                    </div>
                                );
                            })
                        )}
                        {unanchoredFailedTurns.map((turn) => (
                            <div
                                key={`turn-error-${turn.id}`}
                                className="step-notice step-notice--error"
                                role="alert"
                            >
                                <span>
                                    {t("Turn failed: {error}", { error: turn.error ?? "" })}
                                </span>
                            </div>
                        ))}
                        {pendingHandoff && !isRunning && (
                            <div
                                className="handoff-inline-wrap"
                                data-testid="handoff-pending-row"
                                role="status"
                            >
                                <div className="handoff-inline-bar">
                                    <button
                                        type="button"
                                        className="handoff-inline-row handoff-inline-row--clickable"
                                        title={t("Choose handoff target model or provider")}
                                        onClick={() => {
                                            setHandoffFilter("");
                                            setHandoffPickerOpen((p) => !p);
                                        }}
                                    >
                                        <Ic.ArrowLeftRightIcon
                                            size={14}
                                            className="handoff-inline-icon"
                                        />
                                        <span className="handoff-inline-label">
                                            {t(
                                                PENDING_HANDOFF_LABELS[pendingHandoff.reason] ??
                                                    "Context handoff pending",
                                            )}
                                        </span>
                                        <span className="handoff-inline-route">
                                            <span className="handoff-inline-endpoint">
                                                <Ic.ProviderGlyph
                                                    driver={pendingHandoff.fromDriverKind}
                                                    hint={pendingFromHint}
                                                    accountTag={
                                                        pendingFromDriver?.config.accountTag
                                                    }
                                                    size={14}
                                                />
                                                <span>
                                                    {Fmt.formatShortModelLabel(
                                                        pendingFromDriver,
                                                        pendingHandoff.fromModel,
                                                        pendingHandoff.fromDriverKind,
                                                    )}
                                                </span>
                                            </span>
                                            <span
                                                className="handoff-inline-arrow"
                                                aria-hidden="true"
                                            >
                                                →
                                            </span>
                                            <span className="handoff-inline-endpoint">
                                                <Ic.ProviderGlyph
                                                    driver={activeThread.driverKind}
                                                    hint={pendingToHint}
                                                    accountTag={activeDriver?.config.accountTag}
                                                    size={14}
                                                />
                                                <span>
                                                    {Fmt.formatShortModelLabel(
                                                        activeDriver,
                                                        activeThread.model,
                                                        activeThread.driverKind,
                                                    )}
                                                </span>
                                            </span>
                                        </span>
                                    </button>
                                    {pendingHandoff.reason === "manual" && onHandoffThread && (
                                        <button
                                            type="button"
                                            className="handoff-cancel-btn"
                                            data-testid="handoff-cancel-btn"
                                            aria-label={t("Cancel handoff")}
                                            title={t("Cancel handoff")}
                                            onClick={() =>
                                                onHandoffThread(activeThread.id, { cancel: true })
                                            }
                                        >
                                            <Ic.XIcon size={12} />
                                        </button>
                                    )}
                                </div>
                            </div>
                        )}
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
                        <span>{t("Scroll to bottom")}</span>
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
                            onUploadAttachment={onUploadAttachment}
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
                        <div
                            ref={handoffPickerRef}
                            className="handoff-picker"
                            role="dialog"
                            aria-label={t("Context handoff target")}
                            data-testid="handoff-target-picker"
                        >
                            <div className="handoff-picker-header">
                                <span className="handoff-picker-title">
                                    <Ic.ArrowLeftRightIcon size={13} />
                                    <span>{t("Context handoff target")}</span>
                                </span>
                                <button
                                    type="button"
                                    className="handoff-cancel-btn"
                                    aria-label={t("Close")}
                                    onClick={() => setHandoffPickerOpen(false)}
                                >
                                    <Ic.XIcon size={12} />
                                </button>
                            </div>
                            {(() => {
                                const q = handoffFilter.trim().toLowerCase();
                                const enabledDrivers = drivers.filter((d) => d.config.enabled);
                                const entries = enabledDrivers.flatMap((d) => {
                                    const models = d.models?.length
                                        ? d.models
                                        : d.config.model
                                          ? [{ id: d.config.model }]
                                          : [{ id: "" }];
                                    return models.map((m) => ({
                                        driver: d,
                                        modelId: m.id || undefined,
                                        label: m.id
                                            ? Fmt.resolveFriendlyModelLabel(
                                                  d,
                                                  m.id,
                                                  d.config.driver,
                                              )
                                            : d.config.name,
                                    }));
                                });
                                const filtered = q
                                    ? entries.filter(
                                          (e) =>
                                              e.label.toLowerCase().includes(q) ||
                                              (e.modelId ?? "").toLowerCase().includes(q) ||
                                              e.driver.config.name.toLowerCase().includes(q) ||
                                              e.driver.config.driver.toLowerCase().includes(q),
                                      )
                                    : entries;
                                const pickTarget = (
                                    targetDriverInstanceId: string,
                                    targetModel?: string,
                                ) => {
                                    if (onHandoffThread) {
                                        onHandoffThread(activeThread.id, {
                                            targetDriverInstanceId,
                                            targetModel,
                                        });
                                    } else {
                                        onSelectModel(
                                            activeThread.id,
                                            targetDriverInstanceId,
                                            targetModel,
                                        );
                                    }
                                    setHandoffPickerOpen(false);
                                };
                                return (
                                    <>
                                        <button
                                            type="button"
                                            className="handoff-picker-item handoff-picker-item--fresh"
                                            data-testid="handoff-pick-same"
                                            onClick={() =>
                                                pickTarget(
                                                    activeThread.driverInstanceId,
                                                    activeThread.model,
                                                )
                                            }
                                        >
                                            <span className="handoff-picker-item-left">
                                                <Ic.ProviderGlyph
                                                    driver={activeThread.driverKind}
                                                    hint={pendingToHint}
                                                    accountTag={activeDriver?.config.accountTag}
                                                    size={14}
                                                />
                                                <span>{t("Fresh session (same model)")}</span>
                                            </span>
                                            <span className="handoff-picker-item-meta">
                                                {Fmt.formatShortModelLabel(
                                                    activeDriver,
                                                    activeThread.model,
                                                    activeThread.driverKind,
                                                )}
                                            </span>
                                        </button>
                                        {entries.length >= 5 && (
                                            <div className="handoff-picker-search">
                                                <input
                                                    type="text"
                                                    className="handoff-picker-input"
                                                    placeholder={t("Filter models or providers...")}
                                                    aria-label={t("Filter models or providers...")}
                                                    value={handoffFilter}
                                                    onChange={(e) =>
                                                        setHandoffFilter(e.target.value)
                                                    }
                                                />
                                            </div>
                                        )}
                                        <div className="handoff-picker-list">
                                            {filtered.map((e) => {
                                                const isCurrent =
                                                    e.driver.config.id ===
                                                        activeThread.driverInstanceId &&
                                                    (e.modelId ?? "") ===
                                                        (activeThread.model ?? "");
                                                return (
                                                    <button
                                                        key={`${e.driver.config.id}:${e.modelId ?? "default"}`}
                                                        type="button"
                                                        className={`handoff-picker-item${isCurrent ? " handoff-picker-item--current" : ""}`}
                                                        onClick={() =>
                                                            pickTarget(
                                                                e.driver.config.id,
                                                                e.modelId,
                                                            )
                                                        }
                                                    >
                                                        <span className="handoff-picker-item-left">
                                                            <Ic.ProviderGlyph
                                                                driver={e.driver.config.driver}
                                                                hint={`${e.driver.config.name} ${e.driver.config.command ?? ""}`}
                                                                accountTag={
                                                                    e.driver.config.accountTag
                                                                }
                                                                size={14}
                                                            />
                                                            <span>{e.label}</span>
                                                        </span>
                                                        <span className="handoff-picker-item-meta">
                                                            {e.driver.config.name}
                                                        </span>
                                                    </button>
                                                );
                                            })}
                                            {filtered.length === 0 && (
                                                <div className="handoff-picker-empty">
                                                    {t("No matching models.")}
                                                </div>
                                            )}
                                        </div>
                                        {pendingHandoff?.reason === "manual" && onHandoffThread && (
                                            <div className="handoff-picker-footer">
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    onClick={() => {
                                                        onHandoffThread(activeThread.id, {
                                                            cancel: true,
                                                        });
                                                        setHandoffPickerOpen(false);
                                                    }}
                                                >
                                                    {t("Cancel handoff")}
                                                </Btn>
                                            </div>
                                        )}
                                    </>
                                );
                            })()}
                        </div>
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
                        availableCommands={threadDetail?.availableCommands ?? []}
                        skills={skills}
                        queuedTurns={queuedTurns}
                        suggestedPrompt={activeThread.suggestedPrompt}
                        externalDraft={mergedExternalDraft}
                        externalFiles={externalFiles}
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
                        onCancelQueuedTurn={(tid) => onCancelQueuedTurn(activeThread.id, tid)}
                        onSteerQueuedTurn={(tid, msg) =>
                            onSteerQueuedTurn(activeThread.id, tid, msg)
                        }
                        onSearchWorkspaceFiles={(q) => onSearchWorkspaceFiles(activeThread.id, q)}
                        onUploadAttachment={onUploadAttachment}
                        onSend={(msg, mode, atts) => {
                            stickyRef.current = true;
                            setIsAtBottom(true);
                            if (editTarget && onEditAndResend) {
                                const { turnId, restoreFiles } = editTarget;
                                setEditTarget(undefined);
                                onEditAndResend({
                                    threadId: activeThread.id,
                                    turnId,
                                    message: msg,
                                    restoreFiles,
                                    ...(atts?.length ? { attachments: atts } : {}),
                                });
                                return;
                            }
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
