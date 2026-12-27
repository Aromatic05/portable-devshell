import type { ConnectionState, HarnessClient } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useRef,
    type DragEvent,
    type FormEvent,
    type MouseEvent,
    type MutableRefObject,
    type ReactNode,
} from "react";
import { buildThreadShareUrl, slugifyProject } from "../../lib/endpoint.js";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import type { ThemeMode } from "../../lib/theme.js";
import type { SettingsTabId } from "../modals/SettingsModal.js";
import * as Ic from "../ui/Icons.js";
import { Btn, Dot, Monogram } from "../ui/Primitives.js";

export const SETTLED_PAGE_SIZE = 40;
const PREFETCH_HOVER_DEBOUNCE_MS = 60;
export type FilterMode = "all" | "active" | "approvals";
export type MenuState =
    | { kind: "thread"; thread: C.ThreadRecord; x: number; y: number }
    | { kind: "project"; project: C.ProjectRecord; x: number; y: number };
export type PendingDel =
    { kind: "project"; project: C.ProjectRecord } | { kind: "thread"; thread: C.ThreadRecord };
export type ProjStatus = "waiting" | "failed" | "running" | "unread" | "completed" | undefined;
export type ProjGroup = {
    project: C.ProjectRecord;
    roots: Fmt.ThreadTreeNode[];
    count: number;
    status: ProjStatus;
};

export interface SidebarProps {
    client?: HarnessClient;
    onSafe?: <T>(p: Promise<T>) => Promise<T | void>;
    connectionState: ConnectionState;
    projects: readonly C.ProjectRecord[];
    threads: readonly C.ThreadRecord[];
    drivers?: readonly C.DriverStatusEntry[];
    activeThreadId?: string;
    activeView?: "chat" | "bots";
    botsCount?: number;
    runningBotsCount?: number;
    botSessionsCount?: number;
    confirmThreadDelete?: boolean;
    pinnedThreadIds: ReadonlySet<string>;
    theme: ThemeMode;
    collapsed: boolean;
    mobileOpen: boolean;
    onSelectThread: (threadId: string) => void;
    onPrefetchThread?: (threadId: string) => void;
    onOpenLaunchpad: () => void;
    onOpenBots?: () => void;
    onToggleTheme: () => void;
    onToggleCollapse: () => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenParallelModal?: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string) => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onTogglePinThread: (thread: C.ThreadRecord) => void;
    onArchiveThread: (threadId: string, archived?: boolean) => void;
    onUnarchiveThread?: (threadId: string) => void;
    onSettleThread?: (threadId: string, unsettle?: boolean) => void;
    onSnoozeThread?: (threadId: string, snoozedUntil: string | null) => void;
    onDropFilesOnThread?: (threadId: string, files: File[]) => void;
    onCopyThreadLink?: (thread: C.ThreadRecord) => void;
    onCopyTranscriptPath?: (thread: C.ThreadRecord) => void;
    onCloseMobile: () => void;
}

export function computeProjStatus(list: readonly C.ThreadRecord[]): ProjStatus {
    let [running, failed, unread, completed] = [false, false, false, false];
    for (const t of list) {
        if (t.pendingApprovalCount > 0 || t.runState === "waiting_approval") return "waiting";
        if (t.runState === "failed") failed = true;
        else if (Fmt.isThreadActiveRunState(t.runState)) running = true;
        if (t.unread) unread = true;
        if (t.runState === "completed") completed = true;
    }
    return failed
        ? "failed"
        : running
          ? "running"
          : unread
            ? "unread"
            : completed
              ? "completed"
              : undefined;
}

export const getThreadLink = (t: C.ThreadRecord, projects: readonly C.ProjectRecord[]) => {
    const proj = projects.find((p) => p.id === t.projectId);
    return buildThreadShareUrl(proj ? slugifyProject(proj, projects) : t.projectId, t.id);
};

