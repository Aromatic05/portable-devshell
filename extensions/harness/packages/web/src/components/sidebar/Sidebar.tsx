import {
    selectGroupedSessions,
    type ClientState,
    type SessionListItem,
} from "@portable-devshell/harness-client-runtime";
import type { Project, Session } from "@portable-devshell/harness-contracts";
import { memo, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatRelativeTime } from "../../lib/format.js";
import s from "../../styles/Shell.module.css";
import * as Ic from "../ui/Icons.js";
import { Btn, Dot, IconBtn, Input, Monogram, SearchBox, Tag } from "../ui/Primitives.js";
import {
    SidebarContextMenu,
    type SidebarContextMenuTarget,
    type SidebarMenuSub,
} from "./SidebarContextMenu.js";

export interface SidebarProps {
    readonly onCollapse?: () => void;
    readonly onCloseMobile?: () => void;
}

type SidebarFilter = "all" | "running" | "pinned";
type MenuAnchor =
    | {
          readonly kind: "session";
          readonly sessionId: string;
          readonly x: number;
          readonly y: number;
          readonly sub?: SidebarMenuSub;
      }
    | {
          readonly kind: "project";
          readonly projectId: string;
          readonly x: number;
          readonly y: number;
      };
type SidebarLocalState = {
    readonly menu: MenuAnchor | null;
    readonly renaming: { readonly sessionId: string; readonly value: string } | null;
    readonly snoozedOpen: boolean;
    readonly collapsedGroups: readonly string[];
    readonly pendingDeleteIds: readonly string[];
};
type SessionCluster =
    | { readonly kind: "single"; readonly item: SessionListItem }
    | {
          readonly kind: "group";
          readonly groupId: string;
          readonly groupName: string;
          readonly items: readonly SessionListItem[];
      };

const FILTER_ORDER: readonly SidebarFilter[] = ["all", "running", "pinned"];
const FILTER_LABEL: Readonly<Record<SidebarFilter, string>> = {
    all: "Filter threads (All)",
    running: "Active runs",
    pinned: "Pinned",
};

const groupDotStatus = (items: readonly SessionListItem[]) =>
    items.some((i) => i.pendingInteractionCount > 0)
        ? "waiting"
        : items.some((i) => i.activeThread?.status === "failed")
          ? "failed"
          : items.some((i) => i.isRunning)
            ? "running"
            : "completed";

function clusterSessions(items: readonly SessionListItem[]): readonly SessionCluster[] {
    const byGroup = new Map<string, SessionListItem[]>();
    for (const it of items) {
        if (!it.groupId) continue;
        let list = byGroup.get(it.groupId);
        if (!list) {
            list = [];
            byGroup.set(it.groupId, list);
        }
        list.push(it);
    }
    const emitted = new Set<string>();
    const out: SessionCluster[] = [];
    for (const it of items) {
        const grouped = it.groupId ? byGroup.get(it.groupId) : undefined;
        if (it.groupId && grouped && grouped.length > 1) {
            if (emitted.has(it.groupId)) continue;
            emitted.add(it.groupId);
            out.push({
                kind: "group",
                groupId: it.groupId,
                groupName: grouped.find((g) => g.groupName)?.groupName ?? "",
                items: grouped,
            });
        } else out.push({ kind: "single", item: it });
    }
    return out;
}

