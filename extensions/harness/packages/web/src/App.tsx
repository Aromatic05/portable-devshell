import { selectActiveSession, selectSessionSheet } from "@portable-devshell/harness-client-runtime";
import {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useRef,
    useState,
    type PointerEvent as ReactPointerEvent,
} from "react";

import { ChatView } from "./components/chat/ChatView.js";
import { Sidebar } from "./components/sidebar/Sidebar.js";
import { ToastStack } from "./components/ui/Primitives.js";
import { RenderErrorBoundary } from "./components/ui/RenderErrorBoundary.js";
import {
    HarnessProvider,
    useHarness,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
} from "./context/HarnessContext.js";
import { clamp } from "./lib/format.js";
import shellStyles from "./styles/Shell.module.css";

const BotConfigModal = lazy(() =>
    import("./components/bots/BotConfigModal.js").then((m) => ({ default: m.BotConfigModal })),
);
const BotsView = lazy(() =>
    import("./components/bots/BotsView.js").then((m) => ({ default: m.BotsView })),
);
const FleetBoardView = lazy(() =>
    import("./components/fleet/FleetBoardView.js").then((m) => ({ default: m.FleetBoardView })),
);
const WorkspaceSheet = lazy(() =>
    import("./components/inspector/WorkspaceSheet.js").then((m) => ({
        default: m.WorkspaceSheet,
    })),
);
const CommandPalette = lazy(() =>
    import("./components/overlays/CommandPalette.js").then((m) => ({
        default: m.CommandPalette,
    })),
);
const NewThreadModal = lazy(() =>
    import("./components/overlays/NewThreadModal.js").then((m) => ({
        default: m.NewThreadModal,
    })),
);
const SettingsModal = lazy(() =>
    import("./components/overlays/SettingsModal.js").then((m) => ({
        default: m.SettingsModal,
    })),
);
const ShortcutsModal = lazy(() =>
    import("./components/overlays/ShortcutsModal.js").then((m) => ({
        default: m.ShortcutsModal,
    })),
);

interface ShellUiState {
    readonly sidebarOpen: boolean;
    readonly sidebarWidth: number;
    readonly resizingSide: "sidebar" | "sheet" | "terminal" | null;
    readonly findOpen: boolean;
    readonly terminalOpen: boolean;
    readonly terminalHeight: number;
}

const RESERVED_SEGMENTS = new Set(["api", "assets", "ws", "rpc", "terminal", "index.html"]);

function parseBrowserRoute(basePath: string): {
    readonly view?: "bots" | "fleet" | "chat";
    readonly sessionId?: string;
    readonly threadId?: string;
} {
    if (typeof window === "undefined") return {};
    const qs = new URLSearchParams(window.location.search);
    const qView = qs.get("view");
    if (qView === "bots" || qView === "fleet") return { view: qView };
    const qSess = qs.get("session")?.trim();
    const qThr = qs.get("thread")?.trim();
    if (qSess || qThr)
        return {
            view: "chat",
            ...(qSess ? { sessionId: qSess } : {}),
            ...(qThr ? { threadId: qThr } : {}),
        };
    const rel =
        basePath && window.location.pathname.startsWith(basePath)
            ? window.location.pathname.slice(basePath.length)
            : window.location.pathname;
    const segs = rel
        .split("/")
        .filter(Boolean)
        .map((x) => {
            try {
                return decodeURIComponent(x);
            } catch {
                return x;
            }
        });
    if (segs[0] === "bots" || segs[0] === "fleet") return { view: segs[0] };
    if (segs.length >= 2 && !RESERVED_SEGMENTS.has(segs[0]!))
        return { view: "chat", threadId: segs[1] };
    return {};
}

function projectSlug(name: string, id: string): string {
    return (
        name
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, "-")
            .replace(/^-+|-+$/gu, "") || id.slice(0, 8)
    );
}

function createInitialShellState(): ShellUiState {
    const isDesktop = typeof window === "undefined" ? true : window.innerWidth > 960;
    return {
        sidebarOpen: isDesktop,
        sidebarWidth: 268,
        resizingSide: null,
        findOpen: false,
        terminalOpen: false,
        terminalHeight: 240,
    };
}

function HarnessToasts() {
    const { toasts, dismissToast } = useHarness();
    return <ToastStack toasts={toasts} onDismiss={dismissToast} />;
}