export interface ThreadRowContext {
    props: SidebarProps;
    driverById: ReadonlyMap<string, C.DriverStatusEntry>;
    projectById: ReadonlyMap<string, C.ProjectRecord>;
    renamingId?: string;
    renameDraft: string;
    setRenameDraft: (v: string) => void;
    renameCancelRef: MutableRefObject<boolean>;
    finishRename: (id: string, orig?: string) => void;
    cancelRename: () => void;
    isExpanded: (node: Fmt.ThreadTreeNode) => boolean;
    setExpanded: (id: string, val: boolean) => void;
    openMenu: (state: MenuState, e: MouseEvent) => void;
    fileDropThreadId?: string;
    setFileDropThreadId: (id: string | undefined) => void;
    setDraggingThreadId: (id: string | undefined) => void;
    setSettleDropOver: (v: boolean) => void;
}

const openTMenu = (ctx: ThreadRowContext, thread: C.ThreadRecord) => (e: MouseEvent) =>
    ctx.openMenu({ kind: "thread", thread, x: e.clientX, y: e.clientY }, e);
const selectT = (p: SidebarProps, id: string) => () => (p.onSelectThread(id), p.onCloseMobile());
const drvHint = (drv: C.DriverStatusEntry | undefined, fb: string) =>
    drv ? `${drv.config.name} ${drv.config.command ?? ""}` : fb;

function useHoverPrefetch(
    threadId: string,
    active: boolean,
    onPrefetch?: (threadId: string) => void,
) {
    const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const onPrefetchRef = useRef(onPrefetch);
    onPrefetchRef.current = onPrefetch;

    const cancel = useCallback(() => {
        if (timerRef.current !== undefined) {
            clearTimeout(timerRef.current);
            timerRef.current = undefined;
        }
    }, []);

    useEffect(() => cancel, [cancel]);

    const schedule = useCallback(() => {
        if (active || !onPrefetchRef.current) return;
        cancel();
        timerRef.current = setTimeout(() => {
            timerRef.current = undefined;
            onPrefetchRef.current?.(threadId);
        }, PREFETCH_HOVER_DEBOUNCE_MS);
    }, [active, threadId, cancel]);

    return {
        onPointerEnter: schedule,
        onFocus: schedule,
        onPointerLeave: cancel,
    };
}

function threadDragProps(t: C.ThreadRecord, ctx: ThreadRowContext) {
    const { props: p } = ctx;
    return {
        onDragStart: (e: DragEvent<HTMLDivElement>) => {
            e.dataTransfer.setData("application/x-harness-thread-id", t.id);
            e.dataTransfer.effectAllowed = "move";
            ctx.setDraggingThreadId(t.id);
        },
        onDragEnd: () => (ctx.setDraggingThreadId(undefined), ctx.setSettleDropOver(false)),
        onDragOver: (e: DragEvent<HTMLDivElement>) => {
            if (!p.onDropFilesOnThread || !Array.from(e.dataTransfer.types ?? []).includes("Files"))
                return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            if (ctx.fileDropThreadId !== t.id) ctx.setFileDropThreadId(t.id);
        },
        onDragLeave: () => ctx.fileDropThreadId === t.id && ctx.setFileDropThreadId(undefined),
        onDrop: (e: DragEvent<HTMLDivElement>) => {
            if (!p.onDropFilesOnThread || !e.dataTransfer.files?.length) return;
            e.preventDefault();
            ctx.setFileDropThreadId(undefined);
            p.onDropFilesOnThread(t.id, Array.from(e.dataTransfer.files));
        },
    };
}

const QuickBtn = (a: {
    cls?: string;
    testId: string;
    label: string;
    icon: ReactNode;
    onClick: () => void;
}) => (
    <button
        type="button"
        className={`thread-quick-btn${a.cls ? ` ${a.cls}` : ""}`}
        data-testid={a.testId}
        aria-label={a.label}
        title={a.label}
        onClick={(e) => (e.stopPropagation(), a.onClick())}
    >
        {a.icon}
    </button>
);

const MoreBtn = (a: { title: string; compact?: boolean; onClick: (e: MouseEvent) => void }) => {
    const { t: tr } = useI18n();
    return (
        <button
            type="button"
            className={`thread-more-btn${a.compact ? " thread-more-btn--compact" : ""}`}
            aria-label={tr("Thread actions for {title}", { title: a.title })}
            title={tr("Thread actions")}
            onClick={a.onClick}
        >
            <Ic.MoreHorizontalIcon size={a.compact ? 13 : 14} />
        </button>
    );
};