export const Sidebar = memo(function Sidebar({ onCollapse, onCloseMobile }: SidebarProps) {
    const { client, notify, resolvedTheme, openSettings, openNewThread } = useHarness();
    const slice = useHarnessSelector(
        (st) => ({
            sidebar: st.ui.sidebar,
            route: st.ui.route,
            overlay: st.ui.overlay,
            settingsTab: st.ui.settingsIntent.tab,
            sessions: st.server.sessions,
            projects: st.server.projects,
            drivers: st.server.drivers,
            threads: st.server.threads,
            inbox: st.server.inbox,
            pendingInteractions: st.server.pendingInteractions,
            connectionState: st.server.connectionState,
        }),
        (a, b) =>
            a.sidebar === b.sidebar &&
            a.route === b.route &&
            a.overlay === b.overlay &&
            a.settingsTab === b.settingsTab &&
            a.sessions === b.sessions &&
            a.projects === b.projects &&
            a.drivers === b.drivers &&
            a.threads === b.threads &&
            a.inbox === b.inbox &&
            a.pendingInteractions === b.pendingInteractions &&
            a.connectionState === b.connectionState,
    );
    const { locale, setLocale, t } = useI18n();
    const run = useRunAction();
    const [local, setLocal] = useState<SidebarLocalState>({
        menu: null,
        renaming: null,
        snoozedOpen: false,
        collapsedGroups: [],
        pendingDeleteIds: [],
    });
    const delTimers = useRef(new Map<string, number>());

    const { search, filter, showSettled, collapsedProjects } = slice.sidebar;
    const {
        sessions: allSessions,
        projects: allProjects,
        drivers,
        threads,
        inbox,
        pendingInteractions,
        connectionState,
    } = slice;
    const activeSessionId = slice.route.sessionId;
    const activeProjectId = activeSessionId ? allSessions[activeSessionId]?.projectId : undefined;
    const pendingDel = useMemo(() => new Set(local.pendingDeleteIds), [local.pendingDeleteIds]);
    const collapsedGroupSet = useMemo(
        () => new Set(local.collapsedGroups),
        [local.collapsedGroups],
    );
    const groupedProjects = useMemo(
        () =>
            selectGroupedSessions({
                server: {
                    sessions: allSessions,
                    projects: allProjects,
                    threads,
                    inbox,
                    pendingInteractions,
                },
            } as ClientState),
        [allSessions, allProjects, threads, inbox, pendingInteractions],
    );
    const itemById = useMemo(() => {
        const m = new Map<string, SessionListItem>();
        for (const g of groupedProjects) for (const it of g.sessions) m.set(it.session.id, it);
        return m;
    }, [groupedProjects]);
    const subagentCountBySession = useMemo(() => {
        const m = new Map<string, number>();
        for (const th of Object.values(threads))
            if (th.role === "subagent" || th.parentThreadId !== undefined)
                m.set(th.sessionId, (m.get(th.sessionId) ?? 0) + 1);
        return m;
    }, [threads]);
    const query = search.trim().toLowerCase();

    const { visibleGroups, snoozedItems, settledItems } = useMemo(() => {
        const match = (it: SessionListItem, proj: Project, useFilter: boolean) => {
            if (pendingDel.has(it.session.id)) return false;
            if (useFilter) {
                if (filter === "running" && !it.isRunning && !it.pendingInteractionCount)
                    return false;
                if (filter === "pinned" && !it.pinned) return false;
            }
            if (!query) return true;
            const drv = it.activeThread ? drivers[it.activeThread.driverInstanceId] : undefined;
            return `${it.session.title} ${proj.name} ${proj.instance} ${it.groupName ?? ""} ${it.activeThread?.model ?? ""} ${it.activeThread?.workspaceOverride?.branch ?? ""} ${drv?.name ?? ""}`
                .toLowerCase()
                .includes(query);
        };
        const snoozed: { readonly item: SessionListItem; readonly project: Project }[] = [];
        const settled: { readonly item: SessionListItem; readonly project: Project }[] = [];
        const groups: {
            readonly project: Project;
            readonly sessions: readonly SessionListItem[];
            readonly clusters: readonly SessionCluster[];
        }[] = [];
        for (const g of groupedProjects) {
            const alive: SessionListItem[] = [];
            for (const it of g.sessions) {
                if (pendingDel.has(it.session.id) || it.session.lifecycle === "archived") continue;
                if (it.session.lifecycle === "settled") {
                    if (match(it, g.project, false)) settled.push({ item: it, project: g.project });
                } else if (it.snoozed) {
                    if (match(it, g.project, false)) snoozed.push({ item: it, project: g.project });
                } else if (match(it, g.project, true)) alive.push(it);
            }
            if ((!query && filter === "all") || alive.length > 0)
                groups.push({
                    project: g.project,
                    sessions: alive,
                    clusters: clusterSessions(alive),
                });
        }
        return { visibleGroups: groups, snoozedItems: snoozed, settledItems: settled };
    }, [groupedProjects, pendingDel, query, filter, drivers]);

    const botBadge = useMemo(() => {
        const sids = new Set<string>();
        let running = 0;
        for (const th of Object.values(threads)) {
            if (th.role !== "automation") continue;
            sids.add(th.sessionId);
            if (th.status === "running") running += 1;
        }
        return running > 0 ? running : Array.from(sids).filter((id) => inbox[id]?.unread).length;
    }, [inbox, threads]);

    const closeOnMobile = () => {
        if (typeof window !== "undefined" && window.innerWidth <= 960)
            (onCloseMobile ?? onCollapse)?.();
    };
    const selectSession = (it: SessionListItem) => {
        client.navigate({
            view: "chat",
            sessionId: it.session.id,
            ...(it.session.activeThreadId ? { threadId: it.session.activeThreadId } : {}),
        });
        if (it.unread)
            void client.inbox
                .markUnread({ sessionId: it.session.id, unread: false })
                .catch(() => {});
        closeOnMobile();
    };
    const startRename = (sess: Session) =>
        setLocal((p) => ({ ...p, renaming: { sessionId: sess.id, value: sess.title } }));
    const commitRename = () => {
        const cur = local.renaming;
        if (!cur) return;
        setLocal((p) => ({ ...p, renaming: null }));
        const trimmed = cur.value.trim();
        const existing = allSessions[cur.sessionId];
        if (trimmed && existing && trimmed !== existing.title) {
            void run(() =>
                client.sessions.update({
                    sessionId: cur.sessionId,
                    title: trimmed,
                    titleLocked: true,
                }),
            );
        }
    };
    const requestDeleteSession = (sess: Session) => {
        const sid = sess.id;
        const drop = () =>
            setLocal((p) => ({
                ...p,
                pendingDeleteIds: p.pendingDeleteIds.filter((id) => id !== sid),
            }));
        setLocal((p) => ({
            ...p,
            pendingDeleteIds: p.pendingDeleteIds.includes(sid)
                ? p.pendingDeleteIds
                : [...p.pendingDeleteIds, sid],
        }));
        delTimers.current.set(
            sid,
            window.setTimeout(() => {
                delTimers.current.delete(sid);
                void run(() => client.sessions.delete({ sessionId: sid })).finally(drop);
            }, 4500),
        );
        notify(`${t("Delete session")}: ${sess.title}`, "info", () => {
            window.clearTimeout(delTimers.current.get(sid));
            delTimers.current.delete(sid);
            drop();
        });
    };
    const openSessionMenu = (sessionId: string, x: number, y: number) =>
        setLocal((p) => ({ ...p, menu: { kind: "session", sessionId, x, y } }));
    const openProjectMenu = (projectId: string, e: MouseEvent) => (
        e.preventDefault(),
        setLocal((p) => ({
            ...p,
            menu: { kind: "project", projectId, x: e.clientX, y: e.clientY },
        }))
    );
    const toggleGroupCollapsed = (groupId: string) =>
        setLocal((p) => ({
            ...p,
            collapsedGroups: p.collapsedGroups.includes(groupId)
                ? p.collapsedGroups.filter((id) => id !== groupId)
                : [...p.collapsedGroups, groupId],
        }));

    const menuTarget: SidebarContextMenuTarget | null = useMemo(() => {
        if (!local.menu) return null;
        if (local.menu.kind === "project") {
            const project = allProjects[local.menu.projectId];
            return project ? { kind: "project", project, x: local.menu.x, y: local.menu.y } : null;
        }
        const item = itemById.get(local.menu.sessionId);
        return item
            ? {
                  kind: "session",
                  item,
                  x: local.menu.x,
                  y: local.menu.y,
                  ...(local.menu.sub ? { sub: local.menu.sub } : {}),
              }
            : null;
    }, [allProjects, itemById, local.menu]);

    const renderCard = (item: SessionListItem, project: Project, wakeBtn = false) => {
        const { session, activeThread } = item;
        const isActive = slice.route.view === "chat" && activeSessionId === session.id;
        const drv = activeThread ? drivers[activeThread.driverInstanceId] : undefined;
        const accountTag = drv?.accountTag?.trim();
        const subCount = subagentCountBySession.get(session.id) ?? 0;
        const relTime = formatRelativeTime(session.updatedAt, "en");
        const cardCls = [
            s.sessionCard,
            isActive && s.sessionCardActive,
            item.unread && s.sessionCardUnread,
            session.lifecycle === "settled" && s.sessionCardSettled,
        ]
            .filter(Boolean)
            .join(" ");

        const statusNode =
            item.pendingInteractionCount > 0 ? (
                <span
                    className={s.sessionApprovalBadge}
                    title={t("{count} pending approval", { count: item.pendingInteractionCount })}
                >
                    {item.pendingInteractionCount}
                </span>
            ) : item.isRunning ? (
                <span
                    className={`${s.sessionStatusDot} ${s.sessionDotRunning}`}
                    title={t("Running")}
                />
            ) : activeThread?.status === "failed" ? (
                <span className={s.sessionStatusQuiet} title={t("Failed")}>
                    <span className={`${s.sessionStatusDot} ${s.sessionDotFailed}`} />
                    <span>{relTime}</span>
                </span>
            ) : (
                <span className={s.sessionStatusQuiet} title={t("Done")}>
                    {!showSettled && activeThread && <Ic.CheckIcon size={11} />}
                    <span>{relTime}</span>
                </span>
            );

        return (
            <div
                key={session.id}
                role="button"
                tabIndex={0}
                className={cardCls}
                data-testid={`session-card-${session.id}`}
                aria-current={isActive ? "page" : undefined}
                onClick={() => selectSession(item)}
                onKeyDown={(e) =>
                    (e.key === "Enter" || e.key === " ") &&
                    (e.preventDefault(), selectSession(item))
                }
                onContextMenu={(e) => (
                    e.preventDefault(),
                    openSessionMenu(session.id, e.clientX, e.clientY)
                )}
            >
                <div className={s.sessionMain}>
                    <div className={s.sessionLine1}>
                        {local.renaming?.sessionId === session.id ? (
                            <Input
                                autoFocus
                                value={local.renaming.value}
                                aria-label={t("Rename session")}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                    setLocal((p) =>
                                        p.renaming
                                            ? {
                                                  ...p,
                                                  renaming: {
                                                      ...p.renaming,
                                                      value: e.target.value,
                                                  },
                                              }
                                            : p,
                                    )
                                }
                                onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === "Enter") commitRename();
                                    else if (e.key === "Escape")
                                        setLocal((p) => ({ ...p, renaming: null }));
                                }}
                                onBlur={commitRename}
                            />
                        ) : (
                            <span className={s.sessionTitleWrap}>
                                {item.unread && (
                                    <span className={s.sessionUnreadDot} title={t("Unread")} />
                                )}
                                {item.pinned && (
                                    <Ic.PinIcon size={11} className={s.sessionPinIcon} />
                                )}
                                {activeThread?.role === "automation" && (
                                    <span className={s.sessionBotBadge} title={t("Bot session")}>
                                        <Ic.BotIcon size={10} />
                                    </span>
                                )}
                                <span
                                    className={s.sessionTitle}
                                    dir="auto"
                                    onDoubleClick={(e) => (
                                        e.stopPropagation(),
                                        startRename(session)
                                    )}
                                >
                                    {session.title}
                                </span>
                            </span>
                        )}
                        <span className={s.sessionStatus}>{statusNode}</span>
                    </div>
                    <div className={s.sessionLine2}>
                        <span className={s.sessionInstance} dir="ltr">
                            {showSettled ? (
                                <span>{project.isScratch ? t("Scratch") : project.name}</span>
                            ) : (
                                <>
                                    <Ic.MonitorIcon size={11} />
                                    <span>{project.instance || "local"}</span>
                                </>
                            )}
                        </span>
                        <span className={s.sessionLine2Right}>
                            <span className={s.sessionDriverGroup}>
                                <Ic.ProviderGlyph
                                    driver={drv?.kind ?? activeThread?.driverKind}
                                    driverConfig={drv}
                                    accountTag=""
                                    size={13}
                                />
                                {accountTag && (
                                    <span className={s.sessionAccountPill}>
                                        {accountTag.slice(0, 2).toUpperCase()}
                                    </span>
                                )}
                            </span>
                            {subCount > 0 && (
                                <button
                                    type="button"
                                    className={s.sessionSubagentPill}
                                    title={t(
                                        subCount === 1 ? "{count} subagent" : "{count} subagents",
                                        { count: subCount },
                                    )}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        selectSession(item);
                                        client.openSheetPanel(session.id, "subagents");
                                    }}
                                >
                                    <Ic.ChevronRightIcon size={10} />
                                    <span>{subCount}</span>
                                </button>
                            )}
                        </span>
                    </div>
                </div>
                {wakeBtn ? (
                    <Btn
                        size="xs"
                        variant="ghost"
                        onClick={(e) => (e.stopPropagation(), wakeSession(session.id))}
                    >
                        {t("Wake")}
                    </Btn>
                ) : (
                    <div className={s.sessionHoverActions}>
                        {session.lifecycle === "alive" && (
                            <button
                                type="button"
                                className={`${s.sessionQuickBtn} ${s.sessionSettleBtn}`}
                                aria-label={t("Settle")}
                                title={t("Settle")}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    void run(
                                        () => client.sessions.settle({ sessionId: session.id }),
                                        t('Settled "{title}"', { title: session.title }),
                                    );
                                }}
                            >
                                <Ic.CheckIcon size={12} />
                            </button>
                        )}
                        <button
                            type="button"
                            className={s.sessionQuickBtn}
                            aria-label={t("Thread actions for {title}", { title: session.title })}
                            title={t("Thread actions")}
                            onClick={(e) => {
                                e.stopPropagation();
                                const r = e.currentTarget.getBoundingClientRect();
                                openSessionMenu(session.id, r.right, r.bottom + 4);
                            }}
                        >
                            <Ic.MoreHorizontalIcon size={13} />
                        </button>
                    </div>
                )}
            </div>
        );
    };

    const renderProject = ({
        project,
        sessions,
        clusters,
    }: {
        readonly project: Project;
        readonly sessions: readonly SessionListItem[];
        readonly clusters: readonly SessionCluster[];
    }) => {
        const collapsed = Boolean(collapsedProjects[project.id]);
        const name = project.isScratch ? t("Scratch") : project.name;
        return (
            <div key={project.id} className={s.projectGroup}>
                <div className={s.projectRow} onContextMenu={(e) => openProjectMenu(project.id, e)}>
                    <button
                        type="button"
                        className={s.projectToggle}
                        aria-expanded={!collapsed}
                        aria-label={t(collapsed ? "Expand {name}" : "Collapse {name}", { name })}
                        onClick={() => client.toggleProjectCollapsed(project.id)}
                    >
                        <Monogram name={name} seed={project.id || name} />
                        <span className={s.projectName}>{name}</span>
                        {collapsed && sessions.length > 0 && (
                            <span className={s.projectCountPill}>{sessions.length}</span>
                        )}
                    </button>
                    <div className={s.projectActions}>
                        <button
                            type="button"
                            className={`${s.projectActionBtn} ${s.projectGearBtn}`}
                            aria-label={t("New session in {name}", { name })}
                            title={t("New session in {name}", { name })}
                            onClick={() =>
                                openNewThread({ mode: "session", projectId: project.id })
                            }
                        >
                            <Ic.PlusIcon size={13} />
                        </button>
                        {!project.isScratch && (
                            <button
                                type="button"
                                className={`${s.projectActionBtn} ${s.projectGearBtn}`}
                                aria-label={t("Project settings for {name}", { name })}
                                title={t("Project settings for {name}", { name })}
                                onClick={() => openSettings("projects", project.id)}
                            >
                                <Ic.SettingsIcon size={13} />
                            </button>
                        )}
                        <button
                            type="button"
                            className={s.projectActionBtn}
                            aria-label={t(collapsed ? "Expand {name}" : "Collapse {name}", {
                                name,
                            })}
                            onClick={() => client.toggleProjectCollapsed(project.id)}
                        >
                            <Ic.ChevronDownIcon
                                size={12}
                                className={`${s.projectChevIcon}${collapsed ? ` ${s.projectChevCollapsed}` : ""}`}
                            />
                        </button>
                    </div>
                </div>
                {!collapsed && (
                    <div className={s.sessionList}>
                        {sessions.length === 0 ? (
                            <div className={s.sidebarEmpty} style={{ padding: "6px 8px" }}>
                                {t("No sessions yet")}
                            </div>
                        ) : (
                            clusters.map((cl) => {
                                if (cl.kind === "single") return renderCard(cl.item, project);
                                const isCol = collapsedGroupSet.has(cl.groupId);
                                return (
                                    <div key={cl.groupId} className={s.modelGroup}>
                                        <button
                                            type="button"
                                            className={s.modelGroupHead}
                                            aria-expanded={!isCol}
                                            onClick={() => toggleGroupCollapsed(cl.groupId)}
                                        >
                                            <Ic.ChevronRightIcon
                                                size={11}
                                                className={`${s.modelGroupChev}${!isCol ? ` ${s.modelGroupChevOpen}` : ""}`}
                                            />
                                            <Dot status={groupDotStatus(cl.items)} />
                                            <span className={s.modelGroupLabel}>
                                                {cl.groupName || t("Model Group")}
                                            </span>
                                            <span className={s.modelGroupCount}>
                                                {cl.items.length}
                                            </span>
                                        </button>
                                        {!isCol && cl.items.map((it) => renderCard(it, project))}
                                    </div>
                                );
                            })
                        )}
                    </div>
                )}
            </div>
        );
    };

    const railBtn = (
        label: string,
        title: string,
        icon: ReactNode,
        onClick: () => void,
        active = false,
    ) => (
        <button
            type="button"
            className={`${s.sidebarRailBtn}${active ? ` ${s.sidebarRailBtnActive}` : ""}`}
            aria-label={label}
            title={title}
            onClick={onClick}
        >
            {icon}
        </button>
    );
    const setMenuSub = (sub: SidebarMenuSub | undefined) =>
        setLocal((p) =>
            p.menu?.kind === "session"
                ? { ...p, menu: { ...p.menu, ...(sub ? { sub } : { sub: undefined }) } }
                : p,
        );
    const toggleLocale = () => {
        const next = locale === "zh" ? "en" : "zh";
        setLocale(next);
        void client.settings.update({ locale: next }).catch(() => {});
    };
    const toggleTheme = () =>
        void run(() =>
            client.settings.update({ theme: resolvedTheme === "dark" ? "light" : "dark" }),
        );
    const cycleFilter = () =>
        client.patchSidebarUi({
            filter: FILTER_ORDER[(FILTER_ORDER.indexOf(filter) + 1) % FILTER_ORDER.length]!,
        });
    const openNewProj = () => openNewThread({ mode: "project" });
    const openNewSess = (projectId?: string) =>
        openNewThread({ mode: "session", ...(projectId ? { projectId } : {}) });
    const wakeSession = (sid: string) =>
        void run(() => client.inbox.snooze({ sessionId: sid, snoozedUntil: null }));
    const fleetAttentionBadge = useMemo(() => {
        let attention = 0;
        for (const g of groupedProjects) {
            for (const it of g.sessions) {
                if (it.session.lifecycle !== "alive") continue;
                if (it.pendingInteractionCount > 0 || it.activeThread?.status === "failed") {
                    attention += 1;
                }
            }
        }
        return attention;
    }, [groupedProjects]);

    const toggleBots = () => {
        client.navigate({
            view: slice.route.view === "bots" ? "chat" : "bots",
            ...(slice.route.sessionId ? { sessionId: slice.route.sessionId } : {}),
            ...(slice.route.threadId ? { threadId: slice.route.threadId } : {}),
        });
        closeOnMobile();
    };
    const toggleFleet = () => {
        client.navigate({
            view: slice.route.view === "fleet" ? "chat" : "fleet",
            ...(slice.route.sessionId ? { sessionId: slice.route.sessionId } : {}),
            ...(slice.route.threadId ? { threadId: slice.route.threadId } : {}),
        });
        closeOnMobile();
    };
    const totalVisible = visibleGroups.reduce((n, g) => n + g.sessions.length, 0);
    const connAlertCls =
        connectionState === "connecting" || connectionState === "reconnecting"
            ? `${s.sidebarBrandDot} ${s.sidebarBrandDotWarn}`
            : `${s.sidebarBrandDot} ${s.sidebarBrandDotErr}`;

    return (
        <aside className={s.sidebar} aria-label={t("Workspace sidebar")} data-testid="sidebar">
            <div className={s.sidebarHeader}>
                <div className={s.sidebarBrand}>
                    <IconBtn
                        label={t("Collapse sidebar")}
                        className={s.topbarDesktopOnly}
                        onClick={onCollapse}
                    >
                        <Ic.PanelLeftIcon size={16} />
                    </IconBtn>
                    <button
                        type="button"
                        className={s.sidebarBrandBtn}
                        onClick={() => (client.navigate({ view: "chat" }), closeOnMobile())}
                    >
                        <Ic.HarnessLogo size={18} />
                        <span className="h-ellipsis">{t("DevShell Harness")}</span>
                    </button>
                    {connectionState !== "connected" && (
                        <span
                            className={connAlertCls}
                            data-testid="connection-alert-dot"
                            title={t("Connection: {state}", { state: connectionState })}
                        />
                    )}
                </div>
                <div className={s.sidebarHeaderActions}>
                    <IconBtn
                        label={t("Close sidebar")}
                        title={t("Close sidebar (Esc)")}
                        className={s.sidebarCloseBtn}
                        onClick={onCloseMobile ?? onCollapse}
                    >
                        <Ic.XIcon size={15} />
                    </IconBtn>
                </div>
            </div>
            {showSettled ? (
                <>
                    <div className={s.sidebarSectionHead} style={{ paddingTop: 10 }}>
                        <span className="h-row" style={{ gap: 6 }}>
                            <IconBtn
                                label={t("Back to sessions")}
                                title={t("Back to sessions")}
                                onClick={() => client.patchSidebarUi({ showSettled: false })}
                            >
                                <Ic.ArrowLeftIcon size={14} />
                            </IconBtn>
                            <span style={{ fontSize: 13, fontWeight: 600 }}>{t("Settled")}</span>
                        </span>
                        <span className={s.settledBarCount}>{settledItems.length}</span>
                    </div>
                    <div className={s.sidebarSearchBar}>
                        <SearchBox
                            value={search}
                            onChange={(v) => client.patchSidebarUi({ search: v })}
                            placeholder={t("Search settled...")}
                            ariaLabel={t("Search settled...")}
                        />
                    </div>
                </>
            ) : (
                <>
                    <div className={s.sidebarSearchBar}>
                        <div className={s.sidebarSearchRow}>
                            <SearchBox
                                value={search}
                                onChange={(v) => client.patchSidebarUi({ search: v })}
                                placeholder={t("Search...")}
                                ariaLabel={t("Search threads")}
                            />
                            <IconBtn
                                label={t(FILTER_LABEL[filter])}
                                variant={filter !== "all" ? "secondary" : "ghost"}
                                aria-pressed={filter !== "all"}
                                onClick={cycleFilter}
                            >
                                <Ic.FilterIcon size={14} />
                            </IconBtn>
                            <IconBtn label={t("Open or create project")} onClick={openNewProj}>
                                <Ic.FolderPlusIcon size={14} />
                            </IconBtn>
                            <IconBtn
                                label={t("New session")}
                                onClick={() => openNewSess(activeProjectId)}
                            >
                                <Ic.EditSquareIcon size={14} />
                            </IconBtn>
                        </div>
                        {filter !== "all" && (
                            <div className={s.sidebarFilterRow}>
                                <Tag variant="blue">{t(FILTER_LABEL[filter])}</Tag>
                                <Btn
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => client.patchSidebarUi({ filter: "all" })}
                                >
                                    {t("Clear filter")}
                                </Btn>
                            </div>
                        )}
                    </div>
                    <nav className={s.sidebarNav}>
                        <button
                            type="button"
                            className={`${s.sidebarNavItem}${slice.route.view === "fleet" ? ` ${s.sidebarNavItemActive}` : ""}`}
                            onClick={toggleFleet}
                        >
                            <Ic.LayersIcon size={15} />
                            <span className="h-grow">{t("Fleet")}</span>
                            {fleetAttentionBadge > 0 && (
                                <Tag variant="amber">{fleetAttentionBadge}</Tag>
                            )}
                        </button>
                        <button
                            type="button"
                            className={`${s.sidebarNavItem}${slice.route.view === "bots" ? ` ${s.sidebarNavItemActive}` : ""}`}
                            onClick={toggleBots}
                        >
                            <Ic.BotIcon size={15} />
                            <span className="h-grow">{t("Bots")}</span>
                            {botBadge > 0 && <Tag variant="blue">{botBadge}</Tag>}
                        </button>
                    </nav>
                    <div className={s.sidebarSectionHead}>
                        <span className={s.sidebarSectionLabel}>{t("PROJECTS")}</span>
                        <Btn size="xs" variant="ghost" onClick={openNewProj}>
                            {t("+ Project")}
                        </Btn>
                    </div>
                </>
            )}
            <div className={s.sidebarTree} role="region" aria-label={t("Session threads")}>
                {showSettled ? (
                    settledItems.length > 0 ? (
                        <div className={s.sessionList} style={{ paddingLeft: 0 }}>
                            {settledItems.map(({ item, project }) => renderCard(item, project))}
                        </div>
                    ) : (
                        <div className={s.sidebarEmpty}>{t("No settled sessions")}</div>
                    )
                ) : visibleGroups.length === 0 ||
                  ((query || filter !== "all") && totalVisible === 0) ? (
                    <div className={s.sidebarEmpty}>
                        <p style={{ margin: "0 0 10px" }}>{t("No matching sessions")}</p>
                        <Btn
                            size="sm"
                            variant="secondary"
                            icon={<Ic.FolderPlusIcon size={14} />}
                            onClick={() => openNewThread({ mode: "project" })}
                        >
                            + {t("Add project")}
                        </Btn>
                    </div>
                ) : (
                    visibleGroups.map(renderProject)
                )}
            </div>
            {!showSettled && snoozedItems.length > 0 && (
                <div>
                    <button
                        type="button"
                        className={s.snoozedBar}
                        style={{ width: "100%" }}
                        aria-expanded={local.snoozedOpen}
                        onClick={() => setLocal((p) => ({ ...p, snoozedOpen: !p.snoozedOpen }))}
                    >
                        <span className="h-row">
                            <Ic.ClockIcon size={12} />
                            <span>{t("Snoozed ({count})", { count: snoozedItems.length })}</span>
                        </span>
                        {local.snoozedOpen ? (
                            <Ic.ChevronDownIcon size={12} />
                        ) : (
                            <Ic.ChevronRightIcon size={12} />
                        )}
                    </button>
                    {local.snoozedOpen && (
                        <div className={s.sessionList} style={{ padding: "4px 8px 6px" }}>
                            {snoozedItems.map(({ item, project }) =>
                                renderCard(item, project, true),
                            )}
                        </div>
                    )}
                </div>
            )}
            {!showSettled && settledItems.length > 0 && (
                <button
                    type="button"
                    className={s.settledBar}
                    onClick={() => client.patchSidebarUi({ showSettled: true })}
                >
                    <span className={s.settledBarLabel}>{t("Settled")}</span>
                    <span className={s.settledBarMeta}>
                        <span className={s.settledBarCount}>{settledItems.length}</span>
                        <Ic.ChevronRightIcon size={13} className={s.settledBarChev} />
                    </span>
                </button>
            )}
            <div className={s.sidebarFooterRail} role="toolbar" aria-label={t("Workspace tools")}>
                {railBtn(
                    t("Settings"),
                    t("Settings (⌘,)"),
                    <Ic.SettingsIcon size={16} />,
                    () => openSettings("general"),
                    slice.overlay === "settings" && slice.settingsTab !== "memory",
                )}
                {railBtn(
                    t("Memory"),
                    t("Memory"),
                    <Ic.BrainIcon size={16} />,
                    () => openSettings("memory"),
                    slice.overlay === "settings" && slice.settingsTab === "memory",
                )}
                {railBtn(t("Language"), t("Language"), <Ic.GlobeIcon size={16} />, toggleLocale)}
                {railBtn(
                    t("Toggle theme"),
                    t(resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"),
                    resolvedTheme === "dark" ? <Ic.SunIcon size={16} /> : <Ic.MoonIcon size={16} />,
                    toggleTheme,
                )}
            </div>
            <SidebarContextMenu
                target={menuTarget}
                onClose={() => setLocal((p) => ({ ...p, menu: null }))}
                onSetSub={setMenuSub}
                onStartRename={startRename}
                onRequestDeleteSession={requestDeleteSession}
            />
        </aside>
    );
});
