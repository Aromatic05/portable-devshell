import type { HarnessClient } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    AttachmentRecord,
    BotConfigRecord,
    BotPersona,
    DiffFileRecord,
    DirectoryBrowseResponse,
    DriverInstanceConfig,
    ExecutionMode,
    GlobalSettingsPatch,
    InteractMode,
    JsonValue,
    MemoryScope,
    NotificationMode,
    ProjectScriptRecord,
    ReasoningEffort,
    RunState,
    ThreadRecord,
    VcsMutationResult,
    VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type {
    CreateBotSessionInput,
    UpsertChannelBindingInput,
    UpsertTriggerInput,
} from "./components/bots/BotsView.js";
import { ChatView } from "./components/chat/ChatView.js";
import type { ResolveApprovalPayload } from "./components/chat/ComposerBanner.js";
import type { AnswerQuestionPayload } from "./components/chat/QuestionBanner.js";
import { ThreadAutomationContext } from "./components/inspector/ThreadDetailsCard.js";
import type { WorkspacePanelKind, WorkspaceTab } from "./components/inspector/WorkspaceSheet.js";
import type { CommandPaletteInitialView } from "./components/modals/CommandPalette.js";
import { NewProjectModal, pickPreferredInstanceName } from "./components/modals/NewProjectModal.js";
import type {
    ProjectSettingsSubTab,
    ProjectUpdatePayload,
    ScheduleUpsertPayload,
} from "./components/modals/ProjectSettingsEditor.js";
import type { SettingsTabId } from "./components/modals/SettingsModal.js";
import { SpawnChildModal } from "./components/modals/SpawnChildModal.js";
import { Sidebar } from "./components/sidebar/Sidebar.js";
import { Button } from "./components/ui/Button.js";
import { XIcon } from "./components/ui/Icons.js";
import { RenderErrorBoundary } from "./components/ui/RenderErrorBoundary.js";
import { useHarnessClient } from "./hooks/useHarnessClient.js";
import { useStableCallback } from "./hooks/useStableCallback.js";
import { loadPinnedThreadIds, savePinnedThreadIds } from "./lib/drafts.js";
import { getStoredToken, resolveHarnessEndpoints, setStoredToken } from "./lib/endpoint.js";
import { extractDiffFilesFromItems, pickBestDefaultDriver } from "./lib/format.js";
import { applyTheme, getStoredTheme, type ThemeMode } from "./lib/theme.js";

const LazyBotsView = lazy(() =>
    import("./components/bots/BotsView.js").then((m) => ({ default: m.BotsView })),
);
const LazyWorkspaceSheet = lazy(() =>
    import("./components/inspector/WorkspaceSheet.js").then((m) => ({ default: m.WorkspaceSheet })),
);
const LazyCommandPalette = lazy(() =>
    import("./components/modals/CommandPalette.js").then((m) => ({ default: m.CommandPalette })),
);
const LazyNewThreadModal = lazy(() =>
    import("./components/modals/NewThreadModal.js").then((m) => ({ default: m.NewThreadModal })),
);
const LazyProjectSettingsModal = lazy(() =>
    import("./components/modals/ProjectSettingsModal.js").then((m) => ({
        default: m.ProjectSettingsModal,
    })),
);
const LazySettingsModal = lazy(() =>
    import("./components/modals/SettingsModal.js").then((m) => ({ default: m.SettingsModal })),
);
const LazyShortcutsModal = lazy(() =>
    import("./components/modals/ShortcutsModal.js").then((m) => ({ default: m.ShortcutsModal })),
);

export interface AppProps {
    client?: HarnessClient;
}

function extractCreatedThreadId(result: JsonValue): string | undefined {
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
        return undefined;
    }
    if (typeof result.threadId === "string" && result.threadId.length > 0) {
        return result.threadId;
    }
    if (typeof result.id === "string" && result.id.length > 0) {
        return result.id;
    }
    const nested = result.thread;
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
        if (typeof nested.id === "string" && nested.id.length > 0) {
            return nested.id;
        }
    }
    return undefined;
}

function extractCreatedProjectId(result: JsonValue): string | undefined {
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
        return undefined;
    }
    if (typeof result.projectId === "string" && result.projectId.length > 0) {
        return result.projectId;
    }
    if (typeof result.id === "string" && result.id.length > 0) {
        return result.id;
    }
    const nested = result.project;
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
        if (typeof nested.id === "string" && nested.id.length > 0) {
            return nested.id;
        }
    }
    return undefined;
}

function isValidVcsStatusResponse(value: unknown): value is VcsStatusResponse {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    return typeof record.isGitRepo === "boolean" && Array.isArray(record.branches);
}

function parseThreadIdFromHash(hash: string): string | undefined {
    const cleaned = hash.startsWith("#") ? hash.slice(1) : hash;
    if (!cleaned.startsWith("thread=")) {
        return undefined;
    }
    const raw = cleaned.slice("thread=".length);
    if (raw.length === 0) {
        return undefined;
    }
    try {
        const decoded = decodeURIComponent(raw);
        return decoded.length > 0 ? decoded : undefined;
    } catch {
        return raw;
    }
}

function copyTextToClipboard(text: string): void {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
        void navigator.clipboard.writeText(text).catch(() => undefined);
    }
}

function playNotificationChime(): void {
    try {
        if (typeof window === "undefined") {
            return;
        }
        const AudioCtx =
            window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx === undefined) {
            return;
        }
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(660, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.08);
        gain.gain.setValueAtTime(0.06, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.24);
        window.setTimeout(() => {
            void ctx.close().catch(() => undefined);
        }, 350);
    } catch {
        // Ignore audio playback errors in headless/restricted environments
    }
}

function triggerThreadNotification(
    thread: ThreadRecord,
    kind: "approval" | "completed",
    mode: NotificationMode,
): void {
    if (mode === "off") {
        return;
    }
    if (mode === "notifications" || mode === "notifications-and-sound") {
        try {
            if (typeof Notification !== "undefined" && Notification.permission === "granted") {
                const title =
                    kind === "approval"
                        ? `Approval needed: ${thread.title}`
                        : `Completed: ${thread.title}`;
                const body =
                    kind === "approval"
                        ? "A tool action is waiting for your confirmation."
                        : "Agent turn finished.";
                new Notification(title, { body });
            }
        } catch {
            // Ignore Web Notification errors
        }
    }
    if (mode === "sound" || mode === "notifications-and-sound") {
        playNotificationChime();
    }
}

let tabSeq = 1;
function createWorkspaceTab(kind: WorkspacePanelKind): WorkspaceTab {
    tabSeq += 1;
    return { id: `tab-${tabSeq}`, kind };
}

