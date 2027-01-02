import {
    selectPendingInteractionsForSession,
    selectSessionSheet,
    selectSessionWorkspace,
    selectThreadPath,
} from "@portable-devshell/harness-client-runtime";
import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import chatStyles from "../../styles/Chat.module.css";
import shellStyles from "../../styles/Shell.module.css";
import { InboxPopover } from "../sidebar/InboxPopover.js";
import {
    ArrowLeftIcon,
    BotIcon,
    ChevronLeftIcon,
    CommandIcon,
    FolderIcon,
    LayersIcon,
    ListDetailsIcon,
    MoreVerticalIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    SettingsIcon,
    ShieldAlertIcon,
} from "../ui/Icons.js";
import { Btn, IconBtn, Monogram } from "../ui/Primitives.js";

const CONN_LABELS: Readonly<Record<Exclude<ConnectionState, "connected">, string>> = {
    reconnecting: "Reconnecting...",
    connecting: "Connecting...",
    disconnected: "Disconnected · Reconnect",
};

export function ConnectionStatusPill({
    connectionState,
    onReconnect,
}: {
    readonly connectionState: ConnectionState;
    readonly onReconnect: () => void;
}) {
    const { t } = useI18n();
    if (connectionState === "connected") return null;
    const active = connectionState === "reconnecting" || connectionState === "connecting";
    return (
        <button
            type="button"
            className={`${shellStyles.connPill} ${active ? shellStyles.connPillReconnecting : shellStyles.connPillDisconnected}`}
            role="status"
            aria-live="polite"
            data-testid="connection-status-pill"
            onClick={onReconnect}
        >
            <span
                className={`${shellStyles.connDot}${active ? ` ${shellStyles.connDotPulse}` : ""}`}
                aria-hidden="true"
            />
            <span>{t(CONN_LABELS[connectionState] ?? "Disconnected · Reconnect")}</span>
        </button>
    );
}

export interface ChatHeaderProps {
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly sidebarOpen: boolean;
    readonly onToggleSidebar: () => void;
    readonly terminalOpen?: boolean;
    readonly onToggleTerminal?: () => void;
}