function AppShell() {
    const { client, endpoint, openSettings, openNewThread } = useHarnessClient();
    const { route, overlay, botsIntent, activeSessionId, activeSheet, chatWidth } =
        useHarnessSelector(
            (s) => {
                const activeSession = selectActiveSession(s);
                const sheet = activeSession ? selectSessionSheet(s, activeSession.id) : undefined;
                return {
                    route: s.ui.route,
                    overlay: s.ui.overlay,
                    botsIntent: s.ui.botsIntent,
                    activeSessionId: activeSession?.id,
                    activeSheet: sheet,
                    chatWidth: s.server.settings.chatWidth ?? "comfortable",
                };
            },
            (a, b) =>
                a.route.view === b.route.view &&
                a.route.sessionId === b.route.sessionId &&
                a.route.threadId === b.route.threadId &&
                a.overlay === b.overlay &&
                a.botsIntent === b.botsIntent &&
                a.activeSessionId === b.activeSessionId &&
                a.chatWidth === b.chatWidth &&
                a.activeSheet?.open === b.activeSheet?.open &&
                a.activeSheet?.activeTab === b.activeSheet?.activeTab &&
                a.activeSheet?.wide === b.activeSheet?.wide &&
                a.activeSheet?.widthPx === b.activeSheet?.widthPx,
        );
    const { t } = useI18n();
    const [shell, setShell] = useState<ShellUiState>(createInitialShellState);

    const didAutoSelectRef = useRef(false);
    const initialUrlRouteRef = useRef(parseBrowserRoute(endpoint.basePath));
    const swipeRef = useRef<{
        readonly x: number;
        readonly y: number;
        readonly edge: boolean;
    } | null>(null);

    const sheetOpen = Boolean(activeSessionId && activeSheet?.open && route.view === "chat");

    // Restore initial URL route or auto-select first alive session ONCE on bootstrap
    useEffect(() => {
        const trySelect = () => {
            if (didAutoSelectRef.current) return true;
            const s = client.store.getState();
            const want = initialUrlRouteRef.current;
            if (want.view === "bots" || want.view === "fleet") {
                didAutoSelectRef.current = true;
                client.navigate({ view: want.view });
                return true;
            }
            if (s.ui.route.sessionId) {
                didAutoSelectRef.current = true;
                return true;
            }
            const allSessions = Object.values(s.server.sessions);
            if (allSessions.length === 0) return false;
            const refId = want.threadId ?? want.sessionId;
            if (refId) {
                const byThread = s.server.threads[refId];
                const bySess =
                    s.server.sessions[want.sessionId ?? refId] ??
                    (byThread ? s.server.sessions[byThread.sessionId] : undefined);
                if (bySess) {
                    didAutoSelectRef.current = true;
                    const tid =
                        (want.threadId && s.server.threads[want.threadId]?.id) ??
                        byThread?.id ??
                        bySess.activeThreadId;
                    client.navigate({
                        view: "chat",
                        sessionId: bySess.id,
                        ...(tid ? { threadId: tid } : {}),
                    });
                    return true;
                }
            }
            const first = allSessions
                .filter((sess) => sess.lifecycle === "alive")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
            if (!first) return false;
            didAutoSelectRef.current = true;
            client.navigate({
                view: s.ui.route.view,
                sessionId: first.id,
                ...(first.activeThreadId ? { threadId: first.activeThreadId } : {}),
            });
            return true;
        };
        if (trySelect()) return undefined;
        const unsub = client.store.subscribe(() => {
            if (trySelect()) unsub();
        });
        return unsub;
    }, [client]);

    // Sync browser URL and support browser Back/Forward cleanly between /bots, /fleet, and chats
    const isPopstateRef = useRef(false);
    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onPopState = () => {
            const want = parseBrowserRoute(endpoint.basePath);
            const s = client.store.getState();
            let nextRoute: {
                readonly view: "bots" | "fleet" | "chat";
                readonly sessionId?: string;
                readonly threadId?: string;
            } = { view: "chat" };
            if (want.view === "bots") {
                nextRoute = { view: "bots" };
            } else if (want.view === "fleet") {
                nextRoute = { view: "fleet" };
            } else {
                const refId = want.threadId ?? want.sessionId;
                if (refId) {
                    const byThread = s.server.threads[refId];
                    const bySess =
                        s.server.sessions[want.sessionId ?? refId] ??
                        (byThread ? s.server.sessions[byThread.sessionId] : undefined);
                    if (bySess) {
                        const tid =
                            (want.threadId && s.server.threads[want.threadId]?.id) ??
                            byThread?.id ??
                            bySess.activeThreadId;
                        nextRoute = {
                            view: "chat",
                            sessionId: bySess.id,
                            ...(tid ? { threadId: tid } : {}),
                        };
                    }
                }
            }
            const curRoute = s.ui.route;
            const changed =
                curRoute.view !== nextRoute.view ||
                curRoute.sessionId !== nextRoute.sessionId ||
                curRoute.threadId !== nextRoute.threadId;
            if (changed) {
                isPopstateRef.current = true;
                client.navigate(nextRoute);
            } else {
                prevUrlRef.current = `${window.location.pathname}${window.location.search}`;
            }
        };
        window.addEventListener("popstate", onPopState);
        return () => window.removeEventListener("popstate", onPopState);
    }, [client, endpoint.basePath]);

    const prevUrlRef = useRef<string | null>(null);
    useEffect(() => {
        if (typeof window === "undefined" || !didAutoSelectRef.current) return;
        const basePath = endpoint.basePath;
        const usePathRoutes = /\/extensions\/harness$/u.test(basePath);
        const s = client.store.getState();
        const qs = new URLSearchParams();
        if (endpoint.token) qs.set("token", endpoint.token);
        let pathname = window.location.pathname;
        if (route.view === "bots" || route.view === "fleet") {
            if (usePathRoutes) pathname = `${basePath}/${route.view}`;
            else qs.set("view", route.view);
        } else if (route.sessionId) {
            const sess = s.server.sessions[route.sessionId];
            const proj = sess ? s.server.projects[sess.projectId] : undefined;
            const tid = route.threadId ?? sess?.activeThreadId ?? route.sessionId;
            if (usePathRoutes) {
                const slug = proj ? projectSlug(proj.name, proj.id) : "p";
                pathname = `${basePath}/${encodeURIComponent(slug)}/${encodeURIComponent(tid)}`;
            } else {
                qs.set("session", route.sessionId);
                if (route.threadId && route.threadId !== sess?.activeThreadId)
                    qs.set("thread", route.threadId);
            }
        } else if (usePathRoutes) {
            pathname = basePath;
        }
        const search = qs.toString();
        const nextUrl = search ? `${pathname}?${search}` : pathname;
        const cur = `${window.location.pathname}${window.location.search}`;
        if (isPopstateRef.current) {
            isPopstateRef.current = false;
            prevUrlRef.current = cur;
            return;
        }
        if (cur !== nextUrl) {
            if (prevUrlRef.current === null) {
                window.history.replaceState(null, "", nextUrl);
            } else {
                window.history.pushState(null, "", nextUrl);
            }
        }
        prevUrlRef.current = nextUrl;
    }, [client, endpoint.basePath, endpoint.token, route.view, route.sessionId, route.threadId]);

    // Global keyboard shortcuts (IME & defaultPrevented safe)
    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const mql = window.matchMedia("(max-width: 960px)");
        const onChange = (e: MediaQueryListEvent) => {
            if (e.matches)
                setShell((prev) => (prev.sidebarOpen ? { ...prev, sidebarOpen: false } : prev));
        };
        mql.addEventListener("change", onChange);
        return () => mql.removeEventListener("change", onChange);
    }, []);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            const mod = e.metaKey || e.ctrlKey;
            const key = e.key.toLowerCase();
            if (e.ctrlKey && e.altKey && key === "n") {
                e.preventDefault();
                openNewThread({ mode: "session" });
            } else if (mod && !e.altKey && !e.shiftKey && key === "k") {
                e.preventDefault();
                client.setOverlay(overlay === "palette" ? "none" : "palette");
            } else if (overlay === "none" && mod && !e.altKey && !e.shiftKey && key === "f") {
                if (route.view === "chat" && activeSessionId) {
                    e.preventDefault();
                    setShell((prev) => ({ ...prev, findOpen: true }));
                }
            } else if (overlay === "none" && mod && !e.altKey && !e.shiftKey && key === "b") {
                e.preventDefault();
                setShell((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen }));
            } else if (
                overlay === "none" &&
                mod &&
                !e.altKey &&
                !e.shiftKey &&
                (key === "j" || e.key === "`")
            ) {
                if (route.view === "chat" && activeSessionId) {
                    e.preventDefault();
                    setShell((prev) => ({ ...prev, terminalOpen: !prev.terminalOpen }));
                }
            } else if (overlay === "none" && mod && e.shiftKey && !e.altKey && key === "e") {
                if (route.view === "chat" && activeSessionId) {
                    e.preventDefault();
                    if (activeSheet?.open) {
                        client.setSheetState(activeSessionId, { open: false });
                    } else {
                        client.openSheetPanel(activeSessionId, activeSheet?.activeTab ?? "files");
                    }
                }
            } else if (mod && !e.altKey && e.key === ",") {
                e.preventDefault();
                if (overlay === "settings") client.setOverlay("none");
                else openSettings("general");
            } else if (mod && !e.altKey && e.key === "/") {
                e.preventDefault();
                client.setOverlay(overlay === "shortcuts" ? "none" : "shortcuts");
            } else if (!mod && !e.altKey && e.key === "?") {
                const el = e.target as HTMLElement | null;
                if (
                    el &&
                    (/^(?:INPUT|TEXTAREA|SELECT)$/u.test(el.tagName) ||
                        el.isContentEditable ||
                        el.closest(".xterm"))
                )
                    return;
                e.preventDefault();
                client.setOverlay(overlay === "shortcuts" ? "none" : "shortcuts");
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [client, openNewThread, openSettings, activeSessionId, activeSheet, overlay, route.view]);

    // Mobile touch swipe gestures: left-edge <= 28px swipe right opens sidebar; swipe left closes
    useEffect(() => {
        if (typeof window === "undefined") return undefined;
        const onTouchStart = (e: TouchEvent) => {
            if (window.innerWidth > 960 || e.touches.length !== 1) return;
            const touch = e.touches[0]!;
            const edge = touch.clientX <= 28;
            if (edge || shell.sidebarOpen) {
                swipeRef.current = { x: touch.clientX, y: touch.clientY, edge };
            }
        };
        const onTouchEnd = (e: TouchEvent) => {
            const start = swipeRef.current;
            swipeRef.current = null;
            if (!start || window.innerWidth > 960 || e.changedTouches.length !== 1) return;
            const touch = e.changedTouches[0]!;
            if (Math.abs(touch.clientY - start.y) > 48) return;
            const dx = touch.clientX - start.x;
            if (!shell.sidebarOpen && start.edge && dx >= 48) {
                setShell((prev) => ({ ...prev, sidebarOpen: true }));
            } else if (shell.sidebarOpen && dx <= -48) {
                setShell((prev) => ({ ...prev, sidebarOpen: false }));
            }
        };
        window.addEventListener("touchstart", onTouchStart, { passive: true });
        window.addEventListener("touchend", onTouchEnd, { passive: true });
        return () => {
            window.removeEventListener("touchstart", onTouchStart);
            window.removeEventListener("touchend", onTouchEnd);
        };
    }, [shell.sidebarOpen]);

    // Smooth viewport-clamped resize splitters
    const startResize = useCallback(
        (kind: "sidebar" | "sheet" | "terminal", e: ReactPointerEvent) => {
            e.preventDefault();
            setShell((prev) => ({ ...prev, resizingSide: kind }));
            const onMove = (ev: PointerEvent) => {
                if (kind === "sidebar") {
                    const sidebarWidth = clamp(
                        ev.clientX,
                        210,
                        Math.min(420, window.innerWidth * 0.4),
                    );
                    setShell((prev) => ({ ...prev, sidebarWidth }));
                } else if (kind === "terminal") {
                    const terminalHeight = Math.round(
                        clamp(
                            window.innerHeight - ev.clientY,
                            130,
                            Math.min(540, window.innerHeight * 0.65),
                        ),
                    );
                    setShell((prev) => ({ ...prev, terminalHeight }));
                } else if (activeSessionId) {
                    client.setSheetState(activeSessionId, {
                        widthPx: clamp(
                            window.innerWidth - ev.clientX,
                            300,
                            Math.min(760, window.innerWidth * 0.6),
                        ),
                    });
                }
            };
            const onUp = () => {
                setShell((prev) => ({ ...prev, resizingSide: null }));
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        },
        [client, activeSessionId],
    );

    const clampedSheetWidth = activeSheet
        ? clamp(
              activeSheet.wide ? Math.max(activeSheet.widthPx, 640) : activeSheet.widthPx,
              300,
              typeof window === "undefined" ? 720 : Math.min(820, window.innerWidth * 0.65),
          )
        : 440;

    const closeSidebar = useCallback(
        () => setShell((prev) => ({ ...prev, sidebarOpen: false })),
        [],
    );
    const toggleSidebar = useCallback(
        () => setShell((prev) => ({ ...prev, sidebarOpen: !prev.sidebarOpen })),
        [],
    );
    const toggleTerminal = useCallback(
        () => setShell((prev) => ({ ...prev, terminalOpen: !prev.terminalOpen })),
        [],
    );
    const openTerminal = useCallback(
        () => setShell((prev) => (prev.terminalOpen ? prev : { ...prev, terminalOpen: true })),
        [],
    );
    const startTerminalResize = useCallback(
        (e: ReactPointerEvent) => startResize("terminal", e),
        [startResize],
    );
    const closeOverlay = useCallback(() => client.setOverlay("none"), [client]);

    return (
        <div className={shellStyles.shell} data-chat-width={chatWidth}>
            {(shell.sidebarOpen || sheetOpen) && (
                <div
                    className={shellStyles.drawerBackdrop}
                    onClick={() => {
                        if (sheetOpen && activeSessionId) {
                            client.setSheetState(activeSessionId, { open: false });
                        } else {
                            closeSidebar();
                        }
                    }}
                />
            )}

            {shell.sidebarOpen && (
                <>
                    <div className={shellStyles.sidebarWrap} style={{ width: shell.sidebarWidth }}>
                        <Sidebar onCollapse={closeSidebar} onCloseMobile={closeSidebar} />
                    </div>
                    <div
                        className={`${shellStyles.resizer}${shell.resizingSide === "sidebar" ? ` ${shellStyles.resizerActive}` : ""}`}
                        onPointerDown={(e) => startResize("sidebar", e)}
                        role="separator"
                        aria-orientation="vertical"
                    />
                </>
            )}

            <main className={shellStyles.mainWrap}>
                <RenderErrorBoundary fallbackTitle={t("Main View Error")}>
                    {route.view === "bots" ? (
                        <Suspense fallback={null}>
                            <BotsView
                                sidebarOpen={shell.sidebarOpen}
                                onToggleSidebar={toggleSidebar}
                            />
                        </Suspense>
                    ) : route.view === "fleet" ? (
                        <Suspense fallback={null}>
                            <FleetBoardView
                                sidebarOpen={shell.sidebarOpen}
                                onToggleSidebar={toggleSidebar}
                            />
                        </Suspense>
                    ) : (
                        <ChatView
                            sidebarOpen={shell.sidebarOpen}
                            onToggleSidebar={toggleSidebar}
                            findOpen={shell.findOpen}
                            onSetFindOpen={(findOpen) =>
                                setShell((prev) => ({ ...prev, findOpen }))
                            }
                            terminalOpen={shell.terminalOpen}
                            terminalHeight={shell.terminalHeight}
                            onToggleTerminal={toggleTerminal}
                            onOpenTerminal={openTerminal}
                            onStartTerminalResize={startTerminalResize}
                        />
                    )}
                </RenderErrorBoundary>
            </main>

            {sheetOpen && activeSessionId && (
                <>
                    <div
                        className={`${shellStyles.resizer}${shell.resizingSide === "sheet" ? ` ${shellStyles.resizerActive}` : ""}`}
                        onPointerDown={(e) => startResize("sheet", e)}
                        role="separator"
                        aria-orientation="vertical"
                    />
                    <div className={shellStyles.sheetWrap} style={{ width: clampedSheetWidth }}>
                        <RenderErrorBoundary fallbackTitle={t("Workspace Sheet Error")}>
                            <Suspense fallback={null}>
                                <WorkspaceSheet key={activeSessionId} sessionId={activeSessionId} />
                            </Suspense>
                        </RenderErrorBoundary>
                    </div>
                </>
            )}

            <Suspense fallback={null}>
                {overlay === "settings" && <SettingsModal onClose={closeOverlay} />}
                {botsIntent && (
                    <BotConfigModal
                        intent={botsIntent}
                        onClose={() => client.setBotsIntent(undefined)}
                    />
                )}
                {overlay === "palette" && <CommandPalette onClose={closeOverlay} />}
                {overlay === "shortcuts" && <ShortcutsModal onClose={closeOverlay} />}
                {overlay === "new_thread" && <NewThreadModal onClose={closeOverlay} />}
            </Suspense>

            <HarnessToasts />
        </div>
    );
}

export function App() {
    return (
        <HarnessProvider>
            <AppShell />
        </HarnessProvider>
    );
}
