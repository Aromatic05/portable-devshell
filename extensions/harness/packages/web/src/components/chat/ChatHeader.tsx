import type { ConnectionState } from "@portable-devshell/harness-client-runtime";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Btn, IconBtn, Monogram, useCopyFeedback } from "../ui/Primitives.js";
import type { ChatViewProps } from "./ChatView.js";
import { InboxPopover } from "./InboxPopover.js";

const CONN_LABELS: Record<Exclude<ConnectionState, "connected">, string> = {
    reconnecting: "Reconnecting...",
    connecting: "Connecting...",
    auth_failed: "Auth required",
    disconnected: "Disconnected · Reconnect",
};

export function ConnectionStatusPill(p: {
    connectionState: ConnectionState;
    onResync: () => void;
}) {
    const { t } = useI18n();
    if (p.connectionState === "connected") return null;
    const active = p.connectionState === "reconnecting" || p.connectionState === "connecting";
    return (
        <button
            type="button"
            className={`connection-status-pill ${active ? "connection-status-pill--reconnecting" : "connection-status-pill--disconnected"}`}
            role="status"
            aria-live="polite"
            data-testid="connection-status-pill"
            onClick={p.connectionState === "auth_failed" ? undefined : p.onResync}
        >
            <span
                className={`connection-status-dot${active ? " connection-status-dot--pulse" : ""}`}
                aria-hidden="true"
            />
            <span>{t(CONN_LABELS[p.connectionState] ?? "Disconnected · Reconnect")}</span>
        </button>
    );
}

