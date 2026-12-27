import {
    pickPreferredInstanceName,
    type HarnessClient,
} from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { CreateBotSessionInput } from "./components/bots/BotsView.js";
import { ChatView } from "./components/chat/ChatView.js";
import { ThreadAutomationContext } from "./components/inspector/ThreadAutomationContext.js";
import type { WorkspacePanelKind, WorkspaceTab } from "./components/inspector/WorkspaceSheet.js";
import type { CommandPaletteInitialView } from "./components/modals/CommandPalette.js";
import type { ProjectSettingsSectionId } from "./components/modals/ProjectSettingsEditor.js";
import type { SettingsTabId } from "./components/modals/SettingsModal.js";
import { Sidebar } from "./components/sidebar/Sidebar.js";
import { XIcon } from "./components/ui/Icons.js";
import { Btn, IconBtn } from "./components/ui/Primitives.js";
import { RenderErrorBoundary } from "./components/ui/RenderErrorBoundary.js";
import { useHarnessClient } from "./hooks/useHarnessClient.js";
import { useStableCallback } from "./hooks/useStableCallback.js";
import { loadPinnedThreadIds, loadThreadDraft, savePinnedThreadIds } from "./lib/drafts.js";
import {
    buildThreadRoutePath,
    getStoredToken,
    parseRouteLocation,
    resolveAppBasePath,
    resolveHarnessEndpoints,
    setStoredToken,
    slugifyProject,
} from "./lib/endpoint.js";
import { extractDiffFilesFromItems, pickBestDefaultDriver } from "./lib/format.js";
import { t, useI18n } from "./lib/i18n.js";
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
const LazySettingsModal = lazy(() =>
    import("./components/modals/SettingsModal.js").then((m) => ({ default: m.SettingsModal })),
);
const LazyShortcutsModal = lazy(() =>
    import("./components/modals/ShortcutsModal.js").then((m) => ({ default: m.ShortcutsModal })),
);
const LazySpawnChildModal = lazy(() =>
    import("./components/modals/SpawnChildModal.js").then((m) => ({ default: m.SpawnChildModal })),
);

export interface AppProps {
    client?: HarnessClient;
}
type ModalState =
    | { kind: "none" | "shortcuts" }
    | { kind: "settings"; tab: SettingsTabId }
    | { kind: "project-settings"; projectId: string; subTab: ProjectSettingsSectionId }
    | { kind: "palette"; view: CommandPaletteInitialView }
    | { kind: "new-thread"; projectId?: string }
    | { kind: "spawn"; parentThread: C.ThreadRecord };

function extractId(
    res: C.JsonValue,
    key: "threadId" | "projectId",
    nested: "thread" | "project",
): string | undefined {
    if (!res || typeof res !== "object" || Array.isArray(res)) return undefined;
    if (typeof res[key] === "string" && res[key]) return res[key];
    if (typeof res.id === "string" && res.id) return res.id;
    const n = res[nested];
    return n && typeof n === "object" && !Array.isArray(n) && typeof n.id === "string" && n.id
        ? n.id
        : undefined;
}

const copyClip = (text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard)
        void navigator.clipboard.writeText(text).catch(() => {});
};

function notifyThread(
    thread: C.ThreadRecord,
    kind: "approval" | "completed",
    mode: C.NotificationMode,
): void {
    if (mode === "off") return;
    if (mode !== "sound") {
        try {
            if (typeof Notification !== "undefined" && Notification.permission === "granted")
                new Notification(
                    kind === "approval"
                        ? t("Approval needed: {title}", { title: thread.title })
                        : t("Completed: {title}", { title: thread.title }),
                    {
                        body:
                            kind === "approval"
                                ? t("A tool action is waiting for your confirmation.")
                                : t("Agent turn finished."),
                    },
                );
        } catch {
            /* ignore */
        }
    }
    if (mode !== "notifications") {
        try {
            const Ctx =
                typeof window !== "undefined"
                    ? (window.AudioContext ??
                      (window as unknown as { webkitAudioContext?: typeof AudioContext })
                          .webkitAudioContext)
                    : undefined;
            if (!Ctx) return;
            const ctx = new Ctx(),
                osc = ctx.createOscillator(),
                gain = ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(660, ctx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.08);
            gain.gain.setValueAtTime(0.06, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.24);
            window.setTimeout(() => void ctx.close().catch(() => {}), 350);
        } catch {
            /* ignore */
        }
    }
}

let tabSeq = 1;
const makeTab = (kind: WorkspacePanelKind): WorkspaceTab => ({ id: `tab-${++tabSeq}`, kind });
const F6_REGIONS: readonly [string, string, string][] = [
    ["sidebar", "aside.sidebar:not(.sidebar--collapsed)", "aside.sidebar"],
    ["chat", "section.chat-transcript", ".chat-transcript, .chat-workspace"],
    ["composer", ".composer-textarea", ".composer-dock"],
    ["right", ".workspace-sheet, .thread-details-card", ".workspace-sheet, .thread-details-card"],
];