const DriverBadge = (a: { thread: C.ThreadRecord; drv?: C.DriverStatusEntry; label?: string }) => {
    const tag = a.drv?.config.accountTag?.trim();
    return (
        <span className="thread-row-driver" title={a.label} aria-label={a.label}>
            <Ic.ProviderGlyph
                driver={a.thread.driverKind}
                hint={drvHint(a.drv, a.thread.driverInstanceId)}
                size={13}
            />
            {tag && (
                <span className="thread-row-account-pill">{tag.slice(0, 2).toUpperCase()}</span>
            )}
        </span>
    );
};

const ThreadRenameForm = ({
    thread,
    sub,
    ctx,
}: {
    thread: C.ThreadRecord;
    sub: boolean;
    ctx: ThreadRowContext;
}) => {
    const { t: tr } = useI18n();
    return (
        <form
            className={`thread-rename-form${sub ? " subagent-rename-form" : ""}`}
            onSubmit={(e: FormEvent) => {
                e.preventDefault();
                ctx.renameCancelRef.current = true;
                ctx.finishRename(thread.id, thread.title);
            }}
        >
            <input
                type="text"
                className="ui-input ui-input--sm"
                aria-label={sub ? tr("Rename subagent") : tr("Rename session")}
                value={ctx.renameDraft}
                autoFocus
                onChange={(e) => ctx.setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key !== "Escape") return;
                    e.preventDefault();
                    e.stopPropagation();
                    ctx.renameCancelRef.current = true;
                    ctx.cancelRename();
                }}
                onBlur={() =>
                    ctx.renameCancelRef.current
                        ? (ctx.renameCancelRef.current = false)
                        : ctx.finishRename(thread.id, thread.title)
                }
            />
        </form>
    );
};

const ThreadRowCard = (a: {
    thread: C.ThreadRecord;
    active: boolean;
    role?: "treeitem";
    expanded?: boolean;
    cls?: string;
    badges?: ReactNode;
    status: ReactNode;
    line2Left: ReactNode;
    line2Right: ReactNode;
    onClick: () => void;
    onPointerEnter?: () => void;
    onPointerLeave?: () => void;
    onFocus?: () => void;
}) => (
    <button
        type="button"
        role={a.role}
        aria-selected={a.role ? a.active : undefined}
        aria-expanded={a.expanded}
        data-thread-id={a.role ? a.thread.id : undefined}
        className={`thread-row${a.cls ? ` ${a.cls}` : ""}${a.active ? " thread-row--active" : ""}`}
        onClick={a.onClick}
        onPointerEnter={a.onPointerEnter}
        onPointerLeave={a.onPointerLeave}
        onFocus={a.onFocus}
    >
        <div className="thread-row-main">
            <div className="thread-row-line1">
                <span className="thread-row-title-wrap">
                    {a.badges}
                    <span className="thread-row-title" dir="auto">
                        {a.thread.title}
                    </span>
                </span>
                <span className="thread-row-status tabular-nums">{a.status}</span>
            </div>
            <div className="thread-row-line2">
                <span className="thread-row-instance" dir="ltr">
                    {a.line2Left}
                </span>
                {a.line2Right}
            </div>
        </div>
    </button>
);

