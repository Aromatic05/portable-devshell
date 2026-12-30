import {
    selectPendingInteractionsForSession,
    selectSessionSheet,
    selectSessionWorkspace,
    selectThreadPath,
} from "@portable-devshell/harness-client-runtime";
import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import { useEffect, useRef, type ReactNode } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import chatStyles from "../../styles/Chat.module.css";
import shellStyles from "../../styles/Shell.module.css";
import { InboxPopover } from "../sidebar/InboxPopover.js";
import {
    CheckIcon,
    ChevronLeftIcon,
    CommandIcon,
    CopyIcon,
    LayersIcon,
    ListDetailsIcon,
    MoreVerticalIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    SettingsIcon,
    ShieldAlertIcon,
    StopIcon,
} from "../ui/Icons.js";
import { Btn, IconBtn, Monogram, useCopyFeedback } from "../ui/Primitives.js";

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
    const { client, openSettings } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const runAction = useRunAction();
    const mobileDetailsRef = useRef<HTMLDetailsElement | null>(null);
    const { copied: copiedPath, copy: copyPath } = useCopyFeedback(1400);

    const closeMobileMenu = () => {
        if (mobileDetailsRef.current) mobileDetailsRef.current.open = false;
    };

    useEffect(() => {
        closeMobileMenu();
    }, [sessionId, threadId]);

    useEffect(() => {
        const onDown = (e: MouseEvent) => {
            const det = mobileDetailsRef.current;
            if (det?.open && !det.contains(e.target as Node | null)) det.open = false;
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape" && mobileDetailsRef.current?.open) {
                e.preventDefault();
                mobileDetailsRef.current.open = false;
            }
        };
        window.addEventListener("mousedown", onDown);
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("mousedown", onDown);
            window.removeEventListener("keydown", onKey);
        };
    }, []);

    const session = sessionId ? state.server.sessions[sessionId] : undefined;
    const thread = threadId ? state.server.threads[threadId] : undefined;
    const project = session ? state.server.projects[session.projectId] : undefined;
    const sheet = session ? selectSessionSheet(state, session.id) : undefined;
    const ws = session ? selectSessionWorkspace(state, session.id) : undefined;
    const diffCount = ws?.diff.files.length ?? 0;

    const detailsOpen = state.ui.overlay === "session_details";
    const inboxOpen = state.ui.overlay === "inbox";
    const isRunning = thread?.status === "running";
    const isSubagentView = Boolean(session && thread && thread.id !== session.activeThreadId);
    const threadPath = thread ? selectThreadPath(state, thread.id) : undefined;

    const sessionPending = session ? selectPendingInteractionsForSession(state, session.id) : [];
    const totalPending = Object.values(state.server.pendingInteractions).filter(
        (i) => i.status === "pending",
    ).length;
    const hasInboxAttention =
        totalPending > 0 ||
        Object.values(state.server.inbox).some((inb) => inb.unread) ||
        Object.values(state.server.threads).some((th) => th.status === "failed");

    const connState = state.server.connectionState;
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
            activeSessionId={session?.id}
            className={shellStyles.topbarDesktopInbox}
        />
    );

    // Launchpad header (no active session) — ALWAYS shows right-side WorkspaceSheet toggle!
    if (!session || !thread) {
        const openLaunchpadSheet = () => {
            const latest = Object.values(state.server.sessions)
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

    const projName = project?.name ?? t("Workspace");
    const workspacePath = thread.workspaceOverride?.path ?? project?.path ?? "";
    const sheetOpen = Boolean(sheet?.open);
    const terminalOpen = onToggleTerminal
        ? Boolean(terminalOpenProp)
        : Boolean(sheet?.open && sheet.activeTab === "terminal");
    const sheetActivityCount = diffCount + sessionPending.length;

    const toggleDetails = () => client.setOverlay(detailsOpen ? "none" : "session_details");
    const toggleTerminal = () => {
        if (onToggleTerminal) onToggleTerminal();
        else if (terminalOpen) client.setSheetState(session.id, { open: false });
        else client.openSheetPanel(session.id, "terminal");
    };
    const toggleSheet = () => {
        if (sheetOpen) client.setSheetState(session.id, { open: false });
        else {
            client.openSheetPanel(
                session.id,
                sheet?.activeTab && sheet.activeTab !== "launcher" ? sheet.activeTab : "diff",
            );
        }
    };
    const abortActive = () => {
        void runAction(() => client.threads.abort({ threadId: thread.id }));
    };
    const openProjSettings = () => {
        if (project) openSettings("general", project.id);
    };

    const mobileStatusLabel =
        connState !== "connected"
            ? t(connState === "disconnected" ? "Offline" : CONN_LABELS[connState])
            : isRunning
              ? t("Running...")
              : sessionPending.length > 0
                ? t("{count} pending", { count: sessionPending.length })
                : (project?.instance ?? "local");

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
                {project ? (
                    <button
                        type="button"
                        className={shellStyles.topbarProjectBtn}
                        title={t("Open Project Settings for {name}", { name: projName })}
                        onClick={openProjSettings}
                    >
                        <Monogram name={projName} seed={project.id || projName} />
                        <span className={shellStyles.topbarProjectName}>{projName}</span>
                    </button>
                ) : (
                    <span className={shellStyles.topbarProjectSolo}>
                        <Monogram name={projName} />
                    </span>
                )}

                <div
                    className={shellStyles.topbarTitleGroup}
                    title={workspacePath || session.title}
                >
                    <span className={shellStyles.topbarSep} aria-hidden="true">
                        /
                    </span>
                    <div className={shellStyles.topbarTitleStack}>
                        <span className={shellStyles.topbarThreadTitle} dir="auto">
                            {session.title}
                        </span>
                        {project ? (
                            <button
                                type="button"
                                className={shellStyles.topbarMobileSub}
                                data-testid="topbar-mobile-sub"
                                title={t("Open Project Settings for {name}", { name: projName })}
                                onClick={openProjSettings}
                            >
                                {mobileSubInner}
                            </button>
                        ) : (
                            <span
                                className={shellStyles.topbarMobileSub}
                                data-testid="topbar-mobile-sub"
                            >
                                {mobileSubInner}
                            </span>
                        )}
                    </div>
                </div>

                {isSubagentView && (
                    <>
                        <span className={chatStyles.threadBadge}>
                            {thread.displayName || threadPath || thread.segment}
                        </span>
                        {session.activeThreadId && (
                            <Btn
                                variant="ghost"
                                onClick={() =>
                                    client.navigate({
                                        view: "chat",
                                        sessionId: session.id,
                                        threadId: session.activeThreadId!,
                                    })
                                }
                            >
                                ← {t("Back to main")}
                            </Btn>
                        )}
                    </>
                )}

                {workspacePath && (
                    <button
                        type="button"
                        className={shellStyles.topbarCopyPathBtn}
                        aria-label={t("Copy path {path}", { path: workspacePath })}
                        title={t(copiedPath ? "Copied {path}" : "Copy {path}", {
                            path: workspacePath,
                        })}
                        onClick={() => copyPath(workspacePath)}
                    >
                        {copiedPath ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                    </button>
                )}

                <ConnectionStatusPill connectionState={connState} onReconnect={reconnect} />
            </div>

            <div className={shellStyles.topbarRight}>
                {isRunning && (
                    <Btn
                        variant="danger"
                        className={shellStyles.topbarStopBtn}
                        aria-label={t("Stop run")}
                        icon={<StopIcon size={11} />}
                        onClick={abortActive}
                    >
                        {t("Stop")}
                    </Btn>
                )}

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
                            {workspacePath &&
                                mobileMenuItem(
                                    "copy",
                                    copiedPath ? <CheckIcon size={14} /> : <CopyIcon size={14} />,
                                    t(copiedPath ? "Copied" : "Copy Path"),
                                    () => copyPath(workspacePath),
                                )}
                            {project &&
                                mobileMenuItem(
                                    "proj",
                                    <SettingsIcon size={14} />,
                                    t("Project Settings"),
                                    openProjSettings,
                                )}
                            {isRunning && (
                                <>
                                    <div className={shellStyles.topbarMobileMenuDivider} />
                                    {mobileMenuItem(
                                        "stop",
                                        <StopIcon size={13} />,
                                        t("Stop run"),
                                        abortActive,
                                        { danger: true },
                                    )}
                                </>
                            )}
                        </div>
                    </details>
                </div>
            </div>
        </header>
    );
}