function HarnessWorkspace({ client: injectedClient }: AppProps) {
    const { t } = useI18n();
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

    const [theme, setTheme] = useState<ThemeMode>(getStoredTheme);
    const [activeView, setActiveView] = useState<"chat" | "bots">("chat");
    const [selectedBotSessionId, setSelectedBotSessionId] = useState<string | undefined>();
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const [showLaunchpad, setShowLaunchpad] = useState(false);
    const [launchpadProjectId, setLaunchpadProjectId] = useState<string | undefined>();
    const [modal, setModal] = useState<ModalState>({ kind: "none" });
    const [findOpen, setFindOpen] = useState(false);
    const [detailsOpen, setDetailsOpen] = useState(() =>
        typeof window !== "undefined" ? window.innerWidth > 1180 : true,
    );
    const [terminalOpen, setTerminalOpen] = useState(false);
    const [pendingScript, setPendingScript] = useState<string | undefined>();
    const [sheetOpen, setSheetOpen] = useState(false);
    const [sheetWide, setSheetWide] = useState(false);
    const [sheetTabs, setSheetTabs] = useState<WorkspaceTab[]>(() => [makeTab("launcher")]);
    const [activeSheetTabId, setActiveSheetTabId] = useState(() => sheetTabs[0]!.id);
    const [requestedFile, setRequestedFile] = useState<
        { path: string; line?: number } | undefined
    >();
    const [pendingRoute, setPendingRoute] = useState(() =>
        typeof window !== "undefined"
            ? parseRouteLocation(window.location, resolveAppBasePath())
            : {},
    );
    const navModeRef = useRef<"push" | "replace" | "none">("replace");
    const [pinnedIds, setPinnedIds] = useState<string[]>(loadPinnedThreadIds);
    const [vcsStatus, setVcsStatus] = useState<C.VcsStatusResponse | undefined>();
    const [vcsLoading, setVcsLoading] = useState(false);
    const [compareBaseRef, setCompareBaseRef] = useState<string | undefined>();
    const [diffIgnoreWs, setDiffIgnoreWs] = useState(
        () => state.globalSettings.diffIgnoreWhitespace,
    );
    const [diffQueryActive, setDiffQueryActive] = useState(false);
    const [comparedDiff, setComparedDiff] = useState<C.DiffFileRecord[] | undefined>();
    const [errorToast, setErrorToast] = useState<string | undefined>();
    const [infoToast, setInfoToast] = useState<string | undefined>();
    const [undoToast, setUndoToast] = useState<{ id: number; message: string; undo: () => void }>();
    useEffect(() => {
        if (!infoToast) return undefined;
        const timer = window.setTimeout(() => setInfoToast(undefined), 4_000);
        return () => window.clearTimeout(timer);
    }, [infoToast]);
    const [closedThreadIds, setClosedThreadIds] = useState<string[]>([]);
    const [externalDraft, setExternalDraft] = useState<{
        text: string;
        mode?: "replace" | "append";
        nonce: number;
    }>();
    const [externalFiles, setExternalFiles] = useState<{ files: File[]; nonce: number }>();

    const shellRef = useRef<HTMLDivElement | null>(null);
    const mobileOpenRef = useRef(mobileSidebarOpen);
    mobileOpenRef.current = mobileSidebarOpen;
    const reqRef = useRef({ vcs: 0, diff: 0 });
    const prevRunStatesRef = useRef<Map<string, C.RunState> | null>(null);
    const undoRef = useRef({ timer: 0, seq: 0 });
    const extNonceRef = useRef(1);
    const regionFocusRef = useRef<Record<string, HTMLElement | null>>({});

    const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
    const projects = useMemo(() => Object.values(state.projects), [state.projects]);
    const threads = useMemo(() => Object.values(state.threads), [state.threads]);
    const memories = useMemo(() => Object.values(state.memories), [state.memories]);
    const pendingApprovals = useMemo(
        () => Object.values(state.pendingApprovals).filter((a) => a.status === "pending"),
        [state.pendingApprovals],
    );
    const pendingQuestions = useMemo(
        () => state.pendingQuestions.filter((q) => q.status === "pending"),
        [state.pendingQuestions],
    );
    const botThreads = useMemo(() => {
        const ids = new Set([
            ...state.triggers.map((t) => t.threadId),
            ...state.channelBindings.map((b) => b.threadId),
        ]);
        return threads.filter((t) => t.isBot || t.origin === "bot" || ids.has(t.id));
    }, [threads, state.triggers, state.channelBindings]);
    const runningBotsCount = useMemo(
        () => state.bots.filter((b) => b.status === "running").length,
        [state.bots],
    );

    const activeThread =
        !showLaunchpad && state.activeThreadId ? state.threads[state.activeThreadId] : undefined;
    const activeProject = activeThread ? state.projects[activeThread.projectId] : undefined;
    const activeDetail = activeThread ? state.threadDetails[activeThread.id] : undefined;
    const activeThreadId = activeThread?.id;

    const reportError = useStableCallback((err: unknown) =>
        setErrorToast(err instanceof Error ? err.message : String(err)),
    );
    const safe = useStableCallback((p: Promise<unknown>): Promise<void> =>
        p.then(() => undefined, reportError),
    );
    const closeModal = useStableCallback(() => setModal({ kind: "none" }));
    const clearUndoTimer = () => {
        if (undoRef.current.timer) {
            window.clearTimeout(undoRef.current.timer);
            undoRef.current.timer = 0;
        }
    };
    const pushUndoToast = useStableCallback((message: string, undo: () => void) => {
        clearUndoTimer();
        const id = ++undoRef.current.seq;
        setUndoToast({ id, message, undo });
        undoRef.current.timer = window.setTimeout(() => {
            setUndoToast((c) => (c?.id === id ? undefined : c));
            undoRef.current.timer = 0;
        }, 5000);
    });
    const runUndoToast = useStableCallback(() => {
        if (!undoToast) return;
        const fn = undoToast.undo;
        clearUndoTimer();
        setUndoToast(undefined);
        fn();
    });
    useEffect(() => clearUndoTimer, []);
    const pushClosedThread = useStableCallback((id?: string) => {
        if (id) setClosedThreadIds((p) => [id, ...p.filter((x) => x !== id)].slice(0, 20));
    });
    const pushExternalDraft = useStableCallback(
        (text: string, mode: "replace" | "append" = "replace") =>
            setExternalDraft({ text, mode, nonce: ++extNonceRef.current }),
    );
    const selectThread = useStableCallback(
        (id: string, recordClosed = true, historyMode: "push" | "replace" | "none" = "push") => {
            if (recordClosed && state.activeThreadId && state.activeThreadId !== id)
                pushClosedThread(state.activeThreadId);
            navModeRef.current = historyMode;
            setActiveView("chat");
            setShowLaunchpad(false);
            setLaunchpadProjectId(undefined);
            setFindOpen(false);
            client.selectThread(id);
        },
    );
    const reopenClosedThread = useStableCallback(() => {
        const nextId = closedThreadIds.find(
            (id) => Boolean(state.threads[id]) && id !== activeThreadId,
        );
        if (!nextId) return;
        setClosedThreadIds((p) => p.filter((id) => id !== nextId));
        selectThread(nextId, false);
    });

    useEffect(() => {
        if (typeof window === "undefined") return;
        const params = new URLSearchParams(window.location.search);
        const draftParam = params.get("draft");
        if (draftParam === null) return;
        pushExternalDraft(draftParam);
        params.delete("draft");
        try {
            window.history.replaceState(
                null,
                "",
                `${window.location.pathname}${params.size ? `?${params}` : ""}${window.location.hash}`,
            );
        } catch {
            /* ignore */
        }
    }, [pushExternalDraft]);

    useEffect(() => {
        const el = shellRef.current;
        if (!el) return undefined;
        const onFocusIn = (e: FocusEvent) => {
            const t = e.target as HTMLElement | null;
            const hit = t && F6_REGIONS.find(([, , trackSel]) => t.closest(trackSel));
            if (hit) regionFocusRef.current[hit[0]] = t;
        };
        el.addEventListener("focusin", onFocusIn);
        return () => el.removeEventListener("focusin", onFocusIn);
    }, []);

    useEffect(() => {
        const next = new Map(threads.map((t) => [t.id, t.runState]));
        const prev = prevRunStatesRef.current;
        if (!prev) {
            if (threads.length) prevRunStatesRef.current = next;
            return;
        }
        prevRunStatesRef.current = next;
        const mode = state.globalSettings.notificationMode;
        if (mode === "off") return;
        for (const t of threads) {
            const old = prev.get(t.id);
            if (!old || old === t.runState) continue;
            if (t.runState === "waiting_approval") notifyThread(t, "approval", mode);
            else if (
                t.runState === "completed" &&
                !state.globalSettings.notificationsOnlyWhenNeeded
            )
                notifyThread(t, "completed", mode);
        }
    }, [
        threads,
        state.globalSettings.notificationMode,
        state.globalSettings.notificationsOnlyWhenNeeded,
    ]);

    const fetchVcs = useStableCallback((tid?: string) => {
        const id = ++reqRef.current.vcs;
        if (!tid) {
            setVcsStatus(undefined);
            setVcsLoading(false);
            return;
        }
        setVcsLoading(true);
        void client
            .getVcsStatus(tid)
            .then((r) => {
                if (id === reqRef.current.vcs)
                    setVcsStatus(
                        r &&
                            typeof r === "object" &&
                            typeof (r as C.VcsStatusResponse).isGitRepo === "boolean" &&
                            Array.isArray((r as C.VcsStatusResponse).branches)
                            ? r
                            : undefined,
                    );
            })
            .catch(() => {
                if (id === reqRef.current.vcs) setVcsStatus(undefined);
            })
            .finally(() => {
                if (id === reqRef.current.vcs) setVcsLoading(false);
            });
    });

    const fetchDiff = useStableCallback(
        (
            tid: string | undefined,
            baseRef: string | undefined,
            ignoreWs: boolean,
            force = false,
        ) => {
            const id = ++reqRef.current.diff;
            if (!tid || (!baseRef && !force)) {
                setComparedDiff(undefined);
                return;
            }
            void client
                .getThreadDiff(tid, { ...(baseRef ? { baseRef } : {}), ignoreWhitespace: ignoreWs })
                .then((r) => {
                    if (id === reqRef.current.diff) setComparedDiff(r.files);
                })
                .catch(() => {
                    if (id === reqRef.current.diff) setComparedDiff(undefined);
                });
        },
    );

    useEffect(() => {
        setVcsStatus(undefined);
        if (!activeThreadId || state.connectionState !== "connected") {
            setVcsLoading(false);
            return;
        }
        fetchVcs(activeThreadId);
    }, [activeThreadId, state.connectionState, fetchVcs]);

    useEffect(() => {
        setCompareBaseRef(undefined);
        setComparedDiff(undefined);
        setDiffQueryActive(false);
    }, [activeThreadId]);

    const prevWsRef = useRef(state.globalSettings.diffIgnoreWhitespace);
    useEffect(() => {
        if (prevWsRef.current !== state.globalSettings.diffIgnoreWhitespace) {
            prevWsRef.current = state.globalSettings.diffIgnoreWhitespace;
            setDiffIgnoreWs(state.globalSettings.diffIgnoreWhitespace);
            setDiffQueryActive(true);
        }
    }, [state.globalSettings.diffIgnoreWhitespace]);

    useEffect(() => {
        if (sheetOpen) setDetailsOpen(false);
    }, [sheetOpen]);
    useEffect(() => {
        fetchDiff(activeThreadId, compareBaseRef, diffIgnoreWs, diffQueryActive);
    }, [activeThreadId, compareBaseRef, diffIgnoreWs, diffQueryActive, fetchDiff]);

    const termConn = useMemo(() => {
        if (injectedClient) return { wsUrl: undefined, token: undefined };
        try {
            const ep = resolveHarnessEndpoints();
            return { wsUrl: ep.terminalUrl, token: getStoredToken() ?? ep.token };
        } catch {
            return { wsUrl: undefined, token: undefined };
        }
    }, [injectedClient, state.connectionState]);

    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onNav = () => {
            const next = parseRouteLocation(window.location, resolveAppBasePath());
            if (next.threadId || next.projectRef) setPendingRoute(next);
        };
        window.addEventListener("popstate", onNav);
        window.addEventListener("hashchange", onNav);
        return () => {
            window.removeEventListener("popstate", onNav);
            window.removeEventListener("hashchange", onNav);
        };
    }, []);
    const hasPendingRoute = Boolean(pendingRoute.threadId || pendingRoute.projectRef);
    useEffect(() => {
        if (!hasPendingRoute) return;
        if (pendingRoute.threadId && state.threads[pendingRoute.threadId]) {
            selectThread(pendingRoute.threadId, false, "none");
            setPendingRoute({});
            return;
        }
        if (projects.length === 0 && threads.length === 0) return;
        if (pendingRoute.projectRef) {
            const ref = pendingRoute.projectRef;
            const proj = projects.find((p) => p.id === ref || slugifyProject(p, projects) === ref);
            if (proj) {
                const pick =
                    threads.find(
                        (t) =>
                            t.projectId === proj.id && !t.parentThreadId && t.lifecycle === "alive",
                    ) ?? threads.find((t) => t.projectId === proj.id);
                if (pick) selectThread(pick.id, false, "replace");
                else setShowLaunchpad(true);
            }
        }
        setPendingRoute({});
    }, [hasPendingRoute, pendingRoute, state.threads, projects, threads, selectThread]);
    useEffect(() => {
        if (showLaunchpad || hasPendingRoute || state.activeThreadId || !threads.length) return;
        const pick =
            threads.find((t) => !t.parentThreadId && t.lifecycle === "alive") ??
            threads.find((t) => !t.parentThreadId) ??
            threads[0];
        if (pick) {
            navModeRef.current = "replace";
            client.selectThread(pick.id);
        }
    }, [client, showLaunchpad, hasPendingRoute, state.activeThreadId, threads]);
    useEffect(() => {
        if (
            typeof window === "undefined" ||
            injectedClient ||
            hasPendingRoute ||
            showLaunchpad ||
            activeView !== "chat" ||
            !activeThread
        )
            return;
        const proj = projects.find((p) => p.id === activeThread.projectId);
        const slug = proj ? slugifyProject(proj, projects) : activeThread.projectId;
        const nextPath = buildThreadRoutePath(resolveAppBasePath(), slug, activeThread.id);
        const cleanHash = window.location.hash.startsWith("#thread=") ? "" : window.location.hash;
        const nextUrl = `${nextPath}${window.location.search}${cleanHash}`;
        const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        const mode = navModeRef.current;
        navModeRef.current = "replace";
        if (mode === "none" || curUrl === nextUrl) return;
        try {
            if (mode === "push") window.history.pushState(null, "", nextUrl);
            else window.history.replaceState(null, "", nextUrl);
        } catch {
            /* ignore */
        }
    }, [injectedClient, hasPendingRoute, showLaunchpad, activeView, activeThread, projects]);

    const openScratch = useStableCallback(async (instance?: string) => {
        try {
            const inst =
                instance ??
                (state.instances.length ? pickPreferredInstanceName(state.instances) : undefined);
            const pid =
                extractId(await client.openScratchProject(inst), "projectId", "project") ??
                projects.find((p) => p.isScratch)?.id;
            if (!pid) return;
            const drv = pickBestDefaultDriver(state.drivers)?.config.id;
            const tid = extractId(
                await client.createThread({
                    projectId: pid,
                    title: "Scratch Session",
                    ...(drv ? { driverInstanceId: drv } : {}),
                    approvalProfile: state.globalSettings.defaultApprovalProfile,
                    executionMode: state.globalSettings.defaultExecutionMode,
                    worktree: false,
                    origin: "user",
                }),
                "threadId",
                "thread",
            );
            if (tid) selectThread(tid);
        } catch (e: unknown) {
            reportError(e);
        }
    });

    useEffect(() => {
        const el = shellRef.current;
        if (!el || typeof window === "undefined") return undefined;
        let start: { x: number; y: number } | null = null;
        const onStart = (e: TouchEvent) => {
            if (
                window.innerWidth > 768 ||
                e.touches.length !== 1 ||
                (e.target instanceof Element &&
                    e.target.closest("pre, code, .diff-lines, .terminal-body, input, textarea"))
            ) {
                start = null;
                return;
            }
            start = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
        };
        const onEnd = (e: TouchEvent) => {
            if (!start || !e.changedTouches.length || window.innerWidth > 768) {
                start = null;
                return;
            }
            const dx = e.changedTouches[0]!.clientX - start.x,
                dy = e.changedTouches[0]!.clientY - start.y,
                sx = start.x;
            start = null;
            if (Math.abs(dy) >= 48) return;
            if (!mobileOpenRef.current && sx <= 28 && dx > 56) setMobileSidebarOpen(true);
            else if (mobileOpenRef.current && dx < -56) setMobileSidebarOpen(false);
        };
        const onCancel = () => {
            start = null;
        };
        el.addEventListener("touchstart", onStart, { passive: true });
        el.addEventListener("touchend", onEnd, { passive: true });
        el.addEventListener("touchcancel", onCancel, { passive: true });
        return () => {
            el.removeEventListener("touchstart", onStart);
            el.removeEventListener("touchend", onEnd);
            el.removeEventListener("touchcancel", onCancel);
        };
    }, []);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "F6") {
                e.preventDefault();
                const regions = F6_REGIONS.map(([name, sel]) => ({
                    name,
                    root: shellRef.current?.querySelector<HTMLElement>(sel),
                })).filter((r): r is { name: string; root: HTMLElement } => Boolean(r.root));
                if (!regions.length) return;
                const activeEl = document.activeElement as HTMLElement | null;
                const cur = regions.findIndex(
                    (r) => activeEl && (r.root === activeEl || r.root.contains(activeEl)),
                );
                const next =
                    regions[(cur + (e.shiftKey ? -1 : 1) + regions.length) % regions.length]!;
                const rem = regionFocusRef.current[next.name];
                (rem?.isConnected && next.root.contains(rem)
                    ? rem
                    : next.root.matches("textarea, input, button, [tabindex]")
                      ? next.root
                      : (next.root.querySelector<HTMLElement>(
                            'textarea, input, button, [role="treeitem"], [tabindex]',
                        ) ?? next.root)
                ).focus();
                return;
            }
            if (!(e.metaKey || e.ctrlKey)) return;
            const k = e.key.toLowerCase();
            const ae = document.activeElement as HTMLElement | null;
            const editable = Boolean(
                ae && (/^(?:INPUT|TEXTAREA)$/u.test(ae.tagName) || ae.isContentEditable),
            );
            if (k === "z" && !e.shiftKey && !e.altKey && !editable && undoToast) {
                e.preventDefault();
                runUndoToast();
            } else if (k === "t" && e.shiftKey && !e.altKey) {
                e.preventDefault();
                reopenClosedThread();
            } else if (e.altKey && (k === "n" || e.code === "KeyN")) {
                e.preventDefault();
                void openScratch();
            } else if (k === "k") {
                e.preventDefault();
                setModal((m) =>
                    m.kind === "palette" ? { kind: "none" } : { kind: "palette", view: "root" },
                );
            } else if (k === ",") {
                e.preventDefault();
                setModal({ kind: "settings", tab: "general" });
            } else if (!e.altKey && (k === "/" || e.code === "Slash")) {
                e.preventDefault();
                setModal((m) =>
                    m.kind === "shortcuts" ? { kind: "none" } : { kind: "shortcuts" },
                );
            } else if (k === "f" && activeThread && modal.kind === "none") {
                e.preventDefault();
                setFindOpen(true);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [activeThread, modal.kind, openScratch, undoToast, runUndoToast, reopenClosedThread]);

    const openSheetKind = useStableCallback((kind: Exclude<WorkspacePanelKind, "launcher">) => {
        setDetailsOpen(false);
        setSheetOpen(true);
        setSheetTabs((prev) => {
            const ex = prev.find((t) => t.kind === kind);
            if (ex) {
                setActiveSheetTabId(ex.id);
                return prev;
            }
            const l = prev.find((t) => t.kind === "launcher");
            if (l) {
                setActiveSheetTabId(l.id);
                return prev.map((t) => (t.id === l.id ? { ...t, kind } : t));
            }
            const created = makeTab(kind);
            setActiveSheetTabId(created.id);
            return [...prev, created];
        });
    });

    const toggleTerminal = useStableCallback(() => {
        setTerminalOpen((p) =>
            p &&
            state.globalSettings.confirmTerminalClose &&
            typeof window !== "undefined" &&
            !window.confirm?.(t("Close terminal drawer?"))
                ? p
                : !p,
        );
    });
    const refreshDiffAndVcs = useStableCallback((tid: string) => {
        fetchVcs(tid);
        void client.refreshDiff(tid).catch(() => {});
        if (tid === activeThreadId && (compareBaseRef || diffQueryActive))
            fetchDiff(tid, compareBaseRef, diffIgnoreWs, true);
    });
    const cloneThread = (ov: {
        worktree?: boolean;
        target?: { instance: string; path: string };
    }) => {
        if (!activeThread) return;
        void safe(
            client
                .createThread({
                    projectId: activeThread.projectId,
                    driverInstanceId: activeThread.driverInstanceId,
                    model: activeThread.model,
                    reasoningEffort: activeThread.reasoningEffort,
                    approvalProfile: activeThread.approvalProfile,
                    executionMode: activeThread.executionMode,
                    worktree: ov.worktree ?? activeThread.target.worktree !== undefined,
                    ...(ov.target ? { target: ov.target } : {}),
                    origin: "user",
                })
                .then((r) => {
                    const tid = extractId(r, "threadId", "thread");
                    if (tid) selectThread(tid);
                }),
        );
    };

    const launchpadSend = useStableCallback(
        (input: {
            projectId?: string;
            driverInstanceId?: string;
            model?: string;
            reasoningEffort?: C.ReasoningEffort;
            approvalProfile?: C.ApprovalProfile;
            executionMode: C.ExecutionMode;
            worktree?: boolean;
            message: string;
            attachments?: readonly C.AttachmentRecord[];
        }) => {
            const line = input.message.split("\n")[0]?.trim() ?? "";
            const title = line.length > 48 ? `${line.slice(0, 48)}…` : line || undefined;
            void safe(
                (async () => {
                    let pid = input.projectId;
                    const worktree = pid
                        ? (input.worktree ??
                          state.projects[pid]?.gitWorktreeDefault ??
                          state.globalSettings.defaultWorktree)
                        : false;
                    if (!pid) {
                        const inst = state.instances.length
                            ? pickPreferredInstanceName(state.instances)
                            : undefined;
                        pid =
                            extractId(
                                await client.openScratchProject(inst),
                                "projectId",
                                "project",
                            ) ?? projects.find((p) => p.isScratch)?.id;
                    }
                    if (!pid) return;
                    const tid = extractId(
                        await client.createThread({
                            projectId: pid,
                            title,
                            driverInstanceId:
                                input.driverInstanceId ??
                                pickBestDefaultDriver(state.drivers)?.config.id,
                            model: input.model,
                            reasoningEffort: input.reasoningEffort,
                            approvalProfile:
                                input.approvalProfile ??
                                state.globalSettings.defaultApprovalProfile,
                            executionMode: input.executionMode,
                            worktree,
                            origin: "user",
                        }),
                        "threadId",
                        "thread",
                    );
                    if (tid) {
                        selectThread(tid);
                        await client.sendMessage({
                            threadId: tid,
                            message: input.message,
                            mode: "followUp",
                            executionMode: input.executionMode,
                            ...(input.attachments?.length
                                ? { attachments: input.attachments }
                                : {}),
                        });
                    }
                })(),
            );
        },
    );

    const createBotSession = useStableCallback(async (input: CreateBotSessionInput) => {
        const drv = input.driverInstanceId ?? pickBestDefaultDriver(state.drivers)?.config.id;
        return extractId(
            await createThread({
                projectId: input.projectId,
                title: input.name,
                origin: "bot",
                isBot: true,
                botPersona: {
                    name: input.name,
                    ...(input.description ? { description: input.description } : {}),
                    ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
                    enabled: true,
                },
                ...(drv ? { driverInstanceId: drv } : {}),
                ...(input.model ? { model: input.model } : {}),
                approvalProfile:
                    input.approvalProfile ?? state.globalSettings.defaultApprovalProfile,
                executionMode: input.executionMode ?? state.globalSettings.defaultExecutionMode,
                worktree: false,
            }),
            "threadId",
            "thread",
        );
    });

    const effectiveDiffFiles = useMemo(() => {
        if ((compareBaseRef || diffQueryActive) && comparedDiff) return comparedDiff;
        if (!activeDetail) return [];
        return activeDetail.diff.length
            ? activeDetail.diff
            : extractDiffFilesFromItems(activeDetail.items);
    }, [compareBaseRef, diffQueryActive, comparedDiff, activeDetail]);
    const sideThreads = useMemo(
        () =>
            activeThread
                ? threads.filter(
                      (t) => t.parentThreadId === activeThread.id && t.lifecycle === "alive",
                  )
                : [],
        [activeThread, threads],
    );
    const mergedTriggers = useMemo(() => {
        const m = new Map(state.triggers.map((t) => [t.id, t]));
        activeDetail?.triggers.forEach((t) => m.set(t.id, t));
        return [...m.values()];
    }, [state.triggers, activeDetail]);
    const mergedBindings = useMemo(() => {
        const m = new Map(state.channelBindings.map((b) => [b.id, b]));
        activeDetail?.channelBindings.forEach((b) => m.set(b.id, b));
        return [...m.values()];
    }, [state.channelBindings, activeDetail]);

    const automationCtx = useMemo(
        () => ({
            triggers: mergedTriggers,
            channelBindings: mergedBindings,
            bots: state.bots,
            onSetTriggerEnabled: (id: string, en: boolean) => {
                void safe(setTriggerEnabled(id, en));
            },
            onFireTrigger: (id: string) => {
                void safe(fireTrigger(id));
            },
            onDeleteTrigger: (id: string) => {
                void safe(deleteTrigger(id));
            },
            onPromoteToBot: (t: C.ThreadRecord) => {
                void safe(
                    updateThread({
                        threadId: t.id,
                        isBot: true,
                        botPersona: t.botPersona ?? { name: t.title, enabled: true },
                    }),
                );
            },
            onManageInBots: (tid: string) => {
                setSelectedBotSessionId(tid);
                setActiveView("bots");
                setSheetOpen(false);
                setMobileSidebarOpen(false);
            },
        }),
        [
            mergedTriggers,
            mergedBindings,
            state.bots,
            safe,
            setTriggerEnabled,
            fireTrigger,
            deleteTrigger,
            updateThread,
        ],
    );

    const effectiveSheetOpen = sheetOpen && activeView !== "bots";
    const shellClasses = [
        "workspace-shell",
        sidebarCollapsed ? "workspace-shell--sidebar-collapsed" : "",
        effectiveSheetOpen
            ? sheetWide
                ? "workspace-shell--sheet-wide"
                : "workspace-shell--sheet-open"
            : "workspace-shell--sheet-closed",
    ]
        .filter(Boolean)
        .join(" ");

    const changeTheme = (next: ThemeMode) => {
        setTheme(next);
        applyTheme(next);
    };
    const toggleTheme = () => changeTheme(theme === "dark" ? "light" : "dark");
    const toggleSidebar = () => setSidebarCollapsed((p) => !p);
    const openLaunchpadForProject = useStableCallback((projectId?: string) => {
        setLaunchpadProjectId(projectId);
        setActiveView("chat");
        setShowLaunchpad(true);
        setFindOpen(false);
        setMobileSidebarOpen(false);
    });
    const openParallelModal = useStableCallback((projectId?: string) =>
        setModal({ kind: "new-thread", projectId }),
    );
    const openProjectSettings = (projectId: string, subTab: ProjectSettingsSectionId = "general") =>
        setModal({ kind: "project-settings", projectId, subTab });
    const openAddProject = () => setModal({ kind: "palette", view: "add-project" });
    const runSafe =
        <A extends unknown[]>(fn: (...args: A) => Promise<unknown>) =>
        (...args: A) => {
            void safe(fn(...args));
        };
    const runVoid =
        <A extends unknown[]>(fn: (...args: A) => Promise<unknown>) =>
        async (...args: A) => {
            await fn(...args);
        };
    const openSettings = (tab: SettingsTabId) => setModal({ kind: "settings", tab });
    const openSpawnActive = () => {
        if (activeThread) setModal({ kind: "spawn", parentThread: activeThread });
    };
    const togglePin = (th: C.ThreadRecord) => {
        const nextPinned = !(th.pinned || pinnedSet.has(th.id));
        const applyPin = (val: boolean) => {
            setPinnedIds((p) => {
                const nx = val
                    ? p.includes(th.id)
                        ? p
                        : [...p, th.id]
                    : p.filter((id) => id !== th.id);
                savePinnedThreadIds(nx);
                return nx;
            });
            void safe(client.updateThread({ threadId: th.id, pinned: val }));
        };
        applyPin(nextPinned);
        if (!nextPinned)
            pushUndoToast(t('Unpinned "{title}"', { title: th.title }), () => applyPin(true));
    };
    const withUndoThread = (
        threadId: string,
        hide: boolean,
        key: string,
        run: () => Promise<unknown>,
        undo: () => Promise<unknown>,
    ) => {
        if (hide && threadId === activeThreadId) pushClosedThread(threadId);
        void safe(run());
        if (hide)
            pushUndoToast(
                t(key, { title: state.threads[threadId]?.title ?? "thread" }),
                () => void safe(undo()),
            );
    };
    const settleThreadAction = useStableCallback((id: string, unsettle: boolean = false) =>
        withUndoThread(
            id,
            !unsettle,
            'Settled "{title}"',
            () => client.settleThread(id, unsettle),
            () => client.settleThread(id, true),
        ),
    );
    const snoozeThreadAction = useStableCallback((id: string, snoozedUntil: string | null) => {
        const prev = state.threads[id]?.snoozedUntil ?? null;
        withUndoThread(
            id,
            Boolean(snoozedUntil),
            'Snoozed "{title}"',
            () => client.updateThread({ threadId: id, snoozedUntil }),
            () => client.updateThread({ threadId: id, snoozedUntil: prev }),
        );
    });
    const archiveThreadAction = useStableCallback((id: string, archived: boolean = true) =>
        withUndoThread(
            id,
            archived,
            'Archived "{title}"',
            () => client.updateThread({ threadId: id, archived }),
            () => client.updateThread({ threadId: id, archived: false }),
        ),
    );
    const copyPromptLink = useStableCallback(() => {
        const draft = loadThreadDraft(activeThread?.id ?? "launchpad");
        if (typeof window === "undefined") return copyClip(`?draft=${encodeURIComponent(draft)}`);
        const u = new URL(window.location.href);
        u.searchParams.set("draft", draft || "Help me with ");
        copyClip(u.toString());
    });
    const triageIssue = useStableCallback(async () => {
        let summary = `Connection: ${state.connectionState} · Drivers: ${state.drivers.length} · Instances: ${state.instances.length}`;
        try {
            const h = await client.getHealth();
            summary = `Harness daemon health:\n- ok: ${h.ok}\n- version: ${h.version ?? "unknown"}\n- protocol: ${h.protocolVersion ?? "unknown"}\n- controlConnected: ${h.controlConnected ?? state.controlConnected}\n- drivers: ${state.drivers.map((d) => `${d.config.name}(${d.available ? "ready" : "off"})`).join(", ") || "none"}\n- instances: ${state.instances.map((i) => `${i.name}(${i.ready ? "ready" : "off"})`).join(", ") || "none"}\n- activeThreads: ${threads.filter((t) => t.lifecycle === "alive").length}`;
        } catch {
            /* fallback summary */
        }
        await openScratch();
        pushExternalDraft(
            `Please help triage an issue with my workspace/daemon.\n\n\`\`\`\n${summary}\n\`\`\`\n\nObserved issue:\n`,
        );
    });
    const copyThreadLink = (t: C.ThreadRecord) => {
        if (typeof window !== "undefined") {
            const u = new URL(window.location.href);
            u.hash = `thread=${encodeURIComponent(t.id)}`;
            copyClip(u.toString());
        } else copyClip(t.path);
    };
    const copyTranscriptPath = useStableCallback((thread: C.ThreadRecord) => {
        void safe(
            client.exportThreadTranscript(thread.id).then((res) => {
                copyClip(res.path);
                setInfoToast(t("Copied transcript path: {path}", { path: res.path }));
            }),
        );
    });
    const runScript = (s: C.ProjectScriptRecord) => {
        setTerminalOpen(true);
        setPendingScript(s.command);
    };
    const openFile = (path: string, line?: number) => {
        setRequestedFile({ path, line });
        openSheetKind("files");
    };
    const openBotsView = () => {
        closeModal();
        setSheetOpen(false);
        setActiveView("bots");
    };
    const resync = () =>
        state.connectionState === "connected" ? client.resync() : client.connect();
    const forkThread = (
        id: string,
        opts?: {
            fromTurnId?: string;
            sideChat?: boolean;
            initialPrompt?: string;
            prefillDraft?: string;
        },
    ) =>
        void safe(
            client
                .forkThread(
                    id,
                    opts
                        ? {
                              ...(opts.fromTurnId ? { fromTurnId: opts.fromTurnId } : {}),
                              ...(opts.sideChat ? { sideChat: true } : {}),
                          }
                        : undefined,
                )
                .then(async (r) => {
                    const fid = extractId(r, "threadId", "thread");
                    if (!fid) return;
                    selectThread(fid);
                    if (opts?.initialPrompt)
                        await client.sendMessage({
                            threadId: fid,
                            message: opts.initialPrompt,
                            mode: "followUp",
                            executionMode:
                                state.threads[id]?.executionMode ??
                                state.globalSettings.defaultExecutionMode,
                        });
                    else if (opts?.prefillDraft) pushExternalDraft(opts.prefillDraft);
                }),
        );
    const toggleSheet = () =>
        setSheetOpen((prev) => {
            if (!prev) {
                setDetailsOpen(false);
                if (!sheetTabs.length) {
                    const t = makeTab("launcher");
                    setSheetTabs([t]);
                    setActiveSheetTabId(t.id);
                }
            }
            return !prev;
        });
    const settingsModalProps =
        modal.kind === "settings"
            ? { initialTab: modal.tab }
            : modal.kind === "project-settings" && state.projects[modal.projectId]
              ? {
                    initialTab: "projects" as const,
                    initialProjectId: modal.projectId,
                    initialProjectSection: modal.subTab,
                }
              : undefined;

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
                onSelectThread={selectThread}
                onOpenLaunchpad={() => openLaunchpadForProject()}
                onOpenBots={() => {
                    setActiveView("bots");
                    setSheetOpen(false);
                    setMobileSidebarOpen(false);
                }}
                onToggleTheme={toggleTheme}
                onToggleCollapse={toggleSidebar}
                onOpenNewThread={openLaunchpadForProject}
                onOpenParallelModal={openParallelModal}
                onOpenNewProject={openAddProject}
                onOpenProjectSettings={openProjectSettings}
                onDeleteProject={runSafe(client.deleteProject)}
                onOpenSettings={openSettings}
                onTogglePinThread={togglePin}
                onRenameThread={(threadId, title) =>
                    void safe(client.updateThread({ threadId, title }))
                }
                onSpawnSubagent={(parentThread) => setModal({ kind: "spawn", parentThread })}
                onArchiveThread={archiveThreadAction}
                onUnarchiveThread={(threadId) => archiveThreadAction(threadId, false)}
                onSettleThread={settleThreadAction}
                onSnoozeThread={snoozeThreadAction}
                onRegenerateTitle={runSafe(client.regenerateTitle)}
                onDropFilesOnThread={(threadId, files) => {
                    selectThread(threadId);
                    setExternalFiles({ files, nonce: ++extNonceRef.current });
                }}
                onToggleUnread={(threadId, unread) =>
                    void safe(client.updateThread({ threadId, unread }))
                }
                onMoveThreadProject={runSafe(client.moveThreadProject)}
                onCopyThreadLink={copyThreadLink}
                onCopyTranscriptPath={copyTranscriptPath}
                onDeleteThread={runSafe(client.deleteThread)}
                onCopyPath={copyClip}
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
                        channelBindings={mergedBindings}
                        initialSelectedSessionId={selectedBotSessionId}
                        onCreateBotSession={createBotSession}
                        onUpdateThreadBot={(threadId, patch) =>
                            updateThread({ threadId, ...patch }).then(() => undefined)
                        }
                        onUpsertTrigger={runVoid(upsertTrigger)}
                        onDeleteTrigger={(id) => safe(deleteTrigger(id))}
                        onSetTriggerEnabled={(id, en) => safe(setTriggerEnabled(id, en))}
                        onFireTrigger={(id) => safe(fireTrigger(id))}
                        onUpsertChannelBinding={runVoid(upsertChannelBinding)}
                        onDeleteChannelBinding={(id) => safe(deleteChannelBinding(id))}
                        onUpsertBot={runVoid(client.upsertBot)}
                        onDeleteBot={runVoid(client.deleteBot)}
                        onSetBotEnabled={runVoid(client.setBotEnabled)}
                        onTestBot={client.testBot}
                        onSelectThread={selectThread}
                        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
                        onBackToThreads={() => setActiveView("chat")}
                    />
                </Suspense>
            ) : (
                <ThreadAutomationContext.Provider value={automationCtx}>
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
                        terminalWsUrl={termConn.wsUrl}
                        terminalToken={termConn.token}
                        sidebarCollapsed={sidebarCollapsed}
                        detailsOpen={detailsOpen}
                        terminalOpen={terminalOpen}
                        sheetOpen={sheetOpen}
                        pendingScriptCommand={pendingScript}
                        findOpen={findOpen}
                        initialLaunchProjectId={launchpadProjectId}
                        onCloseFind={() => setFindOpen(false)}
                        onSelectThread={selectThread}
                        onSendMessage={(threadId, message, mode, executionMode, attachments) => {
                            void safe(
                                client.sendMessage({
                                    threadId,
                                    message,
                                    mode,
                                    executionMode,
                                    ...(attachments?.length ? { attachments } : {}),
                                }),
                            );
                        }}
                        onLaunchpadSend={launchpadSend}
                        onOpenParallelModal={openParallelModal}
                        onOpenScratchSession={openScratch}
                        onAbortThread={runSafe(client.abortThread)}
                        onRollbackTurn={runSafe(client.rollbackThread)}
                        onEditAndResend={runSafe(client.editAndResend)}
                        onCompactThread={runSafe(client.compactThread)}
                        onClearThread={runSafe(client.clearThread)}
                        onForkThread={forkThread}
                        onSettleThread={settleThreadAction}
                        onSnoozeThread={snoozeThreadAction}
                        onRegenerateTitle={runSafe(client.regenerateTitle)}
                        onLoadOlderItems={(tid, beforeSeq) =>
                            safe(client.loadOlderItems(tid, beforeSeq))
                        }
                        onToggleAutoResume={(threadId, usageLimitAutoResume) =>
                            void safe(client.updateThread({ threadId, usageLimitAutoResume }))
                        }
                        onLoadThreadPorts={(tid) => client.getThreadPorts(tid)}
                        onLoadThreadActivity={(tid) => client.getThreadActivity(tid)}
                        externalDraft={externalDraft}
                        externalFiles={externalFiles}
                        onSelectModel={runSafe(client.switchDriver)}
                        onToggleFavoriteModel={runSafe(client.toggleFavoriteModel)}
                        onRefreshDriverModels={(id) => safe(client.refreshDriverModels(id))}
                        onRefreshDriverUsage={(id) => safe(client.refreshDriverUsage(id))}
                        onChangeReasoningEffort={(threadId, reasoningEffort) =>
                            void safe(client.updateThread({ threadId, reasoningEffort }))
                        }
                        onChangeApprovalProfile={(threadId, approvalProfile) =>
                            void safe(client.updateThread({ threadId, approvalProfile }))
                        }
                        onChangeExecutionMode={(threadId, executionMode) =>
                            void safe(client.updateThread({ threadId, executionMode }))
                        }
                        onSteerQueuedTurn={(threadId, turnId, message) => {
                            void safe(
                                client.cancelQueuedTurn(threadId, turnId).then(() =>
                                    client.sendMessage({
                                        threadId,
                                        message,
                                        mode: "steer",
                                        executionMode:
                                            state.threads[threadId]?.executionMode ??
                                            state.globalSettings.defaultExecutionMode,
                                    }),
                                ),
                            );
                        }}
                        onEditQueuedTurn={runSafe(client.editQueuedTurn)}
                        onCancelQueuedTurn={runSafe(client.cancelQueuedTurn)}
                        onResolveApproval={(p) =>
                            safe(
                                client.resolveApproval(p.approvalId, p.decision, undefined, {
                                    rulePattern: p.rulePattern,
                                    ruleLabel: p.ruleLabel,
                                }),
                            )
                        }
                        onAnswerQuestion={(p) =>
                            safe(
                                p.attachments?.length
                                    ? client.sendCommand({
                                          type: "question.answer",
                                          questionId: p.questionId,
                                          attachments: p.attachments,
                                          ...(p.selectedOptionIds
                                              ? { selectedOptionIds: p.selectedOptionIds }
                                              : {}),
                                          ...(p.answer ? { answer: p.answer } : {}),
                                          ...(p.cancelled ? { cancelled: p.cancelled } : {}),
                                      })
                                    : client.answerQuestion(p.questionId, {
                                          selectedOptionIds: p.selectedOptionIds,
                                          answer: p.answer,
                                          cancelled: p.cancelled,
                                      }),
                            )
                        }
                        onSearchWorkspaceFiles={async (tid, q) =>
                            (await client.listWorkspaceFiles(tid, q, 60)).files
                        }
                        onUploadAttachment={(i) => client.uploadAttachment(i)}
                        onRunTerminalCommand={(tid, cmd) => client.runTerminalCommand(tid, cmd)}
                        onConsumePendingScript={() => setPendingScript(undefined)}
                        onSwitchBranch={async (branch, opts) => {
                            if (!activeThread) return;
                            await client.switchBranch(
                                activeThread.id,
                                branch,
                                opts?.create !== undefined ? { create: opts.create } : {},
                            );
                            refreshDiffAndVcs(activeThread.id);
                        }}
                        onRefreshVcs={() => fetchVcs(activeThread?.id)}
                        onSwitchInstance={(inst) => {
                            if (activeThread && activeThread.target.instance !== inst)
                                cloneThread({
                                    target: { instance: inst, path: activeThread.target.path },
                                });
                        }}
                        onToggleWorktree={(useWorktree) => {
                            if (
                                activeThread &&
                                (activeThread.target.worktree !== undefined) !== useWorktree
                            )
                                cloneThread({ worktree: useWorktree });
                        }}
                        onOpenFile={openFile}
                        onRunCommand={(cmd) => {
                            if (cmd.trim()) {
                                setTerminalOpen(true);
                                setPendingScript(cmd.trim());
                            }
                        }}
                        onResync={resync}
                        onApplyToken={(tok) => {
                            setStoredToken(tok);
                            client.disconnect();
                            client.connect();
                        }}
                        onClearToken={() => {
                            setStoredToken(undefined);
                            client.disconnect();
                            client.connect();
                        }}
                        onOpenSpawnModal={openSpawnActive}
                        onOpenNewProject={openAddProject}
                        onOpenProjectSettings={openProjectSettings}
                        onOpenSettings={openSettings}
                        onOpenCommandPalette={() => setModal({ kind: "palette", view: "root" })}
                        onToggleSidebarCollapse={toggleSidebar}
                        onToggleDetails={() => setDetailsOpen((p) => !p)}
                        onCloseDetails={() => setDetailsOpen(false)}
                        onToggleTerminal={toggleTerminal}
                        onToggleSheet={toggleSheet}
                        onOpenDiffSheet={() => openSheetKind("diff")}
                        onOpenFilesSheet={() => openSheetKind("files")}
                        onOpenBrowserSheet={() => openSheetKind("browser")}
                        onOpenSubagentsSheet={() => openSheetKind("subagents")}
                        onToggleMobileSidebar={() => setMobileSidebarOpen((p) => !p)}
                        onCopyPath={copyClip}
                    />
                </ThreadAutomationContext.Provider>
            )}

            {effectiveSheetOpen && (
                <Suspense fallback={null}>
                    <LazyWorkspaceSheet
                        open={effectiveSheetOpen}
                        tabs={sheetTabs}
                        activeTabId={activeSheetTabId}
                        wide={sheetWide}
                        client={client}
                        activeThread={activeThread}
                        activeProject={activeProject}
                        activeItems={activeDetail?.items}
                        activeTurns={activeDetail?.turns}
                        allThreads={threads}
                        drivers={state.drivers}
                        instances={state.instances}
                        controlConnected={state.controlConnected}
                        diffFiles={effectiveDiffFiles}
                        diffComments={activeDetail?.diffComments ?? []}
                        globalSettings={state.globalSettings}
                        diffIgnoreWhitespace={diffIgnoreWs}
                        onToggleDiffIgnoreWhitespace={(ig) => {
                            setDiffIgnoreWs(ig);
                            setDiffQueryActive(true);
                            if (activeThreadId) fetchDiff(activeThreadId, compareBaseRef, ig, true);
                        }}
                        terminalWsUrl={termConn.wsUrl}
                        terminalToken={termConn.token}
                        vcsBranches={vcsStatus?.branches}
                        compareBaseRef={compareBaseRef}
                        onChangeCompareBaseRef={setCompareBaseRef}
                        sideThreads={sideThreads}
                        onSendSideChat={async (message, sideId) => {
                            if (sideId) {
                                await client.sendMessage({
                                    threadId: sideId,
                                    message,
                                    mode: "followUp",
                                    executionMode:
                                        state.threads[sideId]?.executionMode ??
                                        activeThread?.executionMode ??
                                        state.globalSettings.defaultExecutionMode,
                                });
                                return;
                            }
                            if (!activeThread)
                                throw new Error(t("Select a session to start a side chat."));
                            const cid = extractId(
                                await client.createThread({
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
                                }),
                                "threadId",
                                "thread",
                            );
                            if (cid)
                                await client.sendMessage({
                                    threadId: cid,
                                    message,
                                    mode: "followUp",
                                    executionMode: activeThread.executionMode,
                                });
                        }}
                        onSelectTab={setActiveSheetTabId}
                        onCopyPath={copyClip}
                        onInsertMention={(ref) => pushExternalDraft(`@${ref} `, "append")}
                        onAddLauncherTab={() => {
                            const t = makeTab("launcher");
                            setSheetTabs((p) => [...p, t]);
                            setActiveSheetTabId(t.id);
                        }}
                        onOpenPanelInActiveTab={(kind) =>
                            setSheetTabs((p) =>
                                p.map((t) => (t.id === activeSheetTabId ? { ...t, kind } : t)),
                            )
                        }
                        onCloseTab={(tabId) =>
                            setSheetTabs((prev) => {
                                const next = prev.filter((t) => t.id !== tabId);
                                if (!next.length) {
                                    const f = makeTab("launcher");
                                    setActiveSheetTabId(f.id);
                                    setSheetOpen(false);
                                    return [f];
                                }
                                if (activeSheetTabId === tabId)
                                    setActiveSheetTabId(next[next.length - 1]!.id);
                                return next;
                            })
                        }
                        onToggleWide={() => setSheetWide((p) => !p)}
                        onCloseSheet={() => setSheetOpen(false)}
                        onSelectThread={selectThread}
                        onOpenSpawnModal={openSpawnActive}
                        onOpenNewThread={openLaunchpadForProject}
                        onRefreshDiffAndVcs={refreshDiffAndVcs}
                        onRefreshDiff={(tid) => {
                            void safe(client.refreshDiff(tid));
                            if ((compareBaseRef || diffQueryActive) && tid === activeThreadId)
                                fetchDiff(tid, compareBaseRef, diffIgnoreWs, diffQueryActive);
                        }}
                        onSafe={safe}
                        requestedFilePath={requestedFile?.path}
                        requestedFileLine={requestedFile?.line}
                        onConsumeRequestedFile={() => setRequestedFile(undefined)}
                    />
                </Suspense>
            )}

            {settingsModalProps && (
                <Suspense fallback={null}>
                    <LazySettingsModal
                        open
                        {...settingsModalProps}
                        theme={theme}
                        client={client}
                        state={state}
                        projects={projects}
                        memories={memories}
                        activeThread={activeThread}
                        onClose={closeModal}
                        onChangeTheme={changeTheme}
                        onOpenBotsView={openBotsView}
                        onRunScript={runScript}
                        onSafe={safe}
                        onResync={resync}
                    />
                </Suspense>
            )}

            {modal.kind === "palette" && (
                <Suspense fallback={null}>
                    <LazyCommandPalette
                        open
                        client={client}
                        onSafe={safe}
                        projects={projects}
                        threads={threads}
                        instances={state.instances}
                        activeThread={activeThread}
                        pinnedThreadIds={pinnedSet}
                        initialView={modal.view}
                        onClose={closeModal}
                        onSelectThread={selectThread}
                        onOpenNewThread={openLaunchpadForProject}
                        onOpenProjectSettings={openProjectSettings}
                        onOpenSpawnModal={openSpawnActive}
                        onOpenSettings={openSettings}
                        onToggleTheme={toggleTheme}
                        onToggleThreadDetails={() => setDetailsOpen((p) => !p)}
                        onToggleTerminalDrawer={toggleTerminal}
                        onToggleWorkspaceSheet={toggleSheet}
                        onToggleSidebar={toggleSidebar}
                        onOpenScratchSession={openScratch}
                        onOpenFindInThread={() => {
                            if (activeThread) setFindOpen(true);
                        }}
                        onOpenShortcuts={() => setModal({ kind: "shortcuts" })}
                        onOpenWorkspaceFile={openFile}
                        onTogglePinThread={togglePin}
                        onForkThread={forkThread}
                        onSettleThread={settleThreadAction}
                        onRegenerateTitle={runSafe(client.regenerateTitle)}
                        onCopyPromptLink={copyPromptLink}
                        onTriageIssue={() => void triageIssue()}
                        onReopenClosedThread={reopenClosedThread}
                        hasClosedThread={closedThreadIds.some(
                            (id) => Boolean(state.threads[id]) && id !== activeThreadId,
                        )}
                        onCopyPath={copyClip}
                        onCopyThreadLink={copyThreadLink}
                        onCopyTranscriptPath={copyTranscriptPath}
                    />
                </Suspense>
            )}

            {modal.kind === "shortcuts" && (
                <Suspense fallback={null}>
                    <LazyShortcutsModal open onClose={closeModal} />
                </Suspense>
            )}

            {modal.kind === "new-thread" && (
                <Suspense fallback={null}>
                    <LazyNewThreadModal
                        open
                        projects={projects}
                        drivers={state.drivers}
                        globalSettings={state.globalSettings}
                        initialProjectId={modal.projectId}
                        onOpenScratchSession={openScratch}
                        onClose={closeModal}
                        onSubmit={async (i) => {
                            const parallel =
                                i.parallelTargets && i.parallelTargets.length >= 2
                                    ? i.parallelTargets
                                    : undefined;
                            const groupId = parallel ? `grp-${Date.now().toString(36)}` : undefined;
                            const groupName = parallel
                                ? i.title || "Parallel Comparison"
                                : undefined;
                            const specs = parallel
                                ? parallel.map((t) => ({
                                      title: i.title ? `${i.title} (${t.label})` : t.label,
                                      driverInstanceId: t.driverInstanceId,
                                      model: t.model,
                                      worktree: true,
                                  }))
                                : [
                                      {
                                          title: i.title,
                                          driverInstanceId:
                                              i.driverInstanceId ??
                                              pickBestDefaultDriver(state.drivers)?.config.id,
                                          model: i.model,
                                          worktree: i.worktree,
                                      },
                                  ];
                            let firstTid: string | undefined;
                            for (const s of specs) {
                                const tid = extractId(
                                    await client.createThread({
                                        projectId: i.projectId,
                                        approvalProfile: i.approvalProfile,
                                        executionMode: i.executionMode,
                                        origin: "user",
                                        ...(groupId ? { groupId, groupName } : {}),
                                        ...s,
                                    }),
                                    "threadId",
                                    "thread",
                                );
                                firstTid ??= tid;
                            }
                            if (firstTid) selectThread(firstTid);
                        }}
                    />
                </Suspense>
            )}

            {modal.kind === "spawn" && (
                <Suspense fallback={null}>
                    <LazySpawnChildModal
                        open
                        parentThread={modal.parentThread}
                        drivers={state.drivers}
                        onClose={closeModal}
                        onSubmit={async (i) => {
                            const tid = extractId(
                                await client.createThread({
                                    projectId: i.parentThread.projectId,
                                    sid: i.parentThread.sid,
                                    parentThreadId: i.parentThread.id,
                                    name: i.name,
                                    title: i.name,
                                    origin: "user",
                                    driverInstanceId: i.driverInstanceId,
                                    executionMode: i.executionMode,
                                    worktree: i.worktree,
                                }),
                                "threadId",
                                "thread",
                            );
                            if (tid) {
                                selectThread(tid);
                                if (i.task)
                                    await client.sendMessage({
                                        threadId: tid,
                                        message: i.task,
                                        mode: "followUp",
                                        executionMode: i.executionMode,
                                    });
                            }
                        }}
                    />
                </Suspense>
            )}

            {infoToast && (
                <div className="toast-undo" role="status" data-testid="info-toast">
                    <span
                        className="mono"
                        dir="ltr"
                        style={{
                            maxWidth: 420,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                        }}
                    >
                        {infoToast}
                    </span>
                    <IconBtn
                        label={t("Dismiss")}
                        title={t("Dismiss")}
                        onClick={() => setInfoToast(undefined)}
                    >
                        <XIcon size={12} />
                    </IconBtn>
                </div>
            )}
            {undoToast && (
                <div className="toast-undo" role="status" data-testid="undo-toast">
                    <span>{undoToast.message}</span>
                    <Btn size="xs" variant="secondary" onClick={runUndoToast}>
                        {t("Undo")}
                    </Btn>
                    <IconBtn
                        label={t("Dismiss undo")}
                        title={t("Dismiss")}
                        onClick={() => setUndoToast(undefined)}
                    >
                        <XIcon size={12} />
                    </IconBtn>
                </div>
            )}
            {errorToast && (
                <div className="toast-error" role="alert">
                    <span style={{ flex: 1 }}>{errorToast}</span>
                    <IconBtn
                        label={t("Dismiss error")}
                        title={t("Dismiss")}
                        onClick={() => setErrorToast(undefined)}
                    >
                        <XIcon size={13} />
                    </IconBtn>
                </div>
            )}
        </div>
    );
}

export function App(props: AppProps) {
    return (
        <RenderErrorBoundary>
            <HarnessWorkspace {...props} />
        </RenderErrorBoundary>
    );
}