function SubagentNode({
    node,
    parentId,
    ctx,
}: {
    node: Fmt.ThreadTreeNode;
    parentId: string;
    ctx: ThreadRowContext;
}): ReactNode {
    const { t: tr } = useI18n();
    const { thread: t, children } = node;
    const { props: p } = ctx;
    const [active, pinned, hasKids] = [
        t.id === p.activeThreadId,
        Boolean(t.pinned || p.pinnedThreadIds.has(t.id)),
        children.length > 0,
    ];
    const exp = hasKids && ctx.isExpanded(node);
    const leaf = Fmt.getLeafPathName(t.path, t.title);
    const menu = openTMenu(ctx, t);
    const prefetchHandlers = useHoverPrefetch(t.id, active, p.onPrefetchThread);
    const chip =
        t.pendingApprovalCount > 0 ? (
            <span
                className="thread-approval-dot tabular-nums"
                title={tr("{count} pending approval", { count: t.pendingApprovalCount })}
            >
                {t.pendingApprovalCount}
            </span>
        ) : t.runState === "running" ? (
            <span className="subagent-status-chip subagent-status-chip--running">{tr("run")}</span>
        ) : t.runState === "failed" ? (
            <span className="subagent-status-chip subagent-status-chip--failed">{tr("err")}</span>
        ) : t.runState === "completed" ? (
            <Ic.CheckIcon size={11} className="subagent-done-icon" />
        ) : null;

    return (
        <div className="subagent-node" data-testid={`subagent-node-${t.id}`}>
            <div
                className={`subagent-row-wrap${active ? " subagent-row-wrap--active" : ""}`}
                onContextMenu={menu}
            >
                {hasKids ? (
                    <button
                        type="button"
                        className="subagent-tree-toggle"
                        aria-label={tr(exp ? "Collapse {name}" : "Expand {name}", { name: leaf })}
                        aria-expanded={exp}
                        onClick={(e) => (e.stopPropagation(), ctx.setExpanded(t.id, !exp))}
                    >
                        <Ic.ChevronRightIcon
                            size={11}
                            className={`chevron-rot${exp ? " chevron-rot--open" : ""}`}
                        />
                    </button>
                ) : (
                    <span className="subagent-tree-spacer" aria-hidden="true" />
                )}
                {ctx.renamingId === t.id ? (
                    <ThreadRenameForm thread={t} sub ctx={ctx} />
                ) : (
                    <>
                        <button
                            type="button"
                            role="treeitem"
                            aria-selected={active}
                            aria-expanded={hasKids ? exp : undefined}
                            data-thread-id={t.id}
                            data-parent-thread-id={parentId}
                            className={`subagent-row${active ? " subagent-row--active" : ""}${t.unread ? " thread-row--unread" : ""}`}
                            title={`${t.title} (${t.path})`}
                            onClick={selectT(p, t.id)}
                            {...prefetchHandlers}
                        >
                            <span className="subagent-glyph-slot">
                                <Ic.ProviderGlyph
                                    driver={t.driverKind}
                                    hint={drvHint(ctx.driverById.get(t.driverInstanceId), "")}
                                    size={13}
                                />
                                {Fmt.isThreadActiveRunState(t.runState) && (
                                    <span
                                        className={`${Fmt.getRunStateDotClass(t.runState)} subagent-live-dot`}
                                        title={Fmt.formatRunStateLabel(t.runState)}
                                    />
                                )}
                            </span>
                            {pinned && (
                                <Ic.PinIcon
                                    size={10}
                                    className="subagent-pin-icon"
                                    aria-label={tr("Pinned")}
                                />
                            )}
                            {t.unread && (
                                <span
                                    className="thread-unread-dot"
                                    aria-label={tr("Unread")}
                                    title={tr("Unread")}
                                />
                            )}
                            <span className="subagent-leaf-name mono" dir="ltr">
                                {leaf}
                            </span>
                            <span className="subagent-row-right">{chip}</span>
                        </button>
                        <MoreBtn title={t.title} compact onClick={menu} />
                    </>
                )}
            </div>
            {hasKids && exp && (
                <div className="subagent-tree-branch" role="group">
                    {children.map((c) => (
                        <SubagentNode key={c.thread.id} node={c} parentId={t.id} ctx={ctx} />
                    ))}
                </div>
            )}
        </div>
    );
}