export function ChatHeader({
    chat: p,
    isRunning,
    inboxOpen,
    threadApprovalCount,
    sheetActivityCount,
    onInboxChange,
}: {
    chat: ChatViewProps;
    isRunning: boolean;
    inboxOpen: boolean;
    threadApprovalCount: number;
    sheetActivityCount: number;
    onInboxChange: (open: boolean) => void;
}) {
    const { t } = useI18n();
    const { activeThread, activeProject, connectionState, pendingQuestions = [] } = p;
    const { copied: copiedPath, copy: markCopiedPath } = useCopyFeedback(1400);
    const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
    const mobileMenuRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => setMobileMenuOpen(false), [activeThread?.id]);
    useEffect(() => {
        if (!mobileMenuOpen) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                setMobileMenuOpen(false);
            }
        };
        const onDown = (e: PointerEvent) => {
            if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target as Node))
                setMobileMenuOpen(false);
        };
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("pointerdown", onDown);
        return () => {
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("pointerdown", onDown);
        };
    }, [mobileMenuOpen]);

    const sidebarBtns = (
        <>
            <IconBtn
                label={t("Open sidebar")}
                className="mobile-only topbar-sidebar-btn"
                onClick={p.onToggleMobileSidebar}
            >
                <Ic.MenuIcon size={16} className="topbar-menu-icon" />
                <Ic.ChevronLeftIcon size={17} className="topbar-back-icon" />
            </IconBtn>
            {p.sidebarCollapsed && (
                <IconBtn
                    label={t("Expand sidebar")}
                    className="desktop-only"
                    onClick={p.onToggleSidebarCollapse}
                >
                    <Ic.PanelLeftIcon size={16} />
                </IconBtn>
            )}
        </>
    );

    const inbox = (
        <InboxPopover
            pendingApprovals={p.pendingApprovals}
            pendingQuestions={pendingQuestions}
            threads={p.allThreads}
            activeThreadId={activeThread?.id}
            open={inboxOpen}
            onOpenChange={onInboxChange}
            onResolveApproval={p.onResolveApproval}
            onAnswerQuestion={p.onAnswerQuestion}
            onSelectThread={p.onSelectThread}
        />
    );

    if (!activeThread) {
        return (
            <header className="chat-topbar">
                <div className="chat-topbar-left">
                    {sidebarBtns}
                    <span className="topbar-thread-title">{t("New Session")}</span>
                </div>
                <div className="chat-topbar-right">
                    {inbox}
                    <IconBtn
                        label={t("Command palette")}
                        title={t("Command palette (⌘K)")}
                        onClick={p.onOpenCommandPalette}
                    >
                        <Ic.CommandIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle workspace sheet")}
                        variant={p.sheetOpen ? "secondary" : "ghost"}
                        onClick={p.onToggleSheet}
                    >
                        <Ic.PanelRightIcon size={16} />
                    </IconBtn>
                </div>
            </header>
        );
    }

    const projName = activeProject?.name ?? t("Workspace");
    const inboxPendingCount = p.pendingApprovals.length + pendingQuestions.length;
    const hasInboxAttention =
        inboxPendingCount > 0 ||
        p.allThreads.some(
            (th) => th.lifecycle !== "archived" && (th.runState === "failed" || th.unread === true),
        );
    const [mobileStatusLabel, mobileStatusDot]: [string, string | undefined] =
        connectionState !== "connected"
            ? [
                  t(connectionState === "disconnected" ? "Offline" : CONN_LABELS[connectionState]),
                  `status-dot status-dot--${connectionState === "connecting" || connectionState === "reconnecting" ? "waiting" : "failed"}`,
              ]
            : isRunning
              ? [t("Running..."), "status-dot status-dot--running"]
              : threadApprovalCount > 0
                ? [
                      t("{count} pending", { count: threadApprovalCount }),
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

    const doCopyPath = () => {
        p.onCopyPath(activeThread.path);
        markCopiedPath(activeThread.path);
    };
    const toggleDetails = () => {
        if (!p.detailsOpen) onInboxChange(false);
        p.onToggleDetails();
    };
    const menuItem = (
        icon: ReactNode,
        label: string,
        onClick: () => void,
        opts?: { active?: boolean; danger?: boolean; badge?: number },
    ) => (
        <button
            type="button"
            role="menuitem"
            className={`topbar-mobile-menu-item${opts?.active ? " topbar-mobile-menu-item--active" : ""}${opts?.danger ? " topbar-mobile-menu-item--danger" : ""}`}
            onClick={() => {
                setMobileMenuOpen(false);
                onClick();
            }}
        >
            {icon}
            <span className="topbar-mobile-menu-label">{label}</span>
            {opts?.badge ? (
                <span className="topbar-mobile-menu-badge tabular-nums">{opts.badge}</span>
            ) : null}
        </button>
    );

    return (
        <header className="chat-topbar">
            <div className="chat-topbar-left">
                {sidebarBtns}
                {activeProject ? (
                    <button
                        type="button"
                        className="topbar-project-btn"
                        title={t("Open Project Settings for {name}", { name: projName })}
                        onClick={() => p.onOpenProjectSettings(activeProject.id, "general")}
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
                                title={t("Open Project Settings for {name}", { name: projName })}
                                onClick={() => p.onOpenProjectSettings(activeProject.id, "general")}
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
                    title={t(copiedPath ? "Copied {path}" : "Copy {path}", {
                        path: activeThread.path,
                    })}
                    onClick={doCopyPath}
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
                        onClick={() => p.onAbortThread(activeThread.id)}
                    >
                        {t("Stop")}
                    </Btn>
                )}
                {inbox}
                <IconBtn
                    label={t("Command palette")}
                    title={t("Command palette (⌘K)")}
                    className="topbar-desktop-action"
                    onClick={p.onOpenCommandPalette}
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
                        variant={p.detailsOpen ? "secondary" : "ghost"}
                        aria-pressed={p.detailsOpen}
                        onClick={toggleDetails}
                    >
                        <Ic.ListDetailsIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle terminal drawer")}
                        title={t("Terminal drawer")}
                        variant={p.terminalOpen ? "secondary" : "ghost"}
                        aria-pressed={p.terminalOpen}
                        onClick={p.onToggleTerminal}
                    >
                        <Ic.PanelBottomIcon size={15} />
                    </IconBtn>
                    <IconBtn
                        label={t("Toggle workspace sheet")}
                        title={t("Workspace sheet (Diff, Files, Tools)")}
                        variant={p.sheetOpen ? "secondary" : "ghost"}
                        className="topbar-context-btn"
                        aria-pressed={p.sheetOpen}
                        onClick={p.onToggleSheet}
                    >
                        <Ic.PanelRightIcon size={15} />
                        {p.diffFiles.length > 0 && (
                            <span className="topbar-diff-dot" aria-hidden="true" />
                        )}
                    </IconBtn>
                </div>
                <div className="topbar-mobile-actions">
                    <button
                        type="button"
                        className={`topbar-mobile-sheet-pill${p.sheetOpen ? " topbar-mobile-sheet-pill--active" : ""}`}
                        data-testid="mobile-sheet-pill"
                        aria-label={t("Workspace activity")}
                        aria-pressed={p.sheetOpen}
                        onClick={p.onToggleSheet}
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
                                {menuItem(
                                    <Ic.ShieldAlertIcon size={14} />,
                                    t("Inbox"),
                                    () => onInboxChange(!inboxOpen),
                                    {
                                        badge: inboxPendingCount,
                                    },
                                )}
                                {menuItem(
                                    <Ic.ListDetailsIcon size={14} />,
                                    t("Thread details"),
                                    toggleDetails,
                                    {
                                        active: p.detailsOpen,
                                    },
                                )}
                                {menuItem(
                                    <Ic.PanelBottomIcon size={14} />,
                                    t("Terminal drawer"),
                                    p.onToggleTerminal,
                                    {
                                        active: p.terminalOpen,
                                    },
                                )}
                                {menuItem(
                                    <Ic.CommandIcon size={14} />,
                                    t("Command palette"),
                                    p.onOpenCommandPalette,
                                )}
                                <div className="topbar-mobile-menu-divider" />
                                {menuItem(
                                    copiedPath ? (
                                        <Ic.CheckIcon size={14} />
                                    ) : (
                                        <Ic.CopyIcon size={14} />
                                    ),
                                    t(copiedPath ? "Copied" : "Copy Path"),
                                    doCopyPath,
                                )}
                                {activeProject &&
                                    menuItem(
                                        <Ic.SettingsIcon size={14} />,
                                        t("Project Settings"),
                                        () => p.onOpenProjectSettings(activeProject.id, "general"),
                                    )}
                                {isRunning && (
                                    <>
                                        <div className="topbar-mobile-menu-divider" />
                                        {menuItem(
                                            <Ic.StopIcon size={13} />,
                                            t("Stop run"),
                                            () => p.onAbortThread(activeThread.id),
                                            { danger: true },
                                        )}
                                    </>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </header>
    );
}