export function ChatHeader({
    sessionId,
    threadId,
    sidebarOpen,
    onToggleSidebar,
    terminalOpen: terminalOpenProp,
    onToggleTerminal,
}: ChatHeaderProps) {
    const { client, openSettings } = useHarnessClient();
    const {
        sessId,
        sessionTitle,
        sessionMemoryScopeId,
        sessionActiveThreadId,
        thrId,
        threadStatus,
        threadBadgeLabel,
        workspacePath,
        projectId,
        projectName,
        projectIsScratch,
        projectInstance,
        channelRevision,
        sheetOpen,
        sheetActiveTab,
        diffCount,
        detailsOpen,
        inboxOpen,
        sessionPendingCount,
        totalPending,
        hasInboxAttention,
        connState,
    } = useHarnessSelector((state) => {
        const sess = sessionId ? state.server.sessions[sessionId] : undefined;
        const thr = threadId ? state.server.threads[threadId] : undefined;
        const proj = sess ? state.server.projects[sess.projectId] : undefined;
        const sheet = sess ? selectSessionSheet(state, sess.id) : undefined;
        const ws = sess ? selectSessionWorkspace(state, sess.id) : undefined;
        const totPend = Object.values(state.server.pendingInteractions).filter(
            (i) => i.status === "pending",
        ).length;
        return {
            sessId: sess?.id,
            sessionTitle: sess?.title ?? "",
            sessionMemoryScopeId: sess?.memoryScopeId,
            sessionActiveThreadId: sess?.activeThreadId,
            thrId: thr?.id,
            threadStatus: thr?.status,
            threadBadgeLabel: thr
                ? thr.displayName || selectThreadPath(state, thr.id) || thr.segment
                : undefined,
            workspacePath: thr?.workspaceOverride?.path ?? proj?.path ?? "",
            projectId: proj?.id,
            projectName: proj?.name,
            projectIsScratch: Boolean(proj?.isScratch),
            projectInstance: proj?.instance,
            channelRevision: state.server.channelRevision,
            sheetOpen: Boolean(sheet?.open),
            sheetActiveTab: sheet?.activeTab,
            diffCount: ws?.diff.files.length ?? 0,
            detailsOpen: state.ui.overlay === "session_details",
            inboxOpen: state.ui.overlay === "inbox",
            sessionPendingCount: sess
                ? selectPendingInteractionsForSession(state, sess.id).length
                : 0,
            totalPending: totPend,
            hasInboxAttention:
                totPend > 0 ||
                Object.values(state.server.inbox).some((inb) => inb.unread) ||
                Object.values(state.server.threads).some((th) => th.status === "failed"),
            connState: state.server.connectionState,
        };
    }, shallowEqual);
    const { t } = useI18n();
    const runAction = useRunAction();
    const mobileDetailsRef = useRef<HTMLDetailsElement | null>(null);
    const mobileMoreBtnRef = useRef<HTMLElement | null>(null);
    const settingsDetailsRef = useRef<HTMLDetailsElement | null>(null);

    const closeMobileMenu = () => {
        if (mobileDetailsRef.current) mobileDetailsRef.current.open = false;
    };
    const closeSettingsMenu = () => {
        if (settingsDetailsRef.current) settingsDetailsRef.current.open = false;
    };

    useEffect(() => {
        closeMobileMenu();
        closeSettingsMenu();
    }, [sessionId, threadId]);

    useEffect(() => {
        const onDown = (e: MouseEvent) => {
            const target = e.target as Node | null;
            const det = mobileDetailsRef.current;
            if (det?.open && !det.contains(target)) det.open = false;
            const sDet = settingsDetailsRef.current;
            if (sDet?.open && !sDet.contains(target)) sDet.open = false;
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                if (mobileDetailsRef.current?.open) {
                    e.preventDefault();
                    mobileDetailsRef.current.open = false;
                }
                if (settingsDetailsRef.current?.open) {
                    e.preventDefault();
                    settingsDetailsRef.current.open = false;
                }
            }
        };
        window.addEventListener("mousedown", onDown);
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("mousedown", onDown);
            window.removeEventListener("keydown", onKey);
        };
    }, []);

    const isRunning = threadStatus === "running";
    const isSubagentView = Boolean(sessId && thrId && thrId !== sessionActiveThreadId);
    const reconnect = () => client.connect();

    // Desktop hides hamburger via Shell.module.css; mobile shows ONLY `<` back button.
    const sidebarBtns = (
        <>
            <IconBtn
                label={t("Open sidebar")}
                className={`${shellStyles.topbarMobileOnly} ${shellStyles.topbarSidebarBtn}`}
                onClick={onToggleSidebar}
            >
                <ChevronLeftIcon size={17} className={shellStyles.topbarBackIcon} />
            </IconBtn>
            {!sidebarOpen && (
                <IconBtn
                    label={t("Expand sidebar")}
                    className={shellStyles.topbarDesktopOnly}
                    onClick={onToggleSidebar}
                >
                    <PanelLeftIcon size={16} />
                </IconBtn>
            )}
        </>
    );

    const inboxEl = (
        <InboxPopover
            open={inboxOpen}
            onOpenChange={(next) => client.setOverlay(next ? "inbox" : "none")}
            activeSessionId={sessId}
            className={shellStyles.topbarDesktopInbox}
            fallbackAnchorRef={mobileMoreBtnRef}
        />
    );

    const [botBindingCount, setBotBindingCount] = useState(0);
    useEffect(() => {
        if (!sessId) {
            setBotBindingCount(0);
            return;
        }
        let alive = true;
        void client.channels
            .listBindings({ sessionId: sessId })
            .then((list) => {
                if (alive) setBotBindingCount(list.filter((b) => b.enabled).length);
            })
            .catch(() => {
                if (alive) setBotBindingCount(0);
            });
        return () => {
            alive = false;
        };
    }, [client, sessId, channelRevision]);

    // Launchpad header (no active session) — ALWAYS shows right-side WorkspaceSheet toggle!
    if (!sessId || !thrId) {
        const openLaunchpadSheet = () => {
            const latest = Object.values(client.store.getState().server.sessions)
                .filter((s) => s.lifecycle === "alive")
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
            if (latest) {
                client.navigate({
                    view: "chat",
                    sessionId: latest.id,
                    ...(latest.activeThreadId ? { threadId: latest.activeThreadId } : {}),
                });
                client.openSheetPanel(latest.id, "diff");
                return;
            }
            void runAction(async () => {
                const scratch = await client.projects.openScratch();
                const created = await client.sessions.create({ projectId: scratch.id });
                client.navigate({
                    view: "chat",
                    sessionId: created.session.id,
                    threadId: created.thread.id,
                });
                client.openSheetPanel(created.session.id, "files");
            });
        };

        return (
            <header className={shellStyles.topbar}>
                <div className={shellStyles.topbarLeft}>
                    {sidebarBtns}
                    <span className={shellStyles.topbarThreadTitle}>{t("New Session")}</span>
                    <ConnectionStatusPill connectionState={connState} onReconnect={reconnect} />
                </div>
                <div className={shellStyles.topbarRight}>
                    {inboxEl}
                    <IconBtn
                        label={t("Command palette")}
                        title={t("Command palette (⌘K)")}
                        onClick={() => client.setOverlay("palette")}
                    >
                        <CommandIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle workspace sheet")}
                        title={t("Workspace sheet (Diff, Files, Tools)")}
                        className={shellStyles.topbarContextBtn}
                        onClick={openLaunchpadSheet}
                    >
                        <PanelRightIcon size={15} />
                    </IconBtn>
                </div>
            </header>
        );
    }

    const projName = projectName ?? t("Workspace");
    const terminalOpen = onToggleTerminal
        ? Boolean(terminalOpenProp)
        : Boolean(sheetOpen && sheetActiveTab === "terminal");
    const sheetActivityCount = diffCount + sessionPendingCount;

    const toggleDetails = () => client.setOverlay(detailsOpen ? "none" : "session_details");
    const toggleTerminal = () => {
        if (onToggleTerminal) onToggleTerminal();
        else if (terminalOpen) client.setSheetState(sessId, { open: false });
        else client.openSheetPanel(sessId, "terminal");
    };
    const toggleSheet = () => {
        if (sheetOpen) client.setSheetState(sessId, { open: false });
        else client.openSheetPanel(sessId, sheetActiveTab ?? "diff");
    };
    const openProjSettings = () => {
        if (projectId && !projectIsScratch) openSettings("projects", projectId);
    };

    const isBotSession = Boolean(sessionMemoryScopeId || botBindingCount > 0);
    const openBotSessionSettings = () => {
        if (!sessId) return;
        client.setBotsIntent({ kind: "session", id: sessId, subTab: "overview" });
    };
    const backToTopLevel = () => {
        if (isBotSession) {
            client.navigate({ view: "bots" });
            return;
        }
        if (!sidebarOpen) {
            onToggleSidebar();
            return;
        }
        client.navigate({ view: "chat" });
    };

    const mobileStatusLabel =
        connState !== "connected"
            ? t(connState === "disconnected" ? "Offline" : CONN_LABELS[connState])
            : isRunning
              ? t("Running...")
              : sessionPendingCount > 0
                ? t("{count} pending", { count: sessionPendingCount })
                : (projectInstance ?? "local");

    const mobileSubInner = (
        <>
            <span className={shellStyles.topbarMobileSubProj}>{projName}</span>
            {mobileStatusLabel && (
                <>
                    <span aria-hidden="true">·</span>
                    <span className={shellStyles.topbarMobileSubStatus}>{mobileStatusLabel}</span>
                </>
            )}
        </>
    );

    const mobileMenuItem = (
        key: string,
        icon: ReactNode,
        label: string,
        onClick: () => void,
        opts?: { readonly active?: boolean; readonly danger?: boolean; readonly badge?: number },
    ) => (
        <button
            key={key}
            type="button"
            role="menuitem"
            className={`${shellStyles.topbarMobileMenuItem}${opts?.active ? ` ${shellStyles.topbarMobileMenuItemActive}` : ""}${opts?.danger ? ` ${shellStyles.topbarMobileMenuItemDanger}` : ""}`}
            onClick={() => {
                closeMobileMenu();
                onClick();
            }}
        >
            {icon}
            <span className={shellStyles.topbarMobileMenuLabel}>{label}</span>
            {opts?.badge ? (
                <span className={shellStyles.topbarMobileMenuBadge}>{opts.badge}</span>
            ) : null}
        </button>
    );

    return (
        <header className={shellStyles.topbar}>
            <div className={shellStyles.topbarLeft}>
                {sidebarBtns}
                <button
                    type="button"
                    className={shellStyles.topbarProjectBtn}
                    data-testid="topbar-breadcrumb-home"
                    title={isBotSession ? t("Back to Bots") : t("Back to top")}
                    onClick={backToTopLevel}
                >
                    <ArrowLeftIcon size={13} />
                    <span className={shellStyles.topbarProjectName}>
                        {isBotSession ? t("Bots") : t("Home")}
                    </span>
                </button>
                {projectId && !projectIsScratch && (
                    <>
                        <span className={shellStyles.topbarSep} aria-hidden="true">
                            /
                        </span>
                        <span
                            className={shellStyles.topbarProjectSolo}
                            title={workspacePath || projName}
                        >
                            <Monogram name={projName} seed={projectId || projName} />
                            <span className={shellStyles.topbarProjectName}>{projName}</span>
                        </span>
                    </>
                )}

                <div className={shellStyles.topbarTitleGroup} title={workspacePath || sessionTitle}>
                    <span className={shellStyles.topbarSep} aria-hidden="true">
                        /
                    </span>
                    <div className={shellStyles.topbarTitleStack}>
                        <span className={shellStyles.topbarThreadTitle} dir="auto">
                            {sessionTitle}
                        </span>
                        <span
                            className={shellStyles.topbarMobileSub}
                            data-testid="topbar-mobile-sub"
                        >
                            {mobileSubInner}
                        </span>
                    </div>
                </div>

                {isSubagentView && (
                    <>
                        <span className={chatStyles.threadBadge}>{threadBadgeLabel}</span>
                        {sessionActiveThreadId && (
                            <Btn
                                variant="ghost"
                                onClick={() =>
                                    client.navigate({
                                        view: "chat",
                                        sessionId: sessId,
                                        threadId: sessionActiveThreadId,
                                    })
                                }
                            >
                                ← {t("Back to main")}
                            </Btn>
                        )}
                    </>
                )}

                <ConnectionStatusPill connectionState={connState} onReconnect={reconnect} />
            </div>

            <div className={shellStyles.topbarRight}>
                <details
                    ref={settingsDetailsRef}
                    className={shellStyles.topbarDesktopAction}
                    style={{ position: "relative" }}
                >
                    <summary
                        className="h-btn h-btn-ghost h-btn-xs"
                        style={{
                            listStyle: "none",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                            cursor: "pointer",
                        }}
                        data-testid="topbar-settings-menu-btn"
                        aria-label={t("Settings")}
                        title={t("Settings")}
                    >
                        <SettingsIcon size={14} />
                        <span>{t("Settings")}</span>
                    </summary>
                    <div
                        role="menu"
                        aria-label={t("Settings")}
                        data-testid="topbar-settings-menu"
                        className={`h-popover ${shellStyles.topbarMobileMenu}`}
                        style={{
                            position: "absolute",
                            top: "calc(100% + 6px)",
                            right: 0,
                            minWidth: 196,
                        }}
                    >
                        {isBotSession && (
                            <button
                                type="button"
                                role="menuitem"
                                className={shellStyles.topbarMobileMenuItem}
                                onClick={() => {
                                    closeSettingsMenu();
                                    openBotSessionSettings();
                                }}
                            >
                                <BotIcon size={14} />
                                <span className={shellStyles.topbarMobileMenuLabel}>
                                    {t("Bot Session Settings")}
                                </span>
                                {botBindingCount > 0 && (
                                    <span className={shellStyles.topbarMobileMenuBadge}>
                                        {botBindingCount}
                                    </span>
                                )}
                            </button>
                        )}
                        {projectId && !projectIsScratch && (
                            <button
                                type="button"
                                role="menuitem"
                                className={shellStyles.topbarMobileMenuItem}
                                onClick={() => {
                                    closeSettingsMenu();
                                    openProjSettings();
                                }}
                            >
                                <FolderIcon size={14} />
                                <span className={shellStyles.topbarMobileMenuLabel}>
                                    {t("Project Settings")}
                                </span>
                            </button>
                        )}
                        <button
                            type="button"
                            role="menuitem"
                            className={shellStyles.topbarMobileMenuItem}
                            onClick={() => {
                                closeSettingsMenu();
                                openSettings("general");
                            }}
                        >
                            <SettingsIcon size={14} />
                            <span className={shellStyles.topbarMobileMenuLabel}>
                                {t("Global Settings")}
                            </span>
                        </button>
                    </div>
                </details>
                {inboxEl}

                <IconBtn
                    label={t("Command palette")}
                    title={t("Command palette (⌘K)")}
                    className={shellStyles.topbarDesktopAction}
                    onClick={() => client.setOverlay("palette")}
                >
                    <CommandIcon size={15} />
                </IconBtn>

                <div
                    className={shellStyles.topbarSurfaceTrio}
                    role="toolbar"
                    aria-label={t("Workspace surfaces")}
                >
                    <IconBtn
                        label={t("Toggle thread details")}
                        title={t("Thread details")}
                        variant={detailsOpen ? "secondary" : "ghost"}
                        aria-pressed={detailsOpen}
                        onClick={toggleDetails}
                    >
                        <ListDetailsIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle terminal drawer")}
                        title={t("Terminal drawer")}
                        variant={terminalOpen ? "secondary" : "ghost"}
                        aria-pressed={terminalOpen}
                        onClick={toggleTerminal}
                    >
                        <PanelBottomIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle workspace sheet")}
                        title={t("Workspace sheet (Diff, Files, Tools)")}
                        variant={sheetOpen ? "secondary" : "ghost"}
                        className={shellStyles.topbarContextBtn}
                        aria-pressed={sheetOpen}
                        onClick={toggleSheet}
                    >
                        <PanelRightIcon size={15} />
                        {diffCount > 0 && (
                            <span className={shellStyles.topbarDiffDot} aria-hidden="true" />
                        )}
                    </IconBtn>
                </div>

                {/* Mobile controls (0 useState via native <details>) */}
                <div className={shellStyles.topbarMobileActions}>
                    <button
                        type="button"
                        className={`${shellStyles.topbarMobileSheetPill}${sheetOpen ? ` ${shellStyles.topbarMobileSheetPillActive}` : ""}`}
                        data-testid="mobile-sheet-pill"
                        aria-label={t("Workspace sheet")}
                        aria-pressed={sheetOpen}
                        onClick={toggleSheet}
                    >
                        <LayersIcon size={15} />
                        {sheetActivityCount > 0 && (
                            <span>{sheetActivityCount > 99 ? "99+" : sheetActivityCount}</span>
                        )}
                    </button>

                    <details ref={mobileDetailsRef} style={{ position: "relative" }}>
                        <summary
                            ref={mobileMoreBtnRef}
                            className={`h-btn h-btn-ghost h-icon-btn ${shellStyles.topbarMobileMoreBtn}`}
                            style={{ listStyle: "none", position: "relative" }}
                            data-testid="mobile-header-more-btn"
                            aria-label={t("Details")}
                        >
                            <MoreVerticalIcon size={16} />
                            {hasInboxAttention && (
                                <span
                                    className={`${shellStyles.topbarMobileAttentionDot}${totalPending > 0 ? ` ${shellStyles.topbarMobileAttentionDotPending}` : ""}`}
                                    aria-hidden="true"
                                />
                            )}
                        </summary>
                        <div
                            role="menu"
                            aria-label={t("Details")}
                            data-testid="mobile-header-menu"
                            className={`h-popover ${shellStyles.topbarMobileMenu}`}
                            style={{ position: "absolute", top: "calc(100% + 6px)", right: 0 }}
                        >
                            {mobileMenuItem(
                                "inbox",
                                <ShieldAlertIcon size={14} />,
                                t("Inbox"),
                                () => client.setOverlay(inboxOpen ? "none" : "inbox"),
                                { badge: totalPending },
                            )}
                            {mobileMenuItem(
                                "details",
                                <ListDetailsIcon size={14} />,
                                t("Thread details"),
                                toggleDetails,
                                { active: detailsOpen },
                            )}
                            {mobileMenuItem(
                                "terminal",
                                <PanelBottomIcon size={14} />,
                                t("Terminal drawer"),
                                toggleTerminal,
                                { active: terminalOpen },
                            )}
                            {mobileMenuItem(
                                "palette",
                                <CommandIcon size={14} />,
                                t("Command palette"),
                                () => client.setOverlay("palette"),
                            )}
                            <div className={shellStyles.topbarMobileMenuDivider} />
                            {isBotSession &&
                                mobileMenuItem(
                                    "bot-settings",
                                    <BotIcon size={14} />,
                                    t("Bot Session Settings"),
                                    openBotSessionSettings,
                                    { badge: botBindingCount },
                                )}
                            {projectId &&
                                !projectIsScratch &&
                                mobileMenuItem(
                                    "proj",
                                    <FolderIcon size={14} />,
                                    t("Project Settings"),
                                    openProjSettings,
                                )}
                            {mobileMenuItem(
                                "global-settings",
                                <SettingsIcon size={14} />,
                                t("Global Settings"),
                                () => openSettings("general"),
                            )}
                        </div>
                    </details>
                </div>
            </div>
        </header>
    );
}