function HarnessWorkspace({ client: injectedClient }: AppProps) {
    const {
        client,
        state,
        createThread,
        updateThread,
        upsertTrigger,
        deleteTrigger,
        setTriggerEnabled,
        fireTrigger,
        upsertChannelBinding,
        deleteChannelBinding,
    } = useHarnessClient(injectedClient);

    const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme());
    const [activeView, setActiveView] = useState<"chat" | "bots">("chat");
    const [selectedBotSessionId, setSelectedBotSessionId] = useState<string | undefined>(undefined);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [showLaunchpad, setShowLaunchpad] = useState(false);

    // 3 Independent Spatial Surfaces: ≡ Details / ▭ Terminal / ◫ Workspace Sheet
    const [detailsOpen, setDetailsOpen] = useState<boolean>(() =>
        typeof window !== "undefined" ? window.innerWidth > 1180 : true,
    );
    const [terminalOpen, setTerminalOpen] = useState(false);
    const [pendingScriptCommand, setPendingScriptCommand] = useState<string | undefined>(undefined);

    const [sheetOpen, setSheetOpen] = useState(false);
    const [sheetWide, setSheetWide] = useState(false);
    const [sheetTabs, setSheetTabs] = useState<WorkspaceTab[]>(() => [
        createWorkspaceTab("launcher"),
    ]);
    const [activeSheetTabId, setActiveSheetTabId] = useState<string>(() => sheetTabs[0].id);
    const [requestedFilePath, setRequestedFilePath] = useState<string | undefined>(undefined);
    const [pendingHashThreadId, setPendingHashThreadId] = useState<string | undefined>(() =>
        typeof window !== "undefined" ? parseThreadIdFromHash(window.location.hash) : undefined,
    );

    const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedThreadIds());
    const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsTab, setSettingsTab] = useState<SettingsTabId>("general");
    const [projectSettingsTarget, setProjectSettingsTarget] = useState<
        { projectId: string; subTab: ProjectSettingsSubTab } | undefined
    >(undefined);
    const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
    const [commandPaletteInitialView, setCommandPaletteInitialView] =
        useState<CommandPaletteInitialView>("root");
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [findOpen, setFindOpen] = useState(false);

    const shellRef = useRef<HTMLDivElement | null>(null);
    const mobileSidebarOpenRef = useRef(mobileSidebarOpen);
    mobileSidebarOpenRef.current = mobileSidebarOpen;

    const [vcsStatus, setVcsStatus] = useState<VcsStatusResponse | undefined>(undefined);
    const [vcsLoading, setVcsLoading] = useState(false);
    const vcsReqIdRef = useRef(0);

    const [compareBaseRef, setCompareBaseRef] = useState<string | undefined>(undefined);
    const [diffIgnoreWhitespace, setDiffIgnoreWhitespace] = useState<boolean>(
        () => state.globalSettings.diffIgnoreWhitespace,
    );
    const [diffQueryActive, setDiffQueryActive] = useState(false);
    const [comparedDiffFiles, setComparedDiffFiles] = useState<DiffFileRecord[] | undefined>(
        undefined,
    );
    const diffCompareReqIdRef = useRef(0);

    const [newProjectOpen, setNewProjectOpen] = useState(false);
    const [newThreadOpen, setNewThreadOpen] = useState(false);
    const [newThreadProjectId, setNewThreadProjectId] = useState<string | undefined>(undefined);
    const [spawnParentThread, setSpawnParentThread] = useState<ThreadRecord | undefined>(undefined);

    const [errorToast, setErrorToast] = useState<string | undefined>(undefined);

    const projects = useMemo(() => Object.values(state.projects), [state.projects]);
    const threads = useMemo(() => Object.values(state.threads), [state.threads]);
    const memories = useMemo(() => Object.values(state.memories), [state.memories]);
    const schedules = useMemo(() => Object.values(state.schedules), [state.schedules]);
    const pendingApprovals = useMemo(
        () => Object.values(state.pendingApprovals).filter((item) => item.status === "pending"),
        [state.pendingApprovals],
    );
    const pendingQuestions = useMemo(
        () => state.pendingQuestions.filter((item) => item.status === "pending"),
        [state.pendingQuestions],
    );
    const botThreads = useMemo(() => {
        const triggerThreadIds = new Set(state.triggers.map((t) => t.threadId));
        const bindingThreadIds = new Set(state.channelBindings.map((b) => b.threadId));
        return threads.filter(
            (thread) =>
                thread.isBot === true ||
                thread.origin === "bot" ||
                triggerThreadIds.has(thread.id) ||
                bindingThreadIds.has(thread.id),
        );
    }, [threads, state.triggers, state.channelBindings]);
    const runningBotsCount = useMemo(
        () => state.bots.filter((bot) => bot.status === "running").length,
        [state.bots],
    );

    // Lightweight safe notification coordinator for approval & completion transitions
    const prevThreadRunStatesRef = useRef<Map<string, RunState> | null>(null);
    useEffect(() => {
        const nextMap = new Map<string, RunState>();
        for (const thread of threads) {
            nextMap.set(thread.id, thread.runState);
        }
        const prevMap = prevThreadRunStatesRef.current;
        if (prevMap === null) {
            if (threads.length > 0) {
                prevThreadRunStatesRef.current = nextMap;
            }
            return;
        }
        prevThreadRunStatesRef.current = nextMap;

        const mode = state.globalSettings.notificationMode;
        if (mode === "off") {
            return;
        }
        for (const thread of threads) {
            const prevState = prevMap.get(thread.id);
            if (prevState === undefined || prevState === thread.runState) {
                continue;
            }
            if (thread.runState === "waiting_approval") {
                triggerThreadNotification(thread, "approval", mode);
            } else if (
                thread.runState === "completed" &&
                !state.globalSettings.notificationsOnlyWhenNeeded
            ) {
                triggerThreadNotification(thread, "completed", mode);
            }
        }
    }, [
        threads,
        state.globalSettings.notificationMode,
        state.globalSettings.notificationsOnlyWhenNeeded,
    ]);

    const activeThread =
        !showLaunchpad && state.activeThreadId !== undefined
            ? state.threads[state.activeThreadId]
            : undefined;
    const activeProject =
        activeThread !== undefined ? state.projects[activeThread.projectId] : undefined;
    const activeDetail =
        activeThread !== undefined ? state.threadDetails[activeThread.id] : undefined;

    const projectSettingsProject =
        projectSettingsTarget !== undefined
            ? state.projects[projectSettingsTarget.projectId]
            : undefined;

    const activeThreadId = activeThread?.id;

    const fetchVcsStatus = useStableCallback((threadId: string | undefined): void => {
        const reqId = ++vcsReqIdRef.current;
        if (threadId === undefined) {
            setVcsStatus(undefined);
            setVcsLoading(false);
            return;
        }
        setVcsLoading(true);
        void client
            .getVcsStatus(threadId)
            .then((res) => {
                if (reqId !== vcsReqIdRef.current) {
                    return;
                }
                if (isValidVcsStatusResponse(res)) {
                    setVcsStatus(res);
                } else {
                    setVcsStatus(undefined);
                }
            })
            .catch(() => {
                if (reqId === vcsReqIdRef.current) {
                    setVcsStatus(undefined);
                }
            })
            .finally(() => {
                if (reqId === vcsReqIdRef.current) {
                    setVcsLoading(false);
                }
            });
    });

    // Fetch VCS status whenever active thread changes
    useEffect(() => {
        setVcsStatus(undefined);
        if (activeThreadId === undefined || state.connectionState !== "connected") {
            setVcsLoading(false);
            return;
        }
        fetchVcsStatus(activeThreadId);
    }, [activeThreadId, state.connectionState, fetchVcsStatus]);

    // Reset Diff branch compare selection when switching threads
    useEffect(() => {
        setCompareBaseRef(undefined);
        setComparedDiffFiles(undefined);
        setDiffQueryActive(false);
    }, [activeThreadId]);

    // Sync local diffIgnoreWhitespace state when global setting changes
    const prevGlobalDiffWhitespaceRef = useRef(state.globalSettings.diffIgnoreWhitespace);
    useEffect(() => {
        if (prevGlobalDiffWhitespaceRef.current !== state.globalSettings.diffIgnoreWhitespace) {
            prevGlobalDiffWhitespaceRef.current = state.globalSettings.diffIgnoreWhitespace;
            setDiffIgnoreWhitespace(state.globalSettings.diffIgnoreWhitespace);
            setDiffQueryActive(true);
        }
    }, [state.globalSettings.diffIgnoreWhitespace]);

    // Auto-collapse floating ThreadDetailsCard whenever WorkspaceSheet opens
    useEffect(() => {
        if (sheetOpen) {
            setDetailsOpen(false);
        }
    }, [sheetOpen]);

    const fetchComparedDiff = useStableCallback(
        (
            threadId: string | undefined,
            baseRef: string | undefined,
            ignoreWhitespace: boolean,
            forceQuery = false,
        ): void => {
            const reqId = ++diffCompareReqIdRef.current;
            const hasBaseRef = baseRef !== undefined && baseRef.length > 0;
            if (threadId === undefined || (!hasBaseRef && !forceQuery)) {
                setComparedDiffFiles(undefined);
                return;
            }
            void client
                .getThreadDiff(threadId, {
                    ...(hasBaseRef ? { baseRef } : {}),
                    ignoreWhitespace,
                })
                .then((res) => {
                    if (reqId === diffCompareReqIdRef.current) {
                        setComparedDiffFiles(res.files);
                    }
                })
                .catch(() => {
                    if (reqId === diffCompareReqIdRef.current) {
                        setComparedDiffFiles(undefined);
                    }
                });
        },
    );

    useEffect(() => {
        fetchComparedDiff(activeThreadId, compareBaseRef, diffIgnoreWhitespace, diffQueryActive);
    }, [activeThreadId, compareBaseRef, diffIgnoreWhitespace, diffQueryActive, fetchComparedDiff]);

    // Real PTY WebSocket URL for live browser runtime; omitted under injected mock clients in tests
    const terminalConnection = useMemo(() => {
        if (injectedClient !== undefined) {
            return { wsUrl: undefined, token: undefined };
        }
        try {
            const endpoints = resolveHarnessEndpoints();
            return {
                wsUrl: endpoints.terminalUrl,
                token: getStoredToken() ?? endpoints.token,
            };
        } catch {
            return { wsUrl: undefined, token: undefined };
        }
    }, [injectedClient, state.connectionState]);

    // Listen for #thread=<id> hash navigation (copied thread links)
    useEffect(() => {
        if (typeof window === "undefined") {
            return undefined;
        }
        const handleHashChange = (): void => {
            const targetId = parseThreadIdFromHash(window.location.hash);
            if (targetId !== undefined) {
                setPendingHashThreadId(targetId);
            }
        };
        window.addEventListener("hashchange", handleHashChange);
        return () => window.removeEventListener("hashchange", handleHashChange);
    }, []);

    useEffect(() => {
        if (pendingHashThreadId === undefined) {
            return;
        }
        if (state.threads[pendingHashThreadId] !== undefined) {
            setActiveView("chat");
            setShowLaunchpad(false);
            setFindOpen(false);
            client.selectThread(pendingHashThreadId);
            setPendingHashThreadId(undefined);
        }
    }, [pendingHashThreadId, state.threads, client]);

    // Auto-select first available alive thread once shell snapshot arrives unless user opened Launchpad
    useEffect(() => {
        if (
            showLaunchpad ||
            pendingHashThreadId !== undefined ||
            state.activeThreadId !== undefined ||
            threads.length === 0
        ) {
            return;
        }
        const preferred =
            threads.find(
                (thread) => thread.parentThreadId === undefined && thread.lifecycle === "alive",
            ) ??
            threads.find((thread) => thread.parentThreadId === undefined) ??
            threads[0];
        if (preferred !== undefined) {
            client.selectThread(preferred.id);
        }
    }, [client, showLaunchpad, pendingHashThreadId, state.activeThreadId, threads]);

    const handleOpenCommandPalette = useStableCallback(
        (view: CommandPaletteInitialView = "root"): void => {
            setCommandPaletteInitialView(view);
            setCommandPaletteOpen(true);
        },
    );

    const handleCloseCommandPalette = useStableCallback((): void => {
        setCommandPaletteOpen(false);
        setCommandPaletteInitialView("root");
    });

    const handleOpenSettings = useStableCallback((tab: SettingsTabId): void => {
        setProjectSettingsTarget(undefined);
        setSettingsTab(tab);
        setSettingsOpen(true);
    });

    const handleOpenProjectSettings = useStableCallback(
        (projectId: string, subTab: ProjectSettingsSubTab = "general"): void => {
            setSettingsOpen(false);
            setProjectSettingsTarget({ projectId, subTab });
        },
    );

    const reportCommandError = useStableCallback((err: unknown): void => {
        const message = err instanceof Error ? err.message : String(err);
        setErrorToast(message);
    });

    const handleOpenScratchSession = useStableCallback(async (instance?: string): Promise<void> => {
        try {
            const targetInstance =
                instance ??
                (state.instances.length > 0
                    ? pickPreferredInstanceName(state.instances)
                    : undefined);
            const scratchResult = await client.openScratchProject(targetInstance);
            const scratchProjectId =
                extractCreatedProjectId(scratchResult) ??
                projects.find((p) => p.isScratch === true)?.id;
            if (scratchProjectId !== undefined) {
                const defaultDriverId = pickBestDefaultDriver(state.drivers)?.config.id;
                const created = await client.createThread({
                    projectId: scratchProjectId,
                    title: "Scratch Session",
                    ...(defaultDriverId !== undefined ? { driverInstanceId: defaultDriverId } : {}),
                    approvalProfile: state.globalSettings.defaultApprovalProfile,
                    executionMode: state.globalSettings.defaultExecutionMode,
                    worktree: false,
                    origin: "user",
                });
                const createdId = extractCreatedThreadId(created);
                if (createdId !== undefined) {
                    setActiveView("chat");
                    setShowLaunchpad(false);
                    client.selectThread(createdId);
                }
            }
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    // Mobile swipe gesture for sidebar drawer (<= 768px)
    useEffect(() => {
        const el = shellRef.current;
        if (el === null || typeof window === "undefined") {
            return undefined;
        }
        let touchStart: { x: number; y: number } | null = null;

        const handleTouchStart = (event: TouchEvent): void => {
            if (window.innerWidth > 768 || event.touches.length !== 1) {
                touchStart = null;
                return;
            }
            const target = event.target;
            if (
                target instanceof Element &&
                target.closest("pre, code, .diff-lines, .terminal-body, input, textarea") !== null
            ) {
                touchStart = null;
                return;
            }
            const touch = event.touches[0];
            if (touch !== undefined) {
                touchStart = { x: touch.clientX, y: touch.clientY };
            }
        };

        const handleTouchEnd = (event: TouchEvent): void => {
            if (touchStart === null || event.changedTouches.length === 0) {
                touchStart = null;
                return;
            }
            const start = touchStart;
            touchStart = null;
            if (window.innerWidth > 768) {
                return;
            }
            const touch = event.changedTouches[0];
            if (touch === undefined) {
                return;
            }
            const dx = touch.clientX - start.x;
            const dy = touch.clientY - start.y;
            if (Math.abs(dy) >= 48) {
                return;
            }
            if (!mobileSidebarOpenRef.current && start.x <= 28 && dx > 56) {
                setMobileSidebarOpen(true);
            } else if (mobileSidebarOpenRef.current && dx < -56) {
                setMobileSidebarOpen(false);
            }
        };

        const handleTouchCancel = (): void => {
            touchStart = null;
        };

        el.addEventListener("touchstart", handleTouchStart, { passive: true });
        el.addEventListener("touchend", handleTouchEnd, { passive: true });
        el.addEventListener("touchcancel", handleTouchCancel, { passive: true });
        return () => {
            el.removeEventListener("touchstart", handleTouchStart);
            el.removeEventListener("touchend", handleTouchEnd);
            el.removeEventListener("touchcancel", handleTouchCancel);
        };
    }, []);

    // Global keyboard shortcuts: Cmd/Ctrl+K, Cmd/Ctrl+,, Cmd/Ctrl+/, Ctrl+Alt+N, Cmd/Ctrl+F
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            const mod = event.metaKey || event.ctrlKey;
            if (!mod) {
                return;
            }
            const key = event.key.toLowerCase();
            if (event.altKey && (key === "n" || event.code === "KeyN")) {
                event.preventDefault();
                void handleOpenScratchSession();
                return;
            }
            if (key === "k") {
                event.preventDefault();
                if (commandPaletteOpen) {
                    handleCloseCommandPalette();
                } else {
                    handleOpenCommandPalette("root");
                }
                return;
            }
            if (key === ",") {
                event.preventDefault();
                handleOpenSettings("general");
                return;
            }
            if (!event.altKey && (key === "/" || event.code === "Slash")) {
                event.preventDefault();
                setShortcutsOpen((prev) => !prev);
                return;
            }
            if (
                key === "f" &&
                activeThread !== undefined &&
                !settingsOpen &&
                !commandPaletteOpen &&
                !shortcutsOpen &&
                projectSettingsTarget === undefined
            ) {
                event.preventDefault();
                setFindOpen(true);
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [
        activeThread,
        settingsOpen,
        commandPaletteOpen,
        shortcutsOpen,
        projectSettingsTarget,
        handleOpenCommandPalette,
        handleCloseCommandPalette,
        handleOpenSettings,
        handleOpenScratchSession,
    ]);

    const handleChangeTheme = useStableCallback((next: ThemeMode): void => {
        setTheme(next);
        applyTheme(next);
    });

    const handleToggleTheme = useStableCallback((): void => {
        handleChangeTheme(theme === "dark" ? "light" : "dark");
    });

    const handleSelectThread = useStableCallback((threadId: string): void => {
        setActiveView("chat");
        setShowLaunchpad(false);
        setFindOpen(false);
        client.selectThread(threadId);
    });

    const handleOpenLaunchpad = useStableCallback((): void => {
        setActiveView("chat");
        setShowLaunchpad(true);
        setFindOpen(false);
    });

    const handleOpenBots = useStableCallback((): void => {
        setActiveView("bots");
        setSheetOpen(false);
        setMobileSidebarOpen(false);
    });

    const handleToggleTerminal = useStableCallback((): void => {
        setTerminalOpen((prev) => {
            if (
                prev &&
                state.globalSettings.confirmTerminalClose === true &&
                typeof window !== "undefined" &&
                typeof window.confirm === "function" &&
                !window.confirm("Close terminal drawer?")
            ) {
                return prev;
            }
            return !prev;
        });
    });

    const handleOpenSheetToKind = useStableCallback(
        (kind: Exclude<WorkspacePanelKind, "launcher">): void => {
            setDetailsOpen(false);
            setSheetOpen(true);
            setSheetTabs((prev) => {
                const existing = prev.find((tab) => tab.kind === kind);
                if (existing !== undefined) {
                    setActiveSheetTabId(existing.id);
                    return prev;
                }
                const launcher = prev.find((tab) => tab.kind === "launcher");
                if (launcher !== undefined) {
                    setActiveSheetTabId(launcher.id);
                    return prev.map((tab) => (tab.id === launcher.id ? { ...tab, kind } : tab));
                }
                const created = createWorkspaceTab(kind);
                setActiveSheetTabId(created.id);
                return [...prev, created];
            });
        },
    );

    const handleToggleSheet = useStableCallback((): void => {
        setSheetOpen((prev) => {
            const next = !prev;
            if (next) {
                setDetailsOpen(false);
                if (sheetTabs.length === 0) {
                    const tab = createWorkspaceTab("launcher");
                    setSheetTabs([tab]);
                    setActiveSheetTabId(tab.id);
                }
            }
            return next;
        });
    });

    const handleAddLauncherTab = useStableCallback((): void => {
        const tab = createWorkspaceTab("launcher");
        setSheetTabs((prev) => [...prev, tab]);
        setActiveSheetTabId(tab.id);
    });

    const handleOpenPanelInActiveTab = useStableCallback(
        (kind: Exclude<WorkspacePanelKind, "launcher">): void => {
            setSheetTabs((prev) =>
                prev.map((tab) => (tab.id === activeSheetTabId ? { ...tab, kind } : tab)),
            );
        },
    );

    const handleCloseSheetTab = useStableCallback((tabId: string): void => {
        setSheetTabs((prev) => {
            const next = prev.filter((t) => t.id !== tabId);
            if (next.length === 0) {
                const fresh = createWorkspaceTab("launcher");
                setActiveSheetTabId(fresh.id);
                setSheetOpen(false);
                return [fresh];
            }
            if (activeSheetTabId === tabId) {
                setActiveSheetTabId(next[next.length - 1].id);
            }
            return next;
        });
    });

    const handleTogglePinThread = useStableCallback((thread: ThreadRecord): void => {
        const nextPinned = !(thread.pinned === true || pinnedSet.has(thread.id));
        setPinnedIds((prev) => {
            const next = nextPinned
                ? prev.includes(thread.id)
                    ? prev
                    : [...prev, thread.id]
                : prev.filter((id) => id !== thread.id);
            savePinnedThreadIds(next);
            return next;
        });
        void client
            .updateThread({ threadId: thread.id, pinned: nextPinned })
            .catch(reportCommandError);
    });

    const handleRenameThread = useStableCallback((threadId: string, title: string): void => {
        void client.updateThread({ threadId, title }).catch(reportCommandError);
    });

    const handleArchiveThread = useStableCallback(
        (threadId: string, archived: boolean = true): void => {
            void client.updateThread({ threadId, archived }).catch(reportCommandError);
        },
    );

    const handleToggleUnread = useStableCallback((threadId: string, unread: boolean): void => {
        void client.updateThread({ threadId, unread }).catch(reportCommandError);
    });

    const handleMoveThreadProject = useStableCallback(
        (threadId: string, projectId: string): void => {
            void client.moveThreadProject(threadId, projectId).catch(reportCommandError);
        },
    );

    const handleDeleteThread = useStableCallback((threadId: string): void => {
        void client.deleteThread(threadId).catch(reportCommandError);
    });

    const handleCopyPath = useStableCallback((path: string): void => {
        copyTextToClipboard(path);
    });

    const handleCopyThreadLink = useStableCallback((thread: ThreadRecord): void => {
        if (typeof window !== "undefined") {
            const url = new URL(window.location.href);
            url.hash = `thread=${encodeURIComponent(thread.id)}`;
            copyTextToClipboard(url.toString());
            return;
        }
        copyTextToClipboard(thread.path);
    });

    const handleRunScript = useStableCallback((script: ProjectScriptRecord): void => {
        setTerminalOpen(true);
        setPendingScriptCommand(script.command);
    });

    const handleRunCommand = useStableCallback((command: string): void => {
        const trimmed = command.trim();
        if (trimmed.length === 0) {
            return;
        }
        setTerminalOpen(true);
        setPendingScriptCommand(trimmed);
    });

    const handleOpenFile = useStableCallback((path: string, _line?: number): void => {
        setRequestedFilePath(path);
        handleOpenSheetToKind("files");
    });

    const handleSendMessage = useStableCallback(
        (
            threadId: string,
            message: string,
            mode: InteractMode,
            executionMode: ExecutionMode,
            attachments?: readonly AttachmentRecord[],
        ): void => {
            void client
                .sendMessage({
                    threadId,
                    message,
                    mode,
                    executionMode,
                    ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
                })
                .catch(reportCommandError);
        },
    );

    const handleLaunchpadSend = useStableCallback(
        (input: {
            projectId?: string;
            driverInstanceId?: string;
            model?: string;
            reasoningEffort?: ReasoningEffort;
            approvalProfile?: ApprovalProfile;
            executionMode: ExecutionMode;
            message: string;
            attachments?: readonly AttachmentRecord[];
        }): void => {
            const firstLine = input.message.split("\n")[0]?.trim() ?? "";
            const title = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;

            const resolveTargetProjectId = async (): Promise<{
                projectId?: string;
                worktree: boolean;
            }> => {
                if (input.projectId !== undefined && input.projectId.length > 0) {
                    const project = state.projects[input.projectId];
                    return {
                        projectId: input.projectId,
                        worktree:
                            project?.gitWorktreeDefault ?? state.globalSettings.defaultWorktree,
                    };
                }
                const targetInstance =
                    state.instances.length > 0
                        ? pickPreferredInstanceName(state.instances)
                        : undefined;
                const scratchRes = await client.openScratchProject(targetInstance);
                const scratchId =
                    extractCreatedProjectId(scratchRes) ??
                    projects.find((p) => p.isScratch === true)?.id;
                return { projectId: scratchId, worktree: false };
            };

            void resolveTargetProjectId()
                .then(async ({ projectId, worktree }) => {
                    if (projectId === undefined) {
                        return;
                    }
                    const resolvedDriverId =
                        input.driverInstanceId ?? pickBestDefaultDriver(state.drivers)?.config.id;
                    const result = await client.createThread({
                        projectId,
                        title: title.length > 0 ? title : undefined,
                        driverInstanceId: resolvedDriverId,
                        model: input.model,
                        reasoningEffort: input.reasoningEffort,
                        approvalProfile:
                            input.approvalProfile ?? state.globalSettings.defaultApprovalProfile,
                        executionMode: input.executionMode,
                        worktree,
                        origin: "user",
                    });
                    const createdId = extractCreatedThreadId(result);
                    if (createdId !== undefined) {
                        setActiveView("chat");
                        setShowLaunchpad(false);
                        client.selectThread(createdId);
                        await client.sendMessage({
                            threadId: createdId,
                            message: input.message,
                            mode: "followUp",
                            executionMode: input.executionMode,
                            ...(input.attachments !== undefined && input.attachments.length > 0
                                ? { attachments: input.attachments }
                                : {}),
                        });
                    }
                })
                .catch(reportCommandError);
        },
    );

    const handleAbortThread = useStableCallback((threadId: string): void => {
        void client.abortThread(threadId).catch(reportCommandError);
    });

    const handleRollbackTurn = useStableCallback((threadId: string, turnId: string): void => {
        void client.rollbackThread(threadId, turnId).catch(reportCommandError);
    });

    const handleCompactThread = useStableCallback((threadId: string): void => {
        void client.compactThread(threadId).catch(reportCommandError);
    });

    const handleClearThread = useStableCallback((threadId: string): void => {
        void client.clearThread(threadId).catch(reportCommandError);
    });

    const handleForkThread = useStableCallback((threadId: string): void => {
        void client
            .forkThread(threadId)
            .then((result) => {
                const forkedId = extractCreatedThreadId(result);
                if (forkedId !== undefined) {
                    setActiveView("chat");
                    setShowLaunchpad(false);
                    client.selectThread(forkedId);
                }
            })
            .catch(reportCommandError);
    });

    const handleSwitchBranch = useStableCallback(
        async (branch: string, options?: { create?: boolean }): Promise<void> => {
            if (activeThread === undefined) {
                return;
            }
            await client.switchBranch(activeThread.id, branch, {
                ...(options?.create !== undefined ? { create: options.create } : {}),
            });
            fetchVcsStatus(activeThread.id);
            void client.refreshDiff(activeThread.id).catch(() => undefined);
            if (compareBaseRef !== undefined || diffQueryActive) {
                fetchComparedDiff(
                    activeThread.id,
                    compareBaseRef,
                    diffIgnoreWhitespace,
                    diffQueryActive,
                );
            }
        },
    );

    const handleRefreshVcs = useStableCallback((): void => {
        fetchVcsStatus(activeThread?.id);
    });

    const handleSwitchInstance = useStableCallback((instanceName: string): void => {
        if (activeThread === undefined || activeThread.target.instance === instanceName) {
            return;
        }
        void client
            .createThread({
                projectId: activeThread.projectId,
                driverInstanceId: activeThread.driverInstanceId,
                model: activeThread.model,
                reasoningEffort: activeThread.reasoningEffort,
                approvalProfile: activeThread.approvalProfile,
                executionMode: activeThread.executionMode,
                worktree: activeThread.target.worktree !== undefined,
                target: {
                    instance: instanceName,
                    path: activeThread.target.path,
                },
                origin: "user",
            })
            .then((result) => {
                const createdId = extractCreatedThreadId(result);
                if (createdId !== undefined) {
                    setActiveView("chat");
                    setShowLaunchpad(false);
                    client.selectThread(createdId);
                }
            })
            .catch(reportCommandError);
    });

    const handleToggleWorktree = useStableCallback((useWorktree: boolean): void => {
        if (activeThread === undefined) {
            return;
        }
        const currentlyWorktree = activeThread.target.worktree !== undefined;
        if (currentlyWorktree === useWorktree) {
            return;
        }
        void client
            .createThread({
                projectId: activeThread.projectId,
                driverInstanceId: activeThread.driverInstanceId,
                model: activeThread.model,
                reasoningEffort: activeThread.reasoningEffort,
                approvalProfile: activeThread.approvalProfile,
                executionMode: activeThread.executionMode,
                worktree: useWorktree,
                origin: "user",
            })
            .then((result) => {
                const createdId = extractCreatedThreadId(result);
                if (createdId !== undefined) {
                    setActiveView("chat");
                    setShowLaunchpad(false);
                    client.selectThread(createdId);
                }
            })
            .catch(reportCommandError);
    });

    const handleTerminateThread = useStableCallback((threadId: string): void => {
        void client.terminateThread(threadId, "Terminated from WebUI").catch(reportCommandError);
    });

    const handleSelectModel = useStableCallback(
        (threadId: string, driverInstanceId: string, model?: string): void => {
            void client.switchDriver(threadId, driverInstanceId, model).catch(reportCommandError);
        },
    );

    const handleToggleFavoriteModel = useStableCallback(
        (driverInstanceId: string, model: string): void => {
            void client.toggleFavoriteModel(driverInstanceId, model).catch(reportCommandError);
        },
    );

    const handleChangeReasoningEffort = useStableCallback(
        (threadId: string, reasoningEffort: ReasoningEffort): void => {
            void client.updateThread({ threadId, reasoningEffort }).catch(reportCommandError);
        },
    );

    const handleChangeApprovalProfile = useStableCallback(
        (threadId: string, approvalProfile: ApprovalProfile): void => {
            void client.updateThread({ threadId, approvalProfile }).catch(reportCommandError);
        },
    );

    const handleChangeExecutionMode = useStableCallback(
        (threadId: string, executionMode: ExecutionMode): void => {
            void client.updateThread({ threadId, executionMode }).catch(reportCommandError);
        },
    );

    const handleSteerQueuedTurn = useStableCallback(
        (threadId: string, turnId: string, message: string): void => {
            const thread = state.threads[threadId];
            void client
                .cancelQueuedTurn(threadId, turnId)
                .then(() =>
                    client.sendMessage({
                        threadId,
                        message,
                        mode: "steer",
                        executionMode:
                            thread?.executionMode ?? state.globalSettings.defaultExecutionMode,
                    }),
                )
                .catch(reportCommandError);
        },
    );

    const handleEditQueuedTurn = useStableCallback(
        (threadId: string, turnId: string, message: string): void => {
            void client.editQueuedTurn(threadId, turnId, message).catch(reportCommandError);
        },
    );

    const handleCancelQueuedTurn = useStableCallback((threadId: string, turnId: string): void => {
        void client.cancelQueuedTurn(threadId, turnId).catch(reportCommandError);
    });

    const handleResolveApproval = useStableCallback(
        async (payload: ResolveApprovalPayload): Promise<void> => {
            try {
                await client.resolveApproval(payload.approvalId, payload.decision, undefined, {
                    rulePattern: payload.rulePattern,
                    ruleLabel: payload.ruleLabel,
                });
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleAnswerQuestion = useStableCallback(
        async (payload: AnswerQuestionPayload): Promise<void> => {
            try {
                await client.answerQuestion(payload.questionId, {
                    selectedOptionIds: payload.selectedOptionIds,
                    answer: payload.answer,
                    cancelled: payload.cancelled,
                });
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleResync = useStableCallback((): void => {
        if (state.connectionState === "connected") {
            client.resync();
        } else {
            client.connect();
        }
    });

    const handleProbeConnection = useStableCallback((): void => {
        void client.probeConnection();
    });

    const handleApplyToken = useStableCallback((token: string): void => {
        setStoredToken(token);
        client.disconnect();
        client.connect();
    });

    const handleClearToken = useStableCallback((): void => {
        setStoredToken(undefined);
        client.disconnect();
        client.connect();
    });

    const handleAddDiffComment = useStableCallback(
        (
            threadId: string,
            filePath: string,
            line: number,
            body: string,
            sendToAgent: boolean,
        ): void => {
            void client
                .addDiffComment({
                    threadId,
                    filePath,
                    line,
                    body,
                    sendToAgent,
                })
                .catch(reportCommandError);
        },
    );

    const handleResolveDiffComment = useStableCallback(
        (threadId: string, commentId: string, resolved: boolean): void => {
            void client.resolveDiffComment(threadId, commentId, resolved).catch(reportCommandError);
        },
    );

    const handleEditDiffComment = useStableCallback(
        (threadId: string, commentId: string, body: string): void => {
            void client.editDiffComment(threadId, commentId, body).catch(reportCommandError);
        },
    );

    const handleDeleteDiffComment = useStableCallback(
        (threadId: string, commentId: string): void => {
            void client.deleteDiffComment(threadId, commentId).catch(reportCommandError);
        },
    );

    const handleRefreshDiff = useStableCallback((threadId: string): void => {
        void client.refreshDiff(threadId).catch(reportCommandError);
        if ((compareBaseRef !== undefined || diffQueryActive) && threadId === activeThread?.id) {
            fetchComparedDiff(threadId, compareBaseRef, diffIgnoreWhitespace, diffQueryActive);
        }
    });

    const handleToggleDiffIgnoreWhitespace = useStableCallback((ignore: boolean): void => {
        setDiffIgnoreWhitespace(ignore);
        setDiffQueryActive(true);
        if (activeThreadId !== undefined) {
            fetchComparedDiff(activeThreadId, compareBaseRef, ignore, true);
        }
    });

    const handleSendReviewToAgent = useStableCallback(
        (threadId: string, reviewPrompt: string): void => {
            const targetThread = state.threads[threadId];
            void client
                .sendMessage({
                    threadId,
                    message: reviewPrompt,
                    mode: "followUp",
                    executionMode:
                        targetThread?.executionMode ?? state.globalSettings.defaultExecutionMode,
                })
                .catch(reportCommandError);
        },
    );

    const refreshDiffAndVcs = useStableCallback((threadId: string): void => {
        fetchVcsStatus(threadId);
        void client.refreshDiff(threadId).catch(() => undefined);
        if (threadId === activeThreadId && (compareBaseRef !== undefined || diffQueryActive)) {
            fetchComparedDiff(threadId, compareBaseRef, diffIgnoreWhitespace, true);
        }
    });

    const handleStageChanges = useStableCallback(
        async (threadId: string, paths?: readonly string[]): Promise<VcsMutationResult> => {
            const result = await client.stageThreadChanges(threadId, paths);
            refreshDiffAndVcs(threadId);
            return result;
        },
    );

    const handleUnstageChanges = useStableCallback(
        async (threadId: string, paths?: readonly string[]): Promise<VcsMutationResult> => {
            const result = await client.unstageThreadChanges(threadId, paths);
            refreshDiffAndVcs(threadId);
            return result;
        },
    );

    const handleDiscardChanges = useStableCallback(
        async (threadId: string, paths: readonly string[]): Promise<VcsMutationResult> => {
            const result = await client.discardThreadChanges(threadId, paths);
            refreshDiffAndVcs(threadId);
            return result;
        },
    );

    const handleCommitChanges = useStableCallback(
        async (
            threadId: string,
            message: string,
            stageAll?: boolean,
        ): Promise<VcsMutationResult> => {
            const result = await client.commitThreadChanges(threadId, message, stageAll);
            refreshDiffAndVcs(threadId);
            return result;
        },
    );

    const handleUpsertDriver = useStableCallback(
        async (config: DriverInstanceConfig): Promise<void> => {
            await client.upsertDriver(config);
        },
    );

    const handleDeleteDriver = useStableCallback(
        async (driverInstanceId: string): Promise<void> => {
            try {
                await client.deleteDriver(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleProbeDrivers = useStableCallback(
        async (driverInstanceId?: string): Promise<void> => {
            try {
                await client.probeDrivers(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleRefreshDriverModels = useStableCallback(
        async (driverInstanceId: string): Promise<void> => {
            try {
                await client.refreshDriverModels(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleRefreshDriverUsage = useStableCallback(
        async (driverInstanceId: string): Promise<void> => {
            try {
                await client.refreshDriverUsage(driverInstanceId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleUpdateProject = useStableCallback(
        async (payload: ProjectUpdatePayload): Promise<void> => {
            await client.updateProject(payload);
        },
    );

    const handleDeleteProject = useStableCallback(async (projectId: string): Promise<void> => {
        try {
            await client.deleteProject(projectId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleUpsertMemory = useStableCallback(
        async (input: {
            scope: MemoryScope;
            projectId?: string;
            threadId?: string;
            key: string;
            title: string;
            content: string;
            tags: string[];
            sourceThreadPath?: string;
        }): Promise<void> => {
            await client.upsertMemory(input);
        },
    );

    const handleDeleteMemory = useStableCallback(async (memoryId: string): Promise<void> => {
        try {
            await client.deleteMemory(memoryId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleUpsertSchedule = useStableCallback(
        async (input: ScheduleUpsertPayload): Promise<void> => {
            await client.upsertSchedule(input);
        },
    );

    const handleDeleteSchedule = useStableCallback(async (scheduleId: string): Promise<void> => {
        try {
            await client.deleteSchedule(scheduleId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleTriggerSchedule = useStableCallback(async (scheduleId: string): Promise<void> => {
        try {
            await client.triggerSchedule(scheduleId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleBrowseDirectory = useStableCallback(
        (input: {
            instance?: string;
            path?: string;
            includeHidden?: boolean;
        }): Promise<DirectoryBrowseResponse> => client.browseDirectory(input),
    );

    const handleBrowseDirectoriesForSettings = useStableCallback(
        (instance: string, path?: string): Promise<DirectoryBrowseResponse> =>
            client.browseDirectory({ instance, path }),
    );

    const handleUpdateGlobalSettings = useStableCallback(
        async (patch: GlobalSettingsPatch): Promise<void> => {
            await client.updateGlobalSettings(patch);
        },
    );

    const handleResetGlobalSettings = useStableCallback(async (): Promise<void> => {
        await client.resetGlobalSettings();
    });

    const handleUpsertBot = useStableCallback(
        async (
            bot: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string },
        ): Promise<void> => {
            await client.upsertBot(bot);
        },
    );

    const handleDeleteBot = useStableCallback(async (botId: string): Promise<void> => {
        await client.deleteBot(botId);
    });

    const handleSetBotEnabled = useStableCallback(
        async (botId: string, enabled: boolean): Promise<void> => {
            await client.setBotEnabled(botId, enabled);
        },
    );

    const handleTestBot = useStableCallback((botId: string): Promise<JsonValue> =>
        client.testBot(botId),
    );

    const handleCreateBotSession = useStableCallback(
        async (input: CreateBotSessionInput): Promise<string | undefined> => {
            const resolvedDriverId =
                input.driverInstanceId ?? pickBestDefaultDriver(state.drivers)?.config.id;
            const result = await createThread({
                projectId: input.projectId,
                title: input.name,
                origin: "bot",
                isBot: true,
                botPersona: {
                    name: input.name,
                    ...(input.description !== undefined ? { description: input.description } : {}),
                    ...(input.systemPrompt !== undefined
                        ? { systemPrompt: input.systemPrompt }
                        : {}),
                    enabled: true,
                },
                ...(resolvedDriverId !== undefined ? { driverInstanceId: resolvedDriverId } : {}),
                ...(input.model !== undefined ? { model: input.model } : {}),
                approvalProfile:
                    input.approvalProfile ?? state.globalSettings.defaultApprovalProfile,
                executionMode: input.executionMode ?? state.globalSettings.defaultExecutionMode,
                worktree: false,
            });
            return extractCreatedThreadId(result);
        },
    );

    const handleUpdateThreadBot = useStableCallback(
        async (
            threadId: string,
            patch: { title?: string; isBot?: boolean; botPersona?: BotPersona | null },
        ): Promise<void> => {
            await updateThread({ threadId, ...patch });
        },
    );

    const handleUpsertTrigger = useStableCallback(
        async (input: UpsertTriggerInput): Promise<void> => {
            await upsertTrigger(input);
        },
    );

    const handleDeleteTrigger = useStableCallback(async (triggerId: string): Promise<void> => {
        try {
            await deleteTrigger(triggerId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleSetTriggerEnabled = useStableCallback(
        async (triggerId: string, enabled: boolean): Promise<void> => {
            try {
                await setTriggerEnabled(triggerId, enabled);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handleFireTrigger = useStableCallback(async (triggerId: string): Promise<void> => {
        try {
            await fireTrigger(triggerId);
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleUpsertChannelBinding = useStableCallback(
        async (input: UpsertChannelBindingInput): Promise<void> => {
            await upsertChannelBinding(input);
        },
    );

    const handleDeleteChannelBinding = useStableCallback(
        async (bindingId: string): Promise<void> => {
            try {
                await deleteChannelBinding(bindingId);
            } catch (err: unknown) {
                reportCommandError(err);
            }
        },
    );

    const handlePromoteToBot = useStableCallback(async (thread: ThreadRecord): Promise<void> => {
        try {
            await updateThread({
                threadId: thread.id,
                isBot: true,
                botPersona: thread.botPersona ?? {
                    name: thread.title,
                    enabled: true,
                },
            });
        } catch (err: unknown) {
            reportCommandError(err);
        }
    });

    const handleManageInBots = useStableCallback((threadId: string): void => {
        setSelectedBotSessionId(threadId);
        setActiveView("bots");
        setSheetOpen(false);
        setMobileSidebarOpen(false);
    });

    const handleInitGitProject = useStableCallback(
        async (input: { name: string; instance?: string; parentDir?: string }): Promise<void> => {
            await client.initGitProject(input);
        },
    );

    const handleCloneGitProject = useStableCallback(
        async (input: {
            url: string;
            instance?: string;
            parentDir?: string;
            name?: string;
        }): Promise<void> => {
            await client.cloneGitProject(input);
        },
    );

    const handleSearchMessages = useStableCallback((query: string): Promise<ThreadRecord[]> =>
        client.searchThreads({ query, limit: 20 }),
    );

    const handleCreateProjectFromPalette = useStableCallback(
        async (input: {
            name: string;
            instance: string;
            path: string;
            gitWorktreeDefault?: boolean;
        }): Promise<void> => {
            await client.createProject({
                name: input.name,
                target: {
                    instance: input.instance,
                    path: input.path,
                },
                gitWorktreeDefault: input.gitWorktreeDefault ?? false,
            });
        },
    );

    const handleCreateProject = useStableCallback(
        async (input: {
            name: string;
            instance: string;
            path: string;
            defaultDriverInstanceId?: string;
            gitWorktreeDefault: boolean;
            instructions?: string;
        }): Promise<void> => {
            await client.createProject({
                name: input.name,
                target: {
                    instance: input.instance,
                    path: input.path,
                },
                defaultDriverInstanceId: input.defaultDriverInstanceId,
                gitWorktreeDefault: input.gitWorktreeDefault,
                instructions: input.instructions,
            });
        },
    );

    const handleCreateThread = useStableCallback(
        async (input: {
            projectId: string;
            title?: string;
            driverInstanceId?: string;
            model?: string;
            approvalProfile?: ApprovalProfile;
            executionMode: ExecutionMode;
            worktree: boolean;
        }): Promise<void> => {
            const resolvedDriverId =
                input.driverInstanceId ?? pickBestDefaultDriver(state.drivers)?.config.id;
            const result = await client.createThread({
                projectId: input.projectId,
                title: input.title,
                driverInstanceId: resolvedDriverId,
                model: input.model,
                approvalProfile: input.approvalProfile,
                executionMode: input.executionMode,
                worktree: input.worktree,
                origin: "user",
            });
            const createdId = extractCreatedThreadId(result);
            if (createdId !== undefined) {
                setActiveView("chat");
                setShowLaunchpad(false);
                client.selectThread(createdId);
            }
        },
    );

    const handleSendSideChat = useStableCallback(
        async (message: string, sideThreadId?: string): Promise<void> => {
            if (sideThreadId !== undefined) {
                const target = state.threads[sideThreadId];
                await client.sendMessage({
                    threadId: sideThreadId,
                    message,
                    mode: "followUp",
                    executionMode:
                        target?.executionMode ??
                        activeThread?.executionMode ??
                        state.globalSettings.defaultExecutionMode,
                });
                return;
            }
            if (activeThread === undefined) {
                throw new Error("Select a session to start a side chat.");
            }
            const result = await client.createThread({
                projectId: activeThread.projectId,
                sid: activeThread.sid,
                parentThreadId: activeThread.id,
                name: "side-chat",
                title: "Side Chat",
                origin: "user",
                driverInstanceId: activeThread.driverInstanceId,
                model: activeThread.model,
                executionMode: activeThread.executionMode,
                worktree: false,
            });
            const createdId = extractCreatedThreadId(result);
            if (createdId !== undefined) {
                await client.sendMessage({
                    threadId: createdId,
                    message,
                    mode: "followUp",
                    executionMode: activeThread.executionMode,
                });
            }
        },
    );

    const handleSpawnChild = useStableCallback(
        async (input: {
            parentThread: ThreadRecord;
            name: string;
            driverInstanceId?: string;
            task: string;
            worktree: boolean;
            executionMode: ExecutionMode;
        }): Promise<void> => {
            const result = await client.createThread({
                projectId: input.parentThread.projectId,
                sid: input.parentThread.sid,
                parentThreadId: input.parentThread.id,
                name: input.name,
                title: input.name,
                origin: "user",
                driverInstanceId: input.driverInstanceId,
                executionMode: input.executionMode,
                worktree: input.worktree,
            });
            const createdId = extractCreatedThreadId(result);
            if (createdId !== undefined) {
                setActiveView("chat");
                setShowLaunchpad(false);
                client.selectThread(createdId);
                if (input.task.length > 0) {
                    await client.sendMessage({
                        threadId: createdId,
                        message: input.task,
                        mode: "followUp",
                        executionMode: input.executionMode,
                    });
                }
            }
        },
    );

    const handleListWorkspaceFiles = useStableCallback(
        async (threadId: string, query?: string): Promise<string[]> => {
            const res = await client.listWorkspaceFiles(threadId, query, 60);
            return res.files;
        },
    );

    const handleReadWorkspaceFile = useStableCallback((threadId: string, path: string) =>
        client.readWorkspaceFile(threadId, path),
    );

    const handleUploadAttachment = useStableCallback(
        (input: { name: string; mimeType: string; dataBase64: string }) =>
            client.uploadAttachment(input),
    );

    const handleRunTerminalCommand = useStableCallback((threadId: string, command: string) =>
        client.runTerminalCommand(threadId, command),
    );

    const effectiveDiffFiles = useMemo(() => {
        if ((compareBaseRef !== undefined || diffQueryActive) && comparedDiffFiles !== undefined) {
            return comparedDiffFiles;
        }
        if (activeDetail === undefined) {
            return [];
        }
        if (activeDetail.diff.length > 0) {
            return activeDetail.diff;
        }
        return extractDiffFilesFromItems(activeDetail.items);
    }, [compareBaseRef, diffQueryActive, comparedDiffFiles, activeDetail]);

    const sideThreads = useMemo(
        () =>
            activeThread !== undefined
                ? threads.filter(
                      (thread) =>
                          thread.parentThreadId === activeThread.id && thread.lifecycle === "alive",
                  )
                : [],
        [activeThread, threads],
    );

    const diffComments = activeDetail?.diffComments ?? [];

    const mergedTriggers = useMemo(() => {
        const byId = new Map(state.triggers.map((t) => [t.id, t]));
        if (activeDetail !== undefined) {
            for (const trig of activeDetail.triggers) {
                byId.set(trig.id, trig);
            }
        }
        return Array.from(byId.values());
    }, [state.triggers, activeDetail]);

    const mergedChannelBindings = useMemo(() => {
        const byId = new Map(state.channelBindings.map((b) => [b.id, b]));
        if (activeDetail !== undefined) {
            for (const binding of activeDetail.channelBindings) {
                byId.set(binding.id, binding);
            }
        }
        return Array.from(byId.values());
    }, [state.channelBindings, activeDetail]);

    const threadAutomationContextValue = useMemo(
        () => ({
            triggers: mergedTriggers,
            channelBindings: mergedChannelBindings,
            bots: state.bots,
            onSetTriggerEnabled: handleSetTriggerEnabled,
            onFireTrigger: handleFireTrigger,
            onDeleteTrigger: handleDeleteTrigger,
            onPromoteToBot: handlePromoteToBot,
            onManageInBots: handleManageInBots,
        }),
        [
            mergedTriggers,
            mergedChannelBindings,
            state.bots,
            handleSetTriggerEnabled,
            handleFireTrigger,
            handleDeleteTrigger,
            handlePromoteToBot,
            handleManageInBots,
        ],
    );

    const effectiveSheetOpen = sheetOpen && activeView !== "bots";

    const shellClasses = [
        "workspace-shell",
        sidebarCollapsed ? "workspace-shell--sidebar-collapsed" : undefined,
        effectiveSheetOpen
            ? sheetWide
                ? "workspace-shell--sheet-wide"
                : "workspace-shell--sheet-open"
            : "workspace-shell--sheet-closed",
    ]
        .filter((part): part is string => Boolean(part))
        .join(" ");

    return (
        <div
            ref={shellRef}
            className={shellClasses}
            data-chat-width={state.globalSettings.chatWidth}
            data-word-wrap={state.globalSettings.wordWrap ? "on" : "off"}
        >
            <Sidebar
                connectionState={state.connectionState}
                projects={projects}
                threads={threads}
                drivers={state.drivers}
                activeThreadId={activeView === "chat" ? activeThread?.id : undefined}
                activeView={activeView}
                botsCount={state.bots.length}
                runningBotsCount={runningBotsCount}
                botSessionsCount={botThreads.length}
                confirmThreadDelete={state.globalSettings.confirmThreadDelete}
                pinnedThreadIds={pinnedSet}
                theme={theme}
                collapsed={sidebarCollapsed}
                mobileOpen={mobileSidebarOpen}
                onSelectThread={handleSelectThread}
                onOpenLaunchpad={handleOpenLaunchpad}
                onOpenBots={handleOpenBots}
                onToggleTheme={handleToggleTheme}
                onToggleCollapse={() => setSidebarCollapsed((prev) => !prev)}
                onOpenNewThread={(projectId) => {
                    setNewThreadProjectId(projectId);
                    setNewThreadOpen(true);
                }}
                onOpenNewProject={() => handleOpenCommandPalette("add-project")}
                onOpenProjectSettings={(projectId) =>
                    handleOpenProjectSettings(projectId, "general")
                }
                onDeleteProject={(projectId) => void handleDeleteProject(projectId)}
                onOpenSettings={handleOpenSettings}
                onTogglePinThread={handleTogglePinThread}
                onRenameThread={handleRenameThread}
                onSpawnSubagent={(thread) => setSpawnParentThread(thread)}
                onArchiveThread={handleArchiveThread}
                onUnarchiveThread={(threadId) => handleArchiveThread(threadId, false)}
                onToggleUnread={handleToggleUnread}
                onMoveThreadProject={handleMoveThreadProject}
                onCopyThreadLink={handleCopyThreadLink}
                onDeleteThread={handleDeleteThread}
                onCopyPath={handleCopyPath}
                onCloseMobile={() => setMobileSidebarOpen(false)}
            />

            {activeView === "bots" ? (
                <Suspense fallback={null}>
                    <LazyBotsView
                        bots={state.bots}
                        botAdapters={state.botAdapters}
                        projects={projects}
                        drivers={state.drivers}
                        botThreads={botThreads}
                        allThreads={threads}
                        triggers={mergedTriggers}
                        channelBindings={mergedChannelBindings}
                        initialSelectedSessionId={selectedBotSessionId}
                        onCreateBotSession={handleCreateBotSession}
                        onUpdateThreadBot={handleUpdateThreadBot}
                        onUpsertTrigger={handleUpsertTrigger}
                        onDeleteTrigger={handleDeleteTrigger}
                        onSetTriggerEnabled={handleSetTriggerEnabled}
                        onFireTrigger={handleFireTrigger}
                        onUpsertChannelBinding={handleUpsertChannelBinding}
                        onDeleteChannelBinding={handleDeleteChannelBinding}
                        onUpsertBot={handleUpsertBot}
                        onDeleteBot={handleDeleteBot}
                        onSetBotEnabled={handleSetBotEnabled}
                        onTestBot={handleTestBot}
                        onSelectThread={handleSelectThread}
                        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
                        onBackToThreads={() => setActiveView("chat")}
                    />
                </Suspense>
            ) : (
                <ThreadAutomationContext.Provider value={threadAutomationContextValue}>
                    <ChatView
                        connectionState={state.connectionState}
                        connectionError={state.connectionError}
                        activeThread={activeThread}
                        activeProject={activeProject}
                        projects={projects}
                        threadDetail={activeDetail}
                        toolSurfaceStats={activeDetail?.toolSurfaceStats}
                        globalSettings={state.globalSettings}
                        allThreads={threads}
                        drivers={state.drivers}
                        instances={state.instances}
                        favoriteModels={state.favoriteModels}
                        skills={state.skills}
                        pendingApprovals={pendingApprovals}
                        pendingQuestions={pendingQuestions}
                        diffFiles={effectiveDiffFiles}
                        vcsStatus={vcsStatus}
                        vcsLoading={vcsLoading}
                        terminalWsUrl={terminalConnection.wsUrl}
                        terminalToken={terminalConnection.token}
                        sidebarCollapsed={sidebarCollapsed}
                        detailsOpen={detailsOpen}
                        terminalOpen={terminalOpen}
                        sheetOpen={sheetOpen}
                        pendingScriptCommand={pendingScriptCommand}
                        findOpen={findOpen}
                        onCloseFind={() => setFindOpen(false)}
                        onSelectThread={handleSelectThread}
                        onSendMessage={handleSendMessage}
                        onLaunchpadSend={handleLaunchpadSend}
                        onOpenScratchSession={handleOpenScratchSession}
                        onAbortThread={handleAbortThread}
                        onRollbackTurn={handleRollbackTurn}
                        onCompactThread={handleCompactThread}
                        onClearThread={handleClearThread}
                        onForkThread={handleForkThread}
                        onSelectModel={handleSelectModel}
                        onToggleFavoriteModel={handleToggleFavoriteModel}
                        onRefreshDriverModels={handleRefreshDriverModels}
                        onRefreshDriverUsage={handleRefreshDriverUsage}
                        onChangeReasoningEffort={handleChangeReasoningEffort}
                        onChangeApprovalProfile={handleChangeApprovalProfile}
                        onChangeExecutionMode={handleChangeExecutionMode}
                        onSteerQueuedTurn={handleSteerQueuedTurn}
                        onEditQueuedTurn={handleEditQueuedTurn}
                        onCancelQueuedTurn={handleCancelQueuedTurn}
                        onResolveApproval={handleResolveApproval}
                        onAnswerQuestion={handleAnswerQuestion}
                        onSearchWorkspaceFiles={handleListWorkspaceFiles}
                        onUploadAttachment={handleUploadAttachment}
                        onRunTerminalCommand={handleRunTerminalCommand}
                        onRunScript={handleRunScript}
                        onConsumePendingScript={() => setPendingScriptCommand(undefined)}
                        onSwitchBranch={handleSwitchBranch}
                        onRefreshVcs={handleRefreshVcs}
                        onSwitchInstance={handleSwitchInstance}
                        onToggleWorktree={handleToggleWorktree}
                        onOpenFile={handleOpenFile}
                        onRunCommand={handleRunCommand}
                        onResync={handleResync}
                        onApplyToken={handleApplyToken}
                        onClearToken={handleClearToken}
                        onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                        onOpenNewProject={() => setNewProjectOpen(true)}
                        onOpenProjectSettings={handleOpenProjectSettings}
                        onOpenSettings={handleOpenSettings}
                        onOpenCommandPalette={() => handleOpenCommandPalette("root")}
                        onToggleSidebarCollapse={() => setSidebarCollapsed((prev) => !prev)}
                        onToggleDetails={() => setDetailsOpen((prev) => !prev)}
                        onCloseDetails={() => setDetailsOpen(false)}
                        onToggleTerminal={handleToggleTerminal}
                        onToggleSheet={handleToggleSheet}
                        onOpenDiffSheet={() => handleOpenSheetToKind("diff")}
                        onOpenSubagentsSheet={() => handleOpenSheetToKind("subagents")}
                        onToggleMobileSidebar={() => setMobileSidebarOpen((prev) => !prev)}
                        onCopyPath={handleCopyPath}
                    />
                </ThreadAutomationContext.Provider>
            )}

            {effectiveSheetOpen ? (
                <Suspense fallback={null}>
                    <LazyWorkspaceSheet
                        open={effectiveSheetOpen}
                        tabs={sheetTabs}
                        activeTabId={activeSheetTabId}
                        wide={sheetWide}
                        activeThread={activeThread}
                        activeProject={activeProject}
                        allThreads={threads}
                        drivers={state.drivers}
                        instances={state.instances}
                        controlConnected={state.controlConnected}
                        diffFiles={effectiveDiffFiles}
                        diffComments={diffComments}
                        globalSettings={state.globalSettings}
                        diffIgnoreWhitespace={diffIgnoreWhitespace}
                        onToggleDiffIgnoreWhitespace={handleToggleDiffIgnoreWhitespace}
                        onSendReviewToAgent={handleSendReviewToAgent}
                        onStageChanges={handleStageChanges}
                        onUnstageChanges={handleUnstageChanges}
                        onDiscardChanges={handleDiscardChanges}
                        onCommitChanges={handleCommitChanges}
                        terminalWsUrl={terminalConnection.wsUrl}
                        terminalToken={terminalConnection.token}
                        vcsBranches={vcsStatus?.branches}
                        compareBaseRef={compareBaseRef}
                        onChangeCompareBaseRef={setCompareBaseRef}
                        sideThreads={sideThreads}
                        onSendSideChat={handleSendSideChat}
                        onSelectTab={setActiveSheetTabId}
                        onAddLauncherTab={handleAddLauncherTab}
                        onOpenPanelInActiveTab={handleOpenPanelInActiveTab}
                        onCloseTab={handleCloseSheetTab}
                        onToggleWide={() => setSheetWide((prev) => !prev)}
                        onCloseSheet={() => setSheetOpen(false)}
                        onSelectThread={handleSelectThread}
                        onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                        onOpenNewThread={(projectId) => {
                            setNewThreadProjectId(projectId);
                            setNewThreadOpen(true);
                        }}
                        onAbortThread={handleAbortThread}
                        onTerminateThread={handleTerminateThread}
                        onAddDiffComment={handleAddDiffComment}
                        onResolveDiffComment={handleResolveDiffComment}
                        onEditDiffComment={handleEditDiffComment}
                        onDeleteDiffComment={handleDeleteDiffComment}
                        onRefreshDiff={handleRefreshDiff}
                        onListWorkspaceFiles={handleListWorkspaceFiles}
                        onReadWorkspaceFile={handleReadWorkspaceFile}
                        requestedFilePath={requestedFilePath}
                        onConsumeRequestedFile={() => setRequestedFilePath(undefined)}
                        onRunTerminalCommand={handleRunTerminalCommand}
                    />
                </Suspense>
            ) : null}

            {projectSettingsProject !== undefined ? (
                <Suspense fallback={null}>
                    <LazyProjectSettingsModal
                        open
                        project={projectSettingsProject}
                        projects={projects}
                        initialSubTab={projectSettingsTarget?.subTab}
                        drivers={state.drivers}
                        instances={state.instances}
                        memories={memories}
                        schedules={schedules}
                        onClose={() => setProjectSettingsTarget(undefined)}
                        onSelectProject={(projectId) =>
                            setProjectSettingsTarget((prev) => ({
                                projectId,
                                subTab: prev?.subTab ?? "general",
                            }))
                        }
                        onUpdateProject={handleUpdateProject}
                        onDeleteProject={handleDeleteProject}
                        onUpsertMemory={handleUpsertMemory}
                        onDeleteMemory={handleDeleteMemory}
                        onUpsertSchedule={handleUpsertSchedule}
                        onDeleteSchedule={handleDeleteSchedule}
                        onTriggerSchedule={handleTriggerSchedule}
                        onRunScript={handleRunScript}
                    />
                </Suspense>
            ) : null}

            {settingsOpen ? (
                <Suspense fallback={null}>
                    <LazySettingsModal
                        open
                        initialTab={settingsTab}
                        theme={theme}
                        connectionState={state.connectionState}
                        connectionError={state.connectionError}
                        eventLogId={state.eventLogId}
                        shellSeq={state.shellSeq}
                        controlConnected={state.controlConnected}
                        projects={projects}
                        drivers={state.drivers}
                        instances={state.instances}
                        channels={state.channels}
                        memories={memories}
                        schedules={schedules}
                        activeThread={activeThread}
                        globalSettings={state.globalSettings}
                        onClose={() => setSettingsOpen(false)}
                        onChangeTheme={handleChangeTheme}
                        onUpdateGlobalSettings={handleUpdateGlobalSettings}
                        onResetGlobalSettings={handleResetGlobalSettings}
                        onOpenBots={() => {
                            setSettingsOpen(false);
                            setSheetOpen(false);
                            setActiveView("bots");
                        }}
                        onOpenBotsView={() => {
                            setSettingsOpen(false);
                            setSheetOpen(false);
                            setActiveView("bots");
                        }}
                        onBrowseDirectories={handleBrowseDirectoriesForSettings}
                        onUpsertDriver={handleUpsertDriver}
                        onDeleteDriver={handleDeleteDriver}
                        onProbeDrivers={handleProbeDrivers}
                        onRefreshDriverModels={handleRefreshDriverModels}
                        onRefreshDriverUsage={handleRefreshDriverUsage}
                        onUpdateProject={handleUpdateProject}
                        onDeleteProject={handleDeleteProject}
                        onUpsertMemory={handleUpsertMemory}
                        onDeleteMemory={handleDeleteMemory}
                        onUpsertSchedule={handleUpsertSchedule}
                        onDeleteSchedule={handleDeleteSchedule}
                        onTriggerSchedule={handleTriggerSchedule}
                        onRunScript={handleRunScript}
                        onProbeConnection={handleProbeConnection}
                        onResync={handleResync}
                    />
                </Suspense>
            ) : null}

            {commandPaletteOpen ? (
                <Suspense fallback={null}>
                    <LazyCommandPalette
                        open
                        projects={projects}
                        threads={threads}
                        hasActiveThread={activeThread !== undefined}
                        initialView={commandPaletteInitialView}
                        instances={state.instances}
                        activeThread={activeThread}
                        pinnedThreadIds={pinnedSet}
                        onClose={handleCloseCommandPalette}
                        onSelectThread={handleSelectThread}
                        onOpenNewThread={(projectId) => {
                            setNewThreadProjectId(projectId);
                            setNewThreadOpen(true);
                        }}
                        onOpenNewProject={() => setNewProjectOpen(true)}
                        onOpenProjectSettings={(projectId) =>
                            handleOpenProjectSettings(projectId, "general")
                        }
                        onOpenSpawnModal={() => setSpawnParentThread(activeThread)}
                        onOpenSettings={handleOpenSettings}
                        onToggleTheme={handleToggleTheme}
                        onToggleThreadDetails={() => setDetailsOpen((prev) => !prev)}
                        onToggleTerminalDrawer={handleToggleTerminal}
                        onToggleWorkspaceSheet={handleToggleSheet}
                        onCompactContext={() => {
                            if (activeThread !== undefined) {
                                handleCompactThread(activeThread.id);
                            }
                        }}
                        onToggleSidebar={() => setSidebarCollapsed((prev) => !prev)}
                        onOpenScratchSession={handleOpenScratchSession}
                        onOpenFindInThread={() => {
                            if (activeThread !== undefined) {
                                setFindOpen(true);
                            }
                        }}
                        onOpenShortcuts={() => setShortcutsOpen(true)}
                        onBrowseDirectory={handleBrowseDirectory}
                        onCreateProject={handleCreateProjectFromPalette}
                        onInitGitProject={handleInitGitProject}
                        onCloneGitProject={handleCloneGitProject}
                        onSearchMessages={handleSearchMessages}
                        onSearchWorkspaceFiles={
                            activeThread !== undefined
                                ? (query) => handleListWorkspaceFiles(activeThread.id, query)
                                : undefined
                        }
                        onOpenWorkspaceFile={handleOpenFile}
                        onTogglePinThread={handleTogglePinThread}
                        onRenameThread={handleRenameThread}
                        onForkThread={handleForkThread}
                        onClearThread={handleClearThread}
                        onArchiveThread={handleArchiveThread}
                        onCopyPath={handleCopyPath}
                        onCopyThreadLink={handleCopyThreadLink}
                    />
                </Suspense>
            ) : null}

            {shortcutsOpen ? (
                <Suspense fallback={null}>
                    <LazyShortcutsModal open onClose={() => setShortcutsOpen(false)} />
                </Suspense>
            ) : null}

            <NewProjectModal
                open={newProjectOpen}
                drivers={state.drivers}
                instances={state.instances}
                onBrowseDirectory={handleBrowseDirectory}
                onClose={() => setNewProjectOpen(false)}
                onSubmit={handleCreateProject}
            />

            {newThreadOpen ? (
                <Suspense fallback={null}>
                    <LazyNewThreadModal
                        open
                        projects={projects}
                        drivers={state.drivers}
                        globalSettings={state.globalSettings}
                        initialProjectId={newThreadProjectId}
                        onOpenScratchSession={handleOpenScratchSession}
                        onClose={() => setNewThreadOpen(false)}
                        onSubmit={handleCreateThread}
                    />
                </Suspense>
            ) : null}

            <SpawnChildModal
                open={spawnParentThread !== undefined}
                parentThread={spawnParentThread}
                drivers={state.drivers}
                onClose={() => setSpawnParentThread(undefined)}
                onSubmit={handleSpawnChild}
            />

            {errorToast !== undefined ? (
                <div className="toast-error" role="alert">
                    <span style={{ flex: 1 }}>{errorToast}</span>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Dismiss error"
                        title="Dismiss"
                        onClick={() => setErrorToast(undefined)}
                    >
                        <XIcon size={13} />
                    </Button>
                </div>
            ) : null}
        </div>
    );
}

export function App(props: AppProps = {}) {
    return (
        <RenderErrorBoundary>
            <HarnessWorkspace {...props} />
        </RenderErrorBoundary>
    );
}