export function MainThreadRow({ node, ctx }: { node: Fmt.ThreadTreeNode; ctx: ThreadRowContext }) {
    const { t: tr } = useI18n();
    const { thread: t, children } = node;
    const { props: p } = ctx;
    const [active, pinned, isBot, hasKids] = [
        t.id === p.activeThreadId,
        Boolean(t.pinned || p.pinnedThreadIds.has(t.id)),
        Boolean(t.isBot || t.origin === "bot"),
        children.length > 0,
    ];
    const exp = hasKids && ctx.isExpanded(node);
    const childCount = hasKids ? Fmt.countDescendants(node) : 0;
    const relTime = Fmt.formatRelativeTime(t.lastActivity ?? t.updatedAt);
    const drv = ctx.driverById.get(t.driverInstanceId);
    const isAgy = /agy|antigravity/iu.test(t.driverInstanceId);
    const rawLabel =
        drv || t.model?.trim()
            ? Fmt.resolveFriendlyModelLabel(drv, t.model, t.driverKind)
            : t.driverKind === "acp" && isAgy
              ? "Antigravity (agy)"
              : Fmt.formatDriverLabel(t.driverKind);
    const driverLabel = rawLabel === "ACP" && isAgy ? "Antigravity (agy)" : rawLabel;
    const menu = openTMenu(ctx, t);
    const renaming = ctx.renamingId === t.id;
    const prefetchHandlers = useHoverPrefetch(t.id, active, p.onPrefetchThread);

    const status =
        t.pendingApprovalCount > 0 ? (
            <span
                className="thread-approval-dot"
                title={tr("{count} pending approval", { count: t.pendingApprovalCount })}
            >
                {t.pendingApprovalCount}
            </span>
        ) : Fmt.isThreadActiveRunState(t.runState) ? (
            <span
                className={Fmt.getRunStateDotClass(t.runState)}
                title={Fmt.formatRunStateLabel(t.runState)}
            />
        ) : t.runState === "completed" ? (
            <span className="thread-status-quiet" title={tr("Done")}>
                <Ic.CheckIcon size={11} />
                <span>{relTime}</span>
            </span>
        ) : (
            <span className="thread-status-quiet">{relTime}</span>
        );

    const badges = (
        <>
            {t.unread && (
                <span
                    className="thread-unread-dot"
                    aria-label={tr("Unread")}
                    title={tr("Unread")}
                />
            )}
            {pinned && (
                <Ic.PinIcon size={11} className="thread-pin-icon" aria-label={tr("Pinned")} />
            )}
            {isBot && (
                <span
                    className="thread-bot-badge"
                    aria-label={tr("Bot session")}
                    title={
                        t.botPersona?.name
                            ? tr("Bot: {name}", { name: t.botPersona.name })
                            : tr("Bot session")
                    }
                    data-testid={`thread-bot-badge-${t.id}`}
                >
                    <Ic.BotIcon size={10} />
                </span>
            )}
        </>
    );

    return (
        <div className="main-thread-group">
            <div
                className={`thread-row-wrap${active ? " thread-row-wrap--active" : ""}${ctx.fileDropThreadId === t.id ? " thread-row-wrap--file-drop" : ""}`}
                draggable={!renaming}
                {...threadDragProps(t, ctx)}
                onContextMenu={menu}
            >
                {renaming ? (
                    <ThreadRenameForm thread={t} sub={false} ctx={ctx} />
                ) : (
                    <>
                        <ThreadRowCard
                            thread={t}
                            active={active}
                            role="treeitem"
                            expanded={hasKids ? exp : undefined}
                            cls={t.unread ? "thread-row--unread" : undefined}
                            badges={badges}
                            status={status}
                            line2Left={
                                <>
                                    <Ic.MonitorIcon size={11} />
                                    <span>{t.target.instance}</span>
                                </>
                            }
                            line2Right={
                                <span className="thread-row-line2-right">
                                    <DriverBadge thread={t} drv={drv} label={driverLabel} />
                                    {hasKids && <span className="thread-children-placeholder" />}
                                </span>
                            }
                            onClick={selectT(p, t.id)}
                            {...prefetchHandlers}
                        />
                        {hasKids && (
                            <button
                                type="button"
                                className="thread-children-pill"
                                aria-label={
                                    exp
                                        ? `Collapse subagents for ${t.title}`
                                        : `Expand subagents for ${t.title}`
                                }
                                aria-expanded={exp}
                                title={tr(
                                    childCount === 1 ? "{count} subagent" : "{count} subagents",
                                    { count: childCount },
                                )}
                                onClick={(e) => (e.stopPropagation(), ctx.setExpanded(t.id, !exp))}
                            >
                                <Ic.ChevronRightIcon
                                    size={10}
                                    className={`chevron-rot${exp ? " chevron-rot--open" : ""}`}
                                />
                                <span className="tabular-nums">{childCount}</span>
                            </button>
                        )}
                        <div className="thread-row-actions">
                            {t.lifecycle === "alive" && p.onSettleThread && (
                                <QuickBtn
                                    cls="thread-settle-btn"
                                    testId={`thread-settle-btn-${t.id}`}
                                    label={tr("Settle")}
                                    icon={<Ic.CheckIcon size={13} />}
                                    onClick={() => p.onSettleThread!(t.id, false)}
                                />
                            )}
                            <MoreBtn title={t.title} onClick={menu} />
                        </div>
                    </>
                )}
            </div>
            {hasKids && exp && (
                <div
                    className="subagent-tree-branch"
                    role="group"
                    aria-label={`Subagents of ${t.title}`}
                >
                    {children.map((c) => (
                        <SubagentNode key={c.thread.id} node={c} parentId={t.id} ctx={ctx} />
                    ))}
                </div>
            )}
        </div>
    );
}

export function SettledThreadRow({
    thread: t,
    ctx,
}: {
    thread: C.ThreadRecord;
    ctx: ThreadRowContext;
}) {
    const { t: tr } = useI18n();
    const { props: p } = ctx;
    const active = t.id === p.activeThreadId;
    const prefetchHandlers = useHoverPrefetch(t.id, active, p.onPrefetchThread);
    const canReopen =
        (t.lifecycle === "settled" && Boolean(p.onSettleThread)) || t.lifecycle === "archived";
    const menu = openTMenu(ctx, t);
    const reopen = () =>
        t.lifecycle === "settled" && p.onSettleThread
            ? p.onSettleThread(t.id, true)
            : t.lifecycle === "archived"
              ? (p.onUnarchiveThread ?? ((id: string) => p.onArchiveThread(id, false)))(t.id)
              : undefined;

    return (
        <div
            className={`thread-row-wrap settled-row-wrap${active ? " thread-row-wrap--active" : ""}`}
            data-testid={`settled-row-${t.id}`}
            onContextMenu={menu}
        >
            {ctx.renamingId === t.id ? (
                <ThreadRenameForm thread={t} sub={false} ctx={ctx} />
            ) : (
                <>
                    <ThreadRowCard
                        thread={t}
                        active={active}
                        cls="settled-row"
                        status={
                            <span className="thread-status-quiet">
                                {Fmt.formatRelativeTime(t.lastActivity ?? t.updatedAt)}
                            </span>
                        }
                        line2Left={
                            <span className="settled-row-project">
                                {ctx.projectById.get(t.projectId)?.name ?? tr("Workspace")}
                            </span>
                        }
                        line2Right={
                            <DriverBadge thread={t} drv={ctx.driverById.get(t.driverInstanceId)} />
                        }
                        onClick={selectT(p, t.id)}
                        {...prefetchHandlers}
                    />
                    <div className="thread-row-actions">
                        {canReopen && (
                            <QuickBtn
                                testId={`settled-reopen-btn-${t.id}`}
                                label={tr("Reopen")}
                                icon={<Ic.RotateCcwIcon size={12} />}
                                onClick={reopen}
                            />
                        )}
                        <MoreBtn title={t.title} onClick={menu} />
                    </div>
                </>
            )}
        </div>
    );
}

export function ProjectGroupView({
    group,
    isCol,
    onToggleCol,
    collapsedGroups,
    onToggleGroup,
    ctx,
}: {
    group: ProjGroup;
    isCol: boolean;
    onToggleCol: () => void;
    collapsedGroups: ReadonlySet<string>;
    onToggleGroup: (gid: string) => void;
    ctx: ThreadRowContext;
}) {
    const { t: tr } = useI18n();
    const { project: p, roots, count, status } = group;
    const { props } = ctx;
    const byGid = new Map<string, Fmt.ThreadTreeNode[]>();
    for (const n of roots)
        if (n.thread.groupId)
            (
                byGid.get(n.thread.groupId) ??
                byGid.set(n.thread.groupId, []).get(n.thread.groupId)!
            ).push(n);
    const seen = new Set<string>();
    const pActs =
        p.id !== "__unassigned__"
            ? ([
                  [
                      tr("New session in {name}", { name: p.name }),
                      <Ic.PlusIcon size={13} />,
                      () => (props.onOpenNewThread(p.id), props.onCloseMobile()),
                  ],
                  [
                      tr("Project settings for {name}", { name: p.name }),
                      <Ic.SettingsIcon size={13} />,
                      () => (props.onOpenProjectSettings(p.id), props.onCloseMobile()),
                  ],
              ] as const)
            : [];

    return (
        <div className="project-group">
            <div
                className="project-group-header"
                onContextMenu={(e) =>
                    p.id !== "__unassigned__" &&
                    ctx.openMenu({ kind: "project", project: p, x: e.clientX, y: e.clientY }, e)
                }
            >
                <button
                    type="button"
                    className="project-group-toggle"
                    title={`${p.target.instance}:${p.target.path}`}
                    aria-expanded={!isCol}
                    onClick={onToggleCol}
                >
                    <Monogram name={p.name} />
                    <span className="project-group-name">{p.name}</span>
                    {isCol && (count > 0 || status) && (
                        <span className="project-collapsed-meta">
                            {status && <Dot status={status} />}
                            {count > 0 && (
                                <span className="project-count-pill tabular-nums">{count}</span>
                            )}
                        </span>
                    )}
                </button>
                <div className="project-header-actions">
                    {pActs.map(([lbl, ic, onClick]) => (
                        <button
                            key={lbl}
                            type="button"
                            className="project-action-btn"
                            aria-label={lbl}
                            title={lbl}
                            onClick={onClick}
                        >
                            {ic}
                        </button>
                    ))}
                    <button
                        type="button"
                        className="project-chevron-btn"
                        aria-label={tr(isCol ? "Expand {name}" : "Collapse {name}", {
                            name: p.name,
                        })}
                        onClick={onToggleCol}
                    >
                        <Ic.ChevronDownIcon
                            size={12}
                            className={`project-chevron-icon${isCol ? " project-chevron-icon--collapsed" : ""}`}
                        />
                    </button>
                </div>
            </div>
            {!isCol && (
                <div className="project-group-list">
                    {!roots.length ? (
                        <div className="project-empty-hint">{tr("No sessions yet")}</div>
                    ) : (
                        roots.flatMap((n) => {
                            const gid = n.thread.groupId;
                            const members = gid ? byGid.get(gid) : undefined;
                            if (!gid || !members || members.length < 2)
                                return [<MainThreadRow key={n.thread.id} node={n} ctx={ctx} />];
                            if (seen.has(gid)) return [];
                            seen.add(gid);
                            const col = collapsedGroups.has(gid);
                            const st = computeProjStatus(members.map((m) => m.thread));
                            return [
                                <div
                                    key={`grp-${gid}`}
                                    className="thread-cluster-group"
                                    data-testid={`thread-group-${gid}`}
                                >
                                    <button
                                        type="button"
                                        className="thread-cluster-header"
                                        aria-expanded={!col}
                                        onClick={() => onToggleGroup(gid)}
                                    >
                                        <Ic.ChevronRightIcon
                                            size={11}
                                            className={`chevron-rot${!col ? " chevron-rot--open" : ""}`}
                                        />
                                        {st && <Dot status={st} />}
                                        <span className="thread-cluster-title">
                                            {members.find((m) => m.thread.groupName)?.thread
                                                .groupName ?? tr("Model Group")}
                                        </span>
                                        <span className="project-count-pill tabular-nums">
                                            {members.length}
                                        </span>
                                    </button>
                                    {!col && (
                                        <div className="thread-cluster-body">
                                            {members.map((m) => (
                                                <MainThreadRow
                                                    key={m.thread.id}
                                                    node={m}
                                                    ctx={ctx}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>,
                            ];
                        })
                    )}
                </div>
            )}
        </div>
    );
}

export function DeleteConfirmBar(a: {
    pendingDel: PendingDel;
    onCancel: () => void;
    onConfirm: () => void;
}) {
    const { t: tr } = useI18n();
    const d = a.pendingDel;
    const isProj = d.kind === "project";
    return (
        <div
            className="sidebar-confirm-bar"
            role="alertdialog"
            aria-label={tr("Confirm deletion")}
            data-testid="sidebar-delete-confirm"
        >
            <div className="sidebar-confirm-text">
                {isProj ? tr("Delete project") : tr("Delete session")}{" "}
                <strong>{d.kind === "project" ? d.project.name : d.thread.title}</strong>?
            </div>
            <div className="sidebar-confirm-sub">
                {isProj
                    ? tr("This permanently removes the project and its associated session records.")
                    : tr(
                          "This permanently removes conversation history and any isolated worktree.",
                      )}
            </div>
            <div className="sidebar-confirm-actions">
                <Btn onClick={a.onCancel}>{tr("Cancel")}</Btn>
                <Btn variant="danger" onClick={a.onConfirm}>
                    {tr("Confirm Delete")}
                </Btn>
            </div>
        </div>
    );
}
